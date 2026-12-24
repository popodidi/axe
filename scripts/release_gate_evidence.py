#!/usr/bin/env python3
"""Candidate identity, evidence binding, and fail-closed reuse verification for release-gate.yml.

Stdlib-only (Python 3.11+). Zero external credentials: uses native GitHub Actions
GITHUB_TOKEN (contents: read, actions: read) when querying GitHub API for evidence reuse.

Subcommands:
  - compute-identity: Verify explicit checkout SHA, compute code/lockfiles/workflow/config
    hashes, derive deterministic fresh MBT seed (--seed-salt: a new one per run),
    and emit JSON / GITHUB_OUTPUT.
  - build-evidence: Validate all required gate job results, perf verdicts, and macOS
    capability report, then write sanitized release-gate-evidence.json (exits non-zero
    on any failure, skipped/cancelled check, or invalid perf evidence). For a
    rerun it reads every attempt of the run and names each job that ran again and
    why (rerun_history).
  - validate-evidence: Verify a release-gate-evidence.json against expected candidate SHA,
    identity hashes, freshness window, job conclusions, and optional run/dispatch metadata.
  - check-reuse: Query GitHub Actions API for a trustworthy equivalent completed
    release-gate.yml run on the exact candidate SHA + identity, failing closed to
    reuse_valid=false on any mismatch, staleness, skipped check, or API error.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1.0.0"
SHA40_RE = re.compile(r"^[0-9a-f]{40}$")

LOCKFILE_PATHS = (
    "Cargo.lock",
    "package-lock.json",
)

WORKFLOW_PATHS = (
    ".github/workflows/release-gate.yml",
    ".github/workflows/ci.yml",
    ".github/workflows/release.yml",
)

PERF_CONFIG_PATHS = (
    "scripts/perf_gate.py",
    "scripts/release_gate_evidence.py",
    "web/perf/baseline.ubuntu-xvfb.json",
    "desktop/perf/baseline.ubuntu-xvfb.json",
)

REQUIRED_GATE_JOBS = (
    "ci",
    "mbt_fresh_seed",
    "electron_e2e",
    "macos_probe",
    "perf_gate",
    "compat_n1",
)

# API job names in release-gate.yml that must conclude "success" (no skipped/cancelled).
REQUIRED_API_JOB_PREFIXES = (
    "candidate-meta",
    "ci / rust",
    "ci / docs",
    "ci / form-page",
    "ci / web",
    "ci / desktop",
    "mbt-fresh-seed",
    "electron-e2e",
    "macos-probe",
    "perf-gate",
    "compat-n1",
)

# Jobs that only sum up others: they fail with the job that failed and run again
# with it, so their failure counts only when nothing before them failed.
SUMMARY_JOBS = ("ci / rust", "gate-verdict")

STAGE1_COVERAGE = {
    "stage": "stage2_rust_mbt",
    "available": [
        "ci_full (rust fmt/clippy/test/tunnel_e2e/ts_bindings/install, docs, form-page, web, desktop)",
        "ci_full_fresh_seed (every axe-core and axe-node *_mbt program, @axe-os/ui, @axe-os/data-hub, web, desktop)",
        "ci_full_s3 (crates/axe/tests/blobs.rs against a local S3 server)",
        "mbt_fresh_seed (axe node_isolation)",
        "rust_mbt_task_lifecycle_deps_abort (crates/axe-core/tests/task_lifecycle_mbt.rs)",
        "rust_mbt_services_routines_schedules (crates/axe-core/tests/services_routines_mbt.rs)",
        "rust_mbt_self_upgrade_rollback (crates/axe-node/tests/self_upgrade_mbt.rs)",
        "rust_mbt_tunnels (crates/axe-core/tests/tunnel_mbt.rs)",
        "electron_e2e (desktop test:electron under xvfb on ubuntu-latest)",
        "macos_probe (macos-15 arm64 native Rust tests + desktop test:macos capability probe)",
        "perf_gate (web/perf + desktop/perf real-clock synthetic --gate-mode with perf_gate.py baseline verdict)",
        "compat_n1 (scripts/compat_n1.sh: previous minor's v<X>.<Y-1>.0 release database migrates under the candidate; its node and CLI run against the candidate server)",
    ],
    "deferred_not_yet_implemented": [
        "rendered_electron_full_layer_mbt",
        "rust_mbt_doc_store_comments",
        "rust_mbt_sealed_forms",
    ],
    "hardware_unavailable_on_hosted_runners": [
        "hardware_gpu_presentation (Metal 120Hz ProMotion / physical display compositor)",
        "macos_native_hardware_metrics (AppKit NSMenu / powermetrics idle wakeups)",
    ],
}


def _sha256_files(repo_root: Path, rel_paths: tuple[str, ...]) -> str:
    h = hashlib.sha256()
    for rel in rel_paths:
        p = repo_root / rel
        if not p.is_file():
            raise FileNotFoundError(f"required identity file missing: {rel}")
        h.update(rel.encode("utf-8"))
        h.update(b"\0")
        h.update(p.read_bytes())
        h.update(b"\0")
    return h.hexdigest()


def derive_mbt_seed(candidate_sha: str, override: str | None = None, salt: str | None = None) -> int:
    if override is not None and str(override).strip():
        raw = str(override).strip()
        try:
            val = int(raw, 16) if raw.lower().startswith("0x") else int(raw, 10)
        except ValueError as exc:
            raise ValueError(f"invalid mbt_seed override {raw!r}") from exc
        if val <= 0 or val > 0x7FFFFFFF:
            raise ValueError(f"mbt_seed override must be in 1..2147483647, got {val}")
        return val
    if not SHA40_RE.match(candidate_sha):
        raise ValueError(f"candidate_sha must be 40-hex, got {candidate_sha!r}")
    source = hashlib.sha256(f"{candidate_sha}:{salt}".encode()).hexdigest() if salt else candidate_sha
    return (int(source[:8], 16) & 0x7FFFFFFF) or 1


def read_crate_version(repo_root: Path) -> str:
    cargo_toml = repo_root / "crates" / "axe" / "Cargo.toml"
    data = tomllib.loads(cargo_toml.read_text(encoding="utf-8"))
    ver = str(data["package"]["version"]).strip()
    if not ver:
        raise ValueError("crates/axe/Cargo.toml package.version is empty")
    return ver


def compute_identity(
    *,
    repo_root: Path,
    candidate_sha: str,
    expected_github_sha: str | None = None,
    mbt_seed_override: str | None = None,
    seed_salt: str | None = None,
    verify_git_head: bool = True,
) -> dict[str, Any]:
    if not SHA40_RE.match(candidate_sha):
        raise ValueError(f"candidate_sha must be 40-hex lowercase, got {candidate_sha!r}")

    if verify_git_head:
        actual_head = subprocess.check_output(
            ["git", "-C", str(repo_root), "rev-parse", "HEAD"],
            text=True,
        ).strip()
        if actual_head != candidate_sha:
            raise ValueError(
                f"checked-out HEAD {actual_head} does not match requested candidate_sha {candidate_sha}"
            )

    if expected_github_sha is not None and expected_github_sha != candidate_sha:
        raise ValueError(
            f"GITHUB_SHA ({expected_github_sha}) does not match requested candidate_sha ({candidate_sha}); "
            "unchanged ci.yml checks out GITHUB_SHA so workflow_dispatch ref head must equal candidate_sha"
        )

    return {
        "candidate_sha": candidate_sha,
        "lockfiles_sha256": _sha256_files(repo_root, LOCKFILE_PATHS),
        "workflow_sha256": _sha256_files(repo_root, WORKFLOW_PATHS),
        "perf_config_sha256": _sha256_files(repo_root, PERF_CONFIG_PATHS),
        "crate_version": read_crate_version(repo_root),
        "mbt_seed": derive_mbt_seed(candidate_sha, mbt_seed_override, seed_salt),
    }


def _validate_perf_verdict(name: str, verdict: Any, expected_sha: str) -> list[str]:
    errors: list[str] = []
    if not isinstance(verdict, dict):
        return [f"perf verdict {name!r} is missing or not a JSON object"]
    if verdict.get("verdict") != "pass" or verdict.get("exit_code") != 0:
        errors.append(
            f"perf verdict {name!r} did not pass (verdict={verdict.get('verdict')!r}, exit_code={verdict.get('exit_code')!r})"
        )
    if verdict.get("sanitized") is not True:
        errors.append(f"perf verdict {name!r} is not marked sanitized=true")
    prov = verdict.get("provenance") if isinstance(verdict.get("provenance"), dict) else {}
    if prov.get("target_commit") != expected_sha:
        errors.append(
            f"perf verdict {name!r} target_commit={prov.get('target_commit')!r} != candidate_sha {expected_sha!r}"
        )
    vc = verdict.get("validity_checks") if isinstance(verdict.get("validity_checks"), dict) else {}
    for flag in ("manifest_valid", "budget_ok", "synthetic_ok", "overhead_ok", "hosted_calibration_valid"):
        if vc.get(flag) is not True:
            errors.append(f"perf verdict {name!r} validity_checks.{flag} is not true")
    em = verdict.get("environment_match") if isinstance(verdict.get("environment_match"), dict) else {}
    if em.get("valid") is not True:
        errors.append(f"perf verdict {name!r} environment_match.valid is not true")
    return errors


def _validate_macos_capability(cap: Any, expected_sha: str) -> list[str]:
    errors: list[str] = []
    if not isinstance(cap, dict):
        return ["macos_capability report is missing or not a JSON object"]
    if cap.get("candidate_sha") != expected_sha:
        errors.append(
            f"macos_capability.candidate_sha={cap.get('candidate_sha')!r} != {expected_sha!r}"
        )
    os_name = str(cap.get("os", "")).strip()
    arch = str(cap.get("arch", "")).strip()
    if not os_name or "linux" in os_name.lower():
        errors.append(f"macos_capability.os={os_name!r} is not a native macOS host")
    if not arch:
        errors.append("macos_capability.arch is missing")
    if cap.get("rust_tests_status") != "success":
        errors.append(f"macos_capability.rust_tests_status={cap.get('rust_tests_status')!r} != 'success'")
    test_macos_status = cap.get("test_macos_status")
    if test_macos_status not in {"passed", "failed", "unavailable_on_hosted_vm"}:
        errors.append(f"macos_capability.test_macos_status={test_macos_status!r} invalid")
    if cap.get("hardware_metrics_status") != "unavailable":
        errors.append(
            f"macos_capability.hardware_metrics_status={cap.get('hardware_metrics_status')!r} must be 'unavailable' on hosted VM"
        )
    return errors


def _sanitize_perf_summary(verdict: dict[str, Any]) -> dict[str, Any]:
    return {
        "verdict": verdict.get("verdict"),
        "exit_code": verdict.get("exit_code"),
        "sanitized": verdict.get("sanitized"),
        "provenance": verdict.get("provenance"),
        "environment_match": verdict.get("environment_match"),
        "validity_checks": verdict.get("validity_checks"),
        "summary": verdict.get("summary"),
    }


def _execution(job: dict[str, Any]) -> str | None:
    """What became of a job in one attempt: passed, failed, no_runner, or None (skipped, not finished)."""
    if job.get("status") != "completed" or job.get("conclusion") == "skipped":
        return None
    if job.get("conclusion") == "success":
        return "passed"
    # GitHub cancels a job no runner picked up; it has no runner and no steps.
    if job.get("conclusion") == "cancelled" and not job.get("runner_id") and not job.get("steps"):
        return "no_runner"
    return "failed"


def rerun_history(
    attempts: list[list[dict[str, Any]]], *, candidate_sha: str
) -> tuple[list[dict[str, Any]], list[str]]:
    """Each gate job that ran again and why, and what the rerun rule refuses.

    `attempts` has the API's jobs of attempt 1, 2, ... of one run. The rule: a job
    that ran and failed may run once more at the same commit, one that never got a
    runner may run until it gets one. A later attempt lists the jobs it did not run
    again too, with their old runner and start time.
    """
    reruns: list[dict[str, Any]] = []
    errors: list[str] = []
    failures: dict[str, int] = {}
    seen: set[tuple[str, Any, Any]] = set()
    for number, jobs in enumerate(attempts, 1):
        # In release.yml the gate is a called workflow, beside jobs of its own.
        called = any(str(j.get("name", "")).startswith("gate / ") for j in jobs)
        ended: dict[str, tuple[str, dict[str, Any]]] = {}
        for job in jobs:
            name = str(job.get("name", ""))
            if called:
                if not name.startswith("gate / "):
                    continue
                name = name.removeprefix("gate / ")
            if job.get("head_sha") != candidate_sha:
                errors.append(f"attempt {number} job {name!r} ran at {job.get('head_sha')!r}, not {candidate_sha!r}")
            what = _execution(job)
            if what is not None:
                ended[name] = (what, job)
        if not ended:
            errors.append(f"attempt {number} lists no finished gate job")
        broken = {name for name, (what, _) in ended.items() if what != "passed"}
        for name, (what, job) in sorted(ended.items()):
            if what == "passed":
                continue
            if name in SUMMARY_JOBS and broken - set(SUMMARY_JOBS[SUMMARY_JOBS.index(name):]):
                continue
            if what == "failed":
                key = (name, job.get("runner_id"), job.get("started_at"))
                if key in seen:
                    continue
                seen.add(key)
                failures[name] = failures.get(name, 0) + 1
                if failures[name] == 2:
                    errors.append(f"job {name!r} ran and failed more than once; only one rerun is allowed")
            if number < len(attempts):
                step = next((s.get("name") for s in job.get("steps") or [] if s.get("conclusion") == "failure"), None)
                reruns.append(
                    {
                        "job": name,
                        "attempt": number,
                        "reason": what,
                        "conclusion": job.get("conclusion"),
                        "failed_step": step,
                        "url": job.get("html_url"),
                    }
                )
    return reruns, errors


def build_evidence(
    *,
    identity: dict[str, Any],
    github_sha: str,
    run_id: int,
    run_attempt: int,
    event_name: str,
    workflow_ref: str,
    dispatch_token: str,
    jobs: dict[str, str],
    web_verdict: dict[str, Any] | None,
    desktop_verdict: dict[str, Any] | None,
    macos_capability: dict[str, Any] | None,
    reused_from: dict[str, Any] | None = None,
    calibration_probe_only: bool = False,
    reruns: list[dict[str, Any]] | None = None,
    rerun_errors: list[str] | None = None,
) -> tuple[dict[str, Any], list[str]]:
    errors: list[str] = []
    candidate_sha = str(identity["candidate_sha"])
    if github_sha != candidate_sha:
        errors.append(f"github_sha ({github_sha}) != candidate_sha ({candidate_sha})")

    if run_attempt > 1 and reruns is None:
        errors.append(f"run attempt {run_attempt} without the history of its earlier attempts")
    errors.extend(rerun_errors or [])

    if calibration_probe_only:
        errors.append("calibration_probe_only run cannot clear release publication")

    if reused_from is not None:
        # When safely reusing verified pre-tag evidence, carry forward the validated
        # perf verdicts and macOS capability from the reused evidence, and verify
        # reused_from itself is well-formed.
        if not isinstance(reused_from.get("run_id"), int) or reused_from["run_id"] <= 0:
            errors.append("reused_from.run_id must be a positive integer")
        if not isinstance(reused_from.get("run_attempt"), int) or reused_from["run_attempt"] <= 0:
            errors.append("reused_from.run_attempt must be a positive integer")
    else:
        for job_key in REQUIRED_GATE_JOBS:
            result = jobs.get(job_key)
            if result != "success":
                errors.append(f"required job {job_key!r} result is {result!r} (must be 'success')")

    errors.extend(_validate_perf_verdict("web", web_verdict, candidate_sha))
    errors.extend(_validate_perf_verdict("desktop", desktop_verdict, candidate_sha))
    errors.extend(_validate_macos_capability(macos_capability, candidate_sha))

    overall = "pass" if not errors else "fail"
    evidence: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "created_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "overall_verdict": overall,
        "candidate_sha": candidate_sha,
        "github_sha": github_sha,
        "run_id": int(run_id),
        "run_attempt": int(run_attempt),
        "event_name": event_name,
        "workflow_ref": workflow_ref,
        "dispatch_token": dispatch_token,
        "identity": {
            "candidate_sha": candidate_sha,
            "lockfiles_sha256": identity["lockfiles_sha256"],
            "workflow_sha256": identity["workflow_sha256"],
            "perf_config_sha256": identity["perf_config_sha256"],
            "crate_version": identity["crate_version"],
        },
        "mbt_seed": int(identity["mbt_seed"]),
        "jobs": {k: str(jobs.get(k, "missing")) for k in REQUIRED_GATE_JOBS},
        "reruns": reruns or [],
        "reused_from": reused_from,
        "calibration_probe_only": bool(calibration_probe_only),
        "perf_verdicts": {
            "web": _sanitize_perf_summary(web_verdict) if isinstance(web_verdict, dict) else None,
            "desktop": _sanitize_perf_summary(desktop_verdict) if isinstance(desktop_verdict, dict) else None,
        },
        "macos_capability": macos_capability,
        "stage1_coverage": STAGE1_COVERAGE,
        "errors": errors,
        "sanitized": True,
    }
    return evidence, errors


def validate_evidence(
    evidence: Any,
    *,
    expected_identity: dict[str, Any],
    max_age_hours: float = 24.0,
    now: dt.datetime | None = None,
    expected_run_id: int | None = None,
    expected_run_attempt: int | None = None,
    expected_dispatch_token: str | None = None,
    observed_api_jobs: list[dict[str, Any]] | None = None,
    observed_reruns: list[dict[str, Any]] | None = None,
    allow_reused_evidence: bool = True,
) -> list[str]:
    errors: list[str] = []
    if not isinstance(evidence, dict):
        return ["evidence root must be a JSON object"]
    if evidence.get("schema_version") != SCHEMA_VERSION:
        errors.append(f"evidence.schema_version={evidence.get('schema_version')!r} != {SCHEMA_VERSION!r}")
    if evidence.get("sanitized") is not True:
        errors.append("evidence.sanitized must be true")
    if evidence.get("overall_verdict") != "pass":
        errors.append(f"evidence.overall_verdict={evidence.get('overall_verdict')!r} != 'pass'")
    if evidence.get("calibration_probe_only") is True:
        errors.append("evidence is from a calibration_probe_only run and cannot clear release publication")

    expected_sha = str(expected_identity["candidate_sha"])
    if evidence.get("candidate_sha") != expected_sha:
        errors.append(
            f"evidence.candidate_sha={evidence.get('candidate_sha')!r} != expected {expected_sha!r}"
        )
    if evidence.get("github_sha") != expected_sha:
        errors.append(
            f"evidence.github_sha={evidence.get('github_sha')!r} != expected {expected_sha!r}"
        )

    ev_id = evidence.get("identity") if isinstance(evidence.get("identity"), dict) else {}
    for key in ("candidate_sha", "lockfiles_sha256", "workflow_sha256", "perf_config_sha256", "crate_version"):
        if ev_id.get(key) != expected_identity.get(key):
            errors.append(
                f"evidence.identity.{key}={ev_id.get(key)!r} != expected {expected_identity.get(key)!r}"
            )

    if expected_run_id is not None and evidence.get("run_id") != expected_run_id:
        errors.append(f"evidence.run_id={evidence.get('run_id')!r} != expected {expected_run_id!r}")
    if expected_run_attempt is not None and evidence.get("run_attempt") != expected_run_attempt:
        errors.append(
            f"evidence.run_attempt={evidence.get('run_attempt')!r} != expected {expected_run_attempt!r}"
        )
    if expected_dispatch_token is not None and evidence.get("dispatch_token") != expected_dispatch_token:
        errors.append(
            f"evidence.dispatch_token={evidence.get('dispatch_token')!r} != expected {expected_dispatch_token!r}"
        )

    if observed_reruns is not None and evidence.get("reruns", []) != observed_reruns:
        errors.append(f"evidence.reruns={evidence.get('reruns')!r} != observed {observed_reruns!r}")

    if not allow_reused_evidence and evidence.get("reused_from") is not None:
        errors.append("chained evidence reuse is disallowed; reused evidence must come from a full run")

    # Freshness check
    created_raw = evidence.get("created_at")
    if not isinstance(created_raw, str) or not created_raw.strip():
        errors.append("evidence.created_at is missing")
    else:
        try:
            created_dt = dt.datetime.fromisoformat(created_raw.replace("Z", "+00:00"))
            ref_now = now or dt.datetime.now(dt.timezone.utc)
            age_s = (ref_now - created_dt).total_seconds()
            if age_s < -300:
                errors.append(f"evidence.created_at ({created_raw}) is in the future")
            elif age_s > max_age_hours * 3600.0:
                errors.append(
                    f"evidence is stale: age={age_s / 3600.0:.2f}h > max_age_hours={max_age_hours}"
                )
        except ValueError as exc:
            errors.append(f"evidence.created_at invalid ISO-8601: {exc}")

    # Job results inside evidence
    jobs = evidence.get("jobs") if isinstance(evidence.get("jobs"), dict) else {}
    if evidence.get("reused_from") is None:
        for job_key in REQUIRED_GATE_JOBS:
            if jobs.get(job_key) != "success":
                errors.append(f"evidence.jobs.{job_key}={jobs.get(job_key)!r} != 'success'")

    # Perf verdicts
    pv = evidence.get("perf_verdicts") if isinstance(evidence.get("perf_verdicts"), dict) else {}
    errors.extend(_validate_perf_verdict("web", pv.get("web"), expected_sha))
    errors.extend(_validate_perf_verdict("desktop", pv.get("desktop"), expected_sha))

    # macOS capability
    errors.extend(_validate_macos_capability(evidence.get("macos_capability"), expected_sha))

    # Independent GitHub Actions API jobs verification (prevents skipped/cancelled/missing jobs)
    if observed_api_jobs is not None:
        by_name: dict[str, dict[str, Any]] = {
            str(j.get("name", "")): j for j in observed_api_jobs if isinstance(j, dict)
        }
        for prefix in REQUIRED_API_JOB_PREFIXES:
            matched = [j for name, j in by_name.items() if name == prefix or name.startswith(prefix)]
            if not matched:
                errors.append(f"GitHub Actions API jobs missing required job {prefix!r}")
                continue
            for job in matched:
                if job.get("status") != "completed" or job.get("conclusion") != "success":
                    errors.append(
                        f"GitHub Actions API job {job.get('name')!r} has status={job.get('status')!r}, "
                        f"conclusion={job.get('conclusion')!r} (must be completed/success)"
                    )

    return errors


def _gh_api_request(url: str, token: str, *, accept: str = "application/vnd.github+json") -> bytes:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": accept,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "axe-release-gate-evidence",
        },
    )
    # Artifact downloads redirect to blob storage, which rejects the token (HTTP 401): never forward it.
    req.add_unredirected_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=30) as resp:
        return resp.read()


def fetch_attempts(
    *, repo: str, run_id: int, run_attempt: int, token: str, api_base: str = "https://api.github.com", fetch_fn=_gh_api_request
) -> list[list[dict[str, Any]]]:
    """The jobs of every attempt of a run, attempt 1 first."""
    return [
        json.loads(
            fetch_fn(
                f"{api_base}/repos/{repo}/actions/runs/{run_id}/attempts/{number}/jobs?per_page=100", token
            ).decode("utf-8")
        ).get("jobs")
        or []
        for number in range(1, run_attempt + 1)
    ]


def check_reuse(
    *,
    repo: str,
    workflow_file: str,
    expected_identity: dict[str, Any],
    token: str,
    max_age_hours: float = 24.0,
    api_base: str = "https://api.github.com",
    current_run_id: int | None = None,
    fetch_fn=_gh_api_request,
) -> dict[str, Any]:
    """Search for a trustworthy equivalent completed release-gate.yml run on the exact candidate SHA."""
    candidate_sha = str(expected_identity["candidate_sha"])
    runs_url = (
        f"{api_base}/repos/{repo}/actions/workflows/{workflow_file}/runs"
        f"?head_sha={candidate_sha}&status=completed&per_page=10"
    )
    try:
        runs_payload = json.loads(fetch_fn(runs_url, token).decode("utf-8"))
    except Exception as exc:
        return {"reusable": False, "reason": f"failed to query workflow runs: {exc}"}

    runs = runs_payload.get("workflow_runs") or []
    rejections: list[str] = []

    for run in runs:
        run_id = run.get("id")
        run_attempt = run.get("run_attempt", 1)
        if current_run_id is not None and run_id == current_run_id:
            continue
        if run.get("conclusion") != "success" or run.get("head_sha") != candidate_sha:
            rejections.append(
                f"run {run_id}: conclusion={run.get('conclusion')!r}, head_sha={run.get('head_sha')!r}"
            )
            continue

        # Fetch artifacts for this run
        try:
            arts_payload = json.loads(
                fetch_fn(f"{api_base}/repos/{repo}/actions/runs/{run_id}/artifacts", token).decode("utf-8")
            )
        except Exception as exc:
            rejections.append(f"run {run_id}: failed to list artifacts: {exc}")
            continue

        art = next(
            (
                a
                for a in (arts_payload.get("artifacts") or [])
                if a.get("name") == "release-gate-evidence" and not a.get("expired")
            ),
            None,
        )
        if not art:
            rejections.append(f"run {run_id}: missing non-expired release-gate-evidence artifact")
            continue

        try:
            zip_bytes = fetch_fn(art["archive_download_url"], token)
            with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
                ev_bytes = zf.read("release-gate-evidence.json")
            evidence = json.loads(ev_bytes.decode("utf-8"))
        except Exception as exc:
            rejections.append(f"run {run_id}: failed to read release-gate-evidence.json: {exc}")
            continue

        try:
            attempts = fetch_attempts(
                repo=repo, run_id=run_id, run_attempt=run_attempt, token=token, api_base=api_base, fetch_fn=fetch_fn
            )
        except Exception as exc:
            rejections.append(f"run {run_id}: failed to list jobs: {exc}")
            continue

        reruns, errs = rerun_history(attempts, candidate_sha=candidate_sha)
        errs += validate_evidence(
            evidence,
            expected_identity=expected_identity,
            max_age_hours=max_age_hours,
            expected_run_id=int(run_id),
            expected_run_attempt=int(run_attempt),
            observed_api_jobs=attempts[-1],
            observed_reruns=reruns,
            allow_reused_evidence=False,
        )
        if not errs:
            return {
                "reusable": True,
                "reused_run_id": int(run_id),
                "reused_run_attempt": int(run_attempt),
                "evidence": evidence,
            }
        rejections.append(f"run {run_id}: {'; '.join(errs)}")

    return {
        "reusable": False,
        "reason": "no trustworthy equivalent release-gate run found",
        "rejections": rejections,
    }


def _write_github_output(path: Path | None, values: dict[str, Any]) -> None:
    if path is None:
        return
    with path.open("a", encoding="utf-8") as fh:
        for k, v in values.items():
            fh.write(f"{k}={v}\n")


def _cmd_compute_identity(args: argparse.Namespace) -> int:
    try:
        identity = compute_identity(
            repo_root=args.repo_root,
            candidate_sha=args.candidate_sha,
            expected_github_sha=args.expected_github_sha,
            mbt_seed_override=args.mbt_seed,
            seed_salt=args.seed_salt,
            verify_git_head=not args.no_verify_git_head,
        )
    except Exception as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(identity, indent=2) + "\n", encoding="utf-8")
    _write_github_output(args.github_output, identity)
    print(json.dumps(identity, indent=2))
    return 0


def _load_optional_json(path: Path | None) -> Any:
    if path is None or not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _read_reruns(args: argparse.Namespace, candidate_sha: str) -> tuple[list[dict[str, Any]], list[str]]:
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or ""
    if not (token and args.repo):
        raise ValueError("a rerun needs --repo and GITHUB_TOKEN")
    for wait_s in (5, 15, None):
        try:
            attempts = fetch_attempts(repo=args.repo, run_id=args.run_id, run_attempt=args.run_attempt, token=token)
            return rerun_history(attempts, candidate_sha=candidate_sha)
        except OSError:
            if wait_s is None:
                raise
            time.sleep(wait_s)
    raise AssertionError("unreachable")


def _cmd_build_evidence(args: argparse.Namespace) -> int:
    identity = json.loads(args.identity.read_text(encoding="utf-8"))
    reused_from = None
    web_verdict = _load_optional_json(args.web_verdict)
    desktop_verdict = _load_optional_json(args.desktop_verdict)
    macos_cap = _load_optional_json(args.macos_capability)

    if args.reused_evidence and args.reused_evidence.is_file():
        reused_ev = json.loads(args.reused_evidence.read_text(encoding="utf-8"))
        reused_from = {
            "run_id": reused_ev.get("run_id"),
            "run_attempt": reused_ev.get("run_attempt"),
            "created_at": reused_ev.get("created_at"),
            "reruns": reused_ev.get("reruns", []),
        }
        pv = reused_ev.get("perf_verdicts") or {}
        web_verdict = pv.get("web")
        desktop_verdict = pv.get("desktop")
        macos_cap = reused_ev.get("macos_capability")

    jobs = {
        "ci": args.ci_result,
        "mbt_fresh_seed": args.mbt_result,
        "electron_e2e": args.electron_result,
        "macos_probe": args.macos_result,
        "perf_gate": args.perf_result,
        "compat_n1": args.compat_result,
    }
    reruns, rerun_errors = None, []
    if args.run_attempt > 1:
        try:
            reruns, rerun_errors = _read_reruns(args, str(identity["candidate_sha"]))
        except Exception as exc:
            rerun_errors = [f"failed to read the run's earlier attempts: {exc}"]
    evidence, errors = build_evidence(
        identity=identity,
        github_sha=args.github_sha,
        run_id=args.run_id,
        run_attempt=args.run_attempt,
        event_name=args.event_name,
        workflow_ref=args.workflow_ref,
        dispatch_token=args.dispatch_token or "",
        jobs=jobs,
        web_verdict=web_verdict,
        desktop_verdict=desktop_verdict,
        macos_capability=macos_cap,
        reused_from=reused_from,
        calibration_probe_only=bool(args.calibration_probe_only),
        reruns=reruns,
        rerun_errors=rerun_errors,
    )
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(evidence, indent=2))
    if errors:
        for err in errors:
            print(f"::error::{err}", file=sys.stderr)
        return 1
    return 0


def _cmd_validate_evidence(args: argparse.Namespace) -> int:
    identity = json.loads(args.identity.read_text(encoding="utf-8"))
    evidence = _load_optional_json(args.evidence)
    api_jobs = _load_optional_json(args.api_jobs)
    errors = validate_evidence(
        evidence,
        expected_identity=identity,
        max_age_hours=args.max_age_hours,
        expected_run_id=args.expected_run_id,
        expected_run_attempt=args.expected_run_attempt,
        expected_dispatch_token=args.expected_dispatch_token,
        observed_api_jobs=api_jobs,
        allow_reused_evidence=not args.disallow_reused,
    )
    out = {"valid": len(errors) == 0, "errors": errors}
    print(json.dumps(out, indent=2))
    return 0 if not errors else 1


def _cmd_check_reuse(args: argparse.Namespace) -> int:
    identity = json.loads(args.identity.read_text(encoding="utf-8"))
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or ""
    if not token:
        res = {"reusable": False, "reason": "GITHUB_TOKEN not set"}
    else:
        res = check_reuse(
            repo=args.repo,
            workflow_file=args.workflow_file,
            expected_identity=identity,
            token=token,
            max_age_hours=args.max_age_hours,
            current_run_id=args.current_run_id,
        )

    reusable = bool(res.get("reusable"))
    if reusable and args.out_evidence:
        args.out_evidence.parent.mkdir(parents=True, exist_ok=True)
        args.out_evidence.write_text(json.dumps(res["evidence"], indent=2) + "\n", encoding="utf-8")

    _write_github_output(
        args.github_output,
        {
            "reuse_valid": "true" if reusable else "false",
            "reused_run_id": res.get("reused_run_id", ""),
            "reused_run_attempt": res.get("reused_run_attempt", ""),
        },
    )
    summary = {k: v for k, v in res.items() if k != "evidence"}
    print(json.dumps(summary, indent=2))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Release gate candidate identity & evidence helper.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_id = sub.add_parser("compute-identity")
    p_id.add_argument("--repo-root", type=Path, default=Path("."))
    p_id.add_argument("--candidate-sha", required=True)
    p_id.add_argument("--expected-github-sha", default=None)
    p_id.add_argument("--mbt-seed", default=None)
    p_id.add_argument("--seed-salt", default=None)
    p_id.add_argument("--no-verify-git-head", action="store_true")
    p_id.add_argument("--out", type=Path, default=None)
    p_id.add_argument("--github-output", type=Path, default=None)
    p_id.set_defaults(func=_cmd_compute_identity)

    p_be = sub.add_parser("build-evidence")
    p_be.add_argument("--identity", type=Path, required=True)
    p_be.add_argument("--github-sha", required=True)
    p_be.add_argument("--run-id", type=int, required=True)
    p_be.add_argument("--run-attempt", type=int, required=True)
    p_be.add_argument("--repo", default=None, help="owner/name, to read a rerun's earlier attempts")
    p_be.add_argument("--event-name", required=True)
    p_be.add_argument("--workflow-ref", required=True)
    p_be.add_argument("--dispatch-token", default="")
    p_be.add_argument("--ci-result", default="missing")
    p_be.add_argument("--mbt-result", default="missing")
    p_be.add_argument("--electron-result", default="missing")
    p_be.add_argument("--macos-result", default="missing")
    p_be.add_argument("--perf-result", default="missing")
    p_be.add_argument("--compat-result", default="missing")
    p_be.add_argument("--web-verdict", type=Path, default=None)
    p_be.add_argument("--desktop-verdict", type=Path, default=None)
    p_be.add_argument("--macos-capability", type=Path, default=None)
    p_be.add_argument("--reused-evidence", type=Path, default=None)
    p_be.add_argument("--calibration-probe-only", action="store_true")
    p_be.add_argument("--out", type=Path, required=True)
    p_be.set_defaults(func=_cmd_build_evidence)

    p_ve = sub.add_parser("validate-evidence")
    p_ve.add_argument("--identity", type=Path, required=True)
    p_ve.add_argument("--evidence", type=Path, required=True)
    p_ve.add_argument("--api-jobs", type=Path, default=None)
    p_ve.add_argument("--max-age-hours", type=float, default=24.0)
    p_ve.add_argument("--expected-run-id", type=int, default=None)
    p_ve.add_argument("--expected-run-attempt", type=int, default=None)
    p_ve.add_argument("--expected-dispatch-token", default=None)
    p_ve.add_argument("--disallow-reused", action="store_true")
    p_ve.set_defaults(func=_cmd_validate_evidence)

    p_cr = sub.add_parser("check-reuse")
    p_cr.add_argument("--repo", required=True)
    p_cr.add_argument("--workflow-file", default="release-gate.yml")
    p_cr.add_argument("--identity", type=Path, required=True)
    p_cr.add_argument("--max-age-hours", type=float, default=24.0)
    p_cr.add_argument("--current-run-id", type=int, default=None)
    p_cr.add_argument("--out-evidence", type=Path, default=None)
    p_cr.add_argument("--github-output", type=Path, default=None)
    p_cr.set_defaults(func=_cmd_check_reuse)

    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
