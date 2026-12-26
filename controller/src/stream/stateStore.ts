import crypto from 'node:crypto';
import type { Response } from 'express';
import type {
  MacroAction,
  StreamAlertEvent,
  StreamAlertType,
  StreamBroadcastThemeId,
  StreamChatBadge,
  StreamChatMessage,
  StreamGoalState,
  StreamLayoutMode,
  StreamMacro,
  StreamMacroAccent,
  StreamMacroRunRecord,
  StreamOverlayFxEvent,
  StreamOverlayFxType,
  StreamSceneId,
  StreamSoundCueId,
  StreamSoundboardTrigger,
  StreamState,
} from './types.js';

const VALID_SCENES = new Set<StreamSceneId>(['starting', 'live_gameplay', 'brb', 'ending']);
const VALID_LAYOUTS = new Set<StreamLayoutMode>(['gameplay_hud', 'just_chatting', 'cinema_clean', 'pip_focus']);
const VALID_THEMES = new Set<StreamBroadcastThemeId>(['astra_crimson', 'obsidian_minimal', 'cyber_mint', 'ember_gold']);
const VALID_BADGES = new Set<StreamChatBadge>(['HOST', 'MOD', 'SQUAD', 'VIP', 'VIEWER']);
const VALID_ALERTS = new Set<StreamAlertType>(['clip', 'clutch', 'follower', 'hype', 'horn', 'custom']);
const VALID_SOUNDS = new Set<StreamSoundCueId>(['clip', 'clutch', 'horn', 'hype', 'follower', 'victory', 'defeat', 'airhorn']);
const VALID_FX = new Set<StreamOverlayFxType>(['edge_pulse', 'radial_shockwave']);
const VALID_ACCENTS = new Set<StreamMacroAccent>(['crimson', 'mint', 'amber', 'cyan', 'violet']);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const MAX_SSE_CLIENTS = 64;
const MAX_CLIENT_BUFFER_BYTES = 256 * 1024;
const MAX_STALLED_WRITES = 16;
const MAX_STALLED_MS = 2000;
const MAX_MACROS = 20;

interface StreamSseClient {
  id: number;
  res: Response;
  /** An overlay page inside OBS (its browser names OBS), not Studio's own page or the phone deck. */
  isObsSource: boolean;
  stalledWrites: number;
  stalledSinceMs: number | null;
}

const SOUND_DEFAULTS: Record<
  StreamSoundCueId,
  { label: string; alertType: StreamAlertType; title: string; subtitle: string; durationMs: number }
> = {
  clip: {
    label: 'CLIP SAVED',
    alertType: 'clip',
    title: 'CLIP SAVED',
    subtitle: 'ZEROFRAME CAPTURE LOCKED',
    durationMs: 3600,
  },
  clutch: {
    label: 'CLUTCH',
    alertType: 'clutch',
    title: 'CLUTCH PLAY',
    subtitle: 'LOCKED IN UNDER PRESSURE',
    durationMs: 4200,
  },
  horn: {
    label: 'LIVE HORN',
    alertType: 'horn',
    title: 'WE ARE LIVE',
    subtitle: 'BROADCAST ONLINE · 1080P60',
    durationMs: 4400,
  },
  hype: {
    label: 'HYPE',
    alertType: 'hype',
    title: 'HYPE MOMENT',
    subtitle: 'BIG PLAY DETECTED',
    durationMs: 3800,
  },
  follower: {
    label: 'NEW FOLLOWER',
    alertType: 'follower',
    title: 'NEW FOLLOWER',
    subtitle: 'WELCOME TO THE STREAM',
    durationMs: 4600,
  },
  victory: {
    label: 'VICTORY',
    alertType: 'clutch',
    title: 'MATCH VICTORY',
    subtitle: 'GG WELL PLAYED · +1 WIN',
    durationMs: 4400,
  },
  defeat: {
    label: 'NEXT QUEUE',
    alertType: 'custom',
    title: 'WE GO AGAIN',
    subtitle: 'RESETTING FOR NEXT MATCH',
    durationMs: 3600,
  },
  airhorn: {
    label: 'AIRHORN',
    alertType: 'hype',
    title: 'MAXIMUM HYPE',
    subtitle: 'POP-OFF CONFIRMED',
    durationMs: 3600,
  },
};

export function createBuiltInStreamMacros(now = Date.now()): StreamMacro[] {
  return [
    {
      id: 'clutch_popoff',
      name: 'Clutch Pop-Off',
      shortLabel: 'CLUTCH',
      description: 'Clutch alert + SFX + crimson/mint edge pulse (W/L counted by the match result)',
      accent: 'crimson',
      builtIn: true,
      createdAt: now,
      actions: [
        { kind: 'sound', cue: 'clutch' },
        {
          kind: 'alert',
          alertType: 'clutch',
          title: 'CLUTCH PLAY',
          subtitle: 'CLEAN FINISH · LOCKED IN',
          durationMs: 4400,
          sound: 'clutch',
        },
        { kind: 'fx', effect: 'edge_pulse', primaryColor: '#ff4655', secondaryColor: '#2ee6a6' },
      ],
    },
    {
      id: 'clean_wipe',
      name: 'Clean Wipe',
      shortLabel: 'WIPE / ACE',
      description: 'Hype alert + radial shockwave + +1 Hype & Goal progress',
      accent: 'mint',
      builtIn: true,
      createdAt: now,
      actions: [
        { kind: 'counter', target: 'hype', delta: 1 },
        { kind: 'goal', delta: 1 },
        { kind: 'sound', cue: 'airhorn' },
        {
          kind: 'alert',
          alertType: 'hype',
          title: 'TEAM WIPE',
          subtitle: 'ZEROFRAME HIGHLIGHT MARKED',
          durationMs: 4200,
          sound: 'airhorn',
        },
        { kind: 'fx', effect: 'radial_shockwave', primaryColor: '#ff4655', secondaryColor: '#38bdf8' },
      ],
    },
    {
      id: 'brb_5min',
      name: 'BRB (5:00)',
      shortLabel: 'BRB 5:00',
      description: 'Switches to BRB + starts 5:00 countdown + updates ticker',
      accent: 'violet',
      builtIn: true,
      createdAt: now,
      actions: [
        { kind: 'scene', scene: 'brb' },
        { kind: 'countdown', seconds: 300, running: true },
        { kind: 'ticker', message: 'Be right back — quick water break!' },
      ],
    },
    {
      id: 'going_live',
      name: 'Going Live',
      shortLabel: 'GO LIVE',
      description: 'Switches to Live Gameplay + intro banner + pulse',
      accent: 'cyan',
      builtIn: true,
      createdAt: now,
      actions: [
        { kind: 'scene', scene: 'live_gameplay' },
        { kind: 'sound', cue: 'horn' },
        {
          kind: 'alert',
          alertType: 'horn',
          title: 'LIVE GAMEPLAY',
          subtitle: 'ZEROFRAME BROADCAST ACTIVE',
          durationMs: 4400,
          sound: 'horn',
        },
        { kind: 'fx', effect: 'edge_pulse', primaryColor: '#ff4655', secondaryColor: '#2ee6a6' },
      ],
    },
    {
      id: 'reset_wl',
      name: 'Reset Session W/L',
      shortLabel: 'RESET W/L',
      description: 'Resets session wins & losses counters cleanly to 0–0',
      accent: 'amber',
      builtIn: true,
      createdAt: now,
      actions: [
        { kind: 'counter', target: 'wins', value: 0 },
        { kind: 'counter', target: 'losses', value: 0 },
        { kind: 'ticker', message: 'Fresh session — 0W / 0L' },
      ],
    },
  ];
}

function clampCounter(n: number): number {
  return Math.max(0, Math.min(999_999, Math.round(n)));
}

function validateColor(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const s = String(raw).trim();
  return HEX_COLOR_RE.test(s) ? s : undefined;
}

export function validateMacroAction(raw: unknown): MacroAction {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Macro action must be an object');
  }
  const a = raw as Record<string, unknown>;
  switch (a.kind) {
    case 'scene': {
      const scene = String(a.scene ?? '') as StreamSceneId;
      if (!VALID_SCENES.has(scene)) throw new Error(`Invalid scene: ${scene}`);
      return { kind: 'scene', scene };
    }
    case 'layout': {
      const layoutMode = String(a.layoutMode ?? '') as StreamLayoutMode;
      if (!VALID_LAYOUTS.has(layoutMode)) throw new Error(`Invalid layoutMode: ${layoutMode}`);
      return { kind: 'layout', layoutMode };
    }
    case 'theme': {
      const theme = String(a.theme ?? '') as StreamBroadcastThemeId;
      if (!VALID_THEMES.has(theme)) throw new Error(`Invalid theme: ${theme}`);
      return { kind: 'theme', theme };
    }
    case 'sound': {
      const cue = String(a.cue ?? '') as StreamSoundCueId;
      if (!VALID_SOUNDS.has(cue)) throw new Error(`Invalid sound cue: ${cue}`);
      return { kind: 'sound', cue };
    }
    case 'alert': {
      const title = String(a.title ?? '').trim().slice(0, 64);
      if (!title) throw new Error('Alert action requires a non-empty title');
      const alertType = VALID_ALERTS.has(String(a.alertType) as StreamAlertType)
        ? (String(a.alertType) as StreamAlertType)
        : 'custom';
      const sound = VALID_SOUNDS.has(String(a.sound) as StreamSoundCueId)
        ? (String(a.sound) as StreamSoundCueId)
        : undefined;
      return {
        kind: 'alert',
        alertType,
        title,
        subtitle: String(a.subtitle ?? '').trim().slice(0, 110),
        durationMs: Math.max(1500, Math.min(10_000, Math.round(Number(a.durationMs ?? 4200) || 4200))),
        sound,
      };
    }
    case 'counter': {
      const target = String(a.target ?? '') as 'wins' | 'losses' | 'clips' | 'hype';
      if (!['wins', 'losses', 'clips', 'hype'].includes(target)) {
        throw new Error(`Invalid counter target: ${target}`);
      }
      return {
        kind: 'counter',
        target,
        delta: typeof a.delta === 'number' && Number.isFinite(a.delta) ? Math.round(a.delta) : undefined,
        value: typeof a.value === 'number' && Number.isFinite(a.value) ? clampCounter(a.value) : undefined,
      };
    }
    case 'goal':
      return {
        kind: 'goal',
        delta: typeof a.delta === 'number' && Number.isFinite(a.delta) ? Math.round(a.delta) : undefined,
        current: typeof a.current === 'number' && Number.isFinite(a.current) ? clampCounter(a.current) : undefined,
        target: typeof a.target === 'number' && Number.isFinite(a.target) ? Math.max(1, clampCounter(a.target)) : undefined,
        label: typeof a.label === 'string' ? a.label.trim().slice(0, 48) : undefined,
        visible: typeof a.visible === 'boolean' ? a.visible : undefined,
      };
    case 'chat': {
      const text = String(a.text ?? '').trim().slice(0, 180);
      if (!text) throw new Error('Chat action requires non-empty text');
      const badge = VALID_BADGES.has(String(a.badge) as StreamChatBadge)
        ? (String(a.badge) as StreamChatBadge)
        : 'HOST';
      return {
        kind: 'chat',
        username: String(a.username ?? 'ZeroFrame').trim().slice(0, 28) || 'ZeroFrame',
        badge,
        text,
        color: validateColor(a.color),
      };
    }
    case 'countdown':
      return {
        kind: 'countdown',
        seconds: Math.max(0, Math.min(7200, Math.round(Number(a.seconds ?? 300) || 0))),
        running: a.running !== undefined ? Boolean(a.running) : true,
      };
    case 'ticker':
      return { kind: 'ticker', message: String(a.message ?? '').trim().slice(0, 160) };
    case 'fx': {
      const effect = String(a.effect ?? '') as StreamOverlayFxType;
      if (!VALID_FX.has(effect)) throw new Error(`Invalid fx effect: ${effect}`);
      return {
        kind: 'fx',
        effect,
        primaryColor: validateColor(a.primaryColor),
        secondaryColor: validateColor(a.secondaryColor),
      };
    }
    default:
      throw new Error(`Unsupported macro action kind: ${String(a.kind)}`);
  }
}

export class StreamStateStore {
  private readonly clients = new Map<number, StreamSseClient>();
  private readonly countedMatchIds = new Set<string>();
  private nextClientId = 1;
  private countdownTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  private state: StreamState;

  /** The game label stays empty until a match is seen or the streamer types one. */
  constructor(initialGame = '') {
    const now = Date.now();
    this.state = {
      activeScene: 'live_gameplay',
      layoutMode: 'gameplay_hud',
      theme: 'astra_crimson',
      gameTitle: initialGame,
      streamTitle: 'ZeroFrame Broadcast',
      wins: 0,
      losses: 0,
      clipsSaved: 0,
      hypeCounter: 0,
      tickerMessage: 'ZeroFrame Live · 1080p60 NVENC · Low-Latency Capture',
      countdownSeconds: 300,
      countdownRunning: false,
      goal: {
        label: 'Session Highlights',
        current: 0,
        target: 10,
        visible: false,
      },
      chatEnabled: false,
      chatMessages: [],
      alertQueue: [],
      soundboardTrigger: null,
      overlayFx: null,
      macros: createBuiltInStreamMacros(now),
      lastMacroRun: null,
      connectedClients: 0,
      updatedAt: now,
    };

    // Only runs when the lazy Stream extension is actively enabled!
    this.countdownTimer = setInterval(() => {
      if (!this.state.countdownRunning || this.state.countdownSeconds <= 0) return;
      this.state.countdownSeconds = Math.max(0, this.state.countdownSeconds - 1);
      if (this.state.countdownSeconds === 0) {
        this.state.countdownRunning = false;
      }
      this.state.updatedAt = Date.now();
      this.broadcast('state', this.getState());
    }, 1000);
    this.countdownTimer.unref?.();

    this.heartbeatTimer = setInterval(() => {
      if (this.clients.size === 0) return;
      this.broadcast('ping', { ts: Date.now() });
    }, 20_000);
    this.heartbeatTimer.unref?.();
  }

  public getState(): StreamState {
    return {
      ...this.state,
      connectedClients: Array.from(this.clients.values()).filter((c) => c.isObsSource).length,
      goal: { ...this.state.goal },
      alertQueue: this.state.alertQueue.map((a) => ({ ...a })),
      chatMessages: this.state.chatMessages.map((m) => ({ ...m })),
      macros: this.state.macros.map((m) => ({ ...m, actions: m.actions.map((a) => ({ ...a })) })),
    };
  }

  public getClientCount(): number {
    return this.clients.size;
  }

  /**
   * Bounded SSE subscription with connection cap (64) and backpressure eviction (256 KB / stalled drain).
   */
  public subscribeSse(res: Response): number {
    while (this.clients.size >= MAX_SSE_CLIENTS) {
      const oldest = this.clients.entries().next().value as [number, StreamSseClient] | undefined;
      if (!oldest) break;
      this.evictClient(oldest[0]);
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const id = this.nextClientId++;
    const isObsSource = /OBS\//i.test(String(res.req?.headers?.['user-agent'] ?? ''));
    const client: StreamSseClient = { id, res, isObsSource, stalledWrites: 0, stalledSinceMs: null };
    this.clients.set(id, client);

    res.on('drain', () => {
      client.stalledWrites = 0;
      client.stalledSinceMs = null;
    });
    res.on('close', () => {
      this.clients.delete(id);
      if (isObsSource) this.broadcast('state', this.getState());
    });
    res.on('error', () => {
      this.clients.delete(id);
    });

    this.writeEventToClient(client, 'snapshot', this.getState());
    // Studio shows how many OBS sources are connected, so tell it about the new one.
    if (isObsSource) this.broadcast('state', this.getState());
    return id;
  }

  private evictClient(id: number): void {
    const client = this.clients.get(id);
    if (!client) return;
    this.clients.delete(id);
    try {
      if (!client.res.writableEnded && !client.res.destroyed) {
        client.res.end();
      }
    } catch {
      // ignore
    }
  }

  private writeEventToClient(client: StreamSseClient, event: string, data: unknown): void {
    const res = client.res;
    if (res.writableEnded || res.destroyed) {
      this.clients.delete(client.id);
      return;
    }
    const buffered = res.writableLength ?? 0;
    if (buffered > MAX_CLIENT_BUFFER_BYTES) {
      this.evictClient(client.id);
      return;
    }
    try {
      const payload = `event: ${event}\ndata: ${JSON.stringify({ event, timestamp: Date.now(), data })}\n\n`;
      const ok = res.write(payload);
      if (!ok) {
        const now = Date.now();
        client.stalledWrites += 1;
        if (client.stalledSinceMs === null) client.stalledSinceMs = now;
        if (
          client.stalledWrites >= MAX_STALLED_WRITES ||
          now - client.stalledSinceMs >= MAX_STALLED_MS
        ) {
          this.evictClient(client.id);
        }
      } else {
        client.stalledWrites = 0;
        client.stalledSinceMs = null;
      }
    } catch {
      this.evictClient(client.id);
    }
  }

  public broadcast(event: string, data: unknown): void {
    if (this.disposed) return;
    for (const client of Array.from(this.clients.values())) {
      this.writeEventToClient(client, event, data);
    }
  }

  public updateState(
    patch: Partial<{
      activeScene: StreamSceneId;
      layoutMode: StreamLayoutMode;
      theme: StreamBroadcastThemeId;
      gameTitle: string;
      streamTitle: string;
      tickerMessage: string;
      countdownSeconds: number;
      countdownRunning: boolean;
      chatEnabled: boolean;
      goal: Partial<StreamGoalState>;
    }>,
  ): StreamState {
    if (patch.activeScene && VALID_SCENES.has(patch.activeScene)) {
      const changed = this.state.activeScene !== patch.activeScene;
      this.state.activeScene = patch.activeScene;
      // Entering Starting Soon / BRB starts a live countdown (default 5:00 unless countdownSeconds is supplied).
      if (
        (changed || typeof patch.countdownSeconds === 'number') &&
        (patch.activeScene === 'starting' || patch.activeScene === 'brb')
      ) {
        const hasCustom = typeof patch.countdownSeconds === 'number' && Number.isFinite(patch.countdownSeconds);
        this.state.countdownSeconds = hasCustom ? Math.max(0, Math.min(7200, Math.round(patch.countdownSeconds!))) : 300;
        this.state.countdownRunning = this.state.countdownSeconds > 0 && patch.countdownRunning !== false;
      }
    }
    if (patch.layoutMode && VALID_LAYOUTS.has(patch.layoutMode)) {
      this.state.layoutMode = patch.layoutMode;
    }
    if (patch.theme && VALID_THEMES.has(patch.theme)) {
      this.state.theme = patch.theme;
    }
    if (typeof patch.gameTitle === 'string') {
      this.state.gameTitle = patch.gameTitle.trim().slice(0, 48) || this.state.gameTitle;
    }
    if (typeof patch.streamTitle === 'string') {
      this.state.streamTitle = patch.streamTitle.trim().slice(0, 72) || this.state.streamTitle;
    }
    if (typeof patch.tickerMessage === 'string') {
      this.state.tickerMessage = patch.tickerMessage.trim().slice(0, 160);
    }
    if (typeof patch.countdownSeconds === 'number' && Number.isFinite(patch.countdownSeconds)) {
      this.state.countdownSeconds = Math.max(0, Math.min(7200, Math.round(patch.countdownSeconds)));
    }
    if (typeof patch.countdownRunning === 'boolean') {
      this.state.countdownRunning = patch.countdownRunning;
    }
    if (typeof patch.chatEnabled === 'boolean') {
      this.state.chatEnabled = patch.chatEnabled;
    }
    if (patch.goal) {
      if (typeof patch.goal.label === 'string') {
        this.state.goal.label = patch.goal.label.trim().slice(0, 48) || this.state.goal.label;
      }
      if (typeof patch.goal.current === 'number' && Number.isFinite(patch.goal.current)) {
        this.state.goal.current = clampCounter(patch.goal.current);
      }
      if (typeof patch.goal.target === 'number' && Number.isFinite(patch.goal.target)) {
        this.state.goal.target = Math.max(1, clampCounter(patch.goal.target));
      }
      if (typeof patch.goal.visible === 'boolean') {
        this.state.goal.visible = patch.goal.visible;
      }
    }
    this.state.updatedAt = Date.now();
    const snap = this.getState();
    this.broadcast('state', snap);
    return snap;
  }

  public bumpCounter(
    target: 'wins' | 'losses' | 'clips' | 'hype',
    opts?: { delta?: number; value?: number; suppressBroadcast?: boolean },
  ): StreamState {
    const keyMap = {
      wins: 'wins',
      losses: 'losses',
      clips: 'clipsSaved',
      hype: 'hypeCounter',
    } as const;
    const prop = keyMap[target];
    if (typeof opts?.value === 'number' && Number.isFinite(opts.value)) {
      this.state[prop] = clampCounter(opts.value);
    } else {
      const delta = typeof opts?.delta === 'number' && Number.isFinite(opts.delta) ? opts.delta : 1;
      this.state[prop] = clampCounter(this.state[prop] + delta);
    }
    this.state.updatedAt = Date.now();
    const snap = this.getState();
    if (!opts?.suppressBroadcast) this.broadcast('state', snap);
    return snap;
  }

  public enqueueAlert(
    input: {
      type?: StreamAlertType;
      title: string;
      subtitle?: string;
      durationMs?: number;
      sound?: StreamSoundCueId;
      soundEventId?: string;
    },
    opts?: { suppressStateBroadcast?: boolean },
  ): StreamAlertEvent {
    const alert: StreamAlertEvent = {
      id: `alt_${crypto.randomBytes(5).toString('hex')}`,
      type: input.type && VALID_ALERTS.has(input.type) ? input.type : 'custom',
      title: input.title.trim().slice(0, 64) || 'ZeroFrame Alert',
      subtitle: (input.subtitle ?? '').trim().slice(0, 110),
      durationMs: Math.max(1500, Math.min(10_000, Math.round(input.durationMs ?? 4200))),
      sound: input.sound && VALID_SOUNDS.has(input.sound) ? input.sound : undefined,
      soundEventId: input.soundEventId ?? (input.sound ? `snd_${crypto.randomBytes(4).toString('hex')}` : undefined),
      createdAt: Date.now(),
    };
    this.state.alertQueue = [...this.state.alertQueue.slice(-11), alert];
    this.state.updatedAt = Date.now();
    this.broadcast('alert', alert);
    if (!opts?.suppressStateBroadcast) {
      this.broadcast('state', this.getState());
    }
    return alert;
  }

  public triggerSound(
    cue: StreamSoundCueId,
    opts?: { triggerAlert?: boolean; soundEventId?: string; suppressStateBroadcast?: boolean },
  ): StreamSoundboardTrigger {
    if (!VALID_SOUNDS.has(cue)) {
      throw new Error(`Invalid sound cue: ${cue}`);
    }
    const def = SOUND_DEFAULTS[cue];
    const sid = opts?.soundEventId ?? `snd_${crypto.randomBytes(4).toString('hex')}`;
    const trigger: StreamSoundboardTrigger = {
      id: `sb_${crypto.randomBytes(4).toString('hex')}`,
      cue,
      label: def.label,
      soundEventId: sid,
      triggeredAt: Date.now(),
    };
    this.state.soundboardTrigger = trigger;
    this.state.updatedAt = Date.now();
    this.broadcast('soundboard', trigger);
    if (opts?.triggerAlert) {
      this.enqueueAlert(
        {
          type: def.alertType,
          title: def.title,
          subtitle: def.subtitle,
          durationMs: def.durationMs,
          sound: cue,
          soundEventId: sid,
        },
        { suppressStateBroadcast: true },
      );
    }
    if (!opts?.suppressStateBroadcast) {
      this.broadcast('state', this.getState());
    }
    return trigger;
  }

  public triggerFx(
    effect: StreamOverlayFxType,
    opts?: { primaryColor?: string; secondaryColor?: string; suppressStateBroadcast?: boolean },
  ): StreamOverlayFxEvent {
    const fx: StreamOverlayFxEvent = {
      id: `fx_${crypto.randomBytes(4).toString('hex')}`,
      effect: VALID_FX.has(effect) ? effect : 'edge_pulse',
      primaryColor: validateColor(opts?.primaryColor) ?? '#ff4655',
      secondaryColor: validateColor(opts?.secondaryColor) ?? '#2ee6a6',
      createdAt: Date.now(),
    };
    this.state.overlayFx = fx;
    this.state.updatedAt = Date.now();
    this.broadcast('fx', fx);
    if (!opts?.suppressStateBroadcast) {
      this.broadcast('state', this.getState());
    }
    return fx;
  }

  public pushChat(
    input: { username?: string; badge?: StreamChatBadge; text: string; color?: string },
    opts?: { suppressStateBroadcast?: boolean },
  ): StreamChatMessage {
    const msg: StreamChatMessage = {
      id: `msg_${crypto.randomBytes(4).toString('hex')}`,
      username: (input.username ?? 'ZeroFrame').trim().slice(0, 28) || 'ZeroFrame',
      badge: input.badge && VALID_BADGES.has(input.badge) ? input.badge : 'HOST',
      text: input.text.trim().slice(0, 180),
      color: validateColor(input.color),
      createdAt: Date.now(),
    };
    this.state.chatMessages = [...this.state.chatMessages.slice(-24), msg];
    this.state.updatedAt = Date.now();
    this.broadcast('chat', msg);
    if (!opts?.suppressStateBroadcast) {
      this.broadcast('state', this.getState());
    }
    return msg;
  }

  public upsertMacro(input: {
    id?: string;
    name: string;
    shortLabel?: string;
    description?: string;
    accent?: StreamMacroAccent;
    actions: unknown[];
  }): StreamMacro {
    const cleanName = String(input.name ?? '').trim().slice(0, 48);
    if (!cleanName) throw new Error('Macro name is required');
    if (!Array.isArray(input.actions) || input.actions.length === 0) {
      throw new Error('Macro must include at least one action');
    }
    if (input.actions.length > 12) {
      throw new Error('Macro cannot exceed 12 actions');
    }
    const actions = input.actions.map((a) => validateMacroAction(a));

    const id = input.id
      ? input.id.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 48)
      : `${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)}_${crypto.randomBytes(2).toString('hex')}`;
    const existing = this.state.macros.find((m) => m.id === id);
    if (existing?.builtIn) {
      throw new Error(`Cannot overwrite built-in macro: ${id}`);
    }
    if (!existing && this.state.macros.length >= MAX_MACROS) {
      throw new Error(`Maximum macro limit (${MAX_MACROS}) reached`);
    }

    const macro: StreamMacro = {
      id,
      name: cleanName,
      shortLabel: (input.shortLabel?.trim() || cleanName).toUpperCase().slice(0, 20),
      description: (input.description?.trim() || `${actions.length} actions`).slice(0, 140),
      accent: input.accent && VALID_ACCENTS.has(input.accent) ? input.accent : 'crimson',
      builtIn: false,
      actions,
      createdAt: Date.now(),
    };

    const idx = this.state.macros.findIndex((m) => m.id === id);
    if (idx >= 0) {
      const next = [...this.state.macros];
      next[idx] = macro;
      this.state.macros = next;
    } else {
      this.state.macros = [...this.state.macros, macro];
    }
    this.state.updatedAt = Date.now();
    this.broadcast('state', this.getState());
    return macro;
  }

  public deleteMacro(id: string): boolean {
    const existing = this.state.macros.find((m) => m.id === id);
    if (!existing) return false;
    if (existing.builtIn) {
      throw new Error(`Cannot delete built-in macro: ${id}`);
    }
    this.state.macros = this.state.macros.filter((m) => m.id !== id);
    this.state.updatedAt = Date.now();
    this.broadcast('state', this.getState());
    return true;
  }

  /**
   * Atomic declarative macro execution — applies all MacroActions cleanly, shares soundEventId
   * between sound + alert actions (preventing double audio), and emits a single consolidated state update.
   */
  public runMacro(id: string): { macro: StreamMacro; run: StreamMacroRunRecord; state: StreamState } {
    const macro = this.state.macros.find((m) => m.id === id);
    if (!macro) {
      throw new Error(`Macro not found: ${id}`);
    }

    const pendingSoundIds = new Map<StreamSoundCueId, string>();
    for (const action of macro.actions) {
      switch (action.kind) {
        case 'scene':
          this.state.activeScene = action.scene;
          break;
        case 'layout':
          this.state.layoutMode = action.layoutMode;
          break;
        case 'theme':
          this.state.theme = action.theme;
          break;
        case 'sound': {
          const sid = `snd_${crypto.randomBytes(4).toString('hex')}`;
          pendingSoundIds.set(action.cue, sid);
          this.triggerSound(action.cue, {
            triggerAlert: false,
            soundEventId: sid,
            suppressStateBroadcast: true,
          });
          break;
        }
        case 'alert': {
          const sharedSid = action.sound ? pendingSoundIds.get(action.sound) : undefined;
          if (action.sound && sharedSid) pendingSoundIds.delete(action.sound);
          this.enqueueAlert(
            {
              type: action.alertType ?? 'custom',
              title: action.title,
              subtitle: action.subtitle,
              durationMs: action.durationMs,
              sound: action.sound,
              soundEventId: sharedSid,
            },
            { suppressStateBroadcast: true },
          );
          break;
        }
        case 'counter':
          this.bumpCounter(action.target, {
            delta: action.delta,
            value: action.value,
            suppressBroadcast: true,
          });
          break;
        case 'goal':
          if (typeof action.delta === 'number') {
            this.state.goal.current = clampCounter(this.state.goal.current + action.delta);
          }
          if (typeof action.current === 'number') this.state.goal.current = clampCounter(action.current);
          if (typeof action.target === 'number') this.state.goal.target = Math.max(1, clampCounter(action.target));
          if (action.label) this.state.goal.label = action.label;
          if (typeof action.visible === 'boolean') this.state.goal.visible = action.visible;
          break;
        case 'chat':
          this.pushChat(
            { username: action.username, badge: action.badge, text: action.text, color: action.color },
            { suppressStateBroadcast: true },
          );
          break;
        case 'countdown':
          this.state.countdownSeconds = action.seconds;
          this.state.countdownRunning = action.running ?? true;
          break;
        case 'ticker':
          this.state.tickerMessage = action.message;
          break;
        case 'fx':
          this.triggerFx(action.effect, {
            primaryColor: action.primaryColor,
            secondaryColor: action.secondaryColor,
            suppressStateBroadcast: true,
          });
          break;
      }
    }

    const run: StreamMacroRunRecord = {
      id: `run_${crypto.randomBytes(4).toString('hex')}`,
      macroId: macro.id,
      name: macro.name,
      actionsExecuted: macro.actions.length,
      triggeredAt: Date.now(),
    };
    this.state.lastMacroRun = run;
    this.state.updatedAt = Date.now();
    const state = this.getState();
    this.broadcast('macro', run);
    this.broadcast('state', state);
    return { macro, run, state };
  }

  /**
   * Direct typed ZeroFrame internal event bus subscription (replaces legacy :4246 webhook!).
   */
  public handleZeroFrameBusEvent(event: string, data: unknown): void {
    if (this.disposed || !data || typeof data !== 'object') return;
    const payload = data as Record<string, unknown>;

    if (event === 'replay.saved') {
      const clip = (payload.clip ?? {}) as { title?: string; game?: string };
      this.state.clipsSaved = clampCounter(this.state.clipsSaved + 1);
      this.enqueueAlert(
        {
          type: 'clip',
          title: 'CLIP SAVED',
          subtitle: clip.title ? String(clip.title).slice(0, 80) : 'Instant replay captured',
          durationMs: 3600,
          sound: 'clip',
        },
        { suppressStateBroadcast: true },
      );
      this.triggerFx('edge_pulse', {
        primaryColor: '#ff4655',
        secondaryColor: '#2ee6a6',
        suppressStateBroadcast: true,
      });
      this.broadcast('state', this.getState());
      return;
    }

    if (event === 'hype.detected') {
      const label = typeof payload.label === 'string' ? payload.label : 'Hype spike detected';
      this.state.hypeCounter = clampCounter(this.state.hypeCounter + 1);
      this.enqueueAlert(
        {
          type: 'hype',
          title: 'HYPE DETECTED',
          subtitle: label.slice(0, 80),
          durationMs: 3600,
          sound: 'hype',
        },
        { suppressStateBroadcast: true },
      );
      this.broadcast('state', this.getState());
      return;
    }

    if (event === 'match.updated' || event === 'match.created') {
      const match = (payload.match ?? {}) as { id?: string; game?: string; map_name?: string; result?: string; status?: string };
      let changed = false;
      if (match.game) {
        const display =
          match.game === 'the_finals'
            ? 'THE FINALS'
            : match.game === 'valorant'
              ? 'VALORANT'
              : match.game === 'overwatch2'
                ? 'OVERWATCH 2'
                : String(match.game).toUpperCase();
        this.state.gameTitle = match.map_name ? `${display} · ${match.map_name}` : display;
        changed = true;
      }
      // Auto-sync session W/L score once per completed match result (v7.4.0)
      if (match.id && (match.result === 'victory' || match.result === 'defeat') && !this.countedMatchIds.has(match.id)) {
        this.countedMatchIds.add(match.id);
        if (match.result === 'victory') {
          this.state.wins = clampCounter(this.state.wins + 1);
        } else {
          this.state.losses = clampCounter(this.state.losses + 1);
        }
        changed = true;
      }
      if (changed) {
        this.state.updatedAt = Date.now();
        this.broadcast('state', this.getState());
      }
      return;
    }

    if (event === 'alert.matchFound') {
      const mapName = typeof payload.mapName === 'string' ? payload.mapName : '';
      this.enqueueAlert({
        type: 'horn',
        title: 'MATCH FOUND',
        subtitle: mapName ? `Loading into ${mapName}` : 'Game ready!',
        durationMs: 4000,
        sound: 'horn',
      });
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const id of Array.from(this.clients.keys())) {
      this.evictClient(id);
    }
  }
}
