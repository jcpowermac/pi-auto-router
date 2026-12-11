// Unit tests for classifyTurn() and the routingdecision in extensions/auto-router.ts.
// Imports the real extension under a fake HOME so it reads throwaway config and
// writes its log nowhere real. globalThis.fetch is stubbed per scenario — no
// classifier server is contacted. The regression this guards: a 200 body that
// omits the judgment answer must terminate within the retry bound instead of
// looping forever (review round 3).
//
// Run: node bench/test-classifyTurn.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { rmSync } from "node:fs";

const FAKE_HOME = "/tmp/pi-auto-router-test-home";
rmSync(FAKE_HOME, { recursive: true, force: true });
mkdirSync(`${FAKE_HOME}/.pi/agent`, { recursive: true });
writeFileSync(`${FAKE_HOME}/.pi/agent/auto-router.json`, JSON.stringify({
	provider: "testprov",
	models: {
		workhorse: "testprov/workhorse-m",
		strong: "testprov/strong-m",
		researcher: "testprov/researcher-m",
		auditor: "testprov/auditor-m",
	},
	classifier: { url: "http://classifier.test/v1/systemone", model: "stub-m", key: "k", timeoutMs: 5_000, retries: 1 },
	threshold: 0.5,
	logFile: `${FAKE_HOME}/log.jsonl`,
}));
process.env.HOME = FAKE_HOME; // must be set before the import: loadConfig reads it

const scenarios = {
	fullThreeAnswers: { calls: 0, body: { answers: {
		complexity: { probabilities: { complex: 0.2 } },
		research: { probabilities: { web_research: 0.1 } },
		judgment: { probabilities: { judgment: 0.9 } },
	} } },
	missingJudgment: { calls: 0, body: { answers: {
		complexity: { probabilities: { complex: 0.1 } },
		research: { probabilities: { web_research: 0.1 } },
	} } },
	connectionError: { calls: 0, error: new Error("connection refused") },
};
let current;
globalThis.fetch = async () => {
	current.calls++;
	if (current.error) throw current.error;
	return new Response(JSON.stringify(current.body), { status: 200, headers: { "Content-Type": "application/json" } });
};

const { default: factory } = await import("../extensions/auto-router.ts");
let registered;
factory({ registerVirtualModel: (def) => (registered = def) });
if (!registered?.route) { console.error("FAIL: virtual model not registered"); process.exit(1); }

const registry = {
	find: (provider, id) => (id.endsWith("-missing") ? undefined : { provider, id }),
};
const request = (messages = [{ role: "user", content: "judge this" }], level = "low") => ({
	reason: "user", thinkingLevel: level, messages, signal: undefined, state: undefined,
});
const route = async (...args) => {
	const { model, state } = await registered.route(request(...args), { modelRegistry: registry });
	return { routed: model.provider + "/" + model.id, source: state.source, pJudgment: state.pJudgment };
};

const timeline = setTimeout(() => { console.error("FAIL: classifyTurn never terminated (infinite loop)"); process.exit(1); }, 20_000);
let failed = 0;
const eq = (name, got, want) => {
	if (got !== want) { console.error(`FAIL ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); failed++; }
	else console.log(`ok   ${name}`);
};

current = scenarios.fullThreeAnswers;
let r = await route();
eq("judgment prompt routes to the auditor", r.routed, "testprov/auditor-m");
eq("judgment state recorded", r.source === "classifier" && r.pJudgment === 0.9, true);
eq("one classifier call for a complete answer", scenarios.fullThreeAnswers.calls, 1);

current = scenarios.missingJudgment;
r = await route();
eq("missing judgment terminates via partial verdict (no hang)", r.routed, "testprov/workhorse-m");
eq("missing judgment retries exactly once then proceeds", scenarios.missingJudgment.calls, 2);
eq("partial verdict has no pJudgment", r.pJudgment, null);

current = scenarios.connectionError;
r = await route();
eq("classifier down falls back to the level map", r.routed, "testprov/workhorse-m");
eq("fallback source recorded", r.source, "fallback");

// Escalation beats judgment: a judgment prompt at max goes to the strong model.
current = scenarios.fullThreeAnswers;
r = await route([{ role: "user", content: "audit this please" }], "max");
eq("escalated judgment routes to the strong model", r.routed, "testprov/strong-m");

// Catalog degrade: strong model missing -> workhorse via the chain.
const complexBody = { answers: { complexity: { probabilities: { complex: 0.95 } }, research: { probabilities: { web_research: 0.1 } }, judgment: { probabilities: { judgment: 0.1 } } } };
current = { calls: 0, body: complexBody };
const { model: chained } = await registered.route(
	{ reason: "user", thinkingLevel: "low", messages: [{ role: "user", content: "hard refactor" }], signal: undefined, state: undefined },
	{ modelRegistry: { find: (provider, id) => (id === "strong-m" ? undefined : { provider, id }) } },
);
eq("strong model missing degrades to the workhorse", chained.provider + "/" + chained.id, "testprov/workhorse-m");

// --- turn-length escalation ---
current = scenarios.fullThreeAnswers;
const longTurn = [{ role: "user", content: "big task" }];
for (let i = 0; i < 12; i++) { longTurn.push({ role: "assistant", content: "a" }, { role: "toolResult", content: "r" }); }
const contRequest = (prev, msgs = longTurn) => ({
	reason: "continuation", thinkingLevel: "low", messages: msgs, signal: undefined, state: { pComplex: 0.1, pResearch: 0.1, pJudgment: 0.1, model: "testprov/workhorse-m", source: "classifier" },
	previous: prev,
});
let esc = await registered.route(contRequest({ model: { provider: "testprov", id: "workhorse-m" }, thinkingLevel: "low" }), { modelRegistry: registry });
eq("long workhorse turn escalates to the strong model", esc.model.provider + "/" + esc.model.id, "testprov/strong-m");

esc = await registered.route(contRequest({ model: { provider: "testprov", id: "auditor-m" }, thinkingLevel: "low" }), { modelRegistry: registry });
eq("long auditor turn is exempt from escalation", esc.model.provider + "/" + esc.model.id, "testprov/auditor-m");

const shortTurn = [{ role: "user", content: "small task" }, { role: "assistant", content: "a" }, { role: "toolResult", content: "r" }];
esc = await registered.route(contRequest({ model: { provider: "testprov", id: "workhorse-m" }, thinkingLevel: "low" }, shortTurn), { modelRegistry: registry });
eq("short workhorse turn stays sticky", esc.model.provider + "/" + esc.model.id, "testprov/workhorse-m");

const nineAnswers = [{ role: "user", content: "task" }];
for (let i = 0; i < 9; i++) { nineAnswers.push({ role: "assistant", content: "a" }, { role: "toolResult", content: "r" }); }
esc = await registered.route(contRequest({ model: { provider: "testprov", id: "workhorse-m" }, thinkingLevel: "low" }, nineAnswers), { modelRegistry: registry });
eq("9 answers stay sticky (default threshold 10)", esc.model.provider + "/" + esc.model.id, "testprov/workhorse-m");

// Exactly-10 boundary (default threshold): the 10th reply still runs on the
// small model; the NEXT request (count 10) escalates.
current = scenarios.fullThreeAnswers;
const tenAnswers = [{ role: "user", content: "task" }];
for (let i = 0; i < 10; i++) { tenAnswers.push({ role: "assistant", content: "a" }, { role: "toolResult", content: "r" }); }
esc = await registered.route(contRequest({ model: { provider: "testprov", id: "workhorse-m" }, thinkingLevel: "low" }, tenAnswers), { modelRegistry: registry });
eq("exactly-10 answers escalate (boundary)", esc.model.provider + "/" + esc.model.id, "testprov/strong-m");

// Steering after the flip keeps the turn on strong: the escalated state must
// carry model=strong, and a steering request reusing it routes there.
current = scenarios.fullThreeAnswers;
const escResult = await registered.route(contRequest({ model: { provider: "testprov", id: "workhorse-m" }, thinkingLevel: "low" }, longTurn), { modelRegistry: registry });
eq("escalation updates state.model", escResult.state.model, "testprov/strong-m");
const steerResult = await registered.route({
	reason: "user", thinkingLevel: "low",
	messages: [{ role: "user", content: "task" }, { role: "assistant", content: "a" }, { role: "toolResult", content: "r" }, { role: "user", content: "try harder" }],
	signal: undefined, state: escResult.state,
}, { modelRegistry: registry });
eq("steering after the flip stays on the strong model", steerResult.model.provider + "/" + steerResult.model.id, "testprov/strong-m");

clearTimeout(timeline);
rmSync(FAKE_HOME, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
