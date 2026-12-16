import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type { ZeroFrameDB } from '../db.js';
import { resolveFfmpegBinary } from '../services/binaryResolver.js';
import type { ClipRecord, GameId } from '../types.js';
import { ensureLabSchema } from './labDb.js';

/**
 * Crosshair Truth — STRICTLY OFFLINE. Analyzes finished VOD files only and refuses to run
 * (before touching the disk or FFmpeg) while any competitive game is active.
 */

export const CROSSHAIR_FOV_PRESETS: Record<string, number> = {
  overwatch2: 103,
  valorant: 103,
  the_finals: 100,
};

export function defaultFovForGame(game: GameId | string): number {
  return CROSSHAIR_FOV_PRESETS[game] ?? 103;
}

// ───────────────────────── geometry ─────────────────────────

export interface PixelOffsetInput {
  dxPx: number;
  dyPx: number;
  widthPx: number;
  heightPx: number;
  horizontalFovDeg: number;
}

export interface AngularOffset {
  yawDeg: number;
  pitchDeg: number;
  totalDeg: number;
  focalPx: number;
}

const RAD2DEG = 180 / Math.PI;

/**
 * Pinhole-camera conversion of a screen-space offset from the crosshair (screen centre)
 * to an angular error. focalPx = (width/2) / tan(hFov/2); yaw = atan2(dx, f); pitch = atan2(dy, f).
 * totalDeg is the exact great-circle-free pinhole angle atan2(hypot(dx,dy), f).
 */
export function pixelOffsetToDegrees(input: PixelOffsetInput): AngularOffset {
  const { dxPx, dyPx, widthPx, heightPx, horizontalFovDeg } = input;
  if (!(widthPx > 0) || !(heightPx > 0)) throw new Error('widthPx/heightPx must be positive');
  if (!(horizontalFovDeg > 0 && horizontalFovDeg < 180)) throw new Error('horizontalFovDeg must be in (0, 180)');
  const focalPx = widthPx / 2 / Math.tan((horizontalFovDeg * Math.PI) / 360);
  return {
    yawDeg: Math.atan2(dxPx, focalPx) * RAD2DEG,
    pitchDeg: Math.atan2(dyPx, focalPx) * RAD2DEG,
    totalDeg: Math.atan2(Math.hypot(dxPx, dyPx), focalPx) * RAD2DEG,
    focalPx,
  };
}

// ───────────────────────── aggregation ─────────────────────────

export interface CrosshairEngagement {
  timestampSec: number;
  /** Enemy-visible → first-shot, ms. Null when the shot onset could not be measured. */
  reactionMs: number | null;
  /** Enemy centroid offset from screen centre (+x right, +y down), in pixels. */
  dxPx: number;
  dyPx: number;
  widthPx: number;
  heightPx: number;
  horizontalFovDeg: number;
}

export interface EngagementBreakdown {
  timestampSec: number;
  reactionMs: number | null;
  placementErrDeg: number;
  yawDeg: number;
  pitchDeg: number;
  angleLabel: string;
}

export interface CrosshairTruthSummary {
  sampleCount: number;
  avgReactionMs: number | null;
  medianReactionMs: number | null;
  avgPlacementErrDeg: number | null;
  worstAngleLabel: string | null;
  engagements: EngagementBreakdown[];
}

export function describeAngle(yawDeg: number, pitchDeg: number): string {
  const h = Math.abs(yawDeg) < 0.25 ? '' : yawDeg < 0 ? 'left' : 'right';
  // Screen y grows downward: negative pitch = enemy above the crosshair.
  const v = Math.abs(pitchDeg) < 0.25 ? '' : pitchDeg < 0 ? 'above' : 'below';
  const dir = [v, h].filter(Boolean).join('-') || 'on-target';
  return dir;
}

function round(n: number, dp = 1): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function analyzeCrosshairEngagementFrames(engagements: readonly CrosshairEngagement[]): CrosshairTruthSummary {
  if (engagements.length === 0) {
    return {
      sampleCount: 0,
      avgReactionMs: null,
      medianReactionMs: null,
      avgPlacementErrDeg: null,
      worstAngleLabel: null,
      engagements: [],
    };
  }
  const breakdown: EngagementBreakdown[] = engagements.map((e) => {
    const a = pixelOffsetToDegrees(e);
    return {
      timestampSec: e.timestampSec,
      reactionMs: e.reactionMs == null ? null : Math.round(e.reactionMs),
      placementErrDeg: round(a.totalDeg, 2),
      yawDeg: round(a.yawDeg, 2),
      pitchDeg: round(a.pitchDeg, 2),
      angleLabel: describeAngle(a.yawDeg, a.pitchDeg),
    };
  });
  const reactions = breakdown.map((b) => b.reactionMs).filter((r): r is number => r != null);
  const worst = breakdown.reduce((w, b) => (b.placementErrDeg > w.placementErrDeg ? b : w), breakdown[0]);
  return {
    sampleCount: breakdown.length,
    avgReactionMs: reactions.length ? Math.round(reactions.reduce((s, r) => s + r, 0) / reactions.length) : null,
    medianReactionMs: reactions.length ? Math.round(median(reactions)) : null,
    avgPlacementErrDeg: round(breakdown.reduce((s, b) => s + b.placementErrDeg, 0) / breakdown.length, 2),
    worstAngleLabel: `${worst.angleLabel} ${worst.placementErrDeg.toFixed(1)}°`,
    engagements: breakdown,
  };
}

// ───────────────────────── pixel/audio detectors ─────────────────────────

/**
 * Finds enemy-outline (red highlight) pixels in an RGB24 frame; returns the centroid offset from centre.
 * On real VOD frames (>= 160x90) applies a center engagement ROI + HUD mask by default so Valorant/OW2
 * red portraits, scoreboards, killfeeds, and bottom ability HUDs are never measured as enemies.
 */
export function detectEnemyOffset(
  rgb: Uint8Array,
  width: number,
  height: number,
  minPixels = 12,
  opts?: { centerRoi?: boolean },
): { dxPx: number; dyPx: number; pixels: number } | null {
  const useRoi = opts?.centerRoi ?? (width >= 160 && height >= 90);
  const xMin = useRoi ? Math.floor(width * 0.2) : 0;
  const xMax = useRoi ? Math.ceil(width * 0.8) : width;
  const yMin = useRoi ? Math.floor(height * 0.16) : 0;
  const yMax = useRoi ? Math.ceil(height * 0.82) : height;
  // Extra top-right killfeed exclusion on real VODs
  const kfX = Math.floor(width * 0.72);
  const kfY = Math.ceil(height * 0.30);

  let n = 0;
  let sx = 0;
  let sy = 0;
  for (let y = yMin; y < yMax; y += 1) {
    for (let x = xMin; x < xMax; x += 1) {
      if (useRoi && x >= kfX && y < kfY) continue;
      const i = (y * width + x) * 3;
      const r = rgb[i];
      const g = rgb[i + 1];
      const b = rgb[i + 2];
      if (r > 200 && g < 70 && b < 70) {
        n += 1;
        sx += x;
        sy += y;
      }
    }
  }
  if (n < minPixels) return null;
  return { dxPx: sx / n - (width - 1) / 2, dyPx: sy / n - (height - 1) / 2, pixels: n };
}

/** First gunfire onset (seconds from start of the buffer): 10ms RMS jumping well above the median floor. */
export function detectGunfireOnsetSec(pcm: Int16Array, sampleRate: number): number | null {
  const win = Math.max(1, Math.floor(sampleRate * 0.01));
  const rms: number[] = [];
  for (let i = 0; i + win <= pcm.length; i += win) {
    let acc = 0;
    for (let k = 0; k < win; k += 1) acc += pcm[i + k] * pcm[i + k];
    rms.push(Math.sqrt(acc / win));
  }
  if (rms.length < 4) return null;
  const floor = Math.max(median(rms), 200);
  for (let i = 0; i < rms.length; i += 1) {
    if (rms[i] > floor * 4 && rms[i] > 2500) return (i * win) / sampleRate;
  }
  return null;
}

// ───────────────────────── offline VOD analyzer ─────────────────────────

export interface CrosshairIO {
  /** RGB24 frame at `sec`, scaled to widthxheight; null when unavailable. */
  grabFrame(file: string, sec: number, width: number, height: number): Promise<Uint8Array | null>;
  /** Mono s16 PCM from Track 2 (game audio). */
  extractGameAudio(file: string, startSec: number, durSec: number, sampleRate: number): Promise<Int16Array | null>;
}

function runBinary(args: string[], timeoutMs = 20_000): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const child = execFile(
      resolveFfmpegBinary(),
      args,
      { windowsHide: true, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout) => resolve(err ? null : (stdout as unknown as Buffer)),
    );
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      /* best-effort */
    }
  });
}

export const defaultCrosshairIO: CrosshairIO = {
  async grabFrame(file, sec, width, height) {
    const buf = await runBinary([
      '-hide_banner', '-loglevel', 'error', '-ss', Math.max(0, sec).toFixed(3), '-i', file,
      '-frames:v', '1', '-vf', `scale=${width}:${height}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ]);
    return buf && buf.length >= width * height * 3 ? new Uint8Array(buf.buffer, buf.byteOffset, width * height * 3) : null;
  },
  async extractGameAudio(file, startSec, durSec, sampleRate) {
    const buf = await runBinary([
      '-hide_banner', '-loglevel', 'error', '-ss', Math.max(0, startSec).toFixed(3), '-t', durSec.toFixed(3),
      '-i', file, '-map', '0:a:1', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', 'pipe:1',
    ]);
    if (!buf || buf.length < 2) return null;
    const copy = Buffer.from(buf);
    return new Int16Array(copy.buffer, copy.byteOffset, Math.floor(copy.length / 2));
  },
};

export type CrosshairAnalyzeStatus = 'OK' | 'NO_ENGAGEMENTS' | 'REFUSED_GAME_ACTIVE' | 'MEDIA_MISSING';

export interface CrosshairAnalyzeResult extends CrosshairTruthSummary {
  status: CrosshairAnalyzeStatus;
  clipId: string;
  game: GameId;
  fovDeg: number;
  metricId: string | null;
  experimental: true;
  message?: string;
}

const FRAME_W = 320;
const FRAME_H = 180;
const PROBE_OFFSETS_SEC = [1.2, 0.9, 0.6, 0.3, 0.1];
const AUDIO_RATE = 16_000;

export async function analyzeClipCrosshairTruth(args: {
  db: ZeroFrameDB;
  clip: ClipRecord;
  fovDeg?: number;
  isGameActive: boolean | (() => boolean);
  io?: CrosshairIO;
  fileExists?: (p: string) => boolean;
  nowIso?: string;
}): Promise<CrosshairAnalyzeResult> {
  const { db, clip } = args;
  const fovDeg = args.fovDeg && args.fovDeg > 0 && args.fovDeg < 180 ? args.fovDeg : defaultFovForGame(clip.game);
  const base = { clipId: clip.id, game: clip.game, fovDeg, metricId: null as string | null, experimental: true as const };
  const empty = analyzeCrosshairEngagementFrames([]);

  const checkActive = () => (typeof args.isGameActive === 'function' ? args.isGameActive() : args.isGameActive);
  // STRICT ANTI-CHEAT INVARIANT — checked first, before any file or FFmpeg access.
  if (checkActive()) {
    return { ...base, ...empty, status: 'REFUSED_GAME_ACTIVE', message: 'Crosshair Truth is offline-only and refuses to run while a game is active.' };
  }
  const exists = args.fileExists ?? ((p: string) => !!p && fsExists(p));
  if (!clip.file_path || !exists(clip.file_path)) {
    return { ...base, ...empty, status: 'MEDIA_MISSING', message: 'Clip media file is not available on disk.' };
  }

  const io = args.io ?? defaultCrosshairIO;
  // Never count unaccepted audio/sonar suggestions as confirmed kills (P0-2)
  const markers = db
    .listMarkers({ clipId: clip.id })
    .filter(
      (m) =>
        !m.dismissed &&
        (m.kind === 'kill' || m.kind === 'multikill') &&
        ((m.source !== 'hype_audio' && m.source !== 'lab_sonar') || m.review_state === 'accepted'),
    );

  const engagements: CrosshairEngagement[] = [];
  for (const marker of markers.slice(0, 40)) {
    // Re-check mid-loop so launching a game immediately aborts before spawning more FFmpeg calls (P1-2)
    if (checkActive()) {
      return { ...base, ...empty, status: 'REFUSED_GAME_ACTIVE', message: 'Game launched during offline analysis — aborted immediately.' };
    }
    const killSec = marker.timestamp_sec;
    let first: { t: number; off: { dxPx: number; dyPx: number } } | null = null;
    for (const back of PROBE_OFFSETS_SEC) {
      if (checkActive()) {
        return { ...base, ...empty, status: 'REFUSED_GAME_ACTIVE', message: 'Game launched during offline analysis — aborted immediately.' };
      }
      const t = killSec - back;
      if (t < 0) continue;
      const frame = await io.grabFrame(clip.file_path, t, FRAME_W, FRAME_H);
      if (!frame) continue;
      const off = detectEnemyOffset(frame, FRAME_W, FRAME_H);
      if (off) {
        first = { t, off };
        break;
      }
    }
    if (!first) continue; // honest: no visible enemy outline → no sample

    let reactionMs: number | null = null;
    const pcm = await io.extractGameAudio(clip.file_path, first.t, killSec - first.t + 0.3, AUDIO_RATE);
    if (pcm) {
      const onset = detectGunfireOnsetSec(pcm, AUDIO_RATE);
      if (onset != null) reactionMs = onset * 1000;
    }
    engagements.push({
      timestampSec: killSec,
      reactionMs,
      dxPx: first.off.dxPx,
      dyPx: first.off.dyPx,
      widthPx: FRAME_W,
      heightPx: FRAME_H,
      horizontalFovDeg: fovDeg,
    });
  }

  const summary = analyzeCrosshairEngagementFrames(engagements);
  if (summary.sampleCount === 0) {
    return { ...base, ...summary, status: 'NO_ENGAGEMENTS', message: 'No measurable engagements found; nothing was fabricated.' };
  }

  const raw = ensureLabSchema(db);
  const id = `cht_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  raw
    .prepare(
      `INSERT INTO lab_crosshair_metrics
       (id, clip_id, match_id, game, avg_reaction_ms, median_reaction_ms, avg_placement_err_deg, sample_count, worst_angle_label, samples_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      clip.id,
      clip.match_id ?? null,
      clip.game,
      summary.avgReactionMs,
      summary.medianReactionMs,
      summary.avgPlacementErrDeg,
      summary.sampleCount,
      summary.worstAngleLabel,
      JSON.stringify(summary.engagements),
      args.nowIso ?? new Date().toISOString(),
    );
  return { ...base, ...summary, status: 'OK', metricId: id };
}

function fsExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export interface StoredCrosshairMetric {
  id: string;
  clipId: string;
  game: GameId;
  avgReactionMs: number | null;
  medianReactionMs: number | null;
  avgPlacementErrDeg: number | null;
  sampleCount: number;
  worstAngleLabel: string | null;
  engagements: EngagementBreakdown[];
  createdAt: string;
}

export function listCrosshairMetrics(db: ZeroFrameDB, clipId?: string, limit = 20): StoredCrosshairMetric[] {
  const raw = ensureLabSchema(db);
  const lim = Math.min(Math.max(1, Math.floor(limit)), 100);
  const rows = (clipId
    ? raw.prepare('SELECT * FROM lab_crosshair_metrics WHERE clip_id = ? ORDER BY created_at DESC LIMIT ?').all(clipId, lim)
    : raw.prepare('SELECT * FROM lab_crosshair_metrics ORDER BY created_at DESC LIMIT ?').all(lim)) as Array<Record<string, unknown>>;
  return rows.map((r) => {
    let engagements: EngagementBreakdown[] = [];
    try {
      engagements = JSON.parse(String(r.samples_json ?? '[]')) as EngagementBreakdown[];
    } catch {
      engagements = [];
    }
    return {
      id: String(r.id),
      clipId: String(r.clip_id),
      game: r.game as GameId,
      avgReactionMs: r.avg_reaction_ms == null ? null : Number(r.avg_reaction_ms),
      medianReactionMs: r.median_reaction_ms == null ? null : Number(r.median_reaction_ms),
      avgPlacementErrDeg: r.avg_placement_err_deg == null ? null : Number(r.avg_placement_err_deg),
      sampleCount: Number(r.sample_count),
      worstAngleLabel: (r.worst_angle_label as string | null) ?? null,
      engagements,
      createdAt: String(r.created_at),
    };
  });
}
