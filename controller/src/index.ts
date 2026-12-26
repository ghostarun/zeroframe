import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import type { CaptureBackend } from './capture/backend.js';
import { MockCaptureBackend } from './capture/mockBackend.js';
import { ObsWebsocketBackend } from './capture/obsBackend.js';
import { ResilientBackendProxy } from './capture/resilientBackend.js';
import { ControllerContext } from './context.js';
import { isLibraryReadOnly } from './paths.js';
import { openLibrary, startLibraryCopies } from './services/libraryFile.js';
import { MediaProbeService } from './services/mediaProbe.js';
import { ObsLauncherService } from './services/obsLauncher.js';
import { getAppVersion } from './version.js';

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
  const { db, notice: libraryNotice } = openLibrary(dbPath, getAppVersion());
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
  let obsLauncher: ObsLauncherService | undefined;
  /** Runs once everything that reacts to a connection exists. */
  let connectBackend: () => Promise<void>;
  const requestedBackend = (process.env.ZEROFRAME_BACKEND || 'auto').toLowerCase();

  if (requestedBackend === 'mock') {
    backend = new MockCaptureBackend({
      clipsDir: settings.clipsDir,
      replaySeconds: settings.replaySeconds,
      initialMode: settings.mode,
    });
    const mock = backend;
    connectBackend = async () => {
      await mock.connect();
      console.log('[ZeroFrame] Capture backend: MockCaptureBackend (explicit ZEROFRAME_BACKEND=mock)');
    };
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
    backend = proxy;
    const canLaunch = !isLibraryReadOnly() && process.platform === 'win32';
    const launcher = new ObsLauncherService({
      isAutoStartEnabled: () => db.isOpen() && Boolean(db.getSettings().autoStartObs),
      canLaunch: () => canLaunch,
      wsPassword: () => (db.isOpen() ? db.getSettings().obsWsPassword : undefined),
      passwordRefused: () => proxy.isPasswordRefused(),
      log: (message, meta) => console.log(`[ZeroFrame][OBS] ${message}`, meta ? JSON.stringify(meta) : ''),
      // OBS needs a few seconds to load; after these the proxy's own retry takes over.
      onLaunched: () => {
        for (const delayMs of [2500, 5000, 8000, 12_000]) {
          setTimeout(() => {
            void proxy.getStatus().then((st) => (st.connected ? undefined : proxy.connect()), () => undefined).catch(() => {});
          }, delayMs).unref?.();
        }
      },
    });
    obsLauncher = launcher;
    connectBackend = async () => {
      await proxy.connect();
      const initialStatus = await proxy.getStatus();
      if (initialStatus.connected) {
        console.log(`[ZeroFrame] Capture backend: Connected to OBS WebSocket at ${settings.obsWsUrl}`);
        return;
      }
      console.log(
        `[ZeroFrame] OBS WebSocket not running yet at ${settings.obsWsUrl}. ResilientBackendProxy armed (auto-reconnecting on 2s->10s backoff as soon as OBS launches).`,
      );
      if (canLaunch && settings.autoStartObs) await launcher.launchNow({ reason: 'ZeroFrame started' });
    };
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
    obsLauncher,
    gameWatcherOptions: {
      autoStartPolling: true, // also with detection off: background work has to know about an open game
    },
  });

  ctx.libraryNotice = libraryNotice;
  const stopLibraryCopies = isLibraryReadOnly() ? () => {} : startLibraryCopies(db, () => ctx.gameWatcher.isBackgroundBlocked());

  await ctx.streamExtension.initIfEnabled();
  ctx.squad.resumePersisted();
  ctx.archive.start();
  // The second one is for timing tests on a copy of the library with its own cache.
  if (!isLibraryReadOnly() || process.env.ZEROFRAME_HOME_READY === '1') ctx.startHomeReady();

  realApp = createApp(ctx);
  // Not awaited: an OBS that is slow or stuck must not keep the window on "starting". The context above is already
  // listening, so a match that is running right now is picked up the moment OBS answers.
  void connectBackend().catch((err) => {
    console.warn('[ZeroFrame] Capture backend:', err instanceof Error ? err.message : String(err));
  });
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
    // First, while everything still works: the running match is stopped, filed and finished.
    try {
      if (!(await ctx.shutdownRecording())) {
        console.warn('[ZeroFrame] OBS is still recording, so ZeroFrame stays open. Ask again to close it anyway.');
        shuttingDown = false;
        return;
      }
    } catch (err) {
      console.warn('[ZeroFrame] Recording shutdown:', err instanceof Error ? err.message : String(err));
    }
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
    stopLibraryCopies();
    obsLauncher?.dispose();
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

  let signalled = false;
  const onSignal = () => {
    // Asked twice: leave the recording to OBS. The next start takes it over.
    void (signalled ? ctx.prepareShutdown({ leaveRecording: true }) : Promise.resolve()).then(shutdown);
    signalled = true;
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

void main().catch((err) => {
  console.error('[ZeroFrame] Fatal startup error:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
