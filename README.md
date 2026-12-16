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
the frontier seat instead; see [doc/cost-tier.md](doc/cost-tier.md)). `high` is not a bypass:
it runs the classifier and lands on the strong model only as the default, so a
demanding, audit, or research verdict still wins. The cost is classifier latency
on every `:high` turn (0.5–3 s warm).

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
  more than one rung. `frontier.afterRequests` **strong-model** answers in one
  turn (code default 50, `20` in `config.example.json`) moves the turn to the
  paid seat while the month's budget lasts, and the symptom guards promote a
  turn from strong to frontier once the strong model itself is stuck. Selecting
  level `max` goes there on demand: `max` pins that turn, though a later
  non-`max` turn may route away again, because the frontier is never kept across
  turns. The classifier never picks it; see [doc/cost-tier.md](doc/cost-tier.md).
- every decision is logged to a local JSONL file for later tuning

All machine-specific configuration (your provider, model IDs, classifier key) lives
in `~/.pi/agent/auto-router.json` — never in this repo, no environment variables.

## Docs

| Doc | What |
|---|---|
| [doc/configuration.md](doc/configuration.md) | every config key, plus why `stickySession` + `loopGate` |
| [doc/cost-tier.md](doc/cost-tier.md) | optional paid frontier seat and its monthly budget |
| [doc/scripts.md](doc/scripts.md) | every tool in `scripts/` |
| [doc/design.md](doc/design.md) | design record: routing rules, state model, protocol |
| [doc/classifier-review.md](doc/classifier-review.md) | classifier playbook and rules for changing it |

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

Development checks:

```bash
npm run typecheck   # tsc --strict against your installed pi types
npm test            # unit tests (+ python self-checks)
npm run check:doc   # doc/design.md's embedded code matches the extension
```

## Repository layout

```
extensions/auto-router.ts           # the virtual-model extension (deploy via symlink/settings)
extensions/risk-gate.ts             # optional tool-call risk gate (sibling extension, same config file)
extensions/classifier-provider.ts   # optional: register the classifier as a pi provider (models.classify)
config.example.json                 # copy to ~/.pi/agent/auto-router.json and edit
settings.example.json               # optional subagent role pins (merge into ~/.pi/agent/settings.json)
doc/                                # configuration, cost tier, scripts, design, classifier playbook
bench/                              # benchmark + unit test suites (bench-router.py, test-*.mjs)
scripts/                            # see doc/scripts.md
```

Apache-2.0. No secrets, model IDs, or endpoints are committed — everything
machine-specific lives in your local config file.
