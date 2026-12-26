import type {
  AudioHealthReport,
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
import type {
  CaptureBackend,
  CaptureBackendEvent,
  CaptureEventListener,
  PlayerFolderStore,
  PlayerSetupStore,
  RecordHealth,
} from './backend.js';
import type { WebcamConfig } from '../services/webcamOverlay.js';
import type { VideoSettingsRequest } from './obsBackend.js';

export interface ResilientBackendOptions {
  primary: CaptureBackend;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  backoffMultiplier?: number;
  initialMode?: CaptureMode;
  initialGame?: GameId;
}

const NOT_CONNECTED =
  'OBS cannot be reached. Start OBS, or switch on its WebSocket server (Tools > WebSocket Server Settings).';
const WRONG_PASSWORD =
  'OBS did not accept the password. Copy it from OBS (Tools > WebSocket Server Settings > Show Connect Info).';

/** What the player reads instead of a network error. Texts that are already plain stay as they are. */
export function plainObsError(raw: string): string {
  if (!raw.trim() || /ECONNREFUSED/i.test(raw)) return NOT_CONNECTED;
  if (/authenticat/i.test(raw)) return WRONG_PASSWORD;
  if (/ECONNRESET|socket hang up|EPIPE/i.test(raw)) return 'OBS closed the connection. ZeroFrame keeps trying.';
  if (/ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT/i.test(raw)) {
    return 'OBS cannot be reached at the saved address.';
  }
  if (/^No answer from OBS WebSocket/i.test(raw)) return 'OBS does not answer. Restart OBS.';
  return raw;
}

/**
 * Resilient hot-reconnecting CaptureBackend proxy.
 * Allows ZeroFrame daemon to boot before OBS launches, exposing clean `connected: false`
 * + `reconnecting: true` telemetry while retrying `obs-websocket` on exponential backoff
 * (default 2s -> 4s -> 8s -> 10s cap) and automatically syncing desired game profile &
 * capture mode the instant OBS attaches — or re-arming backoff if OBS restarts mid-session.
 */
export class ResilientBackendProxy implements CaptureBackend {
  private readonly primary: CaptureBackend;
  private readonly initialRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly backoffMultiplier: number;
  private readonly listeners = new Set<CaptureEventListener>();
  private readonly unsubscribePrimary: () => void;

  private primaryConnected = false;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectInFlight = false;
  private connectAttempt: Promise<boolean> | null = null;
  private reconnectAttempt = 0;
  private lastReconnectError: string | null = null;
  /** The technical text of the last failed attempt, so the log gets each one once and not every 10 seconds. */
  private lastLoggedError: string | null = null;
  private disconnectEmitted = false;

  private desiredMode: CaptureMode | null = null;
  private desiredGame: { game: GameId; captureMethodOverride?: CaptureMethod } | null = null;

  constructor(opts: ResilientBackendOptions) {
    this.primary = opts.primary;
    this.initialRetryDelayMs = Math.max(10, opts.initialRetryDelayMs ?? 2000);
    this.maxRetryDelayMs = Math.max(this.initialRetryDelayMs, opts.maxRetryDelayMs ?? 10_000);
    this.backoffMultiplier = Math.max(1.2, opts.backoffMultiplier ?? 2);
    if (opts.initialMode) this.desiredMode = opts.initialMode;
    if (opts.initialGame) this.desiredGame = { game: opts.initialGame };

    this.unsubscribePrimary = this.primary.onEvent((event) => {
      if (event.type === 'connected') {
        this.primaryConnected = true;
        this.disconnectEmitted = false;
        this.clearReconnectTimer();
        this.reconnectAttempt = 0;
        this.lastReconnectError = null;
        this.emit({
          type: 'connected',
          status: this.enrichStatus(event.status),
        });
        return;
      }

      if (event.type === 'disconnected') {
        this.primaryConnected = false;
        // Emit at most ONE disconnect event per episode; reset only after OBS reconnects.
        if (!this.disconnectEmitted) {
          this.disconnectEmitted = true;
          this.emit(event);
        }
        if (!this.stopped) {
          this.scheduleReconnect();
        }
        return;
      }

      if (event.type === 'mode_changed') {
        this.emit({
          type: 'mode_changed',
          mode: event.mode,
          status: this.enrichStatus(event.status),
        });
        return;
      }

      if (event.type === 'stream_changed') {
        this.emit({
          type: 'stream_changed',
          streamingActive: event.streamingActive,
          status: this.enrichStatus(event.status),
        });
        return;
      }

      this.emit(event);
    });
  }

  private emit(event: CaptureBackendEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener errors
      }
    }
  }

  onEvent(listener: CaptureEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private enrichStatus(base: CaptureStatus): CaptureStatus {
    const isReconnecting = !this.primaryConnected && !this.stopped && this.reconnectTimer !== null;
    return {
      ...base,
      connected: this.primaryConnected && base.connected,
      reconnecting: isReconnecting || this.reconnectInFlight,
      reconnectAttempt: this.reconnectAttempt,
      lastError:
        this.primaryConnected
          ? base.lastError
          : this.lastReconnectError ?? (base.lastError ? plainObsError(base.lastError) : base.lastError),
    };
  }

  /** OBS runs and answers, but refuses the password: the last attempt ended there. */
  public isPasswordRefused(): boolean {
    return !this.primaryConnected && this.lastReconnectError === WRONG_PASSWORD;
  }

  private computeNextDelayMs(attempt: number): number {
    const raw = this.initialRetryDelayMs * Math.pow(this.backoffMultiplier, Math.max(0, attempt));
    return Math.min(this.maxRetryDelayMs, Math.round(raw));
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.primaryConnected || this.reconnectTimer !== null) {
      return;
    }
    const delayMs = this.computeNextDelayMs(this.reconnectAttempt);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.tryReconnectOnce();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  /**
   * Attempts a single hot-reconnect to the primary backend.
   * Safe to invoke manually in tests or via timer backoff.
   */
  async tryReconnectOnce(): Promise<boolean> {
    if (this.stopped) return false;
    if (this.primaryConnected) return true;
    if (this.reconnectInFlight) return false;
    this.reconnectAttempt += 1;
    return this.attemptConnect();
  }

  /** One connect attempt at a time: the retry timer, a manual reconnect and boot can all ask for one. */
  private attemptConnect(): Promise<boolean> {
    if (this.connectAttempt) return this.connectAttempt;
    this.reconnectInFlight = true;
    const run = (async () => {
      try {
        await this.primary.connect();
      } catch (err) {
        this.primaryConnected = false;
        const raw = err instanceof Error ? err.message : String(err);
        if (raw !== this.lastLoggedError) {
          this.lastLoggedError = raw;
          console.warn(`[ZeroFrame][OBS] Connection failed: ${raw || 'no reason given'}`);
        }
        this.lastReconnectError = plainObsError(raw);
        return false;
      }
      this.primaryConnected = true;
      this.disconnectEmitted = false;
      this.lastLoggedError = null;
      this.lastReconnectError = null;
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();
      await this.syncDesiredState();
      return this.primaryConnected;
    })().finally(() => {
      this.reconnectInFlight = false;
      this.connectAttempt = null;
      if (!this.primaryConnected && !this.stopped) this.scheduleReconnect();
    });
    this.connectAttempt = run;
    return run;
  }

  /**
   * Applies what was requested while OBS was offline. v9.0.0: a recording mode is only REMEMBERED here, never
   * started. Whether to record is decided by the controller (is a match running?), so an OBS restart in the
   * main menu no longer starts filming menus. A failed sync step never marks a working connection as offline.
   */
  private async syncDesiredState(): Promise<void> {
    if (this.desiredGame) {
      try {
        await this.primary.switchGameProfile(
          this.desiredGame.game,
          this.desiredGame.captureMethodOverride,
        );
      } catch {
        // The controller re-applies the game profile when the next match starts.
      }
    }
    if (!this.desiredMode) return;
    try {
      if (this.desiredMode !== 'competitive_replay' && typeof this.primary.setModePreference === 'function') {
        this.primary.setModePreference(this.desiredMode);
      } else {
        await this.primary.setMode(this.desiredMode);
      }
    } catch {
      // Reported by the backend itself through capture_error.
    }
  }

  public async captureSourceScreenshot(
    sourceName = 'OW2 Game Capture',
    small = false,
  ): Promise<Buffer | null> {
    const p = this.primary as CaptureBackend & {
      captureSourceScreenshot?: (s?: string, sm?: boolean) => Promise<Buffer | null>;
    };
    if (typeof p.captureSourceScreenshot === 'function') {
      return p.captureSourceScreenshot(sourceName, small);
    }
    return null;
  }

  /** v8.7.0: re-bind the active game's OBS capture (OW2 refresh → WGC fallback; Valorant/FINALS window rebind). */
  public async rebindActiveGameCapture(
    game?: GameId,
    opts?: { preferWgc?: boolean },
  ): Promise<{ rebound: boolean; switchedToWgc: boolean; reason: string }> {
    const p = this.primary as CaptureBackend & {
      rebindActiveGameCapture?: (
        g?: GameId,
        o?: { preferWgc?: boolean },
      ) => Promise<{ rebound: boolean; switchedToWgc: boolean; reason: string }>;
    };
    if (typeof p.rebindActiveGameCapture === 'function') {
      return p.rebindActiveGameCapture(game, opts);
    }
    return { rebound: false, switchedToWgc: false, reason: 'Backend does not support capture rebind.' };
  }

  /** v8.7.0: honest live webcam state — pure in-memory read on the OBS backend (0 OBS calls). */
  public getWebcamSceneState(): { connected: boolean; sceneEnabled: boolean; actuallyActive: boolean } {
    const p = this.primary as CaptureBackend & {
      getWebcamSceneState?: () => { connected: boolean; sceneEnabled: boolean; actuallyActive: boolean };
    };
    if (typeof p.getWebcamSceneState === 'function') {
      return p.getWebcamSceneState();
    }
    return { connected: false, sceneEnabled: false, actuallyActive: false };
  }

  public async enterIdleStandby(): Promise<void> {
    await this.primary.enterIdleStandby?.();
  }

  // ---- v9.0.0: recording truth + verified stop (used by the controller's recording supervisor) ----------------
  public async getRecordHealth(): Promise<RecordHealth | null> {
    if (!this.primaryConnected) return null;
    if (typeof this.primary.getRecordHealth === 'function') return this.primary.getRecordHealth();
    const st = await this.primary.getStatus();
    return { active: st.recordingActive, paused: false, bytes: null, owned: true };
  }

  public async stopOwnedRecording(): Promise<boolean> {
    if (typeof this.primary.stopOwnedRecording === 'function') return this.primary.stopOwnedRecording();
    await this.enterIdleStandby();
    return !(await this.primary.getStatus()).recordingActive;
  }

  public async syncRecordDirectory(dir: string): Promise<boolean> {
    return (await this.primary.syncRecordDirectory?.(dir)) ?? false;
  }

  public usePlayerFolderStore(store: PlayerFolderStore): void {
    this.primary.usePlayerFolderStore?.(store);
  }

  public usePlayerSetupStore(store: PlayerSetupStore): void {
    this.primary.usePlayerSetupStore?.(store);
  }

  public async switchToNextEncoder(available: string[] | null): Promise<string | null> {
    return (await this.primary.switchToNextEncoder?.(available)) ?? null;
  }

  public claimRecordingOwnership(info?: { path?: string | null; startedAtMs?: number | null; owned?: boolean }): void {
    this.primary.claimRecordingOwnership?.(info);
  }

  public isCurrentRecordingOurs(): boolean | null {
    return this.primary.isCurrentRecordingOurs?.() ?? null;
  }

  public getCurrentRecordingPath(): string | null {
    return this.primary.getCurrentRecordingPath?.() ?? null;
  }

  public setModePreference(mode: CaptureMode): void {
    this.desiredMode = mode;
    this.primary.setModePreference?.(mode);
  }

  public async startRecordOnly(): Promise<CaptureStatus> {
    if (typeof this.primary.startRecordOnly !== 'function') return this.setMode('full_match');
    return this.enrichStatus(await this.primary.startRecordOnly());
  }

  public async stopRecordOnly(): Promise<CaptureStatus> {
    if (typeof this.primary.stopRecordOnly !== 'function') {
      await this.enterIdleStandby();
      return this.getStatus();
    }
    return this.enrichStatus(await this.primary.stopRecordOnly());
  }

  public setGameActiveProvider(fn: () => boolean): void {
    const p = this.primary as CaptureBackend & { setGameActiveProvider?: (f: () => boolean) => void };
    if (typeof p.setGameActiveProvider === 'function') {
      p.setGameActiveProvider(fn);
    }
  }

  public getAudioRepairLog(): Array<{
    timestamp: string;
    track: number;
    inputName: string;
    succeeded: boolean;
  }> {
    const p = this.primary as CaptureBackend & {
      getAudioRepairLog?: () => Array<{
        timestamp: string;
        track: number;
        inputName: string;
        succeeded: boolean;
      }>;
    };
    return typeof p.getAudioRepairLog === 'function' ? p.getAudioRepairLog() : [];
  }

  public async setRecordingFormat(format: RecordingFormat): Promise<RecordingFormatResult> {
    const p = this.primary as CaptureBackend;
    if (typeof p.setRecordingFormat === 'function') {
      return p.setRecordingFormat(format);
    }
    return {
      ok: true,
      format,
      appliedToObs: false,
      note: 'Capture backend does not manage OBS recording format; preference saved.',
    };
  }

  public async getVideoSettings(): Promise<{
    baseWidth: number;
    baseHeight: number;
    outputWidth: number;
    outputHeight: number;
    fps: number;
  }> {
    const p = this.primary as CaptureBackend & {
      getVideoSettings?: () => Promise<{
        baseWidth: number;
        baseHeight: number;
        outputWidth: number;
        outputHeight: number;
        fps: number;
      }>;
    };
    if (typeof p.getVideoSettings === 'function') {
      return p.getVideoSettings();
    }
    return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fps: 60 };
  }

  public getPendingVideoSettings(): VideoSettingsRequest | null {
    const p = this.primary as CaptureBackend & { getPendingVideoSettings?: () => VideoSettingsRequest | null };
    return p.getPendingVideoSettings?.() ?? null;
  }

  public async setVideoSettings(opts: {
    outputWidth: number;
    outputHeight: number;
    fps: number;
    qualityPreset?: 'compact' | 'balanced' | 'high' | 'ultra_light_0fps';
  }): Promise<{
    baseWidth: number;
    baseHeight: number;
    outputWidth: number;
    outputHeight: number;
    fps: number;
    qualityPreset?: string;
    deferred?: boolean;
  }> {
    const p = this.primary as CaptureBackend & {
      setVideoSettings?: (o: {
        outputWidth: number;
        outputHeight: number;
        fps: number;
        qualityPreset?: 'compact' | 'balanced' | 'high' | 'ultra_light_0fps';
      }) => Promise<{
        baseWidth: number;
        baseHeight: number;
        outputWidth: number;
        outputHeight: number;
        fps: number;
        qualityPreset?: string;
      }>;
    };
    if (typeof p.setVideoSettings === 'function') {
      return p.setVideoSettings(opts);
    }
    return {
      baseWidth: 1920,
      baseHeight: 1080,
      outputWidth: opts.outputWidth,
      outputHeight: opts.outputHeight,
      fps: opts.fps,
      qualityPreset: opts.qualityPreset,
    };
  }

  public async autoFitGameCaptureItems(targetSceneName?: string): Promise<number> {
    const p = this.primary as CaptureBackend & {
      autoFitGameCaptureItems?: (sceneName?: string) => Promise<number>;
    };
    if (typeof p.autoFitGameCaptureItems === 'function') {
      return p.autoFitGameCaptureItems(targetSceneName);
    }
    return 0;
  }

  public async ensureBrowserSourceOverlay(opts: {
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
    const target = this.primary as CaptureBackend & {
      ensureBrowserSourceOverlay?: (o: typeof opts) => Promise<{
        ok: boolean;
        action: 'created' | 'updated';
        sceneName: string;
        sourceName: string;
        url: string;
        width: number;
        height: number;
      }>;
    };
    if (typeof target.ensureBrowserSourceOverlay === 'function') {
      return target.ensureBrowserSourceOverlay(opts);
    }
    throw new Error('Active capture backend does not support OBS Browser Source provisioning.');
  }

  public async setBrowserSourceOverlayVisible(
    visible: boolean,
    sourceName?: string,
  ): Promise<boolean> {
    const target = this.primary as CaptureBackend & {
      setBrowserSourceOverlayVisible?: (v: boolean, s?: string) => Promise<boolean>;
    };
    if (typeof target.setBrowserSourceOverlayVisible === 'function') {
      return target.setBrowserSourceOverlayVisible(visible, sourceName);
    }
    return false;
  }

  public async applyUniversalSource(opts: {
    mode: string;
    captureMethod: 'wgc' | 'display';
    processName?: string;
    windowTitle?: string;
    monitorId?: string;
  }): Promise<void> {
    const target = this.primary as CaptureBackend & {
      applyUniversalSource?: (o: typeof opts) => Promise<void>;
    };
    if (typeof target.applyUniversalSource === 'function') {
      await target.applyUniversalSource(opts);
    }
  }

  public getCaptureOwner(): 'none' | 'automatic_game' | 'manual_universal_window' | 'manual_universal_display' {
    const t = this.primary as unknown as { getCaptureOwner?: () => 'none' | 'automatic_game' | 'manual_universal_window' | 'manual_universal_display' };
    return typeof t.getCaptureOwner === 'function' ? t.getCaptureOwner() : 'none';
  }

  public acquireManualCaptureOwner(owner: 'manual_universal_window' | 'manual_universal_display'): void {
    const t = this.primary as unknown as { acquireManualCaptureOwner?: (o: typeof owner) => void };
    if (typeof t.acquireManualCaptureOwner === 'function') t.acquireManualCaptureOwner(owner);
  }

  public async releaseManualCaptureOwner(): Promise<void> {
    const t = this.primary as unknown as { releaseManualCaptureOwner?: () => Promise<void> };
    if (typeof t.releaseManualCaptureOwner === 'function') await t.releaseManualCaptureOwner();
  }

  public async shareStreamEncoderForRecording(): Promise<boolean> {
    const t = this.primary as unknown as { shareStreamEncoderForRecording?: () => Promise<boolean> };
    return typeof t.shareStreamEncoderForRecording === 'function' ? t.shareStreamEncoderForRecording() : false;
  }

  public async restoreRecordingEncoder(): Promise<void> {
    const t = this.primary as unknown as { restoreRecordingEncoder?: () => Promise<void> };
    if (typeof t.restoreRecordingEncoder === 'function') await t.restoreRecordingEncoder();
  }

  public async listDisplays(): Promise<Array<{ id: string; name: string; primary: boolean }>> {
    const target = this.primary as CaptureBackend & {
      listDisplays?: () => Promise<Array<{ id: string; name: string; primary: boolean }>>;
    };
    return typeof target.listDisplays === 'function' ? target.listDisplays() : [];
  }

  public async getPreviewFrame(target: 'program' | 'webcam', width?: number): Promise<Buffer | null> {
    const t = this.primary as CaptureBackend & {
      getPreviewFrame?: (x: 'program' | 'webcam', w?: number) => Promise<Buffer | null>;
    };
    return typeof t.getPreviewFrame === 'function' ? t.getPreviewFrame(target, width) : null;
  }

  public async listObsVideoDevices(): Promise<Array<{ name: string; id: string }>> {
    const target = this.primary as CaptureBackend & {
      listObsVideoDevices?: () => Promise<Array<{ name: string; id: string }>>;
    };
    if (typeof target.listObsVideoDevices === 'function') {
      return target.listObsVideoDevices();
    }
    return [];
  }

  public async applyWebcamOverlay(
    cfg: WebcamConfig,
    opts?: { canvas?: { width: number; height: number } },
  ): Promise<boolean> {
    const target = this.primary as CaptureBackend & {
      applyWebcamOverlay?: (c: WebcamConfig, o?: { canvas?: { width: number; height: number } }) => Promise<boolean>;
    };
    if (typeof target.applyWebcamOverlay === 'function') {
      return target.applyWebcamOverlay(cfg, opts);
    }
    return false;
  }

  public async openWebcamObsPreview(): Promise<{ ok: boolean; error?: string }> {
    return (
      (this.primary as { openWebcamObsPreview?: () => Promise<{ ok: boolean; error?: string }> })
        .openWebcamObsPreview?.() ??
      Promise.resolve({ ok: false, error: 'OBS backend unavailable.' })
    );
  }

  public async restoreUserSetup(): Promise<boolean> {
    return (await this.primary.restoreUserSetup?.()) ?? true;
  }

  public async stopZeroFrameStartedOutputs(): Promise<void> {
    const target = this.primary as CaptureBackend & {
      stopZeroFrameStartedOutputs?: () => Promise<void>;
    };
    if (typeof target.stopZeroFrameStartedOutputs === 'function') {
      await target.stopZeroFrameStartedOutputs();
    }
  }

  public async reconnectNow(wsUrl?: string, wsPassword?: string): Promise<CaptureStatus> {
    const updatable = this.primary as CaptureBackend & {
      updateConnectionSettings?: (u?: string, p?: string) => void;
    };
    if (typeof updatable.updateConnectionSettings === 'function') {
      updatable.updateConnectionSettings(wsUrl, wsPassword);
    }
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    try {
      await this.primary.disconnect();
    } catch {
      // ignore
    }
    this.primaryConnected = false;
    // An attempt that was already running used the old address/password; let it end before trying the new one.
    if (this.connectAttempt) await this.connectAttempt.catch(() => false);
    if (!this.primaryConnected) await this.connect();
    return this.getStatus();
  }

  async connect(): Promise<void> {
    this.stopped = false;
    this.reconnectAttempt = 0;
    await this.attemptConnect();
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    this.clearReconnectTimer();
    this.unsubscribePrimary();
    this.primaryConnected = false;
    await this.primary.disconnect();
  }

  async getStatus(opts?: { maxWaitMs?: number }): Promise<CaptureStatus> {
    const base = await this.primary.getStatus(opts);
    return this.enrichStatus(base);
  }

  async setMode(mode: CaptureMode): Promise<CaptureStatus> {
    this.desiredMode = mode;
    const base = await this.primary.setMode(mode);
    return this.enrichStatus(base);
  }

  async saveReplay(opts?: { reason?: string; trimSec?: number }): Promise<SavedReplayResult> {
    if (!this.primaryConnected) {
      const reconnected = await this.tryReconnectOnce();
      if (!reconnected) {
        throw new Error(this.lastReconnectError ?? NOT_CONNECTED);
      }
    }
    return this.primary.saveReplay(opts);
  }

  async startFullMatch(opts?: { game?: GameId }): Promise<CaptureStatus> {
    if (opts?.game) {
      this.desiredGame = { game: opts.game };
    }
    this.desiredMode = 'full_match';
    const base = await this.primary.startFullMatch(opts);
    return this.enrichStatus(base);
  }

  async stopFullMatch(): Promise<CaptureStatus> {
    this.desiredMode = 'competitive_replay';
    const base = await this.primary.stopFullMatch();
    return this.enrichStatus(base);
  }

  async switchGameProfile(
    game: GameId,
    captureMethodOverride?: CaptureMethod,
  ): Promise<GameProfilePolicy> {
    this.desiredGame = { game, captureMethodOverride };
    return this.primary.switchGameProfile(game, captureMethodOverride);
  }

  async getAudioHealth(opts?: { maxWaitMs?: number }): Promise<AudioHealthReport> {
    return this.primary.getAudioHealth(opts);
  }

  async getObsStats(): Promise<ObsTelemetryStats | null> {
    if (!this.primaryConnected || !this.primary.getObsStats) {
      return null;
    }
    return this.primary.getObsStats();
  }

  getLiveDiscordCorrelation(windowMs?: number) {
    if (!this.primaryConnected || !this.primary.getLiveDiscordCorrelation) {
      return { correlated: false, peakDb: null, baselineDb: null, deltaDb: null, sampleCount: 0 };
    }
    return this.primary.getLiveDiscordCorrelation(windowMs);
  }

  async startStream(opts?: StreamStartOptions): Promise<CaptureStatus> {
    if (!this.primaryConnected) {
      const reconnected = await this.tryReconnectOnce();
      if (!reconnected) {
        throw new Error(this.lastReconnectError ?? NOT_CONNECTED);
      }
    }
    const base = await this.primary.startStream(opts);
    return this.enrichStatus(base);
  }

  async stopStream(): Promise<CaptureStatus> {
    const base = await this.primary.stopStream();
    return this.enrichStatus(base);
  }
}
