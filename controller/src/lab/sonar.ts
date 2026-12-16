import { spawn } from 'node:child_process';
import os from 'node:os';
import type { ControllerContext } from '../context.js';
import { resolveFfmpegBinary } from '../services/binaryResolver.js';
import type { GameId, MarkerKind, MarkerRecord } from '../types.js';
import { ensureLabSchema } from './labDb.js';
import { LabJobError, runIdleLabJob } from './labJobRunner.js';

/**
 * Sonar — Game-sound event detection on isolated Track 2 (Game Audio).
 * Pure TypeScript DSP (Goertzel filterbank + envelope onset detector). Zero Python, idle-only.
 */

export const SONAR_SAMPLE_RATE = 16000;
export const SONAR_DETECTOR_VERSION = 'sonar-1.0';
export const SONAR_NMS_SEC = 4.5;

export type SonarKind =
  | 'kill_chime'
  | 'headshot_ping'
  | 'spike_pulse'
  | 'elim_ping'
  | 'ult_voice'
  | 'elim_chime'
  | 'cashout_siren';

export interface SonarDetection {
  timestampSec: number;
  kind: SonarKind;
  label: string;
  confidence: number;
  spectralPeakHz: number;
  rmsDb: number;
  metadata: Record<string, unknown>;
}

export interface SonarEventRow {
  id: string;
  clip_id: string;
  match_id: string | null;
  game: GameId;
  timestamp_sec: number;
  kind: SonarKind;
  label: string;
  confidence: number;
  track_index: number;
  spectral_peak_hz: number | null;
  rms_db: number | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export class SonarError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string = 'sonar_error',
  ) {
    super(message);
    this.name = 'SonarError';
  }
}

// ---------------------------------------------------------------------------
// DSP
// ---------------------------------------------------------------------------

const FRAME = 512;
const HOP = 512;
const GRID_LO = 300;
const GRID_HI = 6900;
const GRID_STEP = 50;

interface FrameFeatures {
  t: number;
  rmsDb: number;
  totalDb: number;
  peakHz: number;
  tonal: number;
  power: Float64Array;
}

interface Onset {
  frame: number;
  t: number;
  rmsDb: number;
  power: Float64Array;
  jumpDb: number;
}

function buildGrid(): { freqs: number[] } {
  const freqs: number[] = [];
  for (let f = GRID_LO; f <= GRID_HI; f += GRID_STEP) freqs.push(f);
  return { freqs };
}

const GRID = buildGrid();

function binIndex(hz: number): number {
  return Math.round((hz - GRID_LO) / GRID_STEP);
}

function bandSum(p: Float64Array, loHz: number, hiHz: number): number {
  const lo = Math.max(0, binIndex(loHz));
  const hi = Math.min(p.length - 1, binIndex(hiHz));
  let s = 0;
  for (let i = lo; i <= hi; i++) s += p[i];
  return s;
}

function peakIn(p: Float64Array, loHz: number, hiHz: number): { hz: number; power3: number } {
  const lo = Math.max(0, binIndex(loHz));
  const hi = Math.min(p.length - 1, binIndex(hiHz));
  let best = lo;
  for (let i = lo; i <= hi; i++) if (p[i] > p[best]) best = i;
  const power3 =
    p[best] + (best > 0 ? p[best - 1] : 0) + (best < p.length - 1 ? p[best + 1] : 0);
  return { hz: GRID.freqs[best] ?? GRID_LO, power3 };
}

const DB_EPS = 1e-12;
const toDb = (x: number): number => 10 * Math.log10(x + DB_EPS);

function computeFrames(samples: Int16Array, sampleRate: number): FrameFeatures[] {
  const win = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
  const coeffs = GRID.freqs.map((f) => 2 * Math.cos((2 * Math.PI * f) / sampleRate));
  const frames: FrameFeatures[] = [];
  const buf = new Float64Array(FRAME);
  for (let start = 0; start + FRAME <= samples.length; start += HOP) {
    let sumSq = 0;
    for (let i = 0; i < FRAME; i++) {
      const v = samples[start + i] / 32768;
      sumSq += v * v;
      buf[i] = v * win[i];
    }
    const rmsDb = toDb(sumSq / FRAME);
    const power = new Float64Array(coeffs.length);
    if (rmsDb > -70) {
      for (let b = 0; b < coeffs.length; b++) {
        const c = coeffs[b];
        let s1 = 0;
        let s2 = 0;
        for (let i = 0; i < FRAME; i++) {
          const s0 = buf[i] + c * s1 - s2;
          s2 = s1;
          s1 = s0;
        }
        power[b] = Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2);
      }
    }
    let total = 0;
    for (let b = 0; b < power.length; b++) total += power[b];
    const pk = peakIn(power, GRID_LO, GRID_HI);
    frames.push({
      t: (start + FRAME / 2) / sampleRate,
      rmsDb,
      totalDb: toDb(total / (FRAME * FRAME)),
      peakHz: pk.hz,
      tonal: total > 0 ? pk.power3 / total : 0,
      power,
    });
  }
  return frames;
}

function detectOnsets(frames: FrameFeatures[]): Onset[] {
  const onsets: Onset[] = [];
  let lastOnset = -10;
  for (let k = 1; k < frames.length; k++) {
    const f = frames[k];
    if (f.rmsDb < -45) continue;
    let minPrev = Infinity;
    for (let j = Math.max(0, k - 6); j < k; j++) minPrev = Math.min(minPrev, frames[j].totalDb);
    const jump = f.totalDb - minPrev;
    if (jump < 9 || k - lastOnset < 3) continue;
    // Must still be rising into this frame (rejects plateau / ring-out frames of an earlier onset).
    if (f.totalDb - frames[k - 1].totalDb < 4) continue;
    // Aggregate attack + ring spectrum (3 frames) for stable features.
    const agg = new Float64Array(f.power.length);
    let rms = f.rmsDb;
    for (let j = k; j < Math.min(frames.length, k + 3); j++) {
      for (let b = 0; b < agg.length; b++) agg[b] += frames[j].power[b];
      rms = Math.max(rms, frames[j].rmsDb);
    }
    onsets.push({ frame: k, t: f.t, rmsDb: rms, power: agg, jumpDb: jump });
    lastOnset = k;
  }
  return onsets;
}

interface Segment {
  startFrame: number;
  endFrame: number;
}

function findRuns(frames: FrameFeatures[], pred: (f: FrameFeatures) => boolean, maxGap = 2): Segment[] {
  const runs: Segment[] = [];
  let start = -1;
  let last = -1;
  for (let k = 0; k < frames.length; k++) {
    if (pred(frames[k])) {
      if (start < 0) start = k;
      else if (k - last > maxGap + 1) {
        runs.push({ startFrame: start, endFrame: last });
        start = k;
      }
      last = k;
    }
  }
  if (start >= 0) runs.push({ startFrame: start, endFrame: last });
  return runs;
}

const r2 = (x: number): number => Math.round(x * 100) / 100;
const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));

function confidenceOf(tonal: number, jumpDb: number, share: number): number {
  return r2(clamp01(0.5 + 0.2 * tonal + 0.15 * Math.min(1, jumpDb / 40) + 0.15 * share));
}

function onsetShares(o: Onset): { total: number } {
  let total = 0;
  for (let b = 0; b < o.power.length; b++) total += o.power[b];
  return { total };
}

/**
 * Pure, deterministic game-sound analysis of 16 kHz mono PCM.
 * Returns temporally NMS'd detections (>= 4.5s apart per kind), sorted by time.
 */
export function analyzeGameAudioPcm(
  samples: Int16Array,
  sampleRate: number,
  game: GameId,
): SonarDetection[] {
  if (game !== 'valorant' && game !== 'overwatch2' && game !== 'the_finals') return [];
  if (samples.length < FRAME * 3 || sampleRate <= 0) return [];
  const frames = computeFrames(samples, sampleRate);
  if (frames.length < 3) return [];
  let onsets = detectOnsets(frames);
  const raw: SonarDetection[] = [];
  const dur = (a: Segment): number => frames[a.endFrame].t - frames[a.startFrame].t + (HOP / sampleRate);
  const consumed = new Set<number>(); // onset frame indices consumed by sustained / pulse events
  const blocked: Array<[number, number]> = [];

  const meanOver = (seg: Segment, sel: (f: FrameFeatures) => number): number => {
    let s = 0;
    for (let k = seg.startFrame; k <= seg.endFrame; k++) s += sel(frames[k]);
    return s / (seg.endFrame - seg.startFrame + 1);
  };

  if (game === 'overwatch2') {
    // Ultimate voice-line: sustained midband harmonic energy > 1.2s
    const runs = findRuns(frames, (f) => {
      if (f.totalDb < -48 || f.tonal >= 0.5) return false;
      let total = 0;
      for (let b = 0; b < f.power.length; b++) total += f.power[b];
      return total > 0 && bandSum(f.power, 300, 1800) / total >= 0.65;
    });
    for (const seg of runs) {
      const d = dur(seg);
      if (d < 1.2) continue;
      blocked.push([frames[seg.startFrame].t - 0.1, frames[seg.endFrame].t + 0.1]);
      raw.push({
        timestampSec: r2(frames[seg.startFrame].t),
        kind: 'ult_voice',
        label: `Ultimate voice-line (${d.toFixed(1)}s)`,
        confidence: r2(clamp01(0.6 + Math.min(0.3, (d - 1.2) / 4))),
        spectralPeakHz: Math.round(meanOver(seg, (f) => f.peakHz)),
        rmsDb: r2(meanOver(seg, (f) => f.rmsDb)),
        metadata: { durationSec: r2(d), band: '300-1800Hz' },
      });
    }
  }

  if (game === 'the_finals') {
    // Cashout alarm / steal siren: dual-tone or FM-modulated 700-1600 Hz, >= 1.0s
    const runs = findRuns(frames, (f) => {
      if (f.totalDb < -48 || f.tonal < 0.15 || f.peakHz < 650 || f.peakHz > 1650) return false;
      let total = 0;
      for (let b = 0; b < f.power.length; b++) total += f.power[b];
      return total > 0 && bandSum(f.power, 600, 1700) / total >= 0.6;
    });
    for (const seg of runs) {
      const d = dur(seg);
      if (d < 1.0) continue;
      const peaks: number[] = [];
      for (let k = seg.startFrame; k <= seg.endFrame; k++) peaks.push(frames[k].peakHz);
      const span = Math.max(...peaks) - Math.min(...peaks);
      let reversals = 0;
      let prevDir = 0;
      for (let i = 1; i < peaks.length; i++) {
        const diff = peaks[i] - peaks[i - 1];
        if (Math.abs(diff) < 30) continue;
        const dir = diff > 0 ? 1 : -1;
        if (prevDir !== 0 && dir !== prevDir) reversals++;
        prevDir = dir;
      }
      if (span < 250 || reversals < 2) continue;
      blocked.push([frames[seg.startFrame].t - 0.1, frames[seg.endFrame].t + 0.1]);
      raw.push({
        timestampSec: r2(frames[seg.startFrame].t),
        kind: 'cashout_siren',
        label: `Cashout alarm / steal siren (${d.toFixed(1)}s)`,
        confidence: r2(clamp01(0.62 + Math.min(0.28, reversals / 20))),
        spectralPeakHz: Math.round(meanOver(seg, (f) => f.peakHz)),
        rmsDb: r2(meanOver(seg, (f) => f.rmsDb)),
        metadata: { durationSec: r2(d), spanHz: span, reversals },
      });
    }
  }

  if (game === 'valorant') {
    // Spike plant/defuse pulse: >=4 constant-pitch tonal beeps at regular spacing
    const cand = onsets.filter((o) => {
      const pk = peakIn(o.power, 300, 1600);
      const { total } = onsetShares(o);
      return total > 0 && pk.power3 / bandSum(o.power, 300, 1600) >= 0.5 && bandSum(o.power, 300, 1600) / total >= 0.5;
    });
    let i = 0;
    while (i < cand.length - 3) {
      let j = i;
      while (j + 1 < cand.length) {
        const gap = cand[j + 1].t - cand[j].t;
        const pitchA = peakIn(cand[i].power, 300, 1600).hz;
        const pitchB = peakIn(cand[j + 1].power, 300, 1600).hz;
        if (gap < 0.2 || gap > 1.3 || Math.abs(pitchB - pitchA) / pitchA > 0.06) break;
        if (j > i) {
          const g0 = cand[i + 1].t - cand[i].t;
          if (Math.abs(gap - g0) > 0.12) break;
        }
        j++;
      }
      if (j - i + 1 >= 4) {
        const run = cand.slice(i, j + 1);
        for (const o of run) consumed.add(o.frame);
        const pk = peakIn(run[0].power, 300, 1600);
        raw.push({
          timestampSec: r2(run[0].t),
          kind: 'spike_pulse',
          label: `Spike pulse train (${run.length} beeps)`,
          confidence: r2(clamp01(0.6 + Math.min(0.3, (run.length - 4) * 0.05 + 0.05))),
          spectralPeakHz: pk.hz,
          rmsDb: r2(run[0].rmsDb),
          metadata: {
            beats: run.length,
            intervalSec: r2((run[run.length - 1].t - run[0].t) / (run.length - 1)),
          },
        });
        i = j + 1;
      } else {
        i++;
      }
    }
  }

  onsets = onsets.filter(
    (o) => !consumed.has(o.frame) && !blocked.some(([a, b]) => o.t >= a && o.t <= b),
  );

  for (const o of onsets) {
    const { total } = onsetShares(o);
    if (total <= 0) continue;
    const hi = bandSum(o.power, 2800, GRID_HI) / total;
    if (game === 'valorant') {
      const low = bandSum(o.power, 300, 1300);
      const pk = peakIn(o.power, 520, 1200);
      const lowShare = low / total;
      const lowTonal = low > 0 ? pk.power3 / low : 0;
      if (lowShare >= 0.3 && lowTonal >= 0.5) {
        raw.push({
          timestampSec: r2(o.t),
          kind: 'kill_chime',
          label: `Kill chime (${pk.hz} Hz)`,
          confidence: confidenceOf(lowTonal, o.jumpDb, lowShare),
          spectralPeakHz: pk.hz,
          rmsDb: r2(o.rmsDb),
          metadata: { band: '520-1200Hz', tonal: r2(lowTonal) },
        });
      }
      if (hi >= 0.3) {
        const hk = peakIn(o.power, 2800, GRID_HI);
        raw.push({
          timestampSec: r2(o.t),
          kind: 'headshot_ping',
          label: `Headshot metallic transient (${hk.hz} Hz)`,
          confidence: confidenceOf(0.5, o.jumpDb, hi),
          spectralPeakHz: hk.hz,
          rmsDb: r2(o.rmsDb),
          metadata: { highBandShare: r2(hi) },
        });
      }
    } else if (game === 'overwatch2') {
      const band = bandSum(o.power, 1100, 2400);
      const pk = peakIn(o.power, 1100, 2400);
      const share = band / total;
      const tonal = band > 0 ? pk.power3 / band : 0;
      if (share >= 0.35 && tonal >= 0.5) {
        raw.push({
          timestampSec: r2(o.t),
          kind: 'elim_ping',
          label: `Elimination / crit ping (${pk.hz} Hz)`,
          confidence: confidenceOf(tonal, o.jumpDb, share),
          spectralPeakHz: pk.hz,
          rmsDb: r2(o.rmsDb),
          metadata: { band: '1100-2400Hz', tonal: r2(tonal) },
        });
      }
    } else if (game === 'the_finals') {
      const band = bandSum(o.power, 1200, 3300);
      const pk = peakIn(o.power, 1200, 3300);
      const share = band / total;
      const tonal = band > 0 ? pk.power3 / band : 0;
      if (share >= 0.35 && tonal >= 0.4) {
        raw.push({
          timestampSec: r2(o.t),
          kind: 'elim_chime',
          label: `Elimination coin chime (${pk.hz} Hz)`,
          confidence: confidenceOf(tonal, o.jumpDb, share),
          spectralPeakHz: pk.hz,
          rmsDb: r2(o.rmsDb),
          metadata: { band: '1200-3300Hz', tonal: r2(tonal) },
        });
      }
    }
  }

  return applyTemporalNms(raw, SONAR_NMS_SEC);
}

/** Strict per-kind temporal NMS: earliest detection wins, later same-kind hits < minGap are absorbed. */
export function applyTemporalNms(dets: SonarDetection[], minGapSec = SONAR_NMS_SEC): SonarDetection[] {
  const sorted = [...dets].sort(
    (a, b) => a.timestampSec - b.timestampSec || a.kind.localeCompare(b.kind),
  );
  const kept: SonarDetection[] = [];
  const lastByKind = new Map<SonarKind, SonarDetection>();
  const absorbed = new Map<SonarDetection, SonarDetection[]>();
  for (const d of sorted) {
    const last = lastByKind.get(d.kind);
    if (last && d.timestampSec - last.timestampSec < minGapSec) {
      absorbed.get(last)!.push(d);
      continue;
    }
    lastByKind.set(d.kind, d);
    absorbed.set(d, []);
    kept.push(d);
  }
  for (const k of kept) {
    const extra = absorbed.get(k) ?? [];
    if (extra.length > 0) {
      const series = [k, ...extra].map((x) => x.spectralPeakHz);
      const escalating = series.every((v, i) => i === 0 || v >= series[i - 1] - 1);
      k.metadata = { ...k.metadata, suppressed: extra.length, escalating };
    }
  }
  return kept;
}

// ---------------------------------------------------------------------------
// FFmpeg PCM extraction (Track 2 -> 16 kHz mono s16le)
// ---------------------------------------------------------------------------

export function buildSonarPcmArgs(filePath: string, audioStream: 0 | 1): string[] {
  return [
    '-v', 'error', '-nostdin', '-i', filePath,
    '-map', `0:a:${audioStream}`,
    '-vn', '-ac', '1', '-ar', String(SONAR_SAMPLE_RATE),
    '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1',
  ];
}

function runFfmpegPcm(args: string[], timeoutMs = 10 * 60_000, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new SonarError(409, 'Game started — Sonar extraction aborted', 'DEFERRED'));
      return;
    }
    const child = spawn(resolveFfmpegBinary(), args, { windowsHide: true });
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      /* best-effort low priority */
    }
    const chunks: Buffer[] = [];
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(() => reject(new SonarError(409, 'Game started during scan — Sonar aborted', 'DEFERRED')));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(() => reject(new Error(`ffmpeg sonar PCM timed out after ${timeoutMs}ms`)));
    }, timeoutMs);
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stderr.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-2000);
    });
    child.on('error', (e) => finish(() => reject(e)));
    child.on('close', (code) => {
      finish(() => {
        if (code === 0) resolve(Buffer.concat(chunks));
        else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`));
      });
    });
  });
}

export interface SonarPcm {
  samples: Int16Array;
  trackIndex: 1 | 2;
}

export type SonarPcmProvider = (filePath: string) => Promise<SonarPcm>;

let pcmProviderOverride: SonarPcmProvider | null = null;
/** Test seam: replace FFmpeg PCM extraction. Pass null to restore. */
export function setSonarPcmProvider(fn: SonarPcmProvider | null): void {
  pcmProviderOverride = fn;
}

export async function extractTrack2Pcm(filePath: string, opts?: { signal?: AbortSignal }): Promise<SonarPcm> {
  if (pcmProviderOverride) return pcmProviderOverride(filePath);
  let buf: Buffer;
  let trackIndex: 1 | 2 = 2;
  try {
    buf = await runFfmpegPcm(buildSonarPcmArgs(filePath, 1), 10 * 60_000, opts?.signal);
    if (buf.length === 0) throw new Error('empty track 2');
  } catch (err) {
    if (opts?.signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    // Only fall back to Track 1 when stream 0:a:1 is genuinely absent (single-track clip), NOT on timeouts/I/O failures
    const missingTrack2 = /Stream map '0:a:1' matches no streams|empty track 2|Invalid argument/i.test(msg);
    if (!missingTrack2) throw err;
    trackIndex = 1;
    buf = await runFfmpegPcm(buildSonarPcmArgs(filePath, 0), 10 * 60_000, opts?.signal);
  }
  const even = buf.length - (buf.length % 2);
  const copy = new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + even));
  return { samples: new Int16Array(copy.buffer, 0, even / 2), trackIndex };
}

// ---------------------------------------------------------------------------
// Persistence + service
// ---------------------------------------------------------------------------

function mapRow(r: Record<string, unknown>): SonarEventRow {
  let metadata: Record<string, unknown> = {};
  try {
    metadata = JSON.parse(String(r.metadata_json ?? '{}')) as Record<string, unknown>;
  } catch {
    metadata = {};
  }
  return {
    id: String(r.id),
    clip_id: String(r.clip_id),
    match_id: r.match_id ? String(r.match_id) : null,
    game: String(r.game) as GameId,
    timestamp_sec: Number(r.timestamp_sec),
    kind: String(r.kind) as SonarKind,
    label: String(r.label),
    confidence: Number(r.confidence),
    track_index: Number(r.track_index),
    spectral_peak_hz: r.spectral_peak_hz === null ? null : Number(r.spectral_peak_hz),
    rms_db: r.rms_db === null ? null : Number(r.rms_db),
    metadata,
    created_at: String(r.created_at),
  };
}

export function listSonarEvents(
  ctx: ControllerContext,
  opts: { clipId?: string; matchId?: string },
): SonarEventRow[] {
  const raw = ensureLabSchema(ctx.db);
  let rows: Array<Record<string, unknown>>;
  if (opts.clipId) {
    rows = raw
      .prepare('SELECT * FROM lab_sonar_events WHERE clip_id = ? ORDER BY timestamp_sec ASC')
      .all(opts.clipId) as Array<Record<string, unknown>>;
  } else if (opts.matchId) {
    rows = raw
      .prepare('SELECT * FROM lab_sonar_events WHERE match_id = ? ORDER BY clip_id ASC, timestamp_sec ASC')
      .all(opts.matchId) as Array<Record<string, unknown>>;
  } else {
    return [];
  }
  return rows.map(mapRow);
}

const MARKER_KIND_BY_SONAR: Record<SonarKind, MarkerKind> = {
  kill_chime: 'bookmark',
  headshot_ping: 'bookmark',
  elim_ping: 'bookmark',
  elim_chime: 'bookmark',
  spike_pulse: 'spike_plant',
  ult_voice: 'hype',
  cashout_siren: 'bookmark',
};

export const SONAR_MARKER_CONFIDENCE = 0.8;

export interface SonarScanResult {
  clipId: string;
  matchId: string | null;
  game: GameId;
  trackIndex: number;
  sampleCount: number;
  durationSec: number;
  events: SonarEventRow[];
  markersCreated: number;
  markers: MarkerRecord[];
}

export async function scanClipSonar(
  ctx: ControllerContext,
  clipId: string,
  opts: { syncMarkers?: boolean } = {},
): Promise<SonarScanResult> {
  if (ctx.gameWatcher.isGameActive()) {
    throw new SonarError(409, 'Game is running — Sonar scan deferred until idle', 'DEFERRED');
  }
  const clip = ctx.db.getClip(clipId, false);
  if (!clip) throw new SonarError(404, 'Clip not found', 'clip_not_found');

  let pcm: SonarPcm;
  try {
    pcm = await runIdleLabJob(ctx, 'sonar', clipId, async (signal) => extractTrack2Pcm(clip.file_path, { signal }));
  } catch (err) {
    if (err instanceof LabJobError) {
      throw new SonarError(err.status, err.message, err.code === 'BUSY' ? 'DEFERRED' : 'DEFERRED');
    }
    throw err;
  }
  if (ctx.gameWatcher.isGameActive()) {
    throw new SonarError(409, 'Game started during scan — deferred', 'DEFERRED');
  }
  const detections = analyzeGameAudioPcm(pcm.samples, SONAR_SAMPLE_RATE, clip.game);
  const raw = ensureLabSchema(ctx.db);
  const now = new Date().toISOString();

  raw.prepare('DELETE FROM lab_sonar_events WHERE clip_id = ?').run(clipId);
  const insert = raw.prepare(
    `INSERT OR REPLACE INTO lab_sonar_events
      (id, clip_id, match_id, game, timestamp_sec, kind, label, confidence, track_index,
       spectral_peak_hz, rms_db, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const d of detections) {
    insert.run(
      `sonar_${clipId}_${d.kind}_${Math.round(d.timestampSec * 1000)}`,
      clipId,
      clip.match_id ?? null,
      clip.game,
      d.timestampSec,
      d.kind,
      d.label,
      d.confidence,
      pcm.trackIndex,
      d.spectralPeakHz,
      d.rmsDb,
      JSON.stringify(d.metadata),
      now,
    );
  }

  const markers: MarkerRecord[] = [];
  if (opts.syncMarkers) {
    for (const d of detections) {
      if (d.confidence < SONAR_MARKER_CONFIDENCE) continue;
      markers.push(
        ctx.db.createMarker({
          clip_id: clipId,
          session_id: clip.session_id ?? null,
          match_id: clip.match_id ?? null,
          timestamp_sec: d.timestampSec,
          kind: MARKER_KIND_BY_SONAR[d.kind],
          label: `Sonar: ${d.label}`,
          confidence: d.confidence,
          source: 'lab_sonar',
          dedupe_key: `sonar:${d.kind}:${Math.round(d.timestampSec * 10)}`,
          detector_version: SONAR_DETECTOR_VERSION,
          review_state: 'suggested',
          metadata: { sonar: true, kind: d.kind, spectralPeakHz: d.spectralPeakHz, trackIndex: pcm.trackIndex },
        }),
      );
    }
  }

  return {
    clipId,
    matchId: clip.match_id ?? null,
    game: clip.game,
    trackIndex: pcm.trackIndex,
    sampleCount: pcm.samples.length,
    durationSec: r2(pcm.samples.length / SONAR_SAMPLE_RATE),
    events: listSonarEvents(ctx, { clipId }),
    markersCreated: markers.length,
    markers,
  };
}
