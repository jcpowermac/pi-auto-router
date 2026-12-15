/**
 * classifier-provider — registers a Jev / System One classifier as a Pi
 * provider, so the model registry can serve `models.classify()` (codemode and
 * other registry-first extensions) without a direct HTTP client. The
 * classifier speaks the TypeSafe System One protocol
 * (`/v1/systemone`), served by any Jev-like server — oMLX on macOS,
 * llama.cpp or vLLM on Linux, or a remote gateway. Everything
 * machine-specific lives in ~/.pi/agent/auto-router.json (the same file
 * auto-router reads). Without a usable config the extension registers
 * nothing and Pi runs unchanged.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { readFileSync as readSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import * as os from "node:os";
import type {
	ClassifierAnswer,
	ClassifierContext,
	ClassifierModel,
	ClassifierOptions,
	ClassifierQuestion,
	ClassifierResult,
	ProviderClassifier,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CONFIG_PATH = os.homedir() + "/.pi/agent/auto-router.json";

/** Expand a leading ~ to the home directory, like a shell would. */
function expandHome(path: string): string {
	return path.startsWith("~") ? os.homedir() + path.slice(1) : path;
}

/** The classifier block of ~/.pi/agent/auto-router.json, with defaults. */
interface ClassifierConfig {
	providerId: string;
	url: string;
	model: string;
	key: string;
	timeoutMs: number;
	retries: number;
	contextWindow: number;
	/** Decision log shared with the router; one metadata-only
	 * event:"classify" line per call unless classifier.logCalls is false. */
	logFile: string;
	logCalls: boolean;
}

/** Read the classifier block over defaults. Null when unusable — the caller
 * registers nothing. */
function loadConfig(): ClassifierConfig | null {
	let raw: string;
	try {
		raw = readSync(CONFIG_PATH, "utf8");
	} catch {
		return null; // no config: auto-router already warns about this file
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		console.warn(`pi-classifier-provider: ${CONFIG_PATH} is not valid JSON (${String(error)}) — the classifier provider is not registered.`);
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) {
		console.warn(`pi-classifier-provider: ${CONFIG_PATH} must contain a JSON object — the classifier provider is not registered.`);
		return null;
	}
	const classifier = (parsed as Record<string, unknown>).classifier;
	if (classifier !== undefined && (typeof classifier !== "object" || classifier === null)) {
		console.warn(`pi-classifier-provider: classifier in ${CONFIG_PATH} must be an object — the classifier provider is not registered.`);
		return null;
	}
	const c = (classifier ?? {}) as Record<string, unknown>;
	if (c.enabled === false) return null; // explicitly off: stay quiet
	const providerId = typeof c.provider === "string" ? c.provider : "jev";
	if (!providerId) {
		console.warn(`pi-classifier-provider: classifier.provider in ${CONFIG_PATH} must be a non-empty string — the classifier provider is not registered.`);
		return null;
	}
	const numberOr = (value: unknown, fallback: number, min: number, max: number): number =>
		typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
	return {
		providerId,
		url: typeof c.url === "string" && c.url ? c.url : "http://127.0.0.1:8000/v1/systemone",
		model: typeof c.model === "string" && c.model ? c.model : "OpenJev-Flash-9B-MLX-4bit",
		key: typeof c.key === "string" ? c.key : "",
		timeoutMs: Math.max(1_000, numberOr(c.timeoutMs, 30_000, 1_000, 600_000)),
		retries: Math.floor(numberOr(c.retries, 1, 0, 5)),
		contextWindow: Math.max(1, numberOr(c.contextWindow, 32_768, 1, 100_000_000)),
		logFile:
			typeof (parsed as Record<string, unknown>).logFile === "string" && (parsed as Record<string, unknown>).logFile
				? expandHome((parsed as Record<string, unknown>).logFile as string)
				: os.homedir() + "/.pi/agent/auto-router.jsonl",
		logCalls: c.logCalls !== false,
	};
}

const CONFIG = loadConfig();

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A finite number in [0, 1] — what a probability is; raw logits like 4.2
 * or -0.5 are rejected, not clamped. */
const isProbability = (value: unknown): value is number => isFiniteNumber(value) && value >= 0 && value <= 1;

/** A probabilities record of finite numbers in [0, 1], or null when any entry
 * is not — a logit or NaN entry fails the whole answer, never flows onward. */
function readProbabilities(value: unknown): Record<string, number> | null {
	if (typeof value !== "object" || value === null) return null;
	const probabilities: Record<string, number> = {};
	for (const [key, probability] of Object.entries(value)) {
		if (!isProbability(probability)) return null;
		probabilities[key] = probability;
	}
	return Object.keys(probabilities).length > 0 ? probabilities : null;
}

const argmax = (probabilities: Record<string, number>): string =>
	Object.entries(probabilities).reduce((best, [key, p]) => (p > best[1] ? [key, p] : best), ["", -Infinity] as [string, number])[0];

/** Confidence for an answer without one: (n * peak - 1) / max(1, n - 1) over
 * the probabilities, clamped to [0, 1] so sub-1 probability sums cannot go
 * negative. An explicit confidence field is clamped the same way. */
function peakConfidence(answer: Record<string, unknown>, probabilities: number[]): number {
	const clamp = (value: number): number => Math.max(0, Math.min(1, value));
	if (isFiniteNumber(answer.confidence)) return clamp(answer.confidence);
	const peak = Math.max(0, ...probabilities);
	return clamp((probabilities.length * peak - 1) / Math.max(1, probabilities.length - 1));
}

/** One question in the wire form every /v1/systemone server scores. `bool`
 * becomes a yes/no choice — not all servers implement TypeSafe's `noul` wire
 * type — and `score` becomes an indexed choice, answered as an expected
 * value. `choice` passes through unchanged. */
function wireQuestion(question: ClassifierQuestion): Record<string, unknown> {
	if (question.type === "bool") {
		return { type: "choice", instructions: question.instructions, criteria: { yes: question.criteria.true, no: question.criteria.false } };
	}
	if (question.type === "score") {
		return { type: "choice", instructions: question.instructions, criteria: Object.fromEntries(question.criteria.map((criterion, index) => [String(index), criterion])) };
	}
	return { type: "choice", instructions: question.instructions, criteria: { ...question.criteria } };
}

/** One wire answer back into a ClassifierAnswer, or an error message. */
function readAnswer(id: string, question: ClassifierQuestion, answer: Record<string, unknown>): ClassifierAnswer | string {
	if (question.type === "choice") {
		const probabilities = readProbabilities(answer.probabilities);
		if (!probabilities) return `invalid probabilities for choice question "${id}"`;
		const choice = typeof answer.choice === "string" && answer.choice in probabilities ? answer.choice : argmax(probabilities);
		return { type: "choice", choice, probabilities, confidence: peakConfidence(answer, Object.values(probabilities)) };
	}
	if (question.type === "bool") {
		const probability = (answer as { probabilities?: { yes?: unknown } }).probabilities?.yes;
		const noul = (answer as { noul?: unknown }).noul;
		if (isProbability(probability)) return { type: "bool", probability };
		if (isProbability(noul)) return { type: "bool", probability: noul };
		return `invalid probability for bool question "${id}"`;
	}
	// score: a native score answer passes through when it fits the criteria
	// range; indexed-choice probabilities become the expected value sum(i * p_i).
	if (
		answer.type === "score" &&
		isFiniteNumber(answer.score) &&
		answer.score >= 0 &&
		answer.score <= question.criteria.length - 1
	) {
		return { type: "score", score: answer.score, confidence: isFiniteNumber(answer.confidence) ? Math.max(0, Math.min(1, answer.confidence)) : 0 };
	}
	const probabilities = readProbabilities(answer.probabilities);
	if (!probabilities) return `invalid probabilities for score question "${id}"`;
	// The wire criteria are the indices "0".."n-1": label keys (e.g. {"low": 0.8})
	// or a missing index must error here, never produce a NaN score.
	const indices = question.criteria.map((_, index) => String(index));
	if (Object.keys(probabilities).length !== question.criteria.length || indices.some((key) => !(key in probabilities))) {
		return `invalid probabilities for score question "${id}"`;
	}
	const score = indices.reduce((sum, key, index) => sum + index * probabilities[key], 0);
	return { type: "score", score, confidence: peakConfidence(answer, Object.values(probabilities)) };
}

/** Classify over the configured /v1/systemone endpoint. Never throws: every
 * failure resolves to a ClassifierResult with stopReason "error" (or
 * "aborted" when the caller's signal aborted). */
const classifyAnswer: ProviderClassifier["classify"] = async function (
	model: ClassifierModel<"typesafe-system-one">,
	context: ClassifierContext,
	options?: ClassifierOptions,
): Promise<ClassifierResult> {
	const output: ClassifierResult = { api: model.api, provider: model.provider, model: model.id, answers: {}, stopReason: "stop", timestamp: Date.now() };
	const fail = (message: string): ClassifierResult => {
		output.stopReason = options?.signal?.aborted ? "aborted" : "error";
		output.errorMessage = message;
		return output;
	};
	const cfg = CONFIG!;
	if (context.images?.length && !model.input.includes("image")) {
		return fail(`classifier model ${model.id} does not accept image input`);
	}
	const request = {
		model: model.id,
		state: context.state,
		questions: Object.fromEntries(Object.entries(context.questions).map(([id, question]) => [id, wireQuestion(question)])),
	};
	const url = model.baseUrl || cfg.url;
	let response: Response | undefined;
	for (let attempt = 0; ; attempt++) {
		const timeout = AbortSignal.timeout(cfg.timeoutMs);
		try {
			response = await fetch(url, {
				method: "POST",
				signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
				headers: {
					"Content-Type": "application/json",
					...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}),
				},
				body: JSON.stringify(request),
			});
		} catch (error) {
			// connection error, timeout, or abort: do not hammer a stuck server
			return fail(`classifier request failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		if (response.ok) break;
		// Retry only transient failures; a 400/401/404 will not heal in 2 s.
		if (response.status !== 429 && response.status < 500) {
			await response.body?.cancel()?.catch(() => {});
			return fail(`classifier responded ${response.status}`);
		}
		if (attempt >= cfg.retries || options?.signal?.aborted) {
			await response.body?.cancel()?.catch(() => {});
			return fail(`classifier responded ${response.status}`);
		}
		await response.body?.cancel()?.catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 2_000));
	}
	let body: unknown;
	try {
		body = await response!.json();
	} catch {
		return fail("classifier returned malformed JSON");
	}
	const answers = (body as { answers?: unknown }).answers;
	if (typeof answers !== "object" || answers === null) return fail("classifier response has no answers object");
	for (const [id, question] of Object.entries(context.questions)) {
		const answer = (answers as Record<string, unknown>)[id];
		if (typeof answer !== "object" || answer === null) return fail(`classifier did not answer question "${id}"`);
		const parsed = readAnswer(id, question, answer as Record<string, unknown>);
		if (typeof parsed === "string") return fail(parsed);
		output.answers[id] = parsed;
	}
	return output;
};

/** classifyAnswer plus one metadata-only telemetry line appended to the
 * router's decision log (the same auto-router.jsonl), fire-and-forget — never
 * prompt or state text, and never a failed turn. classifier.logCalls !== false
 * defaults to on. */
const classify: ProviderClassifier["classify"] = async function (
	model: ClassifierModel<"typesafe-system-one">,
	context: ClassifierContext,
	options?: ClassifierOptions,
): Promise<ClassifierResult> {
	const t0 = performance.now();
	const result = await classifyAnswer(model, context, options);
	const cfg = CONFIG!;
	if (cfg.logCalls) {
		const line = JSON.stringify({
			ts: new Date().toISOString(),
			...(options?.sessionId ? { sessionId: options.sessionId } : {}),
			event: "classify",
			provider: model.provider,
			model: model.id,
			questionCount: Object.keys(context.questions).length,
			stopReason: result.stopReason,
			latencyMs: Math.round(performance.now() - t0),
		}) + "\n";
		mkdir(dirname(cfg.logFile), { recursive: true }).then(() => appendFile(cfg.logFile, line)).catch(() => {});
	}
	return result;
};

export default function (pi: ExtensionAPI) {
	if (!CONFIG) return; // unusable config is reported by loadConfig; register nothing
	pi.registerProvider(CONFIG.providerId, {
		// Pi requires configured auth before getAvailableOfType lists the model;
		// a placeholder key satisfies that for keyless local servers.
		apiKey: CONFIG.key || "local",
		models: [
			{
				type: "classifier",
				id: CONFIG.model,
				name: CONFIG.model,
				api: "typesafe-system-one",
				baseUrl: CONFIG.url,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: CONFIG.contextWindow,
			},
		],
		classifiers: { "typesafe-system-one": { classify } },
	});
}
