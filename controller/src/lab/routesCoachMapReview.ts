import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import {
  broadcastTelestratorStroke,
  COACH_TAG_PRESETS,
  createCoachAnnotation,
  createCoachTag,
  deleteCoachAnnotation,
  listCoachAnnotations,
  queryTagPlaylist,
} from './coachDesk.js';
import {
  addMapPoint,
  buildMapHeatmap,
  buildStratboardSummary,
  listMapPoints,
  listStratboards,
  MAP_ZONE_CATALOG,
  saveStratboard,
} from './mapRoom.js';
import {
  appendRoomStroke,
  buildTunnelInstructions,
  createReviewRoom,
  getReviewRoom,
  listReviewRooms,
  publicRoomState,
  renderReviewRoomViewerHtml,
  revokeRoomToken,
  sanitizeRoomForList,
  syncReviewRoom,
  verifyRoomToken,
} from './reviewRoom.js';

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function fail(res: Response, err: unknown, status = 400): void {
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
}

function tokenFrom(req: Request): string | undefined {
  return str(req.query.token) ?? str(req.header('x-review-token')) ?? str((req.body as Record<string, unknown> | undefined)?.token);
}

export function createCoachMapReviewLabRouter(ctx: ControllerContext): Router {
  const router = Router();

  // ---- Coach Desk ----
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
      tags: queryTagPlaylist(ctx.db, { clipId: str(req.query.clip_id), tag: str(req.query.tag), game: str(req.query.game) }),
    });
  });

  router.post('/coach/tags', (req, res) => {
    try {
      res.status(201).json({ tag: createCoachTag(ctx.db, req.body ?? {}) });
    } catch (err) {
      fail(res, err);
    }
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

  // ---- Map Room ----
  router.get('/map-room/catalog', (_req, res) => {
    res.json({ maps: MAP_ZONE_CATALOG });
  });

  router.get('/map-room/points', (req, res) => {
    const game = str(req.query.game);
    const mapName = str(req.query.map_name);
    if (!game || !mapName) return fail(res, 'game and map_name are required');
    res.json({ points: listMapPoints(ctx.db, { game, mapName, side: str(req.query.side), kind: str(req.query.kind) }) });
  });

  router.post('/map-room/points', (req, res) => {
    try {
      res.status(201).json({ point: addMapPoint(ctx.db, req.body ?? {}) });
    } catch (err) {
      fail(res, err);
    }
  });

  router.get('/map-room/heatmap', (req, res) => {
    const game = str(req.query.game);
    const mapName = str(req.query.map_name);
    if (!game || !mapName) return fail(res, 'game and map_name are required');
    res.json({ heatmap: buildMapHeatmap(ctx.db, { game, mapName, side: str(req.query.side), kind: str(req.query.kind) }) });
  });

  router.get('/map-room/stratboards', (req, res) => {
    const boards = listStratboards(ctx.db, { game: str(req.query.game), mapName: str(req.query.map_name) });
    res.json({ stratboards: boards.map((b) => ({ ...b, summary: buildStratboardSummary(b) })) });
  });

  router.post('/map-room/stratboards', (req, res) => {
    try {
      const board = saveStratboard(ctx.db, req.body ?? {});
      res.status(201).json({ stratboard: board, summary: buildStratboardSummary(board) });
    } catch (err) {
      fail(res, err);
    }
  });

  // ---- Review Room ----
  router.get('/review-room/rooms', (req, res) => {
    const defaultPort = Number(process.env.ZEROFRAME_PORT || 4410);
    const addr = str(req.query.port) ? Number(req.query.port) : defaultPort;
    res.json({
      rooms: listReviewRooms(ctx.db, str(req.query.clip_id)).map(sanitizeRoomForList),
      remote_sharing_enabled: false,
      tunnel: buildTunnelInstructions(Number.isFinite(addr) ? addr : defaultPort),
    });
  });

  router.post('/review-room/rooms', (req, res) => {
    try {
      const room = createReviewRoom(ctx.db, req.body ?? {});
      res.status(201).json({
        room: sanitizeRoomForList(room),
        access_token: room.access_token,
        watch_path: `/api/lab/review-room/${room.id}/watch?token=${room.access_token}`,
        remote_sharing_enabled: false,
      });
    } catch (err) {
      fail(res, err);
    }
  });

  router.post('/review-room/:id/revoke', (req, res) => {
    const existing = getReviewRoom(ctx.db, req.params.id);
    if (!existing) return fail(res, 'Room not found', 404);
    if (!verifyRoomToken(existing, tokenFrom(req))) {
      return fail(res, 'Valid room token required to revoke', 401);
    }
    const room = revokeRoomToken(ctx.db, req.params.id);
    if (!room) return fail(res, 'Room not found', 404);
    res.json({
      room: sanitizeRoomForList(room),
      access_token: room.access_token,
      watch_path: `/api/lab/review-room/${room.id}/watch?token=${room.access_token}`,
    });
  });

  router.post('/review-room/:id/sync', (req, res) => {
    const room = getReviewRoom(ctx.db, req.params.id);
    if (!room) return fail(res, 'Room not found', 404);
    if (!verifyRoomToken(room, tokenFrom(req))) return fail(res, 'Invalid room token', 401);
    const updated = syncReviewRoom(ctx.db, room.id, {
      playbackSec: req.body?.playbackSec,
      playing: req.body?.playing,
      playbackRate: req.body?.playbackRate,
    });
    if (!updated) return fail(res, 'Room not found', 404);
    ctx.sse.broadcast('review_room.sync', publicRoomState(updated));
    res.json({ room: sanitizeRoomForList(updated) });
  });

  router.post('/review-room/:id/stroke', (req, res) => {
    const room = getReviewRoom(ctx.db, req.params.id);
    if (!room) return fail(res, 'Room not found', 404);
    if (!verifyRoomToken(room, tokenFrom(req))) return fail(res, 'Invalid room token', 401);
    try {
      const result = appendRoomStroke(ctx.db, room.id, req.body ?? {});
      if (!result) return fail(res, 'Room not found', 404);
      ctx.sse.broadcast('review_room.stroke', {
        room_id: room.id,
        stroke: result.stroke,
        client_id: str(req.body?.client_id) ?? null,
      });
      broadcastTelestratorStroke(ctx, {
        clip_id: room.clip_id,
        room_id: room.id,
        kind: result.stroke.kind,
        color: result.stroke.color,
        points: result.stroke.points,
        timestamp_sec: result.stroke.at_sec,
      });
      res.status(201).json({ ok: true, stroke_count: result.room.strokes.length });
    } catch (err) {
      fail(res, err);
    }
  });

  router.get('/review-room/:id/watch', (req, res) => {
    const room = getReviewRoom(ctx.db, req.params.id);
    if (!room) return fail(res, 'Room not found', 404);
    if (!verifyRoomToken(room, tokenFrom(req))) return fail(res, 'Invalid room token', 401);
    const clip = ctx.db.getClip(room.clip_id, false);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.type('html').send(renderReviewRoomViewerHtml(room, { id: room.clip_id, title: clip?.title ?? 'Clip' }));
  });

  return router;
}
