#!/usr/bin/env python3
"""Verify the 'Full file' code block in doc/design.md is
byte-identical to extensions/auto-router.ts. Run from the repo root:

    python3 scripts/check-doc-sync.py

Exit 0 = in sync. Run it after any edit to the router and re-embed the file
(the section header in the doc explains how) if it fails.
"""
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent
code = (root / "extensions" / "auto-router.ts").read_text()
doc = (root / "doc" / "design.md").read_text()

start = doc.index("```typescript") + len("```typescript\n")
end = doc.index("```", start)
embedded = doc[start:end]

# The benchmark must ask exactly what the router asks; verify the shared strings.
for needle in (
    "You judge software engineering work requests.",
    "How demanding is the software engineering work requested in `prompt`?",
    "Does the work in `prompt` need web research?",
):
    if needle in code and needle not in (root / "bench" / "bench-router.py").read_text():
        print(f"DRIFT: bench-router.py no longer contains {needle!r}")
        sys.exit(1)

if embedded == code:
    print("doc code block matches extensions/auto-router.ts")
    sys.exit(0)
print(f"DRIFT: doc block {len(embedded)} bytes vs file {len(code)} bytes")
for i, (a, b) in enumerate(zip(embedded, code)):
    if a != b:
        print(f"first difference at byte {i}: doc {a!r} vs file {b!r}")
        break
else:
    print("one is a prefix of the other")
sys.exit(1)
