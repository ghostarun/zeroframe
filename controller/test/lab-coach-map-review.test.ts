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
  deleteCoachTag,
  listCoachAnnotations,
  queryTagPlaylist,
} from '../src/lab/coachDesk.js';
import { createCoachMapReviewLabRouter } from '../src/lab/routesCoachMapReview.js';

describe('Graduated Features — Player Telestrator & Coach Tags', () => {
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
      const tmpTag = createCoachTag(db, { clip_id: 'v1', game: 'valorant', tag: 'Delete me', timestamp_sec: 1 });
      assert.equal(deleteCoachTag(db, tmpTag.id), true);
      assert.equal(deleteCoachTag(db, tmpTag.id), false);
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
      const url = `/api/lab/coach/tags/${tag.body.tag.id}`;
      const patched = await call('PATCH', url, { note: 'Wait for the team' });
      assert.equal(patched.status, 200);
      assert.equal(patched.body.tag.tag, 'Comms miss');
      assert.equal(patched.body.tag.note, 'Wait for the team');
      assert.equal((await call('PATCH', url, { tag: '' })).body.tag.tag, '');
      assert.equal((await call('PATCH', url, { note: ' ' })).status, 400, 'an empty note is deleted, not saved');
      assert.equal((await call('PATCH', '/api/lab/coach/tags/nope', { tag: 'x' })).status, 404);
      const only = await call('POST', '/api/lab/coach/tags', { clip_id: clipId, game: 'valorant', note: 'Good smoke', timestamp_sec: 3 });
      assert.equal(only.status, 201);
      assert.equal((await call('GET', `/api/lab/coach/tags?clip_id=${clipId}&limit=1`)).body.tags.length, 1);
      const delTag = await call('DELETE', `/api/lab/coach/tags/${tag.body.tag.id}`);
      assert.equal(delTag.status, 200);
    });

    it('Ungraduated Map Room and Review Room routes are removed (404)', async () => {
      assert.equal((await call('GET', '/api/lab/map-room/catalog')).status, 404);
      assert.equal((await call('GET', '/api/lab/review-room/rooms')).status, 404);
    });
  });
});
