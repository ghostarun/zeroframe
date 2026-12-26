import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getOutputRoot, isLibraryReadOnly } from '../paths.js';
import type { ZeroFrameDB } from '../db.js';
import type {
  AudioMixConfig,
  ClipRecord,
  ExportPreset,
  ExportRecord,
  SmartDiscordPlan,
  SmartDiscordPlanInput,
} from '../types.js';
import { lowerPriority } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary } from './binaryResolver.js';
import { withMediaLock, withMediaLocks } from './mediaLock.js';
import {
  buildMicCleanupFilterChain,
  resolveAudioMixPreset,
  type AudioMixPresetId,
  type MicCleanupOptions,
} from './audioCleanup.js';
import {
  buildWebcamCompositeFilterGraph,
  normalizeWebcamCompositeCorner,
  normalizeWebcamCompositeShape,
  type WebcamCompositeOptions,
  type WebcamOverlayRequest,
} from './webcamComposite.js';
import { escapeFontPath, resolveNameplateFont } from '../squad/multiPovExporter.js';
import type { SseHub } from './sse.js';

const execFileAsync = promisify(execFile);

// ZF-06: Conservative 8% MP4 mux/VBR burst overhead so Discord 10/25/50 MB caps never overshoot
const CONTAINER_OVERHEAD_PCT = 8;

/**
 * ZF-01: Formats an FFmpeg argv array into an auditable, copy-paste-safe PowerShell command string.
 * Uses single-quoted PowerShell literals ('...' with internal ' doubled to '') so `$()`,
 * `$env:...`, backticks, quotes, and semicolons are 100% inert literals on copy-paste.
 */
export function formatFfmpegCommand(args: string[]): string {
  const quoteArg = (arg: string): string => {
    if (arg === '') return "''";
    if (/^[A-Za-z0-9_./\\:+-]+$/.test(arg)) {
      return arg;
    }
    return `'${arg.replace(/'/g, "''")}'`;
  };
  return ['ffmpeg', ...args.map(quoteArg)].join(' ');
}

interface ResolutionTier {
  width: number;
  height: number;
  fps: number;
  minBpp: number;
}

const DISCORD_QUALITY_LADDER: ResolutionTier[] = [
  { width: 1920, height: 1080, fps: 60, minBpp: 0.034 }, // >= ~4230 kbps
  { width: 1280, height: 720, fps: 60, minBpp: 0.038 }, // >= ~2100 kbps
  { width: 1920, height: 1080, fps: 30, minBpp: 0.032 }, // >= ~1990 kbps
  { width: 1280, height: 720, fps: 30, minBpp: 0.032 }, // >= ~885 kbps
  { width: 854, height: 480, fps: 30, minBpp: 0.0 }, // ultimate fallback
];

/**
 * Pure math helper for Discord Smart Size exports (10 MB / 25 MB / 50 MB).
 * Computes exact available video bitrate after audio & MP4 container overhead (8%),
 * and automatically recommends stepping down resolution/FPS (1080p60 -> 720p60 ->
 * 1080p30 -> 720p30 -> 480p30) when bits-per-pixel drops below crisp gameplay clarity.
 */
export function computeSmartDiscordEncodePlan(input: SmartDiscordPlanInput): SmartDiscordPlan {
  const durationSec = Math.max(1, Number(input.durationSec));
  const targetMb = Math.max(1, Number(input.targetMb));
  const sourceWidth = Math.max(320, Math.round(input.sourceWidth || 1920));
  const sourceHeight = Math.max(240, Math.round(input.sourceHeight || 1080));
  const sourceFps = Math.max(15, Math.round(input.sourceFps ?? 60));

  // Match Astra's exact calculation: 10 MB = 80 megabits -> 80,000 kb / 60s = 1333 kbps (1.33 Mbps)
  const theoreticalTotalKbps = Math.round((targetMb * 8000) / durationSec);
  const usableTotalKbps = Math.max(
    180,
    Math.floor(theoreticalTotalKbps * (1 - CONTAINER_OVERHEAD_PCT / 100)),
  );

  // Dynamically adapt audio bitrate when total budget is tight so video keeps crispness
  let audioKbps = Math.round(input.audioKbps ?? 128);
  if (usableTotalKbps < 900) {
    audioKbps = Math.min(audioKbps, 64);
  } else if (usableTotalKbps < 1800) {
    audioKbps = Math.min(audioKbps, 96);
  } else if (usableTotalKbps >= 6000) {
    audioKbps = Math.max(audioKbps, 160);
  }
  audioKbps = Math.min(audioKbps, Math.max(48, Math.floor(usableTotalKbps * 0.25)));

  const videoKbps = Math.max(150, usableTotalKbps - audioKbps);

  // Filter candidate ladder so we never upscale beyond source dimensions/fps
  // and fit the picture INTO the tier, so 21:9, 16:10 and 4:3 are not squashed to 16:9.
  const candidates = DISCORD_QUALITY_LADDER.map((tier) => {
    const scale = Math.min(1, tier.width / sourceWidth, tier.height / sourceHeight);
    const even = (n: number): number => Math.max(2, Math.round((n * scale) / 2) * 2);
    return {
      width: even(sourceWidth),
      height: even(sourceHeight),
      fps: Math.min(tier.fps, sourceFps),
      minBpp: tier.minBpp,
    };
  });

  let chosen = candidates[candidates.length - 1];
  for (const tier of candidates) {
    const bpp = (videoKbps * 1000) / (tier.width * tier.height * tier.fps);
    if (bpp >= tier.minBpp) {
      chosen = tier;
      break;
    }
  }

  const bitsPerPixel = Number(
    ((videoKbps * 1000) / (chosen.width * chosen.height * chosen.fps)).toFixed(4),
  );
  const estimatedFinalMb = Number(
    ((((videoKbps + audioKbps) / (1 - CONTAINER_OVERHEAD_PCT / 100)) * durationSec) / 8000).toFixed(
      2,
    ),
  );
  const steppedDown =
    chosen.width < sourceWidth || chosen.height < sourceHeight || chosen.fps < sourceFps;

  let qualityRating: SmartDiscordPlan['qualityRating'] = 'crisp';
  if (bitsPerPixel >= 0.065) qualityRating = 'ultra';
  else if (bitsPerPixel >= 0.036) qualityRating = 'crisp';
  else if (bitsPerPixel >= 0.024) qualityRating = 'acceptable';
  else qualityRating = 'tight';

  const theoreticalMbps = (theoreticalTotalKbps / 1000).toFixed(2);
  const rationale = steppedDown
    ? `${Math.round(durationSec)}s at ${targetMb} MB yields ${theoreticalMbps} Mbps theoretical (${videoKbps} kbps video after ${audioKbps} kbps audio & ${CONTAINER_OVERHEAD_PCT}% container overhead); stepped down from ${sourceWidth}x${sourceHeight}@${sourceFps} to ${chosen.width}x${chosen.height}@${chosen.fps} for crisp gameplay clarity.`
    : `${Math.round(durationSec)}s at ${targetMb} MB yields ${theoreticalMbps} Mbps theoretical (${videoKbps} kbps video after ${audioKbps} kbps audio & ${CONTAINER_OVERHEAD_PCT}% container overhead); native ${chosen.width}x${chosen.height}@${chosen.fps} preserved cleanly.`;

  return {
    durationSec,
    targetMb,
    theoreticalTotalKbps,
    containerOverheadPct: CONTAINER_OVERHEAD_PCT,
    usableTotalKbps,
    audioKbps,
    videoKbps,
    recommendedWidth: chosen.width,
    recommendedHeight: chosen.height,
    recommendedFps: chosen.fps,
    bitsPerPixel,
    estimatedFinalMb,
    steppedDown,
    qualityRating,
    rationale,
  };
}

export type HardwareVideoEncoder = 'nvenc' | 'amf' | 'qsv' | 'cpu';

export interface BuildFfmpegExportOptions {
  inputPath: string;
  outputPath: string;
  preset: ExportPreset;
  startSec?: number;
  endSec?: number;
  audioMix: AudioMixConfig;
  audioTrackCount?: number;
  smartPlan?: SmartDiscordPlan | null;
  useNvenc?: boolean;
  hwEncoder?: HardwareVideoEncoder;
  killfeedZoom?: boolean;
  hudRemix?: boolean;
  game?: string;
  watermarkText?: string;
  /** v8.8.0: non-destructive Track 4 Mic cleanup, applied in filter_complex before amix. */
  micCleanup?: MicCleanupOptions;
  /** v8.8.0: one-click Game / Discord / Mic mix preset (overrides `audioMix` when set). */
  audioPreset?: AudioMixPresetId;
  /** v8.9.0: post-recording sidecar webcam overlay composited as FFmpeg input #1. */
  webcamComposite?: WebcamCompositeOptions;
  /** Canvas dimensions used for sidecar webcam placement when no preset overrides them. */
  canvasWidth?: number;
  canvasHeight?: number;
  /** Clip start offset within its parent match (used to align match-relative sidecar offset). */
  clipMatchOffsetSec?: number;
}

const dbToLinearGain = (db: number): number => Number(Math.pow(10, db / 20).toFixed(4));

/**
 * v8.8.0: Resolves the effective audio mix. A named preset wins; otherwise an explicit custom mix is
 * kept; otherwise, if mic cleanup is requested, the pre-mixed Track 1 is replaced by Game+Discord+Mic
 * (`full_squad`) so the cleaned Mic is actually audible in the export.
 */
export function resolveEffectiveAudioMix(
  audioMix: AudioMixConfig,
  audioPreset: AudioMixPresetId | undefined,
  hasMicCleanup: boolean,
): AudioMixConfig {
  const presetId: AudioMixPresetId | undefined =
    audioPreset ?? (audioMix.mode !== 'custom' && hasMicCleanup ? 'full_squad' : undefined);
  if (!presetId) return audioMix;
  const p = resolveAudioMixPreset(presetId);
  const toCfg = (t: { enabled: boolean; gainDb: number }) => ({
    enabled: t.enabled,
    gain: t.enabled ? dbToLinearGain(t.gainDb) : 0,
  });
  return {
    mode: 'custom',
    tracks: { game: toCfg(p.game), discord: toCfg(p.discord), mic: toCfg(p.mic) },
  };
}

/**
 * ZF-02: Safely escapes text for FFmpeg's `drawtext=text='...':expansion=none` filter expression.
 * Neutralizes `\`, `'`, `:`, `%`, `,`, `;`, `[`, `]` across FFmpeg's multi-pass `av_get_token` +
 * `av_opt_set_from_string` parsers. Apostrophes (e.g. "King's Row") use FFmpeg's safe quote-break
 * idiom `'\\\''` (close quote, escaped backslash + escaped apostrophe outside quotes, reopen quote)
 * preventing single-quote breakout and arbitrary option/filter injection.
 */
export function escapeFfmpegDrawtext(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/\\/g, '\\\\\\\\')
    .replace(/:/g, '\\:')
    .replace(/%/g, '\\%')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/'/g, "'\\\\\\''");
}

/**
 * Builds exact, auditable FFmpeg CLI arguments for all 6 ZeroFrame export presets:
 * - fast_trim (keyframe-aligned stream copy + -avoid_negative_ts make_zero)
 * - exact_trim (frame-accurate NVENC HEVC with -tag:v hvc1 / libx264 fallback)
 * - discord_10mb / discord_25mb / discord_50mb (Smart Size H.264 MP4 + 4-track audio mix)
 * - shorts_9x16 (1080x1920 blurred BG + centered gameplay + optional OW2 killfeed zoom)
 */
export function buildFfmpegExportArgs(opts: BuildFfmpegExportOptions): string[] {
  const args: string[] = ['-y'];
  const hasStart = opts.startSec !== undefined && opts.startSec > 0;
  const hasEnd = opts.endSec !== undefined && opts.endSec > (opts.startSec ?? 0);

  const micCleanupChain = buildMicCleanupFilterChain(opts.micCleanup);
  const hasWebcamComposite = Boolean(opts.webcamComposite?.sidecarPath);
  const audioTrackCount =
    opts.audioTrackCount !== undefined && Number.isFinite(opts.audioTrackCount)
      ? Math.max(0, Math.floor(opts.audioTrackCount))
      : 4;
  // v8.8.0: fast_trim with cleanup/preset keeps the video stream-copied and only re-encodes audio
  // v8.9.0: webcam overlay compositing MUST re-encode video (cannot stream-copy with burn-in)
  const fastTrimAudioRemix =
    opts.preset === 'fast_trim' &&
    !hasWebcamComposite &&
    audioTrackCount >= 4 &&
    (micCleanupChain.length > 0 || opts.audioPreset !== undefined);

  // Fast trim uses input seeking + stream copy (zero re-encode)
  if (opts.preset === 'fast_trim' && !fastTrimAudioRemix && !hasWebcamComposite) {
    if (hasStart) args.push('-ss', String(opts.startSec));
    if (hasEnd) args.push('-to', String(opts.endSec));
    // ZF-13: -avoid_negative_ts make_zero prevents broken start timestamps on stream-copy cuts
    args.push('-i', opts.inputPath, '-c', 'copy', '-map', '0', '-avoid_negative_ts', 'make_zero');
    if (opts.outputPath.toLowerCase().endsWith('.mp4')) {
      args.push('-movflags', '+faststart');
    }
    args.push(opts.outputPath);
    return args;
  }

  // Exact / Discord / Shorts (or fast_trim forced to re-encode for webcam composite): decode input then apply accurate trim
  if (hasStart) args.push('-ss', String(opts.startSec));
  if (hasEnd) args.push('-to', String(opts.endSec));
  args.push('-i', opts.inputPath);

  // v8.9.0: Add sidecar webcam as FFmpeg input #1, aligned to export startSec + clip match offset
  if (hasWebcamComposite && opts.webcamComposite) {
    const sidecarOffsetSec =
      typeof opts.webcamComposite.sidecarOffsetSec === 'number' &&
      Number.isFinite(opts.webcamComposite.sidecarOffsetSec)
        ? Math.max(0, opts.webcamComposite.sidecarOffsetSec)
        : 0;
    const clipMatchOffsetSec =
      typeof opts.clipMatchOffsetSec === 'number' && Number.isFinite(opts.clipMatchOffsetSec)
        ? Math.max(0, opts.clipMatchOffsetSec)
        : 0;
    const alignedStart = Math.max(
      0,
      Number(((opts.startSec ?? 0) + clipMatchOffsetSec - sidecarOffsetSec).toFixed(3)),
    );
    args.push('-ss', String(alignedStart), '-i', opts.webcamComposite.sidecarPath);
  }

  const filterChains: string[] = [];
  let videoMap = '0:v:0';
  let audioMap = audioTrackCount > 0 ? '0:a:0?' : '';

  // The bundled FFmpeg has no fontconfig: drawtext without a font file crashes it. No font, no watermark.
  const watermarkFont = opts.watermarkText ? resolveNameplateFont() : null;
  const watermark = opts.watermarkText && watermarkFont ? escapeFfmpegDrawtext(opts.watermarkText) : '';
  const hasWatermark = watermark.length > 0;
  const videoFinalOrPre = hasWatermark || hasWebcamComposite ? '[vpre]' : '[vout]';

  // ---- Video filter graph ----
  if (opts.preset === 'shorts_9x16') {
    if (opts.hudRemix) {
      // Full-height 9:16 gameplay center crop + measured per-game killfeed & HUD overlays (below RTSS strip, framed)
      const kfSpec =
        opts.game === 'overwatch2'
          ? { crop: 'crop=iw*0.27:ih*0.24:iw*0.72:ih*0.068,scale=540:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: 'W-w-18:190' }
          : opts.game === 'the_finals'
            ? { crop: 'crop=iw*0.245:ih*0.12:iw*0.74:ih*0.038,scale=520:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: 'W-w-18:150' }
            : { crop: 'crop=iw*0.26:ih*0.21:iw*0.73:ih*0.055,scale=520:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: 'W-w-18:160' };
      const hudSpec =
        opts.game === 'overwatch2'
          ? { crop: 'crop=iw*0.22:ih*0.165:iw*0.015:ih*0.785,scale=480:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: '24:H-h-40' }
          : opts.game === 'the_finals'
            ? { crop: 'crop=iw*0.225:ih*0.215:iw*0.02:ih*0.75,scale=460:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: '24:H-h-30' }
            : { crop: 'crop=iw*0.40:ih*0.14:iw*0.30:ih*0.85,scale=680:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: '(W-w)/2:H-h-36' };
      filterChains.push(
        '[0:v:0]split=3[main_src][kf_src][hud_src]',
        '[main_src]crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=1080:1920:flags=lanczos,setsar=1[main916]',
        `[kf_src]${kfSpec.crop}[kf]`,
        `[hud_src]${hudSpec.crop}[hud]`,
        `[main916][kf]overlay=${kfSpec.pos}[with_kf]`,
        `[with_kf][hud]overlay=${hudSpec.pos}${videoFinalOrPre}`,
      );
    } else {
      const baseChain = [
        '[0:v:0]split=2[fg_src][bg_src]',
        // Blurred at a quarter of the size: the same picture, seven times faster.
        '[bg_src]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:6,scale=1080:1920[bg]',
        '[fg_src]scale=1080:-2[fg]',
        '[bg][fg]overlay=(W-w)/2:(H-h)/2[main916]',
      ];
      if (opts.killfeedZoom) {
        // Optional top-right OW2 killfeed zoom overlay pinned near the top of the 9:16 canvas
        baseChain.push(
          '[0:v:0]crop=iw*0.31:ih*0.29:iw*0.68:ih*0.05,scale=720:-2[kf]',
          `[main916][kf]overlay=(W-w)/2:110${videoFinalOrPre}`,
        );
      } else {
        baseChain[baseChain.length - 1] = `[bg][fg]overlay=(W-w)/2:(H-h)/2${videoFinalOrPre}`;
      }
      filterChains.push(...baseChain);
    }
    videoMap = videoFinalOrPre;
  } else if (opts.smartPlan) {
    filterChains.push(
      `[0:v:0]scale=${opts.smartPlan.recommendedWidth}:${opts.smartPlan.recommendedHeight}:flags=lanczos,fps=${opts.smartPlan.recommendedFps}${videoFinalOrPre}`,
    );
    videoMap = videoFinalOrPre;
  }

  // v8.9.0: Composite sidecar webcam overlay on top of the formatted canvas (before watermark)
  if (hasWebcamComposite && opts.webcamComposite) {
    const canvasW =
      opts.preset === 'shorts_9x16'
        ? 1080
        : opts.smartPlan
          ? opts.smartPlan.recommendedWidth
          : opts.canvasWidth && opts.canvasWidth > 0
            ? opts.canvasWidth
            : 1920;
    const canvasH =
      opts.preset === 'shorts_9x16'
        ? 1920
        : opts.smartPlan
          ? opts.smartPlan.recommendedHeight
          : opts.canvasHeight && opts.canvasHeight > 0
            ? opts.canvasHeight
            : 1080;
    const camBase = videoMap === '[vpre]' ? '[vpre]' : '[0:v:0]';
    const camOut = hasWatermark ? '[vcam]' : '[vout]';
    const camGraph = buildWebcamCompositeFilterGraph(
      opts.webcamComposite,
      canvasW,
      canvasH,
      1,
      camBase,
      camOut,
    );
    filterChains.push(...camGraph.filterNodes);
    videoMap = camGraph.outLabel;
  }

  // ZF-02: Burn-in title/tag watermark ALWAYS disables % macro expansion via `:expansion=none`
  if (hasWatermark) {
    const drawInput = videoMap === '[vpre]' || videoMap === '[vcam]' ? videoMap : '[0:v:0]';
    const fontSize = opts.preset === 'shorts_9x16' ? 28 : 22;
    filterChains.push(
      `${drawInput}drawtext=text='${watermark}':expansion=none:fontsize=${fontSize}:fontcolor=white@0.82:box=1:boxcolor=black@0.45:boxborderw=8:x=w-tw-24:y=h-th-24:fontfile='${escapeFontPath(watermarkFont!)}'[vout]`,
    );
    videoMap = '[vout]';
  }

  // ---- 4-Track Isolated Audio Mix (ZF-05 safe for 0-track & fewer-than-4-track clips) ----
  // Track 1 (0:a:0) = Mix; Track 2 (0:a:1) = Game; Track 3 (0:a:2) = Discord; Track 4 (0:a:3) = Mic
  const effectiveMix = resolveEffectiveAudioMix(
    opts.audioMix,
    audioTrackCount >= 4 ? opts.audioPreset : undefined,
    audioTrackCount >= 4 && micCleanupChain.length > 0,
  );
  if (audioTrackCount === 0) {
    audioMap = '';
  } else if (effectiveMix.mode === 'custom' && effectiveMix.tracks) {
    const activeInputs: string[] = [];
    const trackMap: Array<{ key: 'game' | 'discord' | 'mic'; streamIdx: number }> = [
      { key: 'game', streamIdx: 1 },
      { key: 'discord', streamIdx: 2 },
      { key: 'mic', streamIdx: 3 },
    ];
    let anyEnabled = false;

    for (const item of trackMap) {
      const cfg = effectiveMix.tracks[item.key];
      if (cfg && cfg.enabled && cfg.gain > 0) {
        anyEnabled = true;
        if (item.streamIdx < audioTrackCount) {
          const clampedGain = Math.min(2.0, Math.max(0.0, Number(cfg.gain))).toFixed(2);
          const label = `a_${item.key}`;
          // v8.8.0: cleanup runs on Track 4 Mic BEFORE gain + amix (source file is never modified)
          const pre = item.key === 'mic' && micCleanupChain.length > 0 ? `${micCleanupChain.join(',')},` : '';
          filterChains.push(`[0:a:${item.streamIdx}]${pre}volume=${clampedGain}[${label}]`);
          activeInputs.push(`[${label}]`);
        }
      }
    }

    if (activeInputs.length === 1) {
      audioMap = activeInputs[0];
    } else if (activeInputs.length > 1) {
      filterChains.push(
        `${activeInputs.join('')}amix=inputs=${activeInputs.length}:duration=longest:dropout_transition=0:normalize=0[aout]`,
      );
      audioMap = '[aout]';
    } else if (anyEnabled) {
      // Requested isolated track(s) exceed available streams -> fall back cleanly to 0:a:0?
      audioMap = '0:a:0?';
    } else {
      // All tracks muted -> drop audio cleanly
      audioMap = '';
    }
  }

  if (filterChains.length > 0) {
    args.push('-filter_complex', filterChains.join(';'));
  }

  args.push('-map', videoMap);
  if (audioMap) {
    args.push('-map', audioMap);
  } else {
    args.push('-an');
  }

  // ---- Video Codec & Rate Control (Multi-vendor: NVENC / AMD AMF / Intel QSV / CPU libx264) ----
  const hwEncoder: HardwareVideoEncoder = opts.hwEncoder ?? (opts.useNvenc === false ? 'cpu' : 'nvenc');
  if (opts.preset === 'fast_trim' && !hasWebcamComposite) {
    // v8.8.0: exact video stream copy; only the cleaned/remixed audio is re-encoded
    args.push('-c:v', 'copy', '-avoid_negative_ts', 'make_zero');
  } else if (opts.preset === 'exact_trim' || (opts.preset === 'fast_trim' && hasWebcamComposite)) {
    if (hwEncoder === 'nvenc') {
      // ZF-13: Tag HEVC in MP4 as hvc1 for Apple/Safari/Discord playback compatibility
      args.push('-c:v', 'hevc_nvenc', '-preset', 'p4', '-cq', '20', '-tag:v', 'hvc1');
    } else if (hwEncoder === 'amf') {
      args.push('-c:v', 'hevc_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '20', '-tag:v', 'hvc1');
    } else if (hwEncoder === 'qsv') {
      args.push('-c:v', 'hevc_qsv', '-preset', 'veryfast', '-global_quality', '20', '-tag:v', 'hvc1');
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-threads', '2');
    }
    if (hasWebcamComposite) {
      args.push('-pix_fmt', 'yuv420p');
    }
  } else if (opts.preset === 'shorts_9x16') {
    if (hwEncoder === 'nvenc') {
      args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-b:v', '10000k', '-maxrate', '12000k', '-bufsize', '20000k');
    } else if (hwEncoder === 'amf') {
      args.push('-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'vbr_peak', '-b:v', '10000k', '-maxrate', '12000k', '-bufsize', '20000k');
    } else if (hwEncoder === 'qsv') {
      args.push('-c:v', 'h264_qsv', '-preset', 'veryfast', '-b:v', '10000k', '-maxrate', '12000k', '-bufsize', '20000k');
    } else {
      args.push('-c:v', 'libx264', '-preset', 'fast', '-threads', '2', '-b:v', '10000k', '-maxrate', '12000k', '-bufsize', '20000k');
    }
    args.push('-pix_fmt', 'yuv420p');
  } else if (opts.smartPlan) {
    const vKbps = opts.smartPlan.videoKbps;
    // ZF-06: Tight 1.02x maxrate ceiling prevents 1-pass VBR spikes from breaching Discord MB limits
    const maxKbps = Math.round(vKbps * 1.02);
    const bufKbps = Math.round(vKbps * 1.5);
    if (hwEncoder === 'nvenc') {
      args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-b:v', `${vKbps}k`, '-maxrate', `${maxKbps}k`, '-bufsize', `${bufKbps}k`);
    } else if (hwEncoder === 'amf') {
      args.push('-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'vbr_peak', '-b:v', `${vKbps}k`, '-maxrate', `${maxKbps}k`, '-bufsize', `${bufKbps}k`);
    } else if (hwEncoder === 'qsv') {
      args.push('-c:v', 'h264_qsv', '-preset', 'veryfast', '-b:v', `${vKbps}k`, '-maxrate', `${maxKbps}k`, '-bufsize', `${bufKbps}k`);
    } else {
      args.push('-c:v', 'libx264', '-preset', 'medium', '-threads', '2', '-b:v', `${vKbps}k`, '-maxrate', `${maxKbps}k`, '-bufsize', `${bufKbps}k`);
    }
    args.push('-pix_fmt', 'yuv420p');
  }

  // ---- Audio Codec ----
  if (audioMap) {
    const audioBitrate = opts.smartPlan ? opts.smartPlan.audioKbps : 160;
    args.push('-c:a', 'aac', '-ar', '48000', '-b:a', `${audioBitrate}k`);
  }

  if (opts.preset !== 'fast_trim' || opts.outputPath.toLowerCase().endsWith('.mp4')) {
    args.push('-movflags', '+faststart');
  }
  args.push(opts.outputPath);
  return args;
}

export interface DiscordSizeCheckResult {
  action: 'ok' | 'retry' | 'fail';
  maxBytes: number;
  actualBytes: number;
  retryVideoBitrateKbps?: number;
  error?: string;
}

export function computeDiscordMaxBytes(targetSizeMb: number): number {
  return Math.floor(targetSizeMb * 1024 * 1024 * 0.96);
}

export function computeDiscordRetryBitrateKbps(
  videoBitrateKbps: number,
  maxBytes: number,
  actualBytes: number,
): number {
  if (actualBytes <= 0 || videoBitrateKbps <= 0) return 250;
  return Math.max(250, Math.floor(videoBitrateKbps * (maxBytes / actualBytes) * 0.90));
}

export function evaluateDiscordSizeLimit(opts: {
  targetSizeMb: number | null | undefined;
  actualBytes: number;
  videoBitrateKbps?: number | null;
  retryAttempted?: boolean;
}): DiscordSizeCheckResult {
  const targetSizeMb = opts.targetSizeMb;
  if (!targetSizeMb || !Number.isFinite(targetSizeMb) || targetSizeMb <= 0) {
    return { action: 'ok', maxBytes: Number.POSITIVE_INFINITY, actualBytes: opts.actualBytes };
  }
  const maxBytes = computeDiscordMaxBytes(targetSizeMb);
  if (opts.actualBytes <= maxBytes) {
    return { action: 'ok', maxBytes, actualBytes: opts.actualBytes };
  }
  if (!opts.retryAttempted && opts.videoBitrateKbps && opts.videoBitrateKbps > 0) {
    return {
      action: 'retry',
      maxBytes,
      actualBytes: opts.actualBytes,
      retryVideoBitrateKbps: computeDiscordRetryBitrateKbps(
        opts.videoBitrateKbps,
        maxBytes,
        opts.actualBytes,
      ),
    };
  }
  return {
    action: 'fail',
    maxBytes,
    actualBytes: opts.actualBytes,
    error: `Export exceeded Discord ${targetSizeMb} MB limit even after bitrate retry — try a shorter trim.`,
  };
}

export function rewriteFfmpegVideoBitrateArgs(args: string[], newVideoBitrateKbps: number): string[] {
  const next = [...args];
  const vKbps = Math.max(250, Math.floor(newVideoBitrateKbps));
  const maxKbps = Math.round(vKbps * 1.02);
  const bufKbps = Math.round(vKbps * 1.5);
  for (let i = 0; i < next.length - 1; i += 1) {
    if (next[i] === '-b:v') {
      next[i + 1] = `${vKbps}k`;
    } else if (next[i] === '-maxrate') {
      next[i + 1] = `${maxKbps}k`;
    } else if (next[i] === '-bufsize') {
      next[i + 1] = `${bufKbps}k`;
    }
  }
  return next;
}

export interface CreateExportRequest {
  clipId: string;
  preset: ExportPreset;
  startSec?: number;
  endSec?: number;
  targetMb?: number;
  audioMix?: AudioMixConfig;
  killfeedZoom?: boolean;
  hudRemix?: boolean;
  watermarkText?: string;
  dryRun?: boolean;
  micCleanup?: MicCleanupOptions;
  audioPreset?: AudioMixPresetId;
  webcamOverlay?: WebcamOverlayRequest;
}

interface SizeEnforcement {
  targetSizeMb?: number | null;
  videoBitrateKbps?: number | null;
  retryAttempted?: boolean;
}

/** Everything `runFfmpegInBackground` needs, so a waiting export survives a restart of ZeroFrame. */
interface ExportJob {
  args: string[];
  fallbackCpuArgs?: string[];
  sizeEnforcement?: SizeEnforcement;
  durationSec: number | null;
}

/** Copies picture and sound as they are: no decoder, no encoder, so it may run next to a game. */
export function isStreamCopy(args: string[]): boolean {
  return args.some((a, i) => a === '-c' && args[i + 1] === 'copy');
}

const GAME_CHECK_MS = 2_000;
/** After a start of ZeroFrame the list of programs is read first; before that "no game" means nothing. */
const RESUME_AFTER_START_MS = 15_000;

interface ExportRun {
  child: ChildProcess | null;
  /** Length of the finished video; null when it is not known (reels). */
  durationSec: number | null;
  percent: number | null;
  cancelled: boolean;
  /** Stopped because a game started: it goes back in line and is no failure. */
  stoppedForGame?: boolean;
  /** Needs the processor or the graphics card, so it never runs next to a game. */
  heavy?: boolean;
  /** Called once when it is finished, failed, cancelled or back in line. */
  onSettled?: () => void;
}

export class ExportService {
  private ffmpegChecked = false;
  private ffmpegProbe: Promise<{ installed: boolean; nvenc: boolean; hwEncoder: HardwareVideoEncoder }> | null = null;
  private ffmpegInstalled = false;
  private nvencAvailable = false;
  private hwEncoder: HardwareVideoEncoder = 'cpu';
  private gameActive = false;
  /** Exports that run right now, by export id. */
  private readonly exportRuns = new Map<string, ExportRun>();
  private readonly resuming = new Set<string>();
  private gameCheckTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse: SseHub,
    /** Asked every time; without it only `onGameActiveChanged` counts. */
    private readonly gameActiveFn?: () => boolean,
  ) {
    this.db.failInterruptedExports();
    if (this.db.listWaitingExports().length > 0) {
      setTimeout(() => this.watchForGame(), RESUME_AFTER_START_MS).unref();
    }
  }

  public onGameActiveChanged(active: boolean): void {
    this.gameActive = active;
    this.checkGame();
  }

  private isGameActive(): boolean {
    return this.gameActiveFn ? this.gameActiveFn() : this.gameActive;
  }

  /** Runs only while an export is waiting or encoding. An Any App recording counts as a game but sends no event. */
  private watchForGame(): void {
    if (this.gameCheckTimer) return;
    this.gameCheckTimer = setInterval(() => this.checkGame(), GAME_CHECK_MS);
    this.gameCheckTimer.unref();
  }

  private checkGame(): void {
    if (this.db.isOpen() && this.isGameActive()) {
      for (const run of this.exportRuns.values()) {
        if (!run.heavy || !run.child || run.stoppedForGame) continue;
        run.stoppedForGame = true;
        run.child.kill();
      }
      return;
    }
    const waiting = this.db.isOpen() && !isLibraryReadOnly() ? this.db.listWaitingExports() : [];
    for (const { id } of waiting) {
      if (this.resuming.has(id)) continue;
      this.resuming.add(id);
      void this.resumeExport(id)
        .catch((err) => this.failExport(id, err instanceof Error ? err.message : String(err)))
        .finally(() => this.resuming.delete(id));
    }
    if (waiting.length === 0 && ![...this.exportRuns.values()].some((run) => run.heavy)) {
      clearInterval(this.gameCheckTimer);
      this.gameCheckTimer = undefined;
    }
  }

  private failExport(exportId: string, error: string): void {
    this.exportRuns.delete(exportId);
    if (!this.db.isOpen()) return;
    const updated = this.db.updateExport(exportId, { status: 'failed', error });
    this.sse.broadcast('export.failed', { export: updated, error });
  }

  private putBackInLine(exportId: string, job: ExportJob): void {
    const run = this.exportRuns.get(exportId);
    this.exportRuns.delete(exportId);
    if (this.db.isOpen()) {
      const updated = this.db.setExportWaiting(exportId, JSON.stringify(job));
      this.sse.broadcast('export.updated', { export: updated });
      this.watchForGame();
    }
    run?.onSettled?.();
  }

  /** One after the other. The lock keeps the recording where it is until the export has read it. */
  private async resumeExport(exportId: string): Promise<void> {
    const find = () => (this.db.isOpen() ? this.db.listWaitingExports().find((w) => w.id === exportId) : undefined);
    const queued = find();
    if (!queued) return;
    const { args } = JSON.parse(queued.jobJson) as ExportJob;
    const inputs = args.filter((_, i) => args[i - 1] === '-i');
    await withMediaLocks(inputs, () =>
      withMediaLock('waiting-exports', async () => {
        const waiting = find(); // cancelled or removed by now?
        if (!waiting || this.isGameActive()) return;
        if (waiting.jobJson !== queued.jobJson) return; // the recording moved meanwhile: next time its new place is locked
        const job = JSON.parse(waiting.jobJson) as ExportJob;
        if (!inputs.every((file) => fs.existsSync(file))) {
          this.failExport(exportId, 'The recording was moved, joined or deleted before the export could start. Export it again.');
          return;
        }
        fs.mkdirSync(path.dirname(waiting.outputPath), { recursive: true });
        const updated = this.db.updateExport(exportId, { status: 'running', error: null });
        this.sse.broadcast('export.updated', { export: updated });
        await new Promise<void>((resolve) => {
          this.exportRuns.set(exportId, {
            child: null,
            durationSec: job.durationSec,
            percent: null,
            cancelled: false,
            onSettled: resolve,
          });
          this.runFfmpegInBackground(exportId, waiting.outputPath, job.args, job.fallbackCpuArgs, job.sizeEnforcement);
        });
      }),
    );
  }

  /**
   * ZF-06 + v7.3.0: Verifies FFmpeg + runtime hardware encoder availability (NVENC -> AMD AMF -> Intel QSV -> CPU)
   * using a 1-frame null probe instead of trusting compiled-in `-encoders` listings.
   */
  detectFfmpeg(): Promise<{ installed: boolean; nvenc: boolean; hwEncoder: HardwareVideoEncoder }> {
    if (this.ffmpegChecked) {
      return Promise.resolve({ installed: this.ffmpegInstalled, nvenc: this.nvencAvailable, hwEncoder: this.hwEncoder });
    }
    this.ffmpegProbe ??= this.probeFfmpeg().finally(() => {
      this.ffmpegProbe = null;
    });
    return this.ffmpegProbe;
  }

  private async probeFfmpeg(): Promise<{ installed: boolean; nvenc: boolean; hwEncoder: HardwareVideoEncoder }> {
    /** A busy PC did not answer in time. That says nothing about the graphics card, so the next export asks again. */
    let unsure = false;
    let guessed = false;
    try {
      const ffmpegBin = resolveFfmpegBinary();
      const { stdout } = await execFileAsync(ffmpegBin, ['-hide_banner', '-encoders'], {
        timeout: 15_000,
        windowsHide: true,
      });
      this.ffmpegInstalled = true;
      const candidates: Array<{ kind: HardwareVideoEncoder; codec: string }> = [
        { kind: 'nvenc', codec: 'h264_nvenc' },
        { kind: 'amf', codec: 'h264_amf' },
        { kind: 'qsv', codec: 'h264_qsv' },
      ];
      this.hwEncoder = 'cpu';
      this.nvencAvailable = false;
      for (const cand of candidates) {
        if (!stdout.includes(cand.codec)) continue;
        if (this.isGameActive()) {
          // The test encodes on the graphics card. Every export has a second try on the processor, so guess for now.
          this.hwEncoder = cand.kind;
          this.nvencAvailable = cand.kind === 'nvenc';
          guessed = true;
          break;
        }
        try {
          await execFileAsync(
            ffmpegBin,
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-f',
              'lavfi',
              '-i',
              // NVIDIA encoders refuse anything smaller than about 145 pixels.
              'color=black:s=640x360:d=0.04',
              '-frames:v',
              '1',
              '-c:v',
              cand.codec,
              '-f',
              'null',
              '-',
            ],
            { timeout: 15_000, windowsHide: true },
          );
          this.hwEncoder = cand.kind;
          this.nvencAvailable = cand.kind === 'nvenc';
          break;
        } catch (err) {
          if ((err as { killed?: boolean }).killed) unsure = true;
          // try next hardware vendor
        }
      }
    } catch (err) {
      this.ffmpegInstalled = false;
      this.nvencAvailable = false;
      this.hwEncoder = 'cpu';
      if ((err as { killed?: boolean }).killed) unsure = true;
    }
    this.ffmpegChecked = !guessed && (!unsure || this.hwEncoder !== 'cpu');
    return { installed: this.ffmpegInstalled, nvenc: this.nvencAvailable, hwEncoder: this.hwEncoder };
  }

  getPresetTargetMb(preset: ExportPreset, override?: number): number | null {
    if (override && override > 0) return override;
    if (preset === 'discord_10mb') return 10;
    if (preset === 'discord_25mb') return 25;
    if (preset === 'discord_50mb') return 50;
    return null;
  }

  private resolveWebcamComposite(
    overlay: WebcamOverlayRequest | undefined,
  ): WebcamCompositeOptions | undefined {
    if (!overlay?.sidecarId || typeof overlay.sidecarId !== 'string') return undefined;
    const sidecar = this.db.getWebcamSidecar(overlay.sidecarId.trim());
    if (!sidecar || !sidecar.file_path || !fs.existsSync(sidecar.file_path)) {
      return undefined;
    }
    return {
      sidecarPath: sidecar.file_path,
      sidecarOffsetSec: Number.isFinite(sidecar.offset_sec) ? sidecar.offset_sec : 0,
      corner: normalizeWebcamCompositeCorner(overlay.corner),
      widthPct:
        typeof overlay.widthPct === 'number' && Number.isFinite(overlay.widthPct)
          ? overlay.widthPct
          : 20,
      shape: normalizeWebcamCompositeShape(overlay.shape),
      mirrorHorizontal: Boolean(overlay.mirrorHorizontal),
    };
  }

  async createExportJob(
    clip: ClipRecord,
    req: CreateExportRequest,
  ): Promise<{ exportRecord: ExportRecord; plan: SmartDiscordPlan | null; ffmpegAvailable: boolean }> {
    const settings = this.db.getSettings();
    const exportsDir = path.join(getOutputRoot(settings.clipsDir), 'exports');

    const startSec = Math.max(0, req.startSec ?? 0);
    const endSec =
      req.endSec !== undefined && req.endSec > startSec
        ? Math.min(req.endSec, clip.duration_sec || req.endSec)
        : clip.duration_sec || 30;
    const durationSec = Math.max(1, endSec - startSec);

    const targetMb = this.getPresetTargetMb(req.preset, req.targetMb);
    const plan = targetMb
      ? computeSmartDiscordEncodePlan({
          durationSec,
          targetMb,
          sourceWidth: clip.width,
          sourceHeight: clip.height,
          sourceFps: clip.fps,
        })
      : null;

    const webcamComposite = this.resolveWebcamComposite(req.webcamOverlay);
    const audioMix: AudioMixConfig = req.audioMix ?? { mode: 'passthrough_track1' };
    const audioTrackCount = Array.isArray(clip.audio_tracks) ? clip.audio_tracks.length : 4;
    const ext =
      req.preset === 'fast_trim' && !webcamComposite
        ? path.extname(clip.file_path) || '.mkv'
        : '.mp4';
    const safeStem = path
      .basename(clip.file_path, path.extname(clip.file_path))
      .replace(/[^a-zA-Z0-9_-]/g, '_');
    const outputPath = path.join(exportsDir, `${safeStem}_${req.preset}_${Date.now()}${ext}`);

    const ffmpegEnv = await this.detectFfmpeg();
    const baseBuildOpts: BuildFfmpegExportOptions = {
      inputPath: clip.file_path,
      outputPath,
      preset: req.preset,
      startSec,
      endSec,
      audioMix,
      audioTrackCount,
      smartPlan: plan,
      useNvenc: ffmpegEnv.nvenc,
      hwEncoder: ffmpegEnv.hwEncoder,
      killfeedZoom: Boolean(req.killfeedZoom),
      hudRemix: Boolean(req.hudRemix),
      game: clip.game,
      watermarkText: req.watermarkText,
      micCleanup: req.micCleanup,
      audioPreset: req.audioPreset,
      webcamComposite,
      canvasWidth: clip.width || 1920,
      canvasHeight: clip.height || 1080,
      clipMatchOffsetSec: clip.match_offset_sec ?? 0,
    };
    const ffmpegArgs = buildFfmpegExportArgs(baseBuildOpts);
    const fallbackCpuArgs =
      ffmpegEnv.hwEncoder !== 'cpu' && (req.preset !== 'fast_trim' || Boolean(webcamComposite))
        ? buildFfmpegExportArgs({ ...baseBuildOpts, useNvenc: false, hwEncoder: 'cpu' })
        : undefined;

    const resolution =
      req.preset === 'shorts_9x16'
        ? '1080x1920'
        : plan
          ? `${plan.recommendedWidth}x${plan.recommendedHeight}`
          : `${clip.width}x${clip.height}`;
    const fps = plan ? plan.recommendedFps : clip.fps;
    const videoKbps = plan ? plan.videoKbps : req.preset === 'shorts_9x16' ? 10000 : null;

    const sourceExists = fs.existsSync(clip.file_path);
    const canExecute = !req.dryRun && ffmpegEnv.installed && sourceExists;

    const initialStatus = !ffmpegEnv.installed
      ? 'ffmpeg_missing'
      : canExecute
        ? 'running'
        : 'queued';

    const initialError = !ffmpegEnv.installed
      ? 'FFmpeg is not installed on PATH. Install FFmpeg (e.g. winget install Gyan.FFmpeg) to execute exports; exact FFmpeg arguments were generated.'
      : !sourceExists
        ? 'The video file is missing, so nothing was exported.'
        : null;

    const record = this.db.createExport({
      clip_id: clip.id,
      preset: req.preset,
      output_path: outputPath,
      status: initialStatus,
      target_mb: targetMb,
      actual_mb: null,
      video_kbps: videoKbps,
      resolution,
      fps,
      audio_mix: audioMix,
      error: initialError,
      start_sec: startSec,
      end_sec: endSec,
    });
    const command = { ffmpeg_args: ffmpegArgs, ffmpeg_command: formatFfmpegCommand(ffmpegArgs) };
    Object.assign(record, command);

    this.sse.broadcast('export.created', {
      export: record,
      plan,
      ffmpegAvailable: ffmpegEnv.installed,
    });

    if (canExecute) {
      fs.mkdirSync(exportsDir, { recursive: true });
      this.exportRuns.set(record.id, { child: null, durationSec, percent: null, cancelled: false });
      this.runFfmpegInBackground(
        record.id,
        outputPath,
        ffmpegArgs,
        fallbackCpuArgs,
        targetMb ? { targetSizeMb: targetMb, videoBitrateKbps: videoKbps, retryAttempted: false } : undefined,
      );
      // While a game is open it is waiting by now.
      Object.assign(record, this.db.getExport(record.id), command);
    }

    return { exportRecord: record, plan, ffmpegAvailable: ffmpegEnv.installed };
  }

  async previewExportCommand(
    clip: ClipRecord,
    req: Omit<CreateExportRequest, 'clipId' | 'dryRun'>,
  ): Promise<{ ffmpegArgs: string[]; ffmpegCommand: string; plan: SmartDiscordPlan | null }> {
    const settings = this.db.getSettings();
    const exportsDir = path.join(getOutputRoot(settings.clipsDir), 'exports');
    const startSec = Math.max(0, req.startSec ?? 0);
    const endSec =
      req.endSec !== undefined && req.endSec > startSec
        ? Math.min(req.endSec, clip.duration_sec || req.endSec)
        : clip.duration_sec || 30;
    const durationSec = Math.max(1, endSec - startSec);
    const targetMb = this.getPresetTargetMb(req.preset, req.targetMb);
    const plan = targetMb
      ? computeSmartDiscordEncodePlan({
          durationSec,
          targetMb,
          sourceWidth: clip.width,
          sourceHeight: clip.height,
          sourceFps: clip.fps,
        })
      : null;

    const webcamComposite = this.resolveWebcamComposite(req.webcamOverlay);
    const audioMix: AudioMixConfig = req.audioMix ?? { mode: 'passthrough_track1' };
    const audioTrackCount = Array.isArray(clip.audio_tracks) ? clip.audio_tracks.length : 4;
    const ext =
      req.preset === 'fast_trim' && !webcamComposite
        ? path.extname(clip.file_path) || '.mkv'
        : '.mp4';
    const safeStem = path
      .basename(clip.file_path, path.extname(clip.file_path))
      .replace(/[^a-zA-Z0-9_-]/g, '_');
    const outputPath = path.join(exportsDir, `${safeStem}_${req.preset}${ext}`);
    const ffmpegEnv = await this.detectFfmpeg();
    const ffmpegArgs = buildFfmpegExportArgs({
      inputPath: clip.file_path,
      outputPath,
      preset: req.preset,
      startSec,
      endSec,
      audioMix,
      audioTrackCount,
      smartPlan: plan,
      useNvenc: ffmpegEnv.nvenc,
      hwEncoder: ffmpegEnv.hwEncoder,
      killfeedZoom: Boolean(req.killfeedZoom),
      hudRemix: Boolean(req.hudRemix),
      game: clip.game,
      watermarkText: req.watermarkText,
      micCleanup: req.micCleanup,
      audioPreset: req.audioPreset,
      webcamComposite,
      canvasWidth: clip.width || 1920,
      canvasHeight: clip.height || 1080,
      clipMatchOffsetSec: clip.match_offset_sec ?? 0,
    });

    return {
      ffmpegArgs,
      ffmpegCommand: formatFfmpegCommand(ffmpegArgs),
      plan,
    };
  }

  /** How far a running export is (0-99), null when it is not running or not known. */
  public getExportProgress(exportId: string): number | null {
    return this.exportRuns.get(exportId)?.percent ?? null;
  }

  /** Stops a running or waiting export; its unfinished file goes once FFmpeg has let go of it. False when nothing runs. */
  public async cancelExport(exportId: string): Promise<boolean> {
    const run = this.exportRuns.get(exportId);
    const child = run?.child;
    if (!run || !child) {
      if (!this.db.listWaitingExports().some((w) => w.id === exportId)) return false;
      this.failExport(exportId, 'Export cancelled.');
      return true;
    }
    run.cancelled = true;
    await new Promise<void>((resolve) => {
      const giveUp = setTimeout(resolve, 5000);
      child.once('close', () => {
        clearTimeout(giveUp);
        resolve();
      });
      child.kill();
    });
    return true;
  }

  /**
   * ZF-06: Runs FFmpeg in background, automatically falls back once to CPU `libx264`
   * if an NVENC encode fails (e.g. concurrent NVENC sessions saturated by OBS + streaming),
   * and enforces Discord target MB ceilings with a single proportionally reduced bitrate retry.
   * Anything but a plain copy waits while a game is open, and starts again from the beginning after one.
   */
  public runFfmpegInBackground(
    exportId: string,
    outputPath: string,
    args: string[],
    fallbackCpuArgs?: string[],
    sizeEnforcement?: SizeEnforcement,
    /** Length of the finished video, for the progress in percent. */
    durationSec?: number | null,
  ): void {
    const heavy = !isStreamCopy(args);
    const job: ExportJob = {
      args,
      fallbackCpuArgs,
      sizeEnforcement,
      durationSec: this.exportRuns.get(exportId)?.durationSec ?? durationSec ?? null,
    };
    if (heavy && this.isGameActive()) {
      this.putBackInLine(exportId, job);
      return;
    }
    const parsedOut = path.parse(outputPath);
    const tmpOutputPath = path.join(parsedOut.dir, `${parsedOut.name}.tmp${parsedOut.ext}`);
    const outNorm = path.resolve(outputPath).toLowerCase();
    const spawnArgs =
      args.length > 0 && path.resolve(args[args.length - 1]).toLowerCase() === outNorm
        ? [...args.slice(0, -1), tmpOutputPath]
        : [...args];
    const usedTmp =
      spawnArgs.length > 0 &&
      path.resolve(spawnArgs[spawnArgs.length - 1]).toLowerCase() ===
        path.resolve(tmpOutputPath).toLowerCase();
    const cleanupTmp = () => {
      if (!usedTmp) return;
      try {
        if (fs.existsSync(tmpOutputPath)) fs.unlinkSync(tmpOutputPath);
      } catch {
        // ignore
      }
    };
    const cleanupCandidate = (candidatePath: string) => {
      try {
        if (fs.existsSync(candidatePath)) fs.unlinkSync(candidatePath);
      } catch {
        // ignore
      }
    };
    cleanupTmp();

    const child = spawn(resolveFfmpegBinary(), spawnArgs, { windowsHide: true });
    const run: ExportRun =
      this.exportRuns.get(exportId) ?? { child: null, durationSec: durationSec ?? null, percent: null, cancelled: false };
    run.child = child;
    run.stoppedForGame = false;
    run.heavy = heavy;
    run.percent = run.durationSec ? 0 : null;
    this.exportRuns.set(exportId, run);
    lowerPriority(child.pid);
    if (heavy) this.watchForGame();
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      stderr += text;
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
      // FFmpeg reports how far it is as "time=00:01:23.45".
      const at = run.durationSec ? text.match(/.*time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/s) : null;
      if (at && run.durationSec) {
        const doneSec = Number(at[1]) * 3600 + Number(at[2]) * 60 + Number(at[3]);
        run.percent = Math.max(0, Math.min(99, Math.floor((doneSec / run.durationSec) * 100)));
      }
    });

    child.on('error', (err) => {
      this.exportRuns.delete(exportId);
      cleanupTmp();
      this.failExport(exportId, err.message);
      run.onSettled?.();
    });

    /** True when the export goes on: another try, or back in line. */
    const finish = (code: number | null): boolean => {
      this.exportRuns.delete(exportId);
      const candidateOut = usedTmp ? tmpOutputPath : outputPath;
      if (run.cancelled) {
        // No second attempt on the CPU, and no half file left behind.
        cleanupCandidate(candidateOut);
        const errMsg = 'Export cancelled.';
        const updated = this.db.updateExport(exportId, { status: 'failed', error: errMsg });
        this.sse.broadcast('export.failed', { export: updated, error: errMsg });
        return false;
      }
      if (run.stoppedForGame && code !== 0) {
        cleanupCandidate(candidateOut);
        this.exportRuns.set(exportId, run);
        this.putBackInLine(exportId, job);
        return true;
      }
      if (code === 0 && fs.existsSync(candidateOut) && fs.statSync(candidateOut).size > 0) {
        const actualBytes = fs.statSync(candidateOut).size;
        const sizeCheck = evaluateDiscordSizeLimit({
          targetSizeMb: sizeEnforcement?.targetSizeMb,
          actualBytes,
          videoBitrateKbps: sizeEnforcement?.videoBitrateKbps,
          retryAttempted: sizeEnforcement?.retryAttempted,
        });
        if (sizeCheck.action === 'retry' && sizeCheck.retryVideoBitrateKbps) {
          cleanupCandidate(candidateOut);
          const retryKbps = sizeCheck.retryVideoBitrateKbps;
          const retryArgs = rewriteFfmpegVideoBitrateArgs(args, retryKbps);
          const retryFallbackCpuArgs =
            fallbackCpuArgs && fallbackCpuArgs.length > 0
              ? rewriteFfmpegVideoBitrateArgs(fallbackCpuArgs, retryKbps)
              : undefined;
          this.exportRuns.set(exportId, run);
          this.runFfmpegInBackground(exportId, outputPath, retryArgs, retryFallbackCpuArgs, {
            targetSizeMb: sizeEnforcement?.targetSizeMb,
            videoBitrateKbps: retryKbps,
            retryAttempted: true,
          });
          return true;
        }
        if (sizeCheck.action === 'fail') {
          cleanupCandidate(candidateOut);
          if (usedTmp) cleanupCandidate(outputPath);
          const errMsg =
            sizeCheck.error ??
            `Export exceeded Discord ${sizeEnforcement?.targetSizeMb} MB limit even after bitrate retry — try a shorter trim.`;
          const updated = this.db.updateExport(exportId, {
            status: 'failed',
            actual_mb: Number((actualBytes / (1024 * 1024)).toFixed(2)),
            error: errMsg,
          });
          this.sse.broadcast('export.failed', { export: updated, error: errMsg });
          return false;
        }
        if (usedTmp) {
          try {
            fs.renameSync(tmpOutputPath, outputPath);
          } catch (renameErr) {
            cleanupTmp();
            const errMsg = `Failed to finalize exported file: ${renameErr instanceof Error ? renameErr.message : String(renameErr)}`;
            const updated = this.db.updateExport(exportId, {
              status: 'failed',
              error: errMsg,
            });
            this.sse.broadcast('export.failed', { export: updated, error: errMsg });
            return false;
          }
        }
        const actualMb = Number((fs.statSync(outputPath).size / (1024 * 1024)).toFixed(2));
        const updated = this.db.updateExport(exportId, {
          status: 'completed',
          actual_mb: actualMb,
          error: null,
        });
        this.sse.broadcast('export.completed', { export: updated });
      } else if (fallbackCpuArgs && fallbackCpuArgs.length > 0) {
        cleanupTmp();
        // Automatic single retry on CPU libx264 when NVENC fails at runtime
        this.exportRuns.set(exportId, run);
        this.runFfmpegInBackground(exportId, outputPath, fallbackCpuArgs, undefined, sizeEnforcement);
        return true;
      } else {
        cleanupTmp();
        const errMsg = `FFmpeg exited with code ${code}: ${stderr.slice(-400).trim()}`;
        const updated = this.db.updateExport(exportId, {
          status: 'failed',
          error: errMsg,
        });
        this.sse.broadcast('export.failed', { export: updated, error: errMsg });
      }
      return false;
    };
    child.on('close', (code) => {
      if (!finish(code)) run.onSettled?.();
    });
  }

  /**
   * Copies an exported media file to the Windows Clipboard via PowerShell `Set-Clipboard -LiteralPath`
   * so the player can press Ctrl+V directly into Discord (safe even with `[`/`]` in paths).
   */
  async copyExportToClipboard(exportRecord: ExportRecord): Promise<{ copied: boolean; outputPath: string }> {
    const targetPath = path.resolve(exportRecord.output_path);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Exported file not found on disk: ${targetPath}`);
    }
    const escapedPath = targetPath.replace(/'/g, "''");
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Set-Clipboard -LiteralPath '${escapedPath}'`],
      { timeout: 5000, windowsHide: true },
    );
    return { copied: true, outputPath: targetPath };
  }
}
