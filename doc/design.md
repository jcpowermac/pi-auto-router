# pi-auto-router — design record

This file records how the router works, why, how it was verified, and the
benchmark behind its default classifier model. The "Full file" block at the end
must match `extensions/auto-router.ts` byte-for-byte; verify with
`python3 scripts/check-doc-sync.py`. The optional tool-call gate
(`extensions/risk-gate.ts`) is a separate extension, described in
[Risk gating](#risk-gating).

## Routing rules

`route()` runs before every request made with the virtual model and returns a
physical model plus a thinking level.

| Request | Route | Why |
|---|---|---|
| `direct` (compaction summaries, `streamSimple`) | workhorse | needs fidelity, not a router guess; a bad compaction silently loses context |
| `continuation` / `retry` | the model already answering (or that failed); subject to `escalateAfterRequests` below | switching mid-turn discards prompt caches and thinking signatures |
| continuation with ≥ `escalateAfterRequests` replies on workhorse/researcher | the strong model | a turn that keeps going on a small model is struggling; one cache miss beats an endless turn. Auditor turns are exempt (judge models legitimately take long turns); past the switch, sticky keeps the turn on the strong model |
| continuation with ≥ `loopGate.afterRequests` answers or ≥ `loopGate.afterErrors` failed tool results, `loopGate` enabled, P(looping) ≥ `loopGate.threshold` | the strong model | symptom-based escalation: the classifier reads a short trace of the turn and catches a stuck one before the blunt answer count does; any other verdict — outage included — stays sticky (see [Loop gate](#loop-gate-loopgate)) |
| new follow-up message on the same task, `stickySession` enabled, P(new_topic) < `pivotThreshold` | the previous turn's model | the prompt cache is worth more than a marginal verdict change; the same pass answers a topic-pivot question (see [Session stickiness](#session-stickiness-stickysession)) |
| continuation with ≥ `frontier.afterRequests` replies, frontier configured | the frontier model, while the month's budget lasts | the marathon backstop: the turn has outrun the free tiers, and the frontier is the last capability rung — gated by the monthly request pool |
| new user message at level `max`, frontier configured | the frontier model | deliberate human escalation; the classifier is never asked, because no verdict can justify the price |
| steering mid-turn | the turn's stored decision | a second classification costs latency and the turn already has context |
| new user message | classifier verdict: complex → strong, judgment-and-not-complex → auditor (when configured), web-research-and-not-complex → researcher, else workhorse | the classifier predicts work type better than the user's last level choice |
| new user message, `promoteLongAt` > 0, workhorse verdict with pComplex ≥ `promoteLongAt` | the strong model | predicted-long promotion: borderline-complex work is the shape that drags past `escalateAfterRequests`, so start it on the strong model up front; disabled by default (see [Fresh-turn promotion](#fresh-turn-promotion-promotelongat)) |
| classifier unavailable | thinking-level map (`low`/`medium` → workhorse, `high`/`max`/`xhigh` → strong) | routing must never fail a turn |

Selected level `max` (and `xhigh` for providers using it) always forces an
escalation — the strong model, or the frontier model for `max` when a `frontier`
block is configured — Ctrl+P at those levels remains a deliberate escalation, and
it suppresses the judgment and research routes too. The outcome is fixed, so the
classifier is not even asked: without a `tags` block the `max`/`xhigh` fresh turn
short-circuits straight to the strong model with no classification call (a
`manual max escalation` log note); with tags on, the same pass still runs so the
guardrail tags are logged.

Level `high` is **not** a bypass. It runs the classifier like any fresh turn and
reaches the strong model only through the default branch: a `complex` verdict, a
judgment verdict with `models.auditor` set, or a research verdict still wins, so
`high` no longer suppresses the other routes. The tradeoff is that `:high` turns
pay classifier latency again (0.5–3 s warm, 10–25 s cold) and classifier call
volume rises now that only `max`/`xhigh` short-circuit — accepted by user
decision on 2026-12-15.

The short-circuit is empirical, and the numbers below are the record that
motivated it:

> **Addendum 2026-12-15.** From the first commit (2026-12-11) until 2026-12-15
the short-circuit also covered `high`. It was narrowed to `max`/`xhigh` on
2026-12-15 because a `:high` turn loses the audit and research routes with no
verdict ever being asked. The audit below is kept as history, not as a
description of the current rule.

Live inspection of
`~/.pi/agent/auto-router.jsonl` on the reference machine (2026-12-14) found 53 of
72 classifier calls (74%) running at `thinkingLevel: high` (`escalated: true`) —
the router still paid local prefill latency (0.5–3 s warm, 10–25 s cold) for a
`strong` route the selected level had already fixed. With `tags` off, those
calls do not happen. Precedence among classifier
verdicts: complex > judgment > research > workhorse. A judgment request that is
also complex goes to the strong model; judgment beats research so audit requests
do not land on the research model. The judgment question is sent only when
`models.auditor` is configured; without it, judgment prompts go to the workhorse.

When a configured model is missing from the catalog (a model can leave a
gateway), `routeTo` walks the configured tiers — workhorse, strong, researcher,
auditor, then the frontier model — and only throws when *all* are gone, which is
the single deliberate throw inside `route()`.

### Turn-length escalation

`escalateAfterRequests` (default 10, `0` disables) counts the model replies since
the last user message — recomputed from `messages` on every request, so it needs
no stored counter, survives restarts and compaction, and cannot drift. When a
workhorse- or researcher-routed turn reaches the count, the router switches the
whole rest of the turn to the strong model. The signal is deliberately blunt:
an agent turn that keeps making requests on the smaller model is looping,
re-editing, or failing repeatedly. The cost is one mid-turn prompt-cache miss;
the alternative is an endless turn on an underpowered model. Auditor turns are
exempt because judgment work legitimately runs long. The count resets
whenever a new user message starts a turn, and the switch is recorded in the
decision log (`source: "state"` with a `turn hit N requests` note) plus the
routed-model display. After the switch the state carries the strong model, so
steering messages keep the turn there; this is pinned by unit test. Verified live with the
threshold lowered to 4: a forced six-request tool turn ran four requests on the
workhorse and flipped to the strong model at request five; unit cases pin the
boundary, the exemption, and stickiness below the threshold
(`bench/test-classifyTurn.mjs`).

With a frontier block configured the counter drives a second, budget-gated rung,
so the escalation cascade is three tiers deep. Rungs are evaluated
frontier-first, each against its own threshold, and a rung whose target is
already the sticky model is skipped — which is what keeps the
post-2026-12-18 shape (`workhorse` == `strong`) from hopping to itself at 10
answers:

```mermaid
flowchart LR
    W["workhorse or researcher turn"] -->|"answers >= escalateAfterRequests (25 in config.example.json; 10 code fallback)"| S["strong"]
    W -->|"loopGate: afterRequests answers or afterErrors failed tools, then P(looping) >= threshold"| G["strong (loopGate escalated)"]
    W -->|"50 answers: frontier.afterRequests"| B{"monthly frontier budget left?"}
    S -->|"50 answers: frontier.afterRequests"| B
    B -->|"yes"| F["frontier: paid seat"]
    B -->|"no: log the cap once per turn"| S
    M["human selects level max"] --> F
```

The `loopGate` rung sits between the raw count and the frontier backstop; it
fires on symptoms (see [Loop gate](#loop-gate-loopgate)) and any verdict but
`looping` leaves the turn sticky.

### Loop gate (`loopGate`)

The optional `loopGate` block (absent or `enabled: false` = today's behavior)
catches turns the blunt answer count misses: a turn can be stuck well before
`escalateAfterRequests` — repeating a failing command, oscillating between
edits — or keep making requests without ever tripping the deterministic rung.
After `afterRequests` answers (default 12) in one turn, or `afterErrors`
failed tool results (default 2), the router sends the classifier a short trace
of the last six messages of the turn (capped at 2,000 chars) and one question:
`progressing` or `looping`. `P(looping) >= threshold` (default 0.7) escalates
the turn to the strong model with a `loopGate escalated (pLooping=...)` log
note; anything else — a classifier outage included — keeps the sticky model
(fail open). The check is a single attempt capped at 5 s, never retried, so a
down classifier cannot stall a continuation loop. Every check records
`lastLoopCheckAt` (the answer count) in the state, and the next check waits
`cooldownRequests` more answers (default 6), so a progressing turn is not
re-asked on every request. Turns already on the strong, auditor, or frontier
model never consult the gate, and the deterministic rungs always run first.

Before the gate's classifier call, one more deterministic rung fires:
`repeatedFailedToolCall(messages, loopGate.identicalErrorLimit)` (default `2`,
integer ≥ 0, `0` disables) escalates the turn to the strong model in **0 ms**
when the same tool fails the exact same call — same name, same arguments,
compared via a key-sorted `stableStringify` — `identicalErrorLimit` times in a
row. See [Evaluable telemetry](#evaluable-telemetry-the-decision-log).

Both the gate and the higher raw ceiling come from the 2026-12-14 audit of this
machine's real history: `scripts/session-audit.py` over 353 sessions / 2,136
main-session turns found a median of 6 answers per turn, with **35.4% (756
turns)** reaching `>= 10` answers during healthy read-edit-test loops, 15.0%
reaching `>= 20`, and 3.4% reaching `>= 50` — while actual human mid-turn
bail-outs were **1.2% (26 turns)**. A raw 10-answer escalation therefore
misfires on 1 in 3 normal turns; the calibrated answer is to gate the raw rung
higher (`escalateAfterRequests: 25` in `config.example.json`, 10 code fallback
when omitted) and let this symptom check — with `frontier.afterRequests: 50`
behind it — carry the escalation decision, so healthy marathon turns stay
cheap and only genuinely stuck ones pay a model switch.

### Session stickiness (`stickySession`)

The optional `stickySession` block (absent or `enabled: false` = today's
behavior) keeps the previous turn's model across follow-up prompts on the same
task, preserving its prompt cache. On a non-escalated fresh turn with a model
in the state, the same classifier pass answers one extra `pivot` question —
`same_task` or `new_topic` — comparing the prompt against the previous turn's
prompt (`previous_prompt`, truncated to 4,000 chars); zero extra HTTP calls.
`P(new_topic) < pivotThreshold` (default 0.6) keeps the previous model, logged
as `stickySession kept model (pPivot=...)`, with one override: a complex
verdict (`pComplex >= threshold`) still routes to the strong model when the
kept model is the workhorse. A pivot at or above the threshold — or a missing
pivot answer — routes by the fresh verdict alone. Session struggle memory can
still promote a kept model to the strong model, and `promoteLongAt` never
fires on a kept model.

The 2026-12-14 audit is why this exists: coding sessions on this machine
accumulate 50k–150k tokens of system prompts, skills, and file reads, so
switching models across follow-up turns discards a prompt cache that whole
prefill built — a per-turn cache miss that costs more than any marginal verdict
could win back. The 212 subagent runs in that audit already pin roles to fixed
models with isolated contexts; `stickySession` gives the main session the same
phase-locking at near-zero cost (`pPivot < pivotThreshold` keeps one model per
task, so a session pays one prompt-cache miss per genuine topic pivot instead
of one per turn).

### Fresh-turn promotion (`promoteLongAt`)

`promoteLongAt` (default `0`, disabled) adds one more route: a fresh workhorse
verdict whose pComplex falls in `[promoteLongAt, threshold)` starts the turn on
the strong model, paying one early switch instead of the mid-turn
`escalateAfterRequests` cache miss. It ships dormant because the 2026-12-14
calibration against session history (two 800-turn runs through
`scripts/session-audit.py --dump-turns` and
`bench/calibrate-predicted-long.mjs`) found pComplex uncorrelated with turn
length: the best candidate (`0.05`) recalled only 40.7% of ≥10-answer turns
while promoting 39.1% of all turns — double the <20% promotion cap — and
promoted turns were actually long just 36–45% of the time against a 35% base
rate. No threshold satisfies both targets, so the default stays `0`; recalibrate
with the same two scripts if a future classifier model changes the picture.

### Session struggle memory

The per-turn counter cannot see a session that keeps failing one turn at a time:
each user correction resets it, so five long turns in a row look like five
ordinary ones. The history that produced this rule is a real debugging session in
a release-engineering repo on 2026-12-09: five consecutive turns of 35, 18, 18,
22 and 13 answers on one model, and the work finished in a single 15-answer turn
once the human switched models by hand.

`struggleRepeats(messages, escalateAfterRequests)` scans the *completed* turns of
the session — everything between user messages, never the trailing new prompt —
and returns the model with the most turns that reached
`escalateAfterRequests` answers, when at least two such turns exist. Auditor
turns are skipped, exactly like the escalation rung: long judge turns are
normal, so they must not shadow a workhorse or researcher that struggled. On a
fresh user message, if the classifier verdict would route to that same workhorse
or researcher model again, the turn starts on the strong model instead and logs
`session struggle memory: N long turns on <model>`. It is stateless: recomputed
from `messages` on every request, so it needs no counter, no storage and no
clock, and it survives restarts and compaction.

Two limits are deliberate. The promotion never selects the frontier — rule 2's
backstop and rule 4's manual `max` are the only frontier paths — and when the
struggled model *is* `strong` (the post-2026-12-18 shape), the promotion is a
deliberate no-op rather than a same-model cache miss; such sessions rely on the
frontier backstop or a manual `max`. Both limits are pinned by unit test, and
`scripts/session-audit.py` reproduces the history analysis that set the
thresholds (turn lengths, bail-outs, struggle sessions, subagent run lengths).

## Cost tier

The `frontier` block is optional. Without it the router behaves exactly as it
did before the tier existed and `max` still maps to the strong model.

Two rules reach the frontier in normal operation, plus the last-resort catalog
rescue, which is ungated but counted:

1. **Struggle backstop** — a non-auditor turn that reaches
   `frontier.afterRequests` answers (default 50, `0` disables the rung) switches
   to the frontier model for the rest of the turn, while the month's budget
   lasts. The rung is evaluated before the strong rung, and a rung whose target
   is already the sticky model is skipped.
2. **Deliberate escalation** — on a fresh user message, thinking level `max`
   routes straight to the frontier and the turn stays there; the classifier is
   not asked. `xhigh` keeps the pre-frontier behavior (the strong model, no
   classifier call); `high` classifies and reaches the strong model only as the
   default branch.

The third path is the **last-resort catalog rescue**: when every free tier has
left the catalog, the degrade chain ends on the frontier. It is ungated — a
rescue that has nowhere else to go must not be silently overridden — but it is
counted like any other frontier route.

Classifier verdicts never select the frontier, `BY_LEVEL` never maps to it, and
no turn *starts* on it: a frontier route always follows demonstrated struggle or
an explicit human choice.

**Budget rule.** The decision log is the only budget state.
`frontierRequestsThisMonth` counts the lines whose `routed` is the frontier model
and whose `ts` starts with the current UTC month; a missing or unreadable log
counts as zero spend and malformed lines are skipped, so counting can never throw
into a turn. The cap is
`floor(frontier.budgetUsd / frontier.assumedCostPerRequestUsd)` — 150 requests by
default ($300 at an assumed $2 each). At the cap the automatic rung is skipped,
the first blocked attempt of the turn logs `frontier budget cap reached` (once
per turn, not once per request), and the turn continues on the
free tiers (strong rung, else sticky); routing never fails and never overspends
silently. Manual `max` and the end-of-chain catalog rescue are deliberately
ungated — a human's explicit escalation and a last-resort rescue must not be
silently overridden — but every frontier route counts against the same pool, so
automatic spend stops first when the month's pool is spent. Keep `frontier.model`
distinct from `models.auditor`: the budget counts routes by id, so a shared seat
would let audit traffic drain the frontier pool.

**Degrade chain.** The frontier model is the last link: workhorse → strong →
researcher → auditor → frontier. A route to a model that left the catalog
degrades through the free tiers first; `routeTo` throws only when every tier is
gone.

**Reviewer seats.** Subagent roles are pinned to physical models in
`settings.example.json`, so subagent requests never enter `route()` at all —
only requests made with `<provider>/auto` are classified. Pinning the `reviewer`
role to the frontier model sends every subagent review to the paid seat instead,
deliberately and separately billed (est. $20–40/month at review volume). Either
way, `scripts/frontier-spend.py --model '<frontier model id>'` reports the
month's usage.

## Routing flow

One picture of the whole decision tree, in the order `route()` evaluates it. The
embedded file at the end of this document is the byte-accurate reference; this
diagram is the mental model, and every branch below exists in it.

```mermaid
flowchart TD
    A["route request"] --> B{"reason == direct?"}
    B -->|yes| WH["workhorse: compaction, streamSimple"]
    B -->|no| C{"non-user reason with a failed or previous answer?"}
    C -->|yes| D{"escalationTarget: does a rung fire?"}
    D -->|"answers >= frontier.afterRequests and budget left"| FR["frontier"]
    D -->|"frontier threshold met, budget spent: cap note once per turn, then the strong rung"| ST
    D -->|"frontier threshold met, budget spent, no strong rung: cap note once per turn"| STICKY
    D -->|"answers >= escalateAfterRequests"| ST["strong"]
    D -->|"identical (toolName, arguments) failed identicalErrorLimit times in a row"| ST
    D -->|"no rung fires, or the sticky model is the auditor"| LG{"loopGate enabled, answers >= afterRequests or tool errors >= afterErrors, cooldown elapsed?"}
    LG -->|"P(looping) >= threshold"| ST
    LG -->|"no check, progressing, or outage: record lastLoopCheckAt"| STICKY["sticky: the model already answering"]
    C -->|no| E{"steering and state.model set?"}
    E -->|yes| REUSE["reuse the turn's stored model, no classification"]
    E -->|no| F{"frontier configured and level == max?"}
    F -->|yes| FR
    F -->|no| SC{"level max/xhigh and no tags block?"}
    SC -->|"yes: short-circuit to strong, classifier not asked"| ST
    SC -->|no| G["classifyTurn"]
    G --> H{"verdict?"}
    H -->|"null: unreachable, timed out, aborted"| LVL["BY_LEVEL: low/medium to workhorse, high/max/xhigh to strong"]
    H -->|"probabilities"| P["complex to strong; judgment to auditor when configured; research to researcher; else workhorse; a selected max/xhigh routes to strong and suppresses judgment and research; a selected high defaults to strong"]
    P --> SS{"stickySession on, state.model set, pPivot < pivotThreshold, and not complex-on-workhorse?"}
    SS -->|"yes: keep the previous turn's model (prompt cache)"| KEEP["the kept model"]
    SS -->|no| PL{"promoteLongAt > 0 and a workhorse verdict in [promoteLongAt, threshold)?"}
    PL -->|yes| ST
    PL -->|no| S{"struggleRepeats names this same workhorse or researcher model?"}
    KEEP --> S
    S -->|yes| ST
    S -->|no| VERD["the verdict's model"]
    WH --> R["routeTo"]
    FR --> R
    ST --> R
    STICKY --> R
    REUSE --> R
    LVL --> R
    KEEP --> R
    VERD --> R
    R --> CAT{"model in the catalog?"}
    CAT -->|yes| SEND["send with the routed thinking level"]
    CAT -->|no| DEG["degrade chain: workhorse, strong, researcher, auditor, frontier"]
    DEG --> ANY{"any configured model in the catalog?"}
    ANY -->|yes| SEND2["send there, log source fallback"]
    ANY -->|no| THROW["throw: every configured model is gone"]
```

## State model

`route()` returns `{model, thinkingLevel, state}`. The state is
`{pComplex, pResearch, pJudgment, model, source}` for the current turn — plus
optional keys as the features need them: a `tags` map of guardrail tag answers
when the `tags` config block is enabled, `lastLoopCheckAt` (the answer count at
the last loop-gate check, so the cooldown survives continuations), and
`frontierCapNoted` (set once a capped marathon logs its budget note). Pi stores
any returned object as new state before the request is sent, so each branch
must return the existing state (`state ?? request.state` in `routeTo`) unless
it deliberately replaces it. State follows the session branch and survives
compaction.

Steering detection (`isSteering`): scanning backwards, skip the newest user
message; if another user message or a tool result appears before any assistant
reply, the previous turn never finished (or a tool loop is underway) — this is
steering. Seven message-shape cases are unit-tested in
`bench/test-isSteering.mjs`, which extracts the function from the deployed file so
the test cannot drift. The first implementation misdetected a fresh message after a
completed turn as steering; the unit tests caught it before release.

### State lifecycle

`route()` writes a new state only on a fresh user message. Every other branch
returns the state it was given (`state ?? request.state` in `routeTo`), and the
escalation rung and the loop-gate check replace only what they changed
(`state.model`, `lastLoopCheckAt`), so a steering message after the switch
keeps the turn on the escalated model instead of reclassifying it.

```mermaid
stateDiagram-v2
    [*] --> NoState
    NoState: request.state is undefined
    Fresh: state.model is this turn's decision
    Sticky: continuation or retry, state returned unchanged
    Checked: sticky turn passing a loopGate check (lastLoopCheckAt recorded)
    Escalated: state.model replaced by a rung or the loopGate
    NoState --> Fresh: first user message writes the state
    Fresh --> Sticky: continuation or retry
    Sticky --> Sticky: continuation or retry
    Sticky --> Checked: answers or tool errors reach the loopGate threshold, verdict progressing
    Checked --> Checked: next check only after cooldownRequests answers
    Sticky --> Escalated: answers reach a deterministic rung threshold
    Checked --> Escalated: P(looping) >= loopGate.threshold
    Escalated --> Escalated: continuation, retry or steering keep the escalated model
    Fresh --> Fresh: steering reuses state.model and the next user message replaces the state
    Escalated --> Fresh: next user message replaces the state
    note right of NoState
        a direct request reads the workhorse and returns the state untouched
    end note
    note right of Fresh
        stickySession keeps the previous turn's model when pPivot is below pivotThreshold; fresh max/xhigh turns without tags short-circuit with no classifier call; a fresh high turn still classifies
    end note
```

## Classifier protocol

The classifier answers TypeSafe-System-One-style questions
(`POST {url}` with `{model, state, instructions, questions}`) in a single forward
pass — no tokens are generated, so answer latency is prompt-prefill-bound. One
call answers the questions (complexity, research, plus judgment when
`models.auditor` is set) with probabilities; the router routes on `P ≥ threshold` (default 0.5, deliberately untuned — the decision log
exists to tune it with real traffic).

Dispatch is always direct: the router posts to `classifier.url` itself, even
when `extensions/classifier-provider.ts` (any Jev-like `/v1/systemone` server —
`oMLX`, `llama.cpp`, `vLLM`, or a remote gateway — under the `classifier.provider`
id, default `"jev"`) has registered the same endpoint as a provider. That
extension serves `models.classify()` — codemode and other registry-first
consumers — while the router's own pass must degrade on partial optional
answers (`judgment`/`pivot`/`tags`) instead of failing the whole call, and
must not double-count its turns as the provider's `event: "classify"` log
lines.

When a `tags` block is enabled in the config, the **same pass** also answers
up to five binary guardrail questions — `touches_auth`, `touches_database`,
`touches_deploy`, `security_sensitive`, `docs_only` — whose criteria live in
`TAG_QUESTIONS` in the source. There is no second call: the questions ride
`classifyTurnVerdict`'s payload, so the cost is a few hundred extra prompt tokens.
A tag answer is `P(yes) ≥ threshold → "yes"`, below → `"no"`; a missing or
wrong-typed answer is `"unknown"`, and that is its whole failure mode: tags
are parsed outside the complexity/research/judgment requirement, trigger
zero retries, and can never fail, delay, or reroute a turn. Tag values land
in `RouterState.tags` and on the fresh-turn log line only when tags are
enabled and a verdict exists — the key is omitted otherwise, so existing log
parsers (`frontier-spend.py` and friends) are unaffected. Tags are logging-
only for now; no routing decision reads them. That honesty is why
`config.example.json` ships `tags.enabled: false`: the answers ride along for
a few hundred prompt tokens and feed nothing. Turn them on only when you
actively mine the log for guardrail statistics.

Appending the five tag questions does not move the routing answers: measured
2026-12-14 on the reference machine with
`python3 bench/bench-router.py --tags` (OpenJev-Flash-9B-MLX-4bit, 10 prompts
× 3 repetitions), pComplex was identical with and without the tags — mean
|ΔP(complex)| 0.000 against the 0.069 big-vs-small reference spread, and 0/10
routing decisions changed at 0.5. The oMLX systemone endpoint scores each
question independently of the rest of the batch, so tags cost prompt tokens and
nothing else. Re-run that bench if the classifier server or model changes (on
2026-12-14 the 27B no longer fit the machine's memory ceiling, so the run
collapsed the pair onto the 9B rather than reporting big-vs-small).

Failure semantics, verified on the reference machine:

- connection error, abort, or `timeoutMs` timeout: **no retry**, immediate
  fallback (do not hammer a stuck server; the turn must not hang)
- transient HTTP failure (e.g. a 5xx while the model cold-loads): one retry
  after 2 s, then fallback
- unparseable success body: immediate fallback; well-formed JSON with missing
  probability answers: one bounded retry, then fallback — except a missing
  judgment answer with an auditor tier configured, which after the retry uses
  the two answers it has instead of losing the whole classifier (a server that
  drops the third question degrades only the audit route). This path is
  regression-tested in `bench/test-classifyTurn.mjs`.
- a warm oMLX classifier answers in ~0.5–3 s; a cold wake after idle can take
  ~10–25 s once, absorbed by the default 30 s timeout

`classifyTurn` cannot throw and always terminates; `routeTo` degrades to the
workhorse instead of throwing when a configured model id is missing from the
catalog. Nothing inside `route()` throws on classifier or catalog problems.

## Evaluable telemetry (the decision log)

Every routing decision appends one JSONL line to `logFile`
(`~/.pi/agent/auto-router.jsonl`). The original lines carried `ts`, `reason`,
`source`, `routed`, the verdict probabilities and `promptChars` — enough to
count frontier spend, not enough to calibrate thresholds. The log is now
evaluable: the fields below exist so a calibration pass can join routing to
outcomes, and `scripts/router-insights.py` reads them. Legacy lines without
these fields stay valid — every reader skips what it does not recognize.

| Field / event | Present on | Meaning |
|---|---|---|
| `sessionId` | every line, when Pi exposes one | `ctx.sessionManager.getSessionId()`; omitted otherwise so pre-existing mock `ctx` objects and legacy lines parse unchanged |
| `latencyMs` | fresh-turn lines when a verdict was attempted; `loop_check`; `classify` | classifier wall time, rounded to ms |
| `pPivot` | fresh-turn lines where the `stickySession` pass asked the pivot question | P(new_topic); `null` when the verdict was attempted but no pivot answer arrived; the key is omitted entirely when the pivot question was not asked |
| `stickyKept` | same lines as `pPivot` | `true` when stickySession kept the previous model; `false` when it was evaluated and the turn pivoted or was overridden |
| `event: "loop_check"` | one per loopGate check, `keep` and `error` verdicts included | calibration line: `decision` is `keep` / `escalate` / `error`, plus `pLooping`, `answers`, `toolErrors`, `stickyModel`, `latencyMs`. Carries **no `routed`**, so `frontierRequestsThisMonth` and `scripts/frontier-spend.py` ignore it automatically |
| `event: "identical_error_escalation"` | continuation lines that tripped the identical-error rung | `toolName`, `repeatCount`, `answers`, `toolErrors`; the line also carries `routed: <strong>` |
| `event: "classify"` | one per direct classifier provider call (`extensions/classifier-provider.ts`), unless `classifier.logCalls: false` | metadata only: `provider`, `model`, `questionCount`, `stopReason`, `latencyMs`, `sessionId` when the caller passed one — never prompt or state text |

**`sessionId` instead of an OpenTelemetry span exporter.** Pi already writes
the token and cache numbers a router evaluation needs to
`~/.pi/agent/sessions/<project>/<timestamp>_<id>.jsonl` — a `{"type":"session","id":...}`
header plus assistant messages carrying `usage: { input, output, cacheRead,
cacheWrite }`. Stamping that one id onto each log line lets the two files
join directly: no `@opentelemetry/*` dependency tree, no `.pi/traces.jsonl`
cluttering user repos, and no second copy of usage data to keep in sync. The
join reports what the router actually did to the prompt cache — hit ratio
`cacheRead / (input + cacheRead + cacheWrite)` across routed sessions — plus
mid-turn human bail-outs on those sessions; sessions without a matching log
line are simply not reported.

**Stateless identical-error escalation.** `repeatedFailedToolCall(messages,
minRepeats)` scans the messages after the last user message. Assistant
`toolCall` blocks are indexed by `block.id` with a signature of
`name:stableStringify(arguments)` (object keys sorted, so `{a:1,b:2}` matches
`{b:2,a:1}`), then each `toolResult` after the last user message is matched
back to its call via `toolResult.toolCallId`. Each signature keeps a
**consecutive** error count: an `isError` result increments it, a non-error
result deletes it. Two properties fall out of matching by `toolCallId`:

- *Parallel calls cannot interfere.* `pi-learner`'s `CircuitBreaker` tracked a
  single scalar, so one parallel call's success wiped another's failure count;
  per-id correlation keeps `call_1`'s failures separate from `call_2`'s
  success in the same assistant turn.
- *No state, no clock.* The counts are recomputed from `messages` on every
  request — like the answer count — so the rule survives restarts and
  compaction and cannot drift.

When any signature reaches `loopGate.identicalErrorLimit` and the sticky model
is escalatable (not strong / auditor / frontier), the turn escalates to the
strong model in **0 ms** — before the `loop_check` classifier call is even
attempted — and logs `event: "identical_error_escalation"`. The model already
retried the exact same call with the exact same arguments and got the exact
same error; another classifier round-trip would buy nothing.

`scripts/router-insights.py` renders all of the above as four sections —
Routing & Short-Circuits, Stickiness & Topic Pivots, Loop Gate & Escalations,
and Direct Classifier + Session Join — via `--log`, `--sessions`, `--json` and
`--self-check`; see the README for the full flag list. Malformed lines and
missing files are skipped, never fatal, and the report always exits 0.

## Risk gating

`extensions/risk-gate.ts` is a second, independent extension. It registers a
`tool_call` hook, which Pi fires before a tool executes; a handler that returns
`{ block: true, reason }` stops the call, and anything else lets it run. The
gate asks the same local classifier one extra question — `risk` with
`low`/`medium`/`high` criteria over `JSON.stringify({ tool, args })` — and
passes the answer through `decide()`:

| Condition | Outcome |
|---|---|
| tool on `riskGate.denyTools` | blocked, classifier not asked (deny wins over allow) |
| tool on `riskGate.allowTools` | allowed, classifier not asked |
| `P(high)` ≥ `blockAt` (0.7) | blocked, `risk: high` |
| `P(high)` ≥ `confirmAt` (0.4) | `ctx.ui.confirm`; declined → blocked, `user declined` |
| `P(high)` < `confirmAt` | allowed |
| classifier unavailable | `riskGate.onClassifierDown` (default `allow`) |

The gate fails open by design. Its hook sits on the critical path of every tool
call in every turn, so an outage, a malformed answer, a timeout, or a bug in the
gate itself has to degrade the turn to unmetered rather than broken: the
classifier call is a single POST bounded by `AbortSignal.timeout(2000)` with no
retries (a cold 9B load can exceed 2 s, and a gate check that waits 25 s is
worse than no gate), and the registered hook catches every throw and returns
allow. `loadRiskConfig()` returns null — registering no handler, so Pi runs
unchanged — for a missing `riskGate` block, `enabled: false`, or an unusable
threshold order (`confirmAt > blockAt` warns once and disables), the same
convention as the router's `frontier` block. Logging is fire-and-forget for the
same reason.

The gate is a sibling of the router, not a part of it. Both extensions read
`~/.pi/agent/auto-router.json` and both POST to `classifier.url`, but neither
calls the other or shares a verdict: the router classifies a model request, and
that verdict cannot answer "is this particular `bash` command destructive". A
turn that starts with a new message and then makes a tool call therefore
produces up to two classifier POSTs, each with its own budget — so a slow
classifier costs confirm-prompt latency, not routing latency. Gate decisions are
appended to the router's `logFile` as their own lines, `{ ts, gate, decision,
pHigh }` plus `reason` when there is one, so a single file tells the story of a
turn end to end. `bench/test-riskGate.mjs` pins the config gating, the
deny-wins-over-allow rule, the three decisions, both outage fallbacks, and the
log shape.

When to prefer something else: a deterministic shell rule — a `denyTools`
list, a command allowlist, a sandbox policy — answers in <1 ms, cannot be
prompt-injected, and never waits for the 9B to warm up; subagent role pinning
(`settings.example.json`) already isolates privileged work behind fixed models
with their own contexts (212 subagent runs on this machine, none through the
router). LLM tool-call gating earns its confirm-prompt latency only for tool
arguments no rule can enumerate — prefer rules and pinning first.

## Verification methodology (applied on the reference machine, 2026-12-11)

1. **Unit**: `node bench/test-isSteering.mjs` — 7/7 message shapes green.
2. **Typecheck**: `tsc --strict --noEmit` against the pi types — clean (a
   reviewed-by-four-models pass found a state/thinkingLevel parameter mix-up that
   was a literal type error; the typecheck is part of every change since).
3. **Dispatch integration**: `pi -p --no-session --mode json`, reading the
   dispatched model from the assistant `message_start` event:
   trivial prompt at `:low` → workhorse; race-condition refactor prompt at
   `:low` → strong (only the classifier could route up); web-research prompt at
   `:low` → researcher; trivial prompt at `:high` → strong (escalation overrides
   a `standard` classification).
4. **Sticky path**: a turn containing one successful tool call produced two
   assistant requests on the same backend, state intact.
5. **Fallback**: classifier server stopped — complex prompt at `:low` routed to
   the workhorse via the level map with `source: "fallback"` logged, no
   user-visible error; server restarted — the same prompt routed to strong
   again through the classifier.
6. **Log**: every decision appends one JSONL line (`source`, routed model, the
   three probabilities, prompt length — metadata only, never prompt text).

### Reproduce this record

```bash
npm run typecheck                       # tsc --strict clean
node bench/test-isSteering.mjs          # unit tests, 7/7 message shapes
python3 scripts/check-doc-sync.py       # embedded block matches the file
pi -p --no-session --mode json --model '<provider>/auto:low' 'Reply with exactly: ok'
```

The dispatch, sticky-turn, and stopped-server fallback runs read the
`message_start` events and the decision log exactly as described above; they
are reproducible on any machine with the config in place.

### Auditor-tier verification (added after review round 3)

Dispatch-verified on the reference machine: audit-style prompt (evaluate which
incident claims the evidence supports) routed to the auditor model with
pJudgment 0.998; escalated audit prompts route to the strong model. A classifier
200-body missing the judgment answer terminates after one retry and routes on
the two remaining answers — guarded by `bench/test-classifyTurn.mjs`, which
also pins the level-map fallback and the catalog-degrade chain.

### Frontier-tier verification (added after the frontier review rounds)

The unit suites grew to 76 asserts (69 routing in `bench/test-classifyTurn.mjs`,
7 steering in `bench/test-isSteering.mjs`) covering the no-op-skip cascade,
the frontier threshold boundaries (49/50 with defaults, the rung below the
strong rung, `afterRequests: 0` disabling it), the budget gate (cap reached and
noted once per turn, malformed lines, missing log, a log path that cannot be
read, manual `max` still ungated past the cap), session struggle memory
(override on full `provider/model-id` history, no override, auditor turns
skipped, the no-op when `strong` is the struggled model, promotion with no
frontier block configured, never the frontier), the frontier config block
(absent, null, empty, malformed model — the router registers in every case),
manual `max` with and without a frontier block, the frontier-last degrade
chain, and the rule that no classifier verdict selects the frontier.
`npm run typecheck` stays clean under `--strict`.

Both operator scripts ship self-checks instead of a test framework, per repo
convention: `python3 scripts/frontier-spend.py --self-check` (current-month
count, other-month ignore, malformed skip) and
`python3 scripts/session-audit.py --self-check` (turn and answer counts,
bail-out detection, struggle sessions, subagent run lengths, all from synthetic
sessions in a temp dir). Both were run against this machine's real decision log
and session history: the audit reports 348 sessions, 2063 turns and 124
subagent runs today, against the calibration run's 2058 turns and 118 runs — the
difference is history since — and no subagent run uses the routed virtual model,
so the review seats stay pinned.

Docs are gated too: `npm run check:doc` byte-matches the embedded extension
block, and the leak scan over the tree returns nothing.

### Classifier-suite & telemetry verification (2026-12-14)

The local-classifier suite and evaluable telemetry are held to the same gates:
`npm test` runs all eight `bench/test-*.mjs` suites (steering, classifyTurn,
predictedLongModel, decide, riskGate, classifierProvider, codemodeTriage,
reviewGate) at 483 assertions plus the three Python `--self-check` gates
(`frontier-spend.py`, `session-audit.py`, `router-insights.py`), all green;
`npm run typecheck` is `--strict` clean against the Pi 1.10.0 types
(`scripts/check-types.mjs`, whose release-picker uses numeric semver sorting to
prefer 1.10.0 over 1.9.x); and `npm run check:doc` byte-matches the embedded
router block. Every new piece carries tests: `extensions/classifier-provider.ts`
(registering the configured `/v1/systemone` server as a first-class Pi
`classifier` provider, `classifier.provider` default `"jev"`),
`scripts/codemode-triage.mjs` (prow / review-comment / passage batch triage and
shared `/v1/systemone` client), `scripts/review-gate.mjs` (the review-loop gate
and position-debiased pairwise judge), and `scripts/router-insights.py`
(decision-log + Pi session join).

## Classifier benchmark (reference run)

`bench/bench-router.py` runs the exact questions the router asks, through the
exact HTTP call, across ten varied prompts covering trivial/standard/complex/
research work and three repetitions per model. Reference results
(Apple M4 Pro, 48 GB, oMLX, 2026-12-11) are committed in
`bench/reference-results-2026-12-11-m4pro.json`:

| Model | mean | median | notes |
|---|---|---|---|
| `OpenJev-1.1-MLX` (27B, 8-bit) | 1891 ms | 1790 ms | |
| `OpenJev-Flash-9B-MLX-4bit` | 831 ms | 527 ms | max 8944 ms = cold load |

- routing decisions (threshold 0.5): **0 disagreements on 10/10 prompts**
- mean \|ΔP(complex)\| 0.069, mean \|ΔP(research)\| 0.057
- both models perfectly stable rep-to-rep

Decision: the 4-bit 9B is the default (`classifier.model`) — identical routing at
~⅓ the median latency and ~⅙ the RAM. The 27B answers are only more confident on borderline
prompts (p 0.93 vs 0.80 against a 0.5 threshold), which does not change decisions.
Re-run the benchmark whenever a new openjev release lands, or if the decision log
shows borderline (0.4–0.6) probabilities piling up.

## Full file

```typescript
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
 *                                        strong model for the rest of the turn;
 *                                        past frontier.afterRequests -> the frontier,
 *                                        while its monthly budget lasts)
 *   steering mid-turn                 -> reuse the turn's stored decision
 *   new user message                  -> a local Jev-style decision model (openjev)
 *                                          rates the work:
 *                                            web research + standard     -> researcher
 *                                            judgment/audit (when models.auditor
 *                                            is set) + not complex        -> auditor
 *                                            `complex` or level `high`     -> strong
 *                                            `standard` otherwise        -> workhorse
 *                                          (level `max` with a configured frontier
 *                                           skips the classifier and goes frontier;
 *                                           `max`/`xhigh` without guardrail tags
 *                                           skip it too — the outcome is fixed.
 *                                           `high` still classifies: it only sets
 *                                           the default branch, so research/audit
 *                                           and `complex` win as usual)
 *   follow-up on the same task         -> stickySession keeps the previous
 *                                        turn's model while the topic holds
 *   classifier unavailable            -> falls back to the thinking-level map
 *
 * The classifier speaks the TypeSafe System One protocol (`/v1/systemone`),
 * served by any Jev-like server — oMLX on macOS, llama.cpp >= 0.6.0 or vLLM
 * on Linux, or a remote gateway (see README). The router always posts
 * directly to classifier.url so partial optional answers (judgment, pivot,
 * tags) degrade without failing the call; extensions/classifier-provider.ts
 * separately registers the same endpoint as a provider for models.classify()
 * (codemode and other extensions). Everything machine-specific lives in
 * ~/.pi/agent/auto-router.json — never in this repo. Without a config file
 * the extension registers nothing and Pi runs unchanged.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { readFileSync as readSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import * as os from "node:os";
import type { ClassifierQuestion, Message } from "@earendil-works/pi-ai";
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
	classifier: { provider: string; url: string; model: string; key: string; timeoutMs: number; retries: number };
	/** Route up when P(option) is at least this. */
	threshold: number;
	/** Promote a fresh workhorse verdict to the strong model when its pComplex
	 * is at least this — borderline complexity predicts a long turn. 0 disables;
	 * clamped to `threshold` so the band stays inside workhorse territory. */
	promoteLongAt: number;
	/** Promote a long-running turn to the strong model after this many model
	 * answers since the last user message. 0 disables. */
	escalateAfterRequests: number;
	logFile: string;
	contextWindow: number;
	maxTokens: number;
	/** Optional paid frontier tier: reachable only by struggle or deliberate
	 * max selection, capped at a monthly request count. */
	frontier?: {
		model: string;
		/** Promote to the frontier after this many answers in one turn (marathon backstop). 0 disables. */
		afterRequests: number;
		budgetUsd: number;
		assumedCostPerRequestUsd: number;
	};
	/** Optional multi-label guardrail tags: binary questions answered in the
	 * same classifier pass and logged per fresh turn. Absent = today's behavior. */
	tags?: { enabled: boolean; list: string[] };
	/** Optional mid-turn loop gate: a classifier check for looping turns that
	 * escalates to the strong model. Absent = today's behavior. */
	loopGate?: {
		enabled: boolean;
		/** Minimum model answers in this turn before checking for looping. */
		afterRequests: number;
		/** Minimum failed tool results in this turn for an early check. */
		afterErrors: number;
		/** Escalate to strong when P(looping) is at least this. */
		threshold: number;
		/** Minimum additional answers before re-checking after a verdict. */
		cooldownRequests: number;
		/** Consecutive identical failed calls to one tool (same name and
		 * arguments) that escalate immediately, with no classifier call.
		 * Integer >= 0; 0 disables. */
		identicalErrorLimit: number;
	};
	/** Optional session stickiness: keep the previous turn's model for
	 * follow-up prompts on the same task. Absent = today's behavior. */
	stickySession?: {
		enabled: boolean;
		/** Re-route only when P(new_topic) is at least this. */
		pivotThreshold: number;
	};
}

/** One binary guardrail question per tag; names are the config key and the
 * classifier question key. */
const TAG_QUESTIONS: Record<string, { type: "choice"; instructions: string; criteria: { no: string; yes: string } }> = {
	touches_auth: {
		type: "choice",
		instructions: "Does the work in `prompt` change authentication, authorization, or session handling?",
		criteria: { no: "No login, token, permission, or session code is involved", yes: "Login, tokens, permissions, or session handling change" },
	},
	touches_database: {
		type: "choice",
		instructions: "Does the work in `prompt` change database schema, migrations, or query logic?",
		criteria: { no: "No database code is involved", yes: "Schema, migrations, or query logic change" },
	},
	touches_deploy: {
		type: "choice",
		instructions: "Does the work in `prompt` change deployment, CI/CD, or infrastructure configuration?",
		criteria: { no: "No deployment or infra code is involved", yes: "Deploy scripts, CI/CD, or infra config change" },
	},
	security_sensitive: {
		type: "choice",
		instructions: "Does the work in `prompt` touch anything security-sensitive (secrets, crypto, permissions, untrusted input)?",
		criteria: { no: "Nothing security-sensitive is touched", yes: "Secrets, crypto, permission checks, or untrusted input handling are touched" },
	},
	docs_only: {
		type: "choice",
		instructions: "Is the work in `prompt` documentation-only?",
		criteria: { no: "Code, config, or behavior changes", yes: "Only documentation or comments change" },
	},
};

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
	// The frontier tier is present only as a non-null object naming a
	// "provider/model-id" model. Any other shape (null, {}, a bare string) means
	// "no frontier tier": warn once and register, so a malformed optional block
	// can never take the whole router offline.
	const frontierValue = parsedObject.frontier;
	const frontierObject = (typeof frontierValue === "object" && frontierValue !== null ? frontierValue : {}) as Record<string, unknown>;
	const frontierModel = typeof frontierObject.model === "string" ? frontierObject.model : "";
	const hasFrontier = frontierValue !== null && typeof frontierValue === "object" && frontierModel.includes("/");
	if (frontierValue !== undefined && !hasFrontier) {
		const shape =
			frontierValue === null ? "null"
				: Array.isArray(frontierValue) ? "an array"
					: typeof frontierValue === "object" ? 'an object without a "provider/model-id" model'
						: `a ${typeof frontierValue}`;
		console.warn(`pi-auto-router: frontier in ${CONFIG_PATH} must be an object with a "model": "provider/model-id" string (got ${shape}) — ignoring the frontier tier.`);
	}
	// Multi-label guardrail tags: present only as an object with enabled === true
	// and a list of known tag names. Unknown names warn once and are dropped; an
	// empty list after filtering disables tags entirely (absent = today's behavior).
	const tagsValue = parsedObject.tags;
	const tagsObject = (typeof tagsValue === "object" && tagsValue !== null ? tagsValue : {}) as Record<string, unknown>;
	const rawTagList = Array.isArray(tagsObject.list) ? tagsObject.list : [];
	const tagList = rawTagList.filter((name): name is string => typeof name === "string" && name in TAG_QUESTIONS);
	const droppedTags = rawTagList.filter((name) => !(typeof name === "string" && name in TAG_QUESTIONS));
	if (droppedTags.length > 0) {
		console.warn(`pi-auto-router: unknown tags in ${CONFIG_PATH} were dropped: ${droppedTags.map(String).join(", ")} (known: ${Object.keys(TAG_QUESTIONS).join(", ")}) — the remaining tags are used.`);
	}
	const tags =
		tagsValue !== null && typeof tagsValue === "object" && tagsObject.enabled === true && tagList.length > 0
			? { enabled: true, list: tagList }
			: undefined;
	if (tagsValue !== undefined && !tags && !((tagsObject as Record<string, unknown>).enabled === false)) {
		console.warn(`pi-auto-router: tags in ${CONFIG_PATH} needs "enabled": true and a non-empty "list" of known tags — ignoring guardrail tags.`);
	}
	const numberOr = (value: unknown, fallback: number, min: number, max: number): number =>
		typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
	// Mid-turn loop gate and session stickiness follow the tags pattern: an
	// optional block that is present only when enabled === true; any other
	// shape warns once and means "today's behavior".
	const loopGateValue = parsedObject.loopGate;
	const loopGateObject = (typeof loopGateValue === "object" && loopGateValue !== null ? loopGateValue : {}) as Record<string, unknown>;
	const loopGate =
		loopGateValue !== null && typeof loopGateValue === "object" && loopGateObject.enabled === true
			? {
				enabled: true as const,
				afterRequests: numberOr(loopGateObject.afterRequests, 12, 0, 100),
				afterErrors: numberOr(loopGateObject.afterErrors, 2, 0, 100),
				threshold: numberOr(loopGateObject.threshold, 0.7, 0, 1),
				cooldownRequests: numberOr(loopGateObject.cooldownRequests, 6, 0, 100),
				identicalErrorLimit: Math.floor(numberOr(loopGateObject.identicalErrorLimit, 2, 0, 100)),
			}
			: undefined;
	if (loopGateValue !== undefined && !loopGate && loopGateObject.enabled !== false) {
		console.warn(`pi-auto-router: loopGate in ${CONFIG_PATH} needs "enabled": true — ignoring the loop gate.`);
	}
	const stickyValue = parsedObject.stickySession;
	const stickyObject = (typeof stickyValue === "object" && stickyValue !== null ? stickyValue : {}) as Record<string, unknown>;
	const stickySession =
		stickyValue !== null && typeof stickyValue === "object" && stickyObject.enabled === true
			? { enabled: true as const, pivotThreshold: numberOr(stickyObject.pivotThreshold, 0.6, 0, 1) }
			: undefined;
	if (stickyValue !== undefined && !stickySession && stickyObject.enabled !== false) {
		console.warn(`pi-auto-router: stickySession in ${CONFIG_PATH} needs "enabled": true — ignoring session stickiness.`);
	}
	if (!provider || !workhorse || !strong) {
		console.warn(`pi-auto-router: ${CONFIG_PATH} needs non-empty provider, models.workhorse and models.strong — the virtual model is not registered.`);
		return null;
	}
	// Defaults calibrated 2026-12-11: 50 requests keeps the auto-rung to a
	// marathon backstop (only 3.3% of historical turns reach it); $300/month at
	// an assumed $2/request allows 150 frontier requests.
	const frontier = hasFrontier
		? {
			model: frontierModel,
			afterRequests: numberOr(frontierObject.afterRequests, 50, 0, 1_000),
			budgetUsd: numberOr(frontierObject.budgetUsd, 300, 1, 10_000),
			assumedCostPerRequestUsd: numberOr(frontierObject.assumedCostPerRequestUsd, 2, 0.01, 100),
		}
		: undefined;
	const threshold = numberOr(parsedObject.threshold, 0.5, 0, 1);
	return {
		provider,
		models: { workhorse, strong, researcher, ...(auditor ? { auditor } : {}) },
		classifier: {
			provider: typeof classifier.provider === "string" && classifier.provider ? classifier.provider : "jev",
			url: typeof classifier.url === "string" ? classifier.url : "http://127.0.0.1:8000/v1/systemone",
			model: typeof classifier.model === "string" ? classifier.model : "OpenJev-Flash-9B-MLX-4bit",
			key: typeof classifier.key === "string" ? classifier.key : "",
			timeoutMs: Math.max(1_000, numberOr(classifier.timeoutMs, 30_000, 1_000, 600_000)),
			retries: Math.floor(numberOr(classifier.retries, 1, 0, 5)),
		},
		threshold,
		promoteLongAt: Math.min(numberOr(parsedObject.promoteLongAt, 0, 0, 1), threshold),
		escalateAfterRequests: numberOr(parsedObject.escalateAfterRequests, 10, 0, 100),
		logFile: typeof parsedObject.logFile === "string" ? expandHome(parsedObject.logFile) : os.homedir() + "/.pi/agent/auto-router.jsonl",
		contextWindow: Math.max(1, numberOr(parsedObject.contextWindow, 1_000_000, 1, 100_000_000)),
		maxTokens: Math.max(1, numberOr(parsedObject.maxTokens, 65_536, 1, 10_000_000)),
		...(frontier ? { frontier } : {}),
		...(tags ? { tags } : {}),
		...(loopGate ? { loopGate } : {}),
		...(stickySession ? { stickySession } : {}),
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
	/** Set once the frontier rung was blocked by the monthly cap, so a capped
	 * marathon logs its note on the first blocked attempt only. */
	frontierCapNoted?: boolean;
	/** Multi-label guardrail tags from this turn's classifier pass; present
	 * only when tags are enabled in the config. */
	tags?: Record<string, "yes" | "no" | "unknown">;
	/** Model answers at the last loopGate check, so a fresh verdict is not
	 * re-asked every request. */
	lastLoopCheckAt?: number;
}

/** Classifier answers for a new user message. pJudgment is present only when
 * an auditor tier is configured. */
interface Verdict {
	pComplex: number;
	pResearch: number;
	pJudgment?: number;
	/** P(new_topic) from the stickySession pivot question; present only when a
	 * previous turn's model exists and stickySession is enabled. */
	pPivot?: number;
	/** Multi-label guardrail tags from the same pass; present only when tags
	 * are enabled. A dropped answer is "unknown" — never a retry. */
	tags?: Record<string, "yes" | "no" | "unknown">;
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

/** Index of the last user message, or -1 when there is none. */
function lastUserIndex(messages: readonly Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "user") return i;
	}
	return -1;
}

/** Model answers since the last user message — one per request this turn. A
 * long-running turn on a small model is the struggle signal for escalation. */
function answersThisTurn(messages: readonly Message[]): number {
	let count = 0;
	for (let i = lastUserIndex(messages) + 1; i < messages.length; i++) {
		if (messages[i].role === "assistant") count++;
	}
	return count;
}

/** Text of the second-most-recent user message — the previous turn's prompt,
 * for the stickySession topic-pivot question. */
function previousUserText(messages: readonly Message[]): string {
	const content = messages.filter((message) => message.role === "user").at(-2)?.content ?? "";
	const text = typeof content === "string" ? content : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
	return text.slice(0, 4_000);
}

/** Failed tool results since the last user message — the early loop signal. */
function toolErrorsThisTurn(messages: readonly Message[]): number {
	let count = 0;
	for (let i = lastUserIndex(messages) + 1; i < messages.length; i++) {
		const message = messages[i];
		if (message.role === "toolResult" && message.isError === true) count++;
	}
	return count;
}

/** The current Pi session id, so decision-log lines join to the native
 * session records in ~/.pi/agent/sessions/*. Omitted when absent so mock
 * context objects in tests keep working unchanged. */
function sessionId(ctx: ExtensionContext): string | undefined {
	const sid = ctx?.sessionManager?.getSessionId?.();
	return typeof sid === "string" && sid ? sid : undefined;
}

/** Canonical JSON with recursively sorted object keys, so {a:1,b:2} and
 * {b:2,a:1} produce one signature. */
function stableStringify(value: unknown): string {
	if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
	if (value !== null && typeof value === "object") {
		return "{" + Object.keys(value as Record<string, unknown>).sort()
			.map((key) => JSON.stringify(key) + ":" + stableStringify((value as Record<string, unknown>)[key]))
			.join(",") + "}";
	}
	return JSON.stringify(value) ?? "null";
}

/** Consecutive identical failed calls to one tool since the last user message
 * — same toolName and the same (key-order-insensitive) arguments, joined via
 * toolCall.id -> toolResult.toolCallId so parallel calls in one turn are
 * tracked per-signature instead of overwriting a scalar. A non-error result
 * for a signature resets its count. Null below minRepeats (0 disables). */
function repeatedFailedToolCall(messages: readonly Message[], minRepeats: number): { toolName: string; count: number } | null {
	if (minRepeats <= 0) return null;
	const calls = new Map<string, { name: string; sig: string }>();
	const counts = new Map<string, { name: string; count: number }>();
	let batchCounted = new Set<string>();
	for (let i = lastUserIndex(messages) + 1; i < messages.length; i++) {
		const message = messages[i];
		if (message.role === "assistant" && Array.isArray(message.content)) {
			batchCounted = new Set();
			for (const block of message.content) {
				if (block.type === "toolCall") calls.set(block.id, { name: block.name, sig: block.name + ":" + stableStringify(block.arguments) });
			}
		} else if (message.role === "toolResult") {
			const call = calls.get(message.toolCallId);
			if (!call) continue;
			if (batchCounted.has(call.sig)) continue;
			if (message.isError === true) {
				batchCounted.add(call.sig);
				const entry = counts.get(call.sig) ?? { name: call.name, count: 0 };
				entry.count++;
				if (entry.count >= minRepeats) return { toolName: entry.name, count: entry.count };
				counts.set(call.sig, entry);
			} else {
				counts.delete(call.sig);
			}
		}
	}
	return null;
}

/** A compact trace of the last few messages this turn, for the loop check. */
function recentTurnTrace(messages: readonly Message[]): string {
	const lines: string[] = [];
	for (const message of messages.slice(lastUserIndex(messages) + 1).slice(-6)) {
		if (message.role === "assistant") {
			const text = typeof message.content === "string"
				? message.content
				: message.content.flatMap((block) => (block.type === "text" ? [block.text] : block.type === "toolCall" ? [block.name] : [])).join(" ");
			lines.push(`assistant: ${text.slice(0, 200)}`);
		} else if (message.role === "toolResult") {
			// Test fixtures carry plain strings; real results carry text blocks.
			const content = message.content as string | { type: string; text?: string }[];
			const text = (typeof content === "string" ? content : content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join(" ")).slice(0, 200);
			lines.push(`toolResult ${message.toolName}${message.isError ? " (error)" : ""}: ${text}`);
		}
	}
	return lines.join("\n").slice(0, 2_000);
}

/** Append one decision line. Fire-and-forget: logging must never fail a turn. */
function log(entry: Record<string, unknown>): void {
	const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
	mkdir(dirname(CONFIG!.logFile), { recursive: true })
		.then(() => appendFile(CONFIG!.logFile, line))
		.catch(() => {});
}

/** A usable probability: a finite number in [0, 1]. Anything else counts as a missing
 * answer (the same guard extensions/risk-gate.ts got) so a wrong-typed body
 * drives the existing retry/fallback paths instead of flowing a string into
 * the tier decision. */
const isProb = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

/** Map one classifier response body to tag values. A missing or wrong-typed
 * answer is "unknown" — never a retry, never a failed turn. */
function readTags(
	answers: { [tag: string]: unknown } | undefined,
	list: readonly string[],
	threshold: number,
): Record<string, "yes" | "no" | "unknown"> {
	const tags: Record<string, "yes" | "no" | "unknown"> = {};
	for (const tag of list) {
		const p = (answers?.[tag] as { probabilities?: { yes?: unknown } } | undefined)?.probabilities?.yes;
		tags[tag] = isProb(p) ? (p >= threshold ? "yes" : "no") : "unknown";
	}
	return tags;
}

/** One System One POST to the configured classifier endpoint. */
async function postClassifier(
	state: Record<string, string>,
	questions: Record<string, unknown>,
	instructions: string,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<Response> {
	const cfg = CONFIG!.classifier;
	const timeout = AbortSignal.timeout(timeoutMs);
	return fetch(cfg.url, {
		method: "POST",
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		headers: {
			"Content-Type": "application/json",
			...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}),
		},
		body: JSON.stringify({ model: cfg.model, state, instructions, questions }),
	});
}

/** The question set for a fresh turn: the two routing questions, judgment
 * when an auditor exists, tags when enabled, and the stickySession pivot
 * question for a follow-up with a previous model to keep. */
function freshQuestions(withPivot: boolean): Record<string, ClassifierQuestion> {
	return {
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
		...(CONFIG!.tags
			? Object.fromEntries(CONFIG!.tags.list.map((tag) => [tag, TAG_QUESTIONS[tag]]))
			: {}),
		...(withPivot
			? {
				pivot: {
					type: "choice",
					instructions: "Is the work in `prompt` a continuation of `previous_prompt` or a new task?",
					criteria: {
						same_task: "Follow-up, refinement, next step, or question on the current task",
						new_topic: "Unrelated task, major architectural pivot, or brand-new problem",
					},
				},
			}
			: {}),
	};
}

/** Extract the routing probabilities and tag values from one System One
 * answers object — shared by the registry and fetch paths. */
function readAnswers(answers: unknown): {
	pComplex: unknown;
	pResearch: unknown;
	pJudgment: unknown;
	pPivot: unknown;
	tags?: Record<string, "yes" | "no" | "unknown">;
} {
	const parsed = (answers ?? {}) as {
		complexity?: { probabilities?: { complex?: unknown } };
		research?: { probabilities?: { web_research?: unknown } };
		judgment?: { probabilities?: { judgment?: unknown } };
		pivot?: { probabilities?: { new_topic?: unknown } };
	} & { [tag: string]: unknown };
	return {
		pComplex: parsed.complexity?.probabilities?.complex,
		pResearch: parsed.research?.probabilities?.web_research,
		pJudgment: parsed.judgment?.probabilities?.judgment,
		pPivot: parsed.pivot?.probabilities?.new_topic,
		...(CONFIG!.tags ? { tags: readTags(parsed, CONFIG!.tags.list, CONFIG!.threshold) } : {}),
	};
}

/** Classify the new user message. Null verdict when unavailable, plus the
 * latency of the attempt (null when the prompt was empty and nothing ran) and
 * whether the stickySession pivot question rode this pass — the fresh-turn
 * log line is the calibration record. Always posts directly to
 * classifier.url, never through models.classify(): partial optional answers
 * (judgment/pivot/tags) must degrade without failing the call, and router
 * turns must not be double-counted as classifier-provider.ts's
 * `event: "classify"` lines. */
async function classifyTurn(request: RouterRequest): Promise<{ verdict: Verdict | null; latencyMs: number | null; pivotAsked: boolean }> {
	const prompt = lastUserText(request.messages).slice(0, 16_000);
	if (!prompt) return { verdict: null, latencyMs: null, pivotAsked: false };
	const t0 = performance.now();
	const { verdict, pivotAsked } = await classifyTurnVerdict(request, prompt);
	return { verdict, pivotAsked, latencyMs: Math.round(performance.now() - t0) };
}

async function classifyTurnVerdict(request: RouterRequest, prompt: string): Promise<{ verdict: Verdict | null; pivotAsked: boolean }> {
	// stickySession: a follow-up prompt with a previous model to keep gets the
	// pivot question answered in the same pass — no extra call. Escalated
	// levels never ask the pivot: `max`/`xhigh` short-circuit, and `high` must
	// not be pinned to the previous turn's model.
	const prevText =
		CONFIG!.stickySession?.enabled === true &&
		request.state?.model !== undefined &&
		!["high", "max", "xhigh"].includes(request.thinkingLevel)
			? previousUserText(request.messages)
			: "";
	const pivotAsked = prevText !== "";
	const state: Record<string, string> = prevText ? { previous_prompt: prevText, prompt } : { prompt };
	const questions = freshQuestions(pivotAsked);
	for (let attempt = 0; ; attempt++) {
		try {
			const response = await postClassifier(state, questions, "You judge software engineering work requests.", request.signal, CONFIG!.classifier.timeoutMs);
			// Retry only transient failures; a 400/401/404 will not heal in 2 s.
			if (!response.ok && response.status !== 429 && response.status < 500) { await response.body?.cancel()?.catch(() => {}); return { verdict: null, pivotAsked }; }
			if (!response.ok) { await response.body?.cancel()?.catch(() => {}); }
			if (response.ok) {
				const body = (await response.json()) as { answers?: unknown };
				const { pComplex, pResearch, pJudgment, pPivot, ...tagValues } = readAnswers(body.answers);
				// A judgment answer is required only when an auditor tier exists. A
				// 200 that omits it gets one bounded retry (malformed body); if the
				// server consistently drops the question, use the two answers we
				// have rather than losing the whole classifier (review round 3 —
				// a bare `continue` here used to bypass the retry bound and hang).
				if (isProb(pComplex) && isProb(pResearch)) {
					if (isProb(pJudgment) || !CONFIG!.models.auditor) {
						return { verdict: { pComplex, pResearch, ...(isProb(pJudgment) ? { pJudgment } : {}), ...(isProb(pPivot) ? { pPivot } : {}), ...tagValues }, pivotAsked };
					}
					if (attempt >= CONFIG!.classifier.retries) {
						console.warn("pi-auto-router: classifier dropped the judgment answer; routing without judgment.");
						return { verdict: { pComplex, pResearch, ...(isProb(pPivot) ? { pPivot } : {}), ...tagValues }, pivotAsked };
					}
				}
			}
		} catch {
			return { verdict: null, pivotAsked }; // abort or timeout: do not hammer a stuck server
		}
		if (attempt >= CONFIG!.classifier.retries) return { verdict: null, pivotAsked };
		await new Promise((resolve) => setTimeout(resolve, 2_000));
	}
}

/** One loopGate check: is this turn progressing or looping? Null when the
 * classifier cannot say, plus the latency for the loop_check log line.
 * Single attempt with a 5 s cap, no retry — never stall a continuation loop
 * when the classifier is down. */
async function classifyLoop(trace: string, signal: AbortSignal | undefined, ctx: ExtensionContext): Promise<{ pLooping: number | null; latencyMs: number }> {
	const t0 = performance.now();
	const pLooping = await classifyLoopVerdict(trace, signal, ctx);
	return { pLooping, latencyMs: Math.round(performance.now() - t0) };
}

async function classifyLoopVerdict(trace: string, signal: AbortSignal | undefined, _ctx: ExtensionContext): Promise<number | null> {
	if (!trace) return null;
	const questions: Record<string, ClassifierQuestion> = {
		progress: {
			type: "choice",
			instructions: "Does the recent turn trace in `trace` show forward progress or a loop?",
			criteria: {
				progressing: "Reading new files, making forward progress, or fixing distinct issues",
				looping: "Repeating failed commands or edits, oscillating, or stuck on the same error",
			},
		},
	};
	try {
		// Always use the direct path with a 5 s cap so a down classifier cannot
		// stall a continuation loop (the fresh-turn path uses the 30 s timeout
		// with retries). Single attempt, never retried.
		const response = await postClassifier({ trace }, questions, "You judge agent turn progress.", signal, Math.min(CONFIG!.classifier.timeoutMs, 5_000));
		if (!response.ok) return null;
		const body = (await response.json()) as { answers?: { progress?: { probabilities?: { progressing?: unknown; looping?: unknown } } } };
		const probabilities = body.answers?.progress?.probabilities;
		return isProb(probabilities?.looping) ? probabilities.looping : null;
	} catch {
		return null;
	}
}

function findModel(fullId: string): { provider: string; id: string } {
	const slash = fullId.indexOf("/");
	if (slash < 0) throw new Error(`pi-auto-router: model "${fullId}" must be "provider/model-id"`);
	return { provider: fullId.slice(0, slash), id: fullId.slice(slash + 1) };
}

/** Fresh-turn promotion: predict long turns at classification time. A fresh
 * workhorse verdict whose pComplex is at least `promoteLongAt` (clamped to the
 * complex threshold at load, so the band [promoteLongAt, threshold) never
 * reaches verdicts already routed up) is borderline-complex — the shape of
 * work that drags past escalateAfterRequests. Start it on the strong model
 * instead of paying the mid-turn escalation switch later. Other tiers and
 * workhorse === strong configs are untouched: same-model hops are no-ops. */
function predictedLongModel(model: string, pComplex: number, promoteLongAt: number, workhorse: string, strong: string): string {
	if (promoteLongAt <= 0 || model !== workhorse || workhorse === strong) return model;
	return pComplex >= promoteLongAt ? strong : model;
}

/** Completed prior turns that ran long on one model. Each user correction
 * resets the per-turn counter, so repeats are a session-level struggle signal.
 * Reads only the conversation (no state, log or clock); the trailing new prompt
 * is never counted because a turn closes at the next user message. Auditor turns
 * are skipped: judgment work legitimately runs long, so two long audit turns must
 * not shadow a workhorse/researcher that also struggled. */
function struggleRepeats(messages: readonly Message[], threshold: number): { model: string; count: number } | null {
	if (threshold < 1) return null; // follows escalateAfterRequests=0 (disabled)
	const completed = new Map<string, number>();
	let turn = new Map<string, number>();
	for (const message of messages) {
		if (message.role === "user") {
			let longest: string | undefined;
			for (const [model, answers] of turn) {
				if (answers >= threshold && (longest === undefined || answers > turn.get(longest)!)) longest = model;
			}
			if (longest !== undefined) completed.set(longest, (completed.get(longest) ?? 0) + 1);
			turn = new Map();
		} else if (message.role === "assistant" && message.model && message.model !== CONFIG!.models.auditor) {
			turn.set(message.model, (turn.get(message.model) ?? 0) + 1);
		}
	}
	let found: { model: string; count: number } | null = null;
	for (const [model, count] of completed) {
		if (count >= 2 && (!found || count > found.count)) found = { model, count };
	}
	return found;
}

/** Frontier routes already logged this month. The decision log is the only
 * budget state: a missing or unreadable log counts as no spend, malformed
 * lines are skipped, and counting never throws into the turn. */
function frontierRequestsThisMonth(logFile: string, frontierModel: string): number {
	const month = new Date().toISOString().slice(0, 7);
	let count = 0;
	try {
		for (const line of readSync(logFile, "utf8").split("\n")) {
			try {
				const entry = JSON.parse(line) as { ts?: unknown; routed?: unknown };
				if (typeof entry.ts === "string" && entry.ts.startsWith(month) && entry.routed === frontierModel) count++;
			} catch {
				// truncated or hand-edited line: skip it
			}
		}
	} catch {
		return 0;
	}
	return count;
}

/** The model a long turn should switch to, or null to stay sticky.
 * Rungs are evaluated frontier-first, each on its own threshold, and a rung
 * whose target is already the sticky model is skipped — post-2026-12-18
 * configs set workhorse == strong, so a long GLM turn must not no-op-hop.
 * The frontier rung also needs budget left this month (rule 3); when the cap
 * blocks it, `capped` lets the caller record the note once per turn. */
function escalationTarget(
	stickyFull: string,
	answers: number,
	reason: string,
	capNoted: boolean,
	sid?: string,
): { target: string | null; capped: boolean } {
	if (stickyFull === CONFIG!.models.auditor) return { target: null, capped: false }; // long judge turns are normal
	let capped = false;
	const frontier = CONFIG!.frontier;
	if (frontier && frontier.afterRequests > 0 && stickyFull !== frontier.model && answers >= frontier.afterRequests) {
		const maxRequestsPerMonth = Math.floor(frontier.budgetUsd / frontier.assumedCostPerRequestUsd);
		if (frontierRequestsThisMonth(CONFIG!.logFile, frontier.model) < maxRequestsPerMonth) return { target: frontier.model, capped: false };
		capped = true;
		if (!capNoted) log({ ...(sid ? { sessionId: sid } : {}), reason, source: "state", note: "frontier budget cap reached" });
	}
	if (
		CONFIG!.escalateAfterRequests > 0 &&
		stickyFull !== CONFIG!.models.strong &&
		stickyFull !== frontier?.model &&
		answers >= CONFIG!.escalateAfterRequests
	) return { target: CONFIG!.models.strong, capped };
	return { target: null, capped };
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
			...(CONFIG!.frontier ? [CONFIG!.frontier.model] : []),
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
		const sid = sessionId(ctx);
		log({ ...(sid ? { sessionId: sid } : {}), reason: request.reason, source: "fallback", routed, note: `model ${fullId} not in catalog` });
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
			const sid = sessionId(ctx);
			if (request.reason === "direct") return routeTo(request, ctx, CONFIG.models.workhorse);
			const sticky = request.failed ?? request.previous;
			if (request.reason !== "user" && sticky) {
				// Turn-length escalation: a workhorse/researcher turn that keeps
				// going is struggling (loops, repeated re-edits, failing retries).
				// The next rung finishes it — one mid-turn cache miss beats an
				// endless turn. Past the switch, sticky keeps the turn there.
				const stickyFull = sticky.model.provider + "/" + sticky.model.id;
				const answers = answersThisTurn(request.messages);
				const { target, capped } = escalationTarget(stickyFull, answers, request.reason, request.state?.frontierCapNoted === true, sid);
				// Record the cap once per turn so a capped marathon does not re-log it
				// on every request; the fall-through itself is unchanged.
				const cappedState = capped && request.state && !request.state.frontierCapNoted ? { ...request.state, frontierCapNoted: true } : request.state;
				if (target) {
					const threshold = CONFIG.frontier && target === CONFIG.frontier.model ? CONFIG.frontier.afterRequests : CONFIG.escalateAfterRequests;
					log({
						...(sid ? { sessionId: sid } : {}),
						reason: request.reason,
						source: "state",
						routed: target,
						answers,
						toolErrors: toolErrorsThisTurn(request.messages),
						note: `turn hit ${answers} requests on ${stickyFull}; escalating to ${target} (threshold ${threshold})`,
					});
					// Carry the switch into state: a steering message after the flip
					// reuses state.model and must stay on the escalated model.
					const escalatedState = request.state ? { ...request.state, model: target, ...(capped ? { frontierCapNoted: true } : {}) } : request.state;
					return routeTo(request, ctx, target, escalatedState, sticky.thinkingLevel ?? request.thinkingLevel);
				}
				// loopGate: a turn that is not long enough for the deterministic rung
				// can still be stuck — repeated tool errors or an oscillating trace. One
				// bounded classifier check escalates it to the strong model; a missing
				// or "progressing" verdict fails open to the sticky model.
				const loopGate = CONFIG!.loopGate;
				const errors = toolErrorsThisTurn(request.messages);
				// Identical failed tool calls are a deterministic loop: the model already
				// retried the exact same call and got the exact same error, so escalate
				// now — 0 ms, no classifier call — before the bounded loop check.
				const identical =
					loopGate &&
					loopGate.identicalErrorLimit > 0 &&
					stickyFull !== CONFIG!.models.strong &&
					stickyFull !== CONFIG!.frontier?.model &&
					stickyFull !== CONFIG!.models.auditor
					? repeatedFailedToolCall(request.messages, loopGate.identicalErrorLimit)
					: null;
				if (identical) {
					const match = identical;
					log({
						...(sid ? { sessionId: sid } : {}),
						reason: request.reason,
						source: "state",
						routed: CONFIG!.models.strong,
						event: "identical_error_escalation",
						toolName: match.toolName,
						repeatCount: match.count,
						answers,
						toolErrors: errors,
						note: `${match.count} identical failed ${match.toolName} calls; escalating to ${CONFIG!.models.strong}`,
					});
					const identicalState: RouterState = request.state
						? { ...request.state, model: CONFIG!.models.strong }
						: { pComplex: null, pResearch: null, pJudgment: null, model: CONFIG!.models.strong, source: "state" };
					return routeTo(request, ctx, CONFIG!.models.strong, identicalState, sticky.thinkingLevel ?? request.thinkingLevel);
				}
				if (
					loopGate &&
					stickyFull !== CONFIG!.models.strong &&
					stickyFull !== CONFIG!.frontier?.model &&
					stickyFull !== CONFIG!.models.auditor &&
					(answers >= loopGate.afterRequests || errors >= loopGate.afterErrors)
				) {
					const lastCheck = request.state?.lastLoopCheckAt;
					if (lastCheck === undefined || answers - lastCheck >= loopGate.cooldownRequests) {
						const { pLooping, latencyMs } = await classifyLoop(recentTurnTrace(request.messages), request.signal, ctx);
						// A dedicated calibration line for every check — keep and error
						// verdicts included. No `routed` field, so frontier spend counting
						// (frontierRequestsThisMonth) ignores it automatically.
						log({
							...(sid ? { sessionId: sid } : {}),
							event: "loop_check",
							stickyModel: stickyFull,
							decision: pLooping === null ? "error" : pLooping >= loopGate.threshold ? "escalate" : "keep",
							pLooping,
							answers,
							toolErrors: errors,
							latencyMs,
						});
						const loopState: RouterState = cappedState
							? { ...cappedState, lastLoopCheckAt: answers }
							: { pComplex: null, pResearch: null, pJudgment: null, model: stickyFull, source: "state", lastLoopCheckAt: answers };
						if (pLooping !== null && pLooping >= loopGate.threshold) {
							log({
								...(sid ? { sessionId: sid } : {}),
								reason: request.reason,
								source: "state",
								routed: CONFIG!.models.strong,
								answers,
								toolErrors: errors,
								note: `loopGate escalated (pLooping=${pLooping})`,
							});
							return routeTo(request, ctx, CONFIG!.models.strong, { ...loopState, model: CONFIG!.models.strong }, sticky.thinkingLevel ?? request.thinkingLevel);
						}
						return routeTo(request, ctx, stickyFull, loopState, sticky.thinkingLevel ?? request.thinkingLevel);
					}
				}
				return routeTo(request, ctx, stickyFull, cappedState, sticky.thinkingLevel ?? request.thinkingLevel);
			}
			// Steering mid-turn: reuse the turn's stored decision instead of paying
			// another classification. Falls through when no state exists yet.
			if (isSteering(request.messages) && request.state?.model) {
				log({ ...(sid ? { sessionId: sid } : {}), reason: request.reason, source: "state", routed: request.state.model, pComplex: request.state.pComplex, pResearch: request.state.pResearch, pJudgment: request.state.pJudgment });
				return routeTo(request, ctx, request.state.model);
			}
			// Deliberate escalation: `max` on a frontier-configured router goes
			// straight to the frontier. The classifier is not asked — a human chose
			// the expensive seat, and a verdict could never justify it on its own.
			if (CONFIG.frontier && request.thinkingLevel === "max") {
				const manualState: RouterState = { pComplex: null, pResearch: null, pJudgment: null, model: CONFIG.frontier.model, source: "state" };
				log({ ...(sid ? { sessionId: sid } : {}), reason: request.reason, source: "state", routed: CONFIG.frontier.model, note: "manual frontier escalation" });
				return routeTo(request, ctx, CONFIG.frontier.model, manualState);
			}
			// New user message: the decision model judges the work. A selected
			// max/xhigh level counts as a deliberate escalation and overrides `standard`;
			// `high` still classifies and merely defaults to the strong model.
			const escalatedMax = ["max", "xhigh"].includes(request.thinkingLevel);
			const escalatedHigh = request.thinkingLevel === "high";
			// Without guardrail tags the classifier cannot change this outcome — the
			// escalated level forces the strong model and suppresses every other
			// route — so it is not asked. With tags on, the same pass still runs so
			// the configured guardrail tags are logged.
			if (escalatedMax && !CONFIG.tags) {
				const manualState: RouterState = { pComplex: null, pResearch: null, pJudgment: null, model: CONFIG.models.strong, source: "state" };
				log({
					...(sid ? { sessionId: sid } : {}),
					reason: request.reason,
					source: "state",
					routed: CONFIG.models.strong,
					escalated: true,
					promptChars: lastUserText(request.messages).length,
					note: `manual ${request.thinkingLevel} escalation`,
				});
				return routeTo(request, ctx, CONFIG.models.strong, manualState);
			}
			const { verdict, latencyMs, pivotAsked } = await classifyTurn(request);
			let model: string;
			let source: RouterState["source"];
			let note: string | undefined;
			let kept = false;
			if (verdict === null) {
				model = BY_LEVEL[request.thinkingLevel] ?? CONFIG.models.workhorse;
				source = "fallback";
			} else {
				const complex = verdict.pComplex >= CONFIG.threshold || escalatedMax;
				// Precedence: complex > judgment > research > workhorse. Judgment and
				// research both lose to complex; judgment beats research so an audit
				// request does not land on the research model.
				const judgment =
					verdict.pJudgment !== undefined && verdict.pJudgment >= CONFIG.threshold && !complex && !!CONFIG.models.auditor;
				const research = verdict.pResearch >= CONFIG.threshold && !complex && !judgment && CONFIG.models.researcher !== CONFIG.models.workhorse;
				model = judgment
					? CONFIG.models.auditor ?? CONFIG.models.workhorse
					: research
						? CONFIG.models.researcher
						: complex || escalatedHigh
							? CONFIG.models.strong
							: CONFIG.models.workhorse;
				source = "classifier";
				// stickySession: a follow-up the classifier says is on the same task
				// keeps the previous turn's model — the prompt cache is worth more
				// than a marginal verdict change. A complex verdict only overrides
				// the keep when the kept model is the workhorse.
				kept =
					CONFIG.stickySession !== undefined &&
					request.state?.model !== undefined &&
					verdict.pPivot !== undefined &&
					verdict.pPivot < CONFIG.stickySession.pivotThreshold &&
					!(verdict.pComplex >= CONFIG.threshold && request.state.model === CONFIG.models.workhorse);
				if (kept) {
					model = request.state!.model;
					note = `stickySession kept model (pPivot=${verdict.pPivot})`;
				}
				// Fresh-turn promotion: a borderline-complex workhorse verdict predicts
				// a long turn, so start it on the strong model now. A kept model is a
				// cache decision and is not promoted.
				if (!kept) {
					const promoted = predictedLongModel(model, verdict.pComplex, CONFIG.promoteLongAt, CONFIG.models.workhorse, CONFIG.models.strong);
					if (promoted !== model) {
						model = promoted;
						note = "predicted long turn";
					}
				}
			}
			// Session struggle memory: if this model already ran two or more long
			// turns in this session (each user correction resets the per-turn
			// counter, so the repeats are invisible to it), start the new turn on
			// the strong model. Free tiers only; the frontier stays out of reach.
			const struggle = verdict ? struggleRepeats(request.messages, CONFIG.escalateAfterRequests) : null;
			if (
				struggle &&
				// Both sides are full "provider/model-id" strings: real assistant
				// messages carry `message.model` that way, like the config does.
				struggle.model === model &&
				model !== CONFIG.models.strong
			) {
				note = `session struggle memory: ${struggle.count} long turns on ${model}`;
				model = CONFIG.models.strong;
			}
			const state: RouterState = {
				pComplex: verdict?.pComplex ?? null,
				pResearch: verdict?.pResearch ?? null,
				pJudgment: verdict?.pJudgment ?? null,
				model,
				source,
				...(verdict?.tags ? { tags: verdict.tags } : {}),
			};
			log({
				...(sid ? { sessionId: sid } : {}),
				reason: request.reason,
				source,
				routed: model,
				escalated: escalatedMax || (escalatedHigh && model === CONFIG.models.strong),
				pComplex: state.pComplex,
				pResearch: state.pResearch,
				pJudgment: state.pJudgment,
				promptChars: lastUserText(request.messages).length,
				...(pivotAsked ? { pPivot: verdict?.pPivot ?? null, stickyKept: kept } : {}),
				...(latencyMs !== null ? { latencyMs } : {}),
				...(state.tags ? { tags: state.tags } : {}),
				...(note ? { note } : {}),
			});
			return routeTo(request, ctx, model, state);
		},
	});
}
```
