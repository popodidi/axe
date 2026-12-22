#!/usr/bin/env python3
"""Unit tests for scripts/perf_gate.py."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS_DIR))

import perf_gate  # noqa: E402


def _make_baseline(**overrides: object) -> dict:
    base = {
        "schema_version": "0.2.0",
        "baseline_id": "test-desktop-linux-xvfb-v1",
        "adapter_id": "axe-desktop-electron",
        "host_profile": {
            "os": "linux-x64",
            "gpu_backend_class": "software",
            "window_visibility": "xvfb-virtual-display",
        },
        "provenance": {
            "target_repo": "popodidi/axe",
            "target_commit": "c0d7030ac20f406bebd1a438cd59b7e10043fdf0",
            "calibrated_at": "2026-12-19T00:00:00Z",
            "sample_runs": 5,
        },
        "policy": {
            "max_discovery_overhead_pct": 15.0,
            "min_repeatability_ratio": 0.6,
            "min_repeatability_attempts": 3,
            "allow_synthetic_candidate": False,
        },
        "metrics": {
            "main_loop_drift_ms": {
                "status": "blocking",
                "unit": "ms",
                "baseline_median": 2.0,
                "abs_delta_threshold": 14.0,
                "rel_delta_pct": 25.0,
                "noise_floor": 16.0,
            },
            "ipc_local_batch_ms": {
                "status": "blocking",
                "unit": "ms",
                "baseline_median": 1.2,
                "abs_delta_threshold": 15.0,
                "rel_delta_pct": 25.0,
                "noise_floor": 16.0,
            },
            "idle_cpu_pct": {
                "status": "blocking",
                "unit": "pct_of_1_core",
                "baseline_median": 0.5,
                "abs_delta_threshold": 1.0,
                "rel_delta_pct": 30.0,
                "noise_floor": 1.0,
            },
            "post_gc_heap_slope_kb": {
                "status": "blocking",
                "unit": "kb_per_cycle",
                "baseline_median": 10.0,
                "abs_delta_threshold": 150.0,
                "rel_delta_pct": 30.0,
                "noise_floor": 150.0,
            },
            "hardware_gpu_presentation": {
                "status": "unavailable",
                "unit": "ms",
                "reason": "Software xvfb renderer cannot measure hardware GPU presentation",
            },
        },
    }
    base.update(overrides)
    return base


def _make_manifest(**overrides: object) -> dict:
    m = {
        "schema_version": "0.2.0",
        "run_id": "20261219-test-s42",
        "synthetic": False,
        "mode": "discovery",
        "budget_status": "ok",
        "provenance": {
            "shared_skill_version": "standalone-gate",
            "adapter_revision": "popodidi/axe:desktop/perf/adapter.mjs@c0d7030ac20f",
            "target_repo": "popodidi/axe",
            "target_commit": "c0d7030ac20f406bebd1a438cd59b7e10043fdf0",
        },
        "environment": {
            "os": "linux-x64",
            "cpu_cores_logical": 4,
            "gpu_backend": "software-xvfb (none)",
            "display_hz": 60,
            "window_visibility": "xvfb-virtual-display",
        },
        "workload": {
            "adapter": "axe-desktop-electron",
            "strategy": "concurrent+seeded+cycles+idle",
            "seed": 42,
            "fixture_profile": "synthetic-6-bots-140-messages-live-ws",
        },
        "metric_availability": {
            "hardware_gpu_presentation": {
                "status": "unavailable",
                "unit": "ms",
                "reason": "Headless xvfb software renderer",
            }
        },
        "metrics": {
            "main_loop_drift_ms": {
                "status": "available",
                "unit": "ms",
                "median": 2.4,
                "stats": {"median": 2.4, "iqr": [1.8, 3.0], "min": 1.1, "max": 4.2, "sample_n": 5},
                "repeatability": {"reproduced": 0, "attempted": 5},
            },
            "ipc_local_batch_ms": {
                "status": "available",
                "unit": "ms",
                "median": 1.5,
                "stats": {"median": 1.5, "iqr": [1.1, 1.9], "min": 0.9, "max": 2.4, "sample_n": 5},
                "repeatability": {"reproduced": 0, "attempted": 5},
            },
            "idle_cpu_pct": {
                "status": "available",
                "unit": "pct_of_1_core",
                "median": 0.4,
                "stats": {"median": 0.4, "iqr": [0.3, 0.5], "min": 0.2, "max": 0.7, "sample_n": 15},
            },
            "post_gc_heap_slope_kb": {
                "status": "available",
                "unit": "kb_per_cycle",
                "median": 12.0,
                "stats": {"median": 12.0, "iqr": [12.0, 12.0], "min": 12.0, "max": 12.0, "sample_n": 10},
            },
        },
        "findings": [],
        "budgets_and_overhead": {
            "wall_seconds_used": 45.0,
            "wall_seconds_limit": 1200,
            "disk_mb_peak": 3.0,
            "disk_mb_retained_bundle": 0.05,
            "disk_mb_limit": 500,
            "diagnostic_attempts_used": 0,
            "overhead_vs_control_pct": {"discovery": 2.1, "diagnostic": None},
        },
    }
    m.update(overrides)
    return m


class TestPerfGateCompare(unittest.TestCase):
    def test_pass_within_thresholds(self) -> None:
        v = perf_gate.compare_against_baseline(_make_manifest(), _make_baseline())
        self.assertEqual(v["verdict"], "pass")
        self.assertEqual(v["exit_code"], 0)
        self.assertEqual(v["summary"]["blocking_passed"], 4)
        self.assertTrue(v["sanitized"])
        unavail = [c for c in v["comparisons"] if c["metric"] == "hardware_gpu_presentation"][0]
        self.assertEqual(unavail["comparison_evidence"], "unavailable")
        self.assertIsNone(unavail["candidate_median"])

    def test_false_positive_control_small_jitter_within_noise_floor(self) -> None:
        m = _make_manifest()
        # 5x baseline (1.2 -> 6.0 ms) is still well below abs_delta_threshold + noise_floor (16.2 ms)
        m["metrics"]["ipc_local_batch_ms"]["median"] = 6.0
        v = perf_gate.compare_against_baseline(m, _make_baseline())
        self.assertEqual(v["verdict"], "pass")

    def test_false_positive_control_non_repeating_spike_dismissed_as_noise(self) -> None:
        m = _make_manifest()
        m["metrics"]["main_loop_drift_ms"]["median"] = 25.0
        m["metrics"]["main_loop_drift_ms"]["repeatability"] = {"reproduced": 1, "attempted": 5}
        v = perf_gate.compare_against_baseline(m, _make_baseline())
        self.assertEqual(v["verdict"], "pass")
        self.assertEqual(v["summary"]["noise_dismissed_count"], 1)
        row = [c for c in v["comparisons"] if c["metric"] == "main_loop_drift_ms"][0]
        self.assertEqual(row["comparison_evidence"], "regressed_unconfirmed_noise")
        self.assertEqual(row["attribution_status"], "not_applicable")

    def test_repeatable_regression_without_proven_finding_escalates_not_proven(self) -> None:
        """Pure numeric threshold crossing MUST NOT infer causal proof."""
        m = _make_manifest()
        m["metrics"]["main_loop_drift_ms"]["median"] = 42.0
        m["metrics"]["main_loop_drift_ms"]["repeatability"] = {"reproduced": 4, "attempted": 5}
        v = perf_gate.compare_against_baseline(m, _make_baseline())
        self.assertEqual(v["verdict"], "fail_escalate")
        self.assertEqual(v["exit_code"], 2)
        row = [c for c in v["comparisons"] if c["metric"] == "main_loop_drift_ms"][0]
        self.assertEqual(row["comparison_evidence"], "regressed_repeatable")
        self.assertEqual(row["attribution_status"], "unknown")

    def test_repeatable_regression_with_proven_finding_and_locator_yields_fail_proven(self) -> None:
        m = _make_manifest()
        m["metrics"]["main_loop_drift_ms"]["median"] = 42.0
        m["metrics"]["main_loop_drift_ms"]["repeatability"] = {"reproduced": 4, "attempted": 5}
        m["findings"] = [
            {
                "id": "F-001",
                "metric": "main_loop_drift_ms",
                "category": "main_loop_stall",
                "attribution_status": "proven",
                "repeatability": {"reproduced": 4, "attempted": 5},
                "source_locators": [
                    {
                        "repo": "popodidi/axe",
                        "commit": "c0d7030ac20f406bebd1a438cd59b7e10043fdf0",
                        "path": "desktop/src/main/index.ts",
                        "lines": [100, 115],
                        "source_map_status": "mapped",
                    }
                ],
            }
        ]
        v = perf_gate.compare_against_baseline(m, _make_baseline())
        self.assertEqual(v["verdict"], "fail_proven")
        self.assertEqual(v["exit_code"], 1)
        row = [c for c in v["comparisons"] if c["metric"] == "main_loop_drift_ms"][0]
        self.assertEqual(row["comparison_evidence"], "regressed_repeatable")
        self.assertEqual(row["attribution_status"], "proven")
        self.assertEqual(len(row["source_locators"]), 1)

    def test_proven_finding_without_valid_source_locator_still_escalates(self) -> None:
        m = _make_manifest()
        m["metrics"]["main_loop_drift_ms"]["median"] = 42.0
        m["metrics"]["main_loop_drift_ms"]["repeatability"] = {"reproduced": 4, "attempted": 5}
        m["findings"] = [
            {
                "id": "F-001",
                "metric": "main_loop_drift_ms",
                "category": "main_loop_stall",
                "attribution_status": "proven",
                "repeatability": {"reproduced": 4, "attempted": 5},
                "source_locators": [],
            }
        ]
        v = perf_gate.compare_against_baseline(m, _make_baseline())
        self.assertEqual(v["verdict"], "fail_escalate")

    def test_blocks_on_excessive_control_overhead_or_missing_control(self) -> None:
        m_high = _make_manifest()
        m_high["budgets_and_overhead"]["overhead_vs_control_pct"]["discovery"] = 18.5
        v1 = perf_gate.compare_against_baseline(m_high, _make_baseline())
        self.assertEqual(v1["verdict"], "blocked_invalid")
        self.assertEqual(v1["exit_code"], 3)
        self.assertFalse(v1["validity_checks"]["overhead_ok"])

        m_null = _make_manifest()
        m_null["budgets_and_overhead"]["overhead_vs_control_pct"]["discovery"] = None
        v2 = perf_gate.compare_against_baseline(m_null, _make_baseline())
        self.assertEqual(v2["verdict"], "blocked_invalid")

    def test_retake_only_for_overhead_alone(self) -> None:
        """One retake is allowed only when overhead above the maximum is the sole problem."""
        high = _make_manifest()
        high["budgets_and_overhead"]["overhead_vs_control_pct"]["discovery"] = 42.5
        self.assertIsNone(perf_gate.retake_reason(perf_gate.compare_against_baseline(high, _make_baseline())))

        # A passing run, a missing control pass, a second validity error or a
        # regressed blocking metric keep the verdict as it is.
        self.assertIsNotNone(perf_gate.retake_reason(perf_gate.compare_against_baseline(_make_manifest(), _make_baseline())))
        null = _make_manifest()
        null["budgets_and_overhead"]["overhead_vs_control_pct"]["discovery"] = None
        self.assertIsNotNone(perf_gate.retake_reason(perf_gate.compare_against_baseline(null, _make_baseline())))
        env = _make_manifest()
        env["budgets_and_overhead"]["overhead_vs_control_pct"]["discovery"] = 42.5
        env["environment"]["gpu_backend"] = "Apple M3 Pro (Metal)"
        self.assertIsNotNone(perf_gate.retake_reason(perf_gate.compare_against_baseline(env, _make_baseline())))
        regressed = _make_manifest()
        regressed["budgets_and_overhead"]["overhead_vs_control_pct"]["discovery"] = 42.5
        regressed["metrics"]["main_loop_drift_ms"]["median"] = 42.0
        regressed["metrics"]["main_loop_drift_ms"]["repeatability"] = {"reproduced": 4, "attempted": 5}
        v = perf_gate.compare_against_baseline(regressed, _make_baseline())
        self.assertEqual(v["verdict"], "blocked_invalid")
        self.assertIn("regressed", perf_gate.retake_reason(v) or "")

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "verdict.json"
            path.write_text(json.dumps(perf_gate.compare_against_baseline(high, _make_baseline())), encoding="utf-8")
            self.assertEqual(perf_gate.main(["retake-eligible", "--verdict", str(path)]), 0)
            path.write_text(json.dumps(v), encoding="utf-8")
            self.assertEqual(perf_gate.main(["retake-eligible", "--verdict", str(path)]), 1)
            self.assertEqual(perf_gate.main(["retake-eligible", "--verdict", str(Path(tmp) / "missing.json")]), 1)

    def test_blocks_on_environment_mismatch(self) -> None:
        m = _make_manifest()
        m["environment"]["gpu_backend"] = "Apple M3 Pro (Metal)"
        v = perf_gate.compare_against_baseline(m, _make_baseline())
        self.assertEqual(v["verdict"], "blocked_invalid")
        self.assertFalse(v["environment_match"]["valid"])
        self.assertTrue(any("gpu_backend_class mismatch" in e for e in v["environment_match"]["mismatches"]))

    def test_blocks_on_missing_or_unavailable_blocking_metric(self) -> None:
        m = _make_manifest()
        del m["metrics"]["idle_cpu_pct"]
        v = perf_gate.compare_against_baseline(m, _make_baseline())
        self.assertEqual(v["verdict"], "blocked_invalid")
        self.assertEqual(v["summary"]["blocking_unavailable_or_missing"], 1)

    def test_informational_metric_over_ceiling_is_recorded_not_blocking(self) -> None:
        b = _make_baseline()
        b["metrics"]["renderer_revisit_cost_pct"] = {
            "status": "informational",
            "unit": "pct_of_first_render",
            "baseline_median": 46.0,
            "abs_delta_threshold": 20.0,
            "rel_delta_pct": 25.0,
            "noise_floor": 0.0,
        }
        m = _make_manifest()
        m["metrics"]["renderer_revisit_cost_pct"] = {
            "status": "available",
            "unit": "pct_of_first_render",
            "median": 91.0,
            "stats": {"median": 91.0, "iqr": [87.0, 95.0], "min": 79.0, "max": 105.0, "sample_n": 4},
        }
        v = perf_gate.compare_against_baseline(m, b)
        self.assertEqual(v["verdict"], "pass")
        row = next(c for c in v["comparisons"] if c["metric"] == "renderer_revisit_cost_pct")
        self.assertEqual(row["comparison_evidence"], "informational_only")
        self.assertEqual(row["candidate_median"], 91.0)
        self.assertEqual(row["effective_ceiling"], 66.0)

    def test_blocks_on_exhausted_budget_or_synthetic_candidate(self) -> None:
        m_ex = _make_manifest(budget_status="exhausted")
        self.assertEqual(perf_gate.compare_against_baseline(m_ex, _make_baseline())["verdict"], "blocked_invalid")

        m_syn = _make_manifest(synthetic=True)
        self.assertEqual(perf_gate.compare_against_baseline(m_syn, _make_baseline())["verdict"], "blocked_invalid")

    def test_blocks_on_small_sample_p99(self) -> None:
        m = _make_manifest()
        m["metrics"]["main_loop_drift_ms"]["stats"]["p99"] = 4.0
        v = perf_gate.compare_against_baseline(m, _make_baseline())
        self.assertEqual(v["verdict"], "blocked_invalid")
        self.assertTrue(any("forbidden p99" in e for e in v["validity_checks"]["errors"]))

    def test_derives_metrics_from_cycles_and_idle_json(self) -> None:
        m = _make_manifest()
        m["metrics"] = {}
        cycles_idle = {
            "cycles": [
                {"cycle": i, "warmup": i < 2, "js_heap_used_bytes": 10_000_000 + i * 5_000}
                for i in range(12)
            ],
            "idle": {"renderer_cdp_task_cpu_pct_1core": 0.35},
            "main_loop_and_ipc": {
                "main_loop_drift_ms": {"median": 1.8, "iqr": [1.4, 2.2], "min": 1.0, "max": 3.1, "sample_n": 5},
                "ipc_local_batch_ms": {"median": 1.1, "iqr": [0.9, 1.3], "min": 0.7, "max": 1.5, "sample_n": 5},
            },
        }
        v = perf_gate.compare_against_baseline(m, _make_baseline(), cycles_idle=cycles_idle)
        self.assertEqual(v["verdict"], "pass")

    def test_cli_compare_and_summarize(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            m_path = root / "manifest.json"
            b_path = root / "baseline.json"
            v_path = root / "verdict.json"
            m_path.write_text(json.dumps(_make_manifest()), encoding="utf-8")
            b_path.write_text(json.dumps(_make_baseline()), encoding="utf-8")
            rc = perf_gate.main(["compare", "--manifest", str(m_path), "--baseline", str(b_path), "--out", str(v_path)])
            self.assertEqual(rc, 0)
            out = json.loads(v_path.read_text(encoding="utf-8"))
            self.assertEqual(out["verdict"], "pass")

    def test_provisional_local_single_run_baseline_blocks_hosted_release(self) -> None:
        # Local single-run baseline cannot clear --require-hosted-calibration
        b = _make_baseline()
        b["provenance"]["sample_runs"] = 1
        b["provenance"]["calibration_status"] = "provisional_uncalibrated_hosted"
        b["provenance"]["calibration_environment"] = "local-linux-dev"
        v = perf_gate.compare_against_baseline(_make_manifest(), b, require_hosted_calibration=True)
        self.assertEqual(v["verdict"], "blocked_invalid")
        self.assertEqual(v["exit_code"], 3)
        self.assertFalse(v["validity_checks"]["hosted_calibration_valid"])

        # Same baseline with multi-run github-hosted-ubuntu-latest calibration clears hosted release
        b["provenance"]["sample_runs"] = 3
        b["provenance"]["calibration_status"] = "calibrated_hosted"
        b["provenance"]["calibration_environment"] = "github-hosted-ubuntu-latest"
        v_ok = perf_gate.compare_against_baseline(_make_manifest(), b, require_hosted_calibration=True)
        self.assertEqual(v_ok["verdict"], "pass")
        self.assertTrue(v_ok["validity_checks"]["hosted_calibration_valid"])

    def test_committed_desktop_baseline_flags_lost_revisit_cache(self) -> None:
        repo_root = Path(__file__).resolve().parent.parent
        baseline = json.loads((repo_root / "desktop/perf/baseline.ubuntu-xvfb.json").read_text(encoding="utf-8"))
        self.assertEqual(baseline["metrics"]["renderer_revisit_cost_pct"]["status"], "blocking")

        def evidence(median: float) -> str:
            m = _make_manifest()
            m["metrics"]["renderer_revisit_cost_pct"] = {
                "status": "available",
                "unit": "pct_of_first_render",
                "median": median,
                "stats": {"median": median, "iqr": [median, median], "min": median, "max": median, "sample_n": 4},
            }
            v = perf_gate.compare_against_baseline(m, baseline)
            return next(c for c in v["comparisons"] if c["metric"] == "renderer_revisit_cost_pct")["comparison_evidence"]

        # Highest hosted calibration run, then the lower local run with the #694 cache disabled.
        self.assertEqual(evidence(55.35), "within_threshold")
        self.assertEqual(evidence(78.2), "regressed_repeatable")

    def test_committed_hosted_baselines_pass_calibration_check(self) -> None:
        repo_root = Path(__file__).resolve().parent.parent
        for rel in ("web/perf/baseline.ubuntu-xvfb.json", "desktop/perf/baseline.ubuntu-xvfb.json"):
            baseline = json.loads((repo_root / rel).read_text(encoding="utf-8"))
            self.assertEqual(perf_gate.validate_baseline(baseline), [], f"{rel} schema invalid")
            cal = perf_gate.evaluate_hosted_calibration(baseline)
            self.assertTrue(cal["hosted_calibration_valid"], f"{rel} failed hosted calibration: {cal['errors']}")
            self.assertEqual(cal["calibration_status"], "calibrated_hosted")
            self.assertEqual(cal["calibration_environment"], "github-hosted-ubuntu-latest")
            self.assertGreaterEqual(cal["sample_runs"], 3)


if __name__ == "__main__":
    unittest.main()
