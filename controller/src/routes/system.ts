import { execFile, spawn } from 'node:child_process';
import { launchDetachedWindowsApp } from '../services/detachedLaunch.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Router, type Request, type Response } from 'express';

const execFileAsync = promisify(execFile);
import { getOutputRoot, isCanaryChannel, isLibraryReadOnly } from '../paths.js';
import type { ControllerContext } from '../context.js';
import { loadBenchmarkVerdicts } from '../services/benchmarks.js';
import { detectPythonRuntime, resolveFfmpegTool } from '../services/binaryResolver.js';
import {
  exportRedactedDiagnosticsZip,
  findObsExecutablePath,
  findRtssExecutablePath,
  runPreflightChecks,
} from '../services/diagnostics.js';
import {
  applyFpsOptimizations,
  rollbackFpsOptimizations,
  runFpsOptimizerAudit,
} from '../services/fpsOptimizer.js';
import {
  checkForZeroFrameUpdates,
  downloadVerifiedInstallerUpdate,
} from '../services/updater.js';
import {
  OBS_PASSWORD_MASK,
  sanitizeSettingsForApi,
  validateDiscordWebhookUrl,
  validateNtfyUrl,
  validateObsWsUrl,
  validateSrtHost,
  validateStreamKitUrl,
} from '../services/security.js';
import { MAX_STREAMKIT_TIMEOUT_MS } from '../services/streamKitBridge.js';
import type { ZeroFrameSettings } from '../types.js';
import { getAppVersion } from '../version.js';

export function createSystemRouter(ctx: ControllerContext): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    res.json({
      ok: true,
      service: 'zeroframe-controller',
      version: getAppVersion(),
      channel: isCanaryChannel() ? 'canary' : 'stable',
      libraryReadOnly: isLibraryReadOnly(),
      uptimeSec: Number(process.uptime().toFixed(2)),
      memoryRssMb: rssMb,
      timestamp: new Date().toISOString(),
    });
  });

  // Loopback-only graceful shutdown hook used by ZeroFrameDesktop QuitApp / Installer upgrade (P2)
  router.post('/system/shutdown', (req, res) => {
    const remote = req.socket.remoteAddress || '';
    if (remote && remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      res.status(403).json({ error: 'Shutdown endpoint is loopback-only.' });
      return;
    }
    res.json({ ok: true, shuttingDown: true });
    if (ctx.requestShutdown) {
      setTimeout(() => {
        void ctx.requestShutdown?.();
      }, 40);
    }
  });

  // Lightweight in-memory status endpoint for the 2nd-monitor widget & PerfLogger.
  // Avoids listClips(50) SQLite scans, storage directory walks, scanner, and fpsGuard payloads during live gameplay.
  let cachedWidgetMeta: {
    checkedAt: number;
    storage: ReturnType<ControllerContext['quota']['getStatus']>;
    sessionSummary: {
      totalClips: number;
      sessionClips: number;
      latestClipTitle: string | null;
      latestClipAt: string | null;
      latestClipMb: number | null;
    };
  } | null = null;

  router.get('/widget-status', async (_req, res) => {
    try {
      const backend = await ctx.backend.getStatus();
      backend.activeSessionId = ctx.activeSessionId;
      const audioHealth = await ctx.backend.getAudioHealth();
      const obsStats =
        backend.obsStats ?? (ctx.backend.getObsStats ? await ctx.backend.getObsStats() : null);
      const gameWatcher = ctx.gameWatcher.getStatus();
      const matchDetector = ctx.matchDetector.getStatus();
      const hype = ctx.hype.getState();

      const now = Date.now();
      const metaTtlMs = ctx.gameWatcher.isGameActive() ? 15_000 : 3_000;
      if (!cachedWidgetMeta || now - cachedWidgetMeta.checkedAt >= metaTtlMs) {
        const storage = ctx.quota.getStatus();
        const recentClips = ctx.db.listClips({ limit: 50 });
        const sessionClips = ctx.activeSessionId
          ? recentClips.filter((c) => c.session_id === ctx.activeSessionId).length
          : 0;
        const latestClip = recentClips[0] ?? null;
        cachedWidgetMeta = {
          checkedAt: now,
          storage,
          sessionSummary: {
            totalClips: recentClips.length,
            sessionClips,
            latestClipTitle: latestClip?.title ?? null,
            latestClipAt: latestClip?.created_at ?? null,
            latestClipMb: latestClip ? Number((latestClip.size_bytes / (1024 * 1024)).toFixed(1)) : null,
          },
        };
      }

      const curSettings = ctx.db.getSettings();
      res.json({
        backend: {
          connected: backend.connected,
          recordingActive: backend.recordingActive,
          replayBufferActive: backend.replayBufferActive,
          mode: backend.mode,
          game: backend.game,
          activeSessionId: backend.activeSessionId,
        },
        obsStats,
        gameWatcher: {
          state: gameWatcher.state,
          activeGame: gameWatcher.activeGame,
          activeProcess: gameWatcher.activeProcess,
          activePid: gameWatcher.activePid ?? null,
        },
        matchDetector: {
          enabled: matchDetector.enabled,
          state: matchDetector.state,
          recordingTriggered: matchDetector.recordingTriggered,
          detectedMapName: matchDetector.detectedMapName,
          detectedGameMode: matchDetector.detectedGameMode,
          queuePhase: matchDetector.queuePhase ?? null,
          queueStartedAt: matchDetector.queueStartedAt ?? null,
        },
        hype: {
          lastKind: hype.lastKind,
          lastLabel: hype.lastLabel,
          lastTriggeredAt: hype.lastTriggeredAt,
        },
        audioHealth: {
          overallStatus: audioHealth.overallStatus,
          tracks: audioHealth.tracks.map((t) => ({
            track: t.track,
            name: t.name,
            peakDb: t.peakDb,
            muted: t.muted,
            status: t.status,
          })),
        },
        storage: {
          usedGb: cachedWidgetMeta.storage.usedGb,
          maxStorageGb: cachedWidgetMeta.storage.maxStorageGb,
        },
        sessionSummary: cachedWidgetMeta.sessionSummary,
        queueAlert: ctx.queueAlerts.getLatestDesktopAlert(),
        inactivityCountdown: ctx.queueAlerts.getActiveInactivity(),
        alertChannels: {
          enabled: Boolean(curSettings.queueAlertsEnabled),
          ntfyEnabled: Boolean(curSettings.queueAlertNtfyEnabled ?? true),
          ntfyConfigured: Boolean((curSettings.queueAlertNtfyUrl ?? '').trim()),
          discordEnabled: Boolean(curSettings.queueAlertDiscordEnabled ?? true),
          discordConfigured: Boolean((curSettings.queueAlertDiscordWebhookUrl ?? '').trim()),
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/status', async (_req, res) => {
    try {
      const backend = await ctx.backend.getStatus();
      backend.activeSessionId = ctx.activeSessionId;
      const audioHealth = await ctx.backend.getAudioHealth();
      const obsStats =
        backend.obsStats ?? (ctx.backend.getObsStats ? await ctx.backend.getObsStats() : null);
      const storage = ctx.quota.getStatus();
      const scanner = ctx.scanner.getState();
      const hype = ctx.hype.getState();
      const streamKit = ctx.streamKit.getStatus();
      const gameWatcher = ctx.gameWatcher.getStatus();
      const liveHealth = ctx.presentMon.getLiveHealth();
      const matchDetector = ctx.matchDetector.getStatus();
      const fpsGuard = ctx.fpsGuard.getReport();
      const recentClips = ctx.db.listClips({ limit: 50 });
      const sessionClips = ctx.activeSessionId
        ? recentClips.filter((c) => c.session_id === ctx.activeSessionId).length
        : 0;
      const latestClip = recentClips[0] ?? null;

      res.json({
        backend,
        audioHealth,
        obsStats,
        storage,
        scanner,
        hype,
        streamKit,
        gameWatcher,
        liveHealth,
        matchDetector,
        fpsGuard,
        inactivityCountdown: ctx.queueAlerts.getActiveInactivity(),
        sessionSummary: {
          totalClips: recentClips.length,
          sessionClips,
          latestClipTitle: latestClip?.title ?? null,
          latestClipAt: latestClip?.created_at ?? null,
          latestClipMb: latestClip ? Number((latestClip.size_bytes / (1024 * 1024)).toFixed(1)) : null,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/benchmarks', (_req, res) => {
    const verdicts = loadBenchmarkVerdicts(ctx.benchDir);
    res.json({ verdicts });
  });

  const handleStartQuickCheck = async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        processName?: string;
        durationSec?: number;
        waitForCompletion?: boolean;
      };
      const defaultProc = ctx.gameWatcher.getStatus().activeProcess ?? 'Overwatch.exe';
      const health = await ctx.presentMon.startQuickCheck({
        processName:
          typeof body.processName === 'string' && body.processName.trim()
            ? body.processName.trim()
            : defaultProc,
        durationSec: body.durationSec,
        waitForCompletion: body.waitForCompletion,
      });
      const obsStats = ctx.backend.getObsStats ? await ctx.backend.getObsStats() : null;
      res.status(200).json({ ...health, presentMon: health, obsStats });
    } catch (err) {
      const statusCode = (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.post('/benchmarks/quick-check', handleStartQuickCheck);
  router.post('/benchmarks/live-probe', handleStartQuickCheck);

  const handleGetLiveHealth = async (_req: Request, res: Response) => {
    try {
      const presentMon = ctx.presentMon.getLiveHealth();
      const obsStats = ctx.backend.getObsStats ? await ctx.backend.getObsStats() : null;
      const gameWatcher = ctx.gameWatcher.getStatus();
      res.json({
        ...presentMon,
        presentMon,
        obsStats,
        gameWatcher,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.get('/benchmarks/live-health', handleGetLiveHealth);
  router.get('/benchmarks/live-probe', handleGetLiveHealth);

  const handleStopLiveProbe = (_req: Request, res: Response) => {
    const stopped = ctx.presentMon.stopProbe();
    res.json({ stopped: true, presentMon: stopped, ...stopped });
  };

  router.delete('/benchmarks/live-probe', handleStopLiveProbe);
  router.delete('/benchmarks/quick-check', handleStopLiveProbe);

  // Real alternating A/B FPS audit (Rec OFF vs Rec ON) via PresentMon ETW — never fabricates results
  router.post('/benchmarks/ab-audit', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { processName?: string; reps?: number; durationSec?: number };
      const st = await ctx.backend.getStatus();
      if (!st.connected) {
        res.status(409).json({ error: 'Connect OBS WebSocket before running an A/B recording audit.' });
        return;
      }
      const proc =
        typeof body.processName === 'string' && body.processName.trim()
          ? body.processName.trim()
          : ctx.gameWatcher.getStatus().activeProcess;
      if (!proc) {
        res.status(409).json({ error: 'No active game process detected. Launch a game or pass processName.' });
        return;
      }
      const prevMode = st.mode;
      const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
      try {
        const result = await ctx.presentMon.runAbAudit({
          processName: proc,
          reps: body.reps,
          durationSec: body.durationSec,
          setRecording: async (active) => {
            if (active) {
              await ctx.backend.setMode('session_continuous');
            } else if (typeof standby.enterIdleStandby === 'function') {
              await standby.enterIdleStandby();
            } else {
              await ctx.backend.stopFullMatch();
            }
          },
        });
        res.json(result);
      } finally {
        if (typeof standby.enterIdleStandby === 'function') {
          await standby.enterIdleStandby().catch(() => {});
        }
        await ctx.backend.setMode(prevMode).catch(() => {});
      }
    } catch (err) {
      const statusCode = (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ZF-01: Redact plaintext obsWsPassword; return obsWsPasswordSet + masked placeholder
  router.get('/settings', (_req, res) => {
    res.json({ settings: sanitizeSettingsForApi(ctx.db.getSettings()) });
  });

  const handleUpdateSettings = (req: Request, res: Response) => {
    const rawPatch = (req.body ?? {}) as Partial<ZeroFrameSettings> & {
      allowExternalSrt?: boolean;
    };
    const patch: Partial<ZeroFrameSettings> = { ...rawPatch };

    // Never persist synthetic read-only indicators or masked placeholders over real secrets
    delete patch.obsWsPasswordSet;
    delete patch.queueAlertNtfyUrlSet;
    delete patch.queueAlertNtfyTokenSet;
    delete patch.queueAlertDiscordWebhookSet;
    if (patch.obsWsPassword === OBS_PASSWORD_MASK) {
      delete patch.obsWsPassword;
    }
    if (patch.queueAlertNtfyUrl === OBS_PASSWORD_MASK) {
      delete patch.queueAlertNtfyUrl;
    }
    if (patch.queueAlertNtfyToken === OBS_PASSWORD_MASK) {
      delete patch.queueAlertNtfyToken;
    }
    if (patch.queueAlertDiscordWebhookUrl === OBS_PASSWORD_MASK) {
      delete patch.queueAlertDiscordWebhookUrl;
    }

    if (patch.queueAlertNtfyUrl !== undefined) {
      const check = validateNtfyUrl(String(patch.queueAlertNtfyUrl));
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      patch.queueAlertNtfyUrl = check.url;
    }

    if (patch.queueAlertDiscordWebhookUrl !== undefined) {
      const check = validateDiscordWebhookUrl(String(patch.queueAlertDiscordWebhookUrl));
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      patch.queueAlertDiscordWebhookUrl = check.url;
    }

    if (patch.streamKitUrl !== undefined) {
      const check = validateStreamKitUrl(String(patch.streamKitUrl));
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      patch.streamKitUrl = check.url.toString().replace(/\/+$/, '');
    }

    if (patch.lanSrtHost !== undefined) {
      const check = validateSrtHost(String(patch.lanSrtHost), {
        allowExternal: Boolean(rawPatch.allowExternalSrt),
      });
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      patch.lanSrtHost = check.host;
    }

    if (patch.lanSrtPort !== undefined) {
      const portNum = Math.round(Number(patch.lanSrtPort));
      if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
        res.status(400).json({ error: 'lanSrtPort must be an integer between 1 and 65535.' });
        return;
      }
      patch.lanSrtPort = portNum;
    }

    if (patch.obsWsUrl !== undefined) {
      const check = validateObsWsUrl(String(patch.obsWsUrl));
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
      patch.obsWsUrl = check.url;
    }

    const updated = ctx.db.updateSettings(patch);
    if (patch.obsWsUrl !== undefined || patch.obsWsPassword !== undefined) {
      const proxy = ctx.backend as unknown as {
        reconnectNow?: (u?: string, p?: string) => Promise<unknown>;
      };
      if (typeof proxy.reconnectNow === 'function') {
        void proxy.reconnectNow(updated.obsWsUrl, updated.obsWsPassword);
      }
    }
    if (patch.gameWatcherEnabled !== undefined || patch.autoScanOnExit !== undefined) {
      ctx.gameWatcher.toggle({
        enabled: updated.gameWatcherEnabled,
        autoScanOnExit: updated.autoScanOnExit,
      });
    }
    if (patch.maxFpsSuspendOcrInMatch !== undefined) {
      ctx.matchDetector.setSuspendInMatch(Boolean(updated.maxFpsSuspendOcrInMatch));
    }
    if (patch.skipMenus !== undefined || patch.skipQueue !== undefined || patch.skipPractice !== undefined) {
      ctx.matchDetector.setSkipPhases({
        menus: updated.skipMenus ?? true,
        queue: updated.skipQueue ?? true,
        practice: updated.skipPractice ?? true,
      });
    }
    // v7.0 Safety: NEVER auto-delete recordings as a side effect of updating settings!
    const quotaPlan = ctx.quota.planQuota();
    const purgeResult = {
      purgedIds: [] as string[],
      freedBytes: 0,
      remainingBytes: ctx.db.getTotalClipBytes().usedBytes,
    };
    const safeSettings = sanitizeSettingsForApi(updated);
    ctx.sse.broadcast('settings.updated', { settings: safeSettings });
    res.json({ settings: safeSettings, purgeResult, quotaPlan });
  };

  router.put('/settings', handleUpdateSettings);
  router.patch('/settings', handleUpdateSettings);

  router.get('/events', (_req, res) => {
    ctx.sse.subscribe(res);
  });

  router.post('/integrations/streamkit/test', async (req, res) => {
    const body = (req.body ?? {}) as {
      url?: string;
      title?: string;
      game?: string;
      subtitle?: string;
      timeoutMs?: number;
    };

    const candidateUrl =
      typeof body.url === 'string' && body.url.trim()
        ? body.url.trim()
        : ctx.db.getSettings().streamKitUrl;

    const urlCheck = validateStreamKitUrl(candidateUrl);
    if (!urlCheck.ok) {
      res.status(400).json({
        ok: false,
        delivered: false,
        url: candidateUrl,
        statusCode: null,
        latencyMs: 0,
        error: urlCheck.error,
      });
      return;
    }

    const clampedTimeout =
      typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
        ? Math.min(MAX_STREAMKIT_TIMEOUT_MS, Math.max(50, Math.round(body.timeoutMs)))
        : undefined;

    const result = await ctx.streamKit.sendTestAlert({
      url: candidateUrl,
      title: typeof body.title === 'string' ? body.title : undefined,
      game: typeof body.game === 'string' ? body.game : undefined,
      timeoutMs: clampedTimeout,
    });
    res.status(200).json(result);
  });

  router.post('/dev/seed-demo', (req, res) => {
    if (process.env.ZEROFRAME_PORTABLE_ROOT && String(process.env.SEED_DEMO).toLowerCase() !== 'true') {
      res.status(404).json({ error: 'Demo seeding is disabled in packaged production builds.' });
      return;
    }
    const force = String(req.query.force) === 'true' || Boolean(req.body?.force);
    const result = ctx.db.seedDemoData(force);
    ctx.sse.broadcast('demo.seeded', result);
    res.json(result);
  });

  // Cached binary paths so /api/system/setup-check never blocks the Node event loop
  let cachedBinaries: {
    ffmpegPath: string | null;
    ffprobePath: string | null;
    ffmpegBundled: boolean;
    obsPath: string | null;
    checkedAt: number;
  } | null = null;

  // Real local machine setup diagnostics (zero mock data)
  router.get('/system/setup-check', async (_req, res) => {
    const now = Date.now();
    if (!cachedBinaries || now - cachedBinaries.checkedAt > 30_000) {
      const ff = resolveFfmpegTool('ffmpeg');
      const fp = resolveFfmpegTool('ffprobe');
      cachedBinaries = {
        ffmpegPath: ff.resolvedPath,
        ffprobePath: fp.resolvedPath,
        ffmpegBundled: ff.bundled,
        obsPath: findObsExecutablePath(),
        checkedAt: now,
      };
    }

    const { ffmpegPath, ffprobePath, ffmpegBundled, obsPath } = cachedBinaries;
    const appDataObs = path.join(process.env.APPDATA || '', 'obs-studio', 'basic', 'profiles', 'ZeroFrame-Competitive', 'basic.ini');
    const obsProfileInstalled = fs.existsSync(appDataObs);
    const obsScenesDir = path.join(process.env.APPDATA || '', 'obs-studio', 'basic', 'scenes');
    const valorantSceneInstalled =
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Valorant.json')) ||
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Master.json'));
    const theFinalsSceneInstalled =
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-TheFinals.json')) ||
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Master.json'));

    const settings = ctx.db.getSettings();
    const clipsDir = settings.clipsDir;
    let clipsOnDiskCount = 0;
    try {
      fs.mkdirSync(clipsDir, { recursive: true });
      const entries = fs.readdirSync(clipsDir);
      clipsOnDiskCount = entries.filter((f) => /\.(mkv|mp4|mov|webm)$/i.test(f)).length;
    } catch {
      clipsOnDiskCount = 0;
    }

    const backendStatus = await ctx.backend.getStatus();
    const gameWatcher = ctx.gameWatcher.getStatus();

    const obsRunning = backendStatus.connected;

    let obsWebsocketEnabled: boolean | null = null;
    let obsWebsocketPort: number | null = null;
    try {
      const wsCfgPath = path.join(
        process.env.APPDATA || '',
        'obs-studio',
        'plugin_config',
        'obs-websocket',
        'config.json',
      );
      if (fs.existsSync(wsCfgPath)) {
        const wsCfg = JSON.parse(fs.readFileSync(wsCfgPath, 'utf8')) as {
          server_enabled?: boolean;
          server_port?: number;
        };
        obsWebsocketEnabled = Boolean(wsCfg.server_enabled);
        obsWebsocketPort = typeof wsCfg.server_port === 'number' ? wsCfg.server_port : 4455;
      }
    } catch {
      // ignore
    }

    const py = detectPythonRuntime();
    res.json({
      ffmpegPath,
      ffprobePath,
      ffmpegBundled,
      pythonAvailable: py.available,
      obsPath,
      obsRunning,
      obsWebsocketEnabled,
      obsWebsocketPort,
      obsLastError: backendStatus.lastError ?? null,
      obsConnected: backendStatus.connected,
      obsProfileInstalled,
      valorantSceneInstalled,
      theFinalsSceneInstalled,
      clipsDir,
      clipsOnDiskCount,
      overwatchRunning: gameWatcher.activeGame === 'overwatch2',
      valorantRunning: gameWatcher.activeGame === 'valorant',
      theFinalsRunning: gameWatcher.activeGame === 'the_finals',
      activeGame: gameWatcher.activeGame,
      activeProcess: gameWatcher.activeProcess,
    });
  });

  router.post('/system/reconnect-obs', async (_req, res) => {
    try {
      const settings = ctx.db.getSettings();
      const proxy = ctx.backend as unknown as {
        reconnectNow?: (u?: string, p?: string) => Promise<unknown>;
      };
      if (typeof proxy.reconnectNow === 'function') {
        const status = await proxy.reconnectNow(settings.obsWsUrl, settings.obsWsPassword);
        res.json({ ok: true, status });
        return;
      }
      await ctx.backend.connect();
      res.json({ ok: true, status: await ctx.backend.getStatus() });
    } catch (err) {
      res.status(200).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/system/fps-sessions', (req, res) => {
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    res.json({ sessions: ctx.db.listFpsSessions(limit) });
  });

  // Zero-FPS-Tax Native C# Background Perf Logger summary (reads JSON written by ZeroFrameDesktop)
  router.get('/system/perf-logs', (_req, res) => {
    const logDir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'logs', 'perf');
    const summaryPath = path.join(logDir, 'latest-summary.json');
    try {
      if (fs.existsSync(summaryPath)) {
        const parsed = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
        res.json({ available: true, summary: parsed });
        return;
      }
    } catch {
      // fall through to clean empty response
    }
    res.json({
      available: false,
      summary: {
        Active: false,
        LogDir: logDir,
        CurrentLogFile: null,
        SamplesLogged: 0,
        DropCount: 0,
        LastFps: null,
        BaselineFps: null,
        SysCpuPct: 0,
        RamUsedPct: 0,
        ActiveGame: null,
        RecordingActive: false,
        UpdatedAt: null,
        RecentDrops: [],
      },
    });
  });

  router.post('/system/fps-sessions', (req, res) => {
    const body = (req.body ?? {}) as {
      game?: string;
      source?: string;
      recOnAvgFps?: number;
      recOffAvgFps?: number | null;
      low1PctFps?: number;
      deltaPct?: number | null;
      obsRenderLagPct?: number;
      sampleCount?: number;
      durationSec?: number;
    };
    const recOnAvgFps = Number(body.recOnAvgFps);
    const low1PctFps = Number(body.low1PctFps ?? recOnAvgFps);
    if (!Number.isFinite(recOnAvgFps) || recOnAvgFps <= 0) {
      res.status(400).json({ error: 'Valid positive recOnAvgFps is required.' });
      return;
    }
    const recOffAvgFps =
      body.recOffAvgFps !== undefined && body.recOffAvgFps !== null && Number.isFinite(Number(body.recOffAvgFps))
        ? Number(body.recOffAvgFps)
        : null;
    const deltaPct =
      body.deltaPct !== undefined && body.deltaPct !== null && Number.isFinite(Number(body.deltaPct))
        ? Number(body.deltaPct)
        : recOffAvgFps && recOffAvgFps > 1
          ? ((recOnAvgFps - recOffAvgFps) / recOffAvgFps) * 100
          : null;

    const session = ctx.db.recordFpsSession({
      game: typeof body.game === 'string' ? body.game.slice(0, 48) : 'overwatch2',
      source: typeof body.source === 'string' ? body.source.slice(0, 48) : 'OBS',
      recOnAvgFps,
      recOffAvgFps,
      low1PctFps: Number.isFinite(low1PctFps) ? low1PctFps : recOnAvgFps,
      deltaPct,
      obsRenderLagPct: Number.isFinite(Number(body.obsRenderLagPct)) ? Number(body.obsRenderLagPct) : 0,
      sampleCount: Number.isFinite(Number(body.sampleCount)) ? Number(body.sampleCount) : 0,
      durationSec: Number.isFinite(Number(body.durationSec)) ? Number(body.durationSec) : 0,
    });
    res.status(201).json({ session });
  });

  router.delete('/system/fps-sessions/:id', (req, res) => {
    const deleted = ctx.db.deleteFpsSession(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'FPS session not found.' });
      return;
    }
    res.json({ deleted: true, id: req.params.id });
  });

  // Live FPS Guard telemetry (on-demand sample + rolling match averages)
  router.get('/system/fps-guard', async (req, res) => {
    try {
      const fresh = String(req.query.refresh ?? '') === '1' || !ctx.fpsGuard.getReport().latest;
      const report = fresh ? await ctx.fpsGuard.sampleOnce() : ctx.fpsGuard.getReport();
      res.json({ fpsGuard: report });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // One-click Zero-FPS-Loss optimizer: disables OBS preview in user.ini/basic.ini, enforces vendor-safe encoder settings, and stops dual-output overlap
  router.post('/system/fps-guard/optimize', async (_req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — OBS profile writes are disabled.', code: 'canary_read_only' });
      return;
    }
    const actions: string[] = [];
    try {
      const liveSt = await ctx.backend.getStatus();
      if (liveSt.recordingActive || ctx.gameWatcher.isGameActive()) {
        res.status(409).json({
          ok: false,
          error: 'Pause/finish active recording and close the game before modifying OBS encoder profile files.',
        });
        return;
      }

      const appData = process.env.APPDATA || '';
      const obsDir = path.join(appData, 'obs-studio');

      // 1. Disable PreviewEnabled in user.ini & ZeroFrame-Competitive basic.ini (takes effect on OBS reload)
      for (const iniPath of [
        path.join(obsDir, 'user.ini'),
        path.join(obsDir, 'basic', 'profiles', 'ZeroFrame-Competitive', 'basic.ini'),
      ]) {
        if (fs.existsSync(iniPath)) {
          let txt = fs.readFileSync(iniPath, 'utf8');
          if (/^PreviewEnabled=/im.test(txt)) {
            txt = txt.replace(/^PreviewEnabled=.*/gim, 'PreviewEnabled=false');
          } else if (/^\[BasicWindow\]/im.test(txt)) {
            txt = txt.replace(/^\[BasicWindow\]/im, '[BasicWindow]\nPreviewEnabled=false');
          } else {
            txt = `${txt.replace(/\s*$/, '')}\n\n[BasicWindow]\nPreviewEnabled=false\n`;
          }
          fs.writeFileSync(iniPath, txt, 'utf8');
          actions.push(`Set PreviewEnabled=false in ${path.basename(iniPath)}`);
        }
      }

      // 2. Enforce vendor-appropriate low-latency encoder settings in recordEncoder.json (never write NVENC keys on AMD/Intel!)
      const optAudit = await runFpsOptimizerAudit(ctx).catch(() => null);
      const gpuVendor = optAudit?.hardware.primaryGpu.vendor ?? 'nvidia';
      const encPath = path.join(
        obsDir,
        'basic',
        'profiles',
        'ZeroFrame-Competitive',
        'recordEncoder.json',
      );
      if (fs.existsSync(encPath) && gpuVendor === 'nvidia') {
        const enc = JSON.parse(fs.readFileSync(encPath, 'utf8')) as Record<string, unknown>;
        enc.rate_control = 'VBR';
        enc.bitrate = 6500;
        enc.max_bitrate = 9000;
        delete enc.cqp;
        enc.preset = 'p1';
        enc.preset2 = 'p1';
        enc.bf = 0;
        enc.lookahead = false;
        enc.psycho_aq = false;
        enc.adaptive_quantization = false;
        enc.multipass = 'disabled';
        fs.writeFileSync(encPath, JSON.stringify(enc, null, 2), 'utf8');
        actions.push('Enforced NVENC HEVC VBR 6.5 Mbps (~240 MB/5m cap) · P1 · bf=0 · Look-ahead OFF');
      } else if (fs.existsSync(encPath)) {
        actions.push(`Skipped NVENC-only encoder overrides for ${gpuVendor.toUpperCase()} GPU (use Auto PC Optimizer for vendor encoder)`);
      }

      // 3. Enforce single-output or 0%-GPU idle standby if out of match
      const st = await ctx.backend.getStatus();
      const md = ctx.matchDetector.getStatus();
      const settings = ctx.db.getSettings();
      if (settings.mode === 'full_match' && md.enabled && md.state !== 'in_match') {
        const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
        if (typeof standby.enterIdleStandby === 'function') {
          await standby.enterIdleStandby();
          actions.push('Placed OBS in 0%-GPU idle standby until next live match');
        }
      } else if (st.recordingActive && st.replayBufferActive) {
        await ctx.backend.setMode(settings.mode);
        actions.push('Stopped duplicate Replay Buffer output');
      }

      const report = await ctx.fpsGuard.sampleOnce();
      res.json({ ok: true, actions, fpsGuard: report });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // One-click writer for real zero-FPS-loss OBS hardware profile (auto-detects NVIDIA NVENC / AMD AMF / Intel QSV!)
  router.post('/system/install-obs-profile', async (_req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — OBS profile installation is disabled.', code: 'canary_read_only' });
      return;
    }
    try {
      const appData = process.env.APPDATA;
      if (!appData) {
        res.status(500).json({ error: 'APPDATA environment variable is not available.' });
        return;
      }
      const zeroframeRoot = ctx.benchDir ? path.resolve(ctx.benchDir, '..') : process.cwd();
      const srcProfileDir = path.join(zeroframeRoot, 'profiles', 'ZeroFrame-Competitive');
      const srcScenesDir = path.join(zeroframeRoot, 'profiles', 'scenes');

      const destProfileDir = path.join(appData, 'obs-studio', 'basic', 'profiles', 'ZeroFrame-Competitive');
      const destScenesDir = path.join(appData, 'obs-studio', 'basic', 'scenes');
      fs.mkdirSync(destProfileDir, { recursive: true });
      fs.mkdirSync(destScenesDir, { recursive: true });

      const clipsDir = ctx.db.getSettings().clipsDir;
      fs.mkdirSync(clipsDir, { recursive: true });

      // Detect friend's GPU vendor & native primary monitor resolution cleanly (supports FHD, QHD 1440p, 4K, ultrawide!)
      const [optAudit, preflight] = await Promise.all([
        runFpsOptimizerAudit(ctx, { skipHostProbe: ctx.gameWatcher.isGameActive() }).catch(() => null),
        runPreflightChecks(ctx, { skipHostProbe: ctx.gameWatcher.isGameActive() }).catch(() => null),
      ]);
      const encoderPlan = optAudit?.obsEncoderPlan;
      const primaryMon =
        preflight?.displayCheck?.monitors?.find((m) => m.primary) ?? preflight?.displayCheck?.monitors?.[0] ?? null;
      const rawBaseW = primaryMon && primaryMon.width >= 1280 && primaryMon.width <= 7680 ? primaryMon.width : 1920;
      const rawBaseH = primaryMon && primaryMon.height >= 720 && primaryMon.height <= 4320 ? primaryMon.height : 1080;
      const baseW = rawBaseW - (rawBaseW % 2);
      const baseH = rawBaseH - (rawBaseH % 2);
      // Keep default output at 1080p for crisp, low-size clips (or match smaller screens 1:1); user can switch to 1440p anytime
      const outW = baseW >= 1920 ? 1920 : baseW;
      const outH = baseW >= 1920 ? Math.round((1920 * baseH) / baseW) - (Math.round((1920 * baseH) / baseW) % 2) : baseH;

      const copied: string[] = [];
      const srcBasic = path.join(srcProfileDir, 'basic.ini');
      if (fs.existsSync(srcBasic)) {
        let content = fs.readFileSync(srcBasic, 'utf8');
        const normalizedClips = clipsDir.replace(/\\/g, '/');
        content = content.replace(/^BaseCX=.*$/m, `BaseCX=${baseW}`);
        content = content.replace(/^BaseCY=.*$/m, `BaseCY=${baseH}`);
        content = content.replace(/^OutputCX=.*$/m, `OutputCX=${outW}`);
        content = content.replace(/^OutputCY=.*$/m, `OutputCY=${outH}`);
        content = content.replace(/^RecFilePath=.*$/m, `RecFilePath=${normalizedClips}`);
        if (encoderPlan?.recEncoder) {
          content = content.replace(/^RecEncoder=.*$/m, `RecEncoder=${encoderPlan.recEncoder}`);
        }
        const dst = path.join(destProfileDir, 'basic.ini');
        fs.writeFileSync(dst, content, 'utf8');
        copied.push(dst);
      }

      const dstEnc = path.join(destProfileDir, 'recordEncoder.json');
      if (encoderPlan?.recordEncoderJson) {
        fs.writeFileSync(dstEnc, JSON.stringify(encoderPlan.recordEncoderJson, null, 2), 'utf8');
        copied.push(dstEnc);
      } else {
        const srcEnc = path.join(srcProfileDir, 'recordEncoder.json');
        if (fs.existsSync(srcEnc)) {
          fs.copyFileSync(srcEnc, dstEnc);
          copied.push(dstEnc);
        }
      }

      // Install OW2, Vanguard-safe Valorant WGC, EAC-safe THE FINALS WGC, and unified Master scene collections
      // Dynamically fit video capture bounds to the friend's native Base Canvas & keep items unlocked so QHD/4K never crops!
      const VIDEO_CAPTURE_NAMES = new Set([
        'OW2 Game Capture',
        'OW2 WGC Fallback',
        'Valorant WGC Capture',
        'THE FINALS WGC Capture',
      ]);
      for (const sceneFile of ['ZeroFrame-OW2.json', 'ZeroFrame-Valorant.json', 'ZeroFrame-TheFinals.json', 'ZeroFrame-Master.json']) {
        const srcSceneFile = path.join(srcScenesDir, sceneFile);
        if (fs.existsSync(srcSceneFile)) {
          const dstScene = path.join(destScenesDir, sceneFile);
          try {
            const parsed = JSON.parse(fs.readFileSync(srcSceneFile, 'utf8')) as {
              sources?: Array<{ id?: string; settings?: { items?: Array<Record<string, unknown>> } }>;
            };
            for (const src of parsed.sources ?? []) {
              if (src.id !== 'scene' || !Array.isArray(src.settings?.items)) continue;
              for (const item of src.settings.items) {
                if (VIDEO_CAPTURE_NAMES.has(String(item.name ?? ''))) {
                  item.locked = false;
                  item.bounds_type = 2; // OBS_BOUNDS_SCALE_INNER (auto-fit to canvas)
                  item.bounds_align = 0;
                  item.bounds = { x: baseW, y: baseH };
                }
              }
            }
            fs.writeFileSync(dstScene, JSON.stringify(parsed, null, 2), 'utf8');
          } catch {
            fs.copyFileSync(srcSceneFile, dstScene);
          }
          copied.push(dstScene);
        }
      }

      // Detect whether OBS is currently running before writing files
      let obsWasRunning = false;
      if (process.platform === 'win32') {
        try {
          const { stdout } = await execFileAsync(
            'tasklist.exe',
            ['/FI', 'IMAGENAME eq obs64.exe', '/NH'],
            { timeout: 3000, windowsHide: true },
          );
          obsWasRunning = /obs64\.exe/i.test(String(stdout ?? ''));
        } catch {
          obsWasRunning = false;
        }
      }

      // Auto-enable OBS WebSocket v5 (port 4455) when OBS is closed so friends don't have to hunt through Tools -> WebSocket!
      // If OBS is currently running, never clobber its live plugin config (OBS overwrites on exit anyway) — return restartRequired instead.
      let obsWebsocketConfigured = false;
      if (!obsWasRunning) {
        try {
          const wsCfgDir = path.join(appData, 'obs-studio', 'plugin_config', 'obs-websocket');
          const wsCfgPath = path.join(wsCfgDir, 'config.json');
          fs.mkdirSync(wsCfgDir, { recursive: true });
          let existingWs: Record<string, unknown> = {};
          if (fs.existsSync(wsCfgPath)) {
            try {
              existingWs = JSON.parse(fs.readFileSync(wsCfgPath, 'utf8')) as Record<string, unknown>;
            } catch {
              existingWs = {};
            }
          }
          const hasExistingAuth = Boolean(existingWs.auth_required && existingWs.server_password);
          const nextWs = {
            ...existingWs,
            alerts_enabled: existingWs.alerts_enabled ?? false,
            auth_required: hasExistingAuth ? true : false,
            first_load: false,
            server_enabled: true,
            server_port: Number(existingWs.server_port) || 4455,
          };
          fs.writeFileSync(wsCfgPath, JSON.stringify(nextWs, null, 2), 'utf8');
          copied.push(wsCfgPath);
          obsWebsocketConfigured = true;
        } catch {
          // non-fatal
        }
      }

      // If OBS WebSocket is already connected, immediately unlock & auto-fit the live scene too
      const b = ctx.backend as unknown as {
        autoFitGameCaptureItems?: (sceneName?: string) => Promise<number>;
      };
      if (typeof b.autoFitGameCaptureItems === 'function') {
        await b.autoFitGameCaptureItems().catch(() => {});
      }

      res.json({
        ok: true,
        profileName: 'ZeroFrame-Competitive',
        profileDir: destProfileDir,
        canvasResolution: `${baseW}x${baseH}`,
        outputResolution: `${outW}x${outH}`,
        detectedGpu: encoderPlan?.gpuName ?? null,
        encoderSelected: encoderPlan?.encoderLabel ?? 'NVENC HEVC P1',
        scenesInstalled: ['ZeroFrame-OW2', 'ZeroFrame-Valorant', 'ZeroFrame-TheFinals', 'ZeroFrame-Master'],
        obsWasRunning,
        restartRequired: obsWasRunning,
        obsWebsocketConfigured,
        note: obsWasRunning
          ? 'OBS Studio was running while profiles were written — restart OBS once so it loads ZeroFrame-Competitive and the updated scenes.'
          : obsWebsocketConfigured
            ? 'OBS profile, scenes, and WebSocket v5 (port 4455) configured automatically. Launch OBS Studio to connect!'
            : 'OBS profile and scenes installed.',
        copied,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Guided 1-Click Launchers & Installer for OBS Studio & RTSS (strictly allowlisted) ----
  router.post('/system/launch-obs', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — launching OBS is disabled in Canary.', code: 'canary_read_only' });
      return;
    }
    const obsPath = findObsExecutablePath();
    if (!obsPath) {
      res.status(404).json({ ok: false, error: 'OBS Studio was not found on this PC. Click Install OBS Studio first.' });
      return;
    }
    const minimizeToTray = Boolean((req.body as { minimizeToTray?: boolean } | undefined)?.minimizeToTray);
    const args = ['--disable-shutdown-check'];
    if (minimizeToTray) args.unshift('--minimize-to-tray');
    try {
      // Launch outside ZeroFrame's kill-on-close job so quitting ZeroFrame never hard-kills OBS.
      const how = await launchDetachedWindowsApp(obsPath, args);
      res.json({ ok: true, launched: obsPath, minimizeToTray, via: how });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  let obsInstallStatus: {
    active: boolean;
    status: 'idle' | 'installing' | 'installed' | 'failed';
    startedAt: string | null;
    finishedAt: string | null;
    exitCode: number | null;
    obsPath: string | null;
    message: string;
  } = {
    active: false,
    status: 'idle',
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    obsPath: null,
    message: 'Not started.',
  };

  router.get('/system/install-obs/status', (_req, res) => {
    const found = findObsExecutablePath();
    if (found && obsInstallStatus.status !== 'installed') {
      obsInstallStatus = {
        ...obsInstallStatus,
        active: false,
        status: 'installed',
        obsPath: found,
        finishedAt: obsInstallStatus.finishedAt ?? new Date().toISOString(),
        message: 'OBS Studio detected on this PC.',
      };
    }
    res.json({ ok: true, install: obsInstallStatus });
  });

  router.post('/system/install-obs', async (_req, res) => {
    const existing = findObsExecutablePath();
    if (existing) {
      obsInstallStatus = {
        active: false,
        status: 'installed',
        startedAt: obsInstallStatus.startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: 0,
        obsPath: existing,
        message: 'OBS Studio is already installed on this PC.',
      };
      res.json({
        ok: true,
        method: 'already_installed',
        path: existing,
        install: obsInstallStatus,
        message: 'OBS Studio is already installed on this PC.',
      });
      return;
    }
    if (process.platform === 'win32') {
      try {
        await execFileAsync('where.exe', ['winget'], { timeout: 3000, windowsHide: true });
        if (obsInstallStatus.active) {
          res.json({
            ok: true,
            method: 'winget',
            install: obsInstallStatus,
            message: 'OBS Studio installation is already in progress.',
          });
          return;
        }
        obsInstallStatus = {
          active: true,
          status: 'installing',
          startedAt: new Date().toISOString(),
          finishedAt: null,
          exitCode: null,
          obsPath: null,
          message: 'Installing OBS Studio via Windows Package Manager (winget)…',
        };
        // Track winget child process directly so we report true completion / failure rather than fire-and-forget!
        const child = spawn(
          'winget',
          [
            'install',
            '-e',
            '--id',
            'OBSProject.OBSStudio',
            '--accept-package-agreements',
            '--accept-source-agreements',
          ],
          { windowsHide: false, stdio: 'ignore' },
        );
        child.on('exit', (code) => {
          const installedPath = findObsExecutablePath();
          obsInstallStatus = {
            ...obsInstallStatus,
            active: false,
            finishedAt: new Date().toISOString(),
            exitCode: code ?? null,
            obsPath: installedPath,
            status: installedPath || code === 0 ? 'installed' : 'failed',
            message: installedPath
              ? 'OBS Studio installed successfully!'
              : code === 0
                ? 'winget completed — refresh if OBS is installed in a custom folder.'
                : `OBS Studio installer exited with code ${code ?? 'unknown'}.`,
          };
          ctx.sse.broadcast('obs.install_status', obsInstallStatus);
        });
        child.on('error', (err) => {
          obsInstallStatus = {
            ...obsInstallStatus,
            active: false,
            finishedAt: new Date().toISOString(),
            status: 'failed',
            message: err.message,
          };
          ctx.sse.broadcast('obs.install_status', obsInstallStatus);
        });
        res.json({
          ok: true,
          method: 'winget',
          installTracked: true,
          install: obsInstallStatus,
          message: 'Started OBS Studio installer via Windows Package Manager (winget). Follow the UAC prompt to finish.',
        });
        return;
      } catch {
        // winget not available — fall back cleanly to official download URL
      }
    }
    res.json({
      ok: true,
      method: 'browser',
      downloadUrl: 'https://obsproject.com/download',
      message: 'Opening the official OBS Studio download page in your browser…',
    });
  });

  router.post('/system/launch-rtss', (_req, res) => {
    const rtssPath = findRtssExecutablePath();
    if (!rtssPath) {
      res.status(404).json({
        ok: false,
        error: 'RivaTuner Statistics Server (RTSS) is not installed. It is optional and comes with MSI Afterburner.',
      });
      return;
    }
    try {
      const child = spawn(rtssPath, [], {
        cwd: path.dirname(rtssPath),
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      res.json({ ok: true, launched: rtssPath });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Deterministic Zero-LLM Auto-FPS Optimizer (Multi-GPU + Safe Backup & Rollback) ----
  router.get('/system/fps-optimizer', async (req, res) => {
    try {
      const refresh = String(req.query.refresh ?? '') === '1';
      const fast = String(req.query.fast ?? '') === '1';
      const report = await runFpsOptimizerAudit(ctx, { forceRefresh: refresh, skipHostProbe: fast });
      res.json({ optimizer: report });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/system/fps-optimizer/apply', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — PC/game config writes are disabled.', code: 'canary_read_only' });
      return;
    }
    try {
      const body = (req.body ?? {}) as { ids?: string[]; includeGameInis?: boolean };
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : undefined;
      const result = await applyFpsOptimizations(ctx, {
        ids,
        includeGameInis: Boolean(body.includeGameInis),
      });
      res.json(result);
    } catch (err) {
      const code = (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(code).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/system/fps-optimizer/rollback', async (_req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — PC/game config rollback is disabled.', code: 'canary_read_only' });
      return;
    }
    try {
      const result = await rollbackFpsOptimizations(ctx);
      res.json(result);
    } catch (err) {
      const code = (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(code).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- 1-Click In-App Auto-Updater (Checks ghostarun/zeroframe-releases + SHA-256 verify) ----
  router.get('/system/updates', async (req, res) => {
    try {
      const refresh = String(req.query.refresh ?? '') === '1';
      const update = await checkForZeroFrameUpdates({ forceRefresh: refresh });
      res.json({ update });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/system/updates/download', async (_req, res) => {
    if (ctx.gameWatcher.isGameActive()) {
      res.status(409).json({ ok: false, error: 'Pause update downloads while a game is running.' });
      return;
    }
    try {
      const result = await downloadVerifiedInstallerUpdate();
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Read-only competitive config audit for Overwatch 2 & Valorant (never modifies game INI files!)
  router.get('/system/game-config-audit', (_req, res) => {
    interface ConfigFinding {
      id: string;
      game: 'overwatch2' | 'valorant';
      severity: 'high' | 'medium' | 'ok';
      title: string;
      detail: string;
      recommendation: string;
    }

    const findings: ConfigFinding[] = [];
    const ow2Candidates = [
      process.env.OneDrive ? path.join(process.env.OneDrive, 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini') : '',
      path.join(os.homedir(), 'OneDrive', 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini'),
      path.join(os.homedir(), 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini'),
    ].filter(Boolean);
    const ow2IniPath = ow2Candidates.find((p) => fs.existsSync(p)) ?? ow2Candidates[ow2Candidates.length - 1]!;
    let ow2Found = false;

    if (ow2IniPath && fs.existsSync(ow2IniPath)) {
      ow2Found = true;
      try {
        const txt = fs.readFileSync(ow2IniPath, 'utf8');
        const readKey = (k: string) => {
          const m = new RegExp(`^\\s*${k}\\s*=\\s*"?([^"\\r\\n]+)"?`, 'im').exec(txt);
          return m ? m[1]!.trim() : null;
        };
        const hdr = readKey('HDR');
        const reduceBuf = readKey('CpuForceSyncEnabled');
        const reflex = readKey('ReflexMode');
        const atmos = readKey('DolbyAtmosHeadphone');

        if (hdr === '1') {
          findings.push({
            id: 'ow2_hdr_mismatch',
            game: 'overwatch2',
            severity: 'high',
            title: 'OW2 HDR is ON with SDR OBS recording',
            detail: 'HDR="1" forces a 10-bit/FP16 swapchain and per-frame HDR→SDR tone-mapping inside OBS.',
            recommendation: 'Disable HDR in OW2 Video settings (or set HDR="0" while OW2 is closed).',
          });
        }
        if (reduceBuf === '1' && (reflex === '1' || reflex === '2')) {
          findings.push({
            id: 'ow2_reduce_buffering_reflex',
            game: 'overwatch2',
            severity: 'medium',
            title: 'OW2 Reduce Buffering stacked with NVIDIA Reflex',
            detail: 'CpuForceSyncEnabled="1" adds a hard CPU↔GPU sync while ReflexMode already keeps queue depth near zero.',
            recommendation: 'Turn Reduce Buffering OFF in OW2 Video settings and keep NVIDIA Reflex Enabled + Boost.',
          });
        }
        if (atmos === '1') {
          findings.push({
            id: 'ow2_dolby_atmos',
            game: 'overwatch2',
            severity: 'medium',
            title: 'OW2 Dolby Atmos spatial audio is ON',
            detail: 'If SteelSeries Sonar spatial surround is also enabled, double spatialization adds audiodg CPU load.',
            recommendation: 'Keep only one spatializer (either OW2 Atmos OR Sonar Surround, not both).',
          });
        }
        if (!findings.some((f) => f.game === 'overwatch2')) {
          findings.push({
            id: 'ow2_clean',
            game: 'overwatch2',
            severity: 'ok',
            title: 'Overwatch 2 competitive INI looks clean',
            detail: 'SDR pipeline aligned with OBS NVENC HEVC and no Reflex/Reduce-Buffering conflict detected.',
            recommendation: 'Ready for controlled REC ON vs OFF benchmarking.',
          });
        }
      } catch {
        // non-fatal read error
      }
    }

    // Valorant GameUserSettings.ini audit (read-only)
    const valConfigRoot = path.join(process.env.LOCALAPPDATA || '', 'VALORANT', 'Saved', 'Config');
    let valorantIniPath: string | null = null;
    try {
      if (fs.existsSync(valConfigRoot)) {
        let latestMtime = 0;
        for (const entry of fs.readdirSync(valConfigRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const cand = path.join(valConfigRoot, entry.name, 'Windows', 'GameUserSettings.ini');
          if (fs.existsSync(cand)) {
            const mt = fs.statSync(cand).mtimeMs;
            if (mt >= latestMtime) {
              latestMtime = mt;
              valorantIniPath = cand;
            }
          }
        }
      }
    } catch {
      valorantIniPath = null;
    }

    const valorantFound = Boolean(valorantIniPath);
    if (valorantIniPath) {
      try {
        const txt = fs.readFileSync(valorantIniPath, 'utf8');
        const readKey = (k: string) => {
          const m = new RegExp(`^\\s*${k}\\s*=\\s*([^\\r\\n]+)`, 'im').exec(txt);
          return m ? m[1]!.trim() : null;
        };
        const vsync = readKey('bUseVSync');
        const fsMode = readKey('FullscreenMode');
        const dynRes = readKey('bUseDynamicResolution');

        if (vsync && vsync.toLowerCase() === 'true') {
          findings.push({
            id: 'val_vsync_on',
            game: 'valorant',
            severity: 'high',
            title: 'Valorant VSync is enabled',
            detail: 'bUseVSync=True caps frame submission and increases input latency on 320 Hz monitors.',
            recommendation: 'Disable VSync in Valorant Video → General settings.',
          });
        }
        if (fsMode === '2') {
          findings.push({
            id: 'val_windowed',
            game: 'valorant',
            severity: 'medium',
            title: 'Valorant is running in Windowed mode',
            detail: 'FullscreenMode=2 forces DWM composition; use Fullscreen or Windowed Fullscreen for WGC capture.',
            recommendation: 'Set Display Mode to Windowed Fullscreen (best for WGC alt-tab) or Fullscreen.',
          });
        }
        if (dynRes && dynRes.toLowerCase() === 'true') {
          findings.push({
            id: 'val_dyn_res',
            game: 'valorant',
            severity: 'medium',
            title: 'Valorant Dynamic Resolution is enabled',
            detail: 'Dynamic scaling shifts internal resolution mid-round and can affect aim consistency.',
            recommendation: 'Disable Dynamic Resolution for reproducible frame pacing.',
          });
        }
        if (!findings.some((f) => f.game === 'valorant')) {
          findings.push({
            id: 'val_clean',
            game: 'valorant',
            severity: 'ok',
            title: 'Valorant config aligned (WGC · Vanguard-Safe)',
            detail: 'VSync is OFF and ZeroFrame enforces WGC Window Capture (zero DLL injection).',
            recommendation: 'Install ZeroFrame OBS Profile to ensure ZeroFrame-Valorant / Master scenes are present.',
          });
        }
      } catch {
        // non-fatal
      }
    }

    const obsScenesDir = path.join(process.env.APPDATA || '', 'obs-studio', 'basic', 'scenes');
    const valorantSceneReady =
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Valorant.json')) ||
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Master.json'));

    res.json({
      ow2: { found: ow2Found, path: ow2Found ? ow2IniPath : null },
      valorant: {
        found: valorantFound,
        path: valorantIniPath,
        capturePolicy: 'wgc',
        vanguardSafe: true,
        sceneInstalled: valorantSceneReady,
      },
      findings,
    });
  });

  // ---- 2nd-Monitor Telemetry Widget & Impact Mode Preferences (%LOCALAPPDATA%\ZeroFrame\widget-prefs.json) ----
  const widgetPrefsPath = () =>
    process.env.ZEROFRAME_WIDGET_PREFS_PATH ||
    path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'widget-prefs.json');

  const VALID_TELEMETRY_MODES = new Set(['zero_impact', 'live_metrics', 'monitor_and_store']);

  const readWidgetPrefs = () => {
    const defaults = {
      Visible: true,
      OnlyShowInGame: true,
      TelemetryMode: 'monitor_and_store' as 'zero_impact' | 'live_metrics' | 'monitor_and_store',
      AlwaysOnTop: true,
      CompactMode: false,
      Opacity: 1.0,
      X: null as number | null,
      Y: null as number | null,
      ShowFpsGraph: true,
      ShowCaptureStats: true,
      ShowAudioMeters: true,
      ShowSessionStrip: true,
      ShowQuickActions: true,
    };
    const file = widgetPrefsPath();
    if (!fs.existsSync(file)) return defaults;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      return {
        Visible: parsed.Visible !== undefined ? Boolean(parsed.Visible) : defaults.Visible,
        OnlyShowInGame:
          parsed.OnlyShowInGame !== undefined ? Boolean(parsed.OnlyShowInGame) : defaults.OnlyShowInGame,
        TelemetryMode:
          typeof parsed.TelemetryMode === 'string' && VALID_TELEMETRY_MODES.has(parsed.TelemetryMode)
            ? (parsed.TelemetryMode as 'zero_impact' | 'live_metrics' | 'monitor_and_store')
            : defaults.TelemetryMode,
        AlwaysOnTop:
          parsed.AlwaysOnTop !== undefined ? Boolean(parsed.AlwaysOnTop) : defaults.AlwaysOnTop,
        CompactMode:
          parsed.CompactMode !== undefined ? Boolean(parsed.CompactMode) : defaults.CompactMode,
        Opacity:
          typeof parsed.Opacity === 'number' && Number.isFinite(parsed.Opacity)
            ? Math.min(1, Math.max(0.5, parsed.Opacity))
            : defaults.Opacity,
        X: typeof parsed.X === 'number' && Number.isFinite(parsed.X) ? parsed.X : null,
        Y: typeof parsed.Y === 'number' && Number.isFinite(parsed.Y) ? parsed.Y : null,
        ShowFpsGraph:
          parsed.ShowFpsGraph !== undefined ? Boolean(parsed.ShowFpsGraph) : defaults.ShowFpsGraph,
        ShowCaptureStats:
          parsed.ShowCaptureStats !== undefined
            ? Boolean(parsed.ShowCaptureStats)
            : defaults.ShowCaptureStats,
        ShowAudioMeters:
          parsed.ShowAudioMeters !== undefined
            ? Boolean(parsed.ShowAudioMeters)
            : defaults.ShowAudioMeters,
        ShowSessionStrip:
          parsed.ShowSessionStrip !== undefined
            ? Boolean(parsed.ShowSessionStrip)
            : defaults.ShowSessionStrip,
        ShowQuickActions:
          parsed.ShowQuickActions !== undefined
            ? Boolean(parsed.ShowQuickActions)
            : defaults.ShowQuickActions,
      };
    } catch {
      return defaults;
    }
  };

  router.get('/system/widget-prefs', (_req, res) => {
    res.json({ prefs: readWidgetPrefs() });
  });

  router.put('/system/widget-prefs', (req, res) => {
    try {
      const current = readWidgetPrefs();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const next = {
        ...current,
        ...(body.Visible !== undefined ? { Visible: Boolean(body.Visible) } : {}),
        ...(body.OnlyShowInGame !== undefined ? { OnlyShowInGame: Boolean(body.OnlyShowInGame) } : {}),
        ...(typeof body.TelemetryMode === 'string' && VALID_TELEMETRY_MODES.has(body.TelemetryMode)
          ? { TelemetryMode: body.TelemetryMode as 'zero_impact' | 'live_metrics' | 'monitor_and_store' }
          : {}),
        ...(body.AlwaysOnTop !== undefined ? { AlwaysOnTop: Boolean(body.AlwaysOnTop) } : {}),
        ...(body.CompactMode !== undefined ? { CompactMode: Boolean(body.CompactMode) } : {}),
        ...(typeof body.Opacity === 'number' && Number.isFinite(body.Opacity)
          ? { Opacity: Math.min(1, Math.max(0.5, body.Opacity)) }
          : {}),
        ...(body.ShowFpsGraph !== undefined ? { ShowFpsGraph: Boolean(body.ShowFpsGraph) } : {}),
        ...(body.ShowCaptureStats !== undefined
          ? { ShowCaptureStats: Boolean(body.ShowCaptureStats) }
          : {}),
        ...(body.ShowAudioMeters !== undefined
          ? { ShowAudioMeters: Boolean(body.ShowAudioMeters) }
          : {}),
        ...(body.ShowSessionStrip !== undefined
          ? { ShowSessionStrip: Boolean(body.ShowSessionStrip) }
          : {}),
        ...(body.ShowQuickActions !== undefined
          ? { ShowQuickActions: Boolean(body.ShowQuickActions) }
          : {}),
      };
      const file = widgetPrefsPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf-8');
      ctx.sse.broadcast('settings.updated', { widgetPrefs: next });
      res.json({ prefs: next });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- 1-Click Session Alert Channel Toggles (ntfy.sh & Discord Webhook — Studio, Widget & Tray) ----
  router.post('/alerts/channels', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        enabled?: boolean;
        ntfyEnabled?: boolean;
        discordEnabled?: boolean;
      };
      const cur = ctx.db.getSettings();
      const patch: Partial<ZeroFrameSettings> = {};
      if (typeof body.ntfyEnabled === 'boolean') {
        patch.queueAlertNtfyEnabled = body.ntfyEnabled;
      }
      if (typeof body.discordEnabled === 'boolean') {
        patch.queueAlertDiscordEnabled = body.discordEnabled;
      }
      if (typeof body.enabled === 'boolean') {
        patch.queueAlertsEnabled = body.enabled;
      } else if (body.ntfyEnabled === true || body.discordEnabled === true) {
        // Turning on either channel automatically ensures master alerts are armed for this session
        patch.queueAlertsEnabled = true;
      }
      const updated = ctx.db.updateSettings(patch);
      const safeSettings = sanitizeSettingsForApi(updated);
      ctx.sse.broadcast('settings.updated', { settings: safeSettings });
      res.json({
        ok: true,
        alertChannels: {
          enabled: Boolean(updated.queueAlertsEnabled),
          ntfyEnabled: Boolean(updated.queueAlertNtfyEnabled ?? true),
          ntfyConfigured: Boolean((updated.queueAlertNtfyUrl ?? '').trim()),
          discordEnabled: Boolean(updated.queueAlertDiscordEnabled ?? true),
          discordConfigured: Boolean((updated.queueAlertDiscordWebhookUrl ?? '').trim()),
        },
        settings: safeSettings,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- 1-Click Private ntfy.sh Topic Generator (Zero-Friction Friend Setup) ----
  router.post('/alerts/generate-ntfy', (_req, res) => {
    try {
      const hex = crypto.randomBytes(6).toString('hex');
      const topic = `zeroframe-${hex}`;
      const url = `https://ntfy.sh/${topic}`;
      const updated = ctx.db.updateSettings({
        queueAlertsEnabled: true,
        queueAlertLocalChime: true,
        queueAlertInactivityEnabled: true,
        queueAlertNtfyUrl: url,
      });
      const safeSettings = sanitizeSettingsForApi(updated);
      ctx.sse.broadcast('settings.updated', { settings: safeSettings });
      res.json({
        ok: true,
        topic,
        url,
        settings: safeSettings,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- 1-Click Capture Feedback Chime Test Endpoint (rec_start / rec_stop / clip_saved / warning) ----
  router.post('/alerts/test-capture-chime', (req, res) => {
    const rawStyle = typeof req.body?.style === 'string' ? req.body.style.trim() : 'rec_start';
    const allowed = new Set(['rec_start', 'rec_stop', 'clip_saved', 'warning', 'match_found', 'urgent']);
    const style = (allowed.has(rawStyle) ? rawStyle : 'rec_start') as
      | 'rec_start'
      | 'rec_stop'
      | 'clip_saved'
      | 'warning'
      | 'match_found'
      | 'urgent';
    const event = ctx.queueAlerts.sendTestCaptureChime(style);
    res.json({ ok: true, event });
  });

  // ---- 100% Read-Only Match Found & Queue Alerts Test Endpoint ----
  router.post('/alerts/test', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        channel?: 'all' | 'local' | 'ntfy' | 'discord';
        ntfyUrl?: string;
        ntfyToken?: string;
        discordWebhookUrl?: string;
        playChime?: boolean;
      };
      const channel =
        body.channel === 'local' || body.channel === 'ntfy' || body.channel === 'discord'
          ? body.channel
          : 'all';

      const ntfyUrl =
        typeof body.ntfyUrl === 'string' && body.ntfyUrl !== OBS_PASSWORD_MASK
          ? body.ntfyUrl
          : undefined;
      const ntfyToken =
        typeof body.ntfyToken === 'string' && body.ntfyToken !== OBS_PASSWORD_MASK
          ? body.ntfyToken
          : undefined;
      const discordWebhookUrl =
        typeof body.discordWebhookUrl === 'string' &&
        body.discordWebhookUrl !== OBS_PASSWORD_MASK
          ? body.discordWebhookUrl
          : undefined;

      if (ntfyUrl !== undefined && ntfyUrl.trim()) {
        const chk = validateNtfyUrl(ntfyUrl);
        if (!chk.ok) {
          res.status(400).json({ ok: false, error: chk.error });
          return;
        }
      }
      if (discordWebhookUrl !== undefined && discordWebhookUrl.trim()) {
        const chk = validateDiscordWebhookUrl(discordWebhookUrl);
        if (!chk.ok) {
          res.status(400).json({ ok: false, error: chk.error });
          return;
        }
      }

      const result = await ctx.queueAlerts.sendTestAlert({
        channel,
        ntfyUrl,
        ntfyToken,
        discordWebhookUrl,
        playChime: body.playChime,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- First-Run / Setup Preflight Checklist (Friends Beta) ----
  router.get('/system/preflight', async (req, res) => {
    try {
      const refresh = String(req.query.refresh ?? '') === '1';
      const skipHostProbe = String(req.query.fast ?? '') === '1';
      const preflight = await runPreflightChecks(ctx, { forceRefresh: refresh, skipHostProbe });
      res.json({ preflight });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- v7.0 Smart Storage Quota Preview, Explicit Cleanup & Online SQLite Backup ----
  router.get('/storage/quota/plan', (_req, res) => {
    res.json({
      storage: ctx.quota.getStatus(),
      plan: ctx.quota.planQuota(),
    });
  });

  router.post('/storage/quota/enforce', (_req, res) => {
    const purgeResult = ctx.quota.enforceQuota();
    res.json({
      purgeResult,
      storage: ctx.quota.getStatus(),
    });
  });

  router.get('/storage/backups', (_req, res) => {
    res.json({ backups: ctx.db.listBackups(25) });
  });

  router.post('/storage/backup', async (_req, res) => {
    try {
      const clipsDir = ctx.db.getSettings().clipsDir;
      const now = new Date();
      const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}-${String(now.getSeconds()).padStart(2, '0')}`;
      const destPath = path.join(getOutputRoot(clipsDir), 'Backups', 'Manual', `ZeroFrame-Library-${stamp}.sqlite`);
      const backup = await ctx.db.createOnlineBackup(destPath, getAppVersion());
      res.status(201).json({ backup });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- 1-Click Redacted Diagnostics ZIP Export (Friends Beta Support) ----
  router.post('/system/diagnostics/export', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { outputDir?: string; fast?: boolean };
      let safeOutputDir: string | undefined;
      if (typeof body.outputDir === 'string' && body.outputDir.trim()) {
        const requested = path.resolve(body.outputDir.trim());
        const allowedRoots = [
          path.resolve(os.tmpdir()),
          path.resolve(path.join(os.homedir(), 'Desktop')),
          path.resolve(ctx.db.getSettings().clipsDir),
          process.env.LOCALAPPDATA ? path.resolve(path.join(process.env.LOCALAPPDATA, 'ZeroFrame')) : '',
        ].filter(Boolean);
        const insideAllowed = allowedRoots.some((root) => {
          const r = root.toLowerCase();
          const t = requested.toLowerCase();
          return t === r || t.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`);
        });
        if (!insideAllowed) {
          res.status(400).json({ ok: false, error: 'Diagnostics outputDir must be inside Desktop, Clips, AppData\\ZeroFrame, or Temp.' });
          return;
        }
        safeOutputDir = requested;
      }
      const result = await exportRedactedDiagnosticsZip(ctx, {
        outputDir: safeOutputDir,
        skipHostProbe: Boolean(body.fast),
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
