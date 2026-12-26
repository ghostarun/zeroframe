// Noise Gate + Webcam Overlay — loopback-only API mounted on the core :4410 app at /api/capture/av.
// Inherits the ZF-SQ-01 Cloudflare-header rejection and ZF-01 loopback Host/Origin guards.
import path from 'node:path';
import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import { AudioNoiseGateService, type ObsCaller, type ObsResolver } from '../services/audioNoiseGate.js';
import {
  WEBCAM_CAPTURE_MODES,
  WebcamOverlayService,
  type ListVideoDevicesFn,
  type WebcamBackendLike,
  type WebcamCaptureMode,
} from '../services/webcamOverlay.js';
import { explainWebcamError } from '../services/webcamSidecar.js';

/** v8.9.2: honest physical-camera status (is the webcam hardware really open right now?). */
export interface WebcamHardwareStatus {
  active: boolean;
  reason: 'off' | 'standby' | 'obs_baked_in' | 'sidecar_recording';
  sidecarRecording: boolean;
  obsSceneEnabled: boolean;
  /** v9.0.0: why the webcam was not recorded with the last match, in plain words. Absent when it worked. */
  error?: string;
}

export interface AudioWebcamServices {
  noiseGate: AudioNoiseGateService;
  webcam: WebcamOverlayService;
  isGameActive?: () => boolean;
  /** Live inputs for the hardware status; absent (tests / mock) => both false. */
  hardwareProbe?: () => Promise<{ sidecarRecording: boolean; obsSceneEnabled: boolean; error?: string }>;
  /** Ends the webcam's own file, if one is being recorded. */
  stopSidecar?: () => Promise<unknown>;
  /** Opens an OBS projector of the webcam source. Absent => 409 "OBS not connected". */
  openObsPreview?: () => Promise<{ ok: boolean; error?: string }>;
}

export function computeWebcamHardwareStatus(
  cfg: { enabled: boolean; captureMode?: string },
  probe: { sidecarRecording: boolean; obsSceneEnabled: boolean; error?: string },
): WebcamHardwareStatus {
  const { sidecarRecording, obsSceneEnabled } = probe;
  const reason: WebcamHardwareStatus['reason'] = sidecarRecording
    ? 'sidecar_recording'
    : obsSceneEnabled
      ? 'obs_baked_in'
      : cfg.enabled && cfg.captureMode !== 'off'
        ? 'standby'
        : 'off';
  const status: WebcamHardwareStatus = { active: sidecarRecording || obsSceneEnabled, reason, sidecarRecording, obsSceneEnabled };
  if (probe.error && reason === 'standby' && cfg.captureMode === 'sidecar') status.error = probe.error;
  return status;
}

async function readHardware(services: AudioWebcamServices): Promise<WebcamHardwareStatus> {
  let probe: { sidecarRecording: boolean; obsSceneEnabled: boolean; error?: string } = {
    sidecarRecording: false,
    obsSceneEnabled: false,
  };
  try {
    if (services.hardwareProbe) probe = await services.hardwareProbe();
  } catch {
    // honest default: nothing known to be active
  }
  return computeWebcamHardwareStatus(services.webcam.get(), probe);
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
    webcam: opts.listDevices
      ? new WebcamOverlayService({
          stateDir,
          backend: ctx.backend as unknown as WebcamBackendLike,
          listDevices: opts.listDevices,
        })
      : ctx.webcamOverlay,
    isGameActive: () => ctx.gameWatcher.isAnyGameOpen(),
    hardwareProbe: async () => {
      const sidecar = ctx.webcamSidecar?.getStatus?.();
      const sidecarRecording = Boolean(sidecar?.active);
      let obsSceneEnabled = false;
      try {
        const st = (await ctx.backend.getWebcamSceneState?.()) as
          | { connected?: boolean; sceneEnabled?: boolean; sceneItemEnabled?: boolean }
          | undefined;
        obsSceneEnabled = Boolean(st && st.connected !== false && (st.sceneItemEnabled ?? st.sceneEnabled));
      } catch {
        obsSceneEnabled = false;
      }
      return {
        sidecarRecording,
        obsSceneEnabled,
        error: sidecar?.lastError ? explainWebcamError(sidecar.lastError) : undefined,
      };
    },
    stopSidecar: async () => ctx.webcamSidecar?.stopActive(),
    openObsPreview: async () => {
      const b = ctx.backend as unknown as {
        openWebcamObsPreview?: () => Promise<{ ok: boolean; error?: string }>;
        primary?: { openWebcamObsPreview?: () => Promise<{ ok: boolean; error?: string }> };
      };
      // ResilientBackendProxy keeps the real OBS backend in `primary`.
      const target = typeof b.openWebcamObsPreview === 'function' ? b : b.primary;
      if (target && typeof target.openWebcamObsPreview === 'function') {
        return target.openWebcamObsPreview();
      }
      return { ok: false, error: 'OBS not connected' };
    },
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
    if (b.mic === undefined && b.discord === undefined && b.rnnoiseEnabled === undefined) {
      res.status(400).json({ error: 'Provide at least one of: mic, discord, rnnoiseEnabled.' });
      return;
    }
    for (const ch of ['mic', 'discord'] as const) {
      if (b[ch] !== undefined && (typeof b[ch] !== 'object' || b[ch] === null || Array.isArray(b[ch]))) {
        res.status(400).json({ error: `${ch} must be an object.` });
        return;
      }
    }
    if (b.rnnoiseEnabled !== undefined && typeof b.rnnoiseEnabled !== 'boolean') {
      res.status(400).json({ error: 'rnnoiseEnabled must be a boolean.' });
      return;
    }
    const micObj = b.mic as Record<string, unknown> | undefined;
    if (micObj && micObj.rnnoiseEnabled !== undefined && typeof micObj.rnnoiseEnabled !== 'boolean') {
      res.status(400).json({ error: 'mic.rnnoiseEnabled must be a boolean.' });
      return;
    }
    const micPatch =
      b.rnnoiseEnabled !== undefined
        ? { ...(micObj ?? {}), rnnoiseEnabled: b.rnnoiseEnabled }
        : micObj;
    res.json(await services.noiseGate.update({ mic: micPatch, discord: b.discord }));
  });

  router.get('/webcam', async (_req, res) => {
    res.json({ config: services.webcam.get(), hardware: await readHardware(services) });
  });

  /** Opens an OBS projector window of "ZeroFrame Webcam" so the user can see the real camera feed. */
  router.post('/webcam/obs-preview', async (_req, res) => {
    // OBS can open this window for us but not close it again, and it would draw all through the match.
    if (services.isGameActive?.()) {
      res.status(409).json({ ok: false, error: 'Not possible while a game is open. Close your game first.' });
      return;
    }
    if (!services.openObsPreview) {
      res.status(409).json({ ok: false, error: 'OBS not connected' });
      return;
    }
    try {
      const r = await services.openObsPreview();
      res.status(r.ok ? 200 : 409).json(r.ok ? { ok: true } : { ok: false, error: r.error ?? 'OBS preview failed' });
    } catch (err) {
      res.status(409).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** Live webcam JPEG for the Studio preview (204 = no frame / camera off / paused while gaming). */
  router.get('/webcam/preview', async (req, res) => {
    if (services.isGameActive?.()) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-ZeroFrame-Preview-Paused', 'game_active');
      res.status(204).end();
      return;
    }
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
    const b = body as Record<string, unknown>;
    if (
      b.captureMode !== undefined &&
      (typeof b.captureMode !== 'string' || !WEBCAM_CAPTURE_MODES.includes(b.captureMode as WebcamCaptureMode))
    ) {
      res.status(400).json({ error: `captureMode must be one of: ${WEBCAM_CAPTURE_MODES.join(', ')}.` });
      return;
    }
    const result = await services.webcam.update(body);
    // Off means off now, not after the match.
    if (result.config.captureMode !== 'sidecar') await services.stopSidecar?.().catch(() => {});
    res.json({ ...result, hardware: await readHardware(services) });
  });

  router.get('/webcam/devices', async (_req, res) => {
    res.json({ devices: await services.webcam.listDevices() });
  });

  return router;
}
