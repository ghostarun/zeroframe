import fs from 'node:fs';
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
import { createAudioDeathLabRouter } from './lab/routesAudioDeath.js';
import { createWarCrosshairLabRouter } from './lab/routesWarCrosshair.js';
import { createCoachMapReviewLabRouter } from './lab/routesCoachMapReview.js';
import { createFactorySquadLabRouter } from './lab/routesFactorySquad.js';
import { createSquadRouter } from './squad/squadRoutes.js';
import { listGameSpecs } from './games/gameRegistry.js';
import {
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  isMutatingHttpMethod,
} from './services/security.js';

export function createApp(ctx: ControllerContext): Express {
  const app = express();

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
  app.use('/api/capture/universal', createUniversalCaptureRouter(createUniversalCaptureManager(ctx)));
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
  app.use('/api', createMediaRouter(ctx));
  app.use('/api', createSystemRouter(ctx));

  // Serve built Clip Studio static bundle on-demand when present
  if (ctx.studioDistDir && fs.existsSync(ctx.studioDistDir)) {
    app.use(express.static(ctx.studioDistDir));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) {
        next();
        return;
      }
      const indexHtml = path.join(ctx.studioDistDir!, 'index.html');
      if (fs.existsSync(indexHtml)) {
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
