#!/usr/bin/env node
// Noise-gate batch triage: send CI logs, review comments or retrieved passages
// through a Jev-like /v1/systemone classifier and keep only what a developer
// should read. One code path, two entry points:
//
//   import { triageProwLogs } from "./codemode-triage.mjs";
//   await triageProwLogs(items, (context) => models.classify(classifierModel, context));
//
//   node scripts/codemode-triage.mjs --mode prow|reviews|passages --input file.json
//
// The CLI reads url/model/key from ~/.pi/agent/auto-router.json (the same
// `classifier` block extensions/classifier-provider.ts registers), overridable
// with --url/--model/--key. Zero dependencies: Node stdlib only.
//
// Run: node bench/test-codemodeTriage.mjs

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const LOG_TAIL_CHARS = 6_000;
const TEXT_CHARS = 4_000;
const CONFIG_PATH = join(homedir(), ".pi", "agent", "auto-router.json");
const DEFAULT_URL = "http://127.0.0.1:8000/v1/systemone";
const DEFAULT_MODEL = "OpenJev-Flash-9B-MLX-4bit";
const USAGE = "usage: node scripts/codemode-triage.mjs --mode prow|reviews|passages --input <file.json> [--claim <text>] [--url <url>] [--model <id>] [--key <key>] [--threshold 0.5] [--concurrency 4]";

const CATEGORY_CRITERIA = {
	code_regression: "Failing test, build or lint traceable to the change under test",
	infra_or_quota: "Cloud quota, capacity, permission, image pull or cluster infrastructure failure",
	known_flake_or_timeout: "Transient timeout, network blip or known flaky test unrelated to the change",
};
const ACTIONABLE_CRITERIA = {
	true: "Likely caused by code/config changes and actionable by a developer",
	false: "Transient CI, cloud quota, network outage, or unrelated flake",
};
const REVIEW_KIND_CRITERIA = {
	blocking_bug: "Defect, regression or broken requirement that must be fixed before merge",
	actionable_improvement: "Concrete change worth making before merge",
	nit_or_praise_or_bot: "Style nit, praise, summary or automated bot output",
};
const REVIEW_SEVERITIES = ["non_actionable", "minor_nit", "should_fix", "must_fix_blocker"];
const PASSAGE_CRITERIA = {
	true: "Directly answers, supports, or refutes the claim with concrete facts",
	false: "Tangential, boilerplate, or unrelated",
};

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const argmax = (probabilities) =>
	Object.entries(probabilities ?? {}).reduce((best, [key, p]) => (num(p) > num(best[1]) ? [key, p] : best), ["", -Infinity])[0];
const firstChars = (text, max) => String(text ?? "").slice(0, max);
const lastChars = (text, max) => String(text ?? "").slice(-max);

/** Run `fn` over `items` with at most `concurrency` calls in flight, keeping order. */
const mapLimit = async (items, concurrency, fn) => {
	const results = new Array(items.length);
	// A non-finite call from library code would make the Array.from length NaN.
	const limit = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 4;
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index], index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
};

/** One classifier call. Transport throws, error results and missing answers all
 * become `{ error }` so a batch reports the count instead of crashing. */
const ask = async (classifyFn, prompt, questions) => {
	try {
		const result = await classifyFn({ state: { prompt }, questions });
		if (result?.stopReason !== "stop") {
			return { error: String(result?.errorMessage ?? `classifier stopped: ${result?.stopReason ?? "no result"}`) };
		}
		const answers = result.answers ?? {};
		const missing = Object.keys(questions).filter((id) => answers[id] == null);
		if (missing.length) return { error: `classifier returned no answer for ${missing.join(", ")}` };
		return { answers };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
};

const readBool = (answer) => num(answer.probability ?? answer.probabilities?.yes);
const readChoice = (answer) => answer.choice ?? argmax(answer.probabilities);
const readScore = (answer) =>
	num(answer.score ?? Object.entries(answer.probabilities ?? {}).reduce((sum, [key, p]) => sum + Number(key) * num(p), 0));

/** Keep only CI failures a developer should act on. */
export async function triageProwLogs(items, classifyFn, options = {}) {
	const { threshold = 0.5, concurrency = 4 } = options;
	const results = await mapLimit(items, concurrency, async (item) => {
		const prompt = `CI job: ${item.job ?? "unknown"}\n\nLog tail:\n${lastChars(item.logTail, LOG_TAIL_CHARS)}`;
		const asked = await ask(classifyFn, prompt, {
			category: { type: "choice", instructions: "What broke the CI job?", criteria: CATEGORY_CRITERIA },
			actionable: { type: "bool", instructions: "Can a developer fix this from the log tail?", criteria: ACTIONABLE_CRITERIA },
		});
		if (asked.error) return { failed: true };
		const category = readChoice(asked.answers.category);
		const pActionable = readBool(asked.answers.actionable);
		return { kept: pActionable >= threshold || category === "code_regression", entry: { id: item.id, category, pActionable } };
	});
	return {
		actionable: results
			.filter((result) => result.kept)
			.map((result) => result.entry)
			.sort((a, b) => b.pActionable - a.pActionable),
		filteredOut: results.filter((result) => !result.failed && !result.kept).length,
		errors: results.filter((result) => result.failed).length,
	};
}

/** Keep only review comments worth reading: blocking bugs and real fixes. */
export async function triageReviewComments(comments, classifyFn, options = {}) {
	const { threshold = 0.5, concurrency = 4 } = options;
	const results = await mapLimit(comments, concurrency, async (comment) => {
		const prompt = `File: ${comment.path ?? "unknown"}\nAuthor: ${comment.author ?? "unknown"}\n\n${firstChars(comment.body, TEXT_CHARS)}`;
		const asked = await ask(classifyFn, prompt, {
			kind: { type: "choice", instructions: "What kind of review comment is this?", criteria: REVIEW_KIND_CRITERIA },
			severity: { type: "score", instructions: "How severe is it?", criteria: REVIEW_SEVERITIES },
		});
		if (asked.error) return { failed: true };
		const kind = readChoice(asked.answers.kind);
		const probabilities = asked.answers.kind.probabilities ?? {};
		const score = readScore(asked.answers.severity);
		// A nit label alone is not enough to drop a comment whose probabilities
		// still lean actionable.
		const blockedByLabel =
			kind === "nit_or_praise_or_bot" && score < 1.5 && num(probabilities.blocking_bug) + num(probabilities.actionable_improvement) < threshold;
		return { dropped: blockedByLabel, entry: { id: comment.id, kind, score } };
	});
	return {
		actionable: results
			.filter((result) => !result.failed && !result.dropped)
			.map((result) => result.entry)
			.sort((a, b) => b.score - a.score),
		filteredOut: results.filter((result) => result.dropped).length,
		errors: results.filter((result) => result.failed).length,
	};
}

/** Keep only retrieved passages that bear on the claim. */
export async function filterPassages(claim, passages, classifyFn, options = {}) {
	const { threshold = 0.5, concurrency = 4 } = options;
	const results = await mapLimit(passages, concurrency, async (passage) => {
		const prompt = `Claim: ${claim}\n\nPassage (${passage.title ?? passage.url ?? "untitled"}):\n${firstChars(passage.text, TEXT_CHARS)}`;
		const asked = await ask(classifyFn, prompt, {
			relevant: { type: "bool", instructions: "Does the passage bear on the claim?", criteria: PASSAGE_CRITERIA },
		});
		if (asked.error) return { failed: true };
		const probability = readBool(asked.answers.relevant);
		return { kept: probability >= threshold, entry: { ...passage, probability } };
	});
	return {
		passages: results
			.filter((result) => result.kept)
			.map((result) => result.entry)
			.sort((a, b) => b.probability - a.probability),
		droppedCount: results.filter((result) => !result.failed && !result.kept).length,
		errors: results.filter((result) => result.failed).length,
	};
}

/** One question in the wire form every /v1/systemone server scores: `bool`
 * becomes a yes/no choice, `score` an indexed choice answered by expected value. */
const wireQuestion = (question) => {
	if (question.type === "bool") {
		return { type: "choice", instructions: question.instructions, criteria: { yes: question.criteria.true, no: question.criteria.false } };
	}
	if (question.type === "score") {
		return { type: "choice", instructions: question.instructions, criteria: Object.fromEntries(question.criteria.map((label, index) => [String(index), label])) };
	}
	return { type: "choice", instructions: question.instructions, criteria: { ...question.criteria } };
};

const isProbability = (value) => Number.isFinite(value) && value >= 0 && value <= 1;
const isValidProbs = (probs) => {
	if (typeof probs !== "object" || probs === null) return false;
	const entries = Object.entries(probs);
	if (entries.length === 0) return false;
	return entries.every(([, v]) => isProbability(v));
};

const readWireAnswer = (question, answer) => {
	if (question.type === "bool") {
		const probability = answer.probabilities?.yes;
		return isProbability(probability) ? { type: "bool", probability } : undefined;
	}
	if (question.type === "score") {
		if (answer.type === "score" && Number.isFinite(answer.score)) return { type: "score", score: answer.score };
		const probabilities = answer.probabilities ?? {};
		if (!isValidProbs(probabilities)) return undefined;
		// The wire criteria are the indices "0".."n-1": label keys or a missing
		// index must fail here, never become a NaN expected value.
		const indices = question.criteria.map((_, index) => String(index));
		if (Object.keys(probabilities).length !== indices.length || indices.some((key) => !(key in probabilities))) return undefined;
		return { type: "score", score: indices.reduce((sum, key, index) => sum + index * probabilities[key], 0) };
	}
	if (!isValidProbs(answer.probabilities)) return undefined;
	return {
		type: "choice",
		choice: typeof answer.choice === "string" && answer.choice in answer.probabilities ? answer.choice : argmax(answer.probabilities),
		probabilities: answer.probabilities,
	};
};

/** A `(context) => Promise<ClassifierResult>` adapter over any /v1/systemone
 * endpoint, so CLI runs and `models.classify` callers share one triage path.
 * Never throws: every failure is a result with stopReason "error". */
export function createHttpClassifier({ url, model, key, timeoutMs = 30_000 }) {
	return async (context, options) => {
		const base = { model, timestamp: Date.now(), answers: {} };
		const fail = (errorMessage) => ({ ...base, stopReason: "error", errorMessage });
		const headers = { "Content-Type": "application/json" };
		if (key) headers.Authorization = `Bearer ${key}`;
		let body;
		try {
			const response = await fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify({
					model,
					state: context.state,
					questions: Object.fromEntries(Object.entries(context.questions ?? {}).map(([id, question]) => [id, wireQuestion(question)])),
				}),
				signal: options?.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
			});
			if (!response.ok) { await response.body?.cancel()?.catch(() => {}); return fail(`classifier responded ${response.status}`); }
			body = await response.json();
		} catch (error) {
			return fail(error instanceof Error ? error.message : String(error));
		}
		const wireAnswers = body?.answers ?? {};
		const answers = {};
		for (const [id, question] of Object.entries(context.questions ?? {})) {
			const answer = readWireAnswer(question, wireAnswers[id] ?? {});
			if (answer === undefined) return fail(`invalid answer for question "${id}"`);
			answers[id] = answer;
		}
		return { ...base, answers, stopReason: "stop" };
	};
}

/** The `classifier` block of ~/.pi/agent/auto-router.json with the endpoint
 * defaults applied: the one config reader the CLIs over it share. */
export const loadClassifierConfig = (configPath = CONFIG_PATH) => {
	let config = {};
	try {
		config = JSON.parse(readFileSync(configPath, "utf8"))?.classifier ?? {};
	} catch {}
	const rawTimeout = Number(config.timeoutMs);
	return { url: config.url ?? DEFAULT_URL, model: config.model ?? DEFAULT_MODEL, key: config.key ?? "", timeoutMs: Number.isFinite(rawTimeout) ? Math.max(1_000, rawTimeout) : undefined };
};

const main = async () => {
	const fail = (message) => {
		console.error(`${message}\n${USAGE}`);
		process.exit(1);
	};
	const { values } = parseArgs({
		options: {
			mode: { type: "string" },
			input: { type: "string" },
			claim: { type: "string" },
			url: { type: "string" },
			model: { type: "string" },
			key: { type: "string" },
			threshold: { type: "string" },
			concurrency: { type: "string" },
		},
	});
	if (!values.mode || !values.input) fail("--mode and --input are required");
	if (!["prow", "reviews", "passages"].includes(values.mode)) fail(`unknown mode ${values.mode}`);
	const config = loadClassifierConfig();
	const options = {
		threshold: values.threshold === undefined ? 0.5 : Number(values.threshold),
		concurrency: values.concurrency === undefined ? 4 : Number(values.concurrency),
	};
	if (!Number.isFinite(options.threshold) || options.threshold < 0 || options.threshold > 1) fail("--threshold must be a number between 0 and 1");
	if (!Number.isFinite(options.concurrency) || options.concurrency < 1) fail("--concurrency must be a number >= 1");
	const classifyFn = createHttpClassifier({
		url: values.url ?? config.url,
		model: values.model ?? config.model,
		key: values.key ?? config.key,
		timeoutMs: config.timeoutMs,
	});
	let input;
	try { input = JSON.parse(readFileSync(values.input, "utf8")); } catch (error) { fail(`cannot read ${values.input}: ${error instanceof Error ? error.message : String(error)}`); }
	let output;
	if (values.mode === "prow") output = await triageProwLogs(input, classifyFn, options);
	else if (values.mode === "reviews") output = await triageReviewComments(input, classifyFn, options);
	else {
		const claim = values.claim ?? input.claim;
		const passages = Array.isArray(input) ? input : input.passages;
		if (!claim || !Array.isArray(passages)) fail("passages mode needs a claim and a passages array");
		output = await filterPassages(claim, passages, classifyFn, options);
	}
	console.log(JSON.stringify(output, null, "\t"));
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
