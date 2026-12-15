// Unit tests for scripts/codemode-triage.mjs: noise-gate batch triage over any
// Jev-like /v1/systemone classifier. Each scenario stubs classifyFn; the
// createHttpClassifier scenarios stub globalThis.fetch. No classifier server
// is contacted.
//
// Run: node bench/test-codemodeTriage.mjs

import { createHttpClassifier, filterPassages, triageProwLogs, triageReviewComments } from "../scripts/codemode-triage.mjs";

let failed = 0;
const ok = (name, condition) => {
	if (condition) console.log(`ok   ${name}`);
	else {
		console.error(`FAIL ${name}`);
		failed++;
	}
};
const eq = (name, got, want) => {
	const g = JSON.stringify(got);
	const w = JSON.stringify(want);
	if (g === w) console.log(`ok   ${name}`);
	else {
		console.error(`FAIL ${name}: got ${g}, want ${w}`);
		failed++;
	}
};

const choice = (winner, probabilities) => ({ type: "choice", choice: winner, probabilities });
const bool = (probability) => ({ type: "bool", probability });
const score = (value) => ({ type: "score", score: value });

/** A classifyFn keyed by the first marker found in the bounded prompt. */
const stubFor = (table, seen = []) => async (context) => {
	seen.push(context);
	const marker = Object.keys(table).find((key) => context.state.prompt.includes(key));
	if (!marker) throw new Error(`no stub for prompt: ${context.state.prompt.slice(0, 60)}`);
	const entry = table[marker];
	if (entry instanceof Error) throw entry;
	return entry;
};

const stop = (answers) => ({ stopReason: "stop", answers });
const failure = { stopReason: "error", answers: {}, errorMessage: "classifier exploded" };

/* ---------- triageProwLogs ---------- */

const prowItems = [
	{ id: "a", job: "unit-MARKA", logTail: "MARKA: TestFoo asserts bar" },
	{ id: "b", job: "unit-MARKB", logTail: "MARKB: quota exceeded" },
	{ id: "c", job: "e2e-MARKC", logTail: "MARKC: dial tcp timeout" },
];
const prowTable = {
	MARKA: stop({ category: choice("code_regression", { code_regression: 0.8, infra_or_quota: 0.1, known_flake_or_timeout: 0.1 }), actionable: bool(0.2) }),
	MARKB: stop({ category: choice("infra_or_quota", { code_regression: 0.05, infra_or_quota: 0.9, known_flake_or_timeout: 0.05 }), actionable: bool(0.1) }),
	MARKC: stop({ category: choice("known_flake_or_timeout", { code_regression: 0.04, infra_or_quota: 0.1, known_flake_or_timeout: 0.86 }), actionable: bool(0.86) }),
};
const prowSeen = [];
const prow = await triageProwLogs(prowItems, stubFor(prowTable, prowSeen));
eq("prow: ranked by pActionable descending", prow.actionable, [
	{ id: "c", category: "known_flake_or_timeout", pActionable: 0.86 },
	{ id: "a", category: "code_regression", pActionable: 0.2 },
]);
eq("prow: infra filtered out", prow.filteredOut, 1);
eq("prow: no errors", prow.errors, 0);

const prowContext = prowSeen.find((context) => context.state.prompt.includes("MARKA"));
eq("prow: category question is a choice", prowContext.questions.category.type, "choice");
eq("prow: category labels", Object.keys(prowContext.questions.category.criteria), ["code_regression", "infra_or_quota", "known_flake_or_timeout"]);
eq("prow: actionable question is bool", prowContext.questions.actionable.type, "bool");
ok("prow: actionable criteria true/false present", typeof prowContext.questions.actionable.criteria.true === "string" && typeof prowContext.questions.actionable.criteria.false === "string");
ok("prow: prompt carries the log tail", prowContext.state.prompt.includes("TestFoo asserts bar"));

// Threshold is honoured: 0.86 flake drops out at 0.9.
const strict = await triageProwLogs(prowItems, stubFor(prowTable), { threshold: 0.9 });
eq("prow: threshold drops below-cutoff items", strict.actionable.map((item) => item.id), ["a"]);
eq("prow: threshold counts the rest as filtered", strict.filteredOut, 2);

// Log tails are bounded to the last 6000 chars.
const longTail = `START${"x".repeat(9000)}ENDMARK`;
const tailSeen = [];
await triageProwLogs([{ id: "big", job: "unit", logTail: longTail }], stubFor({ ENDMARK: prowTable.MARKC }, tailSeen));
const tailPrompt = tailSeen[0].state.prompt;
ok("prow: keeps the newest log lines", tailPrompt.includes("ENDMARK"));
ok("prow: drops the oldest log lines", !tailPrompt.includes("START"));
ok(`prow: prompt bounded to the tail (${tailPrompt.length} chars)`, tailPrompt.length <= 6_200);

// One throwing classifier and one error result never crash the batch.
const resilient = await triageProwLogs(
	[
		{ id: "ok", logTail: "MARKC: flake" },
		{ id: "throws", logTail: "MARKTHROW: boom" },
		{ id: "errors", logTail: "MARKFAIL: nope" },
	],
	stubFor({ MARKC: prowTable.MARKC, MARKTHROW: new Error("socket hang up"), MARKFAIL: failure }),
);
eq("prow: classifier failures are counted, not thrown", resilient.errors, 2);
eq("prow: surviving items still classified", resilient.actionable.map((item) => item.id), ["ok"]);
eq("prow: failed items are not filtered out", resilient.filteredOut, 0);

/* ---------- triageReviewComments ---------- */

const reviewComments = [
	{ id: "bug", author: "MARKAUTHOR", path: "src/MARKBUG.ts", body: "MARKBUG: null deref when cache is cold" },
	{ id: "nit", author: "bot", path: "src/other.ts", body: "MARKNIT: nice work, maybe a comma" },
	{ id: "fix", author: "reviewer", path: "src/fix.ts", body: "MARKFIX: extract the duplicate branch" },
];
const reviewTable = {
	MARKBUG: stop({ kind: choice("blocking_bug", { blocking_bug: 0.9, actionable_improvement: 0.05, nit_or_praise_or_bot: 0.05 }), severity: score(2.8) }),
	MARKNIT: stop({ kind: choice("nit_or_praise_or_bot", { blocking_bug: 0.02, actionable_improvement: 0.03, nit_or_praise_or_bot: 0.95 }), severity: score(0.4) }),
	MARKFIX: stop({ kind: choice("actionable_improvement", { blocking_bug: 0.1, actionable_improvement: 0.8, nit_or_praise_or_bot: 0.1 }), severity: score(1.9) }),
};
const reviewSeen = [];
const reviews = await triageReviewComments(reviewComments, stubFor(reviewTable, reviewSeen));
eq("reviews: ranked by severity descending", reviews.actionable, [
	{ id: "bug", kind: "blocking_bug", score: 2.8 },
	{ id: "fix", kind: "actionable_improvement", score: 1.9 },
]);
eq("reviews: praise and nits filtered out", reviews.filteredOut, 1);
eq("reviews: no errors", reviews.errors, 0);

const reviewContext = reviewSeen.find((context) => context.state.prompt.includes("MARKBUG"));
eq("reviews: severity criteria are ordered", reviewContext.questions.severity.criteria, ["non_actionable", "minor_nit", "should_fix", "must_fix_blocker"]);
eq("reviews: severity is a score question", reviewContext.questions.severity.type, "score");
ok("reviews: prompt carries author and path", reviewContext.state.prompt.includes("MARKAUTHOR") && reviewContext.state.prompt.includes("src/MARKBUG.ts"));

// A "nit" label still surfaces when the probabilities lean actionable.
const nitButBlocking = await triageReviewComments(
	[{ id: "x", body: "MARKX: looks like a nit but breaks retries" }],
	stubFor({ MARKX: stop({ kind: choice("nit_or_praise_or_bot", { blocking_bug: 0.7, actionable_improvement: 0.2, nit_or_praise_or_bot: 0.1 }), severity: score(0.9) }) }),
);
eq("reviews: high blocking probability keeps a nit-labelled comment", nitButBlocking.actionable.map((item) => item.id), ["x"]);

// Bodies are bounded to 4000 chars.
const bodySeen = [];
await triageReviewComments([{ id: "long", body: `HEAD${"y".repeat(5000)}TAILMARK` }], stubFor({ HEAD: reviewTable.MARKFIX }, bodySeen));
const bodyPrompt = bodySeen[0].state.prompt;
ok("reviews: keeps the start of the body", bodyPrompt.includes("HEAD"));
ok("reviews: drops the overflow", !bodyPrompt.includes("TAILMARK"));
ok(`reviews: prompt bounded to the body cap (${bodyPrompt.length} chars)`, bodyPrompt.length <= 4_100);

const reviewResilient = await triageReviewComments(
	[
		{ id: "ok", body: "MARKFIX: keep me" },
		{ id: "bad", body: "MARKTHROW: boom" },
	],
	stubFor({ MARKFIX: reviewTable.MARKFIX, MARKTHROW: new Error("timeout") }),
);
eq("reviews: classifier failure counted", reviewResilient.errors, 1);
eq("reviews: survivors kept", reviewResilient.actionable.map((item) => item.id), ["ok"]);

/* ---------- filterPassages ---------- */

const claim = "MARKCLAIM: the retry budget is 3";
const passages = [
	{ url: "https://a/MARKP1", title: "Retries", text: "MARKP1: three attempts then fail" },
	{ url: "https://b/MARKP2", title: "Pricing", text: "MARKP2: unrelated pricing page" },
	{ url: "https://c/MARKP3", title: "Config", text: "MARKP3: retryBudget defaults to 3" },
];
const passageTable = {
	MARKP1: stop({ relevant: bool(0.92) }),
	MARKP2: stop({ relevant: bool(0.2) }),
	MARKP3: stop({ relevant: bool(0.55) }),
};
const passageSeen = [];
const filtered = await filterPassages(claim, passages, stubFor(passageTable, passageSeen));
eq("passages: kept above threshold, sorted descending", filtered.passages.map((passage) => [passage.url, passage.probability]), [
	["https://a/MARKP1", 0.92],
	["https://c/MARKP3", 0.55],
]);
eq("passages: dropped count", filtered.droppedCount, 1);
eq("passages: no errors", filtered.errors, 0);
const passageContext = passageSeen.find((context) => context.state.prompt.includes("MARKP1"));
ok("passages: prompt carries claim and passage", passageContext.state.prompt.includes(claim) && passageContext.state.prompt.includes("three attempts then fail"));
eq("passages: relevant question is bool", passageContext.questions.relevant.type, "bool");

const longPassageSeen = [];
await filterPassages(claim, [{ url: "u", text: `HEAD${"z".repeat(5000)}TAILMARK` }], stubFor({ HEAD: passageTable.MARKP1 }, longPassageSeen));
const passagePrompt = longPassageSeen[0].state.prompt;
ok("passages: drops the overflow", !passagePrompt.includes("TAILMARK"));
ok(`passages: prompt bounded to the text cap (${passagePrompt.length} chars)`, passagePrompt.length <= 4_100);

const passageResilient = await filterPassages(claim, [
	{ url: "a", text: "MARKP1: yes" },
	{ url: "b", text: "MARKTHROW: boom" },
], stubFor({ MARKP1: passageTable.MARKP1, MARKTHROW: new Error("503") }));
eq("passages: classifier failure counted", passageResilient.errors, 1);
eq("passages: failure is not a drop", passageResilient.droppedCount, 0);

/* ---------- bounded concurrency ---------- */

const parallelProbe = (peakRef, delayMs) => async (context) => {
	peakRef.inFlight++;
	peakRef.peak = Math.max(peakRef.peak, peakRef.inFlight);
	await new Promise((resolve) => setTimeout(resolve, delayMs));
	peakRef.inFlight--;
	return stop({ category: choice("code_regression", { code_regression: 0.9, infra_or_quota: 0.05, known_flake_or_timeout: 0.05 }), actionable: bool(0.9) });
};
const sixItems = Array.from({ length: 6 }, (_, index) => ({ id: `i${index}`, logTail: `log ${index}` }));

const twoWide = { inFlight: 0, peak: 0 };
const twoWideResult = await triageProwLogs(sixItems, parallelProbe(twoWide, 5), { concurrency: 2 });
eq("concurrency: explicit bound reached", twoWide.peak, 2);
eq("concurrency: every item still classified", twoWideResult.actionable.length, 6);

const defaultWide = { inFlight: 0, peak: 0 };
const eightItems = Array.from({ length: 8 }, (_, index) => ({ id: `i${index}`, logTail: `log ${index}` }));
await triageProwLogs(eightItems, parallelProbe(defaultWide, 5));
eq("concurrency: default is 4", defaultWide.peak, 4);

/* ---------- createHttpClassifier wire mapping ---------- */

const wireQuestions = {
	category: { type: "choice", instructions: "What broke?", criteria: { code_regression: "code", infra_or_quota: "infra", known_flake_or_timeout: "flake" } },
	actionable: { type: "bool", instructions: "Developer action?", criteria: { true: "yes it is", false: "no it is not" } },
	severity: { type: "score", instructions: "How bad?", criteria: ["non_actionable", "minor_nit", "should_fix", "must_fix_blocker"] },
};
const wireBody = {
	answers: {
		category: { type: "choice", choice: "code_regression", probabilities: { code_regression: 0.7, infra_or_quota: 0.2, known_flake_or_timeout: 0.1 } },
		actionable: { type: "choice", choice: "yes", probabilities: { yes: 0.88, no: 0.12 } },
		severity: { type: "choice", choice: "3", probabilities: { "0": 0.1, "1": 0.2, "2": 0.3, "3": 0.4 } },
	},
};
let request;
globalThis.fetch = async (url, init) => {
	request = { url, init, body: JSON.parse(init.body) };
	return { ok: true, status: 200, json: async () => wireBody };
};

const classify = createHttpClassifier({ url: "http://classifier.test/v1/systemone", model: "some-classifier", key: "secret", timeoutMs: 5_000 });
const result = await classify({ state: { prompt: "MARKPROMPT" }, questions: wireQuestions });

eq("http: posts to the configured url", request.url, "http://classifier.test/v1/systemone");
eq("http: posts JSON", request.init.method, "POST");
ok("http: sends the bearer key", request.init.headers?.authorization === "Bearer secret" || request.init.headers?.Authorization === "Bearer secret");
eq("http: sends the model", request.body.model, "some-classifier");
eq("http: passes state through", request.body.state, { prompt: "MARKPROMPT" });
eq("http: bool becomes a yes/no choice", request.body.questions.actionable, { type: "choice", instructions: "Developer action?", criteria: { yes: "yes it is", no: "no it is not" } });
eq("http: score becomes an indexed choice", request.body.questions.severity.criteria, { 0: "non_actionable", 1: "minor_nit", 2: "should_fix", 3: "must_fix_blocker" });
eq("http: choice passes through labelled", request.body.questions.category.criteria.code_regression, "code");
ok("http: aborts the request on timeout", request.init.signal instanceof AbortSignal);

eq("http: stopReason stop", result.stopReason, "stop");
eq("http: bool answer restored", result.answers.actionable, { type: "bool", probability: 0.88 });
eq("http: choice answer restored", [result.answers.category.choice, Object.keys(result.answers.category.probabilities)], ["code_regression", ["code_regression", "infra_or_quota", "known_flake_or_timeout"]]);
eq("http: score answer restored as an expected value", result.answers.severity.score, 2);

// The adapter and the triage batch share one code path end to end.
const endToEnd = await triageProwLogs([{ id: "e2e", logTail: "MARKPROMPT" }], createHttpClassifier({ url: "http://classifier.test/v1/systemone", model: "some-classifier", key: "secret" }));
eq("http: triage consumes the adapter result", endToEnd.actionable, [{ id: "e2e", category: "code_regression", pActionable: 0.88 }]);
eq("http: adapter result leaves no errors", endToEnd.errors, 0);

// A failing server is an error result, never a throw.
globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => "unavailable" });
const unavailable = await createHttpClassifier({ url: "http://classifier.test/v1/systemone", model: "m" })({ state: { prompt: "p" }, questions: { actionable: wireQuestions.actionable } });
eq("http: non-2xx is stopReason error", unavailable.stopReason, "error");
ok("http: non-2xx carries a message", typeof unavailable.errorMessage === "string" && unavailable.errorMessage.length > 0);

// A thrown transport error is an error result too.
globalThis.fetch = async () => {
	throw new Error("ECONNREFUSED");
};
const refused = await createHttpClassifier({ url: "http://classifier.test/v1/systemone", model: "m" })({ state: { prompt: "p" }, questions: { actionable: wireQuestions.actionable } });
eq("http: transport failure is stopReason error", refused.stopReason, "error");
ok("http: transport failure keeps the cause", String(refused.errorMessage).includes("ECONNREFUSED"));

// Malformed JSON body is an error result.
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => JSON.parse("not json") });
const malformed = await createHttpClassifier({ url: "http://classifier.test/v1/systemone", model: "m" })({ state: { prompt: "p" }, questions: { actionable: wireQuestions.actionable } });
eq("http: malformed body is stopReason error", malformed.stopReason, "error");

/* ---------- probability bounds and score indices ---------- */

const scoreAnswer = (probabilities) => async () => ({ ok: true, status: 200, json: async () => ({ answers: { severity: { type: "choice", choice: "3", probabilities } } }) });

// A score question answered with label keys instead of the wire indices 0..n-1
// is an error: read as an expected value it is NaN, and a NaN severity would
// fail open as an actionable review comment.
globalThis.fetch = async () => ({
	ok: true,
	status: 200,
	json: async () => ({
		answers: {
			kind: { type: "choice", choice: "blocking_bug", probabilities: { blocking_bug: 0.9, actionable_improvement: 0.05, nit_or_praise_or_bot: 0.05 } },
			severity: { probabilities: { low: 0.8, high: 0.2 } },
		},
	}),
});
const labelledScore = await triageReviewComments([{ id: "labels", body: "MARKLABEL" }], createHttpClassifier({ url: "http://classifier.test/v1/systemone", model: "m" }));
eq("http: label-keyed score probabilities are an error", labelledScore.errors, 1);
eq("http: label-keyed score fails closed, not open", labelledScore.actionable, []);

// Probabilities are bounded to [0, 1]: a logit is not a probability.
globalThis.fetch = scoreAnswer({ "0": 0.1, "1": 0.2, "2": 0.3, "3": 1.4 });
const aboveOne = await createHttpClassifier({ url: "http://classifier.test/v1/systemone", model: "m" })({ state: { prompt: "p" }, questions: { severity: wireQuestions.severity } });
eq("http: probability above 1 is stopReason error", aboveOne.stopReason, "error");

globalThis.fetch = scoreAnswer({ "0": 0.1, "1": 0.2, "2": 0.3, "3": -0.4 });
const belowZero = await createHttpClassifier({ url: "http://classifier.test/v1/systemone", model: "m" })({ state: { prompt: "p" }, questions: { severity: wireQuestions.severity } });
eq("http: negative probability is stopReason error", belowZero.stopReason, "error");

// An index key the criteria do not have also errors, never a partial sum.
globalThis.fetch = scoreAnswer({ "0": 0.5, "2": 0.5 });
const missingIndex = await createHttpClassifier({ url: "http://classifier.test/v1/systemone", model: "m" })({ state: { prompt: "p" }, questions: { severity: wireQuestions.severity } });
eq("http: missing score index is stopReason error", missingIndex.stopReason, "error");

process.exit(failed ? 1 : 0);
