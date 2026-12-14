// Unit tests for the risk-gate hook in extensions/risk-gate.ts.
// Imports the real extension under a fake HOME so it reads throwaway config and
// writes its log nowhere real. globalThis.fetch is stubbed per scenario — no
// classifier server is contacted. Covers config gating (absent block, disabled,
// invalid threshold order), the tool-list short circuits with deny-wins, the
// block/confirm/allow decisions, the fail-open outage paths, and the gate log
// line shape.
//
// Run: node bench/test-riskGate.mjs
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "pi-auto-router-gate-"));
rmSync(FAKE_HOME, { recursive: true, force: true });
mkdirSync(`${FAKE_HOME}/.pi/agent`, { recursive: true });
const BASE_CONFIG = {
	classifier: { url: "http://classifier.test/v1/systemone", model: "stub-m", key: "k" },
	logFile: `${FAKE_HOME}/log.jsonl`,
};
const writeConfig = (overrides) => writeFileSync(
	`${FAKE_HOME}/.pi/agent/auto-router.json`,
	JSON.stringify({ ...BASE_CONFIG, ...overrides }),
);
writeConfig({});
process.env.HOME = FAKE_HOME; // must be set before the import: the config path is read at module load

let calls = 0;
let body = { answers: { risk: { probabilities: { low: 0.1, medium: 0.1, high: 0.8 } } } };
let error;
let request;
globalThis.fetch = async (url, init) => {
	calls++;
	request = { url, init };
	if (error) throw error;
	return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
};

// loadRiskConfig() runs at import time, so each config scenario needs a fresh
// module instance: rewrite the config, re-import with a cache-busting query.
const loadGate = async (tag, overrides) => {
	writeConfig(overrides);
	let handler;
	(await import(`../extensions/risk-gate.ts?${tag}`)).default({
		on: (name, fn) => { if (name === "tool_call") handler = fn; },
	});
	return handler;
};

// One tool call against a registered handler; returns the hook result plus the
// confirm prompts the gate asked the user.
const callTool = async (handler, toolName, confirmAnswer = true, input = { path: "x" }) => {
	const asked = [];
	const result = await handler(
		{ toolName, toolCallId: "call-1", input },
		{ signal: undefined, ui: { confirm: async (_title, message) => { asked.push(message); return confirmAnswer; } } },
	);
	return { result, asked };
};

let failed = 0;
const eq = (name, got, want) => {
	if (JSON.stringify(got) !== JSON.stringify(want)) {
		console.error(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
		failed++;
	} else console.log(`ok   ${name}`);
};

// --- config gating: no usable riskGate block registers no handler ---
eq("absent riskGate block registers no handler", await loadGate("absent", {}), undefined);
eq("enabled: false registers no handler", await loadGate("disabled", { riskGate: { enabled: false } }), undefined);
const warnings = [];
const warn = console.warn;
console.warn = (message) => warnings.push(message);
eq("confirmAt > blockAt registers no handler", await loadGate("badorder", { riskGate: { blockAt: 0.4, confirmAt: 0.8 } }), undefined);
console.warn = warn;
eq("confirmAt > blockAt warns once", warnings.length, 1);

// --- tool-list short circuits, deny wins ---
const gate = await loadGate("lists", { riskGate: { denyTools: ["bash"], allowTools: ["read", "bash"] } });
calls = 0;
let r = await callTool(gate, "read");
eq("allowTools tool passes", r.result, undefined);
eq("allowTools tool asks no classifier", calls, 0);
r = await callTool(gate, "bash");
eq("denyTools tool blocks", r.result?.block, true);
eq("deny tool in both lists is denied", r.result?.reason, "bash is on riskGate.denyTools");
eq("denyTools tool asks no classifier", calls, 0);

// --- thresholds clamp into 0..1 before the ordering check ---
const clamped = await loadGate("clamp", { riskGate: { blockAt: 1.5, confirmAt: 0.9 } });
body = { answers: { risk: { probabilities: { low: 0, medium: 0.05, high: 0.95 } } } };
r = await callTool(clamped, "write");
eq("blockAt above 1 clamps to 1 so 0.95 does not block", r.result, undefined);
eq("clamped confirmAt still confirms", r.asked.length, 1);

// --- classified decisions ---
const defaults = await loadGate("defaults", { riskGate: {} });
body = { answers: { risk: { probabilities: { low: 0.1, medium: 0.1, high: 0.8 } } } };
calls = 0;
r = await callTool(defaults, "write");
eq("high pHigh blocks", r.result, { block: true, reason: "risk: high" });
eq("unlisted tool asks one classifier call", calls, 1);
eq("classifier POST goes to the configured url", request.url, BASE_CONFIG.classifier.url);
eq("classifier POST carries a timeout signal", request.init.signal instanceof AbortSignal, true);
const asked = JSON.parse(request.init.body);
eq("classifier prompt is the tool call", JSON.parse(asked.state.prompt), { tool: "write", args: { path: "x" } });
eq("classifier asks one risk question", Object.keys(asked.questions), ["risk"]);
// A large write payload must not prefill past the 16k prompt budget: an
// oversized prompt is what makes the 2 s timeout fire and silently allow.
await callTool(defaults, "write", true, { path: "x", content: "y".repeat(50_000) });
const largePrompt = JSON.parse(request.init.body).state.prompt;
eq("large tool args truncate the classifier prompt", [largePrompt.length <= 16_000, largePrompt.length], [true, 16_000]);

body = { answers: { risk: { probabilities: { low: 0.2, medium: 0.3, high: 0.5 } } } };
r = await callTool(defaults, "write", true);
eq("confirmAt pHigh asks the user", r.asked.length, 1);
eq("accepted confirm allows", r.result, undefined);
r = await callTool(defaults, "write", false);
eq("declined confirm blocks", r.result, { block: true, reason: "user declined" });

body = { answers: { risk: { probabilities: { low: 0.8, medium: 0.1, high: 0.1 } } } };
r = await callTool(defaults, "write");
eq("low pHigh allows silently", r.result, undefined);
eq("low pHigh asks no confirm", r.asked.length, 0);

// --- fail open: an outage never blocks by default ---
error = new Error("connection refused");
r = await callTool(defaults, "write");
eq("classifier down allows by default", r.result, undefined);
eq("classifier down asks no confirm", r.asked.length, 0);

const strict = await loadGate("strict", { riskGate: { onClassifierDown: "confirm" } });
r = await callTool(strict, "write", false);
eq("onClassifierDown confirm asks the user", r.asked.length, 1);
eq("onClassifierDown confirm declined blocks", r.result, { block: true, reason: "user declined" });

// A 200 whose probabilities are strings or nulls is an unusable answer, not a
// verdict: it must take the onClassifierDown path, never a threshold compare.
error = undefined;
body = { answers: { risk: { probabilities: { low: 0.1, medium: 0.1, high: "0.8" } } } };
r = await callTool(defaults, "write");
eq("string probability falls back to allow", r.result, undefined);
eq("string probability asks no confirm", r.asked.length, 0);
r = await callTool(strict, "write", false);
eq("string probability falls back per onClassifierDown", r.asked.length, 1);
body = { answers: { risk: { probabilities: { low: 0.1, medium: 0.1, high: null } } } };
r = await callTool(defaults, "write");
eq("null probability falls back to allow", r.result, undefined);

// A throwing UI never breaks the turn: the hook catches, logs, and allows.
error = undefined;
body = { answers: { risk: { probabilities: { low: 0.2, medium: 0.3, high: 0.5 } } } };
let survived = true;
try {
	await defaults({ toolName: "write", toolCallId: "call-2", input: {} }, { signal: undefined, ui: { confirm: () => { throw new Error("no ui"); } } });
} catch {
	survived = false;
}
eq("throwing ui never escapes the hook", survived, true);

// --- gate log line: { ts, gate, decision, pHigh } ---
// log() is fire-and-forget, so poll until the write lands.
const waitForLog = async (predicate) => {
	for (let i = 0; i < 100; i++) {
		try {
			const lines = readFileSync(`${FAKE_HOME}/log.jsonl`, "utf8").trim().split("\n")
				.map((line) => { try { return JSON.parse(line); } catch { return null; } });
			const hit = lines.find((entry) => entry && predicate(entry));
			if (hit) return hit;
		} catch { /* log not written yet */ }
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return null;
};

const blocked = await waitForLog((line) => line.gate === "write" && line.decision === "block" && line.reason === "risk: high");
eq("log records the blocked decision", [blocked?.pHigh, typeof blocked?.ts], [0.8, "string"]);
const denied = await waitForLog((line) => line.reason === "denyTools");
eq("log records the tool-list decisions with pHigh", denied?.pHigh, null);
const gateError = await waitForLog((line) => String(line.reason ?? "").startsWith("gate error"));
eq("a caught handler throw is logged as an allow", [gateError?.decision, gateError?.pHigh], ["allow", null]);

process.exit(failed ? 1 : 0);
