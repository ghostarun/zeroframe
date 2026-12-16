import type { DatabaseSync } from 'node:sqlite';
import type { ZeroFrameDB } from '../db.js';

const initializedDbs = new WeakSet<DatabaseSync>();

/**
 * Idempotently initializes all experimental Hallucination Lab SQLite tables
 * (12 Opus flagship features) on top of ZeroFrame's existing node:sqlite WAL database.
 * Zero breaking changes to core v7.5.0 tables.
 */
export function ensureLabSchema(zeroframeDb: ZeroFrameDB): DatabaseSync {
  const raw = zeroframeDb.getRawDatabase();
  if (initializedDbs.has(raw)) return raw;

  raw.exec(`
    -- #1 Sonar: Game-sound event detections on Track 2 Game Audio
    CREATE TABLE IF NOT EXISTS lab_sonar_events (
      id TEXT PRIMARY KEY,
      clip_id TEXT NOT NULL,
      match_id TEXT,
      game TEXT NOT NULL,
      timestamp_sec REAL NOT NULL,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.8,
      track_index INTEGER NOT NULL DEFAULT 1,
      spectral_peak_hz REAL,
      rms_db REAL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lab_sonar_clip ON lab_sonar_events(clip_id, timestamp_sec);

    -- #4 Death Court: Generated 90s death-review reels & per-death breakdown cards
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

    -- #3 Comms Brain: Mic-first Track 4 (+ opt-in Track 3 Discord) transcripts & FTS5 search
    CREATE TABLE IF NOT EXISTS lab_transcripts (
      id TEXT PRIMARY KEY,
      clip_id TEXT NOT NULL,
      match_id TEXT,
      track_kind TEXT NOT NULL DEFAULT 'mic',
      speaker TEXT NOT NULL DEFAULT 'You',
      start_sec REAL NOT NULL,
      end_sec REAL NOT NULL,
      text TEXT NOT NULL,
      words_json TEXT NOT NULL DEFAULT '[]',
      confidence REAL NOT NULL DEFAULT 0.9,
      bleeped INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lab_transcripts_clip ON lab_transcripts(clip_id, start_sec);

    CREATE VIRTUAL TABLE IF NOT EXISTS lab_transcripts_fts USING fts5(
      transcript_id UNINDEXED,
      clip_id UNINDEXED,
      speaker,
      text
    );

    -- #5 Teamfight Ledger: Fight-by-fight ult economy & first-pick breakdowns
    CREATE TABLE IF NOT EXISTS lab_teamfights (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      game TEXT NOT NULL,
      fight_index INTEGER NOT NULL,
      start_sec REAL NOT NULL,
      end_sec REAL NOT NULL,
      outcome TEXT NOT NULL,
      first_pick TEXT,
      ally_ults_json TEXT NOT NULL DEFAULT '[]',
      enemy_ults_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL,
      metrics_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lab_teamfights_match ON lab_teamfights(match_id, fight_index);

    -- #2 War Room: TAB snapshots, death strips, and Tilt Stop-Loss state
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

    -- #12 Crosshair Truth: Strictly offline-only aim & reaction telemetry
    CREATE TABLE IF NOT EXISTS lab_crosshair_metrics (
      id TEXT PRIMARY KEY,
      clip_id TEXT NOT NULL,
      match_id TEXT,
      game TEXT NOT NULL,
      avg_reaction_ms REAL,
      median_reaction_ms REAL,
      avg_placement_err_deg REAL,
      sample_count INTEGER NOT NULL DEFAULT 0,
      worst_angle_label TEXT,
      samples_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lab_crosshair_clip ON lab_crosshair_metrics(clip_id, created_at DESC);

    -- #7 Coach Desk: Timestamped telestrator vector annotations & mistake tags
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

    -- #8 Map Room: 2D map death coordinates & animated stratboards
    CREATE TABLE IF NOT EXISTS lab_map_points (
      id TEXT PRIMARY KEY,
      clip_id TEXT,
      match_id TEXT,
      game TEXT NOT NULL,
      map_name TEXT NOT NULL,
      side TEXT NOT NULL DEFAULT 'unknown',
      kind TEXT NOT NULL DEFAULT 'death',
      x_norm REAL NOT NULL,
      y_norm REAL NOT NULL,
      timestamp_sec REAL NOT NULL DEFAULT 0,
      zone_label TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lab_map_points_map ON lab_map_points(game, map_name);

    CREATE TABLE IF NOT EXISTS lab_stratboards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      game TEXT NOT NULL,
      map_name TEXT NOT NULL,
      frames_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    -- #9 Review Room: Frame-synced watch party rooms
    CREATE TABLE IF NOT EXISTS lab_review_rooms (
      id TEXT PRIMARY KEY,
      clip_id TEXT NOT NULL,
      match_id TEXT,
      title TEXT NOT NULL,
      host_name TEXT NOT NULL DEFAULT 'Host',
      access_token TEXT NOT NULL,
      playback_sec REAL NOT NULL DEFAULT 0,
      playing INTEGER NOT NULL DEFAULT 0,
      playback_rate REAL NOT NULL DEFAULT 1.0,
      tunnel_url TEXT,
      strokes_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );

    -- #6 Squad Sync: Multi-POV synchronized sessions & pairwise audio offsets
    CREATE TABLE IF NOT EXISTS lab_squad_sync_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      game TEXT NOT NULL,
      povs_json TEXT NOT NULL DEFAULT '[]',
      alignment_json TEXT NOT NULL DEFAULT '{}',
      director_edl_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    -- #10 Clip Factory: Beat-synced montages, comedy clips & 9:16 HUD Remix jobs
    CREATE TABLE IF NOT EXISTS lab_factory_jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      clip_ids_json TEXT NOT NULL DEFAULT '[]',
      params_json TEXT NOT NULL DEFAULT '{}',
      output_path TEXT,
      status TEXT NOT NULL DEFAULT 'planned',
      ffmpeg_args_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      error TEXT
    );

    -- #11 Squad Bus & Sunday Wrapped: Squad feed & automated weekly wrapped cards
    CREATE TABLE IF NOT EXISTS lab_squad_feed (
      id TEXT PRIMARY KEY,
      squad_id TEXT NOT NULL DEFAULT 'default',
      sender TEXT NOT NULL,
      game TEXT NOT NULL,
      title TEXT NOT NULL,
      clip_id TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      encrypted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lab_squad_feed_squad ON lab_squad_feed(squad_id, created_at DESC);
  `);

  // Migrate legacy NOT NULL reaction/placement columns on lab_crosshair_metrics so null reactions are never coerced to 0
  try {
    const cols = raw.prepare(`PRAGMA table_info(lab_crosshair_metrics)`).all() as Array<{ name: string; notnull: number }>;
    const hasNotNullReaction = cols.some((c) => c.name === 'avg_reaction_ms' && c.notnull === 1);
    if (hasNotNullReaction) {
      raw.exec(`
        BEGIN;
        ALTER TABLE lab_crosshair_metrics RENAME TO lab_crosshair_metrics_legacy;
        CREATE TABLE lab_crosshair_metrics (
          id TEXT PRIMARY KEY,
          clip_id TEXT NOT NULL,
          match_id TEXT,
          game TEXT NOT NULL,
          avg_reaction_ms REAL,
          median_reaction_ms REAL,
          avg_placement_err_deg REAL,
          sample_count INTEGER NOT NULL DEFAULT 0,
          worst_angle_label TEXT,
          samples_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );
        INSERT INTO lab_crosshair_metrics
          (id, clip_id, match_id, game, avg_reaction_ms, median_reaction_ms, avg_placement_err_deg, sample_count, worst_angle_label, samples_json, created_at)
        SELECT id, clip_id, match_id, game,
               CASE WHEN avg_reaction_ms = 0 THEN NULL ELSE avg_reaction_ms END,
               CASE WHEN median_reaction_ms = 0 THEN NULL ELSE median_reaction_ms END,
               avg_placement_err_deg, sample_count, worst_angle_label, samples_json, created_at
        FROM lab_crosshair_metrics_legacy;
        DROP TABLE lab_crosshair_metrics_legacy;
        CREATE INDEX IF NOT EXISTS idx_lab_crosshair_clip ON lab_crosshair_metrics(clip_id, created_at DESC);
        COMMIT;
      `);
    }
  } catch {
    /* migration best-effort */
  }

  // One-time idempotent migration (P1-5): demote any legacy lab_sonar kill markers to bookmark
  try {
    raw.exec(`UPDATE markers SET kind = 'bookmark' WHERE source = 'lab_sonar' AND kind = 'kill';`);
  } catch {
    /* ignore */
  }

  initializedDbs.add(raw);
  return raw;
}

/** Deletes all Lab rows owned by a deleted clip so no orphaned lab telemetry lingers. */
export function deleteLabRowsForClip(zeroframeDb: ZeroFrameDB, clipId: string): void {
  const raw = ensureLabSchema(zeroframeDb);
  const tables = [
    'lab_sonar_events',
    'lab_transcripts',
    'lab_crosshair_metrics',
    'lab_coach_annotations',
    'lab_coach_tags',
    'lab_map_points',
    'lab_review_rooms',
  ];
  for (const t of tables) {
    try {
      raw.prepare(`DELETE FROM ${t} WHERE clip_id = ?`).run(clipId);
    } catch {
      /* ignore */
    }
  }
  try {
    raw.prepare(`DELETE FROM lab_transcripts_fts WHERE clip_id = ?`).run(clipId);
  } catch {
    /* ignore */
  }
}
