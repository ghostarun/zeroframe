import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CaptureStatus, ObsTelemetryStats } from '../types.js';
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
  gameSmPct: number;
  obsSmPct: number;
  obsEncPct: number;
  discordClipsEncPct: number;
  totalGpuPct: number;
  gpuTempC: number;
  gpuPowerW: number;
  obsRenderLagPct: number;
  obsEncodeLagPct: number;
}

export interface FpsGuardReport {
  enabled: boolean;
  monitoring: boolean;
  grade: 'A+' | 'B' | 'C' | 'D';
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
  gameSmPct: number;
  obsSmPct: number;
  obsEncPct: number;
  discordClipsSmPct: number;
  discordClipsEncPct: number;
  gpuProcesses: Set<string>;
} {
  let gameSmPct = 0;
  let obsSmPct = 0;
  let obsEncPct = 0;
  let discordClipsSmPct = 0;
  let discordClipsEncPct = 0;
  const gpuProcesses = new Set<string>();

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 10) continue;

    const sm = Number(cols[3]);
    const enc = Number(cols[5]);
    const cmd = cols[9].toLowerCase();
    gpuProcesses.add(cmd);

    const smVal = Number.isFinite(sm) ? sm : 0;
    const encVal = Number.isFinite(enc) ? enc : 0;

    if (cmd.startsWith('overwatch') || cmd.startsWith('valorant') || cmd.startsWith('marvel')) {
      gameSmPct = Math.max(gameSmPct, smVal);
    } else if (cmd.startsWith('obs64')) {
      obsSmPct = Math.max(obsSmPct, smVal);
      obsEncPct = Math.max(obsEncPct, encVal);
    } else if (cmd.startsWith('discord_clips')) {
      discordClipsSmPct = Math.max(discordClipsSmPct, smVal);
      discordClipsEncPct = Math.max(discordClipsEncPct, encVal);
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
}): { grade: 'A+' | 'B' | 'C' | 'D'; gradeLabel: string; culprits: FpsCulprit[] } {
  const culprits: FpsCulprit[] = [];
  const { sample, gpuProcesses, captureStatus, obsStats, obsPreviewEnabled, zeroFrameUiProcesses, gameActive } = params;

  const hasDiscordClips = [...gpuProcesses].some((p) => p.startsWith('discord_clips'));
  if (hasDiscordClips || sample.discordClipsEncPct > 0) {
    culprits.push({
      id: 'discord_clips',
      severity: 'high',
      title: 'Discord Clips is actively capturing GPU',
      detail: `discord_clips.exe is running (NVENC ${sample.discordClipsEncPct}%) and competes directly with Overwatch 2.`,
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

  if (sample.obsSmPct >= 5) {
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

  if ((obsStats?.renderLagPct ?? 0) >= 0.1 || (obsStats?.encodeLagPct ?? 0) >= 0.1) {
    culprits.push({
      id: 'obs_lag',
      severity: 'high',
      title: 'OBS skipped frames detected',
      detail: `Render lag ${(obsStats?.renderLagPct ?? 0).toFixed(2)}% · Encode lag ${(obsStats?.encodeLagPct ?? 0).toFixed(2)}%.`,
      action: 'Run OBS as Administrator or drop recording to 1080p60 NVENC P1.',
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
      detail: 'Game Bar overlays can force DWM composition on 320 Hz monitors.',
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
  return { grade: 'A+', gradeLabel: 'Minimal FPS Cost', culprits };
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
    grade: 'A+',
    gradeLabel: 'Minimal FPS Cost',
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
    if (this.disposed || this.timer) return;
    this.report = { ...this.report, monitoring: true };
    this.timer = setInterval(() => {
      if (this.opts.isGameActive()) {
        void this.sampleOnce();
      }
    }, this.pollIntervalMs);
    this.timer.unref?.();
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
      const gpuParts = String(gpuRes.stdout ?? '')
        .trim()
        .split(',')
        .map((s) => Number(s.trim()));

      const sample: FpsGuardSample = {
        timestamp: new Date().toISOString(),
        gameSmPct: parsed.gameSmPct,
        obsSmPct: parsed.obsSmPct,
        obsEncPct: parsed.obsEncPct,
        discordClipsEncPct: parsed.discordClipsEncPct,
        totalGpuPct: Number.isFinite(gpuParts[0]) ? gpuParts[0] : 0,
        gpuTempC: Number.isFinite(gpuParts[1]) ? gpuParts[1] : 0,
        gpuPowerW: Number.isFinite(gpuParts[2]) ? gpuParts[2] : 0,
        obsRenderLagPct: obsStats?.renderLagPct ?? 0,
        obsEncodeLagPct: obsStats?.encodeLagPct ?? 0,
      };

      this.history.push(sample);
      if (this.history.length > this.maxSamples) {
        this.history.shift();
      }

      const avg = (fn: (s: FpsGuardSample) => number) =>
        Number((this.history.reduce((acc, s) => acc + fn(s), 0) / this.history.length).toFixed(1));
      const maxObsSmPct = Math.max(...this.history.map((s) => s.obsSmPct));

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
        grade: evalRes.grade,
        gradeLabel: evalRes.gradeLabel,
        latest: sample,
        history: this.history.map((s) => ({
          timestamp: s.timestamp,
          obsSmPct: s.obsSmPct,
          totalGpuPct: s.totalGpuPct,
          gameSmPct: s.gameSmPct,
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
