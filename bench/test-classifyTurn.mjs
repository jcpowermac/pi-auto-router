// Unit tests for classifyTurn() and the routing decision in extensions/auto-router.ts.
// Imports the real extension under a fake HOME so it reads throwaway config and
// writes its log nowhere real. globalThis.fetch is stubbed per scenario — no
// classifier server is contacted. The regression this guards: a 200 body that
// omits the judgment answer must terminate within the retry bound instead of
// looping forever (review round 3).
//
// Run: node bench/test-classifyTurn.mjs
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "pi-auto-router-test-"));
rmSync(FAKE_HOME, { recursive: true, force: true });
mkdirSync(`${FAKE_HOME}/.pi/agent`, { recursive: true });
const BASE_CONFIG = {
	provider: "testprov",
	models: {
		workhorse: "testprov/workhorse-m",
		strong: "testprov/strong-m",
		researcher: "testprov/researcher-m",
		auditor: "testprov/auditor-m",
	},
	classifier: { url: "http://classifier.test/v1/systemone", model: "stub-m", key: "k", timeoutMs: 5_000, retries: 1 },
	threshold: 0.5,
};
// Each config scenario gets its own log file so decision-log assertions and
// budget counts cannot see routes written by another scenario.
const writeConfig = (overrides = {}, logName = "log.jsonl") => writeFileSync(
	`${FAKE_HOME}/.pi/agent/auto-router.json`,
	JSON.stringify({ ...BASE_CONFIG, logFile: `${FAKE_HOME}/${logName}`, ...overrides }),
);
writeConfig();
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
	researchAnswer: { calls: 0, body: { answers: {
		complexity: { probabilities: { complex: 0.1 } },
		research: { probabilities: { web_research: 0.9 } },
		judgment: { probabilities: { judgment: 0.1 } },
	} } },
	plainAnswer: { calls: 0, body: { answers: {
		complexity: { probabilities: { complex: 0.1 } },
		research: { probabilities: { web_research: 0.1 } },
		judgment: { probabilities: { judgment: 0.1 } },
	} } },
};
let current;
globalThis.fetch = async (_url, init) => {
	current.calls++;
	current.sent = init?.body ? JSON.parse(init.body) : undefined;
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
const routeVia = async (reg, ...args) => {
	const { model, state } = await reg.route(request(...args), { modelRegistry: registry });
	return { routed: model.provider + "/" + model.id, source: state.source, pJudgment: state.pJudgment, model: state.model, tags: state.tags };
};
const route = (...args) => routeVia(registered, ...args);
// loadConfig() runs at import time, so a second config scenario needs a fresh
// module instance: rewrite the config, re-import with a cache-busting query.
const loadExtension = async (tag, overrides) => {
	writeConfig(overrides, `log-${tag}.jsonl`);
	let reg;
	(await import(`../extensions/auto-router.ts?${tag}`)).default({ registerVirtualModel: (def) => (reg = def) });
	return reg;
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

// A 200 whose probabilities are not numbers must count as missing answers
// (the same guard the risk gate got), not flow a string into the tier decision.
current = { calls: 0, body: { answers: {
	complexity: { probabilities: { complex: "0.9" } },
	research: { probabilities: { web_research: 0.1 } },
	judgment: { probabilities: { judgment: 0.1 } },
} } };
r = await route();
eq("a string probability retries exactly once then falls back", current.calls, 2);
eq("a string probability falls back to the level map", r.source, "fallback");
eq("a string probability leaves no verdict in state", r.pJudgment, null);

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

// --- guardrail tags (multi-label, config-gated) ---
// loadConfig() runs at import time, so each tags shape needs its own extension.
const TAG_LIST = ["touches_auth", "touches_database", "docs_only"];
const taggedBody = { answers: {
	complexity: { probabilities: { complex: 0.1 } },
	research: { probabilities: { web_research: 0.1 } },
	judgment: { probabilities: { judgment: 0.1 } },
	touches_auth: { probabilities: { yes: 0.9 } },
	touches_database: { probabilities: { yes: 0.4 } },
	docs_only: { probabilities: { yes: 0.5 } },
} };
const readLogLines = async (logName) => {
	for (let i = 0; i < 100; i++) {
		try {
			return readFileSync(`${FAKE_HOME}/${logName}`, "utf8").trim().split("\n")
				.map((line) => { try { return JSON.parse(line); } catch { return null; } });
		} catch { /* log not written yet */ }
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return [];
};

// (a) Full answers: tags map yes/no at the threshold and land in state and log.
const tagged = await loadExtension("cfg-tags", { tags: { enabled: true, list: TAG_LIST } });
eq("tags config registers the router", typeof tagged?.route, "function");
current = { calls: 0, body: taggedBody };
r = await routeVia(tagged, [{ role: "user", content: "small fix" }], "low");
eq("tag answers map yes/no at the threshold", JSON.stringify(r.tags), JSON.stringify({ touches_auth: "yes", touches_database: "no", docs_only: "yes" }));
eq("tagged verdict makes exactly one classifier call", current.calls, 1);
const taggedEntry = (await readLogLines("log-cfg-tags.jsonl")).find((entry) => entry?.routed === "testprov/workhorse-m");
eq("fresh-turn log entry carries tags", JSON.stringify(taggedEntry?.tags), JSON.stringify({ touches_auth: "yes", touches_database: "no", docs_only: "yes" }));

// (b) No tag answers: all "unknown", no retry, the classifier still routes.
current = { calls: 0, body: { answers: {
	complexity: { probabilities: { complex: 0.9 } },
	research: { probabilities: { web_research: 0.1 } },
	judgment: { probabilities: { judgment: 0.1 } },
} } };
r = await routeVia(tagged, [{ role: "user", content: "hard refactor" }], "low");
eq("missing tag answers degrade to unknown", JSON.stringify(r.tags), JSON.stringify({ touches_auth: "unknown", touches_database: "unknown", docs_only: "unknown" }));
eq("missing tag answers trigger no retry", current.calls, 1);
eq("missing tag answers keep the classifier source", r.source, "classifier");

// (c) Back-compat: no tags block -> no tags field anywhere, routes unchanged.
current = { calls: 0, body: taggedBody };
r = await route();
eq("no tags block: fresh route unchanged", r.routed, "testprov/workhorse-m");
eq("no tags block leaves state without tags", r.tags, undefined);
const plainEntry = (await readLogLines("log.jsonl")).find((entry) => entry?.routed === "testprov/workhorse-m" && entry.promptChars);
eq("no tags block leaves the log line without tags", plainEntry !== undefined && !("tags" in plainEntry), true);

// (d) Unknown tag names: warn once and disable tags; the router still registers.
const tagWarns = [];
const originalWarn = console.warn;
console.warn = (...args) => tagWarns.push(args.join(" "));
const badTags = await loadExtension("cfg-tags-bad", { tags: { enabled: true, list: ["not_a_tag"] } });
console.warn = originalWarn;
eq("unknown tag names still register the router", typeof badTags?.route, "function");
eq("unknown tag names warn once", tagWarns.filter((w) => w.includes("not_a_tag")).length, 1);
current = { calls: 0, body: taggedBody };
r = await routeVia(badTags, [{ role: "user", content: "small fix" }], "low");
eq("empty tag list after filtering disables tags", r.tags, undefined);

// (e) Classifier down with tags enabled: fallback route, no tags anywhere.
current = { calls: 0, error: new Error("connection refused") };
r = await routeVia(tagged, [{ role: "user", content: "small fix" }], "low");
eq("classifier down with tags falls back to the level map", r.routed, "testprov/workhorse-m");
eq("classifier down leaves state without tags", r.tags, undefined);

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

// --- frontier config block ---
// Back-compat contract: no `frontier` key means byte-identical old behavior.
current = scenarios.fullThreeAnswers;
r = await route();
eq("no frontier block: fresh route unchanged", r.routed, "testprov/auditor-m");

// A malformed optional block must never take the whole router offline: any
// shape but an object naming a "provider/model-id" model means "no frontier
// tier", warns, and registers normally.
const badFrontier = await loadExtension("cfg2", { frontier: { model: "no-provider-prefix" } });
eq("frontier model without a slash still registers", typeof badFrontier?.route, "function");
r = await routeVia(badFrontier, [{ role: "user", content: "ship it" }], "max");
eq("frontier model without a slash leaves max on the strong rung", r.routed, "testprov/strong-m");

const nullFrontier = await loadExtension("cfg2b", { frontier: null });
eq("frontier: null registers the router", typeof nullFrontier?.route, "function");
r = await routeVia(nullFrontier, [{ role: "user", content: "ship it" }], "max");
eq("frontier: null routes max to the strong rung", r.routed, "testprov/strong-m");

const emptyFrontier = await loadExtension("cfg2c", { frontier: {} });
eq("frontier: {} registers the router", typeof emptyFrontier?.route, "function");

const defaultFrontier = await loadExtension("cfg3", { frontier: { model: "testprov/frontier-m" } });
eq("frontier block with only a model registers", typeof defaultFrontier?.route, "function");

// --- two-rung escalation cascade ---
// One model tag per assistant message, in order. The frontier rung counts only
// strong-model answers, so a marathon fixture must tag them; omitting the list
// keeps the untagged shape, and untagged answers never count as strong work.
const turnTags = (count, model) => Array.from({ length: count }, () => ({ provider: "testprov", model }));
const turnMessages = (answers, modelPerAnswer) => {
	const messages = [{ role: "user", content: "big task" }];
	for (let i = 0; i < answers; i++) {
		const tag = modelPerAnswer?.[i];
		messages.push({ role: "assistant", content: "a", ...(tag ? { provider: tag.provider, model: tag.model } : {}) }, { role: "toolResult", content: "r" });
	}
	return messages;
};
const contVia = (reg, stickyId, answers, modelRegistry = registry, modelPerAnswer) => reg.route({
	reason: "continuation", thinkingLevel: "low", messages: turnMessages(answers, modelPerAnswer), signal: undefined,
	state: { pComplex: 0.1, pResearch: 0.1, pJudgment: 0.1, model: `testprov/${stickyId}`, source: "classifier" },
	previous: { model: { provider: "testprov", id: stickyId }, thinkingLevel: "low" },
}, { modelRegistry });
const routedTo = (result) => result.model.provider + "/" + result.model.id;
const waitForLogNote = async (logName, prefix) => {
	for (let i = 0; i < 100; i++) {
		try {
			const lines = readFileSync(`${FAKE_HOME}/${logName}`, "utf8").trim().split("\n")
				.map((line) => { try { return JSON.parse(line); } catch { return null; } });
			const hit = lines.find((entry) => String(entry?.note ?? "").startsWith(prefix));
			if (hit) return hit;
		} catch { /* log not written yet */ }
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return null;
};
// Poll the decision log until one entry matches a predicate (log writes are fire-and-forget).
const waitForLogEntry = async (logName, predicate) => {
	for (let i = 0; i < 100; i++) {
		const hit = (await readLogLines(logName)).find(predicate);
		if (hit) return hit;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return null;
};

// Defaults (50/300/2): the frontier rung is a strong-model marathon backstop,
// so 20 answers still escalate only as far as the strong rung, and 50 strong
// answers reach the frontier.
let esc2 = await contVia(defaultFrontier, "workhorse-m", 20);
eq("default frontier threshold: 20 answers stop at the strong rung", routedTo(esc2), "testprov/strong-m");
esc2 = await contVia(defaultFrontier, "workhorse-m", 49);
eq("default frontier threshold: 49 answers stay on the strong rung", routedTo(esc2), "testprov/strong-m");
esc2 = await contVia(defaultFrontier, "strong-m", 50, registry, turnTags(50, "strong-m"));
eq("default frontier threshold: 50 strong answers reach the frontier", routedTo(esc2), "testprov/frontier-m");

// afterRequests: 0 disables the frontier rung, like escalateAfterRequests: 0.
const frontierOff = await loadExtension("cfg14", { frontier: { model: "testprov/frontier-m", afterRequests: 0 } });
esc2 = await contVia(frontierOff, "strong-m", 50, registry, turnTags(50, "strong-m"));
eq("frontier.afterRequests 0 disables the frontier rung", routedTo(esc2), "testprov/strong-m");

// --- strong-scoped count rung (2026-12-16 incident) ---
// Only strong-model answers count toward frontier.afterRequests: a long
// workhorse turn neither promotes nor blocks the strong rung, and a turn that
// hopped to strong with a handful of strong answers never promotes however
// many workhorse answers it drags behind it.
const countRung = await loadExtension("cfg-count", { frontier: { model: "testprov/frontier-m", afterRequests: 20 } });
esc2 = await contVia(countRung, "workhorse-m", 25);
eq("count rung: 25 workhorse answers reach only the strong rung", routedTo(esc2), "testprov/strong-m");
esc2 = await contVia(countRung, "strong-m", 25);
eq("count rung: 25 untagged answers on strong stay sticky", routedTo(esc2), "testprov/strong-m");
esc2 = await contVia(countRung, "strong-m", 19, registry, turnTags(19, "strong-m"));
eq("count rung: 19 strong answers do not fire", routedTo(esc2), "testprov/strong-m");
esc2 = await contVia(countRung, "strong-m", 20, registry, turnTags(20, "strong-m"));
eq("count rung: 20 strong answers reach the frontier", routedTo(esc2), "testprov/frontier-m");

// Incident replay: 18 workhorse answers, loopGate hopped to strong, then 7
// strong answers. 25 total tripped the old flat count and burned a frontier
// slot on a 400 (missing thought_signature); 7 strong answers < 20, so it
// stays on strong.
const incidentReplay = await countRung.route({
	reason: "continuation", thinkingLevel: "low", signal: undefined,
	messages: turnMessages(25, [...turnTags(18, "workhorse-m"), ...turnTags(7, "strong-m")]),
	state: { pComplex: 0.1, pResearch: 0.1, pJudgment: 0.1, model: "testprov/strong-m", source: "classifier" },
	previous: { model: { provider: "testprov", id: "strong-m" }, thinkingLevel: "low" },
}, { modelRegistry: registry });
eq("incident replay: 18 workhorse + 7 strong answers stay on strong", routedTo(incidentReplay), "testprov/strong-m");

// Post-12/18 shape: workhorse == strong (GLM). A long turn there must not
// "escalate" to the model it is already on; it waits for the frontier rung.
const glmShape = await loadExtension("cfg4", {
	models: { workhorse: "testprov/strong-m", strong: "testprov/strong-m", researcher: "testprov/researcher-m", auditor: "testprov/auditor-m" },
	frontier: { model: "testprov/frontier-m", afterRequests: 50 },
});
esc2 = await contVia(glmShape, "strong-m", 10);
eq("long GLM turn does not self-escalate", routedTo(esc2), "testprov/strong-m");
esc2 = await contVia(glmShape, "strong-m", 50, registry, turnTags(50, "strong-m"));
eq("long GLM turn reaches the frontier at its threshold", routedTo(esc2), "testprov/frontier-m");
const glmState = (await contVia(glmShape, "strong-m", 50, registry, turnTags(50, "strong-m"))).state;
eq("frontier escalation carries its model into state", glmState.model, "testprov/frontier-m");

const cascade = await loadExtension("cfg5", { frontier: { model: "testprov/frontier-m", afterRequests: 50 } });
esc2 = await contVia(cascade, "workhorse-m", 10);
eq("workhorse turn still escalates to strong first", routedTo(esc2), "testprov/strong-m");
esc2 = await contVia(cascade, "strong-m", 50, registry, turnTags(50, "strong-m"));
eq("a strong marathon reaches the frontier past its threshold", routedTo(esc2), "testprov/frontier-m");
esc2 = await contVia(cascade, "auditor-m", 20);
eq("long auditor turn is exempt from the frontier rung", routedTo(esc2), "testprov/auditor-m");

// frontier.afterRequests below the strong rung: each rung fires on its own
// threshold, and the frontier rung is still evaluated first.
const lowFrontier = await loadExtension("cfg6", {
	escalateAfterRequests: 5,
	frontier: { model: "testprov/frontier-m", afterRequests: 8 },
});
esc2 = await contVia(lowFrontier, "workhorse-m", 7);
eq("below the frontier threshold the strong rung still fires", routedTo(esc2), "testprov/strong-m");
esc2 = await contVia(lowFrontier, "strong-m", 8, registry, turnTags(8, "strong-m"));
eq("frontier threshold below the strong rung fires on strong answers", routedTo(esc2), "testprov/frontier-m");

// Same order with the default strong rung (10): at 8 answers only the frontier
// rung qualifies, and at 7 both rungs are below threshold so nothing fires.
const frontierBelowDefaultStrong = await loadExtension("cfg8", {
	frontier: { model: "testprov/frontier-m", afterRequests: 8 },
});
esc2 = await contVia(frontierBelowDefaultStrong, "strong-m", 8, registry, turnTags(8, "strong-m"));
eq("frontier rung fires on strong answers below the default strong rung", routedTo(esc2), "testprov/frontier-m");
esc2 = await contVia(frontierBelowDefaultStrong, "workhorse-m", 7);
eq("below both thresholds the turn stays sticky", routedTo(esc2), "testprov/workhorse-m");

// --- monthly frontier budget cap ---
// The cap counts this month's frontier routes in the decision log (150 by
// default: $300 / $2). A capped attempt stays free-tier and says so.
const glmModels = { workhorse: "testprov/strong-m", strong: "testprov/strong-m", researcher: "testprov/researcher-m", auditor: "testprov/auditor-m" };
const budgetShape = await loadExtension("cfg9", {
	models: glmModels,
	frontier: { model: "testprov/frontier-m", afterRequests: 20 },
});
const thisMonth = new Date().toISOString().slice(0, 7);
const lastMonthDate = new Date();
lastMonthDate.setUTCDate(1);
lastMonthDate.setUTCMonth(lastMonthDate.getUTCMonth() - 1);
const lastMonth = lastMonthDate.toISOString().slice(0, 7);
// shortcut: re-seeds assume the sticky branch awaits no I/O, so no queued append can land after the seed — flush the log first if that path ever awaits.
const seedFrontierLog = (count, badLines = 0, monthPrefix = thisMonth, logName = "log-cfg9.jsonl") => {
	const lines = [];
	for (let i = 0; i < count; i++) lines.push(JSON.stringify({ ts: `${monthPrefix}-05T10:00:00.000Z`, routed: "testprov/frontier-m", source: "classifier" }));
	for (let i = 0; i < badLines; i++) lines.push('{"ts": "truncated');
	writeFileSync(`${FAKE_HOME}/${logName}`, lines.join("\n") + "\n");
};

seedFrontierLog(150, 1);
let esc3 = await contVia(budgetShape, "strong-m", 20, registry, turnTags(20, "strong-m"));
eq("capped frontier attempt stays on the sticky model", routedTo(esc3), "testprov/strong-m");
const capEntry = await waitForLogNote("log-cfg9.jsonl", "frontier budget cap reached");
eq("capped attempt logs the cap note", capEntry?.note, "frontier budget cap reached");
eq("cap note is a state decision", capEntry?.source, "state");

// Same cap on a shape whose strong rung is real: the blocked frontier rung
// must fall through to the strong model, not just back to sticky.
const workhorseCapped = await loadExtension("cfg11", { frontier: { model: "testprov/frontier-m", afterRequests: 20 } });
seedFrontierLog(150, 0, thisMonth, "log-cfg11.jsonl");
esc3 = await contVia(workhorseCapped, "workhorse-m", 20, registry, turnTags(20, "strong-m"));
eq("capped frontier attempt falls through to the strong rung", routedTo(esc3), "testprov/strong-m");

seedFrontierLog(149);
esc3 = await contVia(budgetShape, "strong-m", 20, registry, turnTags(20, "strong-m"));
eq("one frontier route under the cap still escalates", routedTo(esc3), "testprov/frontier-m");
// A capped marathon says so once per turn, not once per request: the state
// carries frontierCapNoted from the first blocked attempt on.
const cappedTurn = await loadExtension("cfg16", { models: glmModels, frontier: { model: "testprov/frontier-m", afterRequests: 20 } });
seedFrontierLog(150, 0, thisMonth, "log-cfg16.jsonl");
const countLogNotes = (logName, prefix) => {
	try {
		return readFileSync(`${FAKE_HOME}/${logName}`, "utf8").trim().split("\n")
			.filter((line) => { try { return String(JSON.parse(line).note ?? "").startsWith(prefix); } catch { return false; } }).length;
	} catch { return 0; }
};
let cappedState;
for (let i = 0; i < 3; i++) {
	const cappedAttempt = await cappedTurn.route({
		reason: "continuation", thinkingLevel: "low", messages: turnMessages(20, turnTags(20, "strong-m")), signal: undefined,
		state: cappedState ?? { pComplex: 0.1, pResearch: 0.1, pJudgment: 0.1, model: "testprov/strong-m", source: "classifier" },
		previous: { model: { provider: "testprov", id: "strong-m" }, thinkingLevel: "low" },
	}, { modelRegistry: registry });
	cappedState = cappedAttempt.state;
}
await new Promise((resolve) => setTimeout(resolve, 300));
eq("capped state marks the cap note", cappedState.frontierCapNoted, true);
eq("capped marathon logs the cap note once per turn", countLogNotes("log-cfg16.jsonl", "frontier budget cap reached"), 1);

seedFrontierLog(149, 1);
esc3 = await contVia(budgetShape, "strong-m", 20, registry, turnTags(20, "strong-m"));
eq("malformed log lines are skipped, not counted", routedTo(esc3), "testprov/frontier-m");

seedFrontierLog(150, 0, lastMonth);
esc3 = await contVia(budgetShape, "strong-m", 20, registry, turnTags(20, "strong-m"));
eq("last month's frontier routes do not count", routedTo(esc3), "testprov/frontier-m");

rmSync(`${FAKE_HOME}/log-cfg9.jsonl`, { force: true });
esc3 = await contVia(budgetShape, "strong-m", 20, registry, turnTags(20, "strong-m"));
eq("missing decision log counts as zero spend", routedTo(esc3), "testprov/frontier-m");

// --- session struggle memory ---
const struggleModule = await loadExtension("cfg7", { frontier: { model: "testprov/frontier-m", afterRequests: 50 } });
// Completed turns of N answers on `model`, then a fresh user prompt.
// History carries the full `provider/model-id` in `message.model`, exactly as
// real assistant messages do (the bare-id fixtures this replaced hid a
// production-dead comparison).
const struggleHistory = (turnSizes, model = "testprov/researcher-m") => {
	const messages = [];
	for (const answers of turnSizes) {
		messages.push({ role: "user", content: "release task" });
		for (let i = 0; i < answers; i++) messages.push({ role: "assistant", content: "a", model }, { role: "toolResult", content: "r" });
	}
	messages.push({ role: "user", content: "now fix the flaky test" });
	return messages;
};

// The 2026-12-09 `release` session shape: consecutive user turns of 35/18/18/22
// answers on the researcher, each counter reset by a correction.
current = scenarios.researchAnswer;
r = await routeVia(struggleModule, struggleHistory([35, 18]));
eq("repeated long researcher turns promote the fresh turn to strong", r.routed, "testprov/strong-m");
const struggleEntry = await waitForLogNote("log-cfg7.jsonl", "session struggle memory");
eq("struggle promotion logs the repeated-turn count", struggleEntry?.note, "session struggle memory: 2 long turns on testprov/researcher-m");
eq("struggle promotion never selects the frontier", r.routed === "testprov/frontier-m", false);

// Long turns on a model the verdict does not repeat: no promotion.
current = scenarios.plainAnswer;
r = await routeVia(struggleModule, struggleHistory([35, 18]));
eq("struggle on another model does not override the verdict", r.routed, "testprov/workhorse-m");

// Auditor turns are exempt from struggle memory too: long audit turns must not
// shadow a researcher that also ran long twice in the same session.
const auditorHistory = struggleHistory([35, 18], "testprov/auditor-m").slice(0, -1);
current = scenarios.researchAnswer;
r = await routeVia(struggleModule, [...auditorHistory, ...struggleHistory([35, 18])]);
eq("long auditor turns do not shadow a struggling researcher", r.routed, "testprov/strong-m");

// Runtime shape: assistant messages carry a bare `model` id plus a `provider`,
// so the full id has to be rebuilt before it can match a prefixed config id.
// With bare ids compared directly the exclusion and the call-site `===` both
// miss, and this memory never fires in production.
const runtimeHistory = (turnSizes, model) => {
	const messages = [];
	for (const answers of turnSizes) {
		messages.push({ role: "user", content: "release task" });
		for (let i = 0; i < answers; i++) messages.push({ role: "assistant", content: "a", provider: "testprov", model }, { role: "toolResult", content: "r" });
	}
	messages.push({ role: "user", content: "now fix the flaky test" });
	return messages;
};
const runtimeStruggle = await loadExtension("cfg14", { frontier: { model: "testprov/frontier-m", afterRequests: 50 } });
current = scenarios.plainAnswer;
r = await routeVia(runtimeStruggle, runtimeHistory([18, 18], "workhorse-m"));
eq("bare-id long turns promote the fresh workhorse turn to strong", r.routed, "testprov/strong-m");
eq("bare-id struggle promotion logs the rebuilt full id", (await waitForLogNote("log-cfg14.jsonl", "session struggle memory"))?.note, "session struggle memory: 2 long turns on testprov/workhorse-m");

current = scenarios.plainAnswer;
r = await routeVia(runtimeStruggle, runtimeHistory([18, 18], "auditor-m"));
eq("bare-id auditor turns never promote", r.routed, "testprov/workhorse-m");

// Post-12/18 shape: the struggled model IS strong, so the promotion is a
// deliberate no-op — no same-model hop, no note.
current = scenarios.plainAnswer;
r = await routeVia(glmShape, struggleHistory([35, 18], "testprov/strong-m"));
eq("no-op: a struggled strong model stays on strong", r.routed, "testprov/strong-m");
eq("no-op: struggle promotion is not logged", await waitForLogNote("log-cfg4.jsonl", "session struggle memory"), null);

// Rule 1's promotion is free-tier: it needs no frontier block to exist.
const noFrontierStruggle = await loadExtension("cfg13", {});
current = scenarios.researchAnswer;
r = await routeVia(noFrontierStruggle, struggleHistory([35, 18]));
eq("struggle memory promotes with no frontier block", r.routed, "testprov/strong-m");

// One long turn is not yet a pattern.
current = scenarios.researchAnswer;
r = await routeVia(struggleModule, struggleHistory([18]));
eq("a single long turn does not promote", r.routed, "testprov/researcher-m");

// Fresh session: no history, no promotion.
r = await routeVia(struggleModule);
eq("a fresh session routes by the verdict", r.routed, "testprov/researcher-m");

// --- fresh-turn long-turn promotion (promoteLongAt) ---
// A borderline verdict (pComplex 0.4, below the 0.5 threshold) would route to
// the workhorse; promoteLongAt starts such predicted-long turns on strong.
const borderlineBody = { answers: {
	complexity: { probabilities: { complex: 0.4 } },
	research: { probabilities: { web_research: 0.1 } },
	judgment: { probabilities: { judgment: 0.1 } },
} };
current = { calls: 0, body: borderlineBody };
const promotedRouter = await loadExtension("cfg20", { promoteLongAt: 0.3 });
r = await routeVia(promotedRouter, [{ role: "user", content: "borderline task" }], "low");
eq("borderline complexity promotes the fresh turn to strong", r.routed, "testprov/strong-m");
eq("promotion logs the predicted-long-turn note", (await waitForLogNote("log-cfg20.jsonl", "predicted long turn"))?.note, "predicted long turn");

current = { calls: 0, body: scenarios.plainAnswer.body };
r = await routeVia(promotedRouter);
eq("a verdict below the band stays on the workhorse", r.routed, "testprov/workhorse-m");

// Back-compat: without the key, borderline verdicts behave exactly as before.
current = { calls: 0, body: borderlineBody };
r = await route();
eq("no promoteLongAt key leaves borderline verdicts on the workhorse", r.routed, "testprov/workhorse-m");

// promoteLongAt is clamped to threshold: 0.9 acts as 0.5, so a 0.4 verdict stays put.
current = { calls: 0, body: borderlineBody };
const clampedRouter = await loadExtension("cfg21", { promoteLongAt: 0.9 });
r = await routeVia(clampedRouter);
eq("promoteLongAt above threshold is clamped to it", r.routed, "testprov/workhorse-m");

// --- manual max escalation and the degrade chain ---
const manualMax = await loadExtension("cfg10", { frontier: { model: "testprov/frontier-m" } });
current = { calls: 0, body: scenarios.fullThreeAnswers.body };
let maxResult = await routeVia(manualMax, [{ role: "user", content: "ship it" }], "max");
eq("manual max routes to the frontier", maxResult.routed, "testprov/frontier-m");
eq("manual max makes no classifier call", current.calls, 0);
eq("manual max state keeps a steering reuse on the frontier", maxResult.model, "testprov/frontier-m");
const manualEntry = await waitForLogNote("log-cfg10.jsonl", "manual frontier escalation");
eq("manual max logs its note", manualEntry?.note, "manual frontier escalation");

// A manual max is not gated by the budget cap: a human can still spend it.
const capSpent = await loadExtension("cfg12", { frontier: { model: "testprov/frontier-m" } });
seedFrontierLog(150, 0, thisMonth, "log-cfg12.jsonl");
maxResult = await routeVia(capSpent, [{ role: "user", content: "ship it" }], "max");
eq("manual max reaches the frontier with the cap spent", maxResult.routed, "testprov/frontier-m");

// The budget counter treats hostile I/O as zero spend: a logFile that is a
// directory makes the read throw, and the turn must still route.
mkdirSync(`${FAKE_HOME}/log-hostile`, { recursive: true });
const hostileLog = await loadExtension("cfg15", { frontier: { model: "testprov/frontier-m" }, logFile: `${FAKE_HOME}/log-hostile` });
esc2 = await contVia(hostileLog, "strong-m", 50, registry, turnTags(50, "strong-m"));
eq("an unreadable decision log counts as zero spend", routedTo(esc2), "testprov/frontier-m");

// No frontier block: max keeps today's behavior (strong).
r = await route([{ role: "user", content: "ship it" }], "max");
eq("max without a frontier block still routes to strong", r.routed, "testprov/strong-m");

// Frontier-sticky turn whose frontier and strong models left the catalog
// degrades through the free tiers instead of throwing.
const freeOnlyRegistry = { find: (provider, id) => (id === "frontier-m" || id === "strong-m" ? undefined : { provider, id }) };
const degraded = await contVia(manualMax, "frontier-m", 5, freeOnlyRegistry);
eq("frontier-sticky turn degrades to the workhorse", routedTo(degraded), "testprov/workhorse-m");
const degradeEntry = await waitForLogNote("log-cfg10.jsonl", "model testprov/frontier-m not in catalog");
eq("degraded frontier route is a fallback", degradeEntry?.source, "fallback");

// The frontier is the last link of the chain: with every free tier gone the
// turn still finishes instead of throwing.
const frontierOnlyRegistry = { find: (provider, id) => (id === "frontier-m" ? { provider, id } : undefined) };
const chainTail = await contVia(manualMax, "researcher-m", 5, frontierOnlyRegistry);
eq("the chain reaches the frontier when no free tier is left", routedTo(chainTail), "testprov/frontier-m");

// Classifier verdicts cannot reach the frontier: a complex prompt stays strong.
current = { calls: 0, body: complexBody };
r = await routeVia(manualMax, [{ role: "user", content: "hard refactor" }], "low");
eq("a complex verdict never selects the frontier", r.routed, "testprov/strong-m");

// --- :max/:xhigh classifier short-circuit ---
// A selected max/xhigh level is a deliberate escalation whose outcome is fixed,
// so without tags the classifier is never asked — its verdict could not change it.
current = { calls: 0, body: scenarios.fullThreeAnswers.body };
r = await route([{ role: "user", content: "do this well" }], "max");
eq("max short-circuits to the strong model", r.routed, "testprov/strong-m");
eq("max short-circuit makes no classifier call", current.calls, 0);
eq("max short-circuit state is the manual escalation", r.source, "state");
current = { calls: 0, body: scenarios.fullThreeAnswers.body };
r = await route([{ role: "user", content: "do this well" }], "xhigh");
eq("xhigh short-circuits to the strong model", r.routed, "testprov/strong-m");
eq("xhigh short-circuit makes no classifier call", current.calls, 0);
eq("xhigh short-circuit state is the manual escalation", r.source, "state");
// With tags enabled the same pass still runs, so guardrail tags stay logged.
// `max` is short-circuited without tags, so this only holds while the tags
// block forces the classifier pass.
current = { calls: 0, body: taggedBody };
r = await routeVia(tagged, [{ role: "user", content: "small fix" }], "max");
eq("max with tags still classifies for the tags", current.calls, 1);
eq("max with tags routes to strong", r.routed, "testprov/strong-m");
eq("max with tags logs the tag answers", JSON.stringify(r.tags), JSON.stringify({ touches_auth: "yes", touches_database: "no", docs_only: "yes" }));

// --- direct dispatch: a registry classifier on ctx is never used ---
// classifier-provider.ts serves models.classify() (codemode and extensions);
// the router always posts through postClassifier() so partial optional answers
// (judgment/pivot/tags) degrade without failing the whole call, and router
// turns are not double-counted as the provider's `event: "classify"` lines.
const classifierModel = { type: "classifier", provider: "jev", id: "stub-m", api: "typesafe-system-one", baseUrl: "http://classifier.test/v1/systemone", input: ["text"], contextWindow: 32768 };
const registryCalls = [];
const classifierRegistry = {
	find: (provider, id) => ({ provider, id }),
	findOfType: (type, provider, id) => (type === "classifier" && provider === "jev" && id === "stub-m" ? classifierModel : undefined),
	classify: async () => {
		registryCalls.push(1);
		return { api: "typesafe-system-one", provider: "jev", model: "stub-m", answers: {}, stopReason: "error", errorMessage: "must not be called", timestamp: Date.now() };
	},
};
current = { calls: 0, body: scenarios.fullThreeAnswers.body };
let rr = await registered.route(request(), { modelRegistry: classifierRegistry });
eq("a registry classifier present on ctx is never called", registryCalls.length, 0);
eq("the router posts directly past a registry classifier", current.calls, 1);
eq("the direct post keeps top-level instructions", current.sent.instructions, "You judge software engineering work requests.");
eq("the direct post keeps the complexity question", current.sent.questions.complexity.type, "choice");
eq("the direct verdict still routes judgment to the auditor", rr.model.provider + "/" + rr.model.id, "testprov/auditor-m");

// Partial-answer resilience holds on the direct path with the registry present.
current = { calls: 0, body: scenarios.missingJudgment.body };
rr = await registered.route(request(), { modelRegistry: classifierRegistry });
eq("a missing judgment still degrades past the registry", rr.state.source, "classifier");
eq("partial answers retry exactly once then route", current.calls, 2);
eq("the registry classify stayed untouched", registryCalls.length, 0);

// --- loopGate: symptom-based mid-turn escalation ---
const LOOP_GATE = { enabled: true, afterRequests: 5, afterErrors: 2, threshold: 0.7, cooldownRequests: 3 };
const loopGateExt = await loadExtension("cfg-loop", { loopGate: LOOP_GATE });
const loopBody = { answers: { progress: { type: "choice", choice: "looping", probabilities: { progressing: 0.05, looping: 0.95 }, confidence: 0.9 } } };
const keepLoopBody = { answers: { progress: { type: "choice", choice: "progressing", probabilities: { progressing: 0.9, looping: 0.1 }, confidence: 0.9 } } };
const loopTurn = (answers, errors = 0) => {
	const messages = [{ role: "user", content: "task" }];
	for (let i = 0; i < answers; i++) messages.push({ role: "assistant", content: "a" }, { role: "toolResult", content: "r" });
	for (let i = 0; i < errors; i++) messages.push({ role: "assistant", content: "a" }, { role: "toolResult", content: "boom", isError: true });
	return messages;
};
// Strong-sticky cases need the answers and failures to be the strong model's own:
// the guards count only the segment strong actually produced.
const asStrong = (messages) => messages.map((m) => (m.role === "assistant" ? { ...m, provider: "testprov", model: "strong-m" } : m));
const loopRequest = (messages, state, prevId = "workhorse-m") => ({
	reason: "continuation", thinkingLevel: "low", messages, signal: undefined, state,
	previous: { model: { provider: "testprov", id: prevId }, thinkingLevel: "low" },
});
const loopState = { pComplex: 0.1, pResearch: 0.1, pJudgment: 0.1, model: "testprov/workhorse-m", source: "classifier" };

current = { calls: 0, body: loopBody };
let lr = await loopGateExt.route(loopRequest(loopTurn(6), loopState), { modelRegistry: registry });
eq("loopGate escalates a looping turn to strong", lr.model.provider + "/" + lr.model.id, "testprov/strong-m");
eq("loopGate records the loop check in state", lr.state.lastLoopCheckAt, 6);
eq("loopGate escalation logs its note", (await waitForLogNote("log-cfg-loop.jsonl", "loopGate escalated"))?.note, "loopGate escalated (pLooping=0.95)");
eq("loopGate asks exactly one progress question", current.sent.questions.progress.type, "choice");

// A progressing verdict keeps the turn sticky; the check is still recorded.
current = { calls: 0, body: keepLoopBody };
lr = await loopGateExt.route(loopRequest(loopTurn(6), loopState), { modelRegistry: registry });
eq("a progressing verdict stays sticky", lr.model.provider + "/" + lr.model.id, "testprov/workhorse-m");
eq("a progressing check is still recorded", lr.state.lastLoopCheckAt, 6);

// A classifier outage fails open to the sticky model.
current = { calls: 0, error: new Error("connection refused") };
lr = await loopGateExt.route(loopRequest(loopTurn(6), loopState), { modelRegistry: registry });
eq("loopGate fails open to the sticky model", lr.model.provider + "/" + lr.model.id, "testprov/workhorse-m");
eq("loopGate fail-open records the check", lr.state.lastLoopCheckAt, 6);
eq("loopGate fail-open makes exactly one call", current.calls, 1);

// Cooldown: a recent check is not repeated within cooldownRequests answers.
current = { calls: 0, body: loopBody };
lr = await loopGateExt.route(loopRequest(loopTurn(8), { ...loopState, lastLoopCheckAt: 6 }), { modelRegistry: registry });
eq("cooldown suppresses the loop check", current.calls, 0);
eq("cooldown keeps the turn sticky", lr.model.provider + "/" + lr.model.id, "testprov/workhorse-m");
eq("cooldown keeps the last check position", lr.state.lastLoopCheckAt, 6);

// Below both thresholds no check happens at all.
current = { calls: 0, body: loopBody };
lr = await loopGateExt.route(loopRequest(loopTurn(4), loopState), { modelRegistry: registry });
eq("below afterRequests no loop check happens", current.calls, 0);

// Tool errors trigger the check before the answer threshold.
current = { calls: 0, body: loopBody };
lr = await loopGateExt.route(loopRequest(loopTurn(1, 2), loopState), { modelRegistry: registry });
eq("tool errors trigger an early loop check", current.calls, 1);
eq("a looping error turn escalates", lr.model.provider + "/" + lr.model.id, "testprov/strong-m");

// A strong-sticky turn with no frontier tier has nowhere to go: the gate is
// skipped without a classifier call.
current = { calls: 0, body: loopBody };
lr = await loopGateExt.route(loopRequest(asStrong(loopTurn(6)), loopState, "strong-m"), { modelRegistry: registry });
eq("a strong-sticky turn with no frontier skips the loop check", current.calls, 0);
eq("strong-sticky stays on strong", lr.model.provider + "/" + lr.model.id, "testprov/strong-m");

// With a frontier tier the same turn does consult the gate: a looping verdict
// promotes strong → frontier, a progressing verdict keeps strong, an outage
// fails open to strong, and a spent budget leaves nothing to promote to.
const frontierGate = await loadExtension("cfg-loop-frontier", { loopGate: LOOP_GATE, frontier: { model: "testprov/frontier-m" } });
const strongLoopState = { ...loopState, model: "testprov/strong-m" };
current = { calls: 0, body: loopBody };
lr = await frontierGate.route(loopRequest(asStrong(loopTurn(6)), strongLoopState, "strong-m"), { modelRegistry: registry });
eq("a looping strong turn promotes to the frontier", routedTo(lr), "testprov/frontier-m");
eq("the frontier loopGate asks one progress question", current.calls, 1);
const frontierLoopEntry = await waitForLogNote("log-cfg-loop-frontier.jsonl", "loopGate escalated");
eq("the frontier loopGate logs the frontier target", frontierLoopEntry?.routed, "testprov/frontier-m");

current = { calls: 0, body: keepLoopBody };
lr = await frontierGate.route(loopRequest(asStrong(loopTurn(6)), strongLoopState, "strong-m"), { modelRegistry: registry });
eq("a progressing strong turn stays on strong", routedTo(lr), "testprov/strong-m");
eq("a progressing strong turn still records the check", lr.state.lastLoopCheckAt, 6);

current = { calls: 0, error: new Error("connection refused") };
lr = await frontierGate.route(loopRequest(asStrong(loopTurn(6)), strongLoopState, "strong-m"), { modelRegistry: registry });
eq("a strong loopGate outage fails open to strong", routedTo(lr), "testprov/strong-m");

seedFrontierLog(150, 0, thisMonth, "log-cfg-loop-frontier.jsonl");
current = { calls: 0, body: loopBody };
lr = await frontierGate.route(loopRequest(asStrong(loopTurn(6)), strongLoopState, "strong-m"), { modelRegistry: registry });
eq("a capped strong turn stays on strong", routedTo(lr), "testprov/strong-m");
eq("a capped strong turn asks no classifier", current.calls, 0);

// Back-compat: no loopGate block keeps today's behavior on the same shape.
current = { calls: 0, body: loopBody };
lr = await registered.route(loopRequest(loopTurn(6), loopState), { modelRegistry: registry });
eq("no loopGate block keeps today's behavior", lr.model.provider + "/" + lr.model.id, "testprov/workhorse-m");
eq("no loopGate block makes no loop call", current.calls, 0);

// --- stickySession: topic-pivot check on follow-up turns ---
const stickyExt = await loadExtension("cfg-sticky", { stickySession: { enabled: true, pivotThreshold: 0.6 } });
const pivotBody = (pComplex, pPivot) => ({ answers: {
	complexity: { probabilities: { complex: pComplex } },
	research: { probabilities: { web_research: 0.1 } },
	judgment: { probabilities: { judgment: 0.1 } },
	pivot: { probabilities: { same_task: 1 - pPivot, new_topic: pPivot } },
} });
const stickyTurn = [
	{ role: "user", content: "refactor the parser" },
	{ role: "assistant", content: "a", model: "testprov/researcher-m" },
	{ role: "user", content: "continue the refactor" },
];
const stickyState = (model) => ({ pComplex: 0.1, pResearch: 0.9, pJudgment: 0.1, model, source: "classifier" });
const stickyRequest = (messages, state, level = "low") => ({ reason: "user", thinkingLevel: level, messages, signal: undefined, state });

current = { calls: 0, body: pivotBody(0.1, 0.1) };
let sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m")), { modelRegistry: registry });
eq("stickySession keeps the turn model on a follow-up", sr.model.provider + "/" + sr.model.id, "testprov/researcher-m");
eq("stickySession logs the keep note", (await waitForLogNote("log-cfg-sticky.jsonl", "stickySession kept model"))?.note, "stickySession kept model (pPivot=0.1)");
eq("stickySession asks the pivot question in the same pass", current.sent.questions.pivot !== undefined, true);
eq("pivot state carries the previous prompt", current.sent.state.previous_prompt, "refactor the parser");

// A previous user message with no text (image-only) asks no pivot question, and
// the fresh-turn log line carries neither pPivot nor stickyKept.
const imageOnlyTurn = [
	{ role: "user", content: [{ type: "image", source: { type: "base64", mimeType: "image/png", data: "aGk=" } }] },
	{ role: "assistant", content: "a", model: "testprov/researcher-m" },
	{ role: "user", content: "continue the refactor" },
];
current = { calls: 0, body: scenarios.plainAnswer.body };
sr = await stickyExt.route(stickyRequest(imageOnlyTurn, stickyState("testprov/researcher-m")), { modelRegistry: registry });
eq("an empty previous prompt asks no pivot question", current.sent.questions.pivot === undefined, true);
eq("an empty previous prompt sends no previous_prompt", current.sent.state.previous_prompt === undefined, true);
eq("no pivot answer means no keep", sr.model.provider + "/" + sr.model.id, "testprov/workhorse-m");
const noPivotEntry = await waitForLogEntry("log-cfg-sticky.jsonl", (e) => e?.promptChars === "continue the refactor".length && !("pPivot" in e));
eq("an unasked pivot omits pPivot and stickyKept from the log", noPivotEntry !== null && !("stickyKept" in noPivotEntry), true);

// A topic pivot re-routes by the fresh verdict.
current = { calls: 0, body: pivotBody(0.1, 0.9) };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m")), { modelRegistry: registry });
eq("a topic pivot re-routes by the fresh verdict", sr.model.provider + "/" + sr.model.id, "testprov/workhorse-m");

// A complex verdict only overrides the keep when the sticky model is workhorse.
current = { calls: 0, body: pivotBody(0.95, 0.1) };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/workhorse-m")), { modelRegistry: registry });
eq("a complex follow-up on the workhorse re-routes to strong", sr.model.provider + "/" + sr.model.id, "testprov/strong-m");
current = { calls: 0, body: pivotBody(0.95, 0.1) };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m")), { modelRegistry: registry });
eq("a complex follow-up on the researcher keeps the cache", sr.model.provider + "/" + sr.model.id, "testprov/researcher-m");

// A missing pivot answer fails open to verdict routing.
current = { calls: 0, body: scenarios.plainAnswer.body };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m")), { modelRegistry: registry });
eq("a missing pivot answer routes by the verdict", sr.model.provider + "/" + sr.model.id, "testprov/workhorse-m");

// An escalated level ignores stickySession (short-circuit, no classifier call).
current = { calls: 0, body: pivotBody(0.1, 0.1) };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m"), "max"), { modelRegistry: registry });
eq("an escalated level ignores stickySession", sr.model.provider + "/" + sr.model.id, "testprov/strong-m");
eq("escalated level with stickySession makes no call", current.calls, 0);

// The frontier is never keepable: a frontier-sticky turn asks no pivot question
// and routes by the fresh verdict instead of pinning an aborted burn.
const stickyFrontier = await loadExtension("cfg-sticky-frontier", {
	stickySession: { enabled: true, pivotThreshold: 0.6 },
	frontier: { model: "testprov/frontier-m" },
});
current = { calls: 0, body: pivotBody(0.1, 0.01) };
sr = await stickyFrontier.route(stickyRequest(stickyTurn, stickyState("testprov/frontier-m")), { modelRegistry: registry });
eq("a frontier-sticky turn is not kept", routedTo(sr), "testprov/workhorse-m");
eq("a frontier-sticky turn asks no pivot question", current.sent.questions.pivot === undefined, true);

// Steering does not inherit a frontier state either: the router classifies and
// routes by the verdict rather than re-sending to the frontier.
const steeringTurn = [
	{ role: "user", content: "refactor the parser" },
	{ role: "assistant", content: "a" },
	{ role: "toolResult", content: "r" },
	{ role: "user", content: "try harder" },
];
current = { calls: 0, body: pivotBody(0.1, 0.01) };
sr = await stickyFrontier.route(stickyRequest(steeringTurn, stickyState("testprov/frontier-m")), { modelRegistry: registry });
eq("steering off a frontier state is not re-routed to the frontier", routedTo(sr), "testprov/workhorse-m");
eq("steering off a frontier state asks the classifier", current.calls, 1);

// --- `high` classifies: it only sets the default branch ---
current = { calls: 0, body: scenarios.plainAnswer.body };
r = await route([{ role: "user", content: "high plain" }], "high");
eq("high on a plain verdict defaults to strong", r.routed, "testprov/strong-m");
eq("high on a plain verdict pays one classifier call", current.calls, 1);

current = { calls: 0, body: scenarios.researchAnswer.body };
r = await route([{ role: "user", content: "high research" }], "high");
eq("high still yields to a research verdict", r.routed, "testprov/researcher-m");

current = { calls: 0, body: scenarios.fullThreeAnswers.body };
r = await route([{ role: "user", content: "high judgment" }], "high");
eq("high still yields to a judgment verdict", r.routed, "testprov/auditor-m");

current = { calls: 0, body: complexBody };
r = await route([{ role: "user", content: "high complex" }], "high");
eq("high on a complex verdict stays strong", r.routed, "testprov/strong-m");

// `high` never keeps the previous turn's model: no pivot question, no sticky keep.
current = { calls: 0, body: scenarios.plainAnswer.body };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/workhorse-m"), "high"), { modelRegistry: registry });
eq("high does not keep a sticky workhorse", sr.model.provider + "/" + sr.model.id, "testprov/strong-m");
eq("high asks no pivot question", current.sent.questions.pivot === undefined, true);

// max still short-circuits: a research verdict cannot pull it off strong.
current = { calls: 0, body: scenarios.researchAnswer.body };
r = await route([{ role: "user", content: "max research" }], "max");
eq("max ignores a research verdict", r.routed, "testprov/strong-m");
eq("max with a research verdict makes no call", current.calls, 0);

// Back-compat: without the block the previous model is ignored on fresh turns.
current = { calls: 0, body: pivotBody(0.1, 0.1) };
let br = await registered.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m")), { modelRegistry: registry });
eq("no stickySession block routes by the verdict alone", br.model.provider + "/" + br.model.id, "testprov/workhorse-m");

// --- Task 1: sessionId correlation on router logs ---
const sidCtx = { modelRegistry: registry, sessionManager: { getSessionId: () => "sess-abc" } };
const sidRouter = await loadExtension("cfg-sid", {});
current = { calls: 0, body: scenarios.plainAnswer.body };
let sidr = await sidRouter.route(request([{ role: "user", content: "fresh sid one" }], "low"), sidCtx);
eq("fresh turn routes with a session id ctx", sidr.model.provider + "/" + sidr.model.id, "testprov/workhorse-m");
const sidEntry = await waitForLogEntry("log-cfg-sid.jsonl", (e) => e?.promptChars === "fresh sid one".length && e?.sessionId === "sess-abc");
eq("fresh-turn log carries sessionId", sidEntry?.sessionId, "sess-abc");
eq("fresh-turn log carries numeric latencyMs", typeof sidEntry?.latencyMs, "number");

// No sessionManager (existing mock ctx shapes keep working): the field is omitted, never empty.
current = { calls: 0, body: scenarios.plainAnswer.body };
sidr = await sidRouter.route(request([{ role: "user", content: "fresh sid two" }], "low"), { modelRegistry: registry });
const noSidEntry = await waitForLogEntry("log-cfg-sid.jsonl", (e) => e?.promptChars === "fresh sid two".length && !("sessionId" in e));
eq("no sessionManager omits sessionId", noSidEntry !== null, true);
eq("no sessionManager still logs latencyMs", typeof noSidEntry?.latencyMs, "number");

// An empty session id is treated as absent.
current = { calls: 0, body: scenarios.plainAnswer.body };
sidr = await sidRouter.route(request([{ role: "user", content: "fresh sid three" }], "low"), { modelRegistry: registry, sessionManager: { getSessionId: () => "" } });
const emptySidEntry = await waitForLogEntry("log-cfg-sid.jsonl", (e) => e?.promptChars === "fresh sid three".length && !("sessionId" in e));
eq("empty session id omits sessionId", emptySidEntry !== null, true);

// --- Task 1: loop_check telemetry on EVERY loopGate check (keep/escalate/error) ---
current = { calls: 0, body: { answers: { progress: { type: "choice", choice: "progressing", probabilities: { progressing: 0.9, looping: 0.1 }, confidence: 0.9 } } } };
lr = await loopGateExt.route(loopRequest(loopTurn(6), loopState), sidCtx);
eq("a keep verdict stays sticky", lr.model.provider + "/" + lr.model.id, "testprov/workhorse-m");
const keepCheck = await waitForLogEntry("log-cfg-loop.jsonl", (e) => e?.event === "loop_check" && e?.sessionId === "sess-abc");
eq("loop_check logged on keep", keepCheck !== null, true);
eq("loop_check decision keep", keepCheck?.decision, "keep");
eq("loop_check carries stickyModel", keepCheck?.stickyModel, "testprov/workhorse-m");
eq("loop_check carries pLooping", keepCheck?.pLooping, 0.1);
eq("loop_check carries answers", keepCheck?.answers, 6);
eq("loop_check carries toolErrors", keepCheck?.toolErrors, 0);
eq("loop_check carries numeric latencyMs", typeof keepCheck?.latencyMs, "number");
eq("loop_check has no routed field", !("routed" in (keepCheck ?? {})), true);

current = { calls: 0, body: loopBody };
lr = await loopGateExt.route(loopRequest(loopTurn(6), loopState), sidCtx);
eq("an escalate verdict routes to strong", lr.model.provider + "/" + lr.model.id, "testprov/strong-m");
const escCheck = await waitForLogEntry("log-cfg-loop.jsonl", (e) => e?.event === "loop_check" && e?.sessionId === "sess-abc" && e?.decision === "escalate");
eq("loop_check logged on escalate", escCheck !== null, true);
eq("loop_check escalate pLooping", escCheck?.pLooping, 0.95);
eq("loop_check escalate has no routed field", !("routed" in (escCheck ?? {})), true);
const escLine = await waitForLogEntry("log-cfg-loop.jsonl", (e) => e?.routed === "testprov/strong-m" && e?.sessionId === "sess-abc" && String(e?.note ?? "").startsWith("loopGate escalated"));
eq("loopGate escalation line carries answers", escLine?.answers, 6);
eq("loopGate escalation line carries toolErrors", escLine?.toolErrors, 0);
current = { calls: 0, error: new Error("connection refused") };
lr = await loopGateExt.route(loopRequest(loopTurn(6), loopState), sidCtx);
eq("an error verdict fails open to sticky", lr.model.provider + "/" + lr.model.id, "testprov/workhorse-m");
const errCheck = await waitForLogEntry("log-cfg-loop.jsonl", (e) => e?.event === "loop_check" && e?.sessionId === "sess-abc" && e?.decision === "error");
eq("loop_check logged on error", errCheck !== null, true);
eq("loop_check error pLooping is null", errCheck?.pLooping, null);
eq("loop_check error answers", errCheck?.answers, 6);
eq("loop_check error toolErrors", errCheck?.toolErrors, 0);
eq("loop_check error carries numeric latencyMs", typeof errCheck?.latencyMs, "number");

// Deterministic turn-length escalation lines carry answers/toolErrors too.
current = { calls: 0, body: loopBody };
lr = await loopGateExt.route(loopRequest(loopTurn(12), loopState), { modelRegistry: registry });
eq("a 12-answer turn escalates deterministically", lr.model.provider + "/" + lr.model.id, "testprov/strong-m");
const detLine = await waitForLogEntry("log-cfg-loop.jsonl", (e) => String(e?.note ?? "").startsWith("turn hit 12 requests"));
eq("deterministic escalation line carries answers", detLine?.answers, 12);
eq("deterministic escalation line carries toolErrors", detLine?.toolErrors, 0);
eq("deterministic escalation makes no loop call", current.calls, 0);

// --- Task 1: numeric pPivot and boolean stickyKept on fresh-turn lines ---
current = { calls: 0, body: pivotBody(0.1, 0.1) };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m")), { modelRegistry: registry });
const keptEntry = await waitForLogEntry("log-cfg-sticky.jsonl", (e) => e?.stickyKept === true && e?.pPivot === 0.1);
eq("a kept follow-up logs stickyKept true", keptEntry?.stickyKept, true);
eq("a kept follow-up logs numeric pPivot", keptEntry?.pPivot, 0.1);
eq("a kept follow-up logs numeric latencyMs", typeof keptEntry?.latencyMs, "number");

current = { calls: 0, body: pivotBody(0.1, 0.9) };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m")), { modelRegistry: registry });
const pivotedEntry = await waitForLogEntry("log-cfg-sticky.jsonl", (e) => e?.stickyKept === false && e?.pPivot === 0.9);
eq("a pivoted follow-up logs stickyKept false", pivotedEntry?.stickyKept, false);
eq("a pivoted follow-up logs numeric pPivot", pivotedEntry?.pPivot, 0.9);

// A missing pivot answer (classifier still up) logs pPivot null and stickyKept false.
current = { calls: 0, body: scenarios.plainAnswer.body };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m")), { modelRegistry: registry });
const missingPivotEntry = await waitForLogEntry("log-cfg-sticky.jsonl", (e) => e?.stickyKept === false && e?.pPivot === null);
eq("a missing pivot answer logs pPivot null and stickyKept false", missingPivotEntry !== null, true);

// An escalated level short-circuits before classifyTurn: no pivot question, no latency.
current = { calls: 0, body: pivotBody(0.1, 0.1) };
sr = await stickyExt.route(stickyRequest(stickyTurn, stickyState("testprov/researcher-m"), "max"), { modelRegistry: registry });
const shortCircuitEntry = await waitForLogEntry("log-cfg-sticky.jsonl", (e) => e?.note === "manual max escalation" && e?.routed === "testprov/strong-m");
eq("an escalated level omits pPivot and stickyKept", shortCircuitEntry !== null && !("pPivot" in shortCircuitEntry), true);
eq("an escalated level omits latencyMs (no classifier attempt)", !("latencyMs" in (shortCircuitEntry ?? {})), true);

// A fresh turn without stickySession omits pPivot/stickyKept but keeps latencyMs.
current = { calls: 0, body: scenarios.plainAnswer.body };
r = await route();
const plainFreshEntry = await waitForLogEntry("log.jsonl", (e) => e?.promptChars === "judge this".length && e?.stickyKept === undefined);
eq("a plain fresh turn omits pPivot and stickyKept", plainFreshEntry !== null && !("pPivot" in plainFreshEntry), true);
eq("a plain fresh turn logs numeric latencyMs", typeof plainFreshEntry?.latencyMs, "number");

// --- Task 2: stateless identical-failed-tool-call escalation ---
const IDENT_GATE = LOOP_GATE;
const identExt = await loadExtension("cfg-ident", { loopGate: IDENT_GATE }); // identicalErrorLimit defaults to 2
const call = (id, args) => ({ type: "toolCall", id, name: "bash", arguments: args });
const toolMsg = (id, isError, content = "boom") => ({ role: "toolResult", toolCallId: id, toolName: "bash", content, isError });
// Two consecutive identical failed bash calls — same arguments, different key order.
const identTurn = [
	{ role: "user", content: "run the tests" },
	{ role: "assistant", content: [call("call_1", { command: "npm test", cwd: "/tmp" })] },
	toolMsg("call_1", true),
	{ role: "assistant", content: [call("call_2", { cwd: "/tmp", command: "npm test" })] },
	toolMsg("call_2", true),
];
current = { calls: 0, body: keepLoopBody };
let ir = await identExt.route(loopRequest(identTurn, loopState), { modelRegistry: registry });
eq("two identical failed calls escalate to strong", ir.model.provider + "/" + ir.model.id, "testprov/strong-m");
eq("identical escalation makes zero classifier calls", current.calls, 0);
eq("identical escalation updates state.model", ir.state.model, "testprov/strong-m");
const identEntry = await waitForLogEntry("log-cfg-ident.jsonl", (e) => e?.event === "identical_error_escalation");
eq("identical_error_escalation logged", identEntry !== null, true);
eq("identical escalation logs the tool name", identEntry?.toolName, "bash");
eq("identical escalation logs the repeat count", identEntry?.repeatCount, 2);
eq("identical escalation logs answers", identEntry?.answers, 2);
eq("identical escalation logs toolErrors", identEntry?.toolErrors, 2);
eq("identical escalation logs the target", identEntry?.routed, "testprov/strong-m");
eq("identical escalation logs source state", identEntry?.source, "state");
eq("identical escalation logs a note", typeof identEntry?.note, "string");

// A strong-sticky turn used to skip this rung; with a frontier tier it is
// promoted, and a spent budget leaves it on strong with no event at all.
const identFrontierExt = await loadExtension("cfg-ident-frontier", { loopGate: IDENT_GATE, frontier: { model: "testprov/frontier-m" } });
const strongIdentState = { ...loopState, model: "testprov/strong-m" };
current = { calls: 0, body: keepLoopBody };
ir = await identFrontierExt.route(loopRequest(asStrong(identTurn), strongIdentState, "strong-m"), { modelRegistry: registry });
eq("identical failed calls promote a strong turn to the frontier", routedTo(ir), "testprov/frontier-m");
eq("frontier identical escalation makes zero classifier calls", current.calls, 0);
const identFrontierEntry = await waitForLogEntry("log-cfg-ident-frontier.jsonl", (e) => e?.event === "identical_error_escalation");
eq("frontier identical escalation logs the routed model", identFrontierEntry?.routed, "testprov/frontier-m");

const identCappedExt = await loadExtension("cfg-ident-frontiercap", { loopGate: IDENT_GATE, frontier: { model: "testprov/frontier-m" } });
seedFrontierLog(150, 0, thisMonth, "log-cfg-ident-frontiercap.jsonl");
current = { calls: 0, body: keepLoopBody };
ir = await identCappedExt.route(loopRequest(asStrong(identTurn), strongIdentState, "strong-m"), { modelRegistry: registry });
eq("a capped strong identical escalation stays on strong", routedTo(ir), "testprov/strong-m");
eq("a capped strong identical escalation logs no event", (await readLogLines("log-cfg-ident-frontiercap.jsonl")).some((e) => e?.event === "identical_error_escalation"), false);
eq("a capped strong identical escalation asks no classifier", current.calls, 0);

// Post-hop no-bounce (2026-12-16): after a workhorse→strong hop the guards see
// only the strong segment, so the workhorse-era failure storm in the same
// window cannot bounce the first strong continuations into the frontier.
const hopTurn = (strongAnswers, strongFails) => {
	const messages = [{ role: "user", content: "watch the release" }];
	for (const id of ["call_1", "call_2", "call_3"]) {
		messages.push({ role: "assistant", content: [call(id, { command: "gh run watch" })], provider: "testprov", model: "workhorse-m" }, toolMsg(id, true));
	}
	for (let i = 0; i < strongAnswers; i++) {
		messages.push({ role: "assistant", content: [call(`call_s${i}`, { command: "gh run watch" })], provider: "testprov", model: "strong-m" }, toolMsg(`call_s${i}`, i < strongFails));
	}
	return messages;
};
const hopExt = await loadExtension("cfg-hop", { loopGate: IDENT_GATE, frontier: { model: "testprov/frontier-m" } });
current = { calls: 0, body: keepLoopBody };
ir = await hopExt.route(loopRequest(hopTurn(1, 0), strongIdentState, "strong-m"), { modelRegistry: registry });
eq("a strong continuation after the hop stays on strong", routedTo(ir), "testprov/strong-m");
eq("a strong continuation after the hop logs no identical event", (await readLogLines("log-cfg-hop.jsonl")).some((e) => e?.event === "identical_error_escalation"), false);

// The hop's very first strong answer, still one failed call of its own: the
// strong segment holds a single failure, below the limit of 2.
current = { calls: 0, body: keepLoopBody };
ir = await hopExt.route(loopRequest(hopTurn(1, 1), strongIdentState, "strong-m"), { modelRegistry: registry });
eq("the hop's first strong answer stays on strong", routedTo(ir), "testprov/strong-m");
eq("the hop's first strong answer logs no identical event", (await readLogLines("log-cfg-hop.jsonl")).some((e) => e?.event === "identical_error_escalation"), false);

// The continuation that follows the hop, before strong has answered at all: the
// window still holds only the workhorse's identical failures, and those are not
// strong-model evidence — the strong model must earn its segment first.
current = { calls: 0, body: keepLoopBody };
ir = await hopExt.route(loopRequest(hopTurn(0, 0), strongIdentState, "strong-m"), { modelRegistry: registry });
eq("the pre-answer strong continuation after the hop stays on strong", routedTo(ir), "testprov/strong-m");
eq("the pre-answer strong continuation after the hop logs no identical event", (await readLogLines("log-cfg-hop.jsonl")).some((e) => e?.event === "identical_error_escalation"), false);
eq("the pre-answer strong continuation after the hop makes zero classifier calls", current.calls, 0);

// Different arguments to the same tool do not trigger it; the loop check runs as before.
const identDiffExt = await loadExtension("cfg-identdiff", { loopGate: IDENT_GATE });
const diffTurn = [
	{ role: "user", content: "run the tests" },
	{ role: "assistant", content: [call("call_1", { command: "npm test" })] },
	toolMsg("call_1", true),
	{ role: "assistant", content: [call("call_2", { command: "npm run build" })] },
	toolMsg("call_2", true),
];
current = { calls: 0, body: keepLoopBody };
ir = await identDiffExt.route(loopRequest(diffTurn, loopState), { modelRegistry: registry });
eq("different arguments do not trigger identical escalation", ir.model.provider + "/" + ir.model.id, "testprov/workhorse-m");
eq("different arguments fall through to the loop check", current.calls, 1);
eq("no identical event for different arguments", (await readLogLines("log-cfg-identdiff.jsonl")).some((e) => e?.event === "identical_error_escalation"), false);

// Parallel calls in one turn are tracked per toolCallId: call_2's success must not wipe call_1's failure.
const parallelTurn = [
	{ role: "user", content: "run" },
	{ role: "assistant", content: [call("call_1", { command: "x" }), call("call_2", { command: "y" })] },
	toolMsg("call_1", true),
	toolMsg("call_2", false, "ok"),
	{ role: "assistant", content: [call("call_3", { command: "x" })] },
	toolMsg("call_3", true),
];
current = { calls: 0, body: keepLoopBody };
ir = await identExt.route(loopRequest(parallelTurn, loopState), { modelRegistry: registry });
eq("parallel calls track per-signature and escalate", ir.model.provider + "/" + ir.model.id, "testprov/strong-m");
eq("parallel escalation makes zero classifier calls", current.calls, 0);
// The parallel turn's escalation event is the second identical_error_escalation
// line in this log (both scenarios log the same field values, so count them).
let parallelEntries = [];
for (let i = 0; i < 100; i++) {
	parallelEntries = (await readLogLines("log-cfg-ident.jsonl")).filter((e) => e?.event === "identical_error_escalation");
	if (parallelEntries.length >= 2) break;
	await new Promise((resolve) => setTimeout(resolve, 20));
}
eq("parallel escalation logged a second event", parallelEntries.length, 2);
eq("parallel escalation repeatCount", parallelEntries[1]?.repeatCount, 2);
eq("parallel escalation toolErrors", parallelEntries[1]?.toolErrors, 2);
eq("parallel escalation answers", parallelEntries[1]?.answers, 2);

// A succeeding retry of the same signature resets its consecutive count.
const identResetExt = await loadExtension("cfg-identreset", { loopGate: IDENT_GATE });
const resetTurn = [
	{ role: "user", content: "run" },
	{ role: "assistant", content: [call("call_1", { command: "z" })] }, toolMsg("call_1", true),
	{ role: "assistant", content: [call("call_2", { command: "z" })] }, toolMsg("call_2", false, "ok"),
	{ role: "assistant", content: [call("call_3", { command: "z" })] }, toolMsg("call_3", true),
];
current = { calls: 0, body: keepLoopBody };
ir = await identResetExt.route(loopRequest(resetTurn, loopState), { modelRegistry: registry });
eq("an intervening success resets the count", ir.model.provider + "/" + ir.model.id, "testprov/workhorse-m");
eq("the reset scenario falls through to the loop check", current.calls, 1);
eq("no identical event after a success reset", (await readLogLines("log-cfg-identreset.jsonl")).some((e) => e?.event === "identical_error_escalation"), false);

// identicalErrorLimit: 0 disables the rung; the loop check runs as before.
const identOffExt = await loadExtension("cfg-identoff", { loopGate: { ...IDENT_GATE, identicalErrorLimit: 0 } });
current = { calls: 0, body: keepLoopBody };
ir = await identOffExt.route(loopRequest(identTurn, loopState), { modelRegistry: registry });
eq("identicalErrorLimit 0 disables the escalation", ir.model.provider + "/" + ir.model.id, "testprov/workhorse-m");
eq("limit 0 falls through to the loop check", current.calls, 1);
eq("limit 0 logs no identical event", (await readLogLines("log-cfg-identoff.jsonl")).some((e) => e?.event === "identical_error_escalation"), false);

// No loopGate block at all: today's behavior, no identical rung.
current = { calls: 0, body: loopBody };
ir = await registered.route(loopRequest(identTurn, loopState), { modelRegistry: registry });
eq("no loopGate block disables identical escalation", ir.model.provider + "/" + ir.model.id, "testprov/workhorse-m");
eq("no loopGate block makes no classifier call", current.calls, 0);

const noResearcher = await loadExtension("cfg-noresearcher", { models: { workhorse: "testprov/workhorse-m", strong: "testprov/strong-m" } });
current = scenarios.researchAnswer;
r = await routeVia(noResearcher, [{ role: "user", content: "find current sources" }], "high");
eq("high with unset researcher still lands on strong, not workhorse", r.routed, "testprov/strong-m");

// footer status: a fresh turn reports classification progress then latency+model
const statusCalls = [];
const uiCtx = { modelRegistry: registry, ui: { setStatus: (k, t) => statusCalls.push([k, t]) } };
current = scenarios.plainAnswer;
await registered.route(request([{ role: "user", content: "trivial fix" }], "low"), uiCtx);
eq("footer status announces classifying", statusCalls.some(([k, t]) => k === "auto-router" && t === "classifying…"), true);
const lastStatus = [...statusCalls].reverse().find(([k]) => k === "auto-router")?.[1] ?? "";
eq("footer status ends with latency and routed model", /^classify .+ → workhorse-m$/.test(lastStatus), true);
// a continuation does not touch the footer status
const beforeContinuation = statusCalls.length;
current = scenarios.plainAnswer;
await registered.route(contRequest({ model: { provider: "testprov", id: "workhorse-m" }, thinkingLevel: "low" }), uiCtx);
eq("continuation leaves footer status alone", statusCalls.length, beforeContinuation);

clearTimeout(timeline);
rmSync(FAKE_HOME, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
