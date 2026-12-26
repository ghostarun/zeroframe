import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { APP_VERSION } from './version.js';
import { DEFAULT_FOUR_TRACK_AUDIO } from './capture/backend.js';
import { GENERATED_VIDEO_DIRS } from './paths.js';
import {
  clusterOrphanClips,
  isStartBoard,
  lookupCanonicalMapForGame,
  lookupCanonicalOw2Map,
  pickHeroMoment,
  resolveClipStartMs,
} from './services/matchLibrary.js';
import { isTrustedMarker } from './services/markerTrust.js';
import { DEFAULT_HOTKEYS, FORMER_HOTKEYS } from './services/hotkeys.js';
import type {
  AnalysisJobKind,
  AnalysisJobRecord,
  AnalysisJobStatus,
  AudioMixConfig,
  AudioTrackMeta,
  CaptureFeedbackStyle,
  CaptureMode,
  ClipRecord,
  ClipSourceType,
  ExportPreset,
  ExportRecord,
  ExportStatus,
  FavoriteRecord,
  FavoriteTargetType,
  GameId,
  MarkerKind,
  MarkerRecord,
  MarkerReviewState,
  MarkerSource,
  MatchFilterKey,
  MatchLabelSource,
  MatchMarkerCounts,
  MatchRecord,
  MatchSortKey,
  MatchSpanRecord,
  MatchStats,
  MatchStatus,
  MatchSummary,
  ReelDraftItemRecord,
  ReelDraftRecord,
  ReelScope,
  ScanStatus,
  ScannerHighlightMode,
  SessionRecord,
  SessionStatus,
  StorageBackupRecord,
  StreamTarget,
  ZeroFrameSettings,
} from './types.js';

export type WebcamSidecarStatus = 'recording' | 'completed' | 'failed';

export interface WebcamSidecarRecord {
  id: string;
  match_id: string;
  segment_index: number;
  file_path: string;
  started_at: string;
  offset_sec: number;
  duration_sec: number;
  size_bytes: number;
  status: WebcamSidecarStatus;
  created_at: string;
}

export function isLegacyUnreviewedAudioMarker(
  marker: Pick<MarkerRecord, 'source' | 'review_state'>,
): boolean {
  return !isTrustedMarker({ source: marker.source, review_state: marker.review_state });
}

export function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function parseMatchStatsJson(raw: unknown): MatchStats | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as MatchStats;
  } catch {
    return null;
  }
}

export function normalizeClipTags(rawTags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawTags) {
    const cleaned = String(raw ?? '')
      .trim()
      .toLowerCase()
      .replace(/^#+/, '')
      .replace(/\s+/g, '-')
      .slice(0, 32);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= 20) break;
    }
  }
  return out;
}

export function getDefaultSettings(): ZeroFrameSettings {
  const defaultClipsDir =
    process.env.ZEROFRAME_CLIPS_DIR || path.join(os.homedir(), 'Videos', 'ZeroFrame');
  return {
    // A new install records every match by itself; anything else has to be switched on by the player.
    mode: 'full_match',
    recordingFormat: 'mkv',
    replaySeconds: 120,
    maxStorageGb: 30,
    obsWsUrl: process.env.OBS_WS_URL || 'ws://127.0.0.1:4455',
    obsWsPassword: process.env.OBS_WS_PASSWORD || '',
    clipsDir: defaultClipsDir,
    hypeThresholdDb: 12,
    hypeMinMs: 120,
    hypeCooldownSec: 8,
    hypeAftermathSec: 8,
    streamTarget: 'twitch',
    lanSrtHost: '',
    lanSrtPort: 9998,
    lanSrtBitrateKbps: 30000,
    streamKitUrl: process.env.STREAMKIT_URL || 'http://127.0.0.1:4246',
    streamKitSyncEnabled: false,
    gameWatcherEnabled: true,
    autoScanOnExit: true,
    maxFpsSuspendOcrInMatch: false,
    skipMenus: true,
    skipQueue: true,
    skipPractice: true,
    skipDeathmatch: false,
    includePreMatch: true,
    failSafeRecording: true,
    playerName: '',
    recycleBinDays: 30,
    autoTrimMatches: true,
    archiveDir: '',
    archiveQuality: 'sharp',
    autoArchiveDays: 0,
    ...DEFAULT_HOTKEYS,
    scannerHighlightMode: 'all',
    queueAlertsEnabled: false,
    queueAlertLocalChime: true,
    queueAlertAutoFocus: false,
    queueAlertInactivityEnabled: true,
    queueAlertInactivityDefaultSec: 45,
    queueAlertNtfyEnabled: true,
    queueAlertNtfyUrl: '',
    queueAlertNtfyToken: '',
    queueAlertDiscordEnabled: true,
    queueAlertDiscordWebhookUrl: '',
    queueAlertDiscordMention: '',
    queueAlertDiscordMatchSummary: false,
    autoAudioHighlightsEnabled: false,
    autoQuotaDeleteEnabled: false,
    streamExtensionEnabled: false,
    streamLanDeckEnabled: false,
    streamLanDeckPort: 4412,
    autoStartObs: true,
    captureFeedbackChimes: true,
    captureFeedbackToasts: true,
    captureFeedbackStyle: 'voice',
  };
}

/** Shown at an export that waits. */
const WAITS_FOR_GAME = 'Waits until your game is closed';

/** NEVER purge pinned clips, favorited clips (whole clip OR moment favorite), clips referenced in saved reel drafts, or active recording matches! */
const PURGEABLE_SEGMENTS_SQL = `
         FROM clips c
         LEFT JOIN sessions s ON c.session_id = s.id
         LEFT JOIN matches m ON c.match_id = m.id
         WHERE c.source_type = 'segment'
           AND c.pinned = 0
           AND (m.id IS NULL OR m.status != 'recording')
           AND NOT EXISTS (SELECT 1 FROM favorites f WHERE f.clip_id = c.id)
           AND NOT EXISTS (SELECT 1 FROM reel_items ri WHERE ri.clip_id = c.id)
           AND NOT EXISTS (
             SELECT 1 FROM match_spans ms
             JOIN matches m2 ON m2.id = ms.match_id
             WHERE ms.clip_id = c.id AND m2.status = 'recording'
           )`;

export class ZeroFrameDB {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    try {
      this.initSchema();
      this.seedDefaultSettings();
    } catch (err) {
      // A damaged file must not stay locked: it is put aside next.
      this.closed = true;
      this.db.close();
      throw err;
    }
  }

  isOpen(): boolean {
    return !this.closed;
  }

  /** Exposes underlying node:sqlite DatabaseSync for modular Lab extensions (exp/hallucination). */
  getRawDatabase(): DatabaseSync {
    return this.db;
  }

  checkpointWal(): void {
    if (this.closed || this.dbPath === ':memory:') return;
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // Non-fatal if another connection holds a read lock
    }
  }

  close(): void {
    if (this.closed) return;
    this.checkpointWal();
    this.closed = true;
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        game TEXT NOT NULL,
        mode TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        obs_profile TEXT NOT NULL,
        segment_count INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        scan_status TEXT NOT NULL DEFAULT 'idle'
      );

      CREATE TABLE IF NOT EXISTS clips (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        title TEXT NOT NULL,
        game TEXT NOT NULL,
        source_type TEXT NOT NULL,
        file_path TEXT NOT NULL,
        duration_sec REAL NOT NULL DEFAULT 0,
        width INTEGER NOT NULL DEFAULT 1920,
        height INTEGER NOT NULL DEFAULT 1080,
        fps REAL NOT NULL DEFAULT 60,
        codec TEXT NOT NULL DEFAULT 'hevc',
        audio_tracks_json TEXT NOT NULL DEFAULT '[]',
        size_bytes INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        reviewed INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS markers (
        id TEXT PRIMARY KEY,
        clip_id TEXT,
        session_id TEXT,
        timestamp_sec REAL NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        confidence REAL NOT NULL DEFAULT 1.0,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (clip_id) REFERENCES clips(id) ON DELETE CASCADE,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS exports (
        id TEXT PRIMARY KEY,
        clip_id TEXT,
        preset TEXT NOT NULL,
        output_path TEXT NOT NULL,
        status TEXT NOT NULL,
        target_mb REAL,
        actual_mb REAL,
        video_kbps INTEGER,
        resolution TEXT,
        fps REAL,
        audio_mix_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        error TEXT,
        FOREIGN KEY (clip_id) REFERENCES clips(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fps_sessions (
        id TEXT PRIMARY KEY,
        game TEXT NOT NULL,
        source TEXT NOT NULL,
        rec_on_avg_fps REAL NOT NULL,
        rec_off_avg_fps REAL,
        low_1pct_fps REAL NOT NULL,
        delta_pct REAL,
        obs_render_lag_pct REAL NOT NULL DEFAULT 0,
        sample_count INTEGER NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS matches (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        game TEXT NOT NULL,
        map_name TEXT,
        game_mode TEXT,
        queue_type TEXT,
        result TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_sec REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'completed',
        label_source TEXT NOT NULL DEFAULT 'inferred',
        notes TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS analysis_jobs (
        id TEXT PRIMARY KEY,
        match_id TEXT,
        clip_id TEXT,
        game TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        checkpoint_sec REAL NOT NULL DEFAULT 0,
        markers_added INTEGER NOT NULL DEFAULT 0,
        detector_version TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
        FOREIGN KEY (clip_id) REFERENCES clips(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_clips_session ON clips(session_id);
      CREATE INDEX IF NOT EXISTS idx_clips_created ON clips(created_at);
      CREATE INDEX IF NOT EXISTS idx_markers_clip ON markers(clip_id, timestamp_sec);
      CREATE INDEX IF NOT EXISTS idx_exports_clip ON exports(clip_id);
      CREATE INDEX IF NOT EXISTS idx_matches_started ON matches(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_analysis_jobs_status ON analysis_jobs(status, created_at DESC);
    `);

    // Backwards-compatible idempotent column migrations for existing SQLite databases
    const clipCols = this.db.prepare('PRAGMA table_info(clips)').all() as Array<{ name?: string }>;
    if (!clipCols.some((c) => c.name === 'tags_json')) {
      this.db.exec(`ALTER TABLE clips ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';`);
    }
    if (!clipCols.some((c) => c.name === 'match_id')) {
      this.db.exec(`ALTER TABLE clips ADD COLUMN match_id TEXT REFERENCES matches(id) ON DELETE SET NULL;`);
    }
    if (!clipCols.some((c) => c.name === 'match_offset_sec')) {
      this.db.exec(`ALTER TABLE clips ADD COLUMN match_offset_sec REAL NOT NULL DEFAULT 0;`);
    }
    if (!clipCols.some((c) => c.name === 'tracks_probed')) {
      this.db.exec(`ALTER TABLE clips ADD COLUMN tracks_probed INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!clipCols.some((c) => c.name === 'media_revision')) {
      this.db.exec(`ALTER TABLE clips ADD COLUMN media_revision INTEGER NOT NULL DEFAULT 1;`);
    }
    if (!clipCols.some((c) => c.name === 'media_state')) {
      this.db.exec(`ALTER TABLE clips ADD COLUMN media_state TEXT NOT NULL DEFAULT 'available';`);
    }
    if (!clipCols.some((c) => c.name === 'started_at')) {
      this.db.exec(`ALTER TABLE clips ADD COLUMN started_at TEXT;`);
    }
    if (!clipCols.some((c) => c.name === 'viewed_at')) {
      this.db.exec(`ALTER TABLE clips ADD COLUMN viewed_at TEXT;`);
    }
    // v10: what the player wrote about a file of its own (F8 replay, imported clip), and the part of it they chose.
    if (!clipCols.some((c) => c.name === 'shelf_note')) this.db.exec('ALTER TABLE clips ADD COLUMN shelf_note TEXT;');
    if (!clipCols.some((c) => c.name === 'shelf_in_ms')) this.db.exec('ALTER TABLE clips ADD COLUMN shelf_in_ms INTEGER;');
    if (!clipCols.some((c) => c.name === 'shelf_out_ms')) this.db.exec('ALTER TABLE clips ADD COLUMN shelf_out_ms INTEGER;');

    const markerCols = this.db.prepare('PRAGMA table_info(markers)').all() as Array<{ name?: string }>;
    if (!markerCols.some((c) => c.name === 'match_id')) {
      this.db.exec(`ALTER TABLE markers ADD COLUMN match_id TEXT REFERENCES matches(id) ON DELETE SET NULL;`);
    }
    if (!markerCols.some((c) => c.name === 'occurred_at')) {
      this.db.exec(`ALTER TABLE markers ADD COLUMN occurred_at TEXT;`);
    }
    if (!markerCols.some((c) => c.name === 'dismissed')) {
      this.db.exec(`ALTER TABLE markers ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!markerCols.some((c) => c.name === 'end_sec')) {
      this.db.exec(`ALTER TABLE markers ADD COLUMN end_sec REAL;`);
    }
    if (!markerCols.some((c) => c.name === 'dedupe_key')) {
      this.db.exec(`ALTER TABLE markers ADD COLUMN dedupe_key TEXT;`);
    }
    if (!markerCols.some((c) => c.name === 'detector_version')) {
      this.db.exec(`ALTER TABLE markers ADD COLUMN detector_version TEXT;`);
    }
    if (!markerCols.some((c) => c.name === 'review_state')) {
      this.db.exec(`ALTER TABLE markers ADD COLUMN review_state TEXT NOT NULL DEFAULT 'suggested';`);
    }
    if (!markerCols.some((c) => c.name === 'metadata_json')) {
      this.db.exec(`ALTER TABLE markers ADD COLUMN metadata_json TEXT;`);
    }

    // What an export needs to run later. Only set while it waits for a game to close.
    const exportCols = this.db.prepare('PRAGMA table_info(exports)').all() as Array<{ name?: string }>;
    if (!exportCols.some((c) => c.name === 'job_json')) {
      this.db.exec(`ALTER TABLE exports ADD COLUMN job_json TEXT;`);
    }
    // v10: the part of the recording it was made from, so a kept clip can list its own exports.
    if (!exportCols.some((c) => c.name === 'start_sec')) this.db.exec('ALTER TABLE exports ADD COLUMN start_sec REAL;');
    if (!exportCols.some((c) => c.name === 'end_sec')) this.db.exec('ALTER TABLE exports ADD COLUMN end_sec REAL;');

    const matchCols = this.db.prepare('PRAGMA table_info(matches)').all() as Array<{ name?: string }>;
    if (!matchCols.some((c) => c.name === 'analysis_version')) {
      this.db.exec(`ALTER TABLE matches ADD COLUMN analysis_version TEXT;`);
    }
    if (!matchCols.some((c) => c.name === 'label_confidence')) {
      this.db.exec(`ALTER TABLE matches ADD COLUMN label_confidence REAL;`);
    }
    if (!matchCols.some((c) => c.name === 'hero_or_agent')) {
      this.db.exec(`ALTER TABLE matches ADD COLUMN hero_or_agent TEXT;`);
    }
    if (!matchCols.some((c) => c.name === 'score_summary')) {
      this.db.exec(`ALTER TABLE matches ADD COLUMN score_summary TEXT;`);
    }
    if (!matchCols.some((c) => c.name === 'score_source')) {
      this.db.exec(`ALTER TABLE matches ADD COLUMN score_source TEXT;`);
    }
    if (!matchCols.some((c) => c.name === 'gameplay_duration_sec')) {
      this.db.exec(`ALTER TABLE matches ADD COLUMN gameplay_duration_sec REAL;`);
    }
    if (!matchCols.some((c) => c.name === 'match_stats_json')) {
      this.db.exec(`ALTER TABLE matches ADD COLUMN match_stats_json TEXT;`);
    }
    if (!matchCols.some((c) => c.name === 'stats_version')) {
      this.db.exec(`ALTER TABLE matches ADD COLUMN stats_version TEXT;`);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS favorites (
        id TEXT PRIMARY KEY,
        clip_id TEXT NOT NULL,
        target_type TEXT NOT NULL,
        start_ms INTEGER,
        end_ms INTEGER,
        label TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (clip_id) REFERENCES clips(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS match_spans (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        clip_id TEXT NOT NULL,
        source_in_ms INTEGER NOT NULL DEFAULT 0,
        source_out_ms INTEGER NOT NULL DEFAULT 0,
        match_offset_ms INTEGER NOT NULL DEFAULT 0,
        ordinal INTEGER NOT NULL DEFAULT 0,
        origin TEXT NOT NULL DEFAULT 'backfill',
        confidence REAL NOT NULL DEFAULT 1.0,
        locked INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
        FOREIGN KEY (clip_id) REFERENCES clips(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS reel_drafts (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        mix_json TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reel_items (
        id TEXT PRIMARY KEY,
        draft_id TEXT NOT NULL,
        clip_id TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        ordinal INTEGER NOT NULL DEFAULT 0,
        favorite_id TEXT,
        event_id TEXT,
        label TEXT NOT NULL DEFAULT '',
        source_kind TEXT NOT NULL DEFAULT 'custom',
        FOREIGN KEY (draft_id) REFERENCES reel_drafts(id) ON DELETE CASCADE,
        FOREIGN KEY (clip_id) REFERENCES clips(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS backup_manifest (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL DEFAULT 7,
        app_version TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL,
        verified_at TEXT,
        counts_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS webcam_sidecars (
        id TEXT PRIMARY KEY,
        match_id TEXT NOT NULL,
        segment_index INTEGER NOT NULL DEFAULT 0,
        file_path TEXT NOT NULL,
        started_at TEXT NOT NULL,
        offset_sec REAL NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'recording',
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_clips_match ON clips(match_id, match_offset_sec);
      CREATE INDEX IF NOT EXISTS idx_markers_match ON markers(match_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_markers_dedupe ON markers(clip_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_favorites_clip_unique ON favorites(clip_id) WHERE target_type = 'clip';
      CREATE UNIQUE INDEX IF NOT EXISTS idx_favorites_moment_unique ON favorites(clip_id, start_ms, end_ms) WHERE target_type = 'moment';
      CREATE INDEX IF NOT EXISTS idx_favorites_clip ON favorites(clip_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_match_spans_match ON match_spans(match_id, ordinal);
      CREATE INDEX IF NOT EXISTS idx_match_spans_clip ON match_spans(clip_id);
      CREATE INDEX IF NOT EXISTS idx_reel_items_draft ON reel_items(draft_id, ordinal);
      CREATE INDEX IF NOT EXISTS idx_webcam_sidecars_match ON webcam_sidecars(match_id);
    `);

    this.initShelfSchema();

    // Core Gate v7.5.0: Normalize mixed forward/backslash paths (OBS emits C:/... while scan-folder emits C:\...),
    // deduplicate any legacy duplicate clips sharing the same file_path BEFORE enforcing UNIQUE index,
    // and repair bogus match_offset_sec values left behind by placeholder 300s durations.
    this.deduplicateClipsByFilePath();
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_clips_file_path_unique
      ON clips(file_path COLLATE NOCASE)
      WHERE TRIM(file_path) != '';
    `);
    this.recomputeMatchOffsets();
    this.repairOldLibraryOnce();
    this.removeStartBoardsOnce();
    if (!this.getAppState('watch_tracking_since')) this.setAppState('watch_tracking_since', new Date().toISOString());
  }

  /**
   * v10 clips shelf. A kept clip is a row in `favorites`, so stars of older versions are kept clips too, and everything
   * that already follows or protects a star (joining, trimming, the deleted folder, cleanup) covers kept clips.
   */
  private initShelfSchema(): void {
    const cols = this.db.prepare('PRAGMA table_info(favorites)').all() as Array<{ name?: string }>;
    for (const [name, type] of [
      ['note', 'TEXT'],
      ['tags_json', 'TEXT'],
      ['pinned', 'INTEGER NOT NULL DEFAULT 0'],
      // What ZeroFrame called it. A label that differs from this was typed by the player.
      ['auto_label', 'TEXT'],
      // The marks it was made from: [{ id, at }], `at` is the real time in ms. See shelf.ts.
      ['marks_json', 'TEXT'],
    ]) {
      if (!cols.some((c) => c.name === name)) this.db.exec(`ALTER TABLE favorites ADD COLUMN ${name} ${type};`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shelf_dropped (
        id TEXT PRIMARY KEY,
        clip_id TEXT NOT NULL,
        death INTEGER NOT NULL DEFAULT 0,
        marks_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (clip_id) REFERENCES clips(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_shelf_dropped_clip ON shelf_dropped(clip_id);
      CREATE TABLE IF NOT EXISTS shelf_undo (
        id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    // Notes written at a moment of a video (drawing tool) get a kept clip around them, once. Only the time is stored:
    // the text is read from the note itself.
    if (this.getAppState('shelf_notes_adopted')) return;
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lab_coach_tags'").get()) {
      const notes = this.db
        .prepare(
          `SELECT t.clip_id, t.timestamp_sec AS at, c.duration_sec AS dur FROM lab_coach_tags t JOIN clips c ON c.id = t.clip_id
           WHERE NOT EXISTS (SELECT 1 FROM favorites f WHERE f.clip_id = t.clip_id AND f.target_type = 'moment'
             AND t.timestamp_sec * 1000 BETWEEN f.start_ms AND f.end_ms)
           ORDER BY t.clip_id, t.timestamp_sec`,
        )
        .all() as Array<{ clip_id: string; at: number; dur: number }>;
      let last = null as { clipId: string; end: number } | null;
      for (const n of notes) {
        if (last?.clipId === n.clip_id && n.at <= last.end) continue;
        const end = Math.min(n.dur > 0 ? n.dur : n.at + 6, n.at + 6);
        if (n.at > end) continue; // the note lies behind the end of the video
        this.createFavorite({
          clip_id: n.clip_id,
          target_type: 'moment',
          start_ms: Math.max(0, n.at - 8) * 1000,
          end_ms: end * 1000,
          label: 'Note',
        });
        last = { clipId: n.clip_id, end };
      }
    }
    this.setAppState('shelf_notes_adopted', true);
  }

  /** Whether "not watched" can be said about a recording of this time: older ones may have been watched before 9.0.0. */
  isWatchTracked(recordedAt: string): boolean {
    return Date.parse(recordedAt) >= Date.parse(this.getAppState<string>('watch_tracking_since') ?? '');
  }

  /**
   * Versions before 9.0.0 took the time a file was finished for its start, and the folder scan imported finished
   * reels as matches. Repaired once, and only where nothing the player did can be lost.
   */
  private repairOldLibraryOnce(): void {
    if (this.getAppState('old_library_repaired')) return;
    this.db.exec('BEGIN');
    try {
      const rows = this.db.prepare('SELECT * FROM clips WHERE started_at IS NULL').all() as Array<Record<string, unknown>>;
      const matchIds = new Set<string>();
      for (const row of rows) {
        const clip = this.mapClip(row);
        const folders = path.normalize(clip.file_path).toLowerCase().split(path.sep).slice(0, -1);
        if (GENERATED_VIDEO_DIRS.some((d) => folders.includes(d))) {
          const kept = this.db
            .prepare(
              `SELECT 1 FROM clips c WHERE c.id = ? AND (c.pinned = 1
                 OR EXISTS (SELECT 1 FROM favorites f WHERE f.clip_id = c.id)
                 OR EXISTS (SELECT 1 FROM reel_items r WHERE r.clip_id = c.id)
                 OR EXISTS (SELECT 1 FROM markers m WHERE m.clip_id = c.id AND (m.source = 'manual' OR m.review_state = 'accepted')))`,
            )
            .get(clip.id);
          if (!kept) this.deleteClip(clip.id); // the entry only; the finished reel stays on disk
          continue;
        }
        if (clip.match_id) matchIds.add(clip.match_id);
        // A mark set with the shortcut fell out of its clip and was pushed to the edge. Its real time is known.
        if (clip.duration_sec < 1 || /_(?:full|trimmed)(?:_v\d+)?$/i.test(path.parse(clip.file_path).name)) continue;
        const startMs = resolveClipStartMs(clip);
        const marks = this.db
          .prepare(
            `SELECT id, occurred_at FROM markers
             WHERE clip_id = ? AND source = 'manual' AND occurred_at IS NOT NULL AND (timestamp_sec <= 1 OR timestamp_sec >= ?)`,
          )
          .all(clip.id, clip.duration_sec - 1) as Array<{ id: string; occurred_at: string }>;
        for (const m of marks) {
          const sec = (Date.parse(m.occurred_at) - startMs) / 1000;
          if (!(sec > 1 && sec < clip.duration_sec - 1)) continue;
          this.db.prepare('UPDATE markers SET timestamp_sec = ? WHERE id = ?').run(Number(sec.toFixed(2)), m.id);
        }
      }
      for (const id of matchIds) {
        // Two matches in one recording: the times of the file are not the times of either match.
        const shared = this.db
          .prepare(
            `SELECT 1 FROM match_spans WHERE match_id != ?1 AND clip_id IN
               (SELECT id FROM clips WHERE match_id = ?1 UNION SELECT clip_id FROM match_spans WHERE match_id = ?1) LIMIT 1`,
          )
          .get(id);
        if (!shared && this.getMatch(id)?.status === 'completed') this.refreshMatchAggregates(id);
      }
      this.setAppState('old_library_repaired', true);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      console.warn(`[ZeroFrame][Library] Old entries were not repaired: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** A scoreboard from the first seconds was stored as the result of some matches. Those matches are read again. */
  private removeStartBoardsOnce(): void {
    if (this.getAppState('start_boards_removed')) return;
    const rows = this.db.prepare('SELECT id, match_stats_json FROM matches WHERE match_stats_json IS NOT NULL').all();
    for (const row of rows) {
      const stats = parseMatchStatsJson(row.match_stats_json);
      if (!stats?.playerStats) continue;
      const at = stats.playerStatsAtSec ?? null;
      const since = (from: number | null | undefined, to: number | null | undefined) =>
        from == null || to == null ? null : to - from;
      if (!isStartBoard(stats.playerStats, since(stats.trueMatchStartSec, at), since(at, stats.trueMatchEndSec))) continue;
      const cleaned = { ...stats, playerStats: null, playerStatsAtSec: null, boardDeaths: undefined };
      this.db
        .prepare('UPDATE matches SET match_stats_json = ?, stats_version = NULL WHERE id = ?')
        .run(JSON.stringify(cleaned), String(row.id));
    }
    this.setAppState('start_boards_removed', true);
  }

  /**
   * Merges any legacy duplicate `clips` rows referencing the same physical file_path (case-insensitive),
   * keeping the highest-value canonical row (favorited/pinned/labeled/session-linked) and cleaning up
   * orphaned empty match shells. Safe & idempotent on every startup.
   */
  deduplicateClipsByFilePath(): { duplicatesMerged: number; emptyMatchesRemoved: number } {
    // Normalize path separators (e.g. OBS C:/Users/... vs Node C:\Users\...) before grouping so cross-slash duplicates merge cleanly!
    const allRows = this.db
      .prepare("SELECT id, file_path FROM clips WHERE TRIM(file_path) != ''")
      .all() as Array<{ id: string; file_path: string }>;
    const byCanon = new Map<string, string[]>();
    for (const r of allRows) {
      const canon = path.normalize(r.file_path.trim()).toLowerCase();
      const arr = byCanon.get(canon) ?? [];
      arr.push(r.id);
      byCanon.set(canon, arr);
    }

    let duplicatesMerged = 0;
    const touchedMatchIds = new Set<string>();

    for (const [, ids] of byCanon.entries()) {
      if (ids.length < 2) continue;
      const placeholders = ids.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT c.*,
                  (SELECT COUNT(*) FROM favorites f WHERE f.clip_id = c.id) AS fav_cnt,
                  (SELECT m.map_name FROM matches m WHERE m.id = c.match_id) AS match_map,
                  (SELECT m.result FROM matches m WHERE m.id = c.match_id) AS match_res
           FROM clips c
           WHERE c.id IN (${placeholders})
           ORDER BY c.created_at ASC, c.id ASC`,
        )
        .all(...ids) as Array<Record<string, unknown>>;
      if (rows.length < 2) continue;

      const scoreRow = (r: Record<string, unknown>): number => {
        let s = 0;
        if (Number(r.fav_cnt ?? 0) > 0) s += 100;
        if (Number(r.pinned ?? 0) > 0) s += 50;
        if (r.match_map && String(r.match_map).trim()) s += 30;
        if (r.match_res && String(r.match_res).trim()) s += 25;
        const g = String(r.game ?? '');
        // Prefer specific non-generic game attribution (e.g., the_finals over accidental overwatch2/aaa_generic fallback)
        if (g === 'the_finals' || g === 'valorant') s += 20;
        else if (g === 'overwatch2') s += 10;
        if (r.session_id) s += 12;
        if (r.match_id) s += 8;
        if (Number(r.tracks_probed ?? 0) > 0) s += 5;
        return s;
      };

      rows.sort((a, b) => scoreRow(b) - scoreRow(a));
      const winner = rows[0]!;
      const winnerId = String(winner.id);
      const winnerMatchId = winner.match_id ? String(winner.match_id) : null;
      if (winnerMatchId) touchedMatchIds.add(winnerMatchId);

      for (const loser of rows.slice(1)) {
        const loserId = String(loser.id);
        const loserMatchId = loser.match_id ? String(loser.match_id) : null;
        if (loserMatchId) touchedMatchIds.add(loserMatchId);

        // Re-parent non-conflicting markers & favorites to winner before deleting duplicate clip
        try {
          this.db
            .prepare(
              `UPDATE OR IGNORE markers
               SET clip_id = ?, match_id = COALESCE(?, match_id)
               WHERE clip_id = ?`,
            )
            .run(winnerId, winnerMatchId, loserId);
        } catch {
          // ignore duplicate dedupe_key markers
        }
        try {
          this.db
            .prepare('UPDATE OR IGNORE favorites SET clip_id = ? WHERE clip_id = ?')
            .run(winnerId, loserId);
          this.db.prepare('UPDATE shelf_dropped SET clip_id = ? WHERE clip_id = ?').run(winnerId, loserId);
        } catch {
          // ignore duplicate favorite
        }
        this.db.prepare('DELETE FROM match_spans WHERE clip_id = ?').run(loserId);
        this.db.prepare('DELETE FROM clips WHERE id = ?').run(loserId);
        duplicatesMerged += 1;
      }
    }

    let emptyMatchesRemoved = 0;
    for (const mid of touchedMatchIds) {
      const remaining = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM clips WHERE match_id = ?')
        .get(mid) as { cnt?: number };
      if (!remaining?.cnt) {
        const m = this.getMatch(mid);
        if (m && m.status !== 'recording' && m.status !== 'finalizing') {
          this.db.prepare('DELETE FROM analysis_jobs WHERE match_id = ?').run(mid);
          this.db.prepare('DELETE FROM match_spans WHERE match_id = ?').run(mid);
          this.db.prepare('DELETE FROM matches WHERE id = ?').run(mid);
          emptyMatchesRemoved += 1;
        }
      } else {
        this.refreshMatchAggregates(mid);
      }
    }

    // After merging duplicates, canonicalize separators on all remaining rows so SQLite UNIQUE index enforces path uniqueness reliably
    const normStmt = this.db.prepare('UPDATE clips SET file_path = ? WHERE id = ?');
    const postRows = this.db
      .prepare("SELECT id, file_path FROM clips WHERE TRIM(file_path) != ''")
      .all() as Array<{ id: string; file_path: string }>;
    for (const r of postRows) {
      const normalized = path.normalize(r.file_path.trim());
      if (normalized !== r.file_path) {
        try {
          normStmt.run(normalized, r.id);
        } catch {
          // ignore if constrained
        }
      }
    }

    return { duplicatesMerged, emptyMatchesRemoved };
  }

  /**
   * Recomputes deterministic `match_offset_sec` for clips in a match (or all matches when matchId omitted).
   * Single-clip matches always have offset 0; multi-segment matches use cumulative duration order.
   */
  recomputeMatchOffsets(matchId?: string): number {
    const matchIds: string[] = matchId
      ? [matchId]
      : (
          this.db
            .prepare('SELECT DISTINCT match_id FROM clips WHERE match_id IS NOT NULL')
            .all() as Array<{ match_id: string }>
        ).map((r) => r.match_id);

    let repaired = 0;
    const updStmt = this.db.prepare('UPDATE clips SET match_offset_sec = ? WHERE id = ?');
    for (const mid of matchIds) {
      const clips = this.db
        .prepare(
          // F8 replays are copies of moments inside the match: they add no time to it.
          `SELECT id, duration_sec, match_offset_sec, created_at FROM clips
           WHERE match_id = ? AND (source_type = 'segment' OR NOT EXISTS
             (SELECT 1 FROM clips s WHERE s.match_id = clips.match_id AND s.source_type = 'segment'))
           ORDER BY COALESCE(started_at, created_at) ASC, id ASC`,
        )
        .all(mid) as Array<{ id: string; duration_sec: number; match_offset_sec: number; created_at: string }>;
      if (clips.length === 0) continue;

      let cursorSec = 0;
      for (const c of clips) {
        const expected = clips.length === 1 ? 0 : Number(cursorSec.toFixed(2));
        const current = Number(c.match_offset_sec ?? 0);
        if (Math.abs(current - expected) > 0.25) {
          updStmt.run(expected, c.id);
          repaired += 1;
        }
        cursorSec += Math.max(0, Number(c.duration_sec ?? 0));
      }
    }
    return repaired;
  }

  repairLibrary(): {
    duplicatesMerged: number;
    emptyMatchesRemoved: number;
    offsetsRepaired: number;
    matchesAggregated: number;
  } {
    const { duplicatesMerged, emptyMatchesRemoved } = this.deduplicateClipsByFilePath();
    const offsetsRepaired = this.recomputeMatchOffsets();
    const matchRows = this.db.prepare('SELECT id FROM matches').all() as Array<{ id: string }>;
    for (const row of matchRows) {
      this.refreshMatchAggregates(row.id);
    }
    return {
      duplicatesMerged,
      emptyMatchesRemoved,
      offsetsRepaired,
      matchesAggregated: matchRows.length,
    };
  }

  getClipByFilePath(filePath: string): ClipRecord | null {
    const trimmed = filePath.trim();
    if (!trimmed) return null;
    const normalized = path.normalize(trimmed);
    const fwd = normalized.replace(/\\/g, '/');
    const row = this.db
      .prepare(
        `SELECT * FROM clips
         WHERE LOWER(REPLACE(TRIM(file_path), '\\', '/')) = LOWER(?)
         LIMIT 1`,
      )
      .get(fwd) as Record<string, unknown> | undefined;
    return row ? this.mapClip(row) : null;
  }

  /** v9.0.0: small persistent facts that are not user settings (e.g. the recording in progress). */
  getAppState<T = unknown>(key: string): T | null {
    const row = this.db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as
      | { value?: string }
      | undefined;
    if (!row?.value) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  setAppState(key: string, value: unknown): void {
    if (value === null || value === undefined) {
      this.db.prepare('DELETE FROM app_state WHERE key = ?').run(key);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  /**
   * v9.0.0: closes matches and sessions a crash or power cut left "recording" / "active" for ever.
   * Matches without any footage are removed; the others are returned so they can still be analysed.
   */
  closeInterruptedCaptures(keep?: { matchIds?: ReadonlyArray<string | null>; sessionId?: string | null }): {
    matchIds: string[];
    removedEmptyMatches: number;
    sessionsClosed: number;
  } {
    const matchIds: string[] = [];
    let removedEmptyMatches = 0;
    const stale = this.db
      .prepare("SELECT id FROM matches WHERE status IN ('recording', 'finalizing')")
      .all() as Array<{ id: string }>;
    for (const { id } of stale) {
      if (keep?.matchIds?.includes(id)) continue;
      this.updateMatch(id, { status: 'completed' });
      this.refreshMatchAggregates(id); // removes the row when nothing was recorded for it
      if (this.getMatch(id)) matchIds.push(id);
      else removedEmptyMatches += 1;
    }
    const closed = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'completed',
             ended_at = COALESCE(ended_at, (SELECT MAX(c.created_at) FROM clips c WHERE c.session_id = sessions.id), started_at)
         WHERE status = 'active' AND id != ?`,
      )
      .run(keep?.sessionId ?? '');
    return { matchIds, removedEmptyMatches, sessionsClosed: Number(closed.changes ?? 0) };
  }

  /**
   * v9.0.0: the match a recorded file belongs to, by time: the one whose span overlaps [startMs, endMs] most.
   * Null when no match of the last day covers at least half of the file (or half of the match).
   */
  findMatchForInterval(startMs: number, endMs: number, game?: GameId | null): MatchRecord | null {
    const rows = this.db
      .prepare('SELECT * FROM matches WHERE started_at >= ? ORDER BY started_at DESC LIMIT 60')
      .all(new Date(startMs - 24 * 3600_000).toISOString()) as Array<Record<string, unknown>>;
    let best: MatchRecord | null = null;
    let bestMs = 0;
    for (const row of rows) {
      const match = this.mapMatch(row);
      if (game && game !== 'aaa_generic' && match.game !== game) continue;
      const from = Date.parse(match.started_at);
      if (!Number.isFinite(from)) continue;
      const to = match.status === 'recording' || !match.ended_at ? Date.now() : Date.parse(match.ended_at);
      const overlap = Math.min(endMs, to) - Math.max(startMs, from);
      const needed = Math.max(500, Math.min(endMs - startMs, to - from) / 2);
      if (overlap >= needed && overlap > bestMs) {
        best = match;
        bestMs = overlap;
      }
    }
    return best;
  }

  private seedDefaultSettings(): void {
    // A library that was used before keeps the shortcuts its player knows.
    const usedBefore = ['settings', 'matches', 'clips'].some((t) => this.db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
    const defaults = { ...getDefaultSettings(), ...(usedBefore ? FORMER_HOTKEYS : {}) };
    const stmt = this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [key, val] of Object.entries(defaults)) {
      // Leave captureFeedbackStyle unset in DB until explicitly chosen so existing
      // captureFeedbackChimes=false installs naturally resolve to 'off'.
      if (key === 'captureFeedbackStyle') continue;
      stmt.run(key, String(val));
    }
  }

  // ---- Settings ----

  getSettings(): ZeroFrameSettings {
    const defaults = getDefaultSettings();
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as Array<{
      key: string;
      value: string;
    }>;
    const map = new Map<string, string>(rows.map((r) => [r.key, r.value]));

    const num = (key: keyof ZeroFrameSettings, fallback: number): number => {
      const raw = map.get(key);
      if (raw === undefined) return fallback;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : fallback;
    };

    const str = (key: keyof ZeroFrameSettings, fallback: string): string =>
      map.get(key) ?? fallback;

    const bool = (key: keyof ZeroFrameSettings, fallback: boolean): boolean => {
      const raw = map.get(key);
      if (raw === undefined) return fallback;
      const lowered = raw.trim().toLowerCase();
      if (lowered === 'true' || lowered === '1') return true;
      if (lowered === 'false' || lowered === '0') return false;
      return fallback;
    };

    return {
      mode: (str('mode', defaults.mode) as CaptureMode) || 'competitive_replay',
      recordingFormat: str('recordingFormat', defaults.recordingFormat ?? 'mkv') === 'mp4' ? 'mp4' : 'mkv',
      replaySeconds: num('replaySeconds', defaults.replaySeconds),
      maxStorageGb: num('maxStorageGb', defaults.maxStorageGb),
      obsWsUrl: str('obsWsUrl', defaults.obsWsUrl),
      obsWsPassword: str('obsWsPassword', defaults.obsWsPassword),
      clipsDir: str('clipsDir', defaults.clipsDir),
      hypeThresholdDb: num('hypeThresholdDb', defaults.hypeThresholdDb),
      hypeMinMs: num('hypeMinMs', defaults.hypeMinMs),
      hypeCooldownSec: num('hypeCooldownSec', defaults.hypeCooldownSec),
      hypeAftermathSec: num('hypeAftermathSec', defaults.hypeAftermathSec),
      streamTarget: (str('streamTarget', defaults.streamTarget) as StreamTarget) || 'twitch',
      lanSrtHost: str('lanSrtHost', defaults.lanSrtHost),
      lanSrtPort: num('lanSrtPort', defaults.lanSrtPort),
      lanSrtBitrateKbps: num('lanSrtBitrateKbps', defaults.lanSrtBitrateKbps),
      streamKitUrl: str('streamKitUrl', defaults.streamKitUrl),
      streamKitSyncEnabled: bool('streamKitSyncEnabled', defaults.streamKitSyncEnabled),
      gameWatcherEnabled: bool('gameWatcherEnabled', defaults.gameWatcherEnabled ?? true),
      autoScanOnExit: bool('autoScanOnExit', defaults.autoScanOnExit ?? true),
      maxFpsSuspendOcrInMatch: bool('maxFpsSuspendOcrInMatch', defaults.maxFpsSuspendOcrInMatch ?? false),
      skipMenus: bool('skipMenus', defaults.skipMenus ?? true),
      skipQueue: bool('skipQueue', defaults.skipQueue ?? true),
      skipPractice: bool('skipPractice', defaults.skipPractice ?? true),
      skipDeathmatch: bool('skipDeathmatch', defaults.skipDeathmatch ?? false),
      includePreMatch: bool('includePreMatch', defaults.includePreMatch ?? true),
      failSafeRecording: bool('failSafeRecording', defaults.failSafeRecording ?? true),
      playerName: str('playerName', defaults.playerName ?? ''),
      recycleBinDays: num('recycleBinDays', defaults.recycleBinDays ?? 30),
      autoTrimMatches: bool('autoTrimMatches', defaults.autoTrimMatches ?? true),
      archiveDir: str('archiveDir', defaults.archiveDir ?? ''),
      archiveQuality: str('archiveQuality', defaults.archiveQuality ?? 'sharp') === 'small' ? 'small' : 'sharp',
      autoArchiveDays: num('autoArchiveDays', defaults.autoArchiveDays ?? 0),
      hotkeyClip: str('hotkeyClip', DEFAULT_HOTKEYS.hotkeyClip),
      hotkeyRecord: str('hotkeyRecord', DEFAULT_HOTKEYS.hotkeyRecord),
      hotkeyBookmark: str('hotkeyBookmark', DEFAULT_HOTKEYS.hotkeyBookmark),
      hotkeyCycleMode: str('hotkeyCycleMode', DEFAULT_HOTKEYS.hotkeyCycleMode),
      scannerHighlightMode:
        (str('scannerHighlightMode', defaults.scannerHighlightMode ?? 'all') as ScannerHighlightMode) ||
        'all',
      queueAlertsEnabled: bool('queueAlertsEnabled', defaults.queueAlertsEnabled ?? false),
      queueAlertLocalChime: bool('queueAlertLocalChime', defaults.queueAlertLocalChime ?? true),
      queueAlertAutoFocus: bool('queueAlertAutoFocus', defaults.queueAlertAutoFocus ?? false),
      queueAlertInactivityEnabled: bool(
        'queueAlertInactivityEnabled',
        defaults.queueAlertInactivityEnabled ?? true,
      ),
      queueAlertInactivityDefaultSec: num(
        'queueAlertInactivityDefaultSec',
        defaults.queueAlertInactivityDefaultSec ?? 45,
      ),
      queueAlertNtfyEnabled: bool('queueAlertNtfyEnabled', defaults.queueAlertNtfyEnabled ?? true),
      queueAlertNtfyUrl: str('queueAlertNtfyUrl', defaults.queueAlertNtfyUrl ?? ''),
      queueAlertNtfyToken: str('queueAlertNtfyToken', defaults.queueAlertNtfyToken ?? ''),
      queueAlertDiscordEnabled: bool(
        'queueAlertDiscordEnabled',
        defaults.queueAlertDiscordEnabled ?? true,
      ),
      queueAlertDiscordWebhookUrl: str(
        'queueAlertDiscordWebhookUrl',
        defaults.queueAlertDiscordWebhookUrl ?? '',
      ),
      queueAlertDiscordMention: str(
        'queueAlertDiscordMention',
        defaults.queueAlertDiscordMention ?? '',
      ),
      queueAlertDiscordMatchSummary: bool(
        'queueAlertDiscordMatchSummary',
        defaults.queueAlertDiscordMatchSummary ?? false,
      ),
      autoAudioHighlightsEnabled: bool(
        'autoAudioHighlightsEnabled',
        defaults.autoAudioHighlightsEnabled ?? false,
      ),
      autoQuotaDeleteEnabled: bool(
        'autoQuotaDeleteEnabled',
        defaults.autoQuotaDeleteEnabled ?? false,
      ),
      streamExtensionEnabled: bool(
        'streamExtensionEnabled',
        defaults.streamExtensionEnabled ?? false,
      ),
      streamLanDeckEnabled: bool(
        'streamLanDeckEnabled',
        defaults.streamLanDeckEnabled ?? false,
      ),
      streamLanDeckPort: num(
        'streamLanDeckPort',
        defaults.streamLanDeckPort ?? 4412,
      ),
      autoStartObs: bool(
        'autoStartObs',
        defaults.autoStartObs ?? false,
      ),
      captureFeedbackChimes: bool(
        'captureFeedbackChimes',
        defaults.captureFeedbackChimes ?? true,
      ),
      captureFeedbackToasts: bool(
        'captureFeedbackToasts',
        defaults.captureFeedbackToasts ?? true,
      ),
      captureFeedbackStyle: (() => {
        const raw = map.get('captureFeedbackStyle')?.trim().toLowerCase();
        if (raw === 'voice' || raw === 'chimes' || raw === 'off') {
          return raw as CaptureFeedbackStyle;
        }
        return bool('captureFeedbackChimes', defaults.captureFeedbackChimes ?? true) === false
          ? 'off'
          : (defaults.captureFeedbackStyle ?? 'voice');
      })(),
    };
  }

  updateSettings(patch: Partial<ZeroFrameSettings>): ZeroFrameSettings {
    const allowedKeys = new Set<string>(Object.keys(getDefaultSettings()));
    const stmt = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    for (const [key, value] of Object.entries(patch)) {
      if (allowedKeys.has(key) && value !== undefined) {
        stmt.run(key, String(value));
      }
    }
    return this.getSettings();
  }

  // ---- Sessions ----

  createSession(input: {
    id?: string;
    game: GameId;
    mode: CaptureMode;
    obsProfile: string;
    startedAt?: string;
    status?: SessionStatus;
    scanStatus?: ScanStatus;
  }): SessionRecord {
    const id = input.id ?? makeId('sess');
    const startedAt = input.startedAt ?? new Date().toISOString();
    const status = input.status ?? 'active';
    const scanStatus = input.scanStatus ?? 'idle';

    this.db
      .prepare(
        `INSERT INTO sessions (id, game, mode, started_at, ended_at, status, obs_profile, segment_count, total_bytes, scan_status)
         VALUES (?, ?, ?, ?, NULL, ?, ?, 0, 0, ?)`,
      )
      .run(id, input.game, input.mode, startedAt, status, input.obsProfile, scanStatus);

    return this.getSession(id)!;
  }

  getSession(id: string): SessionRecord | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSession(row) : null;
  }

  listSessions(opts?: { game?: GameId; limit?: number }): SessionRecord[] {
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
    const rows = opts?.game
      ? (this.db
          .prepare('SELECT * FROM sessions WHERE game = ? ORDER BY started_at DESC LIMIT ?')
          .all(opts.game, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM sessions ORDER BY started_at DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapSession(r));
  }

  updateSession(
    id: string,
    patch: Partial<{
      ended_at: string | null;
      status: SessionStatus;
      segment_count: number;
      total_bytes: number;
      scan_status: ScanStatus;
      mode: CaptureMode;
    }>,
  ): SessionRecord | null {
    const existing = this.getSession(id);
    if (!existing) return null;

    this.db
      .prepare(
        `UPDATE sessions
         SET ended_at = ?, status = ?, segment_count = ?, total_bytes = ?, scan_status = ?, mode = ?
         WHERE id = ?`,
      )
      .run(
        patch.ended_at !== undefined ? patch.ended_at : existing.ended_at,
        patch.status ?? existing.status,
        patch.segment_count ?? existing.segment_count,
        patch.total_bytes ?? existing.total_bytes,
        patch.scan_status ?? existing.scan_status,
        patch.mode ?? existing.mode,
        id,
      );
    return this.getSession(id);
  }

  refreshSessionAggregates(sessionId: string): void {
    const row = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN source_type = 'segment' THEN 1 ELSE 0 END) AS seg_count,
           COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM clips WHERE session_id = ?`,
      )
      .get(sessionId) as { seg_count: number | null; total_bytes: number | null } | undefined;

    if (row) {
      this.db
        .prepare('UPDATE sessions SET segment_count = ?, total_bytes = ? WHERE id = ?')
        .run(Number(row.seg_count ?? 0), Number(row.total_bytes ?? 0), sessionId);
    }
  }

  private mapSession(row: Record<string, unknown>): SessionRecord {
    return {
      id: String(row.id),
      game: String(row.game) as GameId,
      mode: String(row.mode) as CaptureMode,
      started_at: String(row.started_at),
      ended_at: row.ended_at ? String(row.ended_at) : null,
      status: String(row.status) as SessionStatus,
      obs_profile: String(row.obs_profile),
      segment_count: Number(row.segment_count ?? 0),
      total_bytes: Number(row.total_bytes ?? 0),
      scan_status: String(row.scan_status) as ScanStatus,
    };
  }

  // ---- Clips ----

  createClip(input: {
    id?: string;
    session_id?: string | null;
    match_id?: string | null;
    match_offset_sec?: number;
    tracks_probed?: boolean;
    title: string;
    game: GameId;
    source_type: ClipSourceType;
    file_path: string;
    duration_sec: number;
    width?: number;
    height?: number;
    fps?: number;
    codec?: string;
    audio_tracks?: AudioTrackMeta[];
    size_bytes: number;
    pinned?: boolean;
    reviewed?: boolean;
    tags?: string[];
    created_at?: string;
    /** v9.0.0: when the first frame was recorded. */
    started_at?: string | null;
  }): ClipRecord {
    const id = input.id ?? makeId('clip');
    const createdAt = input.created_at ?? new Date().toISOString();
    const audioTracks = input.audio_tracks ?? DEFAULT_FOUR_TRACK_AUDIO;
    const cleanTags = normalizeClipTags(input.tags ?? []);

    const normalizedFilePath = input.file_path?.trim() ? path.normalize(input.file_path.trim()) : input.file_path;
    // Idempotent duplicate guard: if this exact physical file_path (ignoring / vs \ and case) is already tracked,
    // upgrade missing metadata (session_id/match_id/game) on the existing row instead of duplicating!
    const existingByPath = normalizedFilePath?.trim() ? this.getClipByFilePath(normalizedFilePath) : null;
    if (existingByPath) {
      const nextGame =
        existingByPath.game === 'aaa_generic' && input.game !== 'aaa_generic'
          ? input.game
          : existingByPath.game;
      const nextSession = existingByPath.session_id ?? input.session_id ?? null;
      const nextMatch = existingByPath.match_id ?? input.match_id ?? null;
      const nextDur =
        existingByPath.duration_sec <= 0 && input.duration_sec > 0
          ? input.duration_sec
          : existingByPath.duration_sec;
      const nextSize = Math.max(existingByPath.size_bytes, input.size_bytes || 0);
      this.db
        .prepare(
          `UPDATE clips
           SET game = ?, session_id = ?, match_id = ?, duration_sec = ?, size_bytes = ?,
               started_at = COALESCE(started_at, ?)
           WHERE id = ?`,
        )
        .run(nextGame, nextSession, nextMatch, nextDur, nextSize, input.started_at ?? null, existingByPath.id);
      if (nextMatch) {
        this.recomputeMatchOffsets(nextMatch);
        this.refreshMatchAggregates(nextMatch);
      }
      return this.getClip(existingByPath.id)!;
    }

    this.db
      .prepare(
        `INSERT INTO clips (
          id, session_id, match_id, match_offset_sec, tracks_probed, title, game, source_type, file_path,
          duration_sec, width, height, fps, codec, audio_tracks_json,
          size_bytes, pinned, reviewed, tags_json, created_at, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.session_id ?? null,
        input.match_id ?? null,
        Number(input.match_offset_sec ?? 0),
        input.tracks_probed ? 1 : 0,
        input.title,
        input.game,
        input.source_type,
        normalizedFilePath,
        input.duration_sec,
        input.width ?? 1920,
        input.height ?? 1080,
        input.fps ?? 60,
        input.codec ?? 'hevc',
        JSON.stringify(audioTracks),
        input.size_bytes,
        input.pinned ? 1 : 0,
        input.reviewed ? 1 : 0,
        JSON.stringify(cleanTags),
        createdAt,
        input.started_at ?? null,
      );

    if (input.session_id) {
      this.refreshSessionAggregates(input.session_id);
    }
    if (input.match_id) {
      this.refreshMatchAggregates(input.match_id);
    } else {
      this.backfillOrphanMatches();
    }
    return this.getClip(id)!;
  }

  getClip(id: string, includeMarkers = true): ClipRecord | null {
    const row = this.db.prepare('SELECT * FROM clips WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const clip = this.mapClip(row);
    const favs = this.listFavorites({ clipId: clip.id });
    const wholeFav = favs.find((f) => f.target_type === 'clip');
    clip.favorited = Boolean(wholeFav);
    clip.favorite_id = wholeFav?.id ?? null;
    clip.favorites = favs.filter((f) => f.target_type === 'moment');
    if (includeMarkers) {
      clip.markers = this.listMarkers({ clipId: clip.id });
    }
    return clip;
  }

  countClips(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS c FROM clips').get() as { c?: number })?.c ?? 0);
  }

  listClips(opts?: {
    game?: GameId;
    sessionId?: string;
    sourceType?: ClipSourceType;
    pinned?: boolean;
    limit?: number;
  }): ClipRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (opts?.game) {
      clauses.push('game = ?');
      params.push(opts.game);
    }
    if (opts?.sessionId) {
      clauses.push('session_id = ?');
      params.push(opts.sessionId);
    }
    if (opts?.sourceType) {
      clauses.push('source_type = ?');
      params.push(opts.sourceType);
    }
    if (opts?.pinned !== undefined) {
      clauses.push('pinned = ?');
      params.push(opts.pinned ? 1 : 0);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts?.limit ?? 200, 1), 1000);
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM clips ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;

    const clips = rows.map((row) => this.mapClip(row));
    if (clips.length === 0) {
      return clips;
    }

    // P2-ZF-01: Batch-fetch all markers in a single query instead of N+1 per-clip queries
    const placeholders = clips.map(() => '?').join(', ');
    const markerRows = this.db
      .prepare(
        `SELECT * FROM markers WHERE clip_id IN (${placeholders}) ORDER BY timestamp_sec ASC`,
      )
      .all(...clips.map((c) => c.id)) as Array<Record<string, unknown>>;

    const markersByClip = new Map<string, MarkerRecord[]>();
    for (const mRow of markerRows) {
      const marker = this.mapMarker(mRow);
      if (!marker.clip_id) continue;
      let bucket = markersByClip.get(marker.clip_id);
      if (!bucket) {
        bucket = [];
        markersByClip.set(marker.clip_id, bucket);
      }
      bucket.push(marker);
    }

    for (const clip of clips) {
      clip.markers = markersByClip.get(clip.id) ?? [];
    }
    this.attachFavoritesToClips(clips);
    return clips;
  }

  updateClip(
    id: string,
    patch: Partial<{
      title: string;
      file_path: string;
      pinned: boolean;
      reviewed: boolean;
      tags: string[];
      size_bytes: number;
      duration_sec: number;
      width: number;
      height: number;
      fps: number;
      codec: string;
      audio_tracks: AudioTrackMeta[];
      match_id: string | null;
      match_offset_sec: number;
      tracks_probed: boolean;
      viewed: boolean;
    }>,
  ): ClipRecord | null {
    const existing = this.getClip(id, false);
    if (!existing) return null;
    if (patch.viewed !== undefined) {
      this.db.prepare('UPDATE clips SET viewed_at = ? WHERE id = ?').run(patch.viewed ? new Date().toISOString() : null, id);
    }

    const nextTags = patch.tags !== undefined ? normalizeClipTags(patch.tags) : existing.tags;
    const nextAudioTracks = patch.audio_tracks ?? existing.audio_tracks;
    const nextMatchId = patch.match_id !== undefined ? patch.match_id : (existing.match_id ?? null);
    const nextOffset =
      patch.match_offset_sec !== undefined ? patch.match_offset_sec : (existing.match_offset_sec ?? 0);
    const nextTracksProbed =
      patch.tracks_probed !== undefined ? patch.tracks_probed : Boolean(existing.tracks_probed);
    const durationChanged =
      patch.duration_sec !== undefined &&
      Math.abs(patch.duration_sec - existing.duration_sec) > 0.25;
    const pathChanged =
      patch.file_path !== undefined &&
      patch.file_path !== existing.file_path;
    const nextMediaRevision =
      durationChanged || pathChanged
        ? (existing.media_revision ?? 1) + 1
        : (existing.media_revision ?? 1);

    this.db
      .prepare(
        `UPDATE clips
         SET title = ?, file_path = ?, pinned = ?, reviewed = ?, tags_json = ?,
             size_bytes = ?, duration_sec = ?, width = ?, height = ?, fps = ?,
             codec = ?, audio_tracks_json = ?, match_id = ?, match_offset_sec = ?, tracks_probed = ?,
             media_revision = ?
         WHERE id = ?`,
      )
      .run(
        patch.title ?? existing.title,
        patch.file_path ?? existing.file_path,
        patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : existing.pinned ? 1 : 0,
        patch.reviewed !== undefined ? (patch.reviewed ? 1 : 0) : existing.reviewed ? 1 : 0,
        JSON.stringify(nextTags),
        patch.size_bytes ?? existing.size_bytes,
        patch.duration_sec ?? existing.duration_sec,
        patch.width ?? existing.width,
        patch.height ?? existing.height,
        patch.fps ?? existing.fps,
        patch.codec ?? existing.codec,
        JSON.stringify(nextAudioTracks),
        nextMatchId,
        nextOffset,
        nextTracksProbed ? 1 : 0,
        nextMediaRevision,
        id,
      );

    if (pathChanged) this.followMovedRecording(existing.file_path, patch.file_path!);
    if (existing.session_id && patch.size_bytes !== undefined) {
      this.refreshSessionAggregates(existing.session_id);
    }
    if (existing.match_id && existing.match_id !== nextMatchId) {
      this.refreshMatchAggregates(existing.match_id);
    }
    if (nextMatchId) {
      this.refreshMatchAggregates(nextMatchId);
    }

    return this.getClip(id);
  }

  deleteClip(id: string): boolean {
    const clip = this.getClip(id, false);
    if (!clip) return false;
    this.db.prepare('DELETE FROM clips WHERE id = ?').run(id);
    if (clip.session_id) {
      this.refreshSessionAggregates(clip.session_id);
    }
    if (clip.match_id) {
      const rem = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM clips WHERE match_id = ?')
        .get(clip.match_id) as { cnt?: number } | undefined;
      const parent = this.getMatch(clip.match_id);
      if (Number(rem?.cnt ?? 0) === 0 && parent && parent.status !== 'recording') {
        this.db.prepare('DELETE FROM analysis_jobs WHERE match_id = ?').run(clip.match_id);
        this.db.prepare('DELETE FROM markers WHERE match_id = ?').run(clip.match_id);
        this.db.prepare('DELETE FROM matches WHERE id = ?').run(clip.match_id);
      } else {
        this.refreshMatchAggregates(clip.match_id);
      }
    }
    return true;
  }

  deleteMatch(id: string): { deleted: boolean; clipIds: string[]; preservedSharedClipIds?: string[] } {
    const match = this.getMatch(id);
    if (!match) return { deleted: false, clipIds: [] };

    const directClipRows = this.db
      .prepare('SELECT id, session_id FROM clips WHERE match_id = ?')
      .all(id) as Array<{ id: string; session_id: string | null }>;

    const spanRows = this.db
      .prepare('SELECT DISTINCT clip_id FROM match_spans WHERE match_id = ?')
      .all(id) as Array<{ clip_id: string }>;

    const candidateClipIds = new Set<string>([
      ...directClipRows.map((r) => r.id),
      ...spanRows.map((r) => r.clip_id),
    ]);

    const deletableClipIds: string[] = [];
    const preservedSharedClipIds: string[] = [];
    const sessionIds = new Set<string>(
      directClipRows.map((r) => r.session_id).filter((s): s is string => Boolean(s)),
    );
    if (match.session_id) sessionIds.add(match.session_id);

    for (const cid of candidateClipIds) {
      const otherSpan = this.db
        .prepare('SELECT match_id FROM match_spans WHERE clip_id = ? AND match_id != ? LIMIT 1')
        .get(cid, id) as { match_id?: string } | undefined;
      if (otherSpan?.match_id) {
        // Another logical match still references this physical VOD! Preserve the clip and re-point match_id.
        preservedSharedClipIds.push(cid);
        this.db
          .prepare('UPDATE clips SET match_id = ? WHERE id = ? AND match_id = ?')
          .run(otherSpan.match_id, cid, id);
      } else {
        deletableClipIds.push(cid);
      }
    }

    this.db.prepare('DELETE FROM match_spans WHERE match_id = ?').run(id);
    this.db.prepare('DELETE FROM analysis_jobs WHERE match_id = ?').run(id);
    this.db.prepare('DELETE FROM markers WHERE match_id = ?').run(id);
    for (const cid of deletableClipIds) {
      this.db.prepare('DELETE FROM clips WHERE id = ?').run(cid);
    }
    this.db.prepare('DELETE FROM matches WHERE id = ?').run(id);

    for (const sid of sessionIds) {
      this.refreshSessionAggregates(sid);
    }
    return { deleted: true, clipIds: deletableClipIds, preservedSharedClipIds };
  }

  /** How many recordings `listPurgeableSegments` lists, without reading them or looking for their files. */
  countPurgeableSegments(): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS c ${PURGEABLE_SEGMENTS_SQL}`).get() as { c?: number })?.c ?? 0);
  }

  listPurgeableSegments(): Array<ClipRecord & { session_scan_status: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT c.*, s.scan_status AS session_scan_status
         ${PURGEABLE_SEGMENTS_SQL}
         ORDER BY
           CASE WHEN c.reviewed = 1 OR s.scan_status = 'completed' THEN 0 ELSE 1 END ASC,
           -- Matches the player has watched go first; "analysed" says nothing about that.
           CASE WHEN c.viewed_at IS NOT NULL
                  OR EXISTS (SELECT 1 FROM clips v WHERE v.match_id = c.match_id AND v.viewed_at IS NOT NULL)
                THEN 0 ELSE 1 END ASC,
           c.created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      ...this.mapClip(r),
      session_scan_status: r.session_scan_status ? String(r.session_scan_status) : null,
    }));
  }

  getTotalClipBytes(): {
    usedBytes: number;
    pinnedCount: number;
    favoritedCount: number;
    protectedBytes: number;
    segmentCount: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(c.size_bytes), 0) AS used_bytes,
           SUM(CASE WHEN c.pinned = 1 THEN 1 ELSE 0 END) AS pinned_count,
           SUM(CASE WHEN EXISTS (SELECT 1 FROM favorites f WHERE f.clip_id = c.id) THEN 1 ELSE 0 END) AS fav_count,
           COALESCE(SUM(CASE
             WHEN c.pinned = 1
               OR c.source_type != 'segment'
               OR EXISTS (SELECT 1 FROM favorites f WHERE f.clip_id = c.id)
               OR EXISTS (SELECT 1 FROM reel_items ri WHERE ri.clip_id = c.id)
             THEN c.size_bytes ELSE 0 END), 0) AS protected_bytes,
           SUM(CASE WHEN c.source_type = 'segment' THEN 1 ELSE 0 END) AS segment_count
         FROM clips c`,
      )
      .get() as
      | {
          used_bytes: number | null;
          pinned_count: number | null;
          fav_count: number | null;
          protected_bytes: number | null;
          segment_count: number | null;
        }
      | undefined;

    return {
      usedBytes: Number(row?.used_bytes ?? 0),
      pinnedCount: Number(row?.pinned_count ?? 0),
      favoritedCount: Number(row?.fav_count ?? 0),
      protectedBytes: Number(row?.protected_bytes ?? 0),
      segmentCount: Number(row?.segment_count ?? 0),
    };
  }

  private mapClip(row: Record<string, unknown>): ClipRecord {
    let audioTracks: AudioTrackMeta[] = DEFAULT_FOUR_TRACK_AUDIO;
    try {
      const parsed = JSON.parse(String(row.audio_tracks_json ?? '[]'));
      if (Array.isArray(parsed)) {
        audioTracks = parsed as AudioTrackMeta[];
      }
    } catch {
      audioTracks = DEFAULT_FOUR_TRACK_AUDIO;
    }

    let tags: string[] = [];
    try {
      const parsedTags = JSON.parse(String(row.tags_json ?? '[]'));
      if (Array.isArray(parsedTags)) {
        tags = normalizeClipTags(parsedTags.map(String));
      }
    } catch {
      tags = [];
    }

    const filePath = String(row.file_path);

    return {
      id: String(row.id),
      session_id: row.session_id ? String(row.session_id) : null,
      match_id: row.match_id ? String(row.match_id) : null,
      match_offset_sec: Number(row.match_offset_sec ?? 0),
      tracks_probed: Boolean(Number(row.tracks_probed ?? 0)),
      title: String(row.title),
      game: String(row.game) as GameId,
      source_type: String(row.source_type) as ClipSourceType,
      file_path: filePath,
      duration_sec: Number(row.duration_sec ?? 0),
      width: Number(row.width ?? 1920),
      height: Number(row.height ?? 1080),
      fps: Number(row.fps ?? 60),
      codec: String(row.codec ?? 'hevc'),
      audio_tracks: audioTracks,
      size_bytes: Number(row.size_bytes ?? 0),
      pinned: Boolean(Number(row.pinned ?? 0)),
      reviewed: Boolean(Number(row.reviewed ?? 0)),
      tags,
      created_at: String(row.created_at),
      media_available: Boolean(filePath && fs.existsSync(filePath)),
      media_revision: Number(row.media_revision ?? 1),
      media_state: (String(row.media_state || 'available') as ClipRecord['media_state']),
      started_at: row.started_at ? String(row.started_at) : null,
      viewed_at: row.viewed_at ? String(row.viewed_at) : null,
    };
  }

  // ---- Matches (Match-Parent → Clip-Child Library Hierarchy) ----

  createMatch(input: {
    id?: string;
    session_id?: string | null;
    game: GameId;
    map_name?: string | null;
    game_mode?: string | null;
    queue_type?: string | null;
    result?: string | null;
    started_at?: string;
    ended_at?: string | null;
    duration_sec?: number;
    status?: MatchStatus;
    label_source?: MatchLabelSource;
    notes?: string | null;
  }): MatchRecord {
    const id = input.id ?? makeId('match');
    const startedAt = input.started_at ?? new Date().toISOString();
    const canonical = input.map_name
      ? lookupCanonicalMapForGame(input.game, input.map_name)
      : null;
    const mapName = canonical ? canonical.canonical : input.map_name?.trim() || null;
    const gameMode = input.game_mode?.trim() || canonical?.mode || null;

    this.db
      .prepare(
        `INSERT INTO matches (
          id, session_id, game, map_name, game_mode, queue_type, result,
          started_at, ended_at, duration_sec, status, label_source, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.session_id ?? null,
        input.game,
        mapName,
        gameMode,
        input.queue_type ?? null,
        input.result ?? null,
        startedAt,
        input.ended_at ?? null,
        Number(input.duration_sec ?? 0),
        input.status ?? 'completed',
        input.label_source ?? 'inferred',
        input.notes ?? null,
      );

    return this.getMatch(id)!;
  }

  getMatch(id: string): MatchRecord | null {
    const row = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMatch(row) : null;
  }

  updateMatch(
    id: string,
    patch: Partial<{
      map_name: string | null;
      game_mode: string | null;
      queue_type: string | null;
      result: string | null;
      started_at: string;
      ended_at: string | null;
      duration_sec: number;
      status: MatchStatus;
      label_source: MatchLabelSource;
      notes: string | null;
      analysis_version: string | null;
      label_confidence: number | null;
    }>,
  ): MatchRecord | null {
    const existing = this.getMatch(id);
    if (!existing) return null;

    // Never overwrite user-edited map/mode with OCR or inferred guesses
    const incomingSource = patch.label_source ?? existing.label_source;
    const lockedByUser = existing.label_source === 'user' && incomingSource !== 'user';

    let nextMap = existing.map_name;
    let nextMode = existing.game_mode;
    if (!lockedByUser) {
      if (patch.map_name !== undefined) {
        const canonical = patch.map_name
          ? lookupCanonicalMapForGame(existing.game, patch.map_name)
          : null;
        nextMap = canonical ? canonical.canonical : patch.map_name?.trim() || null;
        if (canonical && patch.game_mode === undefined) {
          nextMode = canonical.mode;
        }
      }
      if (patch.game_mode !== undefined) {
        nextMode = patch.game_mode ? patch.game_mode.trim().toLowerCase() : null;
      }
    }

    this.db
      .prepare(
        `UPDATE matches
         SET map_name = ?, game_mode = ?, queue_type = ?, result = ?,
             started_at = ?, ended_at = ?, duration_sec = ?, status = ?,
             label_source = ?, notes = ?, analysis_version = ?, label_confidence = ?
         WHERE id = ?`,
      )
      .run(
        nextMap,
        nextMode,
        patch.queue_type !== undefined ? patch.queue_type : existing.queue_type,
        patch.result !== undefined ? patch.result : existing.result,
        patch.started_at ?? existing.started_at,
        patch.ended_at !== undefined ? patch.ended_at : existing.ended_at,
        patch.duration_sec !== undefined ? Number(patch.duration_sec) : existing.duration_sec,
        patch.status ?? existing.status,
        lockedByUser ? 'user' : incomingSource,
        patch.notes !== undefined ? patch.notes : existing.notes,
        patch.analysis_version !== undefined ? patch.analysis_version : (existing.analysis_version ?? null),
        patch.label_confidence !== undefined ? patch.label_confidence : (existing.label_confidence ?? null),
        id,
      );

    return this.getMatch(id);
  }

  listUnlabeledMatchesForIndexing(currentAnalysisVersion: string, limit = 50): MatchRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM matches
         WHERE status = 'completed'
           AND (map_name IS NULL OR TRIM(map_name) = '' OR result IS NULL OR TRIM(result) = '')
           AND (analysis_version IS NULL OR analysis_version != ?)
         ORDER BY started_at DESC
         LIMIT ?`,
      )
      .all(currentAnalysisVersion, Math.min(200, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMatch(r));
  }

  /** Newest first: finished matches whose result was read by an older version and not corrected by the player. */
  listMatchesReadBefore(currentAnalysisVersion: string, limit = 200): MatchRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM matches
         WHERE status = 'completed' AND game IN ('overwatch2', 'valorant')
           AND label_source != 'user' AND TRIM(COALESCE(result, '')) != ''
           AND (analysis_version IS NULL OR analysis_version != ?)
         ORDER BY started_at DESC LIMIT ?`,
      )
      .all(currentAnalysisVersion, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMatch(r));
  }

  /** Newest first: clips that still carry unaccepted events written by one of these detector versions. */
  listClipsWithEventsFrom(detectorVersions: readonly string[], limit = 50): ClipRecord[] {
    if (!detectorVersions.length) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT c.id, c.created_at FROM clips c JOIN markers m ON m.clip_id = c.id
         WHERE m.detector_version IN (${detectorVersions.map(() => '?').join(',')})
           AND m.review_state != 'accepted' AND m.dismissed = 0
         ORDER BY c.created_at DESC LIMIT ?`,
      )
      .all(...detectorVersions, limit) as Array<{ id: string }>;
    return rows.map((r) => this.getClip(r.id, false)).filter((c): c is ClipRecord => c !== null);
  }

  refreshMatchAggregates(matchId: string): void {
    const match = this.getMatch(matchId);
    if (!match) return;
    const rows = this.db
      .prepare('SELECT id, file_path, created_at, duration_sec, started_at FROM clips WHERE match_id = ?')
      .all(matchId) as Array<Record<string, unknown>>;

    if (rows.length === 0) {
      if (match.status !== 'recording' && match.status !== 'finalizing') {
        this.db.prepare('DELETE FROM matches WHERE id = ?').run(matchId);
      }
      return;
    }

    let minStart = Number.POSITIVE_INFINITY;
    let maxEnd = 0;
    let totalClipDur = 0;
    for (const r of rows) {
      const startMs = resolveClipStartMs({
        file_path: String(r.file_path ?? ''),
        created_at: String(r.created_at ?? ''),
        duration_sec: Number(r.duration_sec ?? 0),
        started_at: r.started_at ? String(r.started_at) : null,
      });
      const dur = Math.max(0, Number(r.duration_sec ?? 0));
      minStart = Math.min(minStart, startMs);
      maxEnd = Math.max(maxEnd, startMs + dur * 1000);
      totalClipDur += dur;
    }

    const wallSec = maxEnd > minStart ? (maxEnd - minStart) / 1000 : totalClipDur;
    const durationSec = Number(Math.max(totalClipDur, Math.min(wallSec, totalClipDur * 1.4)).toFixed(1));
    const startedAt = Number.isFinite(minStart) ? new Date(minStart).toISOString() : match.started_at;
    // A match still being recorded has not ended just because its first 5-minute file is finished.
    const endedAt =
      match.status === 'recording' ? null : maxEnd > 0 ? new Date(maxEnd).toISOString() : match.ended_at;

    this.db
      .prepare('UPDATE matches SET started_at = ?, ended_at = ?, duration_sec = ? WHERE id = ?')
      .run(startedAt, endedAt, durationSec, matchId);
  }

  backfillOrphanMatches(): { matchesCreated: number; clipsLinked: number } {
    const orphanRows = this.db
      .prepare('SELECT * FROM clips WHERE match_id IS NULL ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>;
    if (orphanRows.length === 0) {
      return { matchesCreated: 0, clipsLinked: 0 };
    }

    const orphanClips = orphanRows.map((r) => this.mapClip(r));
    const drafts = clusterOrphanClips(orphanClips);

    let matchesCreated = 0;
    let clipsLinked = 0;

    const updateClipStmt = this.db.prepare(
      'UPDATE clips SET match_id = ?, match_offset_sec = ? WHERE id = ?',
    );
    const updateMarkerStmt = this.db.prepare(
      'UPDATE markers SET match_id = ? WHERE clip_id = ? AND match_id IS NULL',
    );

    for (const draft of drafts) {
      // Check if any clip title/tags already mention a canonical OW2 map (e.g. Demo King's Row)
      let inferredMap: string | null = null;
      let inferredMode: string | null = null;
      for (const item of draft.clips) {
        const c = orphanClips.find((oc) => oc.id === item.clipId);
        if (!c) continue;
        for (const tag of c.tags) {
          const hit = lookupCanonicalOw2Map(tag.replace(/-/g, ' '));
          if (hit) {
            inferredMap = hit.canonical;
            inferredMode = hit.mode;
            break;
          }
        }
        if (inferredMap) break;
      }

      const match = this.createMatch({
        session_id: draft.sessionId,
        game: draft.game,
        map_name: inferredMap,
        game_mode: inferredMode,
        started_at: draft.startedAt,
        ended_at: draft.endedAt,
        duration_sec: draft.durationSec,
        status: 'completed',
        label_source: 'inferred',
      });
      matchesCreated += 1;

      for (const item of draft.clips) {
        updateClipStmt.run(match.id, item.offsetSec, item.clipId);
        updateMarkerStmt.run(match.id, item.clipId);
        clipsLinked += 1;
      }
    }

    return { matchesCreated, clipsLinked };
  }

  mergeMatches(targetMatchId: string, sourceMatchId: string): MatchRecord | null {
    if (targetMatchId === sourceMatchId) return this.getMatch(targetMatchId);
    const target = this.getMatch(targetMatchId);
    const source = this.getMatch(sourceMatchId);
    if (!target || !source) return null;
    if (target.game !== source.game) return null;

    const spans = [...this.listMatchSpans(targetMatchId), ...this.listMatchSpans(sourceMatchId)];
    this.db.prepare('UPDATE clips SET match_id = ? WHERE match_id = ?').run(targetMatchId, sourceMatchId);
    this.db.prepare('UPDATE markers SET match_id = ? WHERE match_id = ?').run(targetMatchId, sourceMatchId);
    const laterSec = (Date.parse(source.started_at) - Date.parse(target.started_at)) / 1000 || 0;
    this.db
      .prepare(
        'UPDATE webcam_sidecars SET match_id = ?, segment_index = segment_index + ?, offset_sec = MAX(0, offset_sec + ?) WHERE match_id = ?',
      )
      .run(targetMatchId, this.listWebcamSidecarsForMatch(targetMatchId).length, laterSec, sourceMatchId);
    if (spans.length > 0) this.joinSpans(targetMatchId, spans);
    this.db.prepare('DELETE FROM matches WHERE id = ?').run(sourceMatchId);
    this.recomputeMatchClipOffsets(targetMatchId);
    this.refreshMatchAggregates(targetMatchId);
    return this.getMatch(targetMatchId);
  }

  /** All spans become spans of one match, in the order they were recorded. Two halves of one recording are whole again. */
  private joinSpans(matchId: string, spans: MatchSpanRecord[]): void {
    const timed = spans
      .flatMap((span) => {
        const clip = this.getClip(span.clip_id, false);
        return clip ? [{ ...span, startMs: resolveClipStartMs(clip) + span.source_in_ms }] : [];
      })
      .sort((a, b) => a.startMs - b.startMs);
    const own = new Set(spans.map((s) => s.id));
    const joined: typeof timed = [];
    for (const span of timed) {
      const last = joined[joined.length - 1];
      const others = this.db.prepare('SELECT * FROM match_spans WHERE clip_id = ?').all(span.clip_id) as Array<Record<string, unknown>>;
      const between = others.some(
        (o) => !own.has(String(o.id)) && Number(o.source_in_ms) >= (last?.source_in_ms ?? 0) && Number(o.source_in_ms) < span.source_in_ms,
      );
      if (last && last.clip_id === span.clip_id && !between) {
        last.source_out_ms = Math.max(last.source_out_ms, span.source_out_ms);
        this.db.prepare('DELETE FROM match_spans WHERE id = ?').run(span.id);
      } else joined.push(span);
    }
    const update = this.db.prepare(
      'UPDATE match_spans SET match_id = ?, source_out_ms = ?, match_offset_ms = ?, ordinal = ? WHERE id = ?',
    );
    joined.forEach((s, i) => update.run(matchId, s.source_out_ms, Math.max(0, Math.round(s.startMs - joined[0]!.startMs)), i, s.id));
  }

  private recomputeMatchClipOffsets(matchId: string): void {
    const rows = this.db
      .prepare('SELECT id, file_path, created_at, duration_sec, started_at FROM clips WHERE match_id = ?')
      .all(matchId) as Array<Record<string, unknown>>;
    const timed = rows
      .map((r) => ({
        id: String(r.id),
        startMs: resolveClipStartMs({
          file_path: String(r.file_path ?? ''),
          created_at: String(r.created_at ?? ''),
          duration_sec: Number(r.duration_sec ?? 0),
          started_at: r.started_at ? String(r.started_at) : null,
        }),
      }))
      .sort((a, b) => a.startMs - b.startMs);
    if (timed.length > 0) {
      const baseMs = timed[0]!.startMs;
      const upd = this.db.prepare('UPDATE clips SET match_offset_sec = ? WHERE id = ?');
      for (const t of timed) {
        upd.run(Number(Math.max(0, (t.startMs - baseMs) / 1000).toFixed(2)), t.id);
      }
    }
  }

  splitMatch(matchId: string, clipIds: string[]): MatchRecord | null {
    const parent = this.getMatch(matchId);
    if (!parent || clipIds.length === 0) return null;

    const childRows = this.db
      .prepare('SELECT * FROM clips WHERE match_id = ?')
      .all(matchId) as Array<Record<string, unknown>>;
    const wantSet = new Set(clipIds);
    const moving = childRows.filter((r) => wantSet.has(String(r.id)));
    if (moving.length === 0 || moving.length === childRows.length) return null;

    const newMatch = this.createMatch({
      session_id: parent.session_id,
      game: parent.game,
      started_at: parent.started_at,
      status: 'completed',
      label_source: 'inferred',
    });

    const upd = this.db.prepare('UPDATE clips SET match_id = ?, match_offset_sec = 0 WHERE id = ?');
    const updMrk = this.db.prepare('UPDATE markers SET match_id = ? WHERE clip_id = ?');
    for (const r of moving) {
      const cid = String(r.id);
      upd.run(newMatch.id, cid);
      updMrk.run(newMatch.id, cid);
    }

    this.recomputeMatchClipOffsets(matchId);
    this.recomputeMatchClipOffsets(newMatch.id);
    this.refreshMatchAggregates(matchId);
    this.refreshMatchAggregates(newMatch.id);
    return this.getMatch(newMatch.id);
  }

  getMatchSummary(matchId: string): MatchSummary | null {
    const row = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const built = this.hydrateMatchSummaries([this.mapMatch(row)]);
    return built[0] ?? null;
  }

  private attachFavoritesToClips(clips: ClipRecord[]): void {
    if (clips.length === 0) return;
    const ids = Array.from(new Set(clips.map((c) => c.id)));
    const placeholders = ids.map(() => '?').join(', ');
    const favRows = this.db
      .prepare(`SELECT * FROM favorites WHERE clip_id IN (${placeholders}) ORDER BY created_at DESC`)
      .all(...ids) as Array<Record<string, unknown>>;
    const byClip = new Map<string, FavoriteRecord[]>();
    for (const r of favRows) {
      const f = this.mapFavorite(r);
      let list = byClip.get(f.clip_id);
      if (!list) {
        list = [];
        byClip.set(f.clip_id, list);
      }
      list.push(f);
    }
    for (const clip of clips) {
      const favs = byClip.get(clip.id) ?? [];
      const whole = favs.find((f) => f.target_type === 'clip');
      clip.favorited = Boolean(whole);
      clip.favorite_id = whole?.id ?? null;
      clip.favorites = favs.filter((f) => f.target_type === 'moment');
    }
  }

  private hydrateMatchSummaries(matches: MatchRecord[]): MatchSummary[] {
    if (matches.length === 0) return [];

    const mIds = matches.map((m) => m.id);
    const placeholders = mIds.map(() => '?').join(', ');

    // Fetch match_spans (authoritative for multi-match VODs) and direct clips.match_id rows
    const spanRows = this.db
      .prepare(`SELECT * FROM match_spans WHERE match_id IN (${placeholders}) ORDER BY ordinal ASC, source_in_ms ASC`)
      .all(...mIds) as Array<Record<string, unknown>>;
    const spansByMatch = new Map<string, MatchSpanRecord[]>();
    const spanClipIds = new Set<string>();
    for (const sr of spanRows) {
      const sp = this.mapMatchSpan(sr);
      spanClipIds.add(sp.clip_id);
      let list = spansByMatch.get(sp.match_id);
      if (!list) {
        list = [];
        spansByMatch.set(sp.match_id, list);
      }
      list.push(sp);
    }

    const directClipRows = this.db
      .prepare(`SELECT * FROM clips WHERE match_id IN (${placeholders}) ORDER BY match_offset_sec ASC, created_at ASC`)
      .all(...mIds) as Array<Record<string, unknown>>;

    const clipById = new Map<string, ClipRecord>();
    for (const r of directClipRows) {
      const c = this.mapClip(r);
      clipById.set(c.id, c);
    }
    const missingSpanClipIds = Array.from(spanClipIds).filter((cid) => !clipById.has(cid));
    if (missingSpanClipIds.length > 0) {
      const spPlaceholders = missingSpanClipIds.map(() => '?').join(', ');
      const extraRows = this.db
        .prepare(`SELECT * FROM clips WHERE id IN (${spPlaceholders})`)
        .all(...missingSpanClipIds) as Array<Record<string, unknown>>;
      for (const r of extraRows) {
        const c = this.mapClip(r);
        clipById.set(c.id, c);
      }
    }

    const allClips = Array.from(clipById.values());
    if (allClips.length > 0) {
      const cPlaceholders = allClips.map(() => '?').join(', ');
      const markerRows = this.db
        .prepare(`SELECT * FROM markers WHERE clip_id IN (${cPlaceholders}) ORDER BY timestamp_sec ASC`)
        .all(...allClips.map((c) => c.id)) as Array<Record<string, unknown>>;
      const markersByClip = new Map<string, MarkerRecord[]>();
      for (const mr of markerRows) {
        const mk = this.mapMarker(mr);
        if (!mk.clip_id) continue;
        let b = markersByClip.get(mk.clip_id);
        if (!b) {
          b = [];
          markersByClip.set(mk.clip_id, b);
        }
        b.push(mk);
      }
      for (const c of allClips) c.markers = markersByClip.get(c.id) ?? [];
      this.attachFavoritesToClips(allClips);
    }

    const directClipsByMatch = new Map<string, ClipRecord[]>();
    for (const clip of allClips) {
      if (!clip.match_id) continue;
      let bucket = directClipsByMatch.get(clip.match_id);
      if (!bucket) {
        bucket = [];
        directClipsByMatch.set(clip.match_id, bucket);
      }
      bucket.push(clip);
    }

    let anySpan: Set<string> | null = null;
    const clipIdsWithAnySpan = (): Set<string> =>
      (anySpan ??= new Set(
        (this.db.prepare('SELECT DISTINCT clip_id FROM match_spans').all() as Array<{ clip_id: string }>).map((r) => r.clip_id),
      ));

    const summaries: MatchSummary[] = [];
    const refusals = this.getAppState<Record<string, string>>('join_refused') ?? {};

    for (const match of matches) {
      const mSpans = spansByMatch.get(match.id) ?? [];
      let mClips: ClipRecord[];

      if (mSpans.length > 0) {
        mClips = [];
        for (const sp of mSpans) {
          const baseClip = clipById.get(sp.clip_id);
          if (!baseClip) continue;
          const inSec = Number((sp.source_in_ms / 1000).toFixed(2));
          const outSec = Number(
            (sp.source_out_ms > sp.source_in_ms
              ? sp.source_out_ms / 1000
              : baseClip.duration_sec
            ).toFixed(2),
          );
          const spanMarkers = (baseClip.markers ?? []).filter(
            (mk) => mk.timestamp_sec >= inSec - 1 && mk.timestamp_sec <= outSec + 1,
          );
          const spanMomentFavs = (baseClip.favorites ?? []).filter((f) => {
            const fStart = (f.start_ms ?? 0) / 1000;
            return fStart >= inSec - 1 && fStart <= outSec + 1;
          });
          mClips.push({
            ...baseClip,
            match_id: match.id,
            match_offset_sec: Number((sp.match_offset_ms / 1000).toFixed(2)),
            span_in_sec: inSec,
            span_out_sec: outSec,
            markers: spanMarkers,
            favorites: spanMomentFavs,
          });
        }
        // Segments that were never joined, and F8 replays, have no span. They still belong to the match.
        const inSomeSpan = clipIdsWithAnySpan();
        for (const clip of directClipsByMatch.get(match.id) ?? []) {
          if (!inSomeSpan.has(clip.id)) mClips.push(clip);
        }
        mClips.sort(
          (a, b) =>
            (a.match_offset_sec ?? 0) - (b.match_offset_sec ?? 0) ||
            Date.parse(a.created_at) - Date.parse(b.created_at),
        );
      } else {
        mClips = (directClipsByMatch.get(match.id) ?? []).sort(
          (a, b) =>
            (a.match_offset_sec ?? 0) - (b.match_offset_sec ?? 0) ||
            Date.parse(a.created_at) - Date.parse(b.created_at),
        );
      }

      if (mClips.length === 0 && match.status !== 'recording' && match.status !== 'finalizing') {
        continue;
      }

      const counts: MatchMarkerCounts = {
        laugh: 0,
        rage: 0,
        hype: 0,
        kill: 0,
        multikill: 0,
        death: 0,
        potg: 0,
        victory: 0,
        defeat: 0,
        round_start: 0,
        spike_plant: 0,
        clutch: 0,
        objective_banner: 0,
        ace: 0,
        bookmark: 0,
        ultimate: 0,
        spike_defuse: 0,
        cashout_steal: 0,
        cashout_complete: 0,
        team_wipe: 0,
        total: 0,
      };

      let favoriteCount = 0;

      for (const clip of mClips) {
        if (clip.favorited) favoriteCount += 1;
        favoriteCount += clip.favorites?.length ?? 0;

        for (const m of clip.markers ?? []) {
          if (!isTrustedMarker(m)) continue;
          if (m.kind in counts) {
            counts[m.kind] += 1;
          }
          if (m.kind !== 'death' && m.kind !== 'round_start' && m.kind !== 'objective_banner') counts.total += 1;
        }
      }

      const picture = pickHeroMoment(mClips, match.matchStats);
      const totalSizeBytes = mClips.reduce((s, c) => s + (c.size_bytes || 0), 0);
      const totalClipDuration =
        mSpans.length > 0
          ? mSpans.reduce(
              (s, sp) => s + Math.max(0, (sp.source_out_ms - sp.source_in_ms) / 1000),
              // Parts that were never joined have no play range of their own.
              mClips.reduce(
                (s, c) => s + (c.source_type === 'segment' && c.span_in_sec === undefined ? c.duration_sec || 0 : 0),
                0,
              ),
            )
          : mClips.reduce((s, c) => s + (c.duration_sec || 0), 0);
      const durationSec =
        mSpans.length > 0
          ? Number(totalClipDuration.toFixed(1))
          : match.duration_sec > 0
            ? match.duration_sec
            : Number(totalClipDuration.toFixed(1));
      const hasPinned = mClips.some((c) => c.pinned);

      summaries.push({
        ...match,
        duration_sec: durationSec,
        clip_count: mClips.length,
        total_size_bytes: totalSizeBytes,
        has_pinned: hasPinned,
        favorite_count: favoriteCount,
        suggested_count: counts.total,
        highlight_count: counts.total,
        marker_counts: counts,
        hero_clip_id: picture?.clipId ?? null,
        hero_thumb_sec: picture?.sec ?? 0,
        ...(refusals[match.id] && mClips.filter((c) => c.source_type === 'segment').length > 1
          ? { join_refused: refusals[match.id] }
          : {}),
        clips: mClips,
        spans: mSpans.length > 0 ? mSpans : undefined,
      });
    }

    return summaries;
  }

  listMatches(opts?: {
    sort?: MatchSortKey;
    filter?: MatchFilterKey;
    search?: string;
    game?: GameId;
    limit?: number;
  }): MatchSummary[] {
    // Strictly read-only (v7.3.0): orphan clustering runs at startup and on scan-folder, never on GET /api/matches!
    const matchRows = opts?.game
      ? (this.db
          .prepare('SELECT * FROM matches WHERE game = ? ORDER BY started_at DESC')
          .all(opts.game) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM matches ORDER BY started_at DESC')
          .all() as Array<Record<string, unknown>>);

    if (matchRows.length === 0) return [];

    const summaries = this.hydrateMatchSummaries(matchRows.map((r) => this.mapMatch(r)));

    // Apply Filter
    const filter = opts?.filter ?? 'all';
    let filtered = summaries.filter((m) => {
      if (filter === 'favorites') return m.favorite_count > 0;
      if (filter === 'suggested') return m.suggested_count > 0;
      if (filter === 'unlabeled') return !m.map_name || !m.map_name.trim() || !m.result;
      if (filter === 'laugh') return m.marker_counts.laugh > 0;
      if (filter === 'rage') return m.marker_counts.rage > 0;
      if (filter === 'hype') return m.marker_counts.hype > 0 || m.marker_counts.laugh > 0 || m.marker_counts.rage > 0;
      if (filter === 'kill') return m.marker_counts.kill > 0 || m.marker_counts.multikill > 0;
      if (filter === 'pinned') return m.has_pinned;
      return true;
    });

    // Apply Search
    const q = opts?.search?.trim().toLowerCase();
    if (q) {
      filtered = filtered.filter((m) => {
        if (m.map_name?.toLowerCase().includes(q)) return true;
        if (m.game_mode?.toLowerCase().includes(q)) return true;
        if (m.game.toLowerCase().includes(q)) return true;
        if (m.notes?.toLowerCase().includes(q)) return true;
        if (m.clips.some((c) => c.title.toLowerCase().includes(q) || c.tags.some((t) => t.toLowerCase().includes(q)))) {
          return true;
        }
        return false;
      });
    }

    // Apply Sort
    const sort = opts?.sort ?? 'newest';
    filtered.sort((a, b) => {
      if (sort === 'favorites') return b.favorite_count - a.favorite_count || Date.parse(b.started_at) - Date.parse(a.started_at);
      if (sort === 'longest') return b.duration_sec - a.duration_sec || Date.parse(b.started_at) - Date.parse(a.started_at);
      if (sort === 'highlights') return b.suggested_count - a.suggested_count || Date.parse(b.started_at) - Date.parse(a.started_at);
      if (sort === 'largest') return b.total_size_bytes - a.total_size_bytes || Date.parse(b.started_at) - Date.parse(a.started_at);
      return Date.parse(b.started_at) - Date.parse(a.started_at);
    });

    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 100_000);
    return filtered.slice(0, limit);
  }

  private mapMatch(row: Record<string, unknown>): MatchRecord {
    return {
      id: String(row.id),
      session_id: row.session_id ? String(row.session_id) : null,
      game: String(row.game) as GameId,
      map_name: row.map_name ? String(row.map_name) : null,
      game_mode: row.game_mode ? String(row.game_mode) : null,
      queue_type: row.queue_type ? String(row.queue_type) : null,
      result: row.result ? String(row.result) : null,
      started_at: String(row.started_at),
      ended_at: row.ended_at ? String(row.ended_at) : null,
      duration_sec: Number(row.duration_sec ?? 0),
      status: (String(row.status || 'completed') as MatchStatus),
      label_source: (String(row.label_source || 'inferred') as MatchLabelSource),
      notes: row.notes ? String(row.notes) : null,
      analysis_version: row.analysis_version ? String(row.analysis_version) : null,
      label_confidence:
        row.label_confidence !== null && row.label_confidence !== undefined
          ? Number(row.label_confidence)
          : null,
      heroOrAgent: row.hero_or_agent ? String(row.hero_or_agent) : null,
      scoreSummary: row.score_summary ? String(row.score_summary) : null,
      scoreSource: row.score_source === 'ocr' || row.score_source === 'user' ? row.score_source : null,
      gameplayDurationSec:
        row.gameplay_duration_sec !== null &&
        row.gameplay_duration_sec !== undefined &&
        Number.isFinite(Number(row.gameplay_duration_sec))
          ? Number(row.gameplay_duration_sec)
          : null,
      matchStats: parseMatchStatsJson(row.match_stats_json),
    };
  }

  /**
   * Persists extracted MatchStats (schema version ms-1) and gameplayDurationSec on a match.
   * Respects user-edited hero_or_agent, map_name, and result — never overwrites them.
   */
  updateMatchStats(
    matchId: string,
    stats: MatchStats,
    gameplayDurationSec: number | null,
    opts?: { mapName?: string | null; result?: string | null },
  ): MatchRecord | null {
    const existing = this.getMatch(matchId);
    if (!existing) return null;

    const primaryHero = stats.heroesPlayed?.[0]?.hero?.trim() || null;
    const prevAutoHero = existing.matchStats?.autoHero?.trim() || null;
    const currentHero = existing.heroOrAgent?.trim() || null;

    let nextHero: string | null = existing.heroOrAgent ?? null;
    let nextAutoHero: string | null = prevAutoHero;

    if (primaryHero && (!currentHero || (prevAutoHero !== null && currentHero === prevAutoHero))) {
      nextHero = primaryHero.slice(0, 80);
      nextAutoHero = nextHero;
    }

    const nextStats: MatchStats = {
      ...stats,
      autoHero: nextAutoHero,
    };

    const nextGameplayDur =
      gameplayDurationSec !== null &&
      gameplayDurationSec !== undefined &&
      Number.isFinite(gameplayDurationSec)
        ? gameplayDurationSec
        : null;

    let nextMap = existing.map_name;
    let nextMode = existing.game_mode;
    const rawMapOpt = opts?.mapName?.trim() || null;
    if (rawMapOpt && (!nextMap || !nextMap.trim()) && existing.label_source !== 'user') {
      const canonical = lookupCanonicalMapForGame(existing.game, rawMapOpt);
      nextMap = canonical ? canonical.canonical : rawMapOpt;
      if (canonical && (!nextMode || !nextMode.trim())) {
        nextMode = canonical.mode;
      }
    }

    let nextResult = existing.result;
    const rawResultOpt = opts?.result?.trim() || null;
    if (rawResultOpt && (!nextResult || !nextResult.trim())) {
      nextResult = rawResultOpt;
    }

    this.db
      .prepare(
        `UPDATE matches
         SET match_stats_json = ?,
             stats_version = ?,
             gameplay_duration_sec = ?,
             hero_or_agent = ?,
             map_name = ?,
             game_mode = ?,
             result = ?
         WHERE id = ?`,
      )
      .run(
        JSON.stringify(nextStats),
        nextStats.version,
        nextGameplayDur,
        nextHero,
        nextMap,
        nextMode,
        nextResult,
        matchId,
      );

    return this.getMatch(matchId);
  }

  /**
   * Lists finalized/completed matches (excluding active 'recording') whose stats_version
   * is missing or differs from the requested version, newest first.
   */
  listMatchesNeedingStats(version: string, limit = 10): MatchRecord[] {
    const safeLimit = Math.min(200, Math.max(1, Math.round(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM matches
         WHERE status != 'recording'
           AND (stats_version IS NULL OR stats_version != ?)
         ORDER BY started_at DESC
         LIMIT ?`,
      )
      .all(version, safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMatch(r));
  }

  /**
   * Persists user-entered Hero/Agent/Build and final score line for a match.
   * Omitted keys are left untouched; empty strings / null clear the value. Returns null if match is unknown.
   * `source` 'ocr' marks a score that was read from the video and may be corrected by a later reading.
   */
  updateMatchMeta(
    matchId: string,
    meta: { heroOrAgent?: string | null; scoreSummary?: string | null },
    source: 'user' | 'ocr' = 'user',
  ): MatchRecord | null {
    const existing = this.getMatch(matchId);
    if (!existing) return null;
    const clean = (v: string | null | undefined, max: number): string | null => {
      if (v === null || v === undefined) return null;
      const t = String(v).trim().slice(0, max);
      return t ? t : null;
    };
    const nextHero =
      meta.heroOrAgent !== undefined ? clean(meta.heroOrAgent, 80) : (existing.heroOrAgent ?? null);
    const nextScore =
      meta.scoreSummary !== undefined ? clean(meta.scoreSummary, 120) : (existing.scoreSummary ?? null);
    this.db
      .prepare('UPDATE matches SET hero_or_agent = ?, score_summary = ?, score_source = ? WHERE id = ?')
      .run(nextHero, nextScore, meta.scoreSummary !== undefined ? source : (existing.scoreSource ?? null), matchId);
    return this.getMatch(matchId);
  }

  // ---- Markers ----

  createMarker(input: {
    id?: string;
    clip_id?: string | null;
    session_id?: string | null;
    match_id?: string | null;
    timestamp_sec: number;
    end_sec?: number | null;
    occurred_at?: string | null;
    dismissed?: boolean;
    kind: MarkerKind;
    label: string;
    confidence?: number;
    source: MarkerSource;
    dedupe_key?: string | null;
    detector_version?: string | null;
    review_state?: MarkerReviewState;
    metadata?: Record<string, unknown> | null;
    created_at?: string;
  }): MarkerRecord {
    const dedupeKey = input.dedupe_key?.trim() || null;
    // Idempotent rescan protection: never duplicate or overwrite an existing detector marker (including user-dismissed ones!)
    if (dedupeKey && input.clip_id) {
      const existing = this.db
        .prepare('SELECT * FROM markers WHERE clip_id = ? AND dedupe_key = ? LIMIT 1')
        .get(input.clip_id, dedupeKey) as Record<string, unknown> | undefined;
      if (existing) {
        return this.mapMarker(existing);
      }
    }

    const id = input.id ?? makeId('mrk');
    const createdAt = input.created_at ?? new Date().toISOString();
    const reviewState: MarkerReviewState =
      input.review_state ?? (input.source === 'manual' ? 'accepted' : 'suggested');
    const metadataJson = input.metadata ? JSON.stringify(input.metadata) : null;

    this.db
      .prepare(
        `INSERT INTO markers (
          id, clip_id, session_id, match_id, timestamp_sec, end_sec, occurred_at, dismissed,
          kind, label, confidence, source, dedupe_key, detector_version, review_state, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.clip_id ?? null,
        input.session_id ?? null,
        input.match_id ?? null,
        input.timestamp_sec,
        input.end_sec !== undefined ? input.end_sec : null,
        input.occurred_at ?? null,
        input.dismissed ? 1 : 0,
        input.kind,
        input.label,
        input.confidence ?? 1.0,
        input.source,
        dedupeKey,
        input.detector_version ?? null,
        reviewState,
        metadataJson,
        createdAt,
      );

    return this.getMarker(id)!;
  }

  updateMarker(
    id: string,
    patch: Partial<{
      label: string;
      timestamp_sec: number;
      end_sec: number | null;
      dismissed: boolean;
      review_state: MarkerReviewState;
      metadata: Record<string, unknown> | null;
    }>,
  ): MarkerRecord | null {
    const existing = this.getMarker(id);
    if (!existing) return null;

    const nextDismissed =
      patch.dismissed !== undefined
        ? patch.dismissed
        : patch.review_state === 'rejected'
          ? true
          : patch.review_state === 'accepted'
            ? false
            : Boolean(existing.dismissed);

    const nextReviewState: MarkerReviewState =
      patch.review_state ??
      (patch.dismissed === true
        ? 'rejected'
        : patch.dismissed === false && existing.review_state === 'rejected'
          ? 'suggested'
          : existing.review_state ?? 'suggested');

    const nextMetadata =
      patch.metadata !== undefined
        ? patch.metadata
          ? JSON.stringify(patch.metadata)
          : null
        : existing.metadata
          ? JSON.stringify(existing.metadata)
          : null;

    this.db
      .prepare(
        `UPDATE markers
         SET label = ?, timestamp_sec = ?, end_sec = ?, dismissed = ?, review_state = ?, metadata_json = ?
         WHERE id = ?`,
      )
      .run(
        patch.label !== undefined ? patch.label : existing.label,
        patch.timestamp_sec !== undefined ? patch.timestamp_sec : existing.timestamp_sec,
        patch.end_sec !== undefined ? patch.end_sec : existing.end_sec ?? null,
        nextDismissed ? 1 : 0,
        nextReviewState,
        nextMetadata,
        id,
      );

    return this.getMarker(id);
  }

  /**
   * Resolves pending live markers (`clip_id IS NULL`) recorded during a full-match segment
   * into exact clip-relative `timestamp_sec` once the segment finishes writing.
   */
  attachPendingLiveMarkers(clip: ClipRecord): number {
    // Primary query by match/session, plus wall-clock fallback for orphaned pending markers (P0-2 fix!)
    const pendingRows = (clip.match_id
      ? this.db
          .prepare('SELECT * FROM markers WHERE clip_id IS NULL AND (match_id = ? OR session_id = ? OR occurred_at IS NOT NULL)')
          .all(clip.match_id, clip.session_id ?? '')
      : clip.session_id
        ? this.db
            .prepare('SELECT * FROM markers WHERE clip_id IS NULL AND (session_id = ? OR occurred_at IS NOT NULL)')
            .all(clip.session_id)
        : this.db
            .prepare('SELECT * FROM markers WHERE clip_id IS NULL AND occurred_at IS NOT NULL')
            .all()) as Array<Record<string, unknown>>;

    if (pendingRows.length === 0) return 0;

    const clipStartMs = resolveClipStartMs(clip);
    const clipDur = Math.max(1, Number(clip.duration_sec || 0));
    const clipEndMs = clipStartMs + clipDur * 1000;

    let attached = 0;
    const upd = this.db.prepare(
      'UPDATE markers SET clip_id = ?, match_id = COALESCE(match_id, ?), timestamp_sec = ? WHERE id = ?',
    );

    for (const r of pendingRows) {
      const occurredRaw = String(r.occurred_at || r.created_at || '');
      const occurredMs = Date.parse(occurredRaw);
      if (!Number.isFinite(occurredMs)) continue;
      // Attach markers whose wall-clock timestamp falls inside [clipStart - 10s, clipEnd + 10s]
      if (occurredMs >= clipStartMs - 10_000 && occurredMs <= clipEndMs + 10_000) {
        const relSec = Number(Math.max(0, Math.min(clipDur, (occurredMs - clipStartMs) / 1000)).toFixed(2));
        upd.run(clip.id, clip.match_id ?? null, relSec, String(r.id));
        attached += 1;
      }
    }

    return attached;
  }

  dismissMarker(id: string, dismissed = true): MarkerRecord | null {
    const existing = this.getMarker(id);
    if (!existing) return null;
    this.db.prepare('UPDATE markers SET dismissed = ? WHERE id = ?').run(dismissed ? 1 : 0, id);
    return this.getMarker(id);
  }

  getMarker(id: string): MarkerRecord | null {
    const row = this.db.prepare('SELECT * FROM markers WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapMarker(row) : null;
  }

  listMarkers(opts?: { clipId?: string; sessionId?: string }): MarkerRecord[] {
    if (opts?.clipId) {
      const rows = this.db
        .prepare('SELECT * FROM markers WHERE clip_id = ? ORDER BY timestamp_sec ASC')
        .all(opts.clipId) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapMarker(r));
    }
    if (opts?.sessionId) {
      const rows = this.db
        .prepare('SELECT * FROM markers WHERE session_id = ? ORDER BY timestamp_sec ASC')
        .all(opts.sessionId) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapMarker(r));
    }
    const rows = this.db
      .prepare('SELECT * FROM markers ORDER BY created_at DESC LIMIT 500')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMarker(r));
  }

  deleteMarker(id: string): boolean {
    const res = this.db.prepare('DELETE FROM markers WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  private mapMarker(row: Record<string, unknown>): MarkerRecord {
    let metadata: Record<string, unknown> | null = null;
    if (row.metadata_json) {
      try {
        const parsed = JSON.parse(String(row.metadata_json));
        if (parsed && typeof parsed === 'object') {
          metadata = parsed as Record<string, unknown>;
        }
      } catch {
        metadata = null;
      }
    }
    return {
      id: String(row.id),
      clip_id: row.clip_id ? String(row.clip_id) : null,
      session_id: row.session_id ? String(row.session_id) : null,
      match_id: row.match_id ? String(row.match_id) : null,
      timestamp_sec: Number(row.timestamp_sec ?? 0),
      end_sec:
        row.end_sec !== null && row.end_sec !== undefined ? Number(row.end_sec) : null,
      occurred_at: row.occurred_at ? String(row.occurred_at) : null,
      dismissed: Boolean(Number(row.dismissed ?? 0)),
      kind: String(row.kind) as MarkerKind,
      label: String(row.label),
      confidence: Number(row.confidence ?? 1.0),
      source: String(row.source) as MarkerSource,
      dedupe_key: row.dedupe_key ? String(row.dedupe_key) : null,
      detector_version: row.detector_version ? String(row.detector_version) : null,
      review_state: (row.review_state ? String(row.review_state) : 'suggested') as MarkerReviewState,
      metadata,
      created_at: String(row.created_at),
    };
  }

  // ---- Analysis Jobs (Centralized Idle Analysis Queue) ----

  createAnalysisJob(input: {
    id?: string;
    match_id?: string | null;
    clip_id?: string | null;
    game: GameId;
    kind: AnalysisJobKind;
    status?: AnalysisJobStatus;
    detector_version?: string | null;
  }): AnalysisJobRecord {
    const id = input.id ?? makeId('anl');
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO analysis_jobs (
          id, match_id, clip_id, game, kind, status, checkpoint_sec, markers_added,
          detector_version, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        input.match_id ?? null,
        input.clip_id ?? null,
        input.game,
        input.kind,
        input.status ?? 'queued',
        input.detector_version ?? 'v6.5.0',
        nowIso,
        nowIso,
      );
    return this.getAnalysisJob(id)!;
  }

  updateAnalysisJob(
    id: string,
    patch: Partial<{
      status: AnalysisJobStatus;
      checkpoint_sec: number;
      markers_added: number;
      error: string | null;
    }>,
  ): AnalysisJobRecord | null {
    const existing = this.getAnalysisJob(id);
    if (!existing) return null;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE analysis_jobs
         SET status = ?, checkpoint_sec = ?, markers_added = ?, error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.checkpoint_sec !== undefined ? patch.checkpoint_sec : existing.checkpoint_sec,
        patch.markers_added !== undefined ? patch.markers_added : existing.markers_added,
        patch.error !== undefined ? patch.error : existing.error,
        nowIso,
        id,
      );
    return this.getAnalysisJob(id);
  }

  getAnalysisJob(id: string): AnalysisJobRecord | null {
    const row = this.db.prepare('SELECT * FROM analysis_jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAnalysisJob(row) : null;
  }

  listAnalysisJobs(opts?: { matchId?: string; status?: AnalysisJobStatus; limit?: number }): AnalysisJobRecord[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.matchId) {
      where.push('match_id = ?');
      params.push(opts.matchId);
    }
    if (opts?.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    const sql = `SELECT * FROM analysis_jobs${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
    params.push(Math.max(1, Math.min(200, opts?.limit ?? 30)));
    const rows = this.db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAnalysisJob(r));
  }

  private mapAnalysisJob(row: Record<string, unknown>): AnalysisJobRecord {
    return {
      id: String(row.id),
      match_id: row.match_id ? String(row.match_id) : null,
      clip_id: row.clip_id ? String(row.clip_id) : null,
      game: String(row.game) as GameId,
      kind: String(row.kind) as AnalysisJobKind,
      status: String(row.status) as AnalysisJobStatus,
      checkpoint_sec: Number(row.checkpoint_sec ?? 0),
      markers_added: Number(row.markers_added ?? 0),
      detector_version: row.detector_version ? String(row.detector_version) : null,
      error: row.error ? String(row.error) : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  // ---- Exports ----

  createExport(input: {
    id?: string;
    clip_id: string;
    preset: ExportPreset;
    output_path: string;
    status: ExportStatus;
    target_mb?: number | null;
    actual_mb?: number | null;
    video_kbps?: number | null;
    resolution?: string | null;
    fps?: number | null;
    audio_mix: AudioMixConfig;
    created_at?: string;
    error?: string | null;
    start_sec?: number | null;
    end_sec?: number | null;
  }): ExportRecord {
    const id = input.id ?? makeId('exp');
    const createdAt = input.created_at ?? new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO exports (
          id, clip_id, preset, output_path, status,
          target_mb, actual_mb, video_kbps, resolution, fps,
          audio_mix_json, created_at, error, start_sec, end_sec
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.clip_id,
        input.preset,
        input.output_path,
        input.status,
        input.target_mb ?? null,
        input.actual_mb ?? null,
        input.video_kbps ?? null,
        input.resolution ?? null,
        input.fps ?? null,
        JSON.stringify(input.audio_mix),
        createdAt,
        input.error ?? null,
        input.start_sec ?? null,
        input.end_sec ?? null,
      );

    return this.getExport(id)!;
  }

  getExport(id: string): ExportRecord | null {
    const row = this.db.prepare('SELECT * FROM exports WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapExport(row) : null;
  }

  listExports(opts?: { clipId?: string }): ExportRecord[] {
    const rows = opts?.clipId
      ? (this.db
          .prepare('SELECT * FROM exports WHERE clip_id = ? ORDER BY created_at DESC')
          .all(opts.clipId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM exports ORDER BY created_at DESC LIMIT 200')
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapExport(r));
  }

  /** Exports still "running" at startup were cut off when ZeroFrame closed; they would show as running forever. */
  failInterruptedExports(): number {
    // One that had waited for a game still has all it needs: it goes back in line.
    this.db.exec("UPDATE exports SET status = 'queued' WHERE status = 'running' AND job_json IS NOT NULL");
    const res = this.db
      .prepare("UPDATE exports SET status = 'failed', error = ? WHERE status = 'running'")
      .run('ZeroFrame was closed during this export. Export the clip again.');
    return Number(res.changes ?? 0);
  }

  /** Puts an export back in line; it runs when no game is open, also after a restart of ZeroFrame. */
  setExportWaiting(id: string, jobJson: string): ExportRecord | null {
    this.db.prepare("UPDATE exports SET status = 'queued', error = NULL, job_json = ? WHERE id = ?").run(jobJson, id);
    return this.getExport(id);
  }

  /** Exports that wait for a game to close, oldest first. */
  listWaitingExports(): Array<{ id: string; outputPath: string; jobJson: string }> {
    return this.db
      .prepare(
        `SELECT id, output_path AS outputPath, job_json AS jobJson FROM exports
         WHERE status = 'queued' AND job_json IS NOT NULL ORDER BY created_at, rowid`,
      )
      .all() as Array<{ id: string; outputPath: string; jobJson: string }>;
  }

  /**
   * A recording has a new place with the same content: filed into its folder, or recycled because a joined or trimmed
   * copy replaced it. Exports and reels that wait for a game to close still read it.
   */
  followMovedRecording(from: string, to: string): void {
    for (const [table, column] of [['exports', 'job_json'], ['lab_match_reels', 'plan_json'], ['lab_death_reels', 'cards_json']]) {
      if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table!)) continue;
      this.db
        .prepare(
          `UPDATE ${table} SET ${column} = replace(${column}, json_quote(?1), json_quote(?2))
           WHERE status IN ('queued', 'running', 'planned', 'rendering') AND instr(${column}, json_quote(?1)) > 0`,
        )
        .run(from, to);
    }
  }

  /** The end of an export also ends the waiting. */
  updateExport(
    id: string,
    patch: Partial<{
      status: ExportStatus;
      actual_mb: number | null;
      error: string | null;
    }>,
  ): ExportRecord | null {
    const existing = this.getExport(id);
    if (!existing) return null;

    this.db
      .prepare(`UPDATE exports SET status = ?1, actual_mb = ?2, error = ?3,
         job_json = CASE WHEN ?1 = 'running' THEN job_json END WHERE id = ?4`)
      .run(
        patch.status ?? existing.status,
        patch.actual_mb !== undefined ? patch.actual_mb : existing.actual_mb,
        patch.error !== undefined ? patch.error : existing.error,
        id,
      );
    return this.getExport(id);
  }

  private mapExport(row: Record<string, unknown>): ExportRecord {
    let audioMix: AudioMixConfig = { mode: 'passthrough_track1' };
    try {
      const parsed = JSON.parse(String(row.audio_mix_json ?? '{}'));
      if (parsed && typeof parsed === 'object' && 'mode' in parsed) {
        audioMix = parsed as AudioMixConfig;
      }
    } catch {
      audioMix = { mode: 'passthrough_track1' };
    }

    return {
      id: String(row.id),
      clip_id: row.clip_id ? String(row.clip_id) : '',
      preset: String(row.preset) as ExportPreset,
      output_path: String(row.output_path),
      status: String(row.status) as ExportStatus,
      target_mb: row.target_mb !== null && row.target_mb !== undefined ? Number(row.target_mb) : null,
      actual_mb: row.actual_mb !== null && row.actual_mb !== undefined ? Number(row.actual_mb) : null,
      video_kbps: row.video_kbps !== null && row.video_kbps !== undefined ? Number(row.video_kbps) : null,
      resolution: row.resolution ? String(row.resolution) : null,
      fps: row.fps !== null && row.fps !== undefined ? Number(row.fps) : null,
      audio_mix: audioMix,
      created_at: String(row.created_at),
      error: row.error ? String(row.error) : null,
      waiting: row.status === 'queued' && row.job_json ? WAITS_FOR_GAME : null,
    };
  }

  // ---- Rich Demo Seeder (explicitly opt-in via SEED_DEMO=true or POST /api/dev/seed-demo) ----

  seedDemoData(force = false): {
    seeded: boolean;
    counts: { sessions: number; clips: number; markers: number; exports: number };
  } {
    const existingSessions = this.listSessions({ limit: 5 });
    if (existingSessions.length > 0 && !force) {
      return {
        seeded: false,
        counts: {
          sessions: existingSessions.length,
          clips: this.listClips().length,
          markers: this.listMarkers().length,
          exports: this.listExports().length,
        },
      };
    }

    const clipsDir = this.getSettings().clipsDir;
    const now = Date.now();
    const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

    const owSession = this.createSession({
      id: force ? makeId('sess_demo_ow') : 'sess_demo_ow2_01',
      game: 'overwatch2',
      mode: 'full_match',
      obsProfile: 'ZeroFrame-OW2',
      startedAt: ago(45),
      status: 'completed',
      scanStatus: 'completed',
    });
    this.updateSession(owSession.id, { ended_at: ago(25) });

    const valSession = this.createSession({
      id: force ? makeId('sess_demo_val') : 'sess_demo_val_01',
      game: 'valorant',
      mode: 'competitive_replay',
      obsProfile: 'ZeroFrame-Valorant',
      startedAt: ago(18),
      status: 'completed',
      scanStatus: 'idle',
    });
    this.updateSession(valSession.id, { ended_at: ago(4) });

    const clip1 = this.createClip({
      id: force ? makeId('clip_demo') : 'clip_demo_ow2_3k',
      session_id: owSession.id,
      title: "OW2 Tracer 3K Pulse Bomb — King's Row Final Point",
      game: 'overwatch2',
      source_type: 'replay',
      file_path: path.join(clipsDir, 'Demo_OW2_KingsRow_3K_Replay.mkv'),
      duration_sec: 120,
      width: 1920,
      height: 1080,
      fps: 60,
      codec: 'hevc',
      size_bytes: 307_200_000,
      pinned: true,
      reviewed: true,
      tags: ['tracer', 'pulse-bomb', 'multikill', 'kings-row'],
      created_at: ago(32),
    });

    const clip2 = this.createClip({
      id: force ? makeId('clip_demo') : 'clip_demo_ow2_seg1',
      session_id: owSession.id,
      title: "OW2 Full Match Seg #1 — King's Row Attack (00:00–05:00)",
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(clipsDir, 'Demo_OW2_KingsRow_Seg01.mkv'),
      duration_sec: 300,
      width: 1920,
      height: 1080,
      fps: 60,
      codec: 'hevc',
      size_bytes: 768_000_000,
      pinned: false,
      reviewed: true,
      tags: ['kings-row', 'attack', 'vod-review'],
      created_at: ago(40),
    });

    const clip3 = this.createClip({
      id: force ? makeId('clip_demo') : 'clip_demo_ow2_seg2',
      session_id: owSession.id,
      title: "OW2 Full Match Seg #2 — King's Row Defense (05:00–10:00)",
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(clipsDir, 'Demo_OW2_KingsRow_Seg02.mkv'),
      duration_sec: 300,
      width: 1920,
      height: 1080,
      fps: 60,
      codec: 'hevc',
      size_bytes: 768_000_000,
      pinned: false,
      reviewed: false,
      tags: ['kings-row', 'defense'],
      created_at: ago(35),
    });

    const clip4 = this.createClip({
      id: force ? makeId('clip_demo') : 'clip_demo_val_clutch',
      session_id: valSession.id,
      title: 'Valorant Ascent 1v3 Sheriff Clutch (WGC Vanguard Safe)',
      game: 'valorant',
      source_type: 'replay',
      file_path: path.join(clipsDir, 'Demo_Valorant_Ascent_1v3.mkv'),
      duration_sec: 60,
      width: 1920,
      height: 1080,
      fps: 60,
      codec: 'hevc',
      size_bytes: 153_600_000,
      pinned: true,
      reviewed: false,
      tags: ['sheriff', 'clutch', 'ascent', 'wgc'],
      created_at: ago(8),
    });

    // Markers on OW2 3K replay
    this.createMarker({
      clip_id: clip1.id,
      session_id: owSession.id,
      timestamp_sec: 44.2,
      kind: 'kill',
      label: 'Elimination #1 (Ana)',
      confidence: 0.96,
      source: 'ow2_scanner',
      created_at: ago(24),
    });
    this.createMarker({
      clip_id: clip1.id,
      session_id: owSession.id,
      timestamp_sec: 47.8,
      kind: 'kill',
      label: 'Elimination #2 (Kiriko)',
      confidence: 0.95,
      source: 'ow2_scanner',
      created_at: ago(24),
    });
    this.createMarker({
      clip_id: clip1.id,
      session_id: owSession.id,
      timestamp_sec: 51.0,
      kind: 'multikill',
      label: '3K Triple Kill (Pulse Bomb)',
      confidence: 0.97,
      source: 'ow2_scanner',
      created_at: ago(24),
    });
    this.createMarker({
      clip_id: clip1.id,
      session_id: owSession.id,
      timestamp_sec: 52.4,
      kind: 'hype',
      label: 'Mic Hype Spike (+16.4 dB over 20s floor)',
      confidence: 0.92,
      source: 'hype_audio',
      created_at: ago(32),
    });
    this.createMarker({
      clip_id: clip1.id,
      session_id: owSession.id,
      timestamp_sec: 54.0,
      kind: 'bookmark',
      label: 'F9 Manual Bookmark',
      confidence: 1.0,
      source: 'manual',
      created_at: ago(32),
    });

    // Markers on OW2 Segment #1
    this.createMarker({
      clip_id: clip2.id,
      session_id: owSession.id,
      timestamp_sec: 112.6,
      kind: 'kill',
      label: 'Opening Pick',
      confidence: 0.94,
      source: 'ow2_scanner',
      created_at: ago(24),
    });
    this.createMarker({
      clip_id: clip2.id,
      session_id: owSession.id,
      timestamp_sec: 189.2,
      kind: 'death',
      label: 'Personal Death (Widow Headshot)',
      confidence: 0.95,
      source: 'ow2_scanner',
      created_at: ago(24),
    });

    // Markers on Valorant Clutch
    this.createMarker({
      clip_id: clip4.id,
      session_id: valSession.id,
      timestamp_sec: 36.5,
      kind: 'hype',
      label: 'Mic Hype Spike (+14.8 dB)',
      confidence: 0.91,
      source: 'hype_audio',
      created_at: ago(8),
    });
    this.createMarker({
      clip_id: clip4.id,
      session_id: valSession.id,
      timestamp_sec: 41.0,
      kind: 'bookmark',
      label: 'F9 1v3 Defuse Clutch',
      confidence: 1.0,
      source: 'manual',
      created_at: ago(8),
    });

    // Sample Exports
    this.createExport({
      clip_id: clip1.id,
      preset: 'discord_10mb',
      output_path: path.join(clipsDir, 'exports', 'OW2_KingsRow_3K_Discord10MB.mp4'),
      status: 'completed',
      target_mb: 10,
      actual_mb: 9.48,
      video_kbps: 2432,
      resolution: '1280x720',
      fps: 60,
      audio_mix: {
        mode: 'custom',
        tracks: {
          game: { enabled: true, gain: 1.0 },
          discord: { enabled: false, gain: 0.0 },
          mic: { enabled: true, gain: 1.15 },
        },
      },
      created_at: ago(20),
    });

    this.createExport({
      clip_id: clip4.id,
      preset: 'shorts_9x16',
      output_path: path.join(clipsDir, 'exports', 'Valorant_Ascent_1v3_Shorts9x16.mp4'),
      status: 'completed',
      target_mb: null,
      actual_mb: 24.6,
      video_kbps: 8000,
      resolution: '1080x1920',
      fps: 60,
      audio_mix: { mode: 'passthrough_track1' },
      created_at: ago(5),
    });

    // Keep clip3 referenced to avoid unused warning
    void clip3;

    return {
      seeded: true,
      counts: {
        sessions: this.listSessions().length,
        clips: this.listClips().length,
        markers: this.listMarkers().length,
        exports: this.listExports().length,
      },
    };
  }

  public recordFpsSession(input: {
    game: string;
    source: string;
    recOnAvgFps: number;
    recOffAvgFps?: number | null;
    low1PctFps: number;
    deltaPct?: number | null;
    obsRenderLagPct?: number;
    sampleCount?: number;
    durationSec?: number;
  }) {
    const id = makeId('fps');
    const createdAt = new Date().toISOString();
    const recOn = Number(input.recOnAvgFps.toFixed(1));
    const recOff =
      input.recOffAvgFps !== undefined && input.recOffAvgFps !== null
        ? Number(input.recOffAvgFps.toFixed(1))
        : null;
    const low1 = Number(input.low1PctFps.toFixed(1));
    const delta =
      input.deltaPct !== undefined && input.deltaPct !== null
        ? Number(input.deltaPct.toFixed(2))
        : null;
    const lag = Number((input.obsRenderLagPct ?? 0).toFixed(4));
    const samples = Math.max(0, Math.round(input.sampleCount ?? 0));
    const dur = Number((input.durationSec ?? 0).toFixed(1));

    this.db
      .prepare(
        `INSERT INTO fps_sessions (
          id, game, source, rec_on_avg_fps, rec_off_avg_fps, low_1pct_fps,
          delta_pct, obs_render_lag_pct, sample_count, duration_sec, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.game || 'overwatch2',
        input.source || 'OBS',
        recOn,
        recOff,
        low1,
        delta,
        lag,
        samples,
        dur,
        createdAt,
      );
    return {
      id,
      game: input.game || 'overwatch2',
      source: input.source || 'OBS',
      recOnAvgFps: recOn,
      recOffAvgFps: recOff,
      low1PctFps: low1,
      deltaPct: delta,
      obsRenderLagPct: lag,
      sampleCount: samples,
      durationSec: dur,
      createdAt,
    };
  }

  public listFpsSessions(limit = 20) {
    const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
    const rows = this.db
      .prepare('SELECT * FROM fps_sessions ORDER BY created_at DESC LIMIT ?')
      .all(safeLimit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      game: String(r.game),
      source: String(r.source),
      recOnAvgFps: Number(r.rec_on_avg_fps),
      recOffAvgFps: r.rec_off_avg_fps !== null && r.rec_off_avg_fps !== undefined ? Number(r.rec_off_avg_fps) : null,
      low1PctFps: Number(r.low_1pct_fps),
      deltaPct: r.delta_pct !== null && r.delta_pct !== undefined ? Number(r.delta_pct) : null,
      obsRenderLagPct: Number(r.obs_render_lag_pct ?? 0),
      sampleCount: Number(r.sample_count ?? 0),
      durationSec: Number(r.duration_sec ?? 0),
      createdAt: String(r.created_at),
    }));
  }

  public deleteFpsSession(id: string): boolean {
    const res = this.db.prepare('DELETE FROM fps_sessions WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- v7.0 Exclusive User Favorites (★ Stars belong exclusively to the player) ----

  createFavorite(input: {
    id?: string;
    clip_id: string;
    target_type: FavoriteTargetType;
    start_ms?: number | null;
    end_ms?: number | null;
    label?: string | null;
  }): FavoriteRecord {
    const clip = this.getClip(input.clip_id, false);
    if (!clip) {
      throw new Error(`Clip not found: ${input.clip_id}`);
    }
    const nowIso = new Date().toISOString();
    if (input.target_type === 'clip') {
      const existing = this.db
        .prepare("SELECT * FROM favorites WHERE clip_id = ? AND target_type = 'clip' LIMIT 1")
        .get(input.clip_id) as Record<string, unknown> | undefined;
      if (existing) {
        return this.mapFavorite(existing);
      }
      const id = input.id ?? makeId('fav');
      this.db
        .prepare(
          `INSERT INTO favorites (id, clip_id, target_type, start_ms, end_ms, label, created_at)
           VALUES (?, ?, 'clip', NULL, NULL, ?, ?)`,
        )
        .run(id, input.clip_id, input.label?.trim() || clip.title, nowIso);
      return this.getFavorite(id)!;
    }

    const startMs = Math.max(0, Math.round(Number(input.start_ms ?? 0)));
    const maxMs = Math.max(startMs + 500, Math.round(Math.max(1, clip.duration_sec) * 1000));
    const endMs = Math.min(maxMs, Math.max(startMs + 500, Math.round(Number(input.end_ms ?? startMs + 15_000))));

    const existingMoment = this.db
      .prepare(
        "SELECT * FROM favorites WHERE clip_id = ? AND target_type = 'moment' AND start_ms = ? AND end_ms = ? LIMIT 1",
      )
      .get(input.clip_id, startMs, endMs) as Record<string, unknown> | undefined;
    if (existingMoment) {
      if (input.label?.trim()) {
        this.db.prepare('UPDATE favorites SET label = ? WHERE id = ?').run(input.label.trim(), String(existingMoment.id));
      }
      return this.getFavorite(String(existingMoment.id))!;
    }

    const id = input.id ?? makeId('fav');
    this.db
      .prepare(
        `INSERT INTO favorites (id, clip_id, target_type, start_ms, end_ms, label, created_at)
         VALUES (?, ?, 'moment', ?, ?, ?, ?)`,
      )
      .run(id, input.clip_id, startMs, endMs, input.label?.trim() || 'Favorite Moment', nowIso);
    return this.getFavorite(id)!;
  }

  toggleClipFavorite(clipId: string, label?: string): { favorited: boolean; favorite: FavoriteRecord | null } {
    const existing = this.db
      .prepare("SELECT * FROM favorites WHERE clip_id = ? AND target_type = 'clip' LIMIT 1")
      .get(clipId) as Record<string, unknown> | undefined;
    if (existing) {
      this.db.prepare('DELETE FROM favorites WHERE id = ?').run(String(existing.id));
      return { favorited: false, favorite: null };
    }
    const created = this.createFavorite({ clip_id: clipId, target_type: 'clip', label });
    return { favorited: true, favorite: created };
  }

  getFavorite(id: string): FavoriteRecord | null {
    const row = this.db.prepare('SELECT * FROM favorites WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapFavorite(row) : null;
  }

  listFavorites(opts?: { clipId?: string; targetType?: FavoriteTargetType; limit?: number }): FavoriteRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts?.clipId) {
      clauses.push('clip_id = ?');
      params.push(opts.clipId);
    }
    if (opts?.targetType) {
      clauses.push('target_type = ?');
      params.push(opts.targetType);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts?.limit ?? 500, 1), 2000);
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM favorites ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapFavorite(r));
  }

  deleteFavorite(id: string): boolean {
    const res = this.db.prepare('DELETE FROM favorites WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  private mapFavorite(row: Record<string, unknown>): FavoriteRecord {
    return {
      id: String(row.id),
      clip_id: String(row.clip_id),
      target_type: String(row.target_type) === 'moment' ? 'moment' : 'clip',
      start_ms: row.start_ms !== null && row.start_ms !== undefined ? Number(row.start_ms) : null,
      end_ms: row.end_ms !== null && row.end_ms !== undefined ? Number(row.end_ms) : null,
      label: row.label !== null && row.label !== undefined ? String(row.label) : null,
      created_at: String(row.created_at),
    };
  }

  // ---- v7.0 Match Spans (Multi-Match VOD Splitting without duplicating physical files) ----

  listMatchSpans(matchId: string): MatchSpanRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM match_spans WHERE match_id = ? ORDER BY ordinal ASC, source_in_ms ASC')
      .all(matchId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMatchSpan(r));
  }

  createMatchSpan(input: {
    id?: string;
    match_id: string;
    clip_id: string;
    source_in_ms: number;
    source_out_ms: number;
    match_offset_ms?: number;
    ordinal?: number;
    origin?: 'backfill' | 'ocr' | 'manual';
    confidence?: number;
    locked?: boolean;
  }): MatchSpanRecord {
    const id = input.id ?? makeId('spn');
    this.db
      .prepare(
        `INSERT INTO match_spans (
          id, match_id, clip_id, source_in_ms, source_out_ms, match_offset_ms, ordinal, origin, confidence, locked
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.match_id,
        input.clip_id,
        Math.max(0, Math.round(input.source_in_ms)),
        Math.max(0, Math.round(input.source_out_ms)),
        Math.max(0, Math.round(input.match_offset_ms ?? 0)),
        Math.max(0, Math.round(input.ordinal ?? 0)),
        input.origin ?? 'manual',
        Number(input.confidence ?? 1.0),
        input.locked ? 1 : 0,
      );
    const row = this.db.prepare('SELECT * FROM match_spans WHERE id = ?').get(id) as Record<string, unknown>;
    return this.mapMatchSpan(row);
  }

  /**
   * Non-destructively sets an OCR-derived trimmed span on a single-clip match,
   * replacing an unlocked backfill/ocr span if present, while NEVER touching locked or manual user spans.
   */
  upsertUnlockedOcrMatchSpan(input: {
    match_id: string;
    clip_id: string;
    source_in_ms: number;
    source_out_ms: number;
    confidence?: number;
  }): MatchSpanRecord | null {
    const existing = this.listMatchSpans(input.match_id);
    if (existing.some((s) => s.locked || s.origin === 'manual')) return null;
    // The recording was split: its other part belongs to another match.
    const shared = this.db
      .prepare('SELECT 1 FROM match_spans WHERE clip_id = ? AND match_id != ? LIMIT 1')
      .get(input.clip_id, input.match_id);
    if (shared) return null;
    if (existing.length > 1) return null;
    if (existing.length === 1) {
      const only = existing[0]!;
      if (only.clip_id !== input.clip_id) return null;
      this.db
        .prepare(
          `UPDATE match_spans
           SET source_in_ms = ?, source_out_ms = ?, origin = 'ocr', confidence = ?
           WHERE id = ?`,
        )
        .run(
          Math.max(0, Math.round(input.source_in_ms)),
          Math.max(0, Math.round(input.source_out_ms)),
          Number(input.confidence ?? 0.9),
          only.id,
        );
      const row = this.db.prepare('SELECT * FROM match_spans WHERE id = ?').get(only.id) as Record<string, unknown>;
      return this.mapMatchSpan(row);
    }
    return this.createMatchSpan({
      match_id: input.match_id,
      clip_id: input.clip_id,
      source_in_ms: input.source_in_ms,
      source_out_ms: input.source_out_ms,
      match_offset_ms: 0,
      ordinal: 0,
      origin: 'ocr',
      confidence: input.confidence ?? 0.9,
      locked: false,
    });
  }

  /**
   * Splits a single physical VOD inside `matchId` into two logical matches using `match_spans`:
   * - Match A (original `matchId`): `[spanAInSec, splitSec]`
   * - Match B (new match): `[spanBInSec, spanBOutSec]`
   * Never duplicates or deletes the physical file and preserves all existing favorites on the clip!
   */
  splitMatchAtTimestamp(
    matchId: string,
    clipId: string,
    opts: {
      splitSec: number;
      firstSpanEndSec?: number;
      secondSpanStartSec?: number;
      secondMapName?: string | null;
      secondGameMode?: string | null;
      secondResult?: string | null;
      origin?: 'ocr' | 'manual';
    },
  ): { firstMatch: MatchSummary; secondMatch: MatchSummary } | null {
    const parent = this.getMatch(matchId);
    const clip = this.getClip(clipId, false);
    if (!parent || !clip) return null;

    const existingSpans = this.listMatchSpans(matchId);
    const parentSpan = existingSpans.find((s) => s.clip_id === clipId);
    const baseInSec = parentSpan ? parentSpan.source_in_ms / 1000 : 0;
    const baseOutSec = parentSpan && parentSpan.source_out_ms > 0 ? parentSpan.source_out_ms / 1000 : clip.duration_sec;

    const firstEnd = Math.min(baseOutSec - 5, Math.max(baseInSec + 5, opts.firstSpanEndSec ?? opts.splitSec));
    const secondStart = Math.min(baseOutSec - 5, Math.max(firstEnd, opts.secondSpanStartSec ?? opts.splitSec));
    if (firstEnd <= baseInSec + 3 || baseOutSec <= secondStart + 3) return null;

    const clipStartMs = resolveClipStartMs(clip);
    const firstStartIso = new Date(clipStartMs + baseInSec * 1000).toISOString();
    const firstEndIso = new Date(clipStartMs + firstEnd * 1000).toISOString();
    const secondStartIso = new Date(clipStartMs + secondStart * 1000).toISOString();
    const secondEndIso = new Date(clipStartMs + baseOutSec * 1000).toISOString();

    const origin = opts.origin ?? 'manual';

    // Replace/update span for first match
    this.db.prepare('DELETE FROM match_spans WHERE match_id = ? AND clip_id = ?').run(matchId, clipId);
    this.createMatchSpan({
      match_id: matchId,
      clip_id: clipId,
      source_in_ms: Math.round(baseInSec * 1000),
      source_out_ms: Math.round(firstEnd * 1000),
      match_offset_ms: 0,
      ordinal: 0,
      origin,
      locked: origin === 'manual',
    });
    this.updateMatch(matchId, {
      started_at: firstStartIso,
      ended_at: firstEndIso,
      duration_sec: Number((firstEnd - baseInSec).toFixed(1)),
    });

    // Create logical second match referencing the same physical clip via match_spans
    const secondMatch = this.createMatch({
      session_id: parent.session_id,
      game: parent.game,
      map_name: opts.secondMapName ?? null,
      game_mode: opts.secondGameMode ?? parent.game_mode,
      queue_type: parent.queue_type,
      result: opts.secondResult ?? null,
      started_at: secondStartIso,
      ended_at: secondEndIso,
      duration_sec: Number((baseOutSec - secondStart).toFixed(1)),
      status: 'completed',
      label_source: opts.secondMapName ? (origin === 'ocr' ? 'ocr' : 'user') : 'inferred',
    });

    this.createMatchSpan({
      match_id: secondMatch.id,
      clip_id: clipId,
      source_in_ms: Math.round(secondStart * 1000),
      source_out_ms: Math.round(baseOutSec * 1000),
      match_offset_ms: 0,
      ordinal: 0,
      origin,
      locked: origin === 'manual',
    });

    // B6 fix: also move ALL subsequent clips (and later spans) belonging to matchId into secondMatch!
    const allParentClips = this.db
      .prepare('SELECT * FROM clips WHERE match_id = ? ORDER BY match_offset_sec ASC, created_at ASC')
      .all(matchId) as Array<Record<string, unknown>>;
    const targetIdx = allParentClips.findIndex((r) => String(r.id) === clipId);
    if (targetIdx >= 0 && targetIdx < allParentClips.length - 1) {
      const trailingClips = allParentClips.slice(targetIdx + 1);
      const updClip = this.db.prepare('UPDATE clips SET match_id = ? WHERE id = ?');
      const updMrk = this.db.prepare('UPDATE markers SET match_id = ? WHERE clip_id = ?');
      const updSpan = this.db.prepare('UPDATE match_spans SET match_id = ? WHERE match_id = ? AND clip_id = ?');
      let runningOffsetMs = Math.round((baseOutSec - secondStart) * 1000);
      let ord = 1;
      for (const tc of trailingClips) {
        const tcId = String(tc.id);
        const tcDurMs = Math.max(0, Math.round(Number(tc.duration_sec ?? 0) * 1000));
        updClip.run(secondMatch.id, tcId);
        updMrk.run(secondMatch.id, tcId);
        const movedSpan = updSpan.run(secondMatch.id, matchId, tcId);
        if (Number(movedSpan.changes ?? 0) === 0 && tcDurMs > 0) {
          this.createMatchSpan({
            match_id: secondMatch.id,
            clip_id: tcId,
            source_in_ms: 0,
            source_out_ms: tcDurMs,
            match_offset_ms: runningOffsetMs,
            ordinal: ord,
            origin,
            locked: origin === 'manual',
          });
        }
        runningOffsetMs += tcDurMs;
        ord += 1;
      }
      this.recomputeMatchClipOffsets(matchId);
      this.recomputeMatchClipOffsets(secondMatch.id);
      this.refreshMatchAggregates(matchId);
      this.refreshMatchAggregates(secondMatch.id);
    }

    const s1 = this.getMatchSummary(matchId);
    const s2 = this.getMatchSummary(secondMatch.id);
    if (!s1 || !s2) return null;
    return { firstMatch: s1, secondMatch: s2 };
  }

  private mapMatchSpan(row: Record<string, unknown>): MatchSpanRecord {
    return {
      id: String(row.id),
      match_id: String(row.match_id),
      clip_id: String(row.clip_id),
      source_in_ms: Number(row.source_in_ms ?? 0),
      source_out_ms: Number(row.source_out_ms ?? 0),
      match_offset_ms: Number(row.match_offset_ms ?? 0),
      ordinal: Number(row.ordinal ?? 0),
      origin: (String(row.origin || 'backfill') as MatchSpanRecord['origin']),
      confidence: Number(row.confidence ?? 1.0),
      locked: Boolean(Number(row.locked ?? 0)),
    };
  }

  // ---- v7.0 Persistent Reel Drafts ----

  saveReelDraft(input: {
    id?: string;
    title: string;
    scope: ReelScope;
    mix?: AudioMixConfig | null;
    items: Array<{
      id?: string;
      clip_id: string;
      start_ms: number;
      end_ms: number;
      favorite_id?: string | null;
      event_id?: string | null;
      label: string;
      source_kind?: 'favorite' | 'suggested' | 'custom';
    }>;
  }): ReelDraftRecord {
    const id = input.id ?? makeId('drf');
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO reel_drafts (id, title, scope_json, mix_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           scope_json = excluded.scope_json,
           mix_json = excluded.mix_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.title.trim() || 'Untitled Reel',
        JSON.stringify(input.scope),
        input.mix ? JSON.stringify(input.mix) : null,
        nowIso,
      );

    this.db.prepare('DELETE FROM reel_items WHERE draft_id = ?').run(id);
    const ins = this.db.prepare(
      `INSERT INTO reel_items (
        id, draft_id, clip_id, start_ms, end_ms, ordinal, favorite_id, event_id, label, source_kind
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    input.items.forEach((item, idx) => {
      // Only insert if clip exists
      const exists = this.db.prepare('SELECT 1 FROM clips WHERE id = ?').get(item.clip_id);
      if (!exists) return;
      ins.run(
        item.id ?? makeId('rit'),
        id,
        item.clip_id,
        Math.max(0, Math.round(item.start_ms)),
        Math.max(500, Math.round(item.end_ms)),
        idx,
        item.favorite_id ?? null,
        item.event_id ?? null,
        item.label || 'Clip Moment',
        item.source_kind ?? 'custom',
      );
    });

    return this.getReelDraft(id)!;
  }

  getReelDraft(id: string): ReelDraftRecord | null {
    const row = this.db.prepare('SELECT * FROM reel_drafts WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const itemRows = this.db
      .prepare(
        `SELECT ri.*, c.title AS clip_title, c.match_id AS match_id
         FROM reel_items ri
         LEFT JOIN clips c ON ri.clip_id = c.id
         WHERE ri.draft_id = ?
         ORDER BY ri.ordinal ASC`,
      )
      .all(id) as Array<Record<string, unknown>>;

    let scope: ReelScope = { sources: ['favorites', 'suggested'] };
    try {
      scope = JSON.parse(String(row.scope_json)) as ReelScope;
    } catch {
      // fallback
    }
    let mix: AudioMixConfig | null = null;
    if (row.mix_json) {
      try {
        mix = JSON.parse(String(row.mix_json)) as AudioMixConfig;
      } catch {
        mix = null;
      }
    }

    const items: ReelDraftItemRecord[] = itemRows.map((r) => ({
      id: String(r.id),
      draft_id: String(r.draft_id),
      clip_id: String(r.clip_id),
      start_ms: Number(r.start_ms ?? 0),
      end_ms: Number(r.end_ms ?? 0),
      ordinal: Number(r.ordinal ?? 0),
      favorite_id: r.favorite_id ? String(r.favorite_id) : null,
      event_id: r.event_id ? String(r.event_id) : null,
      label: String(r.label ?? ''),
      match_id: r.match_id ? String(r.match_id) : null,
      clip_title: r.clip_title ? String(r.clip_title) : null,
      source_kind: (String(r.source_kind || 'custom') as ReelDraftItemRecord['source_kind']),
    }));

    return {
      id: String(row.id),
      title: String(row.title),
      scope,
      mix,
      updated_at: String(row.updated_at),
      items,
    };
  }

  listReelDrafts(limit = 20): ReelDraftRecord[] {
    const rows = this.db
      .prepare('SELECT id FROM reel_drafts ORDER BY updated_at DESC LIMIT ?')
      .all(Math.min(500, Math.max(1, limit))) as Array<{ id: string }>;
    return rows
      .map((r) => this.getReelDraft(r.id))
      .filter((d): d is ReelDraftRecord => Boolean(d));
  }

  deleteReelDraft(id: string): boolean {
    const res = this.db.prepare('DELETE FROM reel_drafts WHERE id = ?').run(id);
    return Number(res.changes ?? 0) > 0;
  }

  // ---- v7.0 Online SQLite Snapshot Backup (safe while WAL DB is live) ----

  /** Writes a complete copy of the library to `destPath` while it is in use, or nothing at all when it is stopped. */
  async copyTo(destPath: string, shouldStop?: () => boolean): Promise<void> {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const tmpPath = `${destPath}.tmp`;
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
    const sqliteMod = (await import('node:sqlite')) as unknown as {
      backup?: (db: DatabaseSync, destination: string, options?: { progress: () => void }) => Promise<number>;
    };
    if (typeof sqliteMod.backup === 'function') {
      try {
        await sqliteMod.backup(this.db, tmpPath, {
          progress: () => {
            if (shouldStop?.()) throw new Error('A game was opened.');
          },
        });
      } catch (err) {
        for (const part of ['', '-journal']) fs.rmSync(tmpPath + part, { force: true });
        throw err;
      }
    } else {
      // Fallback: VACUUM INTO creates a clean transactional online snapshot in SQLite >= 3.27
      const escaped = tmpPath.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escaped}'`);
    }
    fs.renameSync(tmpPath, destPath);
  }

  async createOnlineBackup(
    destPath: string,
    appVersion = APP_VERSION,
  ): Promise<StorageBackupRecord> {
    await this.copyTo(destPath);

    const hash = crypto.createHash('sha256').update(fs.readFileSync(destPath)).digest('hex');
    const counts = {
      matches: Number((this.db.prepare('SELECT COUNT(*) AS c FROM matches').get() as { c?: number })?.c ?? 0),
      clips: Number((this.db.prepare('SELECT COUNT(*) AS c FROM clips').get() as { c?: number })?.c ?? 0),
      favorites: Number((this.db.prepare('SELECT COUNT(*) AS c FROM favorites').get() as { c?: number })?.c ?? 0),
      markers: Number((this.db.prepare('SELECT COUNT(*) AS c FROM markers').get() as { c?: number })?.c ?? 0),
    };
    const id = makeId('bkp');
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO backup_manifest (id, schema_version, app_version, path, sha256, created_at, verified_at, counts_json)
         VALUES (?, 7, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, appVersion, destPath, hash, nowIso, nowIso, JSON.stringify(counts));

    return {
      id,
      schema_version: 7,
      app_version: appVersion,
      path: destPath,
      sha256: hash,
      created_at: nowIso,
      verified_at: nowIso,
      counts_json: JSON.stringify(counts),
    };
  }

  listBackups(limit = 20): StorageBackupRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM backup_manifest ORDER BY created_at DESC LIMIT ?')
      .all(Math.min(100, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      schema_version: Number(r.schema_version ?? 7),
      app_version: String(r.app_version ?? APP_VERSION),
      path: String(r.path),
      sha256: String(r.sha256),
      created_at: String(r.created_at),
      verified_at: r.verified_at ? String(r.verified_at) : null,
      counts_json: String(r.counts_json ?? '{}'),
    }));
  }

  // ---- v8.8.0 Independent Sidecar Webcam Recordings ----

  insertWebcamSidecar(input: {
    id?: string;
    match_id: string;
    segment_index?: number;
    file_path: string;
    started_at: string;
    offset_sec?: number;
    duration_sec?: number;
    size_bytes?: number;
    status?: WebcamSidecarStatus;
    created_at?: string;
  }): WebcamSidecarRecord {
    const id = input.id ?? makeId('wsc');
    const createdAt = input.created_at ?? new Date().toISOString();
    const segmentIndex = Math.max(0, Math.round(Number(input.segment_index ?? 0)));
    const offsetSec = Number.isFinite(input.offset_sec) ? Math.max(0, Number(input.offset_sec)) : 0;
    const durationSec = Number.isFinite(input.duration_sec) ? Math.max(0, Number(input.duration_sec)) : 0;
    const sizeBytes = Number.isFinite(input.size_bytes) ? Math.max(0, Math.round(Number(input.size_bytes))) : 0;
    const status: WebcamSidecarStatus = input.status ?? 'recording';

    this.db
      .prepare(
        `INSERT INTO webcam_sidecars (
          id, match_id, segment_index, file_path, started_at, offset_sec, duration_sec, size_bytes, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.match_id,
        segmentIndex,
        input.file_path,
        input.started_at,
        offsetSec,
        durationSec,
        sizeBytes,
        status,
        createdAt,
      );

    return this.getWebcamSidecar(id)!;
  }

  updateWebcamSidecar(
    id: string,
    patch: Partial<
      Pick<
        WebcamSidecarRecord,
        'segment_index' | 'file_path' | 'started_at' | 'offset_sec' | 'duration_sec' | 'size_bytes' | 'status'
      >
    >,
  ): WebcamSidecarRecord | null {
    const existing = this.getWebcamSidecar(id);
    if (!existing) return null;

    const sets: string[] = [];
    const params: Array<string | number> = [];

    if (patch.segment_index !== undefined && Number.isFinite(patch.segment_index)) {
      sets.push('segment_index = ?');
      params.push(Math.max(0, Math.round(patch.segment_index)));
    }
    if (patch.file_path !== undefined) {
      sets.push('file_path = ?');
      params.push(patch.file_path);
    }
    if (patch.started_at !== undefined) {
      sets.push('started_at = ?');
      params.push(patch.started_at);
    }
    if (patch.offset_sec !== undefined && Number.isFinite(patch.offset_sec)) {
      sets.push('offset_sec = ?');
      params.push(Math.max(0, patch.offset_sec));
    }
    if (patch.duration_sec !== undefined && Number.isFinite(patch.duration_sec)) {
      sets.push('duration_sec = ?');
      params.push(Math.max(0, patch.duration_sec));
    }
    if (patch.size_bytes !== undefined && Number.isFinite(patch.size_bytes)) {
      sets.push('size_bytes = ?');
      params.push(Math.max(0, Math.round(patch.size_bytes)));
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }

    if (sets.length > 0) {
      params.push(id);
      this.db.prepare(`UPDATE webcam_sidecars SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    }

    return this.getWebcamSidecar(id);
  }

  listWebcamSidecarsForMatch(matchId: string): WebcamSidecarRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM webcam_sidecars
         WHERE match_id = ?
         ORDER BY segment_index ASC, started_at ASC, id ASC`,
      )
      .all(matchId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWebcamSidecar(r));
  }

  getWebcamSidecar(id: string): WebcamSidecarRecord | null {
    const row = this.db.prepare('SELECT * FROM webcam_sidecars WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWebcamSidecar(row) : null;
  }

  deleteWebcamSidecarsForMatch(matchId: string): number {
    const res = this.db.prepare('DELETE FROM webcam_sidecars WHERE match_id = ?').run(matchId);
    return Number(res.changes ?? 0);
  }

  private mapWebcamSidecar(row: Record<string, unknown>): WebcamSidecarRecord {
    const rawStatus = String(row.status ?? 'recording');
    const status: WebcamSidecarStatus =
      rawStatus === 'completed' || rawStatus === 'failed' ? rawStatus : 'recording';
    return {
      id: String(row.id),
      match_id: String(row.match_id),
      segment_index: Number(row.segment_index ?? 0),
      file_path: String(row.file_path ?? ''),
      started_at: String(row.started_at ?? ''),
      offset_sec: Number(row.offset_sec ?? 0),
      duration_sec: Number(row.duration_sec ?? 0),
      size_bytes: Number(row.size_bytes ?? 0),
      status,
      created_at: String(row.created_at ?? ''),
    };
  }
}
