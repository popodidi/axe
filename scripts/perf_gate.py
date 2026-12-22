#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Portable, noise-aware performance baseline comparator and release-gate verdict generator.

Independently portable OSS helper (Python 3.11+ stdlib only) supporting:
  - `compare`: Compare a profiling run's manifest.json (and optional cycles-and-idle.json)
    against a same-environment baseline.json and emit a sanitized verdict.json.
  - `summarize`: Produce summary.json and update checkpoint.json from observations.jsonl
    and control.jsonl when running in self-contained gate mode.
  - `retake-eligible`: Exit 0 only when a verdict.json is `blocked_invalid` solely because
    the profiler's discovery overhead exceeded the baseline maximum (no other validity
    error and no blocking regression), so a gate may retake that measurement once.

Design invariants:
  1. Pure numeric comparison NEVER infers causal proof: `comparison_evidence` (numeric
     threshold result) and `attribution_status` (proven/correlated_not_proven/unknown)
     are strictly separated. Only regressions backed by a confirmed `proven` finding
     with valid `source_locators` yield `fail_proven`; all other repeatable regressions
     yield `fail_escalate`.
  2. Missing, unavailable, budget-exhausted, cross-environment, or high-overhead runs
     fail closed as `blocked_invalid` (never treated as pass).
  3. Small-sample guardrails (n < 30): median, IQR, min-max only (never p99).
  4. Public-CI hygiene: verdict.json contains only sanitized aggregate metrics and
     repo-relative source locators (zero raw traces, heaps, or private fixtures).

Exit codes for `compare`:
  0 = pass
  1 = fail_proven
  2 = fail_escalate
  3 = blocked_invalid
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "0.2.0"

EXIT_CODES = {
    "pass": 0,
    "fail_proven": 1,
    "fail_escalate": 2,
    "blocked_invalid": 3,
}

SOFTWARE_GPU_RE = re.compile(r"swiftshader|llvmpipe|software|xvfb|none|unavailable", re.IGNORECASE)


def _quantile(sorted_vals: list[float], q: float) -> float:
    n = len(sorted_vals)
    if n == 0:
        raise ValueError("cannot compute quantile of empty list")
    if n == 1:
        return float(sorted_vals[0])
    pos = q * (n - 1)
    lo = int(pos)
    hi = min(lo + 1, n - 1)
    frac = pos - lo
    return float(sorted_vals[lo] + frac * (sorted_vals[hi] - sorted_vals[lo]))


def compute_stats(values: list[float]) -> dict[str, Any]:
    """Compute median, IQR, min, max, sample_n. Never emits p99 when sample_n < 30."""
    if not values:
        raise ValueError("compute_stats requires at least one sample")
    sv = sorted(float(v) for v in values)
    stats: dict[str, Any] = {
        "median": round(_quantile(sv, 0.5), 3),
        "iqr": [round(_quantile(sv, 0.25), 3), round(_quantile(sv, 0.75), 3)],
        "min": round(sv[0], 3),
        "max": round(sv[-1], 3),
        "sample_n": len(sv),
    }
    if len(sv) >= 30:
        stats["p99"] = round(_quantile(sv, 0.99), 3)
    return stats


def classify_gpu_backend(gpu_backend: str) -> str:
    if not isinstance(gpu_backend, str) or not gpu_backend.strip():
        return "unknown"
    return "software" if SOFTWARE_GPU_RE.search(gpu_backend) else "hardware"


def _is_non_empty_str(val: Any) -> bool:
    return isinstance(val, str) and bool(val.strip())


def _is_valid_locator(loc: Any) -> bool:
    if not isinstance(loc, dict):
        return False
    for key in ("repo", "commit", "path", "source_map_status"):
        if not _is_non_empty_str(loc.get(key)):
            return False
    lines = loc.get("lines")
    return (
        isinstance(lines, list)
        and len(lines) == 2
        and all(isinstance(x, int) and x >= 1 for x in lines)
        and lines[0] <= lines[1]
    )


def _linear_slope(xs: list[float], ys: list[float]) -> float:
    n = len(xs)
    if n < 2:
        return 0.0
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    den = sum((x - mx) ** 2 for x in xs)
    return 0.0 if den == 0 else num / den


def extract_candidate_metrics(
    manifest: dict[str, Any],
    cycles_idle: dict[str, Any] | None = None,
) -> dict[str, dict[str, Any]]:
    """Extract normalized metric values and availability from manifest + optional cycles/idle JSON.

    Supports both direct `manifest["metrics"]` (explicit measured summary map) and derived
    metrics from `cycles-and-idle.json` + `manifest["metric_availability"]`.
    """
    out: dict[str, dict[str, Any]] = {}

    # 1. Start from metric_availability so unavailable metrics keep their honest status/reason.
    ma = manifest.get("metric_availability")
    if isinstance(ma, dict):
        for key, entry in ma.items():
            if not isinstance(entry, dict):
                continue
            status = entry.get("status", "unavailable")
            out[key] = {
                "status": status,
                "unit": entry.get("unit", ""),
                "reason": entry.get("reason", ""),
                "median": None,
                "stats": None,
                "repeatability": None,
            }

    # 2. Fold in explicit `manifest["metrics"]` if present (canonical structured measurements).
    explicit = manifest.get("metrics")
    if isinstance(explicit, dict):
        for key, entry in explicit.items():
            if not isinstance(entry, dict):
                continue
            status = entry.get("status", "available")
            if status == "unavailable":
                out[key] = {
                    "status": "unavailable",
                    "unit": entry.get("unit", out.get(key, {}).get("unit", "")),
                    "reason": entry.get("reason", out.get(key, {}).get("reason", "unavailable")),
                    "median": None,
                    "stats": None,
                    "repeatability": None,
                }
                continue
            stats = entry.get("stats") if isinstance(entry.get("stats"), dict) else None
            median = entry.get("median")
            if median is None and isinstance(stats, dict):
                median = stats.get("median")
            if isinstance(median, (int, float)):
                out[key] = {
                    "status": status,
                    "unit": entry.get("unit", out.get(key, {}).get("unit", "")),
                    "reason": entry.get("reason", ""),
                    "median": float(median),
                    "stats": stats,
                    "repeatability": entry.get("repeatability") if isinstance(entry.get("repeatability"), dict) else None,
                }

    # 3. Derive standard metrics from cycles-and-idle.json when not already provided explicitly.
    if isinstance(cycles_idle, dict):
        cycles = cycles_idle.get("cycles")
        if isinstance(cycles, list):
            steady = [c for c in cycles if isinstance(c, dict) and not c.get("warmup")]
            if len(steady) >= 2 and "post_gc_heap_slope_kb" not in (explicit or {}):
                xs = [float(c.get("cycle", idx)) for idx, c in enumerate(steady)]
                ys = [float(c.get("js_heap_used_bytes", 0)) / 1024.0 for c in steady]
                slope = round(_linear_slope(xs, ys), 3)
                out["post_gc_heap_slope_kb"] = {
                    "status": "available",
                    "unit": "kb_per_cycle",
                    "reason": "",
                    "median": slope,
                    "stats": {"median": slope, "iqr": [slope, slope], "min": slope, "max": slope, "sample_n": len(steady)},
                    "repeatability": None,
                }

        idle = cycles_idle.get("idle")
        if isinstance(idle, dict) and "idle_cpu_pct" not in (explicit or {}):
            idle_val = idle.get("task_cpu_pct_1core")
            if idle_val is None:
                idle_val = idle.get("renderer_cdp_task_cpu_pct_1core")
            if isinstance(idle_val, (int, float)):
                val = round(float(idle_val), 3)
                out["idle_cpu_pct"] = {
                    "status": "available",
                    "unit": "pct_of_1_core",
                    "reason": "",
                    "median": val,
                    "stats": {"median": val, "iqr": [val, val], "min": val, "max": val, "sample_n": 1},
                    "repeatability": None,
                }

        main_ipc = cycles_idle.get("main_loop_and_ipc")
        if isinstance(main_ipc, dict):
            drift = main_ipc.get("main_loop_drift_ms")
            if isinstance(drift, dict) and isinstance(drift.get("median"), (int, float)) and "main_loop_drift_ms" not in (explicit or {}):
                out["main_loop_drift_ms"] = {
                    "status": "available",
                    "unit": "ms",
                    "reason": "",
                    "median": float(drift["median"]),
                    "stats": drift,
                    "repeatability": main_ipc.get("main_loop_repeatability"),
                }
            ipc = main_ipc.get("ipc_local_batch_ms")
            if isinstance(ipc, dict) and isinstance(ipc.get("median"), (int, float)) and "ipc_local_batch_ms" not in (explicit or {}):
                out["ipc_local_batch_ms"] = {
                    "status": "available",
                    "unit": "ms",
                    "reason": "",
                    "median": float(ipc["median"]),
                    "stats": ipc,
                    "repeatability": main_ipc.get("ipc_repeatability"),
                }

    return out


def _match_finding_attribution(
    metric_key: str,
    findings: list[dict[str, Any]],
    min_rep_ratio: float,
) -> tuple[str, list[dict[str, Any]]]:
    """Resolve attribution status from manifest findings without inferring causality from numbers.

    Returns (attribution_status, valid_source_locators).
    """
    metric_categories: dict[str, set[str]] = {
        "loaf_blocking": {"rendering_input_delay"},
        "renderer_loaf_ms": {"rendering_input_delay"},
        "renderer_revisit_script_ms": {"rendering_input_delay"},
        "input_delay": {"rendering_input_delay"},
        "input_delay_ms": {"rendering_input_delay"},
        "idle_cpu_pct": {"idle_cpu"},
        "post_gc_heap_slope_kb": {"memory_retention"},
        "main_loop_drift_ms": {"main_loop_stall", "ipc_serialization"},
        "ipc_local_batch_ms": {"ipc_serialization", "main_loop_stall"},
    }
    expected_cats = metric_categories.get(metric_key, {metric_key})

    matched: list[dict[str, Any]] = []
    for f in findings:
        if not isinstance(f, dict):
            continue
        f_metric = f.get("metric")
        f_cat = f.get("category")
        if f_metric == metric_key or (f_metric is None and f_cat in expected_cats):
            matched.append(f)

    if not matched:
        return "unknown", []

    proven_locators: list[dict[str, Any]] = []
    saw_correlated = False
    for f in matched:
        attr = f.get("attribution_status")
        rep = f.get("repeatability")
        rep_ok = True
        if isinstance(rep, dict):
            att = rep.get("attempted", 0)
            repro = rep.get("reproduced", 0)
            if isinstance(att, int) and att > 0 and isinstance(repro, int):
                rep_ok = (repro / att) >= min_rep_ratio
        if attr == "proven" and rep_ok:
            locs = [loc for loc in (f.get("source_locators") or []) if _is_valid_locator(loc)]
            if locs:
                proven_locators.extend(locs)
        elif attr == "correlated_not_proven":
            saw_correlated = True

    if proven_locators:
        return "proven", proven_locators
    if saw_correlated:
        return "correlated_not_proven", []
    return "unknown", []


def validate_baseline(baseline: Any) -> list[str]:
    """Validate baseline.json schema."""
    errors: list[str] = []
    if not isinstance(baseline, dict):
        return ["baseline root must be a JSON object"]
    if baseline.get("schema_version") != SCHEMA_VERSION:
        errors.append(f"baseline.schema_version must be {SCHEMA_VERSION!r}")
    for k in ("baseline_id", "adapter_id"):
        if not _is_non_empty_str(baseline.get(k)):
            errors.append(f"baseline.{k} must be a non-empty string")
    hp = baseline.get("host_profile")
    if not isinstance(hp, dict):
        errors.append("baseline.host_profile must be an object")
    else:
        for k in ("os", "window_visibility"):
            if not _is_non_empty_str(hp.get(k)):
                errors.append(f"baseline.host_profile.{k} must be a non-empty string")
        if hp.get("gpu_backend_class") not in {"hardware", "software"}:
            errors.append("baseline.host_profile.gpu_backend_class must be 'hardware' or 'software'")
    prov = baseline.get("provenance")
    if not isinstance(prov, dict):
        errors.append("baseline.provenance must be an object")
    else:
        for k in ("target_repo", "target_commit", "calibrated_at"):
            if not _is_non_empty_str(prov.get(k)):
                errors.append(f"baseline.provenance.{k} must be a non-empty string")
        if not isinstance(prov.get("sample_runs"), int) or prov["sample_runs"] < 1:
            errors.append("baseline.provenance.sample_runs must be a positive integer")
    metrics = baseline.get("metrics")
    if not isinstance(metrics, dict) or not metrics:
        errors.append("baseline.metrics must be a non-empty object")
    else:
        for mkey, spec in metrics.items():
            if not isinstance(spec, dict):
                errors.append(f"baseline.metrics.{mkey} must be an object")
                continue
            status = spec.get("status")
            if status not in {"blocking", "informational", "unavailable"}:
                errors.append(f"baseline.metrics.{mkey}.status invalid ({status!r})")
            if not _is_non_empty_str(spec.get("unit")):
                errors.append(f"baseline.metrics.{mkey}.unit must be a non-empty string")
            if status == "unavailable":
                if not _is_non_empty_str(spec.get("reason")):
                    errors.append(f"baseline.metrics.{mkey}: unavailable status requires non-empty reason")
            else:
                if not isinstance(spec.get("baseline_median"), (int, float)):
                    errors.append(f"baseline.metrics.{mkey}.baseline_median must be numeric")
                if not isinstance(spec.get("abs_delta_threshold"), (int, float)) or spec["abs_delta_threshold"] < 0:
                    errors.append(f"baseline.metrics.{mkey}.abs_delta_threshold must be a non-negative number")
                if not isinstance(spec.get("rel_delta_pct"), (int, float)) or spec["rel_delta_pct"] < 0:
                    errors.append(f"baseline.metrics.{mkey}.rel_delta_pct must be a non-negative number")
    return errors


def evaluate_hosted_calibration(baseline: dict[str, Any]) -> dict[str, Any]:
    """Check whether baseline.json carries measured multi-run hosted-runner calibration."""
    prov = baseline.get("provenance") if isinstance(baseline.get("provenance"), dict) else {}
    cal_status = str(prov.get("calibration_status", "unspecified"))
    cal_env = str(prov.get("calibration_environment", "unspecified"))
    sample_runs = prov.get("sample_runs")
    min_req = prov.get("min_required_calibration_runs", 3)
    if not isinstance(min_req, int) or min_req < 3:
        min_req = 3

    errors: list[str] = []
    if cal_status != "calibrated_hosted":
        errors.append(
            f"baseline provenance.calibration_status={cal_status!r} (must be 'calibrated_hosted' to clear hosted release)"
        )
    if cal_env != "github-hosted-ubuntu-latest":
        errors.append(
            f"baseline provenance.calibration_environment={cal_env!r} "
            "(must be 'github-hosted-ubuntu-latest' to clear hosted release)"
        )
    if not isinstance(sample_runs, int) or sample_runs < min_req:
        errors.append(
            f"baseline provenance.sample_runs={sample_runs!r} < required minimum {min_req} hosted calibration runs"
        )
    return {
        "calibration_status": cal_status,
        "calibration_environment": cal_env,
        "sample_runs": sample_runs if isinstance(sample_runs, int) else 0,
        "min_required_calibration_runs": min_req,
        "hosted_calibration_valid": len(errors) == 0,
        "errors": errors,
    }


def compare_against_baseline(
    manifest: Any,
    baseline: Any,
    *,
    cycles_idle: dict[str, Any] | None = None,
    require_hosted_calibration: bool = False,
) -> dict[str, Any]:
    """Compare candidate manifest against baseline and produce a sanitized verdict.json dict."""
    now = dt.datetime.now(dt.timezone.utc).isoformat()
    validity_errors: list[str] = []

    b_errors = validate_baseline(baseline)
    if b_errors:
        validity_errors.extend(b_errors)

    manifest_ok = isinstance(manifest, dict) and manifest.get("schema_version") == SCHEMA_VERSION
    if not manifest_ok:
        validity_errors.append(f"candidate manifest missing or schema_version != {SCHEMA_VERSION!r}")

    if validity_errors and (not isinstance(manifest, dict) or not isinstance(baseline, dict)):
        return {
            "schema_version": SCHEMA_VERSION,
            "generated_at": now,
            "verdict": "blocked_invalid",
            "exit_code": EXIT_CODES["blocked_invalid"],
            "provenance": {},
            "environment_match": {"valid": False, "candidate": {}, "baseline": {}, "mismatches": validity_errors},
            "validity_checks": {
                "manifest_valid": manifest_ok,
                "budget_ok": False,
                "synthetic_ok": False,
                "overhead_ok": False,
                "hosted_calibration_valid": False,
                "require_hosted_calibration": require_hosted_calibration,
                "discovery_overhead_pct": None,
                "max_discovery_overhead_pct": 15.0,
                "errors": validity_errors,
            },
            "calibration_check": {
                "calibration_status": "invalid",
                "calibration_environment": "invalid",
                "sample_runs": 0,
                "min_required_calibration_runs": 3,
                "hosted_calibration_valid": False,
                "errors": validity_errors,
            },
            "comparisons": [],
            "summary": {
                "blocking_passed": 0,
                "blocking_regressed_proven": 0,
                "blocking_regressed_unproven": 0,
                "blocking_unavailable_or_missing": 0,
                "informational_count": 0,
                "noise_dismissed_count": 0,
            },
            "sanitized": True,
        }

    policy = baseline.get("policy") if isinstance(baseline.get("policy"), dict) else {}
    max_overhead_pct = float(policy.get("max_discovery_overhead_pct", 15.0))
    min_rep_ratio = float(policy.get("min_repeatability_ratio", 0.6))
    min_rep_attempts = int(policy.get("min_repeatability_attempts", 3))
    allow_synthetic = bool(policy.get("allow_synthetic_candidate", False))

    prov = manifest.get("provenance") if isinstance(manifest.get("provenance"), dict) else {}
    wl = manifest.get("workload") if isinstance(manifest.get("workload"), dict) else {}
    env = manifest.get("environment") if isinstance(manifest.get("environment"), dict) else {}
    bo = manifest.get("budgets_and_overhead") if isinstance(manifest.get("budgets_and_overhead"), dict) else {}
    b_hp = baseline.get("host_profile") if isinstance(baseline.get("host_profile"), dict) else {}
    b_prov = baseline.get("provenance") if isinstance(baseline.get("provenance"), dict) else {}

    # Budget & synthetic checks
    budget_status = manifest.get("budget_status")
    budget_ok = budget_status == "ok"
    if not budget_ok:
        validity_errors.append(f"candidate budget_status is {budget_status!r} (must be 'ok')")

    is_synthetic = manifest.get("synthetic")
    synthetic_ok = isinstance(is_synthetic, bool) and (allow_synthetic or not is_synthetic)
    if not synthetic_ok:
        validity_errors.append("candidate manifest has synthetic=true (disallowed by baseline policy)")

    # Control overhead check
    ov = bo.get("overhead_vs_control_pct") if isinstance(bo.get("overhead_vs_control_pct"), dict) else {}
    disc_overhead = ov.get("discovery")
    overhead_ok = isinstance(disc_overhead, (int, float)) and float(disc_overhead) <= max_overhead_pct
    if not isinstance(disc_overhead, (int, float)):
        validity_errors.append("candidate discovery overhead_vs_control_pct is missing/null (control pass required)")
    elif float(disc_overhead) > max_overhead_pct:
        validity_errors.append(
            f"candidate discovery overhead ({disc_overhead}%) exceeds max allowed ({max_overhead_pct}%)"
        )

    # Same-environment & adapter validity
    cand_gpu_class = classify_gpu_backend(str(env.get("gpu_backend", "")))
    env_mismatches: list[str] = []
    if wl.get("adapter") != baseline.get("adapter_id"):
        env_mismatches.append(f"adapter mismatch: candidate={wl.get('adapter')!r} vs baseline={baseline.get('adapter_id')!r}")
    if env.get("os") != b_hp.get("os"):
        env_mismatches.append(f"os mismatch: candidate={env.get('os')!r} vs baseline={b_hp.get('os')!r}")
    if cand_gpu_class != b_hp.get("gpu_backend_class"):
        env_mismatches.append(
            f"gpu_backend_class mismatch: candidate={cand_gpu_class!r} ({env.get('gpu_backend')!r}) "
            f"vs baseline={b_hp.get('gpu_backend_class')!r}"
        )
    if env.get("window_visibility") != b_hp.get("window_visibility"):
        env_mismatches.append(
            f"window_visibility mismatch: candidate={env.get('window_visibility')!r} "
            f"vs baseline={b_hp.get('window_visibility')!r}"
        )
    if env_mismatches:
        validity_errors.extend(env_mismatches)

    # Hosted-runner calibration guard (fail closed on provisional/local/single-run baselines when required)
    cal_check = evaluate_hosted_calibration(baseline)
    hosted_cal_valid = bool(cal_check["hosted_calibration_valid"])
    if require_hosted_calibration and not hosted_cal_valid:
        validity_errors.extend(cal_check["errors"])

    # Small-sample p99 violation check on candidate metrics/findings
    findings = manifest.get("findings") if isinstance(manifest.get("findings"), list) else []
    for idx, f in enumerate(findings):
        if isinstance(f, dict):
            for sfield in ("discovery_impact_ms", "diagnostic_timing_ms"):
                sb = f.get(sfield)
                if isinstance(sb, dict) and isinstance(sb.get("sample_n"), int) and sb["sample_n"] < 30 and "p99" in sb:
                    validity_errors.append(f"findings[{idx}].{sfield}: forbidden p99 for sample_n={sb['sample_n']}")

    cand_metrics = extract_candidate_metrics(manifest, cycles_idle=cycles_idle)
    comparisons: list[dict[str, Any]] = []

    blocking_passed = 0
    blocking_regressed_proven = 0
    blocking_regressed_unproven = 0
    blocking_unavailable_or_missing = 0
    informational_count = 0
    noise_dismissed_count = 0

    for mkey, spec in (baseline.get("metrics") or {}).items():
        if not isinstance(spec, dict):
            continue
        policy_status = spec.get("status", "blocking")
        unit = str(spec.get("unit", ""))
        cand = cand_metrics.get(mkey)

        if policy_status == "unavailable":
            comparisons.append(
                {
                    "metric": mkey,
                    "policy_status": "unavailable",
                    "candidate_status": cand["status"] if cand else "unavailable",
                    "unit": unit,
                    "baseline_median": None,
                    "candidate_median": None,
                    "candidate_stats": None,
                    "effective_ceiling": None,
                    "delta_abs": None,
                    "delta_pct": None,
                    "repeatability": None,
                    "comparison_evidence": "unavailable",
                    "attribution_status": "not_applicable",
                    "source_locators": [],
                    "reason": str(spec.get("reason", "expected unavailable on this host profile")),
                }
            )
            continue

        b_med = float(spec["baseline_median"])
        abs_thresh = float(spec["abs_delta_threshold"])
        rel_pct = float(spec["rel_delta_pct"])
        noise_floor = float(spec.get("noise_floor", 0.0))
        min_sample_n = int(spec.get("min_sample_n", 1))
        allowed_delta = max(abs_thresh, abs(b_med) * (rel_pct / 100.0))
        ceiling = round(max(b_med + allowed_delta, noise_floor), 3)

        if cand is None or cand.get("status") in {"unavailable", "missing"} or cand.get("median") is None:
            c_status = "missing" if cand is None else str(cand.get("status", "unavailable"))
            reason = (
                cand.get("reason")
                if cand and _is_non_empty_str(cand.get("reason"))
                else f"required metric {mkey!r} is {c_status} in candidate run"
            )
            if policy_status == "blocking":
                blocking_unavailable_or_missing += 1
            else:
                informational_count += 1
            comparisons.append(
                {
                    "metric": mkey,
                    "policy_status": policy_status,
                    "candidate_status": c_status,
                    "unit": unit,
                    "baseline_median": b_med,
                    "candidate_median": None,
                    "candidate_stats": None,
                    "effective_ceiling": ceiling,
                    "delta_abs": None,
                    "delta_pct": None,
                    "repeatability": None,
                    "comparison_evidence": "unavailable" if c_status == "unavailable" else "missing",
                    "attribution_status": "not_applicable",
                    "source_locators": [],
                    "reason": reason,
                }
            )
            continue

        c_med = float(cand["median"])
        c_stats = cand.get("stats")
        if isinstance(c_stats, dict) and isinstance(c_stats.get("sample_n"), int):
            if c_stats["sample_n"] < 30 and "p99" in c_stats:
                validity_errors.append(f"metric {mkey!r}: forbidden p99 for sample_n={c_stats['sample_n']}")
            if policy_status == "blocking" and c_stats["sample_n"] < min_sample_n:
                blocking_unavailable_or_missing += 1
                comparisons.append(
                    {
                        "metric": mkey,
                        "policy_status": policy_status,
                        "candidate_status": "partial",
                        "unit": unit,
                        "baseline_median": b_med,
                        "candidate_median": c_med,
                        "candidate_stats": c_stats,
                        "effective_ceiling": ceiling,
                        "delta_abs": round(c_med - b_med, 3),
                        "delta_pct": round(((c_med - b_med) / b_med) * 100.0, 2) if b_med > 0 else None,
                        "repeatability": cand.get("repeatability"),
                        "comparison_evidence": "missing",
                        "attribution_status": "not_applicable",
                        "source_locators": [],
                        "reason": f"insufficient sample_n={c_stats['sample_n']} < min_sample_n={min_sample_n}",
                    }
                )
                continue

        delta_abs = round(c_med - b_med, 3)
        delta_pct = round(((c_med - b_med) / b_med) * 100.0, 2) if b_med > 0 else None
        rep = cand.get("repeatability")

        exceeded = c_med > ceiling
        if policy_status == "informational":
            informational_count += 1
            comparisons.append(
                {
                    "metric": mkey,
                    "policy_status": "informational",
                    "candidate_status": cand["status"],
                    "unit": unit,
                    "baseline_median": b_med,
                    "candidate_median": c_med,
                    "candidate_stats": c_stats,
                    "effective_ceiling": ceiling,
                    "delta_abs": delta_abs,
                    "delta_pct": delta_pct,
                    "repeatability": rep,
                    "comparison_evidence": "informational_only",
                    "attribution_status": "not_applicable",
                    "source_locators": [],
                    "reason": "informational metric recorded without blocking",
                }
            )
            continue

        if not exceeded:
            blocking_passed += 1
            comparisons.append(
                {
                    "metric": mkey,
                    "policy_status": "blocking",
                    "candidate_status": cand["status"],
                    "unit": unit,
                    "baseline_median": b_med,
                    "candidate_median": c_med,
                    "candidate_stats": c_stats,
                    "effective_ceiling": ceiling,
                    "delta_abs": delta_abs,
                    "delta_pct": delta_pct,
                    "repeatability": rep,
                    "comparison_evidence": "within_threshold",
                    "attribution_status": "not_applicable",
                    "source_locators": [],
                    "reason": f"candidate median {c_med} <= effective ceiling {ceiling}",
                }
            )
            continue

        # Exceeded ceiling: check repeatability before classifying as confirmed regression vs noise.
        repeatable = True
        if isinstance(rep, dict):
            att = rep.get("attempted", 0)
            repro = rep.get("reproduced", 0)
            if isinstance(att, int) and att >= min_rep_attempts and isinstance(repro, int):
                repeatable = (repro / att) >= min_rep_ratio

        if not repeatable:
            noise_dismissed_count += 1
            blocking_passed += 1
            comparisons.append(
                {
                    "metric": mkey,
                    "policy_status": "blocking",
                    "candidate_status": cand["status"],
                    "unit": unit,
                    "baseline_median": b_med,
                    "candidate_median": c_med,
                    "candidate_stats": c_stats,
                    "effective_ceiling": ceiling,
                    "delta_abs": delta_abs,
                    "delta_pct": delta_pct,
                    "repeatability": rep,
                    "comparison_evidence": "regressed_unconfirmed_noise",
                    "attribution_status": "not_applicable",
                    "source_locators": [],
                    "reason": (
                        f"exceeded ceiling {ceiling} but failed repeatability "
                        f"({rep.get('reproduced')}/{rep.get('attempted')} < {min_rep_ratio:.0%})"
                    ),
                }
            )
            continue

        # Repeatable regression: look up attribution separately (NEVER infer proven from numbers).
        attr_status, locators = _match_finding_attribution(mkey, findings, min_rep_ratio)
        if attr_status == "proven":
            blocking_regressed_proven += 1
        else:
            blocking_regressed_unproven += 1
        comparisons.append(
            {
                "metric": mkey,
                "policy_status": "blocking",
                "candidate_status": cand["status"],
                "unit": unit,
                "baseline_median": b_med,
                "candidate_median": c_med,
                "candidate_stats": c_stats,
                "effective_ceiling": ceiling,
                "delta_abs": delta_abs,
                "delta_pct": delta_pct,
                "repeatability": rep,
                "comparison_evidence": "regressed_repeatable",
                "attribution_status": attr_status,
                "source_locators": locators,
                "reason": (
                    f"repeatable regression: candidate median {c_med} > effective ceiling {ceiling} "
                    f"(attribution={attr_status})"
                ),
            }
        )

    # Final verdict selection
    if validity_errors or blocking_unavailable_or_missing > 0:
        verdict = "blocked_invalid"
    elif blocking_regressed_unproven > 0:
        verdict = "fail_escalate"
    elif blocking_regressed_proven > 0:
        verdict = "fail_proven"
    else:
        verdict = "pass"

    return {
        "schema_version": SCHEMA_VERSION,
        "generated_at": now,
        "verdict": verdict,
        "exit_code": EXIT_CODES[verdict],
        "provenance": {
            "run_id": manifest.get("run_id", ""),
            "target_repo": prov.get("target_repo", ""),
            "target_commit": prov.get("target_commit", ""),
            "adapter_id": wl.get("adapter", ""),
            "adapter_revision": prov.get("adapter_revision", ""),
            "baseline_id": baseline.get("baseline_id", ""),
            "baseline_commit": b_prov.get("target_commit", ""),
        },
        "environment_match": {
            "valid": len(env_mismatches) == 0,
            "candidate": {
                "os": env.get("os", ""),
                "gpu_backend": env.get("gpu_backend", ""),
                "gpu_backend_class": cand_gpu_class,
                "window_visibility": env.get("window_visibility", ""),
                "cpu_cores_logical": env.get("cpu_cores_logical"),
            },
            "baseline": {
                "os": b_hp.get("os", ""),
                "gpu_backend_class": b_hp.get("gpu_backend_class", ""),
                "window_visibility": b_hp.get("window_visibility", ""),
            },
            "mismatches": env_mismatches,
        },
        "validity_checks": {
            "manifest_valid": manifest_ok,
            "budget_ok": budget_ok,
            "synthetic_ok": synthetic_ok,
            "overhead_ok": overhead_ok,
            "hosted_calibration_valid": hosted_cal_valid,
            "require_hosted_calibration": require_hosted_calibration,
            "discovery_overhead_pct": disc_overhead,
            "max_discovery_overhead_pct": max_overhead_pct,
            "errors": validity_errors,
        },
        "calibration_check": cal_check,
        "comparisons": comparisons,
        "summary": {
            "blocking_passed": blocking_passed,
            "blocking_regressed_proven": blocking_regressed_proven,
            "blocking_regressed_unproven": blocking_regressed_unproven,
            "blocking_unavailable_or_missing": blocking_unavailable_or_missing,
            "informational_count": informational_count,
            "noise_dismissed_count": noise_dismissed_count,
        },
        "sanitized": True,
    }


def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    if not path.is_file():
        return rows
    for line_no, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw.strip()
        if not line:
            continue
        obj = json.loads(line)
        if isinstance(obj, dict):
            rows.append(obj)
    return rows


def _is_warmup(row: dict[str, Any], warmup_s: float, warmup_iters: int) -> bool:
    if row.get("warmup") is True:
        return True
    it = row.get("iter")
    if isinstance(it, int) and it < warmup_iters:
        return True
    ts_ms = row.get("ts_ms")
    if isinstance(ts_ms, (int, float)) and ts_ms < warmup_s * 1000.0:
        return True
    return False


def summarize_observations(
    observations: list[dict[str, Any]],
    control_rows: list[dict[str, Any]],
    *,
    run_id: str,
    warmup_s: float = 0.0,
    warmup_iters: int = 2,
    max_candidates: int = 5,
) -> dict[str, Any]:
    """Self-contained triage summarizer for gate mode (no external skill directory required)."""
    warmup_discarded = 0
    steady_rows: list[dict[str, Any]] = []
    warmup_crossings: list[dict[str, Any]] = []

    for row in observations:
        val = row.get("value_ms", row.get("value"))
        thresh = row.get("threshold_ms", row.get("threshold"))
        crossed = isinstance(val, (int, float)) and isinstance(thresh, (int, float)) and val > thresh
        if _is_warmup(row, warmup_s, warmup_iters):
            warmup_discarded += 1
            if crossed:
                warmup_crossings.append(row)
        else:
            steady_rows.append(row)

    clusters: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for row in steady_rows:
        val = row.get("value_ms", row.get("value"))
        thresh = row.get("threshold_ms", row.get("threshold"))
        if not (isinstance(val, (int, float)) and isinstance(thresh, (int, float)) and val > thresh):
            continue
        category = str(row.get("category", "uncategorized"))
        signature = str(row.get("signature") or row.get("frame") or row.get("action_id") or "unknown")
        clusters[(category, signature)].append(row)

    candidates: list[dict[str, Any]] = []
    dismissed: list[dict[str, Any]] = []
    for (category, signature), items in clusters.items():
        vals = [float(i.get("value_ms", i.get("value"))) for i in items]
        stats = compute_stats(vals)
        entry = {
            "category": category,
            "signature": signature,
            "occurrences": len(items),
            "stats_ms": stats,
            "affected_actions": sorted({str(i["action_id"]) for i in items if i.get("action_id")}),
            "background_only": all(bool(i.get("is_background")) for i in items),
            "impact_score": round(stats["median"] * len(items), 3),
        }
        if len(items) == 1 and not any(i.get("force_keep") for i in items):
            entry["dismiss_reason"] = "single non-repeating steady-state heuristic crossing"
            dismissed.append(entry)
        else:
            candidates.append(entry)

    if warmup_crossings:
        dismissed.append(
            {
                "category": "warmup",
                "signature": "warmup_window_crossings",
                "occurrences": len(warmup_crossings),
                "dismiss_reason": f"discarded inside warmup window (first {warmup_iters} iters / {warmup_s}s)",
            }
        )

    candidates.sort(key=lambda c: (-c["impact_score"], -c["occurrences"], c["signature"]))
    selected = candidates[:max_candidates]
    for idx, cand in enumerate(selected, start=1):
        cand["candidate_id"] = f"C-{idx:03d}"

    ctrl_vals = [
        float(r.get("value_ms", r.get("value")))
        for r in control_rows
        if not _is_warmup(r, warmup_s, warmup_iters) and isinstance(r.get("value_ms", r.get("value")), (int, float))
    ]
    disc_vals = [
        float(r.get("value_ms", r.get("value")))
        for r in steady_rows
        if isinstance(r.get("value_ms", r.get("value")), (int, float))
    ]
    overhead_disc: float | None = None
    if ctrl_vals and disc_vals:
        ctrl_med = compute_stats(ctrl_vals)["median"]
        if ctrl_med > 0:
            overhead_disc = round(((compute_stats(disc_vals)["median"] - ctrl_med) / ctrl_med) * 100.0, 2)

    return {
        "schema_version": SCHEMA_VERSION,
        "run_id": run_id,
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "budget_status": "ok",
        "budget_note": "",
        "warmup_discarded_count": warmup_discarded,
        "steady_observation_count": len(steady_rows),
        "candidate_clusters_total": len(candidates),
        "selected_candidates": selected,
        "dismissed_crossings": dismissed,
        "overhead_vs_control_pct": {"discovery": overhead_disc, "diagnostic": None},
    }


def _cmd_compare(args: argparse.Namespace) -> int:
    try:
        manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    except Exception as exc:
        verdict = compare_against_baseline(None, {})
        verdict["validity_checks"]["errors"].append(f"failed to read manifest: {exc}")
        _emit_verdict(verdict, args.out)
        return EXIT_CODES["blocked_invalid"]

    try:
        baseline = json.loads(args.baseline.read_text(encoding="utf-8"))
    except Exception as exc:
        verdict = compare_against_baseline(manifest, None)
        verdict["validity_checks"]["errors"].append(f"failed to read baseline: {exc}")
        _emit_verdict(verdict, args.out)
        return EXIT_CODES["blocked_invalid"]

    cycles_idle = None
    ci_path = args.cycles_idle
    if ci_path is None:
        default_ci = args.manifest.parent / "evidence-bundle" / "cycles-and-idle.json"
        if default_ci.is_file():
            ci_path = default_ci
    if ci_path is not None and ci_path.is_file():
        try:
            cycles_idle = json.loads(ci_path.read_text(encoding="utf-8"))
        except Exception as exc:
            verdict = compare_against_baseline(None, baseline)
            verdict["validity_checks"]["errors"].append(f"failed to read cycles-and-idle JSON: {exc}")
            _emit_verdict(verdict, args.out)
            return EXIT_CODES["blocked_invalid"]

    verdict = compare_against_baseline(
        manifest,
        baseline,
        cycles_idle=cycles_idle,
        require_hosted_calibration=bool(args.require_hosted_calibration),
    )
    _emit_verdict(verdict, args.out)
    return int(verdict["exit_code"])


def _emit_verdict(verdict: dict[str, Any], out_path: Path | None) -> None:
    text = json.dumps(verdict, indent=2) + "\n"
    if out_path is not None:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(text, encoding="utf-8")
    sys.stdout.write(text)


def _cmd_summarize(args: argparse.Namespace) -> int:
    args.out.mkdir(parents=True, exist_ok=True)
    obs = _read_jsonl(args.input)
    ctrl = _read_jsonl(args.control) if args.control else []
    summary = summarize_observations(
        obs,
        ctrl,
        run_id=args.run_id,
        warmup_s=args.warmup_s,
        warmup_iters=args.warmup_iters,
    )
    (args.out / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    cp_path = args.out / "checkpoint.json"
    cp = json.loads(cp_path.read_text(encoding="utf-8")) if cp_path.is_file() else {"run_id": args.run_id, "phases": {}}
    cp["run_id"] = args.run_id
    cp["last_completed_phase"] = "triage"
    cp["budget_status"] = "ok"
    cp.setdefault("phases", {})["triage"] = {
        "completed_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "budget_status": "ok",
    }
    cp_path.write_text(json.dumps(cp, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"summary": str(args.out / "summary.json"), "selected": len(summary["selected_candidates"])}))
    return 0


OVERHEAD_EXCEEDED_PREFIX = "candidate discovery overhead ("


def retake_reason(verdict: dict[str, Any]) -> str | None:
    """None when `verdict` is blocked_invalid only by discovery overhead above the maximum.

    Otherwise the reason a retake is not allowed: any other verdict, any other validity
    error (missing control pass, calibration, environment, budget, synthetic data) or
    any blocking metric over its ceiling keeps the verdict as it is.
    """
    if verdict.get("verdict") != "blocked_invalid":
        return f"verdict is {verdict.get('verdict')!r}, not 'blocked_invalid'"
    checks = verdict.get("validity_checks") if isinstance(verdict.get("validity_checks"), dict) else {}
    if checks.get("overhead_ok") is not False:
        return "discovery overhead was within the maximum"
    errors = checks.get("errors") if isinstance(checks.get("errors"), list) else []
    others = [e for e in errors if not (isinstance(e, str) and e.startswith(OVERHEAD_EXCEEDED_PREFIX))]
    if not errors or others:
        return f"other validity errors: {others or ['none recorded']}"
    summary = verdict.get("summary") if isinstance(verdict.get("summary"), dict) else {}
    regressed = sum(int(summary.get(k) or 0) for k in ("blocking_regressed_proven", "blocking_regressed_unproven"))
    if regressed:
        return f"{regressed} blocking metric(s) regressed"
    return None


def _cmd_retake_eligible(args: argparse.Namespace) -> int:
    try:
        verdict = json.loads(args.verdict.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"not eligible for a retake: cannot read verdict: {exc}")
        return 1
    reason = retake_reason(verdict if isinstance(verdict, dict) else {})
    if reason is None:
        print("eligible for one retake: blocked_invalid only by discovery overhead above the maximum")
        return 0
    print(f"not eligible for a retake: {reason}")
    return 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Noise-aware performance baseline comparator and gate verdict helper.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_cmp = sub.add_parser("compare", help="Compare candidate manifest.json against baseline.json")
    p_cmp.add_argument("--manifest", required=True, type=Path, help="Path to candidate manifest.json")
    p_cmp.add_argument("--baseline", required=True, type=Path, help="Path to baseline.json")
    p_cmp.add_argument("--cycles-idle", type=Path, default=None, help="Optional cycles-and-idle.json path")
    p_cmp.add_argument("--out", type=Path, default=None, help="Optional path to write verdict.json")
    p_cmp.add_argument(
        "--require-hosted-calibration",
        action="store_true",
        help="Fail closed (blocked_invalid) unless baseline has multi-run github-hosted-ubuntu-latest calibration",
    )
    p_cmp.set_defaults(func=_cmd_compare)

    p_sum = sub.add_parser("summarize", help="Summarize observations.jsonl into summary.json for gate mode")
    p_sum.add_argument("--input", required=True, type=Path, help="Discovery observations JSONL")
    p_sum.add_argument("--control", type=Path, default=None, help="Optional control pass JSONL")
    p_sum.add_argument("--out", required=True, type=Path, help="Run output directory")
    p_sum.add_argument("--run-id", default="gate-run", help="Run identifier")
    p_sum.add_argument("--warmup-s", type=float, default=0.0, help="Warmup seconds to discard")
    p_sum.add_argument("--warmup-iters", type=int, default=2, help="Warmup iterations to discard")
    p_sum.set_defaults(func=_cmd_summarize)

    p_ret = sub.add_parser(
        "retake-eligible",
        help="Exit 0 when verdict.json is blocked_invalid only by discovery overhead (one retake allowed)",
    )
    p_ret.add_argument("--verdict", required=True, type=Path, help="Path to verdict.json")
    p_ret.set_defaults(func=_cmd_retake_eligible)

    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
