#!/usr/bin/env python3
"""Report this month's frontier routes from the router's decision log.

The decision log is the router's only budget state: `frontierRequestsThisMonth`
in extensions/auto-router.ts counts the same lines with the same rule (UTC
month prefix of `ts`, `routed` equal to the frontier model id). This script
answers the question the config raises — how much of this month's allowance has
the frontier seat used?

Usage:
    python3 scripts/frontier-spend.py --model <provider/model-id>
    python3 scripts/frontier-spend.py --model <id> --log ~/.pi/agent/auto-router.jsonl \
        --budget-usd 300 --cost-per-request 2
    python3 scripts/frontier-spend.py --self-check

Always exits 0 on a report: this is a report, not a gate.
"""
import argparse
import datetime
import json
from pathlib import Path


def count_month(lines, model, today):
    """Frontier routes logged in `today`'s UTC month. Malformed lines are
    skipped, never fatal — a hand-edited log must not break the report (or the
    router's own cap check, which this mirrors)."""
    month = today.isoformat()[:7]
    count = 0
    for line in lines:
        try:
            entry = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(entry, dict):
            continue
        ts = entry.get("ts")
        if isinstance(ts, str) and ts.startswith(month) and entry.get("routed") == model:
            count += 1
    return count


def self_check():
    today = datetime.date(2026, 12, 18)
    lines = [
        '{"ts":"2026-11-30T23:59:59.999Z","routed":"prov/frontier"}',  # November: other month
        '{"ts":"2026-12-01T00:00:00.000Z","routed":"prov/frontier"}',  # December: this month
        '{"ts":"2026-12-18T09:00:00.000Z","routed":"prov/frontier"}',  # December: this month
        '{"ts":"2027-01-04T10:00:00.000Z","routed":"prov/frontier"}',  # January: other month
        '{"ts":"2026-12-18T09:00:00.000Z","routed":"prov/strong"}',    # this month, other model
        '{"ts":"2026-12-18T09:00:00.000Z"',                            # truncated
        "not json at all",                                               # not json
        '{"routed":"prov/frontier"}',                                   # no ts
        "[1, 2]",                                                        # not an object
    ]
    assert count_month(lines, "prov/frontier", today) == 2, "counts only this month's frontier routes"
    assert count_month(lines, "prov/frontier", datetime.date(2026, 11, 15)) == 1, "the previous month counts separately"
    assert count_month(lines, "prov/frontier", datetime.date(2027, 1, 4)) == 1, "a later month counts separately"
    assert count_month(lines, "prov/nothing", today) == 0, "other models are not spend"
    assert count_month([], "prov/frontier", today) == 0, "an empty log is zero spend"


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model", help="the frontier model id, as configured in frontier.model (required unless --self-check)")
    parser.add_argument("--log", default="~/.pi/agent/auto-router.jsonl", help="decision log path (leading ~ expands)")
    parser.add_argument("--budget-usd", type=float, default=300.0, help="frontier.budgetUsd (default 300)")
    parser.add_argument("--cost-per-request", type=float, default=2.0, help="frontier.assumedCostPerRequestUsd (default 2)")
    parser.add_argument("--self-check", action="store_true", help="run the built-in asserts and exit")
    args = parser.parse_args()

    if args.self_check:
        self_check()
        return
    if not args.model:
        parser.error("--model is required")
    # Mirror the router's own guards (numberOr clamps these): a zero cost would
    # divide by zero, and a model id without a slash can never match a log line.
    if args.cost_per_request <= 0:
        parser.error("--cost-per-request must be greater than 0")
    if "/" not in args.model:
        parser.error('--model must be "provider/model-id", as frontier.model is configured')

    today = datetime.datetime.now(datetime.timezone.utc).date()
    log_path = Path(args.log).expanduser()
    try:
        lines = log_path.read_text(errors="replace").splitlines()
    except OSError:
        lines = []  # a missing log is zero spend, exactly as in the router

    count = count_month(lines, args.model, today)
    allowance = int(args.budget_usd // args.cost_per_request)
    estimated = count * args.cost_per_request
    print(f"frontier routes this month: {count}/{allowance} (est ${estimated:g} of ${args.budget_usd:g})")
    print(f"model: {args.model}  month: {today.isoformat()[:7]}  log: {log_path}")
    if count >= allowance:
        print("cap reached: the automatic frontier rung stays on the free tiers until next month")


if __name__ == "__main__":
    main()
