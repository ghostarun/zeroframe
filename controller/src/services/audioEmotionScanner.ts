import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, MarkerRecord, VocalEmotionKind } from '../types.js';
import { resolveFfmpegBinary } from './binaryResolver.js';
import type { SseHub } from './sse.js';

export interface VocalEmotionDetection {
  timestampSec: number;
  endSec: number;
  durationMs: number;
  kind: VocalEmotionKind;
  peakDb: number;
  baselineDb: number;
  deltaDb: number;
  burstCount: number;
  clipRatio: number;
  zcr: number;
  confidence: number;
  label: string;
}

export interface PcmAnalysisResult {
  detections: VocalEmotionDetection[];
  waveformPeaks: number[];
  durationSec: number;
  baselineDb: number;
}

export interface AnalyzePcmOptions {
  minDeltaDb?: number;
  minDurationMs?: number;
  cooldownSec?: number;
  waveformBins?: number;
  trackLabel?: string;
}

interface FrameStats {
  timeSec: number;
  rmsDb: number;
  peakDb: number;
  clipRatio: number;
  zcr: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return -60;
  const idx = clamp(Math.floor(sorted.length * p), 0, sorted.length - 1);
  return sorted[idx]!;
}

/**
 * Pure deterministic 16 kHz mono PCM vocal emotion & waveform analyzer.
 * Classifies real acoustic signatures with zero ML/GPU overhead:
 * - `rage`: sustained loud clipped shout or harsh broadband burst (high clipRatio / sustained high energy + ZCR)
 * - `laugh`: rhythmic staccato syllable bursts ("ha-ha-ha") at ~3-11 Hz (3+ modulated peaks, low clipping)
 * - `hype`: sharp celebratory pop-off / clutch cheer above noise floor
 */
export function analyzePcmForVocalEmotions(
  samples: Int16Array,
  sampleRate = 16000,
  opts: AnalyzePcmOptions = {},
): PcmAnalysisResult {
  const minDeltaDb = opts.minDeltaDb ?? 11;
  const minDurationMs = opts.minDurationMs ?? 180;
  const cooldownSec = opts.cooldownSec ?? 5.5;
  const waveformBins = clamp(opts.waveformBins ?? 120, 24, 300);
  const trackPrefix = opts.trackLabel ? `${opts.trackLabel} ` : '';

  const totalSamples = samples.length;
  const durationSec = totalSamples / Math.max(1, sampleRate);
  if (totalSamples < Math.floor(sampleRate * 0.2)) {
    return {
      detections: [],
      waveformPeaks: new Array(waveformBins).fill(0),
      durationSec: Number(durationSec.toFixed(2)),
      baselineDb: -60,
    };
  }

  // 1. Extract 20 ms frame features (320 samples @ 16 kHz)
  const frameLen = Math.max(64, Math.round(sampleRate * 0.02));
  const frameCount = Math.floor(totalSamples / frameLen);
  const frames: FrameStats[] = new Array(frameCount);

  for (let f = 0; f < frameCount; f++) {
    const start = f * frameLen;
    let sumSq = 0;
    let maxAbs = 0;
    let clipped = 0;
    let zc = 0;
    let prevSign = 0;

    for (let i = 0; i < frameLen; i++) {
      const s = samples[start + i]!;
      const abs = s < 0 ? -s : s;
      const norm = s / 32768;
      sumSq += norm * norm;
      if (abs > maxAbs) maxAbs = abs;
      if (abs >= 30500) clipped += 1;

      const sign = s >= 0 ? 1 : -1;
      if (i > 0 && sign !== prevSign && abs > 220) {
        zc += 1;
      }
      prevSign = sign;
    }

    const rms = Math.sqrt(sumSq / frameLen);
    const peak = maxAbs / 32768;
    const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -96;
    const peakDb = peak > 1e-6 ? 20 * Math.log10(peak) : -96;

    frames[f] = {
      timeSec: (start + frameLen * 0.5) / sampleRate,
      rmsDb,
      peakDb,
      clipRatio: clipped / frameLen,
      zcr: zc / frameLen,
    };
  }

  // 2. Compute 120-bin normalized waveform (in dB mapped smoothly from -54..0 dBFS)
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

  // 3. Adaptive baseline noise floor (35th percentile of audible non-digital-silence frames, clamped)
  const nonSilent = frames.map((f) => f.rmsDb).filter((db) => db > -85);
  const sortedRms = (nonSilent.length >= 10 ? nonSilent : frames.map((f) => f.rmsDb)).sort(
    (a, b) => a - b,
  );
  const globalBaselineDb = clamp(percentile(sortedRms, 0.35), -56, -24);

  // 4. Segment contiguous elevated vocal windows (bridging <= 260 ms gaps for staccato laughs!)
  const bridgeFrames = Math.round(0.26 / 0.02); // 13 frames
  const segments: { startIdx: number; endIdx: number }[] = [];
  let inSeg = false;
  let segStart = 0;
  let lastActive = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    const elevated = f.rmsDb >= globalBaselineDb + (minDeltaDb - 2) && f.rmsDb >= -28;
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

  // 5. Classify each vocal segment using rhythmic burst cadence, clipping & spectral harshness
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
    let sustainedHighFrames = 0;
    let peakFrameIdx = 0;

    for (let i = 0; i < slice.length; i++) {
      const f = slice[i]!;
      if (f.peakDb > maxPeakDb) maxPeakDb = f.peakDb;
      if (f.rmsDb > maxRmsDb) {
        maxRmsDb = f.rmsDb;
        peakFrameIdx = i;
      }
      sumRmsDb += f.rmsDb;
      sumClip += f.clipRatio;
      if (f.clipRatio > maxClip) maxClip = f.clipRatio;
      sumZcr += f.zcr;
      if (f.rmsDb >= globalBaselineDb + minDeltaDb) {
        sustainedHighFrames += 1;
      }
    }

    const avgRmsDb = sumRmsDb / slice.length;
    const avgClip = sumClip / slice.length;
    const avgZcr = sumZcr / slice.length;
    const maxDeltaDb = maxRmsDb - globalBaselineDb;
    const avgDeltaDb = avgRmsDb - globalBaselineDb;
    const sustainedHighMs = sustainedHighFrames * 20;

    if (maxDeltaDb < minDeltaDb || maxPeakDb < -20) continue;

    // Count rhythmic syllabic energy bursts (distinct peaks separated by >= 4.5 dB troughs, 80-340 ms apart)
    const peakIndices: number[] = [];
    for (let i = 1; i < slice.length - 1; i++) {
      const prev = slice[i - 1]!.rmsDb;
      const cur = slice[i]!.rmsDb;
      const next = slice[i + 1]!.rmsDb;
      if (cur >= prev && cur > next && cur >= globalBaselineDb + minDeltaDb - 2) {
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
            if (depthDb >= 4.5) {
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

    // Measure rhythmic spacing of bursts in typical human laughter cadence (80-340 ms, ~3-12 Hz)
    let rhythmicGaps = 0;
    for (let i = 1; i < peakIndices.length; i++) {
      const gapMs = (peakIndices[i]! - peakIndices[i - 1]!) * 20;
      if (gapMs >= 80 && gapMs <= 340) {
        rhythmicGaps += 1;
      }
    }
    const burstCount = peakIndices.length;

    let kind: VocalEmotionKind = 'hype';
    let confidence = 0.72;
    let label = '';

    const isClippedRage = (avgClip >= 0.03 || maxClip >= 0.09) && maxPeakDb >= -9.5 && sustainedHighMs >= 260;
    const isSustainedHarshRage =
      sustainedHighMs >= 480 && avgDeltaDb >= 15 && avgZcr >= 0.14 && rhythmicGaps < 2;
    const isRhythmicLaugh =
      burstCount >= 3 && rhythmicGaps >= 2 && durMs >= 420 && avgClip < 0.035 && maxClip < 0.12;

    if (isClippedRage || isSustainedHarshRage) {
      kind = 'rage';
      confidence = clamp(
        0.74 + Math.min(0.14, avgClip * 2.5) + Math.min(0.1, (maxDeltaDb - 12) / 100),
        0.72,
        0.98,
      );
      label = `${trackPrefix}Rage Spike (+${maxDeltaDb.toFixed(1)} dB${avgClip >= 0.03 ? ' · clipped' : ''})`;
    } else if (isRhythmicLaugh) {
      kind = 'laugh';
      confidence = clamp(0.73 + Math.min(0.22, burstCount * 0.045), 0.72, 0.97);
      label = `${trackPrefix}Laugh Burst (${burstCount} bursts · +${maxDeltaDb.toFixed(1)} dB)`;
    } else {
      kind = 'hype';
      confidence = clamp(0.7 + Math.min(0.24, (maxDeltaDb - 10) / 50), 0.7, 0.96);
      label = `${trackPrefix}Hype Pop-Off (+${maxDeltaDb.toFixed(1)} dB)`;
    }

    const tsSec = Number(slice[peakFrameIdx]!.timeSec.toFixed(2));
    rawDetections.push({
      timestampSec: tsSec,
      endSec: Number(slice[slice.length - 1]!.timeSec.toFixed(2)),
      durationMs: durMs,
      kind,
      peakDb: Number(maxPeakDb.toFixed(1)),
      baselineDb: Number(globalBaselineDb.toFixed(1)),
      deltaDb: Number(maxDeltaDb.toFixed(1)),
      burstCount,
      clipRatio: Number(avgClip.toFixed(4)),
      zcr: Number(avgZcr.toFixed(3)),
      confidence: Number(confidence.toFixed(2)),
      label,
    });
  }

  // 6. Enforce cooldown deduplication (keep strongest event inside each cooldown window)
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
    baselineDb: Number(globalBaselineDb.toFixed(1)),
  };
}

export interface ClipAudioScanResult {
  clipId: string;
  tracksScanned: string[];
  markers: MarkerRecord[];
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

  private extractTrackPcm(filePath: string, audioStreamIndex: number): Promise<Int16Array> {
    return new Promise((resolve, reject) => {
      const args = [
        '-v',
        'error',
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
      const child = spawn(resolveFfmpegBinary(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      let errBuf = '';

      const timeout = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(new Error('Audio extraction timed out.'));
      }, 25_000);

      child.stdout.on('data', (d: Buffer) => chunks.push(d));
      child.stderr.on('data', (d: Buffer) => {
        if (errBuf.length < 4000) errBuf += d.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timeout);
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

    // P0-3: Never spawn FFmpeg audio decode while a game is actively running!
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

  public async scanClipAudio(clip: ClipRecord): Promise<ClipAudioScanResult> {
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

    // Prefer isolated Track 4 (Mic, index 3) + Track 3 (Discord, index 2) when 4-track recording is present;
    // otherwise fall back to Track 1 Mix (index 0)
    const targets: { streamIdx: number; label: string }[] =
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

    const allDetections: VocalEmotionDetection[] = [];
    const tracksScanned: string[] = [];
    let waveformPeaks: number[] = this.waveformCache.get(clip.id) ?? [];

    for (const target of targets) {
      try {
        const pcm = await this.extractTrackPcm(clip.file_path, target.streamIdx);
        const analysis = analyzePcmForVocalEmotions(pcm, 16000, {
          minDeltaDb: Math.max(9, settings.hypeThresholdDb - 1),
          minDurationMs: Math.max(160, settings.hypeMinMs),
          cooldownSec: Math.max(4, settings.hypeCooldownSec - 2),
          trackLabel: target.label,
        });
        tracksScanned.push(target.label);
        allDetections.push(...analysis.detections);
        if (waveformPeaks.length === 0 && target.streamIdx === 0) {
          waveformPeaks = analysis.waveformPeaks;
        }
      } catch {
        // Track might be missing or silent in older files
      }
    }

    if (waveformPeaks.length === 0) {
      waveformPeaks = await this.getClipWaveform(clip);
    }

    // Sort chronologically & deduplicate overlapping mic+discord triggers within 4s
    allDetections.sort((a, b) => a.timestampSec - b.timestampSec);
    const merged: VocalEmotionDetection[] = [];
    for (const d of allDetections) {
      const prev = merged[merged.length - 1];
      if (prev && d.timestampSec - prev.timestampSec < 4.0 && prev.kind === d.kind) {
        if (d.confidence > prev.confidence) merged[merged.length - 1] = d;
      } else {
        merged.push(d);
      }
    }

    // Remove previous auto-scanned hype_audio markers on this clip (keep manual bookmarks & OW2 kills)
    const existing = this.db.listMarkers({ clipId: clip.id });
    for (const m of existing) {
      if (m.source === 'hype_audio') {
        this.db.deleteMarker(m.id);
      }
    }

    const created: MarkerRecord[] = [];
    const counts = { laugh: 0, rage: 0, hype: 0 };
    for (const d of merged) {
      counts[d.kind] += 1;
      const m = this.db.createMarker({
        clip_id: clip.id,
        session_id: clip.session_id,
        timestamp_sec: d.timestampSec,
        kind: d.kind,
        label: d.label,
        confidence: d.confidence,
        source: 'hype_audio',
      });
      created.push(m);
    }

    const result: ClipAudioScanResult = {
      clipId: clip.id,
      tracksScanned,
      markers: created,
      waveformPeaks,
      durationMs: Date.now() - t0,
      counts,
    };

    this.sse.broadcast('audio.scanned', {
      clipId: clip.id,
      counts,
      markerCount: created.length,
      tracksScanned,
    });

    return result;
  }
}
