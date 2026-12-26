import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, MarkerRecord, VocalEmotionKind } from '../types.js';
import { resolveFfmpegBinary } from './binaryResolver.js';
import type { SseHub } from './sse.js';

export const AUDIO_EMOTION_DETECTOR_VERSION = 'offline_dsp_v2';

export interface VocalEmotionDetection {
  timestampSec: number;
  endSec: number;
  durationMs: number;
  kind: VocalEmotionKind;
  peakDb: number;
  baselineDb: number;
  speechAnchorDb: number;
  deltaDb: number;
  burstCount: number;
  clipRatio: number;
  zcr: number;
  voicingRatio: number;
  intermittency: number;
  confidence: number;
  label: string;
  trackLabel?: string;
  squadCorrelated?: boolean;
  gameplayCorrelated?: boolean;
  correlatedKind?: string | null;
}

export interface PcmAnalysisResult {
  detections: VocalEmotionDetection[];
  waveformPeaks: number[];
  durationSec: number;
  baselineDb: number;
  speechAnchorDb: number;
}

export interface AnalyzePcmOptions {
  /** Required dB excursion ABOVE the speaker's active speech anchor (not silence floor!). */
  minDeltaOverSpeechDb?: number;
  /** Legacy alias respected if caller passes it directly. */
  minDeltaDb?: number;
  minDurationMs?: number;
  cooldownSec?: number;
  waveformBins?: number;
  trackLabel?: string;
}

interface FrameStats {
  timeSec: number;
  rmsDb: number;
  rawPeakDb: number;
  rawClipRatio: number;
  zcr: number;
  voicing: number;
  voiced: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return -60;
  const idx = clamp(Math.floor(sorted.length * p), 0, sorted.length - 1);
  return sorted[idx]!;
}

/** 2nd-order Butterworth biquad filter coefficients (RBJ Audio EQ Cookbook). */
class BiquadFilter {
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  private readonly b0: number;
  private readonly b1: number;
  private readonly b2: number;
  private readonly a1: number;
  private readonly a2: number;

  constructor(type: 'highpass' | 'lowpass', cutoffHz: number, sampleRate: number, q = Math.SQRT1_2) {
    const w0 = (2 * Math.PI * clamp(cutoffHz, 20, sampleRate * 0.45)) / sampleRate;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    if (type === 'highpass') {
      this.b0 = (1 + cosW0) / 2 / a0;
      this.b1 = -(1 + cosW0) / a0;
      this.b2 = (1 + cosW0) / 2 / a0;
    } else {
      this.b0 = (1 - cosW0) / 2 / a0;
      this.b1 = (1 - cosW0) / a0;
      this.b2 = (1 - cosW0) / 2 / a0;
    }
    this.a1 = (-2 * cosW0) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  process(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

/**
 * Normalized autocorrelation pitch periodicity over a >=40 ms window (85-457 Hz @ 16 kHz).
 * Returns peak normalized autocorrelation in [0, 1].
 */
function computeNormalizedVoicing(buf: Float32Array, start: number, winLen: number, sampleRate: number): number {
  const minLag = Math.max(16, Math.floor(sampleRate / 457)); // ~35 @ 16kHz
  const maxLag = Math.min(Math.floor(winLen * 0.55), Math.ceil(sampleRate / 85)); // ~188 @ 16kHz
  if (maxLag <= minLag || start + winLen > buf.length) return 0;

  let energy0 = 0;
  for (let i = 0; i < winLen; i++) {
    const v = buf[start + i]!;
    energy0 += v * v;
  }
  if (energy0 < 1e-7) return 0;

  let best = 0;
  // Step by 2 samples on lag for fast O(N*L/2) scan (~0.02 ms per 40 ms window)
  for (let lag = minLag; lag <= maxLag; lag += 2) {
    let dot = 0;
    let eA = 0;
    let eB = 0;
    const n = winLen - lag;
    for (let i = 0; i < n; i++) {
      const a = buf[start + i]!;
      const b = buf[start + i + lag]!;
      dot += a * b;
      eA += a * a;
      eB += b * b;
    }
    const denom = Math.sqrt(eA * eB);
    if (denom > 1e-9) {
      const r = dot / denom;
      if (r > best) best = r;
    }
  }
  return clamp(best, 0, 1);
}

/**
 * Engine B (DSP v2) — Speech-Anchor Vocal Emotion Analyzer (16 kHz mono PCM, zero ML/GPU).
 * Fixes P0-3 (talk-as-laugh on gated mic/Discord tracks) by:
 * 1. Applying a 2nd-order Butterworth vocal bandpass (180-3800 Hz) while keeping raw peak for ADC clip checks.
 * 2. Computing voicing on a 40 ms analysis window (20 ms hop) so 85 Hz pitch has >=3.4 periods.
 * 3. Anchoring thresholds to the speaker's ACTIVE SPEECH MEDIAN (55th percentile of active speech frames),
 *    NOT the near-silence noise floor — so ordinary talking produces deltaOverSpeech ~0-3 dB and is ignored.
 * 4. Requiring voicing intermittency + deep trough modulation (>=6 dB, >=4 pulses) for laughter so continuous
 *    syllabic speech does not trigger false Laugh bursts.
 */
export function analyzePcmForVocalEmotions(
  samples: Int16Array,
  sampleRate = 16000,
  opts: AnalyzePcmOptions = {},
): PcmAnalysisResult {
  const minDeltaOverSpeech = opts.minDeltaOverSpeechDb ?? (opts.minDeltaDb !== undefined ? Math.max(5.5, opts.minDeltaDb - 4) : 7.0);
  const minDurationMs = opts.minDurationMs ?? 200;
  const cooldownSec = opts.cooldownSec ?? 5.0;
  const waveformBins = clamp(opts.waveformBins ?? 120, 24, 300);
  const trackPrefix = opts.trackLabel ? `${opts.trackLabel} ` : '';

  const totalSamples = samples.length;
  const durationSec = totalSamples / Math.max(1, sampleRate);
  if (totalSamples < Math.floor(sampleRate * 0.25)) {
    return {
      detections: [],
      waveformPeaks: new Array(waveformBins).fill(0),
      durationSec: Number(durationSec.toFixed(2)),
      baselineDb: -60,
      speechAnchorDb: -32,
    };
  }

  // 1. Apply 95-3800 Hz Butterworth vocal bandpass (strips <85Hz desk thumps/AC hum while preserving male f0 100-160Hz!)
  const hpf = new BiquadFilter('highpass', 95, sampleRate);
  const lpf = new BiquadFilter('lowpass', 3800, sampleRate);
  const filtered = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    const norm = samples[i]! / 32768;
    filtered[i] = lpf.process(hpf.process(norm));
  }

  // 2. Extract 20 ms hop frames with 40 ms pitch/voicing window
  const hopLen = Math.max(64, Math.round(sampleRate * 0.02)); // 320 @ 16kHz
  const winLen = hopLen * 2; // 640 (40 ms @ 16kHz)
  const frameCount = Math.floor((totalSamples - hopLen) / hopLen);
  const frames: FrameStats[] = new Array(frameCount);

  for (let f = 0; f < frameCount; f++) {
    const start = f * hopLen;
    let sumSq = 0;
    let rawMaxAbs = 0;
    let rawClipped = 0;
    let zc = 0;
    let prevSign = 0;

    for (let i = 0; i < hopLen; i++) {
      const raw = samples[start + i]!;
      const absRaw = raw < 0 ? -raw : raw;
      if (absRaw > rawMaxAbs) rawMaxAbs = absRaw;
      if (absRaw >= 30500) rawClipped += 1;

      const v = filtered[start + i]!;
      sumSq += v * v;
      const sign = v >= 0 ? 1 : -1;
      if (i > 0 && sign !== prevSign && Math.abs(v) > 0.008) {
        zc += 1;
      }
      prevSign = sign;
    }

    const rms = Math.sqrt(sumSq / hopLen);
    const rawPeak = rawMaxAbs / 32768;
    const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -96;
    const rawPeakDb = rawPeak > 1e-6 ? 20 * Math.log10(rawPeak) : -96;
    // Only run 40ms autocorrelation on audible frames (> -44 dBFS) to keep idle CPU tiny
    const voicing =
      rmsDb > -44 && start + winLen <= totalSamples
        ? computeNormalizedVoicing(filtered, start, winLen, sampleRate)
        : 0;

    frames[f] = {
      timeSec: (start + hopLen * 0.5) / sampleRate,
      rmsDb,
      rawPeakDb,
      rawClipRatio: rawClipped / hopLen,
      zcr: zc / hopLen,
      voicing,
      voiced: voicing >= 0.34,
    };
  }

  // 3. Normalized waveform peaks (for timeline rendering)
  const waveformPeaks: number[] = new Array(waveformBins).fill(0);
  const framesPerBin = Math.max(1, frames.length / waveformBins);
  for (let b = 0; b < waveformBins; b++) {
    const lo = Math.floor(b * framesPerBin);
    const hi = Math.min(frames.length, Math.max(lo + 1, Math.floor((b + 1) * framesPerBin)));
    let maxDb = -96;
    for (let j = lo; j < hi; j++) {
      if (frames[j]!.rmsDb > maxDb) maxDb = frames[j]!.rmsDb;
    }
    waveformPeaks[b] = Number(clamp((maxDb + 54) / 52, 0, 1).toFixed(3));
  }

  // 4. Dual baseline: noise floor AND true Active Voiced Speech Anchor.
  // Active speech is strictly voiced frames >= -34 dBFS (ignores quiet room/gate tails at -44..-35 dB,
  // AND never depends on noiseFloorDb+8 so quiet-gated mics can't exclude normal speech!).
  const audible = frames.map((f) => f.rmsDb).filter((db) => db > -80).sort((a, b) => a - b);
  const noiseFloorDb = clamp(percentile(audible, 0.25), -64, -32);

  const activeSpeech = frames
    .filter((f) => f.rmsDb >= -34 && f.voiced)
    .map((f) => f.rmsDb)
    .sort((a, b) => a - b);

  // Anchor to the 55th percentile of active voiced speech ONLY when the track actually has conversational speech
  // (>= 2s AND >= 12% of clip frames). On sparse push-to-talk or short highlight clips where the ONLY voiced audio
  // is the laugh/hype/rage itself, fall back to a safe -26 dBFS anchor so loud bursts don't become their own baseline!
  const minSpeechFrames = Math.max(100, Math.floor(frames.length * 0.12));
  const speechAnchorDb =
    activeSpeech.length >= minSpeechFrames
      ? clamp(percentile(activeSpeech, 0.55), -32, -16)
      : -26;

  // 5. Segment candidate excursion windows ABOVE the speech anchor (bridging <= 260 ms for laughs)
  const segEntryDb = Math.max(-26, speechAnchorDb + Math.min(3.5, minDeltaOverSpeech - 3.0));
  const bridgeFrames = Math.round(0.26 / 0.02); // 13 frames
  const segments: { startIdx: number; endIdx: number }[] = [];
  let inSeg = false;
  let segStart = 0;
  let lastActive = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    const elevated = f.rmsDb >= segEntryDb;
    if (elevated) {
      if (!inSeg) {
        inSeg = true;
        segStart = i;
      }
      lastActive = i;
    } else if (inSeg && i - lastActive > bridgeFrames) {
      segments.push({ startIdx: segStart, endIdx: lastActive });
      inSeg = false;
    }
  }
  if (inSeg) {
    segments.push({ startIdx: segStart, endIdx: lastActive });
  }

  // 6. Classify each excursion window relative to the speaker's OWN speech level
  const rawDetections: VocalEmotionDetection[] = [];

  for (const seg of segments) {
    const slice = frames.slice(seg.startIdx, seg.endIdx + 1);
    const durMs = Math.round(slice.length * 20);
    if (durMs < minDurationMs) continue;

    let maxPeakDb = -96;
    let maxRmsDb = -96;
    let sumRmsDb = 0;
    let sumClip = 0;
    let maxClip = 0;
    let sumZcr = 0;
    let voicedFrames = 0;
    let voicedTransitions = 0;
    let sustainedHighFrames = 0;
    let peakFrameIdx = 0;

    for (let i = 0; i < slice.length; i++) {
      const f = slice[i]!;
      if (f.rawPeakDb > maxPeakDb) maxPeakDb = f.rawPeakDb;
      if (f.rmsDb > maxRmsDb) {
        maxRmsDb = f.rmsDb;
        peakFrameIdx = i;
      }
      sumRmsDb += f.rmsDb;
      sumClip += f.rawClipRatio;
      if (f.rawClipRatio > maxClip) maxClip = f.rawClipRatio;
      sumZcr += f.zcr;
      if (f.voiced) voicedFrames += 1;
      if (i > 0 && f.voiced !== slice[i - 1]!.voiced) {
        voicedTransitions += 1;
      }
      if (f.rmsDb >= speechAnchorDb + minDeltaOverSpeech) {
        sustainedHighFrames += 1;
      }
    }

    const avgRmsDb = sumRmsDb / slice.length;
    const avgClip = sumClip / slice.length;
    const avgZcr = sumZcr / slice.length;
    const deltaOverSpeech = maxRmsDb - speechAnchorDb;
    const avgDeltaOverSpeech = avgRmsDb - speechAnchorDb;
    const sustainedHighMs = sustainedHighFrames * 20;
    const voicingRatio = voicedFrames / slice.length;
    const intermittency = slice.length > 2 ? voicedTransitions / (slice.length - 1) : 0;

    // Count distinct laugh-like energy bursts (deep troughs >= 5.5 dB, 80-320 ms spacing)
    const peakIndices: number[] = [];
    const burstFloorDb = speechAnchorDb + 2.0;
    for (let i = 1; i < slice.length - 1; i++) {
      const prev = slice[i - 1]!.rmsDb;
      const cur = slice[i]!.rmsDb;
      const next = slice[i + 1]!.rmsDb;
      if (cur >= prev && cur > next && cur >= burstFloorDb) {
        if (peakIndices.length === 0) {
          peakIndices.push(i);
        } else {
          const lastIdx = peakIndices[peakIndices.length - 1]!;
          const gapMs = (i - lastIdx) * 20;
          if (gapMs >= 80) {
            let troughDb = cur;
            for (let k = lastIdx; k <= i; k++) {
              if (slice[k]!.rmsDb < troughDb) troughDb = slice[k]!.rmsDb;
            }
            const depthDb = Math.min(slice[lastIdx]!.rmsDb, cur) - troughDb;
            if (depthDb >= 4.8) {
              peakIndices.push(i);
            } else if (cur > slice[lastIdx]!.rmsDb) {
              peakIndices[peakIndices.length - 1] = i;
            }
          } else if (cur > slice[lastIdx]!.rmsDb) {
            peakIndices[peakIndices.length - 1] = i;
          }
        }
      }
    }

    let rhythmicGaps = 0;
    for (let i = 1; i < peakIndices.length; i++) {
      const gapMs = (peakIndices[i]! - peakIndices[i - 1]!) * 20;
      if (gapMs >= 80 && gapMs <= 320) {
        rhythmicGaps += 1;
      }
    }
    const burstCount = peakIndices.length;

    // Reject impulse/non-vocal clacks (very short, unvoiced, zero sustained loudness)
    if (voicingRatio < 0.08 && avgClip < 0.04 && sustainedHighMs < 240) continue;

    const isClippedRage =
      (avgClip >= 0.025 || maxClip >= 0.09) &&
      maxPeakDb >= -8.5 &&
      deltaOverSpeech >= Math.max(6.5, minDeltaOverSpeech) &&
      sustainedHighMs >= 240;

    const isSustainedHarshRage =
      sustainedHighMs >= 440 &&
      avgDeltaOverSpeech >= Math.max(6.5, minDeltaOverSpeech - 0.5) &&
      deltaOverSpeech >= Math.max(8.5, minDeltaOverSpeech + 1.5) &&
      avgZcr >= 0.13 &&
      intermittency < 0.22 &&
      rhythmicGaps < 2;

    // Laugh requires rhythmic pulses WITH deep troughs AND genuine voicing intermittency (breathy gaps between
    // ha-ha bursts) so continuous voiced sentences (even 16 syllables long!) NEVER trigger false Laugh bursts.
    const isIntermittentLaugh =
      burstCount >= 4 &&
      rhythmicGaps >= 3 &&
      durMs >= 500 &&
      deltaOverSpeech >= 4.0 &&
      maxPeakDb >= -18 &&
      avgClip < 0.035 &&
      intermittency >= 0.11;

    const isHype =
      deltaOverSpeech >= Math.max(8.0, minDeltaOverSpeech) &&
      maxPeakDb >= -14 &&
      sustainedHighMs >= 200 &&
      voicingRatio >= 0.22;

    let kind: VocalEmotionKind;
    let confidence: number;
    let label: string;

    if (isClippedRage || isSustainedHarshRage) {
      kind = 'rage';
      const margin = Math.max(0, deltaOverSpeech - minDeltaOverSpeech);
      confidence = clamp(0.62 + Math.min(0.18, avgClip * 2.4) + Math.min(0.14, margin / 18), 0.58, 0.94);
      label = `${trackPrefix}Rage Spike (+${deltaOverSpeech.toFixed(1)} dB over speech${avgClip >= 0.025 ? ' · clipped' : ''})`;
    } else if (isIntermittentLaugh) {
      kind = 'laugh';
      confidence = clamp(
        0.6 + Math.min(0.18, (burstCount - 3) * 0.045) + Math.min(0.12, intermittency * 0.35),
        0.58,
        0.92,
      );
      label = `${trackPrefix}Laugh Burst (${burstCount} bursts · +${deltaOverSpeech.toFixed(1)} dB)`;
    } else if (isHype) {
      kind = 'hype';
      const margin = Math.max(0, deltaOverSpeech - minDeltaOverSpeech);
      confidence = clamp(0.58 + Math.min(0.26, margin / 16) + Math.min(0.08, sustainedHighMs / 2000), 0.56, 0.92);
      label = `${trackPrefix}Hype Pop-Off (+${deltaOverSpeech.toFixed(1)} dB over speech)`;
    } else {
      continue;
    }

    const tsSec = Number(slice[peakFrameIdx]!.timeSec.toFixed(2));
    rawDetections.push({
      timestampSec: tsSec,
      endSec: Number(slice[slice.length - 1]!.timeSec.toFixed(2)),
      durationMs: durMs,
      kind,
      peakDb: Number(maxPeakDb.toFixed(1)),
      baselineDb: Number(noiseFloorDb.toFixed(1)),
      speechAnchorDb: Number(speechAnchorDb.toFixed(1)),
      deltaDb: Number(deltaOverSpeech.toFixed(1)),
      burstCount,
      clipRatio: Number(avgClip.toFixed(4)),
      zcr: Number(avgZcr.toFixed(3)),
      voicingRatio: Number(voicingRatio.toFixed(3)),
      intermittency: Number(intermittency.toFixed(3)),
      confidence: Number(confidence.toFixed(2)),
      label,
      trackLabel: opts.trackLabel,
    });
  }

  // 7. Cooldown deduplication (keep strongest event inside each cooldown window)
  const deduped: VocalEmotionDetection[] = [];
  for (const det of rawDetections) {
    const prev = deduped[deduped.length - 1];
    if (prev && det.timestampSec - prev.timestampSec < cooldownSec) {
      if (det.confidence > prev.confidence || det.deltaDb > prev.deltaDb + 2) {
        deduped[deduped.length - 1] = det;
      }
    } else {
      deduped.push(det);
    }
  }

  return {
    detections: deduped,
    waveformPeaks,
    durationSec: Number(durationSec.toFixed(2)),
    baselineDb: Number(noiseFloorDb.toFixed(1)),
    speechAnchorDb: Number(speechAnchorDb.toFixed(1)),
  };
}

/**
 * Correlates independent Track 4 (Mic) and Track 3 (Discord) detections within `windowSec`.
 * Preserves synergy (Squad Laugh / Squad Hype) instead of silently dropping overlaps!
 */
export function correlateDualTrackDetections(
  micDetections: VocalEmotionDetection[],
  discordDetections: VocalEmotionDetection[],
  windowSec = 2.8,
): VocalEmotionDetection[] {
  const usedDiscord = new Set<number>();
  const merged: VocalEmotionDetection[] = [];

  for (const m of micDetections) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < discordDetections.length; i++) {
      if (usedDiscord.has(i)) continue;
      const d = discordDetections[i]!;
      const dist = Math.abs(m.timestampSec - d.timestampSec);
      if (dist <= windowSec && dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      usedDiscord.add(bestIdx);
      const d = discordDetections[bestIdx]!;
      const combinedKind: VocalEmotionKind =
        m.kind === 'laugh' || d.kind === 'laugh'
          ? 'laugh'
          : m.kind === 'rage' && d.kind === 'rage'
            ? 'rage'
            : m.kind === 'rage'
              ? 'rage'
              : 'hype';
      const boostedConf = Number(Math.min(0.97, Math.max(m.confidence, d.confidence) + 0.12).toFixed(2));
      const tag = combinedKind === 'laugh' ? 'Squad Laugh' : combinedKind === 'rage' ? 'Squad Rage' : 'Squad Hype';
      merged.push({
        ...m,
        timestampSec: Number(Math.min(m.timestampSec, d.timestampSec).toFixed(2)),
        endSec: Number(Math.max(m.endSec, d.endSec).toFixed(2)),
        kind: combinedKind,
        confidence: boostedConf,
        squadCorrelated: true,
        trackLabel: 'Mic+Discord',
        label: `${tag} (+${Math.max(m.deltaDb, d.deltaDb).toFixed(1)} dB · Mic+Discord)`,
      });
    } else {
      merged.push(m);
    }
  }

  for (let i = 0; i < discordDetections.length; i++) {
    if (!usedDiscord.has(i)) {
      merged.push(discordDetections[i]!);
    }
  }

  merged.sort((a, b) => a.timestampSec - b.timestampSec);
  // Deduplicate remaining same-kind triggers within 4s (without losing squadCorrelated tags)
  const out: VocalEmotionDetection[] = [];
  for (const d of merged) {
    const prev = out[out.length - 1];
    if (prev && d.timestampSec - prev.timestampSec < 4.0 && prev.kind === d.kind) {
      if ((d.squadCorrelated && !prev.squadCorrelated) || d.confidence > prev.confidence) {
        out[out.length - 1] = d;
      }
    } else {
      out.push(d);
    }
  }
  return out;
}

export interface ClipAudioScanResult {
  clipId: string;
  tracksScanned: string[];
  markers: MarkerRecord[];
  reconciledLiveCount: number;
  waveformPeaks: number[];
  durationMs: number;
  counts: { laugh: number; rage: number; hype: number };
}

export class AudioEmotionScannerService {
  private readonly waveformCache = new Map<string, number[]>();

  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse: SseHub,
    private readonly isGameActive: () => boolean = () => false,
  ) {}

  private extractTrackPcm(
    filePath: string,
    audioStreamIndex: number,
    signal?: AbortSignal,
  ): Promise<Int16Array> {
    return new Promise((resolve, reject) => {
      if (this.isGameActive() || signal?.aborted) {
        reject(new Error('ABORTED'));
        return;
      }
      const args = [
        '-v',
        'error',
        '-threads',
        '2',
        '-i',
        filePath,
        '-map',
        `0:a:${audioStreamIndex}`,
        '-ac',
        '1',
        '-ar',
        '16000',
        '-f',
        's16le',
        'pipe:1',
      ];
      const child = spawn(resolveFfmpegBinary(), args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (child.pid) {
        try {
          os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          // ignore
        }
      }

      const chunks: Buffer[] = [];
      let errBuf = '';
      let aborted = false;

      const killChild = () => {
        if (aborted) return;
        aborted = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      };

      const onAbort = () => killChild();
      signal?.addEventListener('abort', onAbort, { once: true });

      // Dynamic timeout: 90s cap so 45-min VODs don't falsely time out while still bounded
      const timeout = setTimeout(() => {
        killChild();
        reject(new Error('Audio extraction timed out.'));
      }, 90_000);

      child.stdout.on('data', (d: Buffer) => {
        if (this.isGameActive() || signal?.aborted) {
          killChild();
          return;
        }
        chunks.push(d);
      });
      child.stderr.on('data', (d: Buffer) => {
        if (errBuf.length < 4000) errBuf += d.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', onAbort);
        if (aborted || this.isGameActive() || signal?.aborted) {
          reject(new Error('ABORTED'));
          return;
        }
        if (code !== 0 && chunks.length === 0) {
          reject(new Error(errBuf.trim() || `ffmpeg exited with code ${code}`));
          return;
        }
        const buf = Buffer.concat(chunks);
        const usableBytes = buf.byteLength - (buf.byteLength % 2);
        const samples = new Int16Array(usableBytes / 2);
        for (let i = 0; i < samples.length; i++) {
          samples[i] = buf.readInt16LE(i * 2);
        }
        resolve(samples);
      });
    });
  }

  public async getClipWaveform(clip: ClipRecord): Promise<number[]> {
    const cached = this.waveformCache.get(clip.id);
    if (cached) return cached;

    if (this.isGameActive()) {
      return new Array(120).fill(0);
    }

    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      return new Array(120).fill(0);
    }

    try {
      const pcm = await this.extractTrackPcm(clip.file_path, 0);
      const { waveformPeaks } = analyzePcmForVocalEmotions(pcm, 16000, { waveformBins: 120 });
      this.waveformCache.set(clip.id, waveformPeaks);
      if (this.waveformCache.size > 120) {
        const oldest = this.waveformCache.keys().next().value;
        if (oldest) this.waveformCache.delete(oldest);
      }
      return waveformPeaks;
    } catch {
      return new Array(120).fill(0);
    }
  }

  public async scanClipAudio(
    clip: ClipRecord,
    opts?: { signal?: AbortSignal },
  ): Promise<ClipAudioScanResult> {
    if (this.isGameActive()) {
      const err = new Error('Audio emotion scan deferred while a game is active (zero FPS impact).') as Error & {
        statusCode?: number;
      };
      err.statusCode = 409;
      throw err;
    }

    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      const err = new Error('Clip media file does not exist on disk.') as Error & { statusCode?: number };
      err.statusCode = 404;
      throw err;
    }

    const t0 = Date.now();
    const settings = this.db.getSettings();
    const trackCount = Math.max(1, clip.audio_tracks?.length || 1);

    const targets: { streamIdx: number; label: 'Mic' | 'Discord' | 'Mix' }[] =
      trackCount >= 4
        ? [
            { streamIdx: 3, label: 'Mic' },
            { streamIdx: 2, label: 'Discord' },
          ]
        : trackCount === 3
          ? [
              { streamIdx: 2, label: 'Mic' },
              { streamIdx: 0, label: 'Mix' },
            ]
          : [{ streamIdx: 0, label: 'Mix' }];

    const micDetections: VocalEmotionDetection[] = [];
    const discordDetections: VocalEmotionDetection[] = [];
    const mixDetections: VocalEmotionDetection[] = [];
    const tracksScanned: string[] = [];
    let waveformPeaks: number[] = this.waveformCache.get(clip.id) ?? [];

    for (const target of targets) {
      if (this.isGameActive() || opts?.signal?.aborted) {
        const err = new Error('Audio emotion scan aborted (game active or cancelled).') as Error & {
          statusCode?: number;
        };
        err.statusCode = 409;
        throw err;
      }
      try {
        const pcm = await this.extractTrackPcm(clip.file_path, target.streamIdx, opts?.signal);
        const analysis = analyzePcmForVocalEmotions(pcm, 16000, {
          minDeltaOverSpeechDb: clamp(settings.hypeThresholdDb - 4.5, 5.5, 11.0),
          minDurationMs: Math.max(180, settings.hypeMinMs),
          cooldownSec: Math.max(4, settings.hypeCooldownSec - 2),
          trackLabel: target.label,
        });
        tracksScanned.push(target.label);
        if (target.label === 'Mic') micDetections.push(...analysis.detections);
        else if (target.label === 'Discord') discordDetections.push(...analysis.detections);
        else mixDetections.push(...analysis.detections);
        if (waveformPeaks.length === 0 && target.streamIdx === 0) {
          waveformPeaks = analysis.waveformPeaks;
        }
      } catch (err) {
        if (err instanceof Error && err.message === 'ABORTED') throw err;
        // Track might be missing or silent in older files
      }
    }

    if (waveformPeaks.length === 0 && !this.isGameActive() && !opts?.signal?.aborted) {
      waveformPeaks = await this.getClipWaveform(clip);
    }

    const correlated =
      trackCount >= 4
        ? correlateDualTrackDetections(micDetections, discordDetections, 2.8)
        : [...micDetections, ...mixDetections].sort((a, b) => a.timestampSec - b.timestampSec);

    // Cross-tag with existing non-dismissed gameplay markers (kills/multikills/deaths) on this clip
    const existing = this.db.listMarkers({ clipId: clip.id });
    const gameplayMarkers = existing.filter(
      (m) =>
        !m.dismissed &&
        m.review_state !== 'rejected' &&
        (m.kind === 'kill' || m.kind === 'multikill' || m.kind === 'ace' || m.kind === 'death'),
    );
    for (const det of correlated) {
      for (const gm of gameplayMarkers) {
        const dt = det.timestampSec - gm.timestamp_sec;
        if (det.kind === 'rage' && gm.kind === 'death' && dt >= -2.0 && dt <= 6.0) {
          det.gameplayCorrelated = true;
          det.correlatedKind = 'death';
          det.confidence = Number(Math.min(0.96, det.confidence + 0.08).toFixed(2));
          det.label = `Rage Death (+${det.deltaDb.toFixed(1)} dB)`;
          break;
        }
        if (
          det.kind === 'hype' &&
          (gm.kind === 'kill' || gm.kind === 'multikill' || gm.kind === 'ace') &&
          dt >= -2.0 &&
          dt <= 6.5
        ) {
          det.gameplayCorrelated = true;
          det.correlatedKind = gm.kind;
          det.confidence = Number(Math.min(0.96, det.confidence + 0.08).toFixed(2));
          det.label = `Hype near a kill (+${det.deltaDb.toFixed(1)} dB)`;
          break;
        }
      }
    }

    // P0-2 Fix: Non-destructive rescan!
    // ONLY delete prior unaccepted rows from THIS offline detector (or legacy unversioned hype_audio).
    // NEVER delete live_dsp_v2 markers or user-accepted markers!
    const liveMarkers: MarkerRecord[] = [];
    for (const m of existing) {
      if (m.source !== 'hype_audio') continue;
      if (m.review_state === 'accepted') continue;
      if (m.detector_version && m.detector_version.startsWith('live_dsp')) {
        liveMarkers.push(m);
        continue;
      }
      if (!m.detector_version || m.detector_version === AUDIO_EMOTION_DETECTOR_VERSION) {
        this.db.deleteMarker(m.id);
      }
    }

    // Reconcile Engine A live markers within +/- 3.0s instead of duplicating or wiping them!
    let reconciledLiveCount = 0;
    const created: MarkerRecord[] = [];
    const counts = { laugh: 0, rage: 0, hype: 0 };

    for (const d of correlated) {
      counts[d.kind] += 1;
      const matchedLive = liveMarkers.find((lm) => Math.abs(lm.timestamp_sec - d.timestampSec) <= 3.0);
      if (matchedLive) {
        reconciledLiveCount += 1;
        const updated = this.db.updateMarker(matchedLive.id, {
          label: d.squadCorrelated || d.gameplayCorrelated ? d.label : matchedLive.label,
          metadata: {
            ...(matchedLive.metadata ?? {}),
            corroboratedBy: AUDIO_EMOTION_DETECTOR_VERSION,
            offlineConfidence: d.confidence,
            squadCorrelated: Boolean(d.squadCorrelated || matchedLive.metadata?.discordCorrelated),
            gameplayCorrelated: Boolean(d.gameplayCorrelated),
            correlatedKind: d.correlatedKind ?? null,
            speechAnchorDb: d.speechAnchorDb,
            intermittency: d.intermittency,
          },
        });
        if (updated) created.push(updated);
        continue;
      }

      const bucket4s = Math.round(d.timestampSec / 4);
      const m = this.db.createMarker({
        clip_id: clip.id,
        session_id: clip.session_id,
        match_id: clip.match_id ?? null,
        timestamp_sec: d.timestampSec,
        end_sec: d.endSec,
        kind: d.kind,
        label: d.label,
        confidence: d.confidence,
        source: 'hype_audio',
        detector_version: AUDIO_EMOTION_DETECTOR_VERSION,
        dedupe_key: `aud_v2:${d.kind}:${bucket4s}`,
        review_state: 'suggested',
        metadata: {
          engine: AUDIO_EMOTION_DETECTOR_VERSION,
          trackLabel: d.trackLabel ?? 'Mix',
          peakDb: d.peakDb,
          baselineDb: d.baselineDb,
          speechAnchorDb: d.speechAnchorDb,
          deltaDb: d.deltaDb,
          durationMs: d.durationMs,
          burstCount: d.burstCount,
          clipRatio: d.clipRatio,
          voicingRatio: d.voicingRatio,
          intermittency: d.intermittency,
          squadCorrelated: Boolean(d.squadCorrelated),
          gameplayCorrelated: Boolean(d.gameplayCorrelated),
          correlatedKind: d.correlatedKind ?? null,
        },
      });
      created.push(m);
    }

    const result: ClipAudioScanResult = {
      clipId: clip.id,
      tracksScanned,
      markers: created,
      reconciledLiveCount,
      waveformPeaks,
      durationMs: Date.now() - t0,
      counts,
    };

    this.sse.broadcast('audio.scanned', {
      clipId: clip.id,
      counts,
      markerCount: created.length,
      reconciledLiveCount,
      tracksScanned,
    });

    return result;
  }
}
