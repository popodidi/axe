#!/usr/bin/env python3
"""Unit tests for scripts/release_gate_evidence.py."""

from __future__ import annotations

import datetime as dt
import io
import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_gate_evidence as rge  # noqa: E402

SHA_A = "a" * 40
SHA_B = "b" * 40


def _make_identity(sha: str = SHA_A) -> dict:
    return {
        "candidate_sha": sha,
        "lockfiles_sha256": "1" * 64,
        "workflow_sha256": "2" * 64,
        "perf_config_sha256": "3" * 64,
        "crate_version": "0.15.1",
        "mbt_seed": rge.derive_mbt_seed(sha),
    }


def _make_perf_verdict(
    sha: str = SHA_A,
    *,
    verdict: str = "pass",
    exit_code: int = 0,
    sanitized: bool = True,
    hosted_calibration_valid: bool = True,
) -> dict:
    return {
        "schema_version": "0.2.0",
        "verdict": verdict,
        "exit_code": exit_code,
        "sanitized": sanitized,
        "provenance": {"target_commit": sha, "target_repo": "popodidi/axe"},
        "environment_match": {"valid": True, "mismatches": []},
        "validity_checks": {
            "manifest_valid": True,
            "budget_ok": True,
            "synthetic_ok": True,
            "overhead_ok": True,
            "hosted_calibration_valid": hosted_calibration_valid,
            "errors": [],
        },
        "summary": {"blocking_passed": 4},
    }


def _make_macos_cap(sha: str = SHA_A, *, os_name: str = "macOS 15.4", rust_status: str = "success") -> dict:
    return {
        "candidate_sha": sha,
        "os": os_name,
        "arch": "arm64",
        "cpu_cores": 3,
        "rust_tests_status": rust_status,
        "test_macos_status": "unavailable_on_hosted_vm",
        "test_macos_note": "launchd gui session unavailable on headless VM",
        "hardware_metrics_status": "unavailable",
    }


def _make_api_jobs(*, skip_name: str | None = None) -> list[dict]:
    jobs = []
    for name in rge.REQUIRED_API_JOB_PREFIXES:
        conclusion = "skipped" if name == skip_name else "success"
        jobs.append({"name": name, "status": "completed", "conclusion": conclusion})
    return jobs


def _make_passing_evidence(sha: str = SHA_A, *, run_id: int = 1001, run_attempt: int = 1, token: str = "tok123") -> dict:
    ev, errs = rge.build_evidence(
        identity=_make_identity(sha),
        github_sha=sha,
        run_id=run_id,
        run_attempt=run_attempt,
        event_name="workflow_dispatch",
        workflow_ref="popodidi/axe/.github/workflows/release-gate.yml@refs/heads/main",
        dispatch_token=token,
        jobs={k: "success" for k in rge.REQUIRED_GATE_JOBS},
        web_verdict=_make_perf_verdict(sha),
        desktop_verdict=_make_perf_verdict(sha),
        macos_capability=_make_macos_cap(sha),
    )
    assert not errs, f"unexpected build_evidence errors: {errs}"
    return ev


class ReleaseGateEvidenceTests(unittest.TestCase):
    def test_derive_mbt_seed_deterministic_and_override(self) -> None:
        s1 = rge.derive_mbt_seed(SHA_A)
        s2 = rge.derive_mbt_seed(SHA_A)
        self.assertEqual(s1, s2)
        self.assertGreater(s1, 0)
        self.assertLessEqual(s1, 0x7FFFFFFF)
        self.assertEqual(rge.derive_mbt_seed(SHA_A, "4242"), 4242)
        self.assertEqual(rge.derive_mbt_seed(SHA_A, "0x10"), 16)
        with self.assertRaises(ValueError):
            rge.derive_mbt_seed(SHA_A, "0")

    def test_compute_identity_rejects_github_sha_drift(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            for rel in rge.LOCKFILE_PATHS + rge.WORKFLOW_PATHS + rge.PERF_CONFIG_PATHS:
                p = root / rel
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text("stub\n", encoding="utf-8")
            cargo = root / "crates" / "axe" / "Cargo.toml"
            cargo.parent.mkdir(parents=True, exist_ok=True)
            cargo.write_text('[package]\nname = "axe-os"\nversion = "0.15.1"\n', encoding="utf-8")

            ident = rge.compute_identity(
                repo_root=root,
                candidate_sha=SHA_A,
                expected_github_sha=SHA_A,
                verify_git_head=False,
            )
            self.assertEqual(ident["crate_version"], "0.15.1")
            with self.assertRaises(ValueError):
                rge.compute_identity(
                    repo_root=root,
                    candidate_sha=SHA_A,
                    expected_github_sha=SHA_B,
                    verify_git_head=False,
                )

    def test_build_evidence_rejects_skipped_cancelled_and_invalid_perf(self) -> None:
        # Skipped job must fail
        jobs = {k: "success" for k in rge.REQUIRED_GATE_JOBS}
        jobs["electron_e2e"] = "skipped"
        ev, errs = rge.build_evidence(
            identity=_make_identity(),
            github_sha=SHA_A,
            run_id=10,
            run_attempt=1,
            event_name="workflow_dispatch",
            workflow_ref="ref",
            dispatch_token="t1",
            jobs=jobs,
            web_verdict=_make_perf_verdict(),
            desktop_verdict=_make_perf_verdict(),
            macos_capability=_make_macos_cap(),
        )
        self.assertEqual(ev["overall_verdict"], "fail")
        self.assertTrue(any("electron_e2e" in e for e in errs))

        # A gate without the compat-n1 job (older callers) must fail
        jobs = {k: "success" for k in rge.REQUIRED_GATE_JOBS if k != "compat_n1"}
        ev, errs = rge.build_evidence(
            identity=_make_identity(),
            github_sha=SHA_A,
            run_id=10,
            run_attempt=1,
            event_name="workflow_dispatch",
            workflow_ref="ref",
            dispatch_token="t1",
            jobs=jobs,
            web_verdict=_make_perf_verdict(),
            desktop_verdict=_make_perf_verdict(),
            macos_capability=_make_macos_cap(),
        )
        self.assertEqual(ev["overall_verdict"], "fail")
        self.assertTrue(any("'compat_n1'" in e for e in errs))

        # Invalid perf verdict (wrong SHA) must fail
        _, errs2 = rge.build_evidence(
            identity=_make_identity(SHA_A),
            github_sha=SHA_A,
            run_id=10,
            run_attempt=1,
            event_name="workflow_dispatch",
            workflow_ref="ref",
            dispatch_token="t1",
            jobs={k: "success" for k in rge.REQUIRED_GATE_JOBS},
            web_verdict=_make_perf_verdict(SHA_B),
            desktop_verdict=_make_perf_verdict(SHA_A),
            macos_capability=_make_macos_cap(SHA_A),
        )
        self.assertTrue(any("target_commit" in e for e in errs2))

        # Linux-as-Mac claim must fail
        _, errs3 = rge.build_evidence(
            identity=_make_identity(SHA_A),
            github_sha=SHA_A,
            run_id=10,
            run_attempt=1,
            event_name="workflow_dispatch",
            workflow_ref="ref",
            dispatch_token="t1",
            jobs={k: "success" for k in rge.REQUIRED_GATE_JOBS},
            web_verdict=_make_perf_verdict(SHA_A),
            desktop_verdict=_make_perf_verdict(SHA_A),
            macos_capability=_make_macos_cap(SHA_A, os_name="Linux 6.8"),
        )
        self.assertTrue(any("not a native macOS" in e for e in errs3))

        # Provisional/uncalibrated perf baseline must fail closed even if verdict=="pass"
        ev_prov, errs4 = rge.build_evidence(
            identity=_make_identity(SHA_A),
            github_sha=SHA_A,
            run_id=10,
            run_attempt=1,
            event_name="workflow_dispatch",
            workflow_ref="ref",
            dispatch_token="t1",
            jobs={k: "success" for k in rge.REQUIRED_GATE_JOBS},
            web_verdict=_make_perf_verdict(SHA_A, hosted_calibration_valid=False),
            desktop_verdict=_make_perf_verdict(SHA_A),
            macos_capability=_make_macos_cap(SHA_A),
        )
        self.assertEqual(ev_prov["overall_verdict"], "fail")
        self.assertTrue(any("hosted_calibration_valid" in e for e in errs4))

        # calibration_probe_only must fail closed and never clear release
        ev_probe, errs5 = rge.build_evidence(
            identity=_make_identity(SHA_A),
            github_sha=SHA_A,
            run_id=10,
            run_attempt=1,
            event_name="workflow_dispatch",
            workflow_ref="ref",
            dispatch_token="t1",
            jobs={k: "success" for k in rge.REQUIRED_GATE_JOBS},
            web_verdict=_make_perf_verdict(SHA_A),
            desktop_verdict=_make_perf_verdict(SHA_A),
            macos_capability=_make_macos_cap(SHA_A),
            calibration_probe_only=True,
        )
        self.assertEqual(ev_probe["overall_verdict"], "fail")
        self.assertTrue(ev_probe["calibration_probe_only"])
        self.assertTrue(any("calibration_probe_only" in e for e in errs5))

    def test_validate_evidence_strict_bindings(self) -> None:
        ev = _make_passing_evidence(SHA_A, run_id=1001, run_attempt=2, token="tok-abc")
        errs = rge.validate_evidence(
            ev,
            expected_identity=_make_identity(SHA_A),
            expected_run_id=1001,
            expected_run_attempt=2,
            expected_dispatch_token="tok-abc",
            observed_api_jobs=_make_api_jobs(),
        )
        self.assertEqual(errs, [])

        # Wrong SHA rejected
        self.assertTrue(rge.validate_evidence(ev, expected_identity=_make_identity(SHA_B)))

        # Modified workflow hash rejected
        mod_id = _make_identity(SHA_A)
        mod_id["workflow_sha256"] = "9" * 64
        self.assertTrue(any("workflow_sha256" in e for e in rge.validate_evidence(ev, expected_identity=mod_id)))

        # Stale evidence rejected
        future_now = dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=25)
        self.assertTrue(
            any("stale" in e for e in rge.validate_evidence(ev, expected_identity=_make_identity(SHA_A), now=future_now))
        )

        # Wrong dispatch_token rejected
        self.assertTrue(
            any(
                "dispatch_token" in e
                for e in rge.validate_evidence(
                    ev, expected_identity=_make_identity(SHA_A), expected_dispatch_token="other-token"
                )
            )
        )

        # Skipped API job rejected
        self.assertTrue(
            any(
                "skipped" in e
                for e in rge.validate_evidence(
                    ev, expected_identity=_make_identity(SHA_A), observed_api_jobs=_make_api_jobs(skip_name="perf-gate")
                )
            )
        )

    def test_check_reuse_accepts_valid_and_rejects_skipped_job(self) -> None:
        ev = _make_passing_evidence(SHA_A, run_id=555, run_attempt=1)
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("release-gate-evidence.json", json.dumps(ev))
        zip_bytes = buf.getvalue()

        def make_fetcher(skip_job: str | None = None):
            def _fetch(url: str, _token: str, **_kw) -> bytes:
                if "/runs?" in url:
                    return json.dumps(
                        {"workflow_runs": [{"id": 555, "run_attempt": 1, "conclusion": "success", "head_sha": SHA_A}]}
                    ).encode()
                if "/artifacts" in url:
                    return json.dumps(
                        {
                            "artifacts": [
                                {
                                    "name": "release-gate-evidence",
                                    "expired": False,
                                    "archive_download_url": "https://api.github.com/dl/555",
                                }
                            ]
                        }
                    ).encode()
                if url == "https://api.github.com/dl/555":
                    return zip_bytes
                if "/jobs?" in url:
                    return json.dumps({"jobs": _make_api_jobs(skip_name=skip_job)}).encode()
                raise AssertionError(f"unexpected url {url}")

            return _fetch

        ok = rge.check_reuse(
            repo="popodidi/axe",
            workflow_file="release-gate.yml",
            expected_identity=_make_identity(SHA_A),
            token="dummy",
            fetch_fn=make_fetcher(None),
        )
        self.assertTrue(ok["reusable"])
        self.assertEqual(ok["reused_run_id"], 555)

        bad = rge.check_reuse(
            repo="popodidi/axe",
            workflow_file="release-gate.yml",
            expected_identity=_make_identity(SHA_A),
            token="dummy",
            fetch_fn=make_fetcher("electron-e2e"),
        )
        self.assertFalse(bad["reusable"])
        self.assertTrue(any("electron-e2e" in r for r in bad["rejections"]))


class ArtifactDownloadRedirectTests(unittest.TestCase):
    """GitHub answers an artifact download with a redirect to a pre-signed blob-storage URL."""

    def _serve(self, handler: type[BaseHTTPRequestHandler]) -> str:
        server = HTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}"

    def test_token_is_not_forwarded_to_redirect_target(self) -> None:
        api_auth: list[str | None] = []
        blob_auth: list[str | None] = []

        class Blob(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                auth = self.headers.get("Authorization")
                blob_auth.append(auth)
                body = b"zip-bytes" if auth is None else b""
                self.send_response(200 if auth is None else 401)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args: object) -> None:
                pass

        blob_base = self._serve(Blob)

        class Api(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                api_auth.append(self.headers.get("Authorization"))
                self.send_response(302)
                self.send_header("Location", f"{blob_base}/artifact.zip?sig=x")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args: object) -> None:
                pass

        api_base = self._serve(Api)

        try:
            body = rge._gh_api_request(f"{api_base}/artifacts/1/zip", "test-token")
        except urllib.error.HTTPError as exc:
            exc.close()
            self.fail(f"redirected download failed: HTTP {exc.code}")

        self.assertEqual(body, b"zip-bytes")
        self.assertEqual(api_auth, ["Bearer test-token"])
        self.assertEqual(blob_auth, [None])


if __name__ == "__main__":
    unittest.main()
