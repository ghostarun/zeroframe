import fs from 'node:fs';
import path from 'node:path';
import { getCacheRoot, getOutputRoot } from '../paths.js';
import type { ZeroFrameDB } from '../db.js';
import type {
  AudioMixConfig,
  ClipRecord,
  CreateMontageRequest,
  ExportRecord,
  MontagePlan,
  MontagePreset,
  MontageSegmentInput,
  ResolvedMontageSegment,
  SmartDiscordPlan,
} from '../types.js';
import {
  computeSmartDiscordEncodePlan,
  formatFfmpegCommand,
  type ExportService,
  type HardwareVideoEncoder,
} from './exporter.js';
import type { SseHub } from './sse.js';

export const VALID_MONTAGE_PRESETS = new Set<MontagePreset>([
  'youtube_1080p60',
  'discord_10mb',
  'discord_25mb',
  'shorts_9x16',
]);

const SAFE_SYNTHETIC_CLIP_ID = /^[a-zA-Z0-9_-]{1,80}$/;

export interface BuildFfmpegMontageOptions {
  segments: Array<{
    filePath: string;
    startSec: number;
    endSec: number;
    label?: string;
    audioTrackCount?: number;
    speed?: number;
  }>;
  /** A text file with the title: its words never become part of the command. */
  titleFile?: string;
  music?: { file: string; volume: number; game: number };
  outputPath: string;
  preset: MontagePreset;
  crossfade?: boolean;
  crossfadeDurationSec?: number;
  audioMix?: AudioMixConfig;
  smartPlan?: SmartDiscordPlan | null;
  useNvenc?: boolean;
  hwEncoder?: HardwareVideoEncoder;
  sourceWidth?: number;
  sourceHeight?: number;
  sourceFps?: number;
}

export interface ComputeMontageMetricsInput {
  segments: Array<{ startSec: number; endSec: number; speed?: number }>;
  preset: MontagePreset;
  crossfade?: boolean;
  crossfadeDurationSec?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  sourceFps?: number;
}

export interface MontageMetrics {
  segmentCount: number;
  rawDurationSec: number;
  totalDurationSec: number;
  crossfade: boolean;
  crossfadeDurationSec: number;
  width: number;
  height: number;
  fps: number;
  videoKbps: number;
  audioKbps: number;
  targetMb: number | null;
  estimatedFinalMb: number;
  steppedDown: boolean;
  qualityRating: 'ultra' | 'crisp' | 'acceptable' | 'tight';
  rationale: string;
  smartDiscordPlan: SmartDiscordPlan | null;
}

const speedOf = (v: unknown): number => { const n = Number(v ?? 1); return Number.isFinite(n) && n > 0 ? Math.min(2, Math.max(0.5, n)) : 1; };
/** The colon of a drive letter and the backslashes have a meaning in a filter. */
const filterPath = (p: string): string => `'${p.replaceAll('\\', '/').replaceAll(':', '\\:').replaceAll("'", "'\\\\\\''")}'`;
const TITLE_SEC = 2.6;
const TITLE_FONT = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', 'segoeuib.ttf');

function clampCrossfadeSec(
  durations: number[],
  crossfade: boolean,
  requestedSec = 0.4,
): number {
  if (!crossfade || durations.length < 2) return 0;
  const minSeg = Math.min(...durations);
  const safeMax = Math.max(0.1, Number((minSeg * 0.4).toFixed(2)));
  const clamped = Math.min(Math.max(0.1, Number(requestedSec) || 0.4), safeMax, 2.0);
  return Number(clamped.toFixed(2));
}

export function computeMontageMetrics(input: ComputeMontageMetricsInput): MontageMetrics {
  const durations = input.segments.map((s) => Math.max(0.5, Number(((s.endSec - s.startSec) / speedOf(s.speed)).toFixed(2))));
  const segmentCount = durations.length;
  const rawDurationSec = Number(durations.reduce((acc, d) => acc + d, 0).toFixed(2));
  const useCrossfade = Boolean(input.crossfade) && segmentCount >= 2;
  const crossfadeDurationSec = clampCrossfadeSec(
    durations,
    useCrossfade,
    input.crossfadeDurationSec ?? 0.4,
  );
  const overlapSec = useCrossfade ? (segmentCount - 1) * crossfadeDurationSec : 0;
  const totalDurationSec = Math.max(0.5, Number((rawDurationSec - overlapSec).toFixed(2)));

  if (input.preset === 'discord_10mb' || input.preset === 'discord_25mb') {
    const targetMb = input.preset === 'discord_10mb' ? 10 : 25;
    // ZF-10: Respect actual clip dimensions/FPS instead of hardcoding 1080p60 upscaling
    const smart = computeSmartDiscordEncodePlan({
      durationSec: totalDurationSec,
      targetMb,
      sourceWidth: input.sourceWidth ?? 1920,
      sourceHeight: input.sourceHeight ?? 1080,
      sourceFps: input.sourceFps ?? 60,
    });
    return {
      segmentCount,
      rawDurationSec,
      totalDurationSec,
      crossfade: useCrossfade,
      crossfadeDurationSec,
      width: smart.recommendedWidth,
      height: smart.recommendedHeight,
      fps: smart.recommendedFps,
      videoKbps: smart.videoKbps,
      audioKbps: smart.audioKbps,
      targetMb,
      estimatedFinalMb: smart.estimatedFinalMb,
      steppedDown: smart.steppedDown,
      qualityRating: smart.qualityRating,
      rationale: `${segmentCount}-clip montage (${totalDurationSec.toFixed(1)}s${useCrossfade ? ` w/ ${crossfadeDurationSec}s xfade` : ''}): ${smart.rationale}`,
      smartDiscordPlan: smart,
    };
  }

  if (input.preset === 'shorts_9x16') {
    const videoKbps = 10000;
    const audioKbps = 160;
    const estimatedFinalMb = Number((((videoKbps + audioKbps) * 1.08 * totalDurationSec) / 8000).toFixed(2));
    return {
      segmentCount,
      rawDurationSec,
      totalDurationSec,
      crossfade: useCrossfade,
      crossfadeDurationSec,
      width: 1080,
      height: 1920,
      fps: 60,
      videoKbps,
      audioKbps,
      targetMb: null,
      estimatedFinalMb,
      steppedDown: false,
      qualityRating: 'ultra',
      rationale: `${segmentCount}-clip vertical 9:16 Shorts montage (${totalDurationSec.toFixed(1)}s${useCrossfade ? ` w/ ${crossfadeDurationSec}s crossfades` : ''}) at 1080x1920@60 (${videoKbps} kbps VBR + ${audioKbps} kbps AAC).`,
      smartDiscordPlan: null,
    };
  }

  // youtube_1080p60 master preset
  const videoKbps = 18000;
  const audioKbps = 192;
  const estimatedFinalMb = Number((((videoKbps + audioKbps) * 1.08 * totalDurationSec) / 8000).toFixed(2));
  return {
    segmentCount,
    rawDurationSec,
    totalDurationSec,
    crossfade: useCrossfade,
    crossfadeDurationSec,
    width: 1920,
    height: 1080,
    fps: 60,
    videoKbps,
    audioKbps,
    targetMb: null,
    estimatedFinalMb,
    steppedDown: false,
    qualityRating: 'ultra',
    rationale: `${segmentCount}-clip YouTube 1080p60 highlight montage (${totalDurationSec.toFixed(1)}s${useCrossfade ? ` w/ ${crossfadeDurationSec}s crossfades` : ''}) at ${videoKbps} kbps VBR + ${audioKbps} kbps AAC.`,
    smartDiscordPlan: null,
  };
}

/**
 * Builds an exact, auditable multi-input FFmpeg CLI command for a multi-clip highlight montage.
 * - ZF-04: Sample-accurate per-segment `tpad+trim` and `apad+atrim` duration locking prevents
 *   cumulative A/V drift across chained `xfade` + `acrossfade` transitions and short clips.
 * - ZF-05: Safely handles 0-track silent clips (`anullsrc`) and 1-track MP4/ShadowPlay clips.
 */
export function buildFfmpegMontageArgs(opts: BuildFfmpegMontageOptions): string[] {
  if (!opts.segments || opts.segments.length === 0) {
    throw new Error('At least one montage segment is required.');
  }

  const metrics = computeMontageMetrics({
    segments: opts.segments,
    preset: opts.preset,
    crossfade: opts.crossfade,
    crossfadeDurationSec: opts.crossfadeDurationSec,
    sourceWidth: opts.sourceWidth,
    sourceHeight: opts.sourceHeight,
    sourceFps: opts.sourceFps,
  });

  const smartPlan = opts.smartPlan ?? metrics.smartDiscordPlan;
  const targetWidth = smartPlan ? smartPlan.recommendedWidth : metrics.width;
  const targetHeight = smartPlan ? smartPlan.recommendedHeight : metrics.height;
  const targetFps = smartPlan ? smartPlan.recommendedFps : metrics.fps;
  const videoKbps = smartPlan ? smartPlan.videoKbps : metrics.videoKbps;
  const audioKbps = smartPlan ? smartPlan.audioKbps : metrics.audioKbps;

  const args: string[] = ['-y'];
  const segDurations: number[] = [];

  for (const seg of opts.segments) {
    const start = Math.max(0, Number(seg.startSec));
    const end = Math.max(start + 0.5, Number(seg.endSec));
    const dur = Number((end - start).toFixed(2));
    segDurations.push(Number((dur / speedOf(seg.speed)).toFixed(2)));
    args.push('-ss', start.toFixed(2), '-t', dur.toFixed(2), '-i', seg.filePath);
  }

  const filterChains: string[] = [];
  const audioMix: AudioMixConfig = opts.audioMix ?? { mode: 'passthrough_track1' };

  let hasAudioOutput = true;
  if (audioMix.mode === 'custom' && audioMix.tracks) {
    const anyOn = (['game', 'discord', 'mic'] as const).some(
      (k) => audioMix.tracks?.[k]?.enabled && audioMix.tracks[k].gain > 0,
    );
    hasAudioOutput = anyOn;
  }

  for (let i = 0; i < opts.segments.length; i += 1) {
    const durStr = segDurations[i].toFixed(3);
    const speed = speedOf(opts.segments[i].speed);
    const pace = speed === 1 ? '' : `setpts=(PTS-STARTPTS)/${speed},`;
    const tempo = speed === 1 ? '' : `atempo=${speed},`;
    const segTrackCount =
      opts.segments[i].audioTrackCount !== undefined && Number.isFinite(opts.segments[i].audioTrackCount)
        ? Math.max(0, Math.floor(opts.segments[i].audioTrackCount!))
        : 4;

    // ZF-04: Video normalization + exact duration lock via tpad + trim
    if (opts.preset === 'shorts_9x16') {
      filterChains.push(
        `[${i}:v:0]${pace}split=2[fg_src_${i}][bg_src_${i}]`,
        `[bg_src_${i}]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=6:6,scale=1080:1920[bg_${i}]`,
        `[fg_src_${i}]scale=1080:-2[fg_${i}]`,
        `[bg_${i}][fg_${i}]overlay=(W-w)/2:(H-h)/2,fps=${targetFps},setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=0.5,trim=0:${durStr},setpts=PTS-STARTPTS[v${i}]`,
      );
    } else {
      filterChains.push(
        `[${i}:v:0]${pace}scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,fps=${targetFps},setsar=1,format=yuv420p,tpad=stop_mode=clone:stop_duration=0.5,trim=0:${durStr},setpts=PTS-STARTPTS[v${i}]`,
      );
    }

    // ZF-04 & ZF-05: Audio normalization + exact duration lock via apad + atrim (safe for 0/1-track clips)
    if (hasAudioOutput) {
      if (segTrackCount === 0) {
        filterChains.push(
          `anullsrc=r=48000:cl=stereo:d=${durStr},aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`,
        );
      } else if (audioMix.mode === 'custom' && audioMix.tracks && segTrackCount >= 4) {
        const activeTrackLabels: string[] = [];
        const trackMap: Array<{ key: 'game' | 'discord' | 'mic'; streamIdx: number }> = [
          { key: 'game', streamIdx: 1 },
          { key: 'discord', streamIdx: 2 },
          { key: 'mic', streamIdx: 3 },
        ];
        for (const item of trackMap) {
          const cfg = audioMix.tracks[item.key];
          if (cfg && cfg.enabled && cfg.gain > 0) {
            const clampedGain = Math.min(2.0, Math.max(0.0, Number(cfg.gain))).toFixed(2);
            const lbl = `a_${i}_${item.key}`;
            filterChains.push(`[${i}:a:${item.streamIdx}]volume=${clampedGain}[${lbl}]`);
            activeTrackLabels.push(`[${lbl}]`);
          }
        }
        if (activeTrackLabels.length === 1) {
          filterChains.push(
            `${activeTrackLabels[0]}${tempo}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=pad_dur=0.5,atrim=0:${durStr},asetpts=PTS-STARTPTS[a${i}]`,
          );
        } else if (activeTrackLabels.length > 1) {
          filterChains.push(
            `${activeTrackLabels.join('')}amix=inputs=${activeTrackLabels.length}:duration=longest:dropout_transition=0:normalize=0,${tempo}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=pad_dur=0.5,atrim=0:${durStr},asetpts=PTS-STARTPTS[a${i}]`,
          );
        }
      } else {
        filterChains.push(
          `[${i}:a:0]${tempo}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=pad_dur=0.5,atrim=0:${durStr},asetpts=PTS-STARTPTS[a${i}]`,
        );
      }
    }
  }

  let finalVideoMap = '[v0]';
  let finalAudioMap = hasAudioOutput ? '[a0]' : '';
  const n = opts.segments.length;

  if (n > 1) {
    if (metrics.crossfade && metrics.crossfadeDurationSec > 0) {
      const xf = metrics.crossfadeDurationSec;
      const xfStr = xf.toFixed(2);
      let prevV = '[v0]';
      let prevA = '[a0]';
      let cumulativeDur = segDurations[0];

      for (let i = 1; i < n; i += 1) {
        const isLast = i === n - 1;
        const nextV = isLast ? '[vout]' : `[vx${i}]`;
        const nextA = isLast ? '[aout]' : `[ax${i}]`;
        const offset = Math.max(0.05, Number((cumulativeDur - xf).toFixed(2)));
        filterChains.push(
          `${prevV}[v${i}]xfade=transition=fade:duration=${xfStr}:offset=${offset.toFixed(2)}${nextV}`,
        );
        if (hasAudioOutput) {
          filterChains.push(`${prevA}[a${i}]acrossfade=d=${xfStr}:c1=tri:c2=tri${nextA}`);
        }
        cumulativeDur = Number((cumulativeDur + segDurations[i] - xf).toFixed(2));
        prevV = nextV;
        prevA = nextA;
      }

      finalVideoMap = '[vout]';
      finalAudioMap = hasAudioOutput ? '[aout]' : '';
    } else {
      // Hard-cut concat filter
      if (hasAudioOutput) {
        const pairs = Array.from({ length: n }, (_, i) => `[v${i}][a${i}]`).join('');
        filterChains.push(`${pairs}concat=n=${n}:v=1:a=1[vout][aout]`);
        finalVideoMap = '[vout]';
        finalAudioMap = '[aout]';
      } else {
        const videos = Array.from({ length: n }, (_, i) => `[v${i}]`).join('');
        filterChains.push(`${videos}concat=n=${n}:v=1:a=0[vout]`);
        finalVideoMap = '[vout]';
        finalAudioMap = '';
      }
    }
  }

  if (opts.titleFile) {
    const fade = `if(lt(t\\,0.3)\\,t/0.3\\,if(lt(t\\,${TITLE_SEC - 0.5})\\,1\\,max(0\\,(${TITLE_SEC}-t)/0.5)))`;
    filterChains.push(`${finalVideoMap}drawtext=fontfile=${filterPath(TITLE_FONT)}:textfile=${filterPath(opts.titleFile)}:expansion=none:fontcolor=white:fontsize=w/18:borderw=4:bordercolor=black@0.55:x=(w-text_w)/2:y=(h-text_h)/2:alpha='${fade}'[vtitle]`);
    finalVideoMap = '[vtitle]';
  }
  if (opts.music) {
    const total = metrics.totalDurationSec;
    args.push('-stream_loop', '-1', '-i', opts.music.file);
    const fadeAt = Math.max(0, total - 2).toFixed(2);
    filterChains.push(`[${n}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${opts.music.volume.toFixed(2)},atrim=0:${total.toFixed(2)},asetpts=PTS-STARTPTS,afade=t=out:st=${fadeAt}:d=${Math.min(2, total).toFixed(2)}[song]`);
    if (finalAudioMap) {
      filterChains.push(`${finalAudioMap}volume=${opts.music.game.toFixed(2)}[game]`, '[game][song]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[amusic]');
      finalAudioMap = '[amusic]';
    } else {
      finalAudioMap = '[song]';
    }
  }

  args.push('-filter_complex', filterChains.join(';'));
  args.push('-map', finalVideoMap);
  if (finalAudioMap) {
    args.push('-map', finalAudioMap);
  } else {
    args.push('-an');
  }

  // Video Codec & Rate Control (Multi-vendor NVENC / AMD AMF / Intel QSV / CPU libx264)
  const hwEncoder: HardwareVideoEncoder = opts.hwEncoder ?? (opts.useNvenc === false ? 'cpu' : 'nvenc');
  const isDiscordTarget = opts.preset === 'discord_10mb' || opts.preset === 'discord_25mb';
  const maxKbps = isDiscordTarget
    ? Math.round(videoKbps * 1.02)
    : Math.round(videoKbps * 1.15);
  const bufKbps = isDiscordTarget
    ? Math.round(videoKbps * 1.5)
    : Math.round(videoKbps * 2);

  if (hwEncoder === 'nvenc') {
    args.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-b:v', `${videoKbps}k`, '-maxrate', `${maxKbps}k`, '-bufsize', `${bufKbps}k`);
  } else if (hwEncoder === 'amf') {
    args.push('-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'vbr_peak', '-b:v', `${videoKbps}k`, '-maxrate', `${maxKbps}k`, '-bufsize', `${bufKbps}k`);
  } else if (hwEncoder === 'qsv') {
    args.push('-c:v', 'h264_qsv', '-preset', 'veryfast', '-b:v', `${videoKbps}k`, '-maxrate', `${maxKbps}k`, '-bufsize', `${bufKbps}k`);
  } else {
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      isDiscordTarget ? 'medium' : 'fast',
      '-threads',
      '2',
      '-b:v',
      `${videoKbps}k`,
      '-maxrate',
      `${maxKbps}k`,
      '-bufsize',
      `${bufKbps}k`,
    );
  }
  args.push('-pix_fmt', 'yuv420p');

  if (finalAudioMap) {
    args.push('-c:a', 'aac', '-ar', '48000', '-b:a', `${audioKbps}k`);
  }

  args.push('-movflags', '+faststart', opts.outputPath);
  return args;
}

interface ResolvedSegmentInternal extends ResolvedMontageSegment {
  speed: number;
  audioTrackCount: number;
  width: number;
  height: number;
  fps: number;
}

export class MontageService {
  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse: SseHub,
    private readonly exporter: ExportService,
  ) {}

  resolveSegments(
    segments: MontageSegmentInput[],
    requireClipsInDb: boolean,
  ): { resolved: ResolvedSegmentInternal[]; clips: ClipRecord[] } {
    if (!Array.isArray(segments) || segments.length === 0) {
      throw new Error('At least one highlight segment is required.');
    }

    const settings = this.db.getSettings();
    const resolved: ResolvedSegmentInternal[] = [];
    const clips: ClipRecord[] = [];

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (!seg || typeof seg.clipId !== 'string' || !seg.clipId.trim()) {
        throw new Error(`Segment #${i + 1} is missing a valid clipId.`);
      }
      const startSec = Number(seg.startSec);
      const endSec = Number(seg.endSec);
      if (!Number.isFinite(startSec) || startSec < 0 || !Number.isFinite(endSec) || endSec <= startSec) {
        throw new Error(
          `Segment #${i + 1} has invalid trim range (startSec=${seg.startSec}, endSec=${seg.endSec}).`,
        );
      }

      const clip = this.db.getClip(seg.clipId, false);
      if (!clip) {
        if (requireClipsInDb) {
          const err = new Error(`Clip not found for segment #${i + 1}: ${seg.clipId}`);
          (err as Error & { statusCode?: number }).statusCode = 404;
          throw err;
        }
        // P1-ZF-01: Block path traversal in synthetic planning clipId
        if (!SAFE_SYNTHETIC_CLIP_ID.test(seg.clipId.trim())) {
          throw new Error(
            `Segment #${i + 1} has invalid clipId '${seg.clipId}'. Expected alphanumeric/dash/underscore ID.`,
          );
        }
        resolved.push({
          clipId: seg.clipId.trim(),
          clipTitle: seg.label || seg.clipId.trim(),
          filePath: path.join(settings.clipsDir, `${seg.clipId.trim()}.mkv`),
          game: 'overwatch2',
          startSec,
          endSec,
          durationSec: Number((endSec - startSec).toFixed(2)),
          label: seg.label?.trim() || `Highlight #${i + 1}`,
          audioTrackCount: 4,
          speed: speedOf(seg.speed),
          width: 1920,
          height: 1080,
          fps: 60,
        });
        continue;
      }

      const clampedEnd = clip.duration_sec > 0 ? Math.min(endSec, clip.duration_sec) : endSec;
      const safeStart = Math.min(startSec, Math.max(0, clampedEnd - 0.5));
      clips.push(clip);
      resolved.push({
        clipId: clip.id,
        clipTitle: clip.title,
        filePath: clip.file_path,
        game: clip.game,
        startSec: Number(safeStart.toFixed(2)),
        endSec: Number(clampedEnd.toFixed(2)),
        durationSec: Number(Math.max(0.5, clampedEnd - safeStart).toFixed(2)),
        label: seg.label?.trim() || `${clip.title} (${safeStart.toFixed(1)}s–${clampedEnd.toFixed(1)}s)`,
        speed: speedOf(seg.speed),
        audioTrackCount: Array.isArray(clip.audio_tracks) ? clip.audio_tracks.length : 4,
        width: clip.width || 1920,
        height: clip.height || 1080,
        fps: clip.fps || 60,
      });
    }

    return { resolved, clips };
  }

  private deriveMaxSourceDims(resolved: ResolvedSegmentInternal[]): {
    sourceWidth: number;
    sourceHeight: number;
    sourceFps: number;
  } {
    const sourceWidth = Math.max(...resolved.map((s) => s.width || 1920));
    const sourceHeight = Math.max(...resolved.map((s) => s.height || 1080));
    const sourceFps = Math.max(...resolved.map((s) => s.fps || 60));
    return { sourceWidth, sourceHeight, sourceFps };
  }

  private toPublicSegments(resolved: ResolvedSegmentInternal[]): ResolvedMontageSegment[] {
    return resolved.map(({ audioTrackCount: _a, width: _w, height: _h, fps: _f, speed: _s, ...rest }) => rest);
  }

  async planMontage(req: CreateMontageRequest): Promise<{
    plan: MontagePlan;
    segments: ResolvedMontageSegment[];
    ffmpegAvailable: boolean;
  }> {
    if (!VALID_MONTAGE_PRESETS.has(req.preset)) {
      throw new Error(
        "Invalid montage preset. Expected 'youtube_1080p60', 'discord_10mb', 'discord_25mb', or 'shorts_9x16'.",
      );
    }

    const { resolved } = this.resolveSegments(req.segments, false);
    const settings = this.db.getSettings();
    const exportsDir = path.join(getOutputRoot(settings.clipsDir), 'exports');
    const safeTitle = (req.title?.trim() || 'Highlight_Montage').replace(/[^a-zA-Z0-9_-]/g, '_');
    const outputPath = path.join(exportsDir, `Montage_${safeTitle}_${req.preset}.mp4`);
    const dims = this.deriveMaxSourceDims(resolved);

    const metrics = computeMontageMetrics({
      segments: resolved,
      preset: req.preset,
      crossfade: req.crossfade,
      crossfadeDurationSec: req.crossfadeDurationSec,
      ...dims,
    });

    const ffmpegEnv = await this.exporter.detectFfmpeg();
    const ffmpegArgs = buildFfmpegMontageArgs({
      segments: resolved,
      outputPath,
      preset: req.preset,
      crossfade: metrics.crossfade,
      crossfadeDurationSec: metrics.crossfadeDurationSec,
      audioMix: req.audioMix,
      smartPlan: metrics.smartDiscordPlan,
      useNvenc: ffmpegEnv.nvenc,
      ...dims,
    });

    const plan: MontagePlan = {
      preset: req.preset,
      ...metrics,
      ffmpegArgs,
      ffmpegCommand: formatFfmpegCommand(ffmpegArgs),
    };

    return { plan, segments: this.toPublicSegments(resolved), ffmpegAvailable: ffmpegEnv.installed };
  }

  async createMontageExport(req: CreateMontageRequest): Promise<{
    exportRecord: ExportRecord;
    plan: MontagePlan;
    segments: ResolvedMontageSegment[];
    ffmpegAvailable: boolean;
  }> {
    if (!VALID_MONTAGE_PRESETS.has(req.preset)) {
      throw new Error(
        "Invalid montage preset. Expected 'youtube_1080p60', 'discord_10mb', 'discord_25mb', or 'shorts_9x16'.",
      );
    }

    const { resolved, clips } = this.resolveSegments(req.segments, true);
    const settings = this.db.getSettings();
    const exportsDir = path.join(getOutputRoot(settings.clipsDir), 'exports');
    const safeTitle = (req.title?.trim() || 'Highlight_Montage').replace(/[^a-zA-Z0-9_-]/g, '_');
    const outputPath = path.join(exportsDir, `Montage_${safeTitle}_${req.preset}_${Date.now()}.mp4`);
    const dims = this.deriveMaxSourceDims(resolved);

    const metrics = computeMontageMetrics({
      segments: resolved,
      preset: req.preset,
      crossfade: req.crossfade,
      crossfadeDurationSec: req.crossfadeDurationSec,
      ...dims,
    });

    const audioMix: AudioMixConfig = req.audioMix ?? { mode: 'passthrough_track1' };
    const words = (req.titleText ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 60);
    let titleFile: string | undefined;
    if (words && !req.dryRun && fs.existsSync(TITLE_FONT)) {
      const dir = path.join(getCacheRoot(settings.clipsDir), 'titles');
      fs.mkdirSync(dir, { recursive: true });
      for (const f of fs.readdirSync(dir)) if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 7 * 86_400_000) fs.rmSync(path.join(dir, f), { force: true });
      titleFile = path.join(dir, `${Date.now()}.txt`);
      fs.writeFileSync(titleFile, words, 'utf8');
    }
    const ffmpegEnv = await this.exporter.detectFfmpeg();
    const baseOpts: BuildFfmpegMontageOptions = {
      segments: resolved,
      outputPath,
      preset: req.preset,
      crossfade: metrics.crossfade,
      crossfadeDurationSec: metrics.crossfadeDurationSec,
      audioMix,
      titleFile,
      music: req.music,
      smartPlan: metrics.smartDiscordPlan,
      useNvenc: ffmpegEnv.nvenc,
      hwEncoder: ffmpegEnv.hwEncoder,
      ...dims,
    };
    const ffmpegArgs = buildFfmpegMontageArgs(baseOpts);
    const fallbackCpuArgs =
      ffmpegEnv.hwEncoder !== 'cpu'
        ? buildFfmpegMontageArgs({ ...baseOpts, useNvenc: false, hwEncoder: 'cpu' })
        : undefined;
    const ffmpegCommand = formatFfmpegCommand(ffmpegArgs);

    const allSourcesExist = resolved.every((s) => fs.existsSync(s.filePath));
    const canExecute = !req.dryRun && ffmpegEnv.installed && allSourcesExist;

    const initialStatus = !ffmpegEnv.installed
      ? 'ffmpeg_missing'
      : canExecute
        ? 'running'
        : 'queued';

    const initialError = !ffmpegEnv.installed
      ? 'FFmpeg is not installed on PATH. Install FFmpeg (e.g. winget install Gyan.FFmpeg) to execute montage exports; exact FFmpeg filtergraph command was generated.'
      : !allSourcesExist
        ? 'One or more video files are missing, so nothing was exported.'
        : null;

    const primaryClipId = clips[0].id;
    const record = this.db.createExport({
      clip_id: primaryClipId,
      preset: req.preset,
      output_path: outputPath,
      status: initialStatus,
      target_mb: metrics.targetMb,
      actual_mb: null,
      video_kbps: metrics.videoKbps,
      resolution: `${metrics.width}x${metrics.height}`,
      fps: metrics.fps,
      audio_mix: audioMix,
      error: initialError,
    });
    record.ffmpeg_args = ffmpegArgs;
    record.ffmpeg_command = ffmpegCommand;

    const publicSegments = this.toPublicSegments(resolved);
    const plan: MontagePlan = {
      preset: req.preset,
      ...metrics,
      ffmpegArgs,
      ffmpegCommand,
    };

    this.sse.broadcast('export.created', {
      export: record,
      plan,
      montage: {
        title: req.title?.trim() || 'Highlight Montage',
        segmentCount: publicSegments.length,
        totalDurationSec: metrics.totalDurationSec,
        crossfade: metrics.crossfade,
        crossfadeDurationSec: metrics.crossfadeDurationSec,
        segments: publicSegments,
      },
      ffmpegAvailable: ffmpegEnv.installed,
    });

    if (canExecute) {
      fs.mkdirSync(exportsDir, { recursive: true });
      this.exporter.runFfmpegInBackground(
        record.id,
        outputPath,
        ffmpegArgs,
        fallbackCpuArgs,
        { targetSizeMb: metrics.targetMb, videoBitrateKbps: metrics.videoKbps, retryAttempted: false },
        metrics.totalDurationSec,
      );
      // While a game is open it is waiting by now.
      Object.assign(record, this.db.getExport(record.id), { ffmpeg_args: ffmpegArgs, ffmpeg_command: ffmpegCommand });
    }

    return {
      exportRecord: record,
      plan,
      segments: publicSegments,
      ffmpegAvailable: ffmpegEnv.installed,
    };
  }
}
