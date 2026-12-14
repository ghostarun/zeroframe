#!/usr/bin/env python3
"""
ZeroFrame Idle-Only Post-Match Overwatch 2 Killfeed Auto-Tagger (v4).

Implements the staged pipeline from the ZeroFrame cross-reviewed spec:
  0. Strict --idle-only competitive guard (refuses to run while OW2, Valorant,
     or Marvel Rivals is active -> exits cleanly with DEFERRED_GAME_ACTIVE).
  1. FFmpeg decode (-hwaccel cuda NVDEC with automatic CPU fallback) at 5 fps,
     cropped strictly to the top-right OW2 killfeed ROI (x=0.68..0.99, y=0.05..0.34).
  2. Per-row frame-diff change detection (skips static rows).
  3. Color-band + icon-signature classifier (blue-vs-red kill, red-vs-blue death).
  3.5. Personal-Kill Attribution (`--player-name` / `--highlight-mode`):
       Scores OW2 local-player bright highlight border framing around killer/victim
       nameplates + optional OCR/template hooks to distinguish `personal_kill` vs
       `team_kill` vs `personal_death` with confidence weighting.
  4. Persistent killfeed row deduplication across a 5-second decay window
     (handles vertical row shifting as new kills push older rows down).
  5. Multi-kill highlight grouping (<= 10 s chain -> 2K/3K/4K/5K multikill markers,
     isolating personal kill streaks when personal highlights are detected).
  6. Direct SQLite persistence into ZeroFrame's `markers` table.

Uses Python 3.12 stdlib + FFmpeg raw RGB24 pipe (zero heavy pip dependencies).
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import hashlib
import io
import json
import os
import secrets
import shutil
import sqlite3
import subprocess
import sys
import threading
from dataclasses import asdict, dataclass
from typing import Callable, Dict, Iterable, Iterator, List, Optional, Sequence, Tuple

PROTECTED_GAME_PROCESSES = (
    "Overwatch.exe",
    "VALORANT-Win64-Shipping.exe",
    "Marvel-Win64-Shipping.exe",
)

HIGHLIGHT_MODES = ("all", "personal_only", "weighted")
DEFAULT_HIGHLIGHT_THRESHOLD = 0.45

# Normalized top-right OW2 killfeed ROI (fractions of source frame)
ROI_X_MIN = 0.68
ROI_X_MAX = 0.99
ROI_Y_MIN = 0.05
ROI_Y_MAX = 0.34

# Fixed analysis grid (320x180 RGB24 -> 6 killfeed rows of 30 px each)
ANALYSIS_WIDTH = 320
ANALYSIS_HEIGHT = 180
KILLFEED_ROWS = 6
ROW_HEIGHT = ANALYSIS_HEIGHT // KILLFEED_ROWS
SAMPLE_FPS = 5.0

PlateTextExtractor = Callable[[bytes, int, str], str]


@dataclass
class HighlightBoxScore:
    mean_border_luma: float
    bright_border_ratio: float
    inner_glyph_ratio: float
    score: float
    highlighted: bool
    name_matched: bool = False


@dataclass
class RowClassification:
    row_index: int
    kind: str  # "kill" | "death"
    confidence: float
    signature: str
    label: str
    attribution: str = "unattributed"  # "personal_kill" | "team_kill" | "personal_death" | "team_death" | "unattributed"
    highlight_score: float = 0.0
    killer_highlighted: bool = False
    victim_highlighted: bool = False


@dataclass
class DetectedMarker:
    timestamp_sec: float
    kind: str  # "kill" | "multikill" | "death"
    label: str
    confidence: float
    source: str = "ow2_scanner"
    attribution: str = "unattributed"
    highlight_score: float = 0.0


# ---------------------------------------------------------------------------
# Stage 0: Strict --idle-only Competitive Process Guard
# ---------------------------------------------------------------------------

def list_running_windows_processes() -> List[str]:
    """Lists running process image names via Windows `tasklist /FO CSV /NH`."""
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
    protected: Sequence[str] = PROTECTED_GAME_PROCESSES,
) -> List[str]:
    """Returns any protected competitive games currently running."""
    running_lower = {p.lower() for p in process_lister()}
    active: List[str] = []
    for target in protected:
        if target.lower() in running_lower:
            active.append(target)
    return active


# ---------------------------------------------------------------------------
# Stage 1: FFmpeg NVDEC / CPU Fallback ROI Decoder (5 fps, RGB24 pipe)
# ---------------------------------------------------------------------------

def build_roi_crop_filter(
    width: int = ANALYSIS_WIDTH,
    height: int = ANALYSIS_HEIGHT,
    fps: float = SAMPLE_FPS,
) -> str:
    roi_w = round(ROI_X_MAX - ROI_X_MIN, 4)
    roi_h = round(ROI_Y_MAX - ROI_Y_MIN, 4)
    return (
        f"fps={fps},"
        f"crop=iw*{roi_w}:ih*{roi_h}:iw*{ROI_X_MIN}:ih*{ROI_Y_MIN},"
        f"scale={width}:{height}:flags=bilinear"
    )


def iter_ffmpeg_roi_frames(
    video_path: str,
    fps: float = SAMPLE_FPS,
    width: int = ANALYSIS_WIDTH,
    height: int = ANALYSIS_HEIGHT,
    prefer_cuda: bool = True,
) -> Iterator[Tuple[float, bytes]]:
    """
    Decodes video via FFmpeg into raw RGB24 frames cropped to the OW2 killfeed ROI.
    Tries `-hwaccel cuda` (NVDEC) first and automatically falls back to CPU decode.
    """
    if not shutil.which("ffmpeg"):
        raise FileNotFoundError("ffmpeg executable not found on PATH.")
    if not os.path.exists(video_path):
        raise FileNotFoundError(f"Video file not found: {video_path}")

    vf = build_roi_crop_filter(width=width, height=height, fps=fps)
    frame_bytes = width * height * 3

    attempts = (["-hwaccel", "cuda"], []) if prefer_cuda else ([],)

    last_err = ""
    for hw_args in attempts:
        cmd = [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            *hw_args,
            "-i",
            video_path,
            "-vf",
            vf,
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
        assert proc.stdout is not None
        assert proc.stderr is not None

        # Drain stderr continuously on a daemon thread to prevent OS pipe deadlock
        stderr_chunks: List[bytes] = []
        stderr_total = 0

        def _drain_stderr() -> None:
            nonlocal stderr_total
            assert proc.stderr is not None
            try:
                while True:
                    chunk = proc.stderr.read(4096)
                    if not chunk:
                        break
                    if stderr_total < 16384:
                        stderr_chunks.append(chunk)
                        stderr_total += len(chunk)
            except Exception:
                pass

        stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
        stderr_thread.start()

        frame_idx = 0
        yielded_any = False
        try:
            while True:
                buf = proc.stdout.read(frame_bytes)
                if not buf or len(buf) < frame_bytes:
                    break
                yielded_any = True
                ts = round(frame_idx / fps, 3)
                yield ts, buf
                frame_idx += 1
        finally:
            try:
                proc.stdout.close()
            except Exception:
                pass
            # Prevent orphan ffmpeg.exe when consumer breaks early or times out
            if proc.poll() is None:
                try:
                    proc.kill()
                except Exception:
                    pass
            try:
                ret = proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                except Exception:
                    pass
                ret = proc.wait(timeout=2)
            stderr_thread.join(timeout=2.0)
            try:
                proc.stderr.close()
            except Exception:
                pass
            stderr_text = b"".join(stderr_chunks).decode("utf-8", errors="replace").strip()

        if yielded_any or ret == 0:
            return
        last_err = stderr_text

    if last_err:
        raise RuntimeError(f"FFmpeg decode failed: {last_err}")


# ---------------------------------------------------------------------------
# Stage 2: Frame-Diff Row Change Detection
# ---------------------------------------------------------------------------

def slice_row_bytes(
    frame_rgb: bytes,
    row_index: int,
    width: int = ANALYSIS_WIDTH,
    row_height: int = ROW_HEIGHT,
) -> memoryview:
    stride = width * 3
    start = row_index * row_height * stride
    end = start + row_height * stride
    return memoryview(frame_rgb)[start:end]


def compute_row_diff_metrics(
    prev_row: memoryview, curr_row: memoryview, sample_step: int = 3
) -> Tuple[float, float]:
    """
    Computes (mean_abs_diff, changed_pixel_ratio) for a killfeed row.
    Tracking changed-pixel ratio catches blue-vs-red row swaps where the team plates
    stay the same hue while hero portraits, names, or weapon icons change.
    """
    total_abs = 0
    changed_pixels = 0
    pixels = 0
    step_bytes = max(1, sample_step) * 3
    limit = len(curr_row) - 2
    for idx in range(0, limit, step_bytes):
        dr = abs(curr_row[idx] - prev_row[idx])
        dg = abs(curr_row[idx + 1] - prev_row[idx + 1])
        db = abs(curr_row[idx + 2] - prev_row[idx + 2])
        delta = dr + dg + db
        total_abs += delta
        if delta >= 30:
            changed_pixels += 1
        pixels += 1
    if pixels == 0:
        return 0.0, 0.0
    mad = total_abs / (pixels * 3)
    changed_ratio = changed_pixels / pixels
    return mad, changed_ratio


def detect_changed_rows(
    prev_frame: Optional[bytes],
    curr_frame: bytes,
    width: int = ANALYSIS_WIDTH,
    rows: int = KILLFEED_ROWS,
    row_height: int = ROW_HEIGHT,
    diff_threshold: float = 4.5,
    changed_ratio_threshold: float = 0.035,
) -> List[int]:
    """
    Returns indices of killfeed rows whose content changed significantly since `prev_frame`.
    On the first frame (`prev_frame is None`), all rows are marked changed.
    """
    if prev_frame is None:
        return list(range(rows))

    changed: List[int] = []
    for r in range(rows):
        prev_slice = slice_row_bytes(prev_frame, r, width=width, row_height=row_height)
        curr_slice = slice_row_bytes(curr_frame, r, width=width, row_height=row_height)
        mad, changed_ratio = compute_row_diff_metrics(prev_slice, curr_slice)
        if mad >= diff_threshold or changed_ratio >= changed_ratio_threshold:
            changed.append(r)
    return changed


# ---------------------------------------------------------------------------
# Stage 3 & Stage 3.5: Color-Band Classifier + Personal-Kill Highlight Attribution
# ---------------------------------------------------------------------------

def _is_ow2_blue(r: int, g: int, b: int) -> bool:
    return b >= 130 and (b - r) >= 35 and (b - g) >= -25


def _is_ow2_red(r: int, g: int, b: int) -> bool:
    return r >= 140 and (r - b) >= 40 and (r - g) >= 25


def _is_bright_icon_glyph(r: int, g: int, b: int) -> bool:
    return r >= 195 and g >= 195 and b >= 195


def _pixel_luma(r: int, g: int, b: int) -> float:
    return 0.299 * r + 0.587 * g + 0.114 * b


def _is_highlight_border_pixel(r: int, g: int, b: int) -> bool:
    """
    Detects OW2's bright white / cream / gold local-player highlight framing around a
    killfeed nameplate. Rejects saturated team Blue (min=42) and team Red (min=58).
    """
    luma = _pixel_luma(r, g, b)
    return luma >= 200.0 and min(r, g, b) >= 165


def normalize_player_name(player_name: Optional[str]) -> Tuple[str, str]:
    """
    Returns `(display_name, lower_match_token)`, stripping BattleTag `#1234` suffix.
    """
    if not player_name:
        return "", ""
    raw = str(player_name).strip()
    if not raw:
        return "", ""
    base = raw.split("#", 1)[0].strip()
    return base or raw, (base or raw).lower()


def score_plate_highlight_box(
    row_view: memoryview,
    plate_x0: int,
    plate_x1: int,
    width: int = ANALYSIS_WIDTH,
    row_height: int = ROW_HEIGHT,
    threshold: float = DEFAULT_HIGHLIGHT_THRESHOLD,
) -> HighlightBoxScore:
    """
    Scores local-player highlight framing on a killer (left) or victim (right) nameplate.
    In Overwatch 2, rows involving the local player draw a bright white/cream border frame
    around the local player's nameplate box (`mean_border_luma >= 210`).
    """
    stride = width * 3
    x0 = max(2, min(width - 3, plate_x0))
    x1 = max(x0 + 4, min(width - 2, plate_x1))

    top_ys = range(2, min(6, row_height - 2))
    bot_ys = range(max(2, row_height - 6), row_height - 2)
    edge_ys = range(6, max(7, row_height - 6))
    left_xs = range(x0, min(x1, x0 + 4))
    right_xs = range(max(x0, x1 - 4), x1)

    border_luma_sum = 0.0
    border_bright = 0
    border_total = 0

    for y in top_ys:
        row_off = y * stride
        for x in range(x0, x1, 2):
            off = row_off + x * 3
            r, g, b = row_view[off], row_view[off + 1], row_view[off + 2]
            border_luma_sum += _pixel_luma(r, g, b)
            if _is_highlight_border_pixel(r, g, b):
                border_bright += 1
            border_total += 1

    for y in bot_ys:
        row_off = y * stride
        for x in range(x0, x1, 2):
            off = row_off + x * 3
            r, g, b = row_view[off], row_view[off + 1], row_view[off + 2]
            border_luma_sum += _pixel_luma(r, g, b)
            if _is_highlight_border_pixel(r, g, b):
                border_bright += 1
            border_total += 1

    for y in edge_ys:
        row_off = y * stride
        for x in left_xs:
            off = row_off + x * 3
            r, g, b = row_view[off], row_view[off + 1], row_view[off + 2]
            border_luma_sum += _pixel_luma(r, g, b)
            if _is_highlight_border_pixel(r, g, b):
                border_bright += 1
            border_total += 1
        for x in right_xs:
            off = row_off + x * 3
            r, g, b = row_view[off], row_view[off + 1], row_view[off + 2]
            border_luma_sum += _pixel_luma(r, g, b)
            if _is_highlight_border_pixel(r, g, b):
                border_bright += 1
            border_total += 1

    # Also measure bright inner nameplate text/badge glyph density
    inner_bright = 0
    inner_total = 0
    inner_y0 = max(6, int(row_height * 0.28))
    inner_y1 = min(row_height - 6, int(row_height * 0.72))
    inner_x0 = min(x1 - 2, x0 + 6)
    inner_x1 = max(inner_x0 + 2, x1 - 6)
    for y in range(inner_y0, inner_y1, 2):
        row_off = y * stride
        for x in range(inner_x0, inner_x1, 2):
            off = row_off + x * 3
            r, g, b = row_view[off], row_view[off + 1], row_view[off + 2]
            inner_total += 1
            if _is_highlight_border_pixel(r, g, b):
                inner_bright += 1

    mean_luma = (border_luma_sum / border_total) if border_total > 0 else 0.0
    bright_ratio = (border_bright / border_total) if border_total > 0 else 0.0
    inner_glyph_ratio = (inner_bright / inner_total) if inner_total > 0 else 0.0

    ratio_comp = min(1.0, bright_ratio / 0.50)
    luma_comp = max(0.0, min(1.0, (mean_luma - 155.0) / 70.0))
    glyph_bonus = 0.06 if (0.04 <= inner_glyph_ratio <= 0.45 and bright_ratio >= 0.15) else 0.0

    score = round(min(1.0, 0.72 * ratio_comp + 0.28 * luma_comp + glyph_bonus), 3)
    return HighlightBoxScore(
        mean_border_luma=round(mean_luma, 2),
        bright_border_ratio=round(bright_ratio, 3),
        inner_glyph_ratio=round(inner_glyph_ratio, 3),
        score=score,
        highlighted=score >= threshold,
        name_matched=False,
    )


def compute_row_signature(
    row_view: memoryview,
    width: int = ANALYSIS_WIDTH,
    row_height: int = ROW_HEIGHT,
) -> str:
    """
    Computes a compact, shift-invariant perceptual signature for a killfeed row
    by coarse-quantizing left/center/right color & luminance buckets.
    """
    buckets: List[int] = []
    # Sample 3 horizontal strips inside the row across 32 columns
    y_samples = (row_height // 4, row_height // 2, (row_height * 3) // 4)
    col_step = max(1, width // 32)
    stride = width * 3

    for y in y_samples:
        row_off = y * stride
        for x in range(col_step // 2, width, col_step):
            off = row_off + x * 3
            r = row_view[off]
            g = row_view[off + 1]
            b = row_view[off + 2]
            # Quantize to 4 levels per channel (resilient to minor compression noise)
            buckets.append((r >> 6) * 16 + (g >> 6) * 4 + (b >> 6))

    digest = hashlib.sha1(bytes(buckets)).hexdigest()[:12]
    return digest


def classify_killfeed_row(
    frame_rgb: bytes,
    row_index: int,
    width: int = ANALYSIS_WIDTH,
    row_height: int = ROW_HEIGHT,
    player_name: Optional[str] = None,
    highlight_mode: str = "all",
    highlight_threshold: float = DEFAULT_HIGHLIGHT_THRESHOLD,
    plate_text_extractor: Optional[PlateTextExtractor] = None,
) -> Optional[RowClassification]:
    """
    Classifies a single OW2 killfeed row using left-plate team color,
    center weapon/ability icon contrast signature, right-plate team color,
    and local-player highlight-box / nameplate attribution scoring.
    """
    row_view = slice_row_bytes(frame_rgb, row_index, width=width, row_height=row_height)
    stride = width * 3

    left_x0, left_x1 = int(width * 0.05), int(width * 0.40)
    icon_x0, icon_x1 = int(width * 0.43), int(width * 0.57)
    right_x0, right_x1 = int(width * 0.60), int(width * 0.95)
    y0, y1 = int(row_height * 0.20), int(row_height * 0.80)

    left_blue = left_red = left_total = 0
    right_blue = right_red = right_total = 0
    icon_bright = icon_dark = icon_total = 0

    for y in range(y0, y1, 2):
        row_off = y * stride
        for x in range(left_x0, left_x1, 2):
            off = row_off + x * 3
            r, g, b = row_view[off], row_view[off + 1], row_view[off + 2]
            left_total += 1
            if _is_ow2_blue(r, g, b):
                left_blue += 1
            elif _is_ow2_red(r, g, b):
                left_red += 1

        for x in range(icon_x0, icon_x1, 2):
            off = row_off + x * 3
            r, g, b = row_view[off], row_view[off + 1], row_view[off + 2]
            icon_total += 1
            if _is_bright_icon_glyph(r, g, b):
                icon_bright += 1
            elif r < 95 and g < 95 and b < 95:
                icon_dark += 1

        for x in range(right_x0, right_x1, 2):
            off = row_off + x * 3
            r, g, b = row_view[off], row_view[off + 1], row_view[off + 2]
            right_total += 1
            if _is_ow2_blue(r, g, b):
                right_blue += 1
            elif _is_ow2_red(r, g, b):
                right_red += 1

    if left_total == 0 or right_total == 0 or icon_total == 0:
        return None

    lb_ratio = left_blue / left_total
    lr_ratio = left_red / left_total
    rb_ratio = right_blue / right_total
    rr_ratio = right_red / right_total
    icon_bright_ratio = icon_bright / icon_total
    icon_dark_ratio = icon_dark / icon_total

    # Center icon band must contain a visible bright glyph over darker backdrop (rejects uniform color walls)
    has_icon_signature = (0.08 <= icon_bright_ratio <= 0.85) and (icon_dark_ratio >= 0.10)
    if not has_icon_signature:
        return None

    is_kill = (
        lb_ratio >= 0.35
        and rr_ratio >= 0.35
        and lb_ratio > lr_ratio * 2.0
        and rr_ratio > rb_ratio * 2.0
    )
    is_death = (
        lr_ratio >= 0.35
        and rb_ratio >= 0.35
        and lr_ratio > lb_ratio * 2.0
        and rb_ratio > rr_ratio * 2.0
    )

    if not is_kill and not is_death:
        return None

    sig = compute_row_signature(row_view, width=width, row_height=row_height)

    # Evaluate local-player highlight framing on left (killer) and right (victim) plates
    left_hl = score_plate_highlight_box(
        row_view,
        int(width * 0.06),
        int(width * 0.39),
        width=width,
        row_height=row_height,
        threshold=highlight_threshold,
    )
    right_hl = score_plate_highlight_box(
        row_view,
        int(width * 0.61),
        int(width * 0.94),
        width=width,
        row_height=row_height,
        threshold=highlight_threshold,
    )

    display_name, match_token = normalize_player_name(player_name)
    if match_token and plate_text_extractor is not None:
        try:
            row_bytes = bytes(row_view)
            left_text = (plate_text_extractor(row_bytes, row_index, "left") or "").lower()
            right_text = (plate_text_extractor(row_bytes, row_index, "right") or "").lower()
            if match_token in left_text:
                left_hl.name_matched = True
                left_hl.score = round(max(left_hl.score, 0.96), 3)
                left_hl.highlighted = True
            if match_token in right_text:
                right_hl.name_matched = True
                right_hl.score = round(max(right_hl.score, 0.96), 3)
                right_hl.highlighted = True
        except Exception:
            pass

    # Friendly Blue killer (left) -> Enemy Red victim (right) => Elimination ("kill")
    if is_kill:
        base_conf = min(0.98, round(0.70 + 0.15 * min(1.0, lb_ratio) + 0.13 * min(1.0, rr_ratio), 3))
        if left_hl.highlighted:
            attribution = "personal_kill"
            name_bonus = 0.02 if left_hl.name_matched else 0.0
            conf = min(0.99, round(base_conf + 0.04 + 0.04 * left_hl.score + name_bonus, 3))
            label = (
                f"OW2 Personal Elimination ({display_name})"
                if display_name
                else "OW2 Personal Elimination"
            )
        else:
            attribution = "team_kill"
            if highlight_mode == "weighted":
                conf = max(0.50, round(base_conf - 0.12, 3))
                label = "OW2 Team Elimination"
            elif display_name:
                conf = max(0.55, round(base_conf - 0.05, 3))
                label = "OW2 Team Elimination"
            else:
                conf = base_conf
                label = "OW2 Killfeed Elimination"

        return RowClassification(
            row_index=row_index,
            kind="kill",
            confidence=conf,
            signature=sig,
            label=label,
            attribution=attribution,
            highlight_score=left_hl.score,
            killer_highlighted=left_hl.highlighted,
            victim_highlighted=right_hl.highlighted,
        )

    # Enemy Red killer (left) -> Friendly Blue victim (right) => Death ("death")
    base_conf = min(0.97, round(0.68 + 0.15 * min(1.0, lr_ratio) + 0.14 * min(1.0, rb_ratio), 3))
    if right_hl.highlighted:
        attribution = "personal_death"
        name_bonus = 0.02 if right_hl.name_matched else 0.0
        conf = min(0.99, round(base_conf + 0.04 + 0.04 * right_hl.score + name_bonus, 3))
        label = (
            f"OW2 Personal Death ({display_name})"
            if display_name
            else "OW2 Personal Death"
        )
    else:
        attribution = "team_death"
        if highlight_mode == "weighted":
            conf = max(0.50, round(base_conf - 0.12, 3))
            label = "OW2 Team Death"
        elif display_name:
            conf = max(0.55, round(base_conf - 0.05, 3))
            label = "OW2 Team Death"
        else:
            conf = base_conf
            label = "OW2 Killfeed Death"

    return RowClassification(
        row_index=row_index,
        kind="death",
        confidence=conf,
        signature=sig,
        label=label,
        attribution=attribution,
        highlight_score=right_hl.score,
        killer_highlighted=left_hl.highlighted,
        victim_highlighted=right_hl.highlighted,
    )


# ---------------------------------------------------------------------------
# Stage 4: Persistent Killfeed Row Deduplicator (5-second decay window)
# ---------------------------------------------------------------------------

class KillfeedDeduplicator:
    """
    Suppresses duplicate detections of persistent OW2 killfeed rows over a
    configurable decay window (default 5.0 s), even if the row shifts vertically.
    """

    def __init__(self, decay_sec: float = 5.0) -> None:
        self.decay_sec = decay_sec
        self._active: dict[Tuple[str, str], float] = {}

    def accept(self, timestamp_sec: float, classification: RowClassification) -> bool:
        # Expire entries older than decay_sec
        expired = [
            key
            for key, first_seen in self._active.items()
            if (timestamp_sec - first_seen) > self.decay_sec
        ]
        for key in expired:
            del self._active[key]

        key = (classification.kind, classification.signature)
        if key in self._active:
            return False

        self._active[key] = timestamp_sec
        return True


# ---------------------------------------------------------------------------
# Stage 5: Multi-Kill Highlight Grouping (<= 10 s chain)
# ---------------------------------------------------------------------------

def _multikill_label(count: int, personal: bool = False) -> str:
    names = {
        2: "2K Double Kill",
        3: "3K Triple Kill",
        4: "4K Quadra Kill",
        5: "5K Team Wipe",
    }
    base = names.get(count, f"{count}K Multi-Kill")
    return f"Personal {base}" if personal else base


def group_multikills(
    events: Sequence[DetectedMarker],
    chain_window_sec: float = 10.0,
) -> List[DetectedMarker]:
    """
    Groups rapid kills occurring <= `chain_window_sec` apart into `multikill`
    highlight markers while preserving individual kill & death markers.
    When personal-kill attributions are present, chains personal kills strictly
    among `personal_kill` events so teammate kills never inflate local streaks.
    """
    ordered = sorted(events, key=lambda e: e.timestamp_sec)
    output: List[DetectedMarker] = list(ordered)
    all_kills = [e for e in ordered if e.kind == "kill"]

    if len(all_kills) < 2:
        return output

    personal_kills = [k for k in all_kills if k.attribution == "personal_kill"]
    has_personal_attribution = len(personal_kills) > 0
    candidate_kills = personal_kills if has_personal_attribution else all_kills

    if len(candidate_kills) < 2:
        return output

    chains: List[List[DetectedMarker]] = []
    current_chain: List[DetectedMarker] = [candidate_kills[0]]

    for kill in candidate_kills[1:]:
        if (kill.timestamp_sec - current_chain[-1].timestamp_sec) <= chain_window_sec:
            current_chain.append(kill)
        else:
            if len(current_chain) >= 2:
                chains.append(current_chain)
            current_chain = [kill]

    if len(current_chain) >= 2:
        chains.append(current_chain)

    for chain in chains:
        avg_conf = round(sum(k.confidence for k in chain) / len(chain), 3)
        avg_hl = round(sum(k.highlight_score for k in chain) / len(chain), 3)
        span_sec = round(chain[-1].timestamp_sec - chain[0].timestamp_sec, 1)
        output.append(
            DetectedMarker(
                timestamp_sec=chain[0].timestamp_sec,
                kind="multikill",
                label=f"{_multikill_label(len(chain), personal=has_personal_attribution)} ({span_sec}s span)",
                confidence=min(0.99, round(avg_conf + 0.02, 3)),
                source="ow2_scanner",
                attribution="personal_kill" if has_personal_attribution else "unattributed",
                highlight_score=avg_hl,
            )
        )

    output.sort(key=lambda m: (m.timestamp_sec, 0 if m.kind == "multikill" else 1))
    return output


# ---------------------------------------------------------------------------
# Full Frame Stream Pipeline
# ---------------------------------------------------------------------------

def scan_frame_stream(
    frames: Iterable[Tuple[float, bytes]],
    width: int = ANALYSIS_WIDTH,
    rows: int = KILLFEED_ROWS,
    row_height: int = ROW_HEIGHT,
    diff_threshold: float = 6.5,
    dedup_decay_sec: float = 5.0,
    multikill_window_sec: float = 10.0,
    player_name: Optional[str] = None,
    highlight_mode: str = "all",
    highlight_threshold: float = DEFAULT_HIGHLIGHT_THRESHOLD,
    plate_text_extractor: Optional[PlateTextExtractor] = None,
) -> Tuple[List[DetectedMarker], Dict[str, object]]:
    """Runs Stages 2–5 on a stream of `(timestamp_sec, rgb24_bytes)` ROI frames."""
    if highlight_mode not in HIGHLIGHT_MODES:
        raise ValueError(
            f"Unsupported highlight_mode '{highlight_mode}'. Expected one of {HIGHLIGHT_MODES}."
        )

    dedup = KillfeedDeduplicator(decay_sec=dedup_decay_sec)
    raw_events: List[DetectedMarker] = []

    prev_frame: Optional[bytes] = None
    frames_processed = 0
    rows_evaluated = 0
    rows_skipped_static = 0
    personal_kills = 0
    team_kills = 0
    personal_deaths = 0
    team_deaths = 0
    team_events_filtered = 0

    for ts, frame in frames:
        frames_processed += 1
        changed_rows = detect_changed_rows(
            prev_frame,
            frame,
            width=width,
            rows=rows,
            row_height=row_height,
            diff_threshold=diff_threshold,
        )
        rows_evaluated += len(changed_rows)
        rows_skipped_static += rows - len(changed_rows)

        for r in changed_rows:
            cls = classify_killfeed_row(
                frame,
                r,
                width=width,
                row_height=row_height,
                player_name=player_name,
                highlight_mode=highlight_mode,
                highlight_threshold=highlight_threshold,
                plate_text_extractor=plate_text_extractor,
            )
            if cls is not None and dedup.accept(ts, cls):
                if cls.attribution == "personal_kill":
                    personal_kills += 1
                elif cls.attribution == "team_kill":
                    team_kills += 1
                elif cls.attribution == "personal_death":
                    personal_deaths += 1
                elif cls.attribution == "team_death":
                    team_deaths += 1

                if highlight_mode == "personal_only" and cls.attribution not in (
                    "personal_kill",
                    "personal_death",
                ):
                    team_events_filtered += 1
                    continue

                raw_events.append(
                    DetectedMarker(
                        timestamp_sec=ts,
                        kind=cls.kind,
                        label=cls.label,
                        confidence=cls.confidence,
                        source="ow2_scanner",
                        attribution=cls.attribution,
                        highlight_score=cls.highlight_score,
                    )
                )

        prev_frame = frame

    markers = group_multikills(raw_events, chain_window_sec=multikill_window_sec)
    display_name, _ = normalize_player_name(player_name)
    stats: Dict[str, object] = {
        "framesProcessed": frames_processed,
        "rowsEvaluated": rows_evaluated,
        "rowsSkippedStatic": rows_skipped_static,
        "rawEvents": len(raw_events),
        "totalMarkers": len(markers),
        "personalKills": personal_kills,
        "teamKills": team_kills,
        "personalDeaths": personal_deaths,
        "teamDeaths": team_deaths,
        "teamEventsFiltered": team_events_filtered,
        "highlightMode": highlight_mode,
        "playerName": display_name or None,
    }
    return markers, stats


# ---------------------------------------------------------------------------
# Stage 6: SQLite Persistence (ZeroFrame `markers` table)
# ---------------------------------------------------------------------------

def write_markers_to_db(
    db_path: str,
    clip_id: str,
    markers: Sequence[DetectedMarker],
    session_id: Optional[str] = None,
) -> int:
    """
    Idempotently writes OW2 scanner markers into ZeroFrame's SQLite `markers` table.
    When `dedupe_key` exists (v6.5+), preserves user-dismissed / accepted review states
    across rescans and never creates duplicate markers.
    """
    conn = sqlite3.connect(db_path, timeout=5.0)
    try:
        conn.execute("PRAGMA busy_timeout = 5000;")
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA foreign_keys = ON;")

        cols = {row[1] for row in conn.execute("PRAGMA table_info(markers)").fetchall()}
        has_v65 = "dedupe_key" in cols and "detector_version" in cols and "metadata_json" in cols

        now_iso = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
        inserted = 0

        if has_v65:
            # Resolve parent match_id from clip row if present
            clip_row = conn.execute("SELECT match_id FROM clips WHERE id = ?", (clip_id,)).fetchone()
            match_id = clip_row[0] if clip_row else None

            for m in markers:
                bucket = int(round(float(m.timestamp_sec) * 2.0))
                dedupe_key = f"ow2_kf:{m.kind}:{bucket}"
                exists = conn.execute(
                    "SELECT 1 FROM markers WHERE clip_id = ? AND dedupe_key = ? LIMIT 1",
                    (clip_id, dedupe_key),
                ).fetchone()
                if exists:
                    continue
                marker_id = f"mrk_{secrets.token_hex(6)}"
                meta_json = json.dumps(
                    {
                        "attribution": m.attribution,
                        "highlightScore": round(float(m.highlight_score), 3),
                    }
                )
                conn.execute(
                    """
                    INSERT OR IGNORE INTO markers (
                        id, clip_id, session_id, match_id, timestamp_sec, kind, label,
                        confidence, source, dedupe_key, detector_version, review_state,
                        metadata_json, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'suggested', ?, ?)
                    """,
                    (
                        marker_id,
                        clip_id,
                        session_id,
                        match_id,
                        float(m.timestamp_sec),
                        m.kind,
                        m.label,
                        float(m.confidence),
                        m.source,
                        dedupe_key,
                        "ow2_kf_v6.5",
                        meta_json,
                        now_iso,
                    ),
                )
                inserted += 1
        else:
            conn.execute(
                "DELETE FROM markers WHERE clip_id = ? AND source = 'ow2_scanner'",
                (clip_id,),
            )
            for m in markers:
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


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------

def run_scanner_cli(
    video_path: str,
    clip_id: Optional[str] = None,
    session_id: Optional[str] = None,
    db_path: Optional[str] = None,
    idle_only: bool = True,
    prefer_cuda: bool = True,
    player_name: Optional[str] = None,
    highlight_mode: str = "all",
    process_lister: Callable[[], Sequence[str]] = list_running_windows_processes,
) -> dict:
    if idle_only:
        active_games = detect_active_protected_games(process_lister=process_lister)
        if active_games:
            return {
                "status": "DEFERRED_GAME_ACTIVE",
                "activeGames": active_games,
                "markersAdded": 0,
                "detail": (
                    "Refused to run scanner while competitive game is active "
                    f"({', '.join(active_games)}). Re-run after match exit."
                ),
            }

    try:
        frames = iter_ffmpeg_roi_frames(video_path=video_path, prefer_cuda=prefer_cuda)
        markers, stats = scan_frame_stream(
            frames,
            player_name=player_name,
            highlight_mode=highlight_mode,
        )
    except Exception as exc:
        return {
            "status": "FAILED",
            "activeGames": [],
            "markersAdded": 0,
            "error": str(exc),
        }

    markers_added = len(markers)
    if db_path and clip_id:
        markers_added = write_markers_to_db(
            db_path=db_path,
            clip_id=clip_id,
            markers=markers,
            session_id=session_id,
        )

    return {
        "status": "COMPLETED",
        "activeGames": [],
        "markersAdded": markers_added,
        "markers": [asdict(m) for m in markers],
        "stats": stats,
        "detail": (
            f"Scanned {stats['framesProcessed']} ROI frames "
            f"(skipped {stats['rowsSkippedStatic']} static rows); "
            f"detected {len(markers)} markers "
            f"(personalKills={stats['personalKills']}, mode={highlight_mode})."
        ),
    }


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="ZeroFrame Idle-Only Post-Match OW2 Killfeed Auto-Tagger (v4)"
    )
    parser.add_argument("--video", required=True, help="Path to MKV/MP4 clip or match segment")
    parser.add_argument("--clip-id", default=None, help="ZeroFrame clip_id in SQLite DB")
    parser.add_argument("--session-id", default=None, help="ZeroFrame session_id in SQLite DB")
    parser.add_argument("--db", default=None, help="Path to ZeroFrame zeroframe.sqlite database")
    parser.add_argument(
        "--player-name",
        "--player-tag",
        dest="player_name",
        default=None,
        help="Optional local player BattleTag / name for personal-kill attribution",
    )
    parser.add_argument(
        "--highlight-mode",
        choices=HIGHLIGHT_MODES,
        default="all",
        help=(
            "Personal-kill attribution mode: 'all' (attribute personal vs team), "
            "'personal_only' (keep only local-player kills & deaths), or "
            "'weighted' (boost personal confidence & attenuate team kills)"
        ),
    )
    parser.add_argument(
        "--idle-only",
        dest="idle_only",
        action="store_true",
        default=True,
        help="Refuse to run if Overwatch 2, Valorant, or Marvel Rivals is active (default: ON)",
    )
    parser.add_argument(
        "--force-while-gaming",
        dest="idle_only",
        action="store_false",
        help="Override idle-only safety guard (NOT recommended during 320 Hz competitive play)",
    )
    parser.add_argument(
        "--no-cuda",
        action="store_true",
        help="Skip -hwaccel cuda NVDEC and decode directly on CPU",
    )
    parser.add_argument("--json", action="store_true", help="Emit structured JSON output")

    args = parser.parse_args(argv)
    result = run_scanner_cli(
        video_path=args.video,
        clip_id=args.clip_id,
        session_id=args.session_id,
        db_path=args.db,
        idle_only=args.idle_only,
        prefer_cuda=not args.no_cuda,
        player_name=args.player_name,
        highlight_mode=args.highlight_mode,
    )

    if args.json:
        print(json.dumps(result))
    else:
        print(json.dumps(result, indent=2))

    return 0 if result["status"] in ("COMPLETED", "DEFERRED_GAME_ACTIVE") else 1


if __name__ == "__main__":
    sys.exit(main())
