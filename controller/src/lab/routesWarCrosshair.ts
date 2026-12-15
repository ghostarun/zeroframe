import fs from 'node:fs';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { isPathInsideRoot } from '../services/security.js';
import type { GameId } from '../types.js';
import {
  analyzeClipCrosshairTruth,
  listCrosshairMetrics,
  type CrosshairIO,
} from './crosshairTruth.js';
import {
  buildDeathStripPlan,
  evaluateTiltStopLoss,
  extractDeathStripFrames,
  listRecentWarRoomSnapshots,
  recordWarRoomSnapshot,
  resolveDeathStripFile,
  validateSnapshotInput,
  WAR_ROOM_GAMES,
  type FrameRunner,
} from './warRoom.js';
export interface WarCrosshairRouterOptions {
  /** Test seam: replaces the idle-priority FFmpeg frame extractor. */
  frameRunner?: FrameRunner;
  /** Test seam: replaces FFmpeg frame/audio grabbing for Crosshair Truth. */
  crosshairIO?: CrosshairIO;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseGame(q: unknown): GameId | undefined {
  return typeof q === 'string' && (WAR_ROOM_GAMES as readonly string[]).includes(q) ? (q as GameId) : undefined;
}

export function createWarCrosshairLabRouter(
  ctx: ControllerContext,
  opts: WarCrosshairRouterOptions = {},
): Router {
  const router = Router();

  // Lightweight Monitor-2 poll: one bounded match query + one COUNT + one LIMIT-10 select.
  router.get('/war-room/summary', (req: Request, res: Response) => {
    try {
      const game = parseGame(req.query.game);
      const tilt = evaluateTiltStopLoss(ctx, { game });
      const recent = listRecentWarRoomSnapshots(ctx, game, 10);
      res.json({
        game: game ?? null,
        tilt,
        latestSnapshot: recent[0] ?? null,
        paceHistory: recent,
        gameActive: ctx.gameWatcher.isGameActive(),
      });
    } catch (err) {
      res.status(500).json({ error: errMsg(err) });
    }
  });

  router.post('/war-room/snapshot', (req: Request, res: Response) => {
    let input;
    try {
      input = validateSnapshotInput((req.body ?? {}) as Record<string, unknown>);
    } catch (err) {
      res.status(400).json({ error: errMsg(err) });
      return;
    }
    try {
      const { snapshot, pace } = recordWarRoomSnapshot(ctx, input);
      res.status(201).json({ snapshot, pace, percentile: pace.percentile, paceKills: pace.paceKills, summary: pace.summary });
    } catch (err) {
      res.status(500).json({ error: errMsg(err) });
    }
  });

  router.post('/war-room/death-strip', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { clipId?: unknown; deathSec?: unknown };
    const clipId = typeof body.clipId === 'string' ? body.clipId : '';
    const deathSec = Number(body.deathSec);
    if (!clipId || !Number.isFinite(deathSec) || deathSec < 0) {
      res.status(400).json({ error: 'clipId and a non-negative deathSec are required' });
      return;
    }
    const clip = ctx.db.getClip(clipId, false);
    if (!clip) {
      res.status(404).json({ error: 'Clip not found' });
      return;
    }
    const clipsDir = ctx.db.getSettings().clipsDir;
    const plan = buildDeathStripPlan({ clipsDir, clipId, deathTimestampSec: deathSec });
    const toFrames = () =>
      plan.frames.map((f) => ({
        index: f.index,
        timestampSec: f.timestampSec,
        fileName: f.fileName,
        url: `/api/lab/war-room/death-strip/${encodeURIComponent(clipId)}/${f.fileName}`,
        path: f.path,
        ready: fs.existsSync(f.path),
      }));

    // Idle-only: never spawn FFmpeg while a game is running.
    if (ctx.gameWatcher.isGameActive()) {
      const frames = toFrames();
      if (!frames.every((f) => f.ready)) {
        res.status(202).json({ status: 'DEFERRED_GAME_ACTIVE', idleOnlyEnforced: true, clipId, deathSec, frames });
        return;
      }
      res.json({ status: 'READY', clipId, deathSec, frames });
      return;
    }
    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      res.status(404).json({ error: 'Clip media file is not available on disk' });
      return;
    }
    try {
      const result = await extractDeathStripFrames(plan, clip.file_path, opts.frameRunner);
      const frames = toFrames();
      const ok = frames.every((f) => f.ready);
      res.status(ok ? 200 : 502).json({
        status: ok ? 'READY' : 'PARTIAL',
        clipId,
        deathSec,
        extracted: result.extracted,
        cached: result.cached,
        failed: result.failed,
        frames,
      });
    } catch (err) {
      res.status(500).json({ error: errMsg(err) });
    }
  });

  router.get('/war-room/death-strip/:clipId/:fileName', (req: Request, res: Response) => {
    const clipId = String(req.params.clipId ?? '');
    const fileName = String(req.params.fileName ?? '');
    const clipsDir = ctx.db.getSettings().clipsDir;
    const target = resolveDeathStripFile(clipsDir, clipId, fileName);
    const root = path.join(clipsDir, '.zeroframe-cache', 'death-strips');
    if (!target || !isPathInsideRoot(root, target)) {
      res.status(400).json({ error: 'Invalid death-strip file name' });
      return;
    }
    if (!fs.existsSync(target)) {
      res.status(404).json({ error: 'Frame not found' });
      return;
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    fs.createReadStream(target).pipe(res);
  });

  router.get('/crosshair-truth/metrics', (req: Request, res: Response) => {
    try {
      const clipId = typeof req.query.clipId === 'string' && req.query.clipId ? req.query.clipId : undefined;
      const metrics = listCrosshairMetrics(ctx.db, clipId, 20);
      res.json({ clipId: clipId ?? null, latest: metrics[0] ?? null, metrics });
    } catch (err) {
      res.status(500).json({ error: errMsg(err) });
    }
  });

  router.post('/crosshair-truth/analyze', async (req: Request, res: Response) => {
    // STRICT OFFLINE-ONLY: refuse before doing anything else.
    if (ctx.gameWatcher.isGameActive()) {
      res.status(409).json({
        status: 'REFUSED_GAME_ACTIVE',
        error: 'Crosshair Truth is offline-only and refuses to run while a game is active.',
      });
      return;
    }
    const body = (req.body ?? {}) as { clipId?: unknown; fovDeg?: unknown };
    const clipId = typeof body.clipId === 'string' ? body.clipId : '';
    if (!clipId) {
      res.status(400).json({ error: 'clipId is required' });
      return;
    }
    const fovDeg = body.fovDeg == null ? undefined : Number(body.fovDeg);
    if (fovDeg !== undefined && !(Number.isFinite(fovDeg) && fovDeg > 0 && fovDeg < 180)) {
      res.status(400).json({ error: 'fovDeg must be between 0 and 180' });
      return;
    }
    const clip = ctx.db.getClip(clipId, false);
    if (!clip) {
      res.status(404).json({ error: 'Clip not found' });
      return;
    }
    try {
      const result = await analyzeClipCrosshairTruth({
        db: ctx.db,
        clip,
        fovDeg,
        isGameActive: () => ctx.gameWatcher.isGameActive(),
        io: opts.crosshairIO,
      });
      const code = result.status === 'REFUSED_GAME_ACTIVE' ? 409 : result.status === 'MEDIA_MISSING' ? 404 : 200;
      res.status(code).json(result);
    } catch (err) {
      res.status(500).json({ error: errMsg(err) });
    }
  });

  return router;
}
