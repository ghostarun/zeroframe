export type StreamSceneId = 'starting' | 'live_gameplay' | 'brb' | 'ending';

export type StreamLayoutMode = 'gameplay_hud' | 'just_chatting' | 'cinema_clean' | 'pip_focus';

export type StreamBroadcastThemeId =
  | 'astra_crimson'
  | 'obsidian_minimal'
  | 'cyber_mint'
  | 'ember_gold';

export type StreamChatBadge = 'HOST' | 'MOD' | 'SQUAD' | 'VIP' | 'VIEWER';

export type StreamAlertType = 'clip' | 'clutch' | 'follower' | 'hype' | 'horn' | 'custom';

export type StreamSoundCueId =
  | 'clip'
  | 'clutch'
  | 'horn'
  | 'hype'
  | 'follower'
  | 'victory'
  | 'defeat'
  | 'airhorn';

export type StreamOverlayFxType = 'edge_pulse' | 'radial_shockwave';

export type StreamMacroAccent = 'crimson' | 'mint' | 'amber' | 'cyan' | 'violet';

export interface StreamGoalState {
  label: string;
  current: number;
  target: number;
  visible: boolean;
}

export interface StreamAlertEvent {
  id: string;
  type: StreamAlertType;
  title: string;
  subtitle: string;
  durationMs: number;
  sound?: StreamSoundCueId;
  soundEventId?: string;
  createdAt: number;
}

export interface StreamSoundboardTrigger {
  id: string;
  cue: StreamSoundCueId;
  label: string;
  soundEventId?: string;
  triggeredAt: number;
}

export interface StreamOverlayFxEvent {
  id: string;
  effect: StreamOverlayFxType;
  primaryColor?: string;
  secondaryColor?: string;
  createdAt: number;
}

export interface StreamChatMessage {
  id: string;
  username: string;
  text: string;
  badge: StreamChatBadge;
  color?: string;
  createdAt: number;
}

export type MacroAction =
  | { kind: 'scene'; scene: StreamSceneId }
  | { kind: 'layout'; layoutMode: StreamLayoutMode }
  | { kind: 'theme'; theme: StreamBroadcastThemeId }
  | { kind: 'sound'; cue: StreamSoundCueId }
  | {
      kind: 'alert';
      alertType?: StreamAlertType;
      title: string;
      subtitle?: string;
      durationMs?: number;
      sound?: StreamSoundCueId;
    }
  | {
      kind: 'counter';
      target: 'wins' | 'losses' | 'clips' | 'hype';
      delta?: number;
      value?: number;
    }
  | {
      kind: 'goal';
      delta?: number;
      current?: number;
      target?: number;
      label?: string;
      visible?: boolean;
    }
  | {
      kind: 'chat';
      username?: string;
      badge?: StreamChatBadge;
      text: string;
      color?: string;
    }
  | {
      kind: 'countdown';
      seconds: number;
      running?: boolean;
    }
  | {
      kind: 'ticker';
      message: string;
    }
  | {
      kind: 'fx';
      effect: StreamOverlayFxType;
      primaryColor?: string;
      secondaryColor?: string;
    };

export interface StreamMacro {
  id: string;
  name: string;
  shortLabel: string;
  description: string;
  accent: StreamMacroAccent;
  builtIn: boolean;
  actions: MacroAction[];
  createdAt: number;
}

export interface StreamMacroRunRecord {
  id: string;
  macroId: string;
  name: string;
  actionsExecuted: number;
  triggeredAt: number;
}

export interface StreamState {
  activeScene: StreamSceneId;
  layoutMode: StreamLayoutMode;
  theme: StreamBroadcastThemeId;
  gameTitle: string;
  streamTitle: string;
  wins: number;
  losses: number;
  clipsSaved: number;
  hypeCounter: number;
  tickerMessage: string;
  countdownSeconds: number;
  countdownRunning: boolean;
  goal: StreamGoalState;
  chatEnabled: boolean;
  chatMessages: StreamChatMessage[];
  alertQueue: StreamAlertEvent[];
  soundboardTrigger: StreamSoundboardTrigger | null;
  overlayFx: StreamOverlayFxEvent | null;
  macros: StreamMacro[];
  lastMacroRun: StreamMacroRunRecord | null;
  /** Overlay pages open inside OBS. Studio's own page and the phone deck do not count. */
  connectedClients: number;
  updatedAt: number;
}

export interface LanDeckAddressInfo {
  interfaceName: string;
  address: string;
  kind: 'tailscale' | 'lan' | 'localhost';
  deckUrl: string;
}

export interface LanDeckStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  tokenActive: boolean;
  tokenHint: string | null;
  recommendedUrl: string | null;
  qrDataUrl: string | null;
  addresses: LanDeckAddressInfo[];
}
