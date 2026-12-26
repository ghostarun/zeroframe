// The player's own music for reels, mounted at `/api/reel-music`. The files lie in the state folder, never with the clips.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { Router } from 'express';
import type { ControllerContext } from '../context.js';
import { resolveIntegrationStateDir } from './windowsAndFpsAi.js';

const MAX_BYTES = 60 * 1024 * 1024;
const MAX_ITEMS = 20;
const TYPES: Record<string, string> = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac' };
const ID = /^[a-f0-9]{12}\.(mp3|m4a|aac|wav|ogg|opus|flac)$/;

export const musicDir = (ctx: ControllerContext): string => path.join(resolveIntegrationStateDir(ctx), 'reel-music');
/** The file of an id, or null. An id never leads out of the folder. */
export function musicFile(dir: string, id: unknown): string | null {
  if (typeof id !== 'string' || !ID.test(id)) return null;
  const f = path.join(dir, id);
  return fs.existsSync(f) ? f : null;
}

export function createReelMusicRouter(ctx: ControllerContext): Router {
  const router = Router();
  const dir = musicDir(ctx);
  const names = (): Record<string, string> => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'names.json'), 'utf8')) as Record<string, string>; } catch { return {}; }
  };
  const list = () => {
    const n = names();
    try {
      return fs.readdirSync(dir).filter((f) => ID.test(f)).map((id) => ({ id, name: n[id] ?? id, at: fs.statSync(path.join(dir, id)).mtimeMs })).sort((a, b) => b.at - a.at).map(({ id, name }) => ({ id, name }));
    } catch { return []; }
  };
  router.get('/', (_req, res) => { res.json({ items: list() }); });
  router.get('/:id', (req, res) => {
    const f = musicFile(dir, req.params.id);
    if (!f) { res.status(404).json({ error: 'This music is no longer there.' }); return; }
    res.type(TYPES[path.extname(f).slice(1)]!);
    res.sendFile(f);
  });
  // Asking for audio/* also makes a browser ask first before another website can send something here.
  router.post('/', express.raw({ type: 'audio/*', limit: MAX_BYTES }), (req, res) => {
    const name = String(req.query.name ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, 120);
    const ext = path.extname(name).slice(1).toLowerCase();
    if (!Buffer.isBuffer(req.body) || req.body.length < 1000 || !TYPES[ext]) { res.status(400).json({ error: 'Use an MP3, M4A, WAV, OGG or FLAC file.' }); return; }
    if (list().length >= MAX_ITEMS) { res.status(400).json({ error: `There is room for ${MAX_ITEMS} songs. Remove one first.` }); return; }
    try {
      fs.mkdirSync(dir, { recursive: true });
      const id = `${randomBytes(6).toString('hex')}.${ext}`;
      fs.writeFileSync(path.join(dir, id), req.body);
      fs.writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ ...names(), [id]: name.slice(0, name.length - ext.length - 1) || name }));
      res.status(201).json({ item: list().find((x) => x.id === id) });
    } catch {
      res.status(500).json({ error: 'The song could not be saved.' });
    }
  });
  router.delete('/:id', (req, res) => {
    const f = musicFile(dir, req.params.id);
    if (f) fs.rmSync(f, { force: true });
    res.json({ items: list() });
  });
  return router;
}
