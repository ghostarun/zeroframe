import fs from 'node:fs';
import { obsConfigDir } from '../services/obsConfigDir.js';
import path from 'node:path';
import OBSWebSocket, { EventSubscription } from 'obs-websocket-js';
import { MediaProbeService } from '../services/mediaProbe.js';
import { validateSrtHost } from '../services/security.js';
import {
  WEBCAM_SOURCE_NAME,
  buildObsWebcamTransform,
  listVideoDevices,
  type WebcamConfig,
} from '../services/webcamOverlay.js';
import {
  buildObsUniversalSource,
  isManualCaptureOwner,
  UNIVERSAL_SCENE_NAME,
  type CaptureOwner,
  type UniversalCaptureMode,
} from './universalCapture.js';
import type {
  AudioHealthReport,
  AudioTrackHealth,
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
  StreamTarget,
} from '../types.js';
import { nextRecordingEncoder } from '../services/obsEncoders.js';
import {
  type CaptureBackend,
  type CaptureBackendEvent,
  type CaptureEventListener,
  type PlayerFolderStore,
  type PlayerObsSetup,
  type PlayerSetupStore,
  type RecordHealth,
  DEFAULT_FOUR_TRACK_AUDIO,
  resolveGameProfilePolicy,
} from './backend.js';

export type { CaptureOwner } from './universalCapture.js';
export { UNIVERSAL_SCENE_NAME } from './universalCapture.js';
export const UNIVERSAL_DISPLAY_SOURCE = 'ZeroFrame Universal Display';
export const UNIVERSAL_WINDOW_SOURCE = 'ZeroFrame Universal Window';

import { listRecordingFiles, samePath } from './recordingFiles.js';
import { recommendBitrateKbps } from './recordingSize.js';

/** obs-websocket request status code of a rejected call (obs-websocket-js puts it on `.code`). */
function obsErrorCode(err: unknown): number | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' ? code : null;
}

/** 207 NotReady: OBS is still loading, switching scene collections, or shutting down. */
export function isObsNotReadyError(err: unknown): boolean {
  if (obsErrorCode(err) === 207) return true;
  return /not ready to perform/i.test(err instanceof Error ? err.message : String(err));
}

/** 500 OutputRunning: StartRecord while a recording is already active (OBS sends no message text). */
function isOutputRunningError(err: unknown): boolean {
  if (obsErrorCode(err) === 500) return true;
  return /already\s+active|already\s+running/i.test(err instanceof Error ? err.message : String(err));
}

/** 501 OutputNotRunning: StopRecord while nothing is recording. */
function isOutputNotRunningError(err: unknown): boolean {
  return obsErrorCode(err) === 501;
}

/** Capture quality presets. `ultra_light_0fps` is the v8.0.1 competitive 0-FPS-loss preset. */
export type CaptureQualityPreset = 'compact' | 'balanced' | 'high' | 'ultra_light_0fps';

export const CAPTURE_QUALITY_PRESETS: readonly CaptureQualityPreset[] = [
  'compact',
  'balanced',
  'high',
  'ultra_light_0fps',
];

export function isCaptureQualityPreset(v: unknown): v is CaptureQualityPreset {
  return typeof v === 'string' && (CAPTURE_QUALITY_PRESETS as readonly string[]).includes(v);
}

export class ReplayBufferInactiveError extends Error {
  public readonly statusCode = 409;
  public readonly code = 'replay_buffer_inactive';

  constructor(
    message = 'There is nothing to save yet. Saving a replay works once your game or match is running.',
  ) {
    super(message);
    this.name = 'ReplayBufferInactiveError';
  }
}

export interface UltraLightEncoderPlan {
  /** OBS encoder id written to `RecEncoder` in basic.ini. */
  encoderId: 'obs_nvenc_h264_tex' | 'obs_x264';
  /** Fallback used when NVENC is unavailable. */
  fallbackEncoderId: 'obs_x264';
  /** Contents written to recordEncoder.json. */
  settings: Record<string, unknown>;
  fps: 60;
  /** Only the Replay Buffer runs — no simultaneous Full Match recording (no dual-encode). */
  replayBufferOnly: true;
  dualEncode: false;
  /** OBS Preview is disabled (PreviewEnabled=false). */
  previewEnabled: false;
}

/**
 * v8.0.1 Ultra-Light (0-FPS Loss) preset: NVENC H.264 P1 (Fastest), no lookahead / psycho-AQ,
 * CQP 23, 60 fps, Replay Buffer only, OBS Preview off. Falls back to x264 ultrafast without NVENC.
 */
export function buildUltraLight0FpsEncoderPlan(opts: { nvencAvailable?: boolean } = {}): UltraLightEncoderPlan {
  const nvenc = opts.nvencAvailable !== false;
  const settings: Record<string, unknown> = nvenc
    ? {
        rate_control: 'CQP',
        cqp: 23,
        keyint_sec: 1,
        preset: 'p1',
        preset2: 'p1',
        tune: 'll',
        multipass: 'disabled',
        profile: 'high',
        lookahead: false,
        psycho_aq: false,
        adaptive_quantization: false,
        bf: 0,
        repeat_headers: false,
      }
    : {
        rate_control: 'CRF',
        crf: 23,
        keyint_sec: 1,
        preset: 'ultrafast',
        tune: 'zerolatency',
        profile: 'high',
        lookahead: false,
        psycho_aq: false,
      };
  return {
    encoderId: nvenc ? 'obs_nvenc_h264_tex' : 'obs_x264',
    fallbackEncoderId: 'obs_x264',
    settings,
    fps: 60,
    replayBufferOnly: true,
    dualEncode: false,
    previewEnabled: false,
  };
}

/** Pure ini rewrite: set a key (adds it under `[section]` when missing). */
function upsertIniKey(content: string, section: string, key: string, value: string): string {
  const keyRe = new RegExp(`^${key}=.*$`, 'm');
  if (keyRe.test(content)) return content.replace(keyRe, `${key}=${value}`);
  const secRe = new RegExp(`^\\[${section}\\]\\s*$`, 'm');
  if (secRe.test(content)) return content.replace(secRe, `[${section}]\n${key}=${value}`);
  return `${content.replace(/\s*$/, '')}\n\n[${section}]\n${key}=${value}\n`;
}

/** Apply the ultra-light plan to a profile basic.ini text (encoder + 60 fps). */
export function applyUltraLightToBasicIni(content: string, plan: UltraLightEncoderPlan): string {
  let out = upsertIniKey(content, 'AdvOut', 'RecEncoder', plan.encoderId);
  out = upsertIniKey(out, 'Video', 'FPSCommon', String(plan.fps));
  return out;
}

/** Apply PreviewEnabled=false to an OBS user.ini / global.ini text. */
export function applyPreviewDisabledToIni(content: string): string {
  return upsertIniKey(content, 'BasicWindow', 'PreviewEnabled', 'false');
}

export interface VideoSettingsRequest {
  outputWidth: number;
  outputHeight: number;
  fps: number;
  qualityPreset?: CaptureQualityPreset;
  /** Only consulted for `ultra_light_0fps`; false selects the x264 ultrafast fallback. */
  nvencAvailable?: boolean;
}

/**
 * Ultra-Light on a card that is not from NVIDIA: the recording encoder of this PC stays, only its quality changes.
 * Null for NVIDIA, the processor and unknown encoders, where the plan itself applies.
 */
export function ultraLightForOtherCards(
  basicIni: string,
  currentSettings: Record<string, unknown>,
): Record<string, unknown> | null {
  const encoder = /^RecEncoder=(.*)$/m.exec(basicIni)?.[1]?.trim() ?? '';
  if (!/amf|amd|qsv|vaapi/i.test(encoder)) return null;
  // AMD reads cqp, older Intel plugins read the three separate values.
  return { ...currentSettings, rate_control: 'CQP', cqp: 23, qpi: 23, qpp: 23, qpb: 23, keyint_sec: 1, bf: 0 };
}

export interface ObsSocketLike {
  connect(
    url?: string,
    password?: string,
    identificationParams?: Record<string, unknown>,
  ): Promise<unknown>;
  disconnect(): Promise<void>;
  call(requestType: string, requestData?: Record<string, unknown>): Promise<any>;
  on(event: string, listener: (data: any) => void): unknown;
}

/**
 * v9.0.0: every OBS request gets a deadline. A frozen OBS keeps its socket open and never answers; without this
 * one stuck call would hold the start/stop queue forever and no later match would be recorded or stopped.
 */
function withCallTimeout(client: ObsSocketLike, timeoutMs: number): ObsSocketLike {
  return {
    connect: (url, password, params) => client.connect(url, password, params),
    disconnect: () => client.disconnect(),
    on: (event, listener) => client.on(event, listener),
    call: (requestType, requestData) => {
      const pending = client.call(requestType, requestData);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`OBS did not answer ${requestType} within ${Math.round(timeoutMs / 1000)}s.`)),
          timeoutMs,
        );
        Promise.resolve(pending).then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });
    },
  };
}

/** Goes on in the background when it takes longer; whoever asked gets what is known by then. */
async function atMost(work: Promise<void>, ms: number | undefined): Promise<void> {
  if (ms === undefined) return work;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work.catch(() => {}), new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

export interface ObsBackendOptions {
  wsUrl: string;
  wsPassword?: string;
  replaySeconds?: number;
  initialGame?: GameId;
  initialMode?: CaptureMode;
  saveTimeoutMs?: number;
  lanSrtHost?: string;
  lanSrtPort?: number;
  collectionSwitchDelayMs?: number;
  statsPollIntervalMs?: number;
  reconcileIntervalMs?: number;
  volumeMeterThrottleMs?: number;
  deadStreamTimeoutMs?: number;
  wasapiBounceCooldownMs?: number;
  /** v8.9.3: how long OW2 Game Capture stays hidden during a re-hook toggle (default 300 ms). */
  ow2RehookDelayMs?: number;
  /** v9.0.0: any single OBS request that takes longer than this fails, so a hung OBS cannot block the queues. */
  callTimeoutMs?: number;
  /** v9.0.0: give up on a WebSocket handshake after this long (another app on the port never answers). */
  connectTimeoutMs?: number;
  /** v9.0.0: how long to wait for a freshly launched OBS to finish loading before the connect fails. */
  readyTimeoutMs?: number;
  readyPollMs?: number;
  /** v9.0.0: how long OBS may take from StartRecord to actually recording. */
  recordStartConfirmMs?: number;
  /** v9.0.0: verified StopRecord: per-attempt wait for STOPPED, number of attempts, pause between them. */
  recordStopTimeoutMs?: number;
  recordStopAttempts?: number;
  recordStopRetryDelayMs?: number;
  isGameActive?: () => boolean;
  mediaProbe?: MediaProbeService;
  obsClient?: ObsSocketLike;
}

interface PendingReplaySave {
  resolve: (result: SavedReplayResult) => void;
  reject: (err: Error) => void;
  startedAtMs: number;
  reason: string;
  trimSec?: number;
  timer: NodeJS.Timeout;
}

/** Fewer late frames than this in one recording never warn. */
const LAG_MIN_FRAMES = 10;

const EXPECTED_AUDIO_SOURCES = [
  {
    track: 2 as const,
    name: 'Track 2 Game',
    keywords: ['game', 'ow2', 'valorant', 'finals', 'discovery', 'marvel', 'wasapi'],
    isWasapiProcess: true,
  },
  {
    track: 3 as const,
    name: 'Track 3 Discord',
    keywords: ['discord'],
    isWasapiProcess: true,
  },
  {
    track: 4 as const,
    name: 'Track 4 Mic',
    keywords: ['mic', 'microphone'],
    isWasapiProcess: false,
  },
];

function linearMulToDb(mul: number): number {
  if (!Number.isFinite(mul) || mul <= 0.00001) {
    return -100;
  }
  return Number((20 * Math.log10(mul)).toFixed(1));
}

function extractPeakDbFromMeterEntry(entry: Record<string, unknown>): {
  linearPeak: number;
  peakDb: number;
} {
  // obs-websocket v5 InputVolumeMeters provides inputLevelsMul: [[magnitude, peak, inputPeak], ...]
  if (Array.isArray(entry.inputLevelsMul) && entry.inputLevelsMul.length > 0) {
    let maxMul = 0;
    for (const ch of entry.inputLevelsMul) {
      if (Array.isArray(ch)) {
        for (const val of ch) {
          const n = Number(val);
          if (Number.isFinite(n) && n > maxMul) maxMul = n;
        }
      } else if (typeof ch === 'number' && Number.isFinite(ch) && ch > maxMul) {
        maxMul = ch;
      }
    }
    return { linearPeak: maxMul, peakDb: linearMulToDb(maxMul) };
  }

  // Optional fallback if dB array is supplied directly
  if (Array.isArray(entry.inputLevelsDb) && entry.inputLevelsDb.length > 0) {
    let maxDb = -100;
    for (const val of entry.inputLevelsDb) {
      const n = Number(val);
      if (Number.isFinite(n) && n > maxDb) maxDb = n;
    }
    const linearPeak = maxDb <= -99 ? 0 : Math.pow(10, maxDb / 20);
    return { linearPeak, peakDb: Number(maxDb.toFixed(1)) };
  }

  return { linearPeak: 0, peakDb: -100 };
}

const FOLDER_PARAMETER = { SimpleOutput: 'FilePath', AdvOut: 'RecFilePath' } as const;

export class ObsWebsocketBackend implements CaptureBackend {
  private readonly obs: ObsSocketLike;
  private readonly mediaProbe: MediaProbeService;
  private readonly listeners = new Set<CaptureEventListener>();
  private readonly options: {
    wsUrl: string;
    wsPassword: string;
    replaySeconds: number;
    saveTimeoutMs: number;
    lanSrtHost: string;
    lanSrtPort: number;
    collectionSwitchDelayMs: number;
    statsPollIntervalMs: number;
    reconcileIntervalMs: number;
    volumeMeterThrottleMs: number;
    deadStreamTimeoutMs: number;
    wasapiBounceCooldownMs: number;
    ow2RehookDelayMs: number;
    connectTimeoutMs: number;
    readyTimeoutMs: number;
    readyPollMs: number;
    recordStartConfirmMs: number;
    recordStopTimeoutMs: number;
    recordStopAttempts: number;
    recordStopRetryDelayMs: number;
  };
  /**
   * v9.0.0: recording that was running when the OBS connection dropped. On reconnect it is either re-adopted
   * (OBS kept recording) or its finished files are imported (OBS crashed / was closed).
   */
  private lostRecording: {
    path: string;
    startedAtMs: number;
    owned: boolean;
    eligible: boolean;
    lostAtMs: number;
  } | null = null;
  private socketOpen = false;
  /** v9.0.0: serializes scene/profile switches so two quick game changes can never interleave. */
  private profileSwitchChain: Promise<void> = Promise.resolve();
  /** v9.0.0: true while our own StartRecord request is in flight (its STARTED event can arrive first). */
  private startingRecordByZeroFrame = false;
  /**
   * v9.0.0: StartRecord timed out but may still take effect: that recording is ours. A second STARTING in this time
   * is someone else's start (OBS announces every start), so the claim ends there.
   */
  private lateStartOwnedUntilMs = 0;
  /** v9.0.1: OBS announced (STARTING) the start we asked for. */
  private ownStartAnnounced = false;
  /** v9.0.1: our new start was sent although OBS had not reported the end of the file before it. */
  private closingPreviousFile = false;
  /** v9.0.1: OBS is being prepared for the game again, now that the player's own recording or stream is over. */
  private profileRepair: Promise<unknown> | null = null;
  private isGameActiveFn?: () => boolean;
  private lastStatusSyncMs = 0;
  private lastAudioSyncMs = 0;
  private statusSyncInFlight: Promise<void> | null = null;
  private audioSyncInFlight: Promise<void> | null = null;
  private startedRecordingByZeroFrame = false;
  private startedReplayByZeroFrame = false;
  /** v9.0.0: whose file OBS is writing. Outlives startedRecordingByZeroFrame, which a stop clears early. */
  private currentFileOwned = false;
  /** v9.0.0: the player is live (or recording) with an own scene, so OBS stays exactly as they set it up. */
  private userOnAir = false;
  /** v9.0.0: OBS was connected since the game got its scene and profile, so it may have come up with others. */
  private gameProfileOutdated = false;
  private readonly failedEncoders = new Set<string>();
  private expectedRecordStop = false;
  private savedStreamServiceBeforeSrt: {
    streamServiceType: string;
    streamServiceSettings: Record<string, unknown>;
  } | null = null;
  private readonly audioRepairLog: Array<{
    timestamp: string;
    track: number;
    inputName: string;
    succeeded: boolean;
  }> = [];

  private connected = false;
  private mode: CaptureMode;
  private policy: GameProfilePolicy;
  private replayBufferActive = false;
  private recordingActive = false;
  /** True when the current OBS recording started in a segment-producing mode (full match / session). */
  private recordingSegmentEligible = false;
  private streamingActive = false;
  private streamTarget: StreamTarget | null = null;
  private lastSaveDurationMs: number | null = null;
  private lastError: string | null = null;
  private latestStats: ObsTelemetryStats | null = null;
  /** v9.1.0: the frame counters when this recording was first seen; OBS itself counts since it was opened. */
  private lagBase: { stops: number; rSkip: number; rTotal: number; oSkip: number; oTotal: number } | null = null;
  private statsTimer: NodeJS.Timeout | null = null;
  private pendingReplaySaves: PendingReplaySave[] = [];
  private replaySaveChain: Promise<void> = Promise.resolve();
  // ZF-07: Track active recording segment path + start timestamp so completed segments are emitted once with realistic duration
  private currentRecordingPath: string | null = null;
  /** v9.0.1: a file that was closed while the next recording was starting; its STOPPED may still come. */
  private closedFilePath: string | null = null;
  private currentRecordingStartedAtMs: number | null = null;
  private readonly emittedSegmentPaths = new Set<string>();

  // Track-level audio health + WASAPI dead-stream watchdog state
  private readonly trackHealth = new Map<1 | 2 | 3 | 4, AudioTrackHealth>();
  private readonly silentSinceMs = new Map<2 | 3 | 4, number>();
  private readonly lastWasapiBounceMs = new Map<2 | 3 | 4, number>();
  private lastMeterEvalMs = 0;
  private lastDiscordSampleMs = 0;
  private readonly discordMeterRing: Array<{ tsMs: number; peakDb: number }> = [];
  private lastWindowRebindAtMs = 0;
  /** v8.7.0: last time `OW2 Game Capture` was refreshed by rebindActiveGameCapture (escalates to WGC if still frozen). */
  private lastOw2GameCaptureRefreshAtMs = 0;
  /** v8.7.0: true once `OW2 WGC Fallback` was switched on; screenshots of OW2 Game Capture then read the WGC item. */
  private ow2WgcFallbackActive = false;
  /** v8.9.1: last time `OW2 WGC Fallback` was (re)applied; throttles repeat SetInputSettings to once/60s. */
  private lastOw2WgcUpdateAtMs = 0;
  /** v8.9.3: mutex — only one OW2 Game Capture visibility-toggle re-hook may run at a time. */
  private ow2RehookInFlight = false;

  /** v8.7.0: serializes StartRecord/StopRecord transitions so a slow stop can never cause a skipped start. */
  private recordTransitionChain: Promise<void> = Promise.resolve();
  /** True from our StopRecord request (or OBS STOPPING event) until OBS reports STOPPED. */
  private recordStopping = false;
  /** OBS cannot change size or frame rate while it records or streams: this waits until that is over. */
  private pendingVideoSettings: VideoSettingsRequest | null = null;
  private recordStoppedWaiters: Array<() => void> = [];
  /** Counts OBS "recording stopped" reports, so a start that OBS gave up on is noticed at once. */
  private recordStoppedEvents = 0;

  /** v8.7.0: cached "webcam scene item is enabled on the current program scene" (0 OBS calls per read). */
  private webcamSceneEnabled = false;
  private currentProgramSceneCache: string | null = null;
  private readonly webcamItemIdByScene = new Map<string, number>();
  private webcamStateSeq = 0;

  constructor(opts: ObsBackendOptions) {
    this.obs = withCallTimeout(
      opts.obsClient ?? (new OBSWebSocket() as unknown as ObsSocketLike),
      opts.callTimeoutMs ?? 20_000,
    );
    this.mediaProbe = opts.mediaProbe ?? new MediaProbeService();
    this.options = {
      wsUrl: opts.wsUrl,
      wsPassword: opts.wsPassword ?? '',
      replaySeconds: opts.replaySeconds ?? 120,
      saveTimeoutMs: opts.saveTimeoutMs ?? 15000,
      lanSrtHost: opts.lanSrtHost ?? '',
      lanSrtPort: opts.lanSrtPort ?? 9998,
      collectionSwitchDelayMs: opts.collectionSwitchDelayMs ?? 600,
      statsPollIntervalMs: opts.statsPollIntervalMs ?? 5000,
      reconcileIntervalMs: opts.reconcileIntervalMs ?? 45_000,
      volumeMeterThrottleMs: opts.volumeMeterThrottleMs ?? 1000,
      deadStreamTimeoutMs: opts.deadStreamTimeoutMs ?? 45_000,
      wasapiBounceCooldownMs: opts.wasapiBounceCooldownMs ?? 30_000,
      ow2RehookDelayMs: opts.ow2RehookDelayMs ?? 2_000,
      connectTimeoutMs: opts.connectTimeoutMs ?? 10_000,
      readyTimeoutMs: opts.readyTimeoutMs ?? 90_000,
      readyPollMs: opts.readyPollMs ?? 1000,
      recordStartConfirmMs: opts.recordStartConfirmMs ?? 6000,
      recordStopTimeoutMs: opts.recordStopTimeoutMs ?? 10_000,
      recordStopAttempts: Math.max(1, opts.recordStopAttempts ?? 3),
      recordStopRetryDelayMs: opts.recordStopRetryDelayMs ?? 500,
    };
    this.isGameActiveFn = opts.isGameActive;
    this.mode = opts.initialMode ?? 'competitive_replay';
    this.policy = resolveGameProfilePolicy(opts.initialGame ?? 'overwatch2');

    this.initDefaultTrackHealth();
    this.bindObsEvents();
  }

  private initDefaultTrackHealth(): void {
    this.trackHealth.set(1, {
      track: 1,
      name: 'Track 1 Mix',
      sourceName: 'Mix (Game + Discord + Mic)',
      status: 'ok',
      muted: false,
      peakDb: null,
      lastActiveAt: null,
      warnings: [],
    });
    this.trackHealth.set(2, {
      track: 2,
      name: 'Track 2 Game',
      sourceName: 'Game Audio (WASAPI)',
      status: 'ok',
      muted: false,
      peakDb: null,
      lastActiveAt: null,
      warnings: [],
    });
    this.trackHealth.set(3, {
      track: 3,
      name: 'Track 3 Discord',
      sourceName: 'Discord (WASAPI)',
      status: 'ok',
      muted: false,
      peakDb: null,
      lastActiveAt: null,
      warnings: [],
    });
    this.trackHealth.set(4, {
      track: 4,
      name: 'Track 4 Mic',
      sourceName: 'Microphone',
      status: 'ok',
      muted: false,
      peakDb: null,
      lastActiveAt: null,
      warnings: [],
    });
  }

  public setGameActiveProvider(fn: () => boolean): void {
    this.isGameActiveFn = fn;
  }

  // ---- Capture ownership (Universal Capture vs automatic game control) -------------------------
  private captureOwner: CaptureOwner = 'none';
  /** Last automatic game profile request that was refused while a manual owner held OBS. */
  private pendingAutoProfile: { game: GameId; captureMethodOverride?: CaptureMethod } | null = null;

  public getCaptureOwner(): CaptureOwner {
    return this.captureOwner;
  }

  public isManualCaptureOwned(): boolean {
    return isManualCaptureOwner(this.captureOwner);
  }

  public acquireManualCaptureOwner(owner: 'manual_universal_window' | 'manual_universal_display'): void {
    this.captureOwner = owner;
  }

  /** Releases manual ownership and restores the currently running game's profile, if any. */
  public async releaseManualCaptureOwner(): Promise<void> {
    if (!isManualCaptureOwner(this.captureOwner)) return;
    this.captureOwner = 'none';
    const pending = this.pendingAutoProfile;
    this.pendingAutoProfile = null;
    let gameRunning = false;
    try {
      gameRunning = Boolean(this.isGameActiveFn?.());
    } catch {
      gameRunning = false;
    }
    if (pending && gameRunning && this.connected) {
      this.captureOwner = 'automatic_game';
      try {
        await this.switchGameProfile(pending.game, pending.captureMethodOverride);
      } catch {
        // best-effort restore
      }
    }
  }

  /** Makes sure the dedicated `ZeroFrame Universal` scene exists (and optionally is the program scene). */
  private async ensureUniversalScene(activate: boolean): Promise<string> {
    let exists = false;
    let current = '';
    try {
      const list = (await this.obs.call('GetSceneList')) as {
        currentProgramSceneName?: string;
        scenes?: Array<Record<string, unknown>>;
      };
      current = String(list?.currentProgramSceneName ?? '');
      exists = (list?.scenes ?? []).some((s) => String(s.sceneName ?? '') === UNIVERSAL_SCENE_NAME);
    } catch {
      exists = false;
    }
    if (!exists) {
      try {
        await this.obs.call('CreateScene', { sceneName: UNIVERSAL_SCENE_NAME });
      } catch {
        // already exists
      }
    }
    if (activate && current !== UNIVERSAL_SCENE_NAME) {
      this.rememberUserScene(current);
      await this.obs.call('SetCurrentProgramScene', { sceneName: UNIVERSAL_SCENE_NAME });
    }
    return UNIVERSAL_SCENE_NAME;
  }

  /** The player can set the length of the replay buffer in OBS: say (and cut to) that one, not the one we install. */
  private async readReplayLength(): Promise<void> {
    const read = async (category: string, name: string): Promise<string> => {
      const res = (await this.obs.call('GetProfileParameter', { parameterCategory: category, parameterName: name })) as {
        parameterValue?: string | null;
        defaultParameterValue?: string | null;
      };
      return String(res?.parameterValue ?? res?.defaultParameterValue ?? '');
    };
    try {
      const advanced = /^advanced$/i.test(await read('Output', 'Mode'));
      const seconds = Math.round(Number(await read(advanced ? 'AdvOut' : 'SimpleOutput', 'RecRBTime')));
      if (seconds > 0) this.options.replaySeconds = seconds;
    } catch {
      // not readable: the known length stays
    }
  }

  // ---- Shared stream/record encoder (zero dual-encode GPU tax) ----------------------------------
  private savedRecEncoder: { category: 'AdvOut' | 'SimpleOutput'; name: string; value: string } | null = null;

  /**
   * Best-effort: makes OBS recording reuse the stream encoder. Only touches the profile while no output
   * is running. Returns true when the share was applied (or already in effect).
   */
  public async shareStreamEncoderForRecording(): Promise<boolean> {
    if (!this.connected || this.recordingActive || this.streamingActive) return false;
    try {
      const modeResp = (await this.obs.call('GetProfileParameter', {
        parameterCategory: 'Output',
        parameterName: 'Mode',
      })) as { parameterValue?: string | null; defaultParameterValue?: string | null };
      const outMode = String(modeResp?.parameterValue ?? modeResp?.defaultParameterValue ?? 'Simple');
      const advanced = /^advanced$/i.test(outMode);
      const category = advanced ? 'AdvOut' : 'SimpleOutput';
      const name = advanced ? 'RecEncoder' : 'RecQuality';
      const target = advanced ? 'none' : 'Stream';
      const cur = (await this.obs.call('GetProfileParameter', {
        parameterCategory: category,
        parameterName: name,
      })) as { parameterValue?: string | null };
      const prev = String(cur?.parameterValue ?? '');
      if (prev === target) return true;
      await this.obs.call('SetProfileParameter', {
        parameterCategory: category,
        parameterName: name,
        parameterValue: target,
      });
      this.savedRecEncoder = { category, name, value: prev };
      return true;
    } catch {
      return false;
    }
  }

  /** Restores the recording encoder replaced by {@link shareStreamEncoderForRecording} (best-effort). */
  public async restoreRecordingEncoder(): Promise<void> {
    const saved = this.savedRecEncoder;
    if (!saved || !this.connected || this.recordingActive || this.streamingActive) return;
    this.savedRecEncoder = null;
    try {
      await this.obs.call('SetProfileParameter', {
        parameterCategory: saved.category,
        parameterName: saved.name,
        parameterValue: saved.value,
      });
    } catch {
      // best-effort
    }
  }

  public getAudioRepairLog(): Array<{
    timestamp: string;
    track: number;
    inputName: string;
    succeeded: boolean;
  }> {
    return [...this.audioRepairLog];
  }

  /**
   * Shows or hides the ZeroFrame Stream Overlay scene item across active OBS scenes (B10).
   * When hidden with `shutdown: true`, OBS completely unloads the browser source (0% GPU/CPU & zero VOD/OCR pollution).
   */
  async setBrowserSourceOverlayVisible(
    visible: boolean,
    sourceName = 'ZeroFrame Stream Overlay',
  ): Promise<boolean> {
    if (!this.connected) return false;
    try {
      const cur = (await this.obs.call('GetCurrentProgramScene')) as { currentProgramSceneName?: string };
      const sceneName = cur?.currentProgramSceneName || this.policy.obsScene;
      const items = (await this.obs.call('GetSceneItemList', { sceneName })) as {
        sceneItems?: Array<{ sceneItemId?: number; sourceName?: string }>;
      };
      const match = (items?.sceneItems ?? []).find((it) => it.sourceName === sourceName);
      if (match && typeof match.sceneItemId === 'number') {
        await this.obs.call('SetSceneItemEnabled', {
          sceneName,
          sceneItemId: match.sceneItemId,
          sceneItemEnabled: visible,
        });
        return true;
      }
    } catch {
      // Non-fatal if source isn't in current scene
    }
    return false;
  }

  private emit(event: CaptureBackendEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never allow listener errors to destabilize the capture control loop
      }
    }
  }

  onEvent(listener: CaptureEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private bindObsEvents(): void {
    this.obs.on('ExitStarted', () => {
      this.emit({ type: 'obs_exiting' });
    });

    this.obs.on('ConnectionClosed', () => {
      this.socketOpen = false;
      this.stopStatsPolling();
      // v9.0.0: remember the running recording. OBS may still be writing it (socket hiccup) or may have
      // crashed and left a finished file behind; connect() decides which and nothing is lost either way.
      if (this.recordingActive && this.currentRecordingPath) {
        this.lostRecording = {
          path: this.currentRecordingPath,
          startedAtMs: this.currentRecordingStartedAtMs ?? Date.now(),
          owned: this.startedRecordingByZeroFrame,
          eligible: this.recordingSegmentEligible,
          lostAtMs: Date.now(),
        };
      }
      this.currentRecordingStartedAtMs = null;
      this.recordingSegmentEligible = false;
      this.startedRecordingByZeroFrame = false;
      this.currentFileOwned = false;
      this.lateStartOwnedUntilMs = 0;
      this.closingPreviousFile = false;
      this.startedReplayByZeroFrame = false;
      this.startingRecordByZeroFrame = false;
      this.expectedRecordStop = false;
      this.connected = false;
      this.resetOw2CaptureState();
      this.lastStatusSyncMs = 0;
      this.lastAudioSyncMs = 0;
      this.replayBufferActive = false;
      this.recordingActive = false;
      this.streamingActive = false;
      this.recordStopping = false;
      this.playerFolderChain = Promise.resolve(); // a request OBS never answered must not hold up the reconnect
      this.wakeRecordStoppedWaiters();
      this.webcamSceneEnabled = false;
      this.webcamStateSeq += 1;
      this.currentProgramSceneCache = null;
      this.webcamItemIdByScene.clear();
      this.currentRecordingPath = null;
      this.rejectAllPendingSaves('OBS WebSocket connection closed before ReplayBufferSaved arrived.');
      this.emit({ type: 'disconnected', reason: 'OBS WebSocket connection closed' });
    });

    this.obs.on('InputCreated', () => {
      this.lastAudioSyncMs = 0;
    });
    this.obs.on('InputRemoved', () => {
      this.lastAudioSyncMs = 0;
    });
    this.obs.on('InputNameChanged', () => {
      this.lastAudioSyncMs = 0;
    });

    this.obs.on('ReplayBufferStateChanged', (data) => {
      this.replayBufferActive = Boolean(data?.outputActive);
      if (this.replayBufferActive) void this.readReplayLength();
    });

    // CRITICAL: Real async completion via ReplayBufferSaved + ffprobe + optional 30/60/120s stream-copy trim
    this.obs.on('ReplayBufferSaved', (data) => {
      const savedPath = String(data?.savedReplayPath ?? '');
      const pending = this.pendingReplaySaves.shift();
      const finishedAtMs = Date.now();
      void this.finalizeSavedReplay(savedPath, finishedAtMs, pending);
    });

    // ZF-07: Track segment #1 start path; finalize final segment once on StopRecord
    this.obs.on('RecordStateChanged', (data) => {
      const outputState = String(data?.outputState ?? '');
      const outputPath = data?.outputPath ? String(data.outputPath) : null;
      if (outputState === 'OBS_WEBSOCKET_OUTPUT_STARTING') {
        if (this.ownStartAnnounced) this.lateStartOwnedUntilMs = 0;
        this.ownStartAnnounced = true;
      }
      if (outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED' && this.isEndOfPreviousFile(outputPath)) {
        // Only the file before is closed. The recording that began since keeps its owner and its file.
        if (this.closingPreviousFile) this.closePreviousFile(outputPath);
        this.lagBase = null;
        this.wakeRecordStoppedWaiters();
        return;
      }
      // v8.7.0: track OBS's slow-stop window so an immediate StartRecord waits instead of being skipped.
      if (outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPING') {
        this.recordStopping = true;
      } else if (
        outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED' ||
        outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED'
      ) {
        this.recordStopping = false;
        this.wakeRecordStoppedWaiters();
        if (outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') this.recordStoppedEvents++;
      }
      // Ignore transitional states so currentRecordingPath is never cleared and neither segment_created
      // nor recording_stopped_externally fires before OBS_WEBSOCKET_OUTPUT_STOPPED.
      if (
        outputState === 'OBS_WEBSOCKET_OUTPUT_STARTING' ||
        outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPING' ||
        outputState === 'OBS_WEBSOCKET_OUTPUT_PAUSED'
      ) {
        return;
      }
      const wasRecording = this.recordingActive;
      const active =
        outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED' ||
        outputState === 'OBS_WEBSOCKET_OUTPUT_RESUMED'
          ? true
          : outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED'
            ? false
            : Boolean(data?.outputActive);
      this.recordingActive = active;
      if (active) {
        this.expectedRecordStop = false;
        if (this.closingPreviousFile) this.closePreviousFile(null); // its end was never reported
        if (outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED' && Date.now() < this.lateStartOwnedUntilMs) {
          this.startedRecordingByZeroFrame = true;
        }
        this.lateStartOwnedUntilMs = 0;
        if (this.currentRecordingStartedAtMs === null) {
          // New recording. Latch segment eligibility NOW: stopFullMatch() flips this.mode back to replay
          // before OBS reports STOPPED, which used to drop the final file (it never reached Sessions).
          // (recordingActive can't be used here: StartRecord callers set it true before this event.)
          this.recordingSegmentEligible = this.mode === 'full_match' || this.mode === 'session_continuous';
          this.currentFileOwned = this.startedRecordingByZeroFrame || this.startingRecordByZeroFrame;
        }
        if (outputPath) {
          this.currentRecordingPath = outputPath;
        }
        if (this.currentRecordingStartedAtMs === null) {
          this.currentRecordingStartedAtMs = Date.now();
          if (this.currentRecordingPath) {
            this.emit({
              type: 'recording_file_opened',
              filePath: this.currentRecordingPath,
              startedAt: new Date(this.currentRecordingStartedAtMs).toISOString(),
              owned: this.startedRecordingByZeroFrame || this.startingRecordByZeroFrame,
            });
          }
        }
      } else if (
        this.recordingSegmentEligible ||
        this.mode === 'full_match' ||
        this.mode === 'session_continuous'
      ) {
        const finalPath = this.currentRecordingPath || outputPath;
        const startedMs = this.currentRecordingStartedAtMs;
        this.currentRecordingPath = null;
        this.currentRecordingStartedAtMs = null;
        this.recordingSegmentEligible = false;
        if (finalPath && !this.emittedSegmentPaths.has(finalPath)) {
          this.rememberEmittedSegment(finalPath);
          void this.emitSegmentFromPath(finalPath, startedMs, undefined, this.currentFileOwned);
        }
      } else {
        this.currentRecordingPath = null;
        this.currentRecordingStartedAtMs = null;
      }
      if (!active) {
        const wasExpectedStop = this.expectedRecordStop;
        this.expectedRecordStop = false;
        // The recording is over, so its ownership is too: a recording the user starts by hand next must
        // never be mistaken for ours and stopped at idle.
        this.startedRecordingByZeroFrame = false;
        this.currentFileOwned = false;
        this.lateStartOwnedUntilMs = 0;
        // The player's own recording is over: OBS may be prepared for the game now.
        if (this.userOnAir && !this.streamingActive) this.prepareGameAgain();
        if (wasRecording && !wasExpectedStop && this.connected) {
          this.emit({ type: 'recording_stopped_externally', status: this.snapshotStatus() });
        }
        this.schedulePendingVideoSettings();
        void this.returnPlayerFolder();
      }
      if (!active && !this.streamingActive && this.connected) {
        // Permanently release the Windows webcam handle across ALL scenes when recording stops
        // (unless actively streaming) so Discord, browsers, and other apps can use the camera immediately.
        void this.disableWebcamAcrossAllScenes();
      }
    });

    // ZF-07: RecordFileChanged fires when OBS opens a NEW split file; finalize the PREVIOUS closed segment!
    this.obs.on('RecordFileChanged', (data) => {
      const nextPath = (data as { newOutputPath?: string })?.newOutputPath
        ? String((data as { newOutputPath?: string }).newOutputPath)
        : null;
      const prevStartedMs = this.currentRecordingStartedAtMs;
      if (this.recordingSegmentEligible || this.mode === 'full_match' || this.mode === 'session_continuous') {
        const completedPath = this.currentRecordingPath;
        if (completedPath && completedPath !== nextPath && !this.emittedSegmentPaths.has(completedPath)) {
          this.rememberEmittedSegment(completedPath);
          void this.emitSegmentFromPath(completedPath, prevStartedMs, undefined, this.currentFileOwned);
        }
      }
      if (nextPath) {
        this.currentRecordingPath = nextPath;
        this.currentRecordingStartedAtMs = Date.now();
        this.emit({
          type: 'recording_file_opened',
          filePath: nextPath,
          startedAt: new Date(this.currentRecordingStartedAtMs).toISOString(),
          owned: this.currentFileOwned,
        });
      }
    });

    this.obs.on('StreamStateChanged', (data) => {
      this.streamingActive = Boolean(data?.outputActive);
      if (!this.streamingActive) {
        if (this.userOnAir) this.prepareGameAgain();
        this.streamTarget = null;
        this.schedulePendingVideoSettings();
        if (this.savedStreamServiceBeforeSrt) {
          void this.restoreStreamServiceAfterSrt();
        }
      }
      this.emit({
        type: 'stream_changed',
        streamingActive: this.streamingActive,
        status: this.snapshotStatus(),
      });
    });

    this.obs.on('InputMuteStateChanged', (data) => {
      const inputName = String(data?.inputName ?? '').toLowerCase();
      const muted = Boolean(data?.inputMuted);
      for (const spec of EXPECTED_AUDIO_SOURCES) {
        if (spec.keywords.some((kw) => inputName.includes(kw))) {
          const entry = this.trackHealth.get(spec.track);
          if (entry) {
            entry.muted = muted;
            entry.sourceName = String(data.inputName);
            entry.warnings = muted ? [`${spec.name} is muted in OBS.`] : [];
            entry.status = muted ? 'warning' : 'ok';
            if (muted) {
              this.silentSinceMs.delete(spec.track);
            }
            this.emit({ type: 'audio_health_changed', health: this.buildAudioHealthSnapshot() });
          }
        }
      }
    });

    // 4-Track WASAPI Dead-Stream Watchdog + Live Discord Meter Ring via InputVolumeMeters
    // v8.7.0: keep the cached webcam-scene state honest (event-driven; widget polls make 0 OBS calls)
    this.obs.on('SceneItemEnableStateChanged', (data) => {
      const sceneName = String(data?.sceneName ?? '');
      const itemId = typeof data?.sceneItemId === 'number' ? data.sceneItemId : null;
      if (!this.currentProgramSceneCache) {
        void this.refreshWebcamSceneEnabled();
        return;
      }
      if (sceneName !== this.currentProgramSceneCache || itemId === null) return;
      const known = this.webcamItemIdByScene.get(sceneName);
      if (known === itemId) {
        this.webcamSceneEnabled = Boolean(data?.sceneItemEnabled);
        this.webcamStateSeq += 1;
      } else if (known === undefined) {
        void this.refreshWebcamSceneEnabled();
      }
    });
    this.obs.on('CurrentProgramSceneChanged', (data) => {
      const sceneName = String(data?.sceneName ?? '');
      this.currentProgramSceneCache = sceneName || null;
      void this.refreshWebcamSceneEnabled();
    });

    this.obs.on('InputVolumeMeters', (data) => {
      const nowMs = Date.now();
      const inputs = Array.isArray(data?.inputs)
        ? (data.inputs as Array<Record<string, unknown>>)
        : [];
      // Lightweight ~10 Hz sample of Track 3 (Discord) peak dB for live Squad Laugh/Hype correlation (0 extra OS hooks!)
      if (inputs.length > 0 && nowMs - this.lastDiscordSampleMs >= 100) {
        this.lastDiscordSampleMs = nowMs;
        this.recordDiscordMeterSample(inputs, nowMs);
      }
      if (
        this.options.volumeMeterThrottleMs > 0 &&
        nowMs - this.lastMeterEvalMs < this.options.volumeMeterThrottleMs
      ) {
        return;
      }
      this.lastMeterEvalMs = nowMs;
      void this.processVolumeMeters(inputs, nowMs);
    });
  }

  private recordDiscordMeterSample(inputs: Array<Record<string, unknown>>, nowMs: number): void {
    const discordSpec = EXPECTED_AUDIO_SOURCES.find((s) => s.track === 3);
    if (!discordSpec) return;
    for (const rawInput of inputs) {
      const lowerName = String(rawInput.inputName ?? '').toLowerCase();
      if (!discordSpec.keywords.some((kw) => lowerName.includes(kw))) continue;
      const { peakDb } = extractPeakDbFromMeterEntry(rawInput);
      this.discordMeterRing.push({ tsMs: nowMs, peakDb });
      // Keep rolling 60s window (<= 600 tiny numbers)
      const cutoff = nowMs - 60_000;
      while (this.discordMeterRing.length > 600 || (this.discordMeterRing.length > 0 && this.discordMeterRing[0]!.tsMs < cutoff)) {
        this.discordMeterRing.shift();
      }
      break;
    }
  }

  public getLiveDiscordCorrelation(windowMs = 2500): {
    correlated: boolean;
    peakDb: number | null;
    baselineDb: number | null;
    deltaDb: number | null;
    sampleCount: number;
  } {
    const nowMs = Date.now();
    const cutoff = nowMs - 60_000;
    const valid = this.discordMeterRing.filter((s) => s.tsMs >= cutoff && Number.isFinite(s.peakDb));
    if (valid.length < 3) {
      return { correlated: false, peakDb: null, baselineDb: null, deltaDb: null, sampleCount: valid.length };
    }
    const recentCutoff = nowMs - Math.max(500, windowMs);
    const recent = valid.filter((s) => s.tsMs >= recentCutoff);
    if (recent.length === 0) {
      return { correlated: false, peakDb: null, baselineDb: null, deltaDb: null, sampleCount: valid.length };
    }
    const active = valid.map((s) => s.peakDb).filter((db) => db > -52).sort((a, b) => a - b);
    const baselineDb =
      active.length >= 5
        ? active[Math.floor(active.length * 0.5)]!
        : -42;
    const recentPeakDb = recent.reduce((m, s) => (s.peakDb > m ? s.peakDb : m), -96);
    const deltaDb = Number((recentPeakDb - baselineDb).toFixed(1));
    const correlated = recentPeakDb >= -26 && deltaDb >= 7.5;
    return {
      correlated,
      peakDb: Number(recentPeakDb.toFixed(1)),
      baselineDb: Number(baselineDb.toFixed(1)),
      deltaDb,
      sampleCount: valid.length,
    };
  }

  private async processVolumeMeters(
    inputs: Array<Record<string, unknown>>,
    nowMs: number,
  ): Promise<void> {
    if (inputs.length === 0) return;
    let healthChanged = false;
    const nowIso = new Date(nowMs).toISOString();

    for (const rawInput of inputs) {
      const rawName = String(rawInput.inputName ?? '');
      const lowerName = rawName.toLowerCase();
      const matchedSpec = EXPECTED_AUDIO_SOURCES.find((spec) =>
        spec.keywords.some((kw) => lowerName.includes(kw)),
      );
      if (!matchedSpec) continue;

      const entry = this.trackHealth.get(matchedSpec.track);
      if (!entry) continue;

      if (rawName) {
        entry.sourceName = rawName;
      }
      const { linearPeak, peakDb } = extractPeakDbFromMeterEntry(rawInput);
      entry.peakDb = peakDb;

      if (entry.muted) {
        this.silentSinceMs.delete(matchedSpec.track);
        continue;
      }

      if (linearPeak > 0.0001 && peakDb > -80) {
        entry.lastActiveAt = nowIso;
        this.silentSinceMs.delete(matchedSpec.track);
        if (entry.status === 'error') {
          entry.status = 'ok';
          entry.warnings = [];
          healthChanged = true;
        }
      } else if (
        matchedSpec.isWasapiProcess &&
        matchedSpec.track === 2 &&
        (this.recordingActive || this.replayBufferActive)
      ) {
        // Dead-stream watchdog on primary WASAPI Game Audio track during active capture only
        const startedSilent = this.silentSinceMs.get(matchedSpec.track) ?? nowMs;
        if (!this.silentSinceMs.has(matchedSpec.track)) {
          this.silentSinceMs.set(matchedSpec.track, startedSilent);
        }
        const silentElapsedMs = nowMs - startedSilent;
        if (silentElapsedMs >= this.options.deadStreamTimeoutMs) {
          const timeoutSec = Math.max(1, Math.round(this.options.deadStreamTimeoutMs / 1000));
          const warnMsg = `No game sound for ${timeoutSec} seconds. ZeroFrame connects it again.`;
          if (entry.status !== 'error' || !entry.warnings.includes(warnMsg)) {
            entry.status = 'error';
            entry.warnings = [warnMsg];
            healthChanged = true;
          }
          await this.tryBounceWasapiInput(matchedSpec.track, entry.sourceName, nowMs);
        }
      }
    }

    // Derive Track 1 Mix peakDb from active isolated stems
    const mixEntry = this.trackHealth.get(1)!;
    const activePeaks = ([2, 3, 4] as const)
      .map((t) => this.trackHealth.get(t)!)
      .filter((t) => !t.muted && t.peakDb !== null)
      .map((t) => t.peakDb as number);
    if (activePeaks.length > 0) {
      mixEntry.peakDb = Math.max(...activePeaks);
      if (mixEntry.peakDb > -80) {
        mixEntry.lastActiveAt = nowIso;
      }
    }

    if (healthChanged) {
      this.emit({ type: 'audio_health_changed', health: this.buildAudioHealthSnapshot() });
    }
  }

  private async tryBounceWasapiInput(
    track: 2 | 3 | 4,
    inputName: string,
    nowMs: number,
  ): Promise<void> {
    if (!this.connected || !inputName) return;
    const lastBounce = this.lastWasapiBounceMs.get(track) ?? 0;
    if (nowMs - lastBounce < this.options.wasapiBounceCooldownMs) {
      return;
    }
    this.lastWasapiBounceMs.set(track, nowMs);
    try {
      const resp = await this.obs.call('GetInputSettings', { inputName });
      const inputSettings =
        resp && typeof resp.inputSettings === 'object' && resp.inputSettings !== null
          ? (resp.inputSettings as Record<string, unknown>)
          : {};
      await this.obs.call('SetInputSettings', {
        inputName,
        inputSettings: { ...inputSettings },
        overlay: true,
      });
      this.audioRepairLog.unshift({
        timestamp: new Date(nowMs).toISOString(),
        track,
        inputName,
        succeeded: true,
      });
      if (this.audioRepairLog.length > 30) this.audioRepairLog.pop();
    } catch {
      this.audioRepairLog.unshift({
        timestamp: new Date(nowMs).toISOString(),
        track,
        inputName,
        succeeded: false,
      });
      if (this.audioRepairLog.length > 30) this.audioRepairLog.pop();
      // Non-fatal if source does not support settings bounce
    }
  }

  private async finalizeSavedReplay(
    savedPath: string,
    finishedAtMs: number,
    pending?: PendingReplaySave,
  ): Promise<void> {
    const saveDurationMs = pending ? Math.max(1, finishedAtMs - pending.startedAtMs) : 0;
    this.lastSaveDurationMs = saveDurationMs || this.lastSaveDurationMs;

    let finalPath = savedPath;
    let trimmed = false;
    let targetDurationSec = this.options.replaySeconds;

    if (
      pending?.trimSec &&
      Number.isFinite(pending.trimSec) &&
      pending.trimSec > 0 &&
      pending.trimSec < this.options.replaySeconds &&
      finalPath
    ) {
      const trimRes = await this.mediaProbe.trimReplayStreamCopy(
        finalPath,
        pending.trimSec,
        this.options.replaySeconds,
      );
      finalPath = trimRes.filePath;
      trimmed = trimRes.trimmed;
      targetDurationSec = trimRes.durationSec;
    }

    let diskBytes = 0;
    try {
      if (finalPath && fs.existsSync(finalPath)) {
        diskBytes = fs.statSync(finalPath).size;
      }
    } catch {
      diskBytes = 0;
    }

    // Zero-FPS-tax: never spawn ffprobe mid-match; use stat size + configured replaySeconds estimate and
    // let the controller queue the clip for deferred idle probing (probed=false).
    const probedInfo = this.isGameActiveFn?.()
      ? {
          durationSec: targetDurationSec,
          sizeBytes: diskBytes,
          width: 1920,
          height: 1080,
          fps: 60,
          codec: 'hevc',
          audioTracks: undefined,
          probed: false,
        }
      : await this.mediaProbe.probeFile(finalPath, {
          durationSec: targetDurationSec,
          sizeBytes: diskBytes,
          width: 1920,
          height: 1080,
          fps: 60,
          codec: 'hevc',
        });

    const result: SavedReplayResult = {
      filePath: finalPath,
      saveDurationMs,
      durationSec: probedInfo.durationSec || targetDurationSec,
      sizeBytes: probedInfo.sizeBytes || diskBytes,
      width: probedInfo.width || 1920,
      height: probedInfo.height || 1080,
      fps: probedInfo.fps || 60,
      codec: probedInfo.codec || 'hevc',
      createdAt: new Date(finishedAtMs).toISOString(),
      audioTracks: probedInfo.audioTracks ?? DEFAULT_FOUR_TRACK_AUDIO,
      probed: probedInfo.probed,
      trimmed,
    };

    if (pending) {
      clearTimeout(pending.timer);
      pending.resolve(result);
    }

    this.emit({
      type: 'replay_saved',
      result,
      reason: pending?.reason ?? 'obs_external',
    });
  }

  private rememberEmittedSegment(filePath: string): void {
    this.emittedSegmentPaths.add(filePath);
    if (this.emittedSegmentPaths.size > 200) {
      const oldest = this.emittedSegmentPaths.values().next().value;
      if (oldest !== undefined) {
        this.emittedSegmentPaths.delete(oldest);
      }
    }
  }

  public getCurrentRecordingPath(): string | null {
    return this.recordingActive ? this.currentRecordingPath : null;
  }

  /** v9.0.1: whether ZeroFrame started the recording that is being written; null when nothing is recorded. */
  public isCurrentRecordingOurs(): boolean | null {
    return this.recordingActive ? this.currentFileOwned : null;
  }

  /** v9.0.1: OBS reports the end of a recording by its file. A new one may already be on its way or running. */
  private isEndOfPreviousFile(outputPath: string | null): boolean {
    if (this.closingPreviousFile) return true;
    return Boolean(
      outputPath &&
        this.currentRecordingPath &&
        !samePath(outputPath, this.currentRecordingPath) &&
        this.closedFilePath &&
        samePath(outputPath, this.closedFilePath),
    );
  }

  private closePreviousFile(outputPath: string | null): void {
    this.closingPreviousFile = false;
    const filePath = this.currentRecordingPath ?? outputPath;
    const startedMs = this.currentRecordingStartedAtMs;
    const wanted = this.recordingSegmentEligible;
    const owned = this.currentFileOwned;
    this.closedFilePath = filePath;
    this.currentRecordingPath = null;
    this.currentRecordingStartedAtMs = null;
    this.recordingSegmentEligible = false;
    if (!wanted || !filePath || this.emittedSegmentPaths.has(filePath)) return;
    this.rememberEmittedSegment(filePath);
    void this.emitSegmentFromPath(filePath, startedMs, undefined, owned);
  }

  /** The player was live or recording with an own scene, so the game never got its scene and profile. */
  private prepareGameAgain(): void {
    if (this.isGameActiveFn && !this.isGameActiveFn()) {
      this.userOnAir = false; // the game is closed: OBS stays the way the player has it
      return;
    }
    const run = this.switchGameProfile(this.policy.game, this.policy.activeCaptureMethod).catch(() => {});
    this.profileRepair = run;
    void run.then(() => {
      if (this.profileRepair === run) this.profileRepair = null;
    });
  }

  private async emitSegmentFromPath(
    filePath: string,
    startedAtMs?: number | null,
    recovered?: { finishedAtMs: number },
    owned = true,
  ): Promise<void> {
    const finishedAtMs = recovered?.finishedAtMs ?? Date.now();
    const createdAt = new Date(finishedAtMs).toISOString();
    const startedAt =
      startedAtMs && Number.isFinite(startedAtMs) && startedAtMs <= finishedAtMs
        ? new Date(startedAtMs).toISOString()
        : undefined;
    // Latched now: the probe below is async and the user may have switched game by the time it returns.
    const game = this.policy.game;
    let sizeBytes = 0;
    try {
      if (fs.existsSync(filePath)) {
        sizeBytes = fs.statSync(filePath).size;
      }
    } catch {
      sizeBytes = 0;
    }
    const elapsedSec =
      startedAtMs && Number.isFinite(startedAtMs) && finishedAtMs > startedAtMs
        ? Number(Math.max(1, (finishedAtMs - startedAtMs) / 1000).toFixed(1))
        : 0;
    // Defer ffprobe subprocess spawning while a game is actively running; post-game flush probes exact metadata
    if (this.isGameActiveFn?.()) {
      this.emit({
        type: 'segment_created',
        filePath,
        durationSec: elapsedSec,
        sizeBytes,
        game,
        createdAt,
        startedAt,
        ...(recovered ? { recovered: true } : {}),
        ...(owned ? {} : { owned: false }),
      });
      return;
    }
    const probed = await this.mediaProbe.probeFile(filePath, {
      durationSec: elapsedSec,
      sizeBytes,
    });
    this.emit({
      type: 'segment_created',
      filePath,
      durationSec: probed.durationSec || elapsedSec,
      sizeBytes: probed.sizeBytes || sizeBytes,
      game,
      createdAt,
      startedAt,
      ...(recovered ? { recovered: true } : {}),
      ...(owned ? {} : { owned: false }),
    });
  }

  private rejectAllPendingSaves(message: string): void {
    while (this.pendingReplaySaves.length > 0) {
      const item = this.pendingReplaySaves.shift()!;
      clearTimeout(item.timer);
      item.reject(new Error(message));
    }
  }

  private snapshotStatus(): CaptureStatus {
    return {
      backendType: 'obs',
      connected: this.connected,
      mode: this.mode,
      game: this.policy.game,
      captureMethod: this.policy.activeCaptureMethod,
      obsProfile: this.policy.obsProfile,
      replayBufferActive: this.replayBufferActive,
      replaySeconds: this.options.replaySeconds,
      recordingActive: this.recordingActive,
      streamingActive: this.streamingActive,
      streamTarget: this.streamTarget,
      lastSaveDurationMs: this.lastSaveDurationMs,
      activeSessionId: null,
      lastError: this.lastError,
      // The last answer of OBS may still be from a recording that ended since.
      obsStats:
        this.latestStats && !this.recordingActive
          ? { ...this.latestStats, renderLagPct: 0, encodeLagPct: 0, lagWarning: false }
          : this.latestStats,
    };
  }

  private startStatsPolling(): void {
    this.stopStatsPolling();
    if (this.options.statsPollIntervalMs <= 0) return;
    this.statsTimer = setInterval(() => {
      if (!this.connected) return;
      void this.pollObsStats();
    }, this.options.statsPollIntervalMs);
    this.statsTimer.unref?.();
  }

  private stopStatsPolling(): void {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  async pollObsStats(): Promise<ObsTelemetryStats | null> {
    if (!this.connected) return null;
    try {
      const raw = (await this.obs.call('GetStats')) as Record<string, unknown>;
      const renderSkippedFrames = Math.max(0, Number(raw.renderSkippedFrames ?? 0));
      const renderTotalFrames = Math.max(0, Number(raw.renderTotalFrames ?? 0));
      const outputSkippedFrames = Math.max(0, Number(raw.outputSkippedFrames ?? 0));
      const outputTotalFrames = Math.max(0, Number(raw.outputTotalFrames ?? 0));
      const averageFrameTimeMs = Number(
        Number(raw.averageFrameRenderTime ?? raw.averageFrameTime ?? 0).toFixed(3),
      );
      const activeFps = Number(Number(raw.activeFps ?? 0).toFixed(2));
      const memoryUsageMb = Number(Number(raw.memoryUsage ?? 0).toFixed(1));
      const cpuUsagePct = Number(Number(raw.cpuUsage ?? 0).toFixed(2));

      const base = this.lagBase;
      if (!this.recordingActive) {
        this.lagBase = null;
      } else if (
        !base ||
        base.stops !== this.recordStoppedEvents ||
        renderTotalFrames < base.rTotal ||
        outputTotalFrames < base.oTotal
      ) {
        this.lagBase = {
          stops: this.recordStoppedEvents,
          rSkip: renderSkippedFrames,
          rTotal: renderTotalFrames,
          oSkip: outputSkippedFrames,
          oTotal: outputTotalFrames,
        };
      }
      const since = this.lagBase;
      const renderSkippedNow = since ? renderSkippedFrames - since.rSkip : 0;
      const encodeSkippedNow = since ? outputSkippedFrames - since.oSkip : 0;
      const pct = (skipped: number, total: number) => (total > 0 ? Number(((skipped / total) * 100).toFixed(4)) : 0);
      const renderLagPct = since ? pct(renderSkippedNow, renderTotalFrames - since.rTotal) : 0;
      const encodeLagPct = since ? pct(encodeSkippedNow, outputTotalFrames - since.oTotal) : 0;

      // Pass/fail gate: < 0.1 % late frames. One or two at the start of a recording are no trend.
      const lagWarning =
        (renderLagPct >= 0.1 && renderSkippedNow >= LAG_MIN_FRAMES) ||
        (encodeLagPct >= 0.1 && encodeSkippedNow >= LAG_MIN_FRAMES);

      const stats: ObsTelemetryStats = {
        activeFps,
        averageFrameTimeMs,
        renderSkippedFrames,
        renderTotalFrames,
        outputSkippedFrames,
        outputTotalFrames,
        renderLagPct,
        encodeLagPct,
        memoryUsageMb,
        cpuUsagePct,
        lagWarning,
        updatedAt: new Date().toISOString(),
      };
      this.latestStats = stats;
      this.emit({ type: 'obs_stats_updated', stats });
      return stats;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return this.latestStats;
    }
  }

  async getObsStats(): Promise<ObsTelemetryStats | null> {
    if (!this.connected) return null;
    if (!this.latestStats) {
      return this.pollObsStats();
    }
    return this.latestStats;
  }

  public async captureSourceScreenshot(sourceName = 'OW2 Game Capture', small = false): Promise<Buffer | null> {
    if (!this.connected) return null;
    // v9.0.0: height only. OBS then keeps the source's own aspect ratio, so ultrawide (21:9, 32:9) and 4:3 /
    // 16:10 games are no longer squashed into 16:9, which made their menu text unreadable to the OCR.
    // 900 lines: at 450 the end screens of Overwatch 2 were unreadable (1 of 38 reads on real frames, 8 of 12 at 900).
    const imageHeight = small ? 360 : 900;
    const reqBase = {
      imageFormat: 'jpg',
      imageHeight,
      imageCompressionQuality: small ? 55 : 70,
    };
    // An empty picture still costs about 4 bytes per 16x16 block, so the limit grows with the size.
    const blankLimitBytes = 8500 * (imageHeight / 450) ** 2;
    // v8.7.0: once OW2 was switched to its WGC fallback, the frozen hook source is no longer readable.
    // While the player is live with an own scene, ZeroFrame's sources are not running: read the scene on air.
    const effectiveSource =
      this.userOnAir && this.currentProgramSceneCache
        ? this.currentProgramSceneCache
        : this.ow2WgcFallbackActive && sourceName === 'OW2 Game Capture'
          ? 'OW2 WGC Fallback'
          : sourceName;
    try {
      const shot = (await this.obs.call('GetSourceScreenshot', {
        sourceName: effectiveSource,
        ...reqBase,
      })) as { imageData?: string };
      if (!shot?.imageData) return null;
      const b64 = shot.imageData.replace(/^data:image\/\w+;base64,/, '');
      const buf = Buffer.from(b64, 'base64');
      // If a WGC game capture returns a tiny blank/splash frame, lazily re-bind (max once/15s).
      // v8.9.1: NEVER for overwatch2 — a dark loading screen is legitimately <8.5 KB, and auto-rebinding
      // flipped on the WGC fallback (DWM compositing, -20% FPS, MatchDetector blinded). OW2 recovery is
      // driven only by MatchDetector's frozen-frame detection (onCaptureFrozen) or explicit preferWgc.
      if (
        buf.length < blankLimitBytes &&
        (this.policy.game === 'the_finals' || this.policy.game === 'valorant')
      ) {
        const nowMs = Date.now();
        if (nowMs - this.lastWindowRebindAtMs >= 15_000) {
          this.lastWindowRebindAtMs = nowMs;
          void this.rebindActiveGameCapture(this.policy.game).catch(() => {});
        }
      }
      // Blank/invalid game capture buffer: return null so MatchDetector knows capture is not readable yet.
      if (buf.length < 2000) {
        return null;
      }
      return buf;
    } catch {
      // v8.7.0 (P2 #15): a missing/renamed/throwing game source must NEVER fall back to
      // GetCurrentProgramScene (that screenshots the desktop and makes MatchDetector OCR it).
      return null;
    }
  }

  /**
   * v8.7.0: re-binds the active game's capture so a frozen/blank source recovers.
   * - overwatch2: refreshes `OW2 Game Capture`; if called again while still frozen (or `preferWgc`),
   *   switches on the `OW2 WGC Fallback` window_capture item so OW2 never records a frozen splash.
   * - valorant / the_finals: re-binds the live WGC window handle.
   */
  public async rebindActiveGameCapture(
    game?: GameId,
    opts?: { preferWgc?: boolean },
  ): Promise<{ rebound: boolean; switchedToWgc: boolean; reason: string }> {
    if (!this.connected) {
      return { rebound: false, switchedToWgc: false, reason: 'OBS is not connected.' };
    }
    const target = game ?? this.policy.game;
    if (target === 'valorant' || target === 'the_finals') {
      const changed =
        target === 'valorant'
          ? await this.autoBindLiveObsWindow(
              ['Valorant WGC Capture', 'Audio - Valorant Game'],
              /VALORANT-Win64-Shipping\.exe/i,
            )
          : await this.autoBindLiveObsWindow(
              ['THE FINALS WGC Capture', 'Audio - THE FINALS Game'],
              /Discovery(?:-[a-z0-9]+)?\.exe|THE\s*FINALS/i,
            );
      return {
        rebound: changed,
        switchedToWgc: false,
        reason: changed
          ? `Re-bound live ${target} WGC window handle.`
          : `No different live ${target} window found; WGC binding unchanged.`,
      };
    }
    if (target !== 'overwatch2') {
      return { rebound: false, switchedToWgc: false, reason: `No capture rebind defined for ${target}.` };
    }

    const OW2_WINDOW = 'Overwatch:TankWindowClass:Overwatch.exe';
    const sceneName = 'ZeroFrame OW2';
    const nowMs = Date.now();
    // v8.9.1: once the WGC fallback is live, never re-spam SetInputSettings for it within 60s.
    if (this.ow2WgcFallbackActive && nowMs - this.lastOw2WgcUpdateAtMs < 60_000) {
      return {
        rebound: false,
        switchedToWgc: false,
        reason: 'OW2 WGC Fallback already active (cooldown).',
      };
    }
    // v8.9.3: WGC is ONLY ever entered on an explicit `preferWgc: true` — never by auto-escalation.
    if (!opts?.preferWgc && this.ow2WgcFallbackActive) {
      // OW2 Game Capture is intentionally disabled while the WGC fallback is live; toggling it back
      // on would run game_capture AND window_capture at once, so a plain re-hook is a no-op here.
      return {
        rebound: false,
        switchedToWgc: false,
        reason: 'OW2 WGC Fallback is active; OW2 Game Capture re-hook skipped.',
      };
    }
    if (opts?.preferWgc) {
      try {
        await this.obs.call('SetInputSettings', {
          inputName: 'OW2 WGC Fallback',
          inputSettings: { window: OW2_WINDOW, method: 2, priority: 2, cursor: false, client_area: true },
          overlay: true,
        });
        const itemId = await this.ensureSceneInput(
          sceneName,
          'OW2 WGC Fallback',
          'window_capture',
          { window: OW2_WINDOW, method: 2, priority: 2, cursor: false, client_area: true },
          true,
        );
        // Put the live WGC item on top of the (possibly frozen) hook source.
        try {
          const list = (await this.obs.call('GetSceneItemList', { sceneName })) as {
            sceneItems?: unknown[];
          };
          const count = Array.isArray(list?.sceneItems) ? list.sceneItems.length : 0;
          if (count > 0) {
            await this.obs.call('SetSceneItemIndex', {
              sceneName,
              sceneItemId: itemId,
              sceneItemIndex: count - 1,
            });
          }
        } catch {
          // z-order is best-effort
        }
        // v8.9.1: strictly mutually exclusive — OBS must never run game_capture AND window_capture (WGC).
        await this.setSceneItemEnabledByName(sceneName, 'OW2 Game Capture', false);
        await this.autoBindLiveObsWindow(['OW2 WGC Fallback'], /Overwatch\.exe|^Overwatch/i);
        this.ow2WgcFallbackActive = true;
        this.lastOw2WgcUpdateAtMs = nowMs;
        this.lastError = null;
        return {
          rebound: true,
          switchedToWgc: true,
          reason: 'Switched OW2 to the WGC fallback (preferWgc).',
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        return { rebound: false, switchedToWgc: false, reason: `OW2 WGC fallback failed: ${msg}` };
      }
    }
    // The game has to draw a picture while the source is hidden, or it misses the stop signal of OBS. OBS then
    // finds its own signal at every retry and stops again, until the game is restarted. Hence the 2 s.
    // v8.9.3: normal re-hook = toggle OW2 Game Capture visibility (false -> wait -> true) so OBS tears down
    // and re-injects the D3D11 hook. A SetInputSettings overlay with unchanged settings is a no-op.
    if (this.ow2RehookInFlight) {
      return {
        rebound: false,
        switchedToWgc: false,
        reason: 'OW2 Game Capture re-hook already in flight.',
      };
    }
    this.ow2RehookInFlight = true;
    try {
      // Direct lookup (NOT setSceneItemEnabledByName, which swallows errors).
      let sceneItemId: number;
      try {
        const r = (await this.obs.call('GetSceneItemId', {
          sceneName,
          sourceName: 'OW2 Game Capture',
        })) as { sceneItemId?: number };
        if (typeof r?.sceneItemId !== 'number') {
          throw new Error('OW2 Game Capture scene item not found.');
        }
        sceneItemId = r.sceneItemId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        return { rebound: false, switchedToWgc: false, reason: `OW2 Game Capture re-hook failed: ${msg}` };
      }

      let toggleError: string | null = null;
      try {
        await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: false });
        await new Promise<void>((resolve) => setTimeout(resolve, this.options.ow2RehookDelayMs));
      } catch (err) {
        toggleError = err instanceof Error ? err.message : String(err);
      } finally {
        // ALWAYS leave OW2 Game Capture visible — unless the profile moved on or OBS dropped.
        if (this.connected && this.policy.game === 'overwatch2') {
          try {
            await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: true });
          } catch (err) {
            toggleError ??= err instanceof Error ? err.message : String(err);
          }
        }
      }
      if (toggleError !== null) {
        this.lastError = toggleError;
        return { rebound: false, switchedToWgc: false, reason: `OW2 Game Capture re-hook failed: ${toggleError}` };
      }
      this.lastOw2GameCaptureRefreshAtMs = nowMs;
      return {
        rebound: true,
        switchedToWgc: false,
        reason: 'Toggled OW2 Game Capture visibility to re-hook D3D11.',
      };
    } finally {
      this.ow2RehookInFlight = false;
    }
  }

  /** v8.7.0: pure in-memory read (0 OBS calls) of whether the webcam is really live in the recording/stream. */
  public getWebcamSceneState(): { connected: boolean; sceneEnabled: boolean; actuallyActive: boolean } {
    return {
      connected: this.connected,
      sceneEnabled: this.webcamSceneEnabled,
      actuallyActive:
        this.connected && this.webcamSceneEnabled && (this.recordingActive || this.streamingActive),
    };
  }

  private async refreshWebcamSceneEnabled(): Promise<void> {
    if (!this.connected) {
      this.webcamSceneEnabled = false;
      return;
    }
    const seq = ++this.webcamStateSeq;
    let enabled = false;
    try {
      // GetSceneList (not GetCurrentProgramScene): the capture-screenshot contract forbids any
      // GetCurrentProgramScene traffic on the detection path, and connect-time sync shares this code.
      const list = (await this.obs.call('GetSceneList')) as { currentProgramSceneName?: string };
      const sceneName = String(list?.currentProgramSceneName || this.policy.obsScene || '');
      if (!sceneName) throw new Error('No current OBS scene.');
      this.currentProgramSceneCache = sceneName;
      const itemId = await this.findSceneItemId(sceneName, WEBCAM_SOURCE_NAME);
      if (itemId !== null) {
        this.webcamItemIdByScene.set(sceneName, itemId);
        const res = (await this.obs.call('GetSceneItemEnabled', { sceneName, sceneItemId: itemId })) as {
          sceneItemEnabled?: boolean;
        };
        enabled = Boolean(res?.sceneItemEnabled);
      }
    } catch {
      enabled = false;
    }
    // A newer direct update (event / apply / disable) wins over this slower refresh.
    if (seq === this.webcamStateSeq) this.webcamSceneEnabled = enabled;
  }

  private wakeRecordStoppedWaiters(): void {
    const waiters = this.recordStoppedWaiters;
    this.recordStoppedWaiters = [];
    for (const w of waiters) w();
  }

  private enqueueRecordTransition<T>(fn: () => Promise<T>): Promise<T> {
    const queued = this.recordTransitionChain.then(fn, fn);
    this.recordTransitionChain = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  /**
   * v8.7.0: waits for an in-flight OBS record stop to finish (STOPPED event, or GetRecordStatus polling).
   * Returns true when OBS is no longer recording, false if it is still active after `timeoutMs`.
   */
  public async waitForRecordingStopped(timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let active: boolean | null = null;
      try {
        const st = (await this.obs.call('GetRecordStatus')) as { outputActive?: boolean };
        if (typeof st?.outputActive === 'boolean') active = st.outputActive;
      } catch {
        active = null;
      }
      if (active === false) {
        this.recordingActive = false;
        this.recordStopping = false;
        return true;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.recordStopping = false;
        return false;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(200, remaining));
        function done() {
          clearTimeout(timer);
          resolve();
        }
        this.recordStoppedWaiters.push(done);
      });
    }
  }

  /** Starts OBS recording (caller must hold the record-transition queue). Returns true if StartRecord ran. */
  private async startRecordCore(): Promise<boolean> {
    if (this.recordStopping) {
      const stopped = await this.waitForRecordingStopped(5000);
      if (!stopped) {
        this.lastError = 'OBS was still stopping the previous recording after 5s.';
      }
    }
    try {
      const recState = await this.obs.call('GetRecordStatus');
      if (typeof recState?.outputActive === 'boolean') {
        this.recordingActive = recState.outputActive;
      }
    } catch {
      // keep cached state if query fails
    }
    if (this.recordingActive) return false;
    // OBS says "not recording" a moment before it reports the finished file. Starting in between would mix the two up.
    const closedBy = Date.now() + Math.min(3000, this.options.recordStopTimeoutMs);
    while (this.connected && this.currentRecordingStartedAtMs !== null && Date.now() < closedBy) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (this.profileRepair) await this.profileRepair; // never start in the middle of a scene or profile switch
    if (this.recordingActive) return false; // the player pressed record in that moment
    await this.borrowPlayerFolder();
    this.closingPreviousFile = this.currentRecordingStartedAtMs !== null;
    this.ownStartAnnounced = false;
    this.lateStartOwnedUntilMs = 0;
    this.startingRecordByZeroFrame = true;
    const stoppedEventsBefore = this.recordStoppedEvents;
    try {
      await this.obs.call('StartRecord');
    } catch (err) {
      this.closingPreviousFile = false;
      if (isOutputRunningError(err)) {
        // An earlier start of ours got going at the same moment: its STARTED came while we were asking.
        if (this.recordingActive && this.currentFileOwned) this.startedRecordingByZeroFrame = true;
        this.recordingActive = true;
        return false;
      }
      // Hanging OBS: it may still carry this out later, and then it is ours.
      if (/did not answer|timed? ?out/i.test(err instanceof Error ? err.message : '')) {
        this.lateStartOwnedUntilMs = Date.now() + 30_000;
      }
      void this.returnPlayerFolder();
      throw err;
    } finally {
      this.startingRecordByZeroFrame = false;
    }
    this.recordingActive = true;
    this.startedRecordingByZeroFrame = true;
    this.lastError = null;
    // Confirm OBS really reports outputActive === true. Encoder start-up takes several seconds on slow PCs.
    const confirmDeadline = Date.now() + this.options.recordStartConfirmMs;
    for (;;) {
      let active: boolean | null = null;
      try {
        const st = (await this.obs.call('GetRecordStatus')) as { outputActive?: boolean };
        if (typeof st?.outputActive === 'boolean') active = st.outputActive;
      } catch {
        active = null;
      }
      // OBS already reported that this start was given up (encoder or folder error): try again now, not in 5 s.
      // Whatever it records after that was started by someone else.
      const gaveUp = this.recordStoppedEvents > stoppedEventsBefore;
      if (active !== false && !gaveUp) break;
      if (gaveUp || Date.now() >= confirmDeadline) {
        this.recordingActive = active === true;
        this.startedRecordingByZeroFrame = false;
        // OBS never answered this start: if it still gets going a moment later, that recording is ours.
        if (!gaveUp) this.lateStartOwnedUntilMs = Date.now() + 30_000;
        throw new Error(
          gaveUp ? 'OBS could not start the recording. ZeroFrame keeps trying.' : 'OBS is not starting the recording. ZeroFrame keeps trying.',
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }

  private async readRecordActive(): Promise<boolean | null> {
    try {
      const st = (await this.obs.call('GetRecordStatus')) as { outputActive?: boolean };
      return typeof st?.outputActive === 'boolean' ? st.outputActive : null;
    } catch {
      return null;
    }
  }

  /**
   * v9.0.0: the ONE way ZeroFrame stops a recording (caller must hold the record-transition queue).
   * Sends StopRecord, waits for OBS to confirm STOPPED, retries when it did not, and only then gives up
   * ownership. A recording that refuses to stop stays owned so the supervisor keeps trying.
   */
  private async stopRecordCore(): Promise<{ stopped: boolean; error: string | null }> {
    let lastErr: string | null = null;
    const stoppedEventsBefore = this.recordStoppedEvents;
    for (let attempt = 1; attempt <= this.options.recordStopAttempts; attempt++) {
      if (!this.connected) return { stopped: false, error: 'OBS WebSocket is not connected.' };
      // Ours was reported as ended: whatever OBS records now was started by someone else.
      if (this.recordStoppedEvents > stoppedEventsBefore) return { stopped: true, error: null };
      let accepted = false;
      this.expectedRecordStop = true;
      try {
        await this.obs.call('StopRecord');
        accepted = true;
        this.recordStopping = true;
      } catch (err) {
        if (isOutputNotRunningError(err)) {
          this.recordingActive = false;
          this.recordStopping = false;
          this.startedRecordingByZeroFrame = false;
          return { stopped: true, error: null };
        }
        lastErr = err instanceof Error && err.message ? err.message : String(err);
      }
      const deadline = Date.now() + (accepted ? this.options.recordStopTimeoutMs : 0);
      let unknownReads = 0;
      for (;;) {
        const active = await this.readRecordActive();
        if (this.recordStoppedEvents > stoppedEventsBefore) {
          this.recordStopping = false;
          this.lastError = null;
          return { stopped: true, error: null };
        }
        // OBS says it stopped, or accepted the stop and cannot be asked (two failed reads in a row).
        if (active === false || (active === null && accepted && ++unknownReads >= 2)) {
          this.recordingActive = false;
          this.recordStopping = false;
          this.startedRecordingByZeroFrame = false;
          this.lastError = null;
          return { stopped: true, error: null };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, Math.min(200, remaining));
          function done() {
            clearTimeout(timer);
            resolve();
          }
          this.recordStoppedWaiters.push(done);
        });
      }
      this.recordStopping = false;
      if (attempt < this.options.recordStopAttempts) {
        await new Promise((r) => setTimeout(r, this.options.recordStopRetryDelayMs));
      }
    }
    // Still recording: keep ownership, and treat a STOPPED that arrives late as the one we asked for.
    this.recordingActive = true;
    return { stopped: false, error: lastErr ?? 'OBS did not confirm that the recording stopped.' };
  }

  /** v9.0.0: verified stop of the recording ZeroFrame started. True when nothing of ours is recording any more. */
  public async stopOwnedRecording(): Promise<boolean> {
    if (!this.connected) return !this.startedRecordingByZeroFrame;
    return this.enqueueRecordTransition(async () => {
      if (!this.startedRecordingByZeroFrame) return true;
      if (!this.recordingActive && (await this.readRecordActive()) !== true) {
        this.startedRecordingByZeroFrame = false;
        return true;
      }
      const res = await this.stopRecordCore();
      if (!res.stopped) {
        this.lastError = 'OBS StopRecord failed — still recording';
        this.emit({ type: 'capture_error', action: 'StopRecord', message: res.error ?? this.lastError });
      }
      return res.stopped;
    });
  }

  /** v9.0.0: live record state straight from OBS; null when OBS is offline or did not answer. */
  public async getRecordHealth(): Promise<RecordHealth | null> {
    if (!this.connected) return null;
    try {
      const st = (await this.obs.call('GetRecordStatus')) as {
        outputActive?: boolean;
        outputPaused?: boolean;
        outputBytes?: number;
      };
      if (typeof st?.outputActive !== 'boolean') return null;
      // Never overwrite the flag in the middle of a start/stop: those own it.
      if (!this.recordStopping && !this.startingRecordByZeroFrame) this.recordingActive = st.outputActive;
      return {
        active: st.outputActive,
        paused: Boolean(st.outputPaused),
        bytes: typeof st.outputBytes === 'number' && Number.isFinite(st.outputBytes) ? st.outputBytes : null,
        owned: this.startedRecordingByZeroFrame,
      };
    } catch {
      return null;
    }
  }

  /**
   * v9.0.0: after a controller restart, take back the recording the previous process was following. With
   * `owned: false` it is the player's own: its file is still used for the match, but it is never stopped by us.
   */
  public claimRecordingOwnership(info?: { path?: string | null; startedAtMs?: number | null; owned?: boolean }): void {
    if (!this.recordingActive) return;
    if (info?.path && !this.currentRecordingPath) this.currentRecordingPath = info.path;
    if (info?.path && !samePath(info.path, this.currentRecordingPath)) return; // another recording by now
    this.recordingSegmentEligible = true;
    this.startedRecordingByZeroFrame = info?.owned !== false;
    this.currentFileOwned = info?.owned !== false;
    if (info?.startedAtMs && samePath(info.path, this.currentRecordingPath)) {
      this.currentRecordingStartedAtMs = info.startedAtMs;
    } else if (this.currentRecordingStartedAtMs === null) {
      this.currentRecordingStartedAtMs = info?.startedAtMs ?? Date.now();
    }
  }

  /** v9.0.0: remember the capture mode without starting or stopping any OBS output. */
  public setModePreference(mode: CaptureMode): void {
    this.mode = mode;
  }

  public async enterIdleStandby(): Promise<void> {
    if (!this.connected) return;
    // Manual Universal Capture owns the recording: automatic idle standby must never stop it.
    if (isManualCaptureOwner(this.captureOwner)) return;
    // Only stop OBS outputs that ZeroFrame itself started — NEVER kill a user's manual OBS recording or replay buffer!
    await this.stopOwnedRecording();
    if (this.replayBufferActive && this.startedReplayByZeroFrame) {
      try {
        await this.obs.call('StopReplayBuffer');
      } catch {
        // ignore
      }
      this.replayBufferActive = false;
      this.startedReplayByZeroFrame = false;
    }
    if (!this.recordingActive && !this.streamingActive) {
      await this.disableWebcamAcrossAllScenes();
    }
  }

  public async getVideoSettings(): Promise<{
    baseWidth: number;
    baseHeight: number;
    outputWidth: number;
    outputHeight: number;
    fps: number;
  }> {
    if (!this.connected) {
      throw new Error('OBS WebSocket is not connected.');
    }
    const v = (await this.obs.call('GetVideoSettings')) as {
      baseWidth?: number;
      baseHeight?: number;
      outputWidth?: number;
      outputHeight?: number;
      fpsNumerator?: number;
      fpsDenominator?: number;
    };
    const num = Number(v.fpsNumerator ?? 60);
    const den = Math.max(1, Number(v.fpsDenominator ?? 1));
    return {
      baseWidth: Number(v.baseWidth ?? 1920),
      baseHeight: Number(v.baseHeight ?? 1080),
      outputWidth: Number(v.outputWidth ?? 1920),
      outputHeight: Number(v.outputHeight ?? 1080),
      fps: Math.round(num / den),
    };
  }

  /** What the player asked for while OBS was recording. Null when everything is applied. */
  public getPendingVideoSettings(): VideoSettingsRequest | null {
    return this.pendingVideoSettings;
  }

  private schedulePendingVideoSettings(): void {
    // OBS needs a moment to let go of the finished output.
    if (this.pendingVideoSettings) setTimeout(() => void this.applyPendingVideoSettings(), 700).unref?.();
  }

  private async applyPendingVideoSettings(): Promise<void> {
    const wanted = this.pendingVideoSettings;
    if (!wanted || !this.connected || this.recordingActive || this.recordStopping || this.startingRecordByZeroFrame) return;
    if (this.streamingActive) return;
    this.pendingVideoSettings = null;
    try {
      await this.setVideoSettings(wanted);
    } catch {
      this.pendingVideoSettings ??= wanted; // tried again after the next recording
    }
  }

  public async setVideoSettings(opts: VideoSettingsRequest): Promise<{
    baseWidth: number;
    baseHeight: number;
    outputWidth: number;
    outputHeight: number;
    fps: number;
    qualityPreset?: string;
    /** True when OBS is busy and the change follows once the recording or stream is over. */
    deferred?: boolean;
  }> {
    if (!this.connected) {
      throw new Error('OBS is not connected. Start OBS first, then change this.');
    }
    // Never cut a running recording for this.
    if (this.recordingActive || this.recordStopping || this.startingRecordByZeroFrame || this.streamingActive) {
      this.pendingVideoSettings = { ...opts, qualityPreset: opts.qualityPreset ?? this.pendingVideoSettings?.qualityPreset };
      const now = await this.getVideoSettings();
      return {
        ...now,
        outputWidth: opts.outputWidth,
        outputHeight: opts.outputHeight,
        fps: opts.fps,
        qualityPreset: opts.qualityPreset,
        deferred: true,
      };
    }
    this.pendingVideoSettings = null;
    const ultraPlan =
      opts.qualityPreset === 'ultra_light_0fps'
        ? buildUltraLight0FpsEncoderPlan({ nvencAvailable: opts.nvencAvailable })
        : null;
    if (ultraPlan) {
      opts = { ...opts, fps: ultraPlan.fps };
    }
    const wasReplay = this.replayBufferActive;

    // OBS rejects SetVideoSettings while any output is active
    if (wasReplay) {
      try {
        await this.obs.call('StopReplayBuffer');
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 450));
    }

    const cur = await this.getVideoSettings();
    const nextBaseWidth = Math.max(cur.baseWidth || 1920, opts.outputWidth);
    const nextBaseHeight = Math.max(cur.baseHeight || 1080, opts.outputHeight);
    await this.obs.call('SetVideoSettings', {
      baseWidth: nextBaseWidth,
      baseHeight: nextBaseHeight,
      outputWidth: opts.outputWidth,
      outputHeight: opts.outputHeight,
      fpsNumerator: opts.fps,
      fpsDenominator: 1,
    });

    // Persist resolution/FPS into basic.ini and update bitrate cleanly without clobbering AMD/Intel encoder settings
    try {
      const profDir = path.join(obsConfigDir(), 'basic',
        'profiles',
        'ZeroFrame-Competitive',
      );
      const iniPath = path.join(profDir, 'basic.ini');
      if (fs.existsSync(iniPath)) {
        let content = fs.readFileSync(iniPath, 'utf8');
        content = content.replace(/^BaseCX=.*$/m, `BaseCX=${nextBaseWidth}`);
        content = content.replace(/^BaseCY=.*$/m, `BaseCY=${nextBaseHeight}`);
        content = content.replace(/^OutputCX=.*$/m, `OutputCX=${opts.outputWidth}`);
        content = content.replace(/^OutputCY=.*$/m, `OutputCY=${opts.outputHeight}`);
        content = content.replace(/^FPSCommon=.*$/m, `FPSCommon=${opts.fps}`);
        fs.writeFileSync(iniPath, content, 'utf8');
      }

      if (ultraPlan) {
        const ini = fs.existsSync(iniPath) ? fs.readFileSync(iniPath, 'utf8') : null;
        const encPath = path.join(profDir, 'recordEncoder.json');
        let current: Record<string, unknown> = {};
        try {
          current = JSON.parse(fs.readFileSync(encPath, 'utf8')) as Record<string, unknown>;
        } catch {
          // no settings yet
        }
        const otherCard = ini === null ? null : ultraLightForOtherCards(ini, current);
        if (ini !== null) {
          fs.writeFileSync(
            iniPath,
            otherCard
              ? ini.replace(/^FPSCommon=.*$/m, `FPSCommon=${ultraPlan.fps}`)
              : applyUltraLightToBasicIni(ini, ultraPlan),
            'utf8',
          );
        }
        if (fs.existsSync(profDir)) {
          fs.writeFileSync(encPath, JSON.stringify(otherCard ?? ultraPlan.settings, null, 2), 'utf8');
        }
        // Disable OBS Preview (takes effect on next OBS load)
        const obsDir = obsConfigDir();
        for (const name of ['user.ini', 'global.ini']) {
          const p = path.join(obsDir, name);
          if (fs.existsSync(p)) {
            fs.writeFileSync(p, applyPreviewDisabledToIni(fs.readFileSync(p, 'utf8')), 'utf8');
          }
        }
      } else if (opts.qualityPreset) {
        // Scale bitrate with resolution & FPS so QHD/4K at 60–120 FPS are not starved at 1080p60 rates.
        const chosen = recommendBitrateKbps(opts.outputWidth, opts.outputHeight, opts.fps, opts.qualityPreset);
        const encPath = path.join(profDir, 'recordEncoder.json');
        let encPayload: Record<string, unknown> = {
          rate_control: 'VBR',
          bitrate: chosen.bitrate,
          max_bitrate: chosen.max_bitrate,
          keyint_sec: 1,
          preset2: 'p1',
          preset: 'p1',
          tune: 'hq',
          multipass: 'disabled',
          profile: 'main',
          lookahead: false,
          psycho_aq: false,
          adaptive_quantization: false,
          bf: 0,
          repeat_headers: false,
        };
        if (fs.existsSync(encPath)) {
          try {
            const existing = JSON.parse(fs.readFileSync(encPath, 'utf8')) as Record<string, unknown>;
            // True Zero-Frame: always force fixed-function-only NVENC (no CUDA lookahead / psycho-visual AQ),
            // even when merging into a user-edited recordEncoder.json.
            encPayload = {
              ...existing,
              bitrate: chosen.bitrate,
              max_bitrate: chosen.max_bitrate,
              lookahead: false,
              psycho_aq: false,
            };
          } catch {
            // fallback to default payload
          }
        }
        if (fs.existsSync(profDir)) {
          fs.writeFileSync(encPath, JSON.stringify(encPayload, null, 2), 'utf8');
        }
      }
    } catch {
      // non-fatal
    }

    // Auto-scale & unlock game capture items so changing canvas/output resolution never zooms or crops QHD/4K games
    await this.autoFitGameCaptureItems().catch(() => {});

    if (wasReplay) {
      try {
        await this.obs.call('StartReplayBuffer');
        this.replayBufferActive = true;
      } catch {
        // ignore
      }
    }

    const updated = await this.getVideoSettings();
    return { ...updated, qualityPreset: opts.qualityPreset };
  }

  public updateConnectionSettings(wsUrl?: string, wsPassword?: string): void {
    if (wsUrl !== undefined && wsUrl.trim()) {
      this.options.wsUrl = wsUrl.trim();
    }
    if (wsPassword !== undefined) {
      this.options.wsPassword = wsPassword;
    }
  }

  private resolveLocalObsCredentials(): { url: string; password?: string; otherPassword?: string } {
    let url = this.options.wsUrl;
    let password = this.options.wsPassword || undefined;
    let otherPassword: string | undefined;

    // Auto-discover local OBS WebSocket port & password from %APPDATA% when connecting to localhost without an explicit password
    try {
      const appData = process.env.APPDATA;
      if (appData && /^wss?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(url)) {
        const cfgPath = path.join(obsConfigDir(), 'plugin_config', 'obs-websocket', 'config.json');
        if (fs.existsSync(cfgPath)) {
          const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
            server_port?: number;
            auth_required?: boolean;
            server_password?: string;
          };
          if (parsed.auth_required && typeof parsed.server_password === 'string' && parsed.server_password.length > 0) {
            if (!password) password = parsed.server_password;
            else if (password !== parsed.server_password) otherPassword = parsed.server_password;
          }
          if (
            url === 'ws://127.0.0.1:4455' &&
            typeof parsed.server_port === 'number' &&
            parsed.server_port >= 1 &&
            parsed.server_port <= 65535
          ) {
            url = `ws://127.0.0.1:${parsed.server_port}`;
          }
        }
      }
    } catch {
      // Ignore unreadable OBS plugin config
    }

    return { url, password, otherPassword };
  }

  /** Saved preference applied on every (re)connect. */
  private preferredRecordingFormat: RecordingFormat = 'mkv';

  public setPreferredRecordingFormat(format: RecordingFormat): void {
    this.preferredRecordingFormat = format === 'mp4' ? 'mp4' : 'mkv';
  }

  private async writeObsRecordingFormat(format: RecordingFormat): Promise<string | null> {
    // Only mutate ZeroFrame-owned profiles so we never overwrite a user's personal OBS profile.
    try {
      const profileResp = (await this.obs.call('GetProfileList')) as {
        currentProfileName?: string;
      };
      const currentProfileName = String(profileResp?.currentProfileName ?? '');
      if (!currentProfileName.startsWith('ZeroFrame-')) {
        return null;
      }
    } catch {
      return null;
    }
    const candidates = format === 'mp4' ? ['fragmented_mp4', 'mp4'] : ['mkv'];
    const legacy = format === 'mp4' ? 'mp4' : 'mkv';
    for (const value of candidates) {
      let wroteAny = false;
      for (const category of ['SimpleOutput', 'AdvOut']) {
        try {
          await this.obs.call('SetProfileParameter', {
            parameterCategory: category,
            parameterName: 'RecFormat2',
            parameterValue: value,
          });
          wroteAny = true;
          await this.obs.call('SetProfileParameter', {
            parameterCategory: category,
            parameterName: 'RecFormat',
            parameterValue: legacy,
          });
        } catch {
          // Category/param may be unsupported by this OBS build; judged by wroteAny below.
        }
      }
      if (wroteAny) return value;
    }
    return null;
  }

  async setRecordingFormat(format: RecordingFormat): Promise<RecordingFormatResult> {
    const fmt: RecordingFormat = format === 'mp4' ? 'mp4' : 'mkv';
    this.preferredRecordingFormat = fmt;
    if (!this.connected) {
      return {
        ok: true,
        format: fmt,
        appliedToObs: false,
        note: 'OBS is offline — preference saved and will be applied on next connect.',
      };
    }
    if (this.recordingActive) {
      return {
        ok: true,
        format: fmt,
        appliedToObs: false,
        note: 'OBS is recording — preference saved and will apply after the current recording stops.',
      };
    }
    const obsValue = await this.writeObsRecordingFormat(fmt);
    if (!obsValue) {
      return {
        ok: true,
        format: fmt,
        appliedToObs: false,
        note: 'OBS rejected the recording format change — preference saved and will retry on next connect.',
      };
    }
    return { ok: true, format: fmt, appliedToObs: true, obsValue };
  }

  /** WebSocket handshake with a deadline: a foreign app on the port that never answers must not hang reconnects. */
  private async connectSocket(url: string, password: string | undefined): Promise<void> {
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`No answer from OBS WebSocket at ${url} after ${this.options.connectTimeoutMs} ms.`)),
        this.options.connectTimeoutMs,
      );
    });
    const attempt = this.obs.connect(url, password, {
      rpcVersion: 1,
      eventSubscriptions: EventSubscription.All | EventSubscription.InputVolumeMeters,
    });
    try {
      await Promise.race([attempt, timeout]);
    } catch (err) {
      attempt.catch(() => {});
      void Promise.resolve(this.obs.disconnect()).catch(() => {});
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async waitUntilObsReady(): Promise<void> {
    const deadline = Date.now() + this.options.readyTimeoutMs;
    for (;;) {
      try {
        await this.obs.call('GetRecordStatus');
        return;
      } catch (err) {
        if (!isObsNotReadyError(err)) return;
        this.lastError = 'OBS is still loading.';
        if (Date.now() >= deadline) {
          throw new Error('OBS is open but not finished loading. Check whether it is waiting on a message box.');
        }
      }
      await new Promise((r) => setTimeout(r, this.options.readyPollMs));
      if (!this.socketOpen) throw new Error('OBS closed the connection while it was starting up.');
    }
  }

  /**
   * v9.0.0: after a dropped connection, either takes the still-running recording back or imports what a crashed
   * OBS left on disk, including 5-minute split files that were finished while ZeroFrame was blind.
   */
  private async reconcileLostRecording(): Promise<void> {
    const lost = this.lostRecording;
    if (!lost) return;
    this.lostRecording = null;
    let sameRecording = this.recordingActive;
    if (sameRecording) {
      try {
        const st = (await this.obs.call('GetRecordStatus')) as { outputDuration?: number };
        const durationMs = Number(st?.outputDuration);
        // A recording that began after we lost the connection is a new one (e.g. the user's own).
        if (Number.isFinite(durationMs) && durationMs > 0) {
          sameRecording = Date.now() - durationMs < lost.lostAtMs;
        }
      } catch {
        // assume it is still ours
      }
    }
    if (sameRecording) {
      this.startedRecordingByZeroFrame = lost.owned;
      this.currentFileOwned = lost.owned;
      this.recordingSegmentEligible = lost.eligible;
    }
    if (!lost.eligible) return;
    const files = listRecordingFiles(path.dirname(lost.path), lost.startedAtMs - 2000);
    if (!files.some((f) => samePath(f.path, lost.path))) {
      try {
        const st = fs.statSync(lost.path);
        files.unshift({
          path: lost.path,
          startedAtMs: lost.startedAtMs,
          finishedAtMs: st.mtimeMs,
          sizeBytes: st.size,
        });
      } catch {
        // already moved or deleted
      }
    }
    for (const file of files) {
      if (this.recordingActive && samePath(file.path, this.currentRecordingPath)) continue;
      const known = samePath(file.path, lost.path) ? lost.path : file.path;
      if (this.emittedSegmentPaths.has(known) || file.sizeBytes <= 0) continue;
      this.rememberEmittedSegment(known);
      void this.emitSegmentFromPath(
        known,
        samePath(known, lost.path) ? lost.startedAtMs : file.startedAtMs,
        { finishedAtMs: file.finishedAtMs },
        lost.owned,
      );
    }
  }

  async connect(): Promise<void> {
    try {
      const creds = this.resolveLocalObsCredentials();
      try {
        await this.connectSocket(creds.url, creds.password);
      } catch (err) {
        // The saved password is out of date. OBS on this PC keeps the current one in its own settings.
        if (!creds.otherPassword || !/authenticat/i.test(err instanceof Error ? err.message : String(err))) throw err;
        await this.connectSocket(creds.url, creds.otherPassword);
        this.options.wsPassword = creds.otherPassword;
      }
      this.socketOpen = true;
      // v9.0.0: OBS opens its WebSocket before it finished loading and refuses every request until then.
      // Reporting "connected" at that point meant a match starting right after launch was never recorded.
      await this.waitUntilObsReady();
      if (!this.socketOpen) throw new Error('OBS closed the connection while it was starting up.');
      this.gameProfileOutdated = true;
      this.connected = true;
      this.lastError = null;

      await this.syncStateFromObs(true);
      if (!this.connected) throw new Error('OBS closed the connection while it was starting up.');
      await this.reconcileLostRecording();
      await this.pollObsStats();
      this.startStatsPolling();
      void this.readReplayLength();
      if (!this.recordingActive) {
        await this.returnPlayerFolder(); // left over when ZeroFrame or OBS crashed while recording
        await this.writeObsRecordingFormat(this.preferredRecordingFormat).catch(() => null);
      }
      this.emit({ type: 'connected', status: this.snapshotStatus() });
      this.schedulePendingVideoSettings();
    } catch (err) {
      this.stopStatsPolling();
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    await this.applyPendingVideoSettings();
    this.stopStatsPolling();
    await this.restoreStreamServiceAfterSrt();
    this.rejectAllPendingSaves('Controller disconnecting from OBS.');
    try {
      await this.obs.disconnect();
    } catch {
      // Ignore already-closed socket
    }
    this.connected = false;
    this.resetOw2CaptureState();
  }

  /** v8.9.1: clears the OW2 WGC-fallback bookkeeping (disconnect / switch away from OW2 / OW2 scene setup). */
  private resetOw2CaptureState(): void {
    this.ow2WgcFallbackActive = false;
    this.lastOw2GameCaptureRefreshAtMs = 0;
    this.lastOw2WgcUpdateAtMs = 0;
  }

  /**
   * v8.9.1: OW2 scene setup — `OW2 Game Capture` ON, `OW2 WGC Fallback` OFF (if present), flags reset,
   * so a stale WGC fallback from an earlier freeze never runs next to the hook capture.
   */
  private async restoreOw2GameCapture(sceneName: string): Promise<void> {
    this.resetOw2CaptureState();
    if (!this.connected) return;
    await this.setSceneItemEnabledByName(sceneName, 'OW2 WGC Fallback', false);
    await this.setSceneItemEnabledByName(sceneName, 'OW2 Game Capture', true);
  }

  private async syncStateFromObs(force = false): Promise<void> {
    if (!this.connected) return;
    const nowMs = Date.now();
    if (
      !force &&
      this.lastStatusSyncMs > 0 &&
      nowMs - this.lastStatusSyncMs < this.options.reconcileIntervalMs
    ) {
      return;
    }
    if (this.statusSyncInFlight) {
      return this.statusSyncInFlight;
    }
    this.statusSyncInFlight = (async () => {
      try {
        try {
          const replay = await this.obs.call('GetReplayBufferStatus');
          this.replayBufferActive = Boolean(replay?.outputActive);
        } catch {
          this.replayBufferActive = false;
        }
        try {
          const record = await this.obs.call('GetRecordStatus');
          this.recordingActive = Boolean(record?.outputActive);
          if (this.recordingActive && !this.currentRecordingPath) {
            await this.recoverActiveRecordingPath();
          }
        } catch {
          // Keep the last known state: one failed poll must not make a running recording look stopped.
        }
        try {
          const stream = await this.obs.call('GetStreamStatus');
          this.streamingActive = Boolean(stream?.outputActive);
        } catch {
          // The same: a hanging OBS that is live must not look free to switch scenes.
        }
        // v8.7.0: one GetSceneItemEnabled check for the webcam on the current program scene
        await this.refreshWebcamSceneEnabled();
        await this.refreshAudioInputsFromObs(force);
        this.lastStatusSyncMs = Date.now();
      } finally {
        this.statusSyncInFlight = null;
      }
    })();
    return this.statusSyncInFlight;
  }

  private async refreshAudioInputsFromObs(force = false): Promise<void> {
    if (!this.connected) return;
    const nowMs = Date.now();
    if (
      !force &&
      this.lastAudioSyncMs > 0 &&
      nowMs - this.lastAudioSyncMs < this.options.reconcileIntervalMs
    ) {
      return;
    }
    if (this.audioSyncInFlight) {
      return this.audioSyncInFlight;
    }
    this.audioSyncInFlight = (async () => {
      try {
        const { inputs } = await this.obs.call('GetInputList');
        const inputList = Array.isArray(inputs) ? inputs : [];
        const inputNames = inputList
          .map((i: Record<string, unknown>) => ({
            name: String(i.inputName ?? ''),
            lower: String(i.inputName ?? '').toLowerCase(),
            kind: String(i.inputKind ?? '').toLowerCase(),
          }))
          .filter(
            (i) =>
              i.kind === '' ||
              i.kind.includes('wasapi') ||
              i.kind.includes('audio') ||
              i.kind.includes('pulse') ||
              (!i.kind.includes('capture') && !i.kind.includes('source')),
          );

        const preferredGameAudioLower =
          this.policy.game === 'valorant'
            ? 'audio - valorant game'
            : this.policy.game === 'the_finals'
              ? 'audio - the finals game'
              : 'audio - ow2 game';

        for (const spec of EXPECTED_AUDIO_SOURCES) {
          const entry = this.trackHealth.get(spec.track)!;
          const matched =
            (spec.track === 2
              ? inputNames.find((i) => i.lower === preferredGameAudioLower)
              : undefined) ??
            inputNames.find((i) => spec.keywords.some((kw) => i.lower.includes(kw)));
          if (!matched) {
            // Playing without Discord or a microphone is normal; without game sound it is not.
            entry.status = spec.track === 2 ? 'error' : 'warning';
            entry.warnings = [
              spec.track === 2
                ? 'Game sound is not recorded: OBS has no sound source for the game. Press "Set up OBS" in the setup guide.'
                : spec.track === 3
                  ? 'Discord has no sound track of its own in OBS.'
                  : 'No microphone is set up in OBS.',
            ];
            continue;
          }
          entry.sourceName = matched.name;
          try {
            const muteResp = await this.obs.call('GetInputMute', { inputName: matched.name });
            entry.muted = Boolean(muteResp?.inputMuted);
            if (entry.muted) {
              entry.status = 'warning';
              entry.warnings = [`${matched.name} is muted in OBS.`];
            } else if (entry.status !== 'error' || !this.silentSinceMs.has(spec.track)) {
              // Preserve active dead-stream watchdog error if silent timer already tripped
              entry.status = 'ok';
              entry.warnings = [];
              entry.lastActiveAt = entry.lastActiveAt ?? new Date().toISOString();
            }
          } catch {
            entry.status = 'warning';
            entry.warnings = [`Unable to query mute state for ${matched.name}.`];
          }
        }
        this.lastAudioSyncMs = Date.now();
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      } finally {
        this.audioSyncInFlight = null;
      }
    })();
    return this.audioSyncInFlight;
  }

  async getStatus(opts?: { forceRefresh?: boolean; maxWaitMs?: number }): Promise<CaptureStatus> {
    if (this.connected) {
      const stale =
        opts?.forceRefresh ||
        this.lastStatusSyncMs === 0 ||
        Date.now() - this.lastStatusSyncMs >= this.options.reconcileIntervalMs;
      if (stale) {
        await atMost(this.syncStateFromObs(Boolean(opts?.forceRefresh)), opts?.maxWaitMs);
      }
    }
    return this.snapshotStatus();
  }

  async setMode(mode: CaptureMode): Promise<CaptureStatus> {
    this.mode = mode;
    if (this.connected) {
      if (mode === 'competitive_replay') {
        // Zero continuous disk writes in Competitive Replay mode; arm 120s RAM Replay Buffer only.
        // v9.0.0: only OUR recording is stopped; one the user started by hand in OBS is left alone.
        await this.stopOwnedRecording();
        // Re-sync actual OBS replay buffer state so a stale cached flag never skips StartReplayBuffer
        try {
          const rbState = await this.obs.call('GetReplayBufferStatus');
          if (typeof rbState?.outputActive === 'boolean') {
            this.replayBufferActive = rbState.outputActive;
          }
        } catch {
          // keep cached state if query fails
        }
        if (!this.replayBufferActive) {
          try {
            await this.obs.call('StartReplayBuffer');
            this.replayBufferActive = true;
            this.startedReplayByZeroFrame = true;
            this.lastError = null;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/already\s+active|already\s+running/i.test(msg)) {
              this.replayBufferActive = true;
            } else {
              this.lastError = msg;
              this.replayBufferActive = false;
              this.emit({ type: 'capture_error', action: 'StartReplayBuffer', message: msg });
            }
          }
        }
      } else {
        // Full-Match mode: disable Replay Buffer so OBS never runs double outputs simultaneously
        if (this.replayBufferActive) {
          try {
            await this.obs.call('StopReplayBuffer');
            this.replayBufferActive = false;
            this.startedReplayByZeroFrame = false;
          } catch {
            // ignore
          }
        }
        // The match can be there before the scene of its game: OBS was started later than the game, or again.
        if (this.gameProfileOutdated && this.captureOwner === 'automatic_game') {
          await this.switchGameProfile(this.policy.game, this.policy.activeCaptureMethod).catch(() => {});
        }
        // Re-sync actual OBS recording state first so pre-existing manual recordings never cause StartRecord to throw (B2).
        // v8.7.0: serialized + waits for a slow in-flight StopRecord instead of skipping StartRecord.
        await this.enqueueRecordTransition(async () => {
          try {
            await this.startRecordCore();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.lastError = msg;
            this.recordingActive = false;
            this.emit({ type: 'capture_error', action: 'StartRecord', message: msg });
          }
        });
      }
    }

    const status = this.snapshotStatus();
    this.emit({ type: 'mode_changed', mode, status });
    return status;
  }

  /**
   * Stops ONLY OBS outputs started by ZeroFrame during clean daemon shutdown (P2: quit must not leave OBS recording).
   */
  async stopZeroFrameStartedOutputs(): Promise<void> {
    if (!this.connected) return;
    await this.stopOwnedRecording();
    // The last file is announced by the STOPPED event, which can trail the status flip by a moment.
    const flushDeadline = Date.now() + 1500;
    while (this.connected && this.currentRecordingPath && !this.recordingActive && Date.now() < flushDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (this.startedReplayByZeroFrame && this.replayBufferActive) {
      try {
        await this.obs.call('StopReplayBuffer');
      } catch {
        // ignore if already stopped
      }
      this.replayBufferActive = false;
      this.startedReplayByZeroFrame = false;
    }
  }

  /**
   * v9.0.0: makes OBS write into the folder chosen in ZeroFrame, so files never have to be copied between drives.
   * Only for ZeroFrame's own OBS profile, and never while something is recording.
   */
  public async syncRecordDirectory(dir: string): Promise<boolean> {
    this.clipsFolder = dir;
    if (!this.connected || this.recordingActive) return false;
    try {
      const profile = await this.obs.call('GetProfileList');
      if (!/^ZeroFrame/i.test(String(profile?.currentProfileName ?? ''))) return false;
      const now = (await this.obs.call('GetRecordDirectory')) as { recordDirectory?: string };
      const current = String(now?.recordDirectory ?? '').trim();
      if (current && samePath(current, dir)) return false;
      await this.obs.call('SetRecordDirectory', { recordDirectory: dir.replace(/\\/g, '/') });
      return true;
    } catch {
      return false; // OBS before 30 has no such request; the files are moved afterwards instead
    }
  }

  private clipsFolder: string | null = null;
  private playerFolderStore: PlayerFolderStore | null = null;
  private playerFolderChain: Promise<void> = Promise.resolve();

  public usePlayerFolderStore(store: PlayerFolderStore): void {
    this.playerFolderStore = store;
  }

  private onPlayerFolder(step: () => Promise<void>): Promise<void> {
    this.playerFolderChain = this.playerFolderChain.then(step).catch(() => {
      // Best effort: files saved elsewhere are moved afterwards, and the stored folder is tried again later.
    });
    return this.playerFolderChain;
  }

  /**
   * v9.0.0: in the player's own OBS profile, ZeroFrame's recordings go straight into the clips folder, but only while
   * one runs. The player's folder is written down first, so it also comes back after a crash.
   */
  private borrowPlayerFolder(): Promise<void> {
    return this.onPlayerFolder(async () => {
      const ours = this.clipsFolder;
      const store = this.playerFolderStore;
      if (!ours || !store || store.load() || !fs.existsSync(ours)) return;
      const profile = String((await this.obs.call('GetProfileList'))?.currentProfileName ?? '');
      if (!profile || /^ZeroFrame/i.test(profile)) return;
      const folder = String((await this.obs.call('GetRecordDirectory'))?.recordDirectory ?? '').trim();
      if (!folder || samePath(folder, ours)) return;
      const simple = await this.readFolderParameter('SimpleOutput');
      const advanced = await this.readFolderParameter('AdvOut');
      store.save({ profile, folder, ours, simple, advanced });
      await this.obs.call('SetRecordDirectory', { recordDirectory: ours.replace(/\\/g, '/') });
    });
  }

  /** Undefined when OBS does not tell; null when nothing is set. */
  private async readFolderParameter(category: 'SimpleOutput' | 'AdvOut'): Promise<string | null | undefined> {
    try {
      const res = (await this.obs.call('GetProfileParameter', {
        parameterCategory: category,
        parameterName: FOLDER_PARAMETER[category],
      })) as { parameterValue?: string | null };
      return res?.parameterValue;
    } catch {
      return undefined;
    }
  }

  private returnPlayerFolder(): Promise<void> {
    return this.onPlayerFolder(async () => {
      const kept = this.playerFolderStore?.load();
      if (!kept || !this.connected || this.recordingActive) return;
      const profile = String((await this.obs.call('GetProfileList'))?.currentProfileName ?? '');
      if (profile !== kept.profile) return; // belongs to a profile that is not in use now
      if (kept.simple !== undefined && kept.advanced !== undefined) {
        // Changed in OBS meanwhile: the player's newest choice stays.
        for (const [category, was] of [['SimpleOutput', kept.simple], ['AdvOut', kept.advanced]] as const) {
          const current = await this.readFolderParameter(category);
          if (current === undefined) return; // no answer: tried again later
          if (!current || !samePath(current, kept.ours)) continue;
          await this.obs.call('SetProfileParameter', {
            parameterCategory: category,
            parameterName: FOLDER_PARAMETER[category],
            parameterValue: was || null,
          });
        }
        this.playerFolderStore?.save(null);
        return;
      }
      const now = String((await this.obs.call('GetRecordDirectory'))?.recordDirectory ?? '').trim();
      // Changed in OBS meanwhile: the player's newest choice stays.
      if (samePath(now, kept.ours)) await this.obs.call('SetRecordDirectory', { recordDirectory: kept.folder });
      this.playerFolderStore?.save(null);
    });
  }

  private async recoverActiveRecordingPath(): Promise<void> {
    if (!this.connected || !this.recordingActive || this.currentRecordingPath) return;
    try {
      const dirResp = (await this.obs.call('GetRecordDirectory')) as {
        recordDirectory?: string;
      };
      const recordDir =
        typeof dirResp?.recordDirectory === 'string' ? dirResp.recordDirectory.trim() : '';
      if (!recordDir || !fs.existsSync(recordDir)) return;
      const newest = listRecordingFiles(recordDir).at(-1) ?? null;
      if (newest) {
        this.currentRecordingPath = newest.path;
        if (this.currentRecordingStartedAtMs === null) {
          this.currentRecordingStartedAtMs = newest.startedAtMs;
        }
        if (
          !this.recordingSegmentEligible &&
          (this.mode === 'full_match' || this.mode === 'session_continuous')
        ) {
          this.recordingSegmentEligible = true;
        }
      }
    } catch {
      // Non-fatal if GetRecordDirectory is unsupported or unreadable
    }
  }

  /**
   * Starts OBS recording without modifying `this.mode` or stopping Replay Buffer (F9 toggle).
   */
  public async startRecordOnly(): Promise<CaptureStatus> {
    if (!this.connected) {
      throw new Error('OBS WebSocket is not connected.');
    }
    return this.enqueueRecordTransition(async () => {
      try {
        const started = await this.startRecordCore();
        if (started) this.recordingSegmentEligible = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        this.emit({ type: 'capture_error', action: 'StartRecord', message: msg });
        throw err;
      }
      const status = this.snapshotStatus();
      this.emit({ type: 'mode_changed', mode: this.mode, status });
      return status;
    });
  }

  /**
   * Stops OBS recording without modifying `this.mode` or Replay Buffer state (F9 toggle).
   * Retains ownership and rethrows if `StopRecord` fails.
   */
  public async stopRecordOnly(): Promise<CaptureStatus> {
    if (!this.connected) {
      throw new Error('OBS WebSocket is not connected.');
    }
    return this.enqueueRecordTransition(async () => {
      try {
        const recState = await this.obs.call('GetRecordStatus');
        if (typeof recState?.outputActive === 'boolean') {
          this.recordingActive = recState.outputActive;
        }
      } catch {
        // keep cached state
      }
      if (this.recordingActive) {
        const res = await this.stopRecordCore();
        if (!res.stopped) {
          const msg = res.error ?? 'OBS StopRecord failed — still recording';
          this.lastError = msg;
          this.emit({ type: 'capture_error', action: 'StopRecord', message: msg });
          throw new Error(msg);
        }
      }
      const status = this.snapshotStatus();
      this.emit({ type: 'mode_changed', mode: this.mode, status });
      return status;
    });
  }

  async saveReplay(opts?: { reason?: string; trimSec?: number }): Promise<SavedReplayResult> {
    const run = (): Promise<SavedReplayResult> => this.executeSaveReplay(opts);
    const queued = this.replaySaveChain.then(run, run);
    this.replaySaveChain = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  private async executeSaveReplay(opts?: { reason?: string; trimSec?: number }): Promise<SavedReplayResult> {
    if (!this.connected) {
      throw new Error('OBS WebSocket is not connected.');
    }
    if (!this.replayBufferActive) {
      throw new ReplayBufferInactiveError();
    }
    const reason = opts?.reason ?? 'manual';
    const requestedAt = new Date().toISOString();
    this.emit({ type: 'replay_saving', reason, requestedAt });

    const startedAtMs = Date.now();
    let pendingEntry: PendingReplaySave | null = null;
    const completionPromise = new Promise<SavedReplayResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingEntry) {
          const idx = this.pendingReplaySaves.indexOf(pendingEntry);
          if (idx >= 0) this.pendingReplaySaves.splice(idx, 1);
        }
        reject(
          new Error(
            `Timed out after ${this.options.saveTimeoutMs}ms waiting for OBS ReplayBufferSaved event.`,
          ),
        );
      }, this.options.saveTimeoutMs);

      pendingEntry = {
        resolve,
        reject,
        startedAtMs,
        reason,
        trimSec: opts?.trimSec,
        timer,
      };
      this.pendingReplaySaves.push(pendingEntry);
    });

    try {
      // Trigger save — do NOT treat command-ack as saved file; await ReplayBufferSaved event!
      await this.obs.call('SaveReplayBuffer');
    } catch (err) {
      if (pendingEntry) {
        const idx = this.pendingReplaySaves.indexOf(pendingEntry);
        if (idx >= 0) {
          const [removed] = this.pendingReplaySaves.splice(idx, 1);
          clearTimeout(removed.timer);
        }
      }
      throw err;
    }

    return completionPromise;
  }

  async startFullMatch(opts?: { game?: GameId }): Promise<CaptureStatus> {
    if (opts?.game) {
      await this.switchGameProfile(opts.game);
    }
    return this.setMode('full_match');
  }

  async stopFullMatch(): Promise<CaptureStatus> {
    return this.setMode('competitive_replay');
  }

  async switchGameProfile(
    game: GameId,
    captureMethodOverride?: CaptureMethod,
  ): Promise<GameProfilePolicy> {
    // Serialized: closing one game while opening another used to interleave two scene switches.
    const run = () => this.applyGameProfile(game, captureMethodOverride);
    const queued = this.profileSwitchChain.then(run, run);
    this.profileSwitchChain = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  /** Live or recording with a scene that is not one of ZeroFrame's. */
  private async isUserOnAir(): Promise<boolean> {
    this.userOnAir = false;
    const ownRecording = this.recordingActive && !this.startedRecordingByZeroFrame && !this.startingRecordByZeroFrame;
    if (!this.streamingActive && !ownRecording) return false;
    try {
      const list = (await this.obs.call('GetSceneList')) as { currentProgramSceneName?: string };
      const scene = String(list?.currentProgramSceneName ?? '');
      this.currentProgramSceneCache = scene || this.currentProgramSceneCache;
      this.userOnAir = Boolean(scene) && !/^ZeroFrame\b/i.test(scene);
    } catch {
      this.userOnAir = true;
    }
    return this.userOnAir;
  }

  /**
   * v9.0.0: OBS accepts StartRecord but no encoder opens (GPU without HEVC, laptop with two GPUs, driver update).
   * Moves ZeroFrame's own OBS profile to the next encoder. The player's own profiles are never touched.
   * @returns the label of the new encoder, or null when nothing was changed.
   */
  public async switchToNextEncoder(available: string[] | null): Promise<string | null> {
    if (!this.connected || this.recordingActive || this.streamingActive) return null;
    const resp = await this.obs.call('GetProfileList');
    const profiles = Array.isArray(resp?.profiles) ? resp.profiles.map(String) : [];
    const current = String(resp?.currentProfileName ?? '');
    if (!/^ZeroFrame/i.test(current)) return null;
    const read = async (category: string, name: string): Promise<string> => {
      const res = (await this.obs.call('GetProfileParameter', { parameterCategory: category, parameterName: name })) as {
        parameterValue?: string | null;
        defaultParameterValue?: string | null;
      };
      return String(res?.parameterValue ?? res?.defaultParameterValue ?? '');
    };
    if (!/^advanced$/i.test(await read('Output', 'Mode'))) return null;
    const failing = await read('AdvOut', 'RecEncoder');
    if (!failing || failing === 'none') return null; // shares the stream encoder on purpose
    this.failedEncoders.add(failing);
    const next = nextRecordingEncoder(failing, available, this.failedEncoders);
    if (!next) return null;
    const profileDir = path.join(obsConfigDir(), 'basic', 'profiles', current);
    if (process.env.APPDATA && fs.existsSync(profileDir)) {
      fs.writeFileSync(path.join(profileDir, 'recordEncoder.json'), JSON.stringify(next.settings, null, 2), 'utf8');
    }
    await this.obs.call('SetProfileParameter', {
      parameterCategory: 'AdvOut',
      parameterName: 'RecEncoder',
      parameterValue: next.id,
    });
    // OBS creates its encoders when a profile is loaded, so leave the profile and come back.
    const other = profiles.find((p: string) => p !== current && /^ZeroFrame/i.test(p)) ?? profiles.find((p: string) => p !== current);
    const temporary = 'ZeroFrame-Reload';
    if (other) await this.obs.call('SetCurrentProfile', { profileName: other });
    else await this.obs.call('CreateProfile', { profileName: temporary });
    await this.obs.call('SetCurrentProfile', { profileName: current });
    if (!other) await this.obs.call('RemoveProfile', { profileName: temporary }).catch(() => {});
    return next.label;
  }

  /** What the player had chosen in OBS before ZeroFrame switched to its own profile and scene. */
  private userSetup: PlayerObsSetup = { profile: null, collection: null, scene: null };
  private playerSetupStore: PlayerSetupStore | null = null;

  public usePlayerSetupStore(store: PlayerSetupStore): void {
    this.playerSetupStore = store;
    // Taken over by an earlier run that could not give it back.
    this.userSetup = { profile: null, collection: null, scene: null, ...store.load() };
  }

  private rememberUserSetup(change: Partial<PlayerObsSetup>): void {
    this.userSetup = { ...this.userSetup, ...change };
    this.playerSetupStore?.save(this.userSetup);
  }

  /** Called right before ZeroFrame leaves `scene`. */
  private rememberUserScene(scene: string): void {
    if (!scene || /^ZeroFrame\b/i.test(scene)) return;
    // With another scene collection open, the scene to go back to is the one from the player's own.
    if (this.userSetup.scene && this.userSetup.collection) return;
    if (this.userSetup.scene !== scene) this.rememberUserSetup({ scene });
  }

  /**
   * When ZeroFrame closes, OBS goes back to the player's own profile and scene. Never while something is on air.
   * @returns false when it has to be asked again later.
   */
  public restoreUserSetup(): Promise<boolean> {
    const queued = this.profileSwitchChain.then(() => this.giveBackUserSetup());
    this.profileSwitchChain = queued.then(() => {}, () => {});
    return queued;
  }

  private async giveBackUserSetup(): Promise<boolean> {
    const was = this.userSetup;
    await this.returnPlayerFolder();
    if (!was.profile && !was.collection && !was.scene) return true;
    // Kept for later: nothing is switched while OBS is busy or away.
    if (!this.connected || this.recordingActive || this.streamingActive || this.replayBufferActive) return false;
    if (was.collection) {
      const now = String((await this.obs.call('GetSceneCollectionList'))?.currentSceneCollectionName ?? '');
      if (now !== was.collection && /^ZeroFrame/i.test(now)) {
        await this.obs.call('SetCurrentSceneCollection', { sceneCollectionName: was.collection }).catch(() => {});
        await new Promise((r) => setTimeout(r, this.options.collectionSwitchDelayMs));
      }
    }
    if (was.scene) {
      const list = await this.obs.call('GetSceneList');
      // The player picked another scene in the meantime: that one stays.
      if (/^ZeroFrame\b/i.test(String(list?.currentProgramSceneName ?? ''))) {
        await this.obs.call('SetCurrentProgramScene', { sceneName: was.scene }).catch(() => {});
      }
    }
    if (was.profile) {
      const now = String((await this.obs.call('GetProfileList'))?.currentProfileName ?? '');
      if (/^ZeroFrame/i.test(now)) {
        await this.obs.call('SetCurrentProfile', { profileName: was.profile }).catch(() => {}); // deleted meanwhile
        await this.returnPlayerFolder();
      }
    }
    this.userSetup = { profile: null, collection: null, scene: null };
    this.playerSetupStore?.save(null);
    return true;
  }

  private async applyGameProfile(
    game: GameId,
    captureMethodOverride?: CaptureMethod,
  ): Promise<GameProfilePolicy> {
    const policy = resolveGameProfilePolicy(game, captureMethodOverride);

    if (isManualCaptureOwner(this.captureOwner)) {
      if (game !== 'aaa_generic') {
        // Universal Capture owns OBS: remember the detected game, never touch scenes/sources/recording.
        this.pendingAutoProfile = { game, captureMethodOverride };
        return this.policy;
      }
      // Universal's own generic profile: stay on the dedicated `ZeroFrame Universal` scene.
      this.policy = policy;
      if (this.connected) {
        try {
          await this.ensureUniversalScene(true);
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
        }
      }
      this.emit({ type: 'profile_changed', policy });
      return policy;
    }

    this.policy = policy;
    this.captureOwner = game === 'aaa_generic' ? 'none' : 'automatic_game';
    if (this.connected) this.gameProfileOutdated = false;
    // v8.9.1: any (re)apply of a game policy starts from a clean OW2 capture state.
    this.resetOw2CaptureState();

    if (this.connected && (await this.isUserOnAir())) {
      // Launching a game must never change what viewers see, nor the player's own recording.
      this.emit({ type: 'profile_changed', policy });
      return policy;
    }

    if (this.connected) {
      // 1. Ensure target OBS profile (ZeroFrame-Competitive or game-specific profile)
      try {
        const profileResp = await this.obs.call('GetProfileList');
        const profiles = Array.isArray(profileResp?.profiles)
          ? profileResp.profiles.map(String)
          : [];
        const currentProfileName = String(profileResp?.currentProfileName ?? '');
        const desiredProfile = profiles.includes(policy.obsProfile)
          ? policy.obsProfile
          : profiles.includes('ZeroFrame-Competitive')
            ? 'ZeroFrame-Competitive'
            : null;
        // v9.0.0: never swap the OBS profile under a running recording or stream (it resets the encoders).
        if (
          desiredProfile &&
          currentProfileName !== desiredProfile &&
          !this.recordingActive &&
          !this.streamingActive
        ) {
          if (currentProfileName && !/^ZeroFrame/i.test(currentProfileName)) this.rememberUserSetup({ profile: currentProfileName });
          await this.obs.call('SetCurrentProfile', { profileName: desiredProfile });
        }
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }

      // 2. Switch Scene Collection if target scene isn't already in the active unified collection
      const candidateScenes = Array.from(
        new Set([policy.obsScene, ...(policy.alternateScenes ?? [])].filter(Boolean)),
      );

      let matchedSceneInCurrent: string | null = null;
      let currentProgramScene = '';
      try {
        const sceneResp = await this.obs.call('GetSceneList');
        currentProgramScene = String(sceneResp?.currentProgramSceneName ?? '');
        const sceneNames = Array.isArray(sceneResp?.scenes)
          ? sceneResp.scenes.map((s: Record<string, unknown>) => String(s.sceneName ?? ''))
          : [];
        matchedSceneInCurrent =
          candidateScenes.find((cand) => sceneNames.includes(cand)) ?? null;
      } catch {
        matchedSceneInCurrent = null;
      }

      if (!matchedSceneInCurrent && !this.streamingActive) {
        try {
          const collResp = await this.obs.call('GetSceneCollectionList');
          const currentCollection = String(collResp?.currentSceneCollectionName ?? '');
          const collections = Array.isArray(collResp?.sceneCollections)
            ? collResp.sceneCollections.map(String)
            : [];

          const targetCollection =
            policy.obsSceneCollection && collections.includes(policy.obsSceneCollection)
              ? policy.obsSceneCollection
              : collections.includes('ZeroFrame-Master')
                ? 'ZeroFrame-Master'
                : null;

          if (targetCollection && currentCollection !== targetCollection) {
            if (currentCollection && !/^ZeroFrame/i.test(currentCollection)) {
              const own = currentProgramScene && !/^ZeroFrame\b/i.test(currentProgramScene) ? currentProgramScene : this.userSetup.scene;
              this.rememberUserSetup({ collection: currentCollection, scene: own });
            }
            await this.obs.call('SetCurrentSceneCollection', {
              sceneCollectionName: targetCollection,
            });
            if (this.options.collectionSwitchDelayMs > 0) {
              await new Promise((r) => setTimeout(r, this.options.collectionSwitchDelayMs));
            }
          }

          // Re-query scene list after collection switch
          const reloadedScenes = await this.obs.call('GetSceneList');
          currentProgramScene = String(reloadedScenes?.currentProgramSceneName ?? '');
          const sceneNames = Array.isArray(reloadedScenes?.scenes)
            ? reloadedScenes.scenes.map((s: Record<string, unknown>) => String(s.sceneName ?? ''))
            : [];
          matchedSceneInCurrent =
            candidateScenes.find((cand) => sceneNames.includes(cand)) ?? null;
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
        }
      }

      // 2b. Live-provision target game scene via OBS WebSocket v5 if missing from all loaded collections
      // (OBS does not hot-reload .json scene collections dropped on disk without a restart.)
      if (
        !matchedSceneInCurrent &&
        (policy.game === 'valorant' || policy.game === 'overwatch2' || policy.game === 'the_finals')
      ) {
        matchedSceneInCurrent = await this.ensureGameSceneProvisioned(policy);
      }

      // 2c. Auto-migrate stale Valorant Win32 window class (:UnrealWindow: -> :VALORANTUnrealWindow:)
      // and live-bind active OBS window selector for Valorant / THE FINALS so any exe/class update works automatically
      if (policy.game === 'valorant') {
        await this.repairValorantWindowClassIfStale();
        await this.autoBindLiveObsWindow(
          ['Valorant WGC Capture', 'Audio - Valorant Game'],
          /VALORANT-Win64-Shipping\.exe/i,
        );
      } else if (policy.game === 'the_finals') {
        await this.autoBindLiveObsWindow(
          ['THE FINALS WGC Capture', 'Audio - THE FINALS Game'],
          /Discovery(?:-[a-z0-9]+)?\.exe|THE\s*FINALS/i,
        );
      }

      // 3. Activate target program scene
      if (matchedSceneInCurrent && currentProgramScene !== matchedSceneInCurrent) {
        try {
          this.rememberUserScene(currentProgramScene);
          await this.obs.call('SetCurrentProgramScene', { sceneName: matchedSceneInCurrent });
        } catch {
          // Scene may already be active or still settling
        }
      }

      // 3b. Ensure game capture sources are unlocked & auto-fit to the live OBS canvas (fixes QHD/4K zoom-crop)
      if (matchedSceneInCurrent && policy.game === 'overwatch2') {
        await this.restoreOw2GameCapture(matchedSceneInCurrent).catch(() => {});
      }
      if (matchedSceneInCurrent) {
        await this.autoFitGameCaptureItems(matchedSceneInCurrent).catch(() => {});
        // Hide Universal Display/Window sources when on a dedicated game scene so a prior Full Display
        // recording never sits on top of Game Capture and records the desktop / alt-tabs.
        if (policy.game !== 'aaa_generic') {
          await this.setSceneItemEnabledByName(matchedSceneInCurrent, UNIVERSAL_DISPLAY_SOURCE, false);
          await this.setSceneItemEnabledByName(matchedSceneInCurrent, UNIVERSAL_WINDOW_SOURCE, false);
        }
      }

      await this.refreshAudioInputsFromObs(true);
    }

    this.emit({ type: 'profile_changed', policy });
    return policy;
  }

  /**
   * Unlocks ZeroFrame video capture items and fits their bounding box to the current OBS Base Canvas
   * (`OBS_BOUNDS_SCALE_INNER`), preventing QHD/4K/ultrawide games from appearing zoomed-in or cropped.
   */
  public async autoFitGameCaptureItems(targetSceneName?: string): Promise<number> {
    if (!this.connected) return 0;
    const VIDEO_SOURCES = new Set([
      'OW2 Game Capture',
      'OW2 WGC Fallback',
      'Valorant WGC Capture',
      'THE FINALS WGC Capture',
    ]);
    let sceneName = targetSceneName;
    if (!sceneName) {
      try {
        const list = await this.obs.call('GetSceneList');
        sceneName = String(list?.currentProgramSceneName ?? '');
      } catch {
        return 0;
      }
    }
    if (!sceneName) return 0;

    let baseWidth = 1920;
    let baseHeight = 1080;
    try {
      const vid = await this.getVideoSettings();
      baseWidth = vid.baseWidth || 1920;
      baseHeight = vid.baseHeight || 1080;
    } catch {
      // keep 1920x1080 fallback
    }

    let fitted = 0;
    try {
      const { sceneItems } = (await this.obs.call('GetSceneItemList', { sceneName })) as {
        sceneItems?: Array<{
          sceneItemId?: number;
          sourceName?: string;
          sceneItemLocked?: boolean;
        }>;
      };
      for (const item of sceneItems ?? []) {
        if (typeof item.sceneItemId !== 'number' || !item.sourceName || !VIDEO_SOURCES.has(item.sourceName)) {
          continue;
        }
        if (item.sceneItemLocked) {
          await this.obs
            .call('SetSceneItemLocked', {
              sceneName,
              sceneItemId: item.sceneItemId,
              sceneItemLocked: false,
            })
            .catch(() => {});
        }
        await this.obs
          .call('SetSceneItemTransform', {
            sceneName,
            sceneItemId: item.sceneItemId,
            sceneItemTransform: {
              alignment: 5,
              positionX: 0,
              positionY: 0,
              boundsType: 'OBS_BOUNDS_SCALE_INNER',
              boundsAlignment: 0,
              boundsWidth: baseWidth,
              boundsHeight: baseHeight,
            },
          })
          .catch(() => {});
        fitted += 1;
      }
    } catch {
      // Non-fatal
    }
    return fitted;
  }

  /**
   * Provisions a missing ZeroFrame game scene (Valorant WGC or OW2 Game Capture) directly inside
   * the currently active OBS scene collection over OBS WebSocket v5 so zero OBS restart is required.
   */
  private async ensureGameSceneProvisioned(policy: GameProfilePolicy): Promise<string | null> {
    if (!this.connected) return null;
    const sceneName = policy.obsScene;
    try {
      await this.obs.call('CreateScene', { sceneName });
    } catch {
      // Scene may already exist
    }

    let existingInputs = new Set<string>();
    try {
      const { inputs } = await this.obs.call('GetInputList');
      if (Array.isArray(inputs)) {
        existingInputs = new Set(inputs.map((i: Record<string, unknown>) => String(i.inputName ?? '')));
      }
    } catch {
      // Continue best-effort
    }

    let baseWidth = 1920;
    let baseHeight = 1080;
    try {
      const vid = await this.getVideoSettings();
      baseWidth = vid.baseWidth || 1920;
      baseHeight = vid.baseHeight || 1080;
    } catch {
      // Default to 1920x1080
    }

    const isValorant = policy.game === 'valorant';
    const isTheFinals = policy.game === 'the_finals';
    const videoInputName = isValorant
      ? 'Valorant WGC Capture'
      : isTheFinals
        ? 'THE FINALS WGC Capture'
        : 'OW2 Game Capture';
    const videoInputKind = isValorant || isTheFinals ? 'window_capture' : 'game_capture';
    const videoInputSettings = isValorant
      ? {
          window: 'VALORANT  :VALORANTUnrealWindow:VALORANT-Win64-Shipping.exe',
          priority: 2,
          method: 2, // Windows Graphics Capture (Riot Vanguard safe, zero DLL injection)
          cursor: false,
          client_area: true,
          force_sdr: false,
        }
      : isTheFinals
        ? {
            window: 'THE FINALS  :UnrealWindow:Discovery-e.exe',
            priority: 2,
            method: 2, // Windows Graphics Capture (EAC / Elytra safe, zero DLL injection)
            cursor: false,
            client_area: true,
            force_sdr: false,
          }
        : {
            capture_mode: 'window',
            window: 'Overwatch:TankWindowClass:Overwatch.exe',
            priority: 2,
            limit_framerate: true,
            capture_overlays: false,
            anti_cheat_hook: true,
            allow_transparency: false,
            capture_cursor: false,
            force_scaling: false,
            hook_rate: 1,
          };

    const audioGameName = isValorant
      ? 'Audio - Valorant Game'
      : isTheFinals
        ? 'Audio - THE FINALS Game'
        : 'Audio - OW2 Game';
    const audioGameWindow = isValorant
      ? 'VALORANT  :VALORANTUnrealWindow:VALORANT-Win64-Shipping.exe'
      : isTheFinals
        ? 'THE FINALS  :UnrealWindow:Discovery-e.exe'
        : 'Overwatch:TankWindowClass:Overwatch.exe';

    try {
      let videoSceneItemId: number | null = null;
      if (existingInputs.has(videoInputName)) {
        const added = (await this.obs.call('CreateSceneItem', {
          sceneName,
          sourceName: videoInputName,
          sceneItemEnabled: true,
        })) as { sceneItemId?: number };
        videoSceneItemId = typeof added?.sceneItemId === 'number' ? added.sceneItemId : null;
      } else {
        const created = (await this.obs.call('CreateInput', {
          sceneName,
          inputName: videoInputName,
          inputKind: videoInputKind,
          inputSettings: videoInputSettings,
          sceneItemEnabled: true,
        })) as { sceneItemId?: number };
        videoSceneItemId = typeof created?.sceneItemId === 'number' ? created.sceneItemId : null;
        existingInputs.add(videoInputName);
      }

      if (videoSceneItemId !== null) {
        try {
          await this.obs.call('SetSceneItemTransform', {
            sceneName,
            sceneItemId: videoSceneItemId,
            sceneItemTransform: {
              alignment: 5,
              positionX: 0,
              positionY: 0,
              boundsType: 'OBS_BOUNDS_SCALE_INNER',
              boundsAlignment: 0,
              boundsWidth: baseWidth,
              boundsHeight: baseHeight,
            },
          });
        } catch {
          // Non-fatal transform hint
        }
      }

      // Attach isolated WASAPI Game Audio (Tracks 1 + 2)
      if (existingInputs.has(audioGameName)) {
        await this.obs
          .call('CreateSceneItem', {
            sceneName,
            sourceName: audioGameName,
            sceneItemEnabled: true,
          })
          .catch(() => {});
      } else {
        await this.obs
          .call('CreateInput', {
            sceneName,
            inputName: audioGameName,
            inputKind: 'wasapi_process_output_capture',
            inputSettings: { window: audioGameWindow, priority: 2 },
            sceneItemEnabled: true,
          })
          .catch(() => {});
        await this.obs
          .call('SetInputAudioTracks', {
            inputName: audioGameName,
            inputAudioTracks: { '1': true, '2': true, '3': false, '4': false, '5': false, '6': false },
          })
          .catch(() => {});
        existingInputs.add(audioGameName);
      }

      // Reuse shared Discord (Tracks 1 + 3) and Microphone (Tracks 1 + 4) sources if present
      for (const sharedName of ['Audio - Discord', 'Audio - Microphone']) {
        if (existingInputs.has(sharedName)) {
          await this.obs
            .call('CreateSceneItem', {
              sceneName,
              sourceName: sharedName,
              sceneItemEnabled: true,
            })
            .catch(() => {});
        }
      }

      return sceneName;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  private async repairValorantWindowClassIfStale(): Promise<void> {
    if (!this.connected) return;
    const correctWindow = 'VALORANT  :VALORANTUnrealWindow:VALORANT-Win64-Shipping.exe';
    for (const inputName of ['Valorant WGC Capture', 'Audio - Valorant Game']) {
      try {
        const res = (await this.obs.call('GetInputSettings', { inputName })) as {
          inputSettings?: Record<string, unknown>;
        };
        const currentWindow = String(res?.inputSettings?.window ?? '');
        if (currentWindow.includes(':UnrealWindow:VALORANT-Win64-Shipping.exe')) {
          await this.obs.call('SetInputSettings', {
            inputName,
            inputSettings: { window: correctWindow },
            overlay: true,
          });
        }
      } catch {
        // Input may not exist in current collection
      }
    }
  }

  /**
   * Queries OBS's live `window` property dropdown for the target capture/audio inputs and binds
   * to the exact matching running game window string (e.g. Discovery-e.exe / Discovery-d.exe / VALORANT).
   */
  private async autoBindLiveObsWindow(inputNames: string[], pattern: RegExp): Promise<boolean> {
    if (!this.connected) return false;
    let changedAny = false;
    for (const inputName of inputNames) {
      try {
        const props = (await this.obs.call('GetInputPropertiesListPropertyItems', {
          inputName,
          propertyName: 'window',
        })) as { propertyItems?: Array<{ itemName?: string; itemValue?: unknown; itemEnabled?: boolean }> };
        const items = Array.isArray(props?.propertyItems) ? props.propertyItems : [];
        const isNotSplash = (p: { itemName?: string; itemValue?: unknown }) =>
          !/EMBARKGAMEBOOT/i.test(String(p.itemValue ?? '')) &&
          !/:\s*\(null\)\s*$/i.test(String(p.itemName ?? ''));
        const matched =
          items.find(
            (p) =>
              p.itemEnabled !== false &&
              isNotSplash(p) &&
              (pattern.test(String(p.itemValue ?? '')) || pattern.test(String(p.itemName ?? ''))),
          ) ??
          items.find(
            (p) =>
              isNotSplash(p) &&
              (pattern.test(String(p.itemValue ?? '')) || pattern.test(String(p.itemName ?? ''))),
          );
        const liveValue = typeof matched?.itemValue === 'string' ? matched.itemValue : '';
        if (!liveValue) continue;
        const cur = (await this.obs.call('GetInputSettings', { inputName })) as {
          inputSettings?: Record<string, unknown>;
        };
        if (String(cur?.inputSettings?.window ?? '') !== liveValue) {
          await this.obs.call('SetInputSettings', {
            inputName,
            inputSettings: { window: liveValue },
            overlay: true,
          });
          changedAny = true;
        }
      } catch {
        // Non-fatal if OBS socket doesn't expose property list or input isn't in active collection
      }
    }
    return changedAny;
  }

  private buildAudioHealthSnapshot(): AudioHealthReport {
    const tracks = ([1, 2, 3, 4] as const).map((n) => {
      const item = this.trackHealth.get(n)!;
      return { ...item, warnings: [...item.warnings] };
    });
    const stemWarnings = tracks.slice(1).flatMap((t) => t.warnings);

    const mix = tracks[0];
    const hasError = tracks.slice(1).some((t) => t.status === 'error');
    const hasWarn = tracks.slice(1).some((t) => t.status === 'warning');
    mix.status = hasError ? 'error' : hasWarn ? 'warning' : 'ok';
    mix.warnings = hasError
      ? ['The recording has no game sound.']
      : [];

    const overallStatus = hasError ? 'error' : hasWarn ? 'degraded' : 'healthy';

    return {
      sampleRateHz: 48000,
      overallStatus,
      tracks,
      warnings: [...stemWarnings, ...mix.warnings],
    };
  }

  async getAudioHealth(opts?: { forceRefresh?: boolean; maxWaitMs?: number }): Promise<AudioHealthReport> {
    if (this.connected) {
      const stale =
        opts?.forceRefresh ||
        this.lastAudioSyncMs === 0 ||
        Date.now() - this.lastAudioSyncMs >= this.options.reconcileIntervalMs;
      if (stale) {
        await atMost(this.refreshAudioInputsFromObs(Boolean(opts?.forceRefresh)), opts?.maxWaitMs);
      }
    }
    return this.buildAudioHealthSnapshot();
  }

  private async restoreStreamServiceAfterSrt(): Promise<void> {
    const saved = this.savedStreamServiceBeforeSrt;
    if (!saved || !this.connected) return;
    this.savedStreamServiceBeforeSrt = null;
    try {
      await this.obs.call('SetStreamServiceSettings', {
        streamServiceType: saved.streamServiceType,
        streamServiceSettings: saved.streamServiceSettings,
      });
    } catch {
      // keep non-fatal on teardown
    }
  }

  async startStream(opts?: StreamStartOptions): Promise<CaptureStatus> {
    const target: StreamTarget = opts?.target ?? 'twitch';
    if (!this.connected) {
      throw new Error('OBS WebSocket is not connected.');
    }

    // For LAN SRT offload, snapshot the user's existing Twitch/YouTube stream settings BEFORE overriding,
    // so stopStream() / StreamStateChanged / disconnect() always restores their original stream key!
    if (target === 'lan_srt') {
      const rawHost = opts?.srtHost ?? this.options.lanSrtHost;
      const hostCheck = validateSrtHost(rawHost, { allowExternal: Boolean(opts?.allowExternalSrt) });
      if (!hostCheck.ok) {
        throw new Error(hostCheck.error);
      }
      const host = hostCheck.host;
      const port = Math.round(Number(opts?.srtPort ?? this.options.lanSrtPort));
      if (!Number.isFinite(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid SRT port: ${port}`);
      }
      if (!this.savedStreamServiceBeforeSrt) {
        try {
          const existing = (await this.obs.call('GetStreamServiceSettings')) as {
            streamServiceType?: string;
            streamServiceSettings?: Record<string, unknown>;
          };
          if (existing?.streamServiceType && existing.streamServiceSettings) {
            this.savedStreamServiceBeforeSrt = {
              streamServiceType: String(existing.streamServiceType),
              streamServiceSettings: { ...existing.streamServiceSettings },
            };
          }
        } catch {
          // If OBS cannot return existing settings, continue safely
        }
      }
      const srtUrl = `srt://${host}:${port}?mode=caller&latency=80000`;
      try {
        await this.obs.call('SetStreamServiceSettings', {
          streamServiceType: 'rtmp_custom',
          streamServiceSettings: {
            server: srtUrl,
            key: '',
          },
        });
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        await this.restoreStreamServiceAfterSrt();
        throw err;
      }
    } else if (this.savedStreamServiceBeforeSrt) {
      // Starting Twitch/other target after a prior LAN SRT session: restore original settings first
      await this.restoreStreamServiceAfterSrt();
    }

    try {
      await this.obs.call('StartStream');
    } catch (err) {
      if (target === 'lan_srt') {
        await this.restoreStreamServiceAfterSrt();
      }
      throw err;
    }

    // Confirm real OBS stream state instead of blindly assuming active
    // OBS flips outputActive asynchronously after StartStream, so poll up to 8 x 250ms (2s max).
    let confirmedActive = true;
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const st = (await this.obs.call('GetStreamStatus')) as {
          outputActive?: boolean;
          outputReconnecting?: boolean;
        };
        if (typeof st?.outputActive !== 'boolean') break; // mock/older OBS without status shape
        confirmedActive = st.outputActive || Boolean(st.outputReconnecting);
        if (confirmedActive) break;
      } catch {
        // fallback if mock/older OBS doesn't support GetStreamStatus
        confirmedActive = true;
        break;
      }
      if (attempt < 7) await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }

    this.streamingActive = confirmedActive;
    this.streamTarget = confirmedActive ? target : null;
    if (!confirmedActive && target === 'lan_srt') {
      await this.restoreStreamServiceAfterSrt();
    }
    const status = this.snapshotStatus();
    this.emit({ type: 'stream_changed', streamingActive: this.streamingActive, status });
    return status;
  }

  async stopStream(): Promise<CaptureStatus> {
    if (this.connected && this.streamingActive) {
      await this.obs.call('StopStream');
    }
    this.streamingActive = false;
    this.streamTarget = null;
    await this.restoreStreamServiceAfterSrt();
    const status = this.snapshotStatus();
    this.emit({ type: 'stream_changed', streamingActive: false, status });
    return status;
  }

  private async currentSceneName(): Promise<string> {
    const cur = (await this.obs.call('GetCurrentProgramScene')) as { currentProgramSceneName?: string };
    const name = cur?.currentProgramSceneName || this.policy.obsScene;
    if (!name) throw new Error('No current OBS scene.');
    return name;
  }

  private async findSceneItemId(sceneName: string, sourceName: string): Promise<number | null> {
    try {
      const r = (await this.obs.call('GetSceneItemId', { sceneName, sourceName })) as { sceneItemId?: number };
      return typeof r?.sceneItemId === 'number' ? r.sceneItemId : null;
    } catch {
      return null;
    }
  }

  /**
   * Ensures `inputName` (of `inputKind`) is a scene item of `sceneName` with `settings` applied.
   * Reuses an existing input (even if it lives in another scene), creating it only when missing.
   */
  private async ensureSceneInput(
    sceneName: string,
    inputName: string,
    inputKind: string,
    settings: Record<string, unknown>,
    enabled: boolean,
  ): Promise<number> {
    let itemId = await this.findSceneItemId(sceneName, inputName);
    if (itemId !== null) {
      await this.obs.call('SetInputSettings', { inputName, inputSettings: settings, overlay: true });
    } else {
      let inputExists = false;
      try {
        const list = (await this.obs.call('GetInputList', { inputKind })) as {
          inputs?: Array<{ inputName?: string }>;
        };
        inputExists = (list?.inputs ?? []).some((i) => i.inputName === inputName);
      } catch {
        inputExists = false;
      }
      if (inputExists) {
        await this.obs.call('SetInputSettings', { inputName, inputSettings: settings, overlay: true });
        const added = (await this.obs.call('CreateSceneItem', {
          sceneName,
          sourceName: inputName,
          sceneItemEnabled: enabled,
        })) as { sceneItemId?: number };
        itemId = typeof added?.sceneItemId === 'number' ? added.sceneItemId : null;
      } else {
        const created = (await this.obs.call('CreateInput', {
          sceneName,
          inputName,
          inputKind,
          inputSettings: settings,
          sceneItemEnabled: enabled,
        })) as { sceneItemId?: number };
        itemId = typeof created?.sceneItemId === 'number' ? created.sceneItemId : null;
      }
      if (itemId === null) itemId = await this.findSceneItemId(sceneName, inputName);
    }
    if (itemId === null) throw new Error(`Could not add OBS input "${inputName}" to scene "${sceneName}".`);
    await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId: itemId, sceneItemEnabled: enabled });
    return itemId;
  }

  private async setSceneItemEnabledByName(sceneName: string, sourceName: string, enabled: boolean): Promise<void> {
    const id = await this.findSceneItemId(sceneName, sourceName);
    if (id === null) return;
    await this.obs
      .call('SetSceneItemEnabled', { sceneName, sceneItemId: id, sceneItemEnabled: enabled })
      .catch(() => {});
  }

  private async disableWebcamAcrossAllScenes(): Promise<void> {
    if (!this.connected) return;
    const sceneNames = new Set<string>();
    try {
      const list = (await this.obs.call('GetSceneList')) as {
        currentProgramSceneName?: string;
        scenes?: Array<{ sceneName?: string }>;
      };
      for (const s of list?.scenes ?? []) {
        const name = String(s?.sceneName ?? '');
        if (name) sceneNames.add(name);
      }
      if (list?.currentProgramSceneName) {
        sceneNames.add(String(list.currentProgramSceneName));
      }
    } catch {
      // fall back to current scene below
    }
    if (sceneNames.size === 0) {
      try {
        sceneNames.add(await this.currentSceneName());
      } catch {
        return;
      }
    }
    for (const sceneName of sceneNames) {
      await this.setSceneItemEnabledByName(sceneName, WEBCAM_SOURCE_NAME, false);
    }
    // v8.7.0: webcam is now off in every scene — keep the cached state honest.
    this.webcamSceneEnabled = false;
    this.webcamStateSeq += 1;
  }

  private async fitSceneItemToCanvas(sceneName: string, sceneItemId: number): Promise<void> {
    let baseWidth = 1920;
    let baseHeight = 1080;
    try {
      const vid = await this.getVideoSettings();
      baseWidth = vid.baseWidth || 1920;
      baseHeight = vid.baseHeight || 1080;
    } catch {
      // keep 1920x1080
    }
    await this.obs
      .call('SetSceneItemTransform', {
        sceneName,
        sceneItemId,
        sceneItemTransform: {
          alignment: 5,
          positionX: 0,
          positionY: 0,
          boundsType: 'OBS_BOUNDS_SCALE_INNER',
          boundsAlignment: 0,
          boundsWidth: baseWidth,
          boundsHeight: baseHeight,
        },
      })
      .catch(() => {});
  }

  /**
   * Real OBS source switching for Universal Capture: Full Display records a `monitor_capture`
   * (never the black Game Capture scene); window modes record a WGC `window_capture`. The inactive
   * universal source is disabled so only one is ever visible.
   */
  public async applyUniversalSource(opts: {
    mode: string;
    captureMethod: 'wgc' | 'display';
    processName?: string;
    windowTitle?: string;
    monitorId?: string;
  }): Promise<void> {
    if (!this.connected) throw new Error('OBS WebSocket is not connected.');
    // Dedicated scene: never collides with ZeroFrame OW2 / Valorant / THE FINALS.
    const sceneName = await this.ensureUniversalScene(true);
    const useDisplay = opts.captureMethod === 'display' || opts.mode === 'display_fullscreen';

    if (useDisplay) {
      // OBS 28+ ignores the legacy numeric `monitor` key: without a real `monitor_id` the source sits on
      // "[Select a display to capture]" and records pure black. Create, then bind to a real display.
      const id = await this.ensureSceneInput(
        sceneName,
        UNIVERSAL_DISPLAY_SOURCE,
        'monitor_capture',
        { method: 0, capture_cursor: true },
        true,
      );
      const displays = await this.listDisplays();
      const chosen =
        displays.find((d) => d.id === opts.monitorId) ?? displays.find((d) => d.primary) ?? displays[0];
      if (!chosen) throw new Error('OBS reports no displays to capture.');
      await this.obs.call('SetInputSettings', {
        inputName: UNIVERSAL_DISPLAY_SOURCE,
        inputSettings: { monitor_id: chosen.id, method: 0, capture_cursor: true },
        overlay: true,
      });
      await this.fitSceneItemToCanvas(sceneName, id);
      await this.setSceneItemEnabledByName(sceneName, UNIVERSAL_WINDOW_SOURCE, false);
      return;
    }

    const built = buildObsUniversalSource({
      mode: opts.mode as UniversalCaptureMode,
      captureMethod: 'wgc',
      processName: opts.processName,
      windowTitle: opts.windowTitle,
    });
    const settings: Record<string, unknown> = { ...built.settings, method: 2 };
    if (!settings.window) delete settings.window;
    const id = await this.ensureSceneInput(sceneName, UNIVERSAL_WINDOW_SOURCE, 'window_capture', settings, true);
    // Bind to the exact live window string OBS enumerates (survives title/class drift)
    if (opts.processName) {
      const exe = `${opts.processName.replace(/\.exe$/i, '')}.exe`;
      await this.autoBindLiveObsWindow(
        [UNIVERSAL_WINDOW_SOURCE],
        new RegExp(exe.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
      );
    }
    await this.fitSceneItemToCanvas(sceneName, id);
    await this.setSceneItemEnabledByName(sceneName, UNIVERSAL_DISPLAY_SOURCE, false);
  }

  /** Displays OBS can capture (`monitor_id` values), primary first. Needs the display input to exist. */
  public async listDisplays(): Promise<Array<{ id: string; name: string; primary: boolean }>> {
    if (!this.connected) return [];
    try {
      await this.obs.call('GetInputSettings', { inputName: UNIVERSAL_DISPLAY_SOURCE });
    } catch {
      // Create it hidden so OBS can enumerate monitors for us.
      const sceneName = await this.currentSceneName();
      await this.obs
        .call('CreateInput', {
          sceneName,
          inputName: UNIVERSAL_DISPLAY_SOURCE,
          inputKind: 'monitor_capture',
          inputSettings: { method: 0, capture_cursor: true },
          sceneItemEnabled: false,
        })
        .catch(() => {});
    }
    try {
      const res = (await this.obs.call('GetInputPropertiesListPropertyItems', {
        inputName: UNIVERSAL_DISPLAY_SOURCE,
        propertyName: 'monitor_id',
      })) as { propertyItems?: Array<{ itemName?: string; itemValue?: unknown; itemEnabled?: boolean }> };
      const out = (res.propertyItems ?? [])
        .filter((it) => it.itemEnabled !== false && typeof it.itemValue === 'string' && it.itemValue !== 'DUMMY')
        .map((it) => {
          const name = String(it.itemName ?? '').trim();
          return { id: String(it.itemValue), name, primary: /primary/i.test(name) };
        });
      return out.sort((a, b) => Number(b.primary) - Number(a.primary));
    } catch {
      return [];
    }
  }

  /**
   * Live preview frame of exactly what OBS is recording (`program`) or of the webcam input, as JPEG.
   * A ~5 ms GPU readback at 640 px; Studio polls it ~1x/s only while the preview is visible.
   */
  public async getPreviewFrame(target: 'program' | 'webcam', width = 640): Promise<Buffer | null> {
    if (!this.connected) return null;
    const sourceName = target === 'webcam' ? WEBCAM_SOURCE_NAME : await this.currentSceneName();
    if (target === 'webcam') {
      // A hidden/closed camera renders pure black: report "no frame" instead of a misleading black image.
      try {
        const act = (await this.obs.call('GetSourceActive', { sourceName })) as { videoActive?: boolean };
        if (act && act.videoActive === false) return null;
      } catch {
        return null; // source missing
      }
    }
    try {
      const res = (await this.obs.call('GetSourceScreenshot', {
        sourceName,
        imageFormat: 'jpg',
        imageWidth: Math.max(160, Math.min(1280, Math.round(width))),
        imageCompressionQuality: 70,
      })) as { imageData?: string };
      const b64 = String(res.imageData ?? '').split(',')[1];
      return b64 ? Buffer.from(b64, 'base64') : null;
    } catch {
      return null;
    }
  }

  /** DirectShow video devices OBS can really open (name + `video_device_id`); FFmpeg probe when OBS is offline. */
  public async listObsVideoDevices(): Promise<Array<{ name: string; id: string }>> {
    if (this.connected) {
      try {
        const sceneName = await this.currentSceneName();
        // Property list needs the input to exist; keep it hidden until the overlay is enabled.
        if ((await this.findSceneItemId(sceneName, WEBCAM_SOURCE_NAME)) === null) {
          try {
            await this.obs.call('CreateInput', {
              sceneName,
              inputName: WEBCAM_SOURCE_NAME,
              inputKind: 'dshow_input',
              // CRITICAL: always release the Windows camera handle when hidden so Discord / Zoom / browsers can use it!
              inputSettings: { deactivate_when_not_showing: true },
              sceneItemEnabled: false,
            });
          } catch {
            // may already exist in another scene
          }
        }
        const props = (await this.obs.call('GetInputPropertiesListPropertyItems', {
          inputName: WEBCAM_SOURCE_NAME,
          propertyName: 'video_device_id',
        })) as { propertyItems?: Array<{ itemName?: string; itemValue?: unknown }> };
        const out: Array<{ name: string; id: string }> = [];
        for (const it of props?.propertyItems ?? []) {
          const name = String(it.itemName ?? '').trim();
          const id = typeof it.itemValue === 'string' ? it.itemValue : '';
          if (name && id && !out.some((d) => d.id === id)) out.push({ name, id });
        }
        if (out.length > 0) return out;
      } catch {
        // fall through to FFmpeg
      }
    }
    return (await listVideoDevices()).map((name) => ({ name, id: name }));
  }

  /**
   * v8.9.2: best-effort `SetSceneItemEnabled: false` for ZeroFrame Webcam on every known game scene (plus the
   * current program scene and any other "ZeroFrame *" scene OBS reports). Issues no input-settings calls.
   */
  private async disableWebcamOnKnownScenes(currentScene: string): Promise<void> {
    const scenes = new Set<string>(['ZeroFrame OW2', 'ZeroFrame Valorant', 'ZeroFrame THE FINALS']);
    if (currentScene) scenes.add(currentScene);
    try {
      const list = (await this.obs.call('GetSceneList')) as { scenes?: Array<{ sceneName?: string }> };
      for (const s of list?.scenes ?? []) {
        const name = String(s?.sceneName ?? '');
        if (name.startsWith('ZeroFrame ')) scenes.add(name);
      }
    } catch {
      // known scenes only
    }
    for (const name of scenes) {
      try {
        const id = await this.findSceneItemId(name, WEBCAM_SOURCE_NAME);
        if (id === null) continue;
        await this.obs.call('SetSceneItemEnabled', { sceneName: name, sceneItemId: id, sceneItemEnabled: false });
        this.webcamItemIdByScene.set(name, id);
      } catch {
        // best-effort per scene
      }
    }
  }

  /** v8.9.2: opens an OBS projector window of the webcam source (falls back to the preview video mix). */
  public async openWebcamObsPreview(): Promise<{ ok: boolean; error?: string }> {
    if (!this.connected) return { ok: false, error: 'OBS WebSocket is not connected.' };
    try {
      await this.obs.call('OpenSourceProjector', { sourceName: WEBCAM_SOURCE_NAME });
      return { ok: true };
    } catch (err) {
      try {
        await this.obs.call('OpenVideoMixProjector', { videoMixType: 'OBS_WEBSOCKET_VIDEO_MIX_TYPE_PREVIEW' });
        return { ok: true };
      } catch (err2) {
        const msg = err2 instanceof Error ? err2.message : String(err2 ?? err);
        return { ok: false, error: msg };
      }
    }
  }

  /** Apply device, transform and visibility of the webcam overlay on the current OBS scene. */
  public async applyWebcamOverlay(
    cfg: WebcamConfig,
    opts: { canvas?: { width: number; height: number } } = {},
  ): Promise<boolean> {
    if (!this.connected) return false;
    const sceneName = await this.currentSceneName();
    const wantOn = cfg.enabled && Boolean(cfg.deviceName);
    if (!wantOn) {
      // v8.9.2 privacy: NEVER touch dshow_input settings (CreateInput / SetInputSettings wake the DirectShow
      // device and light the physical camera LED, even with the scene item disabled). Only flip visibility
      // off on every ZeroFrame scene that carries the webcam item.
      await this.disableWebcamOnKnownScenes(sceneName);
      this.currentProgramSceneCache = sceneName;
      this.webcamSceneEnabled = false;
      this.webcamStateSeq += 1;
      return true;
    }
    let itemId = await this.findSceneItemId(sceneName, WEBCAM_SOURCE_NAME);

    let deviceId = cfg.deviceName ?? '';
    if (cfg.deviceName) {
      const devices = await this.listObsVideoDevices();
      const hit = devices.find((d) => d.id === cfg.deviceName || d.name === cfg.deviceName);
      if (hit) deviceId = hit.id;
    }
    const settings: Record<string, unknown> = deviceId
      ? { video_device_id: deviceId, deactivate_when_not_showing: true }
      : { deactivate_when_not_showing: true };
    itemId = await this.ensureSceneInput(sceneName, WEBCAM_SOURCE_NAME, 'dshow_input', settings, wantOn);

    let canvas = opts.canvas;
    if (!canvas) {
      try {
        const vid = await this.getVideoSettings();
        canvas = { width: vid.baseWidth || 1920, height: vid.baseHeight || 1080 };
      } catch {
        canvas = { width: 1920, height: 1080 };
      }
    }
    await this.obs.call('SetSceneItemTransform', {
      sceneName,
      sceneItemId: itemId,
      sceneItemTransform: {
        alignment: 5,
        boundsAlignment: 0,
        ...buildObsWebcamTransform(cfg, canvas.width, canvas.height),
      },
    });
    await this.obs.call('SetSceneItemEnabled', { sceneName, sceneItemId: itemId, sceneItemEnabled: wantOn });
    this.currentProgramSceneCache = sceneName;
    this.webcamItemIdByScene.set(sceneName, itemId);
    this.webcamSceneEnabled = wantOn;
    this.webcamStateSeq += 1;
    return true;
  }

  /**
   * 1-Click Transparent 1920x1080 OBS Browser Source provisioning for ZeroFrame Stream Extension.
   * Reuses ZeroFrame's existing OBS WebSocket v5 connection (zero extra sockets).
   */
  async ensureBrowserSourceOverlay(opts: {
    url: string;
    sourceName?: string;
    sceneName?: string;
    width?: number;
    height?: number;
    fps?: number;
  }): Promise<{
    ok: boolean;
    action: 'created' | 'updated';
    sceneName: string;
    sourceName: string;
    url: string;
    width: number;
    height: number;
  }> {
    if (!this.connected) {
      throw new Error('OBS WebSocket is not connected.');
    }
    const sourceName = opts.sourceName?.trim() || 'ZeroFrame Stream Overlay';
    const width = Math.max(320, Math.round(opts.width ?? 1920));
    const height = Math.max(180, Math.round(opts.height ?? 1080));
    const fps = Math.max(30, Math.min(60, Math.round(opts.fps ?? 60)));

    let targetScene = opts.sceneName?.trim() || '';
    if (!targetScene) {
      const cur = (await this.obs.call('GetCurrentProgramScene')) as { currentProgramSceneName?: string };
      targetScene = cur?.currentProgramSceneName || this.policy.obsScene;
    }

    const inputSettings = {
      url: opts.url,
      width,
      height,
      fps,
      fps_custom: true,
      shutdown: true,
      restart_when_active: false,
      reroute_audio: false,
      css: 'html, body { background-color: rgba(0, 0, 0, 0) !important; margin: 0px auto; overflow: hidden; }',
    };

    const listRes = (await this.obs.call('GetInputList', { inputKind: 'browser_source' })) as {
      inputs?: Array<{ inputName?: string }>;
    };
    const exists = (listRes?.inputs ?? []).some((i) => i.inputName === sourceName);

    let sceneItemId: number | null = null;
    let action: 'created' | 'updated' = 'created';

    if (exists) {
      action = 'updated';
      await this.obs.call('SetInputSettings', {
        inputName: sourceName,
        inputSettings,
        overlay: true,
      });
      const itemsRes = (await this.obs.call('GetSceneItemList', { sceneName: targetScene })) as {
        sceneItems?: Array<{ sourceName?: string; sceneItemId?: number }>;
      };
      const existingItem = (itemsRes?.sceneItems ?? []).find((it) => it.sourceName === sourceName);
      if (existingItem && typeof existingItem.sceneItemId === 'number') {
        sceneItemId = existingItem.sceneItemId;
        await this.obs
          .call('SetSceneItemEnabled', {
            sceneName: targetScene,
            sceneItemId,
            sceneItemEnabled: true,
          })
          .catch(() => {});
      } else {
        const added = (await this.obs.call('CreateSceneItem', {
          sceneName: targetScene,
          sourceName,
          sceneItemEnabled: true,
        })) as { sceneItemId?: number };
        sceneItemId = typeof added?.sceneItemId === 'number' ? added.sceneItemId : null;
      }
    } else {
      const created = (await this.obs.call('CreateInput', {
        sceneName: targetScene,
        inputName: sourceName,
        inputKind: 'browser_source',
        inputSettings,
        sceneItemEnabled: true,
      })) as { sceneItemId?: number };
      sceneItemId = typeof created?.sceneItemId === 'number' ? created.sceneItemId : null;
    }

    if (sceneItemId !== null) {
      await this.obs
        .call('SetSceneItemTransform', {
          sceneName: targetScene,
          sceneItemId,
          sceneItemTransform: {
            alignment: 5,
            positionX: 0,
            positionY: 0,
            boundsType: 'OBS_BOUNDS_SCALE_INNER',
            boundsAlignment: 0,
            boundsWidth: width,
            boundsHeight: height,
          },
        })
        .catch(() => {});
    }

    return { ok: true, action, sceneName: targetScene, sourceName, url: opts.url, width, height };
  }
}

export function isValidMediaExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.mkv' || ext === '.mp4' || ext === '.mov' || ext === '.webm';
}
