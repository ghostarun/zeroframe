import type { ZeroFrameDB } from '../db.js';
import type {
  AnalysisJobKind,
  AnalysisJobRecord,
  ClipRecord,
  GameId,
} from '../types.js';
import type { AudioEmotionScannerService } from './audioEmotionScanner.js';
import type { ScannerBridgeService } from './scannerBridge.js';
import type { SseHub } from './sse.js';
import { MATCH_INDEXER_VERSION, scanClipTailForEvents } from './vodTailScanner.js';
import { APP_VERSION } from '../version.js';
import { applyAudioCueMarkersToClip, cueStateDirForDb } from './gameAudioCueDetector.js';

export interface AnalysisSchedulerOptions {
  db: ZeroFrameDB;
  sse: SseHub;
  scanner: ScannerBridgeService;
  audioScanner: AudioEmotionScannerService;
  ocrWorkerScriptPath: string;
  isGameActive: () => boolean;
  isRecordingActive: () => boolean;
  isFinalizing: () => boolean;
  /** Optional override used in deterministic unit tests */
  customJobRunner?: (job: AnalysisJobRecord, signal: AbortSignal) => Promise<{ markersAdded: number }>;
}

export interface AnalysisSchedulerStatus {
  canRunNow: boolean;
  activeJobId: string | null;
  queuedCount: number;
  pausedForGame: boolean;
}

/**
 * Centralized single-slot idle analysis scheduler (Zero-Live-Tax execution gate).
 * - Runs at most ONE heavy post-match worker (FFmpeg / Python / WinRT OCR / Audio DSP) at a time.
 * - Strictly refuses to start while a game is running, recording is active, or a match is finalizing.
 * - Immediately cancels active worker process trees via AbortSignal when a game launches,
 *   checkpointing the job as `deferred_game_active` and resuming automatically when idle returns.
 */
export class AnalysisSchedulerService {
  private readonly opts: AnalysisSchedulerOptions;
  private readonly queue: string[] = [];
  private activeJobId: string | null = null;
  private activeAbort: AbortController | null = null;
  private pausedForGame = false;
  private disposed = false;
  private pumping = false;

  constructor(opts: AnalysisSchedulerOptions) {
    this.opts = opts;
  }

  public canRunAnalysis(): boolean {
    if (this.disposed || !this.opts.db.isOpen()) return false;
    try {
      return (
        !this.opts.isGameActive() &&
        !this.opts.isRecordingActive() &&
        !this.opts.isFinalizing()
      );
    } catch {
      // Fail closed if game/recording state is uncertain
      return false;
    }
  }

  public getStatus(): AnalysisSchedulerStatus {
    return {
      canRunNow: this.canRunAnalysis(),
      activeJobId: this.activeJobId,
      queuedCount: this.queue.length,
      pausedForGame: this.pausedForGame,
    };
  }

  /**
   * Called by GameWatcher on every idle/active transition.
   * - When game starts: immediately aborts active worker and checkpoints as deferred_game_active.
   * - When game exits: re-queues deferred jobs and drains one at a time.
   */
  public onGameActiveChanged(gameActive: boolean): void {
    this.pausedForGame = gameActive;
    if (gameActive) {
      if (this.activeJobId && this.activeAbort) {
        const jobId = this.activeJobId;
        this.activeAbort.abort();
        if (this.opts.db.isOpen()) {
          const updated = this.opts.db.updateAnalysisJob(jobId, {
            status: 'deferred_game_active',
            error: 'Preempted immediately on competitive game launch.',
          });
          if (updated) {
            this.opts.sse.broadcast('analysis.deferred', { job: updated });
          }
        }
        if (!this.queue.includes(jobId)) {
          this.queue.unshift(jobId);
        }
      }
      return;
    }

    // Idle returned — resume any deferred jobs persisted in SQLite
    this.requeuePendingFromDb();
  }

  /**
   * Re-queues stalled `queued`, `running`, or `deferred_game_active` jobs persisted in SQLite
   * across controller restarts or after post-match finalizing cooldowns expire (B3).
   */
  public requeuePendingFromDb(): number {
    if (this.disposed || !this.opts.db.isOpen()) return 0;
    let requeued = 0;
    for (const status of ['running', 'queued', 'deferred_game_active'] as const) {
      const jobs = this.opts.db.listAnalysisJobs({ status, limit: 30 });
      for (const job of jobs.reverse()) {
        if (this.activeJobId === job.id || this.queue.includes(job.id)) continue;
        if (status !== 'queued') {
          this.opts.db.updateAnalysisJob(job.id, { status: 'queued', error: null });
        }
        this.queue.push(job.id);
        requeued += 1;
      }
    }
    if (this.queue.length > 0 && this.canRunAnalysis()) {
      this.kick();
    }
    return requeued;
  }

  /**
   * Queues offline match indexing (`ow2_tail_ocr` — start + end OCR) for unlabeled matches
   * whose `analysis_version` is older than current. Runs strictly 1-at-a-time while idle.
   */
  public enqueueLibraryBackfill(limit = 30): { queued: number; totalUnlabeled: number } {
    if (this.disposed || !this.opts.db.isOpen()) return { queued: 0, totalUnlabeled: 0 };
    const unlabeled = this.opts.db.listUnlabeledMatchesForIndexing(MATCH_INDEXER_VERSION, limit);
    let queued = 0;
    for (const m of unlabeled) {
      if (this.hasPendingJobForMatch(m.id)) continue;
      this.enqueueMatchAnalysis(m.id, { kind: 'ow2_tail_ocr' });
      queued += 1;
    }
    return { queued, totalUnlabeled: unlabeled.length };
  }

  private hasPendingJobForMatch(matchId: string, kind?: AnalysisJobKind): boolean {
    if (!this.opts.db.isOpen()) return false;
    const recent = this.opts.db.listAnalysisJobs({ matchId, limit: 5 });
    return recent.some(
      (j) =>
        (j.status === 'queued' || j.status === 'running' || j.status === 'deferred_game_active') &&
        (!kind || j.kind === kind),
    );
  }

  public enqueueMatchAnalysis(
    matchId: string,
    opts?: { kind?: AnalysisJobKind; clipId?: string | null },
  ): AnalysisJobRecord {
    const match = this.opts.db.getMatch(matchId);
    if (!match) {
      throw new Error(`Match not found: ${matchId}`);
    }

    const kind: AnalysisJobKind = opts?.kind ?? 'full_match_events';
    const initialStatus = this.canRunAnalysis() ? 'queued' : 'deferred_game_active';
    const job = this.opts.db.createAnalysisJob({
      match_id: match.id,
      clip_id: opts?.clipId ?? null,
      game: match.game as GameId,
      kind,
      status: initialStatus,
      detector_version: `v${APP_VERSION}`,
    });

    if (initialStatus === 'queued') {
      this.queue.push(job.id);
      this.opts.sse.broadcast('analysis.queued', { job });
      this.kick();
    } else {
      this.opts.sse.broadcast('analysis.deferred', { job });
    }
    return job;
  }

  public cancelJob(jobId: string): AnalysisJobRecord | null {
    const existing = this.opts.db.getAnalysisJob(jobId);
    if (!existing) return null;

    const qIdx = this.queue.indexOf(jobId);
    if (qIdx >= 0) this.queue.splice(qIdx, 1);

    if (this.activeJobId === jobId && this.activeAbort) {
      this.activeAbort.abort();
    }

    const updated = this.opts.db.updateAnalysisJob(jobId, {
      status: 'cancelled',
      error: 'Cancelled by user.',
    });
    if (updated) {
      this.opts.sse.broadcast('analysis.cancelled', { job: updated });
    }
    return updated;
  }

  public kick(): void {
    if (this.pumping || this.disposed) return;
    if (!this.canRunAnalysis() || this.queue.length === 0) return;
    this.pumping = true;
    void this.pumpLoop().finally(() => {
      this.pumping = false;
    });
  }

  private async pumpLoop(): Promise<void> {
    while (!this.disposed && this.queue.length > 0 && this.canRunAnalysis()) {
      const nextId = this.queue.shift()!;
      if (!this.opts.db.isOpen()) break;
      const job = this.opts.db.getAnalysisJob(nextId);
      if (!job || job.status === 'cancelled' || job.status === 'completed') continue;

      const controller = new AbortController();
      this.activeJobId = job.id;
      this.activeAbort = controller;

      const running = this.opts.db.updateAnalysisJob(job.id, { status: 'running', error: null }) ?? job;
      this.opts.sse.broadcast('analysis.started', { job: running });

      const countScopedMarkers = (): number => {
        try {
          if (job.clip_id) return this.opts.db.listMarkers({ clipId: job.clip_id }).length;
          if (job.match_id) {
            const sum = this.opts.db.getMatchSummary(job.match_id);
            return (sum?.clips ?? []).reduce(
              (acc, c) => acc + this.opts.db.listMarkers({ clipId: c.id }).length,
              0,
            );
          }
        } catch {
          // ignore
        }
        return 0;
      };
      const markersBefore = countScopedMarkers();

      try {
        const result = this.opts.customJobRunner
          ? await this.opts.customJobRunner(running, controller.signal)
          : await this.executeJob(running, controller.signal);

        if (this.disposed || !this.opts.db.isOpen()) break;
        const actualDelta = Math.max(0, countScopedMarkers() - markersBefore);
        const reconciledMarkersAdded = Math.max(result.markersAdded || 0, actualDelta);
        const latest = this.opts.db.getAnalysisJob(job.id);
        if (latest?.status === 'cancelled') {
          continue;
        }
        if (controller.signal.aborted || !this.canRunAnalysis()) {
          const deferred = this.opts.db.updateAnalysisJob(job.id, {
            status: 'deferred_game_active',
            markers_added: reconciledMarkersAdded,
            error: 'Deferred until competitive game exits.',
          });
          if (deferred) this.opts.sse.broadcast('analysis.deferred', { job: deferred });
          break;
        }

        const done = this.opts.db.updateAnalysisJob(job.id, {
          status: 'completed',
          markers_added: reconciledMarkersAdded,
          error: null,
        });
        console.log(
          `[ZeroFrame][Analysis] Job ${job.id} (${job.kind}) completed: markersAdded=${reconciledMarkersAdded} matchId=${job.match_id ?? 'none'}`,
        );
        if (done) {
          this.opts.sse.broadcast('analysis.completed', { job: done });
          this.opts.sse.broadcast('scanner.completed', {
            jobId: done.id,
            matchId: done.match_id,
            markersAdded: done.markers_added,
          });
          if (done.match_id && this.opts.db.isOpen()) {
            const refreshedMatch = this.opts.db.getMatch(done.match_id);
            if (refreshedMatch) {
              this.opts.sse.broadcast('match.updated', { match: refreshedMatch });
            }
          }
        }
      } catch (err) {
        if (!this.opts.db.isOpen()) break;
        const latest = this.opts.db.getAnalysisJob(job.id);
        if (latest?.status === 'cancelled' || latest?.status === 'deferred_game_active') {
          continue;
        }
        const failed = this.opts.db.updateAnalysisJob(job.id, {
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
        if (failed) {
          this.opts.sse.broadcast('analysis.failed', { job: failed });
        }
      } finally {
        this.activeJobId = null;
        this.activeAbort = null;
      }
    }
    // Idle WAL checkpoint once analysis queue drains cleanly
    if (this.queue.length === 0 && this.canRunAnalysis() && this.opts.db.isOpen()) {
      this.opts.db.checkpointWal();
    }
  }

  private async executeJob(
    job: AnalysisJobRecord,
    signal: AbortSignal,
  ): Promise<{ markersAdded: number }> {
    let totalMarkersAdded = 0;
    const summary = job.match_id ? this.opts.db.getMatchSummary(job.match_id) : null;
    const targetClips: ClipRecord[] = job.clip_id
      ? ([this.opts.db.getClip(job.clip_id, false)].filter(Boolean) as ClipRecord[])
      : (summary?.clips ?? []);

    if (targetClips.length === 0) {
      return { markersAdded: 0 };
    }

    const settings = this.opts.db.getSettings();
    const runEventScan =
      job.kind === 'full_match_events' ||
      job.kind === 'ow2_killfeed' ||
      job.kind === 'valorant_events';
    const runTailOcr = job.kind === 'full_match_events' || job.kind === 'ow2_tail_ocr';
    // v7.0: Automatic heuristic RMS Laugh/Hype/Rage labeling is OFF by default!
    // Only runs when explicitly requested (`audio_emotion`) OR user explicitly enabled `autoAudioHighlightsEnabled`.
    const runAudio =
      job.kind === 'audio_emotion' ||
      (job.kind === 'full_match_events' && Boolean(settings.autoAudioHighlightsEnabled));

    // 1. Per-clip event scan (Python-free Node + FFmpeg for OW2, Valorant, and THE FINALS)
    if (runEventScan) {
      for (const clip of targetClips) {
        if (signal.aborted || !this.canRunAnalysis()) return { markersAdded: totalMarkersAdded };
        if (clip.game === 'overwatch2' || clip.game === 'valorant' || clip.game === 'the_finals') {
          const res = await this.opts.scanner.scanClip(clip, { signal });
          if (res.status === 'DEFERRED_GAME_ACTIVE') {
            return { markersAdded: totalMarkersAdded };
          }
          totalMarkersAdded += res.markersAdded;
        }
      }
    }

    // 1b. Additive Track 2 SFX audio cues (only when templates are trained for the clip's game; dedupes vs existing markers ±2s)
    if (runEventScan) {
      for (const clip of targetClips) {
        if (signal.aborted || !this.canRunAnalysis()) return { markersAdded: totalMarkersAdded };
        try {
          const cueRes = await applyAudioCueMarkersToClip({
            db: this.opts.db,
            clip,
            stateDir: cueStateDirForDb(this.opts.db.dbPath),
            isGameActive: () => !this.canRunAnalysis(),
            signal,
          });
          totalMarkersAdded += cueRes.markersAdded;
        } catch {
          // audio cues are best-effort and never fail the job
        }
      }
    }

    // 2. Offline Start + Tail OCR on the match's first/final clips (recovers Map/Mode + POTG + Victory/Defeat/Draw!)
    if (runTailOcr && !signal.aborted && this.canRunAnalysis()) {
      const firstClip = targetClips[0]!;
      const lastClip = targetClips[targetClips.length - 1]!;
      const tailRes = await scanClipTailForEvents({
        db: this.opts.db,
        clip: lastClip,
        startClip: firstClip,
        ocrWorkerScriptPath: this.opts.ocrWorkerScriptPath,
        isGameActive: () => !this.canRunAnalysis(),
        signal,
      });
      if (tailRes.status === 'FAILED') {
        throw new Error(tailRes.detail || 'Offline Match Indexer scan failed');
      }
      totalMarkersAdded += tailRes.markersAdded;
    }

    // 3. Audio Emotion DSP (Laugh / Rage / Hype) — abortable & surfaces real errors on explicit audio jobs
    if (runAudio) {
      for (const clip of targetClips) {
        if (signal.aborted || !this.canRunAnalysis()) return { markersAdded: totalMarkersAdded };
        try {
          const audioRes = await this.opts.audioScanner.scanClipAudio(clip, { signal });
          if (audioRes && audioRes.markers.length > 0) {
            totalMarkersAdded += audioRes.markers.length;
          }
        } catch (err) {
          if (signal.aborted || !this.canRunAnalysis()) {
            return { markersAdded: totalMarkersAdded };
          }
          if (job.kind === 'audio_emotion') {
            throw err;
          }
        }
      }
    }

    return { markersAdded: totalMarkersAdded };
  }

  public dispose(): void {
    this.disposed = true;
    this.queue.length = 0;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    this.activeJobId = null;
  }
}
