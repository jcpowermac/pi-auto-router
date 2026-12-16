# Configuration reference

Everything machine-specific lives in `~/.pi/agent/auto-router.json` (copy [config.example.json](../config.example.json)).

| Config key | Default | Meaning |
|---|---|---|
| `provider` | *(required)* | provider under which the virtual model `auto` is listed |
| `models.workhorse` | *(required)* | `provider/model-id` for ordinary work, compaction, and fallbacks |
| `models.strong` | *(required)* | backend for `complex` verdicts and `max`/`xhigh` escalations (`high` reaches it only as the classifier default) |
| `models.researcher` | = workhorse | backend for non-complex web-research prompts |
| `models.auditor` | *(unset)* | optional judgment/audit tier; when set, the classifier also asks a judgment question |
| `classifier.url` | `http://127.0.0.1:8000/v1/systemone` | decision-model endpoint (System One protocol) |
| `classifier.model` | `OpenJev-Flash-9B-MLX-4bit` | model ID the endpoint expects |
| `classifier.key` | `""` | Bearer token; empty sends no auth header |
| `classifier.timeoutMs` | `30000` | per-attempt timeout; timeouts are *not* retried |
| `classifier.retries` | `1` | retries for transient HTTP failures (2 s backoff) |
| `classifier.provider` | `"jev"` | Pi provider id the classifier registers under ([extensions/classifier-provider.ts](../extensions/classifier-provider.ts)); keep it distinct from your chat providers |
| `classifier.enabled` | `true` | `false` unregisters the classifier provider; direct-URL dispatch still works |
| `classifier.contextWindow` | `32768` | classifier context window, reported by the registered provider model |
| `classifier.logCalls` | `true` | log one metadata-only `event: "classify"` line per classifier call (`provider`, `model`, `questionCount`, `stopReason`, `latencyMs`) to `logFile`; `false` stops it |
| `escalateAfterRequests` | `10` | promote a still-running workhorse/researcher turn to the strong model after this many model replies; `0` disables; auditor exempt. The `10` is the code fallback when the key is omitted — `config.example.json` sets `25` alongside `loopGate` because 35.4% of healthy turns reach 10 answers (see [Why stickySession + loopGate](#why-stickysession--loopgate)) |
| `promoteLongAt` | `0` | promote a fresh workhorse verdict to the strong model when its pComplex ≥ this (predicted-long promotion); `0` disables — the default: pComplex does not predict turn length; calibrate against your own history with `scripts/session-audit.py --dump-turns` then `bench/calibrate-predicted-long.mjs` if you want it on |
| `frontier.model` | *(unset)* | optional paid tier (`provider/model-id`); omit the whole block to stay free-only. `stickySession` never keeps or steers into it |
| `frontier.afterRequests` | `50` | marathon backstop: move a turn whose `models.strong` answers reach this count to the frontier model, budget permitting; only strong answers count, so cheap poll loops never reach it. The `50` is the code fallback when the key is omitted — `config.example.json` sets `20`; `0` disables |
| `frontier.budgetUsd` | `300` | monthly frontier budget |
| `frontier.assumedCostPerRequestUsd` | `2` | assumed cost per frontier request; `budgetUsd / this` is the monthly request cap (default 150) |
| `threshold` | `0.5` | route up when P(option) ≥ threshold |
| `logFile` | `~/.pi/agent/auto-router.jsonl` | decision log; leading `~` expands |
| `contextWindow` / `maxTokens` | 1M / 64K | shown before the first response; set `contextWindow` to the smallest window among your configured models |
| `riskGate.enabled` | *(unset)* | optional tool-call gate, served by the sibling [extensions/risk-gate.ts](../extensions/risk-gate.ts); delete the block or set `false` to disable |
| `riskGate.blockAt` | `0.7` | block a tool call once P(high) ≥ this |
| `riskGate.confirmAt` | `0.4` | ask you to confirm once P(high) ≥ this; keep `0 ≤ confirmAt ≤ blockAt ≤ 1`, or gating turns itself off with one warning |
| `riskGate.allowTools` | `["read", "grep", "find", "ls"]` | tools that skip the classifier and pass |
| `riskGate.denyTools` | `[]` | tools that skip the classifier and are blocked; deny wins when a tool is in both lists |
| `riskGate.onClassifierDown` | `"allow"` | fallback when the classifier is unavailable or a gate check hits its 2 s timeout: `"allow"` or `"confirm"` |
| `tags.enabled` | *(unset)* | optional multi-label guardrail tags, answered in the same classifier pass and logged per fresh turn (see [design.md](design.md)); delete the block to disable |
| `tags.list` | *(unset)* | tag names to ask; known: `touches_auth`, `touches_database`, `touches_deploy`, `security_sensitive`, `docs_only`. Unknown names are dropped with one warning; a missing answer logs `unknown` instead of failing the turn |
| `loopGate.enabled` | *(unset)* | optional mid-turn loop check; delete the block or set `false` to disable (see [design.md](design.md) § Loop gate) |
| `loopGate.afterRequests` | `12` | answers in one turn before a loop check can fire; after a workhorse→strong hop only the strong segment's answers count |
| `loopGate.afterErrors` | `2` | failed tool results that trigger a check even before `afterRequests` is reached, whichever comes first |
| `loopGate.threshold` | `0.7` | P(looping) at or above this escalates the turn one rung up — workhorse/researcher → strong, strong → frontier while the monthly budget lasts; anything else — a classifier outage included — stays sticky |
| `loopGate.cooldownRequests` | `6` | answers a verdict buys before the next check, so a progressing turn is not re-asked every request |
| `loopGate.identicalErrorLimit` | `2` | consecutive identical failed calls to one tool (same name and arguments) escalate the turn one rung up immediately — 0 ms, no classifier call; `0` disables |
| `stickySession.enabled` | *(unset)* | optional session stickiness; delete the block or set `false` to disable. On a fresh, non-escalated turn with a previous model in state, the same classifier pass answers a topic-pivot question |
| `stickySession.pivotThreshold` | `0.6` | P(new_topic) below this keeps the previous turn's model (preserving its prompt cache), unless the verdict is complex and the kept model is the workhorse |

## Why stickySession + loopGate

Two findings from session history set these defaults:

1. **A raw answer count is the wrong escalation trigger.** A large share of
   turns reach ≥ 10 answers during perfectly healthy read-edit-test loops, so
   escalating at a low raw count misfires on ordinary turns. `config.example.json`
   sets `escalateAfterRequests: 25` and adds `loopGate`, which escalates on
   looping symptoms (repeated tool errors, oscillating traces) instead of step
   count. Enable both; lower the raw count only if your own audit says your
   turns are shorter.
2. **Switching models across follow-up turns throws away a 50k–150k-token
   prompt cache** — a full prefill miss that costs more than any marginal
   verdict could win back. `stickySession` keeps the previous turn's model
   when the same classifier pass says the prompt continues the same task
   (`pPivot < pivotThreshold`), so a session pays one cache miss per genuine
   topic pivot instead of one per turn.

Leave `tags` off (`enabled: false`, the example default) unless you mine the
decision log for guardrail statistics: the answers ride the same classifier
pass but no routing rule reads them.

Design detail and the verification methodology: [design.md](design.md).
Design review and the local-classifier playbook: [classifier-review.md](classifier-review.md).
Benchmark the classifier pairing yourself with `bench/bench-router.py`.

## A model leaving your gateway

A model leaving your gateway does not break routing: when a configured model is
missing from the catalog, requests degrade to the next configured tier and log
`source: "fallback"` with the note — update your config at leisure.

## Subagent pins bypass the router

If you use [pi-subagents](https://github.com/earendil-works/pi-subagents), also merge
[settings.example.json](../settings.example.json) under the top-level `"subagents"` key of
`~/.pi/agent/settings.json`: it pins subagent roles (including the `evidence-auditor`
judge seat) to models by measured strength. Those pins bypass this router —
`<provider>/auto` classifies only requests made with the virtual model.
