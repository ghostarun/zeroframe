import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import express, { Router, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { getOutputRoot } from '../paths.js';
import { isPathInsideRoot } from '../services/security.js';
import {
  inspectAiAudioEngineStatus,
  removeAiAudioPack,
} from '../services/aiAudioPack.js';
import { DeathCourtError, getDeathReel, listDeathReels, planDeathCourt, renderDeathCourt } from './deathCourt.js';
import { ensureLabSchema } from './labDb.js';
import { cancelLabJob, getLabJob, LabJobError, listLabJobs, startIdleLabJobAsync } from './labJobRunner.js';
import {
  getMatchReel,
  inspectMatchReelsOverview,
  listMatchReels,
  MatchReelError,
  type MatchReelAudioMode,
  type MatchReelFormat,
  type MatchReelMode,
  planMatchReel,
  renderMatchReel,
} from './matchReels.js';
import { listSonarEvents, scanClipSonar, SonarError } from './sonar.js';

function fail(res: Response, e: unknown): void {
  if (e instanceof SonarError || e instanceof DeathCourtError || e instanceof MatchReelError || e instanceof LabJobError) {
    res.status(e.status).json({
      error: e.message,
      code: e.code,
      ...(e.status === 409 ? { status: 'DEFERRED' } : {}),
    });
    return;
  }
  res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const experimentalPreviewEnabled = () => process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW === '1';

/** Death Reel (graduated native feature) + Lab Job Runner; Sonar gated behind ZEROFRAME_EXPERIMENTAL_PREVIEW=1. */
export function createAudioDeathLabRouter(ctx: ControllerContext): Router {
  const router = Router();
  router.use(express.json({ limit: '1mb' }));
  ensureLabSchema(ctx.db);

  // Sonar (quarantined until worker_thread + verified precision)
  router.get('/sonar/events', (req, res) => {
    if (!experimentalPreviewEnabled()) {
      res.status(404).json({ error: 'Sonar is disabled (set ZEROFRAME_EXPERIMENTAL_PREVIEW=1 to preview).' });
      return;
    }
    try {
      const clipId = str(req.query.clipId);
      const matchId = str(req.query.matchId);
      if (!clipId && !matchId) {
        res.status(400).json({ error: 'clipId or matchId is required' });
        return;
      }
      res.json({ events: listSonarEvents(ctx, { clipId, matchId }) });
    } catch (e) {
      fail(res, e);
    }
  });

  router.post('/sonar/scan', async (req, res) => {
    if (!experimentalPreviewEnabled()) {
      res.status(404).json({ error: 'Sonar is disabled (set ZEROFRAME_EXPERIMENTAL_PREVIEW=1 to preview).' });
      return;
    }
    try {
      const body = (req.body ?? {}) as { clipId?: unknown; syncMarkers?: unknown };
      const clipId = str(body.clipId);
      if (!clipId) {
        res.status(400).json({ error: 'clipId is required' });
        return;
      }
      const result = await scanClipSonar(ctx, clipId, { syncMarkers: body.syncMarkers === true });
      res.json(result);
    } catch (e) {
      fail(res, e);
    }
  });

  router.get('/death-court/reels', (req, res) => {
    try {
      const matchId = str(req.query.matchId);
      if (!matchId) {
        res.status(400).json({ error: 'matchId is required' });
        return;
      }
      res.json({ reels: listDeathReels(ctx, matchId) });
    } catch (e) {
      fail(res, e);
    }
  });

  router.post('/death-court/plan', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        matchId?: unknown;
        maxDurationSec?: unknown;
        selectedMarkerIds?: unknown;
        allowLonger?: unknown;
        previewOnly?: unknown;
      };
      const matchId = str(body.matchId);
      if (!matchId) {
        res.status(400).json({ error: 'matchId is required' });
        return;
      }
      const max = typeof body.maxDurationSec === 'number' ? body.maxDurationSec : undefined;
      const selectedMarkerIds = Array.isArray(body.selectedMarkerIds)
        ? body.selectedMarkerIds.map(String).filter(Boolean)
        : undefined;
      const allowLonger = body.allowLonger === true;
      const previewOnly = body.previewOnly === true;
      res.json(planDeathCourt(ctx, matchId, { maxDurationSec: max, selectedMarkerIds, allowLonger, previewOnly }));
    } catch (e) {
      fail(res, e);
    }
  });

  router.get('/jobs', (_req, res) => {
    res.json({ jobs: listLabJobs() });
  });

  router.get('/jobs/:id', (req, res) => {
    const job = getLabJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Lab job not found' });
      return;
    }
    res.json({ job });
  });

  router.post('/jobs/:id/cancel', (req, res) => {
    const cancelled = cancelLabJob(req.params.id);
    res.status(cancelled ? 200 : 404).json({ ok: cancelled, id: req.params.id });
  });

  router.post('/death-court/render', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { matchId?: unknown; reelId?: unknown; async?: unknown };
      const matchId = str(body.matchId);
      if (!matchId) {
        res.status(400).json({ error: 'matchId is required' });
        return;
      }
      const reelId = str(body.reelId);
      if (body.async === true || String(req.query.async) === '1') {
        const reel = reelId
          ? getDeathReel(ctx, reelId)
          : (listDeathReels(ctx, matchId)[0] ?? planDeathCourt(ctx, matchId).reel);
        if (!reel || reel.match_id !== matchId) {
          res.status(404).json({ error: 'Reel not found' });
          return;
        }
        const job = startIdleLabJobAsync(ctx, 'death_court', reel.id, async (signal, trackChild) => {
          await renderDeathCourt(ctx, matchId, reel.id, { signal, trackChild });
        });
        res.status(202).json({ accepted: true, job, reel });
        return;
      }
      const reel = await renderDeathCourt(ctx, matchId, reelId);
      res.status(reel.status === 'failed' ? 500 : 200).json({ reel });
    } catch (e) {
      fail(res, e);
    }
  });

  router.get('/death-court/:reelId/video', (req, res) => {
    const reel = getDeathReel(ctx, req.params.reelId);
    if (!reel || !reel.output_path) {
      res.status(404).json({ error: 'Rendered Death Reel video not found' });
      return;
    }
    const baseDir = getOutputRoot(ctx.db.getSettings().clipsDir);
    const allowedRoot = path.resolve(baseDir, 'death-court');
    const resolved = path.resolve(reel.output_path);
    if (!isPathInsideRoot(allowedRoot, resolved) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Death Reel video file unavailable' });
      return;
    }
    res.sendFile(resolved);
  });

  router.post('/death-court/:reelId/copy-clipboard', (req, res) => {
    const reel = getDeathReel(ctx, req.params.reelId);
    if (!reel || !reel.output_path) {
      res.status(404).json({ copied: false, error: 'Rendered Death Reel video not found' });
      return;
    }
    const baseDir = getOutputRoot(ctx.db.getSettings().clipsDir);
    const allowedRoot = path.resolve(baseDir, 'death-court');
    const resolved = path.resolve(reel.output_path);
    if (!isPathInsideRoot(allowedRoot, resolved) || !fs.existsSync(resolved)) {
      res.status(404).json({ copied: false, error: 'Death Reel video file unavailable' });
      return;
    }
    if (process.platform !== 'win32') {
      res.json({ copied: false, outputPath: resolved, error: 'Clipboard file copy is Windows-only' });
      return;
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:ZF_CLIP_PATH'],
      { env: { ...process.env, ZF_CLIP_PATH: resolved }, windowsHide: true, timeout: 8_000 },
      (err) => {
        if (err) {
          res.status(500).json({ copied: false, outputPath: resolved, error: err.message });
          return;
        }
        res.json({ copied: true, outputPath: resolved });
      },
    );
  });

  // ---- Unified Match Reels Studio (Kills, Hype, Laughs, Rage, Deaths, Custom) ----
  const validModes = new Set<MatchReelMode>(['kills', 'hype', 'laughs', 'rage', 'deaths', 'custom']);
  const validFormats = new Set<MatchReelFormat>(['landscape_16x9', 'shorts_9x16_hud', 'discord_10mb']);
  const validAudioModes = new Set<MatchReelAudioMode>(['game_mic', 'game_mic_discord', 'game_only']);

  router.get('/match-reels/overview', (req, res) => {
    try {
      const matchId = str(req.query.matchId);
      if (!matchId) {
        res.status(400).json({ error: 'matchId is required' });
        return;
      }
      res.json(inspectMatchReelsOverview(ctx, matchId));
    } catch (e) {
      fail(res, e);
    }
  });

  router.get('/match-reels/list', (req, res) => {
    try {
      const matchId = str(req.query.matchId);
      if (!matchId) {
        res.status(400).json({ error: 'matchId is required' });
        return;
      }
      const rawMode = str(req.query.mode) as MatchReelMode | undefined;
      const mode = rawMode && validModes.has(rawMode) ? rawMode : undefined;
      res.json({ reels: listMatchReels(ctx, matchId, mode) });
    } catch (e) {
      fail(res, e);
    }
  });

  router.post('/match-reels/plan', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const matchId = str(body.matchId);
      const mode = (str(body.mode) ?? 'kills') as MatchReelMode;
      if (!matchId || !validModes.has(mode)) {
        res.status(400).json({ error: 'Valid matchId and mode are required' });
        return;
      }
      const rawFormat = str(body.format) as MatchReelFormat | undefined;
      const format = rawFormat && validFormats.has(rawFormat) ? rawFormat : 'landscape_16x9';
      const rawAudio = str(body.audioMode) as MatchReelAudioMode | undefined;
      const audioMode = rawAudio && validAudioModes.has(rawAudio) ? rawAudio : undefined;
      const selectedMarkerIds = Array.isArray(body.selectedMarkerIds)
        ? body.selectedMarkerIds.map(String).filter(Boolean)
        : undefined;
      const maxDurationSec = typeof body.maxDurationSec === 'number' ? body.maxDurationSec : undefined;
      res.json(
        planMatchReel(ctx, {
          matchId,
          mode,
          selectedMarkerIds,
          format,
          audioMode,
          includeDiscordAudio: body.includeDiscordAudio === true,
          allowLonger: body.allowLonger === true,
          maxDurationSec,
          previewOnly: body.previewOnly === true,
        }),
      );
    } catch (e) {
      fail(res, e);
    }
  });

  router.post('/match-reels/render', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { reelId?: unknown; async?: unknown };
      const reelId = str(body.reelId);
      if (!reelId) {
        res.status(400).json({ error: 'reelId is required' });
        return;
      }
      const reel = getMatchReel(ctx, reelId);
      if (!reel) {
        res.status(404).json({ error: 'Match reel not found' });
        return;
      }
      if (body.async === true || String(req.query.async) === '1') {
        const job = startIdleLabJobAsync(ctx, 'match_reel', reel.id, async (signal, trackChild) => {
          await renderMatchReel(ctx, reel.id, { signal, trackChild });
        });
        res.status(202).json({ accepted: true, job, reel });
        return;
      }
      const rendered = await renderMatchReel(ctx, reel.id);
      res.status(rendered.status === 'failed' ? 500 : 200).json({ reel: rendered });
    } catch (e) {
      fail(res, e);
    }
  });

  router.get('/match-reels/:reelId/video', (req, res) => {
    const reel = getMatchReel(ctx, req.params.reelId);
    if (!reel || !reel.output_path) {
      res.status(404).json({ error: 'Rendered Match Reel video not found' });
      return;
    }
    const allowedRoot = path.resolve(getOutputRoot(ctx.db.getSettings().clipsDir), 'match-reels');
    const resolved = path.resolve(reel.output_path);
    if (!isPathInsideRoot(allowedRoot, resolved) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Match Reel video file unavailable' });
      return;
    }
    res.sendFile(resolved);
  });

  router.post('/match-reels/:reelId/copy-clipboard', (req, res) => {
    const reel = getMatchReel(ctx, req.params.reelId);
    if (!reel || !reel.output_path) {
      res.status(404).json({ copied: false, error: 'Rendered Match Reel video not found' });
      return;
    }
    const allowedRoot = path.resolve(getOutputRoot(ctx.db.getSettings().clipsDir), 'match-reels');
    const resolved = path.resolve(reel.output_path);
    if (!isPathInsideRoot(allowedRoot, resolved) || !fs.existsSync(resolved)) {
      res.status(404).json({ copied: false, error: 'Match Reel video file unavailable' });
      return;
    }
    if (process.platform !== 'win32') {
      res.json({ copied: false, outputPath: resolved, error: 'Clipboard file copy is Windows-only' });
      return;
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:ZF_CLIP_PATH'],
      { env: { ...process.env, ZF_CLIP_PATH: resolved }, windowsHide: true, timeout: 8_000 },
      (err) => {
        if (err) {
          res.status(500).json({ copied: false, outputPath: resolved, error: err.message });
          return;
        }
        res.json({ copied: true, outputPath: resolved });
      },
    );
  });

  // ---- Optional Zero-CUDA AI Audio Pack Status & Management ----
  router.get('/ai-audio/status', (_req, res) => {
    res.json(inspectAiAudioEngineStatus());
  });

  router.delete('/ai-audio/pack', (_req, res) => {
    try {
      res.json(removeAiAudioPack());
    } catch (e) {
      fail(res, e);
    }
  });

  return router;
}
