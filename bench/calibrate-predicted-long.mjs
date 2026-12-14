#!/usr/bin/env node
// Calibrate promoteLongAt against real session turns.
//
// Input: a --dump-turns JSONL file from scripts/session-audit.py (one
// {"prompt", "answers"} line per turn). Every prompt is POSTed once to the
// classifier configured in ~/.pi/agent/auto-router.json, then each candidate
// threshold is scored from the same answers:
//
//   promoted  — turns the router would start on the strong model: a fresh
//               workhorse verdict with pComplex in [t, threshold). The exact
//               condition predictedLongModel() implements, with t clamped to
//               threshold like loadConfig does.
//   recall    — share of >= long-at turns that would have been promoted.
//   wasted    — share of promoted turns that ran short (< long-at answers):
//               the strong-model spend that bought nothing.
//
// A classifier that stays down aborts the run (exit 1): a partial table built
// on failures would silently mispick the default.
//
// Usage: node bench/calibrate-predicted-long.mjs <dump.jsonl> [--candidates 0.2,0.25,0.3,0.35,0.4,0.45,0.5] [--long-at 10]
import { readFileSync } from "node:fs";
import * as os from "node:os";

const args = process.argv.slice(2);
const dumpPath = args.find((arg) => !arg.startsWith("--"));
const opt = (name, fallback) => {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : fallback;
};
if (!dumpPath) {
	console.error("usage: node bench/calibrate-predicted-long.mjs <dump.jsonl> [--candidates 0.2,...] [--long-at 10]");
	process.exit(1);
}
const candidates = opt("--candidates", "0.2,0.25,0.3,0.35,0.4,0.45,0.5").split(",").map(Number).filter(Number.isFinite);
const longAt = Number(opt("--long-at", "10"));
if (!candidates.length || !Number.isFinite(longAt)) {
	console.error("calibrate-predicted-long: --candidates and --long-at need numbers");
	process.exit(1);
}

const config = JSON.parse(readFileSync(os.homedir() + "/.pi/agent/auto-router.json", "utf8"));
const classifier = config.classifier ?? {};
const threshold = typeof config.threshold === "number" ? config.threshold : 0.5;
const hasAuditor = typeof config.models?.auditor === "string";
const request = (prompt) => ({
	model: classifier.model ?? "OpenJev-Flash-9B-MLX-4bit",
	state: { prompt },
	instructions: "You judge software engineering work requests.",
	questions: {
		complexity: {
			type: "choice",
			instructions: "How demanding is the software engineering work requested in `prompt`?",
			criteria: {
				standard: "Ordinary features, fixes, reviews, or questions",
				complex: "Subtle design, cross-cutting changes, or hard debugging",
			},
		},
		research: {
			type: "choice",
			instructions: "Does the work in `prompt` need web research?",
			criteria: {
				self_contained: "All needed information is in the prompt, the session, or the codebase",
				web_research: "The work needs searching the web, external docs, or references outside the session",
			},
		},
		...(hasAuditor
			? {
				judgment: {
					type: "choice",
					instructions: "Does the work in `prompt` ask for evaluation, verification, or judgment of existing content, answers, or claims?",
					criteria: {
						do_work: "The prompt asks to build, fix, explain, or research something",
						judgment: "The prompt asks to evaluate, verify, audit, or judge existing work, answers, or claims",
					},
				},
			}
			: {}),
	},
});

// One POST, one bounded retry (the classifier's first call after idle pays a
// 10-25 s model load). Two failures in a row = classifier down: stop.
async function classify(prompt) {
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await fetch(classifier.url ?? "http://127.0.0.1:8000/v1/systemone", {
				method: "POST",
				signal: AbortSignal.timeout(classifier.timeoutMs ?? 30_000),
				headers: {
					"Content-Type": "application/json",
					...(classifier.key ? { Authorization: `Bearer ${classifier.key}` } : {}),
				},
				body: JSON.stringify(request(prompt)),
			});
			if (response.ok) {
				const answers = (await response.json()).answers ?? {};
				const read = (question, key) => {
					const value = answers[question]?.probabilities?.[key];
					return typeof value === "number" ? value : null; // malformed body: judge nothing
				};
				return { pComplex: read("complexity", "complex"), pResearch: read("research", "web_research"), pJudgment: read("judgment", "judgment") };
			}
		} catch { /* timeout or connection error: fall through to the retry */ }
		if (attempt >= (classifier.retries ?? 1)) {
			console.error(`calibrate-predicted-long: classifier at ${classifier.url} is down — no table for prompt: ${prompt.slice(0, 80)}`);
			process.exit(1);
		}
		await new Promise((resolve) => setTimeout(resolve, 2_000));
	}
}

const rows = readFileSync(dumpPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const results = [];
for (let i = 0; i < rows.length; i++) {
	const { pComplex, pResearch, pJudgment } = await classify(rows[i].prompt);
	results.push({ answers: rows[i].answers ?? 0, pComplex, pResearch, pJudgment });
	if ((i + 1) % 200 === 0) process.stderr.write(`${i + 1}/${rows.length} turns classified\n`);
}

const isPromoted = (result, candidate) => {
	const band = Math.min(candidate, threshold);
	const { pComplex, pResearch, pJudgment } = result;
	if (pComplex === null) return false;
	const complex = pComplex >= threshold;
	const judgment = hasAuditor && pJudgment !== null && pJudgment >= threshold && !complex;
	const research = pResearch !== null && pResearch >= threshold && !complex && !judgment;
	return !complex && !judgment && !research && pComplex >= band;
};
const longCount = results.filter((result) => result.answers >= longAt).length;
const pct = (part, whole) => (whole ? (100 * part) / whole : 0);

console.log(`turns ${results.length}  long (>= ${longAt} answers) ${longCount}  threshold ${threshold}  classifier ${classifier.url}`);
for (const candidate of candidates) {
	const promoted = results.filter((result) => isPromoted(result, candidate));
	const caught = promoted.filter((result) => result.answers >= longAt).length;
	console.log(
		`promoteLongAt ${candidate}: promoted ${pct(promoted.length, results.length).toFixed(1)}%`
		+ `  recall ${pct(caught, longCount).toFixed(1)}%`
		+ `  wasted-strong ${pct(promoted.length - caught, promoted.length).toFixed(1)}%`,
	);
}
