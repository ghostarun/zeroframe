// v10 clips shelf, mounted at `/api/shelf`. The rules are in ../shelf.ts; here is what touches files, events and HTTP.
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { deleteLabRowsForClip } from '../lab/labDb.js';
import { isLibraryReadOnly } from '../paths.js';
import { RestoreError, moveFailure, moveToDeleted, pruneDeletedMedia, restoreDeletedMedia } from '../services/deletedMedia.js';
import { isMediaLocked } from '../services/mediaLock.js';
import { cleanupClipDerivedArtifacts } from '../services/quota.js';
import {
  ShelfError,
  autonameShelf,
  countShelf,
  dropFromShelf,
  keepOnShelf,
  listShelf,
  patchShelfClip,
  undoOnShelf,
  unkeepOnShelf,
  type ShelfClip,
  type ShelfKeepItem,
} from '../shelf.js';

const MAX_ITEMS = 1000;

function readIds(body: unknown): string[] {
  const ids = (body as { ids?: unknown } | undefined)?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_ITEMS || !ids.every((id) => typeof id === 'string' && id)) {
    throw new ShelfError(400, 'bad_request', `ids must be a list of 1 to ${MAX_ITEMS} clip ids.`);
  }
  return [...new Set(ids as string[])];
}

export function createShelfRouter(ctx: ControllerContext): Router {
  const router = Router();

  const handle = (work: (req: Request, res: Response) => void | Promise<void>) => async (req: Request, res: Response): Promise<void> => {
    try {
      await work(req, res);
    } catch (err) {
      if (err instanceof ShelfError || err instanceof RestoreError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      console.warn('[ZeroFrame][Shelf]', err instanceof Error ? err.stack : err);
      res.status(500).json({ error: 'The clips could not be read or changed. Try again.', code: 'failed' });
    }
  };

  /** Other windows read the shelf again; what cleanup protects changed as well. */
  const changed = (what: string, clips: ShelfClip[] = []): void => {
    ctx.quota.invalidateCache();
    ctx.sse.broadcast('shelf.updated', { change: what, ids: clips.map((c) => c.id) });
  };

  const refuseReadOnly = (): void => {
    if (isLibraryReadOnly()) {
      throw new ShelfError(403, 'canary_read_only', 'This copy of ZeroFrame is read-only, so video files cannot be deleted or brought back.');
    }
  };

  /** Same as deleting a video by hand: the file waits in the deleted folder and can come back for 7 days. */
  const deleteFile = async (clipId: string): Promise<string> => {
    const clip = ctx.db.getClip(clipId, false);
    if (!clip || clip.source_type === 'segment') throw new ShelfError(404, 'gone', 'This clip is not there any more.');
    if (clip.file_path && isMediaLocked(clip.file_path)) {
      throw new ShelfError(409, 'file_locked', 'The file is in use. Try again in a moment.');
    }
    const clipsDir = ctx.db.getSettings().clipsDir;
    let deletedId: string;
    try {
      deletedId = (await moveToDeleted(ctx.db, clipsDir, { kind: 'clip', matchId: clip.match_id ?? null, title: clip.title, clips: [clip] })).id;
    } catch (err) {
      const { code, error } = moveFailure(err, 'It was not deleted.');
      throw new ShelfError(409, code, error);
    }
    cleanupClipDerivedArtifacts(clipsDir, clip);
    deleteLabRowsForClip(ctx.db, clip.id);
    ctx.db.deleteClip(clip.id);
    return deletedId;
  };

  const restoreFile = async (id: string): Promise<void> => {
    const back = await restoreDeletedMedia(ctx.db, ctx.db.getSettings().clipsDir, id);
    for (const clipId of back.clipIds) ctx.sse.broadcast('clip.updated', { clip: ctx.db.getClip(clipId) });
  };

  router.get('/', handle((req, res) => {
    const { state, matchId, deaths, limit } = req.query;
    if (state !== undefined && state !== '' && state !== 'new' && state !== 'kept' && state !== 'all') {
      throw new ShelfError(400, 'bad_request', "state must be 'new', 'kept' or 'all'.");
    }
    const max = limit === undefined || limit === '' ? undefined : Number(limit);
    if (max !== undefined && !(Number.isInteger(max) && max >= 0)) throw new ShelfError(400, 'bad_request', 'limit must be a whole number.');
    res.json({
      clips: listShelf(ctx.db, {
        state: state || 'all',
        matchId: typeof matchId === 'string' && matchId ? matchId : undefined,
        deaths: deaths === '1' || deaths === 'true',
        limit: max,
      }),
    });
  }));

  router.get('/counts', handle((_req, res) => {
    res.json(countShelf(ctx.db));
  }));

  router.post('/keep', handle((req, res) => {
    const items: unknown = req.body?.items;
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS || items.some((i) => !i || typeof i !== 'object')) {
      throw new ShelfError(400, 'bad_request', `items must be a list of 1 to ${MAX_ITEMS} clips.`);
    }
    const clips = keepOnShelf(ctx.db, items as ShelfKeepItem[]);
    changed('keep', clips);
    res.json({ clips });
  }));

  router.post('/unkeep', handle((req, res) => {
    const result = unkeepOnShelf(ctx.db, readIds(req.body));
    changed('unkeep', result.clips);
    res.json(result);
  }));

  router.post('/drop', handle(async (req, res) => {
    const ids = readIds(req.body);
    const files = ids.filter((id) => id.startsWith('f:')).map((id) => id.slice(2));
    const deleted: string[] = [];
    if (files.length > 0) {
      refuseReadOnly();
      pruneDeletedMedia(ctx.db.getSettings().clipsDir);
    }
    let undo: string;
    try {
      for (const clipId of files) deleted.push(await deleteFile(clipId));
      undo = dropFromShelf(ctx.db, ids, deleted);
    } catch (err) {
      // All or nothing: files that already went come back.
      for (const id of deleted) await restoreFile(id).catch(() => undefined);
      throw err;
    }
    changed('drop');
    if (files.length > 0) ctx.sse.broadcast('clip.deleted', { clipIds: files });
    res.json({ undo });
  }));

  router.post('/undo', handle(async (req, res) => {
    const token: unknown = req.body?.undo;
    if (typeof token !== 'string' || !token) throw new ShelfError(400, 'bad_request', 'undo is required.');
    await undoOnShelf(ctx.db, token, async (id) => {
      refuseReadOnly();
      await restoreFile(id);
    });
    changed('undo');
    res.json({ undone: true });
  }));

  router.post('/autoname', handle((req, res) => {
    const clips = autonameShelf(ctx.db, readIds(req.body));
    changed('autoname', clips);
    res.json({ clips });
  }));

  router.patch('/:id', handle((req, res) => {
    const body: unknown = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ShelfError(400, 'bad_request', 'Nothing to change.');
    const clip = patchShelfClip(ctx.db, String(req.params.id), body);
    changed('patch', [clip]);
    res.json({ clip });
  }));

  return router;
}
