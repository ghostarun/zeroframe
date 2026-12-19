import fs from 'node:fs';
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
import {
  type CaptureBackend,
  type CaptureBackendEvent,
  type CaptureEventListener,
  DEFAULT_FOUR_TRACK_AUDIO,
  resolveGameProfilePolicy,
} from './backend.js';

export type { CaptureOwner } from './universalCapture.js';
export { UNIVERSAL_SCENE_NAME } from './universalCapture.js';
export const UNIVERSAL_DISPLAY_SOURCE = 'ZeroFrame Universal Display';
export const UNIVERSAL_WINDOW_SOURCE = 'ZeroFrame Universal Window';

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
        keyint_sec: 2,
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
        keyint_sec: 2,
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
  };
  private isGameActiveFn?: () => boolean;
  private lastStatusSyncMs = 0;
  private lastAudioSyncMs = 0;
  private statusSyncInFlight: Promise<void> | null = null;
  private audioSyncInFlight: Promise<void> | null = null;
  private startedRecordingByZeroFrame = false;
  private startedReplayByZeroFrame = false;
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
  private statsTimer: NodeJS.Timeout | null = null;
  private pendingReplaySaves: PendingReplaySave[] = [];
  // ZF-07: Track active recording segment path + start timestamp so completed segments are emitted once with realistic duration
  private currentRecordingPath: string | null = null;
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

  constructor(opts: ObsBackendOptions) {
    this.obs = (opts.obsClient ?? (new OBSWebSocket() as unknown as ObsSocketLike));
    this.mediaProbe = opts.mediaProbe ?? new MediaProbeService();
    this.options = {
      wsUrl: opts.wsUrl,
      wsPassword: opts.wsPassword ?? '',
      replaySeconds: opts.replaySeconds ?? 120,
      saveTimeoutMs: opts.saveTimeoutMs ?? 15000,
      lanSrtHost: opts.lanSrtHost ?? '192.168.1.50',
      lanSrtPort: opts.lanSrtPort ?? 9998,
      collectionSwitchDelayMs: opts.collectionSwitchDelayMs ?? 600,
      statsPollIntervalMs: opts.statsPollIntervalMs ?? 5000,
      reconcileIntervalMs: opts.reconcileIntervalMs ?? 45_000,
      volumeMeterThrottleMs: opts.volumeMeterThrottleMs ?? 1000,
      deadStreamTimeoutMs: opts.deadStreamTimeoutMs ?? 45_000,
      wasapiBounceCooldownMs: opts.wasapiBounceCooldownMs ?? 30_000,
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
      await this.obs.call('SetCurrentProgramScene', { sceneName: UNIVERSAL_SCENE_NAME });
    }
    return UNIVERSAL_SCENE_NAME;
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
    this.obs.on('ConnectionClosed', () => {
      this.stopStatsPolling();
      this.connected = false;
      this.lastStatusSyncMs = 0;
      this.lastAudioSyncMs = 0;
      this.replayBufferActive = false;
      this.recordingActive = false;
      this.streamingActive = false;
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
      const active = Boolean(data?.outputActive);
      this.recordingActive = active;
      const outputPath = data?.outputPath ? String(data.outputPath) : null;
      if (active) {
        if (this.currentRecordingStartedAtMs === null) {
          // New recording. Latch segment eligibility NOW: stopFullMatch() flips this.mode back to replay
          // before OBS reports STOPPED, which used to drop the final file (it never reached Sessions).
          // (recordingActive can't be used here: StartRecord callers set it true before this event.)
          this.recordingSegmentEligible = this.mode === 'full_match' || this.mode === 'session_continuous';
        }
        if (outputPath) {
          this.currentRecordingPath = outputPath;
        }
        if (this.currentRecordingStartedAtMs === null) {
          this.currentRecordingStartedAtMs = Date.now();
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
          void this.emitSegmentFromPath(finalPath, startedMs);
        }
      } else {
        this.currentRecordingPath = null;
        this.currentRecordingStartedAtMs = null;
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
          void this.emitSegmentFromPath(completedPath, prevStartedMs);
        }
      }
      if (nextPath) {
        this.currentRecordingPath = nextPath;
        this.currentRecordingStartedAtMs = Date.now();
      }
    });

    this.obs.on('StreamStateChanged', (data) => {
      this.streamingActive = Boolean(data?.outputActive);
      if (!this.streamingActive) {
        this.streamTarget = null;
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
          const warnMsg = `${entry.name} (${entry.sourceName}) silent at -inf dB for >=${timeoutSec}s; bouncing WASAPI target.`;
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

  private async emitSegmentFromPath(filePath: string, startedAtMs?: number | null): Promise<void> {
    let sizeBytes = 0;
    try {
      if (fs.existsSync(filePath)) {
        sizeBytes = fs.statSync(filePath).size;
      }
    } catch {
      sizeBytes = 0;
    }
    const elapsedSec =
      startedAtMs && Number.isFinite(startedAtMs) && Date.now() > startedAtMs
        ? Number(Math.max(1, (Date.now() - startedAtMs) / 1000).toFixed(1))
        : 0;
    // Defer ffprobe subprocess spawning while a game is actively running; post-game flush probes exact metadata
    if (this.isGameActiveFn?.()) {
      this.emit({
        type: 'segment_created',
        filePath,
        durationSec: elapsedSec,
        sizeBytes,
        game: this.policy.game,
        createdAt: new Date().toISOString(),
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
      game: this.policy.game,
      createdAt: new Date().toISOString(),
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
      obsStats: this.latestStats,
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

      const renderLagPct =
        renderTotalFrames > 0
          ? Number(((renderSkippedFrames / renderTotalFrames) * 100).toFixed(4))
          : 0;
      const encodeLagPct =
        outputTotalFrames > 0
          ? Number(((outputSkippedFrames / outputTotalFrames) * 100).toFixed(4))
          : 0;

      // Astra Section 5 competitive pass/fail gate: < 0.1% render/encode lag
      const lagWarning = renderLagPct >= 0.1 || encodeLagPct >= 0.1;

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
    const reqBase = {
      imageFormat: 'jpg',
      imageWidth: small ? 640 : 800,
      imageHeight: small ? 360 : 450,
      imageCompressionQuality: small ? 55 : 68,
    };
    try {
      const shot = (await this.obs.call('GetSourceScreenshot', {
        sourceName,
        ...reqBase,
      })) as { imageData?: string };
      if (!shot?.imageData) return null;
      const b64 = shot.imageData.replace(/^data:image\/\w+;base64,/, '');
      const buf = Buffer.from(b64, 'base64');
      // If THE FINALS or Valorant WGC returns a tiny blank/splash frame (<8.5 KB), lazily re-bind to live game window (max once/15s)
      if (buf.length < 8500 && (this.policy.game === 'the_finals' || this.policy.game === 'valorant')) {
        const nowMs = Date.now();
        if (nowMs - this.lastWindowRebindAtMs >= 15_000) {
          this.lastWindowRebindAtMs = nowMs;
          if (this.policy.game === 'the_finals') {
            void this.autoBindLiveObsWindow(
              ['THE FINALS WGC Capture', 'Audio - THE FINALS Game'],
              /Discovery(?:-[a-z0-9]+)?\.exe|THE\s*FINALS/i,
            );
          } else {
            void this.autoBindLiveObsWindow(
              ['Valorant WGC Capture', 'Audio - Valorant Game'],
              /VALORANT-Win64-Shipping\.exe/i,
            );
          }
        }
      }
      return buf;
    } catch {
      // Graceful fallback: capture the active OBS program scene if the named input is missing or renamed
      try {
        const cur = (await this.obs.call('GetCurrentProgramScene')) as {
          currentProgramSceneName?: string;
        };
        const fallbackScene = String(cur?.currentProgramSceneName ?? '');
        if (!fallbackScene || fallbackScene === sourceName) return null;
        const shot = (await this.obs.call('GetSourceScreenshot', {
          sourceName: fallbackScene,
          ...reqBase,
        })) as { imageData?: string };
        if (!shot?.imageData) return null;
        const b64 = shot.imageData.replace(/^data:image\/\w+;base64,/, '');
        return Buffer.from(b64, 'base64');
      } catch {
        return null;
      }
    }
  }

  public async enterIdleStandby(): Promise<void> {
    if (!this.connected) return;
    // Manual Universal Capture owns the recording: automatic idle standby must never stop it.
    if (isManualCaptureOwner(this.captureOwner)) return;
    // Only stop OBS outputs that ZeroFrame itself started — NEVER kill a user's manual OBS recording or replay buffer!
    if (this.recordingActive && this.startedRecordingByZeroFrame) {
      try {
        await this.obs.call('StopRecord');
      } catch {
        // ignore
      }
      this.recordingActive = false;
      this.startedRecordingByZeroFrame = false;
    }
    if (this.replayBufferActive && this.startedReplayByZeroFrame) {
      try {
        await this.obs.call('StopReplayBuffer');
      } catch {
        // ignore
      }
      this.replayBufferActive = false;
      this.startedReplayByZeroFrame = false;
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

  public async setVideoSettings(opts: {
    outputWidth: number;
    outputHeight: number;
    fps: number;
    qualityPreset?: CaptureQualityPreset;
    /** Only consulted for `ultra_light_0fps`; false selects the x264 ultrafast fallback. */
    nvencAvailable?: boolean;
  }): Promise<{
    baseWidth: number;
    baseHeight: number;
    outputWidth: number;
    outputHeight: number;
    fps: number;
    qualityPreset?: string;
  }> {
    if (!this.connected) {
      throw new Error('OBS WebSocket is not connected.');
    }
    const ultraPlan =
      opts.qualityPreset === 'ultra_light_0fps'
        ? buildUltraLight0FpsEncoderPlan({ nvencAvailable: opts.nvencAvailable })
        : null;
    if (ultraPlan) {
      opts = { ...opts, fps: ultraPlan.fps };
    }
    const wasReplay = this.replayBufferActive;
    // Ultra-Light is Replay-Buffer-only: a running Full Match recording is stopped and not restarted (no dual-encode).
    const wasRecording = this.recordingActive;
    const restartRecording = wasRecording && !ultraPlan;

    // OBS rejects SetVideoSettings while any output (replay/record) is active
    if (wasReplay) {
      try {
        await this.obs.call('StopReplayBuffer');
      } catch {
        // ignore
      }
    }
    if (wasRecording) {
      try {
        await this.obs.call('StopRecord');
      } catch {
        // ignore
      }
    }
    if (wasReplay || wasRecording) {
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
      const profDir = path.join(
        process.env.APPDATA || '',
        'obs-studio',
        'basic',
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
        if (fs.existsSync(iniPath)) {
          const ini = fs.readFileSync(iniPath, 'utf8');
          fs.writeFileSync(iniPath, applyUltraLightToBasicIni(ini, ultraPlan), 'utf8');
        }
        if (fs.existsSync(profDir)) {
          fs.writeFileSync(
            path.join(profDir, 'recordEncoder.json'),
            JSON.stringify(ultraPlan.settings, null, 2),
            'utf8',
          );
        }
        // Disable OBS Preview (takes effect on next OBS load)
        const obsDir = path.join(process.env.APPDATA || '', 'obs-studio');
        for (const name of ['user.ini', 'global.ini']) {
          const p = path.join(obsDir, name);
          if (fs.existsSync(p)) {
            fs.writeFileSync(p, applyPreviewDisabledToIni(fs.readFileSync(p, 'utf8')), 'utf8');
          }
        }
      } else if (opts.qualityPreset) {
        const vbrMap: Record<string, { bitrate: number; max_bitrate: number }> = {
          compact: { bitrate: 4000, max_bitrate: 5500 },
          balanced: { bitrate: 6500, max_bitrate: 9000 },
          high: { bitrate: 12000, max_bitrate: 16000 },
        };
        const chosen = vbrMap[opts.qualityPreset] ?? vbrMap.balanced;
        const encPath = path.join(profDir, 'recordEncoder.json');
        let encPayload: Record<string, unknown> = {
          rate_control: 'VBR',
          bitrate: chosen.bitrate,
          max_bitrate: chosen.max_bitrate,
          keyint_sec: 2,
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
    if (restartRecording) {
      try {
        await this.obs.call('StartRecord');
        this.recordingActive = true;
      } catch {
        // ignore
      }
    } else if (wasRecording) {
      this.recordingActive = false;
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

  private resolveLocalObsCredentials(): { url: string; password?: string } {
    let url = this.options.wsUrl;
    let password = this.options.wsPassword || undefined;

    // Auto-discover local OBS WebSocket port & password from %APPDATA% when connecting to localhost without an explicit password
    try {
      const appData = process.env.APPDATA;
      if (appData && /^wss?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(url)) {
        const cfgPath = path.join(appData, 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json');
        if (fs.existsSync(cfgPath)) {
          const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
            server_port?: number;
            auth_required?: boolean;
            server_password?: string;
          };
          if (!password && parsed.auth_required && typeof parsed.server_password === 'string' && parsed.server_password.length > 0) {
            password = parsed.server_password;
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

    return { url, password };
  }

  /** Saved preference applied on every (re)connect. */
  private preferredRecordingFormat: RecordingFormat = 'mkv';

  public setPreferredRecordingFormat(format: RecordingFormat): void {
    this.preferredRecordingFormat = format === 'mp4' ? 'mp4' : 'mkv';
  }

  private async writeObsRecordingFormat(format: RecordingFormat): Promise<string | null> {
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

  async connect(): Promise<void> {
    try {
      const creds = this.resolveLocalObsCredentials();
      await this.obs.connect(
        creds.url,
        creds.password,
        {
          rpcVersion: 1,
          eventSubscriptions: EventSubscription.All | EventSubscription.InputVolumeMeters,
        },
      );
      this.connected = true;
      this.lastError = null;

      await this.syncStateFromObs(true);
      await this.pollObsStats();
      this.startStatsPolling();
      if (!this.recordingActive) {
        await this.writeObsRecordingFormat(this.preferredRecordingFormat).catch(() => null);
      }
      this.emit({ type: 'connected', status: this.snapshotStatus() });
    } catch (err) {
      this.stopStatsPolling();
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.stopStatsPolling();
    await this.restoreStreamServiceAfterSrt();
    this.rejectAllPendingSaves('Controller disconnecting from OBS.');
    try {
      await this.obs.disconnect();
    } catch {
      // Ignore already-closed socket
    }
    this.connected = false;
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
        } catch {
          this.recordingActive = false;
        }
        try {
          const stream = await this.obs.call('GetStreamStatus');
          this.streamingActive = Boolean(stream?.outputActive);
        } catch {
          this.streamingActive = false;
        }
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
            entry.status = 'error';
            entry.warnings = [
              `${spec.name} source missing in active OBS scene (verify WASAPI Application Audio Capture / Mic source).`,
            ];
            continue;
          }
          entry.sourceName = matched.name;
          try {
            const muteResp = await this.obs.call('GetInputMute', { inputName: matched.name });
            entry.muted = Boolean(muteResp?.inputMuted);
            if (entry.muted) {
              entry.status = 'warning';
              entry.warnings = [`${spec.name} (${matched.name}) is muted.`];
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

  async getStatus(opts?: { forceRefresh?: boolean }): Promise<CaptureStatus> {
    if (this.connected) {
      const stale =
        opts?.forceRefresh ||
        this.lastStatusSyncMs === 0 ||
        Date.now() - this.lastStatusSyncMs >= this.options.reconcileIntervalMs;
      if (stale) {
        await this.syncStateFromObs(Boolean(opts?.forceRefresh));
      }
    }
    return this.snapshotStatus();
  }

  async setMode(mode: CaptureMode): Promise<CaptureStatus> {
    this.mode = mode;
    if (this.connected) {
      if (mode === 'competitive_replay') {
        // Zero continuous disk writes in Competitive Replay mode; arm 120s RAM Replay Buffer only
        if (this.recordingActive) {
          try {
            await this.obs.call('StopRecord');
            this.recordingActive = false;
            this.startedRecordingByZeroFrame = false;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.lastError = msg;
            await this.syncStateFromObs(true).catch(() => {});
            this.emit({ type: 'capture_error', action: 'StopRecord', message: msg });
          }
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
        // Re-sync actual OBS recording state first so pre-existing manual recordings never cause StartRecord to throw (B2)
        try {
          const recState = await this.obs.call('GetRecordStatus');
          this.recordingActive = Boolean(recState?.outputActive);
        } catch {
          // keep cached state if query fails
        }
        if (!this.recordingActive) {
          try {
            await this.obs.call('StartRecord');
            this.recordingActive = true;
            this.startedRecordingByZeroFrame = true;
            this.lastError = null;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/already\s+active|already\s+running/i.test(msg)) {
              this.recordingActive = true;
            } else {
              this.lastError = msg;
              this.recordingActive = false;
              this.emit({ type: 'capture_error', action: 'StartRecord', message: msg });
            }
          }
        }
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
    if (this.startedRecordingByZeroFrame && this.recordingActive) {
      try {
        await this.obs.call('StopRecord');
      } catch {
        // ignore if already stopped
      }
      this.recordingActive = false;
      this.startedRecordingByZeroFrame = false;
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

  async saveReplay(opts?: { reason?: string; trimSec?: number }): Promise<SavedReplayResult> {
    if (!this.connected) {
      throw new Error('OBS WebSocket is not connected.');
    }
    const reason = opts?.reason ?? 'manual';
    const requestedAt = new Date().toISOString();
    this.emit({ type: 'replay_saving', reason, requestedAt });

    if (!this.replayBufferActive) {
      await this.obs.call('StartReplayBuffer');
      this.replayBufferActive = true;
      this.startedReplayByZeroFrame = true;
    }

    const startedAtMs = Date.now();
    const completionPromise = new Promise<SavedReplayResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pendingReplaySaves.findIndex((p) => p.startedAtMs === startedAtMs);
        if (idx >= 0) this.pendingReplaySaves.splice(idx, 1);
        reject(
          new Error(
            `Timed out after ${this.options.saveTimeoutMs}ms waiting for OBS ReplayBufferSaved event.`,
          ),
        );
      }, this.options.saveTimeoutMs);

      this.pendingReplaySaves.push({
        resolve,
        reject,
        startedAtMs,
        reason,
        trimSec: opts?.trimSec,
        timer,
      });
    });

    try {
      // Trigger save — do NOT treat command-ack as saved file; await ReplayBufferSaved event!
      await this.obs.call('SaveReplayBuffer');
    } catch (err) {
      const idx = this.pendingReplaySaves.findIndex((p) => p.startedAtMs === startedAtMs);
      if (idx >= 0) {
        const [removed] = this.pendingReplaySaves.splice(idx, 1);
        clearTimeout(removed.timer);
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
        if (desiredProfile && currentProfileName !== desiredProfile) {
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

      if (!matchedSceneInCurrent) {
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
          await this.obs.call('SetCurrentProgramScene', { sceneName: matchedSceneInCurrent });
        } catch {
          // Scene may already be active or still settling
        }
      }

      // 3b. Ensure game capture sources are unlocked & auto-fit to the live OBS canvas (fixes QHD/4K zoom-crop)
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
  private async autoBindLiveObsWindow(inputNames: string[], pattern: RegExp): Promise<void> {
    if (!this.connected) return;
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
        }
      } catch {
        // Non-fatal if OBS socket doesn't expose property list or input isn't in active collection
      }
    }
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
      ? ['One or more isolated audio sources are missing or silent in Track 1 Mix.']
      : [];

    const overallStatus = hasError ? 'error' : hasWarn ? 'degraded' : 'healthy';

    return {
      sampleRateHz: 48000,
      overallStatus,
      tracks,
      warnings: [...stemWarnings, ...mix.warnings],
    };
  }

  async getAudioHealth(opts?: { forceRefresh?: boolean }): Promise<AudioHealthReport> {
    if (this.connected) {
      const stale =
        opts?.forceRefresh ||
        this.lastAudioSyncMs === 0 ||
        Date.now() - this.lastAudioSyncMs >= this.options.reconcileIntervalMs;
      if (stale) {
        await this.refreshAudioInputsFromObs(Boolean(opts?.forceRefresh));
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
              inputSettings: {},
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

  /** Apply device, transform and visibility of the webcam overlay on the current OBS scene. */
  public async applyWebcamOverlay(
    cfg: WebcamConfig,
    opts: { canvas?: { width: number; height: number } } = {},
  ): Promise<boolean> {
    if (!this.connected) return false;
    const sceneName = await this.currentSceneName();
    const wantOn = cfg.enabled && Boolean(cfg.deviceName);
    let itemId = await this.findSceneItemId(sceneName, WEBCAM_SOURCE_NAME);
    if (itemId === null && !wantOn) return true;

    let deviceId = cfg.deviceName ?? '';
    if (cfg.deviceName) {
      const devices = await this.listObsVideoDevices();
      const hit = devices.find((d) => d.id === cfg.deviceName || d.name === cfg.deviceName);
      if (hit) deviceId = hit.id;
    }
    const settings = deviceId ? { video_device_id: deviceId } : {};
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
