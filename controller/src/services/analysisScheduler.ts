import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { ZeroFrameDB } from '../db.js';
import type {
  AnalysisJobKind,
  AnalysisJobRecord,
  ClipRecord,
  GameId,
  MarkerRecord,
} from '../types.js';
import fs from 'node:fs';
import { isTrustedMarker, OLD_KILL_READERS } from './markerTrust.js';
import {
  addDeathsAfterBoard,
  extractMatchStats,
  MATCH_STATS_VERSION,
  mergeMatchStats,
  shiftMatchStats,
  type ExtractMatchStatsOptions,
  type ExtractMatchStatsResult,
} from './matchStatsExtractor.js';
import { isSameName } from './killFeedReader.js';
import { knownPlayerNames, rememberPlayerName } from './nodeEventScanner.js';
import type { AudioEmotionScannerService } from './audioEmotionScanner.js';
import type { ScannerBridgeService } from './scannerBridge.js';
import type { SseHub } from './sse.js';
import { MATCH_INDEXER_VERSION, scanClipTailForEvents } from './vodTailScanner.js';
import { APP_VERSION } from '../version.js';
import {
  applyAudioCueMarkersToClip,
  cueStateDirForDb,
  hasWellSeparatedTemplatesForGame,
  loadCueTemplateStore,
} from './gameAudioCueDetector.js';
import { resolveFfmpegBinary } from './binaryResolver.js';
import {
  recycleRetiredFiles,
  recycleUnfinishedFiles,
  stitchMatchSegments,
  trimMatchBoundaries,
  type StitchMatchSegmentsOptions,
  type TrimMatchBoundariesOptions,
} from './matchStitcher.js';
import { pruneRecycleBin } from './libraryRelinker.js';
import { pruneDeletedMedia } from './deletedMedia.js';

/**
 * Queue-time execution gate.
 * - `IDLE`: no game running — all background analysis allowed.
 * - `MENU_QUEUE`: game open but confirmed in menu/queue — the match that just ended and what the player asked for
 *   (Analyze, Read stats), one low-priority worker at a time. Everything else waits until the game is closed.
 * - `GAMEPLAY`: zero background analysis.
 */
export type AnalysisGate = 'IDLE' | 'MENU_QUEUE' | 'GAMEPLAY';

/** Continuous confirmed `menu_or_queue` required before the MENU_QUEUE gate opens. */
export const MENU_QUEUE_DWELL_MS = 5000;

/** Menus have pages the text reader does not know (hero gallery, loading). This long without a known page closes the gate. */
export const MENU_UNKNOWN_GRACE_MS = 15_000;

/** Job kinds allowed in MENU_QUEUE (everything except heavy audio-emotion DSP). */
const MENU_QUEUE_JOB_KINDS: ReadonlySet<AnalysisJobKind> = new Set<AnalysisJobKind>([
  'full_match_events',
  'ow2_killfeed',
  'ow2_tail_ocr',
  'valorant_events',
  // Must be able to run wherever auto-trim runs: trimming removes the post-match screens.
  'match_stats',
]);

/** Shown at a waiting job, so nobody wonders why a match is never read. */
const WAITS_FOR_CLOSE =
  'Waits until your game is closed. To read a match earlier, choose Analyze or Read stats while you are in the menu.';
const WAITS_FOR_MENU = 'Waits until you are back in the menu or close the game.';
const WAITS_FOR_RECORDING = 'Waits until the recording is finished.';

/** Quiet period before the next idle stats backfill job. */
const STATS_BACKFILL_DELAY_MS = 60_000;
/** Old recordings are only read once the PC was without a game for this long: the next one often follows soon. */
export const BACKFILL_AFTER_GAME_MS = 5 * 60_000;

export interface TrackedWorker {
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface AnalysisJobTools {
  /** Registers a spawned worker so it is killed immediately when the gate closes. Returns an untrack fn. */
  trackWorker(worker: TrackedWorker): () => void;
}

export interface AnalysisSchedulerOptions {
  db: ZeroFrameDB;
  sse: SseHub;
  scanner: ScannerBridgeService;
  audioScanner: AudioEmotionScannerService;
  ocrWorkerScriptPath: string;
  ffmpegPath?: string;
  stitcher?: (opts: StitchMatchSegmentsOptions) => ReturnType<typeof stitchMatchSegments>;
  trimmer?: (opts: TrimMatchBoundariesOptions) => ReturnType<typeof trimMatchBoundaries>;
  statsExtractor?: (opts: ExtractMatchStatsOptions) => Promise<ExtractMatchStatsResult>;
  statsBackfillDelayMs?: number;
  /** Time without a game before old recordings are read. Default {@link BACKFILL_AFTER_GAME_MS}. */
  backfillAfterGameMs?: number;
  isGameActive: () => boolean;
  /** Another game is in front of the menu that was recognised: the menu gate stays closed. */
  isUnknownGameInFront?: () => boolean;
  isRecordingActive: () => boolean;
  isFinalizing: () => boolean;
  /** Continuous menu/queue dwell before MENU_QUEUE opens. Default {@link MENU_QUEUE_DWELL_MS}. */
  menuQueueDwellMs?: number;
  /** Optional override used in deterministic unit tests */
  customJobRunner?: (
    job: AnalysisJobRecord,
    signal: AbortSignal,
    tools: AnalysisJobTools,
  ) => Promise<{ markersAdded: number }>;
}

export interface AnalysisSchedulerStatus {
  /** Automatic reading may run now (no game is open). */
  canRunNow: boolean;
  activeJobId: string | null;
  queuedCount: number;
  pausedForGame: boolean;
  gate: AnalysisGate;
}

function killWorkerTree(worker: TrackedWorker): void {
  try {
    worker.kill('SIGKILL');
  } catch {
    // already gone
  }
  const pid = worker.pid;
  if (pid && process.platform === 'win32') {
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => {});
    } catch {
      // best-effort
    }
  }
}

const AUTO_TRIM_OCR_SOURCES: ReadonlySet<string> = new Set([
  'ow2_event_ocr',
  'ow2_scanner',
  'valorant_scanner',
  'the_finals_event_scan',
  'match_detector',
]);

const AUTO_TRIM_AUDIO_SOURCES: ReadonlySet<string> = new Set([
  'audio_cue',
  'hype_audio',
  'lab_sonar',
]);

/** The Play of the Game itself runs about 12-15 s after its title. */
const POTG_PLAY_SEC = 20;
/** Result banner to the end of the Play of the Game when its title was not read. */
const OW2_POTG_ALLOWANCE_SEC = 40;

function isConfirmedTrimState(reviewState: string | null | undefined): boolean {
  return reviewState === 'accepted' || reviewState === 'confirmed';
}

/**
 * Computes conservative offline auto-trim boundaries for a single segment clip.
 * - Ignores `audio_cue`/audio-emotion sources, dismissed markers, and rejected markers.
 * - Never trims leading footage from combat markers (kill/death/multikill/etc.); keeps
 *   `startSec = 0` unless an explicit confirmed non-audio OCR `round_start`/`match_start`
 *   banner appears in the opening 20% of the clip (with a 10s safety lead-in).
 * - Only allows trailing trim after a non-audio OCR `victory`/`defeat`/`draw` banner
 *   inside the last 15% of the clip (`endCue >= dur * 0.85`).
 * - v9.0.0: the Play of the Game follows the result banner by up to 25 s and is part of the match, and nothing the
 *   player marked by hand, accepted or corrected is ever cut off.
 */
export function computeSafeAutoTrimBounds(
  clip: Pick<ClipRecord, 'duration_sec' | 'pinned'> & { game?: GameId },
  markers: readonly MarkerRecord[],
  opts?: { keepLeading?: boolean },
): { startSec: number; endSec: number } | null {
  if (clip.pinned) return null;
  const dur = Math.max(0, Number(clip.duration_sec || 0));
  if (!Number.isFinite(dur) || dur < 30) return null;

  let firstStartBanner: number | null = null;
  let endBanner: number | null = null;
  let potgEnd: number | null = null;
  let firstManual = Number.POSITIVE_INFINITY;
  let lastManual = -1;

  for (const mk of markers) {
    // Accepted or corrected by the player: the player's as well.
    const accepted = mk.review_state === 'accepted' && !mk.dismissed;
    if (mk.source === 'manual' || mk.kind === 'bookmark' || accepted) {
      const at = Number(mk.timestamp_sec);
      if (Number.isFinite(at)) {
        firstManual = Math.min(firstManual, at);
        lastManual = Math.max(lastManual, at, Number(mk.end_sec ?? 0) || 0);
      }
    }
    if (mk.dismissed) continue;
    if (mk.review_state === 'rejected') continue;
    if (AUTO_TRIM_AUDIO_SOURCES.has(mk.source)) continue;
    if (!AUTO_TRIM_OCR_SOURCES.has(mk.source)) continue;

    const ts = Number(mk.timestamp_sec);
    if (!Number.isFinite(ts) || ts < 0 || ts > dur) continue;

    const kind = String(mk.kind);
    if (kind === 'potg') potgEnd = Math.max(potgEnd ?? 0, ts + POTG_PLAY_SEC, Number(mk.end_sec ?? 0) || 0);
    const metaResult =
      mk.metadata && typeof mk.metadata === 'object'
        ? String((mk.metadata as Record<string, unknown>).matchResult ?? '')
        : '';

    const isStartBanner =
      (kind === 'round_start' || kind === 'match_start') && isConfirmedTrimState(mk.review_state);
    if (isStartBanner && (firstStartBanner === null || ts < firstStartBanner)) {
      firstStartBanner = ts;
    }

    const isEndBanner =
      kind === 'victory' || kind === 'defeat' || kind === 'draw' || metaResult === 'draw';
    if (isEndBanner && (endBanner === null || ts > endBanner)) {
      endBanner = ts;
    }
  }

  const trimLeading =
    !opts?.keepLeading && firstStartBanner !== null && firstStartBanner > 20 && firstStartBanner <= dur * 0.2;
  const trimTrailing =
    endBanner !== null && endBanner >= dur * 0.85 && dur - endBanner > 25;

  if (!trimLeading && !trimTrailing) return null;

  const startSec = trimLeading ? Math.max(0, Math.min(firstStartBanner! - 10, firstManual - 10)) : 0;
  const playOfTheGameSec = clip.game === 'overwatch2' ? OW2_POTG_ALLOWANCE_SEC : 0;
  const endSec = trimTrailing
    ? Math.min(
        dur,
        Math.max(
          potgEnd !== null && potgEnd > endBanner! ? potgEnd + 3 : endBanner! + 12 + playOfTheGameSec,
          lastManual >= 0 ? lastManual + 10 : 0,
        ),
      )
    : dur;

  if (endSec - startSec < 10) return null;
  if (startSec + (dur - endSec) < 15) return null;

  return {
    startSec: Number(startSec.toFixed(3)),
    endSec: Number(endSec.toFixed(3)),
  };
}

/**
 * Centralized single-slot idle analysis scheduler (Zero-Live-Tax execution gate).
 * - Runs at most ONE heavy post-match worker (FFmpeg / Python / WinRT OCR / Audio DSP) at a time.
 * - Strictly refuses to start while a game is running, recording is active, or a match is finalizing.
 * - Immediately cancels active worker process trees via AbortSignal when a game launches,
 *   checkpointing the job as `deferred_game_active` and resuming automatically when idle returns.
 */
const SAME_WORK = 'The same work is already waiting.';

export class AnalysisSchedulerService {
  private readonly opts: AnalysisSchedulerOptions;
  private readonly queue: string[] = [];
  /** Jobs the player asked for: only these run while a game is open, in its menu. */
  private readonly requested = new Set<string>();
  private activeJobId: string | null = null;
  private activeAbort: AbortController | null = null;
  private pausedForGame = false;
  private disposed = false;
  private pumping = false;

  // Queue-time gate state
  private gameplayLatched = false;
  private menuQueueOpen = false;
  private menuSinceMs: number | null = null;
  private menuTimer: NodeJS.Timeout | null = null;
  private unknownTimer: NodeJS.Timeout | null = null;
  private readonly menuDwellMs: number;
  private readonly trackedWorkers = new Set<TrackedWorker>();

  // Idle stats backfill: each match is tried once per controller run (unreadable files never loop).
  private backfillTimer: NodeJS.Timeout | null = null;
  private readonly backfillTried = new Set<string>();
  private readonly backfillJobs = new Set<string>();
  /** Starting ZeroFrame counts as the end of a game: nobody knows what ran before. */
  private gameFreeSinceMs = performance.now();
  private lastRecyclePruneMs = 0;

  constructor(opts: AnalysisSchedulerOptions) {
    this.opts = opts;
    this.menuDwellMs = Math.max(0, opts.menuQueueDwellMs ?? MENU_QUEUE_DWELL_MS);
    this.armStatsBackfill();
  }

  private armStatsBackfill(): void {
    if (this.disposed || this.backfillTimer || this.opts.customJobRunner) return;
    if (!this.opts.statsExtractor && !fs.existsSync(this.opts.ocrWorkerScriptPath)) return;
    const quietMs = this.opts.statsBackfillDelayMs ?? STATS_BACKFILL_DELAY_MS;
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      try {
        if (this.canRunAnalysis()) this.emptyOldRecycleBin();
        if (this.getGate() === 'IDLE' && this.backfillWaitMs() > 0) {
          this.armStatsBackfill();
          return;
        }
        this.kick(); // a backfill job a game interrupted
        const job = this.enqueueStatsBackfill();
        if (job) this.backfillJobs.add(job.id);
      } catch {
        // Backfill is best-effort; the next idle transition re-arms it.
      }
    }, Math.max(quietMs, this.backfillWaitMs()));
    this.backfillTimer.unref?.();
  }

  private backfillWaitMs(): number {
    const waitMs = this.opts.backfillAfterGameMs ?? BACKFILL_AFTER_GAME_MS;
    return this.pausedForGame ? waitMs : Math.max(0, this.gameFreeSinceMs + waitMs - performance.now());
  }

  /** While fully idle, queues one `match_stats` job for the newest recording still missing stats. */
  public enqueueStatsBackfill(): AnalysisJobRecord | null {
    if (this.disposed || !this.canRunAnalysis() || this.getGate() !== 'IDLE') return null;
    if (this.activeJobId || this.queue.length > 0) return null;
    const again = this.retryFailedJob();
    if (again) return again;
    for (const match of this.opts.db.listMatchesNeedingStats(MATCH_STATS_VERSION, 200)) {
      if (this.backfillTried.has(match.id)) continue;
      if (match.status !== 'completed' || (match.game !== 'overwatch2' && match.game !== 'valorant')) continue;
      const segments = this.opts.db.getMatchSummary(match.id)?.clips.filter((c) => c.source_type === 'segment') ?? [];
      if (segments.length !== 1 || !fs.existsSync(segments[0]!.file_path)) continue;
      if (this.hasPendingJobForMatch(match.id)) continue;
      this.backfillTried.add(match.id);
      return this.enqueueMatchAnalysis(match.id, { kind: 'match_stats' });
    }
    return this.enqueueEventRescan() ?? this.enqueueResultRescan();
  }

  /** A failed job (locked file, text recognition not ready) gets one more try per controller run. */
  private retryFailedJob(): AnalysisJobRecord | null {
    const oldestMs = Date.now() - 14 * 86_400_000;
    for (const job of this.opts.db.listAnalysisJobs({ status: 'failed', limit: 50 })) {
      if (!job.match_id || this.backfillTried.has(job.id) || Date.parse(job.created_at) < oldestMs) continue;
      if (this.opts.db.getMatch(job.match_id)?.status !== 'completed') continue;
      const later = this.opts.db
        .listAnalysisJobs({ matchId: job.match_id, limit: 20 })
        .some((j) => j.id !== job.id && j.kind === job.kind && j.status !== 'cancelled' && j.created_at >= job.created_at);
      if (later) continue;
      const clips = job.clip_id
        ? [this.opts.db.getClip(job.clip_id, false)]
        : (this.opts.db.getMatchSummary(job.match_id)?.clips ?? []);
      if (!clips.some((c) => c && fs.existsSync(c.file_path))) continue;
      this.backfillTried.add(job.id);
      const queued = this.opts.db.updateAnalysisJob(job.id, { status: 'queued', error: null }) ?? job;
      this.queue.push(job.id);
      this.opts.sse.broadcast('analysis.queued', { job: queued });
      this.kick();
      return queued;
    }
    return null;
  }

  /**
   * Kills and deaths of an older kill reader were often wrong. Reads one such recording again (its clip only: no
   * joining, no trimming); the scan replaces every old event the user did not accept.
   */
  private enqueueEventRescan(): AnalysisJobRecord | null {
    for (const clip of this.opts.db.listClipsWithEventsFrom(OLD_KILL_READERS, 200)) {
      if (this.backfillTried.has(clip.id) || !clip.match_id || !fs.existsSync(clip.file_path)) continue;
      if (this.opts.db.getMatch(clip.match_id)?.status !== 'completed' || this.hasPendingJobForMatch(clip.match_id)) continue;
      this.backfillTried.add(clip.id);
      // A recording that cannot be read is not tried for ever.
      const failed = this.opts.db
        .listAnalysisJobs({ matchId: clip.match_id, limit: 50 })
        .filter((j) => j.clip_id === clip.id && j.status === 'failed' && j.detector_version === `v${APP_VERSION}`);
      if (failed.length >= 3) continue;
      return this.enqueueMatchAnalysis(clip.match_id, {
        kind: clip.game === 'valorant' ? 'valorant_events' : 'ow2_killfeed',
        clipId: clip.id,
      });
    }
    return null;
  }

  /**
   * Results and scores that an older version read wrongly. Reads the end of such a recording once more (its clip
   * only: no joining, no trimming); what the player entered stays.
   */
  private enqueueResultRescan(): AnalysisJobRecord | null {
    for (const match of this.opts.db.listMatchesReadBefore(MATCH_INDEXER_VERSION)) {
      const key = `result:${match.id}`;
      if (this.backfillTried.has(key) || (match.game !== 'overwatch2' && match.game !== 'valorant')) continue;
      this.backfillTried.add(key);
      const parts = this.opts.db.getMatchSummary(match.id)?.clips.filter((c) => c.source_type === 'segment') ?? [];
      const last = parts[parts.length - 1];
      if (!last || !fs.existsSync(last.file_path) || this.hasPendingJobForMatch(match.id)) continue;
      const done = this.opts.db
        .listAnalysisJobs({ matchId: match.id, limit: 20 })
        .some((j) => j.kind === 'ow2_tail_ocr' && j.clip_id && j.status === 'completed' && j.detector_version === `v${APP_VERSION}`);
      if (done) continue;
      return this.enqueueMatchAnalysis(match.id, { kind: 'ow2_tail_ocr', clipId: last.id });
    }
    return null;
  }

  /** Effective execution gate right now. */
  public getGate(): AnalysisGate {
    if (this.gameplayLatched) return 'GAMEPLAY';
    let gameActive = true;
    try {
      gameActive = this.opts.isGameActive();
    } catch {
      gameActive = true; // fail closed
    }
    if (!gameActive) return 'IDLE';
    return this.menuQueueOpen ? 'MENU_QUEUE' : 'GAMEPLAY';
  }

  /** True while the gate is MENU_QUEUE (game process open but confirmed in menu/queue). */
  public isMenuQueueOpen(): boolean {
    return this.getGate() === 'MENU_QUEUE';
  }

  public canRunAnalysis(): boolean {
    if (this.disposed || !this.opts.db.isOpen()) return false;
    try {
      if (this.opts.isRecordingActive() || this.opts.isFinalizing()) return false;
      return this.getGate() !== 'GAMEPLAY';
    } catch {
      // Fail closed if game/recording state is uncertain
      return false;
    }
  }

  /** Whether `job` may run under the current gate (MENU_QUEUE: requested reading of finalized matches only). */
  private isJobAllowedNow(jobId: string): boolean {
    if (!this.canRunAnalysis()) return false;
    if (this.backfillJobs.has(jobId) && !this.requested.has(jobId) && this.backfillWaitMs() > 0) return false;
    if (this.getGate() === 'IDLE') return true;
    if (!this.requested.has(jobId)) return false;
    try {
      const job = this.opts.db.getAnalysisJob(jobId);
      if (!job) return true; // pump loop discards missing jobs
      if (!MENU_QUEUE_JOB_KINDS.has(job.kind)) return false;
      const match = job.match_id ? this.opts.db.getMatch(job.match_id) : null;
      return !match || match.status === 'completed';
    } catch {
      return false;
    }
  }

  /** Why a job waits, in the player's words. */
  private waitReason(jobId: string | null): string {
    if (this.getGate() === 'IDLE' && !this.canRunAnalysis()) return WAITS_FOR_RECORDING;
    return jobId && this.requested.has(jobId) ? WAITS_FOR_MENU : WAITS_FOR_CLOSE;
  }

  public getStatus(): AnalysisSchedulerStatus {
    return {
      canRunNow: this.canRunAnalysis() && this.getGate() === 'IDLE',
      activeJobId: this.activeJobId,
      queuedCount: this.queue.length,
      pausedForGame: this.pausedForGame,
      gate: this.getGate(),
    };
  }

  /**
   * Fed synchronously by MatchDetector with every confirmed classification.
   * - `match_start` / `in_match`: closes the gate NOW, aborts the active job + kills workers, requeues.
   * - `menu_or_queue`: opens MENU_QUEUE after {@link MENU_QUEUE_DWELL_MS} of continuous confirmation
   *   with no active/finalizing recording.
   * - `unknown`: an open gate stays open for {@link MENU_UNKNOWN_GRACE_MS}, so one unreadable page does not
   *   throw away the analysis that is running; a match still closes it at once.
   * - anything else breaks the menu streak.
   */
  public onMatchClassification(classification: string): void {
    if (this.disposed) return;
    if (classification === 'unknown' && this.menuQueueOpen) {
      if (!this.unknownTimer) {
        this.unknownTimer = setTimeout(() => {
          this.unknownTimer = null;
          this.closeMenuGate();
        }, MENU_UNKNOWN_GRACE_MS);
        this.unknownTimer.unref?.();
      }
      return;
    }
    if (classification === 'match_start' || classification === 'in_match') {
      this.clearMenuTimer();
      this.menuSinceMs = null;
      this.menuQueueOpen = false;
      this.gameplayLatched = true;
      this.preemptActiveJob();
      return;
    }
    if (classification === 'menu_or_queue') {
      this.clearUnknownTimer();
      if (this.menuQueueOpen) return;
      if (this.menuSinceMs === null) {
        this.menuSinceMs = Date.now();
        this.armMenuTimer(this.menuDwellMs);
      } else {
        this.evaluateMenuDwell();
      }
      return;
    }
    // match_end / practice_range / unknown: streak broken, gate closes until menu is re-confirmed.
    this.closeMenuGate();
  }

  private closeMenuGate(): void {
    this.clearMenuTimer();
    this.menuSinceMs = null;
    if (this.menuQueueOpen) {
      this.menuQueueOpen = false;
      this.preemptActiveJob();
    }
  }

  private clearUnknownTimer(): void {
    if (this.unknownTimer) {
      clearTimeout(this.unknownTimer);
      this.unknownTimer = null;
    }
  }

  private armMenuTimer(ms: number): void {
    this.clearMenuTimer();
    this.menuTimer = setTimeout(() => {
      this.menuTimer = null;
      this.evaluateMenuDwell();
    }, ms);
    this.menuTimer.unref?.();
  }

  private clearMenuTimer(): void {
    this.clearUnknownTimer();
    if (this.menuTimer) {
      clearTimeout(this.menuTimer);
      this.menuTimer = null;
    }
  }

  private evaluateMenuDwell(): void {
    if (this.disposed || this.menuSinceMs === null || this.menuQueueOpen) return;
    const elapsed = Date.now() - this.menuSinceMs;
    if (elapsed < this.menuDwellMs) {
      if (!this.menuTimer) this.armMenuTimer(this.menuDwellMs - elapsed);
      return;
    }
    let recording = true;
    try {
      recording =
        this.opts.isRecordingActive() || this.opts.isFinalizing() || Boolean(this.opts.isUnknownGameInFront?.());
    } catch {
      recording = true;
    }
    if (recording) {
      // Still recording/finalizing, or another game in front: keep the streak and re-check shortly.
      this.armMenuTimer(Math.max(250, Math.min(1000, this.menuDwellMs)));
      return;
    }
    this.gameplayLatched = false;
    this.menuQueueOpen = true;
    this.requeuePendingFromDb();
    this.kick();
  }

  /** Aborts the active job's controller, kills spawned workers, checkpoints and requeues it. */
  private preemptActiveJob(): void {
    for (const w of [...this.trackedWorkers]) {
      killWorkerTree(w);
    }
    this.trackedWorkers.clear();
    if (this.activeJobId && this.activeAbort) {
      const jobId = this.activeJobId;
      this.activeAbort.abort();
      if (this.opts.db.isOpen()) {
        const updated = this.opts.db.updateAnalysisJob(jobId, {
          status: 'deferred_game_active',
          error: this.waitReason(jobId),
        });
        if (updated) {
          this.opts.sse.broadcast('analysis.deferred', { job: updated });
        }
      }
      if (!this.queue.includes(jobId)) {
        this.queue.unshift(jobId);
      }
    }
  }

  /**
   * Called by GameWatcher on every idle/active transition.
   * - When game starts: immediately aborts active worker and checkpoints as deferred_game_active.
   * - When game exits: re-queues deferred jobs and drains one at a time.
   */
  public onGameActiveChanged(gameActive: boolean): void {
    this.pausedForGame = gameActive;
    this.gameFreeSinceMs = performance.now();
    if (gameActive) {
      this.menuQueueOpen = false;
      this.menuSinceMs = null;
      this.clearMenuTimer();
      this.preemptActiveJob();
      return;
    }

    // Game exited: gate resets to IDLE
    this.gameplayLatched = false;
    this.menuQueueOpen = false;
    this.menuSinceMs = null;
    this.clearMenuTimer();
    // Idle returned — resume any deferred jobs persisted in SQLite
    this.requeuePendingFromDb();
    this.armStatsBackfill();
  }

  /** Until 10.3.0 a restart during a game could cancel the only job of a match, which was then never read. */
  private reviveWronglyCancelled(): void {
    const oldestMs = Date.now() - 14 * 86_400_000;
    for (const job of this.opts.db.listAnalysisJobs({ status: 'cancelled', limit: 200 })) {
      if (job.error !== SAME_WORK || !job.match_id || Date.parse(job.created_at) < oldestMs) continue;
      if (this.opts.db.getMatch(job.match_id)?.status !== 'completed') continue;
      const other = this.opts.db
        .listAnalysisJobs({ matchId: job.match_id, limit: 50 })
        .some((j) => j.id !== job.id && j.kind === job.kind && (j.clip_id ?? '') === (job.clip_id ?? '') && j.status !== 'cancelled');
      if (!other) this.opts.db.updateAnalysisJob(job.id, { status: 'queued', error: null });
    }
  }

  /**
   * Re-queues stalled `queued`, `running`, or `deferred_game_active` jobs persisted in SQLite
   * across controller restarts or after post-match finalizing cooldowns expire (B3).
   */
  public requeuePendingFromDb(): number {
    if (this.disposed || !this.opts.db.isOpen()) return 0;
    let requeued = 0;
    // Before 9.0.0 one match could leave several waiting jobs; each of them read the whole recording again.
    const workKey = (j: AnalysisJobRecord) => `${j.match_id}|${j.kind}|${j.clip_id ?? ''}`;
    const waiting = new Set<string>();
    for (const id of this.queue) {
      const job = this.opts.db.getAnalysisJob(id);
      if (job) waiting.add(workKey(job));
    }
    this.reviveWronglyCancelled();
    const seen = new Set<string>();
    for (const status of ['running', 'queued', 'deferred_game_active'] as const) {
      // Every match of a long session waits until the game is closed.
      const jobs = this.opts.db.listAnalysisJobs({ status, limit: 200 });
      for (const job of jobs.reverse()) {
        // A job that has to wait for the game comes up again in the next list. It is not a second one of itself.
        if (seen.has(job.id) || this.activeJobId === job.id || this.queue.includes(job.id)) continue;
        seen.add(job.id);
        if (job.match_id && waiting.has(workKey(job))) {
          this.opts.db.updateAnalysisJob(job.id, { status: 'cancelled', error: SAME_WORK });
          continue;
        }
        waiting.add(workKey(job));
        if (this.getGate() !== 'IDLE' && !this.requested.has(job.id)) {
          this.opts.db.updateAnalysisJob(job.id, { status: 'deferred_game_active', error: this.waitReason(job.id) });
          continue;
        }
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

  public hasPendingJobForMatch(matchId: string, kind?: AnalysisJobKind): boolean {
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
    opts?: { kind?: AnalysisJobKind; clipId?: string | null; requested?: boolean },
  ): AnalysisJobRecord {
    const match = this.opts.db.getMatch(matchId);
    if (!match) {
      throw new Error(`Match not found: ${matchId}`);
    }

    const kind: AnalysisJobKind = opts?.kind ?? 'full_match_events';
    // A match that was reopened ends twice: one waiting job is enough, and it has to start over.
    if (!opts?.clipId) {
      const waiting = this.opts.db
        .listAnalysisJobs({ matchId: match.id, limit: 20 })
        .find(
          (j) =>
            j.kind === kind &&
            !j.clip_id &&
            j.id !== this.activeJobId &&
            (j.status === 'queued' || j.status === 'deferred_game_active'),
        );
      if (waiting) {
        if (opts?.requested) this.requested.add(waiting.id);
        const mayRun = this.canRunAnalysis() && (this.getGate() === 'IDLE' || this.requested.has(waiting.id));
        const job =
          this.opts.db.updateAnalysisJob(waiting.id, {
            checkpoint_sec: 0,
            status: mayRun ? 'queued' : 'deferred_game_active',
            error: mayRun ? null : this.waitReason(waiting.id),
          }) ?? waiting;
        if (mayRun) {
          if (!this.queue.includes(job.id)) this.queue.push(job.id);
          this.kick();
        }
        return job;
      }
    }
    const mayRun = this.canRunAnalysis() && (this.getGate() === 'IDLE' || opts?.requested === true);
    const initialStatus = mayRun ? 'queued' : 'deferred_game_active';
    let job = this.opts.db.createAnalysisJob({
      match_id: match.id,
      clip_id: opts?.clipId ?? null,
      game: match.game as GameId,
      kind,
      status: initialStatus,
      detector_version: `v${APP_VERSION}`,
    });

    if (opts?.requested) this.requested.add(job.id);
    if (mayRun) {
      this.queue.push(job.id);
      this.opts.sse.broadcast('analysis.queued', { job });
      this.kick();
    } else {
      job = this.opts.db.updateAnalysisJob(job.id, { error: this.waitReason(job.id) }) ?? job;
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

  /** Replaced originals double the space every match takes; without this the bin grows until recording stops. */
  private emptyOldRecycleBin(): void {
    if (Date.now() - this.lastRecyclePruneMs < 6 * 3_600_000) return;
    this.lastRecyclePruneMs = Date.now();
    try {
      const settings = this.opts.db.getSettings();
      pruneDeletedMedia(settings.clipsDir);
      const days = Number(settings.recycleBinDays ?? 0);
      if (!(days > 0)) return;
      const res = pruneRecycleBin(settings.clipsDir, days);
      if (res.deleted > 0) {
        console.log(
          `[ZeroFrame][RecycleBin] Removed ${res.deleted} file(s) older than ${days} days (${(res.freedBytes / 1024 ** 3).toFixed(1)} GB)`,
        );
      }
    } catch {
      // tried again later
    }
  }

  /** The match played last comes first: it is the one the player looks for. */
  private nextJobIndex(): number {
    let best = -1;
    let bestAt = '';
    this.queue.forEach((id, i) => {
      if (!this.isJobAllowedNow(id)) return;
      const matchId = this.opts.db.getAnalysisJob(id)?.match_id;
      const at = (matchId && this.opts.db.getMatch(matchId)?.started_at) || '';
      if (best < 0 || at > bestAt) [best, bestAt] = [i, at];
    });
    return best;
  }

  private async pumpLoop(): Promise<void> {
    if (this.opts.db.isOpen() && this.canRunAnalysis()) {
      try {
        recycleRetiredFiles(this.opts.db);
        recycleUnfinishedFiles(this.opts.db);
      } catch {
        // tried again on the next run
      }
      this.emptyOldRecycleBin();
    }
    while (!this.disposed && this.queue.length > 0 && this.canRunAnalysis()) {
      // Single low-priority slot; under MENU_QUEUE skip jobs the gate does not allow (they stay queued).
      const pickIdx = this.nextJobIndex();
      if (pickIdx < 0) break;
      const [nextId] = this.queue.splice(pickIdx, 1) as [string];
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
        const tools: AnalysisJobTools = {
          trackWorker: (worker) => {
            this.trackedWorkers.add(worker);
            return () => {
              this.trackedWorkers.delete(worker);
            };
          },
        };
        const result = this.opts.customJobRunner
          ? await this.opts.customJobRunner(running, controller.signal, tools)
          : await this.executeJob(running, controller.signal, tools);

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
            error: this.waitReason(job.id),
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
      this.armStatsBackfill();
    }
  }

  /** The end screen is read before the scoreboard, so on a first match nobody knew yet whose highlight it was. */
  private nameOwnPlayOfTheGame(clipId: string, playerName: string | null | undefined): void {
    if (!playerName) return;
    for (const m of this.opts.db.listMarkers({ clipId })) {
      const featured = m.kind === 'potg' && !m.metadata?.isLocalPlayer ? m.metadata?.featuredPlayer : null;
      if (typeof featured !== 'string' || !isSameName(featured, playerName)) continue;
      this.opts.db.updateMarker(m.id, {
        ...(m.label === `Play of the Game (${featured})` ? { label: 'Your Play of the Game' } : {}),
        metadata: { ...m.metadata, featuredPlayer: playerName, isLocalPlayer: true },
      });
    }
  }

  /** Shown at the match, so the player knows why it stays in several parts. */
  private rememberJoinRefusal(matchId: string, reason: string | null): void {
    const all = this.opts.db.getAppState<Record<string, string>>('join_refused') ?? {};
    if ((all[matchId] ?? null) === reason) return;
    delete all[matchId];
    if (reason) all[matchId] = reason.slice(0, 200);
    this.opts.db.setAppState('join_refused', Object.fromEntries(Object.entries(all).slice(-200)));
  }

  private async executeJob(
    job: AnalysisJobRecord,
    signal: AbortSignal,
    tools: AnalysisJobTools,
  ): Promise<{ markersAdded: number }> {
    let totalMarkersAdded = 0;
    // The menu between two matches is often shorter than one job: finished steps are not repeated.
    let stepsDone = Number(job.checkpoint_sec ?? 0) || 0;
    const stepDone = (step: number): void => {
      stepsDone = step;
      if (this.opts.db.isOpen()) this.opts.db.updateAnalysisJob(job.id, { checkpoint_sec: step });
    };
    const libraryDir = this.opts.db.getSettings().clipsDir;
    let joinedNow = false;
    let eventScanError: string | null = null;
    let textScanError: string | null = null;

    const runEventScan =
      job.kind === 'full_match_events' ||
      job.kind === 'ow2_killfeed' ||
      job.kind === 'valorant_events';
    const runTailOcr = job.kind === 'full_match_events' || job.kind === 'ow2_tail_ocr';

    // 0. Losslessly stitch multi-segment finalized matches BEFORE OCR / event / audio-cue scanning
    //    (matchStitcher filters strictly to source_type === 'segment', so pinned F8 replays never block >=2 segments)
    //    so every marker lands on the single stitched file.
    if ((runEventScan || runTailOcr) && job.match_id && !job.clip_id && !signal.aborted && this.canRunAnalysis()) {
      const stitchFn = this.opts.stitcher ?? stitchMatchSegments;
      const stitchRes = await stitchFn({
        db: this.opts.db,
        matchId: job.match_id,
        clipsDir: libraryDir,
        ffmpegPath: this.opts.ffmpegPath ?? resolveFfmpegBinary(),
        signal,
        trackWorker: tools.trackWorker,
      });
      if (stitchRes.stitched) {
        stepDone(0);
        joinedNow = true;
      }
      if (signal.aborted || !this.canRunAnalysis()) {
        return { markersAdded: 0 };
      }
      const refused = !stitchRes.stitched && !/^(?:fewer_than_two_segments|aborted|match_not_found|db_closed)/.test(stitchRes.reason ?? '');
      this.rememberJoinRefusal(job.match_id, refused ? (stitchRes.reason ?? 'failed') : null);
      if (refused) {
        console.warn(`[ZeroFrame][Stitcher] Match ${job.match_id} stays in separate parts: ${stitchRes.reason}`);
      }
      if (stitchRes.stitched) {
        const segCount = (stitchRes.removedClipIds?.length ?? 0) + 1;
        console.log(
          `[ZeroFrame][Stitcher] Stitched match ${job.match_id} (${segCount} segments -> ${stitchRes.outputPath}, ${stitchRes.totalDurationSec}s, remappedMarkers=${stitchRes.remappedMarkers ?? 0})`
        );
        const refreshedMatch = this.opts.db.getMatch(job.match_id);
        if (refreshedMatch) {
          this.opts.sse.broadcast('match.updated', { match: refreshedMatch });
        }
      }
    }

    const summary = job.match_id ? this.opts.db.getMatchSummary(job.match_id) : null;
    const targetClips: ClipRecord[] = job.clip_id
      ? ([this.opts.db.getClip(job.clip_id, false)].filter(Boolean) as ClipRecord[])
      : (summary?.clips ?? []);

    if (targetClips.length === 0) {
      return { markersAdded: 0 };
    }

    const settings = this.opts.db.getSettings();
    // v7.0: Automatic heuristic RMS Laugh/Hype/Rage labeling is OFF by default!
    // Only runs when explicitly requested (`audio_emotion`) OR user explicitly enabled `autoAudioHighlightsEnabled`.
    // MENU_QUEUE never runs heavy audio-emotion DSP (indexing / OCR / kills / Track 2 cues only).
    const runAudio =
      this.getGate() !== 'MENU_QUEUE' &&
      (job.kind === 'audio_emotion' ||
        (job.kind === 'full_match_events' && Boolean(settings.autoAudioHighlightsEnabled)));

    // 2. Offline Start + Tail OCR on the match's first/final clips (recovers Map/Mode + POTG + Victory/Defeat/Draw!)
    if (runTailOcr && stepsDone < 1 && !signal.aborted && this.canRunAnalysis()) {
      // An F8 replay saved during the match is not its first or last part.
      const recorded = targetClips.filter((c) => c.source_type === 'segment');
      const parts = recorded.length ? recorded : targetClips;
      const firstClip = parts[0]!;
      const lastClip = parts[parts.length - 1]!;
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
      if (tailRes.incomplete) {
        textScanError = 'Reading the text in this recording took too long and stopped early. It is tried again later.';
      } else if (tailRes.status === 'COMPLETED') {
        stepDone(1);
      }
    }

    // 2a. Match stats BEFORE auto-trim (trimming removes the post-match MATCH TIME / summary screens).
    //     Held in memory and written once, after trim, so an abort never leaves a partial record.
    let pendingStats: Extract<ExtractMatchStatsResult, { status: 'COMPLETED' }> | null = null;
    let statsFailed = false;
    const statsWanted = job.kind === 'match_stats' || ((runEventScan || runTailOcr) && !job.clip_id);
    if (statsWanted && job.match_id && !signal.aborted && this.canRunAnalysis()) {
      const match = this.opts.db.getMatch(job.match_id);
      const segments = targetClips.filter((c) => c.source_type === 'segment');
      const statsClip = job.clip_id ? targetClips[0] : segments.length === 1 ? segments[0] : undefined;
      if (
        statsClip &&
        match &&
        match.status === 'completed' &&
        (match.game === 'overwatch2' || match.game === 'valorant') &&
        (job.kind === 'match_stats' || joinedNow || match.matchStats?.version !== MATCH_STATS_VERSION)
      ) {
        const extract = this.opts.statsExtractor ?? extractMatchStats;
        const res = await extract({
          game: match.game,
          filePath: statsClip.file_path,
          ocrWorkerScriptPath: this.opts.ocrWorkerScriptPath,
          ffmpegPath: this.opts.ffmpegPath,
          isGameActive: () => !this.canRunAnalysis(),
          signal,
          trackWorker: tools.trackWorker,
          heroOrAgent: match.heroOrAgent,
          playerName: knownPlayerNames(this.opts.db, match.game)[0] ?? null,
        });
        if (signal.aborted || !this.canRunAnalysis() || res.status === 'ABORTED') {
          return { markersAdded: totalMarkersAdded };
        }
        if (res.status === 'COMPLETED') {
          pendingStats = res;
          rememberPlayerName(this.opts.db, match.game, res.localName);
          this.nameOwnPlayOfTheGame(statsClip.id, res.localName);
          console.log(`[ZeroFrame][MatchStats] ${job.match_id}: ${res.detail}`);
        } else if (res.status === 'FAILED') {
          if (job.kind === 'match_stats') throw new Error(res.detail);
          statsFailed = true;
          console.warn(`[ZeroFrame][MatchStats] ${job.match_id} failed: ${res.detail}`);
        }
      }
    }
    // Finished stats survive an interruption. The video is not trimmed yet, so they fit it as they are; the trim
    // step moves stored stats along.
    const keepStats = (): void => {
      if (!pendingStats || !job.match_id || !this.opts.db.isOpen()) return;
      const current = this.opts.db.getMatch(job.match_id);
      if (!current) return;
      this.opts.db.updateMatchStats(
        job.match_id,
        mergeMatchStats(current.matchStats, pendingStats.stats),
        pendingStats.gameplayDurationSec ?? current.gameplayDurationSec ?? null,
        { mapName: pendingStats.mapName, result: pendingStats.result },
      );
    };
    // 2a'. Kills and deaths. After the result (nothing after it counts) and after the stats pass
    //      (which learns the player's name), but before the trim.
    if (runEventScan && stepsDone < 2) {
      for (const clip of targetClips) {
        if (signal.aborted || !this.canRunAnalysis()) {
          keepStats();
          return { markersAdded: totalMarkersAdded };
        }
        if (clip.game === 'overwatch2' || clip.game === 'valorant' || clip.game === 'the_finals') {
          let res = await this.opts.scanner.scanClip(clip, { signal });
          // Another scan (a single clip, started by hand) holds the scanner: wait, instead of skipping this match.
          for (let i = 0; i < 600 && res.status === 'FAILED' && /already busy/i.test(res.detail ?? ''); i += 1) {
            await new Promise((r) => setTimeout(r, 1000));
            if (signal.aborted || !this.canRunAnalysis()) {
              keepStats();
              return { markersAdded: totalMarkersAdded };
            }
            res = await this.opts.scanner.scanClip(clip, { signal });
          }
          if (res.status === 'DEFERRED_GAME_ACTIVE') {
            keepStats();
            return { markersAdded: totalMarkersAdded };
          }
          if (res.status === 'FAILED' && !signal.aborted) {
            eventScanError ??= res.detail || 'Event scan failed';
          }
          totalMarkersAdded += res.markersAdded;
        }
      }
      if (!eventScanError && !textScanError && !signal.aborted && this.canRunAnalysis()) stepDone(2);
    }
    // The scoreboard is older than the last deaths. Also done for stats an interrupted run stored earlier.
    const recordings = targetClips.filter((c) => c.source_type === 'segment');
    if (job.match_id && recordings.length === 1 && !eventScanError && !signal.aborted && this.opts.db.isOpen()) {
      const deaths = this.opts.db
        .listMarkers({ clipId: recordings[0]!.id })
        .filter((m) => m.kind === 'death' && isTrustedMarker(m))
        .map((m) => m.timestamp_sec);
      const stored = this.opts.db.getMatch(job.match_id);
      if (pendingStats) pendingStats = { ...pendingStats, stats: addDeathsAfterBoard(pendingStats.stats, deaths) };
      else if (stored?.matchStats) {
        const counted = addDeathsAfterBoard(stored.matchStats, deaths);
        if (counted.playerStats?.d !== stored.matchStats.playerStats?.d) {
          this.opts.db.updateMatchStats(job.match_id, counted, stored.gameplayDurationSec ?? null, {});
        }
      }
    }

    // 1b. Additive Track 2 SFX audio cues — OFF by default unless explicitly opted in via
    //     `autoAudioCuesEnabled === true` AND well-separated templates exist for the clip's game.
    const autoAudioCuesEnabled =
      (settings as unknown as Record<string, unknown>).autoAudioCuesEnabled === true;
    if (runEventScan && autoAudioCuesEnabled) {
      const cueStateDir = cueStateDirForDb(this.opts.db.dbPath);
      const cueStore = loadCueTemplateStore(cueStateDir);
      for (const clip of targetClips) {
        if (signal.aborted || !this.canRunAnalysis()) return { markersAdded: totalMarkersAdded };
        if (!hasWellSeparatedTemplatesForGame(cueStore, clip.game)) continue;
        try {
          const cueRes = await applyAudioCueMarkersToClip({
            db: this.opts.db,
            clip,
            stateDir: cueStateDir,
            isGameActive: () => !this.canRunAnalysis(),
            signal,
          });
          totalMarkersAdded += cueRes.markersAdded;
        } catch {
          // audio cues are best-effort and never fail the job
        }
      }
    }

    let trimmedFrontSec = 0;

    // 2b. Offline lossless boundary trim on finalized single-segment match (MENU_QUEUE or IDLE only).
    //     Selects ONLY `source_type === 'segment'` clips so pinned F8 replays never block eligibility.
    //     A failed stats pass keeps the file whole so backfill can still read its post-match screens.
    const trimGate = this.getGate();
    if (
      settings.autoTrimMatches !== false &&
      !statsFailed &&
      !textScanError &&
      (runEventScan || runTailOcr) &&
      job.match_id &&
      !job.clip_id &&
      (trimGate === 'MENU_QUEUE' || trimGate === 'IDLE') &&
      !signal.aborted &&
      this.canRunAnalysis()
    ) {
      const latestMatch = this.opts.db.getMatch(job.match_id);
      const latestSummary = this.opts.db.getMatchSummary(job.match_id);
      const segmentClips = (latestSummary?.clips ?? []).filter(
        (c) => c.source_type === 'segment',
      );
      if (latestMatch && latestMatch.status === 'completed' && segmentClips.length === 1) {
        const onlyClip = segmentClips[0]!;
        const allMarkers = this.opts.db.listMarkers({ clipId: onlyClip.id });
        // Pre-match (map vote, hero bans) was recorded on purpose: never cut the front off it.
        const bounds = computeSafeAutoTrimBounds(onlyClip, allMarkers, {
          keepLeading: settings.includePreMatch !== false,
        });
        if (bounds) {
          const { startSec, endSec } = bounds;
          const trimFn = this.opts.trimmer ?? trimMatchBoundaries;
          try {
            const trimRes = await trimFn({
              db: this.opts.db,
              matchId: job.match_id,
              clipsDir: libraryDir,
              ffmpegPath: this.opts.ffmpegPath ?? resolveFfmpegBinary(),
              startSec,
              endSec,
              signal,
              trackWorker: tools.trackWorker,
            });
            if (trimRes.trimmed) {
              trimmedFrontSec = trimRes.startSec ?? startSec;
              console.log(
                `[ZeroFrame][Trimmer] Trimmed match ${job.match_id} [${trimRes.startSec}s..${trimRes.endSec}s] -> ${trimRes.newDurationSec}s (shifted=${trimRes.shiftedMarkers ?? 0}, dropped=${trimRes.droppedMarkers ?? 0})`,
              );
              const refreshed = this.opts.db.getMatch(job.match_id);
              if (refreshed) {
                this.opts.sse.broadcast('match.updated', { match: refreshed });
              }
              const updatedClip = this.opts.db.getClip(onlyClip.id, false);
              if (updatedClip) {
                const idx = targetClips.findIndex((c) => c.id === updatedClip.id);
                if (idx >= 0) targetClips[idx] = updatedClip;
              }
            }
          } catch {
            // Offline boundary trimming is best-effort and never fails the analysis job
          }
        }
      }
    }

    // 2c. Persist stats, re-based onto the trimmed timeline. A completed trim must be re-based even if
    //     the gate has closed since; otherwise an abort writes nothing.
    if (job.match_id && this.opts.db.isOpen() && (trimmedFrontSec > 0 || (!signal.aborted && this.canRunAnalysis()))) {
      const current = this.opts.db.getMatch(job.match_id);
      // Fresh stats are on the pre-trim timeline; stored ones are only re-based when a trim just ran.
      const stats = pendingStats
        ? mergeMatchStats(current?.matchStats, shiftMatchStats(pendingStats.stats, trimmedFrontSec))
        : trimmedFrontSec > 0 && current?.matchStats
          ? shiftMatchStats(current.matchStats, trimmedFrontSec)
          : null;
      if (current && stats) {
        const saved = this.opts.db.updateMatchStats(
          job.match_id,
          stats,
          pendingStats?.gameplayDurationSec ?? current.gameplayDurationSec ?? null,
          { mapName: pendingStats?.mapName, result: pendingStats?.result },
        );
        if (saved) this.opts.sse.broadcast('match.updated', { match: saved });
      }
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

    // Everything else is stored; the job still has to say that the events are missing.
    if (eventScanError ?? textScanError) throw new Error((eventScanError ?? textScanError)!);
    return { markersAdded: totalMarkersAdded };
  }

  public dispose(): void {
    this.disposed = true;
    this.clearMenuTimer();
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
    for (const w of [...this.trackedWorkers]) killWorkerTree(w);
    this.trackedWorkers.clear();
    this.queue.length = 0;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    this.activeJobId = null;
  }
}
