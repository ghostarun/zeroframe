import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { SseHub } from '../src/services/sse.js';
import {
  annotationsActiveAt,
  COACH_TAG_PRESETS,
  createCoachAnnotation,
  createCoachTag,
  deleteCoachAnnotation,
  listCoachAnnotations,
  queryTagPlaylist,
} from '../src/lab/coachDesk.js';
import {
  addMapPoint,
  buildMapHeatmap,
  buildStratboardSummary,
  getMapLayout,
  interpolateStratboard,
  MAP_ZONE_CATALOG,
  saveStratboard,
  zoneAt,
} from '../src/lab/mapRoom.js';
import {
  appendRoomStroke,
  buildHlsRemuxFfmpegArgs,
  buildTunnelInstructions,
  createReviewRoom,
  renderReviewRoomViewerHtml,
  revokeRoomToken,
  syncReviewRoom,
  verifyRoomToken,
} from '../src/lab/reviewRoom.js';
import { createCoachMapReviewLabRouter } from '../src/lab/routesCoachMapReview.js';

describe('Hallucination Lab — Coach Desk / Map Room / Review Room', () => {
  let db: ZeroFrameDB;
  let sse: SseHub;
  let server: http.Server;
  let baseUrl: string;
  let clipId: string;
  const events: Array<{ event: string; data: any }> = [];

  async function call<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T; text: string }> {
    const res = await fetch(`${baseUrl}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: any = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    return { status: res.status, body: parsed, text };
  }

  before(async () => {
    db = new ZeroFrameDB(':memory:');
    sse = new SseHub();
    sse.subscribeInternal((event, data) => events.push({ event, data }));
    const clip = db.createClip({
      title: 'Ascent Round 12',
      game: 'valorant',
      source_type: 'replay',
      file_path: 'C:\\clips\\ascent.mp4',
      duration_sec: 90,
      size_bytes: 1000,
    });
    clipId = clip.id;

    const ctx = { db, sse } as unknown as ControllerContext;
    const app = express();
    app.use(express.json());
    app.use('/api/lab', createCoachMapReviewLabRouter(ctx));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close?.();
  });

  describe('Coach Desk', () => {
    it('creates, lists, clamps and deletes telestrator annotations', () => {
      const a = createCoachAnnotation(db, {
        clip_id: 'c_ann',
        timestamp_sec: 12.5,
        duration_sec: 3,
        kind: 'arrow',
        color: '#00ff88',
        label: 'Rotate early',
        points: [{ x: -0.5, y: 0.2 }, { x: 1.7, y: 0.9 }],
      });
      assert.equal(a.points[0].x, 0);
      assert.equal(a.points[1].x, 1);
      assert.equal(a.color, '#00ff88');
      const listed = listCoachAnnotations(db, 'c_ann');
      assert.equal(listed.length, 1);
      assert.equal(listed[0].label, 'Rotate early');
      assert.equal(annotationsActiveAt(listed, 13).length, 1);
      assert.equal(annotationsActiveAt(listed, 16).length, 0);
      assert.throws(() => createCoachAnnotation(db, { clip_id: 'c_ann', kind: 'laser', points: [{ x: 0, y: 0 }] }), /Invalid annotation kind/);
      assert.throws(() => createCoachAnnotation(db, { clip_id: 'c_ann', points: [] }), /point/);
      assert.equal(deleteCoachAnnotation(db, a.id), true);
      assert.equal(deleteCoachAnnotation(db, a.id), false);
      assert.equal(listCoachAnnotations(db, 'c_ann').length, 0);
    });

    it('builds cross-VOD tag playlists filtered by tag/game/map/hero', () => {
      assert.equal(COACH_TAG_PRESETS.length, 6);
      createCoachTag(db, { clip_id: 'v1', game: 'valorant', map_name: 'Ascent', hero_or_agent: 'Jett', tag: 'Overpeek', timestamp_sec: 10 });
      createCoachTag(db, { clip_id: 'v2', game: 'valorant', map_name: 'Bind', hero_or_agent: 'Jett', tag: 'Overpeek', timestamp_sec: 20 });
      createCoachTag(db, { clip_id: 'v3', game: 'overwatch2', map_name: 'Ilios', hero_or_agent: 'Tracer', tag: 'Overpeek', timestamp_sec: 5 });
      createCoachTag(db, { clip_id: 'v1', game: 'valorant', map_name: 'Ascent', hero_or_agent: 'Jett', tag: 'Bad rotation', timestamp_sec: 40 });
      assert.equal(queryTagPlaylist(db, { tag: 'overpeek' }).length, 3);
      assert.equal(queryTagPlaylist(db, { tag: 'Overpeek', game: 'valorant' }).length, 2);
      assert.equal(queryTagPlaylist(db, { tag: 'Overpeek', game: 'valorant', mapName: 'ascent' }).length, 1);
      assert.equal(queryTagPlaylist(db, { heroOrAgent: 'tracer' }).length, 1);
      assert.throws(() => createCoachTag(db, { clip_id: 'v1', game: 'valorant', tag: '  ' }), /tag is required/);
    });
  });

  describe('Map Room', () => {
    it('catalog covers all 16 maps across 3 games', () => {
      assert.equal(MAP_ZONE_CATALOG.length, 16);
      for (const m of ['Ascent', 'Bind', 'Haven', 'Split', 'Lotus', 'Sunset']) assert.ok(getMapLayout('valorant', m), m);
      for (const m of ["King's Row", 'Rialto', 'Watchpoint: Gibraltar', 'Lijiang Tower', 'Ilios']) assert.ok(getMapLayout('overwatch2', m), m);
      for (const m of ['Seoul', 'Monaco', 'Skyway Stadium', 'Fortune Stadium', 'Kyoto']) assert.ok(getMapLayout('the_finals', m), m);
      for (const l of MAP_ZONE_CATALOG)
        for (const z of l.zones) {
          assert.ok(z.x >= 0 && z.y >= 0 && z.x + z.w <= 1.0001 && z.y + z.h <= 1.0001, `${l.map_name}/${z.label} out of bounds`);
        }
      assert.equal(zoneAt(getMapLayout('valorant', 'Ascent'), 0.15, 0.45), 'A Main');
    });

    it('computes 16x16 heatmap and top hotspot summary', () => {
      // 5 of 8 attack deaths in A Main (62.5% -> 63%), 3 in Mid
      for (let i = 0; i < 5; i++) addMapPoint(db, { game: 'valorant', map_name: 'Ascent', side: 'attack', kind: 'death', x_norm: 0.15 + i * 0.001, y_norm: 0.45 });
      for (let i = 0; i < 3; i++) addMapPoint(db, { game: 'valorant', map_name: 'Ascent', side: 'attack', kind: 'death', x_norm: 0.5, y_norm: 0.5 });
      addMapPoint(db, { game: 'valorant', map_name: 'Ascent', side: 'defense', kind: 'death', x_norm: 0.8, y_norm: 0.6 });
      const hm = buildMapHeatmap(db, { game: 'valorant', mapName: 'Ascent', side: 'attack', kind: 'death' });
      assert.equal(hm.grid, 16);
      assert.equal(hm.total, 8);
      assert.equal(hm.max_count, 5);
      assert.equal(hm.cells[0].count, 5);
      assert.equal(hm.cells[0].density, 1);
      assert.equal(hm.cells[0].col, Math.floor(0.15 * 16));
      assert.equal(hm.cells[0].row, Math.floor(0.45 * 16));
      assert.equal(hm.hotspot?.label, 'A Main');
      assert.equal(hm.summary, '63% of your Ascent attack deaths are in A Main');
      const empty = buildMapHeatmap(db, { game: 'valorant', mapName: 'Sunset' });
      assert.equal(empty.total, 0);
      assert.match(empty.summary, /No Sunset deaths plotted yet/);
      // x=1.0 clamps into last cell
      const edge = addMapPoint(db, { game: 'the_finals', map_name: 'Seoul', x_norm: 1, y_norm: 1 });
      assert.equal(edge.x_norm, 1);
      const hm2 = buildMapHeatmap(db, { game: 'the_finals', mapName: 'Seoul' });
      assert.deepEqual([hm2.cells[0].col, hm2.cells[0].row], [15, 15]);
    });

    it('stores stratboards and summarizes/interpolates keyframes', () => {
      const board = saveStratboard(db, {
        title: 'A Execute',
        game: 'valorant',
        map_name: 'Ascent',
        frames: [
          { t_sec: 4, phase: 'Hit', actors: [{ id: 'jett', label: 'Jett', x: 0.3, y: 0.3 }], arrows: [] },
          { t_sec: 0, phase: 'Default', actors: [{ id: 'jett', label: 'Jett', x: 0.1, y: 0.3 }], arrows: [{ from: { x: 0.1, y: 0.3 }, to: { x: 0.3, y: 0.3 } }] },
        ],
      });
      assert.equal(board.frames[0].phase, 'Default'); // sorted by time
      const summary = buildStratboardSummary(board);
      assert.equal(summary.frame_count, 2);
      assert.equal(summary.duration_sec, 4);
      assert.equal(summary.actors[0].path_length, 0.2);
      const mid = interpolateStratboard(board, 2);
      assert.ok(Math.abs(mid[0].x - 0.2) < 1e-9);
      const updated = saveStratboard(db, { id: board.id, title: 'A Execute v2', game: 'valorant', map_name: 'Ascent', frames: [] });
      assert.equal(updated.id, board.id);
      assert.equal(updated.title, 'A Execute v2');
    });
  });

  describe('Review Room', () => {
    it('creates rooms with revocable tokens, syncs state, appends strokes', () => {
      const room = createReviewRoom(db, { clip_id: clipId, title: 'VOD Review' });
      assert.equal(room.access_token.length, 48);
      assert.equal(verifyRoomToken(room, room.access_token), true);
      assert.equal(verifyRoomToken(room, 'nope'), false);
      assert.equal(verifyRoomToken(room, undefined), false);
      const synced = syncReviewRoom(db, room.id, { playbackSec: 33.3, playing: true, playbackRate: 9 })!;
      assert.equal(synced.playback_sec, 33.3);
      assert.equal(synced.playing, true);
      assert.equal(synced.playback_rate, 4);
      const stroked = appendRoomStroke(db, room.id, { points: [{ x: 2, y: -1 }], author: 'Coach' })!;
      assert.deepEqual(stroked.stroke.points[0], { x: 1, y: 0 });
      assert.equal(stroked.room.strokes.length, 1);
      const revoked = revokeRoomToken(db, room.id)!;
      assert.notEqual(revoked.access_token, room.access_token);
      assert.equal(verifyRoomToken(revoked, room.access_token), false);
    });

    it('HLS remux plan is zero-re-encode fMP4', () => {
      const args = buildHlsRemuxFfmpegArgs('C:\\clips\\a.mp4', 'C:\\cache\\hls\\room1');
      assert.ok(args.join(' ').includes('-c copy'));
      assert.equal(args[args.indexOf('-hls_segment_type') + 1], 'fmp4');
      assert.ok(!args.includes('libx264') && !args.includes('-crf'));
      assert.ok(args[args.length - 1].endsWith('index.m3u8'));
    });

    it('tunnel helper disables remote sharing and warns against loopback Host rewriting', () => {
      const t = buildTunnelInstructions(4410);
      assert.equal(t.remote_enabled, false);
      assert.equal(t.port, 4410);
      assert.equal(t.tailscale, '');
      assert.equal(t.cloudflared, '');
      assert.match(t.note, /loopback/i);
    });

    it('viewer HTML is self-contained and escapes content', () => {
      const room = createReviewRoom(db, { clip_id: clipId, title: '<script>alert(1)</script>' });
      const html = renderReviewRoomViewerHtml(room, { id: clipId, title: 'x</title>' });
      assert.ok(html.includes('<video') && html.includes('<canvas') && html.includes('EventSource'));
      assert.ok(!html.includes('<script>alert(1)</script>'));
      assert.ok(html.includes('&lt;script&gt;'));
    });
  });

  describe('HTTP routes', () => {
    it('Coach Desk routes: annotations + SSE stroke broadcast, tags, playlists', async () => {
      events.length = 0;
      const created = await call('POST', '/api/lab/coach/annotations', {
        clip_id: clipId,
        timestamp_sec: 5,
        kind: 'circle',
        points: [{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.5 }],
      });
      assert.equal(created.status, 201);
      assert.ok(events.some((e) => e.event === 'lab.telestrator.stroke' && e.data.clip_id === clipId));
      const bad = await call('POST', '/api/lab/coach/annotations', { clip_id: clipId, points: [] });
      assert.equal(bad.status, 400);
      const noClip = await call('GET', '/api/lab/coach/annotations');
      assert.equal(noClip.status, 400);
      const list = await call('GET', `/api/lab/coach/annotations?clip_id=${clipId}`);
      assert.equal(list.body.annotations.length, 1);
      const del = await call('DELETE', `/api/lab/coach/annotations/${created.body.annotation.id}`);
      assert.equal(del.status, 200);
      assert.equal((await call('DELETE', `/api/lab/coach/annotations/${created.body.annotation.id}`)).status, 404);

      const tag = await call('POST', '/api/lab/coach/tags', { clip_id: clipId, game: 'valorant', map_name: 'Haven', tag: 'Comms miss', timestamp_sec: 9 });
      assert.equal(tag.status, 201);
      const tags = await call('GET', `/api/lab/coach/tags?clip_id=${clipId}`);
      assert.equal(tags.body.tags.length, 1);
      assert.equal(tags.body.presets.length, 6);
      const pl = await call('GET', '/api/lab/coach/playlists?tag=Comms%20miss&game=valorant&map_name=Haven');
      assert.equal(pl.body.count, 1);
    });

    it('Map Room routes: catalog, points, heatmap, stratboards', async () => {
      const cat = await call('GET', '/api/lab/map-room/catalog');
      assert.equal(cat.body.maps.length, 16);
      const pt = await call('POST', '/api/lab/map-room/points', { game: 'overwatch2', map_name: "King's Row", side: 'defense', x_norm: 0.15, y_norm: 0.5 });
      assert.equal(pt.status, 201);
      assert.equal(pt.body.point.zone_label, 'First Point');
      assert.equal((await call('POST', '/api/lab/map-room/points', { game: 'valorant' })).status, 400);
      const pts = await call('GET', "/api/lab/map-room/points?game=overwatch2&map_name=King's%20Row");
      assert.equal(pts.body.points.length, 1);
      assert.equal((await call('GET', '/api/lab/map-room/points?game=overwatch2')).status, 400);
      const hm = await call('GET', "/api/lab/map-room/heatmap?game=overwatch2&map_name=King's%20Row&side=defense");
      assert.equal(hm.body.heatmap.hotspot.label, 'First Point');
      assert.match(hm.body.heatmap.summary, /100% of your King's Row defense deaths are in First Point/);
      const sb = await call('POST', '/api/lab/map-room/stratboards', { title: 'Push', game: 'overwatch2', map_name: "King's Row", frames: [{ t_sec: 0, actors: [{ id: 'a', x: 0.1, y: 0.1 }] }] });
      assert.equal(sb.status, 201);
      assert.equal(sb.body.summary.frame_count, 1);
      const sbl = await call('GET', "/api/lab/map-room/stratboards?game=overwatch2&map_name=King's%20Row");
      assert.equal(sbl.body.stratboards.length, 1);
      assert.equal((await call('POST', '/api/lab/map-room/stratboards', {})).status, 400);
    });

    it('Review Room routes: token auth, redacted listing, sync, stroke, authenticated revoke, watch party HTML', async () => {
      events.length = 0;
      const created = await call('POST', '/api/lab/review-room/rooms', { clip_id: clipId, title: 'Friday Review' });
      assert.equal(created.status, 201);
      const { id } = created.body.room;
      const access_token: string = created.body.access_token;
      assert.equal(created.body.room.access_token, undefined);
      assert.ok(created.body.watch_path.includes(access_token));

      const listed = await call('GET', `/api/lab/review-room/rooms?clip_id=${clipId}`);
      assert.ok(listed.body.rooms.some((r: any) => r.id === id));
      assert.equal(listed.body.rooms.every((r: any) => r.access_token === undefined), true);
      assert.equal(listed.body.remote_sharing_enabled, false);

      // watch: wrong/missing token => 401, valid => 200 HTML, unknown room => 404
      assert.equal((await call('GET', `/api/lab/review-room/${id}/watch?token=wrong`)).status, 401);
      assert.equal((await call('GET', `/api/lab/review-room/${id}/watch`)).status, 401);
      assert.equal((await call('GET', `/api/lab/review-room/room_missing/watch?token=${access_token}`)).status, 404);
      const watchRes = await fetch(`${baseUrl}/api/lab/review-room/${id}/watch?token=${access_token}`);
      assert.equal(watchRes.status, 200);
      assert.match(watchRes.headers.get('content-type') ?? '', /text\/html/);
      const html = await watchRes.text();
      assert.ok(html.includes('Friday Review') && html.includes('<video') && html.includes(`/api/clips/${clipId}/stream`));

      // sync
      assert.equal((await call('POST', `/api/lab/review-room/${id}/sync?token=bad`, { playbackSec: 1 })).status, 401);
      const sync = await call('POST', `/api/lab/review-room/${id}/sync?token=${access_token}`, { playbackSec: 42, playing: true, playbackRate: 1.5 });
      assert.equal(sync.status, 200);
      assert.equal(sync.body.room.access_token, undefined);
      const syncEvt = events.find((e) => e.event === 'review_room.sync');
      assert.ok(syncEvt);
      assert.equal(syncEvt.data.playbackSec, 42);
      assert.equal(JSON.stringify(syncEvt.data).includes(access_token), false);

      // stroke
      assert.equal((await call('POST', `/api/lab/review-room/${id}/stroke`, { points: [{ x: 0.1, y: 0.1 }] })).status, 401);
      const stroke = await call('POST', `/api/lab/review-room/${id}/stroke?token=${access_token}`, { points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }], client_id: 'abc' });
      assert.equal(stroke.status, 201);
      assert.equal(stroke.body.stroke_count, 1);
      assert.ok(events.some((e) => e.event === 'review_room.stroke' && e.data.client_id === 'abc'));
      assert.ok(events.some((e) => e.event === 'lab.telestrator.stroke' && e.data.room_id === id));
      assert.equal((await call('POST', `/api/lab/review-room/${id}/stroke?token=${access_token}`, { points: [] })).status, 400);

      // revoke requires valid token (P0-1)
      assert.equal((await call('POST', `/api/lab/review-room/${id}/revoke`)).status, 401);
      assert.equal((await call('POST', `/api/lab/review-room/${id}/revoke?token=wrong`)).status, 401);
      const revoked = await call('POST', `/api/lab/review-room/${id}/revoke?token=${access_token}`);
      assert.equal(revoked.status, 200);
      assert.notEqual(revoked.body.access_token, access_token);
      assert.equal((await call('GET', `/api/lab/review-room/${id}/watch?token=${access_token}`)).status, 401);
    });
  });
});
