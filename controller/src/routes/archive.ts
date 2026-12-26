// v10.1.0: archived matches, mounted at `/api/archive`. The rules are in ../services/archive.ts.
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { ArchiveError } from '../services/archive.js';
import { RestoreError } from '../services/deletedMedia.js';
import { streamFileWithRange } from './media.js';

const MAX_MATCHES = 1000;
/** Until the first match is archived, the expected size is what was measured on real recordings. */
const FIRST_GUESS = { small: 0.3, sharp: 0.45 };

export function createArchiveRouter(ctx: ControllerContext): Router {
  const router = Router();
  const archive = ctx.archive;

  const handle = (work: (req: Request, res: Response) => void | Promise<void>) => async (req: Request, res: Response): Promise<void> => {
    try {
      await work(req, res);
    } catch (err) {
      if (err instanceof ArchiveError || err instanceof RestoreError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      console.warn('[ZeroFrame][Archive]', err instanceof Error ? err.stack : err);
      if (!res.headersSent) res.status(500).json({ error: 'The archive could not be read or changed. Try again.', code: 'failed' });
    }
  };

  router.get('/', handle((_req, res) => {
    const items = archive.list();
    const shrunk = items.filter((i) => i.shrunk);
    const ratio = (q: 'small' | 'sharp'): number => {
      const of = shrunk.filter((i) => i.quality === q);
      const before = of.reduce((n, i) => n + i.originalBytes, 0);
      return before ? of.reduce((n, i) => n + i.archivedBytes, 0) / before : FIRST_GUESS[q];
    };
    res.json({
      items,
      jobs: archive.jobs(),
      folder: archive.root(),
      totals: {
        count: items.length,
        archivedBytes: items.reduce((n, i) => n + i.archivedBytes, 0),
        savedBytes: items.reduce((n, i) => n + Math.max(0, i.originalBytes - i.archivedBytes), 0),
      },
      expected: { small: ratio('small'), sharp: ratio('sharp') },
    });
  }));

  router.get('/jobs', handle((_req, res) => {
    res.json({ jobs: archive.jobs() });
  }));

  router.post('/', handle((req, res) => {
    const ids: unknown = req.body?.matchIds;
    const quality: unknown = req.body?.quality;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_MATCHES || !ids.every((i) => typeof i === 'string' && i)) {
      throw new ArchiveError(400, 'bad_request', `matchIds must be a list of 1 to ${MAX_MATCHES} matches.`);
    }
    if (quality !== undefined && quality !== 'small' && quality !== 'sharp') throw new ArchiveError(400, 'bad_request', "quality must be 'small' or 'sharp'.");
    res.status(202).json(archive.enqueue(ids as string[], quality));
  }));

  router.post('/jobs/:matchId/cancel', handle((req, res) => {
    res.json({ cancelled: archive.cancel(String(req.params.matchId)) });
  }));

  router.post('/:id/restore', handle(async (req, res) => {
    res.json({ restored: true, ...(await archive.restore(String(req.params.id))) });
  }));

  router.delete('/:id', handle((req, res) => {
    res.json({ deleted: true, freedBytes: archive.remove(String(req.params.id)) });
  }));

  router.get('/:id/pictures/:name', handle((req, res) => {
    const file = archive.picture(String(req.params.id), String(req.params.name));
    if (!file) throw new ArchiveError(404, 'not_found', 'This picture is not there any more.');
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.sendFile(file, { cacheControl: false, dotfiles: 'allow' });
  }));

  router.get('/:id/video/:index', handle((req, res) => {
    streamFileWithRange(req, res, archive.video(String(req.params.id), Number(req.params.index)), 'video/mp4');
  }));

  return router;
}
