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
} from './backend.js';
import type { WebcamConfig } from '../services/webcamOverlay.js';

export interface ResilientBackendOptions {
  primary: CaptureBackend;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  backoffMultiplier?: number;
  initialMode?: CaptureMode;
  initialGame?: GameId;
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
  private reconnectAttempt = 0;
  private lastReconnectError: string | null = null;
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
          : this.lastReconnectError ?? base.lastError,
    };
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

    this.reconnectInFlight = true;
    this.reconnectAttempt += 1;

    try {
      await this.primary.connect();
      this.primaryConnected = true;
      this.disconnectEmitted = false;
      this.lastReconnectError = null;
      this.reconnectAttempt = 0;
      this.clearReconnectTimer();

      // Sync any desired profile / capture mode changes requested while OBS was offline
      if (this.desiredGame) {
        await this.primary.switchGameProfile(
          this.desiredGame.game,
          this.desiredGame.captureMethodOverride,
        );
      }
      if (this.desiredMode) {
        await this.primary.setMode(this.desiredMode);
      }
      return true;
    } catch (err) {
      this.primaryConnected = false;
      this.lastReconnectError = err instanceof Error ? err.message : String(err);
      if (!this.stopped) {
        this.scheduleReconnect();
      }
      return false;
    } finally {
      this.reconnectInFlight = false;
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

  public async enterIdleStandby(): Promise<void> {
    const p = this.primary as CaptureBackend & { enterIdleStandby?: () => Promise<void> };
    if (typeof p.enterIdleStandby === 'function') {
      await p.enterIdleStandby();
    }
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
    await this.connect();
    return this.getStatus();
  }

  async connect(): Promise<void> {
    this.stopped = false;
    this.reconnectAttempt = 0;
    try {
      await this.primary.connect();
      this.primaryConnected = true;
      this.disconnectEmitted = false;
      this.lastReconnectError = null;
      if (this.desiredGame) {
        await this.primary.switchGameProfile(
          this.desiredGame.game,
          this.desiredGame.captureMethodOverride,
        );
      }
      if (this.desiredMode) {
        await this.primary.setMode(this.desiredMode);
      }
    } catch (err) {
      this.primaryConnected = false;
      this.lastReconnectError = err instanceof Error ? err.message : String(err);
      this.scheduleReconnect();
    }
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    this.clearReconnectTimer();
    this.unsubscribePrimary();
    this.primaryConnected = false;
    await this.primary.disconnect();
  }

  async getStatus(): Promise<CaptureStatus> {
    const base = await this.primary.getStatus();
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
        throw new Error(
          `OBS WebSocket is offline (auto-reconnect attempt #${this.reconnectAttempt}: ${this.lastReconnectError ?? 'unreachable'}).`,
        );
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

  async getAudioHealth(): Promise<AudioHealthReport> {
    return this.primary.getAudioHealth();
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
        throw new Error('Cannot start stream while OBS WebSocket is offline.');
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
