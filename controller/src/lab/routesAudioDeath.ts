import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import express, { Router, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { getOutputRoot } from '../paths.js';
import { isPathInsideRoot } from '../services/security.js';
import { DeathCourtError, getDeathReel, listDeathReels, planDeathCourt, renderDeathCourt } from './deathCourt.js';
import { ensureLabSchema } from './labDb.js';
import { cancelLabJob, getLabJob, LabJobError, listLabJobs, startIdleLabJobAsync } from './labJobRunner.js';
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

const experimentalPreviewEnabled = () => process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW === '1';

/** Death Reel (graduated native feature) + Lab Job Runner; Sonar gated behind ZEROFRAME_EXPERIMENTAL_PREVIEW=1. */
export function createAudioDeathLabRouter(ctx: ControllerContext): Router {
  const router = Router();
  router.use(express.json({ limit: '1mb' }));
  ensureLabSchema(ctx.db);

  // Sonar (quarantined until worker_thread + verified precision)
  router.get('/sonar/events', (req, res) => {
    if (!experimentalPreviewEnabled()) {
      res.status(404).json({ error: 'Sonar is disabled (set ZEROFRAME_EXPERIMENTAL_PREVIEW=1 to preview).' });
      return;
    }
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
    if (!experimentalPreviewEnabled()) {
      res.status(404).json({ error: 'Sonar is disabled (set ZEROFRAME_EXPERIMENTAL_PREVIEW=1 to preview).' });
      return;
    }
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
      const body = (req.body ?? {}) as {
        matchId?: unknown;
        maxDurationSec?: unknown;
        selectedMarkerIds?: unknown;
        allowLonger?: unknown;
        previewOnly?: unknown;
      };
      const matchId = str(body.matchId);
      if (!matchId) {
        res.status(400).json({ error: 'matchId is required' });
        return;
      }
      const max = typeof body.maxDurationSec === 'number' ? body.maxDurationSec : undefined;
      const selectedMarkerIds = Array.isArray(body.selectedMarkerIds)
        ? body.selectedMarkerIds.map(String).filter(Boolean)
        : undefined;
      const allowLonger = body.allowLonger === true;
      const previewOnly = body.previewOnly === true;
      res.json(planDeathCourt(ctx, matchId, { maxDurationSec: max, selectedMarkerIds, allowLonger, previewOnly }));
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

  router.post('/jobs/:id/cancel', (req, res) => {
    const cancelled = cancelLabJob(req.params.id);
    res.status(cancelled ? 200 : 404).json({ ok: cancelled, id: req.params.id });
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
        const reel = reelId
          ? getDeathReel(ctx, reelId)
          : (listDeathReels(ctx, matchId)[0] ?? planDeathCourt(ctx, matchId).reel);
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
      res.status(404).json({ error: 'Rendered Death Reel video not found' });
      return;
    }
    const baseDir = getOutputRoot(ctx.db.getSettings().clipsDir);
    const allowedRoot = path.resolve(baseDir, 'death-court');
    const resolved = path.resolve(reel.output_path);
    if (!isPathInsideRoot(allowedRoot, resolved) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Death Reel video file unavailable' });
      return;
    }
    res.sendFile(resolved);
  });

  router.post('/death-court/:reelId/copy-clipboard', (req, res) => {
    const reel = getDeathReel(ctx, req.params.reelId);
    if (!reel || !reel.output_path) {
      res.status(404).json({ copied: false, error: 'Rendered Death Reel video not found' });
      return;
    }
    const baseDir = getOutputRoot(ctx.db.getSettings().clipsDir);
    const allowedRoot = path.resolve(baseDir, 'death-court');
    const resolved = path.resolve(reel.output_path);
    if (!isPathInsideRoot(allowedRoot, resolved) || !fs.existsSync(resolved)) {
      res.status(404).json({ copied: false, error: 'Death Reel video file unavailable' });
      return;
    }
    if (process.platform !== 'win32') {
      res.json({ copied: false, outputPath: resolved, error: 'Clipboard file copy is Windows-only' });
      return;
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:ZF_CLIP_PATH'],
      { env: { ...process.env, ZF_CLIP_PATH: resolved }, windowsHide: true, timeout: 8_000 },
      (err) => {
        if (err) {
          res.status(500).json({ copied: false, outputPath: resolved, error: err.message });
          return;
        }
        res.json({ copied: true, outputPath: resolved });
      },
    );
  });

  return router;
}
