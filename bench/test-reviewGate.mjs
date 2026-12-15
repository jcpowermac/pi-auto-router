// Unit tests for scripts/review-gate.mjs: the pi-subagents review-loop gate
// (evaluateReview) and the position-debiased pairwise judge (judgeCandidates,
// a JS port of scripts/judge.py with (A,B) + (B,A) passes per adjacent pair).
// Each scenario stubs classifyFn; no classifier server is contacted.
//
// Run: node bench/test-reviewGate.mjs

import { readFileSync } from "node:fs";
import { loadClassifierConfig } from "../scripts/codemode-triage.mjs";
import { evaluateReview, judgeCandidates } from "../scripts/review-gate.mjs";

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
const close = (name, got, want) => ok(`${name} (~${want})`, Math.abs(got - want) < 1e-9);

const choice = (winner, probabilities) => ({ type: "choice", choice: winner, probabilities });
const stop = (answers) => ({ stopReason: "stop", answers });
const failure = { stopReason: "error", answers: {}, errorMessage: "classifier exploded" };
const verdictStop = (blocking, nits, ship) => {
	const probabilities = { blocking_defect: blocking, minor_nits_only: nits, ship };
	const winner = Object.entries(probabilities).reduce((best, [key, p]) => (p > best[1] ? [key, p] : best), ["", -Infinity])[0];
	return stop({ verdict: choice(winner, probabilities) });
};

/** A classifyFn keyed by `${a}|${b}` for judge pairs, recording calls. */
const stubPairs = (table, seen = []) => async (context) => {
	seen.push(context);
	const { task, a, b } = context.state;
	const key = `${a}|${b}`;
	const entry = table[key];
	if (!entry) throw new Error(`no stub for pair: ${key} (task: ${task})`);
	if (entry instanceof Error) throw entry;
	return entry;
};
const pairStop = (a, b, tie, sure) =>
	stop({
		better: choice(a >= b && a >= tie ? "a" : b >= tie ? "b" : "tie", { a, b, tie }),
		confidence: choice(sure >= 0.5 ? "sure" : "unsure", { sure, unsure: 1 - sure }),
	});

/* ---------- evaluateReview ---------- */

const blocking = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => verdictStop(0.9, 0.05, 0.05));
eq("review: blocking defect reruns the worker", blocking.action, "rerun_worker");
eq("review: verdict is reported", blocking.verdict, "blocking_defect");
close("review: pBlocking", blocking.pBlocking, 0.9);
close("review: pNits", blocking.pNits, 0.05);
close("review: pShip", blocking.pShip, 0.05);

const shipped = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => verdictStop(0.05, 0.1, 0.85));
eq("review: clean review is done", shipped.action, "done");
eq("review: ship verdict", shipped.verdict, "ship");

const nits = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => verdictStop(0.1, 0.8, 0.1));
eq("review: nits only is done", nits.action, "done");
eq("review: nits verdict", nits.verdict, "minor_nits_only");

const atThreshold = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => verdictStop(0.6, 0.2, 0.2));
eq("review: reruns at exactly the default block threshold", atThreshold.action, "rerun_worker");
const belowThreshold = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => verdictStop(0.59, 0.2, 0.21));
eq("review: below the block threshold is done", belowThreshold.action, "done");
const customThreshold = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => verdictStop(0.65, 0.2, 0.15), { blockThreshold: 0.7 });
eq("review: blockThreshold option is honoured", customThreshold.action, "done");

const broken = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => failure);
eq("review: classifier error returns action error", broken.action, "error");
eq("review: error message is surfaced", broken.errorMessage, "classifier exploded");
const noStopReason = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => ({ answers: {} }));
eq("review: missing stopReason returns action error", noStopReason.action, "error");
ok("review: missing stopReason still yields an errorMessage", typeof noStopReason.errorMessage === "string" && noStopReason.errorMessage.length > 0);
const thrown = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => { throw new Error("socket hang up"); });
eq("review: a throwing classifier returns action error", thrown.action, "error");
eq("review: thrown message is surfaced", thrown.errorMessage, "socket hang up");
const noAnswer = await evaluateReview({ diffSummary: "diff", reviewOutput: "review" }, async () => stop({}));
eq("review: missing verdict answer returns action error", noAnswer.action, "error");

const diffText = `DIFFSTART${"x".repeat(9000)}DIFFEND`;
const reviewText = `REVSTART${"y".repeat(9000)}REVEND`;
const seen = [];
await evaluateReview({ diffSummary: diffText, reviewOutput: reviewText }, async (context) => {
	seen.push(context);
	return verdictStop(0.1, 0.1, 0.8);
});
const reviewContext = seen[0];
ok("review: diff summary keeps the head", reviewContext.state.diffSummary.startsWith("DIFFSTART"));
ok("review: diff summary is bounded to 4000 chars", reviewContext.state.diffSummary.length === 4000);
ok("review: diff summary drops the tail", !reviewContext.state.diffSummary.includes("DIFFEND"));
ok("review: review output keeps the tail", reviewContext.state.reviewOutput.endsWith("REVEND"));
ok("review: review output is bounded to 8000 chars", reviewContext.state.reviewOutput.length === 8000);
ok("review: review output drops the head", !reviewContext.state.reviewOutput.includes("REVSTART"));
eq("review: verdict question is a choice", reviewContext.questions.verdict.type, "choice");
eq("review: verdict labels", Object.keys(reviewContext.questions.verdict.criteria), ["ship", "minor_nits_only", "blocking_defect"]);
for (const [label, text] of Object.entries(reviewContext.questions.verdict.criteria)) {
	ok(`review: criteria.${label} is a non-empty string`, typeof text === "string" && text.length > 0);
}

/* ---------- judgeCandidates ---------- */

const candidates = (...texts) => texts.map((text, index) => ({ name: `cand-${index}.txt`, text }));

// A genuinely better answer wins both orientations; averaging keeps it.
const clearSeen = [];
const clear = await judgeCandidates(
	{ task: "do the thing", candidates: candidates("GOOD-ANSWER", "BAD-ANSWER") },
	stubPairs(
		{
			"GOOD-ANSWER|BAD-ANSWER": pairStop(0.8, 0.1, 0.1, 0.9),
			"BAD-ANSWER|GOOD-ANSWER": pairStop(0.1, 0.8, 0.1, 0.8),
		},
		clearSeen,
	),
);
eq("judge: clear winner is reported", clear.winnerIndex, 0);
eq("judge: winnerName comes from the candidate", clear.winnerName, "cand-0.txt");
eq("judge: one pair recorded", clear.pairs.length, 1);
close("judge: debiased pFirst averages (A,B) and (B,A)", clear.pairs[0].pFirst, 0.8);
close("judge: debiased pSecond averages both passes", clear.pairs[0].pSecond, 0.1);
close("judge: debiased pTie averages both passes", clear.pairs[0].pTie, 0.1);
close("judge: pSure averages both passes", clear.pairs[0].pSure, 0.85);
eq("judge: pair winner is the first candidate", clear.pairs[0].winner, 0);
eq("judge: pair records candidate names", [clear.pairs[0].a, clear.pairs[0].b], ["cand-0.txt", "cand-1.txt"]);
eq("judge: task is passed through", clearSeen[0].state.task, "do the thing");
eq("judge: better question is a choice over a|b|tie", Object.keys(clearSeen[0].questions.better.criteria), ["a", "b", "tie"]);
eq("judge: confidence question is a choice over sure|unsure", Object.keys(clearSeen[0].questions.confidence.criteria), ["sure", "unsure"]);

// A pure position bias ("always pick a") cancels under averaging: no winner.
const biased = await judgeCandidates(
	{ task: "t", candidates: candidates("FIRST-CANDIDATE", "SECOND-CANDIDATE") },
	stubPairs({
		"FIRST-CANDIDATE|SECOND-CANDIDATE": pairStop(0.9, 0.05, 0.05, 0.9),
		"SECOND-CANDIDATE|FIRST-CANDIDATE": pairStop(0.9, 0.05, 0.05, 0.9),
	}),
);
eq("judge: position bias cancels to a tie", biased.winnerIndex, null);
eq("judge: position bias yields no winnerName", biased.winnerName, null);
close("judge: debiased pFirst under pure position bias", biased.pairs[0].pFirst, 0.475);
close("judge: debiased pSecond under pure position bias", biased.pairs[0].pSecond, 0.475);
eq("judge: position-biased pair has no winner", biased.pairs[0].winner, null);

// tie answers in both passes: no winner.
const tied = await judgeCandidates(
	{ task: "t", candidates: candidates("OPTION-A", "OPTION-B") },
	stubPairs({
		"OPTION-A|OPTION-B": pairStop(0.1, 0.1, 0.8, 0.9),
		"OPTION-B|OPTION-A": pairStop(0.1, 0.1, 0.8, 0.9),
	}),
);
eq("judge: tie pair yields no winner", tied.winnerIndex, null);
eq("judge: tie pair winner is null", tied.pairs[0].winner, null);

// Low pSure in both passes: no winner, even with lopsided probabilities.
const unsure = await judgeCandidates(
	{ task: "t", candidates: candidates("PICK-ME", "OTHER-PICK") },
	stubPairs({
		"PICK-ME|OTHER-PICK": pairStop(0.9, 0.05, 0.05, 0.4),
		"OTHER-PICK|PICK-ME": pairStop(0.05, 0.9, 0.05, 0.4),
	}),
);
eq("judge: unsure pair yields no winner", unsure.winnerIndex, null);
const unsureRelaxed = await judgeCandidates(
	{ task: "t", candidates: candidates("PICK-ME", "OTHER-PICK") },
	stubPairs({
		"PICK-ME|OTHER-PICK": pairStop(0.9, 0.05, 0.05, 0.4),
		"OTHER-PICK|PICK-ME": pairStop(0.05, 0.9, 0.05, 0.4),
	}),
	{ sureThreshold: 0.3 },
);
eq("judge: sureThreshold option is honoured", unsureRelaxed.winnerIndex, 0);

// Three candidates: adjacent pairs, most pair wins takes it.
const three = await judgeCandidates(
	{ task: "t", candidates: candidates("ALPHA", "BETA", "GAMMA") },
	stubPairs({
		"ALPHA|BETA": pairStop(0.85, 0.05, 0.1, 0.9),
		"BETA|ALPHA": pairStop(0.05, 0.85, 0.1, 0.9),
		"BETA|GAMMA": pairStop(0.1, 0.1, 0.8, 0.9), // tie
		"GAMMA|BETA": pairStop(0.1, 0.1, 0.8, 0.9),
	}),
);
eq("judge: three candidates record two pairs", three.pairs.length, 2);
eq("judge: three candidates, clear winner takes it", three.winnerIndex, 0);
eq("judge: three candidates, winnerName", three.winnerName, "cand-0.txt");

// Split decision (1-1 pair wins) is reported as no winner, like judge.py.
const split = await judgeCandidates(
	{ task: "t", candidates: candidates("ONE", "TWO", "THREE") },
	stubPairs({
		"ONE|TWO": pairStop(0.85, 0.05, 0.1, 0.9),
		"TWO|ONE": pairStop(0.05, 0.85, 0.1, 0.9),
		"TWO|THREE": pairStop(0.05, 0.85, 0.1, 0.9),
		"THREE|TWO": pairStop(0.85, 0.05, 0.1, 0.9),
	}),
);
eq("judge: split pair wins are a tie", split.winnerIndex, null);
eq("judge: split pair wins yield no winnerName", split.winnerName, null);

// One orientation throwing and one stopReason=error: counted, not fatal.
const resilient = await judgeCandidates(
	{ task: "t", candidates: candidates("FLAKY-A", "FLAKY-B") },
	stubPairs({
		"FLAKY-A|FLAKY-B": new Error("socket hang up"),
		"FLAKY-B|FLAKY-A": pairStop(0.1, 0.8, 0.1, 0.8),
	}),
);
eq("judge: a throwing pass is not fatal", resilient.winnerIndex, null);
ok("judge: pair records the error", typeof resilient.pairs[0].error === "string" && resilient.pairs[0].error.length > 0);
eq("judge: failed pair has no debiased probabilities", resilient.pairs[0].pFirst, undefined);
const errorResult = await judgeCandidates(
	{ task: "t", candidates: candidates("DOWN-A", "DOWN-B") },
	async () => failure,
);
eq("judge: stopReason=error on both passes is not fatal", errorResult.winnerIndex, null);
ok("judge: stopReason=error surfaces the message", typeof errorResult.pairs[0].error === "string");

// String candidates are accepted; their text doubles as name and body.
const raw = await judgeCandidates(
	{ task: "t", candidates: ["RAW-FIRST", "RAW-SECOND"] },
	stubPairs({
		"RAW-FIRST|RAW-SECOND": pairStop(0.8, 0.1, 0.1, 0.9),
		"RAW-SECOND|RAW-FIRST": pairStop(0.1, 0.8, 0.1, 0.9),
	}),
);
eq("judge: string candidates work", raw.winnerIndex, 0);
eq("judge: string candidate name is the string", raw.winnerName, "RAW-FIRST");

/* ---------- one classifier config reader ---------- */

// review-gate.mjs and codemode-triage.mjs serve the same classifier endpoint,
// so the endpoint config lives in codemode-triage.mjs only.
const source = readFileSync(new URL("../scripts/review-gate.mjs", import.meta.url), "utf8");
ok("config: review-gate imports the shared reader", source.includes("loadClassifierConfig"));
ok("config: review-gate has no second config reader", !source.includes("readClassifierConfig") && !source.includes("CONFIG_PATH"));
const fallbackConfig = loadClassifierConfig("/nonexistent/auto-router.json");
ok("config: an unreadable config falls back to the default endpoint", fallbackConfig.url.endsWith("/v1/systemone"));
ok("config: an unreadable config falls back to the default model", typeof fallbackConfig.model === "string" && fallbackConfig.model.length > 0);
eq("config: no key without a config file", fallbackConfig.key, "");

process.exit(failed ? 1 : 0);
