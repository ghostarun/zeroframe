import { Router, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import {
  broadcastTelestratorStroke,
  COACH_TAG_PRESETS,
  createCoachAnnotation,
  createCoachTag,
  deleteCoachAnnotation,
  deleteCoachTag,
  listCoachAnnotations,
  queryTagPlaylist,
  updateCoachTag,
} from './coachDesk.js';

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function fail(res: Response, err: unknown, status = 400): void {
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
}

/** Graduated Player Telestrator & Coach Tags router. */
export function createCoachMapReviewLabRouter(ctx: ControllerContext): Router {
  const router = Router();

  router.get('/coach/annotations', (req, res) => {
    const clipId = str(req.query.clip_id);
    if (!clipId) return fail(res, 'clip_id is required');
    res.json({ annotations: listCoachAnnotations(ctx.db, clipId) });
  });

  router.post('/coach/annotations', (req, res) => {
    try {
      const annotation = createCoachAnnotation(ctx.db, req.body ?? {});
      broadcastTelestratorStroke(ctx, {
        clip_id: annotation.clip_id,
        room_id: str(req.body?.room_id) ?? null,
        kind: annotation.kind,
        color: annotation.color,
        points: annotation.points,
        timestamp_sec: annotation.timestamp_sec,
      });
      res.status(201).json({ annotation });
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/coach/annotations/:id', (req, res) => {
    if (!deleteCoachAnnotation(ctx.db, req.params.id)) return fail(res, 'Annotation not found', 404);
    res.json({ ok: true });
  });

  router.get('/coach/tags', (req, res) => {
    res.json({
      presets: COACH_TAG_PRESETS,
      tags: queryTagPlaylist(ctx.db, {
        clipId: str(req.query.clip_id),
        tag: str(req.query.tag),
        game: str(req.query.game),
        limit: Number(req.query.limit) || undefined,
      }),
    });
  });

  router.post('/coach/tags', (req, res) => {
    try {
      res.status(201).json({ tag: createCoachTag(ctx.db, req.body ?? {}) });
    } catch (err) {
      fail(res, err);
    }
  });

  router.patch('/coach/tags/:id', (req, res) => {
    try {
      const tag = updateCoachTag(ctx.db, req.params.id, req.body ?? {});
      if (!tag) return fail(res, 'Tag not found', 404);
      res.json({ tag });
    } catch (err) {
      fail(res, err);
    }
  });

  router.delete('/coach/tags/:id', (req, res) => {
    if (!deleteCoachTag(ctx.db, req.params.id)) return fail(res, 'Tag not found', 404);
    res.json({ ok: true });
  });

  router.get('/coach/playlists', (req, res) => {
    const playlist = queryTagPlaylist(ctx.db, {
      tag: str(req.query.tag),
      game: str(req.query.game),
      mapName: str(req.query.map_name),
      heroOrAgent: str(req.query.hero_or_agent),
    });
    res.json({ count: playlist.length, playlist });
  });

  return router;
}
