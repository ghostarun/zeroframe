import path from 'node:path';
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
  type RecordHealth,
  resolveGameProfilePolicy,
} from './backend.js';

export interface MockBackendOptions {
  clipsDir?: string;
  replaySeconds?: number;
  initialGame?: GameId;
  initialMode?: CaptureMode;
  simulatedSaveLatencyMs?: number;
}

/**
 * Full-fidelity MockBackend implementing CaptureBackend.
 * Automatically used in tests or when stock Portable OBS is not yet running,
 * enabling immediate Clip Studio, API, and workflow verification.
 */
export class MockCaptureBackend implements CaptureBackend {
  private readonly listeners = new Set<CaptureEventListener>();
  private readonly clipsDir: string;
  private readonly replaySeconds: number;
  private readonly simulatedSaveLatencyMs: number;

  private connected = false;
  private mode: CaptureMode;
  private policy: GameProfilePolicy;
  private replayBufferActive = false;
  private recordingActive = false;
  private streamingActive = false;
  private streamTarget: StreamTarget | null = null;
  private lastSaveDurationMs: number | null = null;
  private saveCounter = 0;
  private segmentCounter = 0;

  private audioTracks: AudioTrackHealth[] = [
    {
      track: 1,
      name: 'Track 1 Mix',
      sourceName: 'Mix (Game + Discord + Mic)',
      status: 'ok',
      muted: false,
      peakDb: -14.2,
      lastActiveAt: new Date().toISOString(),
      warnings: [],
    },
    {
      track: 2,
      name: 'Track 2 Game',
      sourceName: 'Game Audio (WASAPI)',
      status: 'ok',
      muted: false,
      peakDb: -16.5,
      lastActiveAt: new Date().toISOString(),
      warnings: [],
    },
    {
      track: 3,
      name: 'Track 3 Discord',
      sourceName: 'Discord (WASAPI)',
      status: 'ok',
      muted: false,
      peakDb: -21.8,
      lastActiveAt: new Date().toISOString(),
      warnings: [],
    },
    {
      track: 4,
      name: 'Track 4 Mic',
      sourceName: 'Microphone (48 kHz)',
      status: 'ok',
      muted: false,
      peakDb: -19.1,
      lastActiveAt: new Date().toISOString(),
      warnings: [],
    },
  ];

  constructor(opts: MockBackendOptions = {}) {
    this.clipsDir = opts.clipsDir ?? path.join(process.cwd(), 'mock-clips');
    this.replaySeconds = opts.replaySeconds ?? 120;
    this.simulatedSaveLatencyMs = opts.simulatedSaveLatencyMs ?? 25;
    this.mode = opts.initialMode ?? 'competitive_replay';
    this.policy = resolveGameProfilePolicy(opts.initialGame ?? 'overwatch2');
  }

  private emit(event: CaptureBackendEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures
      }
    }
  }

  onEvent(listener: CaptureEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private snapshotObsStats(): ObsTelemetryStats {
    return {
      activeFps: 60,
      averageFrameTimeMs: 0.42,
      renderSkippedFrames: 0,
      renderTotalFrames: 18000,
      outputSkippedFrames: 0,
      outputTotalFrames: 18000,
      renderLagPct: 0,
      encodeLagPct: 0,
      memoryUsageMb: 184.5,
      cpuUsagePct: 1.1,
      lagWarning: false,
      updatedAt: new Date().toISOString(),
    };
  }

  private snapshotStatus(): CaptureStatus {
    return {
      backendType: 'mock',
      connected: this.connected,
      mode: this.mode,
      game: this.policy.game,
      captureMethod: this.policy.activeCaptureMethod,
      obsProfile: this.policy.obsProfile,
      replayBufferActive: this.replayBufferActive,
      replaySeconds: this.replaySeconds,
      recordingActive: this.recordingActive,
      streamingActive: this.streamingActive,
      streamTarget: this.streamTarget,
      lastSaveDurationMs: this.lastSaveDurationMs,
      activeSessionId: null,
      lastError: null,
      reconnecting: false,
      reconnectAttempt: 0,
      obsStats: this.connected ? this.snapshotObsStats() : null,
    };
  }

  async connect(): Promise<void> {
    this.connected = true;
    this.replayBufferActive = true;
    this.recordingActive = this.mode === 'full_match' || this.mode === 'session_continuous';
    this.emit({ type: 'connected', status: this.snapshotStatus() });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.replayBufferActive = false;
    this.recordingActive = false;
    this.streamingActive = false;
    this.emit({ type: 'disconnected', reason: 'Mock backend disconnected' });
  }

  async getStatus(): Promise<CaptureStatus> {
    return this.snapshotStatus();
  }

  async setMode(mode: CaptureMode): Promise<CaptureStatus> {
    this.mode = mode;
    if (this.connected) {
      this.replayBufferActive = true;
      this.recordingActive = mode === 'full_match' || mode === 'session_continuous';
    }
    const status = this.snapshotStatus();
    this.emit({ type: 'mode_changed', mode, status });
    return status;
  }

  async saveReplay(opts?: { reason?: string; trimSec?: number }): Promise<SavedReplayResult> {
    if (!this.connected) {
      throw new Error('Mock capture backend is not connected.');
    }
    const reason = opts?.reason ?? 'manual';
    const startedAtMs = Date.now();
    this.emit({ type: 'replay_saving', reason, requestedAt: new Date(startedAtMs).toISOString() });

    // Simulate real asynchronous ReplayBufferSaved disk flush completion
    await new Promise((r) => setTimeout(r, this.simulatedSaveLatencyMs));

    this.saveCounter += 1;
    const durationSec = opts?.trimSec ?? this.replaySeconds;
    const saveDurationMs = Math.max(1, Date.now() - startedAtMs);
    this.lastSaveDurationMs = saveDurationMs;

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filePath = path.join(
      this.clipsDir,
      `Replay_${this.policy.game}_${stamp}_${this.saveCounter}.mkv`,
    );

    // 20 Mbps HEVC + 3x160 kbps AAC ≈ 2.56 MB/s
    const sizeBytes = Math.round(durationSec * 2_560_000);

    const result: SavedReplayResult = {
      filePath,
      saveDurationMs,
      durationSec,
      sizeBytes,
      width: 1920,
      height: 1080,
      fps: 60,
      codec: 'hevc',
      createdAt: new Date().toISOString(),
    };

    this.emit({ type: 'replay_saved', result, reason });
    return result;
  }

  /** Helper for tests/demos to simulate a completed 5-minute full-match MKV segment */
  emitSimulatedSegment(opts?: { durationSec?: number; sizeBytes?: number }): void {
    this.segmentCounter += 1;
    const durationSec = opts?.durationSec ?? 300;
    const sizeBytes = opts?.sizeBytes ?? Math.round(durationSec * 2_560_000);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filePath = path.join(
      this.clipsDir,
      `MatchSeg_${this.policy.game}_${stamp}_seg${this.segmentCounter}.mkv`,
    );
    this.emit({
      type: 'segment_created',
      filePath,
      durationSec,
      sizeBytes,
      game: this.policy.game,
      createdAt: new Date().toISOString(),
    });
  }

  /** Helper for tests to inject a simulated audio track warning (e.g. Discord restarted) */
  injectAudioWarning(track: 2 | 3 | 4, warning: string | null): void {
    const entry = this.audioTracks.find((t) => t.track === track);
    if (!entry) return;
    if (warning) {
      entry.status = 'warning';
      entry.warnings = [warning];
    } else {
      entry.status = 'ok';
      entry.warnings = [];
    }
    void this.getAudioHealth().then((health) =>
      this.emit({ type: 'audio_health_changed', health }),
    );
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

  setModePreference(mode: CaptureMode): void {
    this.mode = mode;
  }

  async getRecordHealth(): Promise<RecordHealth | null> {
    if (!this.connected) return null;
    return { active: this.recordingActive, paused: false, bytes: null, owned: this.recordingActive };
  }

  async stopOwnedRecording(): Promise<boolean> {
    this.recordingActive = false;
    return true;
  }

  async enterIdleStandby(): Promise<CaptureStatus> {
    this.recordingActive = false;
    this.replayBufferActive = false;
    const status = this.snapshotStatus();
    this.emit({ type: 'mode_changed', mode: this.mode, status });
    return status;
  }

  async switchGameProfile(
    game: GameId,
    captureMethodOverride?: CaptureMethod,
  ): Promise<GameProfilePolicy> {
    this.policy = resolveGameProfilePolicy(game, captureMethodOverride);
    this.emit({ type: 'profile_changed', policy: this.policy });
    return this.policy;
  }

  private recordingFormat: RecordingFormat = 'mkv';

  async setRecordingFormat(format: RecordingFormat): Promise<RecordingFormatResult> {
    this.recordingFormat = format;
    return {
      ok: true,
      format,
      appliedToObs: false,
      note: 'Mock backend: preference saved, no OBS to configure.',
    };
  }

  async getAudioHealth(): Promise<AudioHealthReport> {
    const warnings = this.audioTracks.flatMap((t) => t.warnings);
    const hasError = this.audioTracks.some((t) => t.status === 'error');
    const hasWarning = this.audioTracks.some((t) => t.status === 'warning');
    return {
      sampleRateHz: 48000,
      overallStatus: hasError ? 'error' : hasWarning ? 'degraded' : 'healthy',
      tracks: this.audioTracks.map((t) => ({ ...t, warnings: [...t.warnings] })),
      warnings,
    };
  }

  async getObsStats(): Promise<ObsTelemetryStats | null> {
    return this.connected ? this.snapshotObsStats() : null;
  }

  async startStream(opts?: StreamStartOptions): Promise<CaptureStatus> {
    this.streamingActive = true;
    this.streamTarget = opts?.target ?? 'twitch';
    const status = this.snapshotStatus();
    this.emit({ type: 'stream_changed', streamingActive: true, status });
    return status;
  }

  async stopStream(): Promise<CaptureStatus> {
    this.streamingActive = false;
    this.streamTarget = null;
    const status = this.snapshotStatus();
    this.emit({ type: 'stream_changed', streamingActive: false, status });
    return status;
  }

  public lastBrowserSourceOverlay: {
    sceneName: string;
    sourceName: string;
    url: string;
    width: number;
    height: number;
  } | null = null;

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
    const action = this.lastBrowserSourceOverlay ? 'updated' : 'created';
    this.lastBrowserSourceOverlay = {
      sceneName: opts.sceneName || this.policy.obsScene,
      sourceName: opts.sourceName || 'ZeroFrame Stream Overlay',
      url: opts.url,
      width: opts.width ?? 1920,
      height: opts.height ?? 1080,
    };
    return { ok: true, action, ...this.lastBrowserSourceOverlay };
  }
}
