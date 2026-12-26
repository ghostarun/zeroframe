import type {
  AudioHealthReport,
  AudioTrackMeta,
  CaptureMethod,
  CaptureMode,
  CaptureStatus,
  GameId,
  GameProfilePolicy,
  ObsTelemetryStats,
  RecordingFormat,
  RecordingFormatResult,
  SavedReplayResult,
  StreamStartOptions,
} from '../types.js';

export type CaptureBackendEvent =
  | { type: 'connected'; status: CaptureStatus }
  | { type: 'disconnected'; reason: string }
  | { type: 'mode_changed'; mode: CaptureMode; status: CaptureStatus }
  | { type: 'replay_saving'; reason: string; requestedAt: string }
  | { type: 'replay_saved'; result: SavedReplayResult; reason: string }
  | {
      type: 'segment_created';
      filePath: string;
      durationSec: number;
      sizeBytes: number;
      game: GameId;
      /** When the file was finished (its END time). */
      createdAt: string;
      /** v9.0.0: when the first frame of this file was recorded (its START time), when known. */
      startedAt?: string;
      /** v9.0.0: true when the file was picked up after an OBS crash / lost connection. */
      recovered?: boolean;
      /** v9.0.0: false when the player started this recording in OBS; such a file is never moved or changed. */
      owned?: boolean;
    }
  /** v9.0.0: OBS opened a recording file (new recording, or the next split file). */
  | { type: 'recording_file_opened'; filePath: string; startedAt: string; owned: boolean }
  /** v9.0.0: OBS announced a normal exit (user closed it), so the disconnect that follows is not a crash. */
  | { type: 'obs_exiting' }
  | { type: 'audio_health_changed'; health: AudioHealthReport }
  | { type: 'obs_stats_updated'; stats: ObsTelemetryStats }
  | { type: 'stream_changed'; streamingActive: boolean; status: CaptureStatus }
  | { type: 'profile_changed'; policy: GameProfilePolicy }
  | { type: 'capture_error'; action: string; message: string }
  | { type: 'recording_stopped_externally'; status: CaptureStatus };

export type CaptureEventListener = (event: CaptureBackendEvent) => void;

/**
 * Strictly decoupled CaptureBackend interface.
 * Stock Portable OBS (via obs-websocket v5) is the initial implementation;
 * a future native C++20/NVENC backend can drop in behind this exact contract
 * without modifying a single line of the controller, SQLite layer, or Clip Studio.
 */
export interface LiveDiscordMeterCorrelation {
  correlated: boolean;
  peakDb: number | null;
  baselineDb: number | null;
  deltaDb: number | null;
  sampleCount: number;
}

/** v9.0.0: live truth about the OBS recording output, read straight from OBS (never from cached flags). */
export interface RecordHealth {
  active: boolean;
  paused: boolean;
  /** Bytes written so far; null when OBS did not report it. */
  bytes: number | null;
  /** True when ZeroFrame started (or re-adopted) this recording. */
  owned: boolean;
}

/** v9.0.0: the recording folder of the player's own OBS profile, and the one ZeroFrame set for the moment. */
export interface PlayerRecordFolder {
  profile: string;
  folder: string;
  ours: string;
  /** OBS keeps one folder for its simple and one for its advanced output mode, and changes both at once. */
  simple?: string | null;
  advanced?: string | null;
}

/** v9.0.0: what the player had chosen in OBS before ZeroFrame switched to its own profile and scene. */
export interface PlayerObsSetup {
  profile: string | null;
  collection: string | null;
  scene: string | null;
}

export interface PlayerSetupStore {
  load(): PlayerObsSetup | null;
  save(setup: PlayerObsSetup | null): void;
}

export interface PlayerFolderStore {
  load(): PlayerRecordFolder | null;
  save(folder: PlayerRecordFolder | null): void;
}

export interface CaptureBackend {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** `maxWaitMs`: answer with the last known state when OBS takes longer than that. */
  getStatus(opts?: { maxWaitMs?: number }): Promise<CaptureStatus>;
  setMode(mode: CaptureMode): Promise<CaptureStatus>;
  saveReplay(opts?: { reason?: string; trimSec?: number }): Promise<SavedReplayResult>;
  startFullMatch(opts?: { game?: GameId }): Promise<CaptureStatus>;
  stopFullMatch(): Promise<CaptureStatus>;
  switchGameProfile(
    game: GameId,
    captureMethodOverride?: CaptureMethod,
  ): Promise<GameProfilePolicy>;
  getAudioHealth(opts?: { maxWaitMs?: number }): Promise<AudioHealthReport>;
  getObsStats?(): Promise<ObsTelemetryStats | null>;
  /** Select OBS recording container (mkv crash-safe / mp4 instant share). */
  setRecordingFormat?(format: RecordingFormat): Promise<RecordingFormatResult>;
  getCurrentRecordingPath?(): string | null;
  /** v9.0.0: asks OBS whether it is really recording; null = unknown (offline / request failed). */
  getRecordHealth?(): Promise<RecordHealth | null>;
  /** v9.0.0: verified stop of a ZeroFrame-owned recording. Resolves true once OBS confirms it stopped. */
  stopOwnedRecording?(): Promise<boolean>;
  /** v9.0.0: make OBS write into this folder. True when it was changed. */
  syncRecordDirectory?(dir: string): Promise<boolean>;
  /** v9.0.0: where the player's own OBS folder is kept while ZeroFrame records in the player's own profile. */
  usePlayerFolderStore?(store: PlayerFolderStore): void;
  /** v9.0.0: where the player's own profile and scene are kept, so they also come back after a crash. */
  usePlayerSetupStore?(store: PlayerSetupStore): void;
  /** v9.0.0: gives OBS back its own profile and scene, unless something is on air. */
  restoreUserSetup?(): Promise<boolean>;
  /** v9.0.0: OBS cannot record with the current encoder; switch ZeroFrame's own profile to the next one. */
  switchToNextEncoder?(available: string[] | null): Promise<string | null>;
  /** v9.0.0: re-adopt a recording ZeroFrame started before a controller restart. */
  claimRecordingOwnership?(info?: { path?: string | null; startedAtMs?: number | null; owned?: boolean }): void;
  /** v9.0.1: whether ZeroFrame started the recording being written; null when nothing is recorded. */
  isCurrentRecordingOurs?(): boolean | null;
  /** v9.0.0: start recording without touching the capture mode. */
  startRecordOnly?(): Promise<CaptureStatus>;
  stopRecordOnly?(): Promise<CaptureStatus>;
  enterIdleStandby?(): Promise<unknown>;
  /** v9.0.0: set the capture mode preference WITHOUT starting or stopping any OBS output. */
  setModePreference?(mode: CaptureMode): void;
  getLiveDiscordCorrelation?(windowMs?: number): LiveDiscordMeterCorrelation;
  /** v8.7.0: re-bind the active game's capture source (OW2 refresh -> WGC fallback; WGC window rebind). */
  rebindActiveGameCapture?(
    game?: GameId,
    opts?: { preferWgc?: boolean },
  ): Promise<{ rebound: boolean; switchedToWgc: boolean; reason: string }>;
  /** v8.7.0: pure in-memory read of whether the webcam scene item is actually live in the output. */
  getWebcamSceneState?(): { connected: boolean; sceneEnabled: boolean; actuallyActive: boolean };
  startStream(opts?: StreamStartOptions): Promise<CaptureStatus>;
  stopStream(): Promise<CaptureStatus>;
  onEvent(listener: CaptureEventListener): () => void;
}

export const DEFAULT_FOUR_TRACK_AUDIO: AudioTrackMeta[] = [
  { track: 1, name: 'Mix (Game + Discord + Mic)', channels: 2, sampleRate: 48000, bitrateKbps: 160 },
  { track: 2, name: 'Game Audio (WASAPI)', channels: 2, sampleRate: 48000, bitrateKbps: 160 },
  { track: 3, name: 'Discord (WASAPI)', channels: 2, sampleRate: 48000, bitrateKbps: 160 },
  { track: 4, name: 'Microphone', channels: 1, sampleRate: 48000, bitrateKbps: 160 },
];

export const GAME_PROFILE_POLICIES: Record<GameId, Omit<GameProfilePolicy, 'activeCaptureMethod'>> = {
  overwatch2: {
    game: 'overwatch2',
    displayName: 'Overwatch 2',
    defaultCaptureMethod: 'game_capture',
    allowedCaptureMethods: ['game_capture', 'wgc'],
    obsProfile: 'ZeroFrame-Competitive',
    obsSceneCollection: 'ZeroFrame-OW2',
    obsScene: 'ZeroFrame OW2',
    alternateScenes: ['ZF_OW2_Competitive', 'ZeroFrame OW2'],
    processName: 'Overwatch.exe',
    antiCheatNote:
      'OBS Game Capture (limit capture framerate ON, no third-party overlays) or WGC selectable after Phase 0 benchmark.',
  },
  valorant: {
    game: 'valorant',
    displayName: 'Valorant',
    defaultCaptureMethod: 'wgc',
    allowedCaptureMethods: ['wgc', 'desktop_duplication'],
    obsProfile: 'ZeroFrame-Competitive',
    obsSceneCollection: 'ZeroFrame-Valorant',
    obsScene: 'ZeroFrame Valorant',
    alternateScenes: ['ZF_Valorant_WGC', 'ZeroFrame Valorant'],
    processName: 'VALORANT-Win64-Shipping.exe',
    antiCheatNote:
      'WGC window capture is the strict default for Riot Vanguard safety (zero DLL hook injection).',
  },
  the_finals: {
    game: 'the_finals',
    displayName: 'THE FINALS',
    defaultCaptureMethod: 'wgc',
    allowedCaptureMethods: ['wgc', 'desktop_duplication', 'game_capture'],
    obsProfile: 'ZeroFrame-Competitive',
    obsSceneCollection: 'ZeroFrame-TheFinals',
    obsScene: 'ZeroFrame THE FINALS',
    alternateScenes: ['ZF_TheFinals_WGC', 'ZeroFrame THE FINALS', 'ZeroFrame The Finals'],
    processName: 'Discovery-e.exe',
    antiCheatNote:
      'WGC window capture is the strict default for Easy Anti-Cheat / Elytra safety (zero DLL hook injection; pair with Borderless Windowed in-game).',
  },
  marvel_rivals: {
    game: 'marvel_rivals',
    displayName: 'Marvel Rivals',
    defaultCaptureMethod: 'wgc',
    allowedCaptureMethods: ['wgc', 'game_capture'],
    obsProfile: 'ZeroFrame-Competitive',
    obsSceneCollection: 'ZeroFrame-MarvelRivals',
    obsScene: 'ZeroFrame Marvel Rivals',
    alternateScenes: ['ZF_MarvelRivals', 'ZeroFrame Marvel Rivals'],
    processName: 'Marvel-Win64-Shipping.exe',
    antiCheatNote: 'WGC default; benchmark Game Capture vs WGC independently before switching.',
  },
  aaa_generic: {
    game: 'aaa_generic',
    displayName: 'AAA / Generic Title',
    defaultCaptureMethod: 'wgc',
    allowedCaptureMethods: ['wgc', 'game_capture', 'desktop_duplication'],
    obsProfile: 'ZeroFrame-Competitive',
    obsSceneCollection: 'ZeroFrame-AAA',
    obsScene: 'ZeroFrame AAA',
    alternateScenes: ['ZF_AAA_Generic', 'ZeroFrame AAA'],
    processName: '',
    antiCheatNote: 'Per-title profile; WGC default preserves compatibility across launchers.',
  },
};

export function resolveGameProfilePolicy(
  game: GameId,
  override?: CaptureMethod,
): GameProfilePolicy {
  const base = GAME_PROFILE_POLICIES[game] ?? GAME_PROFILE_POLICIES.aaa_generic;
  const chosen =
    override && base.allowedCaptureMethods.includes(override)
      ? override
      : base.defaultCaptureMethod;
  return {
    ...base,
    activeCaptureMethod: chosen,
  };
}
