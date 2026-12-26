// Diagnostic Watch lifecycle manager: idle → armed → recording → analyzing → ready.
//
// ZERO live tax: this service adds NO timers, polling loops, WMI queries or nvidia-smi calls while a game runs.
// - Hardware / capture config is snapshotted once at arm() time (user action, game idle).
// - Start/end are driven by existing gameWatcher SSE events (game.started / game.exited / valorant.match.*).
// - Telemetry is the existing PerfLogger JSONL (%LOCALAPPDATA%\ZeroFrame\logs\perf) + in-memory FPS Guard history,
//   read once, only after the game is idle.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CaptureStatus } from '../types.js';
import {
  analyzeDiagnosticWatch,
  summarizeDiagnosticWatchReport,
  DIAGNOSTIC_WATCH_GAMES,
  DIAGNOSTIC_WATCH_SCOPES,
  type DiagnosticWatchCapture,
  type DiagnosticWatchCompletion,
  type DiagnosticWatchDropEvent,
  type DiagnosticWatchGame,
  type DiagnosticWatchHardware,
  type DiagnosticWatchReport,
  type DiagnosticWatchReportSummary,
  type DiagnosticWatchSample,
  type DiagnosticWatchScope,
} from './diagnosticWatchAnalyzer.js';
import type { FpsGuardReport } from './fpsGuard.js';
import { cappedRows, defaultPerfDir, numOrNull, readPerfRows, type PerfRow } from './perfLog.js';
import type { PcSpecs } from './fpsAiDiagnostics.js';
import type { SseHub } from './sse.js';

export type DiagnosticWatchState = 'idle' | 'armed' | 'recording' | 'analyzing' | 'ready';

export interface DiagnosticWatchStatus {
  state: DiagnosticWatchState;
  armedForGame: DiagnosticWatchGame | null;
  scope: DiagnosticWatchScope | null;
  armedAt: string | null;
  startedAt: string | null;
  latestReportId: string | null;
  pendingIdle: boolean;
}

export interface RamProbeResult {
  channels: number | null;
  ratedSpeedActive: boolean | null;
}

export interface DiagnosticWatchDeps {
  sse: SseHub;
  stateDir: string;
  /** Directory holding PerfLogger perf-YYYY-MM-DD.jsonl files. */
  perfDir?: string;
  isGameActive: () => boolean;
  /** The game that is open right now and since when. */
  getOpenGame?: () => { game: string; since: string | null } | null;
  getCaptureStatus: () => Promise<CaptureStatus | null>;
  collectSpecs: () => Promise<PcSpecs | null>;
  /** One-shot idle RAM probe (arm time only). Default: short PowerShell query on win32; null elsewhere. */
  probeRam?: () => Promise<RamProbeResult | null>;
  getFpsGuardReport?: () => FpsGuardReport | null;
  now?: () => Date;
  /** After a restart: how long to wait before "no game is open" counts. */
  resumeCheckMs?: number;
}

export class DiagnosticWatchError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const MAX_REPORTS = 20;
const REPORTS_FILE = 'diagnostic-watch-reports.json';
/** v9.0.2: the running watch, so it survives a restart: the FPS test closes the controller in the middle of a game. */
const ACTIVE_FILE = 'diagnostic-watch-active.json';
const ACTIVE_MAX_AGE_MS = 24 * 3600_000;

interface ActiveWatch {
  watchId: string;
  game: DiagnosticWatchGame;
  scope: DiagnosticWatchScope;
  armedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  matchId: string | null;
  completion: DiagnosticWatchCompletion;
  hardware: DiagnosticWatchHardware;
  capture: DiagnosticWatchCapture;
}

function defaultRamProbe(): Promise<RamProbeResult | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const script =
    '$m=@(Get-CimInstance Win32_PhysicalMemory);if($m.Count -eq 0){"null"}else{' +
    '[ordered]@{n=$m.Count;speed=($m|Measure-Object Speed -Maximum).Maximum;cfg=($m|Measure-Object ConfiguredClockSpeed -Minimum).Minimum}|ConvertTo-Json -Compress}';
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: 10_000 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const j = JSON.parse(String(stdout).trim()) as { n?: number; speed?: number; cfg?: number } | null;
          if (!j || typeof j.n !== 'number') return resolve(null);
          const rated = typeof j.speed === 'number' && typeof j.cfg === 'number' && j.speed > 0 && j.cfg > 0 ? j.cfg >= j.speed * 0.95 : null;
          resolve({ channels: j.n, ratedSpeedActive: rated });
        } catch {
          resolve(null);
        }
      },
    );
  });
}

function pick(o: Record<string, unknown>, ...keys: string[]): unknown {
  for (const k of keys) if (k in o) return o[k];
  return undefined;
}

export class DiagnosticWatchService {
  private state: DiagnosticWatchState = 'idle';
  private game: DiagnosticWatchGame | null = null;
  private scope: DiagnosticWatchScope | null = null;
  private watchId: string | null = null;
  private armedAt: string | null = null;
  private startedAt: string | null = null;
  private endedAt: string | null = null;
  private matchId: string | null = null;
  private sawMatchEnd = false;
  private completion: DiagnosticWatchCompletion = 'complete';
  private pendingIdle = false;
  private inflight: Promise<void> | null = null;
  private hardware: DiagnosticWatchHardware | null = null;
  private capture: DiagnosticWatchCapture | null = null;
  private latestReportId: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private reportsCache: DiagnosticWatchReport[] | null = null;
  private readonly perfDir: string;
  /** Taken over from before a restart; the game may have been played while the controller was closed. */
  private resumed = false;
  private resumeTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: DiagnosticWatchDeps) {
    this.perfDir = deps.perfDir ?? defaultPerfDir();
    this.latestReportId = this.loadReports()[0]?.watchId ?? null;
    this.resume();
  }

  private activePath(): string {
    return path.join(this.deps.stateDir, ACTIVE_FILE);
  }

  private saveActive(): void {
    if (!this.hardware || !this.capture) return; // still being armed
    const active: ActiveWatch = {
      watchId: this.watchId!,
      game: this.game!,
      scope: this.scope!,
      armedAt: this.armedAt!,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      matchId: this.matchId,
      completion: this.completion,
      hardware: this.hardware,
      capture: this.capture,
    };
    try {
      fs.mkdirSync(this.deps.stateDir, { recursive: true });
      const tmp = `${this.activePath()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(active), 'utf8');
      fs.renameSync(tmp, this.activePath());
    } catch (err) {
      console.warn('[ZeroFrame][DiagnosticWatch] not saved, it will not survive a restart:', err instanceof Error ? err.message : err);
    }
  }

  private resume(): void {
    let a: ActiveWatch;
    try {
      a = JSON.parse(fs.readFileSync(this.activePath(), 'utf8')) as ActiveWatch;
    } catch {
      return;
    }
    const age = this.now().getTime() - Date.parse(a.armedAt);
    if (!a.watchId || !a.hardware || !a.capture || !DIAGNOSTIC_WATCH_GAMES.includes(a.game) || !DIAGNOSTIC_WATCH_SCOPES.includes(a.scope) || !(age < ACTIVE_MAX_AGE_MS)) {
      fs.rmSync(this.activePath(), { force: true });
      return;
    }
    Object.assign(this, a);
    this.resumed = true;
    this.state = a.endedAt ? 'analyzing' : a.startedAt ? 'recording' : 'armed';
    this.unsubscribe = this.deps.sse.subscribeInternal((event, data) => this.onEvent(event, data));
    // Once, after the open programs were looked at: is the game still running?
    this.resumeTimer = setTimeout(() => void this.settleAfterRestart(), this.deps.resumeCheckMs ?? 60_000);
    this.resumeTimer.unref();
  }

  /** The game was closed while the controller was: the FPS log says when. */
  async settleAfterRestart(): Promise<void> {
    if (!this.resumed || this.deps.isGameActive()) return; // game.exited ends it
    if (this.state === 'armed' || this.state === 'recording') {
      const rows = this.readPerfRows(Date.parse(this.startedAt ?? this.armedAt!), this.now().getTime());
      const last = rows.at(-1);
      if (this.state === 'armed' && !last) return; // not played yet
      this.beginRecording(this.startedAt ?? this.armedAt!);
      this.endWatch(new Date(last?.ms ?? this.now().getTime()).toISOString());
    }
    await this.flushIfIdle();
  }

  /** v9.0.2: the FPS test is about to close the controller. Gives the open game a report even when none was asked for. */
  async armForFpsTest(): Promise<void> {
    if (this.state === 'armed' || this.state === 'recording' || this.state === 'analyzing') return;
    const open = this.deps.getOpenGame?.();
    const game = DIAGNOSTIC_WATCH_GAMES.find((g) => g === open?.game);
    if (game) await this.arm(game, 'next_session', open!.since ?? undefined);
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  getStatus(): DiagnosticWatchStatus {
    return {
      state: this.state,
      armedForGame: this.game,
      scope: this.scope,
      armedAt: this.armedAt,
      startedAt: this.startedAt,
      latestReportId: this.latestReportId,
      pendingIdle: this.pendingIdle,
    };
  }

  // ── Lifecycle ──
  async arm(game: DiagnosticWatchGame, scope: DiagnosticWatchScope, playedSince?: string): Promise<DiagnosticWatchStatus> {
    if (!DIAGNOSTIC_WATCH_GAMES.includes(game)) throw new DiagnosticWatchError(`game must be one of: ${DIAGNOSTIC_WATCH_GAMES.join(', ')}`);
    if (!DIAGNOSTIC_WATCH_SCOPES.includes(scope)) throw new DiagnosticWatchError(`scope must be one of: ${DIAGNOSTIC_WATCH_SCOPES.join(', ')}`);
    if (this.state === 'armed' || this.state === 'recording' || this.state === 'analyzing') {
      throw new DiagnosticWatchError(`A diagnostic watch is already ${this.state}. Cancel it first.`, 409);
    }
    this.reset();
    this.state = 'armed';
    this.game = game;
    this.scope = scope;
    this.watchId = `dw-${this.now().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
    this.armedAt = this.now().toISOString();

    // One-shot config snapshot at arm time (these helpers themselves defer while a game is active).
    const gameActive = this.deps.isGameActive();
    const [specs, cap, ram] = await Promise.all([
      this.deps.collectSpecs().catch(() => null),
      this.deps.getCaptureStatus().catch(() => null),
      gameActive ? Promise.resolve(null) : (this.deps.probeRam ?? defaultRamProbe)().catch(() => null),
    ]);
    // cancel() may have been called while snapshotting
    if (this.state !== 'armed') return this.getStatus();
    this.hardware = {
      cpuModel: specs?.cpuModel ?? null,
      cpuThreads: specs?.cpuThreads ?? null,
      totalRamGb: specs?.totalRamGb ?? null,
      gpuName: specs?.gpuName ?? null,
      gpuVramGb: specs?.gpuVramGb ?? null,
      gpuDriverVersion: specs?.gpuDriverVersion ?? null,
      displayRefreshHz: specs?.displayRefreshHz ?? null,
      displayResolution: specs?.displayResolution ?? null,
      powerPlan: specs?.powerPlan ?? null,
      hagsEnabled: specs?.hagsEnabled ?? null,
      ramChannels: ram?.channels ?? null,
      ramRatedSpeedActive: ram?.ratedSpeedActive ?? null,
      osName: specs?.osName ?? null,
      windowsBuild: specs?.windowsBuild ?? null,
    };
    const method = cap?.captureMethod ?? null;
    this.capture = {
      backendType: cap?.backendType ?? null,
      mode: cap?.mode ?? null,
      captureMethod: method,
      obsProfile: cap?.obsProfile ?? null,
      recordingActive: cap ? cap.recordingActive : null,
      replayBufferActive: cap ? cap.replayBufferActive : null,
      monitorCaptureVisibleOnGameScene: method ? method === 'desktop_duplication' : null,
      competingRecorderEncoding: null,
      competingRecorderName: null,
    };

    this.unsubscribe = this.deps.sse.subscribeInternal((event, data) => this.onEvent(event, data));
    if (gameActive) {
      // Armed mid-game: we only saw part of it.
      if (!playedSince) this.completion = 'partial';
      this.beginRecording(playedSince ?? this.armedAt!);
    }
    this.saveActive();
    return this.getStatus();
  }

  /** Cancel an armed/recording/analyzing watch (no report is produced). */
  cancel(): DiagnosticWatchStatus {
    if (this.state === 'armed' || this.state === 'recording' || this.state === 'analyzing') {
      this.reset();
    }
    return this.getStatus();
  }

  /** Runs pending analysis if the game is now idle. Safe to call any time; no-op otherwise. */
  flushIfIdle(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.state !== 'analyzing') return Promise.resolve();
    if (this.deps.isGameActive()) {
      this.pendingIdle = true;
      return Promise.resolve();
    }
    this.pendingIdle = false;
    this.inflight = this.runAnalysis().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async runAnalysis(): Promise<void> {
    try {
      const report = await this.buildReport();
      if (this.state !== 'analyzing') return; // cancelled meanwhile
      this.saveReport(report);
      this.latestReportId = report.watchId;
      this.deps.sse.broadcast('diagnosticWatch.ready', { id: report.watchId, verdict: report.verdict.kind });
      this.disarm('ready');
    } catch (err) {
      console.error('[ZeroFrame][DiagnosticWatch] analysis failed:', err instanceof Error ? err.message : err);
      this.disarm('idle');
    }
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
  }

  // ── Event handling (event-driven; no timers) ──
  private onEvent(event: string, data: unknown): void {
    if (this.state === 'idle' || this.state === 'ready') return;
    const d = (data ?? {}) as Record<string, unknown>;
    const ts = typeof d.timestamp === 'string' ? d.timestamp : this.now().toISOString();
    if (event === 'game.started') {
      if (this.state === 'armed' && d.game === this.game) this.beginRecording(ts);
    } else if (event === 'valorant.match.started') {
      if (this.game !== 'valorant') return;
      if (this.state === 'armed') this.beginRecording(ts);
      if (this.state === 'recording' && this.scope === 'next_match') {
        this.startedAt = ts; // measure from the real match start, not the lobby
        this.matchId = typeof d.matchId === 'string' ? d.matchId : this.matchId;
        this.saveActive();
      }
    } else if (event === 'valorant.match.ended') {
      if (this.game === 'valorant' && this.state === 'recording' && this.scope === 'next_match') {
        this.sawMatchEnd = true;
        if (typeof d.matchId === 'string') this.matchId = d.matchId;
        this.endWatch(ts);
      }
    } else if (event === 'game.exited') {
      if (this.state === 'recording' && d.game === this.game) {
        if (this.scope === 'next_match' && this.game === 'valorant' && !this.sawMatchEnd && this.matchId !== null) {
          this.completion = 'interrupted';
        }
        this.endWatch(ts);
      } else if (this.state === 'armed' && d.game === this.game) {
        // Game exited before any start was observed — nothing to analyze.
        return;
      }
      void this.flushIfIdle();
    }
  }

  private beginRecording(ts: string): void {
    this.state = 'recording';
    this.startedAt = this.resumed ? (this.startedAt ?? this.armedAt!) : ts;
    this.saveActive();
  }

  private endWatch(ts: string): void {
    if (this.state !== 'recording') return;
    this.endedAt = ts; // interval frozen here
    this.state = 'analyzing';
    this.saveActive();
    this.pendingIdle = this.deps.isGameActive();
    if (!this.pendingIdle) void this.flushIfIdle();
  }

  private disarm(finalState: 'idle' | 'ready'): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    this.resumed = false;
    if (this.watchId) fs.rmSync(this.activePath(), { force: true });
    this.state = finalState;
    this.game = null;
    this.scope = null;
    this.armedAt = null;
    this.startedAt = null;
    this.endedAt = null;
    this.pendingIdle = false;
    this.watchId = null;
    this.hardware = null;
    this.capture = null;
    this.matchId = null;
    this.sawMatchEnd = false;
    this.completion = 'complete';
  }

  private reset(): void {
    this.disarm('idle');
  }

  // ── Analysis (idle only) ──
  private async buildReport(): Promise<DiagnosticWatchReport> {
    const startedAt = this.startedAt;
    const endedAt = this.endedAt;
    const startMs = startedAt ? Date.parse(startedAt) : NaN;
    const endMs = endedAt ? Date.parse(endedAt) : NaN;
    const guard = this.safeGuardReport();
    const { samples, drops } = this.readPerfWindow(startMs, endMs, guard);

    let sessionId: string | null = null;
    try {
      sessionId = (await this.deps.getCaptureStatus())?.activeSessionId ?? null;
    } catch {
      sessionId = null;
    }

    const latest = guard?.latest ?? null;
    const capture: DiagnosticWatchCapture = { ...this.capture! };
    if (latest) {
      capture.competingRecorderEncoding = (latest.discordClipsEncPct ?? 0) > 0;
      capture.competingRecorderName = capture.competingRecorderEncoding ? 'discord_clips.exe' : null;
    }

    return analyzeDiagnosticWatch({
      watchId: this.watchId!,
      armedForGame: this.game!,
      scope: this.scope!,
      sessionId,
      matchId: this.matchId,
      armedAt: this.armedAt!,
      startedAt,
      endedAt,
      completion: !startedAt || !endedAt ? 'partial' : this.completion,
      hardware: this.hardware!,
      capture,
      samples,
      drops,
      obsRenderLagPctFallback: latest ? latest.obsRenderLagPct : null,
      obsEncodeLagPct: latest ? latest.obsEncodeLagPct : null,
      gpuTempMaxC: latest ? numOrNull(latest.gpuTempC) : null,
    });
  }

  private safeGuardReport(): FpsGuardReport | null {
    try {
      return this.deps.getFpsGuardReport?.() ?? null;
    } catch {
      return null;
    }
  }

  private readPerfWindow(
    startMs: number,
    endMs: number,
    guard: FpsGuardReport | null,
  ): { samples: DiagnosticWatchSample[]; drops: DiagnosticWatchDropEvent[] } {
    const samples: DiagnosticWatchSample[] = [];
    const drops: DiagnosticWatchDropEvent[] = [];
    const rows = this.readPerfRows(startMs, endMs);
    const guardHistory = (guard?.history ?? [])
      .map((h) => ({ t: Date.parse(h.timestamp), gpu: numOrNull(h.totalGpuPct) }))
      .filter((h) => Number.isFinite(h.t));
    const window: number[] = [];
    const capped = cappedRows(rows);
    for (const row of rows) {
      const { ms, o } = row;
      const tSec = Math.round(((ms - startMs) / 1000) * 10) / 10;
      const fps = o.src === 'obs' ? null : numOrNull(o.fps); // the 60 FPS of OBS are not the FPS of the game
      const fg = typeof o.fg === 'boolean' ? o.fg : null;
      let gpu = numOrNull(pick(o, 'gpu', 'gpuPct'));
      if (gpu === null && guardHistory.length) {
        const near = guardHistory.reduce((best, h) => (Math.abs(h.t - ms) < Math.abs(best.t - ms) ? h : best));
        if (Math.abs(near.t - ms) <= 10_000) gpu = near.gpu;
      }
      samples.push({
        tSec,
        fps,
        fg,
        gpuPct: gpu,
        cpuPct: numOrNull(o.cpu),
        busiestCorePct: numOrNull(pick(o, 'core', 'busiestCore', 'corePct')),
        recOn: typeof o.rec === 'boolean' ? o.rec : null,
        renderLagPct: o.test === true ? null : numOrNull(o.lagPct),
        fpsTest: o.test === true,
      });
      if (o.drop === true && fps !== null && !capped.has(row)) {
        const sorted = [...window].sort((a, b) => a - b);
        const baseline = sorted.length ? sorted[Math.floor(sorted.length / 2)]! : null;
        const top = Array.isArray(o.top) ? (o.top as Array<Record<string, unknown>>) : [];
        drops.push({
          tSec,
          fps,
          baselineFps: baseline,
          dropPct: baseline ? Math.round(((baseline - fps) / baseline) * 1000) / 10 : null,
          culprits: top
            .map((c) => ({
              name: String(pick(c, 'Name', 'name') ?? ''),
              cpuPct: numOrNull(pick(c, 'CpuPct', 'cpuPct')) as number,
              baselineCpuPct: numOrNull(pick(c, 'BaselineCpuPct', 'baselineCpuPct')),
            }))
            .filter((c) => c.name && c.cpuPct !== null),
        });
      } else if (fps !== null && fg !== false && !capped.has(row)) {
        window.push(fps);
        if (window.length > 25) window.shift();
      }
    }
    return { samples, drops };
  }

  /** The FPS log of the watched game between two moments. */
  private readPerfRows(startMs: number, endMs: number): PerfRow[] {
    return readPerfRows(this.perfDir, { startMs, endMs, game: this.game });
  }

  // ── Persistence ──
  private reportsPath(): string {
    return path.join(this.deps.stateDir, REPORTS_FILE);
  }

  private loadReports(): DiagnosticWatchReport[] {
    if (this.reportsCache) return this.reportsCache;
    let list: DiagnosticWatchReport[] = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.reportsPath(), 'utf8')) as { reports?: DiagnosticWatchReport[] };
      if (Array.isArray(parsed.reports)) list = parsed.reports;
    } catch {
      list = [];
    }
    this.reportsCache = list;
    return list;
  }

  private saveReport(report: DiagnosticWatchReport): void {
    const next = [report, ...this.loadReports().filter((r) => r.watchId !== report.watchId)].slice(0, MAX_REPORTS);
    this.reportsCache = next;
    fs.mkdirSync(this.deps.stateDir, { recursive: true });
    const tmp = `${this.reportsPath()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, reports: next }, null, 2), 'utf8');
    fs.renameSync(tmp, this.reportsPath());
  }

  listReports(): DiagnosticWatchReportSummary[] {
    return this.loadReports().map(summarizeDiagnosticWatchReport);
  }

  getReport(id: string): DiagnosticWatchReport | null {
    return this.loadReports().find((r) => r.watchId === id) ?? null;
  }
}
