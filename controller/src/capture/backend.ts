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
      createdAt: string;
    }
  | { type: 'audio_health_changed'; health: AudioHealthReport }
  | { type: 'obs_stats_updated'; stats: ObsTelemetryStats }
  | { type: 'stream_changed'; streamingActive: boolean; status: CaptureStatus }
  | { type: 'profile_changed'; policy: GameProfilePolicy }
  | { type: 'capture_error'; action: string; message: string };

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

export interface CaptureBackend {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getStatus(): Promise<CaptureStatus>;
  setMode(mode: CaptureMode): Promise<CaptureStatus>;
  saveReplay(opts?: { reason?: string; trimSec?: number }): Promise<SavedReplayResult>;
  startFullMatch(opts?: { game?: GameId }): Promise<CaptureStatus>;
  stopFullMatch(): Promise<CaptureStatus>;
  switchGameProfile(
    game: GameId,
    captureMethodOverride?: CaptureMethod,
  ): Promise<GameProfilePolicy>;
  getAudioHealth(): Promise<AudioHealthReport>;
  getObsStats?(): Promise<ObsTelemetryStats | null>;
  /** Select OBS recording container (mkv crash-safe / mp4 instant share). */
  setRecordingFormat?(format: RecordingFormat): Promise<RecordingFormatResult>;
  /** Persist-friendly container selection for OBS recordings (mkv crash-safe / mp4 instant share). */
  setRecordingFormat?(format: RecordingFormat): Promise<RecordingFormatResult>;
  getCurrentRecordingPath?(): string | null;
  getLiveDiscordCorrelation?(windowMs?: number): LiveDiscordMeterCorrelation;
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
