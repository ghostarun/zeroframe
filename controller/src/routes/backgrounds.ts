// v10: the player's own background pictures, mounted at `/api/look/backgrounds`. Works in a read-only library too:
// the pictures live in the state folder of ZeroFrame, never in the clips folder.
import path from 'node:path';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { BACKGROUND_RULES, BackgroundError, BackgroundStore, tooBig } from '../backgrounds.js';
import type { ControllerContext } from '../context.js';
import { resolveIntegrationStateDir } from './windowsAndFpsAi.js';

export function createBackgroundsRouter(ctx: ControllerContext): Router {
  const router = Router();
  const store = new BackgroundStore(path.join(resolveIntegrationStateDir(ctx), 'backgrounds'));

  const refuse = (res: Response, err: unknown): void => {
    if (err instanceof BackgroundError) {
      res.status(400).json({ error: err.message, code: err.code });
      return;
    }
    const full = (err as NodeJS.ErrnoException)?.code === 'ENOSPC';
    res.status(500).json({ error: full ? 'The drive is full. The picture was not saved.' : 'The picture could not be saved.', code: 'not_saved' });
  };

  router.get('/', (_req, res) => {
    res.json({ items: store.list(), rules: BACKGROUND_RULES });
  });

  router.post('/', (req: Request, res: Response) => {
    // Asking for image/* also makes a browser ask first before another website can send something here.
    if (!/^image\//i.test(req.headers['content-type'] ?? '')) {
      req.resume();
      refuse(res, new BackgroundError('wrong_type', 'Only JPG, PNG and WebP pictures can be used.'));
      return;
    }
    express.raw({ type: () => true, limit: BACKGROUND_RULES.maxBytes })(req, res, ((err?: { type?: string }) => {
      if (err) {
        if (err.type === 'entity.too.large') refuse(res, tooBig());
        else if (!res.headersSent) refuse(res, new BackgroundError('broken', 'The picture did not arrive completely. Try once more.'));
        return;
      }
      try {
        res.status(201).json({ item: store.add(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)) });
      } catch (e) {
        refuse(res, e);
      }
    }) as NextFunction);
  });

  router.get('/:id/image', (req, res) => {
    const found = store.find(String(req.params.id));
    if (!found) {
      res.status(404).json({ error: 'This picture is not there any more.' });
      return;
    }
    res.setHeader('Content-Type', found.type);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // An id never gets another picture.
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    // The state folder can lie in a folder whose name begins with a dot.
    res.sendFile(found.file, { cacheControl: false, dotfiles: 'allow' });
  });

  router.delete('/:id', (req, res) => {
    const id = String(req.params.id);
    try {
      if (!store.remove(id)) {
        res.status(404).json({ error: 'This picture is not there any more.' });
        return;
      }
    } catch {
      res.status(409).json({ error: 'The picture is in use and could not be removed. Try again in a moment.' });
      return;
    }
    res.json({ deleted: true, id });
  });

  return router;
}
