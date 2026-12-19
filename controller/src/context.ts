import fs from 'node:fs';
import path from 'node:path';
import type { CaptureBackend } from './capture/backend.js';
import { isManualCaptureOwner, type CaptureOwner } from './capture/universalCapture.js';
import type { ZeroFrameDB } from './db.js';
import { AnalysisSchedulerService } from './services/analysisScheduler.js';
import { AudioEmotionScannerService } from './services/audioEmotionScanner.js';
import { ExportService } from './services/exporter.js';
import { FpsGuardService } from './services/fpsGuard.js';
import { GameWatcherService, type GameWatcherOptions } from './services/gameWatcher.js';
import { HypeCoordinator } from './services/hype.js';
import { MatchDetectorService } from './services/matchDetector.js';
import { MediaProbeService } from './services/mediaProbe.js';
import { MontageService } from './services/montage.js';
import {
  PresentMonSidecarService,
  type PresentMonSidecarOptions,
} from './services/presentMonSidecar.js';
import { QueueAlertService, type AlertFetchFn } from './services/queueAlerts.js';
import { StorageQuotaService } from './services/quota.js';
import { ScannerBridgeService } from './services/scannerBridge.js';
import { SseHub } from './services/sse.js';
import { StreamExtensionManager } from './services/streamExtensionManager.js';
import { StreamKitBridgeService } from './services/streamKitBridge.js';
import { ThumbnailerService, type ThumbnailerOptions } from './services/thumbnailer.js';
import {
  ValorantLogWatcher,
  type ValorantLogEvent,
  type ValorantLogWatcherOptions,
} from './services/valorantLogWatcher.js';
import type { CaptureMode, ClipRecord, GameId, SessionRecord } from './types.js';
import { SquadService, defaultSquadStateDir, type SquadServiceOptions } from './squad/squadService.js';
import { getOutputRoot, isLibraryReadOnly } from './paths.js';
import { organizeSavedClipFile } from './services/clipOrganizer.js';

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
}

export class ControllerContext {
  public readonly db: ZeroFrameDB;
  public readonly backend: CaptureBackend;
  public readonly sse: SseHub;
  public readonly quota: StorageQuotaService;
  public readonly hype: HypeCoordinator;
  public readonly exporter: ExportService;
  public readonly montage: MontageService;
  public readonly mediaProbe: MediaProbeService;
  public readonly gameWatcher: GameWatcherService;
  private obsDisconnectWarned = false;
  public readonly thumbnailer: ThumbnailerService;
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
  public readonly benchDir?: string;
  public readonly studioDistDir?: string;
  public requestShutdown?: () => Promise<void>;

  public activeSessionId: string | null = null;
  public activeMatchId: string | null = null;
  public activeMatchStartedMs: number | null = null;
  private lastLiveVocalEventMs = 0;
  private finalizingMatchId: string | null = null;
  private finalizingMatchStartedMs: number | null = null;
  private finalizingSessionId: string | null = null;
  private finalizingTimer: NodeJS.Timeout | null = null;
  public lastAutoScannedClipIds: string[] = [];
  private disposed = false;
  private pendingAutoScanPromise: Promise<void> | null = null;
  private readonly deferredProbeClipIds = new Set<string>();
  private readonly handledReplayPaths = new Set<string>();
  private readonly unsubscribeBackend: () => void;
  /** Serializes async VALORANT log handling so start/end never interleave. */
  private valorantLogChain: Promise<void> = Promise.resolve();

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
    this.benchDir = opts.benchDir;
    this.studioDistDir = opts.studioDistDir;
    // Cluster any legacy orphan clips once at boot so GET /api/matches stays strictly read-only (v7.3.0)
    try {
      this.db.backfillOrphanMatches();
    } catch {
      // non-fatal
    }

    const initialSettings = this.db.getSettings();

    this.sse = new SseHub();
    this.mediaProbe = opts.mediaProbe ?? new MediaProbeService();
    this.streamKit = new StreamKitBridgeService(this.db, this.sse);
    this.streamExtension = new StreamExtensionManager(this);
    this.queueAlerts = new QueueAlertService({
      db: this.db,
      sse: this.sse,
      fetchFn: opts.alertFetchFn,
    });
    this.quota = new StorageQuotaService(this.db, this.sse);
    this.exporter = new ExportService(this.db, this.sse);
    this.montage = new MontageService(this.db, this.sse, this.exporter);
    this.squad = new SquadService({
      stateDir: () => defaultSquadStateDir(this.db.dbPath),
      corePort: Number(process.env.ZEROFRAME_PORT || 4410),
      sse: this.sse,
      isGameActive: () => this.gameWatcher?.isGameActive() ?? false,
      resolveClip: (clipId) => {
        const clip = this.db.getClip(clipId, false);
        return clip ? { filePath: clip.file_path, title: clip.title } : null;
      },
      exportsDir: () => path.join(getOutputRoot(this.db.getSettings().clipsDir), 'exports'),
      log: (m) => console.warn(m),
      ...opts.squadOptions,
    });

    // v8.1.0: Zero-FPS VALORANT match boundaries from ShooterGame.log (read-only tail; no OCR, no GPU)
    this.valorantLogWatcher = new ValorantLogWatcher(opts.valorantLogWatcherOptions);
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
      onIdleStateChanged: (idleSafe) => {
        this.analysisScheduler?.onGameActiveChanged(!idleSafe);
        this.exporter?.onGameActiveChanged(!idleSafe);
        this.squad?.notifyIdleChange(idleSafe);
      },
      onGameStarted: async ({ game, forcedCaptureMethod }) => {
        const settings = this.db.getSettings();
        this.logLifecycle('GameWatcher', `Game launched: ${game}`, {
          mode: settings.mode,
          forcedCaptureMethod: forcedCaptureMethod ?? null,
        });
        // While manual Universal Capture owns OBS this is recorded as pending only (no scene/recording changes).
        await this.backend.switchGameProfile(game, forcedCaptureMethod);
        if (this.isManualCaptureOwned()) {
          this.logLifecycle('GameWatcher', `Game ${game} detected during manual Universal Capture — auto capture deferred`, {
            owner: this.getCaptureOwner(),
          });
          return;
        }
        const obsStatus = await this.backend.getStatus();
        if (!obsStatus.connected && obsStatus.backendType === 'obs') {
          this.queueAlerts.notifyCaptureFeedback({
            kind: 'capture_warning',
            chimeStyle: 'warning',
            game,
            title: 'ZeroFrame — OBS Not Connected',
            body: `Launched ${game} while OBS WebSocket is offline — recording will NOT start until OBS is open.`,
          });
        }
        if (settings.mode === 'session_continuous') {
          // Core Gate v7.5.0: Continuous Session mode — record cleanly from game launch to exit (zero brittle live OCR boundary stops),
          // then locate match spans + map + W/L offline via idx-3!
          const recStatus = await this.backend.setMode('session_continuous');
          const session = await this.ensureActiveSession({ game, mode: 'session_continuous' });
          const nowIso = new Date().toISOString();
          const match = this.db.createMatch({
            session_id: session.id,
            game,
            started_at: nowIso,
            status: 'recording',
            label_source: 'inferred',
          });
          this.activeMatchId = match.id;
          this.activeMatchStartedMs = Date.parse(nowIso);
          this.sse.broadcast('match.created', { match });
          this.logLifecycle('SessionContinuous', `Started continuous recording for ${game}`, {
            sessionId: session.id,
            matchId: match.id,
          });
          if (recStatus.recordingActive) {
            this.queueAlerts.notifyCaptureFeedback({
              kind: 'recording_started',
              chimeStyle: 'rec_start',
              game,
              title: `ZeroFrame — Recording Active (${game})`,
              body: 'Continuous session recording started. Press F8 for instant clip or F10 to bookmark.',
            });
          }
        } else if (game === 'valorant' && settings.mode === 'full_match') {
          // v8.1.0: Wait in 0%-GPU standby; ShooterGame.log `match_started` / `map_loaded` starts the recording
          // (menus, queues & agent select are never recorded, and no live OCR is needed).
          const standby = this.backend as unknown as { enterIdleStandby?: () => Promise<void> };
          if (typeof standby.enterIdleStandby === 'function') {
            await standby.enterIdleStandby();
          }
          await this.ensureActiveSession({ game, mode: settings.mode });
          this.valorantLogWatcher.start();
          this.logLifecycle('ValorantLog', 'Watching ShooterGame.log for match start', {
            logPath: this.valorantLogWatcher.logPath,
          });
        } else if (
          (game === 'overwatch2' || game === 'valorant' || game === 'the_finals') &&
          settings.mode === 'full_match' &&
          this.matchDetector.getStatus().enabled &&
          this.matchDetector.getStatus().running &&
          this.matchDetector.getStatus().liveOcrEnabled
        ) {
          // Wait in 0%-GPU standby until MatchDetector sees an actual OW2 / Valorant / THE FINALS match start (skip menus/queues)
          const standby = this.backend as unknown as { enterIdleStandby?: () => Promise<void> };
          if (typeof standby.enterIdleStandby === 'function') {
            await standby.enterIdleStandby();
          }
          await this.ensureActiveSession({ game, mode: settings.mode });
        } else {
          await this.backend.setMode(settings.mode);
          await this.ensureActiveSession({ game, mode: settings.mode });
        }
      },
      onGameExited: async ({ game, autoScanOnExit }) => {
        this.logLifecycle('GameWatcher', `Game exited: ${game}`, {
          autoScanOnExit,
          activeMatchId: this.activeMatchId,
        });
        this.valorantLogWatcher.stop();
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
          this.beginMatchFinalizing(endedMatchId, this.activeMatchStartedMs, endedSessionId);
          this.activeMatchId = null;
          this.activeMatchStartedMs = null;
          this.queueAlerts.notifyCaptureFeedback({
            kind: 'recording_stopped',
            chimeStyle: 'rec_stop',
            game,
            title: 'ZeroFrame — Recording Saved',
            body: 'Session ended cleanly; kills, deaths & map will index once idle.',
          });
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

        // Resume any deferred idle filmstrip/proxy & ffprobe jobs in background
        void this.flushDeferredSegmentProbes();
        void this.thumbnailer.flushDeferredQueue();

        if (!autoScanOnExit || (game !== 'overwatch2' && game !== 'valorant' && game !== 'the_finals')) {
          return false;
        }

        const candidateClips = endedSessionId
          ? this.db
              .listClips({ sessionId: endedSessionId, limit: 25 })
              .filter((c) => !c.reviewed && c.game === game)
          : this.db
              .listClips({ game, limit: 5 })
              .filter((c) => !c.reviewed);

        if (candidateClips.length === 0) {
          return false;
        }

        this.lastAutoScannedClipIds = candidateClips.map((c) => c.id);
        this.pendingAutoScanPromise = (async () => {
          try {
            const allowAutoAudio = Boolean(this.db.getSettings().autoAudioHighlightsEnabled);
            for (const clip of candidateClips) {
              if (this.disposed || !this.db.isOpen() || this.gameWatcher.isGameActive()) break;
              if (clip.game === 'overwatch2' || clip.game === 'valorant' || clip.game === 'the_finals') {
                await this.scanner.scanClip(clip);
              }
              if (this.disposed || !this.db.isOpen() || this.gameWatcher.isGameActive()) break;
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
      },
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
      isGameActive: () => this.gameWatcher.isGameActive(),
      execRunner: opts.thumbnailerOptions?.execRunner,
      detectFfmpegFn: opts.thumbnailerOptions?.detectFfmpegFn,
    });

    this.presentMon = new PresentMonSidecarService({
      sse: this.sse,
      binaryFinder: opts.presentMonOptions?.binaryFinder,
      probeExecutor: opts.presentMonOptions?.probeExecutor,
    });

    this.scanner = new ScannerBridgeService(
      this.db,
      this.sse,
      opts.scannerScriptPath,
      this.streamKit,
      // MENU_QUEUE gate: the scheduler may run finalized-match analysis while the game process is open.
      () => this.gameWatcher.isGameActive() && !this.analysisScheduler?.isMenuQueueOpen(),
    );

    this.audioScanner = new AudioEmotionScannerService(
      this.db,
      this.sse,
      () => this.gameWatcher.isGameActive(),
    );

    const zeroframeRoot = opts.benchDir ? path.resolve(opts.benchDir, '..') : process.cwd();
    const ocrWorkerScriptPath =
      opts.ocrWorkerScriptPath ?? path.join(zeroframeRoot, 'scripts', 'ow2-ocr-worker.ps1');

    this.analysisScheduler = new AnalysisSchedulerService({
      db: this.db,
      sse: this.sse,
      scanner: this.scanner,
      audioScanner: this.audioScanner,
      ocrWorkerScriptPath,
      isGameActive: () => this.gameWatcher.isGameActive(),
      isRecordingActive: () => this.matchDetector?.getStatus().recordingTriggered ?? false,
      isFinalizing: () => Boolean(this.finalizingMatchId),
    });

    this.matchDetector = new MatchDetectorService({
      sse: this.sse,
      workerScriptPath: ocrWorkerScriptPath,
      suspendInMatch: Boolean(initialSettings.maxFpsSuspendOcrInMatch),
      skipPhases: {
        menus: initialSettings.skipMenus ?? true,
        queue: initialSettings.skipQueue ?? true,
        practice: initialSettings.skipPractice ?? true,
      },
      getActiveGame: () => this.gameWatcher.getStatus().activeGame,
      // Synchronous: closes the queue-time analysis gate the instant a match is detected.
      onClassification: (classification) => {
        this.analysisScheduler.onMatchClassification(classification);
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
          // Always capture 800x450 (~4ms) so stylized HUDs (THE FINALS / Valorant) remain readable during matches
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
      onMatchStarted: async (reason, meta) => {
        const settings = this.db.getSettings();
        if (settings.mode !== 'full_match') {
          return;
        }
        if (this.isManualCaptureOwned()) {
          return; // telemetry only: manual Universal Capture owns recording
        }
        const activeGame: GameId = this.gameWatcher.getStatus().activeGame ?? 'aaa_generic';
        if (activeGame === 'valorant' && this.activeMatchId && this.valorantLogWatcher.isRunning()) {
          // ShooterGame.log already started this VALORANT match; don't open a duplicate
          return;
        }
        this.logLifecycle('MatchDetector', `Match started (${activeGame})`, {
          reason,
          map: meta?.mapName ?? null,
          mode: meta?.gameMode ?? null,
        });
        const recSt = await this.backend.setMode('full_match');
        const session = await this.ensureActiveSession({ game: activeGame, mode: 'full_match' });
        const nowIso = new Date().toISOString();
        const match = this.db.createMatch({
          session_id: session.id,
          game: activeGame,
          map_name: meta?.mapName ?? null,
          game_mode: meta?.gameMode ?? null,
          queue_type: meta?.queueType ?? null,
          started_at: nowIso,
          status: 'recording',
          label_source: meta?.mapName ? 'ocr' : 'inferred',
        });
        this.activeMatchId = match.id;
        this.activeMatchStartedMs = Date.parse(nowIso);
        this.sse.broadcast('match.created', { match });
        if (recSt.recordingActive) {
          const mapSuffix = meta?.mapName ? ` · ${meta.mapName}` : '';
          this.queueAlerts.notifyCaptureFeedback({
            kind: 'recording_started',
            chimeStyle: 'rec_start',
            game: activeGame,
            title: `ZeroFrame — Match Recording Started${mapSuffix}`,
            body: 'Live match recording active. Press F8 to clip or F10 to bookmark.',
          });
        } else {
          this.queueAlerts.notifyCaptureFeedback({
            kind: 'capture_warning',
            chimeStyle: 'warning',
            game: activeGame,
            title: 'ZeroFrame — Match Started But Not Recording',
            body: 'OBS did not start recording — check OBS WebSocket connection.',
          });
        }
      },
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
        }
      },
      onMatchEnded: async (_reason, meta) => {
        if (this.isManualCaptureOwned()) {
          return; // telemetry only: never finalize/stop the Universal Capture recording
        }
        // P0-1: Capture finalizing match BEFORE stopping OBS so the delayed final segment_created attaches to this labeled match!
        const finishedId = this.activeMatchId;
        const finishedStartedMs = this.activeMatchStartedMs;
        const finishedSessionId = this.activeSessionId;
        if (finishedId) {
          this.db.updateMatch(finishedId, {
            map_name: meta?.mapName,
            game_mode: meta?.gameMode,
            queue_type: meta?.queueType,
            result: meta?.result,
            ended_at: new Date().toISOString(),
            status: 'finalizing',
          });
          this.beginMatchFinalizing(finishedId, finishedStartedMs, finishedSessionId);
          const matchSummary = this.db.getMatchSummary(finishedId);
          const durSec =
            finishedStartedMs && Number.isFinite(finishedStartedMs)
              ? Math.max(0, (Date.now() - finishedStartedMs) / 1000)
              : null;
          this.queueAlerts.notifyMatchSummary({
            game: (matchSummary?.game as GameId) ?? this.gameWatcher.getStatus().activeGame ?? 'overwatch2',
            mapName: meta?.mapName ?? matchSummary?.map_name ?? null,
            gameMode: meta?.gameMode ?? matchSummary?.game_mode ?? null,
            result: meta?.result ?? matchSummary?.result ?? null,
            clipCount: matchSummary?.clips.length ?? 0,
            durationSec: durSec,
          });
          this.activeMatchId = null;
          this.activeMatchStartedMs = null;
          this.queueAlerts.notifyCaptureFeedback({
            kind: 'recording_stopped',
            chimeStyle: 'rec_stop',
            game: (matchSummary?.game as GameId) ?? this.gameWatcher.getStatus().activeGame ?? null,
            title: 'ZeroFrame — Match Recording Saved',
            body: 'Match ended cleanly; highlights & map will index once idle.',
          });
        }
        if (this.db.getSettings().mode !== 'full_match') {
          return;
        }
        // Drop OBS straight to true 0%-GPU idle standby (NEVER re-arm Replay Buffer in full_match mode!)
        const standby = this.backend as unknown as { enterIdleStandby?: () => Promise<void> };
        if (typeof standby.enterIdleStandby === 'function') {
          await standby.enterIdleStandby();
        } else {
          const st = await this.backend.getStatus();
          if (st.recordingActive) {
            await this.backend.stopFullMatch();
          }
        }
      },
    });
    if (opts.enableMatchDetector) {
      this.matchDetector.start();
    } else {
      this.matchDetector.setEnabled(false);
    }

    // FpsGuard runs strictly on-demand (Sample Now) — NEVER spawns nvidia-smi/PowerShell during gameplay!
    this.fpsGuard = new FpsGuardService({
      sse: this.sse,
      isGameActive: () => this.gameWatcher.isGameActive(),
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

    this.unsubscribeBackend = this.backend.onEvent((event) => {
      switch (event.type) {
        case 'connected':
        case 'mode_changed':
        case 'stream_changed':
          if (event.type === 'connected') this.obsDisconnectWarned = false;
          this.sse.broadcast('status.changed', event.status);
          break;
        case 'disconnected':
          this.sse.broadcast('status.changed', { connected: false, reason: event.reason });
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
          this.persistSegment(event);
          break;
        case 'audio_health_changed':
          this.sse.broadcast('audio.health', event.health);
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
          if (this.gameWatcher.isGameActive()) {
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
    });

    // Recover any queued/deferred offline analysis jobs after boot once controller settles (4s, unref'd)
    const bootRecoveryTimer = setTimeout(() => {
      if (!this.disposed && this.db.isOpen()) {
        this.analysisScheduler.requeuePendingFromDb();
      }
    }, 4000);
    bootRecoveryTimer.unref?.();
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
    if (!isLibraryReadOnly()) {
      finalPath = organizeSavedClipFile(finalPath, this.db.getSettings().clipsDir, {
        game: status.game,
        mode: 'Replay',
        timestamp: new Date(saved.createdAt),
      });
      this.rememberHandledReplayPath(finalPath);
    }

    const baseName = path.basename(finalPath, path.extname(finalPath));
    const replayOffsetSec =
      this.activeMatchId && this.activeMatchStartedMs
        ? Number(Math.max(0, (Date.now() - this.activeMatchStartedMs) / 1000 - finalDuration).toFixed(2))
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
    });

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
        title: 'ZeroFrame — Clip Saved (F8)',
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
    if (this.gameWatcher.getStatus().activeGame !== 'valorant') return;
    const settings = this.db.getSettings();
    if (settings.mode !== 'full_match') return;

    const logState = this.valorantLogWatcher.getState();
    const mapName = ev.mapName ?? logState.mapName;
    const gameMode = ev.gameMode ?? logState.gameMode;

    // Zero-Live-Tax: a real VALORANT match boundary closes the queue-time analysis gate synchronously.
    if ((ev.kind === 'match_started' || ev.kind === 'map_loaded') && mapName !== 'The Range') {
      this.analysisScheduler.onMatchClassification('match_start');
    }
    // Manual Universal Capture owns OBS: telemetry may observe, but never start/stop automatic recording.
    if (this.isManualCaptureOwned()) {
      this.logLifecycle('ValorantLog', 'Ignored (manual Universal Capture owns OBS)', { kind: ev.kind });
      return;
    }

    if (ev.kind === 'match_started' || ev.kind === 'map_loaded') {
      if (this.activeMatchId) {
        // Already recording: only backfill missing map / mode from a later map_loaded line
        const current = this.db.getMatch(this.activeMatchId);
        const patch: { map_name?: string; game_mode?: string } = {};
        if (current && !current.map_name && mapName) patch.map_name = mapName;
        if (current && !current.game_mode && gameMode) patch.game_mode = gameMode;
        if (Object.keys(patch).length > 0) {
          const updated = this.db.updateMatch(this.activeMatchId, patch);
          if (updated) this.sse.broadcast('match.updated', { match: updated });
        }
        return;
      }
      if (mapName === 'The Range') return; // practice range is not a match

      const recSt = await this.backend.setMode('full_match');
      const session = await this.ensureActiveSession({ game: 'valorant', mode: 'full_match' });
      const nowIso = new Date().toISOString();
      const match = this.db.createMatch({
        session_id: session.id,
        game: 'valorant',
        map_name: mapName ?? null,
        game_mode: gameMode ?? null,
        started_at: nowIso,
        status: 'recording',
        label_source: 'inferred',
      });
      this.activeMatchId = match.id;
      this.activeMatchStartedMs = Date.parse(nowIso);
      this.sse.broadcast('match.created', { match });
      this.sse.broadcast('valorant.match.started', {
        matchId: match.id,
        trigger: ev.kind,
        mapName: mapName ?? null,
        gameMode: gameMode ?? null,
      });
      this.logLifecycle('ValorantLog', `Match started (${ev.kind})`, {
        matchId: match.id,
        map: mapName ?? null,
        mode: gameMode ?? null,
        recording: recSt.recordingActive,
      });
      if (recSt.recordingActive) {
        this.queueAlerts.notifyCaptureFeedback({
          kind: 'recording_started',
          chimeStyle: 'rec_start',
          game: 'valorant',
          title: `ZeroFrame — Match Recording Started${mapName ? ` · ${mapName}` : ''}`,
          body: 'Live match recording active. Press F8 to clip or F10 to bookmark.',
        });
      } else {
        this.queueAlerts.notifyCaptureFeedback({
          kind: 'capture_warning',
          chimeStyle: 'warning',
          game: 'valorant',
          title: 'ZeroFrame — Match Started But Not Recording',
          body: 'OBS did not start recording — check OBS WebSocket connection.',
        });
      }
      return;
    }

    if (ev.kind === 'map_detected' || ev.kind === 'mode_detected') {
      if (!this.activeMatchId) return;
      const current = this.db.getMatch(this.activeMatchId);
      const patch: { map_name?: string; game_mode?: string } = {};
      if (current && !current.map_name && mapName) patch.map_name = mapName;
      if (current && !current.game_mode && gameMode) patch.game_mode = gameMode;
      if (Object.keys(patch).length > 0) {
        const updated = this.db.updateMatch(this.activeMatchId, patch);
        if (updated) this.sse.broadcast('match.updated', { match: updated });
      }
      return;
    }

    // match_ended
    const finishedId = this.activeMatchId;
    if (!finishedId) return;
    const finishedStartedMs = this.activeMatchStartedMs;
    const finishedSessionId = this.activeSessionId;
    const current = this.db.getMatch(finishedId);
    this.db.updateMatch(finishedId, {
      map_name: current?.map_name ? undefined : (mapName ?? undefined),
      game_mode: current?.game_mode ? undefined : (gameMode ?? undefined),
      ended_at: new Date().toISOString(),
      status: 'finalizing',
    });
    this.beginMatchFinalizing(finishedId, finishedStartedMs, finishedSessionId);
    this.activeMatchId = null;
    this.activeMatchStartedMs = null;
    this.sse.broadcast('valorant.match.ended', { matchId: finishedId, mapName: mapName ?? null });
    this.logLifecycle('ValorantLog', 'Match ended', { matchId: finishedId, map: mapName ?? null });
    this.queueAlerts.notifyCaptureFeedback({
      kind: 'recording_stopped',
      chimeStyle: 'rec_stop',
      game: 'valorant',
      title: 'ZeroFrame — Match Recording Saved',
      body: 'Match ended cleanly; highlights & map will index once idle.',
    });
    // Drop OBS straight back to 0%-GPU idle standby (menus / queues are never recorded)
    const standby = this.backend as unknown as { enterIdleStandby?: () => Promise<void> };
    if (typeof standby.enterIdleStandby === 'function') {
      await standby.enterIdleStandby();
    } else {
      const st = await this.backend.getStatus();
      if (st.recordingActive) await this.backend.stopFullMatch();
    }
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
    this.db.updateMatch(matchId, { status: 'finalizing', ended_at: new Date().toISOString() });
    this.finalizingTimer = setTimeout(() => {
      this.finalizingTimer = null;
      if (this.finalizingMatchId) {
        this.completeFinalizingMatch(this.finalizingMatchId);
      }
    }, 30_000);
    this.finalizingTimer.unref?.();
  }

  private completeFinalizingMatch(matchId: string): void {
    if (this.finalizingTimer) {
      clearTimeout(this.finalizingTimer);
      this.finalizingTimer = null;
    }
    if (this.finalizingMatchId === matchId) {
      this.finalizingMatchId = null;
      this.finalizingMatchStartedMs = null;
      this.finalizingSessionId = null;
    }
    if (!this.db.isOpen()) return;
    const updated = this.db.updateMatch(matchId, { status: 'completed' });
    this.db.refreshMatchAggregates(matchId);
    if (updated) {
      this.sse.broadcast('match.updated', { match: updated });
      // Auto-enqueue full idle-only analysis (Python-free kill/multikill/death/clutch scanner + idx-3 map/W-L indexer)
      // Strictly idle-gated: deferred if game is still open, runs automatically once you exit the game.
      try {
        if (
          updated.game === 'overwatch2' ||
          updated.game === 'valorant' ||
          updated.game === 'the_finals'
        ) {
          this.analysisScheduler.enqueueMatchAnalysis(matchId, { kind: 'full_match_events' });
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

  private retryOrganizeClip(clipId: string, filePath: string, game: string, createdAt: string, attempt = 0): void {
    const delays = [1500, 4000, 10_000, 30_000];
    if (attempt >= delays.length) return;
    const t = setTimeout(() => {
      try {
        if (!this.db.isOpen() || !fs.existsSync(filePath)) return;
        const clip = this.db.getClip(clipId);
        const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
        // OBS reports `F:/CLIPS/...` while the DB stores `F:\CLIPS\...`: compare normalized paths.
        if (!clip || !same(clip.file_path, filePath)) {
          console.warn(`[ZeroFrame][ClipOrganizer] retry ${attempt + 1}: clip ${clipId} moved/removed meanwhile (${clip?.file_path ?? 'missing'})`);
          return;
        }
        const moved = organizeSavedClipFile(clip.file_path, this.db.getSettings().clipsDir, {
          game,
          mode: 'Match',
          timestamp: new Date(createdAt),
        });
        if (same(moved, clip.file_path)) {
          this.retryOrganizeClip(clipId, filePath, game, createdAt, attempt + 1);
          return;
        }
        this.db.updateClip(clipId, { file_path: moved });
        console.log(`[ZeroFrame][ClipOrganizer] retry ${attempt + 1}: organized ${path.basename(filePath)} -> ${moved}`);
        this.sse.broadcast('segment.created', { clip: this.db.getClip(clipId) });
      } catch (err) {
        console.warn(`[ZeroFrame][ClipOrganizer] retry ${attempt + 1} error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }, delays[attempt]);
    t.unref?.();
  }

  private persistSegment(ev: {
    filePath: string;
    durationSec: number;
    sizeBytes: number;
    game: GameId;
    createdAt: string;
  }): void {
    const sessionId = this.activeSessionId ?? this.finalizingSessionId;
    const matchId = this.activeMatchId ?? this.finalizingMatchId;
    const matchStartMs = this.activeMatchId ? this.activeMatchStartedMs : this.finalizingMatchStartedMs;
    const wasFinalizing = !this.activeMatchId && Boolean(this.finalizingMatchId);
    // Universal Capture records under the internal 'aaa_generic' OBS profile: name/file it by the session's
    // real label ("Desktop", the app name, or a custom label) instead of "AAA_GENERIC".
    const matchGame = matchId ? (this.db.getMatch(matchId)?.game as string | undefined) : undefined;
    const displayGame = ev.game === 'aaa_generic' ? matchGame || 'Desktop' : ev.game;
    const originalPath = ev.filePath;
    if (!isLibraryReadOnly() && ev.filePath && fs.existsSync(ev.filePath)) {
      ev = {
        ...ev,
        filePath: organizeSavedClipFile(ev.filePath, this.db.getSettings().clipsDir, {
          game: displayGame,
          mode: 'Match',
          timestamp: new Date(ev.createdAt),
        }),
      };
    }
    const organizePending =
      !isLibraryReadOnly() &&
      path.resolve(ev.filePath).toLowerCase() === path.resolve(originalPath).toLowerCase() &&
      fs.existsSync(originalPath);
    const baseName = path.basename(ev.filePath, path.extname(ev.filePath));
    const existsOnDisk = Boolean(ev.filePath && fs.existsSync(ev.filePath));
    const realSize = existsOnDisk ? fs.statSync(ev.filePath).size : ev.sizeBytes;
    const segOffsetSec =
      matchId && matchStartMs
        ? Number(Math.max(0, (Date.parse(ev.createdAt) - matchStartMs) / 1000 - ev.durationSec).toFixed(2))
        : 0;

    // Immediately insert segment (preserves synchronous unit test semantics)
    const clip = this.db.createClip({
      session_id: sessionId,
      match_id: matchId,
      match_offset_sec: segOffsetSec,
      title: `${ev.game === 'aaa_generic' ? displayGame : ev.game.toUpperCase()} Match — ${baseName}`,
      game: ev.game,
      source_type: 'segment',
      file_path: ev.filePath,
      duration_sec: ev.durationSec,
      size_bytes: realSize,
      pinned: false,
      reviewed: false,
      created_at: ev.createdAt,
    });
    // Attach any pending live F10 / Laugh / Rage / Hype markers that fired during this segment
    this.db.attachPendingLiveMarkers(clip);
    if (organizePending) {
      // OBS often still holds the file for a moment after STOPPED, so the move into the game folder fails.
      // Retry in the background and repoint the clip once the rename succeeds.
      this.retryOrganizeClip(clip.id, originalPath, displayGame, ev.createdAt);
    }
    if (wasFinalizing && matchId) {
      this.completeFinalizingMatch(matchId);
    }
    this.quota.enforceQuotaIfAutoEnabled();
    this.sse.broadcast('segment.created', { clip: this.db.getClip(clip.id) ?? clip });

    // For real files on disk, probe exact duration/fps/tracks asynchronously and auto-prune accidental < 3.5s stubs.
    // Defer ffprobe subprocess spawning while a game is actively running so 5-min splits never spike CPU!
    if (existsOnDisk) {
      if (this.gameWatcher.isGameActive()) {
        this.deferredProbeClipIds.add(clip.id);
      } else {
        void this.probePersistedSegment(clip.id, ev.filePath, ev.durationSec, realSize);
      }
    }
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

  private async flushDeferredSegmentProbes(): Promise<void> {
    if (this.deferredProbeClipIds.size === 0) return;
    const ids = [...this.deferredProbeClipIds];
    this.deferredProbeClipIds.clear();
    for (const clipId of ids) {
      if (this.disposed || !this.db.isOpen() || this.gameWatcher.isGameActive()) {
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

  dispose(): void {
    this.disposed = true;
    if (this.finalizingTimer) {
      clearTimeout(this.finalizingTimer);
      this.finalizingTimer = null;
    }
    this.unsubscribeBackend();
    this.valorantLogWatcher.stop();
    this.valorantLogWatcher.removeAllListeners();
    this.analysisScheduler.dispose();
    this.fpsGuard.dispose();
    this.matchDetector.dispose();
    this.gameWatcher.dispose();
    this.presentMon.dispose();
    this.hype.dispose();
    void this.streamExtension.dispose();
    void this.squad.dispose();
    this.sse.closeAll();
  }
}
