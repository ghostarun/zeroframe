import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cors from 'cors';
import express, { type Express } from 'express';
import type { ControllerContext } from './context.js';
import { createCaptureRouter } from './routes/capture.js';
import { createExportsRouter } from './routes/exports.js';
import { createMediaRouter } from './routes/media.js';
import { createSystemRouter } from './routes/system.js';
import { WayfinderStore, createWayfinderRouter } from './routes/wayfinder.js';
import {
  createUniversalCaptureManager,
  createUniversalCaptureRouter,
} from './routes/universalCapture.js';
import { createAudioCuesRouter } from './routes/audioCues.js';
import { createAudioWebcamRouter, createAudioWebcamServices } from './routes/audioWebcam.js';
import { createUiProfilesRouter } from './routes/uiProfiles.js';
import { createWebcamSidecarRouter } from './routes/webcamSidecar.js';
import { createLibraryRouter } from './routes/library.js';
import { createShelfRouter } from './routes/shelf.js';
import { createBackgroundsRouter } from './routes/backgrounds.js';
import { createReelMusicRouter } from './routes/reelMusic.js';
import { createArchiveRouter } from './routes/archive.js';
import type { ListVideoDevicesFn } from './services/webcamOverlay.js';
import { createAudioDeathLabRouter } from './lab/routesAudioDeath.js';
import { createWarCrosshairLabRouter } from './lab/routesWarCrosshair.js';
import { createCoachMapReviewLabRouter } from './lab/routesCoachMapReview.js';
import { createFactorySquadLabRouter } from './lab/routesFactorySquad.js';
import { createSquadRouter } from './squad/squadRoutes.js';
import {
  createWindowsAndFpsAiRouter,
  type WindowsAndFpsAiRouterOptions,
} from './routes/windowsAndFpsAi.js';
import {
  createDiagnosticWatchRouter,
  createDiagnosticWatchService,
} from './routes/diagnosticWatch.js';
import type { DiagnosticWatchService } from './services/diagnosticWatch.js';
import { createAppImpactRouter, createAppImpactService } from './routes/appImpact.js';
import type { AppImpactService } from './services/appImpact.js';
import { listGameSpecs } from './games/gameRegistry.js';
import { extractLocalGameIconPng, isIconGameId } from './games/localGameIcons.js';
import {
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  isMutatingHttpMethod,
} from './services/security.js';

/** Private per-user cache for extracted game icons (next to the SQLite DB; never inside the repo). */
function resolveGameIconCacheDir(ctx: ControllerContext): string {
  if (process.env.ZEROFRAME_GAME_ICON_CACHE_DIR) return process.env.ZEROFRAME_GAME_ICON_CACHE_DIR;
  if (ctx.db.dbPath && ctx.db.dbPath !== ':memory:') {
    return path.join(path.dirname(ctx.db.dbPath), 'game-icons');
  }
  return path.join(os.tmpdir(), 'zeroframe-game-icons');
}

export interface CreateAppOptions {
  /** Inject Windows Integration / FPS AI services (tests: mocked registry/shortcut/PowerShell hooks). */
  windowsAndFpsAi?: WindowsAndFpsAiRouterOptions;
  /** Inject webcam device enumeration (tests). */
  listVideoDevices?: ListVideoDevicesFn;
  /** Inject Diagnostic Watch service (tests). */
  diagnosticWatch?: DiagnosticWatchService;
  /** Inject App Impact service (tests). */
  appImpact?: AppImpactService;
}

export function createApp(ctx: ControllerContext, appOpts: CreateAppOptions = {}): Express {
  const app = express();
  // Other websites must not be able to show this page inside their own and steer the player's clicks.
  app.use((_req, res, next) => {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
    next();
  });

  app.disable('x-powered-by');

  // ZF-SQ-01: Core :4410 must never serve Cloudflare-tunneled traffic (defense in depth behind ZF-01 Host guard).
  app.use((req, res, next) => {
    if (
      req.headers['cf-connecting-ip'] !== undefined ||
      req.headers['cf-ray'] !== undefined ||
      req.headers['cf-visitor'] !== undefined
    ) {
      res.status(403).json({
        error:
          'Core controller refuses tunneled Cloudflare traffic. Only the isolated Squad Hub (:4440) accepts tunnel traffic.',
      });
      return;
    }
    next();
  });

  // ZF-01: Block DNS-rebinding Host headers & untrusted cross-origin mutating requests
  app.use((req, res, next) => {
    if (!isAllowedLoopbackHostHeader(req.headers.host)) {
      res.status(403).json({
        error: 'Forbidden Host header: ZeroFrame controller accepts loopback requests only.',
      });
      return;
    }

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const secFetchSite =
      typeof req.headers['sec-fetch-site'] === 'string'
        ? req.headers['sec-fetch-site'].trim().toLowerCase()
        : '';

    if (isMutatingHttpMethod(req.method)) {
      if (originHeader && !isAllowedLoopbackOrigin(originHeader)) {
        res.status(403).json({
          error: `Cross-origin ${req.method} rejected: untrusted Origin '${originHeader}'.`,
        });
        return;
      }
      if (!originHeader && secFetchSite === 'cross-site') {
        res.status(403).json({
          error: `Cross-site ${req.method} rejected by loopback security policy.`,
        });
        return;
      }
    }

    next();
  });

  // ZF-01: Restrict CORS strictly to loopback origins
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) {
          callback(null, true);
          return;
        }
        callback(null, isAllowedLoopbackOrigin(origin));
      },
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Range', 'X-ZeroFrame-Source'],
      exposedHeaders: [
        'Content-Range',
        'Accept-Ranges',
        'Content-Length',
        'X-Filmstrip-Tiles',
        'X-Filmstrip-Tile-Width',
        'X-Filmstrip-Tile-Height',
      ],
    }),
  );

  app.use(express.json({ limit: '2mb' }));

  // Universal Capture (manual recording for any app / fullscreen or borderless game; WGC, loopback-only)
  const universalCapture = createUniversalCaptureManager(ctx);
  // Universal Capture sessions count as "game active" so background jobs pause in unsupported games too.
  ctx.gameWatcher.addExtraActiveProvider(() => universalCapture.getStatus().active === true);
  app.use('/api/capture/universal', createUniversalCaptureRouter(universalCapture));
  // Noise Gate (Mic + Discord) and Webcam Overlay config (loopback-only; must mount before /api/capture)
  app.use(
    '/api/capture/av',
    createAudioWebcamRouter(createAudioWebcamServices(ctx, { listDevices: appOpts.listVideoDevices })),
  );
  app.use('/api/audio-cues', createAudioCuesRouter(ctx));
  // v8.8.0: learned UI profiles + independent post-match sidecar webcam API (loopback-only)
  app.use('/api/ui-profiles', createUiProfilesRouter(ctx));
  app.use(
    '/api/webcam-sidecar',
    createWebcamSidecarRouter({ db: ctx.db, sidecarService: ctx.webcamSidecar, clipsDirProvider: () => ctx.getClipsDir() }),
  );
  app.use('/api/library', createLibraryRouter(ctx));
  // v10: kept and found clips as one list, and the player's own background pictures
  app.use('/api/shelf', createShelfRouter(ctx));
  app.get('/api/home/ready', (_req, res) => { res.json(ctx.homeReady.status()); });
  app.use('/api/look/backgrounds', createBackgroundsRouter(ctx));
  app.use('/api/reel-music', createReelMusicRouter(ctx));
  // v10.1.0: archived matches
  app.use('/api/archive', createArchiveRouter(ctx));
  app.use('/api/capture', createCaptureRouter(ctx));
  app.use('/api/exports', createExportsRouter(ctx));
  app.use('/api/stream', ctx.streamExtension.router);
  // Squad Hub local control plane (loopback-only; the hub itself runs in a supervised child on :4440)
  app.use('/api/squad', createSquadRouter(ctx.squad));
  // Wayfinder Spotlight (loopback-only; external LLM / curated tours drive glowing UI highlights over SSE)
  app.use('/api/wayfinder', createWayfinderRouter(new WayfinderStore(ctx.sse)));
  // Shared Game Registry (loopback-only via the ZF-01 Host guard above; read-only)
  app.get('/api/games/registry', (_req, res) => {
    res.json({ games: listGameSpecs() });
  });
  // Real local .exe game icons (loopback-only; extracted from the user's own installs, never bundled or uploaded)
  app.get('/api/games/icon/:gameId', async (req, res) => {
    const gameId = String(req.params.gameId ?? '');
    if (!isIconGameId(gameId)) {
      res.status(404).json({ error: `Unknown game '${gameId.slice(0, 40)}'.` });
      return;
    }
    try {
      const png = await extractLocalGameIconPng(gameId, resolveGameIconCacheDir(ctx), ctx.gameWatcher.isAnyGameOpen());
      if (!png) {
        res.status(404).json({ error: `${gameId} is not installed on this PC.` });
        return;
      }
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.status(200).send(png);
    } catch {
      res.status(404).json({ error: `Icon for ${gameId} unavailable.` });
    }
  });
  // Match Hero/Agent/Build + score persistence (loopback-only)
  app.patch('/api/matches/:id/meta', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const meta: { heroOrAgent?: string | null; scoreSummary?: string | null } = {};
    for (const key of ['heroOrAgent', 'scoreSummary'] as const) {
      if (!(key in body)) continue;
      const v = body[key];
      if (v !== null && typeof v !== 'string') {
        res.status(400).json({ error: `${key} must be a string or null.` });
        return;
      }
      meta[key] = v as string | null;
    }
    if (Object.keys(meta).length === 0) {
      res.status(400).json({ error: 'Provide heroOrAgent and/or scoreSummary.' });
      return;
    }
    const updated = ctx.db.updateMatchMeta(String(req.params.id), meta);
    if (!updated) {
      res.status(404).json({ error: 'Match not found.' });
      return;
    }
    res.json({
      id: updated.id,
      game: updated.game,
      heroOrAgent: updated.heroOrAgent ?? null,
      scoreSummary: updated.scoreSummary ?? null,
    });
  });
  // Graduated v7.6 features (core native studio surfaces)
  app.get('/api/lab/manifest', (_req, res) => {
    res.json({
      channel: process.env.ZEROFRAME_CHANNEL || 'stable',
      featureCount: 5,
      features: [
        { id: 1, key: 'shorts_hud_remix', name: 'Shorts 9:16 +HUD & Clip Reaction (Core Export Footer)', group: 'core_export' },
        { id: 2, key: 'match_reels', name: 'Match Reels & Death Reel Studio (Async FFmpeg Render)', group: 'audio_death' },
        { id: 3, key: 'player_telestrator', name: 'Player Telestrator & Coach Tags (Sessions Video Overlay)', group: 'coach_map_review' },
        { id: 4, key: 'tilt_stop_loss', name: 'Tilt Stop-Loss (Sessions Header Pill)', group: 'war_crosshair' },
        { id: 5, key: 'weekly_recap', name: 'Weekly Recap (Match Sidebar Modal)', group: 'factory_squad' },
      ],
    });
  });
  app.use('/api/lab', createAudioDeathLabRouter(ctx));
  app.use('/api/lab', createWarCrosshairLabRouter(ctx));
  app.use('/api/lab', createCoachMapReviewLabRouter(ctx));
  app.use('/api/lab', createFactorySquadLabRouter(ctx));
  // Windows Integration toggles + FPS Optimization AI Diagnostic Pack (loopback-only)
  app.use('/api', createWindowsAndFpsAiRouter(ctx, appOpts.windowsAndFpsAi));
  // Diagnostic Watch: Monitor Next Match / Session (zero live tax; loopback-only)
  const diagnosticWatch = appOpts.diagnosticWatch ?? createDiagnosticWatchService(ctx);
  app.use('/api/diagnostic-watch', createDiagnosticWatchRouter(ctx, diagnosticWatch));
  // App impact: which background app costs FPS (reads the FPS log, only while no game is open; loopback-only)
  app.use('/api/app-impact', createAppImpactRouter(appOpts.appImpact ?? createAppImpactService(ctx)));
  app.use('/api', createMediaRouter(ctx));
  app.use('/api', createSystemRouter(ctx, { diagnosticWatch }));

  // Serve built Clip Studio static bundle on-demand when present
  if (ctx.studioDistDir && fs.existsSync(ctx.studioDistDir)) {
    const studioDistDir = ctx.studioDistDir;
    const setNoStoreHeaders = (res: express.Response) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    };
    app.use(
      express.static(studioDistDir, {
        setHeaders(res, filePath) {
          const relPath = path.relative(studioDistDir, filePath).replace(/\\/g, '/');
          if (path.posix.basename(relPath).toLowerCase() === 'index.html') {
            setNoStoreHeaders(res);
          } else if (relPath.startsWith('assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) {
        next();
        return;
      }
      const indexHtml = path.join(studioDistDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        setNoStoreHeaders(res);
        res.sendFile(indexHtml);
        return;
      }
      next();
    });
  }

  // Fallback JSON 404 for unknown API routes
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  return app;
}
