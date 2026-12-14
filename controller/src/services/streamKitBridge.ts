import crypto from 'node:crypto';
import type { ZeroFrameDB } from '../db.js';
import type {
  ClipRecord,
  GameId,
  StreamKitBridgeStatus,
  StreamKitDeliveryResult,
  StreamKitEventPayload,
} from '../types.js';
import { validateStreamKitUrl } from './security.js';
import type { SseHub } from './sse.js';

export const DEFAULT_STREAMKIT_URL = 'http://127.0.0.1:4246';
export const DEFAULT_STREAMKIT_TIMEOUT_MS = 500;
export const MAX_STREAMKIT_TIMEOUT_MS = 2000;
export const STREAMKIT_ZEROFRAME_PATH = '/api/integrations/zeroframe';

const GAME_DISPLAY_NAMES: Record<GameId, string> = {
  overwatch2: 'Overwatch 2',
  valorant: 'Valorant',
  the_finals: 'THE FINALS',
  marvel_rivals: 'Marvel Rivals',
  aaa_generic: 'PC Game',
};

function makeStreamKitEventId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function formatGameDisplayName(game?: GameId | string): string {
  if (!game) return 'Overwatch 2';
  const mapped = GAME_DISPLAY_NAMES[game as GameId];
  return mapped ?? String(game).trim().slice(0, 64);
}

/**
 * Resolves a validated Grand Line Stream Kit v4 integration endpoint:
 * - Strips trailing slashes, query parameters, and hash fragments cleanly
 * - Never blindly appends `/api/alert` when user passes a full endpoint or base URL
 * - Always targets `POST /api/integrations/zeroframe` on an SSRF-allowlisted host
 */
export function buildStreamKitIntegrationUrl(baseUrl: string): string {
  const raw = (baseUrl || DEFAULT_STREAMKIT_URL).trim();
  const check = validateStreamKitUrl(raw || DEFAULT_STREAMKIT_URL);
  if (!check.ok) {
    throw new Error(check.error);
  }

  const parsed = new URL(check.url.toString());
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath === STREAMKIT_ZEROFRAME_PATH) {
    parsed.pathname = STREAMKIT_ZEROFRAME_PATH;
  } else if (cleanPath === '' || cleanPath === '/api' || cleanPath === '/api/alert') {
    parsed.pathname = STREAMKIT_ZEROFRAME_PATH;
  } else if (cleanPath.endsWith(STREAMKIT_ZEROFRAME_PATH)) {
    parsed.pathname = cleanPath;
  } else if (cleanPath.endsWith('/api/alert')) {
    parsed.pathname = `${cleanPath.slice(0, -'/api/alert'.length)}${STREAMKIT_ZEROFRAME_PATH}`;
  } else {
    parsed.pathname = `${cleanPath}${STREAMKIT_ZEROFRAME_PATH}`;
  }

  // Strip query/hash so URL suffix tricks cannot smuggle arbitrary paths/params
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

/** Backwards-compatible alias pointing to the v4 `/api/integrations/zeroframe` builder. */
export const buildStreamKitAlertUrl = buildStreamKitIntegrationUrl;

/**
 * Non-blocking outbound webhook bridge from ZeroFrame v4 -> Grand Line Stream Kit v4.
 *
 * Posts `{ event: 'replay_saved' | 'hype_detected' | 'multikill', title, game, count, eventId }`
 * directly to `POST /api/integrations/zeroframe` with strict loopback/LAN/Tailscale SSRF
 * enforcement and an abort timeout clamped to <= 2000 ms (default 500 ms).
 */
export class StreamKitBridgeService {
  private readonly defaultTimeoutMs: number;
  private deliveriesCount = 0;
  private failuresCount = 0;
  private lastAttemptAt: string | null = null;
  private lastSuccess: boolean | null = null;
  private lastStatusCode: number | null = null;
  private lastLatencyMs: number | null = null;
  private lastEventType: string | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse?: SseHub,
    defaultTimeoutMs = DEFAULT_STREAMKIT_TIMEOUT_MS,
  ) {
    this.defaultTimeoutMs = Math.min(
      MAX_STREAMKIT_TIMEOUT_MS,
      Math.max(50, Math.round(defaultTimeoutMs)),
    );
  }

  getStatus(): StreamKitBridgeStatus {
    const settings = this.db.getSettings();
    return {
      enabled: settings.streamKitSyncEnabled,
      url: settings.streamKitUrl || DEFAULT_STREAMKIT_URL,
      timeoutMs: this.defaultTimeoutMs,
      deliveriesCount: this.deliveriesCount,
      failuresCount: this.failuresCount,
      lastAttemptAt: this.lastAttemptAt,
      lastSuccess: this.lastSuccess,
      lastStatusCode: this.lastStatusCode,
      lastLatencyMs: this.lastLatencyMs,
      lastEventType: this.lastEventType,
      lastError: this.lastError,
    };
  }

  /**
   * Dispatches a ZeroFrame v4 integration event to `POST /api/integrations/zeroframe`
   * with strict SSRF host validation and timeout clamping (`50..2000 ms`). Never throws.
   */
  async dispatchEvent(
    payload: StreamKitEventPayload,
    opts?: {
      eventType?: string;
      force?: boolean;
      urlOverride?: string;
      timeoutMs?: number;
    },
  ): Promise<StreamKitDeliveryResult> {
    const settings = this.db.getSettings();
    const rawUrl = opts?.urlOverride ?? settings.streamKitUrl;
    const eventType = opts?.eventType ?? payload.event;
    const timeoutMs = Math.min(
      MAX_STREAMKIT_TIMEOUT_MS,
      Math.max(50, Math.round(opts?.timeoutMs ?? this.defaultTimeoutMs)),
    );

    let targetUrl: string;
    try {
      targetUrl = buildStreamKitIntegrationUrl(rawUrl);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.failuresCount += 1;
      this.lastAttemptAt = new Date().toISOString();
      this.lastEventType = eventType;
      this.lastSuccess = false;
      this.lastStatusCode = null;
      this.lastLatencyMs = 0;
      this.lastError = errMsg;
      const blocked: StreamKitDeliveryResult = {
        ok: false,
        delivered: false,
        url: rawUrl,
        statusCode: null,
        latencyMs: 0,
        error: errMsg,
        payload,
      };
      this.sse?.broadcast('streamkit.sync', { eventType, result: blocked });
      return blocked;
    }

    if (!opts?.force && !settings.streamKitSyncEnabled) {
      return {
        ok: false,
        delivered: false,
        url: targetUrl,
        statusCode: null,
        latencyMs: 0,
        error: 'Stream Kit sync is disabled in settings.',
        payload,
      };
    }

    const startedAt = Date.now();
    this.lastAttemptAt = new Date(startedAt).toISOString();
    this.lastEventType = eventType;

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    try {
      const res = await fetch(targetUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-ZeroFrame-Source': 'zeroframe-v4',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const latencyMs = Math.max(1, Date.now() - startedAt);
      const ok = res.ok;

      // Consume response body quietly so keep-alive sockets stay healthy
      try {
        await res.text();
      } catch {
        // Ignore body drain errors
      }

      if (ok) {
        this.deliveriesCount += 1;
        this.lastSuccess = true;
        this.lastStatusCode = res.status;
        this.lastLatencyMs = latencyMs;
        this.lastError = null;
      } else {
        this.failuresCount += 1;
        this.lastSuccess = false;
        this.lastStatusCode = res.status;
        this.lastLatencyMs = latencyMs;
        this.lastError = `Stream Kit returned HTTP ${res.status}`;
      }

      const result: StreamKitDeliveryResult = {
        ok,
        delivered: ok,
        url: targetUrl,
        statusCode: res.status,
        latencyMs,
        error: ok ? null : `Stream Kit returned HTTP ${res.status}`,
        payload,
      };
      this.sse?.broadcast('streamkit.sync', { eventType, result });
      return result;
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - startedAt);
      const isAbort =
        (err instanceof Error && err.name === 'AbortError') || controller.signal.aborted;
      const errMsg = isAbort
        ? `Timed out after ${timeoutMs} ms (Stream Kit unreachable or slow)`
        : err instanceof Error
          ? err.message
          : String(err);

      this.failuresCount += 1;
      this.lastSuccess = false;
      this.lastStatusCode = null;
      this.lastLatencyMs = latencyMs;
      this.lastError = errMsg;

      const result: StreamKitDeliveryResult = {
        ok: false,
        delivered: false,
        url: targetUrl,
        statusCode: null,
        latencyMs,
        error: errMsg,
        payload,
      };
      this.sse?.broadcast('streamkit.sync', { eventType, result });
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Fire-and-forget notification when a replay is saved (F8 / manual / OBS external).
   */
  notifyReplaySaved(clip: ClipRecord, _saveDurationMs: number): void {
    const settings = this.db.getSettings();
    if (!settings.streamKitSyncEnabled) return;

    const payload: StreamKitEventPayload = {
      event: 'replay_saved',
      title: (clip.title || 'Instant Replay Saved').slice(0, 64),
      game: formatGameDisplayName(clip.game),
      count: 1,
      eventId: makeStreamKitEventId('zf_replay'),
    };

    void this.dispatchEvent(payload, { eventType: 'replay_saved' });
  }

  /**
   * Fire-and-forget notification when Mic-Hype Auto-Save captures a reaction spike.
   */
  notifyHypeAutoSave(
    clip: ClipRecord,
    meta: { peakDb: number; deltaDb: number; mergedCount: number },
  ): void {
    const settings = this.db.getSettings();
    if (!settings.streamKitSyncEnabled) return;

    const count = Math.max(1, Math.min(25, Math.round(meta.mergedCount || 1)));
    const payload: StreamKitEventPayload = {
      event: 'hype_detected',
      title: (clip.title || `Mic Hype +${meta.deltaDb.toFixed(1)} dB`).slice(0, 64),
      game: formatGameDisplayName(clip.game),
      count,
      eventId: makeStreamKitEventId('zf_hype'),
    };

    void this.dispatchEvent(payload, { eventType: 'hype_detected' });
  }

  /**
   * Fire-and-forget notification when the Idle-Only OW2 Killfeed Scanner completes.
   */
  notifyScannerCompleted(
    clip: ClipRecord,
    summary: { markersAdded: number; multikillCount: number; detail: string },
  ): void {
    const settings = this.db.getSettings();
    if (!settings.streamKitSyncEnabled) return;

    const hasMultiKill = summary.multikillCount > 0;
    const payload: StreamKitEventPayload = hasMultiKill
      ? {
          event: 'multikill',
          title: `${clip.title || 'OW2 Multi-Kill'}`.slice(0, 64),
          game: formatGameDisplayName(clip.game),
          count: Math.max(1, Math.min(25, Math.round(summary.multikillCount))),
          eventId: makeStreamKitEventId('zf_mk'),
        }
      : {
          event: 'replay_saved',
          title: `${clip.title || 'OW2 Killfeed Scan Complete'}`.slice(0, 64),
          game: formatGameDisplayName(clip.game),
          count: 1,
          eventId: makeStreamKitEventId('zf_scan'),
        };

    void this.dispatchEvent(payload, { eventType: payload.event });
  }

  /**
   * Explicit 1-click "Test Stream Kit Sync" trigger (`POST /api/integrations/streamkit/test`).
   * Always sends (force: true) so the user can test connectivity before toggling sync on.
   */
  async sendTestAlert(opts?: {
    url?: string;
    title?: string;
    game?: string;
    subtitle?: string;
    timeoutMs?: number;
  }): Promise<StreamKitDeliveryResult> {
    const payload: StreamKitEventPayload = {
      event: 'replay_saved',
      title: opts?.title?.trim().slice(0, 64) || 'ZeroFrame v4 Link Online',
      game: opts?.game?.trim().slice(0, 64) || 'Overwatch 2',
      count: 1,
      eventId: makeStreamKitEventId('zf_test'),
    };

    return this.dispatchEvent(payload, {
      eventType: 'test_alert',
      force: true,
      urlOverride: opts?.url,
      timeoutMs: opts?.timeoutMs,
    });
  }
}
