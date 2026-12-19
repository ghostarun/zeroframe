// Track 2 (game-only audio) SFX cue detection — pure TypeScript DSP + bundled FFmpeg, zero Python.
//
// Pipeline: FFmpeg -> mono 16 kHz s16le PCM of `-map 0:a:1` -> 512-sample Hann frames (256 hop = 16 ms)
// -> radix-2 FFT -> 16 log-spaced band log-energies, mean-centred + L2-normalised per frame
// (loudness invariant) -> sliding normalised cosine against per-(game, kind) mean templates.
// Only compact float templates are persisted (never raw audio): <stateDir>/audio-cue-templates.json.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, GameId, MarkerKind } from '../types.js';
import { resolveFfmpegBinary } from './binaryResolver.js';

export const AUDIO_CUE_SAMPLE_RATE = 16000;
export const AUDIO_CUE_FRAME = 512;
export const AUDIO_CUE_HOP = 256;
export const AUDIO_CUE_BANDS = 16;
export const AUDIO_CUE_DETECTOR_VERSION = 'audio_cue_v1';
export const AUDIO_CUE_TEMPLATE_FILE = 'audio-cue-templates.json';
const HOP_SEC = AUDIO_CUE_HOP / AUDIO_CUE_SAMPLE_RATE;
/** Frames whose mean per-bin power is below this (full-scale = 1.0) are treated as silence. */
const SILENCE_POWER = 1e-9;
const MAX_PCM_SECONDS = 1800;

export type AudioCueKind =
  | 'kill'
  | 'multikill'
  | 'team_wipe'
  | 'death'
  | 'victory'
  | 'defeat'
  | 'match_found'
  | 'match_start';
export const AUDIO_CUE_KINDS: readonly AudioCueKind[] = [
  'kill',
  'multikill',
  'team_wipe',
  'death',
  'victory',
  'defeat',
  'match_found',
  'match_start',
];

export const CUE_WINDOW_SEC: Record<AudioCueKind, number> = {
  kill: 0.6,
  multikill: 1.2,
  team_wipe: 1.2,
  death: 0.6,
  victory: 1.5,
  defeat: 1.5,
  match_found: 1.0,
  match_start: 1.0,
};
export const CUE_THRESHOLD: Record<AudioCueKind, number> = {
  kill: 0.8,
  multikill: 0.78,
  team_wipe: 0.78,
  death: 0.8,
  victory: 0.78,
  defeat: 0.78,
  match_found: 0.8,
  match_start: 0.8,
};
export const CUE_COOLDOWN_SEC: Record<AudioCueKind, number> = {
  kill: 0.8,
  multikill: 3,
  team_wipe: 8,
  death: 3,
  victory: 20,
  defeat: 20,
  match_found: 10,
  match_start: 10,
};

/** Marker kinds that can be learned from / emitted to the markers table. */
const MARKER_TO_CUE: Partial<Record<MarkerKind, AudioCueKind>> = {
  kill: 'kill',
  multikill: 'multikill',
  team_wipe: 'team_wipe',
  death: 'death',
  victory: 'victory',
  defeat: 'defeat',
  round_start: 'match_start',
};
const CUE_TO_MARKER: Partial<Record<AudioCueKind, MarkerKind>> = {
  kill: 'kill',
  multikill: 'multikill',
  team_wipe: 'team_wipe',
  death: 'death',
  victory: 'victory',
  defeat: 'defeat',
  match_start: 'round_start',
};

export interface CueLabel {
  kind: AudioCueKind;
  timestampSec: number;
}

export interface CueTemplate {
  game: GameId;
  kind: AudioCueKind;
  windowSec: number;
  frameCount: number;
  bands: number;
  sampleCount: number;
  trainedAt: string;
  /** Mean (un-renormalised) per-frame fingerprint, frameCount * bands, rounded to 4 dp. */
  frames: number[];
}

export interface CueTemplateStore {
  version: 1;
  detector: string;
  updatedAt: string | null;
  templates: CueTemplate[];
}

export interface DetectedCue {
  kind: AudioCueKind;
  timestampSec: number;
  confidence: number;
  source: 'audio_cue';
}

export function emptyCueTemplateStore(): CueTemplateStore {
  return { version: 1, detector: AUDIO_CUE_DETECTOR_VERSION, updatedAt: null, templates: [] };
}

// ───────────────────────────── DSP ─────────────────────────────

const HANN = (() => {
  const w = new Float64Array(AUDIO_CUE_FRAME);
  for (let i = 0; i < AUDIO_CUE_FRAME; i += 1) {
    w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (AUDIO_CUE_FRAME - 1));
  }
  return w;
})();

const FFT_COS = new Float64Array(AUDIO_CUE_FRAME / 2);
const FFT_SIN = new Float64Array(AUDIO_CUE_FRAME / 2);
const BIT_REV = new Uint16Array(AUDIO_CUE_FRAME);
(() => {
  for (let i = 0; i < AUDIO_CUE_FRAME / 2; i += 1) {
    FFT_COS[i] = Math.cos((2 * Math.PI * i) / AUDIO_CUE_FRAME);
    FFT_SIN[i] = -Math.sin((2 * Math.PI * i) / AUDIO_CUE_FRAME);
  }
  const bits = Math.log2(AUDIO_CUE_FRAME);
  for (let i = 0; i < AUDIO_CUE_FRAME; i += 1) {
    let r = 0;
    for (let b = 0; b < bits; b += 1) if (i & (1 << b)) r |= 1 << (bits - 1 - b);
    BIT_REV[i] = r;
  }
})();

/** In-place iterative radix-2 FFT (length must equal AUDIO_CUE_FRAME). */
export function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = AUDIO_CUE_FRAME;
  for (let i = 0; i < n; i += 1) {
    const j = BIT_REV[i]!;
    if (j > i) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let start = 0; start < n; start += size) {
      for (let k = 0; k < half; k += 1) {
        const wr = FFT_COS[k * step]!;
        const wi = FFT_SIN[k * step]!;
        const a = start + k;
        const b = a + half;
        const xr = re[b]! * wr - im[b]! * wi;
        const xi = re[b]! * wi + im[b]! * wr;
        re[b] = re[a]! - xr;
        im[b] = im[a]! - xi;
        re[a] = re[a]! + xr;
        im[a] = im[a]! + xi;
      }
    }
  }
}

/** 17 FFT-bin edges (≈125 Hz → 7.5 kHz, log spaced, strictly increasing). */
export const BAND_EDGES: number[] = (() => {
  const lo = 4;
  const hi = 240;
  const edges: number[] = [];
  for (let i = 0; i <= AUDIO_CUE_BANDS; i += 1) {
    let e = Math.round(lo * Math.pow(hi / lo, i / AUDIO_CUE_BANDS));
    if (i > 0 && e <= edges[i - 1]!) e = edges[i - 1]! + 1;
    edges.push(e);
  }
  return edges;
})();

/** Number of full frames available in `sampleCount` samples. */
export function frameCountForSamples(sampleCount: number): number {
  return sampleCount < AUDIO_CUE_FRAME ? 0 : Math.floor((sampleCount - AUDIO_CUE_FRAME) / AUDIO_CUE_HOP) + 1;
}

/**
 * Per-frame 16-band fingerprints. Each frame is mean-centred log band power, L2-normalised
 * (so loudness and flat/white noise vanish); silent frames are all zero.
 * Returns a flat Float32Array(frames * 16).
 */
export function computeFingerprints(pcm: Int16Array | Float32Array, startSample = 0, endSample = pcm.length): Float32Array {
  const isInt = pcm instanceof Int16Array;
  const scale = isInt ? 1 / 32768 : 1;
  const n = frameCountForSamples(endSample - startSample);
  const out = new Float32Array(n * AUDIO_CUE_BANDS);
  const re = new Float64Array(AUDIO_CUE_FRAME);
  const im = new Float64Array(AUDIO_CUE_FRAME);
  const logs = new Float64Array(AUDIO_CUE_BANDS);
  for (let f = 0; f < n; f += 1) {
    const base = startSample + f * AUDIO_CUE_HOP;
    for (let i = 0; i < AUDIO_CUE_FRAME; i += 1) {
      re[i] = pcm[base + i]! * scale * HANN[i]!;
      im[i] = 0;
    }
    fftInPlace(re, im);
    let total = 0;
    for (let b = 0; b < AUDIO_CUE_BANDS; b += 1) {
      const lo = BAND_EDGES[b]!;
      const hi = BAND_EDGES[b + 1]!;
      let p = 0;
      for (let k = lo; k < hi; k += 1) p += re[k]! * re[k]! + im[k]! * im[k]!;
      p /= hi - lo;
      total += p;
      logs[b] = Math.log(p + 1e-12);
    }
    if (total / AUDIO_CUE_BANDS < SILENCE_POWER) continue;
    let mean = 0;
    for (let b = 0; b < AUDIO_CUE_BANDS; b += 1) mean += logs[b]!;
    mean /= AUDIO_CUE_BANDS;
    let norm = 0;
    for (let b = 0; b < AUDIO_CUE_BANDS; b += 1) {
      logs[b] = logs[b]! - mean;
      norm += logs[b]! * logs[b]!;
    }
    norm = Math.sqrt(norm);
    if (norm < 1e-6) continue;
    for (let b = 0; b < AUDIO_CUE_BANDS; b += 1) out[f * AUDIO_CUE_BANDS + b] = logs[b]! / norm;
  }
  return out;
}

// ───────────────────────────── Training ─────────────────────────────

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/**
 * Train / merge templates for `game` from labelled timestamps in one PCM buffer.
 * The template window starts at the labelled timestamp. Repeated calls fold in new samples
 * as an exact running mean (sampleCount-weighted). Returns a new store (input is not mutated).
 */
export function trainCueTemplatesFromPcm(
  pcm: Int16Array | Float32Array,
  game: GameId,
  labels: CueLabel[],
  existing: CueTemplateStore = emptyCueTemplateStore(),
): CueTemplateStore {
  const now = new Date().toISOString();
  const templates = existing.templates.map((t) => ({ ...t, frames: t.frames.slice() }));
  for (const kind of AUDIO_CUE_KINDS) {
    const winSamples = Math.round(CUE_WINDOW_SEC[kind] * AUDIO_CUE_SAMPLE_RATE);
    const frameCount = frameCountForSamples(winSamples);
    const sum = new Float64Array(frameCount * AUDIO_CUE_BANDS);
    let n = 0;
    for (const label of labels) {
      if (label.kind !== kind || !Number.isFinite(label.timestampSec)) continue;
      const start = Math.round(label.timestampSec * AUDIO_CUE_SAMPLE_RATE);
      if (start < 0 || start + winSamples > pcm.length) continue;
      const fp = computeFingerprints(pcm, start, start + winSamples);
      if (fp.length !== sum.length) continue;
      if (!fp.some((v) => v !== 0)) continue; // silent window contributes nothing
      for (let i = 0; i < fp.length; i += 1) sum[i]! += fp[i]!;
      n += 1;
    }
    if (n === 0) continue;
    const idx = templates.findIndex((t) => t.game === game && t.kind === kind);
    const old = idx >= 0 ? templates[idx]! : null;
    const compatible = old && old.frameCount === frameCount && old.bands === AUDIO_CUE_BANDS;
    const oldN = compatible ? old.sampleCount : 0;
    const frames: number[] = new Array(sum.length);
    for (let i = 0; i < sum.length; i += 1) {
      const prev = compatible ? old.frames[i]! : 0;
      frames[i] = round4((prev * oldN + sum[i]!) / (oldN + n));
    }
    const tpl: CueTemplate = {
      game,
      kind,
      windowSec: CUE_WINDOW_SEC[kind],
      frameCount,
      bands: AUDIO_CUE_BANDS,
      sampleCount: oldN + n,
      trainedAt: now,
      frames,
    };
    if (idx >= 0) templates[idx] = tpl;
    else templates.push(tpl);
  }
  return { version: 1, detector: AUDIO_CUE_DETECTOR_VERSION, updatedAt: now, templates };
}

// ───────────────────────────── Scanning ─────────────────────────────

interface CompiledTemplate {
  kind: AudioCueKind;
  frames: Float32Array; // unit-norm (or zero) per frame
  frameCount: number;
  nonZero: number; // squared template norm (number of non-zero unit frames)
}

function compileTemplate(t: CueTemplate): CompiledTemplate | null {
  if (t.bands !== AUDIO_CUE_BANDS || t.frames.length !== t.frameCount * t.bands) return null;
  const frames = new Float32Array(t.frames.length);
  let nonZero = 0;
  for (let f = 0; f < t.frameCount; f += 1) {
    let norm = 0;
    for (let b = 0; b < AUDIO_CUE_BANDS; b += 1) norm += t.frames[f * AUDIO_CUE_BANDS + b]! ** 2;
    norm = Math.sqrt(norm);
    if (norm < 1e-6) continue;
    for (let b = 0; b < AUDIO_CUE_BANDS; b += 1) frames[f * AUDIO_CUE_BANDS + b] = t.frames[f * AUDIO_CUE_BANDS + b]! / norm;
    nonZero += 1;
  }
  return nonZero > 0 ? { kind: t.kind, frames, frameCount: t.frameCount, nonZero } : null;
}

export interface ScanPcmOptions {
  thresholds?: Partial<Record<AudioCueKind, number>>;
  cooldownsSec?: Partial<Record<AudioCueKind, number>>;
  kinds?: AudioCueKind[];
}

/** Slide every template for `game` across the PCM; returns cues sorted by time. */
export function scanPcmForCues(
  pcm: Int16Array | Float32Array,
  game: GameId,
  store: CueTemplateStore,
  opts: ScanPcmOptions = {},
): DetectedCue[] {
  const compiled = store.templates
    .filter((t) => t.game === game && (!opts.kinds || opts.kinds.includes(t.kind)))
    .map((t) => compileTemplate(t))
    .filter((t): t is CompiledTemplate => t !== null);
  if (compiled.length === 0) return [];

  const fp = computeFingerprints(pcm);
  const nFrames = fp.length / AUDIO_CUE_BANDS;
  // prefix count of non-silent frames -> window norm² (every non-silent frame has unit norm)
  const prefix = new Int32Array(nFrames + 1);
  for (let f = 0; f < nFrames; f += 1) {
    let nz = 0;
    for (let b = 0; b < AUDIO_CUE_BANDS; b += 1) if (fp[f * AUDIO_CUE_BANDS + b] !== 0) { nz = 1; break; }
    prefix[f + 1] = prefix[f]! + nz;
  }

  const all: DetectedCue[] = [];
  for (const tpl of compiled) {
    const threshold = opts.thresholds?.[tpl.kind] ?? CUE_THRESHOLD[tpl.kind];
    const cooldownFrames = Math.max(1, Math.round((opts.cooldownsSec?.[tpl.kind] ?? CUE_COOLDOWN_SEC[tpl.kind]) / HOP_SEC));
    const last = nFrames - tpl.frameCount;
    if (last < 0) continue;
    const scores = new Float32Array(last + 1);
    for (let s = 0; s <= last; s += 1) {
      const winNz = prefix[s + tpl.frameCount]! - prefix[s]!;
      if (winNz === 0) continue;
      let dot = 0;
      const fBase = s * AUDIO_CUE_BANDS;
      for (let i = 0, len = tpl.frameCount * AUDIO_CUE_BANDS; i < len; i += 1) dot += tpl.frames[i]! * fp[fBase + i]!;
      scores[s] = dot / Math.sqrt(tpl.nonZero * winNz);
    }
    // local maxima above threshold, greedy by score with refractory suppression
    const peaks: number[] = [];
    for (let s = 0; s <= last; s += 1) {
      const v = scores[s]!;
      if (v < threshold) continue;
      if ((s > 0 && scores[s - 1]! > v) || (s < last && scores[s + 1]! >= v && scores[s + 1]! !== v)) continue;
      peaks.push(s);
    }
    peaks.sort((a, b) => scores[b]! - scores[a]!);
    const kept: number[] = [];
    for (const p of peaks) {
      if (kept.some((k) => Math.abs(k - p) < cooldownFrames)) continue;
      kept.push(p);
    }
    for (const p of kept) {
      all.push({
        kind: tpl.kind,
        timestampSec: Math.round(p * HOP_SEC * 1000) / 1000,
        confidence: Math.round(Math.min(1, scores[p]!) * 1000) / 1000,
        source: 'audio_cue',
      });
    }
  }
  // Cross-kind suppression: two different cues within 0.5 s -> keep the stronger one.
  all.sort((a, b) => b.confidence - a.confidence);
  const result: DetectedCue[] = [];
  for (const c of all) {
    if (result.some((r) => r.kind !== c.kind && Math.abs(r.timestampSec - c.timestampSec) < 0.5)) continue;
    result.push(c);
  }
  return result.sort((a, b) => a.timestampSec - b.timestampSec);
}

// ───────────────────────────── Persistence ─────────────────────────────

export function cueTemplatePath(stateDir: string): string {
  return path.join(stateDir, AUDIO_CUE_TEMPLATE_FILE);
}

export function loadCueTemplateStore(stateDir: string | undefined | null): CueTemplateStore {
  if (!stateDir) return emptyCueTemplateStore();
  try {
    const raw = JSON.parse(fs.readFileSync(cueTemplatePath(stateDir), 'utf8')) as Partial<CueTemplateStore>;
    if (!raw || !Array.isArray(raw.templates)) return emptyCueTemplateStore();
    const templates = raw.templates.filter(
      (t): t is CueTemplate =>
        !!t &&
        typeof t.game === 'string' &&
        AUDIO_CUE_KINDS.includes(t.kind) &&
        Array.isArray(t.frames) &&
        t.frames.every((v) => typeof v === 'number' && Number.isFinite(v)) &&
        t.bands === AUDIO_CUE_BANDS &&
        t.frames.length === t.frameCount * t.bands,
    );
    return { version: 1, detector: AUDIO_CUE_DETECTOR_VERSION, updatedAt: raw.updatedAt ?? null, templates };
  } catch {
    return emptyCueTemplateStore();
  }
}

export function saveCueTemplateStore(stateDir: string, store: CueTemplateStore): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const file = cueTemplatePath(stateDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, file);
}

export interface CueStatusSummary {
  games: GameId[];
  kinds: AudioCueKind[];
  templates: Array<{ game: GameId; kind: AudioCueKind; sampleCount: number; windowSec: number; trainedAt: string }>;
  lastTrainedAt: string | null;
  totalSamples: number;
}

export function summarizeCueTemplates(store: CueTemplateStore): CueStatusSummary {
  const games = [...new Set(store.templates.map((t) => t.game))];
  const kinds = [...new Set(store.templates.map((t) => t.kind))];
  const times = store.templates.map((t) => t.trainedAt).sort();
  return {
    games,
    kinds,
    templates: store.templates.map((t) => ({
      game: t.game,
      kind: t.kind,
      sampleCount: t.sampleCount,
      windowSec: t.windowSec,
      trainedAt: t.trainedAt,
    })),
    lastTrainedAt: times.length ? times[times.length - 1]! : store.updatedAt,
    totalSamples: store.templates.reduce((a, t) => a + t.sampleCount, 0),
  };
}

export function hasCueTemplatesForGame(store: CueTemplateStore, game: GameId): boolean {
  return store.templates.some((t) => t.game === game);
}

// ───────────────────────────── FFmpeg extraction ─────────────────────────────



// ───────────────────────────── FFmpeg extraction ─────────────────────────────

export interface ExtractPcmResult {
  pcm: Int16Array | null;
  /** 'track2' when `-map 0:a:1` produced audio; 'missing' when the clip has no Track 2; 'aborted' on game/abort. */
  status: 'track2' | 'missing' | 'aborted' | 'error';
  detail?: string;
}

/**
 * Decode Track 2 (`-map 0:a:1`, game-only audio) to mono 16 kHz s16le. Never falls back to Track 1
 * (it contains mic/Discord and would poison templates) — returns status 'missing' instead.
 * Aborts (kills FFmpeg) as soon as `isGameActive()` turns true or `signal` fires.
 */
export function extractTrack2Pcm(
  filePath: string,
  opts: { startSec?: number; durationSec?: number; isGameActive?: () => boolean; signal?: AbortSignal; ffmpegPath?: string } = {},
): Promise<ExtractPcmResult> {
  return new Promise((resolve) => {
    if (opts.isGameActive?.() || opts.signal?.aborted) {
      resolve({ pcm: null, status: 'aborted', detail: 'game active or aborted' });
      return;
    }
    const maxSec = Math.min(opts.durationSec ?? MAX_PCM_SECONDS, MAX_PCM_SECONDS);
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-threads', '1'];
    if (opts.startSec && opts.startSec > 0) args.push('-ss', String(opts.startSec));
    args.push('-i', filePath, '-map', '0:a:1', '-vn', '-sn', '-ac', '1', '-ar', String(AUDIO_CUE_SAMPLE_RATE), '-t', String(maxSec), '-f', 's16le', 'pipe:1');
    let ff;
    try {
      ff = spawn(opts.ffmpegPath ?? resolveFfmpegBinary(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ pcm: null, status: 'error', detail: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (ff.pid) {
      try {
        os.setPriority(ff.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        /* ignore */
      }
    }
    const chunks: Buffer[] = [];
    let stderr = '';
    let aborted = false;
    const kill = () => {
      if (aborted) return;
      aborted = true;
      try {
        ff.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    opts.signal?.addEventListener('abort', kill, { once: true });
    ff.stdout.on('data', (c: Buffer) => {
      if (opts.isGameActive?.()) kill();
      else chunks.push(c);
    });
    ff.stderr.on('data', (c: Buffer) => {
      if (stderr.length < 2000) stderr += c.toString();
    });
    ff.on('error', (err) => resolve({ pcm: null, status: 'error', detail: err.message }));
    ff.on('close', (code) => {
      opts.signal?.removeEventListener('abort', kill);
      if (aborted) return resolve({ pcm: null, status: 'aborted', detail: 'game active or aborted' });
      const buf = Buffer.concat(chunks);
      if (code !== 0 || buf.length < 2) {
        const noStream = /matches no streams|Stream map|does not contain/i.test(stderr) || (code === 0 && buf.length < 2);
        return resolve({ pcm: null, status: noStream ? 'missing' : 'error', detail: stderr.trim().slice(0, 300) || `ffmpeg exit ${code}` });
      }
      const even = buf.length - (buf.length % 2);
      const pcm = new Int16Array(even / 2);
      for (let i = 0; i < pcm.length; i += 1) pcm[i] = buf.readInt16LE(i * 2);
      resolve({ pcm, status: 'track2' });
    });
  });
}

// ───────────────────────────── Library training / clip scanning ─────────────────────────────

export interface TrainFromLibraryResult {
  game: GameId;
  clipsUsed: number;
  clipsSkipped: number;
  labelsUsed: number;
  store: CueTemplateStore;
}

/** Train from user-confirmed / existing markers (kill, death, victory, defeat, round_start) of `game`. */
export async function trainCueTemplatesFromLibrary(opts: {
  db: ZeroFrameDB;
  game: GameId;
  stateDir?: string | null;
  isGameActive?: () => boolean;
  signal?: AbortSignal;
  maxClips?: number;
  extract?: typeof extractTrack2Pcm;
}): Promise<TrainFromLibraryResult> {
  const { db, game } = opts;
  const extract = opts.extract ?? extractTrack2Pcm;
  let store = loadCueTemplateStore(opts.stateDir);
  let clipsUsed = 0;
  let clipsSkipped = 0;
  let labelsUsed = 0;
  const clips = db.listClips({ game, limit: opts.maxClips ?? 200 });
  for (const clip of clips) {
    if (opts.signal?.aborted || opts.isGameActive?.()) break;
    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      clipsSkipped += 1;
      continue;
    }
    const labels: CueLabel[] = [];
    for (const m of db.listMarkers({ clipId: clip.id })) {
      const kind = MARKER_TO_CUE[m.kind];
      if (!kind || m.source === 'audio_cue' || m.dismissed || m.review_state === 'rejected') continue;
      labels.push({ kind, timestampSec: m.timestamp_sec });
    }
    if (labels.length === 0) continue;
    const res = await extract(clip.file_path, { isGameActive: opts.isGameActive, signal: opts.signal });
    if (!res.pcm) {
      clipsSkipped += 1;
      if (res.status === 'aborted') break;
      continue;
    }
    store = trainCueTemplatesFromPcm(res.pcm, game, labels, store);
    clipsUsed += 1;
    labelsUsed += labels.length;
  }
  if (opts.stateDir && labelsUsed > 0) saveCueTemplateStore(opts.stateDir, store);
  return { game, clipsUsed, clipsSkipped, labelsUsed, store };
}

export interface ScanClipCuesResult {
  status: 'COMPLETED' | 'NO_TEMPLATES' | 'NO_TRACK2' | 'DEFERRED_GAME_ACTIVE' | 'FAILED';
  cues: DetectedCue[];
  detail?: string;
}

/** Decode Track 2 of a clip and detect cues for the clip's game (idle-gated; no-op without templates). */
export async function scanClipForGameAudioCues(opts: {
  clip: ClipRecord;
  store: CueTemplateStore;
  isGameActive?: () => boolean;
  signal?: AbortSignal;
  extract?: typeof extractTrack2Pcm;
}): Promise<ScanClipCuesResult> {
  const { clip, store } = opts;
  if (!hasCueTemplatesForGame(store, clip.game)) return { status: 'NO_TEMPLATES', cues: [] };
  if (opts.isGameActive?.()) return { status: 'DEFERRED_GAME_ACTIVE', cues: [] };
  if (!clip.file_path || !fs.existsSync(clip.file_path)) return { status: 'FAILED', cues: [], detail: 'clip file missing' };
  const res = await (opts.extract ?? extractTrack2Pcm)(clip.file_path, { isGameActive: opts.isGameActive, signal: opts.signal });
  if (res.status === 'aborted') return { status: 'DEFERRED_GAME_ACTIVE', cues: [] };
  if (!res.pcm) return { status: res.status === 'missing' ? 'NO_TRACK2' : 'FAILED', cues: [], detail: res.detail };
  return { status: 'COMPLETED', cues: scanPcmForCues(res.pcm, clip.game, store) };
}

/**
 * Additive post-match signal: scan Track 2, then insert `audio_cue` markers for kinds that map to marker
 * kinds, skipping any cue within ±2 s of an existing same-kind marker. Returns number of markers added.
 */
export async function applyAudioCueMarkersToClip(opts: {
  db: ZeroFrameDB;
  clip: ClipRecord;
  stateDir?: string | null;
  isGameActive?: () => boolean;
  signal?: AbortSignal;
  extract?: typeof extractTrack2Pcm;
}): Promise<{ markersAdded: number; status: ScanClipCuesResult['status'] }> {
  const store = loadCueTemplateStore(opts.stateDir);
  const res = await scanClipForGameAudioCues({ clip: opts.clip, store, isGameActive: opts.isGameActive, signal: opts.signal, extract: opts.extract });
  if (res.status !== 'COMPLETED' || !opts.db.isOpen()) return { markersAdded: 0, status: res.status };
  const existing = opts.db.listMarkers({ clipId: opts.clip.id });
  let added = 0;
  for (const cue of res.cues) {
    const kind = CUE_TO_MARKER[cue.kind];
    if (!kind) continue;
    if (existing.some((m) => m.kind === kind && Math.abs(m.timestamp_sec - cue.timestampSec) <= 2)) continue;
    const created = opts.db.createMarker({
      clip_id: opts.clip.id,
      session_id: opts.clip.session_id,
      match_id: opts.clip.match_id ?? null,
      timestamp_sec: cue.timestampSec,
      kind,
      label: `${kind} (audio cue)`,
      confidence: cue.confidence,
      source: 'audio_cue',
      dedupe_key: `audio_cue:${kind}:${Math.round(cue.timestampSec * 2)}`,
      detector_version: AUDIO_CUE_DETECTOR_VERSION,
      review_state: 'suggested',
      metadata: { cue: cue.kind, track: 2 },
    });
    existing.push(created);
    added += 1;
  }
  return { markersAdded: added, status: res.status };
}

/** State directory for a ZeroFrameDB path (undefined for in-memory DBs → templates are not persisted). */
export function cueStateDirForDb(dbPath: string | undefined | null): string | undefined {
  return dbPath && dbPath !== ':memory:' ? path.dirname(path.resolve(dbPath)) : undefined;
}
