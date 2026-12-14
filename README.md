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
to the auditor. A high/max/xhigh selection wins over everything — it also
suppresses the audit and research routes — so Ctrl+P always lands on the strong
model (on a router with a `frontier` block, `max` lands on the frontier seat
instead; see [Cost tier](#cost-tier)).
- thinking level `high`/`max` (and `xhigh`, where providers use it) always forces an
  escalation — Ctrl+P stays a manual escalation, even when the classifier is down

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
| `models.strong` | *(required)* | backend for `complex` and high/max escalations |
| `models.researcher` | = workhorse | backend for non-complex web-research prompts |
| `models.auditor` | *(unset)* | optional judgment/audit tier; when set, the classifier also asks a judgment question |
| `classifier.url` | `http://127.0.0.1:8000/v1/systemone` | decision-model endpoint (System One protocol) |
| `classifier.model` | `OpenJev-Flash-9B-MLX-4bit` | model ID the endpoint expects |
| `classifier.key` | `""` | Bearer token; empty sends no auth header |
| `classifier.timeoutMs` | `30000` | per-attempt timeout; timeouts are *not* retried |
| `classifier.retries` | `1` | retries for transient HTTP failures (2 s backoff) |
| `escalateAfterRequests` | `10` | promote a still-running workhorse/researcher turn to the strong model after this many model replies; `0` disables; auditor exempt |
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

Design detail and the verification methodology: [doc/design.md](doc/design.md).
Benchmark the classifier pairing yourself with [bench/bench-router.py](bench/bench-router.py).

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
npm test            # steering + classifyTurn/routing unit tests
npm run check:doc   # doc/design.md's embedded code matches the extension
python3 scripts/frontier-spend.py --self-check   # spend report asserts
python3 scripts/session-audit.py --self-check    # session metrics asserts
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

## Repository layout

```
extensions/auto-router.ts    # the virtual-model extension (deploy via symlink/settings)
extensions/risk-gate.ts      # optional tool-call risk gate (sibling extension, same config file)
config.example.json          # copy to ~/.pi/agent/auto-router.json and edit
doc/design.md                # design record and verification methodology
bench/bench-router.py        # compare two decision models as this router's classifier
bench/reference-results-*.json  # raw per-call data of the reference benchmark run
bench/test-isSteering.mjs    # unit tests for steering detection
bench/test-classifyTurn.mjs   # stub-fetch routing tests: escalation, fallback, degrade chain
scripts/check-doc-sync.py    # verify doc/design.md's embedded code matches the extension
scripts/frontier-spend.py    # this month's frontier routes from the decision log
scripts/session-audit.py     # turn/bail-out/struggle/subagent metrics to calibrate the thresholds
scripts/judge.py             # best-of-N answer judging via the local classifier
```

Apache-2.0. No secrets, model IDs, or endpoints are committed — everything
machine-specific lives in your local config file.
