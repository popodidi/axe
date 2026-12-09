#!/usr/bin/env python3
"""Print a release's "What's new" section from CHANGELOG.md (stdlib only).

`release_notes.py vX.Y.Z` prints the `## vX.Y.Z` section of CHANGELOG.md as
the "What's new" block that opens the GitHub release body (release.yml).
With no tag it checks the workspace's current axe-os version instead, so the
version-bump pull request fails CI without notes (ci.yml docs job). Exits
non-zero when the section is missing or does not hold 1 to 8 bullets.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MAX_BULLETS = 8


def current_tag():
    import tomllib  # Python 3.11+; only CI's check needs it

    manifest = tomllib.loads((ROOT / "crates/axe/Cargo.toml").read_text())
    return f"v{manifest['package']['version']}"


def section(text, tag):
    m = re.search(rf"^## {re.escape(tag)}[ \t]*\n(.*?)(?=^## |\Z)", text, re.M | re.S)
    return m.group(1).strip() if m else None


def main():
    tag = sys.argv[1] if len(sys.argv) > 1 else current_tag()
    body = section((ROOT / "CHANGELOG.md").read_text(), tag)
    if body is None:
        sys.exit(f"CHANGELOG.md has no '## {tag}' section: write the release's What's new bullets there")
    bullets = sum(1 for line in body.splitlines() if line.startswith("- "))
    if not 1 <= bullets <= MAX_BULLETS:
        sys.exit(f"CHANGELOG.md '## {tag}' has {bullets} bullets; it needs 1 to {MAX_BULLETS}")
    print(f"## What's new\n\n{body}\n")


if __name__ == "__main__":
    main()
