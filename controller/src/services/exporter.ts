import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getOutputRoot } from '../paths.js';
import type { ZeroFrameDB } from '../db.js';
import type {
  AudioMixConfig,
  ClipRecord,
  ExportPreset,
  ExportRecord,
  SmartDiscordPlan,
  SmartDiscordPlanInput,
} from '../types.js';
import { resolveFfmpegBinary } from './binaryResolver.js';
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
  const sourceWidth = Math.max(320, Math.round(input.sourceWidth ?? 1920));
  const sourceHeight = Math.max(240, Math.round(input.sourceHeight ?? 1080));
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
  const candidates = DISCORD_QUALITY_LADDER.map((tier) => ({
    width: Math.min(tier.width, sourceWidth),
    height: Math.min(tier.height, sourceHeight),
    fps: Math.min(tier.fps, sourceFps),
    minBpp: tier.minBpp,
  }));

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

  // Fast trim uses input seeking + stream copy (zero re-encode)
  if (opts.preset === 'fast_trim') {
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

  // Exact / Discord / Shorts: decode input then apply accurate trim
  if (hasStart) args.push('-ss', String(opts.startSec));
  if (hasEnd) args.push('-to', String(opts.endSec));
  args.push('-i', opts.inputPath);

  const filterChains: string[] = [];
  let videoMap = '0:v:0';
  const audioTrackCount =
    opts.audioTrackCount !== undefined && Number.isFinite(opts.audioTrackCount)
      ? Math.max(0, Math.floor(opts.audioTrackCount))
      : 4;
  let audioMap = audioTrackCount > 0 ? '0:a:0' : '';

  const watermark = opts.watermarkText ? escapeFfmpegDrawtext(opts.watermarkText) : '';
  const hasWatermark = watermark.length > 0;
  const videoFinalOrPre = hasWatermark ? '[vpre]' : '[vout]';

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
        '[bg_src]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=24:6[bg]',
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

  // ZF-02: Burn-in title/tag watermark ALWAYS disables % macro expansion via `:expansion=none`
  if (hasWatermark) {
    const drawInput = videoMap === '[vpre]' ? '[vpre]' : '[0:v:0]';
    const fontSize = opts.preset === 'shorts_9x16' ? 28 : 22;
    filterChains.push(
      `${drawInput}drawtext=text='${watermark}':expansion=none:fontsize=${fontSize}:fontcolor=white@0.82:box=1:boxcolor=black@0.45:boxborderw=8:x=w-tw-24:y=h-th-24[vout]`,
    );
    videoMap = '[vout]';
  }

  // ---- 4-Track Isolated Audio Mix (ZF-05 safe for 0-track & 1-track clips) ----
  // Track 1 (0:a:0) = Mix; Track 2 (0:a:1) = Game; Track 3 (0:a:2) = Discord; Track 4 (0:a:3) = Mic
  if (audioTrackCount === 0) {
    audioMap = '';
  } else if (opts.audioMix.mode === 'custom' && opts.audioMix.tracks) {
    if (audioTrackCount < 4) {
      // Fallback for 1-track MP4/ShadowPlay clips so FFmpeg never crashes referencing missing [0:a:1..3]
      const anyEnabled = (['game', 'discord', 'mic'] as const).some(
        (k) => opts.audioMix.tracks?.[k]?.enabled && opts.audioMix.tracks[k].gain > 0,
      );
      if (anyEnabled) {
        const gameGain = opts.audioMix.tracks.game?.enabled ? opts.audioMix.tracks.game.gain : 1.0;
        const clampedGain = Math.min(2.0, Math.max(0.0, Number(gameGain))).toFixed(2);
        filterChains.push(`[0:a:0]volume=${clampedGain}[a_fallback]`);
        audioMap = '[a_fallback]';
      } else {
        audioMap = '';
      }
    } else {
      const activeInputs: string[] = [];
      const trackMap: Array<{ key: 'game' | 'discord' | 'mic'; streamIdx: number }> = [
        { key: 'game', streamIdx: 1 },
        { key: 'discord', streamIdx: 2 },
        { key: 'mic', streamIdx: 3 },
      ];

      for (const item of trackMap) {
        const cfg = opts.audioMix.tracks[item.key];
        if (cfg && cfg.enabled && cfg.gain > 0) {
          const clampedGain = Math.min(2.0, Math.max(0.0, Number(cfg.gain))).toFixed(2);
          const label = `a_${item.key}`;
          filterChains.push(`[0:a:${item.streamIdx}]volume=${clampedGain}[${label}]`);
          activeInputs.push(`[${label}]`);
        }
      }

      if (activeInputs.length === 1) {
        audioMap = activeInputs[0];
      } else if (activeInputs.length > 1) {
        filterChains.push(
          `${activeInputs.join('')}amix=inputs=${activeInputs.length}:duration=longest:dropout_transition=0:normalize=0[aout]`,
        );
        audioMap = '[aout]';
      } else {
        // All tracks muted -> drop audio cleanly
        audioMap = '';
      }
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
  if (opts.preset === 'exact_trim') {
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

  args.push('-movflags', '+faststart', opts.outputPath);
  return args;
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
}

export class ExportService {
  private ffmpegChecked = false;
  private ffmpegInstalled = false;
  private nvencAvailable = false;
  private hwEncoder: HardwareVideoEncoder = 'cpu';
  private gameActive = false;
  private readonly activeExportProcs = new Set<ChildProcess>();

  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse: SseHub,
  ) {}

  public onGameActiveChanged(active: boolean): void {
    this.gameActive = active;
    for (const proc of this.activeExportProcs) {
      if (proc.pid) {
        try {
          os.setPriority(
            proc.pid,
            active ? os.constants.priority.PRIORITY_LOW : os.constants.priority.PRIORITY_BELOW_NORMAL,
          );
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * ZF-06 + v7.3.0: Verifies FFmpeg + runtime hardware encoder availability (NVENC -> AMD AMF -> Intel QSV -> CPU)
   * using a 1-frame null probe instead of trusting compiled-in `-encoders` listings.
   */
  async detectFfmpeg(): Promise<{ installed: boolean; nvenc: boolean; hwEncoder: HardwareVideoEncoder }> {
    if (this.ffmpegChecked) {
      return { installed: this.ffmpegInstalled, nvenc: this.nvencAvailable, hwEncoder: this.hwEncoder };
    }
    this.ffmpegChecked = true;
    try {
      const ffmpegBin = resolveFfmpegBinary();
      const { stdout } = await execFileAsync(ffmpegBin, ['-hide_banner', '-encoders'], {
        timeout: 4000,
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
              'color=black:s=64x64:d=0.04',
              '-frames:v',
              '1',
              '-c:v',
              cand.codec,
              '-f',
              'null',
              '-',
            ],
            { timeout: 4000, windowsHide: true },
          );
          this.hwEncoder = cand.kind;
          this.nvencAvailable = cand.kind === 'nvenc';
          break;
        } catch {
          // try next hardware vendor
        }
      }
    } catch {
      this.ffmpegInstalled = false;
      this.nvencAvailable = false;
      this.hwEncoder = 'cpu';
    }
    return { installed: this.ffmpegInstalled, nvenc: this.nvencAvailable, hwEncoder: this.hwEncoder };
  }

  getPresetTargetMb(preset: ExportPreset, override?: number): number | null {
    if (override && override > 0) return override;
    if (preset === 'discord_10mb') return 10;
    if (preset === 'discord_25mb') return 25;
    if (preset === 'discord_50mb') return 50;
    return null;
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

    const audioMix: AudioMixConfig = req.audioMix ?? { mode: 'passthrough_track1' };
    const audioTrackCount = Array.isArray(clip.audio_tracks) ? clip.audio_tracks.length : 4;
    const ext = req.preset === 'fast_trim' ? path.extname(clip.file_path) || '.mkv' : '.mp4';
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
    };
    const ffmpegArgs = buildFfmpegExportArgs(baseBuildOpts);
    const fallbackCpuArgs =
      ffmpegEnv.hwEncoder !== 'cpu' && req.preset !== 'fast_trim'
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
        ? 'Source media file is not present on disk (demo/mock clip); export plan saved.'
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
    });
    record.ffmpeg_args = ffmpegArgs;
    record.ffmpeg_command = formatFfmpegCommand(ffmpegArgs);

    this.sse.broadcast('export.created', {
      export: record,
      plan,
      ffmpegAvailable: ffmpegEnv.installed,
    });

    if (canExecute) {
      fs.mkdirSync(exportsDir, { recursive: true });
      this.runFfmpegInBackground(record.id, outputPath, ffmpegArgs, fallbackCpuArgs);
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

    const audioMix: AudioMixConfig = req.audioMix ?? { mode: 'passthrough_track1' };
    const audioTrackCount = Array.isArray(clip.audio_tracks) ? clip.audio_tracks.length : 4;
    const ext = req.preset === 'fast_trim' ? path.extname(clip.file_path) || '.mkv' : '.mp4';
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
      killfeedZoom: Boolean(req.killfeedZoom),
      hudRemix: Boolean(req.hudRemix),
      game: clip.game,
      watermarkText: req.watermarkText,
    });

    return {
      ffmpegArgs,
      ffmpegCommand: formatFfmpegCommand(ffmpegArgs),
      plan,
    };
  }

  /**
   * ZF-06: Runs FFmpeg in background and automatically falls back once to CPU `libx264`
   * if an NVENC encode fails (e.g. concurrent NVENC sessions saturated by OBS + streaming).
   */
  public runFfmpegInBackground(
    exportId: string,
    outputPath: string,
    args: string[],
    fallbackCpuArgs?: string[],
  ): void {
    const child = spawn(resolveFfmpegBinary(), args, { windowsHide: true });
    this.activeExportProcs.add(child);
    if (child.pid) {
      try {
        os.setPriority(
          child.pid,
          this.gameActive ? os.constants.priority.PRIORITY_LOW : os.constants.priority.PRIORITY_BELOW_NORMAL,
        );
      } catch {
        // ignore
      }
    }
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    child.on('error', (err) => {
      this.activeExportProcs.delete(child);
      const updated = this.db.updateExport(exportId, {
        status: 'failed',
        error: err.message,
      });
      this.sse.broadcast('export.failed', { export: updated, error: err.message });
    });

    child.on('close', (code) => {
      this.activeExportProcs.delete(child);
      if (code === 0 && fs.existsSync(outputPath)) {
        const actualMb = Number((fs.statSync(outputPath).size / (1024 * 1024)).toFixed(2));
        const updated = this.db.updateExport(exportId, {
          status: 'completed',
          actual_mb: actualMb,
          error: null,
        });
        this.sse.broadcast('export.completed', { export: updated });
      } else if (fallbackCpuArgs && fallbackCpuArgs.length > 0) {
        // Automatic single retry on CPU libx264 when NVENC fails at runtime
        this.runFfmpegInBackground(exportId, outputPath, fallbackCpuArgs);
      } else {
        const errMsg = `FFmpeg exited with code ${code}: ${stderr.slice(-400).trim()}`;
        const updated = this.db.updateExport(exportId, {
          status: 'failed',
          error: errMsg,
        });
        this.sse.broadcast('export.failed', { export: updated, error: errMsg });
      }
    });
  }

  /**
   * Copies an exported media file to the Windows Clipboard via PowerShell `Set-Clipboard -Path`
   * so Tarun can press Ctrl+V directly into Discord.
   */
  async copyExportToClipboard(exportRecord: ExportRecord): Promise<{ copied: boolean; outputPath: string }> {
    const targetPath = path.resolve(exportRecord.output_path);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Exported file not found on disk: ${targetPath}`);
    }
    const escapedPath = targetPath.replace(/'/g, "''");
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Set-Clipboard -Path '${escapedPath}'`],
      { timeout: 5000, windowsHide: true },
    );
    return { copied: true, outputPath: targetPath };
  }
}
