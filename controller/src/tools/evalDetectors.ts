import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzePcmForVocalEmotions,
  correlateDualTrackDetections,
} from '../services/audioEmotionScanner.js';
import { resolveFfmpegBinary } from '../services/binaryResolver.js';
import {
  deduplicateEventCandidates,
  type RawEventCandidate,
} from '../services/nodeEventScanner.js';
import type { GameId } from '../types.js';

interface SynthSegment {
  kind: 'normal_speech' | 'desk_thump' | 'impulse_click' | 'laugh' | 'hype' | 'rage';
  startSec: number;
  endSec: number;
  ampDb: number;
  syllableHz?: number;
  bursts?: number;
}

interface ExpectedPoint {
  kind: string;
  timestampSec: number;
  toleranceSec: number;
  killCount?: number;
}

interface EvalFixture {
  version: string;
  audioCases: Array<{
    id: string;
    description: string;
    durationSec: number;
    segments: SynthSegment[];
    expected: ExpectedPoint[];
  }>;
  eventCases: Array<{
    id: string;
    game: GameId;
    raw: RawEventCandidate[];
    expected: ExpectedPoint[];
  }>;
}

function dbToAmp(db: number): number {
  return Math.pow(10, db / 20);
}

/** Deterministic PRNG for repeatable vocal/breath synthesis. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function synthesizeTestPcm(durationSec: number, segments: SynthSegment[], sampleRate = 16000): Int16Array {
  const n = Math.floor(durationSec * sampleRate);
  const out = new Int16Array(n);
  const rand = mulberry32(424242);

  // Quiet gated mic floor (-68 dBFS)
  for (let i = 0; i < n; i++) {
    out[i] = Math.round((rand() * 2 - 1) * dbToAmp(-68) * 32767);
  }

  for (const seg of segments) {
    const s0 = Math.max(0, Math.floor(seg.startSec * sampleRate));
    const s1 = Math.min(n, Math.floor(seg.endSec * sampleRate));
    const amp = dbToAmp(seg.ampDb);

    for (let i = s0; i < s1; i++) {
      const t = (i - s0) / sampleRate;
      let val = 0;

      if (seg.kind === 'normal_speech') {
        // Continuous voiced speech with gentle 4.5-5 Hz syllabic envelope (shallow troughs ~3 dB)
        const sylHz = seg.syllableHz ?? 4.8;
        const env = 0.78 + 0.22 * Math.sin(2 * Math.PI * sylHz * t);
        const f0 = 145 + 15 * Math.sin(2 * Math.PI * 0.7 * t);
        val =
          amp *
          env *
          (0.65 * Math.sin(2 * Math.PI * f0 * t) +
            0.25 * Math.sin(2 * Math.PI * f0 * 2 * t) +
            0.1 * Math.sin(2 * Math.PI * f0 * 3 * t));
      } else if (seg.kind === 'desk_thump') {
        // Low-frequency 75 Hz thump (should be stripped by 180 Hz HPF!)
        const env = Math.exp(-t * 10);
        val = amp * env * Math.sin(2 * Math.PI * 75 * t);
      } else if (seg.kind === 'impulse_click') {
        // Broadband unvoiced noise spike (zero pitch harmonicity)
        val = amp * (rand() * 2 - 1);
      } else if (seg.kind === 'laugh') {
        // Intermittent rhythmic bursts ("ha - ha - ha - ha - ha"): voiced burst + unvoiced breath gap!
        const bursts = seg.bursts ?? 5;
        const totalDur = Math.max(0.4, seg.endSec - seg.startSec);
        const period = totalDur / bursts;
        const phase = (t % period) / period;
        if (phase < 0.45) {
          const pulseEnv = Math.sin((Math.PI * phase) / 0.45);
          val =
            amp *
            pulseEnv *
            (0.6 * Math.sin(2 * Math.PI * 240 * t) +
              0.3 * Math.sin(2 * Math.PI * 480 * t) +
              0.1 * (rand() * 2 - 1));
        } else {
          // Breathy unvoiced exhalation trough (-14 dB below burst)
          val = amp * 0.16 * (rand() * 2 - 1);
        }
      } else if (seg.kind === 'hype') {
        // Loud sustained voiced celebration ("LET'S GOOO!") without hard clipping
        const f0 = 260 + 40 * Math.sin(2 * Math.PI * 2 * t);
        val =
          amp *
          (0.65 * Math.sin(2 * Math.PI * f0 * t) +
            0.25 * Math.sin(2 * Math.PI * f0 * 2 * t) +
            0.1 * Math.sin(2 * Math.PI * f0 * 3 * t));
      } else if (seg.kind === 'rage') {
        // Clipped harsh shout (hard clipped near 0 dBFS + high-ZCR grit)
        const raw =
          amp *
          2.2 *
          (0.55 * Math.sin(2 * Math.PI * 220 * t) +
            0.25 * Math.sin(2 * Math.PI * 1150 * t) +
            0.35 * (rand() * 2 - 1));
        val = Math.max(-1, Math.min(1, raw));
      }

      const mixed = out[i]! / 32767 + val;
      out[i] = Math.round(Math.max(-1, Math.min(1, mixed)) * 32767);
    }
  }
  return out;
}

function scorePoints(
  predicted: Array<{ kind: string; timestampSec: number }>,
  expected: ExpectedPoint[],
): { tp: number; fp: number; fn: number; precision: number; recall: number; f1: number; maeSec: number } {
  const matchedPred = new Set<number>();
  let tp = 0;
  let absErrSum = 0;

  for (const exp of expected) {
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < predicted.length; i++) {
      if (matchedPred.has(i)) continue;
      const p = predicted[i]!;
      if (p.kind !== exp.kind) continue;
      const dist = Math.abs(p.timestampSec - exp.timestampSec);
      if (dist <= exp.toleranceSec && dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      matchedPred.add(bestIdx);
      tp += 1;
      absErrSum += bestDist;
    }
  }

  const fp = predicted.length - tp;
  const fn = expected.length - tp;
  const precision = predicted.length === 0 ? (expected.length === 0 ? 1 : 0) : tp / predicted.length;
  const recall = expected.length === 0 ? 1 : tp / expected.length;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const maeSec = tp > 0 ? absErrSum / tp : 0;
  return { tp, fp, fn, precision, recall, f1, maeSec };
}

async function probeRealClip(filePath: string): Promise<void> {
  if (!fs.existsSync(filePath)) {
    console.error(`Clip not found: ${filePath}`);
    return;
  }
  console.log(`\n=== Real Clip Audio DSP v2 Probe: ${path.basename(filePath)} ===`);
  const extract = (idx: number) =>
    new Promise<Int16Array>((resolve, reject) => {
      const ff = spawn(
        resolveFfmpegBinary(),
        ['-v', 'error', '-threads', '2', '-i', filePath, '-map', `0:a:${idx}`, '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      if (ff.pid) {
        try {
          os.setPriority(ff.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {}
      }
      const chunks: Buffer[] = [];
      ff.stdout.on('data', (c: Buffer) => chunks.push(c));
      ff.on('error', reject);
      ff.on('close', (code) => {
        if (code !== 0 && chunks.length === 0) return reject(new Error(`ffmpeg ${code}`));
        const buf = Buffer.concat(chunks);
        const usable = buf.byteLength - (buf.byteLength % 2);
        const pcm = new Int16Array(usable / 2);
        for (let i = 0; i < pcm.length; i++) pcm[i] = buf.readInt16LE(i * 2);
        resolve(pcm);
      });
    });

  const t0 = Date.now();
  const micPcm = await extract(3).catch(() => null);
  const discPcm = await extract(2).catch(() => null);
  const micRes = micPcm ? analyzePcmForVocalEmotions(micPcm, 16000, { trackLabel: 'Mic' }) : null;
  const discRes = discPcm ? analyzePcmForVocalEmotions(discPcm, 16000, { trackLabel: 'Discord' }) : null;
  const corr = correlateDualTrackDetections(micRes?.detections ?? [], discRes?.detections ?? []);
  const counts = { laugh: 0, hype: 0, rage: 0, squad: 0 };
  for (const d of corr) {
    counts[d.kind] += 1;
    if (d.squadCorrelated) counts.squad += 1;
  }
  console.log(
    `Scanned in ${Date.now() - t0} ms | Mic anchor=${micRes?.speechAnchorDb ?? 'n/a'} dB (${micRes?.detections.length ?? 0} hits) | Discord anchor=${discRes?.speechAnchorDb ?? 'n/a'} dB (${discRes?.detections.length ?? 0} hits)`,
  );
  console.log(
    `Correlated total=${corr.length} (laugh=${counts.laugh}, hype=${counts.hype}, rage=${counts.rage}, squadSynergy=${counts.squad})`,
  );
  for (const d of corr.slice(0, 12)) {
    console.log(
      `  [${d.timestampSec.toFixed(1)}s] ${d.kind.toUpperCase()} conf=${d.confidence} delta=+${d.deltaDb}dB bursts=${d.burstCount} inter=${d.intermittency} :: ${d.label}`,
    );
  }
}

async function main(): Promise<void> {
  const fixturePath = path.resolve(
    process.cwd(),
    'test',
    'fixtures',
    'detector-eval-v1.json',
  );
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as EvalFixture;

  console.log(`=== ZeroFrame Detector Eval Harness v${fixture.version} ===`);
  let allPass = true;

  for (const tc of fixture.audioCases) {
    const pcm = synthesizeTestPcm(tc.durationSec, tc.segments);
    const res = analyzePcmForVocalEmotions(pcm, 16000, { trackLabel: 'Mic' });
    const score = scorePoints(res.detections, tc.expected);
    const ok = score.fp === 0 && score.fn === 0;
    if (!ok) allPass = false;
    console.log(
      `[AUDIO] ${tc.id}: ${ok ? 'PASS' : 'FAIL'} | P=${score.precision.toFixed(2)} R=${score.recall.toFixed(2)} F1=${score.f1.toFixed(2)} MAE=${score.maeSec.toFixed(2)}s (anchor=${res.speechAnchorDb}dB, hits=${res.detections.length}/${tc.expected.length})`,
    );
    if (!ok) {
      console.log('  Predicted:', res.detections.map((d) => `${d.kind}@${d.timestampSec}s(${d.confidence})`).join(', ') || 'none');
    }
  }

  for (const ec of fixture.eventCases) {
    const res = deduplicateEventCandidates(ec.raw, { game: ec.game });
    const score = scorePoints(res, ec.expected);
    const mkOk = ec.expected.every((exp) => {
      if (!exp.killCount) return true;
      const m = res.find((r) => r.kind === exp.kind && Math.abs(r.timestampSec - exp.timestampSec) <= exp.toleranceSec);
      const ts = m?.metadata?.killTimestamps;
      return Array.isArray(ts) && ts.length === exp.killCount;
    });
    const ok = score.fp === 0 && score.fn === 0 && mkOk;
    if (!ok) allPass = false;
    console.log(
      `[EVENT] ${ec.id}: ${ok ? 'PASS' : 'FAIL'} | P=${score.precision.toFixed(2)} R=${score.recall.toFixed(2)} F1=${score.f1.toFixed(2)} MAE=${score.maeSec.toFixed(2)}s`,
    );
  }

  const clipArgIdx = process.argv.indexOf('--clip');
  if (clipArgIdx >= 0 && process.argv[clipArgIdx + 1]) {
    await probeRealClip(process.argv[clipArgIdx + 1]!);
  }

  if (!allPass) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]).endsWith('evalDetectors.js')) {
  void main();
}
