import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express, { type Express } from 'express';
import type { ControllerContext } from './context.js';
import { createCaptureRouter } from './routes/capture.js';
import { createExportsRouter } from './routes/exports.js';
import { createMediaRouter } from './routes/media.js';
import { createSystemRouter } from './routes/system.js';
import { createAudioDeathLabRouter } from './lab/routesAudioDeath.js';
import { createCommsLedgerLabRouter } from './lab/routesCommsLedger.js';
import { createWarCrosshairLabRouter } from './lab/routesWarCrosshair.js';
import { createCoachMapReviewLabRouter } from './lab/routesCoachMapReview.js';
import { createFactorySquadLabRouter } from './lab/routesFactorySquad.js';
import {
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  isMutatingHttpMethod,
} from './services/security.js';

export function createApp(ctx: ControllerContext): Express {
  const app = express();

  app.disable('x-powered-by');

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

  app.use('/api/capture', createCaptureRouter(ctx));
  app.use('/api/exports', createExportsRouter(ctx));
  app.use('/api/stream', ctx.streamExtension.router);
  // Native Canary Features (graduated from Lab into core app surfaces; preview shells gated behind ZEROFRAME_EXPERIMENTAL_PREVIEW=1)
  app.get('/api/lab/manifest', (_req, res) => {
    res.json({
      branch: 'exp/hallucination',
      channel: process.env.ZEROFRAME_CHANNEL || 'stable',
      experimentalPreviewEnabled: process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW === '1',
      featureCount: 5,
      features: [
        { id: 1, key: 'shorts_hud_remix', name: 'Shorts 9:16 +HUD & Comedy Trim (Core Export Footer)', group: 'core_export' },
        { id: 2, key: 'death_reel', name: 'Death Reel (Match Sidebar Picker & Async Render)', group: 'audio_death' },
        { id: 3, key: 'player_telestrator', name: 'Player Telestrator & Coach Tags (Sessions Video Overlay)', group: 'coach_map_review' },
        { id: 4, key: 'tilt_stop_loss', name: 'Tilt Stop-Loss (Sessions Header Pill)', group: 'war_crosshair' },
        { id: 5, key: 'weekly_recap', name: 'Weekly Recap (Match Sidebar Modal)', group: 'factory_squad' },
      ],
    });
  });
  app.use('/api/lab', createAudioDeathLabRouter(ctx));
  app.use('/api/lab', createCommsLedgerLabRouter(ctx));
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
