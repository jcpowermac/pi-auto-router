# Scripts

Every tool lives in `scripts/` and runs from the repo root. The classifier-backed
ones read url/model/key from the `classifier` block of `~/.pi/agent/auto-router.json`
(overridable with `--url/--model/--key`), so any Jev-like `/v1/systemone` server
works — macOS, Linux, or remote. Self-check gates exit 0 on success and run in CI:

```bash
python3 scripts/frontier-spend.py --self-check
python3 scripts/session-audit.py --self-check
python3 scripts/router-insights.py --self-check
python3 scripts/judge.py --self-check
uv run scripts/sync-models.py --self-check
```

## check-types.mjs

Typecheck `extensions/auto-router.ts` against the pi types of your installed local pi. Generates a temporary tsconfig and runs `tsc --strict`. Run via `npm run typecheck` (or `node scripts/check-types.mjs`); exits non-zero on type errors.

```bash
npm run typecheck
```

## check-doc-sync.py

Verify the `## Full file` code block in [design.md](design.md) is byte-identical to `extensions/auto-router.ts`, and that the shared classifier question strings in `bench/bench-router.py` still match the router. Exit 0 = in sync. Run it after any edit to the router and re-embed the file. Run via `npm run check:doc`.

```bash
python3 scripts/check-doc-sync.py
```

## frontier-spend.py

Report this month's frontier routes from the decision log (`~/.pi/agent/auto-router.jsonl`) — the same counting rule as `frontierRequestsThisMonth` in the router (UTC month prefix of `ts`, `routed` equal to the frontier model id). Answers how much of the monthly allowance the frontier seat has used. Always exits 0 on a report (`--model` must be `provider/model-id`; `--cost-per-request` must be `> 0`).

```bash
python3 scripts/frontier-spend.py --model <provider/model-id> [--log ~/.pi/agent/auto-router.jsonl] [--budget-usd 300] [--cost-per-request 2]
python3 scripts/frontier-spend.py --self-check
```

## session-audit.py

Calibrate the escalation thresholds against a real Pi sessions directory (`~/.pi/agent/sessions` by default): per-turn assistant-answer counts (median/p90/p99/max, share of turns reaching each candidate threshold), human mid-turn bail-outs (ground truth for "the model was struggling"), sessions with two or more completed long turns on one model (one longest model per turn, matching `struggleRepeats()`; pass `--exclude-models` with your auditor and strong model ids for exact router parity), and subagent run lengths. Also `--dump-turns` to feed `bench/calibrate-predicted-long.mjs`.

```bash
python3 scripts/session-audit.py [--sessions ~/.pi/agent/sessions] [--thresholds 10,20,50] [--exclude-models <id1,id2>] [--json]
python3 scripts/session-audit.py --dump-turns /tmp/turns.jsonl
python3 scripts/session-audit.py --self-check
```

## router-insights.py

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

Legacy log lines without `sessionId`, `pPivot`, or `event` are still counted
where their fields allow — only the session join and pivot spreads skip them
(on mixed-era logs the keep rate reads high because pre-upgrade pivots left no
trace). Malformed lines and missing files are skipped, never fatal, and the
report always exits 0.

## judge.py

`scripts/judge.py` scores adjacent pairs of candidate answers with the same
local classifier — one `better: a|b|tie` question plus a `confidence` question
per pair (confidence threshold `0.5`), no tokens generated — and prints
per-pair probabilities and the verdict; ties and low-confidence pairs count as
ties. Exits non-zero on classifier or I/O failure.

```bash
python3 scripts/judge.py --task "Summarize the migration plan." --answer a.txt --answer b.txt [--url <url>] [--model <id>] [--key <key>]
python3 scripts/judge.py --self-check
```

To wire it as a council/subagent judge, have the reviewing agent shell out to
this script and gate on the `verdict:` line instead of writing its own critique.

## review-gate.mjs

### judge subcommand — best-of-N judging, debiased

`scripts/review-gate.mjs judge` is the dependency-free JS port of the same
idea for pi-subagents review flows, with one addition: **position debiasing**.
Every adjacent pair is asked twice — (A,B) and (B,A) — and the probabilities
are averaged per side, so a classifier's "always pick the first answer" bias
cancels out; a side wins only when the averaged P(sure) ≥ `0.6` (`sureThreshold`)
and its debiased probability beats both the opponent and `tie`. Prints JSON and
exits 0; classifier failures are recorded per pair rather than throwing.

```bash
node scripts/review-gate.mjs judge --task "Summarize the migration plan." --candidate a.txt --candidate b.txt [--url <url>] [--model <id>] [--key <key>]
```

### review subcommand — gate a review loop

`scripts/review-gate.mjs review` classifies a reviewer's verdict on a diff and
says whether to rerun the worker. It truncates the diff to 4 000 chars (head)
and the review output to 8 000 chars (tail), asks one `ship|minor_nits_only|
blocking_defect` question, and prints `{ action, verdict, pBlocking, pNits,
pShip }`. `action` is `rerun_worker` iff the classifier stopped cleanly and
P(blocking_defect) ≥ `--threshold` (default 0.6); on any classifier failure you
get `{ action: "error", errorMessage }` (still exit 0) and decide explicitly.
`--review -` reads the review from stdin.

```bash
node scripts/review-gate.mjs review --review <file|-> [--diff my.diff] [--threshold 0.6] [--url <url>] [--model <id>] [--key <key>] | jq -r .action
```

## codemode-triage.mjs

`scripts/codemode-triage.mjs` pushes noisy batches through the same classifier
and keeps only what a developer should read: CI failure logs (`prow`), review
comments (`reviews`), or retrieved passages (`passages`). Usable as a library
(`triageProwLogs`, `triageReviewComments`, `filterPassages` — pass any
`(context) => Promise<ClassifierResult>`, e.g. `models.classify`) or as a CLI;
a batch never fails because one item did — failures are counted, not thrown.
`prow` and `reviews` return `{ actionable, filteredOut, errors }`; `passages`
requires a claim (`--claim` or `input.claim`) and returns
`{ passages, droppedCount, errors }`.

```bash
node scripts/codemode-triage.mjs --mode prow|reviews|passages --input <file.json> [--claim <text>] [--threshold 0.5] [--concurrency 4] [--url <url>] [--model <id>] [--key <key>]
```

## sync-models.py

Rank live gateway models against BenchLM overall rankings and OpenRouter pricing, then propose updates to `~/.pi/agent/auto-router.json` (`models.*`, `frontier.*`) and `~/.pi/agent/settings.json` (`subagents.*`, `modelThinkingLevels`). Discovers models live via `pi --list-models` (which runs pi-inference-gateway). Defaults to **dry-run** (prints the plan and diff); pass `--apply` to write changes (creates timestamped `.bak` backups first). BenchLM is required (a fetch failure aborts before any write); OpenRouter failure warns and falls back to BenchLM output-price estimates. Run with `uv run scripts/sync-models.py` (inline script metadata, Python ≥ 3.11, stdlib only).

```bash
uv run scripts/sync-models.py [--apply] [--auto-router <path>] [--settings <path>] [--provider <id>] [--tie-band 1.5]
uv run scripts/sync-models.py --self-check
```
