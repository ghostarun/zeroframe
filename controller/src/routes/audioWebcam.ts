// Noise Gate + Webcam Overlay — loopback-only API mounted on the core :4410 app at /api/capture/av.
// Inherits the ZF-SQ-01 Cloudflare-header rejection and ZF-01 loopback Host/Origin guards.
import path from 'node:path';
import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import { AudioNoiseGateService, type ObsCaller, type ObsResolver } from '../services/audioNoiseGate.js';
import { WebcamOverlayService, type ListVideoDevicesFn, type WebcamBackendLike } from '../services/webcamOverlay.js';

export interface AudioWebcamServices {
  noiseGate: AudioNoiseGateService;
  webcam: WebcamOverlayService;
}

/** Resolve the live OBS WebSocket (best-effort) from the capture backend; null when offline / mock. */
export function obsResolverFromBackend(ctx: ControllerContext): ObsResolver {
  return async () => {
    try {
      const st = await ctx.backend.getStatus();
      if (!st.connected) return null;
      const sock = (ctx.backend as unknown as { obs?: ObsCaller }).obs;
      return sock && typeof sock.call === 'function' ? sock : null;
    } catch {
      return null;
    }
  };
}

export function createAudioWebcamServices(
  ctx: ControllerContext,
  opts: { listDevices?: ListVideoDevicesFn } = {},
): AudioWebcamServices {
  const dbPath = ctx.db.dbPath;
  const stateDir = dbPath && dbPath !== ':memory:' ? path.dirname(path.resolve(dbPath)) : undefined;
  const obs = obsResolverFromBackend(ctx);
  return {
    noiseGate: new AudioNoiseGateService({ stateDir, obs }),
    webcam: new WebcamOverlayService({
      stateDir,
      backend: ctx.backend as unknown as WebcamBackendLike,
      listDevices: opts.listDevices,
    }),
  };
}

export function createAudioWebcamRouter(services: AudioWebcamServices): Router {
  const router = Router();

  router.get('/noise-gate', (_req, res) => {
    res.json({ config: services.noiseGate.get() });
  });

  router.post('/noise-gate', async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Body must be an object with mic and/or discord settings.' });
      return;
    }
    const b = body as Record<string, unknown>;
    if (b.mic === undefined && b.discord === undefined) {
      res.status(400).json({ error: 'Provide at least one of: mic, discord.' });
      return;
    }
    for (const ch of ['mic', 'discord'] as const) {
      if (b[ch] !== undefined && (typeof b[ch] !== 'object' || b[ch] === null || Array.isArray(b[ch]))) {
        res.status(400).json({ error: `${ch} must be an object.` });
        return;
      }
    }
    res.json(await services.noiseGate.update({ mic: b.mic, discord: b.discord }));
  });

  router.get('/webcam', (_req, res) => {
    res.json({ config: services.webcam.get() });
  });

  /** Live webcam JPEG for the Studio preview (204 = no frame / camera off). */
  router.get('/webcam/preview', async (req, res) => {
    const frame = await services.webcam.previewFrame(Number(req.query.width) || 480).catch(() => null);
    res.setHeader('Cache-Control', 'no-store');
    if (!frame) {
      res.status(204).end();
      return;
    }
    res.type('image/jpeg').send(frame);
  });

  router.post('/webcam', async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({ error: 'Body must be a webcam config object.' });
      return;
    }
    res.json(await services.webcam.update(body));
  });

  router.get('/webcam/devices', async (_req, res) => {
    res.json({ devices: await services.webcam.listDevices() });
  });

  return router;
}
