import type { DatabaseSync } from 'node:sqlite';
import type { ZeroFrameDB } from '../db.js';

const initializedDbs = new WeakSet<DatabaseSync>();

/** Monotonic SQLite PRAGMA user_version for ZeroFrame v7.6 graduated feature tables. */
export const FEATURE_SCHEMA_VERSION = 760;

/**
 * Idempotently initializes the 5 graduated v7.6 feature tables on top of
 * ZeroFrame's existing node:sqlite WAL database using PRAGMA user_version.
 * Strictly additive — zero breaking changes to v7.5.0 core tables.
 */
export function ensureLabSchema(zeroframeDb: ZeroFrameDB): DatabaseSync {
  const raw = zeroframeDb.getRawDatabase();
  if (initializedDbs.has(raw)) return raw;

  const verRow = raw.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const currentVersion = Number(verRow?.user_version ?? 0);

  if (currentVersion < FEATURE_SCHEMA_VERSION) {
    raw.exec(`
      -- Death Reel: Generated 90s death-review reels & per-death breakdown cards
      CREATE TABLE IF NOT EXISTS lab_death_reels (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        game TEXT NOT NULL,
        output_path TEXT,
        status TEXT NOT NULL DEFAULT 'planned',
        death_count INTEGER NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        cards_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_lab_death_reels_match ON lab_death_reels(match_id, created_at DESC);

      -- lab_match_reels is created by ensureMatchReelsSchema (lab/matchReels.ts), its only user.

      -- Tilt Stop-Loss & War Room snapshots
      CREATE TABLE IF NOT EXISTS lab_war_room_snapshots (
        id TEXT PRIMARY KEY,
        match_id TEXT,
        game TEXT NOT NULL,
        hero_or_agent TEXT,
        kills INTEGER DEFAULT 0,
        deaths INTEGER DEFAULT 0,
        assists INTEGER DEFAULT 0,
        acs_or_damage REAL DEFAULT 0,
        percentile REAL,
        pace_kills REAL,
        raw_ocr TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lab_war_room_game ON lab_war_room_snapshots(game, created_at DESC);

      -- Player Telestrator annotations & timestamped coach tags
      CREATE TABLE IF NOT EXISTS lab_coach_annotations (
        id TEXT PRIMARY KEY,
        clip_id TEXT NOT NULL,
        match_id TEXT,
        timestamp_sec REAL NOT NULL,
        duration_sec REAL NOT NULL DEFAULT 4.0,
        kind TEXT NOT NULL DEFAULT 'stroke',
        color TEXT NOT NULL DEFAULT '#ff4655',
        label TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lab_coach_ann_clip ON lab_coach_annotations(clip_id, timestamp_sec);

      CREATE TABLE IF NOT EXISTS lab_coach_tags (
        id TEXT PRIMARY KEY,
        clip_id TEXT NOT NULL,
        match_id TEXT,
        game TEXT NOT NULL,
        map_name TEXT,
        hero_or_agent TEXT,
        timestamp_sec REAL NOT NULL,
        tag TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lab_coach_tags_tag ON lab_coach_tags(tag, game);
    `);

    // One-time idempotent migration: demote any legacy lab_sonar kill markers to bookmark
    try {
      raw.exec(`UPDATE markers SET kind = 'bookmark' WHERE source = 'lab_sonar' AND kind = 'kill';`);
    } catch {
      /* ignore */
    }

    raw.exec(`PRAGMA user_version = ${FEATURE_SCHEMA_VERSION}`);
  }

  initializedDbs.add(raw);
  return raw;
}

/**
 * Notes and drawings go along when the video under them changes: `by` seconds later (or earlier, when negative), and
 * into `toClipId` when parts were joined. What lies outside of a video of `length` seconds is deleted with that part.
 * Runs inside the transaction of the caller.
 */
export function moveLabRows(raw: DatabaseSync, clipId: string, by: number, opts: { toClipId?: string; length?: number } = {}): void {
  for (const t of ['lab_coach_annotations', 'lab_coach_tags']) {
    if (!raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)) continue;
    if (opts.length !== undefined) raw.prepare(`DELETE FROM ${t} WHERE clip_id = ? AND (timestamp_sec + ? < 0 OR timestamp_sec + ? > ?)`).run(clipId, by, by, opts.length);
    raw.prepare(`UPDATE ${t} SET timestamp_sec = ROUND(timestamp_sec + ?, 3), clip_id = ? WHERE clip_id = ?`).run(by, opts.toClipId ?? clipId, clipId);
  }
}

/** Deletes all graduated feature rows owned by a deleted clip so no orphaned rows linger. */
export function deleteLabRowsForClip(zeroframeDb: ZeroFrameDB, clipId: string): void {
  const raw = ensureLabSchema(zeroframeDb);
  for (const t of ['lab_coach_annotations', 'lab_coach_tags']) {
    try {
      raw.prepare(`DELETE FROM ${t} WHERE clip_id = ?`).run(clipId);
    } catch {
      /* ignore */
    }
  }
}
