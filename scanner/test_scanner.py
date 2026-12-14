#!/usr/bin/env python3
"""Unit tests for the ZeroFrame Idle-Only Post-Match OW2 Killfeed Auto-Tagger (v4)."""

from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
import unittest
from typing import List, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from ow2_killfeed_scanner import (
    ANALYSIS_HEIGHT,
    ANALYSIS_WIDTH,
    KILLFEED_ROWS,
    ROW_HEIGHT,
    DetectedMarker,
    KillfeedDeduplicator,
    build_roi_crop_filter,
    classify_killfeed_row,
    detect_active_protected_games,
    detect_changed_rows,
    group_multikills,
    run_scanner_cli,
    scan_frame_stream,
    score_plate_highlight_box,
    slice_row_bytes,
    write_markers_to_db,
)


def make_blank_frame(rgb: Tuple[int, int, int] = (24, 28, 34)) -> bytearray:
    r, g, b = rgb
    return bytearray([r, g, b] * (ANALYSIS_WIDTH * ANALYSIS_HEIGHT))


def draw_killfeed_row(
    frame: bytearray,
    row_index: int,
    left_rgb: Tuple[int, int, int],
    right_rgb: Tuple[int, int, int],
    icon_variant: int = 0,
    with_icon: bool = True,
    highlight_left: bool = False,
    highlight_right: bool = False,
    highlight_rgb: Tuple[int, int, int] = (248, 250, 255),
) -> None:
    """Draws a synthetic OW2 killfeed bar into `row_index` of a 320x180 RGB24 ROI frame."""
    y_start = row_index * ROW_HEIGHT
    y_end = y_start + ROW_HEIGHT
    stride = ANALYSIS_WIDTH * 3

    left_x0 = int(ANALYSIS_WIDTH * 0.06)
    left_x1 = int(ANALYSIS_WIDTH * 0.39)
    right_x0 = int(ANALYSIS_WIDTH * 0.61)
    right_x1 = int(ANALYSIS_WIDTH * 0.94)

    for y in range(y_start + 3, y_end - 3):
        row_off = y * stride
        # Dark bar backdrop
        for x in range(8, ANALYSIS_WIDTH - 8):
            off = row_off + x * 3
            frame[off] = 28
            frame[off + 1] = 32
            frame[off + 2] = 38

        # Left killer plate (6%..39%)
        for x in range(left_x0, left_x1):
            off = row_off + x * 3
            frame[off], frame[off + 1], frame[off + 2] = left_rgb

        # Right victim plate (61%..94%)
        for x in range(right_x0, right_x1):
            off = row_off + x * 3
            frame[off], frame[off + 1], frame[off + 2] = right_rgb

        # Optional unique bright glyph inside center icon band (43%..57%)
        if with_icon:
            glyph_x0 = int(ANALYSIS_WIDTH * 0.46) + (icon_variant % 4) * 3
            glyph_x1 = glyph_x0 + 16
            if y_start + 8 <= y <= y_end - 8:
                for x in range(glyph_x0, glyph_x1):
                    off = row_off + x * 3
                    frame[off] = 240
                    frame[off + 1] = 242
                    frame[off + 2] = 245

            # Slight unique hero-portrait stripe on right plate so different victims get distinct signatures
            stripe_x = int(ANALYSIS_WIDTH * 0.64) + (icon_variant % 6) * 14
            for x in range(stripe_x, min(stripe_x + 10, int(ANALYSIS_WIDTH * 0.92))):
                off = row_off + x * 3
                frame[off] = min(255, right_rgb[0])
                frame[off + 1] = min(255, (right_rgb[1] + 20 + icon_variant * 17) % 180)
                frame[off + 2] = min(255, right_rgb[2])

    # Optional OW2 local-player bright white/cream inner border highlight box
    def _draw_plate_highlight(px0: int, px1: int) -> None:
        # Top & bottom border strips (y_rel 2..5 and 24..27)
        for y in list(range(y_start + 2, y_start + 6)) + list(range(y_end - 6, y_end - 2)):
            row_off = y * stride
            for x in range(px0, px1):
                off = row_off + x * 3
                frame[off], frame[off + 1], frame[off + 2] = highlight_rgb
        # Left & right vertical edges
        for y in range(y_start + 2, y_end - 2):
            row_off = y * stride
            for x in list(range(px0, px0 + 4)) + list(range(px1 - 4, px1)):
                off = row_off + x * 3
                frame[off], frame[off + 1], frame[off + 2] = highlight_rgb

    if highlight_left:
        _draw_plate_highlight(left_x0, left_x1)
    if highlight_right:
        _draw_plate_highlight(right_x0, right_x1)


OW2_BLUE = (42, 165, 245)
OW2_RED = (232, 58, 72)


class TestOw2KillfeedScanner(unittest.TestCase):
    def test_idle_only_process_guard_defers_when_competitive_game_active(self) -> None:
        # Overwatch 2 running -> must block
        active = detect_active_protected_games(
            process_lister=lambda: ["explorer.exe", "Discord.exe", "Overwatch.exe"]
        )
        self.assertEqual(active, ["Overwatch.exe"])

        res = run_scanner_cli(
            video_path="nonexistent.mkv",
            idle_only=True,
            process_lister=lambda: ["VALORANT-Win64-Shipping.exe", "obs64.exe"],
        )
        self.assertEqual(res["status"], "DEFERRED_GAME_ACTIVE")
        self.assertEqual(res["activeGames"], ["VALORANT-Win64-Shipping.exe"])
        self.assertEqual(res["markersAdded"], 0)

        # Marvel Rivals running -> must block
        active_mr = detect_active_protected_games(
            process_lister=lambda: ["Marvel-Win64-Shipping.exe"]
        )
        self.assertEqual(active_mr, ["Marvel-Win64-Shipping.exe"])

        # System idle -> guard passes
        idle = detect_active_protected_games(
            process_lister=lambda: ["explorer.exe", "node.exe", "Discord.exe"]
        )
        self.assertEqual(idle, [])

    def test_roi_crop_filter_matches_top_right_ow2_killfeed_spec(self) -> None:
        vf = build_roi_crop_filter()
        self.assertIn("fps=5.0", vf)
        self.assertIn("iw*0.68:ih*0.05", vf)
        self.assertIn("scale=320:180", vf)

    def test_frame_diff_skips_static_rows_and_detects_changed_rows(self) -> None:
        f1 = make_blank_frame()
        draw_killfeed_row(f1, row_index=0, left_rgb=OW2_BLUE, right_rgb=OW2_RED, icon_variant=1)
        f1_bytes = bytes(f1)

        # First frame marks all rows changed
        self.assertEqual(detect_changed_rows(None, f1_bytes), list(range(KILLFEED_ROWS)))

        # Identical second frame -> 0 changed rows (all static skipped!)
        self.assertEqual(detect_changed_rows(f1_bytes, f1_bytes), [])

        # Third frame adds a new entry on row 2 only -> only row 2 changed!
        f3 = bytearray(f1_bytes)
        draw_killfeed_row(f3, row_index=2, left_rgb=OW2_RED, right_rgb=OW2_BLUE, icon_variant=2)
        self.assertEqual(detect_changed_rows(f1_bytes, bytes(f3)), [2])

    def test_color_band_and_icon_signature_classifier(self) -> None:
        frame = make_blank_frame()
        # Row 0: Blue killer -> Red victim (kill)
        draw_killfeed_row(frame, 0, left_rgb=OW2_BLUE, right_rgb=OW2_RED, icon_variant=1)
        # Row 1: Red killer -> Blue victim (death)
        draw_killfeed_row(frame, 1, left_rgb=OW2_RED, right_rgb=OW2_BLUE, icon_variant=2)
        # Row 2: Blue/Red plates WITHOUT center weapon icon -> rejected noise
        draw_killfeed_row(frame, 2, left_rgb=OW2_BLUE, right_rgb=OW2_RED, with_icon=False)
        # Row 3: Blank background -> None
        frame_bytes = bytes(frame)

        c0 = classify_killfeed_row(frame_bytes, 0)
        self.assertIsNotNone(c0)
        assert c0 is not None
        self.assertEqual(c0.kind, "kill")
        self.assertGreaterEqual(c0.confidence, 0.85)

        c1 = classify_killfeed_row(frame_bytes, 1)
        self.assertIsNotNone(c1)
        assert c1 is not None
        self.assertEqual(c1.kind, "death")
        self.assertGreaterEqual(c1.confidence, 0.85)

        self.assertIsNone(classify_killfeed_row(frame_bytes, 2))
        self.assertIsNone(classify_killfeed_row(frame_bytes, 3))

    def test_persistent_row_deduplication_across_vertical_shifts_and_5s_decay(self) -> None:
        # Simulate Kill #1 appearing on row 0 at t=1.0s, persisting at t=2.0s,
        # shifting down to row 1 at t=3.0s when Kill #2 appears on row 0!
        f_t1 = make_blank_frame()
        draw_killfeed_row(f_t1, 0, OW2_BLUE, OW2_RED, icon_variant=1)

        f_t2 = bytearray(f_t1)  # exact persistence

        f_t3 = make_blank_frame()
        draw_killfeed_row(f_t3, 0, OW2_BLUE, OW2_RED, icon_variant=2)  # new Kill #2
        draw_killfeed_row(f_t3, 1, OW2_BLUE, OW2_RED, icon_variant=1)  # shifted Kill #1

        stream: List[Tuple[float, bytes]] = [
            (1.0, bytes(f_t1)),
            (2.0, bytes(f_t2)),
            (3.0, bytes(f_t3)),
            (4.0, bytes(f_t3)),
        ]

        markers, stats = scan_frame_stream(stream, dedup_decay_sec=5.0, multikill_window_sec=10.0)
        kills = [m for m in markers if m.kind == "kill"]
        multikills = [m for m in markers if m.kind == "multikill"]

        # Must detect EXACTLY 2 unique kills (no duplicate from persistence or row shift!)
        self.assertEqual(len(kills), 2)
        self.assertAlmostEqual(kills[0].timestamp_sec, 1.0)
        self.assertAlmostEqual(kills[1].timestamp_sec, 3.0)
        # And group them into 1 Double Kill multikill marker
        self.assertEqual(len(multikills), 1)
        self.assertIn("2K Double Kill", multikills[0].label)
        self.assertGreater(stats["rowsSkippedStatic"], 0)

        # Verify deduplicator allows identical signature again AFTER 5.0 s decay expires
        dedup = KillfeedDeduplicator(decay_sec=5.0)
        c = classify_killfeed_row(bytes(f_t1), 0)
        assert c is not None
        self.assertTrue(dedup.accept(1.0, c))
        self.assertFalse(dedup.accept(4.5, c))
        self.assertTrue(dedup.accept(6.5, c))

    def test_multikill_grouping_merges_rapid_kills_and_separates_distant_kills(self) -> None:
        raw = [
            DetectedMarker(10.0, "kill", "Kill 1", 0.95),
            DetectedMarker(13.2, "kill", "Kill 2", 0.93),
            DetectedMarker(18.5, "kill", "Kill 3", 0.96),
            DetectedMarker(25.0, "death", "Death 1", 0.94),
            DetectedMarker(45.0, "kill", "Solo Pick", 0.91),
        ]
        grouped = group_multikills(raw, chain_window_sec=10.0)
        multikills = [m for m in grouped if m.kind == "multikill"]
        self.assertEqual(len(multikills), 1)
        self.assertIn("3K Triple Kill", multikills[0].label)
        self.assertAlmostEqual(multikills[0].timestamp_sec, 10.0)
        # All 5 individual events + 1 multikill highlight = 6 markers
        self.assertEqual(len(grouped), 6)

    def test_sqlite_write_is_idempotent_and_preserves_manual_markers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "zeroframe.sqlite")
            conn = sqlite3.connect(db_path)
            conn.executescript(
                """
                CREATE TABLE clips (id TEXT PRIMARY KEY);
                CREATE TABLE markers (
                    id TEXT PRIMARY KEY,
                    clip_id TEXT,
                    session_id TEXT,
                    timestamp_sec REAL NOT NULL,
                    kind TEXT NOT NULL,
                    label TEXT NOT NULL,
                    confidence REAL NOT NULL,
                    source TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                INSERT INTO clips (id) VALUES ('clip_test_1');
                INSERT INTO markers VALUES (
                    'mrk_manual_1', 'clip_test_1', 'sess_1', 12.0,
                    'bookmark', 'F9 Manual Bookmark', 1.0, 'manual', '2026-12-12T10:00:00Z'
                );
                """
            )
            conn.commit()
            conn.close()

            markers = [
                DetectedMarker(10.0, "kill", "OW2 Killfeed Elimination", 0.95),
                DetectedMarker(14.0, "kill", "OW2 Killfeed Elimination", 0.94),
                DetectedMarker(10.0, "multikill", "2K Double Kill (4.0s span)", 0.97),
            ]

            n1 = write_markers_to_db(db_path, "clip_test_1", markers, session_id="sess_1")
            self.assertEqual(n1, 3)

            # Re-scanning the same clip must replace scanner markers cleanly without duplicating
            n2 = write_markers_to_db(db_path, "clip_test_1", markers, session_id="sess_1")
            self.assertEqual(n2, 3)

            conn = sqlite3.connect(db_path)
            rows = conn.execute(
                "SELECT source, kind FROM markers WHERE clip_id = 'clip_test_1' ORDER BY source, kind"
            ).fetchall()
            conn.close()

            self.assertEqual(len(rows), 4)  # 1 manual bookmark + 3 ow2_scanner markers
            self.assertIn(("manual", "bookmark"), rows)
            self.assertEqual(sum(1 for src, _ in rows if src == "ow2_scanner"), 3)

    # -----------------------------------------------------------------------
    # v4 Personal-Kill Attribution & Highlight-Box Scoring Tests
    # -----------------------------------------------------------------------

    def test_highlight_box_scoring_distinguishes_local_player_border_from_team_plates(self) -> None:
        frame = make_blank_frame()
        # Row 0: Standard teammate elimination (no white/cream border frame)
        draw_killfeed_row(frame, 0, OW2_BLUE, OW2_RED, icon_variant=1, highlight_left=False)
        # Row 1: Local-player elimination (bright white highlight frame around left killer plate)
        draw_killfeed_row(frame, 1, OW2_BLUE, OW2_RED, icon_variant=2, highlight_left=True)
        # Row 2: Warm cream/gold highlight frame around right victim plate (personal death)
        draw_killfeed_row(
            frame,
            2,
            OW2_RED,
            OW2_BLUE,
            icon_variant=3,
            highlight_right=True,
            highlight_rgb=(255, 238, 190),
        )
        frame_bytes = bytes(frame)

        left_x0, left_x1 = int(ANALYSIS_WIDTH * 0.06), int(ANALYSIS_WIDTH * 0.39)
        right_x0, right_x1 = int(ANALYSIS_WIDTH * 0.61), int(ANALYSIS_WIDTH * 0.94)

        s_team = score_plate_highlight_box(slice_row_bytes(frame_bytes, 0), left_x0, left_x1)
        self.assertFalse(s_team.highlighted)
        self.assertEqual(s_team.score, 0.0)

        s_personal_kill = score_plate_highlight_box(slice_row_bytes(frame_bytes, 1), left_x0, left_x1)
        self.assertTrue(s_personal_kill.highlighted)
        self.assertGreaterEqual(s_personal_kill.score, 0.85)
        self.assertGreaterEqual(s_personal_kill.mean_border_luma, 210.0)

        s_personal_death = score_plate_highlight_box(slice_row_bytes(frame_bytes, 2), right_x0, right_x1)
        self.assertTrue(s_personal_death.highlighted)
        self.assertGreaterEqual(s_personal_death.score, 0.80)

    def test_personal_kill_and_personal_death_attribution_with_player_name(self) -> None:
        frame = make_blank_frame()
        draw_killfeed_row(frame, 0, OW2_BLUE, OW2_RED, icon_variant=1, highlight_left=True)
        draw_killfeed_row(frame, 1, OW2_BLUE, OW2_RED, icon_variant=2, highlight_left=False)
        draw_killfeed_row(frame, 2, OW2_RED, OW2_BLUE, icon_variant=3, highlight_right=True)
        fb = bytes(frame)

        c_personal = classify_killfeed_row(fb, 0, player_name="Tarun#1492", highlight_mode="all")
        c_team = classify_killfeed_row(fb, 1, player_name="Tarun#1492", highlight_mode="all")
        c_death = classify_killfeed_row(fb, 2, player_name="Tarun#1492", highlight_mode="all")

        assert c_personal is not None and c_team is not None and c_death is not None
        self.assertEqual(c_personal.attribution, "personal_kill")
        self.assertTrue(c_personal.killer_highlighted)
        self.assertIn("OW2 Personal Elimination (Tarun)", c_personal.label)

        self.assertEqual(c_team.attribution, "team_kill")
        self.assertFalse(c_team.killer_highlighted)
        self.assertIn("OW2 Team Elimination", c_team.label)
        self.assertGreater(c_personal.confidence, c_team.confidence)

        self.assertEqual(c_death.attribution, "personal_death")
        self.assertTrue(c_death.victim_highlighted)
        self.assertIn("OW2 Personal Death (Tarun)", c_death.label)

    def test_highlight_mode_personal_only_filters_unhighlighted_team_events(self) -> None:
        f1 = make_blank_frame()
        draw_killfeed_row(f1, 0, OW2_BLUE, OW2_RED, icon_variant=1, highlight_left=True)   # personal kill
        draw_killfeed_row(f1, 1, OW2_BLUE, OW2_RED, icon_variant=2, highlight_left=False)  # teammate kill
        draw_killfeed_row(f1, 2, OW2_RED, OW2_BLUE, icon_variant=3, highlight_right=True)  # personal death
        draw_killfeed_row(f1, 3, OW2_RED, OW2_BLUE, icon_variant=4, highlight_right=False) # teammate death

        markers, stats = scan_frame_stream(
            [(2.0, bytes(f1))],
            player_name="Tarun#1492",
            highlight_mode="personal_only",
        )

        self.assertEqual(stats["personalKills"], 1)
        self.assertEqual(stats["teamKills"], 1)
        self.assertEqual(stats["personalDeaths"], 1)
        self.assertEqual(stats["teamDeaths"], 1)
        self.assertEqual(stats["teamEventsFiltered"], 2)
        self.assertEqual(len(markers), 2)
        self.assertEqual({m.attribution for m in markers}, {"personal_kill", "personal_death"})

    def test_highlight_mode_weighted_boosts_personal_and_attenuates_team_confidence(self) -> None:
        f1 = make_blank_frame()
        draw_killfeed_row(f1, 0, OW2_BLUE, OW2_RED, icon_variant=1, highlight_left=True)
        draw_killfeed_row(f1, 1, OW2_BLUE, OW2_RED, icon_variant=2, highlight_left=False)

        markers, _ = scan_frame_stream(
            [(1.5, bytes(f1))],
            player_name="Tarun",
            highlight_mode="weighted",
        )
        personal = next(m for m in markers if m.attribution == "personal_kill")
        team = next(m for m in markers if m.attribution == "team_kill")

        self.assertGreaterEqual(personal.confidence, 0.95)
        self.assertLessEqual(team.confidence, 0.87)
        self.assertGreaterEqual(personal.confidence - team.confidence, 0.10)

    def test_personal_multikill_chain_ignores_interleaved_teammate_kills(self) -> None:
        f_t1 = make_blank_frame()
        draw_killfeed_row(f_t1, 0, OW2_BLUE, OW2_RED, icon_variant=1, highlight_left=True)

        f_t2 = make_blank_frame()
        draw_killfeed_row(f_t2, 0, OW2_BLUE, OW2_RED, icon_variant=2, highlight_left=False)  # teammate solo kill
        draw_killfeed_row(f_t2, 1, OW2_BLUE, OW2_RED, icon_variant=1, highlight_left=True)

        f_t3 = make_blank_frame()
        draw_killfeed_row(f_t3, 0, OW2_BLUE, OW2_RED, icon_variant=3, highlight_left=True)   # local 2nd kill
        draw_killfeed_row(f_t3, 1, OW2_BLUE, OW2_RED, icon_variant=2, highlight_left=False)
        draw_killfeed_row(f_t3, 2, OW2_BLUE, OW2_RED, icon_variant=1, highlight_left=True)

        markers, stats = scan_frame_stream(
            [(1.0, bytes(f_t1)), (2.5, bytes(f_t2)), (4.0, bytes(f_t3))],
            player_name="Tarun",
            highlight_mode="weighted",
        )
        multikills = [m for m in markers if m.kind == "multikill"]
        self.assertEqual(stats["personalKills"], 2)
        self.assertEqual(stats["teamKills"], 1)
        self.assertEqual(len(multikills), 1)
        self.assertIn("Personal 2K Double Kill", multikills[0].label)
        self.assertEqual(multikills[0].attribution, "personal_kill")

    def test_plate_text_extractor_hook_attributes_player_name_match(self) -> None:
        frame = make_blank_frame()
        # Simulate heavily compressed row without bright border, rescued by nameplate OCR hook
        draw_killfeed_row(frame, 0, OW2_BLUE, OW2_RED, icon_variant=5, highlight_left=False)

        def fake_ocr(_row_bytes: bytes, row_idx: int, side: str) -> str:
            if row_idx == 0 and side == "left":
                return "TARUN"
            return "ENEMY_ANA"

        cls = classify_killfeed_row(
            bytes(frame),
            0,
            player_name="Tarun#1492",
            highlight_mode="weighted",
            plate_text_extractor=fake_ocr,
        )
        self.assertIsNotNone(cls)
        assert cls is not None
        self.assertEqual(cls.attribution, "personal_kill")
        self.assertTrue(cls.killer_highlighted)
        self.assertGreaterEqual(cls.highlight_score, 0.95)
        self.assertGreaterEqual(cls.confidence, 0.96)


if __name__ == "__main__":
    unittest.main()
