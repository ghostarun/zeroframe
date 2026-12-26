/**
 * Pure bitrate / file-size model for ZeroFrame recordings (FHD / QHD / 4K × 30–240 FPS).
 * Anchors are the historic 1080p60 values (4 / 6.5 / 12 Mbps); other modes scale from them.
 */
export type RecordingQualityPreset = 'compact' | 'balanced' | 'high' | 'ultra_light_0fps';

/** 1080p60 anchor video bitrates (kbps) per preset. ultra_light_0fps (CQP 23) is approximated as 8 Mbps. */
const BASE_KBPS_1080P60: Record<RecordingQualityPreset, number> = {
  compact: 4000,
  balanced: 6500,
  high: 12000,
  ultra_light_0fps: 8000,
};

const BASE_PIXELS = 1920 * 1080;
/** Bits-per-pixel scale sub-linearly with resolution (bigger frames compress better). */
const PIXEL_EXPONENT = 0.9;
/** …and with frame rate (adjacent frames are more similar at high FPS). */
const FPS_EXPONENT = 0.75;
const MAX_BITRATE_RATIO = 1.38;
const MAX_KBPS = 150_000;

export interface RecommendedBitrate {
  /** Target VBR bitrate in kbps. */
  bitrate: number;
  /** VBR peak in kbps. */
  max_bitrate: number;
}

export function recommendBitrateKbps(
  width: number,
  height: number,
  fps: number,
  qualityPreset: RecordingQualityPreset = 'balanced',
): RecommendedBitrate {
  const base = BASE_KBPS_1080P60[qualityPreset] ?? BASE_KBPS_1080P60.balanced;
  const pixelScale = Math.pow(Math.max(1, width * height) / BASE_PIXELS, PIXEL_EXPONENT);
  const fpsScale = Math.pow(Math.max(1, fps) / 60, FPS_EXPONENT);
  const bitrate = Math.min(MAX_KBPS, Math.round((base * pixelScale * fpsScale) / 100) * 100);
  return { bitrate, max_bitrate: Math.min(MAX_KBPS, Math.round((bitrate * MAX_BITRATE_RATIO) / 100) * 100) };
}

export interface RecordingSizeEstimate {
  mbPerMin: number;
  gbPerHour: number;
  bitrateMbps: number;
}

/** Approximate size of a recording (video only + ~160 kbps audio is negligible and excluded). */
export function estimateRecordingSize(
  width: number,
  height: number,
  fps: number,
  qualityPreset: RecordingQualityPreset = 'balanced',
): RecordingSizeEstimate {
  const { bitrate } = recommendBitrateKbps(width, height, fps, qualityPreset);
  const bitrateMbps = bitrate / 1000;
  const mbPerMin = (bitrateMbps * 60) / 8;
  return {
    mbPerMin: Math.round(mbPerMin * 10) / 10,
    gbPerHour: Math.round(((mbPerMin * 60) / 1000) * 100) / 100,
    bitrateMbps: Math.round(bitrateMbps * 10) / 10,
  };
}
