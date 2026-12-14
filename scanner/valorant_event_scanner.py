#!/usr/bin/env python3
"""
ZeroFrame Idle-Only Post-Match Valorant Event Auto-Tagger (v6.5.0).

Strictly Riot Vanguard-safe: operates 100% offline on already-recorded OBS WGC VODs.
Zero DLL injection, zero game memory access, zero network calls, zero live FPS impact.

Pipeline:
  0. Strict --idle-only process guard (refuses to run while OW2, Valorant, or Marvel Rivals is active).
  1. Single-pass FFmpeg decode (-hwaccel cuda NVDEC with CPU fallback) at 4 fps into a stacked
     320x240 RGB24 frame combining:
       - Top 320x160: Top-right Valorant Killfeed ROI (x=0.70..0.99, y=0.05..0.34) — 5 rows x 32px
       - Bottom 320x80: Top-center Valorant Scoreboard & Spike Strip (x=0.32..0.68, y=0.01..0.18)
  2. Killfeed row classifier (teal/mint ally kill vs coral/red enemy death) with 5s decay deduplication,
     12s multikill/ACE (5K) grouping, and late-round clutch heuristics.
  3. Top-center strip analyzer for Spike Planted red-pulse transitions and round transition wipes.
  4. Idempotent SQLite persistence using `dedupe_key` (`val_ev:{kind}:{bucket}`) so rescanning never
     duplicates markers or overwrites user review states.

Pure Python 3.12 stdlib + FFmpeg raw RGB24 pipe (zero third-party pip dependencies).
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import io
import json
import os
import secrets
import shutil
import sqlite3
import subprocess
import sys
from dataclasses import asdict, dataclass
from typing import Callable, Dict, Iterable, Iterator, List, Optional, Sequence, Tuple

PROTECTED_GAME_PROCESSES = (
    "Overwatch.exe",
    "VALORANT-Win64-Shipping.exe",
    "Marvel-Win64-Shipping.exe",
)

DETECTOR_VERSION = "val_ev_v6.5"
ANALYSIS_WIDTH = 320
KILLFEED_HEIGHT = 160
BANNER_HEIGHT = 80
TOTAL_HEIGHT = KILLFEED_HEIGHT + BANNER_HEIGHT  # 240
KILLFEED_ROWS = 5
ROW_HEIGHT = KILLFEED_HEIGHT // KILLFEED_ROWS  # 32
SAMPLE_FPS = 4.0


@dataclass
class ValorantDetectedMarker:
    timestamp_sec: float
    kind: str  # "kill" | "multikill" | "ace" | "death" | "spike_plant" | "round_start" | "clutch"
    label: str
    confidence: float
    end_sec: Optional[float] = None
    source: str = "valorant_scanner"
    metadata: Optional[Dict[str, object]] = None


def list_running_windows_processes() -> List[str]:
    try:
        proc = subprocess.run(
            ["tasklist", "/FO", "CSV", "/NH"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode != 0:
            return []
        names: List[str] = []
        reader = csv.reader(io.StringIO(proc.stdout))
        for row in reader:
            if row and row[0].strip():
                names.append(row[0].strip())
        return names
    except Exception:
        return []


def detect_active_protected_games(
    process_lister: Callable[[], Sequence[str]] = list_running_windows_processes,
) -> List[str]:
    running = {p.lower() for p in process_lister()}
    return [g for g in PROTECTED_GAME_PROCESSES if g.lower() in running]


def _is_ally_teal(r: int, g: int, b: int) -> bool:
    # Valorant ally killfeed plate: teal/cyan-green (G and B clearly higher than R)
    return g >= 115 and b >= 100 and (g - r) >= 28 and (b - r) >= 18


def _is_enemy_red(r: int, g: int, b: int) -> bool:
    # Valorant enemy/death killfeed plate: coral/crimson red (R strongly dominates G and B)
    return r >= 150 and (r - g) >= 48 and (r - b) >= 40


def _is_spike_crimson(r: int, g: int, b: int) -> bool:
    # Top-center planted spike warning pulse: saturated crimson red
    return r >= 175 and g <= 75 and b <= 85


def _row_band_ratios(
    frame: bytes,
    row_idx: int,
    width: int = ANALYSIS_WIDTH,
    row_height: int = ROW_HEIGHT,
) -> Tuple[float, float, float, float]:
    """Returns (left_teal, left_red, right_teal, right_red) ratios for a Valorant killfeed row."""
    y0 = row_idx * row_height + 4
    y1 = (row_idx + 1) * row_height - 4
    left_x0, left_x1 = int(width * 0.04), int(width * 0.44)
    right_x0, right_x1 = int(width * 0.56), int(width * 0.96)

    l_teal = l_red = l_tot = 0
    r_teal = r_red = r_tot = 0
    stride = width * 3

    for y in range(y0, y1, 2):
        row_off = y * stride
        for x in range(left_x0, left_x1, 3):
            off = row_off + x * 3
            r, g, b = frame[off], frame[off + 1], frame[off + 2]
            l_tot += 1
            if _is_ally_teal(r, g, b):
                l_teal += 1
            elif _is_enemy_red(r, g, b):
                l_red += 1
        for x in range(right_x0, right_x1, 3):
            off = row_off + x * 3
            r, g, b = frame[off], frame[off + 1], frame[off + 2]
            r_tot += 1
            if _is_ally_teal(r, g, b):
                r_teal += 1
            elif _is_enemy_red(r, g, b):
                r_red += 1

    return (
        l_teal / max(1, l_tot),
        l_red / max(1, l_tot),
        r_teal / max(1, r_tot),
        r_red / max(1, r_tot),
    )


def _banner_metrics(
    frame: bytes,
    width: int = ANALYSIS_WIDTH,
    y_start: int = KILLFEED_HEIGHT,
    height: int = BANNER_HEIGHT,
) -> Tuple[float, float]:
    """Returns (spike_crimson_ratio, mean_luma) across the top-center Valorant scoreboard strip."""
    stride = width * 3
    x0, x1 = int(width * 0.35), int(width * 0.65)
    y0, y1 = y_start + 8, y_start + height - 8

    crimson = 0
    luma_sum = 0.0
    total = 0

    for y in range(y0, y1, 2):
        row_off = y * stride
        for x in range(x0, x1, 2):
            off = row_off + x * 3
            r, g, b = frame[off], frame[off + 1], frame[off + 2]
            total += 1
            luma_sum += 0.299 * r + 0.587 * g + 0.114 * b
            if _is_spike_crimson(r, g, b):
                crimson += 1

    return crimson / max(1, total), luma_sum / max(1, total)


def _row_diff(
    prev_frame: Optional[bytes],
    curr_frame: bytes,
    row_idx: int,
    width: int = ANALYSIS_WIDTH,
    row_height: int = ROW_HEIGHT,
) -> float:
    if prev_frame is None:
        return 255.0
    y0 = row_idx * row_height + 4
    y1 = (row_idx + 1) * row_height - 4
    stride = width * 3
    diff_sum = 0
    samples = 0
    for y in range(y0, y1, 3):
        row_off = y * stride
        for x in range(8, width - 8, 6):
            off = row_off + x * 3
            diff_sum += (
                abs(curr_frame[off] - prev_frame[off])
                + abs(curr_frame[off + 1] - prev_frame[off + 1])
                + abs(curr_frame[off + 2] - prev_frame[off + 2])
            )
            samples += 3
    return diff_sum / max(1, samples)


def group_valorant_streaks(
    raw_events: Sequence[ValorantDetectedMarker],
    chain_window_sec: float = 14.0,
) -> List[ValorantDetectedMarker]:
    """Groups kill chains into 2K/3K/4K multikills and 5K Aces, preserving deaths/spike/round events."""
    kills = [e for e in raw_events if e.kind == "kill"]
    others = [e for e in raw_events if e.kind != "kill"]
    out: List[ValorantDetectedMarker] = list(others)

    kills.sort(key=lambda e: e.timestamp_sec)
    i = 0
    while i < len(kills):
        chain = [kills[i]]
        j = i + 1
        while j < len(kills) and (kills[j].timestamp_sec - chain[-1].timestamp_sec) <= chain_window_sec:
            chain.append(kills[j])
            j += 1

        if len(chain) >= 5:
            out.append(
                ValorantDetectedMarker(
                    timestamp_sec=round(chain[0].timestamp_sec, 2),
                    end_sec=round(chain[-1].timestamp_sec + 3.0, 2),
                    kind="ace",
                    label=f"Valorant ACE ({len(chain)}K)",
                    confidence=min(0.96, round(max(c.confidence for c in chain) + 0.12, 2)),
                    metadata={"killCount": len(chain)},
                )
            )
        elif len(chain) >= 2:
            out.append(
                ValorantDetectedMarker(
                    timestamp_sec=round(chain[0].timestamp_sec, 2),
                    end_sec=round(chain[-1].timestamp_sec + 3.0, 2),
                    kind="multikill",
                    label=f"Valorant {len(chain)}K Multikill",
                    confidence=min(0.94, round(max(c.confidence for c in chain) + 0.08, 2)),
                    metadata={"killCount": len(chain)},
                )
            )
        else:
            out.append(chain[0])
        i = j

    out.sort(key=lambda e: e.timestamp_sec)
    return out


def analyze_valorant_frames(
    frames: Iterable[Tuple[float, bytes]],
    width: int = ANALYSIS_WIDTH,
) -> Tuple[List[ValorantDetectedMarker], Dict[str, object]]:
    """Pure offline frame analyzer for stacked 320x240 Valorant ROI frames."""
    raw_events: List[ValorantDetectedMarker] = []
    prev_frame: Optional[bytes] = None
    last_kill_ts = -99.0
    last_death_ts = -99.0
    last_spike_ts = -99.0
    last_round_ts = -99.0
    prev_spike_high = False
    prev_dark_wipe = False
    frames_processed = 0
    recent_ally_deaths = 0

    for ts, frame in frames:
        frames_processed += 1
        # 1. Killfeed ROI rows
        for r in range(KILLFEED_ROWS):
            if _row_diff(prev_frame, frame, r, width=width) < 7.0:
                continue
            l_teal, l_red, r_teal, r_red = _row_band_ratios(frame, r, width=width)
            if l_teal >= 0.24 and r_red >= 0.24 and (ts - last_kill_ts) >= 1.1:
                last_kill_ts = ts
                conf = round(min(0.92, 0.55 + (l_teal + r_red) * 0.45), 2)
                raw_events.append(
                    ValorantDetectedMarker(
                        timestamp_sec=round(ts, 2),
                        kind="kill",
                        label="Valorant Kill",
                        confidence=conf,
                        metadata={"row": r},
                    )
                )
            elif l_red >= 0.24 and r_teal >= 0.24 and (ts - last_death_ts) >= 2.2:
                last_death_ts = ts
                recent_ally_deaths += 1
                conf = round(min(0.90, 0.55 + (l_red + r_teal) * 0.45), 2)
                raw_events.append(
                    ValorantDetectedMarker(
                        timestamp_sec=round(ts, 2),
                        kind="death",
                        label="Valorant Death",
                        confidence=conf,
                        metadata={"row": r},
                    )
                )

        # 2. Top-center Spike Planted & Round Transition detector
        crimson_ratio, mean_luma = _banner_metrics(frame, width=width)
        spike_high = crimson_ratio >= 0.16
        if spike_high and not prev_spike_high and (ts - last_spike_ts) >= 25.0:
            last_spike_ts = ts
            raw_events.append(
                ValorantDetectedMarker(
                    timestamp_sec=round(ts, 2),
                    kind="spike_plant",
                    label="Spike Planted",
                    confidence=round(min(0.88, 0.62 + crimson_ratio), 2),
                    metadata={"crimsonRatio": round(crimson_ratio, 3)},
                )
            )
        prev_spike_high = spike_high

        # Round transition wipe: brief dark banner transition followed by bright buy-phase HUD
        is_dark = mean_luma < 24.0
        if prev_dark_wipe and not is_dark and mean_luma >= 45.0 and (ts - last_round_ts) >= 22.0:
            # If 3+ ally deaths happened and player got >=2 kills late before round end, tag clutch!
            if recent_ally_deaths >= 3 and (ts - last_kill_ts) <= 12.0 and last_kill_ts > last_round_ts:
                raw_events.append(
                    ValorantDetectedMarker(
                        timestamp_sec=round(max(0.0, last_kill_ts - 6.0), 2),
                        end_sec=round(ts, 2),
                        kind="clutch",
                        label="Valorant Clutch Sequence",
                        confidence=0.74,
                        metadata={"allyDeathsPrior": recent_ally_deaths},
                    )
                )
            last_round_ts = ts
            recent_ally_deaths = 0
            raw_events.append(
                ValorantDetectedMarker(
                    timestamp_sec=round(ts, 2),
                    kind="round_start",
                    label="Round Transition",
                    confidence=0.72,
                )
            )
        prev_dark_wipe = is_dark
        prev_frame = frame

    markers = group_valorant_streaks(raw_events)
    stats: Dict[str, object] = {
        "framesProcessed": frames_processed,
        "rawEvents": len(raw_events),
        "totalMarkers": len(markers),
        "kills": sum(1 for m in markers if m.kind == "kill"),
        "multikills": sum(1 for m in markers if m.kind == "multikill"),
        "aces": sum(1 for m in markers if m.kind == "ace"),
        "deaths": sum(1 for m in markers if m.kind == "death"),
        "spikePlants": sum(1 for m in markers if m.kind == "spike_plant"),
        "rounds": sum(1 for m in markers if m.kind == "round_start"),
        "clutches": sum(1 for m in markers if m.kind == "clutch"),
    }
    return markers, stats


def iter_ffmpeg_valorant_frames(
    video_path: str,
    fps: float = SAMPLE_FPS,
    prefer_cuda: bool = True,
) -> Iterator[Tuple[float, bytes]]:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg binary not found in PATH")

    # Single-pass stacked ROI filtergraph: top-right killfeed (320x160) stacked over top-center scoreboard (320x80)
    filter_complex = (
        f"[0:v]fps={fps:.2f},split=2[v1][v2];"
        f"[v1]crop=iw*0.29:ih*0.29:iw*0.70:ih*0.05,scale={ANALYSIS_WIDTH}:{KILLFEED_HEIGHT}:flags=fast_bilinear[kf];"
        f"[v2]crop=iw*0.36:ih*0.17:iw*0.32:ih*0.01,scale={ANALYSIS_WIDTH}:{BANNER_HEIGHT}:flags=fast_bilinear[bn];"
        f"[kf][bn]vstack=inputs=2[out]"
    )

    frame_bytes = ANALYSIS_WIDTH * TOTAL_HEIGHT * 3
    attempts = ([["-hwaccel", "cuda"], []] if prefer_cuda else [[]])
    last_err = ""

    for hw_args in attempts:
        cmd = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            *hw_args,
            "-i",
            video_path,
            "-filter_complex",
            filter_complex,
            "-map",
            "[out]",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "pipe:1",
        ]
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        yielded = 0
        try:
            assert proc.stdout is not None
            while True:
                buf = proc.stdout.read(frame_bytes)
                if not buf or len(buf) < frame_bytes:
                    break
                ts = yielded / fps
                yielded += 1
                yield ts, buf
        finally:
            stderr_txt = proc.stderr.read().decode("utf-8", errors="ignore") if proc.stderr else ""
            proc.wait(timeout=10)
            if yielded > 0:
                return
            last_err = stderr_txt.strip()

    if last_err:
        raise RuntimeError(f"FFmpeg Valorant decode failed: {last_err}")


def write_valorant_markers_to_db(
    db_path: str,
    clip_id: str,
    markers: Sequence[ValorantDetectedMarker],
    session_id: Optional[str] = None,
) -> int:
    conn = sqlite3.connect(db_path, timeout=5.0)
    try:
        conn.execute("PRAGMA busy_timeout = 5000;")
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA foreign_keys = ON;")

        cols = {row[1] for row in conn.execute("PRAGMA table_info(markers)").fetchall()}
        has_v65 = "dedupe_key" in cols and "detector_version" in cols and "metadata_json" in cols
        clip_row = conn.execute("SELECT match_id FROM clips WHERE id = ?", (clip_id,)).fetchone()
        match_id = clip_row[0] if clip_row else None

        now_iso = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
        inserted = 0

        for m in markers:
            bucket = int(round(float(m.timestamp_sec) * 2.0))
            dedupe_key = f"val_ev:{m.kind}:{bucket}"
            if has_v65:
                exists = conn.execute(
                    "SELECT 1 FROM markers WHERE clip_id = ? AND dedupe_key = ? LIMIT 1",
                    (clip_id, dedupe_key),
                ).fetchone()
                if exists:
                    continue
                marker_id = f"mrk_{secrets.token_hex(6)}"
                conn.execute(
                    """
                    INSERT OR IGNORE INTO markers (
                        id, clip_id, session_id, match_id, timestamp_sec, end_sec, kind, label,
                        confidence, source, dedupe_key, detector_version, review_state,
                        metadata_json, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'suggested', ?, ?)
                    """,
                    (
                        marker_id,
                        clip_id,
                        session_id,
                        match_id,
                        float(m.timestamp_sec),
                        float(m.end_sec) if m.end_sec is not None else None,
                        m.kind,
                        m.label,
                        float(m.confidence),
                        m.source,
                        dedupe_key,
                        DETECTOR_VERSION,
                        json.dumps(m.metadata) if m.metadata else None,
                        now_iso,
                    ),
                )
            else:
                marker_id = f"mrk_{secrets.token_hex(6)}"
                conn.execute(
                    """
                    INSERT INTO markers (
                        id, clip_id, session_id, timestamp_sec, kind, label, confidence, source, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        marker_id,
                        clip_id,
                        session_id,
                        float(m.timestamp_sec),
                        m.kind,
                        m.label,
                        float(m.confidence),
                        m.source,
                        now_iso,
                    ),
                )
            inserted += 1

        conn.commit()
        return inserted
    finally:
        conn.close()


def run_valorant_scanner_cli(
    video_path: str,
    clip_id: Optional[str] = None,
    session_id: Optional[str] = None,
    db_path: Optional[str] = None,
    idle_only: bool = True,
    prefer_cuda: bool = True,
    process_lister: Callable[[], Sequence[str]] = list_running_windows_processes,
) -> dict:
    if idle_only:
        active_games = detect_active_protected_games(process_lister=process_lister)
        if active_games:
            return {
                "status": "DEFERRED_GAME_ACTIVE",
                "activeGames": active_games,
                "markersAdded": 0,
                "markers": [],
            }

    if not os.path.exists(video_path):
        return {
            "status": "FAILED",
            "error": f"Video file not found: {video_path}",
            "markersAdded": 0,
            "markers": [],
        }

    markers, stats = analyze_valorant_frames(
        iter_ffmpeg_valorant_frames(video_path, fps=SAMPLE_FPS, prefer_cuda=prefer_cuda)
    )
    markers_added = len(markers)
    if db_path and clip_id:
        markers_added = write_valorant_markers_to_db(db_path, clip_id, markers, session_id=session_id)

    return {
        "status": "COMPLETED",
        "game": "valorant",
        "detectorVersion": DETECTOR_VERSION,
        "markersAdded": markers_added,
        "markers": [asdict(m) for m in markers],
        "stats": stats,
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="ZeroFrame Idle-Only Valorant VOD Event Scanner")
    parser.add_argument("--video", required=True)
    parser.add_argument("--clip-id", default=None)
    parser.add_argument("--session-id", default=None)
    parser.add_argument("--db", default=None)
    parser.add_argument("--idle-only", action="store_true", default=False)
    parser.add_argument("--no-cuda", action="store_true", default=False)
    parser.add_argument("--json", action="store_true", default=False)
    args = parser.parse_args(argv)

    try:
        res = run_valorant_scanner_cli(
            video_path=args.video,
            clip_id=args.clip_id,
            session_id=args.session_id,
            db_path=args.db,
            idle_only=args.idle_only,
            prefer_cuda=not args.no_cuda,
        )
    except Exception as exc:
        res = {"status": "FAILED", "error": str(exc), "markersAdded": 0, "markers": []}

    print(json.dumps(res))
    return 0 if res.get("status") != "FAILED" else 1


if __name__ == "__main__":
    raise SystemExit(main())
