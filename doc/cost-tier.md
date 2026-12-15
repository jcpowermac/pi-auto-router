# Cost tier (frontier)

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
`python3 scripts/frontier-spend.py --model '<frontier model id>'` (see [scripts.md](scripts.md#frontier-spendpy)) for this
month's usage; it prints the cap from `--budget-usd`/`--cost-per-request`
(defaults 300 and 2 — pass your config values if you changed them).

Subagent seats are pinned to physical models (see
[settings.example.json](../settings.example.json)), so `<provider>/auto` never
routes them — the same pinning works for a frontier reviewer: point the
`reviewer` role at the frontier model and every review runs there, deliberately
and separately billed.
