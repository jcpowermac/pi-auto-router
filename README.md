# pi-auto-router

One selectable virtual model for [pi](https://github.com/earendil-works/pi-coding-agent)
that routes every request to the right backend.

Each new user message is classified by a **local Jev-style decision model** —
[openjev](https://huggingface.co/openjev), served by [oMLX](https://github.com/jundot/omlx)
on macOS or [llama.cpp](https://llama.app) ≥ 0.6.0 on Linux, on your own machines:

- demanding work → your **strong** model
- web-research work → your **researcher** model
- evaluation/audit/verification work → your **auditor** model (optional; omit the
  config entry and such prompts go to the workhorse)
- everything else → your **workhorse** model

Precedence between verdicts: demanding > audit > research. A prompt that is both
demanding and an audit goes to your strong model; a prompt that is both an audit
and research (e.g. "verify this research summary against current sources") goes
to the auditor. A `max`/`xhigh` selection wins over everything — it also
suppresses the audit and research routes — so Ctrl+P at those levels always lands
on the strong model and the classifier is not asked (unless a `tags` block needs
its guardrail labels logged; on a router with a `frontier` block, `max` lands on
the frontier seat instead; see [Cost tier](#cost-tier)). `high` is not a bypass:
it runs the classifier and lands on the strong model only as the default, so a
demanding, audit, or research verdict still wins. The cost is classifier latency
on every `:high` turn (0.5–3 s warm), accepted on 2026-12-15 after the
2026-12-14 audit found 74% of classifier calls were `:high` escalations.

Everything else is reliability plumbing so a classifier problem never breaks a turn:

- continuations and retries **stick** to the model already answering the turn
  (keeps prompt caches and thinking signatures valid; subject to the turn-length
  escalation below)
- steering mid-turn reuses the stored routing decision, no second classification
- compaction summaries (`direct`) always go to the workhorse
- if the classifier is unreachable, down, or slow, the router falls back to a pure
  thinking-level map — the turn never fails because of routing
- **endless-turn rescue**: a turn still running on the workhorse or researcher
  after `escalateAfterRequests` model replies (default 10, `0` disables) switches
  to the strong model for the rest of the turn — one mid-turn cache miss beats a
  small model looping forever. The switch happens on the next request after the
  count is reached, is visible in the decision log (`source: "state"` plus a
  `turn hit N requests` note) and in pi's model display, and a new user message
  resets the count. Auditor (judge) models are exempt: long turns are normal for
  them.
- **optional paid frontier**: with a `frontier` block configured, the rescue has
  one more rung — a turn still going after `frontier.afterRequests` answers
  (default 50) moves to the paid seat while the month's budget lasts, and
  selecting level `max` goes there on demand. The classifier never picks it; see
  [Cost tier](#cost-tier).
- every decision is logged to a local JSONL file for later tuning

All machine-specific configuration (your provider, model IDs, classifier key) lives
in `~/.pi/agent/auto-router.json` — never in this repo, no environment variables.

## Install

1. Your models must already appear in `pi --list-models` — any provider works,
   including a [vendor-neutral inference gateway](https://github.com/fullsend-ai/pi-inference-gateway).

2. Point Pi at the extension. Either add its **absolute** path to
   `~/.pi/agent/settings.json`:

   ```json
   { "extensions": ["/Users/<you>/Development/pi-auto-router/extensions/auto-router.ts"] }
   ```

   or symlink it into the auto-discovered extensions directory:

   ```bash
   ln -sf /path/to/pi-auto-router/extensions/auto-router.ts ~/.pi/agent/extensions/
   ```

   The optional risk gate is a second extension: add or symlink
   `.../extensions/risk-gate.ts` the same way, **only if** your config carries a
   `riskGate` block. Without one it registers nothing and Pi runs unchanged.

   Optionally, add or symlink `.../extensions/classifier-provider.ts` the same
   way to register your Jev-like `/v1/systemone` classifier as a pi provider.
   That serves `models.classify()` (codemode and other extensions) so they
   reach the same decision model without a direct HTTP client. The router
   itself always posts to the endpoint directly: partial optional answers
   (`judgment`/`pivot`/`tags`) must degrade without failing the call, and its
   turns are not double-counted as the provider's `event: "classify"` log
   lines.

3. Copy [config.example.json](config.example.json) to `~/.pi/agent/auto-router.json`
   and set your `provider` and the models you use (full `provider/model-id`
   strings, as `pi --list-models` shows them); the researcher, auditor and
   frontier tiers are optional.

4. Restart Pi. `pi --list-models auto` must list `auto` under your provider.

### Classifier backends

The classifier endpoint defaults (`http://127.0.0.1:8000/v1/systemone`,
`OpenJev-Flash-9B-MLX-4bit`) match oMLX; override `classifier.*` in your config
for anything else.

**macOS (Apple Silicon) — oMLX:**

1. [Install oMLX](https://github.com/jundot/omlx) (macOS 15+, M1+), start it
   (`omlx start`), note the API key it generated (`~/.omlx/settings.json`, `api_key`).
2. Download the decision model (~5 GB):

   ```bash
   curl -X POST http://127.0.0.1:8000/admin/api/hf/download \
     -H "Authorization: Bearer <your-omlx-api-key from step 1>" \
     -H 'Content-Type: application/json' \
     -d '{"repo_id": "openjev/OpenJev-Flash-9B-MLX-4bit"}'
   ```

3. Put that key in your config's `classifier.key`. A warm classifier answers in
   ~0.5–3 s; a cold wake once after idle can take ~20 s (the router tolerates up
   to `classifier.timeoutMs`).

**Linux — llama.cpp ≥ 0.6.0 *unverified, expect to debug*:**

Assembled from llama.cpp's docs but not yet run through this flow on a real Linux
box — patches welcome. oMLX is Apple-Silicon-only; llama.cpp serves the same
`/v1/systemone` decision endpoint from GGUF decision models:

```bash
curl -LsSf https://llama.app/install.sh | sh     # router listens on 127.0.0.1:9931
```

Download `openjev/OpenJev-Flash-9B-GGUF` (from inside pi: `/llama` →
*Download model…*), then in your config:

```json
"classifier": { "url": "http://127.0.0.1:9931/v1/systemone", "model": "<id from: curl -s http://127.0.0.1:9931/v1/models | jq -r '.data[].id' | grep -i openjev>", "key": "" }
```

Without a GPU the 9B 4-bit prefill takes seconds rather than the ~0.5 s measured
on an M4 Pro; raise `classifier.timeoutMs` if turns hit the fallback.

**No classifier:** works fine — routing degrades to the thinking-level map.

## Verify

```bash
pi --list-models auto                        # "auto" under your provider
pi -p --no-session --mode json --model '<your-provider>/auto:low' \
  'Find the race condition in a token-refresh middleware. No tools, just the analysis.' \
  | grep message_start                       # -> your strong model
pi -p --no-session --mode json --model '<your-provider>/auto:low' 'Reply with exactly: ok' \
  | grep message_start                       # -> your workhorse
pi -p --no-session --mode json --model '<your-provider>/auto:low' \
  'Here are two analyses of an incident. Evaluate which claims the evidence actually supports and flag every unsupported assertion. No tools.' \
  | grep message_start                       # -> your auditor (when configured)
tail ~/.pi/agent/auto-router.jsonl           # source, routed model, probabilities
```

`"source": "fallback"` means the classifier was unreachable **or a configured model was
missing from the catalog** (the entry also says which). A **cold** classifier
may fail once right after boot or idle — rerun before concluding the config is wrong.

### How it decides — configuration reference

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
| `classifier.provider` | `"jev"` | Pi provider id the classifier registers under ([extensions/classifier-provider.ts](extensions/classifier-provider.ts)); keep it distinct from your chat providers |
| `classifier.enabled` | `true` | `false` unregisters the classifier provider; direct-URL dispatch still works |
| `classifier.contextWindow` | `32768` | classifier context window, reported by the registered provider model |
| `classifier.logCalls` | `true` | log one metadata-only `event: "classify"` line per classifier call (`provider`, `model`, `questionCount`, `stopReason`, `latencyMs`) to `logFile`; `false` stops it |
| `escalateAfterRequests` | `10` | promote a still-running workhorse/researcher turn to the strong model after this many model replies; `0` disables; auditor exempt. The `10` is the code fallback when the key is omitted — `config.example.json` sets `25` alongside `loopGate` because 35.4% of healthy turns reach 10 answers (see [Why stickySession + loopGate](#why-stickysession--loopgate)) |
| `promoteLongAt` | `0` | promote a fresh workhorse verdict to the strong model when its pComplex ≥ this (predicted-long promotion); `0` disables — the default, because the 2026-12-14 calibration found pComplex does not predict turn length; calibrate against your own history with `scripts/session-audit.py --dump-turns` then `bench/calibrate-predicted-long.mjs` |
| `frontier.model` | *(unset)* | optional paid tier (`provider/model-id`); omit the whole block to stay free-only |
| `frontier.afterRequests` | `50` | marathon backstop: move a turn still running after this many answers to the frontier model, budget permitting; `0` disables |
| `frontier.budgetUsd` | `300` | monthly frontier budget |
| `frontier.assumedCostPerRequestUsd` | `2` | assumed cost per frontier request; `budgetUsd / this` is the monthly request cap (default 150) |
| `threshold` | `0.5` | route up when P(option) ≥ threshold |
| `logFile` | `~/.pi/agent/auto-router.jsonl` | decision log; leading `~` expands |
| `contextWindow` / `maxTokens` | 1M / 64K | shown before the first response; set `contextWindow` to the smallest window among your configured models |
| `riskGate.enabled` | *(unset)* | optional tool-call gate, served by the sibling [extensions/risk-gate.ts](extensions/risk-gate.ts); delete the block or set `false` to disable |
| `riskGate.blockAt` | `0.7` | block a tool call once P(high) ≥ this |
| `riskGate.confirmAt` | `0.4` | ask you to confirm once P(high) ≥ this; keep `0 ≤ confirmAt ≤ blockAt ≤ 1`, or gating turns itself off with one warning |
| `riskGate.allowTools` | `["read", "grep", "find", "ls"]` | tools that skip the classifier and pass |
| `riskGate.denyTools` | `[]` | tools that skip the classifier and are blocked; deny wins when a tool is in both lists |
| `riskGate.onClassifierDown` | `"allow"` | fallback when the classifier is unavailable or a gate check hits its 2 s timeout: `"allow"` or `"confirm"` |
| `tags.enabled` | *(unset)* | optional multi-label guardrail tags, answered in the same classifier pass and logged per fresh turn (see [doc/design.md](doc/design.md)); delete the block to disable |
| `tags.list` | *(unset)* | tag names to ask; known: `touches_auth`, `touches_database`, `touches_deploy`, `security_sensitive`, `docs_only`. Unknown names are dropped with one warning; a missing answer logs `unknown` instead of failing the turn |
| `loopGate.enabled` | *(unset)* | optional mid-turn loop check; delete the block or set `false` to disable (see [doc/design.md](doc/design.md) § Loop gate) |
| `loopGate.afterRequests` | `12` | answers in one turn before a loop check can fire |
| `loopGate.afterErrors` | `2` | failed tool results that trigger a check even before `afterRequests` is reached, whichever comes first |
| `loopGate.threshold` | `0.7` | P(looping) at or above this escalates the turn to the strong model; anything else — a classifier outage included — stays sticky |
| `loopGate.cooldownRequests` | `6` | answers a verdict buys before the next check, so a progressing turn is not re-asked every request |
| `loopGate.identicalErrorLimit` | `2` | consecutive identical failed calls to one tool (same name and arguments) escalate the turn to the strong model immediately — 0 ms, no classifier call; `0` disables |
| `stickySession.enabled` | *(unset)* | optional session stickiness; delete the block or set `false` to disable. On a fresh, non-escalated turn with a previous model in state, the same classifier pass answers a topic-pivot question |
| `stickySession.pivotThreshold` | `0.6` | P(new_topic) below this keeps the previous turn's model (preserving its prompt cache), unless the verdict is complex and the kept model is the workhorse |

### Why stickySession + loopGate

Two findings from the 2026-12-14 audit of real history on the reference machine
(`scripts/session-audit.py`, 353 sessions / 2,136 main-session turns) set these
defaults:

1. **A raw answer count is the wrong escalation trigger.** Turns reached ≥ 10
   answers **35.4%** of the time during perfectly healthy read-edit-test loops
   (median 6 answers/turn; 15.0% reach ≥ 20, 3.4% ≥ 50), while actual human
   mid-turn bail-outs were **1.2%**. Escalating at a raw 10 therefore misfires
   on 1 in 3 normal turns, so `config.example.json` sets
   `escalateAfterRequests: 25` and adds `loopGate`, which escalates on looping
   symptoms (repeated tool errors, oscillating traces) instead of step count.
   Enable both; do not lower the raw count back toward 10 unless your own audit
   says your turns are shorter.
2. **Switching models across follow-up turns throws away a 50k–150k-token
   prompt cache** — a full prefill miss that costs more than any marginal
   verdict could win back. `stickySession` keeps the previous turn's model
   when the same classifier pass says the prompt continues the same task
   (`pPivot < pivotThreshold`), so a session pays one cache miss per genuine
   topic pivot instead of one per turn.

Leave `tags` off (`enabled: false`, the example default) unless you mine the
decision log for guardrail statistics: the answers ride the same classifier
pass but no routing rule reads them.

Design detail and the verification methodology: [doc/design.md](doc/design.md).
Design review and the local-classifier playbook: [doc/classifier-review.md](doc/classifier-review.md).
Benchmark the classifier pairing yourself with [bench/bench-router.py](bench/bench-router.py).

### Insights: what the router actually did

`scripts/router-insights.py` reads `~/.pi/agent/auto-router.jsonl` and, when a
`sessionId` is present on the lines (it is, on every line logged by this
version), joins it to Pi's own session records in
`~/.pi/agent/sessions/<project>/<timestamp>_<id>.jsonl`. That join replaces a separate
OpenTelemetry span exporter: Pi already writes token and cache usage there, so
the evaluation gets cache-hit ratios without another dependency tree or a
`.pi/traces.jsonl` in your repos.

```bash
python3 scripts/router-insights.py                  # full report (text)
python3 scripts/router-insights.py --log <path>     # a different decision log
python3 scripts/router-insights.py --sessions <dir> # a different sessions root
python3 scripts/router-insights.py --json           # machine-readable output
python3 scripts/router-insights.py --self-check     # built-in asserts
```

Four sections:

1. **Routing & Short-Circuits** — fresh turns, counts/shares by `routed` model
   and `source` (`classifier`, `state`, `fallback`), the `:max`/`:xhigh`
   short-circuits (classifier calls saved), and the pComplex/pResearch/pJudgment
   spreads (median, p90) with a borderline band (`0.4 ≤ p < 0.6`) — a large
   borderline share means re-benchmark the classifier.
2. **Stickiness & Topic Pivots** — follow-up turns that asked the pivot
   question, keep rate, and pPivot spread split by kept vs. pivoted.
3. **Loop Gate & Escalations** — deterministic rung escalations,
   `identical_error_escalation` triggers by `toolName`, and `loop_check`
   `keep`/`escalate`/`error` counts with pLooping and classifier-latency
   spreads.
4. **Direct Classifier + Session Join** — `event: "classify"` call count and
   `stopReason` breakdown, latencyMs spread, prompt-cache hit ratio
   (`cacheRead / (input + cacheRead + cacheWrite)`) across routed sessions, and
   mid-turn human bail-outs on routed sessions.

Legacy log lines without `sessionId`, `pPivot`, or `event` are skipped, never
fatal, and the report always exits 0.

### Cost tier

The `frontier` block adds one optional paid seat. Two rules reach it in normal
operation, plus the last-resort catalog rescue (every free tier gone), which is
ungated but counted:

1. **Struggle backstop** — a turn still making requests after
   `frontier.afterRequests` answers (default 50) moves to the frontier seat for
   the rest of the turn, while the month's budget lasts. Auditor-routed turns are
   exempt (long judge turns are normal), and a rung whose target is already the
   sticky model is skipped.
2. **Deliberate escalation** — selecting thinking level `max` on a
   frontier-configured router starts the turn on the frontier seat and keeps it
   there. The classifier is not asked: no verdict can justify the price.

The cap is counted from the decision log itself: frontier routes in the current
UTC month against `floor(budgetUsd / assumedCostPerRequestUsd)` requests (default
150 — $300 at an assumed $2 per request). At the cap the automatic rung is
skipped and logged once per turn (`frontier budget cap reached`); the turn stays
on the free tiers, so routing never fails and never overspends silently. A manual
`max` is not gated — a human can still escalate past the cap — but those routes
count toward the same pool, as does the catalog rescue; counting both is what
makes automatic spend stop first. Keep `frontier.model` distinct from
`models.auditor` — the budget counts routes by id, so a shared seat would let
audit traffic drain the frontier pool. Run
`python3 scripts/frontier-spend.py --model '<frontier model id>'` for this
month's usage; it prints the cap from `--budget-usd`/`--cost-per-request`
(defaults 300 and 2 — pass your config values if you changed them).

Subagent seats are pinned to physical models (see
[settings.example.json](settings.example.json)), so `<provider>/auto` never
routes them — the same pinning works for a frontier reviewer: point the
`reviewer` role at the frontier model and every review runs there, deliberately
and separately billed.

If you use [pi-subagents](https://github.com/earendil-works/pi-subagents), also merge
[settings.example.json](settings.example.json) under the top-level `"subagents"` key of
`~/.pi/agent/settings.json`: it pins subagent roles (including the `evidence-auditor`
judge seat) to models by measured strength. Those pins bypass this router —
`<provider>/auto` classifies only requests made with the virtual model.

A model leaving your gateway does not break routing: when a configured model is
missing from the catalog, requests degrade to the next configured tier and log
`source: "fallback"` with the note — update your config at leisure.

```bash
npm run typecheck   # tsc --strict against your installed pi types
npm test            # unit tests: steering, classifyTurn, predictedLongModel, decide, risk gate, classifier provider, triage, review gate (+ python self-checks)
npm run check:doc   # doc/design.md's embedded code matches the extension
python3 scripts/frontier-spend.py --self-check   # spend report asserts
python3 scripts/session-audit.py --self-check    # session metrics asserts
python3 scripts/router-insights.py --self-check  # insights report asserts
python3 scripts/judge.py --self-check            # answer-judge asserts
```

### Judging candidate answers (best-of-N)

`scripts/judge.py` scores adjacent pairs of candidate answers with the same
local classifier — one `better: a|b|tie` question plus a `confidence` question
per pair, no tokens generated — and prints per-pair probabilities and the
verdict; ties and low-confidence pairs count as ties.

```bash
python3 scripts/judge.py --task "Summarize the migration plan." --answer a.txt --answer b.txt
```

To wire it as a council/subagent judge, have the reviewing agent shell out to
this script and gate on the `verdict:` line instead of writing its own critique.

`scripts/review-gate.mjs judge` is the dependency-free JS port of the same
idea for pi-subagents review flows, with one addition: **position debiasing**.
Every adjacent pair is asked twice — (A,B) and (B,A) — and the probabilities
are averaged per side, so a classifier's "always pick the first answer" bias
cancels out; a side wins only when the averaged P(sure) ≥ 0.6 and its debiased
probability beats both the opponent and `tie`.

```bash
node scripts/review-gate.mjs judge --task "Summarize the migration plan." --candidate a.txt --candidate b.txt
```

### Gating a review loop (review-gate.mjs)

`scripts/review-gate.mjs review` classifies a reviewer's verdict on a diff and
says whether to rerun the worker. It truncates the diff to 4 000 chars (head)
and the review output to 8 000 chars (tail), asks one `ship|minor_nits_only|
blocking_defect` question, and prints `{ action, verdict, pBlocking, pNits,
pShip }`. `action` is `rerun_worker` iff the classifier stopped cleanly and
P(blocking_defect) ≥ `--threshold` (default 0.6); on any classifier failure you
get `{ action: "error", errorMessage }` and decide explicitly. `--review -`
reads the review from stdin.

```bash
node scripts/review-gate.mjs review --review review.txt --diff my.diff | jq -r .action
```

### Noise-gate batch triage (codemode-triage.mjs)

`scripts/codemode-triage.mjs` pushes noisy batches through the same classifier
and keeps only what a developer should read: CI failure logs (`prow`), review
comments (`reviews`), or retrieved passages (`passages`). Usable as a library
(`triageProwLogs`, `triageReviewComments`, `filterPassages` — pass any
`(context) => Promise<ClassifierResult>`, e.g. `models.classify`) or as a CLI;
a batch never fails because one item did — failures are counted, not thrown.

```bash
node scripts/codemode-triage.mjs --mode prow --input ci-failures.json
```

Both scripts read url/model/key from the `classifier` block of
`~/.pi/agent/auto-router.json` (overridable with `--url/--model/--key`), so any
Jev-like `/v1/systemone` server works — macOS, Linux, or remote.

## Repository layout

```
extensions/auto-router.ts    # the virtual-model extension (deploy via symlink/settings)
extensions/risk-gate.ts      # optional tool-call risk gate (sibling extension, same config file)
extensions/classifier-provider.ts  # optional: register the classifier as a pi provider (models.classify)
config.example.json          # copy to ~/.pi/agent/auto-router.json and edit
doc/design.md                # design record and verification methodology
bench/bench-router.py        # compare two decision models as this router's classifier
bench/reference-results-*.json  # raw per-call data of the reference benchmark run
bench/test-isSteering.mjs    # unit tests for steering detection
bench/test-classifyTurn.mjs   # stub-fetch routing tests: escalation, fallback, degrade chain
bench/test-predictedLongModel.mjs  # unit tests for long-turn promotion
bench/test-decide.mjs        # unit tests for routing policy
bench/test-riskGate.mjs      # unit tests for the tool-call risk gate
bench/test-classifierProvider.mjs  # unit tests for the classifier provider registration
bench/test-codemodeTriage.mjs  # unit tests for the batch triage noise gates
bench/test-reviewGate.mjs    # unit tests for the review-loop gate and the debiased judge
bench/calibrate-predicted-long.mjs # calibration for promoteLongAt
scripts/check-types.mjs      # tsc --strict against installed pi types
scripts/check-doc-sync.py    # verify doc/design.md's embedded code matches the extension
scripts/frontier-spend.py    # this month's frontier routes from the decision log
scripts/session-audit.py     # turn/bail-out/struggle/subagent metrics to calibrate the thresholds
scripts/router-insights.py   # decision log + session cache/outcome report (routing, stickiness, loop gate, classifier calls)
scripts/judge.py             # best-of-N answer judging via the local classifier
scripts/codemode-triage.mjs  # noise-gate batch triage: CI logs, review comments, passages
scripts/review-gate.mjs      # pi-subagents review-loop gate + position-debiased pairwise judge
```

Apache-2.0. No secrets, model IDs, or endpoints are committed — everything
machine-specific lives in your local config file.
