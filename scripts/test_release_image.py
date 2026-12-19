#!/usr/bin/env python3
"""Deterministic unit tests for scripts/release_image.py."""

from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

import release_image

SAMPLE_SHA = "a" * 40
SAMPLE_ID = "sha256:" + "1" * 64
DRIFT_ID = "sha256:" + "2" * 64
SAMPLE_DIGEST = "sha256:" + "9" * 64


class FakeRunner:
    def __init__(
        self,
        *,
        image_id: str = SAMPLE_ID,
        platform: str = "linux/amd64",
        smoke_fails: bool = False,
        push_fails: bool = False,
        digest: str = SAMPLE_DIGEST,
        promoted_id: str | None = None,
    ) -> None:
        self.calls: list[list[str]] = []
        self.image_id = image_id
        self.platform = platform
        self.smoke_fails = smoke_fails
        self.push_fails = push_fails
        self.digest = digest
        self.promoted_id = promoted_id if promoted_id is not None else image_id
        self.pushed = False

    def __call__(
        self,
        cmd: list[str],
        *,
        input_text: str | None = None,
        capture: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        self.calls.append(cmd)
        if cmd[:3] == ["docker", "buildx", "build"]:
            return subprocess.CompletedProcess(cmd, 0, "", "")
        if cmd[:4] == ["docker", "image", "inspect", "--format"]:
            fmt = cmd[4]
            ref = cmd[5]
            if fmt == "{{.Id}}":
                if "@" in ref:
                    return subprocess.CompletedProcess(cmd, 0, f"{self.promoted_id}\n", "")
                return subprocess.CompletedProcess(cmd, 0, f"{self.image_id}\n", "")
            if fmt == "{{.Os}}/{{.Architecture}}":
                return subprocess.CompletedProcess(cmd, 0, f"{self.platform}\n", "")
            if fmt == "{{json .RepoDigests}}":
                entries = [f"ghcr.io/popodidi/axe@{self.digest}"] if self.pushed else []
                return subprocess.CompletedProcess(cmd, 0, json.dumps(entries) + "\n", "")
        if cmd[0].endswith("smoke_image.sh"):
            if self.smoke_fails:
                raise subprocess.CalledProcessError(1, cmd)
            return subprocess.CompletedProcess(cmd, 0, "smoke ok\n", "")
        if cmd[:2] == ["docker", "login"]:
            return subprocess.CompletedProcess(cmd, 0, "Login Succeeded\n", "")
        if cmd[:2] == ["docker", "logout"]:
            return subprocess.CompletedProcess(cmd, 0, "", "")
        if cmd[:2] == ["docker", "push"]:
            if self.push_fails:
                raise subprocess.CalledProcessError(1, cmd)
            self.pushed = True
            return subprocess.CompletedProcess(cmd, 0, "", "")
        raise AssertionError(f"unexpected command: {cmd!r}")


class ReleaseImageTests(unittest.TestCase):
    def test_build_once_smoke_then_promote_same_digest(self) -> None:
        runner = FakeRunner()
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "image-state.json"
            github_env = Path(tmp) / "github.env"

            state = release_image.build_and_smoke(
                image="ghcr.io/popodidi/axe",
                tag="v0.16.0",
                commit=SAMPLE_SHA,
                version="0.16.0",
                repo="popodidi/axe",
                artifact="v0.16.0",
                platform="linux/amd64",
                smoke_script="scripts/smoke_image.sh",
                state_file=state_file,
                jobs="4",
                runner=runner,
            )
            self.assertTrue(state["smoke_passed"])
            self.assertEqual(state["tested_image_id"], SAMPLE_ID)

            result = release_image.promote(
                state_file=state_file,
                dry_run=False,
                registry="ghcr.io",
                registry_user="actor",
                registry_token="token",
                github_env=github_env,
                runner=runner,
            )

            self.assertTrue(result["promoted"])
            self.assertEqual(result["image_digest"], SAMPLE_DIGEST)
            self.assertEqual(result["image_ref"], f"ghcr.io/popodidi/axe@{SAMPLE_DIGEST}")

            build_calls = [c for c in runner.calls if c[:3] == ["docker", "buildx", "build"]]
            self.assertEqual(len(build_calls), 1, "must build exactly once without rebuilding")
            self.assertIn("--load", build_calls[0])
            self.assertNotIn("--push", build_calls[0])
            self.assertIn("--platform", build_calls[0])
            self.assertIn("linux/amd64", build_calls[0])
            self.assertIn("--provenance=false", build_calls[0])
            self.assertIn("--sbom=false", build_calls[0])

            smoke_idx = next(i for i, c in enumerate(runner.calls) if c[0].endswith("smoke_image.sh"))
            login_idx = next(i for i, c in enumerate(runner.calls) if c[:2] == ["docker", "login"])
            push_idx = next(i for i, c in enumerate(runner.calls) if c[:2] == ["docker", "push"])
            logout_idx = next(i for i, c in enumerate(runner.calls) if c[:2] == ["docker", "logout"])
            self.assertLess(smoke_idx, login_idx, "smoke must run before docker login")
            self.assertLess(login_idx, push_idx)
            self.assertLess(push_idx, logout_idx)

            env_text = github_env.read_text(encoding="utf-8")
            self.assertIn(f"IMAGE_DIGEST={SAMPLE_DIGEST}\n", env_text)
            self.assertIn(f"IMAGE_REF=ghcr.io/popodidi/axe@{SAMPLE_DIGEST}\n", env_text)
            self.assertIn(f"TESTED_IMAGE_ID={SAMPLE_ID}\n", env_text)

    def test_simulated_smoke_failure_prevents_login_push_and_state(self) -> None:
        runner = FakeRunner(smoke_fails=True)
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "image-state.json"

            with self.assertRaises(subprocess.CalledProcessError):
                release_image.build_and_smoke(
                    image="ghcr.io/popodidi/axe",
                    tag="v0.16.0",
                    commit=SAMPLE_SHA,
                    version="0.16.0",
                    repo="popodidi/axe",
                    artifact="v0.16.0",
                    platform="linux/amd64",
                    smoke_script="scripts/smoke_image.sh",
                    state_file=state_file,
                    jobs="4",
                    runner=runner,
                )

            self.assertFalse(state_file.exists(), "failed smoke must not write smoke-passed state")
            self.assertFalse(any(c[:2] == ["docker", "login"] for c in runner.calls))
            self.assertFalse(any(c[:2] == ["docker", "push"] for c in runner.calls))

            with self.assertRaisesRegex(RuntimeError, "missing smoke state file"):
                release_image.promote(
                    state_file=state_file,
                    dry_run=False,
                    registry="ghcr.io",
                    registry_user="actor",
                    registry_token="token",
                    github_env=None,
                    runner=runner,
                )

    def test_image_identity_drift_fails_closed_before_push(self) -> None:
        runner = FakeRunner()
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "image-state.json"
            release_image.build_and_smoke(
                image="ghcr.io/popodidi/axe",
                tag="v0.16.0",
                commit=SAMPLE_SHA,
                version="0.16.0",
                repo="popodidi/axe",
                artifact="v0.16.0",
                platform="linux/amd64",
                smoke_script="scripts/smoke_image.sh",
                state_file=state_file,
                jobs="4",
                runner=runner,
            )

            runner.image_id = DRIFT_ID
            with self.assertRaisesRegex(RuntimeError, "image identity drift"):
                release_image.promote(
                    state_file=state_file,
                    dry_run=False,
                    registry="ghcr.io",
                    registry_user="actor",
                    registry_token="token",
                    github_env=None,
                    runner=runner,
                )
            self.assertFalse(any(c[:2] == ["docker", "push"] for c in runner.calls))

    def test_dry_run_skips_login_and_push_while_preserving_identity(self) -> None:
        runner = FakeRunner()
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "image-state.json"
            github_env = Path(tmp) / "github.env"
            release_image.build_and_smoke(
                image="ghcr.io/popodidi/axe",
                tag="v0.16.0",
                commit=SAMPLE_SHA,
                version="0.16.0",
                repo="popodidi/axe",
                artifact="",
                platform="linux/amd64",
                smoke_script="scripts/smoke_image.sh",
                state_file=state_file,
                jobs="4",
                runner=runner,
            )
            result = release_image.promote(
                state_file=state_file,
                dry_run=True,
                registry="ghcr.io",
                registry_user=None,
                registry_token=None,
                github_env=github_env,
                runner=runner,
            )
            self.assertFalse(result["promoted"])
            self.assertEqual(result["image_digest"], "")
            self.assertEqual(result["tested_image_id"], SAMPLE_ID)
            self.assertFalse(any(c[:2] == ["docker", "login"] for c in runner.calls))
            self.assertFalse(any(c[:2] == ["docker", "push"] for c in runner.calls))

    def test_push_failure_always_logs_out(self) -> None:
        runner = FakeRunner(push_fails=True)
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "image-state.json"
            release_image.build_and_smoke(
                image="ghcr.io/popodidi/axe",
                tag="v0.16.0",
                commit=SAMPLE_SHA,
                version="0.16.0",
                repo="popodidi/axe",
                artifact="v0.16.0",
                platform="linux/amd64",
                smoke_script="scripts/smoke_image.sh",
                state_file=state_file,
                jobs="4",
                runner=runner,
            )
            with self.assertRaises(subprocess.CalledProcessError):
                release_image.promote(
                    state_file=state_file,
                    dry_run=False,
                    registry="ghcr.io",
                    registry_user="actor",
                    registry_token="token",
                    github_env=None,
                    runner=runner,
                )
            self.assertTrue(any(c[:2] == ["docker", "logout"] for c in runner.calls))

    def test_promoted_digest_mismatch_fails_closed(self) -> None:
        runner = FakeRunner(promoted_id=DRIFT_ID)
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / "image-state.json"
            release_image.build_and_smoke(
                image="ghcr.io/popodidi/axe",
                tag="v0.16.0",
                commit=SAMPLE_SHA,
                version="0.16.0",
                repo="popodidi/axe",
                artifact="v0.16.0",
                platform="linux/amd64",
                smoke_script="scripts/smoke_image.sh",
                state_file=state_file,
                jobs="4",
                runner=runner,
            )
            with self.assertRaisesRegex(RuntimeError, "expected tested"):
                release_image.promote(
                    state_file=state_file,
                    dry_run=False,
                    registry="ghcr.io",
                    registry_user="actor",
                    registry_token="token",
                    github_env=None,
                    runner=runner,
                )


if __name__ == "__main__":
    unittest.main()
