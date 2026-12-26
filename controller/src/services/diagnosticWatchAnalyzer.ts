// Diagnostic Watch ("Monitor Next Match / Session") — pure, deterministic verdict engine + exporters.
// No I/O, no clocks, no randomness: identical input => identical report (ruleVersion 1.0.0).
// Every observational field is nullable: a missing sensor is `null`, never a fake `0`.
import { Buffer } from 'node:buffer';

export const DIAGNOSTIC_WATCH_RULE_VERSION = '1.0.0';

export type DiagnosticWatchGame = 'overwatch2' | 'the_finals' | 'valorant';
export type DiagnosticWatchScope = 'next_match' | 'next_session';
export type DiagnosticWatchCompletion = 'complete' | 'interrupted' | 'partial';

export const DIAGNOSTIC_WATCH_GAMES: readonly DiagnosticWatchGame[] = ['overwatch2', 'the_finals', 'valorant'];
export const DIAGNOSTIC_WATCH_SCOPES: readonly DiagnosticWatchScope[] = ['next_match', 'next_session'];

// ── Thresholds (ruleVersion 1.0.0) ──────────────────────────────────────────────
export const RULES = {
  obsLagCulpritPct: 1,
  bgSpikeCpuDeltaPct: 5,
  bgSpikeWindowSec: 2,
  bgSpikeMinDrops: 3,
  bgSpikeMinOverlap: 0.5,
  thermalGpuTempC: 88,
  fpsLockMin: 59,
  fpsLockMax: 61,
  fpsLockShare: 0.8,
  fpsLockMinSamples: 30,
  highHzDisplay: 100,
  ceilingMinGameplaySec: 120,
  ceilingMinCoverage: 0.8,
  gpuCeilingGpuPct: 95,
  gpuCeilingShare: 0.8,
  gpuCeilingMaxRecPenaltyPct: 4,
  cpuCeilingGpuBelowPct: 90,
  cpuCeilingCorePct: 90,
  cpuCeilingShare: 0.7,
  mixedShare: 0.5,
  sensorPresentShare: 0.8,
} as const;

// ── Input / report types ────────────────────────────────────────────────────────
export interface DiagnosticWatchSample {
  /** Seconds since the watch started. */
  tSec: number;
  fps: number | null;
  /** Game process had foreground focus (null = unknown). */
  fg: boolean | null;
  gpuPct: number | null;
  cpuPct: number | null;
  busiestCorePct: number | null;
  recOn: boolean | null;
  renderLagPct: number | null;
  /** v9.0.2: measured by the FPS test: no recording, no replay buffer, controller and OBS closed. */
  fpsTest?: boolean;
}

export type DiagnosticWatchPartId = 'recording' | 'not_recording' | 'fps_test';

/** v9.0.2: the same game measured with and without recording. */
export interface DiagnosticWatchPart {
  id: DiagnosticWatchPartId;
  label: string;
  seconds: number;
  /** Median. */
  usualFps: number;
  /** 99 % of the seconds are above this. */
  lowFps: number;
  drops: number;
}

export interface DiagnosticWatchDropCulprit {
  name: string;
  cpuPct: number;
  /** Sample time of this process reading (defaults to the drop time). */
  sampleTSec?: number;
  baselineCpuPct?: number | null;
}

export interface DiagnosticWatchDropEvent {
  tSec: number;
  fps: number | null;
  baselineFps: number | null;
  dropPct: number | null;
  culprits: DiagnosticWatchDropCulprit[];
}

export interface DiagnosticWatchHardware {
  cpuModel: string | null;
  cpuThreads: number | null;
  totalRamGb: number | null;
  gpuName: string | null;
  gpuVramGb: number | null;
  gpuDriverVersion: string | null;
  displayRefreshHz: number | null;
  displayResolution: string | null;
  powerPlan: string | null;
  hagsEnabled: boolean | null;
  /** Verified populated DIMM / channel count (null = not verified). */
  ramChannels: number | null;
  /** Verified: RAM running at its rated (XMP/EXPO) speed (null = not verified). */
  ramRatedSpeedActive: boolean | null;
  osName: string | null;
  windowsBuild: string | null;
}

export interface DiagnosticWatchCapture {
  backendType: string | null;
  mode: string | null;
  captureMethod: string | null;
  obsProfile: string | null;
  recordingActive: boolean | null;
  replayBufferActive: boolean | null;
  /** A display/monitor capture source is visible on the active game scene (null = unknown). */
  monitorCaptureVisibleOnGameScene: boolean | null;
  /** Another recorder (e.g. Discord Clips) is actively encoding (null = unknown). */
  competingRecorderEncoding: boolean | null;
  competingRecorderName: string | null;
}

export interface DiagnosticWatchInput {
  watchId: string;
  armedForGame: DiagnosticWatchGame;
  scope: DiagnosticWatchScope;
  sessionId: string | null;
  matchId: string | null;
  armedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  completion: DiagnosticWatchCompletion;
  hardware: DiagnosticWatchHardware;
  capture: DiagnosticWatchCapture;
  samples: DiagnosticWatchSample[];
  drops: DiagnosticWatchDropEvent[];
  /** Fallback when perf samples carry no OBS render lag (e.g. FPS Guard latest). */
  obsRenderLagPctFallback?: number | null;
  obsEncodeLagPct: number | null;
  gpuTempMaxC: number | null;
  /** Explicit throttle flag from a sensor; if null it is derived from gpuTempMaxC. */
  thermalThrottling?: boolean | null;
}

export type DiagnosticWatchFindingCategory = 'culprit' | 'ceiling' | 'info';

export interface DiagnosticWatchFinding {
  id: string;
  category: DiagnosticWatchFindingCategory;
  severity: 'high' | 'medium' | 'info';
  title: string;
  detail: string;
  action: string | null;
}

export interface DiagnosticWatchPerformance {
  sampleCount: number;
  validGameplaySec: number;
  avgFps: number | null;
  low1PctFps: number | null;
  gpuAvgPct: number | null;
  cpuAvgPct: number | null;
  gpuGe95Share: number | null;
  gpuGe90Share: number | null;
  gpuLt90AndCoreGe90Share: number | null;
  gpuGe90AndCoreGe90Share: number | null;
  busiestCoreGe90Share: number | null;
  fpsLock5961Share: number | null;
  obsRenderLagPct: number | null;
  obsEncodeLagPct: number | null;
  recordingFpsPenaltyPct: number | null;
  gpuTempMaxC: number | null;
  thermalThrottling: boolean | null;
}

export interface DiagnosticWatchBackgroundProcess {
  name: string;
  dropsPresent: number;
  dropsSpiking: number;
  maxCpuPct: number;
  baselineCpuPct: number | null;
  baselineSource: 'reported' | 'min_observed' | null;
}

export interface DiagnosticWatchCoverageSensor {
  id: string;
  share: number;
  present: boolean;
}

export interface DiagnosticWatchVerdict {
  kind: 'culprits' | 'ceiling' | 'clean_capture' | 'unknown';
  ceiling: 'gpu' | 'cpu' | 'mixed' | null;
  headline: string;
  culpritIds: string[];
  reasons: string[];
  missingEvidence: string[];
}

export interface DiagnosticWatchReport {
  schemaVersion: 1;
  ruleVersion: typeof DIAGNOSTIC_WATCH_RULE_VERSION;
  watchId: string;
  armedForGame: DiagnosticWatchGame;
  scope: DiagnosticWatchScope;
  sessionId: string | null;
  matchId: string | null;
  armedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  durationSec: number | null;
  completion: DiagnosticWatchCompletion;
  hardware: DiagnosticWatchHardware;
  capture: DiagnosticWatchCapture;
  performance: DiagnosticWatchPerformance;
  spikes: { dropCount: number; events: DiagnosticWatchDropEvent[] };
  /** Missing in reports made before v9.0.2. */
  parts?: DiagnosticWatchPart[];
  comparison?: string | null;
  backgroundProcesses: DiagnosticWatchBackgroundProcess[];
  coverage: { sensors: DiagnosticWatchCoverageSensor[]; overall: number; sufficient: boolean };
  findings: DiagnosticWatchFinding[];
  verdict: DiagnosticWatchVerdict;
}

export interface DiagnosticWatchReportSummary {
  id: string;
  armedForGame: DiagnosticWatchGame;
  scope: DiagnosticWatchScope;
  startedAt: string | null;
  endedAt: string | null;
  durationSec: number | null;
  completion: DiagnosticWatchCompletion;
  verdictKind: DiagnosticWatchVerdict['kind'];
  ceiling: DiagnosticWatchVerdict['ceiling'];
  headline: string;
}

export function summarizeDiagnosticWatchReport(r: DiagnosticWatchReport): DiagnosticWatchReportSummary {
  return {
    id: r.watchId,
    armedForGame: r.armedForGame,
    scope: r.scope,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    durationSec: r.durationSec,
    completion: r.completion,
    verdictKind: r.verdict.kind,
    ceiling: r.verdict.ceiling,
    headline: r.verdict.headline,
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────────
const r1 = (n: number): number => Math.round(n * 10) / 10;
const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function share<T>(items: T[], pred: (t: T) => boolean): number | null {
  return items.length ? items.filter(pred).length / items.length : null;
}

function low1Pct(fps: number[]): number | null {
  if (fps.length === 0) return null;
  const sorted = [...fps].sort((a, b) => a - b);
  const n = Math.max(1, Math.ceil(sorted.length * 0.01));
  return mean(sorted.slice(0, n));
}

function validGameplaySeconds(valid: DiagnosticWatchSample[]): number {
  if (valid.length === 0) return 0;
  const sorted = [...valid].sort((a, b) => a.tSec - b.tSec);
  const gaps: number[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) gaps.push(Math.max(0, sorted[i + 1]!.tSec - sorted[i]!.tSec));
  const typical = gaps.length ? [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)]! : 1;
  let total = 0;
  for (let i = 0; i < sorted.length; i++) {
    total += i + 1 < sorted.length ? Math.min(gaps[i]!, 5) : Math.min(typical || 1, 5);
  }
  return r1(total);
}

const PART_LABELS: Record<DiagnosticWatchPartId, string> = {
  recording: 'With recording',
  not_recording: 'Not recording, OBS open',
  fps_test: 'FPS test: no recording, OBS closed',
};
const COMPARE_MIN_SEC = 180;
/** The same PC differs by about this much from map to map, so a smaller difference says nothing. */
const COMPARE_CLEAR_PCT = 10;

export function partOfSample(s: DiagnosticWatchSample): DiagnosticWatchPartId | null {
  if (s.fpsTest) return 'fps_test';
  return s.recOn === null ? null : s.recOn ? 'recording' : 'not_recording';
}

export function compareRecording(
  samples: DiagnosticWatchSample[],
  drops: DiagnosticWatchDropEvent[],
): { parts: DiagnosticWatchPart[]; comparison: string | null } {
  const fps: Record<DiagnosticWatchPartId, number[]> = { recording: [], not_recording: [], fps_test: [] };
  const partAt = new Map<number, DiagnosticWatchPartId>();
  for (const s of samples) {
    const part = partOfSample(s);
    if (!part || !isNum(s.fps) || s.fps < 1 || s.fg === false) continue;
    fps[part].push(s.fps);
    partAt.set(s.tSec, part);
  }
  const parts = (['recording', 'fps_test', 'not_recording'] as const)
    .filter((id) => fps[id].length > 0)
    .map((id): DiagnosticWatchPart => {
      const sorted = fps[id].sort((a, b) => a - b);
      return {
        id,
        label: PART_LABELS[id],
        seconds: sorted.length,
        usualFps: r1(sorted[Math.floor(sorted.length / 2)]!),
        lowFps: r1(sorted[Math.floor(sorted.length / 100)]!),
        drops: drops.filter((d) => partAt.get(d.tSec) === id).length,
      };
    });
  const rec = parts.find((p) => p.id === 'recording');
  const test = parts.find((p) => p.id === 'fps_test');
  if (!rec || !test) return { parts, comparison: null };
  if (rec.seconds < COMPARE_MIN_SEC || test.seconds < COMPARE_MIN_SEC) {
    return { parts, comparison: 'Too short to compare. Play at least one match with recording and one with the FPS test.' };
  }
  const slower = (of: 'usualFps' | 'lowFps') => Math.round(((test[of] - rec[of]) / test[of]) * 100);
  const [usual, low] = [slower('usualFps'), slower('lowFps')];
  const comparison =
    usual >= COMPARE_CLEAR_PCT || low >= COMPARE_CLEAR_PCT
      ? `With recording the FPS were lower: ${Math.max(0, usual)} % usually, ${Math.max(0, low)} % in the slowest moments. Repeat it once, because maps differ too.`
      : 'No clear difference between recording and not recording. Maps differ by about as much.';
  return { parts, comparison };
}

// ── Analyzer ────────────────────────────────────────────────────────────────────
export function analyzeDiagnosticWatch(input: DiagnosticWatchInput): DiagnosticWatchReport {
  const samples = input.samples.filter((s) => isNum(s.tSec));
  // Valid gameplay = game in focus (or unknown focus) with a real FPS reading.
  const valid = samples.filter((s) => isNum(s.fps) && s.fps >= 1 && s.fg !== false);
  const validGameplaySec = validGameplaySeconds(valid);

  const fpsVals = valid.map((s) => s.fps as number);
  const gpuS = valid.filter((s) => isNum(s.gpuPct));
  const cpuS = valid.filter((s) => isNum(s.cpuPct));
  const coreS = valid.filter((s) => isNum(s.busiestCorePct));
  const both = valid.filter((s) => isNum(s.gpuPct) && isNum(s.busiestCorePct));
  const lagS = valid.filter((s) => isNum(s.renderLagPct));
  const recS = valid.filter((s) => typeof s.recOn === 'boolean');

  // Recording FPS penalty: only measurable when both rec-on and rec-off valid samples exist.
  let recordingFpsPenaltyPct: number | null = null;
  if (recS.length > 0) {
    const on = recS.filter((s) => s.recOn === true).map((s) => s.fps as number);
    const tested = valid.filter((s) => s.fpsTest).map((s) => s.fps as number);
    const off = tested.length >= COMPARE_MIN_SEC ? tested : recS.filter((s) => s.recOn === false).map((s) => s.fps as number);
    if (on.length === 0) recordingFpsPenaltyPct = 0; // never recording => no recording tax possible
    else if (off.length > 0) {
      const offAvg = mean(off)!;
      recordingFpsPenaltyPct = offAvg > 0 ? Math.max(0, r1(((offAvg - mean(on)!) / offAvg) * 100)) : null;
    }
  }

  const lagMean = mean(lagS.map((s) => s.renderLagPct as number));
  const obsRenderLagPct = lagMean !== null ? r3(lagMean) : isNum(input.obsRenderLagPctFallback) ? input.obsRenderLagPctFallback : null;
  const obsEncodeLagPct = isNum(input.obsEncodeLagPct) ? input.obsEncodeLagPct : null;

  const gpuTempMaxC = isNum(input.gpuTempMaxC) ? input.gpuTempMaxC : null;
  const thermalThrottling =
    typeof input.thermalThrottling === 'boolean'
      ? input.thermalThrottling
      : gpuTempMaxC !== null
        ? gpuTempMaxC >= RULES.thermalGpuTempC
        : null;

  const fpsLockSamples = fpsVals.length;
  const fpsLock5961Share = fpsLockSamples ? share(fpsVals, (f) => f >= RULES.fpsLockMin && f <= RULES.fpsLockMax) : null;

  const nz = (v: number | null): number | null => (v === null ? null : r3(v));
  const performance: DiagnosticWatchPerformance = {
    sampleCount: samples.length,
    validGameplaySec,
    avgFps: fpsVals.length ? r1(mean(fpsVals)!) : null,
    low1PctFps: fpsVals.length ? r1(low1Pct(fpsVals)!) : null,
    gpuAvgPct: gpuS.length ? r1(mean(gpuS.map((s) => s.gpuPct as number))!) : null,
    cpuAvgPct: cpuS.length ? r1(mean(cpuS.map((s) => s.cpuPct as number))!) : null,
    gpuGe95Share: nz(share(gpuS, (s) => (s.gpuPct as number) >= RULES.gpuCeilingGpuPct)),
    gpuGe90Share: nz(share(gpuS, (s) => (s.gpuPct as number) >= RULES.cpuCeilingGpuBelowPct)),
    gpuLt90AndCoreGe90Share: nz(
      share(both, (s) => (s.gpuPct as number) < RULES.cpuCeilingGpuBelowPct && (s.busiestCorePct as number) >= RULES.cpuCeilingCorePct),
    ),
    gpuGe90AndCoreGe90Share: nz(
      share(both, (s) => (s.gpuPct as number) >= RULES.cpuCeilingGpuBelowPct && (s.busiestCorePct as number) >= RULES.cpuCeilingCorePct),
    ),
    busiestCoreGe90Share: nz(share(coreS, (s) => (s.busiestCorePct as number) >= RULES.cpuCeilingCorePct)),
    fpsLock5961Share: nz(fpsLock5961Share),
    obsRenderLagPct,
    obsEncodeLagPct,
    recordingFpsPenaltyPct,
    gpuTempMaxC,
    thermalThrottling,
  };

  // ── Background process spikes (±2s of >=3 drops, overlapping >=50% of drops) ──
  const drops = [...input.drops].sort((a, b) => a.tSec - b.tSec);
  const procMap = new Map<string, { present: number; cpus: number[]; reportedBaseline: number | null; entries: Array<{ dropIdx: number; cpu: number; base: number | null }> }>();
  drops.forEach((d, idx) => {
    const seen = new Set<string>();
    for (const c of d.culprits) {
      const key = c.name.toLowerCase();
      if (!key || !isNum(c.cpuPct)) continue;
      if (isNum(c.sampleTSec) && Math.abs(c.sampleTSec - d.tSec) > RULES.bgSpikeWindowSec) continue;
      let e = procMap.get(key);
      if (!e) procMap.set(key, (e = { present: 0, cpus: [], reportedBaseline: null, entries: [] }));
      if (!seen.has(key)) {
        e.present += 1;
        seen.add(key);
      }
      e.cpus.push(c.cpuPct);
      if (isNum(c.baselineCpuPct)) e.reportedBaseline = e.reportedBaseline === null ? c.baselineCpuPct : Math.min(e.reportedBaseline, c.baselineCpuPct);
      e.entries.push({ dropIdx: idx, cpu: c.cpuPct, base: isNum(c.baselineCpuPct) ? c.baselineCpuPct : null });
    }
  });
  const backgroundProcesses: DiagnosticWatchBackgroundProcess[] = [];
  for (const [name, e] of procMap) {
    let baseline: number | null = null;
    let source: DiagnosticWatchBackgroundProcess['baselineSource'] = null;
    if (e.reportedBaseline !== null) {
      baseline = e.reportedBaseline;
      source = 'reported';
    } else if (e.present >= RULES.bgSpikeMinDrops) {
      baseline = Math.min(...e.cpus);
      source = 'min_observed';
    }
    const spikingDrops = new Set<number>();
    if (baseline !== null) {
      for (const en of e.entries) {
        const base = en.base ?? baseline;
        if (en.cpu - base >= RULES.bgSpikeCpuDeltaPct) spikingDrops.add(en.dropIdx);
      }
    }
    backgroundProcesses.push({
      name,
      dropsPresent: e.present,
      dropsSpiking: spikingDrops.size,
      maxCpuPct: r1(Math.max(...e.cpus)),
      baselineCpuPct: baseline === null ? null : r1(baseline),
      baselineSource: source,
    });
  }
  backgroundProcesses.sort((a, b) => b.dropsSpiking - a.dropsSpiking || b.maxCpuPct - a.maxCpuPct || a.name.localeCompare(b.name));

  // ── Coverage of required sensors ──
  const cov = (id: string, count: number): DiagnosticWatchCoverageSensor => {
    const s = valid.length ? count / valid.length : 0;
    return { id, share: r3(s), present: s >= RULES.sensorPresentShare };
  };
  const sensors: DiagnosticWatchCoverageSensor[] = [
    cov('fps', fpsVals.length),
    cov('gpu_utilization', gpuS.length),
    cov('cpu_total', cpuS.length),
    cov('cpu_busiest_core', coreS.length),
    cov('obs_render_lag', lagS.length),
    cov('recording_state', recS.length),
  ];
  const overall = sensors.length ? r3(sensors.reduce((a, s) => a + s.share, 0) / sensors.length) : 0;
  const coverage = { sensors, overall, sufficient: overall >= RULES.ceilingMinCoverage };

  // ── Culprits ──
  const findings: DiagnosticWatchFinding[] = [];
  const culprit = (id: string, severity: 'high' | 'medium', title: string, detail: string, action: string) =>
    findings.push({ id, category: 'culprit', severity, title, detail, action });

  if (input.capture.monitorCaptureVisibleOnGameScene === true) {
    culprit(
      'display_capture_on_game_scene',
      'high',
      'Monitor/Display Capture is visible on the active game scene',
      `Capture method '${input.capture.captureMethod ?? 'unknown'}' pulls the whole desktop through the compositor instead of hooking the game.`,
      'Use Game Capture (or WGC window capture) for the game scene and remove/hide the Display Capture source.',
    );
  }
  if (obsRenderLagPct !== null && obsRenderLagPct > RULES.obsLagCulpritPct) {
    culprit(
      'obs_render_lag',
      'high',
      `OBS render lag ${obsRenderLagPct}% (> ${RULES.obsLagCulpritPct}%)`,
      'OBS is skipping frames in its render thread — the GPU is overloaded by capture/compositing.',
      'Lower canvas/output scale, disable preview, or move encoding to NVENC with a lighter preset.',
    );
  }
  if (obsEncodeLagPct !== null && obsEncodeLagPct > RULES.obsLagCulpritPct) {
    culprit(
      'obs_encode_lag',
      'high',
      `OBS encode lag ${obsEncodeLagPct}% (> ${RULES.obsLagCulpritPct}%)`,
      'The encoder cannot keep up with the output stream.',
      'Use a faster NVENC preset / lower bitrate, or stop a second concurrent output.',
    );
  }
  if (input.capture.competingRecorderEncoding === true) {
    culprit(
      'competing_recorder',
      'high',
      `Competing recorder is actively encoding${input.capture.competingRecorderName ? ` (${input.capture.competingRecorderName})` : ''}`,
      'Two recorders share the GPU encoder and capture path while you play.',
      'Disable the other recorder (e.g. Discord Clips) while ZeroFrame records.',
    );
  }
  const bgCulprits = backgroundProcesses.filter(
    (p) => drops.length >= RULES.bgSpikeMinDrops && p.baselineCpuPct !== null && p.dropsSpiking / drops.length >= RULES.bgSpikeMinOverlap,
  );
  for (const p of bgCulprits) {
    culprit(
      `bg_cpu_spike:${p.name}`,
      'medium',
      `Background process ${p.name} spikes CPU during FPS drops`,
      `${p.name} rose >= ${RULES.bgSpikeCpuDeltaPct}% above its baseline (${p.baselineCpuPct}%) within ±${RULES.bgSpikeWindowSec}s of ${p.dropsSpiking}/${drops.length} FPS drops.`,
      `Close or schedule ${p.name} away from play sessions and re-measure.`,
    );
  }
  const hw = input.hardware;
  if (hw.ramChannels === 1 || hw.ramRatedSpeedActive === false) {
    const why = [
      hw.ramChannels === 1 ? 'verified single-channel RAM' : null,
      hw.ramRatedSpeedActive === false ? 'RAM not running at its rated (XMP/EXPO) speed' : null,
    ].filter(Boolean);
    culprit('ram_config', 'high', `RAM configuration limits CPU performance: ${why.join(' and ')}`, 'Memory bandwidth directly caps 1% lows in CPU-bound competitive games.', 'Populate a second matching DIMM (dual-channel) and enable XMP/EXPO in BIOS.');
  }
  if (thermalThrottling === true) {
    culprit(
      'thermal_throttling',
      'high',
      'Thermal throttling detected',
      gpuTempMaxC !== null ? `GPU peaked at ${gpuTempMaxC}°C (>= ${RULES.thermalGpuTempC}°C).` : 'A sensor reported throttling.',
      'Improve case airflow / fan curve and re-test; hardware limits are not meaningful while throttling.',
    );
  }
  if (
    isNum(hw.displayRefreshHz) &&
    hw.displayRefreshHz >= RULES.highHzDisplay &&
    fpsLockSamples >= RULES.fpsLockMinSamples &&
    fpsLock5961Share !== null &&
    fpsLock5961Share >= RULES.fpsLockShare
  ) {
    culprit(
      'fps_locked_60',
      'medium',
      `FPS pinned to 59–61 on a ${hw.displayRefreshHz} Hz display`,
      `${r1(fpsLock5961Share * 100)}% of gameplay samples sit at 59–61 FPS — a cap (V-Sync/limiter/foreground throttle), not a hardware ceiling.`,
      'Disable V-Sync / frame limiter / background-FPS cap and confirm refresh rate in the game and Windows.',
    );
  }

  const culpritIds = findings.filter((f) => f.category === 'culprit').map((f) => f.id);

  // ── Verdict ──
  const missingEvidence: string[] = [];
  let verdict: DiagnosticWatchVerdict;

  if (culpritIds.length > 0) {
    verdict = {
      kind: 'culprits',
      ceiling: null,
      headline: `Eliminate ${culpritIds.length} config culprit${culpritIds.length === 1 ? '' : 's'} before judging hardware.`,
      culpritIds,
      reasons: findings.filter((f) => f.category === 'culprit').map((f) => f.title),
      missingEvidence: [],
    };
  } else {
    if (validGameplaySec < RULES.ceilingMinGameplaySec) {
      missingEvidence.push(`valid_gameplay: ${validGameplaySec}s of ${RULES.ceilingMinGameplaySec}s required`);
    }
    for (const s of sensors) {
      if (!s.present) missingEvidence.push(`sensor:${s.id} (${r1(s.share * 100)}% coverage)`);
    }
    if (coverage.overall < RULES.ceilingMinCoverage) {
      missingEvidence.push(`coverage: ${r1(coverage.overall * 100)}% of ${r1(RULES.ceilingMinCoverage * 100)}% required`);
    }
    if (obsRenderLagPct === null) missingEvidence.push('obs_render_lag_unavailable');
    if (recordingFpsPenaltyPct === null) missingEvidence.push('recording_fps_penalty_unmeasurable (need rec-on and rec-off samples)');

    const reasons: string[] = [];
    let ceiling: DiagnosticWatchVerdict['ceiling'] = null;
    if (missingEvidence.length === 0 && obsRenderLagPct! < RULES.obsLagCulpritPct) {
      const p = performance;
      const gpuCeil =
        (p.gpuGe95Share ?? 0) >= RULES.gpuCeilingShare && (p.recordingFpsPenaltyPct ?? 99) < RULES.gpuCeilingMaxRecPenaltyPct;
      const cpuCeil = (p.gpuLt90AndCoreGe90Share ?? 0) >= RULES.cpuCeilingShare;
      const mixedCeil = (p.gpuGe90AndCoreGe90Share ?? 0) >= RULES.mixedShare;
      if (gpuCeil) {
        ceiling = 'gpu';
        reasons.push(`GPU >= ${RULES.gpuCeilingGpuPct}% for ${r1((p.gpuGe95Share ?? 0) * 100)}% of gameplay; recording penalty ${p.recordingFpsPenaltyPct}%.`);
      } else if (cpuCeil) {
        ceiling = 'cpu';
        reasons.push(`GPU < ${RULES.cpuCeilingGpuBelowPct}% while busiest core >= ${RULES.cpuCeilingCorePct}% for ${r1((p.gpuLt90AndCoreGe90Share ?? 0) * 100)}% of gameplay.`);
      } else if (mixedCeil) {
        ceiling = 'mixed';
        reasons.push(`GPU and busiest core both >= 90% for ${r1((p.gpuGe90AndCoreGe90Share ?? 0) * 100)}% of gameplay.`);
      } else {
        missingEvidence.push('no_ceiling_pattern: neither GPU-bound, CPU-bound nor mixed criteria were met');
      }
    }
    if (ceiling) {
      findings.push({
        id: `ceiling_${ceiling}`,
        category: 'ceiling',
        severity: 'info',
        title: `${ceiling.toUpperCase()} hardware ceiling`,
        detail: reasons.join(' '),
        action: ceiling === 'gpu' ? 'Lower resolution/render scale or upgrade the GPU.' : ceiling === 'cpu' ? 'Upgrade CPU/memory or reduce CPU-heavy settings.' : 'Both GPU and CPU are saturated; tune settings or upgrade both.',
      });
      verdict = {
        kind: 'ceiling',
        ceiling,
        headline: `Hardware ceiling: ${ceiling.toUpperCase()}-bound (no config culprits found).`,
        culpritIds: [],
        reasons,
        missingEvidence: [],
      };
    } else {
      const sensorMap = new Map(sensors.map((s) => [s.id, s]));
      const cleanSensorsPresent = (['fps', 'cpu_total', 'obs_render_lag', 'recording_state'] as const).every(
        (id) => sensorMap.get(id)?.present === true,
      );
      if (validGameplaySec >= RULES.ceilingMinGameplaySec && cleanSensorsPresent) {
        const cleanReasons = [
          'No fixable software, background-process, thermal, RAM, FPS-cap, or OBS culprits were detected.',
          `Core capture telemetry met coverage thresholds over ${validGameplaySec}s of valid gameplay.`,
        ];
        if (missingEvidence.length > 0) {
          cleanReasons.push('Hardware-ceiling classification remains unverified (see missingEvidence for unmeasured sensors or criteria).');
        }
        verdict = {
          kind: 'clean_capture',
          ceiling: null,
          headline: 'Clean capture — no software or OBS culprits detected.',
          culpritIds: [],
          reasons: cleanReasons,
          missingEvidence,
        };
      } else {
        verdict = {
          kind: 'unknown',
          ceiling: null,
          headline: 'Insufficient evidence for a verdict.',
          culpritIds: [],
          reasons: ['No config culprit was proven and hardware-ceiling prerequisites are not satisfied.'],
          missingEvidence,
        };
      }
    }
  }

  const startMs = input.startedAt ? Date.parse(input.startedAt) : NaN;
  const endMs = input.endedAt ? Date.parse(input.endedAt) : NaN;

  return {
    schemaVersion: 1,
    ruleVersion: DIAGNOSTIC_WATCH_RULE_VERSION,
    watchId: input.watchId,
    armedForGame: input.armedForGame,
    scope: input.scope,
    sessionId: input.sessionId,
    matchId: input.matchId,
    armedAt: input.armedAt,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    durationSec: Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? r1((endMs - startMs) / 1000) : null,
    completion: input.completion,
    hardware: input.hardware,
    capture: input.capture,
    performance,
    spikes: { dropCount: drops.length, events: drops },
    ...compareRecording(samples, drops),
    backgroundProcesses,
    coverage,
    findings,
    verdict,
  };
}

// ── Redaction ───────────────────────────────────────────────────────────────────
/** Strips Windows profile paths, user names in paths, emails and URL tokens. */
export function redactDiagnosticText(text: string): string {
  return text
    .replace(/([A-Za-z]:)?[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/"'\s]+/gi, '<REDACTED_PATH>')
    .replace(/\\\\(?:Users)\\\\[^\\"]+/gi, '<REDACTED_PATH>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<REDACTED_EMAIL>')
    .replace(/(token|password|secret|key)=([^&\s"']+)/gi, '$1=<REDACTED>');
}

export function redactDiagnosticWatchReport(report: DiagnosticWatchReport): DiagnosticWatchReport {
  return JSON.parse(redactDiagnosticText(JSON.stringify(report))) as DiagnosticWatchReport;
}

// ── Exporters ───────────────────────────────────────────────────────────────────
const pct = (v: number | null): string => (v === null ? 'unavailable' : `${v}%`);
const num = (v: number | null, unit = ''): string => (v === null ? 'unavailable' : `${v}${unit}`);

export function formatVerdictMarkdown(report: DiagnosticWatchReport): string {
  const r = redactDiagnosticWatchReport(report);
  const p = r.performance;
  const lines: string[] = [
    `# ZeroFrame Diagnostic Watch — ${r.armedForGame} (${r.scope.replace('_', ' ')})`,
    '',
    `**Verdict:** ${r.verdict.headline}`,
    `**Kind:** ${r.verdict.kind}${r.verdict.ceiling ? ` (${r.verdict.ceiling})` : ''} · **Rules:** v${r.ruleVersion} · **Completion:** ${r.completion}`,
    `**Window:** ${r.startedAt ?? 'n/a'} → ${r.endedAt ?? 'n/a'} (${num(r.durationSec, 's')})`,
    '',
  ];
  if (r.verdict.reasons.length) lines.push('## Why', ...r.verdict.reasons.map((x) => `- ${x}`), '');
  if (r.verdict.missingEvidence.length) lines.push('## Missing evidence', ...r.verdict.missingEvidence.map((x) => `- ${x}`), '');
  if (r.findings.length) {
    lines.push('## Findings');
    for (const f of r.findings) lines.push(`- **[${f.severity}] ${f.title}** — ${f.detail}${f.action ? ` _Fix: ${f.action}_` : ''}`);
    lines.push('');
  }
  if (r.parts?.length) {
    lines.push('## With and without recording', ...(r.comparison ? [r.comparison] : []));
    for (const x of r.parts) lines.push(`- ${x.label}: usually ${x.usualFps} FPS, 1% low ${x.lowFps}, ${x.drops} drops in ${x.seconds}s`);
    lines.push('');
  }
  lines.push(
    '## Measurements',
    `- Valid gameplay: ${p.validGameplaySec}s (${p.sampleCount} samples)`,
    `- FPS avg / 1% low: ${num(p.avgFps)} / ${num(p.low1PctFps)}`,
    `- GPU avg: ${pct(p.gpuAvgPct)} · CPU avg: ${pct(p.cpuAvgPct)}`,
    `- OBS render lag: ${pct(p.obsRenderLagPct)} · encode lag: ${pct(p.obsEncodeLagPct)}`,
    `- Recording FPS penalty: ${pct(p.recordingFpsPenaltyPct)}`,
    `- FPS drops: ${r.spikes.dropCount}`,
    `- Sensor coverage: ${r1(r.coverage.overall * 100)}%`,
    '',
  );
  return lines.join('\n');
}

export function formatAiPromptMarkdown(report: DiagnosticWatchReport): string {
  const r = redactDiagnosticWatchReport(report);
  return [
    'You are an expert PC performance tuner. Below is a deterministic ZeroFrame Diagnostic Watch report captured over one real match/session.',
    'Use ONLY this data. Anything marked "unavailable"/null was NOT measured — do not assume it; ask me for it instead.',
    'Explain the verdict, rank the next safest actions, and tell me what to re-measure to confirm.',
    '',
    formatVerdictMarkdown(r),
    '## Raw report (JSON)',
    '```json',
    JSON.stringify(r, null, 2),
    '```',
    '',
  ].join('\n');
}

// ── Minimal store-mode ZIP (no dependencies) ───────────────────────────────────
let crcTable: Uint32Array | null = null;
function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function buildStoreZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); // 1980-01-01 (deterministic)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, e.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(e.data.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + e.data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

export function buildDiagnosticWatchZipBuffer(report: DiagnosticWatchReport): Buffer {
  const r = redactDiagnosticWatchReport(report);
  const readme = [
    'ZeroFrame Diagnostic Watch export',
    `Rule version: ${r.ruleVersion}`,
    'Windows profile paths, emails and tokens are redacted. No video/audio is included.',
    '',
  ].join('\r\n');
  const files: Array<{ name: string; data: Buffer }> = [
    { name: 'README.txt', data: Buffer.from(readme, 'utf8') },
    { name: 'report.json', data: Buffer.from(JSON.stringify(r, null, 2), 'utf8') },
    { name: 'verdict.md', data: Buffer.from(formatVerdictMarkdown(r), 'utf8') },
    { name: 'ai-prompt.md', data: Buffer.from(formatAiPromptMarkdown(r), 'utf8') },
  ];
  return buildStoreZip(files);
}
