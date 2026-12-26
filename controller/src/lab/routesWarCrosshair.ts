import fs from 'node:fs';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { getCacheRoot } from '../paths.js';
import { isPathInsideRoot } from '../services/security.js';
import type { GameId } from '../types.js';
import {
  buildDeathStripPlan,
  evaluateTiltStopLoss,
  extractDeathStripFrames,
  filterSessionMatches,
  resolveDeathStripFile,
  TILT_SESSION_WINDOW_MS,
  WAR_ROOM_GAMES,
  type FrameRunner,
} from './warRoom.js';

export interface WarCrosshairRouterOptions {
  /** Test seam: replaces the idle-priority FFmpeg frame extractor. */
  frameRunner?: FrameRunner;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseGame(q: unknown): GameId | undefined {
  return typeof q === 'string' && (WAR_ROOM_GAMES as readonly string[]).includes(q) ? (q as GameId) : undefined;
}

/** Tilt Stop-Loss (graduated native header chip) + Death Strip thumbnails for Death Reel picker. */
export function createWarCrosshairLabRouter(
  ctx: ControllerContext,
  opts: WarCrosshairRouterOptions = {},
): Router {
  const router = Router();

  router.get('/war-room/summary', (req: Request, res: Response) => {
    try {
      const nowMs = Date.now();
      const explicitGame = parseGame(req.query.game);
      // Auto-resolve: explicit -> active running game -> game of the latest match IN THIS SESSION (last 4h).
      // A stale streak from another game / days ago must never surface while a different game is running.
      const activeGame = (ctx.gameWatcher.getStatus().activeGame ?? null) as GameId | null;
      const latestSessionMatch = filterSessionMatches(ctx.db.listMatches({ limit: 5 }), nowMs)[0];
      const latestMatchGame = (latestSessionMatch?.game ?? undefined) as GameId | undefined;
      const resolvedGame = explicitGame ?? activeGame ?? latestMatchGame;
      const tilt = evaluateTiltStopLoss(ctx, { game: resolvedGame, nowMs });
      const byGame: Record<string, ReturnType<typeof evaluateTiltStopLoss>> = {};
      for (const g of ['overwatch2', 'valorant', 'the_finals'] as const) {
        // While a game is active, only that game's session streak is relevant.
        if (activeGame && !explicitGame && g !== activeGame) continue;
        const t = evaluateTiltStopLoss(ctx, { game: g, nowMs });
        if (t.matchesConsidered > 0) byGame[g] = t;
      }
      res.json({
        game: resolvedGame ?? null,
        tilt,
        byGame,
        gameActive: ctx.gameWatcher.isGameActive(),
        activeGame,
        sessionWindowHours: TILT_SESSION_WINDOW_MS / 3_600_000,
      });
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

    if (ctx.gameWatcher.isBackgroundBlocked()) {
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
      const blocked = () => ctx.gameWatcher.isBackgroundBlocked();
      const result = await extractDeathStripFrames(plan, clip.file_path, opts.frameRunner, blocked);
      const frames = toFrames();
      const ok = frames.every((f) => f.ready);
      if (!ok && blocked()) {
        res.status(202).json({ status: 'DEFERRED_GAME_ACTIVE', idleOnlyEnforced: true, clipId, deathSec, frames });
        return;
      }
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
    const root = path.join(getCacheRoot(clipsDir), 'death-strips');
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

  return router;
}
