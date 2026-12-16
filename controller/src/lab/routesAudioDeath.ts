import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { Router, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { isPathInsideRoot } from '../services/security.js';
import { DeathCourtError, getDeathReel, listDeathReels, planDeathCourt, renderDeathCourt } from './deathCourt.js';
import { ensureLabSchema } from './labDb.js';
import { getLabJob, LabJobError, listLabJobs, startIdleLabJobAsync } from './labJobRunner.js';
import { listSonarEvents, scanClipSonar, SonarError } from './sonar.js';

function fail(res: Response, e: unknown): void {
  if (e instanceof SonarError || e instanceof DeathCourtError || e instanceof LabJobError) {
    res.status(e.status).json({
      error: e.message,
      code: e.code,
      ...(e.status === 409 ? { status: 'DEFERRED' } : {}),
    });
    return;
  }
  res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

/** Sonar (#1) + Death Court (#4). Mount at /api/lab. */
export function createAudioDeathLabRouter(ctx: ControllerContext): Router {
  const router = Router();
  router.use(express.json({ limit: '1mb' }));
  ensureLabSchema(ctx.db);

  router.get('/sonar/events', (req, res) => {
    try {
      const clipId = str(req.query.clipId);
      const matchId = str(req.query.matchId);
      if (!clipId && !matchId) {
        res.status(400).json({ error: 'clipId or matchId is required' });
        return;
      }
      res.json({ events: listSonarEvents(ctx, { clipId, matchId }) });
    } catch (e) {
      fail(res, e);
    }
  });

  router.post('/sonar/scan', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { clipId?: unknown; syncMarkers?: unknown };
      const clipId = str(body.clipId);
      if (!clipId) {
        res.status(400).json({ error: 'clipId is required' });
        return;
      }
      const result = await scanClipSonar(ctx, clipId, { syncMarkers: body.syncMarkers === true });
      res.json(result);
    } catch (e) {
      fail(res, e);
    }
  });

  router.get('/death-court/reels', (req, res) => {
    try {
      const matchId = str(req.query.matchId);
      if (!matchId) {
        res.status(400).json({ error: 'matchId is required' });
        return;
      }
      res.json({ reels: listDeathReels(ctx, matchId) });
    } catch (e) {
      fail(res, e);
    }
  });

  router.post('/death-court/plan', (req, res) => {
    try {
      const body = (req.body ?? {}) as { matchId?: unknown; maxDurationSec?: unknown };
      const matchId = str(body.matchId);
      if (!matchId) {
        res.status(400).json({ error: 'matchId is required' });
        return;
      }
      const max = typeof body.maxDurationSec === 'number' ? body.maxDurationSec : undefined;
      res.json(planDeathCourt(ctx, matchId, max));
    } catch (e) {
      fail(res, e);
    }
  });

  router.get('/jobs', (_req, res) => {
    res.json({ jobs: listLabJobs() });
  });

  router.get('/jobs/:id', (req, res) => {
    const job = getLabJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Lab job not found' });
      return;
    }
    res.json({ job });
  });

  router.post('/death-court/render', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { matchId?: unknown; reelId?: unknown; async?: unknown };
      const matchId = str(body.matchId);
      if (!matchId) {
        res.status(400).json({ error: 'matchId is required' });
        return;
      }
      const reelId = str(body.reelId);
      if (body.async === true || String(req.query.async) === '1') {
        const reel = reelId ? getDeathReel(ctx, reelId) : (listDeathReels(ctx, matchId)[0] ?? planDeathCourt(ctx, matchId).reel);
        if (!reel || reel.match_id !== matchId) {
          res.status(404).json({ error: 'Reel not found' });
          return;
        }
        const job = startIdleLabJobAsync(ctx, 'death_court', reel.id, async (signal, trackChild) => {
          await renderDeathCourt(ctx, matchId, reel.id, { signal, trackChild });
        });
        res.status(202).json({ accepted: true, job, reel });
        return;
      }
      const reel = await renderDeathCourt(ctx, matchId, reelId);
      res.status(reel.status === 'failed' ? 500 : 200).json({ reel });
    } catch (e) {
      fail(res, e);
    }
  });

  router.get('/death-court/:reelId/video', (req, res) => {
    const reel = getDeathReel(ctx, req.params.reelId);
    if (!reel || !reel.output_path) {
      res.status(404).json({ error: 'Rendered Death Court video not found' });
      return;
    }
    const baseDir = ctx.db.getSettings().clipsDir || os.tmpdir();
    const allowedRoot = path.resolve(baseDir, 'death-court');
    const resolved = path.resolve(reel.output_path);
    if (!isPathInsideRoot(allowedRoot, resolved) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Death Court video file unavailable' });
      return;
    }
    res.sendFile(resolved);
  });

  return router;
}
