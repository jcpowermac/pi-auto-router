/**
 * pi-auto-router risk gate - tool-call screening by the same local classifier.
 *
 * A companion extension to auto-router.ts: before every tool call it asks the
 * local decision model how risky the call is, then allows, confirms, or blocks:
 *
 *   riskGate.denyTools                -> blocked outright, classifier not asked
 *   riskGate.allowTools               -> allowed outright, classifier not asked
 *   everything else                   -> one classification (2 s timeout):
 *                                            pHigh >= blockAt   -> block
 *                                            pHigh >= confirmAt -> ask the user
 *                                            otherwise          -> allow
 *   classifier unavailable            -> riskGate.onClassifierDown fallback
 *
 * The gate fails open: a classifier outage or any unexpected error never
 * blocks a tool, it degrades to the fallback. Reads the same
 * ~/.pi/agent/auto-router.json as the router (classifier.* plus a riskGate
 * block); without a usable riskGate block the extension registers nothing and
 * Pi runs unchanged.
 */

/** Classifier answer for one tool call: P(low), P(medium), P(high). */
type RiskProbs = { low: number; medium: number; high: number };
/** Thresholds and outage fallback for the risk decision. */
type RiskConfig = { blockAt: number; confirmAt: number; fallback: "allow" | "confirm" };
type RiskDecision = "allow" | "confirm" | "block";

/** Risk decision from the classifier's answer: block once pHigh reaches
 * config.blockAt, confirm once it reaches config.confirmAt, otherwise allow;
 * a null answer (classifier down) falls back per config.fallback. */
function decide(p: RiskProbs | null, config: RiskConfig): RiskDecision {
	if (p === null) return config.fallback;
	if (p.high >= config.blockAt) return "block";
	if (p.high >= config.confirmAt) return "confirm";
	return "allow";
}
