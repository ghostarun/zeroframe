import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CaptureStatus, ObsTelemetryStats } from '../types.js';
import { diffSettings, mergeEdits, readJsonSettings, undoEdits, writeUndoList, type SettingEdit, type SettingsFileUndo } from './settingsUndo.js';
import type { SseHub } from './sse.js';

const execFileAsync = promisify(execFile);

export type FpsCulpritSeverity = 'high' | 'medium' | 'info';

export interface FpsCulprit {
  id: string;
  severity: FpsCulpritSeverity;
  title: string;
  detail: string;
  action: string;
}

export interface FpsGuardSample {
  timestamp: string;
  gameSmPct: number | null;
  obsSmPct: number | null;
  obsEncPct: number | null;
  discordClipsEncPct: number | null;
  totalGpuPct: number | null;
  gpuTempC: number | null;
  gpuPowerW: number | null;
  obsRenderLagPct: number;
  obsEncodeLagPct: number;
}

export interface FpsGuardReport {
  enabled: boolean;
  monitoring: boolean;
  deferredDuringGame?: boolean;
  grade: 'A+' | 'B' | 'C' | 'D' | 'N/A';
  gradeLabel: string;
  latest: FpsGuardSample | null;
  history: Array<{
    timestamp: string;
    obsSmPct: number;
    totalGpuPct: number;
    gameSmPct: number;
  }>;
  averages: {
    sampleCount: number;
    avgGameSmPct: number;
    avgObsSmPct: number;
    maxObsSmPct: number;
    avgObsEncPct: number;
  };
  culprits: FpsCulprit[];
  obsPreviewEnabled: boolean | null;
  zeroFrameUiProcesses: number;
  updatedAt: string | null;
}

export function parseNvidiaPmonOutput(raw: string): {
  gameSmPct: number | null;
  obsSmPct: number | null;
  obsEncPct: number | null;
  discordClipsSmPct: number | null;
  discordClipsEncPct: number | null;
  gpuProcesses: Set<string>;
} {
  let gameSmPct: number | null = null;
  let obsSmPct: number | null = null;
  let obsEncPct: number | null = null;
  let discordClipsSmPct: number | null = null;
  let discordClipsEncPct: number | null = null;
  const gpuProcesses = new Set<string>();

  const parseCounter = (token: string): number | null => {
    if (!token || token === '-' || token === 'N/A') return null;
    const n = Number(token);
    return Number.isFinite(n) ? n : null;
  };
  const maxOpt = (cur: number | null, next: number | null): number | null => {
    if (next === null) return cur;
    return cur === null ? next : Math.max(cur, next);
  };

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 10) continue;

    const smVal = parseCounter(cols[3]);
    const encVal = parseCounter(cols[5]);
    const cmd = cols[9].toLowerCase();
    gpuProcesses.add(cmd);

    if (
      cmd.startsWith('overwatch') ||
      cmd.startsWith('valorant') ||
      cmd.startsWith('discovery') ||
      cmd.startsWith('marvel')
    ) {
      gameSmPct = maxOpt(gameSmPct, smVal);
    } else if (cmd.startsWith('obs64')) {
      obsSmPct = maxOpt(obsSmPct, smVal);
      obsEncPct = maxOpt(obsEncPct, encVal);
    } else if (cmd.startsWith('discord_clips')) {
      discordClipsSmPct = maxOpt(discordClipsSmPct, smVal);
      discordClipsEncPct = maxOpt(discordClipsEncPct, encVal);
    }
  }

  return { gameSmPct, obsSmPct, obsEncPct, discordClipsSmPct, discordClipsEncPct, gpuProcesses };
}

export function evaluateFpsGuard(params: {
  sample: FpsGuardSample;
  gpuProcesses: Set<string>;
  captureStatus: CaptureStatus | null;
  obsStats: ObsTelemetryStats | null;
  obsPreviewEnabled: boolean | null;
  zeroFrameUiProcesses: number;
  gameActive: boolean;
}): { grade: 'A+' | 'B' | 'C' | 'D' | 'N/A'; gradeLabel: string; culprits: FpsCulprit[] } {
  const culprits: FpsCulprit[] = [];
  const { sample, gpuProcesses, captureStatus, obsStats, obsPreviewEnabled, zeroFrameUiProcesses, gameActive } = params;

  const hasDiscordClips = [...gpuProcesses].some((p) => p.startsWith('discord_clips'));
  if (hasDiscordClips || (sample.discordClipsEncPct ?? 0) > 0) {
    culprits.push({
      id: 'discord_clips',
      severity: 'high',
      title: 'Discord Clips is actively capturing GPU',
      detail: `discord_clips.exe is running (NVENC ${sample.discordClipsEncPct ?? 0}%) and competes directly with Overwatch 2.`,
      action: 'Discord → Settings → Clips → disable Enable Clipping.',
    });
  }

  if (captureStatus?.recordingActive && captureStatus?.replayBufferActive) {
    culprits.push({
      id: 'obs_dual_output',
      severity: 'high',
      title: 'OBS running Replay Buffer + Recording simultaneously',
      detail: 'Dual outputs double muxing overhead and hold extra RAM.',
      action: 'Click Apply Zero-FPS Optimizations to keep only one output active.',
    });
  }

  if (sample.obsSmPct !== null && sample.obsSmPct >= 5) {
    culprits.push({
      id: 'obs_high_3d',
      severity: sample.obsSmPct >= 9 ? 'high' : 'medium',
      title: `OBS using ${sample.obsSmPct}% GPU 3D shaders`,
      detail:
        obsPreviewEnabled === true
          ? 'OBS Live Preview is enabled, rendering a 60fps desktop preview canvas alongside your game.'
          : 'OBS compositor or encoder look-ahead is touching 3D shader cores.',
      action: 'Disable OBS Preview (right-click OBS canvas → uncheck Enable Preview) & use NVENC P1 / bf=0.',
    });
  } else if (obsPreviewEnabled === true && captureStatus?.connected) {
    culprits.push({
      id: 'obs_preview_on',
      severity: 'medium',
      title: 'OBS Live Preview is enabled',
      detail: 'Preview rendering consumes extra GPU 3D time even while minimized/idle.',
      action: 'Right-click OBS canvas → uncheck Enable Preview, or click Apply Zero-FPS Optimizations.',
    });
  }

  if (obsStats?.lagWarning) {
    culprits.push({
      id: 'obs_lag',
      severity: 'high',
      title: 'OBS skipped frames detected',
      detail: `Render lag ${(obsStats?.renderLagPct ?? 0).toFixed(2)}% · Encode lag ${(obsStats?.encodeLagPct ?? 0).toFixed(2)}%.`,
      action: 'Verify NVENC P1 / bf=0 / Preview OFF and disable in-game HDR when recording SDR.',
    });
  }

  if (gameActive && zeroFrameUiProcesses > 0) {
    culprits.push({
      id: 'zeroframe_ui_open',
      severity: 'medium',
      title: `ZeroFrame window open during game (${zeroFrameUiProcesses} WebView2 procs)`,
      detail: 'Closing the ZeroFrame window to tray drops UI GPU/RAM usage to 0 MB.',
      action: 'Click X on the ZeroFrame window before queueing.',
    });
  }

  if ([...gpuProcesses].some((p) => p.startsWith('wallpaper64') || p.startsWith('wallpaper32'))) {
    culprits.push({
      id: 'wallpaper_engine',
      severity: 'info',
      title: 'Wallpaper Engine holding GPU context',
      detail: 'wallpaper64.exe is attached to the GPU.',
      action: 'In Wallpaper Engine settings, set "Other app fullscreen" → Stop (free memory).',
    });
  }

  if ([...gpuProcesses].some((p) => p.includes('gamebar'))) {
    culprits.push({
      id: 'xbox_gamebar',
      severity: 'info',
      title: 'Xbox Game Bar widget active on GPU',
      detail: 'An open Game Bar overlay can cost some FPS in games.',
      action: 'Windows Settings → Gaming → Captures → turn OFF background recording.',
    });
  }

  const highCount = culprits.filter((c) => c.severity === 'high').length;
  const medCount = culprits.filter((c) => c.severity === 'medium').length;

  if (highCount > 0) {
    return { grade: 'D', gradeLabel: 'FPS Drain Detected', culprits };
  }
  if (medCount >= 2) {
    return { grade: 'C', gradeLabel: 'Moderate Overhead', culprits };
  }
  if (medCount === 1) {
    return { grade: 'B', gradeLabel: 'Minor Overhead', culprits };
  }
  // Honest measurement gate: never claim "A+ Minimal FPS Cost" from an idle desktop sample!
  if (!gameActive) {
    return {
      grade: 'N/A',
      gradeLabel: 'Not Measured (Idle — no active game)',
      culprits,
    };
  }
  const hasRealInGameSignal =
    (sample.gameSmPct !== null && sample.gameSmPct > 0) ||
    (obsStats !== null && (obsStats.renderTotalFrames > 0 || obsStats.outputTotalFrames > 0));
  if (!hasRealInGameSignal) {
    return {
      grade: 'N/A',
      gradeLabel: 'Not Measured (awaiting in-game frames)',
      culprits,
    };
  }
  return { grade: 'A+', gradeLabel: 'Measured Low Overhead', culprits };
}

/** One OBS file the optimizer would change, and what that means in words. */
export interface ObsFileChange {
  path: string;
  before: string;
  after: string;
  summary: string;
}

const ENCODER_TARGET: Array<[key: string, value: unknown, label: string]> = [
  ['rate_control', 'VBR', 'rate control'],
  ['bitrate', 6500, 'bitrate in kbps'],
  ['max_bitrate', 9000, 'highest bitrate in kbps'],
  ['cqp', undefined, 'fixed quality'],
  ['preset', 'p1', 'preset'],
  ['preset2', 'p1', 'second preset'],
  ['bf', 0, 'B-frames'],
  ['lookahead', false, 'look-ahead'],
  ['psycho_aq', false, 'psycho visual tuning'],
  ['adaptive_quantization', false, 'adaptive quality'],
  ['multipass', 'disabled', 'multipass'],
];

function showValue(value: unknown): string {
  if (value === undefined || value === null) return 'not set';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  return String(value);
}

function withPreviewOff(ini: string): string {
  if (/^PreviewEnabled=/im.test(ini)) return ini.replace(/^PreviewEnabled=.*/gim, 'PreviewEnabled=false');
  if (/^\[BasicWindow\]/im.test(ini)) return ini.replace(/^\[BasicWindow\]/im, '[BasicWindow]\nPreviewEnabled=false');
  return `${ini.replace(/\s*$/, '')}\n\n[BasicWindow]\nPreviewEnabled=false\n`;
}

/** Works out what "optimize" would change in the OBS files. Writes nothing. */
export function planObsFpsChanges(obsDir: string, gpuVendor: string): ObsFileChange[] {
  const profileDir = path.join(obsDir, 'basic', 'profiles', 'ZeroFrame-Competitive');
  const changes: ObsFileChange[] = [];

  for (const file of [path.join(obsDir, 'user.ini'), path.join(profileDir, 'basic.ini')]) {
    if (!fs.existsSync(file)) continue;
    const before = fs.readFileSync(file, 'utf8');
    const after = withPreviewOff(before);

    if (after === before) continue;
    const old = /^PreviewEnabled=(.*)/im.exec(before)?.[1]?.trim();
    changes.push({
      path: file,
      before,
      after,
      summary: `OBS preview window: ${old === 'true' ? 'on' : (old ?? 'not set')} -> off (${path.basename(file)})`,
    });
  }

  // These values are for NVIDIA cards only.
  const encoderFile = path.join(profileDir, 'recordEncoder.json');
  if (gpuVendor === 'nvidia' && fs.existsSync(encoderFile)) {
    const before = fs.readFileSync(encoderFile, 'utf8');
    const encoder = JSON.parse(before) as Record<string, unknown>;
    const parts: string[] = [];
    for (const [key, value, label] of ENCODER_TARGET) {
      if (encoder[key] === value) continue;
      parts.push(`${label} ${showValue(encoder[key])} -> ${showValue(value)}`);
      if (value === undefined) delete encoder[key];
      else encoder[key] = value;
    }
    if (parts.length > 0) {
      changes.push({
        path: encoderFile,
        before,
        after: JSON.stringify(encoder, null, 2),
        summary: `Recording settings: ${parts.join(', ')} (${path.basename(encoderFile)})`,
      });
    }
  }
  return changes;
}

interface ObsFilesBackup {
  createdAt: string;
  /** Up to 9.0.0 the whole old file was kept, as `content`. */
  files: Array<SettingsFileUndo & { content?: string }>;
}

function obsFilesBackupPath(): string {
  return path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'fps-guard-backup.json');
}

const PREVIEW_KEY = 'PreviewEnabled';

/** What "optimize" had changed, worked out from the old file: it always sets the same values. */
function editsFromOldFile(file: string, content: string): SettingEdit[] {
  if (file.toLowerCase().endsWith('.json')) {
    const old = readJsonSettings(content) ?? {};
    return ENCODER_TARGET.filter(([key, value]) => old[key] !== value).map(([key, value]) => ({ key, before: old[key], after: value }));
  }
  return diffSettings(file, content, withPreviewOff(content));
}

function readObsFilesBackup(): ObsFilesBackup | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(obsFilesBackupPath(), 'utf8')) as ObsFilesBackup;
    if (!Array.isArray(parsed.files) || parsed.files.length === 0) return null;
    return {
      createdAt: parsed.createdAt,
      files: parsed.files.map((f) => ({ path: f.path, edits: f.edits ?? editsFromOldFile(f.path, f.content ?? '') })),
    };
  } catch {
    return null;
  }
}

export function hasObsFilesBackup(): boolean {
  return readObsFilesBackup() !== null;
}

/** Saves the old values first; without them nothing is changed. */
export function applyObsFileChanges(changes: ObsFileChange[]): void {
  if (changes.length === 0) return;
  const saved = readObsFilesBackup()?.files ?? [];
  const backup: ObsFilesBackup = {
    createdAt: new Date().toISOString(),
    files: [
      ...saved.filter((f) => !changes.some((c) => c.path === f.path)),
      ...changes.map((c) => ({
        path: c.path,
        edits: mergeEdits(saved.find((f) => f.path === c.path)?.edits ?? [], diffSettings(c.path, c.before, c.after)),
      })),
    ],
  };
  writeUndoList(obsFilesBackupPath(), backup);
  for (const change of changes) fs.writeFileSync(change.path, change.after, 'utf8');
}

export interface ObsFilesUndo {
  /** Names of the files that were looked through. */
  restored: string[];
  /** Values the player (or OBS) changed since, in words. They stay. */
  changedSince: string[];
}

/** Puts the changed values back, and only those. Null when there is nothing to undo. */
export function undoObsFileChanges(): ObsFilesUndo | null {
  const backup = readObsFilesBackup();
  if (!backup) return null;
  const result: ObsFilesUndo = { restored: [], changedSince: [] };
  for (const file of backup.files) {
    if (!fs.existsSync(file.path)) continue; // the OBS profile was removed since
    const text = fs.readFileSync(file.path, 'utf8');
    const undone = undoEdits(file.path, text, file.edits);
    if (undone.text !== text) fs.writeFileSync(file.path, undone.text, 'utf8');
    result.restored.push(path.basename(file.path));
    for (const edit of undone.changedSince) {
      const label = edit.key.toLowerCase() === PREVIEW_KEY.toLowerCase() ? 'preview window' : (ENCODER_TARGET.find(([key]) => key === edit.key)?.[2] ?? edit.key);
      const now = edit.now === 'true' ? 'on' : edit.now === 'false' ? 'off' : showValue(edit.now);
      const text = `${label} (now ${now})`;
      if (!result.changedSince.includes(text)) result.changedSince.push(text);
    }
  }
  fs.rmSync(obsFilesBackupPath(), { force: true });
  return result;
}
export interface FpsGuardOptions {
  sse: SseHub;
  pollIntervalMs?: number;
  isGameActive: () => boolean;
  getCaptureStatus: () => Promise<CaptureStatus | null>;
  getObsStats: () => Promise<ObsTelemetryStats | null>;
}

export class FpsGuardService {
  private readonly opts: FpsGuardOptions;
  private readonly pollIntervalMs: number;
  private readonly history: FpsGuardSample[] = [];
  private readonly maxSamples = 60;

  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private enabled = true;
  private disposed = false;
  private report: FpsGuardReport = {
    enabled: true,
    monitoring: false,
    deferredDuringGame: false,
    grade: 'N/A',
    gradeLabel: 'Insufficient data',
    latest: null,
    history: [],
    averages: { sampleCount: 0, avgGameSmPct: 0, avgObsSmPct: 0, maxObsSmPct: 0, avgObsEncPct: 0 },
    culprits: [],
    obsPreviewEnabled: null,
    zeroFrameUiProcesses: 0,
    updatedAt: null,
  };

  constructor(opts: FpsGuardOptions) {
    this.opts = opts;
    this.pollIntervalMs = Math.max(4000, opts.pollIntervalMs ?? 6000);
  }

  public getReport(): FpsGuardReport {
    return this.report;
  }

  public start(): void {
    // Hard Max-FPS guardrail: NEVER run periodic nvidia-smi / PowerShell CIM polling during gameplay.
    // Subprocess-based NVML initialization stalls the display driver for several milliseconds per poll.
    return;
  }

  public dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private readObsPreviewSetting(): boolean | null {
    try {
      const appData = process.env.APPDATA || '';
      for (const rel of [
        path.join('obs-studio', 'user.ini'),
        path.join('obs-studio', 'global.ini'),
      ]) {
        const p = path.join(appData, rel);
        if (fs.existsSync(p)) {
          const text = fs.readFileSync(p, 'utf8');
          const m = /^PreviewEnabled=(true|false)/im.exec(text);
          if (m) return m[1].toLowerCase() === 'true';
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  public async sampleOnce(): Promise<FpsGuardReport> {
    if (this.disposed || this.inFlight) return this.report;
    // Strict idle-only guard: never spawn nvidia-smi or PowerShell CIM while a game is running!
    if (this.opts.isGameActive()) {
      const [captureStatus, obsStats] = await Promise.all([
        this.opts.getCaptureStatus().catch(() => null),
        this.opts.getObsStats().catch(() => null),
      ]);
      const obsPreviewEnabled = this.readObsPreviewSetting();
      const emptySample: FpsGuardSample = {
        timestamp: new Date().toISOString(),
        gameSmPct: null,
        obsSmPct: null,
        obsEncPct: null,
        discordClipsEncPct: null,
        totalGpuPct: null,
        gpuTempC: null,
        gpuPowerW: null,
        obsRenderLagPct: obsStats?.renderLagPct ?? 0,
        obsEncodeLagPct: obsStats?.encodeLagPct ?? 0,
      };
      const evalRes = evaluateFpsGuard({
        sample: emptySample,
        gpuProcesses: new Set<string>(),
        captureStatus,
        obsStats,
        obsPreviewEnabled,
        zeroFrameUiProcesses: 0,
        gameActive: true,
      });
      this.report = {
        ...this.report,
        deferredDuringGame: true,
        grade: evalRes.culprits.length > 0 ? evalRes.grade : this.history.length > 0 ? this.report.grade : 'N/A',
        gradeLabel:
          evalRes.culprits.length > 0
            ? evalRes.gradeLabel
            : this.history.length > 0
              ? this.report.gradeLabel
              : 'Deferred during gameplay (zero subprocesses)',
        culprits: evalRes.culprits,
        obsPreviewEnabled,
        updatedAt: emptySample.timestamp,
      };
      return this.report;
    }

    this.inFlight = true;
    try {
      const [pmonRes, gpuRes, captureStatus, obsStats] = await Promise.all([
        execFileAsync('nvidia-smi', ['pmon', '-c', '1'], { windowsHide: true, timeout: 3000 }).catch(
          () => ({ stdout: '' }),
        ),
        execFileAsync(
          'nvidia-smi',
          ['--query-gpu=utilization.gpu,temperature.gpu,power.draw', '--format=csv,noheader,nounits'],
          { windowsHide: true, timeout: 3000 },
        ).catch(() => ({ stdout: '' })),
        this.opts.getCaptureStatus().catch(() => null),
        this.opts.getObsStats().catch(() => null),
      ]);

      const parsed = parseNvidiaPmonOutput(String(pmonRes.stdout ?? ''));
      const rawGpuText = String(gpuRes.stdout ?? '').trim();
      const gpuParts = rawGpuText
        ? rawGpuText.split(',').map((s) => {
            const trimmed = s.trim();
            if (!trimmed || trimmed === '-' || trimmed === '[N/A]') return null;
            const n = Number(trimmed);
            return Number.isFinite(n) ? n : null;
          })
        : [null, null, null];

      const sample: FpsGuardSample = {
        timestamp: new Date().toISOString(),
        gameSmPct: parsed.gameSmPct,
        obsSmPct: parsed.obsSmPct,
        obsEncPct: parsed.obsEncPct,
        discordClipsEncPct: parsed.discordClipsEncPct,
        totalGpuPct: gpuParts[0] ?? null,
        gpuTempC: gpuParts[1] ?? null,
        gpuPowerW: gpuParts[2] ?? null,
        obsRenderLagPct: obsStats?.renderLagPct ?? 0,
        obsEncodeLagPct: obsStats?.encodeLagPct ?? 0,
      };

      this.history.push(sample);
      if (this.history.length > this.maxSamples) {
        this.history.shift();
      }

      const avg = (fn: (s: FpsGuardSample) => number | null) => {
        const vals = this.history.map(fn).filter((v): v is number => v !== null);
        if (vals.length === 0) return 0;
        return Number((vals.reduce((acc, v) => acc + v, 0) / vals.length).toFixed(1));
      };
      const obsSmVals = this.history
        .map((s) => s.obsSmPct)
        .filter((v): v is number => v !== null);
      const maxObsSmPct = obsSmVals.length > 0 ? Math.max(...obsSmVals) : 0;

      const obsPreviewEnabled = this.readObsPreviewSetting();
      let zeroFrameUiProcesses = 0;
      try {
        const { stdout } = await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            "@(Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Where-Object { $_.CommandLine -match 'ZeroFrame' }).Count",
          ],
          { windowsHide: true, timeout: 3000 },
        );
        zeroFrameUiProcesses = Number.parseInt(String(stdout).trim(), 10) || 0;
      } catch {
        zeroFrameUiProcesses = 0;
      }

      const evalRes = evaluateFpsGuard({
        sample,
        gpuProcesses: parsed.gpuProcesses,
        captureStatus,
        obsStats,
        obsPreviewEnabled,
        zeroFrameUiProcesses,
        gameActive: this.opts.isGameActive(),
      });

      this.report = {
        enabled: this.enabled,
        monitoring: this.timer !== null,
        deferredDuringGame: false,
        grade: evalRes.grade,
        gradeLabel: evalRes.gradeLabel,
        latest: sample,
        history: this.history.map((s) => ({
          timestamp: s.timestamp,
          obsSmPct: s.obsSmPct ?? 0,
          totalGpuPct: s.totalGpuPct ?? 0,
          gameSmPct: s.gameSmPct ?? 0,
        })),
        averages: {
          sampleCount: this.history.length,
          avgGameSmPct: avg((s) => s.gameSmPct),
          avgObsSmPct: avg((s) => s.obsSmPct),
          maxObsSmPct,
          avgObsEncPct: avg((s) => s.obsEncPct),
        },
        culprits: evalRes.culprits,
        obsPreviewEnabled,
        zeroFrameUiProcesses,
        updatedAt: sample.timestamp,
      };

      this.opts.sse.broadcast('fps_guard.updated', this.report);
      this.opts.sse.broadcast('fps.guard', this.report);
      return this.report;
    } finally {
      this.inFlight = false;
    }
  }
}
