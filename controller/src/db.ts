import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_FOUR_TRACK_AUDIO } from './capture/backend.js';
import {
  clusterOrphanClips,
  lookupCanonicalMapForGame,
  lookupCanonicalOw2Map,
  resolveClipStartMs,
} from './services/matchLibrary.js';
import type {
  AnalysisJobKind,
  AnalysisJobRecord,
  AnalysisJobStatus,
  AudioMixConfig,
  AudioTrackMeta,
  CaptureMode,
  ClipRecord,
  ClipSourceType,
  ExportPreset,
  ExportRecord,
  ExportStatus,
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
  MatchStatus,
  MatchSummary,
  ScanStatus,
  ScannerHighlightMode,
  SessionRecord,
  SessionStatus,
  StreamTarget,
  ZeroFrameSettings,
} from './types.js';

export function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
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
    mode: 'competitive_replay',
    replaySeconds: 120,
    maxStorageGb: 30,
    obsWsUrl: process.env.OBS_WS_URL || 'ws://127.0.0.1:4455',
    obsWsPassword: process.env.OBS_WS_PASSWORD || '',
    clipsDir: defaultClipsDir,
    hypeThresholdDb: 12,
    hypeBaselineSec: 20,
    hypeMinMs: 120,
    hypeCooldownSec: 8,
    hypeAftermathSec: 8,
    streamTarget: 'twitch',
    lanSrtHost: '192.168.1.50',
    lanSrtPort: 9998,
    lanSrtBitrateKbps: 30000,
    streamKitUrl: process.env.STREAMKIT_URL || 'http://127.0.0.1:4246',
    streamKitSyncEnabled: false,
    gameWatcherEnabled: true,
    autoScanOnExit: true,
    maxFpsSuspendOcrInMatch: false,
    playerName: '',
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
  };
}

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
    this.initSchema();
    this.seedDefaultSettings();
  }

  isOpen(): boolean {
    return !this.closed;
  }

  close(): void {
    if (this.closed) return;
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

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_clips_match ON clips(match_id, match_offset_sec);
      CREATE INDEX IF NOT EXISTS idx_markers_match ON markers(match_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_markers_dedupe ON markers(clip_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
    `);
  }

  private seedDefaultSettings(): void {
    const defaults = getDefaultSettings();
    const stmt = this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
    for (const [key, val] of Object.entries(defaults)) {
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
      replaySeconds: num('replaySeconds', defaults.replaySeconds),
      maxStorageGb: num('maxStorageGb', defaults.maxStorageGb),
      obsWsUrl: str('obsWsUrl', defaults.obsWsUrl),
      obsWsPassword: str('obsWsPassword', defaults.obsWsPassword),
      clipsDir: str('clipsDir', defaults.clipsDir),
      hypeThresholdDb: num('hypeThresholdDb', defaults.hypeThresholdDb),
      hypeBaselineSec: num('hypeBaselineSec', defaults.hypeBaselineSec),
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
      playerName: str('playerName', defaults.playerName ?? ''),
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
  }): ClipRecord {
    const id = input.id ?? makeId('clip');
    const createdAt = input.created_at ?? new Date().toISOString();
    const audioTracks = input.audio_tracks ?? DEFAULT_FOUR_TRACK_AUDIO;
    const cleanTags = normalizeClipTags(input.tags ?? []);

    this.db
      .prepare(
        `INSERT INTO clips (
          id, session_id, match_id, match_offset_sec, tracks_probed, title, game, source_type, file_path,
          duration_sec, width, height, fps, codec, audio_tracks_json,
          size_bytes, pinned, reviewed, tags_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        input.file_path,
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
      );

    if (input.session_id) {
      this.refreshSessionAggregates(input.session_id);
    }
    if (input.match_id) {
      this.refreshMatchAggregates(input.match_id);
    }
    return this.getClip(id)!;
  }

  getClip(id: string, includeMarkers = true): ClipRecord | null {
    const row = this.db.prepare('SELECT * FROM clips WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const clip = this.mapClip(row);
    if (includeMarkers) {
      clip.markers = this.listMarkers({ clipId: clip.id });
    }
    return clip;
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
    }>,
  ): ClipRecord | null {
    const existing = this.getClip(id, false);
    if (!existing) return null;

    const nextTags = patch.tags !== undefined ? normalizeClipTags(patch.tags) : existing.tags;
    const nextAudioTracks = patch.audio_tracks ?? existing.audio_tracks;
    const nextMatchId = patch.match_id !== undefined ? patch.match_id : (existing.match_id ?? null);
    const nextOffset =
      patch.match_offset_sec !== undefined ? patch.match_offset_sec : (existing.match_offset_sec ?? 0);
    const nextTracksProbed =
      patch.tracks_probed !== undefined ? patch.tracks_probed : Boolean(existing.tracks_probed);

    this.db
      .prepare(
        `UPDATE clips
         SET title = ?, file_path = ?, pinned = ?, reviewed = ?, tags_json = ?,
             size_bytes = ?, duration_sec = ?, width = ?, height = ?, fps = ?,
             codec = ?, audio_tracks_json = ?, match_id = ?, match_offset_sec = ?, tracks_probed = ?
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
        id,
      );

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

  deleteMatch(id: string): { deleted: boolean; clipIds: string[] } {
    const match = this.getMatch(id);
    if (!match) return { deleted: false, clipIds: [] };
    const clipRows = this.db
      .prepare('SELECT id, session_id FROM clips WHERE match_id = ?')
      .all(id) as Array<{ id: string; session_id: string | null }>;
    const clipIds = clipRows.map((r) => r.id);
    const sessionIds = new Set<string>(
      clipRows.map((r) => r.session_id).filter((s): s is string => Boolean(s)),
    );
    if (match.session_id) sessionIds.add(match.session_id);

    this.db.prepare('DELETE FROM analysis_jobs WHERE match_id = ?').run(id);
    this.db.prepare('DELETE FROM markers WHERE match_id = ?').run(id);
    this.db.prepare('DELETE FROM clips WHERE match_id = ?').run(id);
    this.db.prepare('DELETE FROM matches WHERE id = ?').run(id);

    for (const sid of sessionIds) {
      this.refreshSessionAggregates(sid);
    }
    return { deleted: true, clipIds };
  }

  listPurgeableSegments(): Array<ClipRecord & { session_scan_status: string | null }> {
    const rows = this.db
      .prepare(
        `SELECT c.*, s.scan_status AS session_scan_status
         FROM clips c
         LEFT JOIN sessions s ON c.session_id = s.id
         WHERE c.source_type = 'segment' AND c.pinned = 0
         ORDER BY
           CASE WHEN c.reviewed = 1 OR s.scan_status = 'completed' THEN 0 ELSE 1 END ASC,
           c.created_at ASC`,
      )
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      ...this.mapClip(r),
      session_scan_status: r.session_scan_status ? String(r.session_scan_status) : null,
    }));
  }

  getTotalClipBytes(): { usedBytes: number; pinnedCount: number; segmentCount: number } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(size_bytes), 0) AS used_bytes,
           SUM(CASE WHEN pinned = 1 THEN 1 ELSE 0 END) AS pinned_count,
           SUM(CASE WHEN source_type = 'segment' THEN 1 ELSE 0 END) AS segment_count
         FROM clips`,
      )
      .get() as
      | { used_bytes: number | null; pinned_count: number | null; segment_count: number | null }
      | undefined;

    return {
      usedBytes: Number(row?.used_bytes ?? 0),
      pinnedCount: Number(row?.pinned_count ?? 0),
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
        const canonical = patch.map_name ? lookupCanonicalOw2Map(patch.map_name) : null;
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
             label_source = ?, notes = ?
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
        id,
      );

    return this.getMatch(id);
  }

  refreshMatchAggregates(matchId: string): void {
    const match = this.getMatch(matchId);
    if (!match) return;
    const rows = this.db
      .prepare('SELECT id, file_path, created_at, duration_sec FROM clips WHERE match_id = ?')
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
      });
      const dur = Math.max(0, Number(r.duration_sec ?? 0));
      minStart = Math.min(minStart, startMs);
      maxEnd = Math.max(maxEnd, startMs + dur * 1000);
      totalClipDur += dur;
    }

    const wallSec = maxEnd > minStart ? (maxEnd - minStart) / 1000 : totalClipDur;
    const durationSec = Number(Math.max(totalClipDur, Math.min(wallSec, totalClipDur * 1.4)).toFixed(1));
    const startedAt = Number.isFinite(minStart) ? new Date(minStart).toISOString() : match.started_at;
    const endedAt = maxEnd > 0 ? new Date(maxEnd).toISOString() : match.ended_at;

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

    this.db.prepare('UPDATE clips SET match_id = ? WHERE match_id = ?').run(targetMatchId, sourceMatchId);
    this.db.prepare('UPDATE markers SET match_id = ? WHERE match_id = ?').run(targetMatchId, sourceMatchId);
    this.db.prepare('DELETE FROM matches WHERE id = ?').run(sourceMatchId);
    this.recomputeMatchClipOffsets(targetMatchId);
    this.refreshMatchAggregates(targetMatchId);
    return this.getMatch(targetMatchId);
  }

  private recomputeMatchClipOffsets(matchId: string): void {
    const rows = this.db
      .prepare('SELECT id, file_path, created_at, duration_sec FROM clips WHERE match_id = ?')
      .all(matchId) as Array<Record<string, unknown>>;
    const timed = rows
      .map((r) => ({
        id: String(r.id),
        startMs: resolveClipStartMs({
          file_path: String(r.file_path ?? ''),
          created_at: String(r.created_at ?? ''),
          duration_sec: Number(r.duration_sec ?? 0),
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

  private hydrateMatchSummaries(matches: MatchRecord[]): MatchSummary[] {
    if (matches.length === 0) return [];

    const mIds = matches.map((m) => m.id);
    const placeholders = mIds.map(() => '?').join(', ');
    const clipRows = this.db
      .prepare(`SELECT * FROM clips WHERE match_id IN (${placeholders}) ORDER BY match_offset_sec ASC, created_at ASC`)
      .all(...mIds) as Array<Record<string, unknown>>;

    const clips = clipRows.map((r) => this.mapClip(r));
    if (clips.length > 0) {
      const cPlaceholders = clips.map(() => '?').join(', ');
      const markerRows = this.db
        .prepare(`SELECT * FROM markers WHERE clip_id IN (${cPlaceholders}) ORDER BY timestamp_sec ASC`)
        .all(...clips.map((c) => c.id)) as Array<Record<string, unknown>>;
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
      for (const c of clips) c.markers = markersByClip.get(c.id) ?? [];
    }

    const clipsByMatch = new Map<string, ClipRecord[]>();
    for (const clip of clips) {
      if (!clip.match_id) continue;
      let bucket = clipsByMatch.get(clip.match_id);
      if (!bucket) {
        bucket = [];
        clipsByMatch.set(clip.match_id, bucket);
      }
      bucket.push(clip);
    }

    const summaries: MatchSummary[] = [];
    const kindPriority: Record<MarkerKind, number> = {
      ace: 8,
      potg: 7,
      clutch: 7,
      multikill: 6,
      bookmark: 5,
      victory: 5,
      defeat: 4,
      laugh: 4,
      rage: 4,
      hype: 3,
      spike_plant: 3,
      kill: 2,
      round_start: 1,
      death: 1,
    };

    for (const match of matches) {
      const mClips = (clipsByMatch.get(match.id) ?? []).sort(
        (a, b) =>
          (a.match_offset_sec ?? 0) - (b.match_offset_sec ?? 0) ||
          Date.parse(a.created_at) - Date.parse(b.created_at),
      );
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
        ace: 0,
        bookmark: 0,
        total: 0,
      };

      let bestClip: ClipRecord | null = mClips[0] ?? null;
      let bestPriority = -1;
      let bestMarkerSec = bestClip ? Math.min(10, Math.max(1, bestClip.duration_sec * 0.25)) : 0;

      for (const clip of mClips) {
        for (const m of clip.markers ?? []) {
          if (m.dismissed || m.review_state === 'rejected') continue;
          if (m.kind in counts) {
            counts[m.kind] += 1;
          }
          if (m.kind !== 'death' && m.kind !== 'round_start') counts.total += 1;
          const prio = kindPriority[m.kind] ?? 1;
          if (prio > bestPriority) {
            bestPriority = prio;
            bestClip = clip;
            bestMarkerSec = Number(Math.max(0.5, m.timestamp_sec).toFixed(1));
          }
        }
      }

      const totalSizeBytes = mClips.reduce((s, c) => s + (c.size_bytes || 0), 0);
      const totalClipDuration = mClips.reduce((s, c) => s + (c.duration_sec || 0), 0);
      const durationSec = match.duration_sec > 0 ? match.duration_sec : Number(totalClipDuration.toFixed(1));
      const hasPinned = mClips.some((c) => c.pinned);

      summaries.push({
        ...match,
        duration_sec: durationSec,
        clip_count: mClips.length,
        total_size_bytes: totalSizeBytes,
        has_pinned: hasPinned,
        highlight_count: counts.total,
        marker_counts: counts,
        hero_clip_id: bestClip?.id ?? null,
        hero_thumb_sec: Number(bestMarkerSec.toFixed(1)),
        clips: mClips,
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
    // Auto-cluster any newly scanned / legacy orphan clips into Match parents seamlessly
    const orphanCountRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM clips WHERE match_id IS NULL')
      .get() as { cnt?: number } | undefined;
    if (Number(orphanCountRow?.cnt ?? 0) > 0) {
      this.backfillOrphanMatches();
    }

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
      if (sort === 'longest') return b.duration_sec - a.duration_sec || Date.parse(b.started_at) - Date.parse(a.started_at);
      if (sort === 'highlights') return b.highlight_count - a.highlight_count || Date.parse(b.started_at) - Date.parse(a.started_at);
      if (sort === 'largest') return b.total_size_bytes - a.total_size_bytes || Date.parse(b.started_at) - Date.parse(a.started_at);
      return Date.parse(b.started_at) - Date.parse(a.started_at);
    });

    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 300);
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
    };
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
  }): ExportRecord {
    const id = input.id ?? makeId('exp');
    const createdAt = input.created_at ?? new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO exports (
          id, clip_id, preset, output_path, status,
          target_mb, actual_mb, video_kbps, resolution, fps,
          audio_mix_json, created_at, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      .prepare('UPDATE exports SET status = ?, actual_mb = ?, error = ? WHERE id = ?')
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
}
