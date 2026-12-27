#!/usr/bin/env python3
"""The releases a candidate must work with (release-gate.yml, job compat-n1).

A release works with the COMPAT_MINORS minors before it
(crates/axe-core/src/version.rs). This prints the two ends of that range, one
tag a line: the previous minor and the oldest one. Each minor stands for its
first published release, which need not be its .0 (v0.17 starts at v0.17.1),
and a minor that was never published is skipped. One line when both are the
same release; no release in the range is an error.

A candidate whose own version is already published (main between two cuts) is
the next minor in the making and is held to that one's range.

Usage: gh api --paginate repos/OWNER/REPO/releases \\
         --jq '.[] | select(.draft | not) | .tag_name' |
       scripts/compat_minors.py --version 0.18.0
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

VERSION_RS = Path(__file__).resolve().parent.parent / "crates/axe-core/src/version.rs"
TAG_RE = re.compile(r"v(\d+)\.(\d+)\.(\d+)")


def compat_minors(source: str) -> int:
    m = re.search(r"^pub const COMPAT_MINORS: u64 = (\d+);$", source, re.M)
    if not m:
        raise ValueError("no COMPAT_MINORS in crates/axe-core/src/version.rs")
    return int(m[1])


def ends(version: str, tags: list[str], back: int) -> list[str]:
    """The previous and the oldest release `version` must work with."""
    own = TAG_RE.fullmatch(f"v{version.split('-')[0]}")
    if not own:
        raise ValueError(f"not a release version: {version!r}")
    major, minor, _ = map(int, own.groups())
    if f"v{version}" in tags:
        minor += 1
    first: dict[int, int] = {}
    for tag in tags:
        m = TAG_RE.fullmatch(tag)
        if not m:
            continue
        a, b, c = map(int, m.groups())
        if a == major and minor - back <= b < minor:
            first[b] = min(c, first.get(b, c))
    if not first:
        raise ValueError(f"no published release in the {back} minors before v{major}.{minor}")
    return [f"v{major}.{b}.{first[b]}" for b in sorted({max(first), min(first)}, reverse=True)]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--version", required=True, help="the candidate's version, e.g. 0.18.0")
    args = ap.parse_args()
    try:
        back = compat_minors(VERSION_RS.read_text(encoding="utf-8"))
        print("\n".join(ends(args.version, sys.stdin.read().split(), back)))
    except ValueError as e:
        print(f"::error::{e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
