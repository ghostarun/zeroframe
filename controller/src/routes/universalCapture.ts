// Universal Capture — loopback-only API for manual recording of any app / fullscreen or borderless game.
// Mounted on the core :4410 app at /api/capture/universal, so it inherits the ZF-SQ-01 Cloudflare-header
// rejection and the ZF-01 loopback Host/Origin guards.
import path from 'node:path';
import { Router, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import {
  UNIVERSAL_CAPTURE_METHODS,
  UNIVERSAL_CAPTURE_MODES,
  UniversalCaptureError,
  UniversalCaptureManager,
  backendRecordingHooks,
  createContextSessionCatalog,
  type UniversalBackendLike,
  type UniversalCatalogContext,
  type UniversalCaptureMethod,
  type UniversalCaptureMode,
} from '../capture/universalCapture.js';

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  return t ? t.slice(0, max) : undefined;
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof UniversalCaptureError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  res.status(500).json({ error: err instanceof Error ? err.message : 'Universal capture failed.' });
}

/** Build the manager for a live controller: OBS via ctx.backend, events via ctx.sse, profiles next to the DB. */
export function createUniversalCaptureManager(ctx: ControllerContext): UniversalCaptureManager {
  const dbPath = ctx.db.dbPath;
  const manager = new UniversalCaptureManager({
    events: ctx.sse,
    catalog: createContextSessionCatalog(ctx as unknown as UniversalCatalogContext),
    hooks: backendRecordingHooks(
      ctx.backend as unknown as UniversalBackendLike,
      () => ctx.db.getSettings().mode === 'competitive_replay',
    ),
    onReleased: () => ctx.afterUniversalCapture(),
    profilesPath:
      dbPath && dbPath !== ':memory:'
        ? path.join(path.dirname(dbPath), 'universal-capture-profiles.json')
        : undefined,
  });
  ctx.anyAppRecorder = manager;
  return manager;
}

export function createUniversalCaptureRouter(manager: UniversalCaptureManager): Router {
  const router = Router();

  router.get('/windows', async (_req, res) => {
    res.json({ windows: await manager.listWindows() });
  });

  router.get('/status', (_req, res) => {
    res.json(manager.getStatus());
  });

  router.post('/start', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const mode = body.mode ?? 'focused_window';
    if (!UNIVERSAL_CAPTURE_MODES.includes(mode as UniversalCaptureMode)) {
      res.status(400).json({ error: `mode must be one of ${UNIVERSAL_CAPTURE_MODES.join(', ')}.` });
      return;
    }
    if (body.captureMethod !== undefined && !UNIVERSAL_CAPTURE_METHODS.includes(body.captureMethod as UniversalCaptureMethod)) {
      res.status(400).json({ error: `captureMethod must be one of ${UNIVERSAL_CAPTURE_METHODS.join(', ')}.` });
      return;
    }
    try {
      const state = await manager.startSession({
        mode: mode as UniversalCaptureMode,
        captureMethod: body.captureMethod as UniversalCaptureMethod | undefined,
        processName: cleanText(body.processName, 120),
        windowTitle: cleanText(body.windowTitle, 300),
        monitorId: cleanText(body.monitorId, 400),
        label: cleanText(body.label, 120),
        autoStopOnExit: typeof body.autoStopOnExit === 'boolean' ? body.autoStopOnExit : undefined,
      });
      res.json(state);
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/stop', async (_req, res) => {
    try {
      res.json({ summary: await manager.stopSession('manual') });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/bookmark', (req, res) => {
    try {
      res.json({ bookmark: manager.addBookmark(cleanText((req.body ?? {}).label, 120)) });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.post('/profiles', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.captureMethod !== undefined && !UNIVERSAL_CAPTURE_METHODS.includes(body.captureMethod as UniversalCaptureMethod)) {
      res.status(400).json({ error: `captureMethod must be one of ${UNIVERSAL_CAPTURE_METHODS.join(', ')}.` });
      return;
    }
    try {
      const profile = manager.saveCustomProfile({
        processName: cleanText(body.processName, 120) ?? '',
        displayName: cleanText(body.displayName, 80),
        captureMethod: body.captureMethod as UniversalCaptureMethod | undefined,
        autoStopOnExit: typeof body.autoStopOnExit === 'boolean' ? body.autoStopOnExit : undefined,
      });
      res.json({ profile, profiles: manager.listProfiles() });
    } catch (err) {
      sendError(res, err);
    }
  });

  router.delete('/profiles/:processName', (req, res) => {
    const removed = manager.deleteCustomProfile(String(req.params.processName ?? ''));
    if (!removed) {
      res.status(404).json({ error: 'Custom profile not found.' });
      return;
    }
    res.json({ deleted: true, profiles: manager.listProfiles() });
  });

  return router;
}
