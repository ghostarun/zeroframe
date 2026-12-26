// v8.8.0 UI Profile Engine — loopback API mounted at /api/ui-profiles.
// Label OCR frames (manually or from a live screenshot), train a CANDIDATE profile, then activate / roll back.
import crypto from 'node:crypto';
import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import { isLibraryReadOnly } from '../paths.js';
import {
  emptyClassCounts,
  isUiProfileClass,
  type UiProfileClass,
  type UiProfileSample,
} from '../services/uiProfile/schema.js';
import { crossValidateUiProfile, uiProfileProblem } from '../services/uiProfile/classifier.js';
import { trainUiProfile } from '../services/uiProfile/trainer.js';
import type { GameId } from '../types.js';

const GAMES: readonly GameId[] = ['overwatch2', 'valorant', 'the_finals', 'marvel_rivals', 'aaa_generic'];
const MAX_LINES_PER_SAMPLE = 200;
const MAX_SAMPLES_PER_REQUEST = 200;
const CANARY_MSG = 'Canary is read-only — manage UI profiles from stable ZeroFrame.';

type RawLine = { text: string; xPct: number; yPct: number; hPct?: number };

function parseLines(raw: unknown): RawLine[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RawLine[] = [];
  for (const l of raw.slice(0, MAX_LINES_PER_SAMPLE)) {
    if (!l || typeof l !== 'object') return null;
    const o = l as Record<string, unknown>;
    if (typeof o.text !== 'string' || !Number.isFinite(o.xPct) || !Number.isFinite(o.yPct)) return null;
    const line: RawLine = { text: o.text.slice(0, 200), xPct: Number(o.xPct), yPct: Number(o.yPct) };
    if (Number.isFinite(o.hPct)) line.hPct = Number(o.hPct);
    out.push(line);
  }
  return out;
}

/** Frames of one label taken within this time show the same moment (same chat, same kill feed): one group. */
const LIVE_BURST_MS = 30_000;
const MAX_LISTED_SAMPLES = 100;

/** Group of a live frame, named after the time its burst began. A frame after the burst starts a new group. */
function liveGroupId(label: UiProfileClass, createdAt: string, prev: UiProfileSample | null): string {
  const prefix = `live-${label}-`;
  if (prev && prev.label === label && prev.matchGroupId.startsWith(prefix)) {
    const burstStart = Date.parse(prev.matchGroupId.slice(prefix.length));
    if (Date.parse(createdAt) - burstStart < LIVE_BURST_MS) return prev.matchGroupId;
  }
  return prefix + createdAt;
}

/** Older versions gave all frames of one label and day the same group. Split those the way new ones are grouped. */
function splitDayGroups(samples: UiProfileSample[]): UiProfileSample[] {
  const out: UiProfileSample[] = [];
  let prev: UiProfileSample | null = null;
  for (const s of samples) {
    const next: UiProfileSample = /^live-[a-z_]+-\d{4}-\d{2}-\d{2}$/.test(s.matchGroupId)
      ? { ...s, matchGroupId: liveGroupId(s.label, s.createdAt, prev) }
      : s;
    out.push(next);
    prev = next;
  }
  return out;
}

function sourceNameForGame(game: GameId): string {
  if (game === 'valorant') return 'Valorant WGC Capture';
  if (game === 'the_finals') return 'THE FINALS WGC Capture';
  return 'OW2 Game Capture';
}

export function createUiProfilesRouter(ctx: ControllerContext): Router {
  const router = Router();
  const store = ctx.uiProfileStore;

  const sampleCounts = (game: GameId): Record<UiProfileClass, number> => {
    const counts = emptyClassCounts();
    for (const s of store.loadSamples(game)) if (isUiProfileClass(s?.label)) counts[s.label]++;
    return counts;
  };

  // Resolve + validate :game once for every route.
  router.param('game', (req, res, next, value) => {
    const game = String(value ?? '') as GameId;
    if (!GAMES.includes(game)) {
      res.status(400).json({ error: `Unknown game '${String(value).slice(0, 40)}'.` });
      return;
    }
    (req as unknown as { game: GameId }).game = game;
    next();
  });
  const gameOf = (req: unknown): GameId => (req as { game: GameId }).game;

  // Canary never mutates profile state.
  router.use((req, res, next) => {
    if (req.method !== 'GET' && isLibraryReadOnly()) {
      res.status(403).json({ error: CANARY_MSG, code: 'canary_read_only' });
      return;
    }
    next();
  });

  router.get('/:game', (req, res) => {
    const game = gameOf(req);
    const candidate = store.loadCandidate(game);
    res.json({
      active: store.load(game),
      candidate,
      // Why the trained profile cannot be switched on; null when it can.
      candidateProblem: candidate ? uiProfileProblem(candidate) : null,
      sampleCounts: sampleCounts(game),
      // Newest first, so that a wrong sample can be found and deleted.
      sampleList: store
        .loadSamples(game)
        .slice(-MAX_LISTED_SAMPLES)
        .reverse()
        .map((s) => ({
          id: s.id,
          label: s.label,
          createdAt: s.createdAt,
          text: (s.lines ?? [])
            .map((l) => l.text)
            .join(' · ')
            .slice(0, 120),
        })),
      revisions: store.listRevisions(game),
    });
  });

  router.delete('/:game/samples/:sampleId', (req, res) => {
    const game = gameOf(req);
    try {
      if (!store.deleteSample(game, String(req.params.sampleId))) {
        res.status(404).json({ error: 'This sample is already gone.', code: 'no_sample' });
        return;
      }
      res.json({ ok: true, sampleCounts: sampleCounts(game) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/:game/samples', (req, res) => {
    const game = gameOf(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const items: unknown[] = Array.isArray(body.samples) ? body.samples : [body];
    if (items.length === 0 || items.length > MAX_SAMPLES_PER_REQUEST) {
      res.status(400).json({ error: `Provide 1-${MAX_SAMPLES_PER_REQUEST} samples.` });
      return;
    }
    const nowIso = new Date().toISOString();
    const added: UiProfileSample[] = [];
    for (const item of items) {
      const o = (item ?? {}) as Record<string, unknown>;
      const lines = parseLines(o.lines);
      if (!isUiProfileClass(o.label)) {
        res.status(400).json({ error: 'label must be one of menu, queue, practice, match_start, in_match, match_end.' });
        return;
      }
      if (!lines) {
        res.status(400).json({ error: 'lines must be an array of { text, xPct, yPct, hPct? }.' });
        return;
      }
      const matchGroupId = String(o.matchGroupId ?? '').trim().slice(0, 100);
      if (!matchGroupId) {
        res.status(400).json({ error: 'matchGroupId is required.' });
        return;
      }
      added.push({
        id: typeof o.id === 'string' && o.id.trim() ? o.id.trim().slice(0, 100) : crypto.randomUUID(),
        game,
        label: o.label,
        matchGroupId,
        lines,
        createdAt: nowIso,
      });
    }
    try {
      store.appendSamples(game, added);
      res.status(201).json({ ok: true, added: added.length, sampleCounts: sampleCounts(game) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/:game/capture-live', async (req, res) => {
    const game = gameOf(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!isUiProfileClass(body.label)) {
      res.status(400).json({ error: 'label must be one of menu, queue, practice, match_start, in_match, match_end.' });
      return;
    }
    const label = body.label;
    try {
      const cap = ctx.backend as unknown as {
        captureSourceScreenshot?: (s?: string, small?: boolean) => Promise<Buffer | null>;
      };
      const shot =
        typeof cap.captureSourceScreenshot === 'function'
          ? await cap.captureSourceScreenshot(sourceNameForGame(game), false).catch(() => null)
          : null;
      if (!shot || shot.length === 0) {
        res.status(409).json({ error: 'No live screenshot available — is the game running and OBS connected?', code: 'no_screenshot' });
        return;
      }
      const ocr = await ctx.matchDetector.ocrBufferOnce(shot, 'full');
      if (ocr.error || ocr.timedOut) {
        res.status(503).json({ error: ocr.error ?? 'OCR timed out.', code: 'ocr_unavailable' });
        return;
      }
      const createdAt = new Date().toISOString();
      const matchGroupId =
        String(body.matchGroupId ?? '').trim().slice(0, 100) ||
        liveGroupId(label, createdAt, store.loadSamples(game).at(-1) ?? null);
      const sample: UiProfileSample = {
        id: crypto.randomUUID(),
        game,
        label,
        matchGroupId,
        lines: ocr.lines.slice(0, MAX_LINES_PER_SAMPLE).map((l) => ({
          text: l.text,
          xPct: l.xPct,
          yPct: l.yPct,
          ...(l.hPct !== undefined ? { hPct: l.hPct } : {}),
        })),
        createdAt,
      };
      store.appendSamples(game, [sample]);
      res.json({ ok: true, sample, sampleCounts: sampleCounts(game) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/:game/train', (req, res) => {
    const game = gameOf(req);
    if (!idleOnly(res)) return; // training holds up the whole process
    try {
      const samples = splitDayGroups(store.loadSamples(game));
      if (samples.length === 0) {
        res.status(400).json({ error: 'No labelled samples yet — add or capture some first.', code: 'no_samples' });
        return;
      }
      const prevRevision = Math.max(
        store.load(game)?.revision ?? 0,
        store.loadCandidate(game)?.revision ?? 0,
        ...store.listRevisions(game),
      );
      const trained = trainUiProfile(game, samples, prevRevision);
      const validation = crossValidateUiProfile(game, samples);
      const candidate = store.save({ ...trained, status: 'candidate', validation });
      const problem = uiProfileProblem(candidate);
      res.json({
        ok: true,
        candidate,
        candidateProblem: problem,
        message: problem
          ? `This profile cannot be switched on. ${problem}`
          : `Trained. It recognised ${Math.round(validation.accuracy * 100)} % of your screens in the test. You can activate it now.`,
        sampleCounts: sampleCounts(game),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Activation / rollback hot-swap the profile the live detector reads, so they are idle-only.
  const idleOnly = (res: import('express').Response): boolean => {
    if (ctx.gameWatcher.isAnyGameOpen()) {
      res.status(409).json({ error: 'A game is open. Try again when it is closed.', code: 'game_active' });
      return false;
    }
    return true;
  };

  router.post('/:game/activate', (req, res) => {
    const game = gameOf(req);
    if (!idleOnly(res)) return;
    try {
      const candidate = store.loadCandidate(game);
      const problem = candidate ? uiProfileProblem(candidate) : null;
      if (problem) {
        res.status(409).json({ error: `This profile cannot be switched on. ${problem}`, code: 'profile_not_good_enough' });
        return;
      }
      const active = store.promote(game);
      if (!active) {
        res.status(404).json({ error: 'No candidate profile to activate — train one first.', code: 'no_candidate' });
        return;
      }
      res.json({ ok: true, active, revisions: store.listRevisions(game) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/:game/rollback', (req, res) => {
    const game = gameOf(req);
    if (!idleOnly(res)) return;
    try {
      const active = store.rollback(game);
      if (!active) {
        res.status(404).json({ error: 'No previous revision to roll back to.', code: 'no_backup' });
        return;
      }
      res.json({ ok: true, active, revisions: store.listRevisions(game) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/:game/deactivate', (req, res) => {
    const game = gameOf(req);
    if (!idleOnly(res)) return;
    try {
      store.deactivate(game);
      res.json({
        ok: true,
        active: null,
        message: 'The built-in rules are used again. Rollback brings the trained profile back.',
        revisions: store.listRevisions(game),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
