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
        jobs.append({"name": name, "status": "completed", "conclusion": conclusion, "head_sha": SHA_A})
    return jobs


# Every job of a real gate run, as the API names them.
GATE_JOBS = (
    "candidate-meta", "ci / rust-scope", "ci / rust-tests (1)", "ci / rust-tests (2)", "ci / rust-checks", "ci / rust",
    "ci / docs", "ci / form-page", "ci / web", "ci / desktop", "mbt-fresh-seed", "electron-e2e", "macos-probe",
    "perf-gate", "compat-n1", "gate-verdict",
)


def _make_attempt(
    previous: list[dict] | None = None, *, failed: tuple = (), no_runner: tuple = (), sha: str = SHA_A, prefix: str = ""
) -> list[dict]:
    """One attempt's jobs as GitHub lists them. With `previous` it is "re-run failed jobs": a job that
    passed there keeps its runner and start time. Summary jobs fail with what they sum up."""
    broken = set(failed) | set(no_runner)
    if any(j.startswith("ci / rust-") for j in broken):
        broken.add("ci / rust")
    if broken:
        broken.add("gate-verdict")
    old = {j["name"]: j for j in previous or []}
    clock = len(old) and 1 + max(j["tick"] for j in old.values())
    jobs = []
    for i, name in enumerate(GATE_JOBS):
        kept = old.get(prefix + name)
        if kept and kept["conclusion"] == "success":
            jobs.append(dict(kept, id=1000 * clock + i))
            continue
        missed = name in no_runner
        ok = name not in broken
        jobs.append(
            {
                "id": 1000 * clock + i,
                "tick": clock,
                "name": prefix + name,
                "status": "completed",
                "conclusion": "cancelled" if missed else "success" if ok else "failure",
                "runner_id": 0 if missed else 100 * clock + i + 1,
                "started_at": f"2026-01-01T0{clock}:00:00Z",
                "head_sha": sha,
                "html_url": f"https://example.invalid/job/{1000 * clock + i}",
                "steps": []
                if missed
                else [{"name": "Set up job", "conclusion": "success"}]
                + ([] if ok else [{"name": f"Run {name}", "conclusion": "failure"}]),
            }
        )
    return jobs


def _make_passing_evidence(sha: str = SHA_A, *, run_id: int = 1001, run_attempt: int = 1, token: str = "tok123", reruns: list | None = None) -> dict:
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
        reruns=reruns if reruns is not None else [],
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
        # A salt (the nightly's run id) gives the same commit another seed, and a rerun the same one.
        self.assertNotEqual(rge.derive_mbt_seed(SHA_A, "", "101"), s1)
        self.assertNotEqual(rge.derive_mbt_seed(SHA_A, "", "101"), rge.derive_mbt_seed(SHA_A, "", "102"))
        self.assertEqual(rge.derive_mbt_seed(SHA_A, "", "101"), rge.derive_mbt_seed(SHA_A, "", "101"))
        self.assertIn(rge.derive_mbt_seed(SHA_A, "", "101"), range(1, 0x80000000))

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


class RerunTests(unittest.TestCase):
    def _history(self, *attempts: list[dict], sha: str = SHA_A) -> tuple[list[dict], list[str]]:
        return rge.rerun_history(list(attempts), candidate_sha=sha)

    def _check_reuse(self, attempts: list[list[dict]], reruns: list[dict]) -> dict:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            evidence = _make_passing_evidence(SHA_A, run_id=555, run_attempt=len(attempts), reruns=reruns)
            zf.writestr("release-gate-evidence.json", json.dumps(evidence))

        def fetch(url: str, _token: str, **_kw) -> bytes:
            if "/runs?" in url:
                run = {"id": 555, "run_attempt": len(attempts), "conclusion": "success", "head_sha": SHA_A}
                return json.dumps({"workflow_runs": [run]}).encode()
            if "/artifacts" in url:
                art = {"name": "release-gate-evidence", "expired": False, "archive_download_url": "https://dl.invalid"}
                return json.dumps({"artifacts": [art]}).encode()
            if url == "https://dl.invalid":
                return buf.getvalue()
            number = int(url.split("/attempts/")[1].split("/")[0])
            return json.dumps({"jobs": attempts[number - 1]}).encode()

        return rge.check_reuse(
            repo="popodidi/axe",
            workflow_file="release-gate.yml",
            expected_identity=_make_identity(SHA_A),
            token="dummy",
            fetch_fn=fetch,
        )

    def test_first_attempt_has_no_reruns(self) -> None:
        self.assertEqual(self._history(_make_attempt()), ([], []))
        self.assertEqual(self._history(_make_attempt(failed=("ci / web",))), ([], []))

    def test_pass_on_the_rerun_names_the_job_and_its_first_failure(self) -> None:
        one = _make_attempt(failed=("ci / web",))
        two = _make_attempt(one)
        reruns, errs = self._history(one, two)
        self.assertEqual(errs, [])
        self.assertEqual(len(reruns), 1)
        self.assertEqual(
            {k: reruns[0][k] for k in ("job", "attempt", "reason", "conclusion", "failed_step")},
            {"job": "ci / web", "attempt": 1, "reason": "failed", "conclusion": "failure", "failed_step": "Run ci / web"},
        )
        self.assertTrue(reruns[0]["url"])

        got = self._check_reuse([one, two], reruns)
        self.assertTrue(got["reusable"], got)
        # Evidence that hides the rerun is refused.
        self.assertFalse(self._check_reuse([one, two], [])["reusable"])

    def test_summary_job_failure_is_not_counted_with_its_cause(self) -> None:
        one = _make_attempt(failed=("ci / rust-tests (1)",))
        two = _make_attempt(one, no_runner=("ci / rust-tests (1)",))
        three = _make_attempt(two)
        reruns, errs = self._history(one, two, three)
        self.assertEqual(errs, [])
        self.assertEqual(
            [(r["job"], r["attempt"], r["reason"]) for r in reruns],
            [("ci / rust-tests (1)", 1, "failed"), ("ci / rust-tests (1)", 2, "no_runner")],
        )

    def test_summary_job_failing_by_itself_counts(self) -> None:
        one = _make_attempt(failed=("gate-verdict",))
        two = _make_attempt(one, failed=("gate-verdict",))
        reruns, errs = self._history(one, two)
        self.assertEqual([r["job"] for r in reruns], ["gate-verdict"])
        self.assertTrue(any("gate-verdict" in e and "more than once" in e for e in errs))

    def test_second_failure_is_refused_even_if_a_third_run_passes(self) -> None:
        one = _make_attempt(failed=("ci / web",))
        two = _make_attempt(one, failed=("ci / web",))
        three = _make_attempt(two)
        reruns, errs = self._history(one, two, three)
        self.assertEqual(len(reruns), 2)
        self.assertEqual(len([e for e in errs if "'ci / web' ran and failed more than once" in e]), 1)
        self.assertFalse(self._check_reuse([one, two, three], reruns)["reusable"])

    def test_two_jobs_may_each_rerun_once(self) -> None:
        one = _make_attempt(failed=("ci / web",))
        two = _make_attempt(one)
        two = [dict(j, conclusion="failure") if j["name"] == "gate-verdict" else j for j in two]
        three = _make_attempt(two)
        reruns, errs = self._history(one, two, three)
        self.assertEqual(errs, [])
        self.assertEqual([(r["job"], r["attempt"]) for r in reruns], [("ci / web", 1), ("gate-verdict", 2)])

    def test_job_without_a_runner_may_rerun_until_it_gets_one(self) -> None:
        attempts = [_make_attempt(no_runner=("macos-probe",))]
        for _ in range(3):
            attempts.append(_make_attempt(attempts[-1], no_runner=("macos-probe",)))
        attempts.append(_make_attempt(attempts[-1]))
        reruns, errs = self._history(*attempts)
        self.assertEqual(errs, [])
        self.assertEqual({(r["job"], r["reason"]) for r in reruns}, {("macos-probe", "no_runner")})
        self.assertEqual(len(reruns), 4)

    def test_job_cancelled_while_running_counts_as_a_failure(self) -> None:
        one = _make_attempt(failed=("macos-probe",))
        for job in one:
            if job["name"] == "macos-probe":
                job["conclusion"] = "cancelled"  # its timeout
        two = _make_attempt(one, failed=("macos-probe",))
        self.assertTrue(self._history(one, two)[1])

    def test_kept_failure_is_counted_once(self) -> None:
        # Rerunning one job by hand keeps the other failed one, with its runner and start time.
        one = _make_attempt(failed=("ci / web", "perf-gate"))
        two = _make_attempt(one, failed=("perf-gate",))
        kept = next(j for j in one if j["name"] == "perf-gate")
        two = [dict(kept, id=j["id"]) if j["name"] == "perf-gate" else j for j in two]
        self.assertEqual(self._history(one, two)[1], [])

    def test_rerun_at_another_commit_is_refused(self) -> None:
        one = _make_attempt(failed=("ci / web",), sha=SHA_B)
        two = _make_attempt(_make_attempt(failed=("ci / web",)))
        reruns, errs = self._history(one, two)
        self.assertTrue(any("not " + repr(SHA_A) in e for e in errs))
        self.assertFalse(self._check_reuse([one, two], reruns)["reusable"])

    def test_gate_inside_the_release_workflow_ignores_the_other_jobs(self) -> None:
        def with_own(attempt: list[dict], conclusion: str) -> list[dict]:
            return attempt + [dict(attempt[0], name="macos / build", conclusion=conclusion, head_sha=SHA_B)]

        one = _make_attempt(failed=("ci / web",), prefix="gate / ")
        two = _make_attempt(one, prefix="gate / ")
        reruns, errs = self._history(with_own(one, "failure"), with_own(two, "failure"))
        self.assertEqual(errs, [])
        self.assertEqual([r["job"] for r in reruns], ["ci / web"])

    def _build(self, **kw) -> tuple[dict, list[str]]:
        args = dict(
            identity=_make_identity(),
            github_sha=SHA_A,
            run_id=10,
            run_attempt=2,
            event_name="schedule",
            workflow_ref="ref",
            dispatch_token="",
            jobs={k: "success" for k in rge.REQUIRED_GATE_JOBS},
            web_verdict=_make_perf_verdict(),
            desktop_verdict=_make_perf_verdict(),
            macos_capability=_make_macos_cap(),
        )
        return rge.build_evidence(**{**args, **kw})

    def test_build_evidence_for_a_rerun(self) -> None:
        reruns, errs = self._history(one := _make_attempt(failed=("ci / web",)), _make_attempt(one))
        evidence, got = self._build(reruns=reruns, rerun_errors=errs)
        self.assertEqual((evidence["overall_verdict"], got), ("pass", []))
        self.assertEqual(evidence["reruns"], reruns)
        # No history, a refused history and a missing artifact of a kept job all fail.
        self.assertTrue(any("history" in e for e in self._build()[1]))
        self.assertEqual(self._build(reruns=[], rerun_errors=["refused"])[0]["overall_verdict"], "fail")
        for missing in ("web_verdict", "macos_capability"):
            self.assertTrue(any("missing" in e for e in self._build(reruns=reruns, **{missing: None})[1]))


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
