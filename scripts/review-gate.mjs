#!/usr/bin/env node
// Review-loop gate for pi-subagents reviewers, plus a position-debiased
// pairwise judge (a JS port of scripts/judge.py with an (A,B) and a (B,A)
// pass per adjacent pair, so a classifier's position bias cancels out).
// Serves any Jev-like /v1/systemone classifier; zero dependencies: Node stdlib.
//
//   import { evaluateReview, judgeCandidates } from "./review-gate.mjs";
//   await evaluateReview({ diffSummary, reviewOutput }, classify);
//   await judgeCandidates({ task, candidates }, classify);
//
//   node scripts/review-gate.mjs review --review <file|-> [--diff <file>] [--threshold 0.6] [--url <url>] [--model <id>] [--key <key>]
//   node scripts/review-gate.mjs judge --task "..." --candidate a.txt --candidate b.txt [...] [--url <url>] [--model <id>] [--key <key>]
//
// The CLI prints one JSON document on stdout and exits 0; usage/IO failures exit 1,
// classifier failures are reported in the JSON with action "error".
// The CLI reads url/model/key from ~/.pi/agent/auto-router.json (the same
// `classifier` block extensions/classifier-provider.ts registers), overridable
// with --url/--model/--key.
//
// Run: node bench/test-reviewGate.mjs

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createHttpClassifier } from "./codemode-triage.mjs";

const DIFF_CHARS = 4_000;
const REVIEW_CHARS = 8_000;
const CONFIG_PATH = join(homedir(), ".pi", "agent", "auto-router.json");
const DEFAULT_URL = "http://127.0.0.1:8000/v1/systemone";
const DEFAULT_MODEL = "OpenJev-Flash-9B-MLX-4bit";
const USAGE =
	"usage: node scripts/review-gate.mjs review --review <file|-> [--diff <file>] [--threshold 0.6] [--url <url>] [--model <id>] [--key <key>]\n" +
	'       node scripts/review-gate.mjs judge --task "..." --candidate a.txt --candidate b.txt [...] [--url <url>] [--model <id>] [--key <key>]';

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const argmax = (probabilities) =>
	Object.entries(probabilities ?? {}).reduce((best, [key, p]) => (num(p) > num(best[1]) ? [key, p] : best), ["", -Infinity])[0];
const firstChars = (text, max) => String(text ?? "").slice(0, max);
const lastChars = (text, max) => String(text ?? "").slice(-max);

const VERDICT_CRITERIA = {
	ship: "Approved, clean, or no defects found",
	minor_nits_only: "Style suggestions, optional cleanups, or non-blocking notes only",
	blocking_defect: "Concrete bug, regression, security flaw, missing test, or broken requirement",
};
const BETTER_CRITERIA = {
	a: "Answer `a` completes the task clearly better than answer `b`",
	b: "Answer `b` completes the task clearly better than answer `a`",
	tie: "The answers are roughly equal, or neither is usable",
};
const CONFIDENCE_CRITERIA = {
	sure: "One answer is clearly better",
	unsure: "It is close, ambiguous, or neither answer is usable",
};
const hasValidProbs = (probs) => typeof probs === "object" && probs !== null && Object.keys(probs).length > 0 && Object.values(probs).every((v) => Number.isFinite(v));

const stopError = (result) =>
	String(result?.errorMessage ?? `classifier stopped: ${result?.stopReason ?? "no result"}`);

/** Gate one reviewer's output: rerun the worker only on a confident blocking verdict. */
export async function evaluateReview({ diffSummary, reviewOutput } = {}, classifyFn, options = { blockThreshold: 0.6 }) {
	const { blockThreshold = 0.6 } = options ?? {};
	const questions = {
		verdict: { type: "choice", instructions: "What does this review conclude?", criteria: VERDICT_CRITERIA },
	};
	const state = { diffSummary: firstChars(diffSummary, DIFF_CHARS), reviewOutput: lastChars(reviewOutput, REVIEW_CHARS) };
	let result;
	try {
		result = await classifyFn({ state, questions });
	} catch (error) {
		return { action: "error", errorMessage: error instanceof Error ? error.message : String(error) };
	}
	if (result?.stopReason !== "stop") return { action: "error", errorMessage: stopError(result) };
	const answer = result.answers?.verdict;
	if (!hasValidProbs(answer?.probabilities)) return { action: "error", errorMessage: "classifier returned no answer for verdict" };
	const pBlocking = num(answer.probabilities.blocking_defect);
	const pNits = num(answer.probabilities.minor_nits_only);
	const pShip = num(answer.probabilities.ship);
	const verdict = answer.choice ?? argmax(answer.probabilities);
	return { action: pBlocking >= blockThreshold ? "rerun_worker" : "done", verdict, pBlocking, pNits, pShip };
}

/** One classifier call for a pair orientation; failures become `{ error }`. */
const askPair = async (classifyFn, task, a, b) => {
	const questions = {
		better: { type: "choice", instructions: "Which answer better completes `task`?", criteria: BETTER_CRITERIA },
		confidence: { type: "choice", instructions: "How confident are you in the `better` judgement?", criteria: CONFIDENCE_CRITERIA },
	};
	let result;
	try {
		result = await classifyFn({ state: { task, a, b }, questions });
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
	if (result?.stopReason !== "stop") return { error: stopError(result) };
	const better = result.answers?.better?.probabilities;
	const confidence = result.answers?.confidence?.probabilities;
	if (!hasValidProbs(better) || !hasValidProbs(confidence)) return { error: "classifier returned no answer for better/confidence" };
	return { better: { a: num(better.a), b: num(better.b), tie: num(better.tie) }, pSure: num(confidence.sure) };
};

const normalizeCandidate = (candidate, index) =>
	typeof candidate === "string"
		? { name: candidate, text: candidate }
		: { name: candidate?.name ?? `candidate-${index + 1}`, text: String(candidate?.text ?? "") };

/** Best-of-N over adjacent pairs with position debiasing: each pair is asked
 * as (A,B) and as (B,A), probabilities are averaged per side, and a side wins
 * only on pSure >= sureThreshold and a strictly greater debiased probability
 * than both the opponent and `tie`. */
export async function judgeCandidates({ task, candidates } = {}, classifyFn, options = { sureThreshold: 0.6 }) {
	const { sureThreshold = 0.6 } = options ?? {};
	if (!Array.isArray(candidates) || candidates.length < 2) {
		throw new Error("judgeCandidates needs at least two candidates");
	}
	const items = candidates.map(normalizeCandidate);
	const wins = new Array(items.length).fill(0);
	const pairs = [];
	for (let i = 0; i < items.length - 1; i++) {
		const [first, second] = [items[i], items[i + 1]];
		const [one, two] = await Promise.all([
			askPair(classifyFn, task, first.text, second.text),
			askPair(classifyFn, task, second.text, first.text),
		]);
		if (one.error || two.error) {
			pairs.push({ a: first.name, b: second.name, error: one.error ?? two.error, winner: null });
			continue;
		}
		const pFirst = (one.better.a + two.better.b) / 2;
		const pSecond = (one.better.b + two.better.a) / 2;
		const pTie = (one.better.tie + two.better.tie) / 2;
		const pSure = (one.pSure + two.pSure) / 2;
		let winner = null;
		if (pSure >= sureThreshold) {
			if (pFirst > pSecond && pFirst > pTie) winner = 0;
			else if (pSecond > pFirst && pSecond > pTie) winner = 1;
		}
		if (winner !== null) wins[i + winner] += 1;
		pairs.push({ a: first.name, b: second.name, pFirst, pSecond, pTie, pSure, winner });
	}
	const best = Math.max(...wins);
	const leaders = wins.map((count, index) => (count === best ? index : -1)).filter((index) => index >= 0);
	const winnerIndex = best === 0 || leaders.length > 1 ? null : leaders[0];
	return { winnerIndex, winnerName: winnerIndex === null ? null : items[winnerIndex].name, pairs };
}

/** The `classifier` block of ~/.pi/agent/auto-router.json, or empty when unreadable. */
const readClassifierConfig = () => {
	try {
		return JSON.parse(readFileSync(CONFIG_PATH, "utf8"))?.classifier ?? {};
	} catch {
		return {};
	}
};

const readFile = (path, fail) => {
	try {
		return path === "-" ? readFileSync(0, "utf8") : readFileSync(path, "utf8");
	} catch (error) {
		fail(`cannot read ${path}: ${error instanceof Error ? error.message : error}`);
	}
};

const main = async () => {
	const fail = (message) => {
		console.error(`${message}\n${USAGE}`);
		process.exit(1);
	};
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			review: { type: "string" },
			diff: { type: "string" },
			threshold: { type: "string" },
			task: { type: "string" },
			candidate: { type: "string", multiple: true },
			url: { type: "string" },
			model: { type: "string" },
			key: { type: "string" },
		},
	});
	const command = positionals[0];
	if (command !== "review" && command !== "judge") fail(`unknown command ${command ?? "(none)"}`);
	const config = readClassifierConfig();
	const classifyFn = createHttpClassifier({
		url: values.url ?? config.url ?? DEFAULT_URL,
		model: values.model ?? config.model ?? DEFAULT_MODEL,
		key: values.key ?? config.key ?? "",
		timeoutMs: config.timeoutMs,
	});
	let output;
	if (command === "review") {
		if (!values.review) fail("--review is required");
		const threshold = values.threshold === undefined ? 0.6 : Number(values.threshold);
		if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) fail("--threshold must be a number between 0 and 1");
		const reviewOutput = readFile(values.review, fail);
		const diffSummary = values.diff === undefined ? "" : readFile(values.diff, fail);
		output = await evaluateReview({ diffSummary, reviewOutput }, classifyFn, { blockThreshold: threshold });
	} else {
		if (!values.task) fail("--task is required");
		const files = values.candidate ?? [];
		if (files.length < 2) fail("at least two --candidate files are required");
		const candidates = files.map((file) => ({ name: file, text: readFile(file, fail) }));
		output = await judgeCandidates({ task: values.task, candidates }, classifyFn);
	}
	console.log(JSON.stringify(output, null, "\t"));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
