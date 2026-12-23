#!/usr/bin/env python3
"""Unit tests for scripts/release_branch.py against throwaway git repositories."""

from __future__ import annotations

import contextlib
import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

import release_branch

DB = "crates/axe-core/src/db.rs"
VERSION = "crates/axe-core/src/version.rs"


class Repo:
    """A clone of a scratch `origin`, like an actions/checkout with fetch-depth 0."""

    def __init__(self, root: Path) -> None:
        self.origin = root / "origin"
        self.work = root / "work"
        self.clone = root / "clone"
        self.run(root, "init", "-q", "--bare", "-b", "main", str(self.origin))
        self.run(root, "clone", "-q", str(self.origin), str(self.work))
        self.commit("v0.16 cut", schema=62, protocol=3, min_protocol=0)
        self.run(self.work, "push", "-q", "origin", "main")

    def run(self, cwd: Path, *args: str) -> str:
        env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com",
        }
        return subprocess.run(
            ["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True
        ).stdout.strip()

    def commit(
        self, msg: str, *, schema: int, protocol: int, min_protocol: int, min_node_protocol: int = 2
    ) -> str:
        (self.work / DB).parent.mkdir(parents=True, exist_ok=True)
        (self.work / DB).write_text(f"// db\nconst SCHEMA_VERSION: i64 = {schema};\n")
        (self.work / VERSION).write_text(
            f"pub const PROTOCOL: u32 = {protocol};\n"
            f"pub const PROTOCOL_HEADER: &str = \"x-axe-protocol\";\n"
            f"pub const MIN_PROTOCOL: u32 = {min_protocol};\n"
            f"pub const MIN_NODE_PROTOCOL: u32 = {min_node_protocol};\n"
        )
        self.run(self.work, "add", "-A")
        self.run(self.work, "commit", "-q", "--allow-empty", "-m", msg)
        return self.run(self.work, "rev-parse", "HEAD")

    def checkout(self) -> Path:
        """A fresh clone with every branch and tag (refetched on each call)."""
        if not self.clone.exists():
            self.run(self.origin.parent, "clone", "-q", str(self.origin), str(self.clone))
        self.run(self.clone, "fetch", "-q", "--tags", "--prune", "origin")
        return self.clone


class ReleaseBranchTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Repo(Path(self.tmp.name))
        self.cwd = os.getcwd()

    def tearDown(self) -> None:
        os.chdir(self.cwd)
        self.tmp.cleanup()

    def cli(self, *argv: str) -> tuple[int, str]:
        os.chdir(self.repo.checkout())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = release_branch.main(list(argv))
        return code, out.getvalue()

    def cut(self, branch: str = "release/v0.16") -> str:
        self.repo.run(self.repo.work, "push", "-q", "origin", f"HEAD:refs/heads/{branch}")
        return self.repo.run(self.repo.work, "rev-parse", "HEAD")

    def test_line_of(self) -> None:
        self.assertEqual(release_branch.line_of(version="v0.16.2"), (0, 16))
        self.assertEqual(release_branch.line_of(version="0.16.0-rc.1"), (0, 16))
        self.assertEqual(release_branch.line_of(branch="release/v1.2"), (1, 2))
        for bad in ({"version": "v0.16"}, {"branch": "release/v0.16.1"}, {"branch": "main"}):
            with self.assertRaises(release_branch.CheckError):
                release_branch.line_of(**bad)

    def test_before_any_release_branch_main_tags_pass(self) -> None:
        main = self.repo.run(self.repo.work, "rev-parse", "HEAD")
        code, out = self.cli("check-source", "--sha", main, "--version", "v0.16.0")
        self.assertEqual(code, 0, out)
        self.assertIn("::warning::no release/v* branch yet", out)
        self.repo.run(self.repo.work, "checkout", "-q", "-b", "side")
        side = self.repo.commit("side", schema=62, protocol=3, min_protocol=0)
        self.repo.run(self.repo.work, "push", "-q", "origin", "side")
        code, out = self.cli("check-source", "--sha", side, "--version", "v0.16.0")
        self.assertEqual(code, 1, out)
        self.assertIn("::error::no release/v* branch yet", out)

    def test_tag_must_be_on_its_release_branch(self) -> None:
        cut = self.cut()
        self.assertEqual(self.cli("check-source", "--sha", cut, "--version", "v0.16.0")[0], 0)
        # A patch cherry-picked onto the branch passes.
        self.repo.run(self.repo.work, "checkout", "-q", "-b", "rel", "origin/main")
        patch = self.repo.commit("fix", schema=62, protocol=3, min_protocol=0)
        self.repo.run(self.repo.work, "push", "-q", "origin", "rel:release/v0.16")
        code, out = self.cli("check-source", "--sha", patch, "--version", "0.16.1")
        self.assertEqual(code, 0, out)
        self.assertIn("is on release/v0.16", out)
        # A main commit after the cut is not on the branch.
        self.repo.run(self.repo.work, "checkout", "-q", "main")
        later = self.repo.commit("main moves", schema=63, protocol=4, min_protocol=0)
        self.repo.run(self.repo.work, "push", "-q", "origin", "main")
        code, out = self.cli("check-source", "--sha", later, "--version", "v0.16.2")
        self.assertEqual(code, 1, out)
        self.assertIn("is not on release/v0.16", out)
        # Once the train runs, main tags fail until their branch is cut.
        code, out = self.cli("check-source", "--sha", later, "--version", "v0.17.0")
        self.assertEqual(code, 1, out)
        self.assertIn("release/v0.17 does not exist", out)
        self.cut("release/v0.17")
        self.assertEqual(self.cli("check-source", "--sha", later, "--version", "v0.17.0")[0], 0)
        # Report-only (dry runs) prints the failure without failing.
        code, out = self.cli("--report-only", "check-source", "--sha", later, "--version", "v0.16.2")
        self.assertEqual(code, 0, out)
        self.assertIn("::warning::check-source would fail", out)

    def test_check_dispatch(self) -> None:
        main = self.repo.run(self.repo.work, "rev-parse", "HEAD")
        self.assertEqual(self.cli("check-dispatch", "--sha", main)[0], 0)
        self.repo.run(self.repo.work, "checkout", "-q", "-b", "rel")
        patch = self.repo.commit("fix", schema=62, protocol=3, min_protocol=0)
        self.assertEqual(self.cli("check-dispatch", "--sha", patch)[0], 1)
        self.repo.run(self.repo.work, "push", "-q", "origin", "rel:release/v0.16")
        code, out = self.cli("check-dispatch", "--sha", patch)
        self.assertEqual(code, 0, out)
        self.assertIn("is on release/v0.16", out)

    def test_backport_safety(self) -> None:
        self.cut()
        # Before v0.16.0 is tagged nothing is frozen.
        self.repo.run(self.repo.work, "checkout", "-q", "-b", "rel")
        bump = self.repo.commit("schema during soak", schema=63, protocol=3, min_protocol=0)
        self.repo.run(self.repo.work, "push", "-q", "origin", "rel:release/v0.16")
        code, out = self.cli("backport-safety", "--head", bump, "--branch", "release/v0.16")
        self.assertEqual(code, 0, out)
        self.assertIn("v0.16.0 is not tagged yet", out)
        self.repo.run(self.repo.work, "tag", "v0.16.0")
        self.repo.run(self.repo.work, "push", "-q", "origin", "v0.16.0")
        # The tag itself and a plain fix keep the constants.
        fix = self.repo.commit("fix", schema=63, protocol=3, min_protocol=0)
        self.repo.run(self.repo.work, "push", "-q", "origin", "rel:release/v0.16")
        for argv in (("--head", "v0.16.0", "--version", "v0.16.0"), ("--head", fix, "--branch", "release/v0.16")):
            code, out = self.cli("backport-safety", *argv)
            self.assertEqual(code, 0, out)
            self.assertIn("SCHEMA_VERSION=63, PROTOCOL=3, MIN_PROTOCOL=0, MIN_NODE_PROTOCOL=2", out)
        # Each frozen constant fails on its own.
        for kw, needle in (
            ({"schema": 64, "protocol": 3, "min_protocol": 0}, "SCHEMA_VERSION 63 -> 64"),
            ({"schema": 63, "protocol": 4, "min_protocol": 0}, "PROTOCOL 3 -> 4"),
            ({"schema": 63, "protocol": 3, "min_protocol": 1}, "MIN_PROTOCOL 0 -> 1"),
            (
                {"schema": 63, "protocol": 3, "min_protocol": 0, "min_node_protocol": 3},
                "MIN_NODE_PROTOCOL 2 -> 3",
            ),
        ):
            bad = self.repo.commit("unsafe", **kw)
            self.repo.run(self.repo.work, "push", "-q", "-f", "origin", "rel:release/v0.16")
            code, out = self.cli("backport-safety", "--head", bad, "--version", "v0.16.3")
            self.assertEqual(code, 1, out)
            self.assertIn(needle, out)
            self.repo.run(self.repo.work, "reset", "-q", "--hard", fix)


if __name__ == "__main__":
    unittest.main()
