import type { ZeroFrameDB } from '../db.js';
import type { GameId } from '../types.js';
import {
  normalizeNtfyUrl,
  validateDiscordWebhookUrl,
  validateNtfyUrl,
} from './security.js';
import type { SseHub } from './sse.js';

export type QueueAlertKind =
  | 'match_found'
  | 'inactivity_warning'
  | 'match_summary'
  | 'recording_started'
  | 'recording_stopped'
  | 'clip_saved'
  | 'capture_warning'
  | 'test';

export type DesktopChimeStyle =
  | 'match_found'
  | 'urgent'
  | 'rec_start'
  | 'rec_stop'
  | 'clip_saved'
  | 'warning';

export interface DesktopQueueAlertEvent {
  seq: number;
  kind: QueueAlertKind;
  game: GameId | null;
  activeProcess: string | null;
  title: string;
  body: string;
  playChime: boolean;
  urgentChime: boolean;
  chimeStyle?: DesktopChimeStyle;
  showToast?: boolean;
  autoFocus: boolean;
  remainingSec?: number | null;
  kickEpoch?: number | null;
  kickAtIso?: string | null;
  createdAt: string;
}

export interface ActiveInactivityCountdown {
  active: boolean;
  game: GameId;
  remainingSec: number;
  kickEpoch: number;
  kickAtIso: string;
  detectedAt: string;
}

export interface ChannelDeliveryResult {
  sent: boolean;
  skipped?: boolean;
  statusCode: number | null;
  latencyMs: number;
  error?: string;
}

export interface QueueAlertDispatchResult {
  event: DesktopQueueAlertEvent;
  ntfy: ChannelDeliveryResult;
  discord: ChannelDeliveryResult;
}

export type AlertFetchFn = typeof fetch;

export const QUEUE_ALERT_HTTP_TIMEOUT_MS = 3000;
/** ZeroFrame can stay open for days in the tray, so a forgotten "mute this session" must end by itself. */
export const SESSION_MUTE_MAX_MS = 12 * 60 * 60 * 1000;

export function formatDiscordMention(raw: string | undefined | null): string {
  const trimmed = String(raw ?? '')
    .trim()
    .replace(/^\\+/, '');
  if (!trimmed) return '';
  // Raw 17–20 digit Discord snowflake User ID -> real clickable & ringing <@id> mention!
  if (/^\d{17,20}$/.test(trimmed)) {
    return `<@${trimmed}>`;
  }
  // Already formatted <@id>, <@!id>, or <@&roleId>
  if (/^<@[!&]?\d{17,20}>$/.test(trimmed)) {
    return trimmed;
  }
  // Plain handle fallback (e.g. yourname -> @yourname)
  const cleanHandle = trimmed.replace(/^@+/, '').replace(/[\r\n]/g, '').slice(0, 64);
  return cleanHandle ? `@${cleanHandle}` : '';
}

function toAsciiHeaderValue(value: string): string {
  return String(value ?? '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u00b7/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function gameDisplayName(game: GameId | null): string {
  if (game === 'valorant') return 'Valorant';
  if (game === 'overwatch2') return 'Overwatch 2';
  if (game === 'the_finals') return 'THE FINALS';
  return 'Game';
}

function gameProcessName(game: GameId | null): string | null {
  if (game === 'valorant') return 'VALORANT-Win64-Shipping.exe';
  if (game === 'overwatch2') return 'Overwatch.exe';
  if (game === 'the_finals') return 'Discovery-e.exe';
  return null;
}

/**
 * 100% Read-Only Match Found, OW2 Inactivity Warning & Match Summary Alert Service.
 * - Zero game memory hooks, zero keyboard/mouse input injection.
 * - All external pushes (ntfy.sh / Discord Webhook) run asynchronously with a strict 3s timeout
 *   and never throw or block OCR / OBS capture loops.
 * - Never logs raw ntfy tokens, topic URLs, or Discord webhook URLs.
 */
export class QueueAlertService {
  private readonly db: ZeroFrameDB;
  private readonly sse: SseHub;
  private readonly fetchFn: AlertFetchFn;
  private seq = 0;
  private lastDesktopAlert: DesktopQueueAlertEvent | null = null;
  private activeInactivity: ActiveInactivityCountdown | null = null;
  private lastInactivitySentMs = 0;
  private readonly lastCaptureFeedbackMs = new Map<string, number>();
  private sessionMutedAtMs: number | null = null;

  constructor(opts: { db: ZeroFrameDB; sse: SseHub; fetchFn?: AlertFetchFn }) {
    this.db = opts.db;
    this.sse = opts.sse;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * No phone or Discord alerts for the rest of this session. Kept in memory on purpose: the saved settings stay as
   * they are, so the alerts are back after ZeroFrame restarts, and after SESSION_MUTE_MAX_MS at the latest.
   */
  public muteForSession(): void {
    this.sessionMutedAtMs = Date.now();
  }

  public clearSessionMute(): void {
    this.sessionMutedAtMs = null;
  }

  public isMutedForSession(): boolean {
    if (this.sessionMutedAtMs !== null && Date.now() - this.sessionMutedAtMs >= SESSION_MUTE_MAX_MS) {
      this.sessionMutedAtMs = null;
    }
    return this.sessionMutedAtMs !== null;
  }

  public getLatestDesktopAlert(): DesktopQueueAlertEvent | null {
    return this.lastDesktopAlert ? { ...this.lastDesktopAlert } : null;
  }

  public getActiveInactivity(): ActiveInactivityCountdown | null {
    if (!this.activeInactivity) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec > this.activeInactivity.kickEpoch + 2) {
      this.activeInactivity = null;
      return null;
    }
    return {
      ...this.activeInactivity,
      remainingSec: Math.max(0, this.activeInactivity.kickEpoch - nowSec),
    };
  }

  public clearInactivityBanner(): void {
    const hadActive = this.activeInactivity !== null;
    this.activeInactivity = null;
    this.lastInactivitySentMs = 0;
    if (hadActive) {
      this.sse.broadcast('queue.inactivity_cleared', { clearedAt: new Date().toISOString() });
    }
  }

  /**
   * Subtle in-game capture status chime & non-focus-stealing Windows tray notification
   * confirming when recording starts/stops, clips/bookmarks save, or OBS drops out mid-game.
   * Respects `captureFeedbackChimes` and `captureFeedbackToasts` independently (can be muted anytime).
   * Failure warnings (`capture_warning`) ignore both switches: a recording problem must always be heard and seen.
   */
  public notifyCaptureFeedback(input: {
    kind: 'recording_started' | 'recording_stopped' | 'clip_saved' | 'capture_warning';
    chimeStyle: DesktopChimeStyle;
    game?: GameId | null;
    title: string;
    body: string;
    force?: boolean;
  }): DesktopQueueAlertEvent | null {
    const settings = this.db.getSettings();
    const always = input.force === true || input.kind === 'capture_warning';
    const playChime = always || Boolean(settings.captureFeedbackChimes ?? true);
    const showToast = always || Boolean(settings.captureFeedbackToasts ?? true);
    if (!playChime && !showToast) {
      return null;
    }

    const nowMs = Date.now();
    if (!input.force) {
      const prev = this.lastCaptureFeedbackMs.get(input.kind) ?? 0;
      if (nowMs - prev < 2500) {
        return null;
      }
      this.lastCaptureFeedbackMs.set(input.kind, nowMs);
    }

    return this.recordDesktopEvent({
      kind: input.kind,
      game: input.game ?? null,
      activeProcess: gameProcessName(input.game ?? null),
      title: input.title,
      body: input.body,
      playChime,
      urgentChime: input.chimeStyle === 'urgent',
      chimeStyle: input.chimeStyle,
      showToast,
      autoFocus: false,
    });
  }

  public sendTestCaptureChime(style: DesktopChimeStyle = 'rec_start'): DesktopQueueAlertEvent {
    const labels: Record<DesktopChimeStyle, { title: string; body: string; kind: 'recording_started' | 'recording_stopped' | 'clip_saved' | 'capture_warning' }> = {
      rec_start: {
        kind: 'recording_started',
        title: 'Recording started',
        body: 'This is how the start of a recording sounds.',
      },
      rec_stop: {
        kind: 'recording_stopped',
        title: 'Recording ended',
        body: 'This is how the end of a recording sounds.',
      },
      clip_saved: {
        kind: 'clip_saved',
        title: 'Clip or bookmark saved',
        body: 'This is how a saved clip sounds.',
      },
      warning: {
        kind: 'capture_warning',
        title: 'Recording problem',
        body: 'This is how a recording problem sounds.',
      },
      match_found: {
        kind: 'recording_started',
        title: 'Match found',
        body: 'This is how a found match sounds.',
      },
      urgent: {
        kind: 'capture_warning',
        title: 'Move now',
        body: 'This is how the warning before you are removed sounds.',
      },
    };
    const meta = labels[style] ?? labels.rec_start;
    return this.recordDesktopEvent({
      kind: meta.kind,
      game: null,
      activeProcess: null,
      title: meta.title,
      body: meta.body,
      playChime: true,
      urgentChime: style === 'urgent',
      chimeStyle: style,
      showToast: true,
      autoFocus: false,
    });
  }

  public notifyMatchFound(input: {
    game: GameId;
    mapName?: string | null;
    gameMode?: string | null;
    reason?: string;
  }): void {
    const settings = this.db.getSettings();
    if (!settings.queueAlertsEnabled) return;

    const gameLabel = gameDisplayName(input.game);
    const mapPart = input.mapName ? ` · ${input.mapName}` : '';
    const modePart = input.gameMode ? ` (${input.gameMode})` : '';
    const title = `Match Found — ${gameLabel}${mapPart}`;
    const body = `Queue popped${modePart}! Time to lock in.`;

    const event = this.recordDesktopEvent({
      kind: 'match_found',
      game: input.game,
      activeProcess: gameProcessName(input.game),
      title,
      body,
      playChime: Boolean(settings.queueAlertLocalChime ?? true),
      urgentChime: false,
      autoFocus: Boolean(settings.queueAlertAutoFocus ?? false),
    });

    void event;
    if (this.isMutedForSession()) return;

    // Fire-and-forget async webhooks (strict 3s timeout, zero blocking on OCR loop)
    if (settings.queueAlertNtfyUrl && (settings.queueAlertNtfyEnabled ?? true)) {
      void this.postNtfy({
        rawUrl: settings.queueAlertNtfyUrl,
        token: settings.queueAlertNtfyToken,
        title,
        message: body,
        priority: 'high',
        tags: 'video_game,bell',
      }).catch(() => {});
    }

    if (settings.queueAlertDiscordWebhookUrl && (settings.queueAlertDiscordEnabled ?? true)) {
      void this.postDiscordEmbed({
        webhookUrl: settings.queueAlertDiscordWebhookUrl,
        mention: settings.queueAlertDiscordMention,
        title,
        description: body,
        color: 0xff8c5a,
        fields: [
          { name: 'Game', value: gameLabel, inline: true },
          ...(input.mapName ? [{ name: 'Map', value: input.mapName, inline: true }] : []),
          ...(input.gameMode ? [{ name: 'Mode', value: input.gameMode, inline: true }] : []),
        ],
      }).catch(() => {});
    }
  }

  public notifyInactivityWarning(input: {
    game: GameId;
    matchedText?: string | null;
    remainingSec?: number | null;
    isFinalCountdown?: boolean;
  }): { sent: boolean; kickEpoch: number | null; remainingSec: number | null } {
    const settings = this.db.getSettings();
    if (!settings.queueAlertsEnabled || !(settings.queueAlertInactivityEnabled ?? true)) {
      return { sent: false, kickEpoch: null, remainingSec: null };
    }

    const defaultSec =
      typeof settings.queueAlertInactivityDefaultSec === 'number' &&
      Number.isFinite(settings.queueAlertInactivityDefaultSec) &&
      settings.queueAlertInactivityDefaultSec >= 5 &&
      settings.queueAlertInactivityDefaultSec <= 90
        ? Math.round(settings.queueAlertInactivityDefaultSec)
        : 45;
    const effectiveSec =
      typeof input.remainingSec === 'number' &&
      Number.isFinite(input.remainingSec) &&
      input.remainingSec >= 1 &&
      input.remainingSec <= 90
        ? Math.round(input.remainingSec)
        : input.isFinalCountdown
          ? 10
          : defaultSec;

    const nowMs = Date.now();
    const kickEpoch = Math.floor(nowMs / 1000) + effectiveSec;
    const kickDate = new Date(kickEpoch * 1000);
    const kickAtIso = kickDate.toISOString();
    const clockStr = [
      String(kickDate.getHours()).padStart(2, '0'),
      String(kickDate.getMinutes()).padStart(2, '0'),
      String(kickDate.getSeconds()).padStart(2, '0'),
    ].join(':');

    // Always keep live countdown state fresh for Studio & 2nd-monitor widget
    this.activeInactivity = {
      active: true,
      game: input.game,
      remainingSec: effectiveSec,
      kickEpoch,
      kickAtIso,
      detectedAt: new Date(nowMs).toISOString(),
    };

    // 22s cooldown (reset immediately when banner clears) so it doesn't spam every OCR tick
    if (nowMs - this.lastInactivitySentMs < 22_000) {
      return { sent: false, kickEpoch, remainingSec: effectiveSec };
    }
    this.lastInactivitySentMs = nowMs;

    const gameLabel = gameDisplayName(input.game);
    const title = `INACTIVITY WARNING — ${gameLabel}`;
    const ntfyBody = `Move in-game now! Kickout in ~${effectiveSec}s (by ${clockStr}). Read-only OCR alert.`;
    const discordDesc = `Move in-game now! Kickout **<t:${kickEpoch}:R>** (by <t:${kickEpoch}:T>).\n*100% read-only OCR alert — zero input injection.*`;

    this.recordDesktopEvent({
      kind: 'inactivity_warning',
      game: input.game,
      activeProcess: gameProcessName(input.game),
      title,
      body: ntfyBody,
      playChime: Boolean(settings.queueAlertLocalChime ?? true),
      urgentChime: true,
      autoFocus: Boolean(settings.queueAlertAutoFocus ?? false),
      remainingSec: effectiveSec,
      kickEpoch,
      kickAtIso,
    });

    const muted = this.isMutedForSession();
    if (!muted && settings.queueAlertNtfyUrl && (settings.queueAlertNtfyEnabled ?? true)) {
      void this.postNtfy({
        rawUrl: settings.queueAlertNtfyUrl,
        token: settings.queueAlertNtfyToken,
        title,
        message: ntfyBody,
        priority: 'urgent',
        tags: 'rotating_light,warning',
      }).catch(() => {});
    }

    if (!muted && settings.queueAlertDiscordWebhookUrl && (settings.queueAlertDiscordEnabled ?? true)) {
      void this.postDiscordEmbed({
        webhookUrl: settings.queueAlertDiscordWebhookUrl,
        mention: settings.queueAlertDiscordMention,
        title,
        description: discordDesc,
        color: 0xff4655,
        fields: [
          { name: 'Game', value: gameLabel, inline: true },
          { name: 'Kickout Countdown', value: `<t:${kickEpoch}:R>`, inline: true },
          { name: 'Kickout Time', value: `<t:${kickEpoch}:T>`, inline: true },
        ],
      }).catch(() => {});
    }

    return { sent: true, kickEpoch, remainingSec: effectiveSec };
  }

  public notifyMatchSummary(input: {
    game: GameId;
    mapName?: string | null;
    gameMode?: string | null;
    result?: string | null;
    clipCount: number;
    durationSec?: number | null;
  }): void {
    const settings = this.db.getSettings();
    if (
      !settings.queueAlertsEnabled ||
      this.isMutedForSession() ||
      !(settings.queueAlertDiscordEnabled ?? true) ||
      !settings.queueAlertDiscordMatchSummary ||
      !settings.queueAlertDiscordWebhookUrl
    ) {
      return;
    }

    const gameLabel = gameDisplayName(input.game);
    const mapLabel = input.mapName || 'Match';
    const resultLabel = input.result ? input.result.toUpperCase() : 'COMPLETED';
    const mins =
      typeof input.durationSec === 'number' && input.durationSec > 0
        ? `${Math.floor(input.durationSec / 60)}m ${Math.round(input.durationSec % 60)}s`
        : null;
    const color =
      input.result === 'victory' ? 0x38d39f : input.result === 'defeat' ? 0xff4655 : 0xff8c5a;

    void this.postDiscordEmbed({
      webhookUrl: settings.queueAlertDiscordWebhookUrl,
      mention: settings.queueAlertDiscordMention,
      title: `Match Summary — ${gameLabel} · ${mapLabel}`,
      description: `Match finished (**${resultLabel}**) — ready to review in ZeroFrame Studio.`,
      color,
      fields: [
        { name: 'Result', value: resultLabel, inline: true },
        { name: 'Clips Saved', value: String(input.clipCount), inline: true },
        ...(mins ? [{ name: 'Duration', value: mins, inline: true }] : []),
        ...(input.gameMode ? [{ name: 'Mode', value: input.gameMode, inline: true }] : []),
      ],
    }).catch(() => {});
  }

  public async sendTestAlert(opts?: {
    channel?: 'all' | 'local' | 'ntfy' | 'discord';
    ntfyUrl?: string;
    ntfyToken?: string;
    discordWebhookUrl?: string;
    playChime?: boolean;
    autoFocus?: boolean;
  }): Promise<QueueAlertDispatchResult> {
    const settings = this.db.getSettings();
    const channel = opts?.channel ?? 'all';
    const title = 'ZeroFrame Test Alert — Match Found!';
    const body = 'Read-only Match Found & Queue Alerts are configured and working.';

    const event = this.recordDesktopEvent({
      kind: 'test',
      game: 'overwatch2',
      activeProcess: null,
      title,
      body,
      playChime:
        channel === 'local' || channel === 'all'
          ? (opts?.playChime ?? settings.queueAlertLocalChime ?? true)
          : false,
      urgentChime: false,
      autoFocus: false, // Never steal focus during a test button click inside Studio
    });

    const ntfyTarget =
      opts?.ntfyUrl !== undefined ? opts.ntfyUrl : (settings.queueAlertNtfyUrl ?? '');
    const ntfyToken =
      opts?.ntfyToken !== undefined ? opts.ntfyToken : (settings.queueAlertNtfyToken ?? '');
    const discordTarget =
      opts?.discordWebhookUrl !== undefined
        ? opts.discordWebhookUrl
        : (settings.queueAlertDiscordWebhookUrl ?? '');

    const ntfy: ChannelDeliveryResult =
      channel === 'ntfy' || channel === 'all'
        ? ntfyTarget.trim()
          ? await this.postNtfy({
              rawUrl: ntfyTarget,
              token: ntfyToken,
              title,
              message: body,
              priority: 'high',
              tags: 'video_game,white_check_mark',
            })
          : { sent: false, skipped: true, statusCode: null, latencyMs: 0, error: 'No ntfy topic URL configured.' }
        : { sent: false, skipped: true, statusCode: null, latencyMs: 0 };

    const discord: ChannelDeliveryResult =
      channel === 'discord' || channel === 'all'
        ? discordTarget.trim()
          ? await this.postDiscordEmbed({
              webhookUrl: discordTarget,
              mention: settings.queueAlertDiscordMention,
              title,
              description: body,
              color: 0x38d39f,
              fields: [
                { name: 'Mode', value: '100% Read-Only OCR', inline: true },
                { name: 'Status', value: 'Connected', inline: true },
              ],
            })
          : {
              sent: false,
              skipped: true,
              statusCode: null,
              latencyMs: 0,
              error: 'No Discord Webhook URL configured.',
            }
        : { sent: false, skipped: true, statusCode: null, latencyMs: 0 };

    return { event, ntfy, discord };
  }

  private recordDesktopEvent(
    payload: Omit<DesktopQueueAlertEvent, 'seq' | 'createdAt'>,
  ): DesktopQueueAlertEvent {
    this.seq += 1;
    const ev: DesktopQueueAlertEvent = {
      ...payload,
      seq: this.seq,
      createdAt: new Date().toISOString(),
    };
    this.lastDesktopAlert = ev;
    this.sse.broadcast('queue.alert', ev);
    return ev;
  }

  private async postNtfy(params: {
    rawUrl: string;
    token?: string;
    title: string;
    message: string;
    priority: 'default' | 'high' | 'urgent';
    tags: string;
  }): Promise<ChannelDeliveryResult> {
    const check = validateNtfyUrl(params.rawUrl);
    if (!check.ok) {
      return { sent: false, statusCode: null, latencyMs: 0, error: check.error };
    }
    const targetUrl = normalizeNtfyUrl(check.url);
    const t0 = Date.now();
    try {
      const headers: Record<string, string> = {
        Title: toAsciiHeaderValue(params.title) || 'ZeroFrame Alert',
        Priority: params.priority,
        Tags: toAsciiHeaderValue(params.tags),
        'Content-Type': 'text/plain; charset=utf-8',
      };
      if (params.token && params.token.trim()) {
        headers.Authorization = `Bearer ${params.token.trim()}`;
      }
      const res = await this.fetchFn(targetUrl, {
        method: 'POST',
        headers,
        body: params.message,
        signal: AbortSignal.timeout(QUEUE_ALERT_HTTP_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - t0;
      if (!res.ok) {
        return {
          sent: false,
          statusCode: res.status,
          latencyMs,
          error: `ntfy server responded with HTTP ${res.status}`,
        };
      }
      return { sent: true, statusCode: res.status, latencyMs };
    } catch (err) {
      return {
        sent: false,
        statusCode: null,
        latencyMs: Date.now() - t0,
        error: err instanceof Error ? err.message : 'ntfy request failed',
      };
    }
  }

  private async postDiscordEmbed(params: {
    webhookUrl: string;
    mention?: string;
    title: string;
    description: string;
    color: number;
    fields?: Array<{ name: string; value: string; inline?: boolean }>;
  }): Promise<ChannelDeliveryResult> {
    const check = validateDiscordWebhookUrl(params.webhookUrl);
    if (!check.ok) {
      return { sent: false, statusCode: null, latencyMs: 0, error: check.error };
    }
    const t0 = Date.now();
    const formattedMention = formatDiscordMention(params.mention);
    const payload: Record<string, unknown> = {
      username: 'ZeroFrame',
      ...(formattedMention
        ? {
            content: formattedMention,
            allowed_mentions: { parse: ['users', 'roles'] },
          }
        : {}),
      embeds: [
        {
          title: params.title,
          description: params.description,
          color: params.color,
          fields: params.fields ?? [],
          footer: { text: 'ZeroFrame · Read-Only Queue Alert' },
          timestamp: new Date().toISOString(),
        },
      ],
    };
    try {
      const res = await this.fetchFn(check.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(QUEUE_ALERT_HTTP_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - t0;
      if (!res.ok) {
        return {
          sent: false,
          statusCode: res.status,
          latencyMs,
          error: `Discord webhook responded with HTTP ${res.status}`,
        };
      }
      return { sent: true, statusCode: res.status, latencyMs };
    } catch (err) {
      return {
        sent: false,
        statusCode: null,
        latencyMs: Date.now() - t0,
        error: err instanceof Error ? err.message : 'Discord webhook request failed',
      };
    }
  }
}
