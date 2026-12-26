/**
 * v8.8.0 Non-Destructive Post-Game Audio Cleanup Engine.
 *
 * Pure, deterministic FFmpeg filter-chain builders shared 1:1 by Audition (media route) and Export
 * (exporter) so what the user auditions is exactly what ships. The chain is applied to Track 4 (Mic,
 * `0:a:3`) BEFORE it is mixed with Game/Discord and is only ever expressed as FFmpeg filter arguments:
 * the source recording is never rewritten.
 */

export interface MicCleanupOptions {
  /** High-pass @ 90 Hz to cut wind / desk-thump rumble. */
  windCut90Hz?: boolean;
  /** FFT denoiser tuned for PC fan / hiss floor. */
  fanDenoise?: boolean;
  /** Downward gate to silence mic between callouts. */
  noiseGate?: boolean;
  /** EBU R128 loudness normalization (-16 LUFS, -1.5 dBTP). */
  normalize?: boolean;
}

export type AudioMixPresetId = 'gameplay_only' | 'game_and_mic' | 'full_squad';

export interface AudioMixPresetTrack {
  enabled: boolean;
  /** Gain in dB (0 dB = unity). Meaningless when `enabled` is false. */
  gainDb: number;
}

export interface ResolvedAudioMixPreset {
  id: AudioMixPresetId;
  game: AudioMixPresetTrack;
  discord: AudioMixPresetTrack;
  mic: AudioMixPresetTrack;
}

export const MIC_CLEANUP_FILTERS = {
  windCut90Hz: 'highpass=f=90',
  fanDenoise: 'afftdn=nf=-25',
  noiseGate: 'agate=threshold=-36dB:ratio=3:attack=8:release=180',
  normalize: 'loudnorm=I=-16:TP=-1.5:LRA=11',
} as const;

export const MIC_CLEANUP_RESAMPLE_FILTER = 'aresample=48000';

/** Deterministic order: highpass -> afftdn -> agate -> loudnorm -> aresample (only when >= 1 active). */
export function buildMicCleanupFilterChain(opts: MicCleanupOptions | null | undefined): string[] {
  const chain: string[] = [];
  if (!opts) return chain;
  if (opts.windCut90Hz === true) chain.push(MIC_CLEANUP_FILTERS.windCut90Hz);
  if (opts.fanDenoise === true) chain.push(MIC_CLEANUP_FILTERS.fanDenoise);
  if (opts.noiseGate === true) chain.push(MIC_CLEANUP_FILTERS.noiseGate);
  if (opts.normalize === true) chain.push(MIC_CLEANUP_FILTERS.normalize);
  if (chain.length > 0) chain.push(MIC_CLEANUP_RESAMPLE_FILTER);
  return chain;
}

export function hasActiveMicCleanup(opts: MicCleanupOptions | null | undefined): boolean {
  return buildMicCleanupFilterChain(opts).length > 0;
}

/**
 * Compact deterministic cache key for cleaned audition audio: `mc` + one bit per toggle in chain
 * order (wind, fan, gate, normalize). e.g. wind+gate => `mc1010`; nothing => `mc0000`.
 */
export function computeAudioCleanupCacheKey(opts: MicCleanupOptions | null | undefined): string {
  const bit = (v: boolean | undefined): string => (v === true ? '1' : '0');
  return `mc${bit(opts?.windCut90Hz)}${bit(opts?.fanDenoise)}${bit(opts?.noiseGate)}${bit(opts?.normalize)}`;
}

/** Normalizes untrusted input (JSON body / query) into strict boolean MicCleanupOptions. */
export function parseMicCleanupOptions(raw: unknown): MicCleanupOptions {
  let src: unknown = raw;
  if (typeof src === 'string') {
    const trimmed = src.trim();
    if (!trimmed) return {};
    try {
      src = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!src || typeof src !== 'object') return {};
  const o = src as Record<string, unknown>;
  const truthy = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';
  return {
    windCut90Hz: truthy(o.windCut90Hz),
    fanDenoise: truthy(o.fanDenoise),
    noiseGate: truthy(o.noiseGate),
    normalize: truthy(o.normalize),
  };
}

const AUDIO_MIX_PRESETS: Record<AudioMixPresetId, Omit<ResolvedAudioMixPreset, 'id'>> = {
  gameplay_only: {
    game: { enabled: true, gainDb: 0 },
    discord: { enabled: false, gainDb: 0 },
    mic: { enabled: false, gainDb: 0 },
  },
  game_and_mic: {
    game: { enabled: true, gainDb: 0 },
    discord: { enabled: false, gainDb: 0 },
    mic: { enabled: true, gainDb: 0 },
  },
  full_squad: {
    game: { enabled: true, gainDb: 0 },
    discord: { enabled: true, gainDb: 0 },
    mic: { enabled: true, gainDb: 0 },
  },
};

export function isAudioMixPresetId(value: unknown): value is AudioMixPresetId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(AUDIO_MIX_PRESETS, value);
}

export function resolveAudioMixPreset(preset: AudioMixPresetId): ResolvedAudioMixPreset {
  const p = AUDIO_MIX_PRESETS[preset];
  return { id: preset, game: { ...p.game }, discord: { ...p.discord }, mic: { ...p.mic } };
}

/** FFmpeg args that render ONLY the cleaned Track 4 mic to a new file (source is read-only `-i`). */
export function buildCleanedMicStemFfmpegArgs(
  inputPath: string,
  outputPath: string,
  opts: MicCleanupOptions,
): string[] {
  const chain = buildMicCleanupFilterChain(opts);
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath, '-vn', '-map', '0:a:3'];
  if (chain.length > 0) args.push('-af', chain.join(','));
  args.push('-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outputPath);
  return args;
}
