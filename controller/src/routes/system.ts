import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { loadBenchmarkVerdicts } from '../services/benchmarks.js';
import {
  OBS_PASSWORD_MASK,
  sanitizeSettingsForApi,
  validateObsWsUrl,
  validateSrtHost,
  validateStreamKitUrl,
} from '../services/security.js';
import { MAX_STREAMKIT_TIMEOUT_MS } from '../services/streamKitBridge.js';
import type { ZeroFrameSettings } from '../types.js';

export function createSystemRouter(ctx: ControllerContext): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    res.json({
      ok: true,
      service: 'zeroframe-controller',
      version: '4.0.0',
      uptimeSec: Number(process.uptime().toFixed(2)),
      memoryRssMb: rssMb,
      timestamp: new Date().toISOString(),
    });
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

  // ZF-01: Redact plaintext obsWsPassword; return obsWsPasswordSet + masked placeholder
  router.get('/settings', (_req, res) => {
    res.json({ settings: sanitizeSettingsForApi(ctx.db.getSettings()) });
  });

  const handleUpdateSettings = (req: Request, res: Response) => {
    const rawPatch = (req.body ?? {}) as Partial<ZeroFrameSettings> & {
      allowExternalSrt?: boolean;
    };
    const patch: Partial<ZeroFrameSettings> = { ...rawPatch };

    // Never persist the synthetic read-only indicator or masked placeholder over real secret
    delete patch.obsWsPasswordSet;
    if (patch.obsWsPassword === OBS_PASSWORD_MASK) {
      delete patch.obsWsPassword;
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
    const purgeResult = ctx.quota.enforceQuota();
    const safeSettings = sanitizeSettingsForApi(updated);
    ctx.sse.broadcast('settings.updated', { settings: safeSettings });
    res.json({ settings: safeSettings, purgeResult });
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
    const force = String(req.query.force) === 'true' || Boolean(req.body?.force);
    const result = ctx.db.seedDemoData(force);
    ctx.sse.broadcast('demo.seeded', result);
    res.json(result);
  });

  // Cached binary paths so /api/system/setup-check never blocks the Node event loop
  let cachedBinaries: { ffmpegPath: string | null; ffprobePath: string | null; obsPath: string | null; checkedAt: number } | null = null;

  // Real local machine setup diagnostics (zero mock data)
  router.get('/system/setup-check', async (_req, res) => {
    const now = Date.now();
    if (!cachedBinaries || now - cachedBinaries.checkedAt > 30_000) {
      const findBinary = (name: string): string | null => {
        try {
          const out = execFileSync('where', [name], { encoding: 'utf8', timeout: 2500 });
          const first = out
            .split(/\r?\n/)
            .map((s) => s.trim())
            .find((s) => s && fs.existsSync(s));
          return first ?? null;
        } catch {
          return null;
        }
      };

      const obsCandidates = [
        'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe',
        'C:\\Program Files (x86)\\obs-studio\\bin\\64bit\\obs64.exe',
        'C:\\Program Files (x86)\\Steam\\steamapps\\common\\OBS Studio\\bin\\64bit\\obs64.exe',
        path.join(os.homedir(), 'scoop', 'apps', 'obs-studio', 'current', 'bin', '64bit', 'obs64.exe'),
        'G:\\dev\\scoop\\apps\\obs-studio\\current\\bin\\64bit\\obs64.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'obs-studio', 'bin', '64bit', 'obs64.exe'),
      ];
      cachedBinaries = {
        ffmpegPath: findBinary('ffmpeg'),
        ffprobePath: findBinary('ffprobe'),
        obsPath: obsCandidates.find((p) => p && fs.existsSync(p)) ?? null,
        checkedAt: now,
      };
    }

    const { ffmpegPath, ffprobePath, obsPath } = cachedBinaries;
    const appDataObs = path.join(process.env.APPDATA || '', 'obs-studio', 'basic', 'profiles', 'ZeroFrame-Competitive', 'basic.ini');
    const obsProfileInstalled = fs.existsSync(appDataObs);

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

    res.json({
      ffmpegPath,
      ffprobePath,
      obsPath,
      obsRunning,
      obsWebsocketEnabled,
      obsWebsocketPort,
      obsLastError: backendStatus.lastError ?? null,
      obsConnected: backendStatus.connected,
      obsProfileInstalled,
      clipsDir,
      clipsOnDiskCount,
      overwatchRunning: gameWatcher.activeGame === 'overwatch2',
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

  // One-click Zero-FPS-Loss optimizer: disables OBS preview in user.ini/basic.ini, enforces NVENC P1/bf=0, and stops dual-output overlap
  router.post('/system/fps-guard/optimize', async (_req, res) => {
    const actions: string[] = [];
    try {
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
          }
          fs.writeFileSync(iniPath, txt, 'utf8');
          actions.push(`Set PreviewEnabled=false in ${path.basename(iniPath)}`);
        }
      }

      // 2. Enforce NVENC P1 + bf=0 + lookahead=false + aq=false in recordEncoder.json
      const encPath = path.join(
        obsDir,
        'basic',
        'profiles',
        'ZeroFrame-Competitive',
        'recordEncoder.json',
      );
      if (fs.existsSync(encPath)) {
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

  // One-click writer for real zero-FPS-loss OBS NVENC HEVC profile
  router.post('/system/install-obs-profile', (_req, res) => {
    try {
      const appData = process.env.APPDATA;
      if (!appData) {
        res.status(500).json({ error: 'APPDATA environment variable is not available.' });
        return;
      }
      const zeroframeRoot = ctx.benchDir ? path.resolve(ctx.benchDir, '..') : process.cwd();
      const srcProfileDir = path.join(zeroframeRoot, 'profiles', 'ZeroFrame-Competitive');
      const srcSceneFile = path.join(zeroframeRoot, 'profiles', 'scenes', 'ZeroFrame-OW2.json');

      const destProfileDir = path.join(appData, 'obs-studio', 'basic', 'profiles', 'ZeroFrame-Competitive');
      const destScenesDir = path.join(appData, 'obs-studio', 'basic', 'scenes');
      fs.mkdirSync(destProfileDir, { recursive: true });
      fs.mkdirSync(destScenesDir, { recursive: true });

      const clipsDir = ctx.db.getSettings().clipsDir;
      fs.mkdirSync(clipsDir, { recursive: true });

      const copied: string[] = [];
      for (const fname of ['basic.ini', 'recordEncoder.json']) {
        const src = path.join(srcProfileDir, fname);
        if (fs.existsSync(src)) {
          let content = fs.readFileSync(src, 'utf8');
          if (fname === 'basic.ini') {
            const normalizedClips = clipsDir.replace(/\\/g, '/');
            content = content.replace(/^RecFilePath=.*$/m, `RecFilePath=${normalizedClips}`);
          }
          const dst = path.join(destProfileDir, fname);
          fs.writeFileSync(dst, content, 'utf8');
          copied.push(dst);
        }
      }

      if (fs.existsSync(srcSceneFile)) {
        const dstScene = path.join(destScenesDir, 'ZeroFrame-OW2.json');
        fs.copyFileSync(srcSceneFile, dstScene);
        copied.push(dstScene);
      }

      res.json({
        ok: true,
        profileName: 'ZeroFrame-Competitive',
        profileDir: destProfileDir,
        copied,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
