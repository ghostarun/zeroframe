/**
 * Squad Hub Phase 2 — Multi-POV FFmpeg engine.
 *
 * Pure argv builders (no I/O) for:
 *  - single-POV clip extraction (privacy-safe Track 2 + Track 4 audio routing),
 *  - Quad Grid (2–4 synchronized POVs tiled into one 1920x1080 frame),
 *  - Director Cut (seamless single-stream reel switching between players' POVs),
 * plus idle-safe low-priority runners built on the Lab job spawner.
 *
 * PRIVACY INVARIANT: for 4-track OBS recordings, Track 1 (`a:0`, master mix that already
 * contains Discord) and Track 3 (`a:2`, friends' Discord voices) are NEVER mapped unless the
 * caller explicitly opts in with `includeDiscordAudio`. Default mix = Track 2 Game (`a:1`) +
 * Track 4 Mic (`a:3`).
 */
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveFfmpegBinary } from '../services/binaryResolver.js';
import { escapeFfmpegDrawtext } from '../services/exporter.js';
import { spawnLowPriority } from '../lab/labJobRunner.js';

export const POV_EXTRACT_MAX_SEC = 30;
export const MULTI_POV_HD_CAP_SEC = 120;
export const MULTI_POV_DISCORD_CAP_SEC = 60;

/** Ear-saver limiter: fixed ceiling, no auto-gain makeup (level=disabled). */
export const EAR_SAVER_LIMITER = 'alimiter=limit=-1.5dB:level=disabled:attack=5:release=50';

export type MultiPovEncoder = 'nvenc' | 'x264';

export class MultiPovError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string = 'multi_pov_error',
  ) {
    super(message);
    this.name = 'MultiPovError';
  }
}

const fmtSec = (x: number): string => (Math.round(x * 1000) / 1000).toFixed(3);

function finitePositive(x: unknown, fallback: number): number {
  return typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : fallback;
}

/** Nameplate text: single line, short, then escaped for `drawtext=text='...'` with `expansion=none`. */
export function safeNameplate(label: string | undefined, fallback: string): string {
  const clean = String(label ?? '')
    .replace(/[\u0000-\u001f\u007f\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
  return escapeFfmpegDrawtext(clean || fallback);
}

const FONT_CANDIDATES = [
  process.env.ZEROFRAME_NAMEPLATE_FONT ?? '',
  ...(process.platform === 'win32'
    ? [
        path.join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts', 'segoeuib.ttf'),
        path.join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts', 'arialbd.ttf'),
        path.join(process.env.WINDIR ?? 'C:\\Windows', 'Fonts', 'arial.ttf'),
      ]
    : [
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
        '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
        '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
        '/Library/Fonts/Arial.ttf',
      ]),
];

let cachedFont: string | null | undefined;

/**
 * drawtext without `fontfile` relies on fontconfig, which is absent in Windows static FFmpeg
 * builds (FFmpeg crashes with "Cannot load default config file"). Resolve a concrete TTF instead.
 */
export function resolveNameplateFont(): string | null {
  if (cachedFont !== undefined) return cachedFont;
  cachedFont = FONT_CANDIDATES.find((f) => f && fs.existsSync(f)) ?? null;
  return cachedFont;
}

/** Escapes a font path for `fontfile='...'` inside a filtergraph (forward slashes, escaped drive colon). */
export function escapeFontPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/'/g, '').replace(/:/g, '\\:');
}

function nameplateFilter(text: string, fontsize: number, pad: number, fontFile: string | null): string {
  const font = fontFile ? `fontfile='${escapeFontPath(fontFile)}':` : '';
  return `drawtext=${font}text='${text}':expansion=none:fontsize=${fontsize}:fontcolor=white@0.95:box=1:boxcolor=black@0.6:boxborderw=${Math.round(fontsize / 3)}:x=${pad}:y=h-th-${pad}`;
}

const AUDIO_FMT = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';

/**
 * Audio source selection for one input. Returns a filter chain (without output label) or null
 * when the input contributes no audio.
 */
function audioSourceChain(
  inputIdx: number,
  opts: { hasAudio?: boolean; has4Tracks?: boolean; includeDiscordAudio?: boolean },
): string | null {
  if (opts.hasAudio === false) return null;
  if (opts.has4Tracks) {
    if (opts.includeDiscordAudio) {
      // Explicit opt-in only: Track 2 Game + Track 3 Discord + Track 4 Mic (still never Track 1 master).
      return `[${inputIdx}:a:1][${inputIdx}:a:2][${inputIdx}:a:3]amix=inputs=3:duration=longest:dropout_transition=0:normalize=0,${AUDIO_FMT}`;
    }
    // Privacy default: Track 2 Game + Track 4 Mic.
    return `[${inputIdx}:a:1][${inputIdx}:a:3]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,${AUDIO_FMT}`;
  }
  return `[${inputIdx}:a:0]${AUDIO_FMT}`;
}

function videoEncodeArgs(opts: {
  encoder: MultiPovEncoder;
  discord?: { totalSec: number } | null;
  videoKbps?: number;
}): string[] {
  if (opts.discord) {
    const audioKbps = 96;
    const totalKbps = Math.max(450, Math.floor((9.2 * 8192) / Math.max(5, opts.discord.totalSec)));
    const videoKbps = Math.max(320, totalKbps - audioKbps);
    return [
      '-c:v', 'libx264', '-preset', 'veryfast',
      '-b:v', `${videoKbps}k`, '-maxrate', `${Math.round(videoKbps * 1.15)}k`, '-bufsize', `${videoKbps * 2}k`,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', `${audioKbps}k`,
      '-movflags', '+faststart',
    ];
  }
  if (opts.encoder === 'nvenc') {
    const k = opts.videoKbps;
    const rate = k ? ['-b:v', `${k}k`, '-maxrate', `${Math.round(k * 1.4)}k`, '-bufsize', `${k * 2}k`] : ['-b:v', '6M', '-maxrate', '9M', '-bufsize', '12M'];
    return [
      '-c:v', 'h264_nvenc', '-preset', 'p5', '-rc', 'vbr', ...rate,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k',
      '-movflags', '+faststart',
    ];
  }
  return [
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k',
    '-movflags', '+faststart',
  ];
}

// ---------------------------------------------------------------------------
// 1. Single POV extract
// ---------------------------------------------------------------------------

export interface PovExtractOptions {
  inputPath: string;
  outputPath: string;
  startSec: number;
  durationSec: number;
  has4Tracks: boolean;
  /** False: the recording has no sound at all. */
  hasAudio?: boolean;
  includeDiscordAudio?: boolean;
  /** Default `nvenc` (1080p60 ~6 Mbps). `x264` is the CPU fallback at 720p60. */
  encoder?: MultiPovEncoder;
  /** Longest length allowed (default POV_EXTRACT_MAX_SEC). */
  maxSec?: number;
  /** Average NVENC bitrate (default 6000). */
  videoKbps?: number;
}

export function buildPovExtractFfmpegArgs(opts: PovExtractOptions): string[] {
  if (!opts.inputPath || !opts.outputPath) {
    throw new MultiPovError(400, 'inputPath and outputPath are required', 'invalid_paths');
  }
  const encoder: MultiPovEncoder = opts.encoder ?? 'nvenc';
  const startSec = Math.max(0, Number.isFinite(opts.startSec) ? opts.startSec : 0);
  const maxSec = opts.maxSec ?? POV_EXTRACT_MAX_SEC;
  const durationSec = Math.min(maxSec, finitePositive(opts.durationSec, maxSec));
  const [w, h] = encoder === 'nvenc' ? [1920, 1080] : [1280, 720];

  const filters: string[] = [
    `[0:v:0]fps=60,scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=yuv420p[vout]`,
  ];
  const audio = audioSourceChain(0, {
    hasAudio: opts.hasAudio,
    has4Tracks: opts.has4Tracks,
    includeDiscordAudio: opts.has4Tracks ? opts.includeDiscordAudio === true : false,
  }) ?? 'anullsrc=channel_layout=stereo:sample_rate=48000';
  filters.push(`${audio},${EAR_SAVER_LIMITER}[aout]`);

  return [
    '-y', '-hide_banner', '-loglevel', 'error', '-threads', '2',
    '-ss', fmtSec(startSec), '-t', fmtSec(durationSec), '-i', opts.inputPath,
    '-filter_complex', filters.join(';'),
    '-map', '[vout]', '-map', '[aout]',
    '-t', fmtSec(durationSec),
    ...videoEncodeArgs({ encoder, videoKbps: opts.videoKbps }),
    opts.outputPath,
  ];
}

// ---------------------------------------------------------------------------
// 2. Quad Grid
// ---------------------------------------------------------------------------

export interface QuadGridPov {
  filePath: string;
  label: string;
  /** Milliseconds into this POV's file that line up with the shared sync point. Normalized so the smallest is 0. */
  syncOffsetMs: number;
  muted?: boolean;
  hasAudio?: boolean;
  /** Raw 4-track OBS recording: audio is taken from Track 2 + Track 4 only. */
  has4Tracks?: boolean;
}

export interface QuadGridOptions {
  povs: QuadGridPov[];
  outputPath: string;
  preset: '1080p' | 'discord_10mb';
  maxDurationSec: number;
  /** Seconds after the shared sync point to begin (default 0). */
  startSec?: number;
  /** Layout for exactly 2 POVs (default side_by_side). */
  twoUpLayout?: 'side_by_side' | 'stacked';
  encoder?: MultiPovEncoder;
  /** TTF for nameplates; default = resolveNameplateFont(). `null` = rely on fontconfig. */
  fontFile?: string | null;
}

export function computeSyncTrims(povs: Array<{ syncOffsetMs: number }>): number[] {
  const offsets = povs.map((p) => (Number.isFinite(p.syncOffsetMs) ? p.syncOffsetMs : 0));
  const min = Math.min(...offsets);
  return offsets.map((o) => (o - min) / 1000);
}

export function buildQuadGridFfmpegArgs(opts: QuadGridOptions): string[] {
  const n = opts.povs.length;
  if (n < 2 || n > 4) {
    throw new MultiPovError(400, `Quad Grid needs 2–4 POVs (got ${n})`, 'invalid_pov_count');
  }
  const isDiscord = opts.preset === 'discord_10mb';
  const cap = isDiscord ? MULTI_POV_DISCORD_CAP_SEC : MULTI_POV_HD_CAP_SEC;
  const dur = Math.min(cap, finitePositive(opts.maxDurationSec, cap));
  const baseStart = Math.max(0, Number.isFinite(opts.startSec) ? Number(opts.startSec) : 0);
  const trims = computeSyncTrims(opts.povs);
  const layout = n === 2 ? (opts.twoUpLayout ?? 'side_by_side') : 'grid';
  const fps = isDiscord ? 30 : 60;
  const fontFile = opts.fontFile === undefined ? resolveNameplateFont() : opts.fontFile;

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '2'];
  const filters: string[] = [];
  const tiles: string[] = [];
  const audioLabels: string[] = [];

  opts.povs.forEach((pov, i) => {
    if (!pov.filePath) throw new MultiPovError(400, `POV ${i + 1} has no filePath`, 'invalid_paths');
    args.push('-ss', fmtSec(baseStart + trims[i]!), '-t', fmtSec(dur), '-i', pov.filePath);

    const plate = nameplateFilter(safeNameplate(pov.label, `P${i + 1}`), layout === 'side_by_side' ? 30 : 26, 18, fontFile);
    let tileChain: string;
    if (layout === 'side_by_side') {
      // 960x1080 center crop-fill (crosshair stays centered)
      tileChain = 'scale=960:1080:force_original_aspect_ratio=increase:flags=lanczos,crop=960:1080';
    } else if (layout === 'stacked') {
      // full 16:9 frame at 960x540, centered in a 1920x540 row
      tileChain = 'scale=960:540:force_original_aspect_ratio=decrease:flags=lanczos,pad=960:540:(ow-iw)/2:(oh-ih)/2:black,' +
        `${plate},pad=1920:540:480:0:0x0a0c10`;
    } else {
      tileChain = 'scale=960:540:force_original_aspect_ratio=decrease:flags=lanczos,pad=960:540:(ow-iw)/2:(oh-ih)/2:black';
    }
    const withPlate = layout === 'stacked' ? tileChain : `${tileChain},${plate}`;
    filters.push(`[${i}:v:0]fps=${fps},${withPlate},setsar=1,format=yuv420p,setpts=PTS-STARTPTS[t${i}]`);
    tiles.push(`[t${i}]`);

    if (!pov.muted) {
      const src = audioSourceChain(i, { hasAudio: pov.hasAudio, has4Tracks: pov.has4Tracks });
      if (src) {
        filters.push(`${src},asetpts=PTS-STARTPTS[a${i}]`);
        audioLabels.push(`[a${i}]`);
      }
    }
  });

  if (layout === 'side_by_side') {
    filters.push(`${tiles.join('')}hstack=inputs=2:shortest=1[grid]`);
  } else if (layout === 'stacked') {
    filters.push(`${tiles.join('')}vstack=inputs=2:shortest=1[grid]`);
  } else {
    if (n === 3) {
      filters.push(`color=c=0x0a0c10:s=960x540:r=${fps}:d=${fmtSec(dur)},format=yuv420p,setsar=1[t3]`);
      tiles.push('[t3]');
    }
    filters.push(`${tiles.join('')}xstack=inputs=4:layout=0_0|960_0|0_540|960_540:shortest=1[grid]`);
  }

  let gridOut = '[grid]';
  if (isDiscord) {
    filters.push('[grid]scale=1280:720:flags=lanczos,setsar=1[gridout]');
    gridOut = '[gridout]';
  }

  if (audioLabels.length === 0) {
    filters.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${fmtSec(dur)}[aout]`);
  } else if (audioLabels.length === 1) {
    filters.push(`${audioLabels[0]}${EAR_SAVER_LIMITER}[aout]`);
  } else {
    const gain = (1 / Math.sqrt(audioLabels.length)).toFixed(3);
    filters.push(
      `${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=shortest:dropout_transition=0:normalize=0,volume=${gain},${EAR_SAVER_LIMITER}[aout]`,
    );
  }

  args.push(
    '-filter_complex', filters.join(';'),
    '-map', gridOut, '-map', '[aout]',
    '-t', fmtSec(dur), '-shortest',
    ...videoEncodeArgs({ encoder: opts.encoder ?? 'x264', discord: isDiscord ? { totalSec: dur } : null }),
    opts.outputPath,
  );
  return args;
}

// ---------------------------------------------------------------------------
// 3. Director Cut
// ---------------------------------------------------------------------------

export interface DirectorCutSegment {
  filePath: string;
  startSec: number;
  endSec: number;
  label: string;
  hasAudio?: boolean;
  has4Tracks?: boolean;
}

export interface DirectorCutOptions {
  segments: DirectorCutSegment[];
  outputPath: string;
  format: '16x9' | '9x16' | 'discord_10mb';
  encoder?: MultiPovEncoder;
  /** TTF for nameplates; default = resolveNameplateFont(). `null` = rely on fontconfig. */
  fontFile?: string | null;
}

export interface DirectorCutTimelineEntry {
  index: number;
  filePath: string;
  srcStartSec: number;
  durationSec: number;
  label: string;
}

/** Validates, then truncates segments to the format's total duration cap. */
export function planDirectorCutTimeline(
  segments: DirectorCutSegment[],
  format: DirectorCutOptions['format'],
): DirectorCutTimelineEntry[] {
  if (!segments.length) {
    throw new MultiPovError(400, 'Director Cut needs at least one segment', 'empty_director_cut');
  }
  const cap = format === 'discord_10mb' ? MULTI_POV_DISCORD_CAP_SEC : MULTI_POV_HD_CAP_SEC;
  const out: DirectorCutTimelineEntry[] = [];
  let total = 0;
  for (const [i, s] of segments.entries()) {
    if (!s.filePath) throw new MultiPovError(400, `Segment ${i + 1} has no filePath`, 'invalid_paths');
    const start = Math.max(0, Number.isFinite(s.startSec) ? s.startSec : 0);
    const end = Number.isFinite(s.endSec) ? s.endSec : start;
    if (end - start < 0.25) {
      throw new MultiPovError(400, `Segment ${i + 1} must be at least 0.25s long`, 'invalid_segment');
    }
    const remaining = cap - total;
    if (remaining < 0.25) break;
    const dur = Math.min(end - start, remaining);
    out.push({ index: out.length, filePath: s.filePath, srcStartSec: start, durationSec: dur, label: s.label });
    total += dur;
  }
  return out;
}

export function buildDirectorCutFfmpegArgs(opts: DirectorCutOptions): string[] {
  const timeline = planDirectorCutTimeline(opts.segments, opts.format);
  const isVertical = opts.format === '9x16';
  const isDiscord = opts.format === 'discord_10mb';
  const [w, h] = isVertical ? [1080, 1920] : isDiscord ? [1280, 720] : [1920, 1080];
  const fps = isDiscord ? 30 : 60;
  const totalSec = timeline.reduce((s, t) => s + t.durationSec, 0);
  const fontFile = opts.fontFile === undefined ? resolveNameplateFont() : opts.fontFile;

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '2'];
  const filters: string[] = [];
  const concatInputs: string[] = [];

  for (const t of timeline) {
    const i = t.index;
    const seg = opts.segments[i]!;
    args.push('-ss', fmtSec(t.srcStartSec), '-t', fmtSec(t.durationSec), '-i', t.filePath);

    const frame = isVertical
      ? `crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=${w}:${h}:flags=lanczos`
      : `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`;
    const plate = nameplateFilter(
      safeNameplate(t.label, `POV ${i + 1}`),
      isVertical ? 44 : isDiscord ? 26 : 34,
      isVertical ? 64 : 28,
      fontFile,
    );
    filters.push(
      `[${i}:v:0]fps=${fps},${frame},setsar=1,${plate},format=yuv420p,trim=duration=${fmtSec(t.durationSec)},setpts=PTS-STARTPTS[v${i}]`,
    );

    // Click-free micro fades at every cut (exact-length, no acrossfade drift).
    const fadeOutSt = Math.max(0.05, t.durationSec - 0.06);
    const post = `afade=t=in:st=0:d=0.04,afade=t=out:st=${fmtSec(fadeOutSt)}:d=0.06,atrim=duration=${fmtSec(t.durationSec)},asetpts=PTS-STARTPTS`;
    const src = audioSourceChain(i, { hasAudio: seg.hasAudio, has4Tracks: seg.has4Tracks });
    if (src) {
      // apad guarantees audio never ends before its video segment (keeps concat in sync).
      filters.push(`${src},apad,${post}[a${i}]`);
    } else {
      filters.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${fmtSec(t.durationSec)},asetpts=PTS-STARTPTS[a${i}]`);
    }
    concatInputs.push(`[v${i}][a${i}]`);
  }

  filters.push(`${concatInputs.join('')}concat=n=${timeline.length}:v=1:a=1[vcat][acat]`);
  filters.push(`[acat]${EAR_SAVER_LIMITER}[aout]`);

  args.push(
    '-filter_complex', filters.join(';'),
    '-map', '[vcat]', '-map', '[aout]',
    ...videoEncodeArgs({ encoder: opts.encoder ?? 'x264', discord: isDiscord ? { totalSec } : null }),
    opts.outputPath,
  );
  return args;
}

// ---------------------------------------------------------------------------
// Idle-safe runners
// ---------------------------------------------------------------------------

export interface MultiPovRunOptions {
  /** If provided and returns true (before or during the render), the job is deferred/aborted. */
  isGameActive?: () => boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  onChild?: (child: ChildProcess) => void;
  ffmpegBinary?: string;
}

function outputPathOf(args: string[]): string {
  return args[args.length - 1]!;
}

const GAME_TEXT = 'A game is running. Try again when it is closed.';

/** Runs a built argv at low priority; refuses while a game is active and aborts if one starts. */
export async function runMultiPovFfmpeg(args: string[], opts: MultiPovRunOptions = {}): Promise<{ outputPath: string; bytes: number }> {
  if (opts.isGameActive?.()) {
    throw new MultiPovError(409, GAME_TEXT, 'DEFERRED');
  }
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  if (opts.signal?.aborted) controller.abort();
  const poll = opts.isGameActive
    ? setInterval(() => {
        if (opts.isGameActive!()) controller.abort();
      }, 1000)
    : null;

  const outputPath = outputPathOf(args);
  let ended: Promise<unknown> = Promise.resolve();
  try {
    await spawnLowPriority(opts.ffmpegBinary ?? resolveFfmpegBinary(), args, {
      signal: controller.signal,
      timeoutMs: opts.timeoutMs ?? 300_000,
      onChild: (child) => {
        ended = new Promise((resolve) => { child.once('close', resolve); child.once('error', resolve); });
        opts.onChild?.(child);
      },
    });
  } catch (err) {
    // Windows refuses to delete the half file until the killed process is really gone.
    await Promise.race([ended, new Promise((resolve) => { setTimeout(resolve, 5_000).unref(); })]);
    try { fs.rmSync(outputPath, { force: true }); } catch { /* cleared at the next start */ }
    if ((err as { code?: string })?.code === 'DEFERRED') throw new MultiPovError(409, GAME_TEXT, 'DEFERRED');
    // The player sees this text on the Squad page; what FFmpeg said goes to the log.
    console.warn(`[squad] FFmpeg failed: ${(err as Error)?.message}`);
    throw new MultiPovError(500, 'The video could not be made from this recording.', 'render_failed');
  } finally {
    if (poll) clearInterval(poll);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
  const bytes = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
  if (bytes <= 0) {
    throw new MultiPovError(500, 'FFmpeg completed without writing output MP4', 'render_failed');
  }
  return { outputPath, bytes };
}

/** Extracts a POV clip; if NVENC fails (no GPU / driver), retries once with the libx264 720p60 fallback. */
export async function renderPovExtract(
  opts: PovExtractOptions,
  run: MultiPovRunOptions = {},
): Promise<{ outputPath: string; bytes: number; encoder: MultiPovEncoder }> {
  const encoder = opts.encoder ?? 'nvenc';
  try {
    const res = await runMultiPovFfmpeg(buildPovExtractFfmpegArgs({ ...opts, encoder }), run);
    return { ...res, encoder };
  } catch (err) {
    if (encoder !== 'nvenc' || (err as { code?: string })?.code === 'DEFERRED' || run.signal?.aborted) throw err;
    const res = await runMultiPovFfmpeg(buildPovExtractFfmpegArgs({ ...opts, encoder: 'x264' }), run);
    return { ...res, encoder: 'x264' };
  }
}

export function renderQuadGrid(opts: QuadGridOptions, run: MultiPovRunOptions = {}) {
  return runMultiPovFfmpeg(buildQuadGridFfmpegArgs(opts), run);
}

export function renderDirectorCut(opts: DirectorCutOptions, run: MultiPovRunOptions = {}) {
  return runMultiPovFfmpeg(buildDirectorCutFfmpegArgs(opts), { timeoutMs: 600_000, ...run });
}
