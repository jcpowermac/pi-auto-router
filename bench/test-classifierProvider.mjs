// Unit tests for extensions/classifier-provider.ts: the backend-agnostic Jev /
// System One classifier registered as a Pi provider. Imports the real
// extension under a fake HOME so it reads throwaway config; globalThis.fetch
// is stubbed per scenario — no classifier server is contacted.
//
// Run: node bench/test-classifierProvider.mjs

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "classifier-provider-test-"));
mkdirSync(`${FAKE_HOME}/.pi/agent`, { recursive: true });
const CONFIG_PATH = `${FAKE_HOME}/.pi/agent/auto-router.json`;
process.env.HOME = FAKE_HOME; // must be set before the import: loadConfig reads it

const timeline = setTimeout(() => { console.error("FAIL: classify never terminated (infinite loop)"); process.exit(1); }, 20_000);
let failed = 0;
const eq = (name, got, want) => {
	if (got !== want) { console.error(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); failed++; }
	else console.log(`ok   ${name}`);
};

// loadConfig() runs at import time, so each scenario needs a fresh module
// instance: write the config, import with a cache-busting query.
const loadProvider = async (tag, config) => {
	if (config === undefined) rmSync(CONFIG_PATH, { force: true });
	else writeFileSync(CONFIG_PATH, typeof config === "string" ? config : JSON.stringify(config));
	let registered;
	(await import(`../extensions/classifier-provider.ts?${tag}`)).default({
		registerProvider: (name, cfg) => { registered = { name, cfg }; },
	});
	return registered;
};

let current;
globalThis.fetch = async (url, init) => {
	current.calls++;
	current.url = String(url);
	current.headers = init?.headers;
	current.sent = init?.body ? JSON.parse(init.body) : undefined;
	if (current.error) throw current.error;
	const status = current.statuses?.length ? current.statuses.shift() : 200;
	return new Response(JSON.stringify(current.body ?? {}), { status, headers: { "Content-Type": "application/json" } });
};

// --- registration ---
eq("missing config registers nothing", (await loadProvider("missing")) ?? null, null);
eq("malformed config registers nothing", (await loadProvider("malformed", "{ not json")) ?? null, null);
eq("classifier.enabled false registers nothing", (await loadProvider("disabled", { classifier: { enabled: false } })) ?? null, null);
eq("empty classifier provider name registers nothing", (await loadProvider("empty-name", { classifier: { provider: "" } })) ?? null, null);

const defaults = await loadProvider("defaults", {});
eq("default config registers the jev provider id", defaults?.name, "jev");
const defaultModel = defaults?.cfg?.models?.[0];
eq("registers one classifier model", defaults?.cfg?.models?.length, 1);
eq("model is a classifier", defaultModel?.type, "classifier");
eq("model id defaults to the openjev flash model", defaultModel?.id, "OpenJev-Flash-9B-MLX-4bit");
eq("model api is typesafe-system-one", defaultModel?.api, "typesafe-system-one");
eq("model baseUrl defaults to the local systemone endpoint", defaultModel?.baseUrl, "http://127.0.0.1:8000/v1/systemone");
eq("model takes text input", JSON.stringify(defaultModel?.input), JSON.stringify(["text"]));
eq("model cost is zero", JSON.stringify(defaultModel?.cost), JSON.stringify({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }));
eq("model context window defaults to 32768", defaultModel?.contextWindow, 32768);
eq("empty key registers the local placeholder api key", defaults?.cfg?.apiKey, "local");
eq("classifier implementation is registered", typeof defaults?.cfg?.classifiers?.["typesafe-system-one"]?.classify, "function");

const custom = await loadProvider("custom", {
	classifier: {
		provider: "myjev",
		url: "http://classifier.test/v1/systemone",
		model: "stub-m",
		key: "secret",
		timeoutMs: 5_000,
		retries: 1,
		contextWindow: 4_096,
	},
});
eq("custom classifier.provider is honored", custom?.name, "myjev");
eq("a real key is registered as the api key", custom?.cfg?.apiKey, "secret");
eq("custom model id is honored", custom?.cfg?.models?.[0]?.id, "stub-m");
eq("custom context window is honored", custom?.cfg?.models?.[0]?.contextWindow, 4096);
eq("non-empty apiKey requirement holds", custom?.cfg?.apiKey ? true : false, true);

// --- classify() wire behavior ---
const classify = custom?.cfg?.classifiers?.["typesafe-system-one"]?.classify;
const model = { id: "stub-m", name: "stub-m", api: "typesafe-system-one", provider: "myjev", baseUrl: "http://classifier.test/v1/systemone", input: ["text"] };
const context = (questions, state = { prompt: "x" }) => ({ state, questions });
const run = async (questions, state) => {
	current = { calls: 0, body: currentBody(questions) };
	return { result: await classify(model, context(questions, state), undefined), sent: current.sent, calls: current.calls };
};
// One full System One answer per question type, keyed like a real response.
const currentBody = (questions) => ({
	answers: Object.fromEntries(Object.keys(questions).map((id) => {
		if (questions[id].type === "choice") return [id, { type: "choice", choice: "b", probabilities: { a: 0.3, b: 0.7 }, confidence: 0.8 }];
		if (questions[id].type === "score") return [id, { type: "choice", probabilities: { 0: 0.1, 1: 0.2, 2: 0.7 } }];
		return [id, { type: "choice", probabilities: { yes: 0.9, no: 0.1 } }];
	})),
});

// choice: full answer passes through.
let { result, sent } = await run({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } });
eq("choice result stop reason", result.stopReason, "stop");
eq("choice answer mapped", JSON.stringify(result.answers.q1), JSON.stringify({ type: "choice", choice: "b", probabilities: { a: 0.3, b: 0.7 }, confidence: 0.8 }));
eq("request posts to the configured endpoint", current.url, "http://classifier.test/v1/systemone");
eq("request sends the model id", sent.model, "stub-m");
eq("request sends the state", sent.state.prompt, "x");
eq("request sends the choice question verbatim", JSON.stringify(sent.questions.q1), JSON.stringify({ type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } }));
eq("request carries the bearer key", current.headers?.Authorization, "Bearer secret");
eq("result carries provider identity", `${result.api}|${result.provider}|${result.model}`, "typesafe-system-one|myjev|stub-m");
eq("result carries a timestamp", typeof result.timestamp, "number");

// choice: a missing choice falls back to the argmax probability; a missing
// confidence gets the (n * peak - 1) / (n - 1) formula.
current = { calls: 0, body: { answers: { q1: { type: "choice", probabilities: { a: 0.3, b: 0.7 } } } } };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("missing choice is the argmax probability", result.answers.q1.choice, "b");
eq("missing confidence uses the peak formula", result.answers.q1.confidence, 0.3999999999999999);

// bool: translated to a yes/no choice on the wire, mapped back to a bool.
({ result, sent } = await run({ q2: { type: "bool", instructions: "is it", criteria: { true: "yes really", false: "no" } } }));
eq("bool question is sent as a yes/no choice", JSON.stringify(sent.questions.q2), JSON.stringify({ type: "choice", instructions: "is it", criteria: { yes: "yes really", no: "no" } }));
eq("bool answer maps probabilities.yes back", JSON.stringify(result.answers.q2), JSON.stringify({ type: "bool", probability: 0.9 }));

// bool: a native noul answer is accepted too.
current = { calls: 0, body: { answers: { q2: { type: "noul", noul: 0.8 } } } };
result = await classify(model, context({ q2: { type: "bool", instructions: "is it", criteria: { true: "y", false: "n" } } }), undefined);
eq("native noul answer is accepted", JSON.stringify(result.answers.q2), JSON.stringify({ type: "bool", probability: 0.8 }));

// score: indexed choice on the wire, expected value back.
({ result, sent } = await run({ q3: { type: "score", instructions: "rate", criteria: ["low", "mid", "high"] } }));
eq("score question is sent as an indexed choice", JSON.stringify(sent.questions.q3), JSON.stringify({ type: "choice", instructions: "rate", criteria: { 0: "low", 1: "mid", 2: "high" } }));
eq("score answer is the expected value", result.answers.q3.score, 1.5999999999999999);
eq("score confidence uses the peak formula", result.answers.q3.confidence, 0.5499999999999998);

// score: a native score answer is accepted too.
current = { calls: 0, body: { answers: { q3: { type: "score", score: 2, confidence: 0.9 } } } };
result = await classify(model, context({ q3: { type: "score", instructions: "rate", criteria: ["low", "mid", "high"] } }), undefined);
eq("native score answer is accepted", JSON.stringify(result.answers.q3), JSON.stringify({ type: "score", score: 2, confidence: 0.9 }));

// --- probabilities must be probabilities, not logits ---
// A probability outside [0, 1] errors; it must never flow into a verdict.
current = { calls: 0, body: { answers: { q1: { type: "choice", choice: "b", probabilities: { a: -0.5, b: 1.2 } } } } };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("probability above 1 errors", result.stopReason, "error");
current = { calls: 0, body: { answers: { q1: { type: "choice", choice: "a", probabilities: { a: 1.4, b: -0.2 } } } } };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("probability below 0 errors", result.stopReason, "error");

// bool/noul answers outside [0, 1] error too.
current = { calls: 0, body: { answers: { q2: { type: "noul", noul: 1.5 } } } };
result = await classify(model, context({ q2: { type: "bool", instructions: "is it", criteria: { true: "y", false: "n" } } }), undefined);
eq("noul above 1 errors", result.stopReason, "error");
current = { calls: 0, body: { answers: { q2: { type: "noul", noul: -0.5 } } } };
result = await classify(model, context({ q2: { type: "bool", instructions: "is it", criteria: { true: "y", false: "n" } } }), undefined);
eq("noul below 0 errors", result.stopReason, "error");

// score: label keys instead of index keys error — never a NaN score.
current = { calls: 0, body: { answers: { q3: { type: "choice", probabilities: { low: 0.8, high: 0.2 } } } } };
result = await classify(model, context({ q3: { type: "score", instructions: "rate", criteria: ["low", "mid", "high"] } }), undefined);
eq("label keys on a score question error", result.stopReason, "error");
eq("label-key score is never NaN", Number.isNaN(result.answers?.q3?.score), false);

// score: a missing index key errors instead of skipping it.
current = { calls: 0, body: { answers: { q3: { type: "choice", probabilities: { 0: 0.5, 2: 0.5 } } } } };
result = await classify(model, context({ q3: { type: "score", instructions: "rate", criteria: ["low", "mid", "high"] } }), undefined);
eq("a missing score index errors", result.stopReason, "error");

// score: a native answer outside the criteria range errors.
current = { calls: 0, body: { answers: { q3: { type: "score", score: 4.2, confidence: 0.9 } } } };
result = await classify(model, context({ q3: { type: "score", instructions: "rate", criteria: ["low", "mid", "high"] } }), undefined);
eq("native score above the criteria range errors", result.stopReason, "error");
current = { calls: 0, body: { answers: { q3: { type: "score", score: -0.5, confidence: 0.9 } } } };
result = await classify(model, context({ q3: { type: "score", instructions: "rate", criteria: ["low", "mid", "high"] } }), undefined);
eq("native score below the criteria range errors", result.stopReason, "error");

// score: sub-1 probability sums clamp confidence at 0 instead of going negative.
current = { calls: 0, body: { answers: { q3: { type: "choice", probabilities: { 0: 0.3, 1: 0.3, 2: 0.3 } } } } };
result = await classify(model, context({ q3: { type: "score", instructions: "rate", criteria: ["low", "mid", "high"] } }), undefined);
eq("sub-1 sum still answers", result.stopReason, "stop");
eq("sub-1 sum confidence is clamped at 0", result.answers.q3.confidence, 0);

// choice: an out-of-range confidence field is clamped, not passed through.
current = { calls: 0, body: { answers: { q1: { type: "choice", choice: "b", probabilities: { a: 0.3, b: 0.7 }, confidence: 1.4 } } } };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("choice confidence clamps to 1", result.answers.q1.confidence, 1);

// --- classify() failure modes ---
// Images on a text-only model are rejected without a request.
current = { calls: 0, body: {} };
result = await classify(model, { state: { prompt: "x" }, images: [{ type: "image", data: "aGk=", mimeType: "image/png" }], questions: {} }, undefined);
eq("images on a text-only model error", result.stopReason, "error");
eq("image rejection makes no request", current.calls, 0);

// Transient 503 retries once and succeeds.
current = { calls: 0, statuses: [503], body: { answers: { q1: { type: "choice", choice: "b", probabilities: { a: 0.3, b: 0.7 }, confidence: 0.8 } } } };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("transient 503 retries once and succeeds", `${result.stopReason}|${current.calls}`, "stop|2");

// A non-transient 400 does not retry.
current = { calls: 0, statuses: [400], body: {} };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("non-transient 400 errors without retry", `${result.stopReason}|${current.calls}`, "error|1");

// A network error does not retry and reports an error message.
current = { calls: 0, error: new Error("connection refused") };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("network error does not retry", current.calls, 1);
eq("network error stop reason", result.stopReason, "error");
eq("network error message present", typeof result.errorMessage, "string");

// A caller-aborted signal reports aborted.
current = { calls: 0, error: new Error("aborted") };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), { signal: AbortSignal.abort() });
eq("aborted signal stop reason", result.stopReason, "aborted");
eq("aborted signal does not retry", current.calls, 1);

// Malformed JSON errors without retry.
current = { calls: 0, statuses: [200] };
globalThis.fetch = async () => { current.calls++; return new Response("{ not json", { status: 200 }); };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("malformed json errors", result.stopReason, "error");
eq("malformed json does not retry", current.calls, 1);

// String probabilities are rejected.
globalThis.fetch = async (url, init) => {
	current.calls++;
	current.sent = init?.body ? JSON.parse(init.body) : undefined;
	if (current.error) throw current.error;
	const status = current.statuses?.length ? current.statuses.shift() : 200;
	return new Response(JSON.stringify(current.body ?? {}), { status, headers: { "Content-Type": "application/json" } });
};
current = { calls: 0, body: { answers: { q1: { type: "choice", choice: "a", probabilities: { a: "0.9", b: 0.1 }, confidence: 0.9 } } } };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("string probability errors", result.stopReason, "error");
eq("string probability does not retry", current.calls, 1);
eq("string probability message present", typeof result.errorMessage, "string");

// A missing answer for a question errors.
current = { calls: 0, body: { answers: {} } };
result = await classify(model, context({ q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } }), undefined);
eq("missing answer errors", result.stopReason, "error");

// --- classify() telemetry: one metadata-only event:"classify" JSONL line per call ---
const TELEMETRY_LOG = `${FAKE_HOME}/.pi/agent/telemetry.jsonl`;
const telemetry = await loadProvider("telemetry", {
	logFile: TELEMETRY_LOG,
	classifier: { provider: "myjev", url: "http://classifier.test/v1/systemone", model: "stub-m", key: "secret", timeoutMs: 5_000, retries: 1 },
});
const classifyTel = telemetry?.cfg?.classifiers?.["typesafe-system-one"]?.classify;
const readClassifyLog = async () => {
	for (let i = 0; i < 100; i++) {
		try {
			return readFileSync(TELEMETRY_LOG, "utf8").trim().split("\n")
				.map((line) => { try { return JSON.parse(line); } catch { return null; } });
		} catch { /* log not written yet */ }
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return [];
};
// Log writes are fire-and-forget: poll until at least n classify lines exist.
const waitForClassifyCount = async (n) => {
	for (let i = 0; i < 100; i++) {
		const entries = (await readClassifyLog()).filter((e) => e?.event === "classify");
		if (entries.length >= n) return entries;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return (await readClassifyLog()).filter((e) => e?.event === "classify");
};
const choiceQ = { q1: { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } } };

// A successful call appends one line with the call metadata — never prompt or state text.
current = { calls: 0, body: currentBody(choiceQ) };
let telResult = await classifyTel(model, context(choiceQ), { sessionId: "sess-42" });
eq("telemetry scenario classify succeeds", telResult.stopReason, "stop");
let telEntries = await waitForClassifyCount(1);
eq("one classify log line per call", telEntries.length, 1);
eq("classify log line carries sessionId", telEntries[0]?.sessionId, "sess-42");
eq("classify log line event", telEntries[0]?.event, "classify");
eq("classify log line provider", telEntries[0]?.provider, "myjev");
eq("classify log line model", telEntries[0]?.model, "stub-m");
eq("classify log line questionCount", telEntries[0]?.questionCount, 1);
eq("classify log line stopReason", telEntries[0]?.stopReason, "stop");
eq("classify log line latencyMs is numeric", typeof telEntries[0]?.latencyMs, "number");
eq("classify log line has ts", typeof telEntries[0]?.ts, "string");
eq("classify log line is metadata-only", ["questions", "state", "answers"].every((k) => !(k in (telEntries[0] ?? {}))), true);

// A call without options.sessionId omits the field instead of logging an empty one.
current = { calls: 0, body: currentBody(choiceQ) };
telResult = await classifyTel(model, context(choiceQ), undefined);
telEntries = await waitForClassifyCount(2);
eq("a call without sessionId logs one more line", telEntries.length, 2);
eq("classify log line omits sessionId when absent", !("sessionId" in (telEntries[1] ?? {})), true);

// A failed call is logged too, with its error stopReason.
current = { calls: 0, error: new Error("connection refused") };
telResult = await classifyTel(model, context(choiceQ), undefined);
telEntries = await waitForClassifyCount(3);
eq("a failed call logs its line", telEntries.length, 3);
eq("failed classify log line stopReason", telEntries[2]?.stopReason, "error");

// classifier.logCalls: false opts out of the telemetry entirely.
const quiet = await loadProvider("quiet", {
	logFile: TELEMETRY_LOG,
	classifier: { provider: "myjev", url: "http://classifier.test/v1/systemone", model: "stub-m", key: "secret", timeoutMs: 5_000, retries: 1, logCalls: false },
});
const classifyQuiet = quiet?.cfg?.classifiers?.["typesafe-system-one"]?.classify;
current = { calls: 0, body: currentBody(choiceQ) };
telResult = await classifyQuiet(model, context(choiceQ), undefined);
eq("logCalls false classify still succeeds", telResult.stopReason, "stop");
await new Promise((resolve) => setTimeout(resolve, 150));
telEntries = (await readClassifyLog()).filter((e) => e?.event === "classify");
eq("logCalls false writes no log line", telEntries.length, 3);

clearTimeout(timeline);
rmSync(FAKE_HOME, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
