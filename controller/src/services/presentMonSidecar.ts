import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PresentMonHealthStatus, PresentMonLiveMetrics } from '../types.js';
import type { SseHub } from './sse.js';

const PROCESS_EXE_PATTERN = /^[A-Za-z0-9._-]{1,64}\.exe$/i;

export function isValidProcessExeName(name: string): boolean {
  return PROCESS_EXE_PATTERN.test(String(name ?? '').trim());
}

export function buildPresentMonArgs(processName: string, durationSec: number): string[] {
  const cleanProc = String(processName).trim();
  if (!isValidProcessExeName(cleanProc)) {
    throw new Error(
      `Invalid processName '${processName}'. Expected executable name like 'Overwatch.exe'.`,
    );
  }
  const clampedDuration = Math.max(3, Math.min(120, Math.round(Number(durationSec) || 20)));
  // Strictly headless stdout capture (--no_top, zero onscreen overlay!) with a dedicated ETW session name
  // (never passes --stop_existing_session so third-party profilers/tracers are never killed).
  return [
    '--process_name',
    cleanProc,
    '--output_stdout',
    '--session_name',
    `ZeroFrame_PM_${process.pid}`,
    '--no_top',
    '--timed',
    String(clampedDuration),
  ];
}

function computePercentile(sortedAsc: number[], pct: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const rank = (pct / 100) * (sortedAsc.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.min(sortedAsc.length - 1, lo + 1);
  const weight = rank - lo;
  return sortedAsc[lo] * (1 - weight) + sortedAsc[hi] * weight;
}

/**
 * Parses PresentMon v1/v2 CSV output and computes exact Astra 320 Hz health metrics:
 * - avgFps, 1% low (1000 / P99), 0.1% low (1000 / P99.9)
 * - Hardware: Independent Flip % vs Composed Flip regression
 * - 320 Hz -> 160 Hz Half-Refresh Sync Lock detector (~6.25 ms clustering)
 * - >20 ms severe frame-stall counter
 */
export function parsePresentMonCsvRows(csvText: string, isMock = false): PresentMonLiveMetrics {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    return {
      sampleCount: 0,
      avgFps: 0,
      low1PctFps: 0,
      low01PctFps: 0,
      p99FrameMs: 0,
      p999FrameMs: 0,
      dominantPresentMode: 'None',
      independentFlipPct: 0,
      halfRefreshLockDetected: false,
      stallCountOver20ms: 0,
      gpuBusyMs: null,
      verdict: 'NO_FRAMES',
      isMock,
    };
  }

  const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
  const frameMsIdx = headers.findIndex(
    (h) => h === 'msbetweenpresents' || h === 'frametime' || h === 'msframetime',
  );
  const modeIdx = headers.findIndex((h) => h === 'presentmode');
  const gpuBusyIdx = headers.findIndex((h) => h === 'msgpubusy' || h === 'gpubusy');

  if (frameMsIdx < 0) {
    return {
      sampleCount: 0,
      avgFps: 0,
      low1PctFps: 0,
      low01PctFps: 0,
      p99FrameMs: 0,
      p999FrameMs: 0,
      dominantPresentMode: 'Unknown',
      independentFlipPct: 0,
      halfRefreshLockDetected: false,
      stallCountOver20ms: 0,
      gpuBusyMs: null,
      verdict: 'NO_FRAMES',
      isMock,
    };
  }

  const frameTimes: number[] = [];
  const gpuBusies: number[] = [];
  const modeCounts = new Map<string, number>();
  let independentFlipCount = 0;
  let halfRefreshBandCount = 0;
  let stallCountOver20ms = 0;

  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split(',');
    if (cols.length <= frameMsIdx) continue;
    const ms = Number(cols[frameMsIdx]);
    if (!Number.isFinite(ms) || ms <= 0) continue;

    frameTimes.push(ms);
    if (ms > 20.0) {
      stallCountOver20ms += 1;
    }
    // 320 Hz half-refresh interval is 6.25 ms (~160 FPS)
    if (ms >= 5.85 && ms <= 6.65) {
      halfRefreshBandCount += 1;
    }

    if (modeIdx >= 0 && cols[modeIdx] !== undefined) {
      const mode = cols[modeIdx].trim() || 'Unknown';
      modeCounts.set(mode, (modeCounts.get(mode) ?? 0) + 1);
      if (mode.toLowerCase().includes('independent flip')) {
        independentFlipCount += 1;
      }
    }

    if (gpuBusyIdx >= 0 && cols[gpuBusyIdx] !== undefined) {
      const gb = Number(cols[gpuBusyIdx]);
      if (Number.isFinite(gb) && gb >= 0) {
        gpuBusies.push(gb);
      }
    }
  }

  const sampleCount = frameTimes.length;
  if (sampleCount === 0) {
    return {
      sampleCount: 0,
      avgFps: 0,
      low1PctFps: 0,
      low01PctFps: 0,
      p99FrameMs: 0,
      p999FrameMs: 0,
      dominantPresentMode: 'None',
      independentFlipPct: 0,
      halfRefreshLockDetected: false,
      stallCountOver20ms: 0,
      gpuBusyMs: null,
      verdict: 'NO_FRAMES',
      isMock,
    };
  }

  const sortedMs = [...frameTimes].sort((a, b) => a - b);
  const meanMs = frameTimes.reduce((acc, v) => acc + v, 0) / sampleCount;
  const p99Ms = computePercentile(sortedMs, 99);
  const p999Ms = computePercentile(sortedMs, 99.9);

  const avgFps = Number((1000 / meanMs).toFixed(1));
  const low1PctFps = p99Ms > 0 ? Number((1000 / p99Ms).toFixed(1)) : 0;
  const low01PctFps = p999Ms > 0 ? Number((1000 / p999Ms).toFixed(1)) : 0;

  let dominantPresentMode = 'Unknown';
  let topModeCount = -1;
  for (const [mode, count] of modeCounts.entries()) {
    if (count > topModeCount) {
      topModeCount = count;
      dominantPresentMode = mode;
    }
  }

  const independentFlipPct =
    modeCounts.size > 0
      ? Number(((independentFlipCount / sampleCount) * 100).toFixed(1))
      : 0;

  const halfRefreshClusterRatio = halfRefreshBandCount / sampleCount;
  const halfRefreshLockDetected = sampleCount >= 10 && halfRefreshClusterRatio >= 0.45;

  let gpuBusyMs: number | null = null;
  if (gpuBusies.length > 0) {
    const sortedGpu = [...gpuBusies].sort((a, b) => a - b);
    gpuBusyMs = Number(computePercentile(sortedGpu, 50).toFixed(3));
  }

  let verdict: PresentMonLiveMetrics['verdict'] = 'HEALTHY_320HZ';
  if (halfRefreshLockDetected) {
    verdict = 'HALF_REFRESH_LOCK';
  } else if (modeCounts.size > 0 && independentFlipPct < 80) {
    verdict = 'DEGRADED_COMPOSED_FLIP';
  } else if (stallCountOver20ms >= 2) {
    verdict = 'STALL_WARNING';
  }

  return {
    sampleCount,
    avgFps,
    low1PctFps,
    low01PctFps,
    p99FrameMs: Number(p99Ms.toFixed(3)),
    p999FrameMs: Number(p999Ms.toFixed(3)),
    dominantPresentMode,
    independentFlipPct,
    halfRefreshLockDetected,
    stallCountOver20ms,
    gpuBusyMs,
    verdict,
    isMock,
  };
}

export type PresentMonProbeExecutor = (
  binaryPath: string,
  args: string[],
  onStdoutChunk: (chunk: string) => void,
  signal: AbortSignal,
) => Promise<number>;

const defaultProbeExecutor: PresentMonProbeExecutor = (
  binaryPath,
  args,
  onStdoutChunk,
  signal,
) =>
  new Promise<number>((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      onStdoutChunk(String(chunk));
    });
    child.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      resolve(code ?? 0);
    });
  });

export function findPresentMonBinary(explicitPath?: string): string | null {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const zeroframeFromDist = path.resolve(currentDir, '..', '..', '..', '..');
  const zeroframeFromSrc = path.resolve(currentDir, '..', '..', '..');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';

  const candidates = [
    explicitPath,
    process.env.PRESENTMON_PATH,
    path.join(zeroframeFromDist, 'vendor', 'presentmon', 'PresentMon.exe'),
    path.join(zeroframeFromSrc, 'vendor', 'presentmon', 'PresentMon.exe'),
    path.join(programFiles, 'Intel', 'PresentMon', 'PresentMon.exe'),
    path.join(programFiles, 'Intel', 'PresentMon', 'PresentMonConsoleApplication.exe'),
  ];

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) {
      return cand;
    }
  }
  return null;
}

export interface PresentMonSidecarOptions {
  sse: SseHub;
  binaryFinder?: () => string | null;
  probeExecutor?: PresentMonProbeExecutor;
}

export class PresentMonSidecarService {
  private readonly sse: SseHub;
  private readonly binaryFinder: () => string | null;
  private readonly probeExecutor: PresentMonProbeExecutor;

  private abortController: AbortController | null = null;
  private activePromise: Promise<PresentMonHealthStatus> | null = null;
  private state: PresentMonHealthStatus;

  constructor(opts: PresentMonSidecarOptions) {
    this.sse = opts.sse;
    this.binaryFinder = opts.binaryFinder ?? (() => findPresentMonBinary());
    this.probeExecutor = opts.probeExecutor ?? defaultProbeExecutor;

    const bin = this.binaryFinder();
    this.state = {
      status: 'idle',
      available: Boolean(bin),
      binaryPath: bin,
      overlayDisabled: true,
      processName: 'Overwatch.exe',
      durationSec: 20,
      startedAt: null,
      completedAt: null,
      message: bin
        ? 'Headless PresentMon CLI ready (zero onscreen overlay).'
        : 'PresentMon CLI is not installed on this PC (optional — install Intel PresentMon for ETW frametime A/B audits; clipping works without it).',
      metrics: null,
    };
  }

  getLiveHealth(): PresentMonHealthStatus {
    const bin = this.binaryFinder();
    return {
      ...this.state,
      available: Boolean(bin),
      binaryPath: bin,
    };
  }

  /**
   * Alternating A/B frametime audit (Recording OFF vs Recording ON) using headless PresentMon ETW samples.
   * Never fabricates numbers: requires a real PresentMon binary and real frame samples in every rep.
   */
  async runAbAudit(opts: {
    processName: string;
    reps?: number;
    durationSec?: number;
    setRecording: (active: boolean) => Promise<void>;
  }): Promise<{
    ok: boolean;
    processName: string;
    reps: number;
    durationSec: number;
    recOff: { meanFps: number; meanFrameMs: number; p99FrameMs: number; low1PctFps: number; sampleCount: number };
    recOn: { meanFps: number; meanFrameMs: number; p99FrameMs: number; low1PctFps: number; sampleCount: number };
    deltaFps: number;
    deltaPct: number;
    deltaFrameMs: number;
    ci95DeltaMs: number;
    pairs: Array<{ rep: number; offFps: number; onFps: number; offP99Ms: number; onP99Ms: number }>;
    completedAt: string;
  }> {
    const binaryPath = this.binaryFinder();
    if (!binaryPath) {
      throw Object.assign(
        new Error('PresentMon CLI is not installed on this PC. Install Intel PresentMon to run real A/B FPS audits.'),
        { statusCode: 503 },
      );
    }
    const reps = Math.max(1, Math.min(5, Math.round(Number(opts.reps ?? 2))));
    const durationSec = Math.max(5, Math.min(30, Math.round(Number(opts.durationSec ?? 10))));
    const offMetrics: PresentMonLiveMetrics[] = [];
    const onMetrics: PresentMonLiveMetrics[] = [];
    const pairs: Array<{ rep: number; offFps: number; onFps: number; offP99Ms: number; onP99Ms: number }> = [];

    for (let r = 1; r <= reps; r += 1) {
      // Alternate order across reps to cancel map/scene drift (AB, BA, AB...)
      const order: Array<'off' | 'on'> = r % 2 === 1 ? ['off', 'on'] : ['on', 'off'];
      let offM: PresentMonLiveMetrics | null = null;
      let onM: PresentMonLiveMetrics | null = null;
      for (const phase of order) {
        await opts.setRecording(phase === 'on');
        await new Promise((resolve) => setTimeout(resolve, 600));
        const res = await this.startQuickCheck({
          processName: opts.processName,
          durationSec,
          waitForCompletion: true,
        });
        if (!res.metrics || res.metrics.sampleCount < 30 || res.metrics.isMock) {
          throw Object.assign(
            new Error(
              `PresentMon collected ${res.metrics?.sampleCount ?? 0} frames for ${opts.processName} (phase=${phase}). Ensure the game is actively rendering and ZeroFrame has ETW permissions.`,
            ),
            { statusCode: 422 },
          );
        }
        if (phase === 'off') offM = res.metrics;
        else onM = res.metrics;
      }
      if (offM && onM) {
        offMetrics.push(offM);
        onMetrics.push(onM);
        pairs.push({
          rep: r,
          offFps: offM.avgFps,
          onFps: onM.avgFps,
          offP99Ms: offM.p99FrameMs,
          onP99Ms: onM.p99FrameMs,
        });
      }
    }

    const summarize = (list: PresentMonLiveMetrics[]) => {
      const n = Math.max(1, list.length);
      const meanFps = Number((list.reduce((a, m) => a + m.avgFps, 0) / n).toFixed(2));
      const meanFrameMs = Number((meanFps > 0 ? 1000 / meanFps : 0).toFixed(3));
      const p99FrameMs = Number((list.reduce((a, m) => a + m.p99FrameMs, 0) / n).toFixed(3));
      const low1PctFps = Number((p99FrameMs > 0 ? 1000 / p99FrameMs : 0).toFixed(2));
      const sampleCount = list.reduce((a, m) => a + m.sampleCount, 0);
      return { meanFps, meanFrameMs, p99FrameMs, low1PctFps, sampleCount };
    };

    const recOff = summarize(offMetrics);
    const recOn = summarize(onMetrics);
    const deltaFps = Number((recOn.meanFps - recOff.meanFps).toFixed(2));
    const deltaPct =
      recOff.meanFps > 0 ? Number(((deltaFps / recOff.meanFps) * 100).toFixed(2)) : 0;
    const pairDeltasMs = pairs.map((p) => (p.onFps > 0 ? 1000 / p.onFps : 0) - (p.offFps > 0 ? 1000 / p.offFps : 0));
    const meanDeltaMs =
      pairDeltasMs.reduce((a, b) => a + b, 0) / Math.max(1, pairDeltasMs.length);
    const variance =
      pairDeltasMs.length > 1
        ? pairDeltasMs.reduce((a, v) => a + (v - meanDeltaMs) ** 2, 0) / (pairDeltasMs.length - 1)
        : 0;
    const se = Math.sqrt(variance / Math.max(1, pairDeltasMs.length));
    const ci95DeltaMs = Number((1.96 * se).toFixed(3));

    return {
      ok: true,
      processName: opts.processName,
      reps: pairs.length,
      durationSec,
      recOff,
      recOn,
      deltaFps,
      deltaPct,
      deltaFrameMs: Number(meanDeltaMs.toFixed(3)),
      ci95DeltaMs,
      pairs,
      completedAt: new Date().toISOString(),
    };
  }

  async startQuickCheck(opts?: {
    processName?: string;
    durationSec?: number;
    waitForCompletion?: boolean;
  }): Promise<PresentMonHealthStatus> {
    const processName = (opts?.processName ?? 'Overwatch.exe').trim();
    if (!isValidProcessExeName(processName)) {
      throw Object.assign(
        new Error(
          `Invalid processName '${processName}'. Expected executable name ending in .exe.`,
        ),
        { statusCode: 400 },
      );
    }

    const durationSec = Math.max(3, Math.min(120, Math.round(Number(opts?.durationSec ?? 20))));
    const args = buildPresentMonArgs(processName, durationSec);

    if (this.state.status === 'running' && this.activePromise) {
      return opts?.waitForCompletion ? this.activePromise : this.getLiveHealth();
    }

    const binaryPath = this.binaryFinder();
    const nowIso = new Date().toISOString();

    if (!binaryPath) {
      this.state = {
        status: 'unavailable',
        available: false,
        binaryPath: null,
        overlayDisabled: true,
        processName,
        durationSec,
        startedAt: nowIso,
        completedAt: nowIso,
        message:
          'PresentMon CLI is not installed on this PC. Install Intel PresentMon (optional) to measure real ETW frametimes — no simulated numbers are fabricated.',
        metrics: null,
      };
      this.sse.broadcast('telemetry.live', this.state);
      return this.getLiveHealth();
    }

    const controller = new AbortController();
    this.abortController = controller;

    this.state = {
      status: 'running',
      available: true,
      binaryPath,
      overlayDisabled: true,
      processName,
      durationSec,
      startedAt: nowIso,
      completedAt: null,
      message: `Running ${durationSec}s headless PresentMon health check on ${processName}...`,
      metrics: null,
    };
    this.sse.broadcast('telemetry.live', this.state);

    // Incremental streaming parser: avoids reparsing and sorting the full 120s CSV every 900ms during capture.
    // Computes exact P99/P99.9/GPU-Busy percentiles once on completion!
    let lineRemainder = '';
    let headerParsed = false;
    let frameMsIdx = -1;
    let modeIdx = -1;
    let gpuBusyIdx = -1;
    const frameTimes: number[] = [];
    const gpuBusies: number[] = [];
    const modeCounts = new Map<string, number>();
    let sumFrameMs = 0;
    let independentFlipCount = 0;
    let halfRefreshBandCount = 0;
    let stallCountOver20ms = 0;
    let lastEmitMs = 0;

    const ingestLine = (rawLine: string): void => {
      const line = rawLine.trim();
      if (!line) return;
      if (!headerParsed) {
        headerParsed = true;
        const headers = line.split(',').map((h) => h.trim().toLowerCase());
        frameMsIdx = headers.findIndex(
          (h) => h === 'msbetweenpresents' || h === 'frametime' || h === 'msframetime',
        );
        modeIdx = headers.findIndex((h) => h === 'presentmode');
        gpuBusyIdx = headers.findIndex((h) => h === 'msgpubusy' || h === 'gpubusy');
        return;
      }
      if (frameMsIdx < 0) return;
      const cols = line.split(',');
      if (cols.length <= frameMsIdx) return;
      const ms = Number(cols[frameMsIdx]);
      if (!Number.isFinite(ms) || ms <= 0) return;

      frameTimes.push(ms);
      sumFrameMs += ms;
      if (ms > 20.0) stallCountOver20ms += 1;
      if (ms >= 5.85 && ms <= 6.65) halfRefreshBandCount += 1;

      if (modeIdx >= 0 && cols[modeIdx] !== undefined) {
        const mode = cols[modeIdx].trim() || 'Unknown';
        modeCounts.set(mode, (modeCounts.get(mode) ?? 0) + 1);
        if (mode.toLowerCase().includes('independent flip')) {
          independentFlipCount += 1;
        }
      }
      if (gpuBusyIdx >= 0 && cols[gpuBusyIdx] !== undefined) {
        const gb = Number(cols[gpuBusyIdx]);
        if (Number.isFinite(gb) && gb >= 0) {
          gpuBusies.push(gb);
        }
      }
    };

    const buildMetrics = (includePercentiles: boolean): PresentMonLiveMetrics => {
      const sampleCount = frameTimes.length;
      if (sampleCount === 0) {
        return {
          sampleCount: 0,
          avgFps: 0,
          low1PctFps: 0,
          low01PctFps: 0,
          p99FrameMs: 0,
          p999FrameMs: 0,
          dominantPresentMode: 'None',
          independentFlipPct: 0,
          halfRefreshLockDetected: false,
          stallCountOver20ms: 0,
          gpuBusyMs: null,
          verdict: 'NO_FRAMES',
          isMock: false,
        };
      }
      const meanMs = sumFrameMs / sampleCount;
      const avgFps = Number((1000 / meanMs).toFixed(1));
      let p99Ms = 0;
      let p999Ms = 0;
      let low1PctFps = 0;
      let low01PctFps = 0;
      let gpuBusyMs: number | null = null;

      if (includePercentiles) {
        const sortedMs = [...frameTimes].sort((a, b) => a - b);
        p99Ms = computePercentile(sortedMs, 99);
        p999Ms = computePercentile(sortedMs, 99.9);
        low1PctFps = p99Ms > 0 ? Number((1000 / p99Ms).toFixed(1)) : 0;
        low01PctFps = p999Ms > 0 ? Number((1000 / p999Ms).toFixed(1)) : 0;
        if (gpuBusies.length > 0) {
          const sortedGpu = [...gpuBusies].sort((a, b) => a - b);
          gpuBusyMs = Number(computePercentile(sortedGpu, 50).toFixed(3));
        }
      }

      let dominantPresentMode = 'Unknown';
      let topModeCount = -1;
      for (const [mode, count] of modeCounts.entries()) {
        if (count > topModeCount) {
          topModeCount = count;
          dominantPresentMode = mode;
        }
      }
      const independentFlipPct =
        modeCounts.size > 0 ? Number(((independentFlipCount / sampleCount) * 100).toFixed(1)) : 0;
      const halfRefreshLockDetected = sampleCount >= 10 && halfRefreshBandCount / sampleCount >= 0.45;

      let verdict: PresentMonLiveMetrics['verdict'] = 'HEALTHY_320HZ';
      if (halfRefreshLockDetected) {
        verdict = 'HALF_REFRESH_LOCK';
      } else if (modeCounts.size > 0 && independentFlipPct < 80) {
        verdict = 'DEGRADED_COMPOSED_FLIP';
      } else if (stallCountOver20ms >= 2) {
        verdict = 'STALL_WARNING';
      }

      return {
        sampleCount,
        avgFps,
        low1PctFps,
        low01PctFps,
        p99FrameMs: Number(p99Ms.toFixed(3)),
        p999FrameMs: Number(p999Ms.toFixed(3)),
        dominantPresentMode,
        independentFlipPct,
        halfRefreshLockDetected,
        stallCountOver20ms,
        gpuBusyMs,
        verdict,
        isMock: false,
      };
    };

    this.activePromise = (async (): Promise<PresentMonHealthStatus> => {
      try {
        await this.probeExecutor(
          binaryPath,
          args,
          (chunk) => {
            lineRemainder += chunk;
            const parts = lineRemainder.split(/\r?\n/);
            lineRemainder = parts.pop() ?? '';
            for (const part of parts) {
              ingestLine(part);
            }
            const now = Date.now();
            if (now - lastEmitMs >= 1000) {
              lastEmitMs = now;
              // Lightweight live update (no full-array percentile sort mid-capture)
              this.state = {
                ...this.state,
                metrics: buildMetrics(false),
              };
              this.sse.broadcast('telemetry.live', this.state);
            }
          },
          controller.signal,
        );

        if (lineRemainder.trim()) {
          ingestLine(lineRemainder);
        }
        const finalMetrics = buildMetrics(true);
        const doneIso = new Date().toISOString();
        this.state = {
          status: 'completed',
          available: true,
          binaryPath,
          overlayDisabled: true,
          processName,
          durationSec,
          startedAt: nowIso,
          completedAt: doneIso,
          message:
            finalMetrics.sampleCount > 0
              ? `Completed ${durationSec}s PresentMon check (${finalMetrics.sampleCount} frames, verdict: ${finalMetrics.verdict}).`
              : `Completed ${durationSec}s PresentMon check, no frames captured for ${processName} (verify game is open).`,
          metrics: finalMetrics,
        };
        this.sse.broadcast('telemetry.live', this.state);
        this.sse.broadcast('benchmarks.quick_check_completed', this.state);
        return this.getLiveHealth();
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        this.state = {
          ...this.state,
          status: 'failed',
          completedAt: new Date().toISOString(),
          message: `PresentMon probe failed: ${errMsg}`,
        };
        this.sse.broadcast('telemetry.live', this.state);
        return this.getLiveHealth();
      } finally {
        this.abortController = null;
        this.activePromise = null;
      }
    })();

    if (opts?.waitForCompletion) {
      return this.activePromise;
    }
    return this.getLiveHealth();
  }

  stopProbe(): PresentMonHealthStatus {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.state.status === 'running') {
      this.state = {
        ...this.state,
        status: 'idle',
        completedAt: new Date().toISOString(),
        message: 'PresentMon live probe stopped by user.',
      };
      this.sse.broadcast('telemetry.live', this.state);
    }
    return this.getLiveHealth();
  }

  dispose(): void {
    this.stopProbe();
  }
}
