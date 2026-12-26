/**
 * ZeroFrame v8.9.0 — Clip browser router mounted at `/api/library`.
 */

import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import { browseLibrary } from '../services/libraryBrowse.js';

function strQuery(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

export function createLibraryRouter(ctx: ControllerContext): Router {
  const router = Router();

  router.get('/browse', (req, res) => {
    try {
      const result = browseLibrary(ctx.db, {
        q: strQuery(req.query.q),
        sort: strQuery(req.query.sort),
        game: strQuery(req.query.game),
        type: strQuery(req.query.type),
        mode: strQuery(req.query.mode),
        protection: strQuery(req.query.protection),
        review: strQuery(req.query.review),
        range: strQuery(req.query.range),
        minBytes: strQuery(req.query.minBytes),
        smart: strQuery(req.query.smart),
        offset: strQuery(req.query.offset),
        limit: strQuery(req.query.limit),
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
