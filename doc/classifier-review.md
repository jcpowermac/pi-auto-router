# Local classifier playbook

How the local Jev-style classifier fits together in pi-auto-router, and the
rules for changing it.

## What it does

One local model (oMLX on macOS, llama.cpp ≥ 0.6.0 on Linux, default
`http://127.0.0.1:8000/v1/systemone`, `OpenJev-Flash-9B-MLX-4bit`) provides
two kinds of verdicts:

1. **Per-turn routing** (`classifyTurn`) — on each fresh user message it rates
   the work: `complex` (→ strong), `judgment` (→ auditor, when configured),
   `web_research` (→ researcher), else workhorse. With `stickySession`
   enabled, the same pass also answers a `pivot` question (same_task /
   new_topic) so follow-ups on the same task keep the previous model and its
   prompt cache. Thinking level `max`/`xhigh` skips the classifier entirely
   (outcome is fixed); `high` still classifies and defaults to strong.
2. **Loop symptom checks** (`loopGate`) — a continuation turn that is not yet
   long enough for the deterministic `escalateAfterRequests` rung but shows
   failed-tool-call or oscillation symptoms gets one bounded trace verdict
   (`pLooping`); a stuck verdict escalates to strong, anything else stays
   sticky.

## Rules for changing it

- **The router never fails a turn because of the classifier.** Unreachable,
  down, slow, or malformed answers fall back to the thinking-level map
  (`low`/`medium` → workhorse, `high`/`max`/`xhigh` → strong) and route
  normally; sticky/loopGate verdicts fail open to the sticky model.
- **Stickiness beats marginal verdict changes.** A `pPivot` below
  `pivotThreshold` keeps the previous model unless the kept model is the
  workhorse and the verdict is complex.
- **Symptoms escalate; step counts only backstop.** `loopGate` (errors,
  identical repeated failed calls, oscillating traces) is the primary
  mid-turn trigger; `escalateAfterRequests` is the blunt backstop; identical
  failed tool calls escalate deterministically with no classifier call.
- **The classifier never picks the frontier seat.** It is reached only by
  `max`, by the `frontier.afterRequests` strong-answer backstop, by the symptom
  guards once the strong model itself is stuck, and by the ungated catalog
  rescue (counted, never chosen by routing rules).
- **Every verdict is logged** to `~/.pi/agent/auto-router.jsonl` (`source`,
  `routed`, probabilities, `pPivot`/`stickyKept`/`latencyMs` when present), and
  joined to pi's own session records by `scripts/router-insights.py` for
  prompt-cache hit rates and verdict spreads.

## Where things live

- `extensions/auto-router.ts` — the routing extension (deploy via settings.json
  or symlink).
- `extensions/classifier-provider.ts` — optional pi provider exposing the same
  classifier as `models.classify()` for codemode/other extensions; the router
  itself always posts directly and never double-counts.
- `extensions/risk-gate.ts` — optional pre-execution risk gate (only registers
  when a `riskGate` block is configured).
- `scripts/router-insights.py` — decision-log report (routes, cache rates,
  borderline bands that flag when to re-benchmark the classifier).
- `scripts/session-audit.py --dump-turns` + `bench/calibrate-predicted-long.mjs`
  — recalibrate `promoteLongAt` against your own history.
- `bench/test-*.mjs` — the unit gate; run with `node bench/test-classifyTurn.mjs`
  (and the other suites) after any routing change.

## Current defaults worth knowing

- `escalateAfterRequests: 25` (config.example.json) — blunt backstop; do not
  lower blindly.
- `promoteLongAt: 0` — predicted-long promotion is dormant; pComplex did not
  predict turn length in calibration, so it ships off.
- `threshold: 0.5` — verdict cut-off; revisit only with `router-insights.py`
  borderline-band evidence.
