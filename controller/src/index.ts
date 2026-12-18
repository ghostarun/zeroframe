import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { launchDetachedWindowsApp } from './services/detachedLaunch.js';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApp } from './app.js';
import type { CaptureBackend } from './capture/backend.js';
import { MockCaptureBackend } from './capture/mockBackend.js';
import { ObsWebsocketBackend } from './capture/obsBackend.js';
import { ResilientBackendProxy } from './capture/resilientBackend.js';
import { ControllerContext } from './context.js';
import { ZeroFrameDB } from './db.js';
import { isLibraryReadOnly } from './paths.js';
import { findObsExecutablePath } from './services/diagnostics.js';
import { MediaProbeService } from './services/mediaProbe.js';
import { getAppVersion } from './version.js';

const execFileAsync = promisify(execFile);

// Global resilience guards (B2): log unexpected async/runtime errors instead of silently crashing Node mid-match
process.on('unhandledRejection', (reason) => {
  console.error('[ZeroFrame][UnhandledRejection]', reason instanceof Error ? reason.stack || reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[ZeroFrame][UncaughtException]', err?.stack || err?.message || err);
});

async function main(): Promise<void> {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const controllerRoot = fs.existsSync(path.resolve(currentDir, '..', '..', 'package.json'))
    ? path.resolve(currentDir, '..', '..')
    : path.resolve(currentDir, '..');
  const zeroframeRoot = path.resolve(controllerRoot, '..');

  // Single-instance guard: bind the HTTP port FIRST (before DB/OBS). A second controller exits with code 1.
  const host = process.env.ZEROFRAME_HOST || '127.0.0.1';
  const port = Number(process.env.ZEROFRAME_PORT || 4410);
  const bootApp = express();
  const server: http.Server = http.createServer(bootApp);
  await new Promise<void>((resolve) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.error(
          `[ZeroFrame] Port ${host}:${port} is already in use — another ZeroFrame controller is probably running. Exiting without touching OBS.`,
        );
      } else {
        console.error(`[ZeroFrame] Failed to bind ${host}:${port}:`, err.message);
      }
      process.exit(1);
    });
    server.listen(port, host, () => resolve());
  });
  // Placeholder until the real app is mounted (requests during boot get 503, not a hang).
  let realApp: express.Express | null = null;
  bootApp.use((req, res, next) => {
    if (realApp) return realApp(req, res, next);
    res.status(503).json({ error: 'ZeroFrame controller is starting.' });
  });

  const dbPath =
    process.env.ZEROFRAME_DB_PATH || path.join(controllerRoot, 'data', 'zeroframe.sqlite');
  const db = new ZeroFrameDB(dbPath);
  const settings = db.getSettings();
  const mediaProbe = new MediaProbeService();

  if (String(process.env.SEED_DEMO).toLowerCase() === 'true') {
    const res = db.seedDemoData(false);
    console.log(`[ZeroFrame] Demo seed check: seeded=${res.seeded}`, res.counts);
  } else {
    // Strip any old synthetic demo clips whose files do not exist on disk
    for (const c of db.listClips({ limit: 500 })) {
      if (c.id.startsWith('clip_demo_') && (!c.file_path || !fs.existsSync(c.file_path))) {
        db.deleteClip(c.id);
      }
    }
  }

  let backend: CaptureBackend;
  const requestedBackend = (process.env.ZEROFRAME_BACKEND || 'auto').toLowerCase();

  if (requestedBackend === 'mock') {
    backend = new MockCaptureBackend({
      clipsDir: settings.clipsDir,
      replaySeconds: settings.replaySeconds,
      initialMode: settings.mode,
    });
    await backend.connect();
    console.log('[ZeroFrame] Capture backend: MockCaptureBackend (explicit ZEROFRAME_BACKEND=mock)');
  } else {
    const obsBackend = new ObsWebsocketBackend({
      wsUrl: settings.obsWsUrl,
      wsPassword: settings.obsWsPassword,
      replaySeconds: settings.replaySeconds,
      initialMode: settings.mode,
      lanSrtHost: settings.lanSrtHost,
      lanSrtPort: settings.lanSrtPort,
      mediaProbe,
    });
    obsBackend.setPreferredRecordingFormat(settings.recordingFormat ?? 'mkv');
    const proxy = new ResilientBackendProxy({
      primary: obsBackend,
      // In full_match mode, wait for MatchDetector to confirm a live match instead of recording menu/queue on connect
      initialMode: settings.mode === 'full_match' ? undefined : settings.mode,
      initialRetryDelayMs: 2000,
      maxRetryDelayMs: 10_000,
    });
    await proxy.connect();
    backend = proxy;
    const initialStatus = await backend.getStatus();
    if (initialStatus.connected) {
      console.log(`[ZeroFrame] Capture backend: Connected to OBS WebSocket at ${settings.obsWsUrl}`);
      // Ensure full_match mode starts in true 0%-GPU idle standby (NEVER touch live OBS outputs in Canary read-only mode!)
      if (!isLibraryReadOnly() && settings.mode === 'full_match' && (initialStatus.replayBufferActive || initialStatus.recordingActive)) {
        await obsBackend.enterIdleStandby().catch(() => {});
        console.log('[ZeroFrame] Cleared leftover OBS Replay Buffer / Recording into 0%-GPU idle standby.');
      }
    } else {
      console.log(
        `[ZeroFrame] OBS WebSocket not running yet at ${settings.obsWsUrl}. ResilientBackendProxy armed (auto-reconnecting on 2s->10s backoff as soon as OBS launches).`,
      );
      if (!isLibraryReadOnly() && settings.autoStartObs && process.platform === 'win32') {
        const obsPath = findObsExecutablePath();
        if (obsPath) {
          void (async () => {
            try {
              const { stdout } = await execFileAsync(
                'tasklist.exe',
                ['/FI', 'IMAGENAME eq obs64.exe', '/NH'],
                { timeout: 3000, windowsHide: true },
              );
              if (/obs64\.exe/i.test(String(stdout ?? ''))) return;
              // Launch OBS OUTSIDE ZeroFrame's kill-on-close job so quitting ZeroFrame never hard-kills it
              // (OBS 32+ then blocks on "Crash Detected / Safe Mode" with the WebSocket off → "Needs OBS").
              const how = await launchDetachedWindowsApp(obsPath, ['--minimize-to-tray', '--disable-shutdown-check']);
              console.log(`[ZeroFrame] OBS launched via ${how}.`);
              console.log(`[ZeroFrame] Auto-started OBS Studio in tray (${obsPath}).`);
              // Retry OBS WebSocket connection cleanly while OBS finishes initializing
              for (let attempt = 1; attempt <= 4; attempt += 1) {
                await new Promise((resolve) => setTimeout(resolve, 2500));
                const st = await proxy.getStatus().catch(() => null);
                if (st?.connected) break;
                await proxy.connect().catch(() => {});
              }
            } catch (err) {
              console.warn('[ZeroFrame] Auto-start OBS skipped:', err instanceof Error ? err.message : String(err));
            }
          })();
        }
      }
    }
  }

  const studioDistDir = path.join(zeroframeRoot, 'studio', 'dist');
  const benchDir = path.join(zeroframeRoot, 'bench');
  const scannerScriptPath = path.join(zeroframeRoot, 'scanner', 'ow2_killfeed_scanner.py');

  const ctx = new ControllerContext({
    db,
    backend,
    benchDir,
    studioDistDir,
    scannerScriptPath,
    ocrWorkerScriptPath: path.join(zeroframeRoot, 'scripts', 'ow2-ocr-worker.ps1'),
    enableMatchDetector: true,
    mediaProbe,
    gameWatcherOptions: {
      autoStartPolling: settings.gameWatcherEnabled ?? true,
    },
  });

  await ctx.streamExtension.initIfEnabled();
  ctx.squad.resumePersisted();

  realApp = createApp(ctx);
  {
    const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
    console.log(`[ZeroFrame] v${getAppVersion()} Controller daemon listening at http://${host}:${port} (RSS ${rssMb} MB)`);
    console.log(
      `[ZeroFrame] Studio UI hosting: ${fs.existsSync(studioDistDir) ? studioDistDir : 'not built yet (API-only mode)'}`,
    );
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[ZeroFrame] Shutting down cleanly...');
    try {
      await ctx.streamExtension.dispose();
    } catch {
      // ignore
    }
    try {
      // Graceful Squad Hub child + cloudflared shutdown before the core exits.
      await ctx.squad.dispose();
    } catch {
      // ignore
    }
    try {
      const stoppable = backend as unknown as { stopZeroFrameStartedOutputs?: () => Promise<void> };
      if (typeof stoppable.stopZeroFrameStartedOutputs === 'function') {
        await stoppable.stopZeroFrameStartedOutputs();
      }
    } catch {
      // ignore
    }
    ctx.dispose();
    await backend.disconnect().catch(() => {});
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 1500);
      t.unref?.();
      server.close(() => {
        clearTimeout(t);
        resolve();
      });
    });
    db.close();
    process.exit(0);
  };

  ctx.requestShutdown = shutdown;

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main().catch((err) => {
  console.error('[ZeroFrame] Fatal startup error:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
