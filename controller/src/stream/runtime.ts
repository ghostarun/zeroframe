import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import { LanDeckServer } from './lanDeckServer.js';
import { StreamStateStore } from './stateStore.js';
import type { StreamSceneId, StreamSoundCueId } from './types.js';

export interface StreamExtensionRuntime {
  readonly router: Router;
  readonly store: StreamStateStore;
  readonly lanDeck: LanDeckServer;
  getDiagnostics(): {
    sseClients: number;
    lanDeckRunning: boolean;
    lanDeckPort: number;
    macroCount: number;
  };
  dispose(): Promise<void>;
}

/**
 * Lazy-loaded ZeroFrame Stream extension runtime.
 * This module is NEVER imported unless `streamExtensionEnabled` is explicitly turned ON!
 */
export async function createStreamExtensionRuntime(
  ctx: ControllerContext,
): Promise<StreamExtensionRuntime> {
  const store = new StreamStateStore();
  const lanDeck = new LanDeckServer(store);
  const unsubscribeBus = ctx.sse.subscribeInternal((event, data) => {
    store.handleZeroFrameBusEvent(event, data);
  });

  // Restore opt-in LAN Phone Deck only if explicitly enabled in persisted settings
  const settings = ctx.db.getSettings();
  if (settings.streamLanDeckEnabled) {
    await lanDeck.start(settings.streamLanDeckPort ?? 4412).catch(() => {});
  }

  const router = Router();

  router.get('/state', (_req, res) => {
    res.json({ state: store.getState() });
  });

  router.patch('/state', (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const pick = <T>(...vals: T[]): T | undefined => vals.find((v) => v !== undefined);
    const patch: Parameters<StreamStateStore['updateState']>[0] = {
      activeScene: pick(b.activeScene, b.scene) as StreamSceneId | undefined,
      layoutMode: b.layoutMode as never,
      theme: b.theme as never,
      gameTitle: pick(b.gameTitle) as string | undefined,
      streamTitle: pick(b.streamTitle, b.title) as string | undefined,
      tickerMessage: pick(b.tickerMessage, b.ticker) as string | undefined,
      countdownSeconds: pick(b.countdownSeconds, b.countdownSec) as number | undefined,
      countdownRunning: b.countdownRunning as boolean | undefined,
      chatEnabled: b.chatEnabled as boolean | undefined,
      goal: b.goal as never,
    };
    let state = store.updateState(patch);
    for (const key of ['wins', 'losses'] as const) {
      const v = b[key];
      if (typeof v === 'number' && Number.isFinite(v)) {
        state = store.bumpCounter(key, { value: v });
      }
    }
    res.json({ state });
  });

  router.get('/events', (_req, res) => {
    store.subscribeSse(res);
  });

  router.post('/macros', (req, res) => {
    try {
      const macro = store.upsertMacro(req.body ?? {});
      res.status(201).json({ macro, state: store.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete('/macros/:id', (req, res) => {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0]! : req.params.id;
      const deleted = store.deleteMacro(id);
      if (!deleted) {
        res.status(404).json({ error: `Macro not found: ${id}` });
        return;
      }
      res.json({ deleted: true, state: store.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/macros/:id/run', (req, res) => {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0]! : req.params.id;
      const result = store.runMacro(id);
      res.json(result);
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/alerts', (req, res) => {
    const body = (req.body ?? {}) as {
      type?: 'clip' | 'clutch' | 'follower' | 'hype' | 'horn' | 'custom';
      title?: string;
      subtitle?: string;
      durationMs?: number;
      sound?: StreamSoundCueId;
    };
    const alert = store.enqueueAlert({
      type: body.type,
      title: String(body.title ?? 'ZeroFrame Alert'),
      subtitle: body.subtitle,
      durationMs: body.durationMs,
      sound: body.sound,
    });
    res.status(201).json({ alert, state: store.getState() });
  });

  router.post('/sound/:cue', (req, res) => {
    try {
      const cue = (Array.isArray(req.params.cue) ? req.params.cue[0]! : req.params.cue) as StreamSoundCueId;
      const trigger = store.triggerSound(cue, { triggerAlert: Boolean(req.body?.triggerAlert) });
      res.json({ trigger, state: store.getState() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/scene', (req, res) => {
    const scene = String(req.body?.scene ?? '') as StreamSceneId;
    const state = store.updateState({ activeScene: scene });
    res.json({ state });
  });

  router.post('/counters/:target', (req, res) => {
    const target = Array.isArray(req.params.target) ? req.params.target[0]! : req.params.target;
    if (!['wins', 'losses', 'clips', 'hype'].includes(target)) {
      res.status(400).json({ error: 'Invalid counter target.' });
      return;
    }
    const state = store.bumpCounter(target as 'wins' | 'losses' | 'clips' | 'hype', {
      delta: typeof req.body?.delta === 'number' ? req.body.delta : undefined,
      value: typeof req.body?.value === 'number' ? req.body.value : undefined,
    });
    res.json({ state });
  });

  // 1-Click Transparent 1920x1080 OBS Browser Source provisioning via ZeroFrame's existing OBS WebSocket!
  router.post('/obs/browser-source', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        sourceName?: string;
        sceneName?: string;
        url?: string;
        width?: number;
        height?: number;
        fps?: number;
      };
      const host = req.headers.host || '127.0.0.1:4410';
      const overlayUrl =
        typeof body.url === 'string' && body.url.trim()
          ? body.url.trim()
          : `http://${host}/?view=stream-overlay`;

      const provisionable = ctx.backend as unknown as {
        ensureBrowserSourceOverlay?: (opts: {
          url: string;
          sourceName?: string;
          sceneName?: string;
          width?: number;
          height?: number;
          fps?: number;
        }) => Promise<{
          ok: boolean;
          action: 'created' | 'updated';
          sceneName: string;
          sourceName: string;
          url: string;
          width: number;
          height: number;
        }>;
      };
      if (typeof provisionable.ensureBrowserSourceOverlay !== 'function') {
        res.status(501).json({ error: 'Active capture backend does not support OBS Browser Source provisioning.' });
        return;
      }
      const result = await provisionable.ensureBrowserSourceOverlay({
        url: overlayUrl,
        sourceName: body.sourceName,
        sceneName: body.sceneName,
        width: body.width ?? 1920,
        height: body.height ?? 1080,
        fps: body.fps ?? 60,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Opt-In LAN Phone Deck controls (QR-paired + revocable macro-only token)
  router.get('/lan-deck/status', async (_req, res) => {
    res.json({ lanDeck: await lanDeck.getStatus() });
  });

  router.post('/lan-deck/toggle', async (req, res) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const rawPort = Number(req.body?.port ?? ctx.db.getSettings().streamLanDeckPort ?? 4412);
      const port = Number.isFinite(rawPort) && rawPort >= 0 && rawPort <= 65535 ? Math.round(rawPort) : 4412;

      if (enabled) {
        const status = await lanDeck.start(port);
        ctx.db.updateSettings({ streamLanDeckEnabled: true, streamLanDeckPort: status.port });
        res.json({ lanDeck: status });
      } else {
        await lanDeck.stop();
        ctx.db.updateSettings({ streamLanDeckEnabled: false });
        res.json({ lanDeck: await lanDeck.getStatus() });
      }
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/lan-deck/rotate-token', async (_req, res) => {
    lanDeck.rotateToken();
    res.json({ lanDeck: await lanDeck.getStatus() });
  });

  router.delete('/lan-deck/token', async (_req, res) => {
    lanDeck.revokeToken();
    res.json({ ok: true, revoked: true, lanDeck: await lanDeck.getStatus() });
  });

  return {
    router,
    store,
    lanDeck,
    getDiagnostics() {
      return {
        sseClients: store.getClientCount(),
        lanDeckRunning: lanDeck.isRunning(),
        lanDeckPort: lanDeck.getBoundPort(),
        macroCount: store.getState().macros.length,
      };
    },
    async dispose() {
      unsubscribeBus();
      // Hide/unload OBS Browser Source immediately when Stream turns OFF (B10: zero VOD/OCR pollution & 0% GPU)
      const overlayToggle = ctx.backend as unknown as {
        setBrowserSourceOverlayVisible?: (v: boolean) => Promise<boolean>;
      };
      if (typeof overlayToggle.setBrowserSourceOverlayVisible === 'function') {
        await overlayToggle.setBrowserSourceOverlayVisible(false).catch(() => {});
      }
      // Close all SSE client streams FIRST so lanDeck.stop() never deadlocks waiting on live phone EventSource sockets (B9)
      store.dispose();
      await lanDeck.stop();
    },
  };
}
