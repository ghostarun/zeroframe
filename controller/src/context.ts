import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GAME_PROFILE_POLICIES, type CaptureBackend, type PlayerObsSetup, type PlayerRecordFolder, type RecordHealth } from './capture/backend.js';
import { listRecordingFiles, normalizePathKey, samePath, type RecordingFile } from './capture/recordingFiles.js';
import { isManualCaptureOwner, type CaptureOwner } from './capture/universalCapture.js';
import type { ZeroFrameDB } from './db.js';
import { AnalysisSchedulerService } from './services/analysisScheduler.js';
import { AudioEmotionScannerService } from './services/audioEmotionScanner.js';
import { describeCapture, type CaptureHeadline } from './services/captureHeadline.js';
import { ExportService } from './services/exporter.js';
import { FpsGuardService } from './services/fpsGuard.js';
import { GameWatcherService, WATCHED_COMPETITIVE_GAMES, type GameWatcherOptions } from './services/gameWatcher.js';
import { DEFAULT_HOTKEYS, hotkeyLabel, hotkeyTag, describeCaptureKeys } from './services/hotkeys.js';
import { HypeCoordinator } from './services/hype.js';
import { MatchDetectorService, shouldUseMenuOnlyOcr, type MatchPhase } from './services/matchDetector.js';
import { retireFile } from './services/matchStitcher.js';
import { isPlayerRecording, notePlayerRecording } from './services/playerRecordings.js';
import { readAvailableObsEncoders } from './services/obsEncoders.js';
import { MediaProbeService } from './services/mediaProbe.js';
import { MontageService } from './services/montage.js';
import type { ObsLauncherService, ObsLauncherStatus } from './services/obsLauncher.js';
import {
  PresentMonSidecarService,
  type PresentMonSidecarOptions,
} from './services/presentMonSidecar.js';
import { QueueAlertService, type AlertFetchFn } from './services/queueAlerts.js';
import { StorageQuotaService } from './services/quota.js';
import { ArchiveService } from './services/archive.js';
import {
  RecordingSupervisor,
  type RecordingExpectation,
  type RecordingSupervisorStatus,
  type SupervisorAlert,
  LOW_DISK_BYTES,
} from './services/recordingSupervisor.js';
import { ScannerBridgeService } from './services/scannerBridge.js';
import { SseHub } from './services/sse.js';
import { inspectTestVideo, runTestRecording, type TestRecordingResult } from './services/testRecording.js';
import { StreamExtensionManager } from './services/streamExtensionManager.js';
import { StreamKitBridgeService } from './services/streamKitBridge.js';
import { ThumbnailerService, type ThumbnailerOptions } from './services/thumbnailer.js';
import { HomeReadyService } from './services/homeReady.js';
import {
  ValorantLogWatcher,
  type ValorantLogEvent,
  type ValorantLogWatcherOptions,
} from './services/valorantLogWatcher.js';
import type {
  CaptureFeedbackStyle,
  CaptureMode,
  CaptureStatus,
  ClipRecord,
  GameId,
  MatchRecord,
  SessionRecord,
  TriggerDecisionEntry,
  TriggerDecisionOutcome,
  TriggerDecisionSource,
} from './types.js';
import { SquadService, defaultSquadStateDir, type SquadServiceOptions } from './squad/squadService.js';
import { getOutputRoot, isFolderWritable, isLibraryReadOnly } from './paths.js';
import { withMediaLock } from './services/mediaLock.js';
import { freeSpaceFromDeleted } from './services/deletedMedia.js';
import { organizeSavedClipFile, organizeSavedClipFileAsync } from './services/clipOrganizer.js';
import { relinkMissingLibraryFiles, sweepStaleTempFiles } from './services/libraryRelinker.js';
import { WebcamOverlayService, type WebcamBackendLike } from './services/webcamOverlay.js';
import { explainWebcamError, WebcamSidecarService } from './services/webcamSidecar.js';
import { UiProfileStore } from './services/uiProfile/store.js';

export type { CaptureOwner } from './capture/universalCapture.js';

export interface ControllerContextOptions {
  db: ZeroFrameDB;
  backend: CaptureBackend;
  benchDir?: string;
  studioDistDir?: string;
  scannerScriptPath?: string;
  ocrWorkerScriptPath?: string;
  enableMatchDetector?: boolean;
  hypeAftermathDelayOverrideMs?: number;
  mediaProbe?: MediaProbeService;
  gameWatcherOptions?: Partial<
    Omit<GameWatcherOptions, 'sse' | 'onGameStarted' | 'onGameExited' | 'onIdleStateChanged'>
  >;
  thumbnailerOptions?: Partial<Omit<ThumbnailerOptions, 'db' | 'sse' | 'isGameActive'>>;
  presentMonOptions?: Partial<Omit<PresentMonSidecarOptions, 'sse'>>;
  alertFetchFn?: AlertFetchFn;
  /** Squad Hub overrides (tests: stateDir, hubPort, supervisor/tunnel factories). */
  squadOptions?: Partial<SquadServiceOptions>;
  /** Zero-FPS VALORANT ShooterGame.log tailer overrides (tests: logPath, pollIntervalMs). */
  valorantLogWatcherOptions?: ValorantLogWatcherOptions;
  /**
   * v9.0.0: keep comparing "a match is live" with "OBS is recording" and repair any difference.
   * Defaults to `enableMatchDetector`.
   */
  enableRecordingSupervisor?: boolean;
  supervisorIntervalMs?: number;
  /** v9.0.0: starts OBS when it is needed and explains why it cannot be reached. */
  obsLauncher?: ObsLauncherService;
}

const MATCH_ENDED_BODY = 'The video is being added to your library. Kills, deaths and the map follow once you stop playing.';

/** v9.0.0: who opened the match that is being recorded. Decides who may resume, stop or replace it. */
export type ActiveMatchSource =
  | 'detector'
  | 'valorant_log'
  | 'session'
  | 'immediate'
  | 'failsafe'
  | 'manual'
  | 'recovered'
  | 'orphan';

/** A match that was detected while OBS could not record. Retried until it works or the match is over. */
interface PendingStart {
  id: string;
  source: 'detector' | 'valorant_log' | 'session' | 'immediate' | 'failsafe';
  game: GameId;
  mode: 'full_match' | 'session_continuous';
  reason: string;
  phase?: MatchPhase;
  mapName: string | null;
  gameMode: string | null;
  queueType: string | null;
  agentName: string | null;
  sinceMs: number;
}

/** Written to the database while a match records, so a crash or power cut never loses its footage. */
interface CaptureJournal {
  matchId: string;
  sessionId: string | null;
  source: ActiveMatchSource;
  game: GameId;
  startedMs: number;
  /** `owned: false` = the player's own OBS recording. */
  files: Array<{ path: string; startedAt: string; owned?: boolean }>;
  updatedAt: string;
}

const CAPTURE_JOURNAL_KEY = 'capture_journal';
const PLAYER_FOLDER_KEY = 'player_obs_folder';
const PLAYER_SETUP_KEY = 'player_obs_setup';
/** The match that was being recorded when ZeroFrame was closed, or when the game crashed or was closed. */
interface QuitMatch {
  matchId: string;
  game: GameId;
  mapName: string | null;
  endedAtMs: number;
  /** Its own entry for now: joined with the interrupted match when the map turns out to be the same. */
  openedInstead?: string;
}
const QUIT_MATCH_KEY = 'match_open_at_quit';
/** Back within this time while a round runs: still the same match. */
const QUIT_MATCH_MAX_MS = 4 * 60_000;
/** Later than that it takes proof: the same map, read both times. */
const QUIT_MATCH_SAME_MAP_MAX_MS = 10 * 60_000;
/** A recording without its game is closed after this long (covers a crash + restart of the game). */
const GAME_GONE_GRACE_MS = 20_000;
/** VALORANT says "in match" but never named the map: this many checks before it is recorded anyway. */
const UNKNOWN_MAP_START_HITS = 15;
const EXCLUSIVE_WATCHDOG_MS = 120_000;

/** Why the auto-arm logic runs. */
export type AutoArmTrigger = 'game_started' | 'obs_connected' | 'mode_changed';

export interface RecordingSafetyStatus {
  supervisor: RecordingSupervisorStatus | null;
  /** A match was detected but OBS is not recording it yet. */
  pendingMatch: { game: GameId; reason: string; since: string } | null;
  activeSource: ActiveMatchSource | null;
  obs: ObsLauncherStatus | null;
  /** Why detection cannot be trusted right now, in plain words. Null when it works. */
  detectionProblem: string | null;
  /** Worth saying but nothing to fix: the game picture stands still, usually because the game is minimised. */
  pictureStandsStill: boolean;
}

export type { CaptureHeadline } from './services/captureHeadline.js';

export class ControllerContext {
  public readonly db: ZeroFrameDB;
  public readonly backend: CaptureBackend;
  public readonly sse: SseHub;
  public readonly quota: StorageQuotaService;
  public readonly archive: ArchiveService;
  /** Set when the library had to be restored at start: shown in Studio until the next start. */
  public libraryNotice: string | null = null;
  public readonly hype: HypeCoordinator;
  public readonly exporter: ExportService;
  public readonly montage: MontageService;
  public readonly mediaProbe: MediaProbeService;
  public readonly gameWatcher: GameWatcherService;
  private obsDisconnectWarned = false;
  public readonly thumbnailer: ThumbnailerService;
  public readonly homeReady: HomeReadyService;
  public readonly presentMon: PresentMonSidecarService;
  public readonly scanner: ScannerBridgeService;
  public readonly audioScanner: AudioEmotionScannerService;
  public readonly analysisScheduler: AnalysisSchedulerService;
  public readonly streamKit: StreamKitBridgeService;
  public readonly queueAlerts: QueueAlertService;
  public readonly streamExtension: StreamExtensionManager;
  public readonly matchDetector: MatchDetectorService;
  public readonly fpsGuard: FpsGuardService;
  public readonly squad: SquadService;
  public readonly valorantLogWatcher: ValorantLogWatcher;
  public readonly webcamOverlay: WebcamOverlayService;
  public readonly uiProfileStore: UiProfileStore;
  public readonly webcamSidecar: WebcamSidecarService;
  public readonly benchDir?: string;
  public readonly studioDistDir?: string;
  public requestShutdown?: () => Promise<void>;

  public activeSessionId: string | null = null;
  public activeMatchId: string | null = null;
  public activeMatchStartedMs: number | null = null;
  private activeRecordingUuid: string | null = null;
  private lastLiveVocalEventMs = 0;
  private finalizingMatchId: string | null = null;
  private finalizingMatchStartedMs: number | null = null;
  private finalizingSessionId: string | null = null;
  private finalizingRecordingUuid: string | null = null;
  private finalizingTimer: NodeJS.Timeout | null = null;
  private readonly recordingUuidToMatchId = new Map<string, string>();
  private readonly outputPathToMatchId = new Map<string, string>();
  private lastEndedMatch: {
    matchId: string;
    game: GameId;
    endedAtMs: number;
    hadEndBanner: boolean;
    /** Another game was loading when it ended. */
    nextGameLoading: boolean;
    mapName: string | null;
  } | null = null;
  public lastAutoScannedClipIds: string[] = [];
  private disposed = false;
  private pendingAutoScanPromise: Promise<void> | null = null;
  private readonly deferredProbeClipIds = new Set<string>();
  private readonly handledReplayPaths = new Set<string>();
  private readonly unsubscribeBackend: () => void;
  /** Serializes async VALORANT log handling so start/end never interleave. */
  private valorantLogChain: Promise<void> = Promise.resolve();
  /** Tracks explicit user manual stop for the active game session so auto-arm won't force-restart. */
  private manualStopGame: GameId | null = null;
  /** Serializes auto-arm reconciliation across game.started and obs.connected events. */
  private autoArmChain: Promise<void> = Promise.resolve();
  /** In-memory ring buffer (last 100 entries) of structured capture trigger decisions. */
  private readonly triggerDecisions: TriggerDecisionEntry[] = [];
  private triggerDecisionSeq = 0;

  // ---- v9.0.0 recording safety net ----
  private readonly supervisor: RecordingSupervisor | null;
  public readonly obsLauncher: ObsLauncherService | null;
  /** Source of the match in `activeMatchId`; keyed because routes may set `activeMatchId` directly. */
  private activeSource: { matchId: string; source: ActiveMatchSource } | null = null;
  private pendingStart: PendingStart | null = null;
  private recordingHolds = 0;
  /** Recording operations waiting for the running one. */
  private exclusiveWaiting = 0;
  private testRecordingRunning = false;
  /** Files of test recordings: deleted right away, never part of the library. */
  private readonly testRecordingFiles = new Set<string>();
  private captureShutdown = false;
  private gameGoneSinceMs: number | null = null;
  private valorantMissedStartHits = 0;
  private valorantEndedHits = 0;
  private failSafeAlertedGame: GameId | null = null;
  private lastOpenedFile: { path: string; startedAt: string; owned: boolean } | null = null;
  private recoveryPromise: Promise<void> | null = null;
  private readonly settleTimers = new Map<string, NodeJS.Timeout>();
  /** The last library entry removed because no footage had arrived for it. */
  private emptiedMatch: MatchRecord | null = null;
  /** v9.0.0: the match the detector itself opened; only such a recording may be thrown away as a false start. */
  private detectorOpenedMatchId: string | null = null;
  /** v9.0.0: false starts whose last file is still on its way, then those already removed. */
  private readonly falseStarts = new Set<string>();
  private readonly droppedFalseStarts = new Set<string>();
  /** VALORANT: the client got past the loading screen since the last match ended. */
  private valorantRoundsSeen = false;
  /** What the previous run was recording when it ended (read before anything can overwrite it). */
  private bootJournal: CaptureJournal | null = null;
  /** Set for a few minutes after a start when the previous run was closed in the middle of a match. */
  private quitMatch: QuitMatch | null = null;
  private lastPersistedMatchId: string | null = null;
  /** VALORANT: the mode its log named for a match. The library assumes 'competitive' until then, which proves nothing. */
  private readonly namedModes = new Map<string, string>();
  /** The player's own OBS recording was already running when this match began: it is not split and not stopped. */
  private readonly foreignRecordingMatches = new Set<string>();
  /** Universal Capture ("Any App"), so that its session can be ended when OBS stopped or the drive is full. */
  public anyAppRecorder: {
    getStatus(): { recording: boolean };
    stopSession(reason: 'recording_lost' | 'disk_full'): Promise<unknown>;
  } | null = null;
  private anyAppLostChecks = 0;
  /** One recording operation at a time: start, stop, game exit and recovery must never interleave. */
  private readonly exclusiveScope = new AsyncLocalStorage<{ active: boolean } | null>();
  private exclusiveChain: Promise<unknown> = Promise.resolve();

  /**
   * Runs `fn` after every earlier recording operation has finished. Calls made from inside `fn` run directly.
   * A stuck operation blocks the queue for two minutes at most.
   */
  public runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.exclusiveScope.getStore()?.active) return fn();
    this.exclusiveWaiting += 1;
    const run = this.exclusiveChain.then(() => {
      this.exclusiveWaiting -= 1;
      const scope = { active: true };
      return this.exclusiveScope.run(scope, async () => {
        try {
          return await fn();
        } finally {
          scope.active = false;
        }
      });
    });
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    let watchdog: NodeJS.Timeout | null = null;
    this.exclusiveChain = Promise.race([
      settled,
      new Promise<void>((resolve) => {
        watchdog = setTimeout(() => {
          this.logLifecycle('Recording', 'A recording operation is stuck; continuing without it');
          resolve();
        }, EXCLUSIVE_WATCHDOG_MS);
        watchdog.unref?.();
      }),
    ]).finally(() => {
      if (watchdog) clearTimeout(watchdog);
    });
    return run;
  }

  public getActiveMatchSource(): ActiveMatchSource | null {
    if (!this.activeMatchId) return null;
    // Set directly by a route or Universal Capture: the user started it.
    return this.activeSource?.matchId === this.activeMatchId ? this.activeSource.source : 'manual';
  }

  /** Makes `match` the one being recorded and remembers it on disk. */
  public setActiveMatch(match: MatchRecord, source: ActiveMatchSource): void {
    this.activeMatchId = match.id;
    this.activeMatchStartedMs = Date.parse(match.started_at) || Date.now();
    this.activeSource = { matchId: match.id, source };
    this.pendingStart = null;
    this.gameGoneSinceMs = null;
    this.allocateRecordingUuid(match.id);
    this.writeCaptureJournal();
    this.squad?.refreshPresence();
  }

  private releaseActiveMatch(): void {
    this.activeMatchId = null;
    this.activeMatchStartedMs = null;
    this.activeSource = null;
    this.gameGoneSinceMs = null;
    this.squad?.refreshPresence();
  }

  /** Marks of the recorded match that began around `startedAtMs`: what a friend may also have seen. */
  private squadMarkers(game: string, startedAtMs: number): Array<{ kind: string; label: string; atMs: number }> {
    const near = this.db.listMatches({ game: game as GameId, limit: 50 })
      .map((m) => ({ m, off: Math.abs(Date.parse(m.started_at) - startedAtMs) }))
      .filter((x) => x.off <= 3 * 60_000)
      .sort((a, b) => a.off - b.off)[0]?.m;
    if (!near) return [];
    const rank: Record<string, number> = { potg: 0, ace: 1, clutch: 2, multikill: 3, kill: 4, death: 5, bookmark: 1 };
    const out: Array<{ kind: string; label: string; atMs: number }> = [];
    for (const c of this.db.getMatchSummary(near.id)?.clips ?? []) {
      const start = c.started_at ? Date.parse(c.started_at) : NaN;
      if (!Number.isFinite(start)) continue;
      for (const mk of this.db.listMarkers({ clipId: c.id })) {
        if (mk.dismissed || rank[mk.kind] === undefined) continue;
        out.push({ kind: mk.kind, label: mk.label, atMs: start + mk.timestamp_sec * 1000 });
      }
    }
    return out.sort((a, b) => rank[a.kind]! - rank[b.kind]! || a.atMs - b.atMs).slice(0, 12).sort((a, b) => a.atMs - b.atMs);
  }

  /** Library entry + session for a recording that is confirmed running. */
  private async openRecordedMatch(input: {
    source: ActiveMatchSource;
    game: GameId;
    mode: CaptureMode;
    mapName?: string | null;
    gameMode?: string | null;
    queueType?: string | null;
    agentName?: string | null;
    labelSource?: 'ocr' | 'inferred';
    phase?: MatchPhase;
  }): Promise<MatchRecord> {
    const session = await this.ensureActiveSession({ game: input.game, mode: input.mode });
    const continued = this.continueQuitMatch(input);
    if (continued) return continued;
    let match = this.db.createMatch({
      session_id: session.id,
      game: input.game,
      map_name: input.mapName ?? null,
      game_mode: input.gameMode ?? null,
      queue_type: input.queueType ?? null,
      started_at: new Date().toISOString(),
      status: 'recording',
      label_source: input.labelSource ?? 'inferred',
    });
    if (input.agentName) {
      match = this.db.updateMatchMeta(match.id, { heroOrAgent: input.agentName }) ?? match;
    }
    if (input.gameMode) this.namedModes.set(match.id, input.gameMode);
    this.setActiveMatch(match, input.source);
    if (this.quitMatch) this.quitMatch.openedInstead = match.id;
    this.sse.broadcast('match.created', { match });
    return match;
  }

  /** A match that is about to be completed is needed again: its 30-second timer must not close it. */
  private takeBackFinalizingMatch(matchId: string): void {
    this.falseStarts.delete(matchId);
    this.cancelSettleTimer(matchId);
    if (this.finalizingMatchId !== matchId) return;
    if (this.finalizingTimer) clearTimeout(this.finalizingTimer);
    this.finalizingTimer = null;
    this.finalizingMatchId = null;
    this.finalizingMatchStartedMs = null;
    this.finalizingSessionId = null;
    this.finalizingRecordingUuid = null;
  }

  /** ZeroFrame or the game was closed and opened again while this match runs: go on with its entry, not a second one. */
  private continueQuitMatch(input: {
    source: ActiveMatchSource;
    game: GameId;
    mapName?: string | null;
    gameMode?: string | null;
    phase?: MatchPhase;
  }): MatchRecord | null {
    const quit = this.quitMatch;
    this.quitMatch = null;
    if (!quit || quit.game !== input.game || input.source === 'manual') return null;
    const ageMs = Date.now() - quit.endedAtMs;
    if (ageMs > QUIT_MATCH_SAME_MAP_MAX_MS) return null;
    const before = this.db.getMatch(quit.matchId);
    if (!before) return null;
    const maps = [before.map_name ?? quit.mapName, input.mapName].map((m) => m?.trim().toLowerCase());
    if (maps[0] && maps[1] && maps[0] !== maps[1]) return null;
    if (this.isOtherValorantMode(before, input.gameMode)) return null;
    const sameMap = Boolean(maps[0] && maps[1]);
    if (!sameMap && (ageMs > QUIT_MATCH_MAX_MS || input.phase === 'pre_match')) {
      // Hero select looks the same in a new match: the map decides, as soon as it is read.
      this.quitMatch = quit;
      return null;
    }
    this.takeBackFinalizingMatch(before.id);
    const match =
      this.db.updateMatch(before.id, {
        status: 'recording',
        ended_at: null,
        map_name: before.map_name ? undefined : (input.mapName ?? undefined),
        game_mode: before.game_mode ? undefined : (input.gameMode ?? undefined),
      }) ?? before;
    this.setActiveMatch(match, input.source);
    this.sse.broadcast('match.updated', { match });
    this.logLifecycle('Recovery', 'This match was interrupted; its recording goes on in the same entry', {
      matchId: match.id,
    });
    return match;
  }

  /** VALORANT has few maps, but its log names the mode. */
  private isOtherValorantMode(before: MatchRecord, mode: string | null | undefined): boolean {
    const earlier = this.namedModes.get(before.id);
    return before.game === 'valorant' && Boolean(earlier && mode && earlier !== mode);
  }

  /** The map of the running match was read: is it the interrupted match, opened as a second entry? */
  private joinInterruptedMatch(): void {
    const quit = this.quitMatch;
    const source = this.getActiveMatchSource();
    if (!quit?.openedInstead || !source || quit.openedInstead !== this.activeMatchId || source === 'manual') return;
    const part = this.db.getMatch(quit.openedInstead);
    if (!part?.map_name) return;
    this.quitMatch = null;
    const before = this.db.getMatch(quit.matchId);
    const earlierMap = (before?.map_name ?? quit.mapName)?.trim().toLowerCase();
    if (!before || earlierMap !== part.map_name.trim().toLowerCase()) return;
    if (this.isOtherValorantMode(before, this.namedModes.get(part.id))) return;
    this.takeBackFinalizingMatch(before.id);
    if (!this.db.mergeMatches(before.id, part.id)) return;
    for (const known of [this.outputPathToMatchId, this.recordingUuidToMatchId]) {
      for (const [key, matchId] of known) if (matchId === part.id) known.set(key, before.id);
    }
    if (this.foreignRecordingMatches.delete(part.id)) this.foreignRecordingMatches.add(before.id);
    const match =
      this.db.updateMatch(before.id, {
        status: 'recording',
        ended_at: null,
        map_name: before.map_name ? undefined : part.map_name,
        game_mode: before.game_mode ? undefined : (part.game_mode ?? undefined),
      }) ?? before;
    this.setActiveMatch(match, source);
    this.sse.broadcast('match.deleted', { id: part.id, reason: 'merged' });
    this.sse.broadcast('match.updated', { match });
    this.logLifecycle('Recovery', 'Same map as the interrupted match: both parts are one entry again', { matchId: match.id });
  }

  private setPendingStart(input: Omit<PendingStart, 'id' | 'sinceMs'>): void {
    const same = this.pendingStart?.game === input.game && this.pendingStart.source === input.source;
    this.pendingStart = {
      ...input,
      id: same ? this.pendingStart!.id : `pending_${crypto.randomUUID().slice(0, 8)}`,
      sinceMs: same ? this.pendingStart!.sinceMs : Date.now(),
      mapName: input.mapName ?? (same ? this.pendingStart!.mapName : null),
      gameMode: input.gameMode ?? (same ? this.pendingStart!.gameMode : null),
      queueType: input.queueType ?? (same ? this.pendingStart!.queueType : null),
      agentName: input.agentName ?? (same ? this.pendingStart!.agentName : null),
    };
  }

  private clearPendingStart(reason: string): void {
    if (!this.pendingStart) return;
    this.logLifecycle('Recording', 'No longer waiting to start a recording', {
      game: this.pendingStart.game,
      source: this.pendingStart.source,
      reason,
    });
    this.pendingStart = null;
  }

  /** Stops whatever ZeroFrame is recording and leaves OBS idle. The supervisor re-checks that it really stopped. */
  public async returnToStandby(): Promise<void> {
    if (typeof this.backend.enterIdleStandby === 'function') {
      await this.backend.enterIdleStandby();
      return;
    }
    const st = await this.backend.getStatus();
    if (st.recordingActive) await this.backend.stopFullMatch();
  }

  /** Suspends the supervisor while a tool (A/B benchmark, preflight test) records on purpose. */
  public holdRecordingSupervision(): () => void {
    this.recordingHolds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.recordingHolds = Math.max(0, this.recordingHolds - 1);
    };
  }

  /**
   * v9.0.0: records a few seconds, checks the file and deletes it again. Answers "does recording work on this PC?"
   * before the first match. A match that starts meanwhile ends the test at once.
   */
  public async runTestRecording(seconds?: number): Promise<TestRecordingResult> {
    const refuse = (message: string): TestRecordingResult => ({
      ok: false,
      message,
      durationSec: null,
      sizeBytes: null,
      folder: null,
    });
    const { startRecordOnly, stopRecordOnly } = this.backend;
    if (isLibraryReadOnly()) return refuse('This copy of ZeroFrame is read-only, so it does not record.');
    if (!startRecordOnly || !stopRecordOnly) return refuse('OBS is not connected.');
    if (this.testRecordingRunning) return refuse('A test recording is already running.');
    this.testRecordingRunning = true;
    const release = this.holdRecordingSupervision();
    try {
      return await this.runExclusive(async () => {
        const status = await this.backend.getStatus();
        if (!status.connected) return refuse('OBS is not connected. Start OBS and try again.');
        if (status.recordingActive || this.activeMatchId || this.pendingStart || this.isManualCaptureOwned()) {
          return refuse('OBS is already recording. Run the test when that is finished.');
        }
        if (status.streamingActive) return refuse('You are live. Run the test after the stream.');
        await this.prepareRecordFolder().catch(() => false);
        const openGame = this.gameWatcher.getStatus().activeGame;
        return runTestRecording({
          seconds,
          gameName: openGame ? (GAME_PROFILE_POLICIES[openGame]?.displayName ?? null) : null,
          inspect: (file) => inspectTestVideo(file),
          clipsDir: this.getClipsDir(),
          start: () => startRecordOnly.call(this.backend),
          stop: () => stopRecordOnly.call(this.backend),
          getRecordingPath: () => this.backend.getCurrentRecordingPath?.() ?? null,
          isRecording: async () => (await this.backend.getStatus()).recordingActive,
          probe: (file) => this.mediaProbe.probeFile(file),
          tryOtherEncoder: () => this.tryOtherEncoder(),
          shouldAbort: () => this.exclusiveWaiting > 0 || this.captureShutdown || this.disposed,
          onFile: (file) => this.testRecordingFiles.add(normalizePathKey(file)),
        });
      });
    } finally {
      this.testRecordingRunning = false;
      release();
    }
  }

  private isTestRecordingFile(filePath: string): boolean {
    return Boolean(filePath) && this.testRecordingFiles.has(normalizePathKey(filePath));
  }

  /** v9.0.0: the one sentence Studio, tray and widget show about what ZeroFrame is doing. */
  public getCaptureHeadline(status: CaptureStatus, safety = this.getRecordingSafetyStatus()): CaptureHeadline {
    const settings = this.db.getSettings();
    const source = safety.activeSource;
    const gw = this.gameWatcher.getStatus();
    const activeGame = gw.activeGame;
    const recorded = this.activeMatchId ? this.db.getMatch(this.activeMatchId)?.game : null;
    const game = recorded ?? safety.pendingMatch?.game ?? activeGame;
    return describeCapture({
      status,
      mode: settings.mode,
      gameName: game ? (GAME_PROFILE_POLICIES[game]?.displayName ?? null) : null,
      gameActive: activeGame !== null,
      manual: source === 'manual' || source === 'orphan' || this.isManualCaptureOwned(),
      matchLive: this.activeMatchId !== null,
      autoDetectionOn: this.matchDetector.getStatus().enabled,
      gameWatchOn: gw.enabled,
      gameWatchFails: gw.stalled === true || (activeGame === null && (gw.scanFailures ?? 0) >= 3),
      supervisor: safety.supervisor,
      pendingMatch: safety.pendingMatch !== null,
      obsMessage: safety.obs?.message ?? null,
      detectionProblem: safety.detectionProblem,
      pictureStandsStill: safety.pictureStandsStill,
      recordingStandsStill: this.activeMatchId !== null && this.matchDetector.getStatus().captureFrozen,
      gameSoundMissing: this.gameSoundMissing,
      stoppedByPlayer:
        activeGame !== null && this.manualStopGame === activeGame && this.matchDetector.getStatus().state === 'in_match',
      clipKey: settings.hotkeyClip || DEFAULT_HOTKEYS.hotkeyClip,
    });
  }

  private broadcastRecordingSafety(): void {
    const safety = this.getRecordingSafetyStatus();
    void this.backend
      .getStatus()
      .then((status) => this.getCaptureHeadline(status, safety))
      .catch(() => null)
      .then((headline) => {
        if (!this.disposed) this.sse.broadcast('recording.safety', { ...safety, headline });
      });
  }

  private writeCaptureJournal(): void {
    if (!this.activeMatchId || !this.db.isOpen() || isLibraryReadOnly()) return;
    try {
      const match = this.db.getMatch(this.activeMatchId);
      if (!match) return;
      const previous = this.db.getAppState<CaptureJournal>(CAPTURE_JOURNAL_KEY);
      const files = previous?.matchId === match.id ? [...previous.files] : [];
      const current = this.backend.getCurrentRecordingPath?.() ?? null;
      if (current && !files.some((f) => samePath(f.path, current))) {
        const opened = samePath(this.lastOpenedFile?.path, current) ? this.lastOpenedFile : null;
        const owned = this.backend.isCurrentRecordingOurs?.() ?? opened?.owned ?? true;
        if (!owned) notePlayerRecording(this.db, current);
        files.push({ path: current, startedAt: opened?.startedAt ?? new Date().toISOString(), owned });
      }
      const journal: CaptureJournal = {
        matchId: match.id,
        sessionId: match.session_id ?? null,
        source: this.getActiveMatchSource() ?? 'recovered',
        game: match.game,
        startedMs: this.activeMatchStartedMs ?? Date.now(),
        files: files.slice(-200),
        updatedAt: new Date().toISOString(),
      };
      this.db.setAppState(CAPTURE_JOURNAL_KEY, journal);
    } catch (err) {
      this.logLifecycle('Recording', 'Could not save the recording journal', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private clearCaptureJournal(matchId: string): void {
    try {
      const journal = this.db.getAppState<CaptureJournal>(CAPTURE_JOURNAL_KEY);
      if (journal?.matchId === matchId) this.db.setAppState(CAPTURE_JOURNAL_KEY, null);
    } catch {
      // the next boot cleans it up
    }
  }

  /** What OBS should be doing right now. */
  public getRecordingExpectation(): RecordingExpectation {
    if (this.disposed || this.captureShutdown || !this.db.isOpen() || isLibraryReadOnly()) {
      return { kind: 'hands_off' };
    }
    if (this.recordingHolds > 0) return { kind: 'hands_off' };
    if (this.isManualCaptureOwned()) {
      return { kind: 'hands_off', recording: this.anyAppRecorder?.getStatus().recording ?? false };
    }
    if (this.activeMatchId) {
      // Someone else's OBS recording that happens to be in the library: never restarted by us.
      if (this.getActiveMatchSource() === 'orphan') return { kind: 'hands_off' };
      return {
        kind: 'match',
        key: this.activeMatchId,
        game: this.db.getMatch(this.activeMatchId)?.game ?? this.gameWatcher.getStatus().activeGame,
      };
    }
    if (this.pendingStart) {
      return { kind: 'pending', key: this.pendingStart.id, game: this.pendingStart.game };
    }
    const settings = this.db.getSettings();
    const gw = this.gameWatcher.getStatus();
    const watching = gw.enabled && settings.gameWatcherEnabled !== false;
    const needsObsFor = watching ? gw.activeGame : null;
    if (settings.mode === 'competitive_replay') return { kind: 'hands_off', needsObsFor };
    return { kind: 'idle', needsObsFor };
  }

  private async readRecordHealth(): Promise<RecordHealth | null> {
    if (typeof this.backend.getRecordHealth === 'function') return this.backend.getRecordHealth();
    const st = await this.backend.getStatus();
    if (!st.connected) return null;
    return { active: st.recordingActive, paused: false, bytes: null, owned: true };
  }

  private async startObsRecording(mode: CaptureMode): Promise<{ ok: boolean; error: string | null }> {
    try {
      const st = await this.backend.setMode(mode);
      return { ok: Boolean(st.recordingActive), error: st.recordingActive ? null : st.lastError ?? null };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Supervisor: put OBS back on the match that is live. */
  private resumeActiveRecording(): Promise<{ ok: boolean; error: string | null }> {
    return this.runExclusive(async () => {
      const matchId = this.activeMatchId;
      if (!matchId || this.captureShutdown) return { ok: true, error: null };
      const source = this.getActiveMatchSource();
      let res: { ok: boolean; error: string | null };
      if (source === 'manual' && typeof this.backend.startRecordOnly === 'function') {
        try {
          const st = await this.backend.startRecordOnly();
          res = { ok: Boolean(st.recordingActive), error: st.lastError ?? null };
        } catch (err) {
          res = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      } else {
        res = await this.startObsRecording(source === 'session' ? 'session_continuous' : 'full_match');
      }
      if (!res.ok || this.activeMatchId !== matchId) return res;
      this.foreignRecordingMatches.delete(matchId);
      this.allocateRecordingUuid(matchId);
      this.writeCaptureJournal();
      this.recordTriggerDecision({
        source: 'supervisor',
        game: this.db.getMatch(matchId)?.game ?? null,
        event: 'recording_resumed',
        decision: 'triggered',
        reason: 'match_live_but_not_recording',
        detail: { matchId },
      });
      return res;
    });
  }

  /** Supervisor: OBS refused when the match was detected; try again now. */
  private startPendingRecording(): Promise<{ ok: boolean; error: string | null }> {
    return this.runExclusive(async () => {
      const pending = this.pendingStart;
      if (!pending || this.captureShutdown) return { ok: true, error: null };
      if (this.activeMatchId) {
        this.pendingStart = null;
        return { ok: true, error: null };
      }
      const res = await this.startObsRecording(pending.mode);
      if (!res.ok) return res;
      const still = this.pendingStart as PendingStart | null;
      if (still?.id !== pending.id) {
        // The match ended (or the game closed) while OBS was starting.
        await this.returnToStandby();
        return { ok: true, error: null };
      }
      const match = await this.openRecordedMatch({
        source: still.source,
        game: still.game,
        mode: still.mode,
        mapName: still.mapName,
        gameMode: still.gameMode,
        queueType: still.queueType,
        agentName: still.agentName,
        labelSource: still.mapName && still.source === 'detector' ? 'ocr' : 'inferred',
      });
      if (still.source === 'detector' || still.source === 'failsafe') {
        this.matchDetector.adoptRecording(still.reason, still.phase);
      }
      const lateSec = Math.round((Date.now() - still.sinceMs) / 1000);
      this.recordTriggerDecision({
        source: 'supervisor',
        game: still.game,
        event: 'match_started',
        decision: 'triggered',
        reason: still.source === 'failsafe' ? 'fail_safe_recording_started' : 'match_recording_started_late',
        detail: { matchId: match.id, triggerReason: still.reason, lateSec },
      });
      this.maybeStartWebcamSidecar(match.id);
      if (still.source !== 'failsafe') {
        await this.announceMatchRecording(
          match.id,
          still.game,
          still.mapName,
          lateSec >= 5 ? `OBS is recording now, about ${lateSec}s after the match was detected.` : undefined,
        );
      }
      return { ok: true, error: null };
    });
  }

  private stopSupervisedRecording(why: 'stray' | 'stalled'): Promise<boolean> {
    return this.runExclusive(async () => {
      // A match may have started while this was queued.
      if (why === 'stray' && this.getRecordingExpectation().kind !== 'idle') return true;
      if (typeof this.backend.stopOwnedRecording === 'function') return this.backend.stopOwnedRecording();
      await this.returnToStandby();
      const health = await this.readRecordHealth();
      return !health?.active;
    });
  }

  /** The recording drive is nearly full: end the running file while OBS can still finish it. */
  private async stopForFullDisk(): Promise<boolean> {
    if (this.isManualCaptureOwned()) return this.endAnyAppRecording('disk_full');
    return this.runExclusive(async () => {
      const source = this.getActiveMatchSource();
      if (!source || source === 'orphan' || !this.backend.stopOwnedRecording) return false;
      const file = this.backend.getCurrentRecordingPath?.() ?? this.lastOpenedFile?.path;
      if (!(await this.backend.stopOwnedRecording())) return false;
      if (file) this.fullFolder = { matchId: this.activeMatchId, dir: path.dirname(file) };
      // A detected match stays open and goes on when there is room again; one started by hand is over.
      if (source === 'manual') this.endActiveMatch();
      return true;
    });
  }

  private async endAnyAppRecording(reason: 'recording_lost' | 'disk_full'): Promise<boolean> {
    if (!this.anyAppRecorder?.getStatus().recording) return false;
    try {
      await this.anyAppRecorder.stopSession(reason);
    } catch {
      return false; // being stopped already, or OBS did not confirm: checked again in a few seconds
    }
    this.anyAppLostChecks = 0;
    if (reason === 'recording_lost') {
      this.queueAlerts.notifyCaptureFeedback({
        kind: 'capture_warning',
        chimeStyle: 'warning',
        game: this.gameWatcher.getStatus().activeGame,
        title: 'ZeroFrame — Any App Recording Ended',
        body: 'OBS stopped recording. Everything up to that point is kept. Start the recording again to go on.',
      });
    }
    return true;
  }

  /** An Any App recording that OBS no longer makes must not be shown as running. */
  private async checkAnyAppRecording(): Promise<void> {
    if (!this.anyAppRecorder?.getStatus().recording) {
      this.anyAppLostChecks = 0;
      return;
    }
    const health = await this.readRecordHealth();
    // A lost connection says nothing about the file: OBS may still be writing it. Only a closed OBS counts.
    if (!health) void this.obsLauncher?.diagnose();
    const lost = health ? !health.active : this.obsLauncher?.getStatus().problem === 'not_running';
    this.anyAppLostChecks = lost ? this.anyAppLostChecks + 1 : 0;
    if (this.anyAppLostChecks >= 2) await this.endAnyAppRecording('recording_lost');
  }

  /** Says that a match is being recorded, or that the player's own OBS recording is used for it. */
  private async announceMatchRecording(matchId: string, game: GameId, mapName?: string | null, body?: string): Promise<void> {
    const health = await this.readRecordHealth().catch(() => null);
    const foreign = Boolean(health?.active && !health.owned);
    if (foreign) this.foreignRecordingMatches.add(matchId);
    else this.foreignRecordingMatches.delete(matchId);
    this.queueAlerts.notifyCaptureFeedback({
      kind: 'recording_started',
      chimeStyle: 'rec_start',
      game,
      title: foreign
        ? 'ZeroFrame — Using Your Own OBS Recording'
        : `ZeroFrame — Match Recording Started${mapName ? ` · ${mapName}` : ''}`,
      body: foreign
        ? 'OBS was already recording, so your matches are not split. Stop that recording if ZeroFrame should save each match.'
        : body ?? `Your match is being recorded. ${this.liveKeys()}`.trim(),
    });
  }

  private liveKeys(): string {
    return describeCaptureKeys(this.db.getSettings());
  }
  private closeActiveMatchAsManualStop(): void {
    if (this.gameWatcher.isGameActive()) this.markManualStopForCurrentSession();
    if (!this.activeMatchId) return;
    this.stopWebcamSidecar();
    this.beginMatchFinalizing(this.activeMatchId, this.activeMatchStartedMs, this.activeSessionId);
    this.releaseActiveMatch();
  }

  /** Everything the event stream can miss: vanished games, lost VALORANT lines, detection that cannot work. */
  private async recordingHousekeeping(): Promise<void> {
    if (this.disposed || this.captureShutdown || !this.db.isOpen() || isLibraryReadOnly()) return;
    // What only shows with time has no event of its own, so Studio is told when it changes.
    const slow = JSON.stringify([this.gameWatcher.getStatus().stalled, this.matchDetector.getStatus().captureFrozen]);
    if (this.shownSlowState !== null && slow !== this.shownSlowState) this.broadcastRecordingSafety();
    this.shownSlowState = slow;
    if (this.recordingHolds > 0) return;
    if (this.giveBackObsSetup && !this.activeMatchId && !this.gameWatcher.isGameActive() && this.gameWatcher.hasLookedOnce()) {
      await this.returnObsToPlayer().catch(() => {});
    }
    if (this.isManualCaptureOwned()) {
      await this.checkAnyAppRecording();
      return;
    }
    const gw = this.gameWatcher.getStatus();
    const settings = this.db.getSettings();
    const source = this.getActiveMatchSource();

    if (!source && gw.activeGame && Date.now() - this.recordFolderCheckedMs >= 60_000) {
      this.recordFolderCheckedMs = Date.now();
      await this.prepareRecordFolder().catch(() => {});
    }

    // 1. A recording whose game is gone (crash, missed exit, restart of ZeroFrame).
    const gameGone = gw.enabled && gw.polling && !gw.stalled && gw.state === 'IDLE' && (gw.runningGames ?? []).length === 0;
    if (source && source !== 'manual' && gameGone && (gw.scanFailures ?? 0) === 0 && gw.lastPollAt) {
      this.gameGoneSinceMs ??= Date.now();
      if (Date.now() - this.gameGoneSinceMs >= GAME_GONE_GRACE_MS) {
        await this.closeAbandonedMatch('game_not_running');
      }
    } else {
      this.gameGoneSinceMs = null;
    }

    // 2. A foreign OBS recording we only mirrored has stopped.
    if (source === 'orphan') {
      const health = await this.readRecordHealth();
      if (health && !health.active) await this.closeAbandonedMatch('external_recording_ended');
    }

    if (settings.mode === 'full_match' && gw.enabled && settings.gameWatcherEnabled !== false) {
      if (gw.activeGame === 'valorant') await this.reconcileValorantLog();
      this.evaluateFailSafe(gw.activeGame);
    }
  }

  private isRecordedGameClosed(): boolean {
    const source = this.getActiveMatchSource();
    return source !== null && source !== 'manual' && this.gameWatcher.isActiveGameClosed();
  }

  private async closeAbandonedMatch(reason: string): Promise<void> {
    await this.runExclusive(async () => {
      const matchId = this.activeMatchId;
      if (!matchId) return;
      // While this waited for its turn a match may have begun: that one goes on, with a recording of its own.
      if (reason === 'external_recording_ended' && this.getActiveMatchSource() !== 'orphan') return;
      this.recordTriggerDecision({
        source: 'supervisor',
        game: this.db.getMatch(matchId)?.game ?? null,
        event: 'match_ended',
        decision: 'triggered',
        reason,
        detail: { matchId },
      });
      this.stopWebcamSidecar();
      this.beginMatchFinalizing(matchId, this.activeMatchStartedMs, this.activeSessionId);
      this.releaseActiveMatch();
      if (reason !== 'external_recording_ended') await this.returnToStandby();
    });
  }

  /** The log says "in match" / "back in the menus" but the matching event was lost or refused. */
  private async reconcileValorantLog(): Promise<void> {
    const state = this.valorantLogWatcher.getState();
    const settings = this.db.getSettings();
    const realMatch =
      state.inMatch &&
      (state.mapName !== 'The Range' || settings.skipPractice === false) &&
      !(state.gameMode === 'Deathmatch' && settings.skipDeathmatch === true);
    const source = this.getActiveMatchSource();
    if (realMatch && !source && !this.pendingStart && this.manualStopGame !== 'valorant') {
      this.valorantMissedStartHits += 1;
      // Without a map it could be the Range, whose map line is still to come: wait longer before recording it.
      if (this.valorantMissedStartHits >= (state.mapName ? 2 : UNKNOWN_MAP_START_HITS)) {
        this.valorantMissedStartHits = 0;
        this.logLifecycle('ValorantLog', 'Match is live but was not started; starting it now');
        await this.handleValorantLogEvent({
          kind: 'match_started',
          mapName: state.mapName,
          mapCodename: state.mapCodename,
          gameMode: state.gameMode,
          agentName: state.agentName,
          agentCodename: state.agentCodename,
          line: '[supervisor] match live without a recording',
          catchUp: true,
        });
      }
    } else {
      this.valorantMissedStartHits = 0;
    }
    // Started from the screen (log was unusable) or taken over after a restart, and the log says the match is over.
    const byScreen = source === 'detector' || source === 'failsafe' || source === 'recovered';
    if (byScreen && state.flow !== null && !this.valorantLogWatcher.isMatchOrPregame() && !this.isValorantMatchOnlyOnScreen()) {
      this.valorantEndedHits += 1;
      if (this.valorantEndedHits >= 10) {
        this.valorantEndedHits = 0;
        await this.closeAbandonedMatch('valorant_log_says_menu');
      }
    } else {
      this.valorantEndedHits = 0;
    }
  }

  /** VALORANT's log is the normal signal; when it is missing or silent the screen reader takes over. */
  private isValorantLogUsable(): boolean {
    const health = this.valorantLogWatcher.getHealth();
    if (!health.running || health.startedAtMs === null) return true;
    const upMs = Date.now() - health.startedAtMs;
    if (!health.fileExists || health.lastError) return upMs < 60_000;
    return health.flowSeen || upMs < 180_000;
  }

  /**
   * The log worked but has not grown for minutes. Either the player sits in a menu, or VALORANT stopped writing it.
   * The screen reader looks which one it is; this alone never starts a recording.
   */
  private isValorantLogQuiet(): boolean {
    const { running, startedAtMs, lastGrowthAtMs } = this.valorantLogWatcher.getHealth();
    if (!running || startedAtMs === null) return false;
    const limitMs = this.valorantLogWatcher.getState().inMatch ? 10 * 60_000 : 3 * 60_000;
    return Date.now() - Math.max(startedAtMs, lastGrowthAtMs ?? 0) >= limitMs;
  }

  /** The running match was found on the screen, and the log has said nothing about it since. */
  private isValorantMatchOnlyOnScreen(): boolean {
    const source = this.getActiveMatchSource();
    if (source !== 'detector' && source !== 'failsafe') return false;
    return (this.valorantLogWatcher.getHealth().flowAtMs ?? 0) < (this.activeMatchStartedMs ?? 0);
  }

  /** Plain-language reason why matches of `game` cannot be detected right now, or null. */
  private describeDetectionProblem(game: GameId | null): string | null {
    if (game !== 'overwatch2' && game !== 'the_finals' && game !== 'valorant') return null;
    if (game === 'valorant' && this.isValorantLogUsable()) return null;
    const md = this.matchDetector.getStatus();
    if (!md.enabled || !md.running) return null; // switched off by the user
    const health = this.matchDetector.getDetectionHealth();
    if (!health.active) return null;
    // A slow PC needs a second start of the text recognition: more patience until it has worked once. After that every
    // second without an answer can be the start of a match.
    if (health.ocrDownMs !== null && health.ocrDownMs >= (health.everRecognised ? 15_000 : 75_000)) {
      return 'Windows text recognition does not answer, so matches cannot be seen';
    }
    // Once a screen was recognised the language and layout are fine: allow for long stays in odd corners.
    const unknownLimitMs = health.everRecognised ? 10 * 60_000 : 3 * 60_000;
    if (health.unrecognisedMs !== null && health.unrecognisedMs >= unknownLimitMs && health.unrecognisedFrames >= 40) {
      return `ZeroFrame did not recognise any game screen in the last ${Math.round(unknownLimitMs / 60_000)} minutes`;
    }
    return null;
  }

  /** Shown only: a minimised game looks exactly like a dead capture, so this never starts a recording. */
  private describeCaptureProblem(game: GameId | null): string | null {
    if (!game || this.isGamePictureStill(game)) return null;
    // VALORANT's matches are read from its log, so a minimised game is no reason to worry anybody.
    if (game === 'valorant' && !this.activeMatchId && this.isValorantLogUsable()) return null;
    const { captureDownMs } = this.matchDetector.getDetectionHealth();
    return captureDownMs !== null && captureDownMs >= 60_000
      ? 'OBS gets no moving picture from the game. If the game is not minimised, restart the game'
      : null;
  }

  /**
   * Reconnecting hides the capture for a moment, and Overwatch can lose it for good that way. So never while there
   * is no picture at all (OBS keeps trying by itself), never for a minimised game, and twice at most.
   */
  private mayReconnectOverwatch(attempt: number): boolean {
    const h = this.matchDetector.getDetectionHealth();
    if (!h.pictureStandsStill || (h.captureDownMs ?? 0) < 60_000 || attempt > 5) return false;
    return !h.everRecognised || this.activeMatchId !== null;
  }

  /** The game was visible before and stands still now: minimised, not broken. */
  private isGamePictureStill(game: GameId | null): boolean {
    if (!game) return false;
    const h = this.matchDetector.getDetectionHealth();
    return h.pictureStandsStill && h.everRecognised && (h.captureDownMs ?? 0) >= 60_000;
  }

  /** v9.0.0: true while the player is in the game itself; false in its menus and queue, where small jobs do no harm. */
  public isPlayingNow(): boolean {
    return this.gameWatcher.isBackgroundBlocked() && !this.analysisScheduler?.isMenuQueueOpen();
  }

  /**
   * v9.0.0: silently recording nothing is the worst outcome. When matches cannot be detected, record the whole
   * session until detection works again and sees a menu, or the game closes.
   */
  private evaluateFailSafe(game: GameId | null): void {
    if (!game || game !== this.failSafeAlertedGame) this.failSafeAlertedGame = null;
    const settings = this.db.getSettings();
    if (settings.failSafeRecording === false || !game) return;
    if (this.activeMatchId || this.pendingStart || this.manualStopGame === game) return;
    const skipAny = (settings.skipMenus ?? true) || (settings.skipQueue ?? true) || (settings.skipPractice ?? true);
    if (!skipAny) return; // everything is recorded anyway
    const problem = this.describeDetectionProblem(game);
    if (!problem) return;
    this.recordTriggerDecision({
      source: 'supervisor',
      game,
      event: 'fail_safe_recording',
      decision: 'triggered',
      reason: 'match_detection_unavailable',
      detail: { problem },
    });
    this.setPendingStart({
      source: 'failsafe',
      game,
      mode: 'full_match',
      reason: `Fail-safe: ${problem}`,
      mapName: null,
      gameMode: null,
      queueType: null,
      agentName: null,
    });
    if (this.failSafeAlertedGame !== game) {
      this.failSafeAlertedGame = game;
      this.queueAlerts.notifyCaptureFeedback({
        kind: 'capture_warning',
        chimeStyle: 'warning',
        game,
        title: 'ZeroFrame — Recording Everything To Be Safe',
        body: `${problem}. Everything is recorded until that works again or the game closes, so no match is lost.`,
      });
    }
  }

  private gameSoundMissing = false;
  private shownSlowState: string | null = null;
  /** A game took over OBS (or OBS or ZeroFrame was restarted): it is given back once nothing needs it. */
  private giveBackObsSetup = false;

  /** The player's own OBS profile and scene come back while no game is open and nothing is recorded. */
  private returnObsToPlayer(): Promise<void> {
    return this.runExclusive(async () => {
      if (this.captureShutdown || this.disposed || this.gameWatcher.isGameActive()) return;
      if (this.activeMatchId || this.pendingStart || this.isManualCaptureOwned()) return;
      this.giveBackObsSetup = false;
      // Not possible right now (OBS is on air or records): asked again later.
      if ((await this.backend.restoreUserSetup?.()) === false) this.giveBackObsSetup = true;
    });
  }

  /**
   * An Any App recording is over. A game that is open gets its own scene back (its next match would otherwise be
   * recorded with the scene of the other app); without one OBS goes back to what the player had.
   */
  public async afterUniversalCapture(): Promise<void> {
    if (this.disposed || this.captureShutdown || !this.db.isOpen() || isLibraryReadOnly()) return;
    const game = this.gameWatcher.getStatus().activeGame;
    if (!game) return this.returnObsToPlayer();
    const method = WATCHED_COMPETITIVE_GAMES.find((d) => d.game === game)?.forcedCaptureMethod;
    this.giveBackObsSetup = true;
    await this.runExclusive(async () => void (await this.backend.switchGameProfile(game, method)));
    await this.reconcileAutoArmCapture('mode_changed', game);
  }

  /** A match without game sound cannot be repaired afterwards, so say it while there is still time. */
  private checkGameSound(missing: boolean): void {
    if (missing === this.gameSoundMissing) return;
    this.gameSoundMissing = missing;
    if (missing && this.activeMatchId) {
      this.queueAlerts.notifyCaptureFeedback({
        kind: 'capture_warning',
        chimeStyle: 'warning',
        game: this.db.getMatch(this.activeMatchId)?.game ?? this.gameWatcher.getStatus().activeGame,
        title: 'ZeroFrame — No Game Sound',
        body: 'Your match is being recorded, but OBS gets no sound from the game. ZeroFrame keeps reconnecting it. Check that the game itself is not muted.',
      });
    }
    this.broadcastRecordingSafety();
  }

  /** Games use the same keys, so one press of the record key must not throw away the rest of a match. */
  public stopNeedsSecondPress(): boolean {
    const source = this.getActiveMatchSource();
    const automatic = source === 'detector' || source === 'valorant_log' || source === 'recovered';
    return automatic && this.gameWatcher.isGameActive();
  }

  private notifySupervisorAlert(alert: SupervisorAlert): void {
    const recordKey = hotkeyLabel(this.db.getSettings(), 'hotkeyRecord');
    // During a match that was found automatically, the first press only asks.
    const keepOff = !recordKey
      ? 'To keep it off, stop it in ZeroFrame.'
      : this.stopNeedsSecondPress()
        ? `To keep it off, press ${recordKey} twice.`
        : `To keep it off, stop it with ${recordKey}.`;
    const text: Record<SupervisorAlert['kind'], { title: string; body: string }> = {
      obs_unreachable: {
        title: 'ZeroFrame — Match Not Being Recorded',
        body: alert.detail ?? 'OBS is not reachable. ZeroFrame keeps trying and resumes on its own.',
      },
      obs_offline: {
        title: 'ZeroFrame — OBS Is Not Ready',
        body: alert.detail ?? 'The game is open but OBS cannot be reached, so the next match would not be recorded.',
      },
      start_failed: {
        title: 'ZeroFrame — Match Started But Not Recording',
        body: `OBS did not start recording${alert.detail ? `: ${alert.detail}` : ''}. ZeroFrame keeps trying.`,
      },
      keeps_stopping: {
        title: 'ZeroFrame — Recording Started Again',
        body: `OBS stopped again and ZeroFrame started it again. ${keepOff}${alert.detail ? ` ${alert.detail}` : ''}`,
      },
      resumed: {
        title: 'ZeroFrame — Recording Resumed',
        body: alert.detail ?? `OBS stopped the recording, so ZeroFrame started it again. ${keepOff}`,
      },
      paused: { title: 'ZeroFrame — Recording Is Paused', body: 'OBS is paused, so this match is not being saved.' },
      stalled: {
        title: 'ZeroFrame — Recording Is Stuck',
        body: 'OBS says it is recording but nothing is written to disk. Restarting the recording.',
      },
      disk_low: { title: 'ZeroFrame — Disk Almost Full', body: `${alert.detail ?? 'Little space'} on the recording drive.` },
      disk_critical: {
        title: 'ZeroFrame — Disk Nearly Full',
        body: `Only ${alert.detail ?? 'very little space'} on the recording drive. Make room now, or the recording stops soon.`,
      },
      disk_full: {
        title: 'ZeroFrame — Disk Full, Not Recording',
        body: 'What was recorded so far is kept. Make room on the recording drive so that ZeroFrame can record again.',
      },
      encoder_changed: {
        title: 'ZeroFrame — Recording Encoder Changed',
        body: `OBS could not record with the old encoder, so ZeroFrame now uses ${alert.detail ?? 'another one'}. "Set up OBS" in the setup guide goes back to the best one.`,
      },
      stop_failed: { title: 'ZeroFrame — OBS Will Not Stop', body: 'The match is over but OBS keeps recording. Retrying.' },
    };
    this.queueAlerts.notifyCaptureFeedback({
      kind: 'capture_warning',
      chimeStyle: alert.kind === 'disk_critical' || alert.kind === 'disk_full' ? 'urgent' : 'warning',
      game: alert.game ?? this.gameWatcher.getStatus().activeGame,
      force: alert.kind === 'disk_critical' || alert.kind === 'disk_full',
      ...text[alert.kind],
    });
  }

  private recordFolderWarned = false;
  private recordFolderCheckedMs = 0;

  /**
   * v9.0.0: OBS records where the library is. When that folder cannot be used (USB disk unplugged, no write access)
   * recordings go to another one instead of failing.
   * @returns true when OBS records into another folder from now on.
   */
  public async prepareRecordFolder(evenDuringMatch = false): Promise<boolean> {
    if (isLibraryReadOnly() || (this.activeMatchId && !evenDuringMatch) || this.isManualCaptureOwned()) return false;
    const wanted = this.getClipsDir();
    let dir = wanted;
    if (isFolderWritable(wanted)) {
      this.recordFolderWarned = false;
    } else {
      const fallback = [
        path.join(os.homedir(), 'Videos', 'ZeroFrame'),
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ZeroFrame', 'Recordings'),
      ].find((d) => !samePath(d, wanted) && isFolderWritable(d));
      if (!fallback) return false;
      dir = fallback;
      if (!this.recordFolderWarned) {
        this.recordFolderWarned = true;
        this.queueAlerts.notifyCaptureFeedback({
          kind: 'capture_warning',
          chimeStyle: 'warning',
          game: this.gameWatcher.getStatus().activeGame,
          title: 'ZeroFrame — Clips Folder Cannot Be Used',
          body: `${wanted} is missing, or Windows does not allow saving there. Recordings go to ${dir} until that is fixed.`,
        });
      }
    }
    const changed = Boolean(await this.backend.syncRecordDirectory?.(dir));
    if (changed) this.logLifecycle('Capture', 'OBS now records into the clips folder', { fallback: dir !== wanted });
    return changed;
  }

  /** OBS refuses to record. A folder it cannot write to looks the same as a broken encoder, so that is ruled out first. */
  private async tryOtherEncoder(): Promise<string | null> {
    if (await this.prepareRecordFolder(true)) return null;
    return (await this.backend.switchToNextEncoder?.(readAvailableObsEncoders())) ?? null;
  }

  /** Where the running match filled the drive: its recording goes on only when there is room in this very place. */
  private fullFolder: { matchId: string | null; dir: string } | null = null;

  private readFreeDiskBytes(): number | null {
    const freeAt = (dir: string): number | null => {
      try {
        const st = fs.statfsSync(dir);
        const free = Number(st.bavail) * Number(st.bsize);
        return free < LOW_DISK_BYTES ? free + this.makeRoomForRecording(dir, LOW_DISK_BYTES * 1.2 - free) : free;
      } catch {
        return null;
      }
    };
    const current = this.backend.getCurrentRecordingPath?.();
    const now = current ? freeAt(path.dirname(current)) : null;
    if (now !== null) return now;
    if (this.fullFolder && this.fullFolder.matchId === this.activeMatchId) return freeAt(this.fullFolder.dir);
    // The next file goes to the last folder or to the clips folder: a start is only held back when both are full.
    const last = this.lastOpenedFile ? freeAt(path.dirname(this.lastOpenedFile.path)) : null;
    const clips = freeAt(this.getClipsDir());
    return last === null || clips === null ? (last ?? clips) : Math.max(last, clips);
  }

  /** Matches deleted by hand still fill the drive for 7 days. The next match needs that space more. */
  private makeRoomForRecording(dir: string, neededBytes: number): number {
    try {
      const { clipsDir } = this.db.getSettings();
      if (fs.statSync(dir).dev !== fs.statSync(clipsDir).dev) return 0;
      const freed = freeSpaceFromDeleted(clipsDir, neededBytes);
      if (freed > 0) {
        console.log(`[ZeroFrame][Deleted] Little free space: removed ${(freed / 1024 ** 3).toFixed(1)} GB of deleted matches early`);
        this.quota.invalidateCache();
      }
      return freed;
    } catch {
      return 0;
    }
  }

  public getRecordingSafetyStatus(): RecordingSafetyStatus {
    const game = this.gameWatcher.getStatus().activeGame;
    return {
      supervisor: this.supervisor?.getStatus() ?? null,
      pendingMatch: this.pendingStart
        ? {
            game: this.pendingStart.game,
            reason: this.pendingStart.reason,
            since: new Date(this.pendingStart.sinceMs).toISOString(),
          }
        : null,
      activeSource: this.getActiveMatchSource(),
      obs: this.obsLauncher?.getStatus() ?? null,
      detectionProblem:
        this.db.getSettings().mode === 'full_match'
          ? this.describeDetectionProblem(game) ?? this.describeCaptureProblem(game)
          : null,
      pictureStandsStill: this.db.getSettings().mode === 'full_match' && this.isGamePictureStill(game),
    };
  }

  /** Runs one safety check now (tests, and right after anything that changes what should be recorded). */
  public async checkRecordingNow(): Promise<void> {
    await this.supervisor?.check();
  }

  /** With several supported games open: which one ZeroFrame follows. */
  private chooseGameToFollow(running: GameId[], current: GameId | null): GameId | null {
    const recorded = this.activeMatchId ? this.db.getMatch(this.activeMatchId)?.game : this.pendingStart?.game;
    if (recorded && running.includes(recorded)) return recorded;
    if (running.includes('valorant') && this.valorantLogWatcher.isMatchOrPregame()) return 'valorant';
    const front = this.gameWatcher.getForegroundGame();
    if (front && running.includes(front)) return front;
    // Without that knowledge follow the game whose matches can only be seen on screen: VALORANT announces its
    // own through the log even while another game is followed.
    if (current && current !== 'valorant' && running.includes(current)) return current;
    return running.find((g) => g !== 'valorant') ?? current;
  }

  public recordTriggerDecision(input: {
    source: TriggerDecisionSource;
    game: GameId | null;
    event: string;
    decision: TriggerDecisionOutcome;
    reason: string;
    detail?: Record<string, unknown>;
  }): TriggerDecisionEntry {
    this.triggerDecisionSeq += 1;
    const entry: TriggerDecisionEntry = {
      seq: this.triggerDecisionSeq,
      timestamp: new Date().toISOString(),
      source: input.source,
      game: input.game ?? null,
      event: input.event,
      decision: input.decision,
      reason: input.reason,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
    };
    this.triggerDecisions.push(entry);
    if (this.triggerDecisions.length > 100) {
      this.triggerDecisions.splice(0, this.triggerDecisions.length - 100);
    }
    this.logLifecycle('Trigger', `${entry.source}:${entry.event} -> ${entry.decision} (${entry.reason})`, {
      game: entry.game,
      ...(entry.detail ?? {}),
    });
    return entry;
  }

  public getTriggerDecisions(): TriggerDecisionEntry[] {
    return this.triggerDecisions.slice().reverse();
  }

  public resolveCaptureFeedbackStyle(): CaptureFeedbackStyle {
    const settings = this.db.getSettings();
    if (
      settings.captureFeedbackStyle === 'voice' ||
      settings.captureFeedbackStyle === 'chimes' ||
      settings.captureFeedbackStyle === 'off'
    ) {
      return settings.captureFeedbackStyle;
    }
    return settings.captureFeedbackChimes === false ? 'off' : 'voice';
  }

  public getActiveRecordingUuid(): string | null {
    return this.activeRecordingUuid;
  }

  public bindRecordingOutputPath(filePath: string, matchId: string): void {
    if (!filePath || !matchId) return;
    const key = path.resolve(filePath).toLowerCase();
    this.outputPathToMatchId.set(key, matchId);
    if (this.outputPathToMatchId.size > 200) {
      const oldest = this.outputPathToMatchId.keys().next().value;
      if (oldest !== undefined) this.outputPathToMatchId.delete(oldest);
    }
  }

  private allocateRecordingUuid(matchId: string): string {
    const uuid = `rec_${crypto.randomUUID().slice(0, 12)}`;
    this.activeRecordingUuid = uuid;
    this.recordingUuidToMatchId.set(uuid, matchId);
    if (this.recordingUuidToMatchId.size > 200) {
      const oldest = this.recordingUuidToMatchId.keys().next().value;
      if (oldest !== undefined) this.recordingUuidToMatchId.delete(oldest);
    }
    const curPath = this.backend.getCurrentRecordingPath?.();
    if (curPath) {
      this.bindRecordingOutputPath(curPath, matchId);
    }
    return uuid;
  }

  public markManualStopForCurrentSession(game?: GameId | null): void {
    const target = game ?? this.gameWatcher.getStatus().activeGame;
    if (target) {
      this.manualStopGame = target;
      this.logLifecycle('AutoArm', `Manual stop recorded for ${target} — auto-arm paused for this game session`);
    }
  }

  public clearManualStopForCurrentSession(): void {
    if (this.manualStopGame !== null) {
      this.manualStopGame = null;
    }
  }

  public isManualStopForCurrentSession(game?: GameId | null): boolean {
    const target = game ?? this.gameWatcher.getStatus().activeGame;
    return Boolean(target && this.manualStopGame === target);
  }

  public async waitForAutoArmIdle(): Promise<void> {
    await this.autoArmChain;
  }

  /** Current OBS capture owner (`none` when the backend has no ownership model, e.g. mock). */
  public getCaptureOwner(): CaptureOwner {
    const b = this.backend as unknown as { getCaptureOwner?: () => CaptureOwner };
    try {
      return typeof b.getCaptureOwner === 'function' ? b.getCaptureOwner() : 'none';
    } catch {
      return 'none';
    }
  }

  /** True while Universal Capture holds manual ownership of OBS (auto game control must stand down). */
  public isManualCaptureOwned(): boolean {
    return isManualCaptureOwner(this.getCaptureOwner());
  }

  constructor(opts: ControllerContextOptions) {
    this.db = opts.db;
    this.backend = opts.backend;
    if (!isLibraryReadOnly()) {
      this.backend.usePlayerFolderStore?.({
        load: () => this.db.getAppState<PlayerRecordFolder>(PLAYER_FOLDER_KEY),
        save: (folder) => this.db.setAppState(PLAYER_FOLDER_KEY, folder),
      });
      this.backend.usePlayerSetupStore?.({
        load: () => this.db.getAppState<PlayerObsSetup>(PLAYER_SETUP_KEY),
        save: (setup) => this.db.setAppState(PLAYER_SETUP_KEY, setup),
      });
    }
    this.benchDir = opts.benchDir;
    this.studioDistDir = opts.studioDistDir;
    this.obsLauncher = opts.obsLauncher ?? null;
    // Cluster any legacy orphan clips once at boot so GET /api/matches stays strictly read-only (v7.3.0)
    try {
      this.db.backfillOrphanMatches();
    } catch {
      // non-fatal
    }

    const initialSettings = this.db.getSettings();
    this.bootJournal = this.db.getAppState<CaptureJournal>(CAPTURE_JOURNAL_KEY);
    this.quitMatch = this.db.getAppState<QuitMatch>(QUIT_MATCH_KEY);
    if (this.quitMatch && !isLibraryReadOnly()) this.db.setAppState(QUIT_MATCH_KEY, null);

    this.sse = new SseHub();
    this.mediaProbe = opts.mediaProbe ?? new MediaProbeService();
    this.streamKit = new StreamKitBridgeService(this.db, this.sse);
    this.streamExtension = new StreamExtensionManager(this);
    const enrichRecordingAlert = <T>(payload: T): T => {
      if (
        payload &&
        typeof payload === 'object' &&
        ((payload as { kind?: unknown }).kind === 'recording_started' ||
          (payload as { kind?: unknown }).kind === 'recording_stopped')
      ) {
        return {
          ...payload,
          feedbackStyle: this.resolveCaptureFeedbackStyle(),
        };
      }
      return payload;
    };
    const queueAlertSse = new Proxy(this.sse, {
      get: (target, prop, receiver) => {
        if (prop === 'broadcast') {
          return (event: string, data: unknown) => {
            if (event === 'queue.alert') {
              return target.broadcast(event, enrichRecordingAlert(data));
            }
            return target.broadcast(event, data);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    this.queueAlerts = new QueueAlertService({
      db: this.db,
      sse: queueAlertSse,
      fetchFn: opts.alertFetchFn,
    });
    const rawGetLatestAlert = this.queueAlerts.getLatestDesktopAlert.bind(this.queueAlerts);
    this.queueAlerts.getLatestDesktopAlert = () => enrichRecordingAlert(rawGetLatestAlert());
    const rawNotifyCaptureFeedback = this.queueAlerts.notifyCaptureFeedback.bind(this.queueAlerts);
    this.queueAlerts.notifyCaptureFeedback = (input) => enrichRecordingAlert(rawNotifyCaptureFeedback(input));
    this.quota = new StorageQuotaService(this.db, this.sse);
    this.exporter = new ExportService(this.db, this.sse, () => this.gameWatcher?.isBackgroundBlocked() ?? false);
    this.montage = new MontageService(this.db, this.sse, this.exporter);
    const webcamStateDir =
      this.db.dbPath && this.db.dbPath !== ':memory:'
        ? path.dirname(path.resolve(this.db.dbPath))
        : undefined;
    this.webcamOverlay = new WebcamOverlayService({
      stateDir: webcamStateDir,
      backend: this.backend as unknown as WebcamBackendLike,
    });
    // v8.8.0: learned UI profiles + independent post-match sidecar webcam recorder
    this.uiProfileStore = new UiProfileStore(
      webcamStateDir ?? path.join(os.tmpdir(), `zeroframe-ui-profiles-${process.pid}`),
    );
    this.webcamSidecar = new WebcamSidecarService({
      db: this.db,
      clipsDirProvider: () => this.getClipsDir(),
    });
    this.squad = new SquadService({
      stateDir: () => defaultSquadStateDir(this.db.dbPath),
      corePort: Number(process.env.ZEROFRAME_PORT || 4410),
      sse: this.sse,
      isGameActive: () => this.gameWatcher?.isBackgroundBlocked() ?? false,
      resolveClip: (clipId) => {
        const clip = this.db.getClip(clipId, false);
        return clip ? {
          filePath: clip.file_path, title: clip.title, durationSec: clip.duration_sec, codec: clip.codec,
          trackCount: clip.audio_tracks?.length ?? null, sizeBytes: clip.size_bytes,
        } : null;
      },
      together: {
        matchNow: () => {
          const m = this.activeMatchId ? this.db.getMatch(this.activeMatchId) : null;
          return m ? { game: m.game, mapName: m.map_name, startedAtMs: Date.parse(m.started_at) || Date.now() } : null;
        },
        gameNow: () => this.gameWatcher?.getStatus().activeGame ?? null,
        listClips: () => this.db.listClips({ limit: 500 })
          .filter((c) => c.started_at && (c.source_type === 'segment' || c.source_type === 'replay'))
          .map((c) => ({ id: c.id, filePath: c.file_path, clipStartUtc: c.started_at, duration_sec: c.duration_sec, has4Tracks: (c.audio_tracks?.length ?? 0) >= 4 })),
        markersOfMatch: (game, startedAtMs) => this.squadMarkers(game, startedAtMs),
      },
      exportsDir: () => path.join(getOutputRoot(this.db.getSettings().clipsDir), 'exports'),
      log: (m) => console.warn(m),
      ...opts.squadOptions,
    });

    // v8.1.0: Zero-FPS VALORANT match boundaries from ShooterGame.log (read-only tail; no OCR, no GPU)
    this.valorantLogWatcher = new ValorantLogWatcher({
      reconnectOnEventChannel: true,
      ...opts.valorantLogWatcherOptions,
    });
    this.valorantLogWatcher.on('event', (ev: ValorantLogEvent) => {
      this.valorantLogChain = this.valorantLogChain
        .then(() => this.handleValorantLogEvent(ev))
        .catch((err) => {
          this.logLifecycle('ValorantLog', 'Event handling failed', {
            kind: ev.kind,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    });
    this.valorantLogWatcher.on('error', () => {
      // Read errors are non-fatal; the next poll retries
    });

    this.gameWatcher = new GameWatcherService({
      sse: this.sse,
      enabled: opts.gameWatcherOptions?.enabled ?? initialSettings.gameWatcherEnabled ?? true,
      autoScanOnExit:
        opts.gameWatcherOptions?.autoScanOnExit ?? initialSettings.autoScanOnExit ?? true,
      pollIntervalMs: opts.gameWatcherOptions?.pollIntervalMs,
      cooldownMs: opts.gameWatcherOptions?.cooldownMs,
      autoStartPolling: opts.gameWatcherOptions?.autoStartPolling ?? false,
      processFetcher: opts.gameWatcherOptions?.processFetcher,
      processEntryFetcher: opts.gameWatcherOptions?.processEntryFetcher,
      pidAliveChecker: opts.gameWatcherOptions?.pidAliveChecker,
      rescanIntervalMs: opts.gameWatcherOptions?.rescanIntervalMs,
      liveRescanIntervalMs: opts.gameWatcherOptions?.liveRescanIntervalMs,
      isMatchLive: () => this.activeMatchId !== null,
      chooseGame: opts.gameWatcherOptions?.chooseGame ?? ((running, current) => this.chooseGameToFollow(running, current)),
      onRunningGamesChanged: (games) => {
        // VALORANT announces its matches through its log, so read it whenever VALORANT is open, even while
        // another game is being followed.
        if (games.includes('valorant')) {
          if (this.db.isOpen() && this.db.getSettings().mode === 'full_match') this.valorantLogWatcher.start();
        } else if (this.gameWatcher.getStatus().activeGame !== 'valorant') {
          this.valorantLogWatcher.stop();
        }
      },
      onIdleStateChanged: (idleSafe, gameExit) => {
        if (this.disposed) return;
        // Exports first: they need the parts of a match that the analysis then joins.
        this.exporter?.onGameActiveChanged(!idleSafe);
        this.analysisScheduler?.onGameActiveChanged(!idleSafe);
        this.squad?.notifyIdleChange(idleSafe);
        // Studio pauses its videos and previews, also for a game that has no event of its own.
        this.sse.broadcast('status.changed', { backgroundPaused: !idleSafe });
        // After a followed game this waits for onGameExited, which finishes the recording first.
        if (idleSafe && !gameExit) this.resumeIdleWork();
      },
      onGameStarted: async ({ game, forcedCaptureMethod }) => {
        if (this.manualStopGame && this.manualStopGame !== game) {
          this.manualStopGame = null;
        }
        const settings = this.db.getSettings();
        this.logLifecycle('GameWatcher', `Game launched: ${game}`, {
          mode: settings.mode,
          forcedCaptureMethod: forcedCaptureMethod ?? null,
        });
        this.matchDetector.setActiveGame(game);
        // While manual Universal Capture owns OBS this is recorded as pending only (no scene/recording changes).
        this.giveBackObsSetup = true;
        await this.backend.switchGameProfile(game, forcedCaptureMethod);
        await this.reconcileAutoArmCapture('game_started', game);
      },
      onGameExited: async ({ game, autoScanOnExit, switchedTo }) => this.runExclusive(async () => {
        this.logLifecycle('GameWatcher', switchedTo ? `Now following ${switchedTo} instead of ${game}` : `Game exited: ${game}`, {
          autoScanOnExit,
          activeMatchId: this.activeMatchId,
        });
        this.manualStopGame = null;
        if (!switchedTo) this.queueAlerts.clearSessionMute(); // "muted for this session" ends with the session
        this.clearPendingStart(switchedTo ? 'another game took over' : 'the game closed');
        if (!this.gameWatcher.getRunningGames().includes('valorant')) this.valorantLogWatcher.stop();
        this.matchDetector.setActiveGame(null);
        this.syncMenuOnlyOcrPolicy(null);
        if (this.isManualCaptureOwned()) {
          // The active session/match belongs to Universal Capture: never finalize or stop OBS here.
          this.logLifecycle('GameWatcher', `Game ${game} exited during manual Universal Capture — left untouched`, {
            owner: this.getCaptureOwner(),
          });
          return false;
        }
        const endedSessionId = this.activeSessionId;
        const endedMatchId = this.activeMatchId;
        // P0-1 & P0-2: Hold finalizing match/session IDs across OBS StopRecord flush so final segment & pending markers attach cleanly!
        if (endedMatchId) {
          // A crash of the game: the player starts it again and lands in the same match.
          if (!switchedTo) this.quitMatch = this.describeInterruptedMatch();
          this.stopWebcamSidecar();
          this.beginMatchFinalizing(endedMatchId, this.activeMatchStartedMs, endedSessionId);
          this.releaseActiveMatch();
          this.recordTriggerDecision({
            source: 'game_watcher',
            game,
            event: 'game_exited',
            decision: 'triggered',
            reason: 'match_finalizing_on_exit',
            detail: { matchId: endedMatchId },
          });
          if (!this.foreignRecordingMatches.has(endedMatchId)) {
            this.queueAlerts.notifyCaptureFeedback({
              kind: 'recording_stopped',
              chimeStyle: 'rec_stop',
              game,
              title: 'ZeroFrame — Recording Ended',
              body: MATCH_ENDED_BODY,
            });
          }
        } else if (endedSessionId) {
          this.finalizingSessionId = endedSessionId;
        }
        if (endedSessionId) {
          this.db.updateSession(endedSessionId, {
            status: 'completed',
            ended_at: new Date().toISOString(),
          });
          this.activeSessionId = null;
        }

        const currentStatus = await this.backend.getStatus();
        const settings = this.db.getSettings();
        if (settings.mode === 'full_match' || settings.mode === 'session_continuous') {
          // Drop OBS straight to true 0%-GPU idle standby on game exit (only stops OBS if ZeroFrame started it!)
          const standby = this.backend as unknown as { enterIdleStandby?: () => Promise<void> };
          if (typeof standby.enterIdleStandby === 'function') {
            await standby.enterIdleStandby();
          } else if (currentStatus.recordingActive) {
            await this.backend.stopFullMatch();
          }
        } else if (currentStatus.recordingActive) {
          await this.backend.stopFullMatch();
        }

        if (switchedTo) return false; // a game is still open: no idle work yet

        this.resumeIdleWork();

        if (!autoScanOnExit || (game !== 'overwatch2' && game !== 'valorant' && game !== 'the_finals')) {
          return false;
        }

        const candidateClips = endedSessionId
          ? this.db
              .listClips({ sessionId: endedSessionId, limit: 25 })
              .filter((c) => !c.reviewed && c.game === game && !this.isMatchAnalysisPending(c))
          : this.db
              .listClips({ game, limit: 5 })
              .filter((c) => !c.reviewed && !this.isMatchAnalysisPending(c));

        if (candidateClips.length === 0) {
          return false;
        }

        this.lastAutoScannedClipIds = candidateClips.map((c) => c.id);
        this.pendingAutoScanPromise = (async () => {
          try {
            const allowAutoAudio = Boolean(this.db.getSettings().autoAudioHighlightsEnabled);
            for (const clip of candidateClips) {
              if (this.disposed || !this.db.isOpen() || this.gameWatcher.isBackgroundBlocked()) break;
              if (clip.game === 'overwatch2' || clip.game === 'valorant' || clip.game === 'the_finals') {
                await this.scanner.scanClip(clip);
              }
              if (this.disposed || !this.db.isOpen() || this.gameWatcher.isBackgroundBlocked()) break;
              // v7.0: Automatic RMS Laugh / Rage / Hype labeling is OFF by default!
              if (allowAutoAudio) {
                await this.audioScanner.scanClipAudio(clip).catch(() => {});
              }
            }
          } catch {
            // Isolate background auto-scan errors across shutdown boundaries
          } finally {
            this.pendingAutoScanPromise = null;
          }
        })();
        return true;
      }),
    });

    const gameAwareBackend = this.backend as unknown as {
      setGameActiveProvider?: (fn: () => boolean) => void;
    };
    if (typeof gameAwareBackend.setGameActiveProvider === 'function') {
      gameAwareBackend.setGameActiveProvider(() => this.gameWatcher.isGameActive());
    }

    this.thumbnailer = new ThumbnailerService({
      db: this.db,
      sse: this.sse,
      // Pictures of finished matches are made in the menus too, so a match can be watched while queueing.
      isGameActive: () => this.isPlayingNow(),
      execRunner: opts.thumbnailerOptions?.execRunner,
      detectFfmpegFn: opts.thumbnailerOptions?.detectFfmpegFn,
      detectHwEncoder: async () => (await this.exporter.detectFfmpeg()).hwEncoder,
    });

    this.presentMon = new PresentMonSidecarService({
      sse: this.sse,
      binaryFinder: opts.presentMonOptions?.binaryFinder,
      probeExecutor: opts.presentMonOptions?.probeExecutor,
    });

    const zeroframeRoot = opts.benchDir ? path.resolve(opts.benchDir, '..') : process.cwd();
    const ocrWorkerScriptPath =
      opts.ocrWorkerScriptPath ?? path.join(zeroframeRoot, 'scripts', 'ow2-ocr-worker.ps1');

    this.scanner = new ScannerBridgeService(
      this.db,
      this.sse,
      opts.scannerScriptPath,
      this.streamKit,
      // MENU_QUEUE gate: the scheduler may run finalized-match analysis while the game process is open.
      () => this.isPlayingNow(),
      ocrWorkerScriptPath,
    );

    this.audioScanner = new AudioEmotionScannerService(
      this.db,
      this.sse,
      () => this.isPlayingNow(),
    );

    this.analysisScheduler = new AnalysisSchedulerService({
      db: this.db,
      sse: this.sse,
      scanner: this.scanner,
      audioScanner: this.audioScanner,
      ocrWorkerScriptPath,
      isGameActive: () => this.gameWatcher.isBackgroundBlocked(),
      isUnknownGameInFront: () => this.gameWatcher.isUnknownGameInFront(),
      isRecordingActive: () => this.matchDetector?.getStatus().recordingTriggered ?? false,
      isFinalizing: () => Boolean(this.finalizingMatchId),
    });

    this.homeReady = new HomeReadyService({
      db: this.db,
      blocked: () => this.isPlayingNow() || (this.matchDetector?.getStatus().recordingTriggered ?? false) || Boolean(this.finalizingMatchId),
      // A match that was read before stays ready while something small is read again.
      isPending: (id) => {
        const jobs = this.db.listAnalysisJobs({ matchId: id, limit: 20 });
        return !jobs.some((j) => j.status === 'completed') && jobs.some((j) => j.status === 'queued' || j.status === 'running' || j.status === 'deferred_game_active');
      },
      strip: (clip) => this.thumbnailer.ensureFilmstrip(clip, { tileCount: 16 }),
      encoder: async () => (await this.exporter.detectFfmpeg()).hwEncoder,
      changed: (s) => this.sse.broadcast('home.ready', s),
    });

    this.archive = new ArchiveService({
      db: this.db,
      broadcast: (event, data) => this.sse.broadcast(event, data),
      isBusy: () => !this.analysisScheduler.canRunAnalysis() || this.gameWatcher.isBackgroundBlocked(),
      onLibraryChanged: () => this.quota.invalidateCache(),
      stateDir: webcamStateDir ?? path.join(os.tmpdir(), `zeroframe-archive-${process.pid}`),
    });

    this.matchDetector = new MatchDetectorService({
      sse: this.sse,
      workerScriptPath: ocrWorkerScriptPath,
      suspendInMatch: Boolean(initialSettings.maxFpsSuspendOcrInMatch),
      includePreMatch: initialSettings.includePreMatch ?? true,
      // Raw lobby OCR (max 5 frames per lobby) so a live queue yields exact cue strings.
      onPreMatchOcr: ({ frame, reason, lines }) => {
        this.logLifecycle('MatchDetector', `Pre-match OCR calibration ${frame}/5`, {
          reason,
          lines: lines.map((l) => ({ text: l.text, x: l.xPct, y: l.yPct, h: l.hPct })),
        });
      },
      skipPhases: {
        menus: initialSettings.skipMenus ?? true,
        queue: initialSettings.skipQueue ?? true,
        practice: initialSettings.skipPractice ?? true,
      },
      getActiveGame: () => this.gameWatcher.getStatus().activeGame,
      uiProfileProvider: (g) => this.uiProfileStore.load(g),
      shouldEnableMenuOnlyOcr: () => this.computeMenuOnlyOcrEnabled(),
      // Synchronous: closes the queue-time analysis gate the instant a match is detected.
      onClassification: (classification) => {
        this.analysisScheduler.onMatchClassification(classification);
        // The match OBS could not record is over: stop trying to record it.
        const over = classification === 'menu_or_queue' || classification === 'match_end' || classification === 'practice_range';
        if (over && (this.pendingStart?.source === 'detector' || this.pendingStart?.source === 'failsafe')) {
          this.clearPendingStart(`screen shows ${classification}`);
        }
      },
      captureScreenshot: async () => {
        const cap = this.backend as unknown as {
          captureSourceScreenshot?: (s?: string, small?: boolean) => Promise<Buffer | null>;
        };
        if (typeof cap.captureSourceScreenshot === 'function') {
          const activeGame = this.gameWatcher.getStatus().activeGame;
          const sourceName =
            activeGame === 'valorant'
              ? 'Valorant WGC Capture'
              : activeGame === 'the_finals'
                ? 'THE FINALS WGC Capture'
                : 'OW2 Game Capture';
          return cap.captureSourceScreenshot(sourceName, false);
        }
        return null;
      },
      isEligibleToPoll: () => {
        const settings = this.db.getSettings();
        if (settings.mode !== 'full_match' && !settings.queueAlertsEnabled) return false;
        const gw = this.gameWatcher.getStatus();
        return (
          gw.activeGame === 'overwatch2' ||
          gw.activeGame === 'valorant' ||
          gw.activeGame === 'the_finals'
        );
      },
      hasActiveMatch: () => this.activeMatchId !== null,
      expectsRunningMatch: (game) =>
        this.quitMatch?.game === game && Date.now() - this.quitMatch.endedAtMs <= QUIT_MATCH_MAX_MS,
      onMatchFound: (reason, meta) => {
        const activeGame: GameId = this.gameWatcher.getStatus().activeGame ?? 'aaa_generic';
        this.logLifecycle('MatchDetector', `Match found (${activeGame})`, {
          reason,
          map: meta?.mapName ?? null,
          mode: meta?.gameMode ?? null,
        });
        this.queueAlerts.notifyMatchFound({
          game: activeGame,
          mapName: meta?.mapName ?? null,
          gameMode: meta?.gameMode ?? null,
          reason,
        });
      },
      onInactivityWarning: (info) => {
        const activeGame: GameId = this.gameWatcher.getStatus().activeGame ?? 'aaa_generic';
        this.logLifecycle('MatchDetector', `Inactivity warning (${activeGame})`, {
          remainingSec: info.remainingSec,
          final: info.isFinalCountdown,
        });
        this.queueAlerts.notifyInactivityWarning({
          game: activeGame,
          matchedText: info.matchedText,
          remainingSec: info.remainingSec,
          isFinalCountdown: info.isFinalCountdown,
        });
      },
      onInactivityCleared: () => {
        this.queueAlerts.clearInactivityBanner();
      },
      onCaptureFrozen: async (game, attempt) => {
        if (game === 'overwatch2' && !this.mayReconnectOverwatch(attempt)) {
          if (attempt === 4 && this.describeCaptureProblem(game)) {
            this.queueAlerts.notifyCaptureFeedback({
              kind: 'capture_warning',
              chimeStyle: 'warning',
              game,
              title: 'ZeroFrame gets no picture',
              body: 'OBS gets no picture from Overwatch 2, so your matches are not recorded. Restart the game.',
            });
          }
          return;
        }
        this.recordTriggerDecision({
          source: 'match_detector',
          game,
          event: 'rehook_requested',
          decision: 'triggered',
          reason: `freeze_episode_attempt_${attempt}`,
          detail: { attempt },
        });
        // VALORANT's matches are read from its log: minimised in the menu is no reason to worry anybody.
        const noMatter = game === 'valorant' && !this.activeMatchId && this.isValorantLogUsable();
        if (!noMatter && (attempt === 1 || attempt === 4)) {
          this.queueAlerts.notifyCaptureFeedback({
            kind: 'capture_warning',
            chimeStyle: 'warning',
            game,
            title: 'ZeroFrame — Capture Frozen',
            body:
              attempt === 1
                ? 'Game capture appeared frozen — requesting OBS re-hook.'
                : `Game capture still frozen after ${attempt} attempts — retrying OBS re-hook.`,
          });
        }
        const rebind = await this.backend.rebindActiveGameCapture?.(game);
        if (rebind) {
          this.logLifecycle('MatchDetector', `Capture rebind result (${game}, attempt ${attempt})`, rebind);
        }
      },
      onMatchStarted: async (reason, meta, phase) => this.runExclusive(async () => {
        if (this.captureShutdown) return false;
        const settings = this.db.getSettings();
        const activeGame: GameId = this.gameWatcher.getStatus().activeGame ?? 'aaa_generic';
        if (settings.mode !== 'full_match') {
          this.recordTriggerDecision({
            source: 'match_detector',
            game: activeGame,
            event: 'match_started',
            decision: 'skipped',
            reason: 'mode_not_full_match',
            detail: { mode: settings.mode, triggerReason: reason },
          });
          return false;
        }
        if (this.isManualCaptureOwned()) {
          this.recordTriggerDecision({
            source: 'match_detector',
            game: activeGame,
            event: 'match_started',
            decision: 'skipped',
            reason: 'manual_capture_owned',
            detail: { owner: this.getCaptureOwner(), triggerReason: reason },
          });
          return false; // telemetry only: manual Universal Capture owns recording
        }
        if (this.activeMatchId) {
          const existing = this.db.getMatch(this.activeMatchId);
          if (existing && existing.status === 'recording') {
            const previousSource = this.getActiveMatchSource();
            if (previousSource !== 'detector' && previousSource !== 'valorant_log') {
              // F9 / fail-safe / recovered recording: from here on it is a detected match like any other.
              this.activeSource = { matchId: existing.id, source: 'detector' };
              this.writeCaptureJournal();
            }
            if (meta && (meta.mapName || meta.gameMode || meta.queueType)) {
              const patch: {
                map_name?: string;
                game_mode?: string;
                queue_type?: string;
                label_source?: 'ocr';
              } = {};
              if (!existing.map_name && meta.mapName) {
                patch.map_name = meta.mapName;
                patch.label_source = 'ocr';
              }
              if (!existing.game_mode && meta.gameMode) patch.game_mode = meta.gameMode;
              if (!existing.queue_type && meta.queueType) patch.queue_type = meta.queueType;
              if (Object.keys(patch).length > 0) {
                const updated = this.db.updateMatch(existing.id, patch);
                if (updated) this.sse.broadcast('match.updated', { match: updated });
                if (patch.map_name) this.joinInterruptedMatch();
              }
            }
            this.recordTriggerDecision({
              source: 'match_detector',
              game: activeGame,
              event: 'match_started',
              decision: 'skipped',
              reason: 'already_recording_match',
              detail: { matchId: existing.id, triggerReason: reason },
            });
            return true;
          }
        }
        if (this.pendingStart?.source === 'detector' && this.supervisor) {
          // The supervisor is already retrying this start with back-off; only pass on what was read since.
          this.setPendingStart({
            ...this.pendingStart,
            reason,
            phase,
            mapName: meta?.mapName ?? null,
            gameMode: meta?.gameMode ?? null,
            queueType: meta?.queueType ?? null,
          });
          return false;
        }
        const clearedManualStop = this.manualStopGame !== null;
        if (clearedManualStop) {
          this.logLifecycle(
            'AutoArm',
            `Clearing manualStopGame (${this.manualStopGame}) on new ${activeGame} match start`,
          );
          this.manualStopGame = null;
        }
        this.logLifecycle('MatchDetector', `Match started (${activeGame})`, {
          reason,
          phase: phase ?? null,
          map: meta?.mapName ?? null,
          mode: meta?.gameMode ?? null,
        });
        const recSt = await this.backend.setMode('full_match');
        if (!recSt.recordingActive) {
          this.recordTriggerDecision({
            source: 'match_detector',
            game: activeGame,
            event: 'match_started',
            decision: 'failed',
            reason: 'obs_recording_not_active',
            detail: { triggerReason: reason, lastError: recSt.lastError ?? null },
          });
          this.logLifecycle('MatchDetector', `OBS did not confirm recording start (${activeGame}) — will retry`, {
            reason,
            lastError: recSt.lastError ?? null,
          });
          if (this.supervisor) {
            this.setPendingStart({
              source: 'detector',
              game: activeGame,
              mode: 'full_match',
              reason,
              phase,
              mapName: meta?.mapName ?? null,
              gameMode: meta?.gameMode ?? null,
              queueType: meta?.queueType ?? null,
              agentName: null,
            });
          }
          this.queueAlerts.notifyCaptureFeedback({
            kind: 'capture_warning',
            chimeStyle: 'warning',
            game: activeGame,
            title: 'ZeroFrame — Match Started But Not Recording',
            body: this.supervisor
              ? 'OBS did not start recording. ZeroFrame keeps trying.'
              : 'OBS did not start recording — check OBS WebSocket connection.',
          });
          return false;
        }

        if (this.webcamOverlay) {
          const cfg = this.webcamOverlay.get();
          if (cfg.enabled && cfg.includeInFullMatch) {
            await this.webcamOverlay.applyToObs().catch(() => {});
          }
        }

        // Premature-stop 90s merge safety net: reopen previous match if it stopped without an end banner
        // P1 #12: never merge two distinct matches that have different map names!
        const lastMap = this.lastEndedMatch?.mapName?.trim().toLowerCase() ?? null;
        const nextMap = meta?.mapName?.trim().toLowerCase() ?? null;
        const differentMap = Boolean(lastMap && nextMap && lastMap !== nextMap);
        const canMergeRecent =
          this.lastEndedMatch &&
          this.lastEndedMatch.game === activeGame &&
          !this.lastEndedMatch.hadEndBanner &&
          !differentMap &&
          Date.now() - this.lastEndedMatch.endedAtMs <= 90_000;
        let rawMergeTarget = canMergeRecent ? this.db.getMatch(this.lastEndedMatch!.matchId) : null;
        if (rawMergeTarget && !(lastMap && nextMap)) {
          // Without both maps nothing proves that it is the same match. After a loading screen, or after a whole
          // match and a longer break, it is far more likely the next one.
          const { endedAtMs, nextGameLoading } = this.lastEndedMatch!;
          const wholeMatch = endedAtMs - Date.parse(rawMergeTarget.started_at) > 3 * 60_000;
          if (nextGameLoading || (wholeMatch && Date.now() - endedAtMs > 40_000)) rawMergeTarget = null;
        }
        const mergeTargetMap = rawMergeTarget?.map_name?.trim().toLowerCase() ?? null;
        // A lobby has no map yet, so the map guard cannot separate matches: after a match longer than
        // any lobby, a pre-match start is the next game. Short (cancelled / flickering) ones still merge.
        const newLobbyAfterMatch = Boolean(
          phase === 'pre_match' &&
            rawMergeTarget &&
            this.lastEndedMatch!.endedAtMs - Date.parse(rawMergeTarget.started_at) > 3 * 60_000,
        );
        const mergeTarget =
          rawMergeTarget && !newLobbyAfterMatch && !(mergeTargetMap && nextMap && mergeTargetMap !== nextMap)
            ? rawMergeTarget
            : null;

        let match: MatchRecord;
        if (mergeTarget) {
          this.takeBackFinalizingMatch(mergeTarget.id);
          const reopened =
            this.db.updateMatch(mergeTarget.id, {
              status: 'recording',
              ended_at: null,
              map_name: mergeTarget.map_name ? undefined : (meta?.mapName ?? undefined),
              game_mode: mergeTarget.game_mode ? undefined : (meta?.gameMode ?? undefined),
              queue_type: mergeTarget.queue_type ? undefined : (meta?.queueType ?? undefined),
              label_source: !mergeTarget.map_name && meta?.mapName ? 'ocr' : undefined,
            }) ?? mergeTarget;
          match = reopened;
          this.lastEndedMatch = null;
          this.setActiveMatch(match, 'detector');
          this.sse.broadcast('match.updated', { match });
          this.logLifecycle('MatchDetector', `Reopened premature-stopped match ${match.id} within 90s window`, {
            game: activeGame,
            recordingUuid: this.activeRecordingUuid,
          });
          this.recordTriggerDecision({
            source: 'match_detector',
            game: activeGame,
            event: 'match_started',
            decision: 'triggered',
            reason: 'match_reopened',
            detail: { matchId: match.id, triggerReason: reason, clearedManualStop },
          });
        } else {
          match = await this.openRecordedMatch({
            source: 'detector',
            game: activeGame,
            mode: 'full_match',
            mapName: meta?.mapName ?? null,
            gameMode: meta?.gameMode ?? null,
            queueType: meta?.queueType ?? null,
            labelSource: meta?.mapName ? 'ocr' : 'inferred',
            phase,
          });
          this.lastEndedMatch = null;
          // A match that goes on after a restart is real, however short its second part is.
          this.detectorOpenedMatchId = Date.now() - Date.parse(match.started_at) < 30_000 ? match.id : null;
          this.recordTriggerDecision({
            source: 'match_detector',
            game: activeGame,
            event: 'match_started',
            decision: 'triggered',
            reason: 'match_recording_started',
            detail: {
              matchId: match.id,
              triggerReason: reason,
              mapName: meta?.mapName ?? null,
              gameMode: meta?.gameMode ?? null,
              phase: phase ?? null,
              clearedManualStop,
            },
          });
        }

        this.maybeStartWebcamSidecar(match.id);
        await this.announceMatchRecording(match.id, activeGame, meta?.mapName);
        return true;
      }),
      onMatchMetaDetected: (meta) => {
        if (!this.activeMatchId) return;
        const updated = this.db.updateMatch(this.activeMatchId, {
          map_name: meta.mapName,
          game_mode: meta.gameMode,
          queue_type: meta.queueType,
          result: meta.result,
          label_source: meta.mapName ? 'ocr' : undefined,
        });
        if (updated) {
          this.sse.broadcast('match.updated', { match: updated });
          this.squad?.refreshPresence();
        }
        if (meta.mapName && this.quitMatch) void this.runExclusive(async () => this.joinInterruptedMatch());
      },
      onMatchEnded: async (_reason, meta) => this.runExclusive(async () => {
        if (this.getActiveMatchSource() === 'session') return; // a session ends with the game, not with a match
        this.clearPendingStart('the match ended');
        const activeGame: GameId = this.gameWatcher.getStatus().activeGame ?? 'overwatch2';
        if (this.isManualCaptureOwned()) {
          this.recordTriggerDecision({
            source: 'match_detector',
            game: activeGame,
            event: 'match_ended',
            decision: 'skipped',
            reason: 'manual_capture_owned',
            detail: { owner: this.getCaptureOwner(), triggerReason: _reason },
          });
          return; // telemetry only: never finalize/stop the Universal Capture recording
        }
        // P0-1: Capture finalizing match & output path BEFORE stopping OBS so the delayed final segment_created attaches to this labeled match!
        const finishedId = this.activeMatchId;
        const finishedStartedMs = this.activeMatchStartedMs;
        const finishedSessionId = this.activeSessionId;
        if (!finishedId) {
          this.recordTriggerDecision({
            source: 'match_detector',
            game: activeGame,
            event: 'match_ended',
            decision: 'skipped',
            reason: 'no_active_match',
            detail: { triggerReason: _reason },
          });
        }
        if (finishedId) {
          this.stopWebcamSidecar();
          const curPath = this.backend.getCurrentRecordingPath?.();
          if (curPath) {
            this.bindRecordingOutputPath(curPath, finishedId);
          }
          const updated = this.db.updateMatch(finishedId, {
            map_name: meta?.mapName,
            game_mode: meta?.gameMode,
            queue_type: meta?.queueType,
            result: meta?.result,
            ended_at: new Date().toISOString(),
            status: 'finalizing',
          });
          const falseStart = Boolean(meta?.falseStart) && this.detectorOpenedMatchId === finishedId;
          if (falseStart) this.falseStarts.add(finishedId);
          const hasEndReason = /POTG|match\s+finished|match\s+complete|victory|defeat|draw/i.test(_reason || '');
          const hadEndBanner = Boolean(
            // Warm-up footage must never be glued to the match that follows it.
            /practice\s+range|\brange\b/i.test(_reason || '') ||
            falseStart || meta?.result || meta?.hadEndBanner || hasEndReason,
          );
          const endedGame: GameId =
            (updated?.game as GameId) ?? this.gameWatcher.getStatus().activeGame ?? 'overwatch2';
          this.lastEndedMatch = {
            matchId: finishedId,
            game: endedGame,
            endedAtMs: Date.now(),
            hadEndBanner,
            nextGameLoading: /another game is loading/i.test(_reason || ''),
            mapName: meta?.mapName ?? updated?.map_name ?? null,
          };
          this.beginMatchFinalizing(finishedId, finishedStartedMs, finishedSessionId);
          const matchSummary = this.db.getMatchSummary(finishedId);
          const durSec =
            finishedStartedMs && Number.isFinite(finishedStartedMs)
              ? Math.max(0, (Date.now() - finishedStartedMs) / 1000)
              : null;
          if (!falseStart) {
            this.queueAlerts.notifyMatchSummary({
              game: (matchSummary?.game as GameId) ?? endedGame,
              mapName: meta?.mapName ?? matchSummary?.map_name ?? null,
              gameMode: meta?.gameMode ?? matchSummary?.game_mode ?? null,
              result: meta?.result ?? matchSummary?.result ?? null,
              clipCount: matchSummary?.clips.length ?? 0,
              durationSec: durSec,
            });
          }
          this.releaseActiveMatch();
          this.recordTriggerDecision({
            source: 'match_detector',
            game: (matchSummary?.game as GameId) ?? endedGame,
            event: 'match_ended',
            decision: 'triggered',
            reason: 'match_recording_stopped',
            detail: {
              matchId: finishedId,
              triggerReason: _reason,
              mapName: meta?.mapName ?? matchSummary?.map_name ?? null,
              result: meta?.result ?? matchSummary?.result ?? null,
            },
          });
          if (!this.foreignRecordingMatches.has(finishedId)) {
            this.queueAlerts.notifyCaptureFeedback({
              kind: 'recording_stopped',
              chimeStyle: 'rec_stop',
              game: (matchSummary?.game as GameId) ?? endedGame,
              title: falseStart ? 'ZeroFrame — No Match Followed' : 'ZeroFrame — Match Ended',
              body: falseStart
                ? 'The match did not start, so this short recording was not added to your library.'
                : MATCH_ENDED_BODY,
            });
          }
        }
        if (this.db.getSettings().mode !== 'full_match') {
          return;
        }
        // Drop OBS straight to true 0%-GPU idle standby (NEVER re-arm Replay Buffer in full_match mode!)
        await this.returnToStandby();
      }),
    });
    if (opts.enableMatchDetector) {
      this.matchDetector.start();
    } else {
      this.matchDetector.setEnabled(false);
    }

    // FpsGuard runs strictly on-demand (Sample Now) — NEVER spawns nvidia-smi/PowerShell during gameplay!
    this.fpsGuard = new FpsGuardService({
      sse: this.sse,
      isGameActive: () => this.gameWatcher.isAnyGameOpen(),
      getCaptureStatus: () => this.backend.getStatus(),
      getObsStats: () =>
        this.backend.getObsStats ? this.backend.getObsStats() : Promise.resolve(null),
    });

    this.hype = new HypeCoordinator(
      this.db,
      this.sse,
      async ({ kind, peakDb, deltaDb, burstCount, clipRatio, confidence, mergedCount, aftermathSec }) => {
        const curStatus = await this.backend.getStatus();
        const kindTag = kind === 'laugh' ? 'Laugh' : kind === 'rage' ? 'Rage' : 'Hype';
        const detailSuffix =
          kind === 'laugh' && burstCount >= 3
            ? ` · ${burstCount} bursts`
            : kind === 'rage' && clipRatio >= 0.03
              ? ' · clipped'
              : '';
        const markerLabel = `Mic ${kindTag} (+${deltaDb.toFixed(1)} dB${detailSuffix}${mergedCount > 1 ? ` x${mergedCount}` : ''}, peak ${peakDb.toFixed(1)} dBFS)`;

        // In full_match or session_continuous mode, NEVER start/save an OBS Replay Buffer!
        // Only drop a LAUGH / RAGE / HYPE marker if a match/session is actively recording.
        if (curStatus.mode === 'full_match' || curStatus.mode === 'session_continuous') {
          if (!curStatus.recordingActive) {
            return null;
          }
          const session = await this.ensureActiveSession({ mode: curStatus.mode });
          const nowIso = new Date().toISOString();
          const marker = this.db.createMarker({
            clip_id: null,
            session_id: session.id,
            match_id: this.activeMatchId,
            timestamp_sec: 0,
            occurred_at: nowIso,
            kind,
            label: markerLabel,
            confidence,
            source: 'hype_audio',
          });
          this.sse.broadcast('bookmark.created', { marker, clip: null });
          return null;
        }

        // On live OBS, never auto-clip vocal bursts when no game is running and no recording is active
        if (
          curStatus.backendType === 'obs' &&
          !this.gameWatcher.isGameActive() &&
          !curStatus.recordingActive
        ) {
          return null;
        }

        const { clip } = await this.saveAndPersistReplay({
          reason: 'hype_audio',
          title: `${kindTag} Clip (+${deltaDb.toFixed(1)} dB${mergedCount > 1 ? ` x${mergedCount}` : ''})`,
          pin: true,
        });
        const markerTs = Math.max(0, Number((clip.duration_sec - aftermathSec).toFixed(2)));
        this.db.createMarker({
          clip_id: clip.id,
          session_id: clip.session_id,
          timestamp_sec: markerTs,
          kind,
          label: markerLabel,
          confidence,
          source: 'hype_audio',
        });
        const refreshed = this.db.getClip(clip.id) ?? clip;
        this.sse.broadcast('replay.saved', { clip: refreshed, reason: 'hype_audio', kind });
        this.streamKit.notifyHypeAutoSave(refreshed, { peakDb, deltaDb, mergedCount });
        return refreshed;
      },
      opts.hypeAftermathDelayOverrideMs,
    );

    const superviseRecording = opts.enableRecordingSupervisor ?? Boolean(opts.enableMatchDetector);
    this.supervisor = superviseRecording
      ? new RecordingSupervisor({
          beforeCheck: () => this.recordingHousekeeping(),
          getExpectation: () => this.getRecordingExpectation(),
          getRecordHealth: () => this.readRecordHealth(),
          startRecording: () => this.resumeActiveRecording(),
          startPending: () => this.startPendingRecording(),
          stopRecording: (why) => this.stopSupervisedRecording(why),
          stopForFullDisk: () => this.stopForFullDisk(),
          onObsUnreachable: (info) => {
            if (this.db.getSettings().autoStartObs) void this.obsLauncher?.ensureRunning(info);
            else void this.obsLauncher?.diagnose();
          },
          describeObsProblem: () => this.obsLauncher?.getStatus().message ?? null,
          getFreeDiskBytes: () => this.readFreeDiskBytes(),
          isGameClosed: () => this.isRecordedGameClosed(),
          tryOtherEncoder: () => this.tryOtherEncoder(),
          alert: (alert) => this.notifySupervisorAlert(alert),
          onStatusChanged: () => this.broadcastRecordingSafety(),
          log: (message, meta) => this.logLifecycle('Supervisor', message, meta),
          intervalMs: opts.supervisorIntervalMs,
        })
      : null;

    // Never inherit the scope of the recording operation an event happens to fire in.
    this.unsubscribeBackend = this.backend.onEvent((event) => this.exclusiveScope.run(null, () => {
      switch (event.type) {
        case 'connected':
          this.obsDisconnectWarned = false;
          this.obsLauncher?.noteConnected();
          this.sse.broadcast('status.changed', event.status);
          this.giveBackObsSetup = true;
          void this.prepareRecordFolder().catch(() => {});
          if (this.supervisor) {
            void this.recoverInterruptedRecording().then(async () => {
              if (this.gameWatcher.isGameActive()) await this.reconcileAutoArmCapture('obs_connected');
              await this.supervisor?.check();
            });
          } else if (this.gameWatcher.isGameActive()) {
            void this.reconcileAutoArmCapture('obs_connected');
          }
          break;
        case 'obs_exiting':
          this.obsLauncher?.noteObsExiting();
          break;
        case 'recording_file_opened':
          if (this.testRecordingRunning && !this.activeMatchId) {
            this.testRecordingFiles.add(normalizePathKey(event.filePath));
            break;
          }
          this.lastOpenedFile = { path: event.filePath, startedAt: event.startedAt, owned: event.owned };
          if (!event.owned && this.activeMatchId && this.db.isOpen() && !isLibraryReadOnly()) {
            notePlayerRecording(this.db, event.filePath);
          }
          if (this.activeMatchId) {
            this.bindRecordingOutputPath(event.filePath, this.activeMatchId);
            this.writeCaptureJournal();
          }
          break;
        case 'mode_changed':
        case 'stream_changed':
          this.sse.broadcast('status.changed', event.status);
          break;
        case 'recording_stopped_externally': {
          const source = this.getActiveMatchSource();
          if (this.isManualCaptureOwned() && this.anyAppRecorder?.getStatus().recording) {
            void this.endAnyAppRecording('recording_lost');
          } else if (this.supervisor && source === 'orphan') {
            // The player's own recording, only mirrored here: its end says nothing about the next match.
            void this.closeAbandonedMatch('external_recording_ended');
          } else if (this.supervisor && source !== null && !this.isManualCaptureOwned()) {
            // Could be the player, an encoder error or a full disk: OBS does not say. Losing the match would be the
            // worst outcome, so the recording is put back; only a stop through ZeroFrame ends it.
            this.supervisor.noteUnexpectedStop();
          } else {
            this.closeActiveMatchAsManualStop();
          }
          this.sse.broadcast('status.changed', event.status);
          break;
        }
        case 'disconnected':
          this.sse.broadcast('status.changed', { connected: false, reason: event.reason });
          if (this.supervisor) {
            void this.supervisor.check(); // it warns once the loss lasts, so a 1 s hiccup stays silent
            break;
          }
          // Warn/chime at most once per disconnect episode (reset only when OBS reconnects).
          if (!this.obsDisconnectWarned && this.gameWatcher.isGameActive()) {
            this.obsDisconnectWarned = true;
            this.queueAlerts.notifyCaptureFeedback({
              kind: 'capture_warning',
              chimeStyle: 'warning',
              game: this.gameWatcher.getStatus().activeGame,
              title: 'ZeroFrame — OBS Disconnected Mid-Game',
              body: 'OBS WebSocket disconnected while playing — auto-reconnecting.',
            });
          }
          break;
        case 'replay_saving':
          this.sse.broadcast('replay.saving', {
            reason: event.reason,
            requestedAt: event.requestedAt,
          });
          break;
        case 'replay_saved':
          // Persist replays triggered directly inside OBS (outside controller HTTP call)
          if (event.reason === 'obs_external' && !this.handledReplayPaths.has(event.result.filePath)) {
            this.rememberHandledReplayPath(event.result.filePath);
            void this.persistExternalReplay(event.result);
          }
          break;
        case 'segment_created':
          if (this.isTestRecordingFile(event.filePath)) break;
          try {
            this.persistSegment(event);
          } catch (err) {
            // The file itself is safe on disk and the journal still lists it: the next start picks it up.
            this.logLifecycle('Segment', 'Could not add a recorded file to the library', {
              file: event.filePath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          break;
        case 'audio_health_changed':
          this.sse.broadcast('audio.health', event.health);
          this.checkGameSound(event.health.tracks.some((t) => t.track === 2 && t.status === 'error'));
          break;
        case 'obs_stats_updated':
          this.sse.broadcast('obs.stats', event.stats);
          break;
        case 'profile_changed':
          this.sse.broadcast('status.changed', { profile: event.policy });
          break;
        case 'capture_error':
          this.sse.broadcast('capture.error', {
            action: event.action,
            message: event.message,
            timestamp: new Date().toISOString(),
          });
          // Start/stop failures are retried and reported by the supervisor: one warning, not one per retry.
          if (
            this.gameWatcher.isGameActive() &&
            !(this.supervisor && (event.action === 'StartRecord' || event.action === 'StopRecord'))
          ) {
            this.queueAlerts.notifyCaptureFeedback({
              kind: 'capture_warning',
              chimeStyle: 'warning',
              game: this.gameWatcher.getStatus().activeGame,
              title: 'ZeroFrame — Capture Error Mid-Game',
              body: `${event.action}: ${event.message}`,
            });
          }
          break;
      }
    }));

    // Recover any queued/deferred offline analysis jobs and relink missing library files once controller settles (4s, unref'd)
    const bootRecoveryTimer = setTimeout(() => {
      if (!this.disposed && this.db.isOpen()) {
        this.relinkLibraryWhenIdle();
        this.analysisScheduler.requeuePendingFromDb();
      }
    }, 4000);
    bootRecoveryTimer.unref?.();

    if (this.supervisor) {
      this.supervisor.start();
      // OBS may never come up: leftovers of the last run are filed anyway.
      const offlineRecoveryTimer = setTimeout(() => void this.recoverInterruptedRecording(), 20_000);
      offlineRecoveryTimer.unref?.();
    }
  }

  /**
   * Reconciles active game capture on both `game.started` and `obs.connected` so ZeroFrame never sits in
   * `REC=False, replay=False` limbo while a supported game is running.
   * Respects explicit user opt-outs (`gameWatcherEnabled === false`, manual Universal Capture, or manual stop
   * during the same game session).
   */
  public reconcileAutoArmCapture(
    trigger: AutoArmTrigger,
    gameOverride?: GameId,
  ): Promise<void> {
    const next = this.autoArmChain
      .then(() => this.runExclusive(() => this.runReconcileAutoArmCapture(trigger, gameOverride)))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logLifecycle('AutoArm', `Unexpected error during ${trigger}`, { error: msg });
      });
    this.autoArmChain = next;
    return next;
  }

  private emitCaptureArmFailed(info: {
    game: GameId;
    mode: CaptureMode;
    trigger: AutoArmTrigger;
    reason: string;
    status?: CaptureStatus;
  }): void {
    const timestamp = new Date().toISOString();
    this.logLifecycle('AutoArm', `Capture arm FAILED (${info.trigger})`, {
      game: info.game,
      mode: info.mode,
      reason: info.reason,
    });
    this.sse.broadcast('capture.arm_failed', {
      game: info.game,
      mode: info.mode,
      trigger: info.trigger,
      reason: info.reason,
      lastError: info.reason,
      timestamp,
    });
    this.sse.broadcast(
      'status.changed',
      info.status
        ? { ...info.status, lastError: info.reason }
        : {
            mode: info.mode,
            game: info.game,
            recordingActive: false,
            replayBufferActive: false,
            lastError: info.reason,
          },
    );
    this.queueAlerts.notifyCaptureFeedback({
      kind: 'capture_warning',
      chimeStyle: 'warning',
      game: info.game,
      title: 'ZeroFrame — Auto-Record Failed',
      body: `${info.game} is active, but capture failed to start: ${info.reason}`,
    });
  }

  private computeMenuOnlyOcrEnabled(gameOverride?: GameId | null): boolean {
    const mdStatus = this.matchDetector.getStatus();
    if (!mdStatus.enabled || !mdStatus.running) return false;
    const settings = this.db.getSettings();
    const game = gameOverride !== undefined ? gameOverride : this.gameWatcher.getStatus().activeGame;
    if (game === 'valorant' && settings.mode === 'full_match') {
      if (!this.isValorantLogUsable() || this.isValorantMatchOnlyOnScreen()) return true;
      // A match the log started goes on until the log or the game ends it: too much footage beats a cut one.
      if (this.isValorantLogQuiet() && this.getActiveMatchSource() !== 'valorant_log') return true;
    }
    return shouldUseMenuOnlyOcr({
      game,
      mode: settings.mode,
      skipPhases: {
        menus: settings.skipMenus ?? true,
        queue: settings.skipQueue ?? true,
        practice: settings.skipPractice ?? true,
      },
    });
  }

  public syncMenuOnlyOcrPolicy(gameOverride?: GameId | null): boolean {
    const shouldEnable = this.computeMenuOnlyOcrEnabled(gameOverride);
    this.matchDetector.setMenuOnlyOcr(shouldEnable);
    return shouldEnable;
  }

  /** Arms or re-syncs the VALORANT ShooterGame.log watcher immediately when VALORANT is already running. */
  public armValorantLogWatcherIfActive(): void {
    if (this.disposed || !this.db.isOpen()) return;
    const gw = this.gameWatcher.getStatus();
    if (gw.activeGame === 'valorant' || (gw.runningGames ?? []).includes('valorant')) {
      this.valorantLogWatcher.start();
    }
  }

  private findActiveRecordingMatch(sessionId: string | null, game: GameId): MatchRecord | null {
    const rawDb = this.db.getRawDatabase();
    if (sessionId) {
      const row = rawDb
        .prepare("SELECT id FROM matches WHERE session_id = ? AND status = 'recording' ORDER BY started_at DESC LIMIT 1")
        .get(sessionId) as { id?: string } | undefined;
      if (row?.id) return this.db.getMatch(row.id);
    }
    if (game !== 'aaa_generic') {
      const row = rawDb
        .prepare("SELECT id FROM matches WHERE game = ? AND status = 'recording' ORDER BY started_at DESC LIMIT 1")
        .get(game) as { id?: string } | undefined;
      if (row?.id) return this.db.getMatch(row.id);
    }
    return null;
  }

  private async runReconcileAutoArmCapture(
    trigger: AutoArmTrigger,
    gameOverride?: GameId,
  ): Promise<void> {
    if (this.disposed || this.captureShutdown || !this.db.isOpen()) return;
    const gwStatus = this.gameWatcher.getStatus();
    const game = gameOverride ?? gwStatus.activeGame;
    if (!game) return;

    this.syncMenuOnlyOcrPolicy(game);

    const settings = this.db.getSettings();
    if (settings.gameWatcherEnabled === false || !gwStatus.enabled) {
      this.recordTriggerDecision({
        source: 'game_watcher',
        game,
        event: trigger,
        decision: 'skipped',
        reason: 'game_watcher_disabled',
      });
      return;
    }

    if (this.isManualCaptureOwned()) {
      this.recordTriggerDecision({
        source: 'game_watcher',
        game,
        event: trigger,
        decision: 'skipped',
        reason: 'manual_capture_owned',
        detail: { owner: this.getCaptureOwner() },
      });
      return;
    }

    if (this.manualStopGame === game) {
      this.recordTriggerDecision({
        source: 'game_watcher',
        game,
        event: trigger,
        decision: 'skipped',
        reason: 'manual_stop_active',
      });
      return;
    }

    if (trigger === 'obs_connected') {
      const desc = WATCHED_COMPETITIVE_GAMES.find((d) => d.game === game);
      await this.backend.switchGameProfile(game, desc?.forcedCaptureMethod).catch(() => {});
    }

    const obsStatus = await this.backend.getStatus();
    if (!obsStatus.connected && obsStatus.backendType === 'obs') {
      if (trigger === 'game_started') {
        const reasonMsg =
          obsStatus.lastError ||
          `Launched ${game} while OBS WebSocket is offline — recording will NOT start until OBS is open.`;
        this.recordTriggerDecision({
          source: 'game_watcher',
          game,
          event: trigger,
          decision: 'failed',
          reason: 'obs_disconnected',
          detail: { error: reasonMsg },
        });
        this.emitCaptureArmFailed({
          game,
          mode: settings.mode,
          trigger,
          reason: reasonMsg,
          status: obsStatus,
        });
      } else {
        this.recordTriggerDecision({
          source: 'game_watcher',
          game,
          event: trigger,
          decision: 'skipped',
          reason: 'obs_disconnected',
        });
      }
      // OBS may still be starting: keep reading the log, so a match that begins now is retried once it is up.
      if (settings.mode === 'full_match' && game === 'valorant') this.valorantLogWatcher.start();
      return;
    }
    if (this.pendingStart && !this.activeMatchId) {
      // A match was detected while OBS was away: record it now, with everything read about it since.
      const pendingGame = this.pendingStart.game;
      const res = await this.startPendingRecording();
      if (res.ok && this.activeMatchId) return;
      this.logLifecycle('AutoArm', 'The waiting match could not be started yet', { game: pendingGame, error: res.error });
      if (pendingGame === game) return;
    }

    const safeSetMode = async (mode: CaptureMode): Promise<{ status: CaptureStatus | null; error: string | null }> => {
      try {
        const st = await this.backend.setMode(mode);
        return { status: st, error: st.lastError ?? null };
      } catch (err) {
        return { status: null, error: err instanceof Error ? err.message : String(err) };
      }
    };

    if (settings.mode === 'competitive_replay') {
      if (!obsStatus.replayBufferActive) {
        const { status: recStatus, error } = await safeSetMode('competitive_replay');
        await this.ensureActiveSession({ game, mode: 'competitive_replay' });
        if (!recStatus?.replayBufferActive) {
          this.recordTriggerDecision({
            source: 'game_watcher',
            game,
            event: trigger,
            decision: 'failed',
            reason: 'replay_buffer_arm_failed',
            detail: { error: error ?? null },
          });
          this.emitCaptureArmFailed({
            game,
            mode: 'competitive_replay',
            trigger,
            reason: error || 'OBS did not start Replay Buffer.',
            status: recStatus ?? obsStatus,
          });
        } else {
          this.recordTriggerDecision({
            source: 'game_watcher',
            game,
            event: trigger,
            decision: 'triggered',
            reason: 'replay_buffer_armed',
          });
        }
      } else {
        await this.ensureActiveSession({ game, mode: 'competitive_replay' });
        this.recordTriggerDecision({
          source: 'game_watcher',
          game,
          event: trigger,
          decision: 'skipped',
          reason: 'replay_buffer_already_active',
        });
      }
      return;
    }

    if (settings.mode === 'session_continuous') {
      const needsStart = !obsStatus.recordingActive || obsStatus.mode !== 'session_continuous';
      let recStatus: CaptureStatus | null = obsStatus;
      let startError: string | null = null;
      if (needsStart) {
        const res = await safeSetMode('session_continuous');
        recStatus = res.status;
        startError = res.error;
      }
      const session = await this.ensureActiveSession({ game, mode: 'session_continuous' });
      if (!recStatus?.recordingActive) {
        this.recordTriggerDecision({
          source: 'game_watcher',
          game,
          event: trigger,
          decision: 'failed',
          reason: 'session_recording_failed',
          detail: { error: startError ?? null },
        });
        this.emitCaptureArmFailed({
          game,
          mode: 'session_continuous',
          trigger,
          reason: startError || 'OBS did not start continuous recording.',
          status: recStatus ?? obsStatus,
        });
        this.retryArmedRecording('session', game, 'session_continuous');
        return;
      }
      if (!this.activeMatchId) {
        const match = await this.openRecordedMatch({ source: 'session', game, mode: 'session_continuous' });
        this.recordTriggerDecision({
          source: 'game_watcher',
          game,
          event: trigger,
          decision: 'triggered',
          reason: 'session_recording_started',
          detail: { sessionId: session.id, matchId: match.id },
        });
        this.queueAlerts.notifyCaptureFeedback({
          kind: 'recording_started',
          chimeStyle: 'rec_start',
          game,
          title: `ZeroFrame — Recording Active (${game})`,
          body: `Everything is recorded until the game closes. ${this.liveKeys()}`.trim(),
        });
      } else {
        this.recordTriggerDecision({
          source: 'game_watcher',
          game,
          event: trigger,
          decision: 'skipped',
          reason: 'session_recording_already_active',
          detail: { matchId: this.activeMatchId },
        });
      }
      return;
    }

    // settings.mode === 'full_match'
    // v8.1.0: VALORANT uses zero-FPS ShooterGame.log match boundaries when no match is active yet.
    if (game === 'valorant' && !this.activeMatchId) {
      const standby = this.backend as unknown as { enterIdleStandby?: () => Promise<void> };
      if (typeof standby.enterIdleStandby === 'function') {
        await standby.enterIdleStandby();
      }
      await this.ensureActiveSession({ game, mode: 'full_match' });
      this.valorantLogWatcher.start();
      this.recordTriggerDecision({
        source: 'game_watcher',
        game,
        event: trigger,
        decision: 'skipped',
        reason: 'watching_valorant_log',
        detail: { logPath: this.valorantLogWatcher.logPath },
      });
      return;
    }

    const md = this.matchDetector.getStatus();
    const skipAnyPhase = Boolean(
      (settings.skipMenus ?? true) ||
      (settings.skipQueue ?? true) ||
      (settings.skipPractice ?? true),
    );
    const isCueTrackedGame = game === 'overwatch2' || game === 'the_finals';
    const waitForLiveOcr =
      (game === 'overwatch2' || game === 'valorant' || game === 'the_finals') &&
      md.enabled &&
      md.running &&
      Boolean(md.liveOcrEnabled || md.menuOnlyOcr) &&
      !this.activeMatchId &&
      md.state !== 'in_match';
    const waitForSkipPhases =
      isCueTrackedGame &&
      skipAnyPhase &&
      !this.activeMatchId &&
      md.state !== 'in_match';

    if (waitForLiveOcr || waitForSkipPhases) {
      if (waitForSkipPhases && !waitForLiveOcr) {
        this.logLifecycle(
          'AutoArm',
          `Degraded: MatchDetector unavailable or initializing for ${game} with skip phases enabled — staying in standby`,
          { mdEnabled: md.enabled, mdRunning: md.running, menuOnlyOcr: Boolean(md.menuOnlyOcr) },
        );
      }
      // Wait in 0%-GPU standby until MatchDetector sees an actual OW2 / Valorant / THE FINALS match start
      const standby = this.backend as unknown as { enterIdleStandby?: () => Promise<void> };
      if (typeof standby.enterIdleStandby === 'function') {
        await standby.enterIdleStandby();
      }
      await this.ensureActiveSession({ game, mode: 'full_match' });
      this.recordTriggerDecision({
        source: 'game_watcher',
        game,
        event: trigger,
        decision: 'skipped',
        reason: 'standby_waiting_for_match',
        detail: { waitForLiveOcr, waitForSkipPhases, mdState: md.state },
      });
      return;
    }

    // True Zero-Frame Mode (all skip phases explicitly false or game without MatchDetector) or active match reconnect:
    // immediately start OBS Recording so the user NEVER plays an unrecorded game in REC=False, replay=False limbo!
    const needsStart = !obsStatus.recordingActive || obsStatus.mode !== 'full_match';
    let recStatus: CaptureStatus | null = obsStatus;
    let startError: string | null = null;
    if (needsStart) {
      const res = await safeSetMode('full_match');
      recStatus = res.status;
      startError = res.error;
    }
    const session = await this.ensureActiveSession({ game, mode: 'full_match' });
    if (!recStatus?.recordingActive) {
      this.recordTriggerDecision({
        source: 'game_watcher',
        game,
        event: trigger,
        decision: 'failed',
        reason: 'full_match_arm_failed',
        detail: { error: startError ?? null },
      });
      this.emitCaptureArmFailed({
        game,
        mode: 'full_match',
        trigger,
        reason: startError || 'OBS did not start full-match recording.',
        status: recStatus ?? obsStatus,
      });
      this.retryArmedRecording('immediate', game, 'full_match');
      return;
    }
    if (!this.activeMatchId) {
      // The detector saw this match begin while OBS was away: it also has to see the end of it.
      const seenByDetector = isCueTrackedGame && skipAnyPhase;
      const match = await this.openRecordedMatch({
        source: seenByDetector ? 'detector' : 'immediate',
        game,
        mode: 'full_match',
      });
      if (seenByDetector) this.matchDetector.adoptRecording('match was already live');
      this.recordTriggerDecision({
        source: 'game_watcher',
        game,
        event: trigger,
        decision: 'triggered',
        reason: 'full_match_started_immediately',
        detail: { sessionId: session.id, matchId: match.id, liveOcrEnabled: Boolean(md.liveOcrEnabled) },
      });
      this.queueAlerts.notifyCaptureFeedback({
        kind: 'recording_started',
        chimeStyle: 'rec_start',
        game,
        title: `ZeroFrame — Recording Active (${game})`,
        body: `The recording is running. ${this.liveKeys()}`.trim(),
      });
    } else {
      this.recordTriggerDecision({
        source: 'game_watcher',
        game,
        event: trigger,
        decision: 'skipped',
        reason: 'full_match_already_active',
        detail: { matchId: this.activeMatchId },
      });
    }
  }

  /** Modes that record as soon as a game opens: keep trying instead of giving up until the next launch. */
  private retryArmedRecording(source: 'session' | 'immediate', game: GameId, mode: PendingStart['mode']): void {
    if (!this.supervisor || this.activeMatchId) return;
    this.setPendingStart({
      source,
      game,
      mode,
      reason: 'game is running',
      mapName: null,
      gameMode: null,
      queueType: null,
      agentName: null,
    });
  }

  async ensureActiveSession(override?: { game?: GameId; mode?: CaptureMode }): Promise<SessionRecord> {
    const status = await this.backend.getStatus();
    const game = override?.game ?? status.game;
    const mode = override?.mode ?? status.mode;

    if (this.activeSessionId) {
      const existing = this.db.getSession(this.activeSessionId);
      if (existing && existing.status === 'active' && existing.game === game && existing.mode === mode) {
        return existing;
      }
      if (existing && existing.status === 'active') {
        this.db.updateSession(existing.id, {
          status: 'completed',
          ended_at: new Date().toISOString(),
        });
      }
    }

    const session = this.db.createSession({
      game,
      mode,
      obsProfile: status.obsProfile,
    });
    this.activeSessionId = session.id;
    return session;
  }

  async saveAndPersistReplay(opts?: {
    reason?: string;
    title?: string;
    pin?: boolean;
    trimSec?: number;
  }): Promise<{ clip: ClipRecord; saveDurationMs: number; feedbackMs: number }> {
    const t0 = Date.now();
    const session = await this.ensureActiveSession();
    const status = await this.backend.getStatus();
    const feedbackMs = Math.max(1, Date.now() - t0);

    const saved = await this.backend.saveReplay({
      reason: opts?.reason ?? 'manual',
      trimSec: opts?.trimSec,
    });

    let finalPath = saved.filePath;
    let finalDuration = saved.durationSec;
    let finalSize = saved.sizeBytes;
    let finalWidth = saved.width;
    let finalHeight = saved.height;
    let finalFps = saved.fps;
    let finalCodec = saved.codec;
    let finalAudioTracks = saved.audioTracks;

    // If backend wrote a real file on disk without already trimming/probing, apply mediaProbe
    const deferReplayProbe = Boolean(finalPath) && !saved.probed && this.gameWatcher.isGameActive();
    if (finalPath && fs.existsSync(finalPath) && !saved.probed && !deferReplayProbe) {
      if (
        opts?.trimSec &&
        Number.isFinite(opts.trimSec) &&
        opts.trimSec > 0 &&
        opts.trimSec < status.replaySeconds &&
        !saved.trimmed
      ) {
        const trimRes = await this.mediaProbe.trimReplayStreamCopy(
          finalPath,
          opts.trimSec,
          status.replaySeconds,
        );
        finalPath = trimRes.filePath;
        finalDuration = trimRes.durationSec;
        finalSize = trimRes.sizeBytes || finalSize;
      }
      const probed = await this.mediaProbe.probeFile(finalPath, {
        durationSec: finalDuration,
        sizeBytes: finalSize,
        width: finalWidth,
        height: finalHeight,
        fps: finalFps,
        codec: finalCodec,
      });
      if (probed.probed) {
        finalDuration = probed.durationSec || finalDuration;
        finalSize = probed.sizeBytes || finalSize;
        finalWidth = probed.width;
        finalHeight = probed.height;
        finalFps = probed.fps;
        finalCodec = probed.codec;
        finalAudioTracks = probed.audioTracks;
      }
    }

    this.rememberHandledReplayPath(finalPath);
    if (saved.filePath) {
      this.rememberHandledReplayPath(saved.filePath);
    }
    const replayPathFromObs = finalPath;
    if (!isLibraryReadOnly()) {
      finalPath = organizeSavedClipFile(finalPath, this.db.getSettings().clipsDir, {
        game: status.game,
        mode: 'Replay',
        timestamp: new Date(saved.createdAt),
      });
      this.rememberHandledReplayPath(finalPath);
    }
    const replayNotFiledYet =
      !isLibraryReadOnly() && samePath(finalPath, replayPathFromObs) && Boolean(finalPath) && fs.existsSync(finalPath);

    const baseName = path.basename(finalPath, path.extname(finalPath));
    const savedAtMs = Date.parse(saved.createdAt) || Date.now();
    const replayOffsetSec =
      this.activeMatchId && this.activeMatchStartedMs
        ? Number(Math.max(0, (savedAtMs - this.activeMatchStartedMs) / 1000 - finalDuration).toFixed(2))
        : 0;
    const clip = this.db.createClip({
      session_id: session.id,
      match_id: this.activeMatchId,
      match_offset_sec: replayOffsetSec,
      tracks_probed: Boolean(saved.probed),
      title: opts?.title || `${status.game.toUpperCase()} Replay — ${baseName}`,
      game: status.game,
      source_type: 'replay',
      file_path: finalPath,
      duration_sec: finalDuration,
      width: finalWidth,
      height: finalHeight,
      fps: finalFps,
      codec: finalCodec,
      audio_tracks: finalAudioTracks,
      size_bytes: finalSize,
      pinned: opts?.pin ?? true,
      reviewed: false,
      created_at: saved.createdAt,
      started_at: finalDuration > 0 ? new Date(savedAtMs - finalDuration * 1000).toISOString() : null,
    });
    if (replayNotFiledYet) this.retryOrganizeClip(clip.id, finalPath, status.game, saved.createdAt, 0, 'Replay');

    if (deferReplayProbe && fs.existsSync(finalPath)) {
      this.deferredProbeClipIds.add(clip.id);
    }

    const reason = opts?.reason ?? 'manual';
    this.quota.enforceQuotaIfAutoEnabled();
    this.sse.broadcast('replay.saved', {
      clip,
      saveDurationMs: saved.saveDurationMs,
      feedbackMs,
      reason,
    });
    if (reason !== 'hype_audio') {
      this.streamKit.notifyReplaySaved(clip, saved.saveDurationMs);
      this.queueAlerts.notifyCaptureFeedback({
        kind: 'clip_saved',
        chimeStyle: 'clip_saved',
        game: status.game,
        title: `ZeroFrame — Clip Saved${hotkeyTag(this.db.getSettings(), 'hotkeyClip')}`,
        body: `${clip.title} (${Math.round(clip.duration_sec)}s)`,
      });
    }

    return { clip, saveDurationMs: saved.saveDurationMs, feedbackMs };
  }

  /**
   * P0-1 Fix: In full_match / session_continuous mode, bypass HypeCoordinator's 8s aftermath timer & 8s cooldown
   * so live vocal markers are stamped immediately at `eventStartUtc` (not 8-10s late!) with full acoustic
   * telemetry + live OBS InputVolumeMeters Discord correlation in `metadata_json`.
   */
  public async recordLiveVocalMarker(
    input: import('./types.js').HypeEventInput,
  ): Promise<import('./services/hype.js').HypeHandleResult> {
    const settings = this.db.getSettings();
    const kind: import('./types.js').VocalEmotionKind =
      input.kind === 'laugh' || input.kind === 'rage' ? input.kind : 'hype';
    const burstCount = Math.max(0, Math.round(Number(input.burstCount ?? 0)));
    const clipRatio = Math.max(0, Math.min(1, Number(input.clipRatio ?? 0)));
    const effectiveThreshold =
      kind === 'laugh' && burstCount >= 3
        ? Math.max(5, settings.hypeThresholdDb - 4)
        : Math.max(6, settings.hypeThresholdDb - 2);

    if (input.deltaDb < effectiveThreshold || input.durationMs < settings.hypeMinMs) {
      return {
        accepted: false,
        action: 'below_threshold',
        kind,
        aftermathSec: 0,
        cooldownRemainingSec: 0,
        mergedCount: 0,
      };
    }

    const curStatus = await this.backend.getStatus();
    if (!curStatus.recordingActive) {
      return {
        accepted: false,
        action: 'cooldown_suppressed',
        kind,
        aftermathSec: 0,
        cooldownRemainingSec: 0,
        mergedCount: 0,
      };
    }

    const parseIso = (raw?: string): number | null => {
      if (!raw) return null;
      const t = Date.parse(raw);
      return Number.isFinite(t) ? t : null;
    };
    const nowMs = Date.now();
    const rawEventMs = parseIso(input.eventStartUtc) ?? parseIso(input.timestamp) ?? nowMs;
    const eventMs = Math.max(nowMs - 60_000, Math.min(nowMs + 5_000, rawEventMs));

    // Full-match de-bounce: merge bursts within 2.0s without losing subsequent moments 10s later
    if (this.lastLiveVocalEventMs > 0 && Math.abs(eventMs - this.lastLiveVocalEventMs) < 2000) {
      return {
        accepted: true,
        action: 'merged',
        kind,
        aftermathSec: 0,
        cooldownRemainingSec: 0,
        mergedCount: 1,
      };
    }
    this.lastLiveVocalEventMs = eventMs;

    const obsDiscord = this.backend.getLiveDiscordCorrelation
      ? this.backend.getLiveDiscordCorrelation(2500)
      : { correlated: false, peakDb: null, baselineDb: null, deltaDb: null, sampleCount: 0 };
    const discordCorrelated = Boolean(input.discordCorrelated || obsDiscord.correlated);
    const discordDeltaDb = input.discordDeltaDb ?? obsDiscord.deltaDb ?? null;

    const baseConf = Math.max(0.5, Math.min(0.95, Number(input.confidence ?? 0.78)));
    const confidence = Number(Math.min(0.97, baseConf + (discordCorrelated ? 0.1 : 0)).toFixed(2));
    const kindTag = kind === 'laugh' ? 'Laugh' : kind === 'rage' ? 'Rage' : 'Hype';
    const squadTag = discordCorrelated ? 'Squad ' : 'Mic ';
    const detailSuffix =
      kind === 'laugh' && burstCount >= 3
        ? ` · ${burstCount} bursts`
        : kind === 'rage' && clipRatio >= 0.03
          ? ' · clipped'
          : '';
    const markerLabel = `${squadTag}${kindTag} (+${input.deltaDb.toFixed(1)} dB${detailSuffix}, peak ${input.peakDb.toFixed(1)} dBFS)`;

    const session = await this.ensureActiveSession({ mode: curStatus.mode });
    const occurredIso = new Date(eventMs).toISOString();
    const bucket2s = Math.floor(eventMs / 2000);
    const marker = this.db.createMarker({
      clip_id: null,
      session_id: session.id,
      match_id: this.activeMatchId,
      timestamp_sec: 0,
      occurred_at: occurredIso,
      kind,
      label: markerLabel,
      confidence,
      source: 'hype_audio',
      detector_version: 'live_dsp_v2',
      dedupe_key: `live_vocal:${kind}:${bucket2s}`,
      review_state: 'suggested',
      metadata: {
        engine: 'live_dsp_v2',
        rawSource: input.source ?? 'winmm_vocal_dsp',
        peakDb: Number(input.peakDb.toFixed(1)),
        baselineDb: Number(input.baselineDb.toFixed(1)),
        speechAnchorDb:
          input.speechAnchorDb !== undefined ? Number(input.speechAnchorDb.toFixed(1)) : null,
        deltaDb: Number(input.deltaDb.toFixed(1)),
        durationMs: Math.round(input.durationMs),
        burstCount,
        clipRatio: Number(clipRatio.toFixed(4)),
        intermittency:
          input.intermittency !== undefined ? Number(input.intermittency.toFixed(3)) : null,
        voicingRatio:
          input.voicingRatio !== undefined ? Number(input.voicingRatio.toFixed(3)) : null,
        discordCorrelated,
        discordDeltaDb,
        eventStartUtc: occurredIso,
        peakUtc: input.peakUtc ?? null,
      },
    });
    this.sse.broadcast('bookmark.created', { marker, clip: null });
    this.sse.broadcast('hype.triggered', {
      kind,
      action: 'scheduled',
      deltaDb: input.deltaDb,
      peakDb: input.peakDb,
      discordCorrelated,
      occurredAt: occurredIso,
      mode: curStatus.mode,
    });

    return {
      accepted: true,
      action: 'scheduled',
      kind,
      aftermathSec: 0,
      cooldownRemainingSec: 0,
      mergedCount: 1,
    };
  }

  private async persistExternalReplay(saved: {
    filePath: string;
    saveDurationMs: number;
    durationSec: number;
    sizeBytes: number;
    width: number;
    height: number;
    fps: number;
    codec: string;
    createdAt: string;
    audioTracks?: import('./types.js').AudioTrackMeta[];
  }): Promise<void> {
    const session = await this.ensureActiveSession();
    const status = await this.backend.getStatus();
    const clip = this.db.createClip({
      session_id: session.id,
      title: `${status.game.toUpperCase()} OBS Replay`,
      game: status.game,
      source_type: 'replay',
      file_path: saved.filePath,
      duration_sec: saved.durationSec,
      width: saved.width,
      height: saved.height,
      fps: saved.fps,
      codec: saved.codec,
      audio_tracks: saved.audioTracks,
      size_bytes: saved.sizeBytes,
      pinned: true,
      created_at: saved.createdAt,
    });
    this.sse.broadcast('replay.saved', {
      clip,
      saveDurationMs: saved.saveDurationMs,
      reason: 'obs_external',
    });
    this.streamKit.notifyReplaySaved(clip, saved.saveDurationMs);
  }

  /** Resolves once every queued ShooterGame.log event has been handled (tests / shutdown). */
  async waitForValorantLogIdle(): Promise<void> {
    await this.valorantLogChain;
  }

  private async handleValorantLogEvent(ev: ValorantLogEvent): Promise<void> {
    if (this.disposed || !this.db.isOpen()) return;
    if (ev.kind === 'match_started' || ev.kind === 'match_resumed') this.valorantRoundsSeen = true;
    // A VALORANT match begins while another open game is being followed: switch over first, then record it.
    if (
      (ev.kind === 'match_started' || ev.kind === 'map_loaded') &&
      this.gameWatcher.getStatus().activeGame !== 'valorant' &&
      this.gameWatcher.getRunningGames().includes('valorant') &&
      (ev.mapName ?? this.valorantLogWatcher.getState().mapName) !== 'The Range'
    ) {
      await this.gameWatcher.rescanNow();
    }
    await this.runExclusive(() => this.applyValorantLogEvent(ev));
  }

  private async applyValorantLogEvent(ev: ValorantLogEvent): Promise<void> {
    if (this.disposed || !this.db.isOpen()) return;
    if (this.captureShutdown && (ev.kind === 'match_started' || ev.kind === 'map_loaded')) return;
    const activeGame = this.gameWatcher.getStatus().activeGame;
    if (activeGame !== 'valorant') {
      if (ev.kind === 'match_started' || ev.kind === 'map_loaded' || ev.kind === 'match_ended') {
        this.recordTriggerDecision({
          source: 'valorant_log',
          game: activeGame ?? 'valorant',
          event: ev.kind,
          decision: 'skipped',
          reason: 'not_valorant_active',
        });
      }
      return;
    }
    const settings = this.db.getSettings();
    if (settings.mode !== 'full_match') {
      if (ev.kind === 'match_started' || ev.kind === 'map_loaded' || ev.kind === 'match_ended') {
        this.recordTriggerDecision({
          source: 'valorant_log',
          game: 'valorant',
          event: ev.kind,
          decision: 'skipped',
          reason: 'mode_not_full_match',
          detail: { mode: settings.mode },
        });
      }
      return;
    }

    const logState = this.valorantLogWatcher.getState();
    const mapName = ev.mapName ?? logState.mapName;
    const gameMode = ev.gameMode ?? logState.gameMode;
    const agentName = ev.agentName ?? logState.agentName;
    const skipPractice = mapName === 'The Range' && (settings.skipPractice ?? true);
    const skipDeathmatch = gameMode === 'Deathmatch' && settings.skipDeathmatch === true;
    // Switching the option on must not throw away a Deathmatch that has been recorded for a while.
    const justStarted = () => Date.now() - (this.activeMatchStartedMs ?? 0) < 3 * 60_000;
    // Nor may a single line about Deathmatch end a match that is known to be another mode.
    const mayBeDeathmatch = (known: string | null | undefined) => !known || known === 'Deathmatch';
    const namedBefore = this.activeMatchId ? this.namedModes.get(this.activeMatchId) : undefined;
    if (this.activeMatchId && gameMode && !namedBefore && ev.kind !== 'match_ended') this.namedModes.set(this.activeMatchId, gameMode);
    const applyLogAgent = (matchId: string, nextAgent: string | null): void => {
      if (!nextAgent) return;
      const current = this.db.getMatch(matchId);
      if (!current || current.label_source === 'user') return;
      if (current.heroOrAgent === nextAgent) return;
      const updated = this.db.updateMatchMeta(matchId, { heroOrAgent: nextAgent });
      if (updated) this.sse.broadcast('match.updated', { match: updated });
    };

    // v8.7.0: Network timeout / reconnect inside the same match — log a decision and NEVER stop OBS recording!
    if (ev.kind === 'match_reconnecting' || ev.kind === 'match_resumed') {
      this.recordTriggerDecision({
        source: 'valorant_log',
        game: 'valorant',
        event: ev.kind,
        decision: 'skipped',
        reason:
          ev.kind === 'match_reconnecting'
            ? 'match_reconnecting_keep_recording'
            : 'match_resumed_keep_recording',
        detail: { matchId: this.activeMatchId, mapName: mapName ?? null },
      });
      return;
    }

    // Zero-Live-Tax: a real VALORANT match boundary closes the queue-time analysis gate synchronously.
    if (
      (ev.kind === 'match_started' || ev.kind === 'map_loaded') &&
      (mapName !== 'The Range' || settings.skipPractice === false)
    ) {
      this.analysisScheduler.onMatchClassification('match_start');
    }
    // Manual Universal Capture owns OBS: telemetry may observe, but never start/stop automatic recording.
    if (this.isManualCaptureOwned()) {
      this.recordTriggerDecision({
        source: 'valorant_log',
        game: 'valorant',
        event: ev.kind,
        decision: 'skipped',
        reason: 'manual_capture_owned',
        detail: { owner: this.getCaptureOwner() },
      });
      return;
    }

    if (ev.kind === 'agent_detected') {
      if (!this.activeMatchId) return;
      applyLogAgent(this.activeMatchId, ev.agentName);
      return;
    }

    if (ev.kind === 'match_started' || ev.kind === 'map_loaded') {
      if (this.activeMatchId) {
        const previousSource = this.getActiveMatchSource();
        if (!skipPractice && !skipDeathmatch && previousSource !== 'valorant_log') {
          // F9 / fail-safe / recovered recording: from here on it is a detected match like any other.
          this.activeSource = { matchId: this.activeMatchId, source: 'valorant_log' };
          this.writeCaptureJournal();
        }
        // Already recording: only backfill missing map / mode from a later map_loaded line
        const current = this.db.getMatch(this.activeMatchId);
        if (skipPractice && previousSource === 'valorant_log' && current && !current.map_name) {
          // Started without knowing the map, and it turns out to be the Range.
          this.falseStarts.add(this.activeMatchId);
          await this.closeAbandonedMatch('practice_range');
          return;
        }
        if (skipDeathmatch && previousSource === 'valorant_log' && justStarted() && mayBeDeathmatch(namedBefore)) {
          this.falseStarts.add(this.activeMatchId);
          await this.closeAbandonedMatch('deathmatch');
          return;
        }
        const patch: { map_name?: string; game_mode?: string } = {};
        if (current && !current.map_name && mapName) patch.map_name = mapName;
        if (current && !current.game_mode && gameMode) patch.game_mode = gameMode;
        if (Object.keys(patch).length > 0) {
          const updated = this.db.updateMatch(this.activeMatchId, patch);
          if (updated) this.sse.broadcast('match.updated', { match: updated });
          if (updated) this.squad?.refreshPresence();
          if (patch.map_name) this.joinInterruptedMatch();
        }
        applyLogAgent(this.activeMatchId, agentName);
        this.recordTriggerDecision({
          source: 'valorant_log',
          game: 'valorant',
          event: ev.kind,
          decision: 'skipped',
          reason: 'already_recording_match',
          detail: { matchId: this.activeMatchId, mapName: mapName ?? null },
        });
        return;
      }
      if (skipPractice || skipDeathmatch) {
        this.recordTriggerDecision({
          source: 'valorant_log',
          game: 'valorant',
          event: ev.kind,
          decision: 'skipped',
          reason: skipPractice ? 'practice_range' : 'deathmatch',
          detail: { mapName },
        });
        return; // not a match the player wants to keep
      }

      const clearedManualStop = this.manualStopGame !== null;
      if (clearedManualStop) {
        this.logLifecycle(
          'AutoArm',
          `Clearing manualStopGame (${this.manualStopGame}) on new VALORANT ${ev.kind}`,
        );
        this.manualStopGame = null;
      }

      const recSt = await this.backend.setMode('full_match');
      if (!recSt.recordingActive) {
        this.recordTriggerDecision({
          source: 'valorant_log',
          game: 'valorant',
          event: ev.kind,
          decision: 'failed',
          reason: 'obs_recording_not_active',
          detail: { lastError: recSt.lastError ?? null, mapName: mapName ?? null },
        });
        const alreadyWaiting = this.pendingStart?.source === 'valorant_log';
        if (this.supervisor) {
          this.setPendingStart({
            source: 'valorant_log',
            game: 'valorant',
            mode: 'full_match',
            reason: `VALORANT log: ${ev.kind}`,
            mapName: mapName ?? null,
            gameMode: gameMode ?? null,
            queueType: null,
            agentName: agentName ?? null,
          });
        }
        if (!alreadyWaiting) {
          this.queueAlerts.notifyCaptureFeedback({
            kind: 'capture_warning',
            chimeStyle: 'warning',
            game: 'valorant',
            title: 'ZeroFrame — Match Started But Not Recording',
            body: this.supervisor
              ? 'OBS did not start recording. ZeroFrame keeps trying.'
              : 'OBS did not start recording — check OBS WebSocket connection.',
          });
        }
        return;
      }
      if (this.webcamOverlay) {
        const cfg = this.webcamOverlay.get();
        if (cfg.enabled && cfg.includeInFullMatch) {
          await this.webcamOverlay.applyToObs().catch(() => {});
        }
      }
      const match = await this.openRecordedMatch({
        source: 'valorant_log',
        game: 'valorant',
        mode: 'full_match',
        mapName: mapName ?? null,
        gameMode: gameMode ?? null,
        agentName: agentName ?? null,
      });
      this.sse.broadcast('valorant.match.started', {
        matchId: match.id,
        trigger: ev.kind,
        mapName: mapName ?? null,
        gameMode: gameMode ?? null,
      });
      this.recordTriggerDecision({
        source: 'valorant_log',
        game: 'valorant',
        event: ev.kind,
        decision: 'triggered',
        reason: 'match_recording_started',
        detail: {
          matchId: match.id,
          mapName: mapName ?? null,
          gameMode: gameMode ?? null,
          clearedManualStop,
        },
      });
      this.maybeStartWebcamSidecar(match.id);
      await this.announceMatchRecording(match.id, 'valorant', mapName);
      return;
    }

    if (ev.kind === 'map_detected' || ev.kind === 'mode_detected') {
      if (skipDeathmatch && this.pendingStart?.source === 'valorant_log' && mayBeDeathmatch(this.pendingStart.gameMode)) {
        this.clearPendingStart('Deathmatch is skipped');
      }
      if (!this.activeMatchId) return;
      const current = this.db.getMatch(this.activeMatchId);
      if (skipDeathmatch && this.getActiveMatchSource() === 'valorant_log' && justStarted() && mayBeDeathmatch(namedBefore)) {
        // Started before the log named the mode.
        this.falseStarts.add(this.activeMatchId);
        await this.closeAbandonedMatch('deathmatch');
        return;
      }
      const patch: { map_name?: string; game_mode?: string } = {};
      if (current && !current.map_name && mapName) patch.map_name = mapName;
      if (current && !current.game_mode && gameMode) patch.game_mode = gameMode;
      if (Object.keys(patch).length > 0) {
        const updated = this.db.updateMatch(this.activeMatchId, patch);
        if (updated) this.sse.broadcast('match.updated', { match: updated });
        if (updated) this.squad?.refreshPresence();
        if (patch.map_name) this.joinInterruptedMatch();
      }
      return;
    }

    // match_ended
    this.clearPendingStart('the match ended');
    const roundsSeen = this.valorantRoundsSeen;
    this.valorantRoundsSeen = false;
    const finishedId = this.activeMatchId;
    if (!finishedId) {
      this.recordTriggerDecision({
        source: 'valorant_log',
        game: 'valorant',
        event: ev.kind,
        decision: 'skipped',
        reason: 'no_active_match',
      });
      return;
    }
    const finishedStartedMs = this.activeMatchStartedMs;
    const finishedSessionId = this.activeSessionId;
    this.stopWebcamSidecar();
    // Somebody did not load: back to the menu from the loading screen, before any round.
    const cancelled =
      !roundsSeen &&
      this.getActiveMatchSource() === 'valorant_log' &&
      finishedStartedMs !== null &&
      Date.now() - finishedStartedMs < 5 * 60_000;
    if (cancelled) this.falseStarts.add(finishedId);
    const current = this.db.getMatch(finishedId);
    this.db.updateMatch(finishedId, {
      map_name: current?.map_name ? undefined : (mapName ?? undefined),
      game_mode: current?.game_mode ? undefined : (gameMode ?? undefined),
      ended_at: new Date().toISOString(),
      status: 'finalizing',
    });
    this.beginMatchFinalizing(finishedId, finishedStartedMs, finishedSessionId);
    this.releaseActiveMatch();
    this.sse.broadcast('valorant.match.ended', { matchId: finishedId, mapName: mapName ?? null });
    this.recordTriggerDecision({
      source: 'valorant_log',
      game: 'valorant',
      event: ev.kind,
      decision: 'triggered',
      reason: 'match_recording_stopped',
      detail: { matchId: finishedId, mapName: mapName ?? null },
    });
    if (!this.foreignRecordingMatches.has(finishedId)) {
      this.queueAlerts.notifyCaptureFeedback({
        kind: 'recording_stopped',
        chimeStyle: 'rec_stop',
        game: 'valorant',
        title: cancelled ? 'ZeroFrame — No Match Followed' : 'ZeroFrame — Match Ended',
        body: cancelled
          ? 'The match did not start, so this short recording was not added to your library.'
          : MATCH_ENDED_BODY,
      });
    }
    // Drop OBS straight back to 0%-GPU idle standby (menus / queues are never recorded)
    await this.returnToStandby();
  }

  public beginMatchFinalizing(matchId: string, startedMs: number | null, sessionId: string | null): void {
    if (this.finalizingTimer) {
      clearTimeout(this.finalizingTimer);
      this.finalizingTimer = null;
    }
    if (this.finalizingMatchId && this.finalizingMatchId !== matchId) {
      this.completeFinalizingMatch(this.finalizingMatchId);
    }
    this.finalizingMatchId = matchId;
    this.finalizingMatchStartedMs = startedMs;
    this.finalizingSessionId = sessionId;
    if (this.activeRecordingUuid) {
      this.finalizingRecordingUuid = this.activeRecordingUuid;
      this.activeRecordingUuid = null;
    }
    this.db.updateMatch(matchId, { status: 'finalizing', ended_at: new Date().toISOString() });
    this.armFinalizingTimer(matchId, 30_000);
  }

  /** Completes the match after `delayMs`, but never while OBS is still writing its file. */
  private armFinalizingTimer(matchId: string, delayMs: number, startedAtMs = Date.now()): void {
    if (this.finalizingTimer) clearTimeout(this.finalizingTimer);
    this.finalizingTimer = setTimeout(() => {
      this.finalizingTimer = null;
      if (this.finalizingMatchId !== matchId) return;
      if (this.isMatchFileOpen(matchId) && Date.now() - startedAtMs < 10 * 60_000) {
        this.armFinalizingTimer(matchId, 5_000, startedAtMs);
        return;
      }
      this.completeFinalizingMatch(matchId);
    }, delayMs);
    this.finalizingTimer.unref?.();
  }

  private isMatchFileOpen(matchId: string): boolean {
    const current = this.backend.getCurrentRecordingPath?.();
    if (!current) return false;
    return this.outputPathToMatchId.get(path.resolve(current).toLowerCase()) === matchId;
  }

  private cancelSettleTimer(matchId: string): void {
    const timer = this.settleTimers.get(matchId);
    if (timer) clearTimeout(timer);
    this.settleTimers.delete(matchId);
  }

  /**
   * A file arrived for a match that is not the current one: wait a moment for its last file, then complete it
   * (again), so stitching and analysis see all of the footage.
   */
  private settleMatchSoon(matchId: string): void {
    if (this.finalizingMatchId === matchId) {
      this.armFinalizingTimer(matchId, 2_500);
      return;
    }
    if (this.db.getMatch(matchId)?.status === 'completed') this.db.updateMatch(matchId, { status: 'finalizing' });
    this.cancelSettleTimer(matchId);
    const timer = setTimeout(() => {
      this.settleTimers.delete(matchId);
      if (this.disposed || this.activeMatchId === matchId) return;
      this.completeFinalizingMatch(matchId);
    }, 2_500);
    timer.unref?.();
    this.settleTimers.set(matchId, timer);
  }

  private completeFinalizingMatch(matchId: string): void {
    this.cancelSettleTimer(matchId);
    if (this.finalizingTimer && (this.finalizingMatchId === null || this.finalizingMatchId === matchId)) {
      clearTimeout(this.finalizingTimer);
      this.finalizingTimer = null;
    }
    if (this.finalizingMatchId === matchId) {
      this.finalizingMatchId = null;
      this.finalizingMatchStartedMs = null;
      this.finalizingSessionId = null;
      this.finalizingRecordingUuid = null;
    }
    if (!this.db.isOpen()) return;
    const falseStart = this.falseStarts.delete(matchId);
    if (falseStart && this.dropFalseStart(matchId)) return;
    const before = this.db.getMatch(matchId);
    this.db.updateMatch(matchId, { status: 'completed' });
    this.db.refreshMatchAggregates(matchId);
    // Null when the match had no footage at all: its empty library entry was just removed.
    const updated = this.db.getMatch(matchId);
    // A file that could not be filed stays in the journal: the next start picks it up.
    const unfiled = !updated && this.hasUnfiledRecording(matchId);
    if (!unfiled) this.clearCaptureJournal(matchId);
    if (!updated) {
      if (before) this.emptiedMatch = before;
      if (before && !falseStart && !unfiled) this.warnMatchNotSaved(before);
      this.sse.broadcast('match.deleted', { id: matchId, reason: 'no_footage' });
    }
    if (updated) {
      this.sse.broadcast('match.updated', { match: updated });
      // Auto-enqueue full idle-only analysis (Python-free kill/multikill/death/clutch scanner + idx-3 map/W-L indexer)
      try {
        if (
          updated.game === 'overwatch2' ||
          updated.game === 'valorant' ||
          updated.game === 'the_finals'
        ) {
          // The match that just ended is read right away in the menu or queue; it stops the moment the next one begins.
          this.analysisScheduler.enqueueMatchAnalysis(matchId, { kind: 'full_match_events', requested: true });
        } else if (!updated.map_name || !updated.result) {
          this.analysisScheduler.enqueueMatchAnalysis(matchId, { kind: 'ow2_tail_ocr' });
        }
      } catch {
        // Non-fatal if match was deleted or has no clips yet
      }
    }
    // Resume any deferred jobs that waited for the 30s post-match finalizing window to clear (B3)
    this.analysisScheduler.requeuePendingFromDb();
  }

  private hasUnfiledRecording(matchId: string): boolean {
    const journal = this.db.getAppState<CaptureJournal>(CAPTURE_JOURNAL_KEY);
    if (journal?.matchId !== matchId) return false;
    return journal.files.some((f) => {
      try {
        return fs.statSync(f.path).size > 0;
      } catch {
        return false;
      }
    });
  }

  /** "Match ended" is said at once; this follows only when there is really no video of it. */
  private warnMatchNotSaved(match: MatchRecord): void {
    if (this.foreignRecordingMatches.has(match.id)) return;
    const lastedMs = (match.ended_at ? Date.parse(match.ended_at) : Date.now()) - Date.parse(match.started_at);
    if (!(lastedMs >= 20_000)) return;
    this.queueAlerts.notifyCaptureFeedback({
      kind: 'capture_warning',
      chimeStyle: 'warning',
      game: match.game,
      title: 'ZeroFrame — Match Not Saved',
      body: 'No video arrived from OBS for your last match. Run the test recording in the setup guide before the next one.',
    });
  }

  /**
   * v9.0.0: a queue pop that was declined, or the Practice Range taken for a match. The files go to the recycle bin,
   * never straight to deletion. Anything the player clipped or bookmarked keeps the recording, and the player's own
   * OBS recording is never thrown away: it holds more than this one queue.
   */
  private dropFalseStart(matchId: string): boolean {
    const summary = this.db.getMatchSummary(matchId);
    if (!summary || isLibraryReadOnly()) return false;
    if (summary.clips.some((clip) => clip.pinned || clip.source_type !== 'segment')) return false;
    if (this.foreignRecordingMatches.has(matchId)) return false;
    if (summary.clips.some((clip) => isPlayerRecording(this.db, clip.file_path))) return false;
    if (this.isMatchFileOpen(matchId) && this.backend.isCurrentRecordingOurs?.() === false) return false;
    const clipsDir = this.db.getSettings().clipsDir;
    for (const clip of summary.clips) {
      this.db.deleteClip(clip.id);
      if (clip.file_path) retireFile(this.db, clip.file_path, clipsDir);
    }
    this.db.deleteMatch(matchId);
    this.droppedFalseStarts.add(matchId);
    this.clearCaptureJournal(matchId);
    this.logLifecycle('MatchDetector', 'Removed a recording no match followed', { matchId, files: summary.clips.length });
    this.sse.broadcast('match.deleted', { id: matchId, reason: 'false_start' });
    this.analysisScheduler.requeuePendingFromDb();
    return true;
  }

  private retryOrganizeClip(
    clipId: string,
    filePath: string,
    game: string,
    startedAt: string,
    attempt = 0,
    mode: 'Match' | 'Replay' = 'Match',
  ): void {
    const delays = [1500, 4000, 10_000, 30_000, 120_000, 600_000];
    if (attempt >= delays.length) return;
    const t = setTimeout(() => void (async () => {
      try {
        if (this.disposed || !this.db.isOpen() || !fs.existsSync(filePath)) return;
        const clipsDir = this.db.getSettings().clipsDir;
        const otherDrive = path.parse(path.resolve(filePath)).root.toLowerCase() !== path.parse(path.resolve(clipsDir)).root.toLowerCase();
        if (otherDrive && this.gameWatcher.isBackgroundBlocked()) {
          // Copying gigabytes between drives while playing costs frames: wait for the game to close.
          this.retryOrganizeClip(clipId, filePath, game, startedAt, delays.length - 2, mode);
          return;
        }
        const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
        // Joining, trimming and deleting hold this lock too: the file must not move away under them.
        await withMediaLock(filePath, async () => {
          const clip = this.db.getClip(clipId);
          // OBS reports `F:/CLIPS/...` while the DB stores `F:\CLIPS\...`: compare normalized paths.
          if (!clip || !same(clip.file_path, filePath)) {
            console.warn(`[ZeroFrame][ClipOrganizer] retry ${attempt + 1}: clip ${clipId} moved/removed meanwhile (${clip?.file_path ?? 'missing'})`);
            return;
          }
          const moved = await organizeSavedClipFileAsync(clip.file_path, clipsDir, {
            game,
            mode,
            timestamp: new Date(startedAt),
          });
          if (this.disposed || !this.db.isOpen()) return;
          if (same(moved, clip.file_path)) {
            this.retryOrganizeClip(clipId, filePath, game, startedAt, attempt + 1, mode);
            return;
          }
          this.db.updateClip(clipId, { file_path: moved });
          console.log(`[ZeroFrame][ClipOrganizer] retry ${attempt + 1}: organized ${path.basename(filePath)} -> ${moved}`);
          this.sse.broadcast('clip.updated', { clip: this.db.getClip(clipId) });
        });
      } catch (err) {
        console.warn(`[ZeroFrame][ClipOrganizer] retry ${attempt + 1} error: ${err instanceof Error ? err.message : String(err)}`);
      }
    })(), delays[attempt]);
    t.unref?.();
  }

  /** The match a finished file belongs to: by file, by recording, by time. Null = none of them. */
  private resolveSegmentMatch(
    ev: { filePath: string; recordingUuid?: string; game: GameId },
    startMs: number,
    endMs: number,
  ): string | null {
    // Immutable output path / recording UUID FIRST so delayed Match A segments never attach to Match B!
    const byPath = ev.filePath ? this.outputPathToMatchId.get(path.resolve(ev.filePath).toLowerCase()) : undefined;
    const bound = byPath ?? (ev.recordingUuid ? this.recordingUuidToMatchId.get(ev.recordingUuid) : undefined);
    if (bound && this.db.getMatch(bound)) return bound;
    if (bound && this.emptiedMatch?.id === bound) {
      // Its library entry was removed for having no footage, and here is the footage after all.
      const lost = this.emptiedMatch;
      this.emptiedMatch = null;
      const match = this.db.createMatch({
        id: lost.id,
        session_id: lost.session_id && this.db.getSession(lost.session_id) ? lost.session_id : null,
        game: lost.game,
        map_name: lost.map_name,
        game_mode: lost.game_mode,
        queue_type: lost.queue_type,
        result: lost.result,
        started_at: lost.started_at,
        ended_at: lost.ended_at,
        status: 'finalizing',
        label_source: lost.label_source,
      });
      this.sse.broadcast('match.created', { match });
      return match.id;
    }
    const activeId = this.activeMatchId;
    if (activeId && this.activeMatchStartedMs !== null && startMs >= this.activeMatchStartedMs - 2000) return activeId;
    if (this.finalizingMatchId) return this.finalizingMatchId;
    return this.db.findMatchForInterval(startMs, endMs, ev.game)?.id ?? activeId;
  }

  /** A finished file nobody announced: give it a library entry, and follow the recording if it still runs. */
  private adoptUnknownRecording(
    ev: { game: GameId },
    startMs: number,
    endMs: number,
    sessionId: string | null,
  ): string | null {
    const session = sessionId ? this.db.getSession(sessionId) : null;
    const isContinuousMode =
      session?.status === 'active' && (session.mode === 'full_match' || session.mode === 'session_continuous');
    if (!isContinuousMode && !this.matchDetector.getStatus().recordingTriggered) return null;
    // Without this check the LAST file of a recording would create a match that is "live" for ever, and every
    // later match would be refused because one seems to be recording already.
    const readsPath = typeof this.backend.getCurrentRecordingPath === 'function';
    const stillRecording = readsPath ? this.backend.getCurrentRecordingPath!() !== null : true;
    const follow = stillRecording && !(readsPath && this.lastOpenedFile?.owned);
    if (follow) {
      // Keep all 5-minute OBS segments attached to the SAME active recording match instead of letting
      // orphan backfill spawn a new match_* row per segment.
      const reused = this.findActiveRecordingMatch(sessionId, ev.game);
      if (reused) {
        this.setActiveMatch(reused, 'orphan');
        return reused.id;
      }
    }
    const created = this.db.createMatch({
      session_id: sessionId,
      game: ev.game !== 'aaa_generic' ? ev.game : session?.game ?? this.gameWatcher.getStatus().activeGame ?? 'aaa_generic',
      started_at: new Date(Math.max(0, startMs)).toISOString(),
      ended_at: follow ? null : new Date(endMs).toISOString(),
      status: follow ? 'recording' : 'finalizing',
      label_source: 'inferred',
    });
    if (follow) this.setActiveMatch(created, 'orphan');
    this.sse.broadcast('match.created', { match: created });
    this.logLifecycle('Segment', 'Adopted a recording that no match had announced', {
      matchId: created.id,
      game: created.game,
      stillRecording: follow,
    });
    return created.id;
  }

  private persistSegment(ev: {
    filePath: string;
    durationSec: number;
    sizeBytes: number;
    game: GameId;
    createdAt: string;
    startedAt?: string;
    recovered?: boolean;
    owned?: boolean;
    recordingUuid?: string;
  }): void {
    if (this.disposed || !this.db.isOpen()) return; // still in the journal: the next start picks it up
    if (ev.owned === false && ev.filePath && !isLibraryReadOnly()) notePlayerRecording(this.db, ev.filePath);
    const endMs = Date.parse(ev.createdAt) || Date.now();
    const durationSec = Math.max(0, Number(ev.durationSec) || 0);
    const startMs = (ev.startedAt ? Date.parse(ev.startedAt) : NaN) || endMs - durationSec * 1000;
    const startedIso = new Date(startMs).toISOString();

    const boundTo = ev.filePath ? this.outputPathToMatchId.get(path.resolve(ev.filePath).toLowerCase()) : undefined;
    if (boundTo && this.droppedFalseStarts.has(boundTo) && ev.owned !== false && !isLibraryReadOnly()) {
      retireFile(this.db, ev.filePath, this.db.getSettings().clipsDir); // the last file of a removed false start
      return;
    }

    let matchId = this.resolveSegmentMatch(ev, startMs, endMs);
    const candidateSession =
      (matchId ? this.db.getMatch(matchId)?.session_id : null) ??
      (matchId && matchId === this.finalizingMatchId
        ? this.finalizingSessionId
        : (this.activeSessionId ?? this.finalizingSessionId));
    // A session deleted in the meantime must not cost us the footage (foreign key).
    const sessionId = candidateSession && this.db.getSession(candidateSession) ? candidateSession : null;
    matchId ??= this.adoptUnknownRecording(ev, startMs, endMs, sessionId);

    const match = matchId ? this.db.getMatch(matchId) : null;
    const matchStartMs = match ? Date.parse(match.started_at) || null : null;
    const belongsToEndedMatch = Boolean(matchId && matchId !== this.activeMatchId);
    if (matchId && ev.filePath) this.bindRecordingOutputPath(ev.filePath, matchId);

    // OBS may already show the next game by the time the last file arrives: the match knows better. Universal
    // Capture records under the internal 'aaa_generic' profile and names the file by the session's real label
    // ("Desktop", the app name, or a custom label).
    const game: GameId = match && ev.game !== 'aaa_generic' ? match.game : ev.game;
    const displayGame = ev.game === 'aaa_generic' ? (match?.game as string | undefined) || 'Desktop' : game;
    const originalPath = ev.filePath;
    let filePath = ev.filePath;
    // The player's own OBS recording stays where the player put it.
    const mayMove = !isLibraryReadOnly() && ev.owned !== false;
    if (mayMove && filePath && fs.existsSync(filePath)) {
      filePath = organizeSavedClipFile(filePath, this.db.getSettings().clipsDir, {
        game: displayGame,
        mode: 'Match',
        timestamp: new Date(startMs),
      });
      if (matchId && filePath) this.bindRecordingOutputPath(filePath, matchId);
    }
    const organizePending = mayMove && samePath(filePath, originalPath) && fs.existsSync(originalPath);
    const baseName = path.basename(filePath, path.extname(filePath));
    const existsOnDisk = Boolean(filePath && fs.existsSync(filePath));
    const realSize = existsOnDisk ? fs.statSync(filePath).size : ev.sizeBytes;

    // Immediately insert segment (preserves synchronous unit test semantics)
    const clip = this.db.createClip({
      session_id: sessionId,
      match_id: matchId,
      match_offset_sec: matchStartMs ? Number(Math.max(0, (startMs - matchStartMs) / 1000).toFixed(2)) : 0,
      title: `${ev.game === 'aaa_generic' ? displayGame : game.toUpperCase()} Match — ${baseName}`,
      game,
      source_type: 'segment',
      file_path: filePath,
      duration_sec: durationSec,
      size_bytes: realSize,
      pinned: false,
      reviewed: false,
      created_at: ev.createdAt,
      started_at: startedIso,
    });
    this.lastPersistedMatchId = matchId;
    // Attach any pending live F10 / Laugh / Rage / Hype markers that fired during this segment
    this.db.attachPendingLiveMarkers(clip);
    if (organizePending) {
      // OBS often still holds the file for a moment after STOPPED, so the move into the game folder fails.
      // Retry in the background and repoint the clip once the rename succeeds.
      this.retryOrganizeClip(clip.id, originalPath, displayGame, startedIso);
    }
    // Short settle window so back-to-back RecordFileChanged + RecordStateChanged(STOPPED) segments both attach
    // to the same match before completion & stitching. Also re-opens a match its last file came too late for.
    if (belongsToEndedMatch && matchId) this.settleMatchSoon(matchId);
    this.quota.enforceQuotaIfAutoEnabled();
    this.sse.broadcast('segment.created', { clip: this.db.getClip(clip.id) ?? clip });

    // For real files on disk, probe exact duration/fps/tracks asynchronously and auto-prune accidental < 3.5s stubs.
    // Defer ffprobe subprocess spawning while a game is actively running so 5-min splits never spike CPU!
    if (existsOnDisk) {
      if (this.gameWatcher.isBackgroundBlocked()) {
        this.deferredProbeClipIds.add(clip.id);
      } else {
        void this.probePersistedSegment(clip.id, filePath, durationSec, realSize);
      }
    }
  }

  // ---- v9.0.0: picking up what a crash, a restart or a power cut left behind ----

  /** Runs once per start (again only while OBS might still be writing). Never throws. */
  private recoverInterruptedRecording(): Promise<void> {
    this.recoveryPromise ??= this.runExclusive(() => this.runInterruptedRecovery())
      .catch((err) => {
        this.logLifecycle('Recovery', 'Could not pick up the interrupted recording', {
          error: err instanceof Error ? err.message : String(err),
        });
        return true;
      })
      .then((done) => {
        if (done || this.disposed) return;
        this.recoveryPromise = null;
        const retry = setTimeout(() => void this.recoverInterruptedRecording(), 60_000);
        retry.unref?.();
      });
    return this.recoveryPromise;
  }

  /** @returns false when OBS may still be writing the interrupted recording and cannot be asked yet. */
  private async runInterruptedRecovery(): Promise<boolean> {
    if (this.disposed || this.captureShutdown || !this.db.isOpen() || isLibraryReadOnly()) return true;
    const journal = this.bootJournal;
    const health = await this.readRecordHealth();
    const currentPath = health?.active ? this.backend.getCurrentRecordingPath?.() ?? null : null;
    let resumed = false;

    if (journal?.matchId && Array.isArray(journal.files)) {
      const chain = this.collectJournalFiles(journal, currentPath);
      // Whose recording it is was written down with each file; OBS's 5-minute files follow the one before.
      const byPlayer = new Set<string>();
      let playersOwn = false;
      for (const file of chain) {
        const noted = journal.files.find((f) => samePath(f.path, file.path));
        if (noted) playersOwn = noted.owned === false;
        if (!playersOwn) continue;
        byPlayer.add(normalizePathKey(file.path));
        notePlayerRecording(this.db, file.path);
      }
      const running = currentPath ? chain.find((f) => samePath(f.path, currentPath)) : undefined;
      const newest = chain.at(-1);
      if (!health && newest && Date.now() - newest.finishedAtMs < 90_000) return false;
      resumed = Boolean(running && health?.active && !this.activeMatchId);
      const match = this.restoreJournalMatch(journal, resumed);
      if (resumed && running && match) {
        const owned = !byPlayer.has(normalizePathKey(running.path));
        this.backend.claimRecordingOwnership?.({ path: running.path, startedAtMs: running.startedAtMs, owned });
        if (!owned) this.foreignRecordingMatches.add(match.id);
        const keep = journal.source === 'session' || journal.source === 'manual' || journal.source === 'immediate';
        this.lastOpenedFile = { path: running.path, startedAt: new Date(running.startedAtMs).toISOString(), owned };
        this.setActiveMatch(match, keep ? journal.source : 'recovered');
        this.activeSessionId = match.session_id && this.db.getSession(match.session_id) ? match.session_id : null;
        if (!keep && journal.game !== 'valorant') this.matchDetector.adoptRecording('recovered after a restart');
        this.bindRecordingOutputPath(running.path, match.id);
        this.sse.broadcast('match.updated', { match });
        this.recordTriggerDecision({
          source: 'supervisor',
          game: match.game,
          event: 'recording_recovered',
          decision: 'triggered',
          reason: 'obs_kept_recording_during_restart',
          detail: { matchId: match.id, file: running.path },
        });
      }
      const missing = chain.filter((f) => !samePath(f.path, currentPath) && !this.db.getClipByFilePath(f.path) && f.sizeBytes > 0);
      for (const file of missing) {
        if (match) this.bindRecordingOutputPath(file.path, match.id);
        this.persistSegment({
          filePath: file.path,
          durationSec: Number(Math.max(1, (file.finishedAtMs - file.startedAtMs) / 1000).toFixed(1)),
          sizeBytes: file.sizeBytes,
          game: journal.game,
          createdAt: new Date(file.finishedAtMs).toISOString(),
          startedAt: new Date(file.startedAtMs).toISOString(),
          recovered: true,
          ...(byPlayer.has(normalizePathKey(file.path)) ? { owned: false } : {}),
        });
      }
      if (missing.length > 0) {
        this.logLifecycle('Recovery', `Added ${missing.length} recorded file(s) of an interrupted match`, {
          matchId: match?.id ?? null,
          files: missing.map((f) => path.basename(f.path)),
        });
      }
    }

    const closed = this.db.closeInterruptedCaptures({
      matchIds: [this.activeMatchId, this.finalizingMatchId, ...this.settleTimers.keys()],
      sessionId: this.activeSessionId,
    });
    for (const id of closed.matchIds) {
      const match = this.db.getMatch(id);
      if (!match) continue;
      this.sse.broadcast('match.updated', { match });
      try {
        this.analysisScheduler.enqueueMatchAnalysis(id, { kind: 'full_match_events' });
      } catch {
        // nothing to analyse
      }
    }
    if (closed.matchIds.length + closed.removedEmptyMatches + closed.sessionsClosed > 0) {
      this.logLifecycle('Recovery', 'Closed what the previous run left open', { ...closed });
    }
    this.bootJournal = null;
    const stored = this.db.getAppState<CaptureJournal>(CAPTURE_JOURNAL_KEY);
    if (journal && stored?.matchId === journal.matchId && !resumed && !this.settleTimers.has(journal.matchId)) {
      this.db.setAppState(CAPTURE_JOURNAL_KEY, null);
    }
    return true;
  }

  /**
   * The files of an interrupted recording: those written down, plus the 5-minute files OBS went on to write alone.
   * A file only counts as a continuation when it begins where the previous one ends, so recordings the user makes
   * in the same folder later are left alone.
   */
  private collectJournalFiles(journal: CaptureJournal, currentPath: string | null): RecordingFile[] {
    const known = journal.files.map((f) => f.path);
    const onDisk = new Map<string, RecordingFile>();
    for (const dir of new Set(known.map((f) => path.dirname(path.resolve(f))))) {
      for (const file of listRecordingFiles(dir, journal.startedMs - 60_000)) onDisk.set(normalizePathKey(file.path), file);
    }
    const chain: RecordingFile[] = [];
    let chainEndMs: number | null = null;
    for (const file of [...onDisk.values()].sort((x, y) => x.startedAtMs - y.startedAtMs)) {
      const listed = known.some((k) => samePath(k, file.path));
      const continues = chainEndMs !== null && Math.abs(file.startedAtMs - chainEndMs) <= 15_000;
      if (!listed && !continues) continue;
      chain.push(file);
      chainEndMs = samePath(file.path, currentPath) ? Date.now() : file.finishedAtMs;
    }
    return chain;
  }

  private restoreJournalMatch(journal: CaptureJournal, recording: boolean): MatchRecord | null {
    const status = recording ? 'recording' : 'finalizing';
    const existing = this.db.getMatch(journal.matchId);
    if (existing) {
      if (recording) return this.db.updateMatch(existing.id, { status, ended_at: null }) ?? existing;
      return existing;
    }
    const hasFiles = journal.files.some((f) => fs.existsSync(f.path) && !this.db.getClipByFilePath(f.path));
    if (!hasFiles) return null;
    return this.db.createMatch({
      id: journal.matchId,
      session_id: journal.sessionId && this.db.getSession(journal.sessionId) ? journal.sessionId : null,
      game: journal.game,
      started_at: new Date(journal.startedMs).toISOString(),
      status,
      label_source: 'inferred',
    });
  }

  // ---- v9.0.0: recordings the user controls by hand (F9, capture mode, quitting) ----

  /** Library entry for a recording the user just started, so F8 / F10 / markers have a match from second one. */
  public async beginManualMatch(game: GameId): Promise<MatchRecord | null> {
    if (this.activeMatchId || this.isManualCaptureOwned()) return null;
    return this.openRecordedMatch({ source: 'manual', game, mode: this.db.getSettings().mode });
  }

  /** The recording behind the active match was stopped on purpose: finish the match. */
  public endActiveMatch(): string | null {
    const matchId = this.activeMatchId;
    this.clearPendingStart('stopped by the user');
    if (!matchId) return null;
    this.stopWebcamSidecar();
    this.beginMatchFinalizing(matchId, this.activeMatchStartedMs, this.activeSessionId);
    this.releaseActiveMatch();
    return matchId;
  }

  /** The recorded match while its rounds still run; null for hand-started recordings and on the end screen. */
  private describeInterruptedMatch(): QuitMatch | null {
    const match = this.activeMatchId ? this.db.getMatch(this.activeMatchId) : null;
    const source = this.getActiveMatchSource();
    if (!match || source === 'manual' || source === 'orphan' || source === 'session') return null;
    if (match.game !== 'valorant' && this.matchDetector.getStatus().state === 'match_ending') return null;
    return { matchId: match.id, game: match.game, mapName: match.map_name ?? null, endedAtMs: Date.now() };
  }

  private rememberMatchOpenAtQuit(): void {
    const quit = isLibraryReadOnly() ? null : this.describeInterruptedMatch();
    if (quit) this.db.setAppState(QUIT_MATCH_KEY, quit);
  }

  /** The scheduler joins and scans whole matches; scanning one of their parts now would only make it skip the rest. */
  private isMatchAnalysisPending(clip: ClipRecord): boolean {
    if (!clip.match_id || clip.source_type !== 'segment') return false;
    const status = this.db.getMatch(clip.match_id)?.status;
    return status === 'recording' || status === 'finalizing' || this.analysisScheduler.hasPendingJobForMatch(clip.match_id);
  }

  /** Keeps a running recording across a capture-mode switch and lets the new mode decide when it ends. */
  public handOverActiveMatch(nextMode: CaptureMode): void {
    if (!this.activeMatchId) return;
    const source = this.getActiveMatchSource();
    if (source === 'manual' || source === 'orphan') return;
    const next: ActiveMatchSource | null =
      nextMode === 'session_continuous' ? 'session' : nextMode === 'full_match' && source === 'session' ? 'recovered' : null;
    if (!next) return;
    this.activeSource = { matchId: this.activeMatchId, source: next };
    this.writeCaptureJournal();
    if (next === 'recovered' && this.db.getMatch(this.activeMatchId)?.game !== 'valorant') {
      this.matchDetector.adoptRecording('capture mode changed');
    }
  }

  /** Quitting asks OBS to stop for this long; the desktop app waits a little longer. */
  private readonly shutdownStopMs: number = 11_000;
  private shutdownStop: Promise<boolean> | null = null;
  /** The player chose to close ZeroFrame and let OBS go on recording. */
  private recordingLeft = false;

  /**
   * Quit, first half: stops the recording ZeroFrame started and asks OBS whether it really ended (at most about 11 s).
   * False: it still runs, or nobody can tell. Then nothing was changed and the match stays watched.
   */
  public prepareShutdown(opts: { leaveRecording?: boolean } = {}): Promise<boolean> {
    if (this.disposed) return Promise.resolve(true);
    if (opts.leaveRecording || this.recordingLeft) {
      // The match and its journal stay as they are: the next start takes the recording over again.
      this.recordingLeft = true;
      this.captureShutdown = true;
      return Promise.resolve(true);
    }
    this.shutdownStop ??= this.stopForShutdown().then((stopped) => {
      if (stopped || this.recordingLeft) return true;
      this.shutdownStop = null;
      this.captureShutdown = false;
      this.logLifecycle('Shutdown', 'OBS did not confirm that the recording stopped; staying open', { matchId: this.activeMatchId });
      if (this.bootJournal) {
        // Picking up the last run was skipped because ZeroFrame seemed to close.
        this.recoveryPromise = null;
        void this.recoverInterruptedRecording();
      }
      if (!this.activeMatchId && this.gameWatcher.isGameActive()) void this.reconcileAutoArmCapture('mode_changed');
      void this.supervisor?.check();
      return false;
    });
    return this.shutdownStop;
  }

  private async stopForShutdown(): Promise<boolean> {
    const deadline = Date.now() + this.shutdownStopMs;
    /** OBS may be frozen: no single question may use up the time. */
    const within = async <T>(work: Promise<T> | undefined, ms: number): Promise<T | undefined> => {
      let timer: NodeJS.Timeout | null = null;
      try {
        return await Promise.race([
          work?.catch(() => undefined),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), Math.max(0, Math.min(ms, deadline - Date.now())));
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    // Closed again right after a restart: the recording that still runs must be recognised as ours first.
    if (this.supervisor && this.bootJournal) await within(this.recoverInterruptedRecording(), 3000);
    this.captureShutdown = true;

    const stopAndAsk = async (): Promise<boolean> => {
      const b = this.backend as unknown as { stopZeroFrameStartedOutputs?: () => Promise<void> };
      const stopOutputs = () => (b.stopZeroFrameStartedOutputs ? b.stopZeroFrameStartedOutputs() : this.returnToStandby());
      const source = this.getActiveMatchSource();
      const matchIsOurs = source !== null && source !== 'orphan' && !this.foreignRecordingMatches.has(this.activeMatchId!);
      const before = await within(this.readRecordHealth(), 3000);
      let ours = before ? before.active && before.owned : matchIsOurs;
      // Which file that is: the player may start an own recording the moment ours ends.
      const openFile = (): string | null => this.backend.getCurrentRecordingPath?.() ?? null;
      let oursFile = ours ? openFile() : null;
      // Only the connection may be gone while OBS goes on recording.
      const reconnect = async (): Promise<void> => {
        await within(this.backend.connect(), 3000);
        const found = await within(this.readRecordHealth(), 3000);
        if (!found) return;
        // OBS may have been opened again, and record something of the player's own by now.
        const file = this.backend.getCurrentRecordingPath?.();
        const boundTo = file ? this.outputPathToMatchId.get(path.resolve(file).toLowerCase()) : undefined;
        ours =
          found.active &&
          (found.owned ||
            (matchIsOurs && boundTo !== undefined && boundTo === this.activeMatchId && !isPlayerRecording(this.db, file)));
        oursFile = ours ? (file ?? null) : null;
      };
      const isObsClosed = async (): Promise<boolean> => {
        if (!this.obsLauncher) return true;
        const problem = await within(this.obsLauncher.diagnose(), 3000);
        return problem === 'not_running' || problem === 'not_installed';
      };
      if (!before && ours && (await within(this.backend.getStatus(), 3000))?.connected === false) await reconnect();
      this.lastPersistedMatchId = null;
      for (;;) {
        await within(stopOutputs(), deadline - Date.now() - 1500);
        const now = await within(this.readRecordHealth(), 3000);
        if (now) {
          if (!now.active || !(ours || now.owned)) return true;
          if (now.owned) oursFile = openFile() ?? oursFile;
          else if (oursFile && !samePath(openFile(), oursFile)) return true; // ours has ended, this is a new one
        } else if ((await within(this.backend.getStatus(), 3000))?.connected === false) {
          if (!ours || (await isObsClosed())) return true; // the recording is gone with it
          await reconnect();
        } else if (!ours && ((await within(this.backend.stopOwnedRecording?.(), 3000)) ?? false)) {
          return true;
        }
        if (this.recordingLeft || Date.now() + 500 >= deadline) return false;
        if (now) this.backend.claimRecordingOwnership?.(oursFile ? { path: oursFile } : undefined);
        await new Promise((r) => setTimeout(r, 500));
      }
    };
    let running: Promise<boolean> | null = null;
    const start = () => (running ??= stopAndAsk());
    // The queue may be stuck behind something: OBS must not be left recording because of that.
    let jump: NodeJS.Timeout | null = null;
    try {
      return await Promise.race([
        this.runExclusive(start),
        new Promise<boolean>((resolve, reject) => {
          jump = setTimeout(() => void start().then(resolve, reject), 4000);
        }),
      ]);
    } catch {
      return false;
    } finally {
      if (jump) clearTimeout(jump);
    }
  }

  /**
   * Quit: stop what ZeroFrame records, wait until the last file is in the library, finish the match. Whatever does
   * not make it in time stays in the journal and is picked up on the next start.
   * @returns false when OBS did not stop the recording: ZeroFrame must stay open.
   */
  public async shutdownRecording(): Promise<boolean> {
    if (!(await this.prepareShutdown())) return false;
    if (this.disposed || this.recordingLeft) return true;
    this.clearPendingStart('ZeroFrame is closing');
    this.rememberMatchOpenAtQuit();
    const matchId = this.endActiveMatch() ?? this.finalizingMatchId;
    if (matchId) {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && (this.isMatchFileOpen(matchId) || this.lastPersistedMatchId !== matchId)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (this.lastPersistedMatchId === matchId) this.completeFinalizingMatch(matchId);
    }
    await Promise.race([
      Promise.resolve(this.backend.restoreUserSetup?.())
        .catch(() => {})
        // A start that hung behind a slow scene switch may have got through after the stop.
        .then(() => this.backend.stopOwnedRecording?.())
        .catch(() => {}),
      new Promise((r) => setTimeout(r, 2000)),
    ]);
    return true;
  }

  private async probePersistedSegment(
    clipId: string,
    filePath: string,
    fallbackDurationSec: number,
    realSize: number,
  ): Promise<void> {
    try {
      const probe = await this.mediaProbe.probeFile(filePath, {
        durationSec: fallbackDurationSec,
        sizeBytes: realSize,
      });
      if (this.disposed || !this.db.isOpen()) return;
      if (probe.probed && probe.durationSec > 0 && probe.durationSec < 3.5) {
        this.db.deleteClip(clipId);
        this.sse.broadcast('clip.deleted', { id: clipId, reason: 'short_stub' });
        return;
      }
      if (probe.probed) {
        const updated = this.db.updateClip(clipId, {
          duration_sec: probe.durationSec,
          width: probe.width,
          height: probe.height,
          fps: probe.fps,
          codec: probe.codec,
          audio_tracks: probe.audioTracks,
          tracks_probed: true,
          size_bytes: probe.sizeBytes || realSize,
        });
        if (updated) {
          if (updated.match_id) {
            this.db.recomputeMatchOffsets(updated.match_id);
            this.db.refreshMatchAggregates(updated.match_id);
          }
          this.db.attachPendingLiveMarkers(updated);
          this.sse.broadcast('clip.updated', { clip: this.db.getClip(updated.id) ?? updated });
          this.logLifecycle('MediaProbe', `Probed ${path.basename(filePath)}`, {
            clipId: updated.id,
            durationSec: probe.durationSec,
            fps: probe.fps,
            tracks: probe.audioTracks.length,
          });
        }
      }
    } catch {
      // Non-fatal probe failure
    }
  }

  /** It reads all folders of the library, so a game that is open at the start comes first. */
  private relinkLibraryWhenIdle(): void {
    if (this.disposed || !this.db.isOpen() || isLibraryReadOnly()) return;
    if (this.gameWatcher.isBackgroundBlocked()) {
      setTimeout(() => this.relinkLibraryWhenIdle(), 15_000).unref();
      return;
    }
    void this.runStartupLibraryRelink();
  }

  private async runStartupLibraryRelink(): Promise<void> {
    if (this.disposed || !this.db.isOpen() || isLibraryReadOnly()) return;
    try {
      const clipsDir = this.db.getSettings().clipsDir;
      const relink = await relinkMissingLibraryFiles(this.db, clipsDir);
      if (this.disposed || !this.db.isOpen()) return;
      const swept = await sweepStaleTempFiles(clipsDir);
      this.logLifecycle('StartupRelink', 'Completed startup library relink & temp sweep', {
        relink,
        swept,
      });
    } catch (err) {
      this.logLifecycle('StartupRelink', 'Startup library relink failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Home and Matches are made ready from now on. Only the real program calls this. */
  startHomeReady(): void {
    const again = new Set(['analysis.completed', 'analysis.failed', 'match.updated', 'clip.updated', 'clip.deleted', 'quota.purged', 'status.changed', 'match.state']);
    this.stopHomeReady = this.sse.subscribeInternal((event) => { if (again.has(event)) this.homeReady.kick(); });
    this.homeReady.kick(6000);
  }
  private stopHomeReady: (() => void) | null = null;

  /** Pictures and measurements that waited for a game to close. */
  private resumeIdleWork(): void {
    void this.flushDeferredSegmentProbes();
    void this.thumbnailer.flushDeferredQueue();
  }

  private async flushDeferredSegmentProbes(): Promise<void> {
    const idSet = new Set<string>(this.deferredProbeClipIds);
    this.deferredProbeClipIds.clear();
    if (!this.disposed && this.db.isOpen()) {
      try {
        const rows = this.db
          .getRawDatabase()
          .prepare('SELECT id FROM clips WHERE tracks_probed = 0 LIMIT 25')
          .all() as Array<{ id?: string }>;
        for (const row of rows) {
          if (row?.id) idSet.add(String(row.id));
        }
      } catch {
        // Non-fatal if query fails
      }
    }
    if (idSet.size === 0) return;
    for (const clipId of idSet) {
      if (this.disposed || !this.db.isOpen() || this.gameWatcher.isBackgroundBlocked()) {
        this.deferredProbeClipIds.add(clipId);
        continue;
      }
      const clip = this.db.getClip(clipId);
      if (!clip || !clip.file_path || !fs.existsSync(clip.file_path)) continue;
      const diskSize = fs.statSync(clip.file_path).size;
      await this.probePersistedSegment(clip.id, clip.file_path, clip.duration_sec, diskSize);
    }
  }

  private logLifecycle(category: string, message: string, meta?: Record<string, unknown>): void {
    const suffix = meta ? ` ${JSON.stringify(meta)}` : '';
    console.log(`[ZeroFrame][${category}] ${message}${suffix}`);
  }

  private rememberHandledReplayPath(filePath: string): void {
    if (!filePath) return;
    this.handledReplayPaths.add(filePath);
    if (this.handledReplayPaths.size > 500) {
      const oldest = this.handledReplayPaths.values().next().value;
      if (oldest !== undefined) {
        this.handledReplayPaths.delete(oldest);
      }
    }
  }

  async waitForPendingAutoScan(): Promise<void> {
    if (this.pendingAutoScanPromise) {
      await this.pendingAutoScanPromise;
    }
  }

  /** Clips root (also the root the webcam sidecar API is allowed to stream from). */
  getClipsDir(): string {
    return this.db.getSettings().clipsDir;
  }

  private webcamAlertedFor: string | null = null;

  /** v8.8.0: fire-and-forget independent webcam recording; NEVER delays or fails the main recording. */
  private maybeStartWebcamSidecar(matchId: string): void {
    try {
      const cfg = this.webcamOverlay?.get();
      if (cfg?.captureMode !== 'sidecar' || !cfg.deviceName) return;
      void this.webcamSidecar
        .startForMatch({ matchId, deviceName: cfg.deviceName })
        .then((res) => {
          if (res.started) this.webcamAlertedFor = null;
          if (res.started || res.cancelled || !res.error || this.disposed) return;
          const why = explainWebcamError(res.error);
          if (this.webcamAlertedFor === why) return; // said once, the webcam card keeps showing it
          this.webcamAlertedFor = why;
          this.queueAlerts.notifyCaptureFeedback({
            kind: 'capture_warning',
            chimeStyle: 'warning',
            title: 'ZeroFrame — Webcam Not Recording',
            body: `${why} The match itself is not affected.`,
          });
        })
        .catch(() => {});
    } catch {
      /* sidecar is best-effort */
    }
  }

  private stopWebcamSidecar(): void {
    try {
      void this.webcamSidecar?.stopActive().catch(() => {});
    } catch {
      /* best-effort */
    }
  }

  dispose(): void {
    this.disposed = true;
    this.supervisor?.dispose();
    if (this.finalizingTimer) {
      clearTimeout(this.finalizingTimer);
      this.finalizingTimer = null;
    }
    for (const timer of this.settleTimers.values()) clearTimeout(timer);
    this.settleTimers.clear();
    this.unsubscribeBackend();
    this.valorantLogWatcher.stop();
    this.valorantLogWatcher.removeAllListeners();
    this.archive.dispose();
    this.stopHomeReady?.();
    this.homeReady.dispose();
    this.analysisScheduler.dispose();
    this.fpsGuard.dispose();
    this.stopWebcamSidecar();
    this.matchDetector.dispose();
    this.gameWatcher.dispose();
    this.presentMon.dispose();
    this.hype.dispose();
    void this.streamExtension.dispose();
    void this.squad.dispose();
    this.sse.closeAll();
  }
}
