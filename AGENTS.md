# AGENTS.md

Guidance for AI agents working in this repo. Read this before touching anything.

## What this repo is

`pi-auto-router` is a pi coding-agent **extension**: one selectable virtual model
(`auto`) that classifies every fresh user message with a local Jev-style decision
model and routes it to a workhorse / strong / researcher / auditor backend.
Everything around the classifier is reliability plumbing — stickiness, escalation
rungs, budget caps — designed so a classifier problem never breaks a turn. All
machine-specific config lives in `~/.pi/agent/auto-router.json`, never in the repo.

Three extensions in `extensions/`:

- `auto-router.ts` — the router itself (~1,200 lines, the only file with routing
  logic). Registers the virtual `auto` model.
- `risk-gate.ts` — optional tool-call gate; registers nothing unless the config
  has a `riskGate` block.
- `classifier-provider.ts` — registers the classifier endpoint as a pi provider
  for `models.classify()`; the router always posts to it directly instead.

The design record (routing rules, state model, decision-log protocol) is
`doc/design.md`. `config.example.json` is the config schema reference — read it
instead of the user's live `~/.pi/agent/auto-router.json`, and update it when
adding config keys. When you change behavior, change the docs too — see
Commands below for why.

## Commands

```bash
npm test              # full suite: 8 bench/*.mjs suites + self-checks for the python scripts; must exit 0
npm run typecheck     # tsc --strict against the installed pi release
npm run check:doc     # doc/design.md embedded TS block must match the source byte-for-byte, and bench/bench-router.py must carry the same classifier question strings the router asks
node bench/test-classifyTurn.mjs   # the router suite alone (run this while iterating)
```

Run `npm run check:doc` after **every** edit to `extensions/auto-router.ts` — the
"Full file" block in `doc/design.md` is a byte-exact embed of the source, and it
drifts silently. To re-sync it, replace the block's contents with the file's
current contents (keep the ```typescript fences).

Never run interactive commands; tests are plain `node`/`python3` with `--self-check`
modes. Python scripts need `python3`; `sync-models.py` uses `uv run`.

## Key scripts (full details in doc/scripts.md)

- `scripts/check-doc-sync.py` — the gate behind `npm run check:doc`: byte-compares
  `doc/design.md`'s embedded block against the source and checks the shared
  question strings in `bench/bench-router.py` (the benchmark must ask exactly
  what the router asks).
- `scripts/frontier-spend.py` — frontier routes this month vs. the budget cap,
  read from the decision log. Reports only; never a gate.
- `scripts/session-audit.py` — calibrates escalation thresholds against real
  session history in `~/.pi/agent/sessions`. `--dump-turns` writes the
  calibration corpus for `bench/calibrate-predicted-long.mjs`.
- `scripts/router-insights.py` — what the router actually did: routing shares,
  stickiness, loop-gate calibration lines, cache hit ratios.
- `scripts/judge.py`, `scripts/codemode-triage.mjs`, `scripts/review-gate.mjs`,
  `scripts/sync-models.py` — auxiliary tools (see doc/scripts.md).

## Conventions that matter

- **Tests live in `bench/`, not a test framework** — plain `node bench/test-*.mjs`
  runners using `eq()` asserts against a fake classifier HTTP server and fake
  model registry. New behavior gets a case there; the incident-replay tests in
  `test-classifyTurn.mjs` are the pattern to copy.
- **Fail open everywhere**: a down/slow/malformed classifier must never fail a
  turn or reroute to the expensive seat. Preserve this in every guard you touch.
- **Assistant messages at route time carry bare `model` ids plus `provider`** —
  compare via `fullModelId()`, never `message.model` directly against config ids
  (this bug has shipped twice; the runtime shape is `{ provider, model }` and
  test fixtures must emit that shape).
- **The frontier (paid) seat is reached only three ways**: symptom guards
  promoting a stuck strong model, `frontier.afterRequests` strong-model answers
  in one turn (code default 50, `20` in config.example.json), or a deliberate
  `max` selection. It is never inherited across turns (stickySession, steering,
  and the pivot question all exclude it). If you add a path to the frontier, you
  are almost certainly breaking the budget contract in doc/cost-tier.md.
- **The auditor is exempt from every escalation rung** — long judge turns are
  normal. A rung change that can hop an auditor turn is wrong.
- **Counts for mid-turn guards are scoped to the strong segment**
  (`strongSegmentStart`): after a workhorse→strong hop, workhorse-era answers
  and failures must not count against the strong model.
- Config parsing clamps and warns rather than failing (see `numberOr`); a
  malformed optional block means "feature off", never "router down".

## How it was developed

Development is plan-driven and review-gated:

- Plans live in `docs/superpowers/plans/<date>-<topic>.md` with checkbox tasks;
  each task was implemented by a subagent and reviewed by a second one
  (implement → review → fix → re-review), with a ledger under
  `.superpowers/sdd/<plan-name>/` recording verdicts and commits.
- `doc/council-frontier-escalation-memo.md` records a 2026-12-16 advisor-council
  review of a false frontier escalation (a CI-watch turn burned ~$35 of budget);
  the strong-scoped frontier rung and sticky carve-outs came out of it. Read it
  before changing escalation logic.
- The decision log `~/.pi/agent/auto-router.jsonl` plus
  `scripts/router-insights.py` / `session-audit.py` are the calibration loop:
  threshold changes should cite log evidence, not intuition.
- `bench/reference-results-2026-12-11.json` holds the reference benchmark run.

## Workflow expectations for agents

1. Work on a branch; commit only what was asked.
2. After any change: `node bench/test-classifyTurn.mjs` (or the covering suite),
   then `npm test`, `npm run typecheck`, and `npm run check:doc` — all must pass.
3. Docs are part of the change, not an afterthought: README.md, doc/design.md
   (embedded block), doc/configuration.md, doc/cost-tier.md all describe the same
   behavior — keep them consistent.
4. Never edit `~/.pi/agent/auto-router.json` beyond what a task explicitly
   requires; it is the user's live config.
5. The classifier is a 9B local model with noisy probabilities; behavior changes
   that depend on precise probability values need calibration data, not hopes.
