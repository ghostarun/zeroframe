#!/usr/bin/env python3
"""Unit tests for ZeroFrame Phase 0 PresentMon 320 Hz Benchmark Analyzer."""

from __future__ import annotations

import csv
import json
import sys
import tempfile
import unittest
from pathlib import Path

# Ensure sibling import works whether invoked via `python -m unittest zeroframe/bench/test_analyzer.py`
# or from inside zeroframe/bench/
BENCH_DIR = Path(__file__).resolve().parent
if str(BENCH_DIR) not in sys.path:
    sys.path.insert(0, str(BENCH_DIR))

import analyze_benchmark as ab


def _write_csv(path: Path, headers: list[str], rows: list[list[object]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh)
        w.writerow(headers)
        w.writerows(rows)


class TestMathAndParsing(unittest.TestCase):
    def test_percentile_and_strict_low_definitions(self) -> None:
        """Verify 1% low == 1000/P99 and 0.1% low == 1000/P99.9 (not slowest-fraction average)."""
        with tempfile.TemporaryDirectory() as td:
            csv_path = Path(td) / "T0_run1.csv"
            # 1001 frames: 990 at 3.0 ms, 9 at 4.0 ms, 1 at 5.0 ms (rank 999 -> P99.9), 1 at 12.0 ms (max)
            # Sorted index: 0..989 = 3.0, 990..998 = 4.0, 999 = 5.0, 1000 = 12.0
            # P99 rank = 0.99 * 1000 = 990 -> exactly 4.0 ms => 1% low = 250.0 FPS
            # P99.9 rank = 0.999 * 1000 = 999 -> exactly 5.0 ms => 0.1% low = 200.0 FPS
            # Note: mean of slowest 1% (10 frames: 8*4 + 5 + 12 = 49 / 10 = 4.9ms -> 204 FPS) would differ!
            intervals = [3.0] * 990 + [4.0] * 9 + [5.0, 12.0]
            rows = [[f"{ft:.4f}", "Hardware: Independent Flip"] for ft in intervals]
            _write_csv(csv_path, ["FrameTime", "PresentMode"], rows)

            metrics = ab.parse_presentmon_csv(csv_path)
            expected_mean = sum(intervals) / len(intervals)
            self.assertAlmostEqual(metrics.avg_fps, 1000.0 / expected_mean, places=4)
            self.assertAlmostEqual(metrics.p99_frame_ms, 4.0, places=4)
            self.assertAlmostEqual(metrics.p99_9_frame_ms, 5.0, places=4)
            self.assertAlmostEqual(metrics.low_1pct_fps, 250.0, places=4)
            self.assertAlmostEqual(metrics.low_0_1pct_fps, 200.0, places=4)
            self.assertEqual(metrics.frame_count, 1001)

    def test_display_latency_never_mislabeled_as_pc_latency(self) -> None:
        """DisplayLatency / MsUntilDisplayed must NEVER populate pc_latency_* fields."""
        with tempfile.TemporaryDirectory() as td:
            csv_path = Path(td) / "T1_run1.csv"
            rows = [
                ["3.125", "2.40", "Hardware: Independent Flip", "2.1", "1.5"]
                for _ in range(100)
            ]
            _write_csv(
                csv_path,
                ["MsBetweenPresents", "DisplayLatency", "PresentMode", "GPU_Busy", "CPU_Busy"],
                rows,
            )
            metrics = ab.parse_presentmon_csv(csv_path)
            self.assertFalse(metrics.pc_latency_available)
            self.assertIsNone(metrics.pc_latency_median_ms)
            self.assertIsNone(metrics.pc_latency_p99_ms)
            self.assertAlmostEqual(metrics.display_latency_median_ms or 0.0, 2.40, places=3)
            self.assertIn("DisplayLatency", metrics.pc_latency_note)
            self.assertAlmostEqual(metrics.gpu_busy_median_ms or 0.0, 2.1, places=3)
            self.assertAlmostEqual(metrics.cpu_busy_median_ms or 0.0, 1.5, places=3)

    def test_true_pc_latency_parsed_when_present(self) -> None:
        """True click-to-photon PC latency column IS parsed, ignoring NA rows."""
        with tempfile.TemporaryDirectory() as td:
            csv_path = Path(td) / "T6_run1.csv"
            rows = []
            for i in range(100):
                pc_val = "NA" if i % 5 == 0 else f"{12.0 + (i % 4) * 0.1:.2f}"
                rows.append(["3.15", "2.10", pc_val, "Hardware: Independent Flip"])
            _write_csv(
                csv_path,
                ["MsBetweenPresents", "MsUntilDisplayed", "MsClickToPhotonLatency", "PresentMode"],
                rows,
            )
            metrics = ab.parse_presentmon_csv(csv_path)
            self.assertTrue(metrics.pc_latency_available)
            self.assertEqual(metrics.pc_latency_source_col, "MsClickToPhotonLatency")
            self.assertIsNotNone(metrics.pc_latency_median_ms)
            self.assertGreater(metrics.pc_latency_median_ms or 0.0, 11.9)
            self.assertAlmostEqual(metrics.display_latency_median_ms or 0.0, 2.10, places=2)


class TestHalfRefreshDetector(unittest.TestCase):
    def test_stable_half_refresh_lock_6_25ms(self) -> None:
        """Tight clustering at 6.25 ms (~160 FPS on 320 Hz) must trigger CRITICAL."""
        frames = sorted([6.25 + ((i % 5) - 2) * 0.03 for i in range(500)])
        res = ab.detect_half_refresh_sync(frames, target_refresh_hz=320.0)
        self.assertTrue(res.detected)
        self.assertEqual(res.severity, "CRITICAL")
        self.assertGreater(res.cluster_pct, 95.0)
        self.assertAlmostEqual(res.half_refresh_interval_ms, 6.25, places=2)

    def test_intermittent_half_refresh_warning(self) -> None:
        """~20% frames in [5.90, 6.60] ms triggers WARNING."""
        frames = sorted([3.125] * 400 + [6.25] * 100)
        res = ab.detect_half_refresh_sync(frames, target_refresh_hz=320.0)
        self.assertTrue(res.detected)
        self.assertEqual(res.severity, "WARNING")
        self.assertAlmostEqual(res.cluster_pct, 20.0, places=1)

    def test_healthy_320hz_no_half_refresh(self) -> None:
        frames = sorted([3.125 + ((i % 7) - 3) * 0.05 for i in range(500)])
        res = ab.detect_half_refresh_sync(frames, target_refresh_hz=320.0)
        self.assertFalse(res.detected)
        self.assertEqual(res.severity, "NONE")


class TestAstraPassFailGates(unittest.TestCase):
    def _make_run(
        self,
        td: Path,
        filename: str,
        frame_times: list[float],
        present_mode: str = "Hardware: Independent Flip",
        pc_latencies: list[float] | None = None,
        sidecar: dict | None = None,
    ) -> ab.RunMetrics:
        csv_path = td / filename
        headers = ["MsBetweenPresents", "PresentMode", "MsUntilDisplayed"]
        if pc_latencies is not None:
            headers.append("PCLatency")
        rows = []
        for idx, ft in enumerate(frame_times):
            row: list[object] = [f"{ft:.4f}", present_mode, "2.0"]
            if pc_latencies is not None:
                row.append(f"{pc_latencies[idx]:.3f}")
            rows.append(row)
        _write_csv(csv_path, headers, rows)
        if sidecar is not None:
            csv_path.with_suffix(".meta.json").write_text(json.dumps(sidecar), encoding="utf-8")
        return ab.parse_presentmon_csv(csv_path, target_refresh_hz=320.0)

    def test_competitive_vs_streaming_gates_and_obs_lag(self) -> None:
        with tempfile.TemporaryDirectory() as td_str:
            td = Path(td_str)
            # Baseline T1: 312.5 FPS (3.20 ms)
            base_ft = [3.20] * 1000
            base_pc = [11.0] * 1000
            r_t1 = self._make_run(td, "T1_run1.csv", base_ft, pc_latencies=base_pc)

            # T6 PASS: ~1.2% FPS loss (3.24 ms), PC lat +0.3 ms, OBS lag 0.05% (< 0.1%), 0 audio drops
            r_t6 = self._make_run(
                td, "T6_run1.csv", [3.24] * 1000, pc_latencies=[11.3] * 1000,
                sidecar={"obs": {"render_lag_pct": 0.05, "encode_lag_pct": 0.04, "audio_dropouts": 0}},
            )

            # T7 FAIL on OBS lag boundary: exactly 0.10% violates strictly `< 0.1%`!
            r_t7 = self._make_run(
                td, "T7_run1.csv", [3.22] * 1000, pc_latencies=[11.2] * 1000,
                sidecar={"obs": {"render_lag_pct": 0.10, "encode_lag_pct": 0.02, "audio_dropouts": 0}},
            )

            # T8 FAIL on audio dropout
            r_t8 = self._make_run(
                td, "T8_run1.csv", [3.22] * 1000, pc_latencies=[11.2] * 1000,
                sidecar={"obs": {"render_lag_pct": 0.01, "encode_lag_pct": 0.01, "audio_dropouts": 1}},
            )

            # T11 STREAMING PASS: ~3.6% FPS loss (3.32 ms) fails competitive (<=2%) but PASSES streaming (<=5%)!
            r_t11 = self._make_run(
                td, "T11_run1.csv", [3.32] * 1000, pc_latencies=[11.8] * 1000,
                sidecar={"obs": {"render_lag_pct": 0.04, "encode_lag_pct": 0.03, "audio_dropouts": 0}},
            )

            verdict = ab.evaluate_benchmark_runs([r_t1, r_t6, r_t7, r_t8, r_t11])
            res = verdict["results"]
            self.assertEqual(res["T1"]["verdict"], "BASELINE")
            self.assertEqual(res["T6"]["verdict"], "PASS")
            self.assertEqual(res["T7"]["verdict"], "FAIL")
            self.assertEqual(res["T8"]["verdict"], "FAIL")
            self.assertEqual(res["T11"]["verdict"], "PASS")
            self.assertEqual(verdict["recommended_winner"], "T6")
            self.assertTrue(verdict["phase0_exit_condition_met"])

    def test_presentation_mode_shift_triggers_investigate(self) -> None:
        with tempfile.TemporaryDirectory() as td_str:
            td = Path(td_str)
            r_t1 = self._make_run(td, "T1_run1.csv", [3.20] * 500, present_mode="Hardware: Independent Flip")
            # FPS is nearly identical (<1% loss), but shifted to Composed: Flip -> MUST be INVESTIGATE
            r_t7 = self._make_run(td, "T7_run1.csv", [3.22] * 500, present_mode="Composed: Flip")
            verdict = ab.evaluate_benchmark_runs([r_t1, r_t7])
            self.assertEqual(verdict["results"]["T7"]["verdict"], "INVESTIGATE")
            self.assertTrue(verdict["results"]["T7"]["presentation_mode_changed"])

    def test_four_of_five_paired_runs_rule(self) -> None:
        """If 3 of 5 paired runs pass (below 4/5 requirement), candidate must FAIL even if median passes."""
        with tempfile.TemporaryDirectory() as td_str:
            td = Path(td_str)
            runs = []
            # 5 clean baseline runs at 3.20 ms (312.5 FPS)
            for i in range(1, 6):
                runs.append(self._make_run(td, f"T1_run{i}.csv", [3.20] * 300))
            # 3 passing runs (3.22 ms -> 0.6% loss) and 2 failing runs (3.35 ms -> 4.5% loss)
            # Median across the 5 runs is 3.22 ms (PASS), but only 3/5 paired runs pass -> FAIL!
            cand_ms = [3.22, 3.22, 3.22, 3.35, 3.35]
            for i, ms in enumerate(cand_ms, start=1):
                runs.append(self._make_run(td, f"T6_run{i}.csv", [ms] * 300))

            verdict = ab.evaluate_benchmark_runs(runs)
            t6 = verdict["results"]["T6"]
            self.assertEqual(t6["paired_runs_total"], 5)
            self.assertEqual(t6["paired_runs_passed"], 3)
            self.assertEqual(t6["paired_runs_required"], 4)
            self.assertEqual(t6["verdict"], "FAIL")

    def test_repeatable_stalls_above_20ms_fail(self) -> None:
        """Repeatable new >20 ms stalls across runs fail the gate."""
        with tempfile.TemporaryDirectory() as td_str:
            td = Path(td_str)
            runs = [
                self._make_run(td, "T1_run1.csv", [3.20] * 1000),
                self._make_run(td, "T1_run2.csv", [3.20] * 1000),
                # Add a 24 ms stall to both T6 runs (even if P99/P99.9 stay near gate)
                self._make_run(td, "T6_run1.csv", [3.20] * 2500 + [24.0]),
                self._make_run(td, "T6_run2.csv", [3.20] * 2500 + [25.0]),
            ]
            verdict = ab.evaluate_benchmark_runs(runs)
            self.assertEqual(verdict["results"]["T6"]["verdict"], "FAIL")

    def test_invalid_runs_excluded(self) -> None:
        with tempfile.TemporaryDirectory() as td_str:
            td = Path(td_str)
            runs = [
                self._make_run(td, "T1_run1.csv", [3.20] * 300),
                self._make_run(td, "T6_run1.csv", [3.22] * 300, sidecar={"valid": True}),
                # Invalid run with huge loading screen stall must be ignored
                self._make_run(td, "T6_run2.csv", [45.0] * 300, sidecar={"valid": False, "invalid_reason": "Loading screen"}),
            ]
            verdict = ab.evaluate_benchmark_runs(runs)
            t6 = verdict["results"]["T6"]
            self.assertEqual(t6["run_count_total"], 2)
            self.assertEqual(t6["run_count_valid"], 1)
            self.assertEqual(t6["verdict"], "PASS")


class TestDemoPipelineEndToEnd(unittest.TestCase):
    def test_generate_demo_produces_valid_json_and_html(self) -> None:
        with tempfile.TemporaryDirectory() as td_str:
            out_dir = Path(td_str) / "demo_out"
            rc = ab.main(["--generate-demo", "--out", str(out_dir)])
            self.assertEqual(rc, 0)

            json_file = out_dir / "benchmark-verdict.json"
            html_file = out_dir / "benchmark-report.html"
            self.assertTrue(json_file.exists())
            self.assertTrue(html_file.exists())

            data = json.loads(json_file.read_text(encoding="utf-8"))
            results = data["results"]
            for tid in ("T0", "T1", "T2", "T3", "T6", "T7", "T9", "T11"):
                self.assertIn(tid, results)

            # T2 Discord Clips must be caught as FAIL + CRITICAL Half-Refresh 6.25ms
            self.assertEqual(results["T2"]["verdict"], "FAIL")
            self.assertTrue(results["T2"]["half_refresh_detected"])
            self.assertEqual(results["T2"]["half_refresh_severity"], "CRITICAL")

            # T6 OBS Game Capture, T3 ShadowPlay, T9 4-track audio, T11 Streaming must PASS
            self.assertEqual(results["T3"]["verdict"], "PASS")
            self.assertEqual(results["T6"]["verdict"], "PASS")
            self.assertEqual(results["T9"]["verdict"], "PASS")
            self.assertEqual(results["T11"]["verdict"], "PASS")

            # T7 WGC demonstrates presentation-mode shift -> INVESTIGATE
            self.assertEqual(results["T7"]["verdict"], "INVESTIGATE")

            # DisplayLatency guard verified across all demo configs
            self.assertFalse(results["T6"]["pc_latency_available"])
            self.assertTrue(data["phase0_exit_condition_met"])

            html_text = html_file.read_text(encoding="utf-8")
            self.assertIn("ZeroFrame", html_text)
            self.assertIn("HALF-REFRESH 6.25ms", html_text)
            self.assertIn("<svg", html_text)


if __name__ == "__main__":
    unittest.main()
