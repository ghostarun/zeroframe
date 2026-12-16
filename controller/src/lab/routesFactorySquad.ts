import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { isPathInsideRoot, validateDiscordWebhookUrl } from '../services/security.js';
import {
  buildBeatMontageFfmpegArgs,
  buildBeatSyncedMontagePlan,
  buildComedyClipFfmpegArgs,
  buildComedyClipPlan,
  buildVerticalHudRemixFfmpegArgs,
  detectBeatTimestampsFromPcm,
  listFactoryJobs,
  persistFactoryJob,
  type ComedyMarker,
  type CropRect,
  type HighlightPeak,
  type KaraokeWord,
} from './clipFactory.js';
import { ensureLabSchema } from './labDb.js';
import {
  buildAutoDirectorEdl,
  createSquadSyncSession,
  estimateCrossCorrelation,
  fitLinearClockDriftPpm,
  getSquadSyncSession,
  listSquadSyncSessions,
  solveBidirectionalClockOffset,
  updateSquadSyncSession,
  type SquadPov,
} from './squadSync.js';
import {
  appendSquadFeed,
  buildSquadInvite,
  buildWrappedDiscordPayload,
  computeSundaySquadWrapped,
  generateSquadKey,
  listSquadFeed,
} from './squadWrapped.js';

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;

function fail(res: Response, status: number, error: string): void {
  res.status(status).json({ error });
}

function num(v: unknown, fallback?: number): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function asCrop(v: unknown): CropRect | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const [x, y, w, h] = [num(o.x), num(o.y), num(o.w), num(o.h)];
  if (x === undefined || y === undefined || !w || !h || w <= 0 || h <= 0) return undefined;
  return { x, y, w, h };
}

class BadRequestError extends Error {
  readonly status = 400;
}

function handler(fn: (req: Request, res: Response) => void | Promise<void>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      const status = err instanceof BadRequestError ? err.status : 500;
      if (!res.headersSent) fail(res, status, err instanceof Error ? err.message : String(err));
    }
  };
}

export function createFactorySquadLabRouter(
  ctx: ControllerContext,
  opts: { fetchFn?: FetchFn } = {},
): Router {
  const router = Router();
  const raw = () => ensureLabSchema(ctx.db);

  const markersFor = (clipId: string, kinds: string[]) =>
    raw()
      .prepare(
        `SELECT kind, timestamp_sec, confidence FROM markers
          WHERE clip_id = ? AND COALESCE(dismissed, 0) = 0 AND kind IN (${kinds.map(() => '?').join(',')})
          ORDER BY timestamp_sec`,
      )
      .all(clipId, ...kinds) as Array<{ kind: string; timestamp_sec: number; confidence: number }>;

  // ── Clip Factory ──
  const resolveSafeFactoryOutput = (requestedPath: string | undefined, defaultFileName: string): string => {
    const baseClips = ctx.db.getSettings().clipsDir || os.tmpdir();
    const factoryRoot = path.resolve(baseClips, 'factory');
    fs.mkdirSync(factoryRoot, { recursive: true });
    const safeDefault = path.join(factoryRoot, path.basename(defaultFileName).replace(/[^a-zA-Z0-9._-]/g, '_'));
    if (!requestedPath) return safeDefault;
    const resolved = path.isAbsolute(requestedPath)
      ? path.resolve(requestedPath)
      : path.resolve(factoryRoot, requestedPath);
    if (!isPathInsideRoot(factoryRoot, resolved)) {
      throw new BadRequestError('outputPath must stay inside clipsDir/factory');
    }
    return resolved;
  };

  router.get(
    '/factory/jobs',
    handler((_req, res) => {
      res.json({ jobs: listFactoryJobs(ctx.db, 100) });
    }),
  );

  router.post(
    '/factory/hud-remix',
    handler((req, res) => {
      const clipId = str(req.body?.clipId);
      const clip = clipId ? ctx.db.getClip(clipId) : null;
      if (!clip) return fail(res, 404, 'Clip not found.');
      const outputPath = resolveSafeFactoryOutput(
        str(req.body?.outputPath),
        `${path.basename(clip.file_path, path.extname(clip.file_path))}_9x16.mp4`,
      );
      const build = buildVerticalHudRemixFfmpegArgs({
        inputPath: clip.file_path,
        outputPath,
        srcWidth: clip.width,
        srcHeight: clip.height,
        mainCrop: asCrop(req.body?.mainCrop),
        killfeedCrop: asCrop(req.body?.killfeedCrop),
        hudCrop: asCrop(req.body?.hudCrop),
      });
      const job = persistFactoryJob(ctx.db, {
        kind: 'hud_remix',
        clipIds: [clip.id],
        params: { outW: 1080, outH: 1920, planOnly: true },
        outputPath,
        ffmpegArgs: build.args,
      });
      res.status(201).json({ job, executed: false, filtergraph: build.filtergraph, ffmpegArgs: build.args });
    }),
  );

  router.post(
    '/factory/beat-montage',
    handler((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const clipIds = Array.isArray(body.clipIds) ? body.clipIds.map(String) : [];
      if (clipIds.length === 0) return fail(res, 400, 'clipIds required.');
      const clips = clipIds.map((id) => ctx.db.getClip(id));
      if (clips.some((c) => !c)) return fail(res, 404, 'Clip not found.');

      let bpm = num(body.bpm, 0) ?? 0;
      let downbeats: number[] = Array.isArray(body.downbeatTimesSec)
        ? (body.downbeatTimesSec as unknown[]).map(Number).filter(Number.isFinite)
        : [];
      if (Array.isArray(body.pcm)) {
        const sr = num(body.sampleRate, 8000) ?? 8000;
        const analysis = detectBeatTimestampsFromPcm(Float32Array.from((body.pcm as unknown[]).map(Number)), sr);
        bpm = analysis.bpm;
        downbeats = analysis.downbeatTimesSec;
      } else if (downbeats.length === 0 && bpm > 0) {
        const bar = (60 / bpm) * 4;
        const first = num(body.firstBeatSec, 0) ?? 0;
        downbeats = Array.from({ length: 64 }, (_, i) => Number((first + i * bar).toFixed(4)));
      }
      if (downbeats.length === 0 || bpm <= 0) {
        return fail(res, 400, 'Provide pcm+sampleRate, bpm, or downbeatTimesSec + bpm.');
      }

      let highlights: HighlightPeak[] = Array.isArray(body.highlights)
        ? (body.highlights as Array<Record<string, unknown>>).map((h) => ({
            clipId: String(h.clipId),
            peakSec: Number(h.peakSec),
            clipDurationSec: ctx.db.getClip(String(h.clipId))?.duration_sec,
          }))
        : [];
      if (highlights.length === 0) {
        for (const c of clips) {
          for (const m of markersFor(c!.id, ['multikill', 'clutch', 'ace', 'kill'])) {
            highlights.push({ clipId: c!.id, peakSec: m.timestamp_sec, kind: m.kind, clipDurationSec: c!.duration_sec });
          }
        }
      }
      highlights = highlights.filter((h) => Number.isFinite(h.peakSec));
      if (highlights.length === 0) return fail(res, 400, 'No highlight peaks found.');

      const plan = buildBeatSyncedMontagePlan({ downbeatTimesSec: downbeats, bpm, highlights });
      const clipPaths: Record<string, string> = {};
      for (const c of clips) clipPaths[c!.id] = c!.file_path;
      const musicPath = str(body.musicPath);
      const outputPath = resolveSafeFactoryOutput(str(body.outputPath), `beat_montage_${Date.now()}.mp4`);
      let ffmpegArgs: string[] = [];
      let filtergraph = '';
      if (musicPath) {
        const b = buildBeatMontageFfmpegArgs({ plan, clipPaths, musicPath, outputPath });
        ffmpegArgs = b.args;
        filtergraph = b.filtergraph;
      }
      const job = persistFactoryJob(ctx.db, {
        kind: 'beat_montage',
        clipIds,
        params: { bpm, plan, planOnly: true },
        outputPath,
        ffmpegArgs,
      });
      res.status(201).json({ job, executed: false, plan, filtergraph, ffmpegArgs });
    }),
  );

  router.post(
    '/factory/comedy-clip',
    handler((req, res) => {
      const clipId = str(req.body?.clipId);
      const clip = clipId ? ctx.db.getClip(clipId) : null;
      if (!clip) return fail(res, 404, 'Clip not found.');
      const markers: ComedyMarker[] = markersFor(clip.id, ['laugh', 'rage']).map((m) => ({
        kind: m.kind,
        timestampSec: m.timestamp_sec,
        confidence: m.confidence,
      }));
      const words: KaraokeWord[] = Array.isArray(req.body?.words)
        ? (req.body.words as Array<Record<string, unknown>>).map((w) => ({
            text: String(w.text ?? ''),
            startSec: Number(w.startSec),
            endSec: Number(w.endSec),
          }))
        : [];
      const plan = buildComedyClipPlan({
        clipId: clip.id,
        clipDurationSec: clip.duration_sec,
        markers,
        words,
        maxMb: num(req.body?.maxMb),
      });
      if (!plan) return fail(res, 400, 'No laugh/rage markers on this clip.');
      const outputPath = resolveSafeFactoryOutput(
        str(req.body?.outputPath),
        `${path.basename(clip.file_path, path.extname(clip.file_path))}_comedy.mp4`,
      );
      const assPath = outputPath.replace(/\.[^.]+$/, '') + '.ass';
      // Write the generated karaoke .ass file to disk so the planned FFmpeg command is genuinely runnable (P1-6)
      fs.writeFileSync(assPath, plan.assText, 'utf8');
      const build = buildComedyClipFfmpegArgs({ plan, inputPath: clip.file_path, assPath, outputPath });
      const job = persistFactoryJob(ctx.db, {
        kind: 'comedy_clip',
        clipIds: [clip.id],
        params: { plan: { ...plan, assText: undefined }, assPath, planOnly: true },
        outputPath,
        ffmpegArgs: build.args,
      });
      res.status(201).json({ job, executed: false, plan, assPath, ffmpegArgs: build.args });
    }),
  );

  // ── Squad Sync ──
  router.get(
    '/squad-sync/sessions',
    handler((_req, res) => {
      res.json({ sessions: listSquadSyncSessions(ctx.db) });
    }),
  );

  router.post(
    '/squad-sync/sessions',
    handler((req, res) => {
      const title = str(req.body?.title) || 'Squad Session';
      const game = str(req.body?.game) || 'aaa_generic';
      const povs = Array.isArray(req.body?.povs) ? (req.body.povs as unknown[]).slice(0, 5) : [];
      const session = createSquadSyncSession(ctx.db, { title, game, povs });
      res.status(201).json({ session });
    }),
  );

  router.post(
    '/squad-sync/align',
    handler((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      let d1 = num(body.d1Ms);
      let d2 = num(body.d2Ms);
      const sr = num(body.sampleRate, 8000) ?? 8000;
      const toF32 = (v: unknown) =>
        Array.isArray(v) ? Float32Array.from((v as unknown[]).map(Number)) : null;
      if (d1 === undefined || d2 === undefined) {
        const a = toF32(body.sigA);
        const b = toF32(body.sigB);
        const c = toF32(body.sigC);
        const d = toF32(body.sigD);
        if (a && b && c && d) {
          // d1: A's mic vs. B's Discord track; d2: B's mic vs. A's Discord track
          d1 = estimateCrossCorrelation(a, b, sr).delayMs;
          d2 = estimateCrossCorrelation(c, d, sr).delayMs;
        } else {
          return fail(res, 400, 'Provide d1Ms + d2Ms (or sigA..sigD + sampleRate).');
        }
      }
      const solved = solveBidirectionalClockOffset(d1, d2);
      const windows = Array.isArray(body.windows)
        ? (body.windows as Array<Record<string, unknown>>).map((w) => ({
            timeSec: Number(w.timeSec),
            offsetMs: Number(w.offsetMs),
          }))
        : [];
      const drift = windows.length >= 2 ? fitLinearClockDriftPpm(windows) : null;
      const result = { d1Ms: d1, d2Ms: d2, ...solved, drift };
      const sessionId = str(body.sessionId);
      if (sessionId) {
        const updated = updateSquadSyncSession(ctx.db, sessionId, { alignment: result });
        if (!updated) return fail(res, 404, 'Session not found.');
      }
      res.json(result);
    }),
  );

  router.post(
    '/squad-sync/auto-director',
    handler((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const povsIn = Array.isArray(body.povs) ? (body.povs as Array<Record<string, unknown>>) : [];
      if (povsIn.length === 0) return fail(res, 400, 'povs required.');
      const povs: SquadPov[] = povsIn.slice(0, 5).map((p, i) => ({
        slot: num(p.slot, i + 1) ?? i + 1,
        name: str(p.name) || `P${i + 1}`,
        clockOffsetMs: num(p.clockOffsetMs, 0),
        markers: Array.isArray(p.markers)
          ? (p.markers as Array<Record<string, unknown>>).map((m) => ({
              timestampSec: Number(m.timestampSec),
              kind: String(m.kind),
            }))
          : [],
      }));
      const edl = buildAutoDirectorEdl(povs);
      const sessionId = str(body.sessionId);
      let session = sessionId
        ? updateSquadSyncSession(ctx.db, sessionId, { povs, directorEdl: edl })
        : null;
      if (sessionId && !session) return fail(res, 404, 'Session not found.');
      if (!session) {
        session = createSquadSyncSession(ctx.db, {
          title: str(body.title) || 'Auto-Director Session',
          game: str(body.game) || 'aaa_generic',
          povs,
          directorEdl: edl,
        });
      }
      res.json({ edl, session: getSquadSyncSession(ctx.db, session.id) });
    }),
  );

  // ── Squad Bus & Wrapped ──
  router.get(
    '/squad-bus/feed',
    handler((req, res) => {
      const secret = str(req.header('x-squad-key')) || null;
      const feed = listSquadFeed(ctx.db, { squadId: String(req.query.squadId ?? 'default'), secret });
      res.json({ feed });
    }),
  );

  router.post(
    '/squad-bus/feed',
    handler((req, res) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const sender = str(b.sender);
      const title = str(b.title);
      if (!sender || !title) return fail(res, 400, 'sender and title required.');
      const secret = str(b.secret) || str(req.header('x-squad-key')) || null;
      try {
        const entry = appendSquadFeed(ctx.db, {
          squadId: str(b.squadId) || 'default',
          sender,
          game: str(b.game) || 'aaa_generic',
          title,
          clipId: str(b.clipId) || null,
          payload: b.payload ?? {},
          secret,
        });
        res.status(201).json({ entry });
      } catch (err) {
        fail(res, 400, err instanceof Error ? err.message : String(err));
      }
    }),
  );

  router.post(
    '/squad-bus/keygen',
    handler((req, res) => {
      const squadId = str(req.body?.squadId) || `squad_${Math.random().toString(36).slice(2, 8)}`;
      const key = generateSquadKey();
      res.status(201).json({ squadId, key, invite: buildSquadInvite(squadId, key) });
    }),
  );

  router.get(
    '/squad-wrapped/weekly',
    handler((req, res) => {
      const wrapped = computeSundaySquadWrapped(ctx.db, {
        days: num(req.query.days, 7),
        squadId: req.query.squadId ? String(req.query.squadId) : undefined,
      });
      res.json({ wrapped, discord: buildWrappedDiscordPayload(wrapped) });
    }),
  );

  router.post(
    '/squad-wrapped/post-discord',
    handler(async (req, res) => {
      const url = str(req.body?.webhookUrl);
      if (!url) return fail(res, 400, 'webhookUrl required.');
      const check = validateDiscordWebhookUrl(url);
      if (!check.ok) return fail(res, 400, check.error);
      const wrapped = computeSundaySquadWrapped(ctx.db, {
        days: num(req.body?.days, 7),
        squadId: str(req.body?.squadId) || undefined,
      });
      const payload = buildWrappedDiscordPayload(wrapped);
      const doFetch: FetchFn = opts.fetchFn ?? ((u, init) => fetch(u, init));
      const resp = await doFetch(check.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) return fail(res, 502, `Discord responded ${resp.status}`);
      res.json({ ok: true, status: resp.status, wrapped });
    }),
  );

  return router;
}
