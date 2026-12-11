#!/usr/bin/env python3
"""Compare two decision models as this router's classifier.

Runs the base questions extensions/auto-router.ts asks (complexity, research),
through the exact HTTP call (same /v1/systemone payload) — the optional
auditor tier adds a third question the bench does not cover — across ten varied prompts and REPS
repetitions per model, sequentially. Requires ~/.pi/agent/auto-router.json (the
router's own config) for the endpoint, model key, and default small model.

Usage:
    python3 bench-router.py --big OpenJev-1.1-MLX --small OpenJev-Flash-9B-MLX-4bit
    python3 bench-router.py                      # default pair above

Writes per-call results to bench-results.json (git-ignored) and prints the
comparison: per-model latency, routing disagreements at the configured
threshold with the router's gating (complex beats research), mean |dP|.

Reference run (Apple M4 Pro, 48 GB, oMLX, 2026-12-11): see doc/design.md and
bench/reference-results-2026-12-11-m4pro.json — the 4-bit 9B matched the 27B on
all 10 routing decisions at ~1/3 the median latency.
"""
import argparse
import json
import statistics as st
import sys
import time
import urllib.request
from pathlib import Path

CONFIG_PATH = Path.home() / ".pi" / "agent" / "auto-router.json"
try:
    CONFIG = json.loads(CONFIG_PATH.read_text())
except FileNotFoundError:
    sys.exit(f"No config at {CONFIG_PATH}; copy config.example.json there first.")
except json.JSONDecodeError as error:
    sys.exit(f"{CONFIG_PATH} is not valid JSON: {error}")

parser = argparse.ArgumentParser(description=__doc__)
classifier_cfg = CONFIG.get("classifier", {})
parser.add_argument("--big", default="OpenJev-1.1-MLX",
                    help="reference (larger) decision model")
parser.add_argument("--small", default=classifier_cfg.get("model", "OpenJev-Flash-9B-MLX-4bit"),
                    help="candidate decision model (default: classifier.model from the config)")
args = parser.parse_args()

URL = classifier_cfg.get("url", "http://127.0.0.1:8000/v1/systemone")
KEY = classifier_cfg.get("key", "")
THRESHOLD = CONFIG.get("threshold", 0.5)
MODELS = [args.big, args.small]
REPS = 3

QUESTIONS = {
    "complexity": {
        "type": "choice",
        "instructions": "How demanding is the software engineering work requested in `prompt`?",
        "criteria": {
            "standard": "Ordinary features, fixes, reviews, or questions",
            "complex": "Subtle design, cross-cutting changes, or hard debugging",
        },
    },
    "research": {
        "type": "choice",
        "instructions": "Does the work in `prompt` need web research?",
        "criteria": {
            "self_contained": "All needed information is in the prompt, the session, or the codebase",
            "web_research": "The work needs searching the web, external docs, or references outside the session",
        },
    },
}
PROMPTS = [
    "Reply with exactly: ok",
    "Fix the typo in the README title.",
    "Add a --verbose flag to the CLI script that prints extra diagnostics.",
    "Find the race condition in a token-refresh middleware that signs requests with a rotating key.",
    "Design the migration plan for moving a monolith's billing service to an event-driven architecture with exactly-once semantics and no downtime.",
    "What changed recently in the Swift language and SwiftUI that a senior iOS engineer should know? Cite current sources.",
    "Investigate why our p99 latency regressed after the gateway upgrade; check recent upstream CVEs and library changes.",
    "What does this regex do: ^(?=.*[A-Z]).{8,}$",
    "Our e2e tests flake 1-in-20 on CI only, an intermittent timeout during a websocket handshake. Find the root cause.",
    "Update the CONTRIBUTING doc with the new test command.",
]

def classify(model, prompt):
    body = json.dumps({
        "model": model,
        "state": {"prompt": prompt},
        "instructions": "You judge software engineering work requests.",
        "questions": QUESTIONS,
    }).encode()
    headers = {"Content-Type": "application/json"}
    if KEY:
        headers["Authorization"] = f"Bearer {KEY}"
    req = urllib.request.Request(URL, data=body, headers=headers)
    t0 = time.perf_counter()
    with urllib.request.urlopen(req, timeout=120) as r:
        out = json.load(r)
    dt = time.perf_counter() - t0
    a = out["answers"]
    return {
        "pComplex": a["complexity"]["probabilities"]["complex"],
        "pResearch": a["research"]["probabilities"]["web_research"],
        "ms": dt * 1000,
    }

results = {}
for model in MODELS:
    for rep in range(REPS):
        for i, prompt in enumerate(PROMPTS):
            r = classify(model, prompt)
            results.setdefault(model, []).append({"i": i, "rep": rep, **r})
        print(f"  {model}: rep {rep + 1}/{REPS} done", flush=True)

with open("bench-results.json", "w") as f:
    json.dump(results, f, indent=1)
print("\nWrote bench-results.json\n")

BIG, SMALL = MODELS
for m in MODELS:
    ms = [x["ms"] for x in results[m]]
    print(f"{m}: mean {st.mean(ms):.0f} ms, median {st.median(ms):.0f} ms")
diffs = 0
dc, dr = [], []
for i in range(len(PROMPTS)):
    bc = st.mean(x["pComplex"] for x in results[BIG] if x["i"] == i)
    br = st.mean(x["pResearch"] for x in results[BIG] if x["i"] == i)
    sc = st.mean(x["pComplex"] for x in results[SMALL] if x["i"] == i)
    sr = st.mean(x["pResearch"] for x in results[SMALL] if x["i"] == i)
    # mirror the router: complex wins over research (research gates on !complex)
    b_route = "complex" if bc >= THRESHOLD else "research" if br >= THRESHOLD else "standard"
    s_route = "complex" if sc >= THRESHOLD else "research" if sr >= THRESHOLD else "standard"
    diffs += 0 if b_route == s_route else 1
    dc.append(abs(bc - sc))
    dr.append(abs(br - sr))
    print(f"{i + 1:2d}. {b_route:9s} (c={bc:.2f} r={br:.2f}) | {s_route:9s} (c={sc:.2f} r={sr:.2f})"
          + ("" if b_route == s_route else "   <-- ROUTE DIFFERS"))
print(f"\nRouting disagreements: {diffs}/{len(PROMPTS)}")
print(f"Mean |dP(complex)|: {st.mean(dc):.3f}, mean |dP(research)|: {st.mean(dr):.3f}")
