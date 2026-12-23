#!/usr/bin/env python3
"""Release-branch checks for the weekly release train.

A minor `vX.Y.0` is cut from main as the branch `release/vX.Y`; its patches
`vX.Y.Z` are cherry-picks on that branch. Two checks keep it that way:

- `check-source`: a tagged commit is on its `release/vX.Y` branch
  (release.yml before publishing, release-gate.yml before gating). Until the
  first `release/v*` branch exists, a tag from main still passes (the daily
  main tags that precede the train), with a warning.
- `backport-safety`: a commit on `release/vX.Y` keeps SCHEMA_VERSION,
  PROTOCOL, MIN_PROTOCOL and MIN_NODE_PROTOCOL at their `vX.Y.0` values
  (ci.yml on pull requests into `release/v*`, release.yml at the tag). Schema
  and protocol changes ship only in a new minor. Before `vX.Y.0` is tagged
  there is nothing to hold them to and the check passes.

`check-dispatch` accepts a candidate on main or on any `release/v*` branch
(release-gate.yml's manual runs).

Run from a checkout with every branch and tag fetched (`fetch-depth: 0`).
`--report-only` prints the verdict without failing (release.yml's dry runs).
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys

# (file, constant) pairs frozen on a release branch after its vX.Y.0.
FROZEN = (
    ("crates/axe-core/src/db.rs", "SCHEMA_VERSION"),
    ("crates/axe-core/src/version.rs", "PROTOCOL"),
    ("crates/axe-core/src/version.rs", "MIN_PROTOCOL"),
    ("crates/axe-core/src/version.rs", "MIN_NODE_PROTOCOL"),
)

BRANCH_RE = re.compile(r"^release/v(\d+)\.(\d+)$")
VERSION_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$")


class CheckError(Exception):
    pass


def git(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["git", *args], capture_output=True, text=True)


def line_of(*, version: str | None = None, branch: str | None = None) -> tuple[int, int]:
    """The (major, minor) of a version (`v0.16.2`, `0.16.0-rc.1`) or a release branch."""
    if version is not None:
        m = VERSION_RE.match(version)
        if not m:
            raise CheckError(f"not a release version: {version!r}")
    else:
        m = BRANCH_RE.match(branch or "")
        if not m:
            raise CheckError(f"not a release branch (release/vX.Y): {branch!r}")
    return int(m.group(1)), int(m.group(2))


def release_branches(remote: str) -> list[str]:
    out = git("for-each-ref", "--format=%(refname)", f"refs/remotes/{remote}/release/").stdout
    prefix = f"refs/remotes/{remote}/"
    names = [r[len(prefix):] for r in out.split() if r.startswith(prefix)]
    return sorted(n for n in names if BRANCH_RE.match(n))


def is_ancestor(sha: str, ref: str) -> bool:
    return git("merge-base", "--is-ancestor", sha, ref).returncode == 0


def check_source(sha: str, version: str, remote: str = "origin") -> str:
    major, minor = line_of(version=version)
    branch = f"release/v{major}.{minor}"
    branches = release_branches(remote)
    if branch in branches:
        if not is_ancestor(sha, f"{remote}/{branch}"):
            raise CheckError(f"v{version.lstrip('v')} ({sha}) is not on {branch}")
        return f"{sha} is on {branch}"
    if branches:
        raise CheckError(
            f"{branch} does not exist (release branches: {', '.join(branches)}): "
            f"cut it from main before tagging v{major}.{minor}.*"
        )
    if not is_ancestor(sha, f"{remote}/main"):
        raise CheckError(f"no release/v* branch yet and {sha} is not on main")
    print(
        f"::warning::no release/v* branch yet: {sha} is on main (tags from main "
        f"pass until the first release branch is cut)"
    )
    return f"{sha} is on main (no release branch yet)"


def check_dispatch(sha: str, remote: str = "origin") -> str:
    for ref in ["main", *release_branches(remote)]:
        if is_ancestor(sha, f"{remote}/{ref}"):
            return f"{sha} is on {ref}"
    raise CheckError(f"{sha} is on neither main nor a release/v* branch")


def frozen_constants(ref: str) -> dict[str, int]:
    values: dict[str, int] = {}
    for path, name in FROZEN:
        shown = git("show", f"{ref}:{path}")
        if shown.returncode != 0:
            raise CheckError(f"cannot read {path} at {ref}: {shown.stderr.strip()}")
        m = re.search(rf"^\s*(?:pub(?:\([a-z]+\))? )?const {name}: \w+ = (\d+);", shown.stdout, re.M)
        if not m:
            raise CheckError(f"no `const {name}` in {path} at {ref}")
        values[name] = int(m.group(1))
    return values


def backport_safety(head: str, *, version: str | None = None, branch: str | None = None) -> str:
    major, minor = line_of(version=version, branch=branch)
    base = f"v{major}.{minor}.0"
    if git("rev-parse", "--verify", "--quiet", f"refs/tags/{base}^{{commit}}").returncode != 0:
        return f"{base} is not tagged yet: nothing frozen on release/v{major}.{minor}"
    want, got = frozen_constants(base), frozen_constants(head)
    changed = [f"{k} {want[k]} -> {got[k]}" for k in want if want[k] != got[k]]
    if changed:
        raise CheckError(
            f"release/v{major}.{minor} keeps {base}'s schema and protocol; {head} changes "
            f"{', '.join(changed)}. Schema and protocol changes ship in the next minor "
            f"(main), not as a backport"
        )
    return f"{head} keeps {base}'s " + ", ".join(f"{k}={v}" for k, v in want.items())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--remote", default="origin")
    parser.add_argument("--report-only", action="store_true", help="print the verdict, never fail")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("check-source", help="the tagged commit is on its release/vX.Y")
    p.add_argument("--sha", required=True)
    p.add_argument("--version", required=True, help="the tag or crate version (vX.Y.Z)")
    p = sub.add_parser("check-dispatch", help="the candidate is on main or a release/v* branch")
    p.add_argument("--sha", required=True)
    p = sub.add_parser("backport-safety", help="schema and protocol unchanged since vX.Y.0")
    p.add_argument("--head", default="HEAD")
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--version", help="a release version (vX.Y.Z) on the branch")
    g.add_argument("--branch", help="the release branch (release/vX.Y)")
    args = parser.parse_args(argv)
    try:
        if args.cmd == "check-source":
            msg = check_source(args.sha, args.version, args.remote)
        elif args.cmd == "check-dispatch":
            msg = check_dispatch(args.sha, args.remote)
        else:
            msg = backport_safety(args.head, version=args.version, branch=args.branch)
    except CheckError as exc:
        if args.report_only:
            print(f"::warning::{args.cmd} would fail: {exc}")
            return 0
        print(f"::error::{exc}")
        return 1
    print(f"{args.cmd} ok: {msg}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
