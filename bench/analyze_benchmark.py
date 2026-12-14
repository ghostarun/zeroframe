#!/usr/bin/env python3
"""
ZeroFrame Phase 0 — PresentMon 320 Hz Benchmark Analyzer & Verdict Report Generator.

Pure Python 3.12 (standard library only — zero third-party pip dependencies).
Implements the exact gpt-6.3-astra cross-reviewed benchmark specification:
  - Test Matrix T0-T12 with paired baseline comparison
  - Exact FPS & percentile math (1% low = 1000 / P99, 0.1% low = 1000 / P99.9)
  - Strict DisplayLatency vs Click-to-Photon PC Latency separation
  - 320 Hz Half-Refresh Sync Detector (flags 6.25 ms / ~160 FPS clustering)
  - PresentMode shift detector (Independent Flip vs Composed)
  - OBS render/encode lag & replay save completion sidecar ingestion
  - Competitive Replay vs Replay+Streaming pass/fail gates
  - Standalone JSON verdict + dark-obsidian HTML/SVG dashboard
  - Synthetic --generate-demo end-to-end verification pipeline
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import html
import json
import math
import os
import random
import re
import statistics
import sys
from collections import Counter, defaultdict
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple


SCHEMA_VERSION = "1.0.0"

# Exact Astra Section 5 test matrix definitions (T0 - T12)
TEST_MATRIX: Dict[str, Dict[str, str]] = {
    "T0": {
        "name": "Game Only",
        "description": "Clean game baseline without Discord or capture",
        "gate_profile": "baseline",
        "default_baseline": "T0",
    },
    "T1": {
        "name": "Game + Discord Voice (Clips OFF)",
        "description": "Realistic competitive baseline with Discord voice active and Clips disabled",
        "gate_profile": "baseline",
        "default_baseline": "T1",
    },
    "T2": {
        "name": "Game + Discord Voice (Clips ON)",
        "description": "Reproduces Discord Clips regression (diagnostic comparison)",
        "gate_profile": "competitive",
        "default_baseline": "T1",
    },
    "T3": {
        "name": "ShadowPlay Instant Replay",
        "description": "NVIDIA Instant Replay performance reference",
        "gate_profile": "competitive",
        "default_baseline": "T1",
    },
    "T4": {
        "name": "OBS Running (No Capture Source)",
        "description": "Stock Portable OBS idle overhead baseline",
        "gate_profile": "competitive",
        "default_baseline": "T1",
    },
    "T5": {
        "name": "OBS Game Capture (No Encode)",
        "description": "OBS Game Capture active with encoding disabled",
        "gate_profile": "competitive",
        "default_baseline": "T1",
    },
    "T6": {
        "name": "OBS Game Capture + Replay",
        "description": "Stock Portable OBS Game Capture with NVENC HEVC P3 20 Mbps 120s Replay Buffer",
        "gate_profile": "competitive",
        "default_baseline": "T1",
    },
    "T7": {
        "name": "OBS WGC + Replay",
        "description": "Stock Portable OBS Windows Graphics Capture with NVENC HEVC P3 20 Mbps 120s Replay Buffer",
        "gate_profile": "competitive",
        "default_baseline": "T1",
    },
    "T8": {
        "name": "OBS Desktop Duplication + Replay",
        "description": "Stock Portable OBS DXGI Desktop Duplication fallback with 120s Replay Buffer",
        "gate_profile": "competitive",
        "default_baseline": "T1",
    },
    "T9": {
        "name": "Winning Capture + 4-Track Audio",
        "description": "Winning capture method + 4-track WASAPI process loopback audio isolation",
        "gate_profile": "competitive",
        "default_baseline": "T1",
    },
    "T10": {
        "name": "Winning Capture + Audio + Full-Match",
        "description": "Full Match Intelligence mode (shared encoder segmented MKV + replay buffer)",
        "gate_profile": "competitive",
        "default_baseline": "T1",
    },
    "T11": {
        "name": "Winning Capture + Replay + Stream",
        "description": "Replay + 1080p60 H.264 P4 streaming workload",
        "gate_profile": "streaming",
        "default_baseline": "T1",
    },
    "T12": {
        "name": "Winning Capture + LAN SRT Offload",
        "description": "Clean H.264 30 Mbps MPEG-TS SRT 80 ms contribution feed to second PC",
        "gate_profile": "streaming",
        "default_baseline": "T1",
    },
}

# Exact Astra Section 5 Pass/Fail Gates
GATES: Dict[str, Dict[str, float]] = {
    "competitive": {
        "max_avg_fps_loss_pct": 2.0,
        "max_1pct_low_loss_pct": 3.0,
        "max_0_1pct_low_loss_pct": 5.0,
        "max_pc_latency_median_delta_ms": 0.5,
        "max_pc_latency_p99_delta_ms": 1.0,
        "max_obs_render_lag_pct_exclusive": 0.1,  # strictly < 0.1%
        "max_obs_encode_lag_pct_exclusive": 0.1,  # strictly < 0.1%
        "max_audio_dropouts": 0,
        "max_repeatable_new_stalls_gt_20ms": 0,
    },
    "streaming": {
        "max_avg_fps_loss_pct": 5.0,
        "max_1pct_low_loss_pct": 5.0,
        "max_0_1pct_low_loss_pct": 8.0,
        "max_pc_latency_median_delta_ms": 1.0,
        "max_pc_latency_p99_delta_ms": 2.0,
        "max_obs_render_lag_pct_exclusive": 0.1,  # strictly < 0.1%
        "max_obs_encode_lag_pct_exclusive": 0.1,  # strictly < 0.1%
        "max_audio_dropouts": 0,
        "max_repeatable_new_stalls_gt_20ms": 0,
    },
}

# Column aliases (lowercase normalized)
FRAME_TIME_COLS = ("msbetweenpresents", "frametime", "ms_between_presents", "frametimems")
DISPLAY_CHANGE_COLS = ("msbetweendisplaychange", "displayedtime", "ms_between_display_change")
PRESENT_MODE_COLS = ("presentmode", "present_mode")
# DisplayLatency / MsUntilDisplayed is STRICTLY display latency, NEVER click-to-photon PC latency!
DISPLAY_LATENCY_COLS = ("msuntildisplayed", "displaylatency", "ms_until_displayed", "display_latency")
# True click-to-photon / Reflex PC latency columns ONLY
PC_LATENCY_COLS = (
    "msclicktophotonlatency",
    "clicktophotonlatency",
    "pclatency",
    "mspclatency",
    "ms_click_to_photon_latency",
    "msallinputtophotonlatency",
    "allinputtophotonlatency",
    "ms_all_input_to_photon_latency",
    "mssimstarttophotonlatency",
)
PRESENT_API_COLS = ("msinpresentapi", "ms_in_present_api")
GPU_BUSY_COLS = ("gpubusy", "gpu_busy", "msgpubusy", "ms_gpu_busy", "msgpuactive", "gputime")
CPU_BUSY_COLS = ("cpubusy", "cpu_busy", "mscpubusy", "ms_cpu_busy", "cputime")
DROPPED_COLS = ("dropped", "isdropped")
TIME_COLS = ("timeinseconds", "cpustarttime", "time_in_seconds")
APP_COLS = ("application", "processname")

INDEPENDENT_FLIP_MODES = {
    "hardware: independent flip",
    "hardware composed: independent flip",
}


# ---------------------------------------------------------------------------
# Mathematical helpers
# ---------------------------------------------------------------------------

def percentile(sorted_values: Sequence[float], pct: float) -> float:
    """Compute linear-interpolated percentile (R-7 / NumPy default) on pre-sorted data."""
    if not sorted_values:
        raise ValueError("Cannot compute percentile of empty sequence")
    if pct <= 0.0:
        return float(sorted_values[0])
    if pct >= 100.0:
        return float(sorted_values[-1])
    n = len(sorted_values)
    rank = (pct / 100.0) * (n - 1)
    lo = int(math.floor(rank))
    hi = int(math.ceil(rank))
    if lo == hi:
        return float(sorted_values[lo])
    frac = rank - lo
    return float(sorted_values[lo] + frac * (sorted_values[hi] - sorted_values[lo]))


def safe_float(raw: Optional[str]) -> Optional[float]:
    """Parse float safely, rejecting NA, empty strings, NaN, and inf."""
    if raw is None:
        return None
    s = raw.strip()
    if not s:
        return None
    low = s.lower()
    if low in ("na", "n/a", "nan", "null", "none", "-"):
        return None
    try:
        val = float(s)
    except ValueError:
        return None
    if math.isnan(val) or math.isinf(val):
        return None
    return val


def safe_bool(raw: Optional[str]) -> bool:
    if raw is None:
        return False
    return raw.strip().lower() in ("1", "true", "yes", "y")


def median_optional(values: Sequence[Optional[float]]) -> Optional[float]:
    clean = [v for v in values if v is not None]
    if not clean:
        return None
    return float(statistics.median(clean))


def round_opt(val: Optional[float], digits: int = 3) -> Optional[float]:
    return None if val is None else round(val, digits)


# ---------------------------------------------------------------------------
# Data structures
# ---------------------------------------------------------------------------

@dataclass
class HalfRefreshAnalysis:
    target_refresh_hz: float
    half_refresh_hz: float
    half_refresh_interval_ms: float
    window_low_ms: float
    window_high_ms: float
    cluster_pct: float
    median_frame_ms: float
    iqr_ms: float
    detected: bool
    severity: str  # "NONE", "WARNING", "CRITICAL"
    reason: str


@dataclass
class ObsTelemetry:
    present: bool = False
    render_lag_pct: Optional[float] = None
    encode_lag_pct: Optional[float] = None
    network_dropped_pct: Optional[float] = None
    replay_save_ms_median: Optional[float] = None
    replay_save_ms_p95: Optional[float] = None
    audio_dropouts: Optional[int] = None
    notes: str = ""


@dataclass
class RunMetrics:
    file_path: str
    test_id: str
    run_index: int
    valid: bool
    invalid_reason: str
    application: str
    frame_count: int
    duration_sec: float
    avg_fps: float
    low_1pct_fps: float
    low_0_1pct_fps: float
    mean_frame_ms: float
    median_frame_ms: float
    p95_frame_ms: float
    p99_frame_ms: float
    p99_9_frame_ms: float
    max_frame_ms: float
    stddev_frame_ms: float
    stalls_gt_20ms: int
    stalls_gt_20ms_per_min: float
    dropped_frames_pct: Optional[float]
    displayed_avg_fps: Optional[float]
    displayed_p99_ms: Optional[float]
    displayed_p99_9_ms: Optional[float]
    display_latency_median_ms: Optional[float]
    display_latency_p99_ms: Optional[float]
    pc_latency_available: bool
    pc_latency_source_col: Optional[str]
    pc_latency_note: str
    pc_latency_median_ms: Optional[float]
    pc_latency_p99_ms: Optional[float]
    present_api_median_ms: Optional[float]
    gpu_busy_median_ms: Optional[float]
    cpu_busy_median_ms: Optional[float]
    present_mode_pct: Dict[str, float]
    independent_flip_pct: float
    half_refresh: HalfRefreshAnalysis
    obs: ObsTelemetry
    gate_profile_override: Optional[str] = None
    baseline_id_override: Optional[str] = None


@dataclass
class GateCheck:
    name: str
    metric_label: str
    measured: Optional[float]
    threshold_desc: str
    status: str  # "PASS", "FAIL", "NA", "INFO"
    detail: str


@dataclass
class CandidateVerdict:
    test_id: str
    name: str
    description: str
    gate_profile: str
    baseline_id: str
    verdict: str  # "BASELINE", "PASS", "INVESTIGATE", "FAIL"
    verdict_reasons: List[str]
    run_count_total: int
    run_count_valid: int
    paired_runs_total: int
    paired_runs_passed: int
    paired_runs_required: int
    # Median aggregate metrics across valid runs
    avg_fps: float
    low_1pct_fps: float
    low_0_1pct_fps: float
    median_frame_ms: float
    p95_frame_ms: float
    p99_frame_ms: float
    p99_9_frame_ms: float
    stalls_gt_20ms_median: float
    new_stalls_gt_20ms_runs_affected: int
    display_latency_median_ms: Optional[float]
    pc_latency_available: bool
    pc_latency_note: str
    pc_latency_median_ms: Optional[float]
    pc_latency_p99_ms: Optional[float]
    gpu_busy_median_ms: Optional[float]
    cpu_busy_median_ms: Optional[float]
    present_mode_pct: Dict[str, float]
    independent_flip_pct: float
    presentation_mode_changed: bool
    half_refresh_detected: bool
    half_refresh_severity: str
    half_refresh_cluster_pct: float
    half_refresh_reason: str
    # Deltas vs paired baseline (positive loss = worse for FPS; positive delta = worse for latency)
    avg_fps_loss_pct: Optional[float]
    low_1pct_loss_pct: Optional[float]
    low_0_1pct_loss_pct: Optional[float]
    pc_latency_median_delta_ms: Optional[float]
    pc_latency_p99_delta_ms: Optional[float]
    # OBS sidecar medians
    obs_present: bool
    obs_render_lag_pct: Optional[float]
    obs_encode_lag_pct: Optional[float]
    obs_network_dropped_pct: Optional[float]
    obs_replay_save_ms_p95: Optional[float]
    obs_audio_dropouts_total: Optional[int]
    gate_checks: List[GateCheck]
    runs: List[RunMetrics]


# ---------------------------------------------------------------------------
# CSV & sidecar parsing
# ---------------------------------------------------------------------------

def infer_test_id_and_run(file_path: Path, sidecar: Dict[str, Any]) -> Tuple[str, int]:
    """Extract canonical test ID (e.g. T6) and 1-based run index from sidecar or filename."""
    test_id = sidecar.get("test_id")
    run_index = sidecar.get("run_index")

    stem = file_path.stem
    if not test_id:
        m = re.search(r"(?:^|[_\-\s])(T(?:1[0-2]|[0-9]))(?:$|[_\-\s])", stem, flags=re.IGNORECASE)
        if m:
            test_id = m.group(1).upper()
        else:
            # Fallback to leading token
            test_id = stem.split("_")[0].upper()

    if run_index is None:
        m_run = re.search(r"(?:run|r)[_\-]?(\d+)", stem, flags=re.IGNORECASE)
        run_index = int(m_run.group(1)) if m_run else 1
    else:
        run_index = int(run_index)

    return str(test_id).upper(), run_index


def load_sidecar_for_csv(csv_path: Path, directory_meta: Dict[str, Any]) -> Dict[str, Any]:
    """Load per-run sidecar JSON if present, merging directory-level run entry if any."""
    merged: Dict[str, Any] = {}

    runs_map = directory_meta.get("runs", {})
    if isinstance(runs_map, dict):
        entry = runs_map.get(csv_path.name) or runs_map.get(csv_path.stem)
        if isinstance(entry, dict):
            merged.update(entry)

    candidates = [
        csv_path.with_suffix(".meta.json"),
        csv_path.with_suffix(".obs.json"),
        csv_path.with_suffix(".json"),
    ]
    for cand in candidates:
        if cand.exists() and cand.is_file():
            try:
                data = json.loads(cand.read_text(encoding="utf-8-sig"))
                if isinstance(data, dict):
                    merged.update(data)
            except (OSError, json.JSONDecodeError):
                pass

    return merged


def parse_obs_telemetry(sidecar: Dict[str, Any]) -> ObsTelemetry:
    """Extract OBS render/encode lag, network drops, save time, and audio continuity."""
    obs_data = sidecar.get("obs") if isinstance(sidecar.get("obs"), dict) else sidecar
    if not isinstance(obs_data, dict):
        return ObsTelemetry(present=False)

    render_lag = obs_data.get("render_lag_pct", obs_data.get("obs_render_lag_pct"))
    if render_lag is None:
        missed = obs_data.get("render_missed_frames")
        total = obs_data.get("render_total_frames")
        if missed is not None and total and float(total) > 0:
            render_lag = (float(missed) / float(total)) * 100.0

    encode_lag = obs_data.get("encode_lag_pct", obs_data.get("obs_encode_lag_pct"))
    if encode_lag is None:
        skipped = obs_data.get("encode_skipped_frames")
        total = obs_data.get("encode_total_frames")
        if skipped is not None and total and float(total) > 0:
            encode_lag = (float(skipped) / float(total)) * 100.0

    net_drop = obs_data.get("network_dropped_pct", obs_data.get("network_dropped_frames_pct"))
    if net_drop is None:
        dropped = obs_data.get("network_dropped_frames")
        total = obs_data.get("network_total_frames")
        if dropped is not None and total and float(total) > 0:
            net_drop = (float(dropped) / float(total)) * 100.0

    save_med = obs_data.get("replay_save_ms_median")
    save_p95 = obs_data.get("replay_save_ms_p95")
    save_samples = obs_data.get("replay_save_completion_ms")
    if isinstance(save_samples, list) and save_samples:
        clean_saves = sorted(float(x) for x in save_samples if x is not None)
        if clean_saves:
            save_med = statistics.median(clean_saves)
            save_p95 = percentile(clean_saves, 95.0)
    elif isinstance(save_samples, (int, float)):
        save_med = float(save_samples)
        save_p95 = float(save_samples)

    audio_dropouts = obs_data.get("audio_dropouts")
    if audio_dropouts is not None:
        audio_dropouts = int(audio_dropouts)

    has_any = any(
        v is not None
        for v in (render_lag, encode_lag, net_drop, save_med, save_p95, audio_dropouts)
    )
    return ObsTelemetry(
        present=has_any,
        render_lag_pct=float(render_lag) if render_lag is not None else None,
        encode_lag_pct=float(encode_lag) if encode_lag is not None else None,
        network_dropped_pct=float(net_drop) if net_drop is not None else None,
        replay_save_ms_median=float(save_med) if save_med is not None else None,
        replay_save_ms_p95=float(save_p95) if save_p95 is not None else None,
        audio_dropouts=audio_dropouts,
        notes=str(obs_data.get("notes", "")),
    )


def detect_half_refresh_sync(
    sorted_frame_ms: Sequence[float],
    target_refresh_hz: float = 320.0,
) -> HalfRefreshAnalysis:
    """
    Detect half-refresh synchronization clustering (e.g., 6.25 ms / ~160 FPS on a 320 Hz monitor).
    Distinguishes a stable half-refresh ceiling from intermittent clustering.
    """
    half_hz = target_refresh_hz / 2.0
    half_ms = 1000.0 / half_hz  # 6.25 ms at 320 Hz
    tol_ms = max(0.35, half_ms * 0.056)  # ~[5.90, 6.60] ms at 320 Hz
    low_ms = half_ms - tol_ms
    high_ms = half_ms + tol_ms

    n = len(sorted_frame_ms)
    if n == 0:
        return HalfRefreshAnalysis(
            target_refresh_hz=target_refresh_hz,
            half_refresh_hz=half_hz,
            half_refresh_interval_ms=half_ms,
            window_low_ms=low_ms,
            window_high_ms=high_ms,
            cluster_pct=0.0,
            median_frame_ms=0.0,
            iqr_ms=0.0,
            detected=False,
            severity="NONE",
            reason="No frames",
        )

    in_window = sum(1 for x in sorted_frame_ms if low_ms <= x <= high_ms)
    cluster_pct = (in_window / n) * 100.0
    med = percentile(sorted_frame_ms, 50.0)
    iqr = percentile(sorted_frame_ms, 75.0) - percentile(sorted_frame_ms, 25.0)

    if cluster_pct >= 40.0 or (low_ms <= med <= high_ms and iqr <= 0.85 and cluster_pct >= 30.0):
        return HalfRefreshAnalysis(
            target_refresh_hz=target_refresh_hz,
            half_refresh_hz=half_hz,
            half_refresh_interval_ms=half_ms,
            window_low_ms=low_ms,
            window_high_ms=high_ms,
            cluster_pct=cluster_pct,
            median_frame_ms=med,
            iqr_ms=iqr,
            detected=True,
            severity="CRITICAL",
            reason=(
                f"Stable half-refresh lock detected: {cluster_pct:.1f}% of frames clustered "
                f"around {half_ms:.2f} ms (~{half_hz:.0f} FPS on {target_refresh_hz:.0f} Hz display; "
                f"median {med:.2f} ms, IQR {iqr:.2f} ms). Check presentation-path / V-Sync / overlay sync."
            ),
        )
    if cluster_pct >= 15.0:
        return HalfRefreshAnalysis(
            target_refresh_hz=target_refresh_hz,
            half_refresh_hz=half_hz,
            half_refresh_interval_ms=half_ms,
            window_low_ms=low_ms,
            window_high_ms=high_ms,
            cluster_pct=cluster_pct,
            median_frame_ms=med,
            iqr_ms=iqr,
            detected=True,
            severity="WARNING",
            reason=(
                f"Intermittent half-refresh clustering: {cluster_pct:.1f}% of frames fell in "
                f"[{low_ms:.2f}, {high_ms:.2f}] ms (~{half_hz:.0f} FPS on {target_refresh_hz:.0f} Hz)."
            ),
        )
    return HalfRefreshAnalysis(
        target_refresh_hz=target_refresh_hz,
        half_refresh_hz=half_hz,
        half_refresh_interval_ms=half_ms,
        window_low_ms=low_ms,
        window_high_ms=high_ms,
        cluster_pct=cluster_pct,
        median_frame_ms=med,
        iqr_ms=iqr,
        detected=False,
        severity="NONE",
        reason="No half-refresh clustering detected.",
    )


def _find_col(header_map: Dict[str, str], aliases: Sequence[str]) -> Optional[str]:
    for alias in aliases:
        if alias in header_map:
            return header_map[alias]
    return None


def parse_presentmon_csv(
    csv_path: Path,
    target_refresh_hz: float = 320.0,
    directory_meta: Optional[Dict[str, Any]] = None,
) -> RunMetrics:
    """Parse a PresentMon CSV export across v1/v2/FrameView column variants."""
    sidecar = load_sidecar_for_csv(csv_path, directory_meta or {})
    test_id, run_index = infer_test_id_and_run(csv_path, sidecar)
    valid = bool(sidecar.get("valid", True))
    invalid_reason = str(sidecar.get("invalid_reason", ""))
    obs = parse_obs_telemetry(sidecar)

    with csv_path.open("r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        if not reader.fieldnames:
            raise ValueError(f"Empty or malformed CSV header in {csv_path}")

        header_map = {h.strip().lower(): h for h in reader.fieldnames if h is not None}

        frame_col = _find_col(header_map, FRAME_TIME_COLS)
        if not frame_col:
            raise ValueError(
                f"No frame interval column found in {csv_path}. "
                f"Expected one of {FRAME_TIME_COLS}, got {reader.fieldnames}"
            )

        disp_change_col = _find_col(header_map, DISPLAY_CHANGE_COLS)
        present_mode_col = _find_col(header_map, PRESENT_MODE_COLS)
        disp_lat_col = _find_col(header_map, DISPLAY_LATENCY_COLS)
        pc_lat_col = _find_col(header_map, PC_LATENCY_COLS)
        present_api_col = _find_col(header_map, PRESENT_API_COLS)
        gpu_busy_col = _find_col(header_map, GPU_BUSY_COLS)
        cpu_busy_col = _find_col(header_map, CPU_BUSY_COLS)
        dropped_col = _find_col(header_map, DROPPED_COLS)
        time_col = _find_col(header_map, TIME_COLS)
        app_col = _find_col(header_map, APP_COLS)

        frame_ms: List[float] = []
        disp_change_ms: List[float] = []
        disp_lat_ms: List[float] = []
        pc_lat_ms: List[float] = []
        present_api_ms: List[float] = []
        gpu_busy_ms: List[float] = []
        cpu_busy_ms: List[float] = []
        present_modes: Counter[str] = Counter()
        dropped_count = 0
        dropped_total = 0
        first_time: Optional[float] = None
        last_time: Optional[float] = None
        apps: Counter[str] = Counter()

        for row in reader:
            ft = safe_float(row.get(frame_col))
            if ft is None or ft <= 0.0:
                continue
            frame_ms.append(ft)

            if app_col:
                app_val = (row.get(app_col) or "").strip()
                if app_val:
                    apps[app_val] += 1

            if time_col:
                t = safe_float(row.get(time_col))
                if t is not None:
                    if first_time is None:
                        first_time = t
                    last_time = t

            if disp_change_col:
                dc = safe_float(row.get(disp_change_col))
                if dc is not None and dc > 0.0:
                    disp_change_ms.append(dc)

            if present_mode_col:
                pm = (row.get(present_mode_col) or "").strip()
                if pm:
                    present_modes[pm] += 1

            if disp_lat_col:
                dl = safe_float(row.get(disp_lat_col))
                if dl is not None and dl >= 0.0:
                    disp_lat_ms.append(dl)

            # Strictly true PC latency ONLY — never populated from DisplayLatency!
            if pc_lat_col:
                pl = safe_float(row.get(pc_lat_col))
                if pl is not None and pl > 0.0:
                    pc_lat_ms.append(pl)

            if present_api_col:
                pa = safe_float(row.get(present_api_col))
                if pa is not None and pa >= 0.0:
                    present_api_ms.append(pa)

            if gpu_busy_col:
                gb = safe_float(row.get(gpu_busy_col))
                if gb is not None and gb >= 0.0:
                    gpu_busy_ms.append(gb)

            if cpu_busy_col:
                cb = safe_float(row.get(cpu_busy_col))
                if cb is not None and cb >= 0.0:
                    cpu_busy_ms.append(cb)

            if dropped_col:
                dropped_total += 1
                if safe_bool(row.get(dropped_col)):
                    dropped_count += 1

    if not frame_ms:
        raise ValueError(f"No valid frame-time rows found in {csv_path}")

    sorted_ft = sorted(frame_ms)
    mean_ft = sum(frame_ms) / len(frame_ms)
    med_ft = percentile(sorted_ft, 50.0)
    p95_ft = percentile(sorted_ft, 95.0)
    p99_ft = percentile(sorted_ft, 99.0)
    p999_ft = percentile(sorted_ft, 99.9)
    max_ft = sorted_ft[-1]
    stddev_ft = statistics.pstdev(frame_ms) if len(frame_ms) > 1 else 0.0

    avg_fps = 1000.0 / mean_ft
    # Strict Astra definition: 1% low = 1000 / P99, 0.1% low = 1000 / P99.9
    low_1pct_fps = 1000.0 / p99_ft
    low_0_1pct_fps = 1000.0 / p999_ft

    if first_time is not None and last_time is not None and last_time > first_time:
        duration_sec = last_time - first_time
    else:
        duration_sec = sum(frame_ms) / 1000.0

    stalls_gt_20ms = sum(1 for x in frame_ms if x > 20.0)
    stalls_per_min = (stalls_gt_20ms / (duration_sec / 60.0)) if duration_sec > 0 else 0.0

    # Displayed intervals
    if disp_change_ms:
        sorted_dc = sorted(disp_change_ms)
        disp_avg_fps: Optional[float] = 1000.0 / (sum(disp_change_ms) / len(disp_change_ms))
        disp_p99: Optional[float] = percentile(sorted_dc, 99.0)
        disp_p999: Optional[float] = percentile(sorted_dc, 99.9)
    else:
        disp_avg_fps = None
        disp_p99 = None
        disp_p999 = None

    # Display latency (kept strictly separate from click-to-photon PC latency)
    if disp_lat_ms:
        sorted_dl = sorted(disp_lat_ms)
        dl_med: Optional[float] = percentile(sorted_dl, 50.0)
        dl_p99: Optional[float] = percentile(sorted_dl, 99.0)
    else:
        dl_med = None
        dl_p99 = None

    # True PC latency (Click-to-Photon / Reflex)
    if pc_lat_col and pc_lat_ms:
        sorted_pl = sorted(pc_lat_ms)
        pc_available = True
        pc_med: Optional[float] = percentile(sorted_pl, 50.0)
        pc_p99: Optional[float] = percentile(sorted_pl, 99.0)
        pc_note = f"Measured from {pc_lat_col} ({len(pc_lat_ms)} samples)"
    else:
        pc_available = False
        pc_med = None
        pc_p99 = None
        if disp_lat_col:
            pc_note = (
                f"Unavailable (CSV contains {disp_lat_col}, which is DisplayLatency "
                f"and is NEVER reported as click-to-photon PC latency)"
            )
        else:
            pc_note = "Unavailable (no click-to-photon PC latency column present)"

    # PresentMode composition
    pm_total = sum(present_modes.values())
    pm_pct: Dict[str, float] = {}
    indep_pct = 0.0
    if pm_total > 0:
        for mode, cnt in present_modes.most_common():
            pct = (cnt / pm_total) * 100.0
            pm_pct[mode] = round(pct, 2)
            if mode.strip().lower() in INDEPENDENT_FLIP_MODES:
                indep_pct += pct

    half_refresh = detect_half_refresh_sync(sorted_ft, target_refresh_hz=target_refresh_hz)
    app_name = apps.most_common(1)[0][0] if apps else str(sidecar.get("application", "Unknown"))

    return RunMetrics(
        file_path=str(csv_path),
        test_id=test_id,
        run_index=run_index,
        valid=valid,
        invalid_reason=invalid_reason,
        application=app_name,
        frame_count=len(frame_ms),
        duration_sec=duration_sec,
        avg_fps=avg_fps,
        low_1pct_fps=low_1pct_fps,
        low_0_1pct_fps=low_0_1pct_fps,
        mean_frame_ms=mean_ft,
        median_frame_ms=med_ft,
        p95_frame_ms=p95_ft,
        p99_frame_ms=p99_ft,
        p99_9_frame_ms=p999_ft,
        max_frame_ms=max_ft,
        stddev_frame_ms=stddev_ft,
        stalls_gt_20ms=stalls_gt_20ms,
        stalls_gt_20ms_per_min=stalls_per_min,
        dropped_frames_pct=(dropped_count / dropped_total * 100.0) if dropped_total > 0 else None,
        displayed_avg_fps=disp_avg_fps,
        displayed_p99_ms=disp_p99,
        displayed_p99_9_ms=disp_p999,
        display_latency_median_ms=dl_med,
        display_latency_p99_ms=dl_p99,
        pc_latency_available=pc_available,
        pc_latency_source_col=pc_lat_col if pc_available else None,
        pc_latency_note=pc_note,
        pc_latency_median_ms=pc_med,
        pc_latency_p99_ms=pc_p99,
        present_api_median_ms=statistics.median(present_api_ms) if present_api_ms else None,
        gpu_busy_median_ms=statistics.median(gpu_busy_ms) if gpu_busy_ms else None,
        cpu_busy_median_ms=statistics.median(cpu_busy_ms) if cpu_busy_ms else None,
        present_mode_pct=pm_pct,
        independent_flip_pct=round(indep_pct, 2),
        half_refresh=half_refresh,
        obs=obs,
        gate_profile_override=sidecar.get("gate_profile"),
        baseline_id_override=sidecar.get("baseline_id"),
    )


# ---------------------------------------------------------------------------
# Gate evaluation & cohort aggregation
# ---------------------------------------------------------------------------

def _pct_loss(baseline_val: float, candidate_val: float) -> float:
    """Positive value means candidate FPS is lower (worse) than baseline."""
    if baseline_val <= 0.0:
        return 0.0
    return ((baseline_val - candidate_val) / baseline_val) * 100.0


def _aggregate_present_modes(runs: Sequence[RunMetrics]) -> Tuple[Dict[str, float], float]:
    all_modes: set[str] = set()
    for r in runs:
        all_modes.update(r.present_mode_pct.keys())
    if not all_modes:
        return {}, 0.0
    averaged: Dict[str, float] = {}
    for m in all_modes:
        vals = [r.present_mode_pct.get(m, 0.0) for r in runs]
        averaged[m] = round(float(statistics.median(vals)), 2)
    # Normalize slightly so stacked chart sums nicely to 100%
    total = sum(averaged.values())
    if total > 0:
        averaged = {k: round((v / total) * 100.0, 2) for k, v in sorted(averaged.items(), key=lambda kv: -kv[1])}
    indep = float(statistics.median([r.independent_flip_pct for r in runs]))
    return averaged, round(indep, 2)


def _evaluate_single_pair(
    cand: RunMetrics,
    base: RunMetrics,
    gate: Dict[str, float],
) -> bool:
    """Evaluate whether a single paired candidate run passes all hard gates against its paired baseline."""
    if _pct_loss(base.avg_fps, cand.avg_fps) > gate["max_avg_fps_loss_pct"]:
        return False
    if _pct_loss(base.low_1pct_fps, cand.low_1pct_fps) > gate["max_1pct_low_loss_pct"]:
        return False
    if _pct_loss(base.low_0_1pct_fps, cand.low_0_1pct_fps) > gate["max_0_1pct_low_loss_pct"]:
        return False

    if cand.pc_latency_available and base.pc_latency_available:
        assert cand.pc_latency_median_ms is not None and base.pc_latency_median_ms is not None
        assert cand.pc_latency_p99_ms is not None and base.pc_latency_p99_ms is not None
        if (cand.pc_latency_median_ms - base.pc_latency_median_ms) > gate["max_pc_latency_median_delta_ms"]:
            return False
        if (cand.pc_latency_p99_ms - base.pc_latency_p99_ms) > gate["max_pc_latency_p99_delta_ms"]:
            return False

    if cand.obs.present:
        if cand.obs.render_lag_pct is not None and cand.obs.render_lag_pct >= gate["max_obs_render_lag_pct_exclusive"]:
            return False
        if cand.obs.encode_lag_pct is not None and cand.obs.encode_lag_pct >= gate["max_obs_encode_lag_pct_exclusive"]:
            return False
        if cand.obs.audio_dropouts is not None and cand.obs.audio_dropouts > gate["max_audio_dropouts"]:
            return False

    if cand.half_refresh.severity == "CRITICAL":
        return False

    return True


def evaluate_benchmark_runs(
    runs: Sequence[RunMetrics],
    target_refresh_hz: float = 320.0,
    explicit_baseline_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Group runs by test_id, pair against baseline, apply Astra gates, and build verdict payload."""
    grouped: Dict[str, List[RunMetrics]] = defaultdict(list)
    for r in runs:
        grouped[r.test_id].append(r)

    # Sort runs inside each test_id by run_index
    for tid in grouped:
        grouped[tid].sort(key=lambda x: x.run_index)

    # Order test IDs cleanly (T0..T12 numeric order first, then any custom IDs)
    def _sort_key(tid: str) -> Tuple[int, int, str]:
        m = re.match(r"^T(\d+)$", tid)
        if m:
            return (0, int(m.group(1)), tid)
        return (1, 999, tid)

    ordered_ids = sorted(grouped.keys(), key=_sort_key)

    # Determine available baselines
    valid_by_id: Dict[str, List[RunMetrics]] = {
        tid: [r for r in grouped[tid] if r.valid] for tid in ordered_ids
    }
    default_cohort_baseline = explicit_baseline_id
    if not default_cohort_baseline:
        if valid_by_id.get("T1"):
            default_cohort_baseline = "T1"
        elif valid_by_id.get("T0"):
            default_cohort_baseline = "T0"
        elif ordered_ids:
            default_cohort_baseline = ordered_ids[0]
        else:
            default_cohort_baseline = "T1"

    # Compute baseline variance warnings (Astra: if baseline spread exceeds target, warn!)
    baseline_warnings: List[str] = []
    for base_tid in ("T0", "T1"):
        b_runs = valid_by_id.get(base_tid, [])
        if len(b_runs) >= 2:
            fps_vals = [r.avg_fps for r in b_runs]
            med_fps = statistics.median(fps_vals)
            spread_pct = ((max(fps_vals) - min(fps_vals)) / med_fps) * 100.0 if med_fps > 0 else 0.0
            if spread_pct > 2.0:
                baseline_warnings.append(
                    f"Baseline {base_tid} avg FPS spread across {len(b_runs)} runs is {spread_pct:.2f}% "
                    f"(exceeds 2.0% competitive target). Improve workload repeatability before finalizing."
                )

    verdicts: Dict[str, CandidateVerdict] = {}

    # Precompute median stats helper
    def _summarize_group(tid: str) -> Dict[str, Any]:
        v_runs = valid_by_id[tid]
        pm_pct, indep_pct = _aggregate_present_modes(v_runs)
        obs_runs = [r for r in v_runs if r.obs.present]
        hr_crit = [r for r in v_runs if r.half_refresh.severity == "CRITICAL"]
        hr_warn = [r for r in v_runs if r.half_refresh.severity == "WARNING"]
        if hr_crit:
            hr_sev = "CRITICAL"
            hr_reason = hr_crit[0].half_refresh.reason
        elif hr_warn:
            hr_sev = "WARNING"
            hr_reason = hr_warn[0].half_refresh.reason
        else:
            hr_sev = "NONE"
            hr_reason = "No half-refresh clustering detected."

        pc_runs = [r for r in v_runs if r.pc_latency_available]
        pc_avail = len(pc_runs) > 0
        pc_note = (
            pc_runs[0].pc_latency_note
            if pc_avail
            else (v_runs[0].pc_latency_note if v_runs else "Unavailable")
        )

        dropouts = [r.obs.audio_dropouts for r in obs_runs if r.obs.audio_dropouts is not None]
        return {
            "avg_fps": float(statistics.median([r.avg_fps for r in v_runs])),
            "low_1pct_fps": float(statistics.median([r.low_1pct_fps for r in v_runs])),
            "low_0_1pct_fps": float(statistics.median([r.low_0_1pct_fps for r in v_runs])),
            "median_frame_ms": float(statistics.median([r.median_frame_ms for r in v_runs])),
            "p95_frame_ms": float(statistics.median([r.p95_frame_ms for r in v_runs])),
            "p99_frame_ms": float(statistics.median([r.p99_frame_ms for r in v_runs])),
            "p99_9_frame_ms": float(statistics.median([r.p99_9_frame_ms for r in v_runs])),
            "stalls_gt_20ms_median": float(statistics.median([r.stalls_gt_20ms for r in v_runs])),
            "display_latency_median_ms": median_optional([r.display_latency_median_ms for r in v_runs]),
            "pc_latency_available": pc_avail,
            "pc_latency_note": pc_note,
            "pc_latency_median_ms": median_optional([r.pc_latency_median_ms for r in pc_runs]) if pc_avail else None,
            "pc_latency_p99_ms": median_optional([r.pc_latency_p99_ms for r in pc_runs]) if pc_avail else None,
            "gpu_busy_median_ms": median_optional([r.gpu_busy_median_ms for r in v_runs]),
            "cpu_busy_median_ms": median_optional([r.cpu_busy_median_ms for r in v_runs]),
            "present_mode_pct": pm_pct,
            "independent_flip_pct": indep_pct,
            "half_refresh_detected": hr_sev != "NONE",
            "half_refresh_severity": hr_sev,
            "half_refresh_cluster_pct": float(statistics.median([r.half_refresh.cluster_pct for r in v_runs])),
            "half_refresh_reason": hr_reason,
            "obs_present": len(obs_runs) > 0,
            "obs_render_lag_pct": median_optional([r.obs.render_lag_pct for r in obs_runs]),
            "obs_encode_lag_pct": median_optional([r.obs.encode_lag_pct for r in obs_runs]),
            "obs_network_dropped_pct": median_optional([r.obs.network_dropped_pct for r in obs_runs]),
            "obs_replay_save_ms_p95": median_optional([r.obs.replay_save_ms_p95 for r in obs_runs]),
            "obs_audio_dropouts_total": sum(dropouts) if dropouts else None,
        }

    summaries: Dict[str, Dict[str, Any]] = {}
    for tid in ordered_ids:
        if valid_by_id[tid]:
            summaries[tid] = _summarize_group(tid)

    for tid in ordered_ids:
        all_runs = grouped[tid]
        v_runs = valid_by_id[tid]
        meta = TEST_MATRIX.get(
            tid,
            {
                "name": tid,
                "description": f"Custom test configuration {tid}",
                "gate_profile": "competitive",
                "default_baseline": default_cohort_baseline,
            },
        )
        gate_profile = (
            next((r.gate_profile_override for r in v_runs if r.gate_profile_override), None)
            or meta["gate_profile"]
        )
        baseline_id = (
            next((r.baseline_id_override for r in v_runs if r.baseline_id_override), None)
            or (tid if gate_profile == "baseline" else default_cohort_baseline)
        )
        if baseline_id not in summaries:
            baseline_id = default_cohort_baseline

        if not v_runs:
            verdicts[tid] = CandidateVerdict(
                test_id=tid,
                name=meta["name"],
                description=meta["description"],
                gate_profile=gate_profile,
                baseline_id=baseline_id,
                verdict="INVESTIGATE",
                verdict_reasons=["All runs for this configuration were marked invalid."],
                run_count_total=len(all_runs),
                run_count_valid=0,
                paired_runs_total=0,
                paired_runs_passed=0,
                paired_runs_required=0,
                avg_fps=0.0,
                low_1pct_fps=0.0,
                low_0_1pct_fps=0.0,
                median_frame_ms=0.0,
                p95_frame_ms=0.0,
                p99_frame_ms=0.0,
                p99_9_frame_ms=0.0,
                stalls_gt_20ms_median=0.0,
                new_stalls_gt_20ms_runs_affected=0,
                display_latency_median_ms=None,
                pc_latency_available=False,
                pc_latency_note="No valid runs",
                pc_latency_median_ms=None,
                pc_latency_p99_ms=None,
                gpu_busy_median_ms=None,
                cpu_busy_median_ms=None,
                present_mode_pct={},
                independent_flip_pct=0.0,
                presentation_mode_changed=False,
                half_refresh_detected=False,
                half_refresh_severity="NONE",
                half_refresh_cluster_pct=0.0,
                half_refresh_reason="",
                avg_fps_loss_pct=None,
                low_1pct_loss_pct=None,
                low_0_1pct_loss_pct=None,
                pc_latency_median_delta_ms=None,
                pc_latency_p99_delta_ms=None,
                obs_present=False,
                obs_render_lag_pct=None,
                obs_encode_lag_pct=None,
                obs_network_dropped_pct=None,
                obs_replay_save_ms_p95=None,
                obs_audio_dropouts_total=None,
                gate_checks=[],
                runs=all_runs,
            )
            continue

        s = summaries[tid]

        # Baseline rows (T0, T1)
        if gate_profile == "baseline":
            base_reasons = ["Reference baseline cohort"]
            if s["half_refresh_severity"] == "CRITICAL":
                base_reasons.append(f"WARNING: Baseline itself exhibits half-refresh sync ({s['half_refresh_reason']})")
            verdicts[tid] = CandidateVerdict(
                test_id=tid,
                name=meta["name"],
                description=meta["description"],
                gate_profile="baseline",
                baseline_id=tid,
                verdict="BASELINE",
                verdict_reasons=base_reasons,
                run_count_total=len(all_runs),
                run_count_valid=len(v_runs),
                paired_runs_total=len(v_runs),
                paired_runs_passed=len(v_runs),
                paired_runs_required=0,
                avg_fps=s["avg_fps"],
                low_1pct_fps=s["low_1pct_fps"],
                low_0_1pct_fps=s["low_0_1pct_fps"],
                median_frame_ms=s["median_frame_ms"],
                p95_frame_ms=s["p95_frame_ms"],
                p99_frame_ms=s["p99_frame_ms"],
                p99_9_frame_ms=s["p99_9_frame_ms"],
                stalls_gt_20ms_median=s["stalls_gt_20ms_median"],
                new_stalls_gt_20ms_runs_affected=0,
                display_latency_median_ms=s["display_latency_median_ms"],
                pc_latency_available=s["pc_latency_available"],
                pc_latency_note=s["pc_latency_note"],
                pc_latency_median_ms=s["pc_latency_median_ms"],
                pc_latency_p99_ms=s["pc_latency_p99_ms"],
                gpu_busy_median_ms=s["gpu_busy_median_ms"],
                cpu_busy_median_ms=s["cpu_busy_median_ms"],
                present_mode_pct=s["present_mode_pct"],
                independent_flip_pct=s["independent_flip_pct"],
                presentation_mode_changed=False,
                half_refresh_detected=s["half_refresh_detected"],
                half_refresh_severity=s["half_refresh_severity"],
                half_refresh_cluster_pct=s["half_refresh_cluster_pct"],
                half_refresh_reason=s["half_refresh_reason"],
                avg_fps_loss_pct=0.0,
                low_1pct_loss_pct=0.0,
                low_0_1pct_loss_pct=0.0,
                pc_latency_median_delta_ms=0.0 if s["pc_latency_available"] else None,
                pc_latency_p99_delta_ms=0.0 if s["pc_latency_available"] else None,
                obs_present=s["obs_present"],
                obs_render_lag_pct=s["obs_render_lag_pct"],
                obs_encode_lag_pct=s["obs_encode_lag_pct"],
                obs_network_dropped_pct=s["obs_network_dropped_pct"],
                obs_replay_save_ms_p95=s["obs_replay_save_ms_p95"],
                obs_audio_dropouts_total=s["obs_audio_dropouts_total"],
                gate_checks=[],
                runs=all_runs,
            )
            continue

        # Candidate evaluation against paired baseline
        base_s = summaries[baseline_id]
        base_runs_by_idx = {r.run_index: r for r in valid_by_id[baseline_id]}
        gate = GATES.get(gate_profile, GATES["competitive"])

        avg_loss = _pct_loss(base_s["avg_fps"], s["avg_fps"])
        low1_loss = _pct_loss(base_s["low_1pct_fps"], s["low_1pct_fps"])
        low01_loss = _pct_loss(base_s["low_0_1pct_fps"], s["low_0_1pct_fps"])

        pc_med_delta: Optional[float] = None
        pc_p99_delta: Optional[float] = None
        if s["pc_latency_available"] and base_s["pc_latency_available"]:
            pc_med_delta = s["pc_latency_median_ms"] - base_s["pc_latency_median_ms"]
            pc_p99_delta = s["pc_latency_p99_ms"] - base_s["pc_latency_p99_ms"]

        # Paired run checks (4 of 5 rule)
        paired_total = 0
        paired_passed = 0
        new_stalls_runs_affected = 0
        for r in v_runs:
            paired_base = base_runs_by_idx.get(r.run_index)
            if paired_base is None and valid_by_id[baseline_id]:
                paired_base = valid_by_id[baseline_id][0]
            if paired_base is not None:
                paired_total += 1
                if _evaluate_single_pair(r, paired_base, gate):
                    paired_passed += 1
                if r.stalls_gt_20ms > paired_base.stalls_gt_20ms:
                    new_stalls_runs_affected += 1

        paired_required = int(math.ceil(0.8 * paired_total)) if paired_total >= 5 else paired_total

        checks: List[GateCheck] = []
        hard_failures: List[str] = []
        investigate_flags: List[str] = []

        # 1. Avg FPS loss
        ok_avg = avg_loss <= gate["max_avg_fps_loss_pct"]
        checks.append(GateCheck(
            name="avg_fps_loss",
            metric_label="Avg FPS Loss",
            measured=round(avg_loss, 3),
            threshold_desc=f"<= {gate['max_avg_fps_loss_pct']:.1f}%",
            status="PASS" if ok_avg else "FAIL",
            detail=f"{s['avg_fps']:.1f} vs {base_s['avg_fps']:.1f} FPS ({avg_loss:+.2f}%)",
        ))
        if not ok_avg:
            hard_failures.append(f"Avg FPS loss {avg_loss:.2f}% exceeds <= {gate['max_avg_fps_loss_pct']:.1f}% gate")

        # 2. 1% low degradation
        ok_1 = low1_loss <= gate["max_1pct_low_loss_pct"]
        checks.append(GateCheck(
            name="low_1pct_loss",
            metric_label="1% Low Degradation (1000/P99)",
            measured=round(low1_loss, 3),
            threshold_desc=f"<= {gate['max_1pct_low_loss_pct']:.1f}%",
            status="PASS" if ok_1 else "FAIL",
            detail=f"{s['low_1pct_fps']:.1f} vs {base_s['low_1pct_fps']:.1f} FPS ({low1_loss:+.2f}%)",
        ))
        if not ok_1:
            hard_failures.append(f"1% low degradation {low1_loss:.2f}% exceeds <= {gate['max_1pct_low_loss_pct']:.1f}% gate")

        # 3. 0.1% low degradation (most important competitive safeguard)
        ok_01 = low01_loss <= gate["max_0_1pct_low_loss_pct"]
        checks.append(GateCheck(
            name="low_0_1pct_loss",
            metric_label="0.1% Low Degradation (1000/P99.9)",
            measured=round(low01_loss, 3),
            threshold_desc=f"<= {gate['max_0_1pct_low_loss_pct']:.1f}%",
            status="PASS" if ok_01 else "FAIL",
            detail=f"{s['low_0_1pct_fps']:.1f} vs {base_s['low_0_1pct_fps']:.1f} FPS ({low01_loss:+.2f}%)",
        ))
        if not ok_01:
            hard_failures.append(f"0.1% low degradation {low01_loss:.2f}% exceeds <= {gate['max_0_1pct_low_loss_pct']:.1f}% gate")

        # 4. Median PC Latency (only if true click-to-photon PC latency is available)
        if pc_med_delta is not None:
            ok_pc_med = pc_med_delta <= gate["max_pc_latency_median_delta_ms"]
            checks.append(GateCheck(
                name="pc_latency_median_delta",
                metric_label="Median PC Latency Delta",
                measured=round(pc_med_delta, 3),
                threshold_desc=f"<= {gate['max_pc_latency_median_delta_ms']:.1f} ms",
                status="PASS" if ok_pc_med else "FAIL",
                detail=f"{s['pc_latency_median_ms']:.2f} vs {base_s['pc_latency_median_ms']:.2f} ms ({pc_med_delta:+.2f} ms)",
            ))
            if not ok_pc_med:
                hard_failures.append(
                    f"Median PC latency +{pc_med_delta:.2f} ms exceeds <= {gate['max_pc_latency_median_delta_ms']:.1f} ms"
                )
        else:
            checks.append(GateCheck(
                name="pc_latency_median_delta",
                metric_label="Median PC Latency Delta",
                measured=None,
                threshold_desc=f"<= {gate['max_pc_latency_median_delta_ms']:.1f} ms (if supported)",
                status="NA",
                detail=s["pc_latency_note"],
            ))

        # 5. P99 PC Latency
        if pc_p99_delta is not None:
            ok_pc_p99 = pc_p99_delta <= gate["max_pc_latency_p99_delta_ms"]
            checks.append(GateCheck(
                name="pc_latency_p99_delta",
                metric_label="P99 PC Latency Delta",
                measured=round(pc_p99_delta, 3),
                threshold_desc=f"<= {gate['max_pc_latency_p99_delta_ms']:.1f} ms",
                status="PASS" if ok_pc_p99 else "FAIL",
                detail=f"{s['pc_latency_p99_ms']:.2f} vs {base_s['pc_latency_p99_ms']:.2f} ms ({pc_p99_delta:+.2f} ms)",
            ))
            if not ok_pc_p99:
                hard_failures.append(
                    f"P99 PC latency +{pc_p99_delta:.2f} ms exceeds <= {gate['max_pc_latency_p99_delta_ms']:.1f} ms"
                )
        else:
            checks.append(GateCheck(
                name="pc_latency_p99_delta",
                metric_label="P99 PC Latency Delta",
                measured=None,
                threshold_desc=f"<= {gate['max_pc_latency_p99_delta_ms']:.1f} ms (if supported)",
                status="NA",
                detail=s["pc_latency_note"],
            ))

        # 6. OBS render lag (< 0.1%)
        if s["obs_render_lag_pct"] is not None:
            ok_rlag = s["obs_render_lag_pct"] < gate["max_obs_render_lag_pct_exclusive"]
            checks.append(GateCheck(
                name="obs_render_lag",
                metric_label="OBS Rendering Lag",
                measured=round(s["obs_render_lag_pct"], 4),
                threshold_desc=f"< {gate['max_obs_render_lag_pct_exclusive']:.1f}%",
                status="PASS" if ok_rlag else "FAIL",
                detail=f"{s['obs_render_lag_pct']:.3f}% missed render frames",
            ))
            if not ok_rlag:
                hard_failures.append(f"OBS rendering lag {s['obs_render_lag_pct']:.3f}% violates < 0.1% gate")
        else:
            checks.append(GateCheck(
                name="obs_render_lag",
                metric_label="OBS Rendering Lag",
                measured=None,
                threshold_desc="< 0.1%",
                status="NA",
                detail="No OBS sidecar telemetry attached",
            ))

        # 7. OBS encode lag (< 0.1%)
        if s["obs_encode_lag_pct"] is not None:
            ok_elag = s["obs_encode_lag_pct"] < gate["max_obs_encode_lag_pct_exclusive"]
            checks.append(GateCheck(
                name="obs_encode_lag",
                metric_label="OBS Encoding Lag",
                measured=round(s["obs_encode_lag_pct"], 4),
                threshold_desc=f"< {gate['max_obs_encode_lag_pct_exclusive']:.1f}%",
                status="PASS" if ok_elag else "FAIL",
                detail=f"{s['obs_encode_lag_pct']:.3f}% skipped encode frames",
            ))
            if not ok_elag:
                hard_failures.append(f"OBS encoding lag {s['obs_encode_lag_pct']:.3f}% violates < 0.1% gate")
        else:
            checks.append(GateCheck(
                name="obs_encode_lag",
                metric_label="OBS Encoding Lag",
                measured=None,
                threshold_desc="< 0.1%",
                status="NA",
                detail="No OBS sidecar telemetry attached",
            ))

        # 8. Audio dropouts (Zero)
        if s["obs_audio_dropouts_total"] is not None:
            ok_audio = s["obs_audio_dropouts_total"] == 0
            checks.append(GateCheck(
                name="audio_dropouts",
                metric_label="Audio Dropouts",
                measured=float(s["obs_audio_dropouts_total"]),
                threshold_desc="0",
                status="PASS" if ok_audio else "FAIL",
                detail=f"{s['obs_audio_dropouts_total']} detected dropout(s)",
            ))
            if not ok_audio:
                hard_failures.append(f"Detected {s['obs_audio_dropouts_total']} audio dropout(s) (must be 0)")
        else:
            checks.append(GateCheck(
                name="audio_dropouts",
                metric_label="Audio Dropouts",
                measured=None,
                threshold_desc="0",
                status="NA",
                detail="No audio continuity telemetry attached",
            ))

        # 9. Repeatable new stalls > 20 ms
        new_stalls_median = max(0.0, s["stalls_gt_20ms_median"] - base_s["stalls_gt_20ms_median"])
        repeatable_stalls = (
            (len(v_runs) >= 2 and new_stalls_runs_affected >= 2)
            or (len(v_runs) == 1 and new_stalls_median >= 2.0)
        )
        checks.append(GateCheck(
            name="repeatable_stalls_20ms",
            metric_label="Repeatable New Stalls (>20 ms)",
            measured=round(new_stalls_median, 2),
            threshold_desc="0 repeatable",
            status="FAIL" if repeatable_stalls else "PASS",
            detail=(
                f"Median {s['stalls_gt_20ms_median']:.1f} vs baseline {base_s['stalls_gt_20ms_median']:.1f} "
                f"({new_stalls_runs_affected}/{len(v_runs)} runs elevated)"
            ),
        ))
        if repeatable_stalls:
            hard_failures.append(
                f"Repeatable new >20 ms stalls detected ({new_stalls_runs_affected}/{len(v_runs)} runs)"
            )
        elif new_stalls_median >= 1.0:
            investigate_flags.append(
                f"Isolated >20 ms stall (+{new_stalls_median:.0f} vs baseline); run 5 paired runs to verify repeatability"
            )

        # 10. Half-Refresh Sync Detector
        if s["half_refresh_severity"] == "CRITICAL":
            hard_failures.append(s["half_refresh_reason"])
        elif s["half_refresh_severity"] == "WARNING":
            investigate_flags.append(s["half_refresh_reason"])

        # 11. Presentation-mode shift check (Astra: investigate persistent presentation-mode changes even if averages pass)
        pres_changed = (
            base_s["independent_flip_pct"] >= 80.0
            and s["independent_flip_pct"] < 80.0
            and (base_s["independent_flip_pct"] - s["independent_flip_pct"]) >= 10.0
        )
        if pres_changed:
            investigate_flags.append(
                f"Presentation-mode shift: Independent Flip dropped from {base_s['independent_flip_pct']:.1f}% "
                f"to {s['independent_flip_pct']:.1f}% (DWM composition overhead risk)."
            )

        # 12. Paired run consistency (4 of 5 rule)
        if paired_total >= 5 and paired_passed < paired_required:
            hard_failures.append(
                f"Paired run consistency failed: {paired_passed}/{paired_total} passed (need >= {paired_required})"
            )

        if hard_failures:
            verdict = "FAIL"
            reasons = hard_failures + investigate_flags
        elif investigate_flags:
            verdict = "INVESTIGATE"
            reasons = investigate_flags
        else:
            verdict = "PASS"
            reasons = [f"All {gate_profile} gates passed against paired baseline {baseline_id}."]

        verdicts[tid] = CandidateVerdict(
            test_id=tid,
            name=meta["name"],
            description=meta["description"],
            gate_profile=gate_profile,
            baseline_id=baseline_id,
            verdict=verdict,
            verdict_reasons=reasons,
            run_count_total=len(all_runs),
            run_count_valid=len(v_runs),
            paired_runs_total=paired_total,
            paired_runs_passed=paired_passed,
            paired_runs_required=paired_required,
            avg_fps=s["avg_fps"],
            low_1pct_fps=s["low_1pct_fps"],
            low_0_1pct_fps=s["low_0_1pct_fps"],
            median_frame_ms=s["median_frame_ms"],
            p95_frame_ms=s["p95_frame_ms"],
            p99_frame_ms=s["p99_frame_ms"],
            p99_9_frame_ms=s["p99_9_frame_ms"],
            stalls_gt_20ms_median=s["stalls_gt_20ms_median"],
            new_stalls_gt_20ms_runs_affected=new_stalls_runs_affected,
            display_latency_median_ms=s["display_latency_median_ms"],
            pc_latency_available=s["pc_latency_available"],
            pc_latency_note=s["pc_latency_note"],
            pc_latency_median_ms=s["pc_latency_median_ms"],
            pc_latency_p99_ms=s["pc_latency_p99_ms"],
            gpu_busy_median_ms=s["gpu_busy_median_ms"],
            cpu_busy_median_ms=s["cpu_busy_median_ms"],
            present_mode_pct=s["present_mode_pct"],
            independent_flip_pct=s["independent_flip_pct"],
            presentation_mode_changed=pres_changed,
            half_refresh_detected=s["half_refresh_detected"],
            half_refresh_severity=s["half_refresh_severity"],
            half_refresh_cluster_pct=s["half_refresh_cluster_pct"],
            half_refresh_reason=s["half_refresh_reason"],
            avg_fps_loss_pct=avg_loss,
            low_1pct_loss_pct=low1_loss,
            low_0_1pct_loss_pct=low01_loss,
            pc_latency_median_delta_ms=pc_med_delta,
            pc_latency_p99_delta_ms=pc_p99_delta,
            obs_present=s["obs_present"],
            obs_render_lag_pct=s["obs_render_lag_pct"],
            obs_encode_lag_pct=s["obs_encode_lag_pct"],
            obs_network_dropped_pct=s["obs_network_dropped_pct"],
            obs_replay_save_ms_p95=s["obs_replay_save_ms_p95"],
            obs_audio_dropouts_total=s["obs_audio_dropouts_total"],
            gate_checks=checks,
            runs=all_runs,
        )

    # Pick recommended competitive capture winner (prefer passing OBS candidates T6/T7/T8/T9, scored by 0.1% low loss)
    passing_obs_capture = [
        v for v in verdicts.values()
        if v.test_id in ("T6", "T7", "T8", "T9", "T10") and v.verdict == "PASS"
    ]
    passing_any_comp = [
        v for v in verdicts.values()
        if v.gate_profile == "competitive" and v.verdict == "PASS" and v.test_id != "T4" and v.test_id != "T5"
    ]
    recommended_winner: Optional[str] = None
    phase0_exit_met = False
    if passing_obs_capture:
        passing_obs_capture.sort(key=lambda v: (v.low_0_1pct_loss_pct or 999.0, v.low_1pct_loss_pct or 999.0))
        recommended_winner = passing_obs_capture[0].test_id
        phase0_exit_met = True
    elif passing_any_comp:
        passing_any_comp.sort(key=lambda v: (v.low_0_1pct_loss_pct or 999.0, v.low_1pct_loss_pct or 999.0))
        recommended_winner = passing_any_comp[0].test_id
        phase0_exit_met = True

    return {
        "schema_version": SCHEMA_VERSION,
        "generated_at_utc": dt.datetime.now(dt.timezone.utc).isoformat(),
        "target_refresh_hz": target_refresh_hz,
        "frame_budget_ms": round(1000.0 / target_refresh_hz, 4),
        "half_refresh_hz": target_refresh_hz / 2.0,
        "half_refresh_interval_ms": round(1000.0 / (target_refresh_hz / 2.0), 4),
        "primary_baseline_id": default_cohort_baseline,
        "phase0_exit_condition_met": phase0_exit_met,
        "recommended_winner": recommended_winner,
        "baseline_warnings": baseline_warnings,
        "gates": GATES,
        "results": {tid: asdict(verdicts[tid]) for tid in ordered_ids},
    }


# ---------------------------------------------------------------------------
# HTML / SVG Dark-Obsidian Dashboard Generator
# ---------------------------------------------------------------------------

def _svg_fps_chart(results: List[Dict[str, Any]], target_refresh_hz: float) -> str:
    """Generate grouped bar chart SVG comparing Avg FPS, 1% Low, and 0.1% Low."""
    if not results:
        return ""
    width = 960
    height = 330
    pad_l, pad_r, pad_t, pad_b = 58, 24, 34, 62
    plot_w = width - pad_l - pad_r
    plot_h = height - pad_t - pad_b

    max_fps = max(
        target_refresh_hz + 20.0,
        max((r["avg_fps"] for r in results), default=320.0) * 1.08,
    )
    y_max = math.ceil(max_fps / 40.0) * 40.0

    def y_of(val: float) -> float:
        return pad_t + plot_h * (1.0 - max(0.0, min(val, y_max)) / y_max)

    lines: List[str] = [
        f'<svg viewBox="0 0 {width} {height}" class="chart-svg" role="img" aria-label="FPS Comparison Chart">',
        '<rect x="0" y="0" width="100%" height="100%" rx="12" fill="#0d1117"/>',
    ]

    # Grid lines
    for step in range(0, int(y_max) + 1, 40):
        y = y_of(float(step))
        lines.append(
            f'<line x1="{pad_l}" y1="{y:.1f}" x2="{width - pad_r}" y2="{y:.1f}" '
            f'stroke="#1f2937" stroke-width="1"/>'
        )
        lines.append(
            f'<text x="{pad_l - 8}" y="{y + 4:.1f}" text-anchor="end" fill="#8b949e" font-size="11">{step}</text>'
        )

    # 320 Hz and 160 Hz reference lines
    y_ref = y_of(target_refresh_hz)
    lines.append(
        f'<line x1="{pad_l}" y1="{y_ref:.1f}" x2="{width - pad_r}" y2="{y_ref:.1f}" '
        f'stroke="#38bdf8" stroke-dasharray="5,4" stroke-width="1.2" opacity="0.8"/>'
    )
    lines.append(
        f'<text x="{width - pad_r - 4}" y="{y_ref - 5:.1f}" text-anchor="end" fill="#38bdf8" font-size="10.5">'
        f'{target_refresh_hz:.0f} Hz Target</text>'
    )

    y_half = y_of(target_refresh_hz / 2.0)
    lines.append(
        f'<line x1="{pad_l}" y1="{y_half:.1f}" x2="{width - pad_r}" y2="{y_half:.1f}" '
        f'stroke="#f43f5e" stroke-dasharray="4,4" stroke-width="1.2" opacity="0.85"/>'
    )
    lines.append(
        f'<text x="{width - pad_r - 4}" y="{y_half - 5:.1f}" text-anchor="end" fill="#fb7185" font-size="10.5">'
        f'{target_refresh_hz / 2.0:.0f} Hz Half-Refresh Ceiling</text>'
    )

    # Grouped bars
    n = len(results)
    group_w = plot_w / max(n, 1)
    bar_w = min(22.0, (group_w * 0.72) / 3.0)
    gap = 3.0
    colors = ("#38bdf8", "#a78bfa", "#34d399")  # Avg, 1% low, 0.1% low

    for i, r in enumerate(results):
        cx = pad_l + group_w * (i + 0.5)
        start_x = cx - (3 * bar_w + 2 * gap) / 2.0
        vals = (r["avg_fps"], r["low_1pct_fps"], r["low_0_1pct_fps"])
        for j, v in enumerate(vals):
            bx = start_x + j * (bar_w + gap)
            by = y_of(v)
            bh = max(1.0, (pad_t + plot_h) - by)
            fill = "#f43f5e" if (r["half_refresh_severity"] == "CRITICAL" and j == 0) else colors[j]
            lines.append(
                f'<rect x="{bx:.1f}" y="{by:.1f}" width="{bar_w:.1f}" height="{bh:.1f}" '
                f'rx="3" fill="{fill}" opacity="0.92">'
                f'<title>{html.escape(r["test_id"])}: {v:.1f} FPS</title></rect>'
            )
            if bar_w >= 14:
                lines.append(
                    f'<text x="{bx + bar_w / 2:.1f}" y="{by - 4:.1f}" text-anchor="middle" '
                    f'fill="#c9d1d9" font-size="9">{v:.0f}</text>'
                )

        # X-axis label
        lines.append(
            f'<text x="{cx:.1f}" y="{pad_t + plot_h + 18:.1f}" text-anchor="middle" '
            f'fill="#e6edf3" font-weight="600" font-size="11.5">{html.escape(r["test_id"])}</text>'
        )
        short_name = r["name"][:14] + ("…" if len(r["name"]) > 14 else "")
        lines.append(
            f'<text x="{cx:.1f}" y="{pad_t + plot_h + 33:.1f}" text-anchor="middle" '
            f'fill="#8b949e" font-size="9.5">{html.escape(short_name)}</text>'
        )

    # Legend
    legend_items = [("Avg FPS", colors[0]), ("1% Low (1000/P99)", colors[1]), ("0.1% Low (1000/P99.9)", colors[2])]
    lx = pad_l
    for label, col in legend_items:
        lines.append(f'<rect x="{lx}" y="10" width="11" height="11" rx="2" fill="{col}"/>')
        lines.append(f'<text x="{lx + 16}" y="19.5" fill="#c9d1d9" font-size="11">{label}</text>')
        lx += 150

    lines.append("</svg>")
    return "\n".join(lines)


def _svg_frametime_percentile_chart(results: List[Dict[str, Any]], target_refresh_hz: float) -> str:
    """Generate SVG showing P50 / P95 / P99 / P99.9 frame-time intervals in ms."""
    if not results:
        return ""
    width = 960
    height = 290
    pad_l, pad_r, pad_t, pad_b = 58, 24, 34, 52
    plot_w = width - pad_l - pad_r
    plot_h = height - pad_t - pad_b

    max_ms = max(10.0, max((r["p99_9_frame_ms"] for r in results), default=10.0) * 1.15)
    y_max = math.ceil(max_ms / 2.0) * 2.0

    def y_of(ms: float) -> float:
        return pad_t + plot_h * (1.0 - max(0.0, min(ms, y_max)) / y_max)

    lines: List[str] = [
        f'<svg viewBox="0 0 {width} {height}" class="chart-svg" role="img" aria-label="Frame-Time Percentile Chart">',
        '<rect x="0" y="0" width="100%" height="100%" rx="12" fill="#0d1117"/>',
    ]

    step = 2 if y_max <= 16 else 4
    for v in range(0, int(y_max) + 1, step):
        y = y_of(float(v))
        lines.append(f'<line x1="{pad_l}" y1="{y:.1f}" x2="{width - pad_r}" y2="{y:.1f}" stroke="#1f2937" stroke-width="1"/>')
        lines.append(f'<text x="{pad_l - 8}" y="{y + 4:.1f}" text-anchor="end" fill="#8b949e" font-size="11">{v} ms</text>')

    budget_ms = 1000.0 / target_refresh_hz
    half_ms = 1000.0 / (target_refresh_hz / 2.0)
    for val, col, label in (
        (budget_ms, "#38bdf8", f"{budget_ms:.3f} ms ({target_refresh_hz:.0f} Hz budget)"),
        (half_ms, "#f43f5e", f"{half_ms:.2f} ms (Half-Refresh Sync)"),
    ):
        if val <= y_max:
            y = y_of(val)
            lines.append(
                f'<line x1="{pad_l}" y1="{y:.1f}" x2="{width - pad_r}" y2="{y:.1f}" '
                f'stroke="{col}" stroke-dasharray="4,4" stroke-width="1.2" opacity="0.85"/>'
            )
            lines.append(
                f'<text x="{width - pad_r - 4}" y="{y - 4:.1f}" text-anchor="end" fill="{col}" font-size="10">{label}</text>'
            )

    n = len(results)
    group_w = plot_w / max(n, 1)
    bar_w = min(15.0, (group_w * 0.72) / 4.0)
    gap = 2.5
    p_cols = ("#34d399", "#38bdf8", "#f59e0b", "#f43f5e")

    for i, r in enumerate(results):
        cx = pad_l + group_w * (i + 0.5)
        start_x = cx - (4 * bar_w + 3 * gap) / 2.0
        vals = (r["median_frame_ms"], r["p95_frame_ms"], r["p99_frame_ms"], r["p99_9_frame_ms"])
        labels = ("P50", "P95", "P99", "P99.9")
        for j, v in enumerate(vals):
            bx = start_x + j * (bar_w + gap)
            by = y_of(v)
            bh = max(1.0, (pad_t + plot_h) - by)
            lines.append(
                f'<rect x="{bx:.1f}" y="{by:.1f}" width="{bar_w:.1f}" height="{bh:.1f}" '
                f'rx="2.5" fill="{p_cols[j]}" opacity="0.9">'
                f'<title>{html.escape(r["test_id"])} {labels[j]}: {v:.2f} ms</title></rect>'
            )
        lines.append(
            f'<text x="{cx:.1f}" y="{pad_t + plot_h + 18:.1f}" text-anchor="middle" '
            f'fill="#e6edf3" font-weight="600" font-size="11.5">{html.escape(r["test_id"])}</text>'
        )

    lx = pad_l
    for lbl, col in zip(("P50 (Median)", "P95", "P99 (1% Low)", "P99.9 (0.1% Low)"), p_cols):
        lines.append(f'<rect x="{lx}" y="10" width="11" height="11" rx="2" fill="{col}"/>')
        lines.append(f'<text x="{lx + 16}" y="19.5" fill="#c9d1d9" font-size="11">{lbl}</text>')
        lx += 130

    lines.append("</svg>")
    return "\n".join(lines)


def _svg_present_mode_chart(results: List[Dict[str, Any]]) -> str:
    """Generate horizontal stacked bar SVG of PresentMode composition per test."""
    if not results:
        return ""
    row_h = 30
    pad_l, pad_r, pad_t, pad_b = 110, 28, 36, 18
    width = 960
    height = pad_t + pad_b + len(results) * row_h
    bar_area_w = width - pad_l - pad_r

    def mode_color(mode: str) -> str:
        low = mode.lower()
        if "hardware: independent flip" in low:
            return "#10b981"
        if "hardware composed: independent flip" in low:
            return "#34d399"
        if "hardware: legacy flip" in low:
            return "#38bdf8"
        if "composed: flip" in low:
            return "#f59e0b"
        if "composed: copy" in low:
            return "#f43f5e"
        return "#8b949e"

    lines: List[str] = [
        f'<svg viewBox="0 0 {width} {height}" class="chart-svg" role="img" aria-label="PresentMode Composition Chart">',
        '<rect x="0" y="0" width="100%" height="100%" rx="12" fill="#0d1117"/>',
    ]

    legend = [
        ("HW Independent Flip", "#10b981"),
        ("HW Composed Indep. Flip", "#34d399"),
        ("Composed: Flip", "#f59e0b"),
        ("Composed: Copy", "#f43f5e"),
    ]
    lx = pad_l
    for lbl, col in legend:
        lines.append(f'<rect x="{lx}" y="10" width="11" height="11" rx="2" fill="{col}"/>')
        lines.append(f'<text x="{lx + 16}" y="19.5" fill="#c9d1d9" font-size="11">{lbl}</text>')
        lx += 175

    for i, r in enumerate(results):
        y = pad_t + i * row_h
        lines.append(
            f'<text x="{pad_l - 10}" y="{y + 16}" text-anchor="end" fill="#e6edf3" '
            f'font-weight="600" font-size="11.5">{html.escape(r["test_id"])}</text>'
        )
        cur_x = float(pad_l)
        pm = r.get("present_mode_pct", {})
        if not pm:
            lines.append(
                f'<rect x="{pad_l}" y="{y + 4}" width="{bar_area_w}" height="18" rx="4" fill="#1f2937"/>'
            )
            lines.append(
                f'<text x="{pad_l + 8}" y="{y + 16}" fill="#8b949e" font-size="10">No PresentMode column</text>'
            )
            continue
        for mode, pct in pm.items():
            seg_w = max(0.0, (pct / 100.0) * bar_area_w)
            if seg_w < 0.5:
                continue
            col = mode_color(mode)
            lines.append(
                f'<rect x="{cur_x:.1f}" y="{y + 4}" width="{seg_w:.1f}" height="18" fill="{col}" opacity="0.92">'
                f'<title>{html.escape(r["test_id"])} — {html.escape(mode)}: {pct:.1f}%</title></rect>'
            )
            if seg_w >= 58:
                lines.append(
                    f'<text x="{cur_x + seg_w / 2:.1f}" y="{y + 16}" text-anchor="middle" '
                    f'fill="#0b0f14" font-weight="700" font-size="9.5">{pct:.1f}%</text>'
                )
            cur_x += seg_w

    lines.append("</svg>")
    return "\n".join(lines)


def render_html_report(verdict_data: Dict[str, Any]) -> str:
    """Render standalone dark-obsidian HTML/SVG benchmark dashboard."""
    results_map: Dict[str, Dict[str, Any]] = verdict_data["results"]
    results_list = list(results_map.values())
    refresh_hz = float(verdict_data["target_refresh_hz"])
    budget_ms = float(verdict_data["frame_budget_ms"])
    winner_id = verdict_data.get("recommended_winner")
    exit_met = bool(verdict_data.get("phase0_exit_condition_met"))
    baseline_id = verdict_data.get("primary_baseline_id", "T1")
    baseline_warnings = verdict_data.get("baseline_warnings", [])

    def badge_cls(v: str) -> str:
        return {
            "PASS": "badge-pass",
            "FAIL": "badge-fail",
            "INVESTIGATE": "badge-warn",
            "BASELINE": "badge-base",
        }.get(v, "badge-base")

    def fmt_delta(val: Optional[float], suffix: str = "%", invert_good: bool = True) -> str:
        if val is None:
            return '<span class="muted">N/A</span>'
        cls = "muted"
        if invert_good:
            cls = "good" if val <= 1.5 else ("warn" if val <= 4.0 else "bad")
        return f'<span class="{cls}">{val:+.2f}{suffix}</span>'

    # Summary table rows
    table_rows: List[str] = []
    for r in results_list:
        pc_cell = (
            f'{r["pc_latency_median_ms"]:.2f} ms ({r["pc_latency_median_delta_ms"]:+.2f})'
            if r["pc_latency_available"] and r["pc_latency_median_ms"] is not None and r["pc_latency_median_delta_ms"] is not None
            else '<span class="muted" title="DisplayLatency is NOT click-to-photon PC latency">Unavailable</span>'
        )
        obs_cell = (
            f'R: {r["obs_render_lag_pct"]:.2f}% / E: {r["obs_encode_lag_pct"]:.2f}%'
            if r["obs_present"] and r["obs_render_lag_pct"] is not None and r["obs_encode_lag_pct"] is not None
            else '<span class="muted">—</span>'
        )
        save_cell = (
            f'{r["obs_replay_save_ms_p95"]:.0f} ms'
            if r.get("obs_replay_save_ms_p95") is not None
            else '<span class="muted">—</span>'
        )
        hr_tag = ""
        if r["half_refresh_severity"] == "CRITICAL":
            hr_tag = '<span class="pill pill-fail">HALF-REFRESH 6.25ms</span>'
        elif r["half_refresh_severity"] == "WARNING":
            hr_tag = '<span class="pill pill-warn">6.25ms CLUSTER</span>'
        if r.get("presentation_mode_changed"):
            hr_tag += ' <span class="pill pill-warn">COMPOSED SHIFT</span>'

        table_rows.append(
            f"""
            <tr>
              <td><strong>{html.escape(r["test_id"])}</strong><div class="sub">{html.escape(r["name"])}</div>{hr_tag}</td>
              <td><span class="badge {badge_cls(r["verdict"])}">{html.escape(r["verdict"])}</span><div class="sub">{html.escape(r["gate_profile"])}</div></td>
              <td class="num">{r["avg_fps"]:.1f}<div class="sub">{fmt_delta(r["avg_fps_loss_pct"])}</div></td>
              <td class="num">{r["low_1pct_fps"]:.1f}<div class="sub">{fmt_delta(r["low_1pct_loss_pct"])}</div></td>
              <td class="num">{r["low_0_1pct_fps"]:.1f}<div class="sub">{fmt_delta(r["low_0_1pct_loss_pct"])}</div></td>
              <td class="num">{r["p99_frame_ms"]:.2f} / {r["p99_9_frame_ms"]:.2f} ms</td>
              <td class="num">{r["independent_flip_pct"]:.1f}%</td>
              <td class="num">{pc_cell}</td>
              <td class="num">{obs_cell}<div class="sub">Save P95: {save_cell}</div></td>
              <td class="num">{r["run_count_valid"]}/{r["run_count_total"]}</td>
            </tr>
            """
        )

    # Diagnostic cards for non-trivial findings
    diag_cards: List[str] = []
    for w in baseline_warnings:
        diag_cards.append(f'<div class="alert alert-warn"><strong>Baseline Variance Warning:</strong> {html.escape(w)}</div>')
    for r in results_list:
        if r["verdict"] in ("FAIL", "INVESTIGATE"):
            cls = "alert-fail" if r["verdict"] == "FAIL" else "alert-warn"
            reasons_html = "".join(f"<li>{html.escape(x)}</li>" for x in r["verdict_reasons"])
            diag_cards.append(
                f'<div class="alert {cls}"><strong>{html.escape(r["test_id"])} — {html.escape(r["name"])} '
                f'({html.escape(r["verdict"])})</strong><ul>{reasons_html}</ul></div>'
            )

    fps_svg = _svg_fps_chart(results_list, refresh_hz)
    ft_svg = _svg_frametime_percentile_chart(results_list, refresh_hz)
    pm_svg = _svg_present_mode_chart(results_list)

    winner_banner = (
        f'<span class="badge badge-pass">PHASE 0 EXIT MET</span> Recommended Winner: <strong>{html.escape(winner_id)}</strong> '
        f'({html.escape(results_map[winner_id]["name"])})'
        if exit_met and winner_id and winner_id in results_map
        else '<span class="badge badge-fail">PHASE 0 NOT QUALIFIED</span> No candidate passed all competitive replay gates yet.'
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>ZeroFrame — 320 Hz PresentMon Benchmark Verdict</title>
<style>
  :root {{
    --bg: #070a0f;
    --panel: #0d1117;
    --panel-2: #111824;
    --border: #1f2937;
    --text: #e6edf3;
    --muted: #8b949e;
    --cyan: #38bdf8;
    --emerald: #10b981;
    --amber: #f59e0b;
    --crimson: #f43f5e;
  }}
  * {{ box-sizing: border-box; }}
  body {{
    margin: 0; padding: 28px;
    background: radial-gradient(circle at top right, #0f172a 0%, var(--bg) 52%);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    line-height: 1.5;
  }}
  .wrap {{ max-width: 1200px; margin: 0 auto; }}
  header {{
    display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end;
    gap: 16px; border-bottom: 1px solid var(--border); padding-bottom: 18px; margin-bottom: 22px;
  }}
  h1 {{ margin: 0; font-size: 1.65rem; letter-spacing: -0.02em; }}
  .brand {{ color: var(--cyan); font-weight: 800; }}
  .meta {{ color: var(--muted); font-size: 0.88rem; }}
  .banner {{
    background: linear-gradient(90deg, rgba(16,185,129,0.12), rgba(56,189,248,0.08));
    border: 1px solid rgba(56,189,248,0.28); border-radius: 12px;
    padding: 14px 18px; margin-bottom: 22px; font-size: 0.96rem;
  }}
  .kpis {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; margin-bottom: 24px; }}
  .kpi {{
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px;
  }}
  .kpi-label {{ color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.06em; }}
  .kpi-val {{ font-size: 1.35rem; font-weight: 700; margin-top: 4px; }}
  .card {{
    background: var(--panel); border: 1px solid var(--border); border-radius: 14px;
    padding: 18px 20px; margin-bottom: 22px;
  }}
  .card h2 {{ margin: 0 0 12px 0; font-size: 1.08rem; color: #f0f6fc; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 0.87rem; }}
  th, td {{ padding: 10px 8px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }}
  th {{ color: var(--muted); font-weight: 600; font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.05em; }}
  td.num, th.num {{ text-align: right; font-variant-numeric: tabular-nums; }}
  .sub {{ color: var(--muted); font-size: 0.76rem; margin-top: 2px; }}
  .badge {{
    display: inline-block; padding: 3px 9px; border-radius: 999px;
    font-size: 0.72rem; font-weight: 700; letter-spacing: 0.05em;
  }}
  .badge-pass {{ background: rgba(16,185,129,0.16); color: #34d399; border: 1px solid rgba(16,185,129,0.4); }}
  .badge-fail {{ background: rgba(244,63,94,0.16); color: #fb7185; border: 1px solid rgba(244,63,94,0.4); }}
  .badge-warn {{ background: rgba(245,158,11,0.16); color: #fbbf24; border: 1px solid rgba(245,158,11,0.4); }}
  .badge-base {{ background: rgba(56,189,248,0.14); color: #7dd3fc; border: 1px solid rgba(56,189,248,0.35); }}
  .pill {{
    display: inline-block; margin-top: 4px; padding: 1px 6px; border-radius: 4px;
    font-size: 0.68rem; font-weight: 700; letter-spacing: 0.03em;
  }}
  .pill-fail {{ background: rgba(244,63,94,0.2); color: #fda4af; }}
  .pill-warn {{ background: rgba(245,158,11,0.2); color: #fde68a; }}
  .good {{ color: #34d399; }} .warn {{ color: #fbbf24; }} .bad {{ color: #fb7185; }} .muted {{ color: var(--muted); }}
  .chart-svg {{ width: 100%; height: auto; display: block; }}
  .alert {{
    border-radius: 10px; padding: 12px 15px; margin-bottom: 10px; font-size: 0.87rem;
  }}
  .alert ul {{ margin: 6px 0 0 18px; padding: 0; }}
  .alert-fail {{ background: rgba(244,63,94,0.1); border: 1px solid rgba(244,63,94,0.35); }}
  .alert-warn {{ background: rgba(245,158,11,0.1); border: 1px solid rgba(245,158,11,0.35); }}
  footer {{ color: var(--muted); font-size: 0.8rem; text-align: center; margin-top: 26px; }}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1><span class="brand">ZeroFrame</span> · 320 Hz PresentMon Benchmark Dashboard</h1>
      <div class="meta">Astra Hybrid Option B Qualification · Paired Baseline: <strong>{html.escape(baseline_id)}</strong> · Frame Budget: <strong>{budget_ms:.3f} ms</strong></div>
    </div>
    <div class="meta">Generated {html.escape(verdict_data["generated_at_utc"])}</div>
  </header>

  <div class="banner">{winner_banner}</div>

  <div class="kpis">
    <div class="kpi"><div class="kpi-label">Target Display</div><div class="kpi-val">{refresh_hz:.0f} Hz <span class="meta">({budget_ms:.3f} ms)</span></div></div>
    <div class="kpi"><div class="kpi-label">Half-Refresh Trap</div><div class="kpi-val">{refresh_hz / 2.0:.0f} Hz <span class="meta">({1000.0 / (refresh_hz / 2.0):.2f} ms)</span></div></div>
    <div class="kpi"><div class="kpi-label">Competitive Gate</div><div class="kpi-val">≤2% / ≤3% / ≤5%</div><div class="meta">Avg / 1% low / 0.1% low</div></div>
    <div class="kpi"><div class="kpi-label">Streaming Gate</div><div class="kpi-val">≤5% / ≤5% / ≤8%</div><div class="meta">OBS lag &lt;0.1% · 0 audio drops</div></div>
  </div>

  <div class="card">
    <h2>Qualification Matrix &amp; Pass/Fail Verdicts</h2>
    <div style="overflow-x:auto;">
      <table>
        <thead>
          <tr>
            <th>Config</th>
            <th>Verdict</th>
            <th class="num">Avg FPS</th>
            <th class="num">1% Low</th>
            <th class="num">0.1% Low</th>
            <th class="num">P99 / P99.9</th>
            <th class="num">Indep. Flip</th>
            <th class="num">PC Latency</th>
            <th class="num">OBS Lag / Save</th>
            <th class="num">Runs</th>
          </tr>
        </thead>
        <tbody>
          {"".join(table_rows)}
        </tbody>
      </table>
    </div>
    <div class="sub" style="margin-top:10px;">
      Definitions: <strong>1% Low</strong> = 1000 / P99(frame interval ms); <strong>0.1% Low</strong> = 1000 / P99.9(frame interval ms).
      <code>DisplayLatency</code> / <code>MsUntilDisplayed</code> is strictly separated and NEVER reported as Click-to-Photon PC Latency.
    </div>
  </div>

  <div class="card">
    <h2>FPS Comparison (Average / 1% Low / 0.1% Low)</h2>
    {fps_svg}
  </div>

  <div class="card">
    <h2>Frame-Time Percentile Distribution (ms — Lower Is Better)</h2>
    {ft_svg}
  </div>

  <div class="card">
    <h2>PresentMode Composition (Independent Flip vs Composed)</h2>
    {pm_svg}
  </div>

  <div class="card">
    <h2>Diagnostics, Anomalies &amp; Investigation Flags</h2>
    {"".join(diag_cards) if diag_cards else '<div class="muted">No failures or investigation flags detected across tested configurations.</div>'}
  </div>

  <footer>ZeroFrame Phase 0 Analyzer v{SCHEMA_VERSION} · Pure Python 3.12 · Zero-dependency standalone report</footer>
</div>
</body>
</html>
"""


# ---------------------------------------------------------------------------
# Synthetic Demo Generator (--generate-demo)
# ---------------------------------------------------------------------------

def _write_synthetic_csv(
    path: Path,
    rng: random.Random,
    n_frames: int,
    base_ms: float,
    jitter_ms: float,
    p99_spike_prob: float,
    p99_spike_ms: float,
    p999_spike_prob: float,
    p999_spike_ms: float,
    present_mode_weights: Sequence[Tuple[str, float]],
    half_refresh_lock_prob: float = 0.0,
    include_pc_latency: bool = False,
    pc_latency_base_ms: float = 11.4,
) -> None:
    """Write a realistic PresentMon v2 CSV with exact statistical behavior."""
    modes = [m for m, _ in present_mode_weights]
    weights = [w for _, w in present_mode_weights]

    fieldnames = [
        "Application",
        "TimeInSeconds",
        "PresentMode",
        "Dropped",
        "MsBetweenPresents",
        "MsBetweenDisplayChange",
        "MsInPresentAPI",
        "MsUntilDisplayed",
        "MsGPUBusy",
        "MsCPUBusy",
    ]
    if include_pc_latency:
        fieldnames.append("MsClickToPhotonLatency")

    t = 0.0
    path.parent.mkdir(parents=True, exist_ok=True)
    # Build stratified frame-time array so 1% (P99) and 0.1% (P99.9) tails have
    # realistic low variance equivalent to a full 120s (~37,000 frame) capture.
    n_p999 = max(3, int(round(n_frames * p999_spike_prob)))
    n_p99 = max(15, int(round(n_frames * p99_spike_prob)))
    n_hr = int(round(n_frames * half_refresh_lock_prob)) if half_refresh_lock_prob > 0.0 else 0
    n_core = max(0, n_frames - n_p999 - n_p99 - n_hr)

    ft_samples: List[float] = []
    for _ in range(n_core):
        ft_samples.append(max(1.8, rng.gauss(base_ms, jitter_ms)))
    for _ in range(n_hr):
        ft_samples.append(max(5.95, min(6.55, rng.gauss(6.25, 0.07))))
    for _ in range(n_p99):
        ft_samples.append(base_ms + rng.uniform(p99_spike_ms * 0.92, p99_spike_ms * 1.06))
    for _ in range(n_p999):
        ft_samples.append(base_ms + rng.uniform(p999_spike_ms * 0.94, p999_spike_ms * 1.04))
    rng.shuffle(ft_samples)

    with path.open("w", encoding="utf-8", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames)
        writer.writeheader()
        for ft in ft_samples:
            t += ft / 1000.0
            mode = rng.choices(modes, weights=weights, k=1)[0]
            disp_lat = max(0.8, ft * 0.62 + rng.gauss(0.5, 0.12))
            row: Dict[str, Any] = {
                "Application": "Overwatch.exe",
                "TimeInSeconds": f"{t:.6f}",
                "PresentMode": mode,
                "Dropped": "0",
                "MsBetweenPresents": f"{ft:.4f}",
                "MsBetweenDisplayChange": f"{max(1.5, ft + rng.gauss(0.0, 0.05)):.4f}",
                "MsInPresentAPI": f"{max(0.02, rng.gauss(0.11, 0.03)):.4f}",
                "MsUntilDisplayed": f"{disp_lat:.4f}",
                "MsGPUBusy": f"{max(1.1, base_ms * 0.78 + rng.gauss(0.0, 0.09)):.4f}",
                "MsCPUBusy": f"{max(0.8, base_ms * 0.58 + rng.gauss(0.0, 0.08)):.4f}",
            }
            if include_pc_latency:
                row["MsClickToPhotonLatency"] = f"{max(6.0, rng.gauss(pc_latency_base_ms, 0.35)):.4f}"
            writer.writerow(row)


def generate_demo_dataset(out_dir: Path, seed: int = 320) -> Path:
    """
    Generate realistic synthetic PresentMon CSVs for T0, T1, T2 (Discord Half-Refresh Bug),
    T3 (ShadowPlay), T6 (OBS Game Capture), T7 (OBS WGC), T9 (4-Track Audio), and T11 (Stream).
    """
    rng = random.Random(seed)
    runs_dir = out_dir / "synthetic_runs"
    runs_dir.mkdir(parents=True, exist_ok=True)

    # 3 paired runs per config (1200 frames each -> crisp, fast, realistic percentiles)
    configs: List[Dict[str, Any]] = [
        {
            "tid": "T0", "base_ms": 3.16, "jitter": 0.14, "p99_p": 0.015, "p99_ms": 0.65,
            "p999_p": 0.002, "p999_ms": 1.35,
            "modes": [("Hardware: Independent Flip", 99.2), ("Hardware Composed: Independent Flip", 0.8)],
            "hr_prob": 0.0, "obs": None,
        },
        {
            "tid": "T1", "base_ms": 3.18, "jitter": 0.14, "p99_p": 0.016, "p99_ms": 0.68,
            "p999_p": 0.002, "p999_ms": 1.40,
            "modes": [("Hardware: Independent Flip", 98.8), ("Hardware Composed: Independent Flip", 1.2)],
            "hr_prob": 0.0, "obs": None,
        },
        {
            # T2: Discord Clips Half-Refresh Bug (~160 FPS / 6.25 ms lock + Composed Flip)
            "tid": "T2", "base_ms": 6.25, "jitter": 0.12, "p99_p": 0.025, "p99_ms": 2.40,
            "p999_p": 0.004, "p999_ms": 14.5,
            "modes": [("Composed: Flip", 94.0), ("Composed: Copy with GPU GDI", 6.0)],
            "hr_prob": 0.86, "obs": None,
        },
        {
            # T3: ShadowPlay Instant Replay reference (PASS)
            "tid": "T3", "base_ms": 3.21, "jitter": 0.15, "p99_p": 0.016, "p99_ms": 0.72,
            "p999_p": 0.002, "p999_ms": 1.50,
            "modes": [("Hardware: Independent Flip", 97.6), ("Hardware Composed: Independent Flip", 2.4)],
            "hr_prob": 0.0, "obs": None,
        },
        {
            # T6: Stock Portable OBS Game Capture + Replay (PASS — Winner!)
            "tid": "T6", "base_ms": 3.215, "jitter": 0.15, "p99_p": 0.016, "p99_ms": 0.72,
            "p999_p": 0.002, "p999_ms": 1.52,
            "modes": [("Hardware: Independent Flip", 98.5), ("Hardware Composed: Independent Flip", 1.5)],
            "hr_prob": 0.0,
            "obs": {"render_lag_pct": 0.018, "encode_lag_pct": 0.011, "replay_save_completion_ms": [980, 1085, 1140], "audio_dropouts": 0},
        },
        {
            # T7: Stock Portable OBS WGC + Replay (FPS passes, but Composed Flip shift -> INVESTIGATE)
            "tid": "T7", "base_ms": 3.225, "jitter": 0.15, "p99_p": 0.017, "p99_ms": 0.74,
            "p999_p": 0.002, "p999_ms": 1.55,
            "modes": [("Hardware: Independent Flip", 68.0), ("Composed: Flip", 32.0)],
            "hr_prob": 0.0,
            "obs": {"render_lag_pct": 0.025, "encode_lag_pct": 0.014, "replay_save_completion_ms": [1010, 1120, 1190], "audio_dropouts": 0},
        },
        {
            # T9: Winning Capture + 4-Track Isolated Audio (PASS)
            "tid": "T9", "base_ms": 3.22, "jitter": 0.15, "p99_p": 0.016, "p99_ms": 0.73,
            "p999_p": 0.002, "p999_ms": 1.54,
            "modes": [("Hardware: Independent Flip", 98.2), ("Hardware Composed: Independent Flip", 1.8)],
            "hr_prob": 0.0,
            "obs": {"render_lag_pct": 0.021, "encode_lag_pct": 0.015, "replay_save_completion_ms": [1040, 1110, 1185], "audio_dropouts": 0},
        },
        {
            # T11: Winning Capture + Replay + Streaming (PASS under Streaming gate)
            "tid": "T11", "base_ms": 3.29, "jitter": 0.16, "p99_p": 0.017, "p99_ms": 0.71,
            "p999_p": 0.002, "p999_ms": 1.60,
            "modes": [("Hardware: Independent Flip", 97.2), ("Hardware Composed: Independent Flip", 2.8)],
            "hr_prob": 0.0,
            "obs": {
                "render_lag_pct": 0.042,
                "encode_lag_pct": 0.031,
                "network_dropped_pct": 0.0,
                "replay_save_completion_ms": [1210, 1340, 1490],
                "audio_dropouts": 0,
            },
        },
    ]

    for cfg in configs:
        for run_idx in range(1, 4):
            csv_file = runs_dir / f"{cfg['tid']}_run{run_idx}.csv"
            _write_synthetic_csv(
                csv_file,
                rng=rng,
                n_frames=1800,
                base_ms=cfg["base_ms"],
                jitter_ms=cfg["jitter"],
                p99_spike_prob=cfg["p99_p"],
                p99_spike_ms=cfg["p99_ms"],
                p999_spike_prob=cfg["p999_p"],
                p999_spike_ms=cfg["p999_ms"],
                present_mode_weights=cfg["modes"],
                half_refresh_lock_prob=cfg["hr_prob"],
                include_pc_latency=False,  # Demonstrates strict DisplayLatency guard!
            )
            meta: Dict[str, Any] = {
                "test_id": cfg["tid"],
                "run_index": run_idx,
                "valid": True,
                "application": "Overwatch.exe",
            }
            if cfg["obs"] is not None:
                meta["obs"] = cfg["obs"]
            csv_file.with_suffix(".meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    return runs_dir


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------

def discover_csv_files(input_path: Path) -> Tuple[List[Path], Dict[str, Any]]:
    if input_path.is_file():
        return [input_path], {}
    dir_meta: Dict[str, Any] = {}
    for meta_name in ("metadata.json", "run-metadata.json"):
        mp = input_path / meta_name
        if mp.exists():
            try:
                loaded = json.loads(mp.read_text(encoding="utf-8-sig"))
                if isinstance(loaded, dict):
                    dir_meta.update(loaded)
            except (OSError, json.JSONDecodeError):
                pass
    csvs = sorted(p for p in input_path.rglob("*.csv") if p.is_file())
    return csvs, dir_meta


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="ZeroFrame Phase 0 PresentMon 320 Hz Benchmark Analyzer & Verdict Generator"
    )
    parser.add_argument("--input", "-i", type=Path, help="Input directory or PresentMon CSV file")
    parser.add_argument("--out", "-o", type=Path, required=True, help="Output directory for JSON & HTML report")
    parser.add_argument("--refresh-hz", type=float, default=320.0, help="Target display refresh rate in Hz (default: 320)")
    parser.add_argument("--baseline", type=str, default=None, help="Explicit baseline test ID (default: T1 if present else T0)")
    parser.add_argument(
        "--generate-demo",
        action="store_true",
        help="Generate realistic synthetic T0-T11 PresentMon CSVs and analyze them end-to-end",
    )
    args = parser.parse_args(argv)

    out_dir: Path = args.out
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.generate_demo:
        input_path = generate_demo_dataset(out_dir)
    elif args.input:
        input_path = args.input
    else:
        parser.error("Provide --input <path> or --generate-demo")
        return 2

    csv_files, dir_meta = discover_csv_files(input_path)
    if not csv_files:
        print(f"ERROR: No PresentMon CSV files found under {input_path}", file=sys.stderr)
        return 1

    runs: List[RunMetrics] = []
    for csv_file in csv_files:
        runs.append(parse_presentmon_csv(csv_file, target_refresh_hz=args.refresh_hz, directory_meta=dir_meta))

    verdict = evaluate_benchmark_runs(
        runs,
        target_refresh_hz=args.refresh_hz,
        explicit_baseline_id=args.baseline,
    )

    json_path = out_dir / "benchmark-verdict.json"
    html_path = out_dir / "benchmark-report.html"

    json_path.write_text(json.dumps(verdict, indent=2), encoding="utf-8")
    html_path.write_text(render_html_report(verdict), encoding="utf-8")

    print(f"Analyzed {len(runs)} run(s) across {len(verdict['results'])} configuration(s).")
    print(f"  JSON verdict : {json_path}")
    print(f"  HTML report  : {html_path}")
    print(f"  Phase 0 Exit : {'MET' if verdict['phase0_exit_condition_met'] else 'NOT MET'} (Winner: {verdict['recommended_winner']})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
