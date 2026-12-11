/**
 * pi-auto-router - one selectable virtual model, routed per request.
 *
 * Registers `<provider>/auto` as a virtual model for the Pi coding agent.
 * Backend choice per request:
 *
 *   direct (compaction, streamSimple) -> the workhorse model, always
 *   continuations/retries             -> sticky: the model already answering this turn
 *                                        (a workhorse/researcher turn dragging on
 *                                        past escalateAfterRequests replies -> the
 *                                        strong model for the rest of the turn)
 *   steering mid-turn                 -> reuse the turn's stored decision
 *   new user message                  -> a local Jev-style decision model (openjev)
 *                                          rates the work:
 *                                            web research + standard     -> researcher
 *                                            judgment/audit (when models.auditor
 *                                            is set) + not complex        -> auditor
 *                                            `complex` or high/max level -> strong
 *                                            `standard` otherwise        -> workhorse
 *   classifier unavailable            -> falls back to the thinking-level map
 *
 * The classifier speaks the TypeSafe System One protocol (`/v1/systemone`),
 * served by oMLX on macOS or llama.cpp >= 0.6.0 on Linux (see README).
 * Everything machine-specific lives in ~/.pi/agent/auto-router.json — never
 * in this repo. Without a config file the extension registers nothing and Pi
 * runs unchanged.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { readFileSync as readSync } from "node:fs";
import { dirname } from "node:path";
import * as os from "node:os";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

const CONFIG_PATH = os.homedir() + "/.pi/agent/auto-router.json";

/** Expand a leading ~ to the home directory, like a shell would. */
function expandHome(path: string): string {
	return path.startsWith("~") ? os.homedir() + path.slice(1) : path;
}

interface Config {
	/** Provider under which the virtual model is listed, e.g. your gateway provider. */
	provider: string;
	/** Full "provider/model-id" strings for the routing tiers. */
	models: {
		workhorse: string;
		strong: string;
		researcher: string;
		/** Optional judgment/audit tier; omit to route such prompts to the workhorse. */
		auditor?: string;
	};
	classifier: { url: string; model: string; key: string; timeoutMs: number; retries: number };
	/** Route up when P(option) is at least this. */
	threshold: number;
	/** Promote a long-running turn to the strong model after this many model
	 * answers since the last user message. 0 disables. */
	escalateAfterRequests: number;
	logFile: string;
	contextWindow: number;
	maxTokens: number;
}

/** Read ~/.pi/agent/auto-router.json over code defaults. Null when unusable. */
function loadConfig(): Config | null {
	let raw: string;
	try {
		raw = readSync(CONFIG_PATH, "utf8");
	} catch {
		console.warn(`pi-auto-router: no config at ${CONFIG_PATH} — copy config.example.json there. The virtual model is not registered.`);
		return null;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		console.warn(`pi-auto-router: ${CONFIG_PATH} is not valid JSON (${String(error)}) — the virtual model is not registered.`);
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) {
		console.warn(`pi-auto-router: ${CONFIG_PATH} must contain a JSON object — the virtual model is not registered.`);
		return null;
	}
	const parsedObject = parsed as Record<string, unknown>;
	const provider = typeof parsedObject.provider === "string" ? parsedObject.provider : "";
	const models = (parsedObject.models ?? {}) as Record<string, unknown>;
	const classifier = (parsedObject.classifier ?? {}) as Record<string, unknown>;
	const workhorse = typeof models.workhorse === "string" ? models.workhorse : "";
	const strong = typeof models.strong === "string" ? models.strong : "";
	const researcher = typeof models.researcher === "string" ? models.researcher : workhorse;
	const auditor = typeof models.auditor === "string" ? models.auditor : undefined;
	// findModel splits at the first "/", so a config id without one would make
	// every request throw. Validate the shape here, once, at the trust boundary.
	for (const id of [workhorse, strong, researcher, ...(auditor ? [auditor] : [])]) {
		if (!id.includes("/")) {
			console.warn(`pi-auto-router: model ids in ${CONFIG_PATH} must be "provider/model-id" (got "${id}") — the virtual model is not registered.`);
			return null;
		}
	}
	if (!provider || !workhorse || !strong) {
		console.warn(`pi-auto-router: ${CONFIG_PATH} needs non-empty provider, models.workhorse and models.strong — the virtual model is not registered.`);
		return null;
	}
	const numberOr = (value: unknown, fallback: number, min: number, max: number): number =>
		typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
	return {
		provider,
		models: { workhorse, strong, researcher, ...(auditor ? { auditor } : {}) },
		classifier: {
			url: typeof classifier.url === "string" ? classifier.url : "http://127.0.0.1:8000/v1/systemone",
			model: typeof classifier.model === "string" ? classifier.model : "OpenJev-Flash-9B-MLX-4bit",
			key: typeof classifier.key === "string" ? classifier.key : "",
			timeoutMs: Math.max(1_000, numberOr(classifier.timeoutMs, 30_000, 1_000, 600_000)),
			retries: numberOr(classifier.retries, 1, 0, 5),
		},
		threshold: numberOr(parsedObject.threshold, 0.5, 0, 1),
		escalateAfterRequests: numberOr(parsedObject.escalateAfterRequests, 10, 0, 100),
		logFile: typeof parsedObject.logFile === "string" ? expandHome(parsedObject.logFile) : os.homedir() + "/.pi/agent/auto-router.jsonl",
		contextWindow: Math.max(1, numberOr(parsedObject.contextWindow, 1_000_000, 1, 100_000_000)),
		maxTokens: Math.max(1, numberOr(parsedObject.maxTokens, 65_536, 1, 10_000_000)),
	};
}

const CONFIG = loadConfig();

/** Router state: the current turn's classification and the backend it chose. */
interface RouterState {
	pComplex: number | null;
	pResearch: number | null;
	pJudgment: number | null;
	model: string;
	source: "classifier" | "state" | "fallback";
}

/** Classifier answers for a new user message. pJudgment is present only when
 * an auditor tier is configured. */
interface Verdict {
	pComplex: number;
	pResearch: number;
	pJudgment?: number;
}
type RouterRequest = ModelRouteRequest<RouterState>;

function lastUserText(messages: readonly Message[]): string {
	const content = messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
	if (typeof content === "string") return content;
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** Steering when another user message is more recent than the last assistant reply. */
function isSteering(messages: readonly Message[]): boolean {
	let skippedLatest = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const role = messages[i].role;
		if (role === "user") {
			if (!skippedLatest) {
				skippedLatest = true;
				continue;
			}
			return true; // a second, older user message: the turn never finished
		}
		if (role === "toolResult") return true; // a tool loop was underway: steering, not a fresh turn
		if (role === "assistant") return false;
	}
	return false;
}

/** Model answers since the last user message — one per request this turn. A
 * long-running turn on a small model is the struggle signal for escalation. */
function answersThisTurn(messages: readonly Message[]): number {
	let lastUser = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") {
			lastUser = i;
			break;
		}
	}
	let count = 0;
	for (let i = lastUser + 1; i < messages.length; i++) {
		if (messages[i].role === "assistant") count++;
	}
	return count;
}

/** Append one decision line. Fire-and-forget: logging must never fail a turn. */
function log(entry: Record<string, unknown>): void {
	const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
	mkdir(dirname(CONFIG!.logFile), { recursive: true })
		.then(() => appendFile(CONFIG!.logFile, line))
		.catch(() => {});
}

async function classifyOnce(prompt: string, signal: AbortSignal | undefined): Promise<Response> {
	const cfg = CONFIG!.classifier;
	const timeout = AbortSignal.timeout(cfg.timeoutMs);
	return fetch(cfg.url, {
		method: "POST",
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		headers: {
			"Content-Type": "application/json",
			...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}),
		},
		body: JSON.stringify({
			model: cfg.model,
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
				...(CONFIG!.models.auditor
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
		}),
	});
}

/** Classify the new user message. Null when unavailable. */
async function classifyTurn(request: RouterRequest): Promise<Verdict | null> {
	const prompt = lastUserText(request.messages).slice(0, 16_000);
	if (!prompt) return null;
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await classifyOnce(prompt, request.signal);
			// Retry only transient failures; a 400/401/404 will not heal in 2 s.
			if (!response.ok && response.status !== 429 && response.status < 500) return null;
			if (response.ok) {
				const body = (await response.json()) as {
					answers?: {
						complexity?: { probabilities?: { complex?: number } };
						research?: { probabilities?: { web_research?: number } };
						judgment?: { probabilities?: { judgment?: number } };
					};
				};
				const pComplex = body.answers?.complexity?.probabilities?.complex;
				const pResearch = body.answers?.research?.probabilities?.web_research;
				const pJudgment = body.answers?.judgment?.probabilities?.judgment;
				// A judgment answer is required only when an auditor tier exists. A
				// 200 that omits it gets one bounded retry (malformed body); if the
				// server consistently drops the question, use the two answers we
				// have rather than losing the whole classifier (review round 3 —
				// a bare `continue` here used to bypass the retry bound and hang).
				if (pComplex !== undefined && pResearch !== undefined) {
					if (pJudgment !== undefined || !CONFIG!.models.auditor) {
						return { pComplex, pResearch, ...(pJudgment !== undefined ? { pJudgment } : {}) };
					}
					if (attempt >= CONFIG!.classifier.retries) {
						console.warn("pi-auto-router: classifier dropped the judgment answer; routing without judgment.");
						return { pComplex, pResearch };
					}
				}
			}
		} catch {
			return null; // abort or timeout: do not hammer a stuck server
		}
		if (attempt >= CONFIG!.classifier.retries) return null;
		await new Promise((resolve) => setTimeout(resolve, 2_000));
	}
}

function findModel(fullId: string): { provider: string; id: string } {
	const slash = fullId.indexOf("/");
	if (slash < 0) throw new Error(`pi-auto-router: model "${fullId}" must be "provider/model-id"`);
	return { provider: fullId.slice(0, slash), id: fullId.slice(slash + 1) };
}

function routeTo(
	request: RouterRequest,
	ctx: ExtensionContext,
	fullId: string,
	state?: RouterState,
	thinkingLevel: RouterRequest["thinkingLevel"] = request.thinkingLevel,
): ModelRoute<RouterState> {
	const target = findModel(fullId);
	let model = ctx.modelRegistry.find(target.provider, target.id);
	if (!model) {
		// A missing catalog entry must not fail the turn (models can leave a
		// gateway). Try every configured tier in order before giving up.
		const chain = [
			CONFIG!.models.workhorse,
			CONFIG!.models.strong,
			CONFIG!.models.researcher,
			...(CONFIG!.models.auditor ? [CONFIG!.models.auditor] : []),
		];
		const seen = new Set([fullId]);
		for (const candidate of chain) {
			if (seen.has(candidate)) continue;
			seen.add(candidate);
			const c = findModel(candidate);
			model = ctx.modelRegistry.find(c.provider, c.id);
			if (model) break;
		}
		if (!model) {
			// No configured model is in the catalog: there is no honest route left.
			// This is the single deliberate throw inside route() (see doc/design.md).
			throw new Error(`pi-auto-router: "${fullId}" and every configured fallback are gone from the catalog`);
		}
		const routed = model.provider + "/" + model.id;
		log({ reason: request.reason, source: "fallback", routed, note: `model ${fullId} not in catalog` });
		console.warn(`pi-auto-router: model ${fullId} not in catalog; routing to ${routed}.`);
	}
	// Return the state unchanged so it survives continuations; Pi stores returned objects only.
	return { model, thinkingLevel, state: state ?? request.state };
}

export default function (pi: ExtensionAPI) {
	if (!CONFIG) return; // unusable config is reported by loadConfig; register nothing
	const BY_LEVEL: Record<string, string> = {
		low: CONFIG.models.workhorse,
		medium: CONFIG.models.workhorse,
		high: CONFIG.models.strong,
		max: CONFIG.models.strong,
		xhigh: CONFIG.models.strong,
	};
	pi.registerVirtualModel<RouterState>({
		provider: CONFIG.provider,
		id: "auto",
		name: "Auto",
		thinkingLevels: ["low", "medium", "high", "max"],
		contextWindow: CONFIG.contextWindow,
		maxTokens: CONFIG.maxTokens,
		route: async function (request, ctx) {
			if (request.reason === "direct") return routeTo(request, ctx, CONFIG.models.workhorse);
			const sticky = request.failed ?? request.previous;
			if (request.reason !== "user" && sticky) {
				// Turn-length escalation: a workhorse/researcher turn that keeps
				// going is struggling (loops, repeated re-edits, failing retries).
				// The strong model finishes it — one mid-turn cache miss beats an
				// endless turn. Judge models (auditor) are exempt: long turns are
				// normal for them. Past the switch, sticky keeps the turn on strong.
				const stickyFull = sticky.model.provider + "/" + sticky.model.id;
				const canEscalate = stickyFull !== CONFIG.models.strong && stickyFull !== CONFIG.models.auditor;
				if (
					CONFIG.escalateAfterRequests > 0 &&
					canEscalate &&
					answersThisTurn(request.messages) >= CONFIG.escalateAfterRequests
				) {
					log({
						reason: request.reason,
						source: "state",
						routed: CONFIG.models.strong,
						note: `turn hit ${answersThisTurn(request.messages)} requests on ${stickyFull}; escalating (escalateAfterRequests=${CONFIG.escalateAfterRequests})`,
					});
					// Carry the switch into state: a steering message after the flip
					// reuses state.model and must stay on the strong model.
					const escalatedState = request.state ? { ...request.state, model: CONFIG.models.strong } : request.state;
					return routeTo(request, ctx, CONFIG.models.strong, escalatedState, sticky.thinkingLevel ?? request.thinkingLevel);
				}
				return routeTo(request, ctx, stickyFull, request.state, sticky.thinkingLevel ?? request.thinkingLevel);
			}
			// Steering mid-turn: reuse the turn's stored decision instead of paying
			// another classification. Falls through when no state exists yet.
			if (isSteering(request.messages) && request.state?.model) {
				log({ reason: request.reason, source: "state", routed: request.state.model, pComplex: request.state.pComplex, pResearch: request.state.pResearch, pJudgment: request.state.pJudgment });
				return routeTo(request, ctx, request.state.model);
			}
			// New user message: the decision model judges the work. A selected
			// high/max/xhigh level counts as a deliberate escalation and overrides `standard`.
			const escalated = ["high", "max", "xhigh"].includes(request.thinkingLevel);
			const verdict = await classifyTurn(request);
			let model: string;
			let source: RouterState["source"];
			if (verdict === null) {
				model = BY_LEVEL[request.thinkingLevel] ?? CONFIG.models.workhorse;
				source = "fallback";
			} else {
				const complex = verdict.pComplex >= CONFIG.threshold || escalated;
				// Precedence: complex > judgment > research > workhorse. Judgment and
				// research both lose to complex; judgment beats research so an audit
				// request does not land on the research model.
				const judgment =
					verdict.pJudgment !== undefined && verdict.pJudgment >= CONFIG.threshold && !complex && !!CONFIG.models.auditor;
				const research = verdict.pResearch >= CONFIG.threshold && !complex && !judgment;
				model = judgment
					? CONFIG.models.auditor ?? CONFIG.models.workhorse
					: research
						? CONFIG.models.researcher
						: complex
							? CONFIG.models.strong
							: CONFIG.models.workhorse;
				source = "classifier";
			}
			const state: RouterState = {
				pComplex: verdict?.pComplex ?? null,
				pResearch: verdict?.pResearch ?? null,
				pJudgment: verdict?.pJudgment ?? null,
				model,
				source,
			};
			log({
				reason: request.reason,
				source,
				routed: model,
				escalated,
				pComplex: state.pComplex,
				pResearch: state.pResearch,
				pJudgment: state.pJudgment,
				promptChars: lastUserText(request.messages).length,
			});
			return routeTo(request, ctx, model, state);
		},
	});
}
