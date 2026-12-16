import crypto from 'node:crypto';
import type { ZeroFrameDB } from '../db.js';
import { ensureLabSchema } from './labDb.js';

/**
 * Feature #10 — Clip Factory (pure, deterministic, zero Python, idle-only render).
 * Everything here builds FFmpeg argument arrays / plans; nothing spawns a process.
 */

export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface VerticalHudRemixOptions {
  inputPath: string;
  outputPath: string;
  srcWidth?: number;
  srcHeight?: number;
  outWidth?: number;
  outHeight?: number;
  /** Center crosshair crop (default 608×1080 centered). */
  mainCrop?: CropRect;
  /** Top-right killfeed crop (default 540×240 at the top-right corner). */
  killfeedCrop?: CropRect;
  /** Bottom HUD / weapon-ammo crop (default 640×200 bottom-right). */
  hudCrop?: CropRect;
  crf?: number;
}

export interface FfmpegBuild {
  args: string[];
  filtergraph: string;
}

function even(n: number): number {
  const r = Math.max(2, Math.round(n));
  return r % 2 === 0 ? r : r - 1;
}

export function buildVerticalHudRemixFfmpegArgs(opts: VerticalHudRemixOptions): FfmpegBuild {
  const srcW = opts.srcWidth ?? 1920;
  const srcH = opts.srcHeight ?? 1080;
  const outW = opts.outWidth ?? 1080;
  const outH = opts.outHeight ?? 1920;
  const mainW = Math.round(srcH * (outW / outH)); // 608 for 1080p → 9:16 window
  const main: CropRect = opts.mainCrop ?? {
    x: Math.round((srcW - mainW) / 2),
    y: 0,
    w: mainW,
    h: srcH,
  };
  const kf: CropRect = opts.killfeedCrop ?? { x: srcW - 540, y: 0, w: 540, h: 240 };
  const hud: CropRect = opts.hudCrop ?? { x: srcW - 640, y: srcH - 200, w: 640, h: 200 };

  const crop = (c: CropRect) => `crop=${c.w}:${c.h}:${c.x}:${c.y}`;
  const filtergraph = [
    '[0:v]split=3[a][b][c]',
    `[a]${crop(main)},scale=${outW}:${outH}:flags=lanczos,setsar=1[bg]`,
    `[b]${crop(kf)},setsar=1[kf]`,
    `[c]${crop(hud)},scale=${even(outW * 0.7)}:-2:flags=lanczos,setsar=1[hud]`,
    '[bg][kf]overlay=W-w-24:24[t1]',
    '[t1][hud]overlay=(W-w)/2:H-h-48[vout]',
  ].join(';');

  const args = [
    '-hide_banner',
    '-y',
    '-i',
    opts.inputPath,
    '-filter_complex',
    filtergraph,
    '-map',
    '[vout]',
    '-map',
    '0:a:0?',
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    String(opts.crf ?? 20),
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '160k',
    '-movflags',
    '+faststart',
    opts.outputPath,
  ];
  return { args, filtergraph };
}

// ───────────────────────── Beat tracking ─────────────────────────

export interface BeatAnalysis {
  bpm: number;
  beatTimesSec: number[];
  downbeatTimesSec: number[];
  onsetStrength: number;
}

/**
 * Pure onset-flux tempo/beat tracker: RMS envelope → positive flux → autocorrelation tempo (70–180 BPM)
 * → best phase alignment → beat grid; every 4th beat is a downbeat.
 */
export function detectBeatTimestampsFromPcm(
  pcm: Float32Array,
  sampleRate: number,
  opts: { minBpm?: number; maxBpm?: number; hop?: number; beatsPerBar?: number } = {},
): BeatAnalysis {
  const hop = opts.hop ?? Math.max(32, Math.round(sampleRate / 100)); // ~10 ms
  const frames = Math.floor(pcm.length / hop);
  const empty: BeatAnalysis = { bpm: 0, beatTimesSec: [], downbeatTimesSec: [], onsetStrength: 0 };
  if (frames < 16) return empty;

  const env = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) s += pcm[i] * pcm[i];
    env[f] = Math.sqrt(s / hop);
  }
  const flux = new Float64Array(frames);
  for (let f = 1; f < frames; f++) flux[f] = Math.max(0, env[f] - env[f - 1]);

  let total = 0;
  for (let f = 0; f < frames; f++) total += flux[f];
  if (total <= 1e-9) return empty;

  const frameSec = hop / sampleRate;
  const minBpm = opts.minBpm ?? 70;
  const maxBpm = opts.maxBpm ?? 180;
  const minLag = Math.max(1, Math.floor(60 / maxBpm / frameSec));
  const maxLag = Math.min(frames - 1, Math.ceil(60 / minBpm / frameSec));
  let bestLag = minLag;
  let bestScore = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sc = 0;
    // include multiples so sub-harmonics are rewarded slightly less than the true period
    for (let m = 1; m <= 3; m++) {
      const L = lag * m;
      if (L >= frames) break;
      let ac = 0;
      for (let f = L; f < frames; f++) ac += flux[f] * flux[f - L];
      sc += ac / (frames - L);
    }
    if (sc > bestScore * 1.0001) {
      bestScore = sc;
      bestLag = lag;
    }
  }

  // Refine period via fractional beat period around bestLag (parabolic on 1-lag autocorr).
  const period = bestLag;
  let bestPhase = 0;
  let bestPhaseScore = -1;
  for (let ph = 0; ph < period; ph++) {
    let sc = 0;
    for (let f = ph; f < frames; f += period) sc += flux[f] + 0.5 * (flux[f - 1] ?? 0) + 0.5 * (flux[f + 1] ?? 0);
    if (sc > bestPhaseScore) {
      bestPhaseScore = sc;
      bestPhase = ph;
    }
  }
  const perBar = opts.beatsPerBar ?? 4;
  const beats: number[] = [];
  const downbeats: number[] = [];
  // pick bar phase (which beat index is the downbeat) by flux strength
  const beatFrames: number[] = [];
  for (let f = bestPhase; f < frames; f += period) beatFrames.push(f);
  let bestBar = 0;
  let bestBarScore = -1;
  for (let b = 0; b < perBar; b++) {
    let sc = 0;
    for (let i = b; i < beatFrames.length; i += perBar) sc += flux[beatFrames[i]];
    if (sc > bestBarScore) {
      bestBarScore = sc;
      bestBar = b;
    }
  }
  beatFrames.forEach((f, i) => {
    const t = Number((f * frameSec).toFixed(4));
    beats.push(t);
    if ((i - bestBar) % perBar === 0 && i >= bestBar) downbeats.push(t);
  });
  return {
    bpm: Number((60 / (period * frameSec)).toFixed(2)),
    beatTimesSec: beats,
    downbeatTimesSec: downbeats,
    onsetStrength: Number((total / frames).toFixed(6)),
  };
}

export interface HighlightPeak {
  clipId: string;
  peakSec: number;
  kind?: string;
  clipDurationSec?: number;
}

export interface MontageSegment {
  clipId: string;
  peakSec: number;
  srcSlowStartSec: number;
  srcEndSec: number;
  slowMoRate: number;
  outStartSec: number;
  impactOutSec: number;
  outEndSec: number;
  targetDownbeatSec: number;
  snapErrorSec: number;
}

export interface BeatMontagePlan {
  bpm: number;
  segments: MontageSegment[];
  totalDurationSec: number;
}

export function buildBeatSyncedMontagePlan(input: {
  downbeatTimesSec: number[];
  bpm: number;
  highlights: HighlightPeak[];
  slowMoRate?: number;
  /** Source seconds played in slow-mo before the impact (default 1.0 → 2.0 output seconds at 0.5×). */
  slowLeadSrcSec?: number;
  holdAfterSec?: number;
}): BeatMontagePlan {
  const rate = input.slowMoRate ?? 0.5;
  const leadSrc = input.slowLeadSrcSec ?? 1.0;
  const hold = input.holdAfterSec ?? 1.5;
  const preOut = leadSrc / rate;
  const barSec = input.bpm > 0 ? (60 / input.bpm) * 4 : 2;
  const downs = [...input.downbeatTimesSec].sort((a, b) => a - b);
  const extend = (minT: number): number => {
    if (downs.length === 0) return minT;
    for (const d of downs) if (d >= minT - 1e-6) return d;
    let last = downs[downs.length - 1];
    while (last < minT - 1e-6) last += barSec;
    downs.push(last);
    return last;
  };

  const sorted = [...input.highlights].sort((a, b) => a.peakSec - b.peakSec);
  const segments: MontageSegment[] = [];
  let cursor = 0;
  for (const h of sorted) {
    const lead = Math.min(leadSrc, h.peakSec);
    const thisPre = lead / rate;
    const target = extend(cursor + thisPre);
    const outStart = target - thisPre;
    const outEnd = target + hold;
    segments.push({
      clipId: h.clipId,
      peakSec: h.peakSec,
      srcSlowStartSec: Number((h.peakSec - lead).toFixed(3)),
      srcEndSec: Number(
        Math.min(h.clipDurationSec ?? h.peakSec + hold, h.peakSec + hold).toFixed(3),
      ),
      slowMoRate: rate,
      outStartSec: Number(outStart.toFixed(3)),
      impactOutSec: Number(target.toFixed(3)),
      outEndSec: Number(outEnd.toFixed(3)),
      targetDownbeatSec: Number(target.toFixed(3)),
      snapErrorSec: Number((target - cursor - thisPre).toFixed(3)),
    });
    cursor = outEnd;
  }
  void preOut;
  return {
    bpm: input.bpm,
    segments,
    totalDurationSec: Number((segments.at(-1)?.outEndSec ?? 0).toFixed(3)),
  };
}

export function buildBeatMontageFfmpegArgs(opts: {
  plan: BeatMontagePlan;
  clipPaths: Record<string, string>;
  musicPath: string;
  outputPath: string;
}): FfmpegBuild {
  const clipIds = [...new Set(opts.plan.segments.map((s) => s.clipId))];
  const inputs: string[] = [];
  for (const id of clipIds) {
    const p = opts.clipPaths[id];
    if (!p) throw new Error(`Missing path for clip ${id}`);
    inputs.push('-i', p);
  }
  inputs.push('-i', opts.musicPath);
  const musicIdx = clipIds.length;
  const parts: string[] = [];
  const labels: string[] = [];
  let cursorSec = 0;
  opts.plan.segments.forEach((s, i) => {
    const idx = clipIds.indexOf(s.clipId);
    const norm = 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,fps=60,setsar=1';
    const gapSec = Math.max(0, Number((s.outStartSec - cursorSec).toFixed(3)));
    const padFilter = gapSec > 0.01 ? `,tpad=start_duration=${gapSec}:start_mode=clone` : '';
    parts.push(
      `[${idx}:v]trim=${s.srcSlowStartSec}:${s.peakSec},setpts=(PTS-STARTPTS)/${s.slowMoRate},${norm}${padFilter}[s${i}a]`,
    );
    parts.push(
      `[${idx}:v]trim=${s.peakSec}:${s.srcEndSec},setpts=PTS-STARTPTS,${norm}[s${i}b]`,
    );
    labels.push(`[s${i}a][s${i}b]`);
    cursorSec = s.outEndSec;
  });
  parts.push(`${labels.join('')}concat=n=${opts.plan.segments.length * 2}:v=1:a=0[vout]`);
  const filtergraph = parts.join(';');
  const args = [
    '-hide_banner',
    '-y',
    ...inputs,
    '-filter_complex',
    filtergraph,
    '-map',
    '[vout]',
    '-map',
    `${musicIdx}:a:0`,
    '-t',
    String(opts.plan.totalDurationSec),
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '19',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    opts.outputPath,
  ];
  return { args, filtergraph };
}

// ───────────────────────── Comedy clip ─────────────────────────

export interface ComedyMarker {
  kind: string;
  timestampSec: number;
  confidence?: number;
}

export interface KaraokeWord {
  text: string;
  startSec: number;
  endSec: number;
}

export interface ComedyClipPlan {
  clipId: string;
  markerKind: string;
  peakSec: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  targetMb: number;
  videoKbps: number;
  audioKbps: number;
  assText: string;
}

function assTime(sec: number): string {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s - h * 3600 - m * 60;
  return `${h}:${String(m).padStart(2, '0')}:${ss.toFixed(2).padStart(5, '0')}`;
}

export function buildKaraokeAss(words: KaraokeWord[], offsetSec = 0): string {
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: 1920',
    'PlayResY: 1080',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Karaoke,Arial,72,&H0000FFFF,&H00FFFFFF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,4,1,2,60,60,90,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const sorted = [...words].sort((a, b) => a.startSec - b.startSec);
  const lines: string[] = [];
  // group into subtitle lines of up to 6 words
  for (let i = 0; i < sorted.length; i += 6) {
    const group = sorted.slice(i, i + 6);
    const start = group[0].startSec - offsetSec;
    const end = group[group.length - 1].endSec - offsetSec;
    const text = group
      .map((w) => `{\\k${Math.max(1, Math.round((w.endSec - w.startSec) * 100))}}${w.text.replace(/[{}\\]/g, '')}`)
      .join(' ');
    lines.push(`Dialogue: 0,${assTime(start)},${assTime(end)},Karaoke,,0,0,0,,${text}`);
  }
  return [...header, ...lines, ''].join('\n');
}

export function buildComedyClipPlan(input: {
  clipId: string;
  clipDurationSec: number;
  markers: ComedyMarker[];
  words?: KaraokeWord[];
  leadSec?: number;
  tailSec?: number;
  maxMb?: number;
  audioKbps?: number;
}): ComedyClipPlan | null {
  const candidates = input.markers.filter((m) => m.kind === 'laugh' || m.kind === 'rage');
  if (candidates.length === 0) return null;
  const peak = [...candidates].sort(
    (a, b) => (b.confidence ?? 0.5) - (a.confidence ?? 0.5) || a.timestampSec - b.timestampSec,
  )[0];
  const lead = input.leadSec ?? 6;
  const tail = input.tailSec ?? 3;
  const startSec = Math.max(0, peak.timestampSec - lead);
  const endSec = Math.min(input.clipDurationSec || peak.timestampSec + tail, peak.timestampSec + tail);
  const durationSec = Math.max(1, endSec - startSec);
  const targetMb = Math.min(input.maxMb ?? 9.5, 9.8); // Discord free-tier cap ~10 MB
  const audioKbps = input.audioKbps ?? 96;
  const totalKbps = (targetMb * 8 * 1024 * 1024 * 0.94) / durationSec / 1000;
  const videoKbps = Math.max(200, Math.floor(totalKbps - audioKbps));
  const words = (input.words ?? []).filter((w) => w.endSec > startSec && w.startSec < endSec);
  return {
    clipId: input.clipId,
    markerKind: peak.kind,
    peakSec: peak.timestampSec,
    startSec: Number(startSec.toFixed(3)),
    endSec: Number(endSec.toFixed(3)),
    durationSec: Number(durationSec.toFixed(3)),
    targetMb,
    videoKbps,
    audioKbps,
    assText: buildKaraokeAss(words, startSec),
  };
}

function escapeFilterPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\\\\\''");
}

export function buildComedyClipFfmpegArgs(opts: {
  plan: ComedyClipPlan;
  inputPath: string;
  assPath: string;
  outputPath: string;
}): FfmpegBuild {
  const p = opts.plan;
  const filtergraph = `scale=1280:720:flags=lanczos,subtitles='${escapeFilterPath(opts.assPath)}'`;
  const args = [
    '-hide_banner',
    '-y',
    '-ss',
    String(p.startSec),
    '-i',
    opts.inputPath,
    '-t',
    String(p.durationSec),
    '-vf',
    filtergraph,
    '-c:v',
    'libx264',
    '-b:v',
    `${p.videoKbps}k`,
    '-maxrate',
    `${Math.floor(p.videoKbps * 1.1)}k`,
    '-bufsize',
    `${p.videoKbps * 2}k`,
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    `${p.audioKbps}k`,
    '-movflags',
    '+faststart',
    opts.outputPath,
  ];
  return { args, filtergraph };
}

// ───────────────────────── Persistence ─────────────────────────

export interface FactoryJobRow {
  id: string;
  kind: string;
  clip_ids: string[];
  params: Record<string, unknown>;
  output_path: string | null;
  status: string;
  ffmpeg_args: string[];
  created_at: string;
  error: string | null;
}

export function persistFactoryJob(
  db: ZeroFrameDB,
  input: {
    kind: 'hud_remix' | 'beat_montage' | 'comedy_clip';
    clipIds: string[];
    params: Record<string, unknown>;
    outputPath?: string | null;
    ffmpegArgs: string[];
    status?: string;
  },
): FactoryJobRow {
  const raw = ensureLabSchema(db);
  const id = `fjob_${crypto.randomUUID().slice(0, 12)}`;
  const createdAt = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO lab_factory_jobs (id, kind, clip_ids_json, params_json, output_path, status, ffmpeg_args_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.kind,
      JSON.stringify(input.clipIds),
      JSON.stringify(input.params),
      input.outputPath ?? null,
      input.status ?? 'planned',
      JSON.stringify(input.ffmpegArgs),
      createdAt,
    );
  return listFactoryJobs(db, 1, id)[0];
}

export function listFactoryJobs(db: ZeroFrameDB, limit = 50, id?: string): FactoryJobRow[] {
  const raw = ensureLabSchema(db);
  const rows = (
    id
      ? raw.prepare('SELECT * FROM lab_factory_jobs WHERE id = ?').all(id)
      : raw
          .prepare('SELECT * FROM lab_factory_jobs ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(limit)
  ) as Array<Record<string, string | null>>;
  return rows.map((r) => ({
    id: String(r.id),
    kind: String(r.kind),
    clip_ids: JSON.parse(String(r.clip_ids_json ?? '[]')),
    params: JSON.parse(String(r.params_json ?? '{}')),
    output_path: (r.output_path as string | null) ?? null,
    status: String(r.status),
    ffmpeg_args: JSON.parse(String(r.ffmpeg_args_json ?? '[]')),
    created_at: String(r.created_at),
    error: (r.error as string | null) ?? null,
  }));
}
