export type CaptureMode = 'competitive_replay' | 'full_match' | 'session_continuous';

export type GameId = 'overwatch2' | 'valorant' | 'the_finals' | 'marvel_rivals' | 'aaa_generic';

export type CaptureMethod = 'game_capture' | 'wgc' | 'desktop_duplication';

export type BackendType = 'obs' | 'mock';

export type SessionStatus = 'active' | 'completed' | 'aborted';

export type ScanStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'completed'
  | 'deferred_game_active'
  | 'failed';

export type ClipSourceType = 'replay' | 'segment' | 'export';

export type VocalEmotionKind = 'hype' | 'laugh' | 'rage';

export type MarkerKind =
  | 'kill'
  | 'multikill'
  | 'death'
  | 'potg'
  | 'victory'
  | 'defeat'
  | 'round_start'
  | 'spike_plant'
  | 'clutch'
  | 'objective_banner'
  | 'ace'
  | 'hype'
  | 'laugh'
  | 'rage'
  | 'bookmark'
  | 'ultimate'
  | 'spike_defuse'
  | 'cashout_steal'
  | 'cashout_complete'
  | 'team_wipe';

export type MarkerSource =
  | 'manual'
  | 'hype_audio'
  | 'lab_sonar'
  | 'ow2_scanner'
  | 'ow2_event_ocr'
  | 'the_finals_event_scan'
  | 'valorant_scanner'
  | 'match_detector';

export type MarkerReviewState = 'suggested' | 'accepted' | 'rejected';

export type AnalysisJobKind =
  | 'full_match_events'
  | 'ow2_killfeed'
  | 'ow2_tail_ocr'
  | 'valorant_events'
  | 'audio_emotion'
  | 'match_stats';

export type AnalysisJobStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'deferred_game_active'
  | 'cancelled'
  | 'failed';

export interface AnalysisJobRecord {
  id: string;
  match_id: string | null;
  clip_id: string | null;
  game: GameId;
  kind: AnalysisJobKind;
  status: AnalysisJobStatus;
  checkpoint_sec: number;
  detector_version: string;
  markers_added: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface AnalysisSchedulerStatus {
  canRunNow: boolean;
  activeJobId: string | null;
  queuedCount: number;
  pausedForGame: boolean;
}

export type ExportPreset =
  | 'fast_trim'
  | 'exact_trim'
  | 'discord_10mb'
  | 'discord_25mb'
  | 'discord_50mb'
  | 'shorts_9x16'
  | 'youtube_1080p60';

export type MontagePreset = 'discord_10mb' | 'discord_25mb' | 'shorts_9x16' | 'youtube_1080p60';

export type ExportStatus = 'queued' | 'running' | 'completed' | 'failed' | 'ffmpeg_missing';

export type StreamTarget = 'twitch' | 'youtube' | 'lan_srt';

/** 'sessions' is the match screen, 'library' the kept clips, 'reels' the reel. 'capture' and 'stream' open their group in Settings. */
export type StudioTab = 'home' | 'matches' | 'fps' | 'sessions' | 'library' | 'reels' | 'capture' | 'stream' | 'squad' | 'settings';

export interface AudioTrackMeta {
  track: 1 | 2 | 3 | 4;
  name: string;
  channels: number;
  sampleRate: number;
  bitrateKbps: number;
}

export interface AudioTrackHealth {
  track: 1 | 2 | 3 | 4;
  name: string;
  sourceName: string;
  status: 'ok' | 'warning' | 'error';
  muted: boolean;
  peakDb: number | null;
  lastActiveAt: string | null;
  warnings: string[];
}

export interface AudioHealthReport {
  sampleRateHz: number;
  overallStatus: 'healthy' | 'degraded' | 'error';
  tracks: AudioTrackHealth[];
  warnings: string[];
}

export interface GameProfilePolicy {
  game: GameId;
  displayName: string;
  defaultCaptureMethod: CaptureMethod;
  allowedCaptureMethods: CaptureMethod[];
  activeCaptureMethod: CaptureMethod;
  obsProfile: string;
  obsScene: string;
  processName: string;
  antiCheatNote: string;
}

export interface ObsTelemetryStats {
  activeFps: number;
  averageFrameTimeMs: number;
  renderSkippedFrames: number;
  renderTotalFrames: number;
  outputSkippedFrames: number;
  outputTotalFrames: number;
  renderLagPct: number;
  encodeLagPct: number;
  memoryUsageMb: number;
  cpuUsagePct: number;
  lagWarning: boolean;
  updatedAt: string;
}

export type GameWatcherLifecycleState = 'IDLE' | 'GAME_ACTIVE' | 'POST_MATCH_COOLDOWN';

export interface GameWatcherStatus {
  enabled: boolean;
  polling: boolean;
  pollIntervalMs: number;
  cooldownMs: number;
  autoScanOnExit: boolean;
  state: GameWatcherLifecycleState;
  activeGame: GameId | null;
  activeProcess: string | null;
  detectedProcesses: string[];
  idleWorkersPaused: boolean;
  lastTransitionAt: string | null;
  lastPollAt: string | null;
  transitionsCount: number;
}

export interface PresentMonLiveMetrics {
  sampleCount: number;
  avgFps: number;
  low1PctFps: number;
  low01PctFps: number;
  p99FrameMs: number;
  p999FrameMs: number;
  dominantPresentMode: string;
  independentFlipPct: number;
  halfRefreshLockDetected: boolean;
  stallCountOver20ms: number;
  gpuBusyMs: number | null;
  verdict:
    | 'HEALTHY_320HZ'
    | 'DEGRADED_COMPOSED_FLIP'
    | 'HALF_REFRESH_LOCK'
    | 'STALL_WARNING'
    | 'NO_FRAMES';
  isMock: boolean;
}

export interface PresentMonHealthStatus {
  status: 'idle' | 'running' | 'completed' | 'unavailable' | 'failed';
  available: boolean;
  binaryPath: string | null;
  overlayDisabled: boolean;
  processName: string;
  durationSec: number;
  startedAt: string | null;
  completedAt: string | null;
  message: string;
  metrics: PresentMonLiveMetrics | null;
}

export type ScannerHighlightMode = 'all' | 'personal_only' | 'weighted';

export interface FilmstripArtifactMeta {
  status: 'READY' | 'DEFERRED_GAME_ACTIVE' | 'FFMPEG_UNAVAILABLE' | 'SOURCE_MISSING' | 'FAILED';
  clipId: string;
  idleOnlyEnforced: boolean;
  tileCount: number;
  tileWidth: number;
  tileHeight: number;
  durationSec: number;
  cached: boolean;
  detail: string;
}

export interface ProxyArtifactMeta {
  status: 'READY' | 'DEFERRED_GAME_ACTIVE' | 'FFMPEG_UNAVAILABLE' | 'SOURCE_MISSING' | 'FAILED';
  clipId: string;
  idleOnlyEnforced: boolean;
  cached: boolean;
  detail: string;
}

export interface CaptureStatus {
  backendType: BackendType;
  connected: boolean;
  mode: CaptureMode;
  game: GameId;
  captureMethod: CaptureMethod;
  obsProfile: string;
  replayBufferActive: boolean;
  replaySeconds: number;
  recordingActive: boolean;
  streamingActive: boolean;
  streamTarget: StreamTarget | null;
  lastSaveDurationMs: number | null;
  activeSessionId: string | null;
  lastError: string | null;
  reconnecting?: boolean;
  reconnectAttempt?: number;
  obsStats?: ObsTelemetryStats | null;
}

export interface StorageQuotaStatus {
  clipsDir: string;
  usedBytes: number;
  usedGb: number;
  maxStorageGb: number;
  usagePercent: number;
  pinnedCount: number;
  favoritedCount?: number;
  protectedBytes?: number;
  reclaimableBytes?: number;
  autoDeleteEnabled?: boolean;
  segmentCount: number;
  purgeableSegmentCount: number;
}

export interface StorageBackupRecord {
  id: string;
  schema_version: number;
  app_version: string;
  path: string;
  sha256: string;
  created_at: string;
  verified_at: string | null;
  counts_json: string;
}

export interface StorageQuotaPlan {
  overQuotaBytes: number;
  /** Size of the recordings in `candidates`. */
  reclaimableBytes: number;
  /** Preview copies and old recycled files that automatic cleanup removes before any recording. */
  cacheBytes: number;
  recycleBytes: number;
  shortfallBytes: number;
  candidateIds: string[];
  /** Exactly the recordings automatic cleanup would delete now; a match with several files has several entries. */
  candidates: Array<{
    id: string;
    matchId: string | null;
    game: string;
    title: string;
    sizeBytes: number;
    createdAt: string;
    reviewed: boolean;
    watched?: boolean | null;
  }>;
}

export interface FilmstripManifest {
  clipId: string;
  durationSec: number;
  mediaRevision: number;
  overviewUrl: string;
  levels: Array<{
    level: number;
    chunkCount: number;
    chunkDurationSec: number;
    framesPerChunk: number;
    tileWidth: number;
    tileHeight: number;
  }>;
}

export type SessionsViewMode = 'simple' | 'detailed';

export interface ScannerState {
  running: boolean;
  idleOnlyEnforced: boolean;
  activeClipId: string | null;
  lastStatus: string;
  lastSummary: Record<string, unknown> | null;
}

export interface HypeState {
  pendingAftermathSave: boolean;
  inCooldown: boolean;
  mergedCount: number;
  lastTriggeredAt: string | null;
  lastKind?: VocalEmotionKind | null;
  lastLabel?: string | null;
}

export interface HealthResponse {
  ok: boolean;
  service: string;
  version: string;
  channel?: 'canary' | 'stable';
  libraryReadOnly?: boolean;
  uptimeSec: number;
  memoryRssMb: number;
  timestamp: string;
}

export interface StreamKitBridgeStatus {
  enabled: boolean;
  url: string;
  timeoutMs: number;
  deliveriesCount: number;
  failuresCount: number;
  lastAttemptAt: string | null;
  lastSuccess: boolean | null;
  lastStatusCode: number | null;
  lastLatencyMs: number | null;
  lastEventType: string | null;
  lastError: string | null;
}

export interface StreamKitDeliveryResult {
  ok: boolean;
  delivered: boolean;
  url: string;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
  payload?: {
    event: 'replay_saved' | 'hype_detected' | 'multikill';
    title: string;
    game: string;
    count: number;
    eventId: string;
  };
}

export interface MatchDetectorStatus {
  enabled: boolean;
  running: boolean;
  activeGame?: GameId | null;
  state: 'idle' | 'menu_or_queue' | 'practice_range' | 'in_match' | 'match_ending';
  lastClassification: string;
  reason: string;
  lastCheckedAt: string | null;
  recordingTriggered: boolean;
  detectedMapName?: string | null;
  detectedGameMode?: string | null;
  detectedQueueType?: string | null;
  suspendInMatch?: boolean;
  /** True Zero-Frame Mode: false (default) = no live screenshot/OCR while gaming. */
  liveOcrEnabled?: boolean;
  workerPid?: number | null;
  lastOcrMode?: string | null;
  lastScreenshotMs?: number | null;
  lastOcrMs?: number | null;
  timeoutCount?: number;
  /** 'searching' only on a confirmed matchmaking banner; 'menu' for plain menus; null outside menu_or_queue. */
  queuePhase?: 'searching' | 'menu' | null;
  queueStartedAt?: string | null;
}

export interface FpsCulpritItem {
  id: string;
  severity: 'high' | 'medium' | 'info';
  title: string;
  detail: string;
  action: string;
}

export interface FpsGuardReport {
  enabled: boolean;
  monitoring: boolean;
  deferredDuringGame?: boolean;
  grade: 'A+' | 'B' | 'C' | 'D' | 'N/A';
  gradeLabel: string;
  latest: {
    timestamp: string;
    gameSmPct: number | null;
    obsSmPct: number | null;
    obsEncPct: number | null;
    discordClipsEncPct: number | null;
    totalGpuPct: number | null;
    gpuTempC: number | null;
    gpuPowerW: number | null;
    obsRenderLagPct: number;
    obsEncodeLagPct: number;
  } | null;
  history?: Array<{
    timestamp: string;
    obsSmPct: number;
    totalGpuPct: number;
    gameSmPct: number;
  }>;
  averages: {
    sampleCount: number;
    avgGameSmPct: number;
    avgObsSmPct: number;
    maxObsSmPct: number;
    avgObsEncPct: number;
  };
  culprits: FpsCulpritItem[];
  obsPreviewEnabled: boolean | null;
  zeroFrameUiProcesses: number;
  updatedAt: string | null;
}

export interface FpsSessionRecord {
  id: string;
  game: string;
  source: string;
  recOnAvgFps: number;
  recOffAvgFps: number | null;
  low1PctFps: number;
  deltaPct: number | null;
  obsRenderLagPct: number;
  sampleCount: number;
  durationSec: number;
  createdAt: string;
}

export interface PerfCulpritInfo {
  Name: string;
  CpuPct: number;
  RamMb: number;
}

export interface PerfDropEvent {
  Timestamp: string;
  Game: string;
  BaselineFps: number;
  DropFps: number;
  DropPct: number;
  FrameTimeMs: number;
  RecordingActive: boolean;
  ObsRenderLagPct: number;
  SysCpuPct: number;
  RamUsedPct: number;
  TopCulprits: PerfCulpritInfo[];
}

export interface FocusStealEvent {
  Timestamp: string;
  FromGame: string;
  StolenByProcess: string;
  WindowTitle: string;
}

export interface PerfLogSummary {
  Active: boolean;
  LogDir: string;
  CurrentLogFile: string | null;
  SamplesLogged: number;
  DropCount: number;
  FocusStealCount?: number;
  LastFps: number | null;
  BaselineFps: number | null;
  SysCpuPct: number;
  RamUsedPct: number;
  ActiveGame: string | null;
  RecordingActive: boolean;
  UpdatedAt: string | null;
  RecentDrops: PerfDropEvent[];
  RecentFocusSteals?: FocusStealEvent[];
}

export interface SetupCheckResponse {
  ffmpegPath: string | null;
  ffprobePath: string | null;
  ffmpegBundled?: boolean;
  pythonAvailable?: boolean;
  obsPath: string | null;
  obsRunning?: boolean;
  obsWebsocketEnabled?: boolean | null;
  obsWebsocketPort?: number | null;
  obsLastError?: string | null;
  obsConnected: boolean;
  obsProfileInstalled: boolean;
  valorantSceneInstalled?: boolean;
  clipsDir: string;
  clipsOnDiskCount: number;
  overwatchRunning: boolean;
  valorantRunning?: boolean;
  activeGame: string | null;
  activeProcess: string | null;
}

export interface MonitorCheckInfo {
  name: string;
  width: number;
  height: number;
  dpiScalePct: number;
  primary: boolean;
}

export interface PreflightReport {
  version: string;
  checkedAt: string;
  overallReady: boolean;
  /** The first thing that still stops automatic recording, in plain words. */
  readinessProblem?: string | null;
  obsInstalled: boolean;
  obsProcessRunning?: boolean;
  obsPath: string | null;
  obsWebsocket: {
    connected: boolean;
    enabled: boolean | null;
    port: number | null;
    url: string;
    lastError: string | null;
  };
  obsScenes: {
    profileInstalled: boolean;
    ow2SceneInstalled: boolean;
    valorantSceneInstalled: boolean;
    masterSceneInstalled: boolean;
    allInstalled: boolean;
  };
  rtss?: {
    installed: boolean;
    running: boolean;
    path: string | null;
    note: string;
  };
  ffmpeg: {
    installed: boolean;
    bundled: boolean;
    ffmpegPath: string | null;
    ffprobePath: string | null;
  };
  windowsOcr: {
    available: boolean;
    checked: boolean;
    languages: string[];
    hasEnglish: boolean;
    fallbackNote: string;
  };
  displayCheck: {
    checked: boolean;
    monitors: MonitorCheckInfo[];
    primaryResolution: string | null;
    maxDpiScalePct: number;
    highDpiWarning: boolean;
    hdrWarning: boolean;
    fallbackNote: string;
  };
  vanguardSafe: {
    policy: 'wgc_only' | 'game_capture_hook' | 'per_game_hybrid';
    activeGame?: string;
    activeCaptureMethod?: 'window_capture_wgc' | 'game_capture';
    dllInjection: boolean;
    memoryHooks: false;
    gameBoostDefaultOff: boolean;
    perGameCapture?: {
      overwatch2: 'game_capture' | 'window_capture_wgc';
      valorant: 'window_capture_wgc';
      the_finals: 'window_capture_wgc';
    };
    badge: string;
  };
  optionalScanners: {
    pythonAvailable: boolean;
    pythonVersion: string | null;
    note: string;
  };
}

export interface DiagnosticsExportResult {
  ok: true;
  zipPath: string;
  fileName: string;
  sizeBytes: number;
  includedFiles: string[];
  redacted: true;
  generatedAt: string;
}

export interface FpsOptimizerItem {
  id: string;
  category: 'windows' | 'obs' | 'game';
  title: string;
  status: 'optimal' | 'needs_fix' | 'skipped';
  severity: 'high' | 'medium' | 'low';
  currentValue: string;
  recommendedValue: string;
  detail: string;
  canAutoFix: boolean;
  reversible: boolean;
}

export interface OverlayConflictFinding {
  id: string;
  processName: string;
  title: string;
  severity: 'high' | 'medium' | 'info';
  detail: string;
  actionHint: string;
}

export interface FpsOptimizerReport {
  checkedAt: string;
  pausedForGame: boolean;
  hardware: {
    primaryGpu: { name: string; vendor: string; vramGb: number | null; driverVersion: string | null };
    cpuModel: string;
    cpuCores: number;
    ramGb: number;
    isLaptop: boolean;
    primaryRefreshHz: number | null;
  };
  obsEncoderPlan: {
    vendor: string;
    gpuName: string;
    recEncoder: string;
    encoderLabel: string;
  /** v9.0.0: false = the graphics card could not be read yet. */
  known?: boolean;
    recommendedRes: string;
    recommendedFps: number;
  };
  items: FpsOptimizerItem[];
  conflicts: OverlayConflictFinding[];
  score: number;
  hasBackup: boolean;
  backupCreatedAt: string | null;
}

export interface ReleaseUpdateInfo {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  installerUrl: string | null;
  installerName: string | null;
  installerSizeMb: number | null;
  publishedAt: string | null;
  checkedAt: string;
  error?: string | null;
}

export interface UpdateDownloadResult {
  ok: true;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  checksumVerified: boolean;
}

export interface GameConfigAuditFinding {
  id: string;
  game: 'overwatch2' | 'valorant' | 'the_finals';
  severity: 'high' | 'medium' | 'ok';
  title: string;
  detail: string;
  recommendation: string;
}

export interface GameConfigAuditResponse {
  ow2: { found: boolean; path: string | null };
  valorant: {
    found: boolean;
    path: string | null;
    capturePolicy: string;
    vanguardSafe: boolean;
    sceneInstalled: boolean;
  };
  findings: GameConfigAuditFinding[];
}

export interface ActiveInactivityCountdown {
  active: boolean;
  game: GameId;
  remainingSec: number;
  kickEpoch: number;
  kickAtIso: string;
  detectedAt: string;
}

export interface QueueAlertChannelResult {
  sent: boolean;
  skipped?: boolean;
  statusCode: number | null;
  latencyMs: number;
  error?: string;
}

export interface QueueAlertTestResponse {
  ok: boolean;
  ntfy: QueueAlertChannelResult;
  discord: QueueAlertChannelResult;
  error?: string;
}

/** What stands between a match and its recording (controller: ControllerContext.getRecordingSafetyStatus). */
export interface RecordingSafetyStatus {
  supervisor: { state: string; message: string | null; since: string } | null;
  pendingMatch: { game: GameId; reason: string; since: string } | null;
  activeSource: string | null;
  obs: { problem: string | null; message: string | null; autoStart: boolean; obsPath: string | null } | null;
  detectionProblem: string | null;
  pictureStandsStill?: boolean;
}

/** The one sentence about what ZeroFrame is doing (controller: services/captureHeadline.ts). Show it, never rebuild it. */
export interface CaptureHeadline {
  tone: 'recording' | 'waiting' | 'off' | 'problem';
  label: string;
  text: string;
}

/** Result of a short test recording (controller: services/testRecording.ts). */
export interface TestRecordingResult {
  ok: boolean;
  incomplete?: boolean;
  message: string;
  durationSec: number | null;
  sizeBytes: number | null;
  folder: string | null;
}

/** A deleted recording that is still in the recycle folder and can be brought back. */
export interface DeletedMediaItem {
  id: string;
  matchId?: string | null;
  clipIds?: string[];
  title: string;
  game: string | null;
  deletedAt: string;
  expiresAt: string | null;
  sizeBytes: number;
}

export interface SystemStatusResponse {
  recordingSafety?: RecordingSafetyStatus;
  headline?: CaptureHeadline | null;
  /** The library file was damaged at the last start: what was done about it. */
  libraryNotice?: string | null;
  /** True while the player is in the game itself: no pictures of recordings are made then. */
  previewsPaused?: boolean;
  backend: CaptureStatus;
  audioHealth: AudioHealthReport;
  obsStats?: ObsTelemetryStats | null;
  storage: StorageQuotaStatus;
  scanner: ScannerState;
  hype: HypeState;
  streamKit?: StreamKitBridgeStatus;
  gameWatcher?: GameWatcherStatus;
  liveHealth?: PresentMonHealthStatus;
  matchDetector?: MatchDetectorStatus;
  fpsGuard?: FpsGuardReport;
  inactivityCountdown?: ActiveInactivityCountdown | null;
  /** What really arrives right now; `sessionMuted` = muted until the game closes. */
  alertChannels?: { sessionMuted?: boolean };
}

export interface SessionRecord {
  id: string;
  game: GameId;
  mode: CaptureMode;
  started_at: string;
  ended_at: string | null;
  status: SessionStatus;
  obs_profile: string;
  segment_count: number;
  total_bytes: number;
  scan_status: ScanStatus;
}

export type MatchStatus = 'recording' | 'finalizing' | 'completed';
export type MatchLabelSource = 'inferred' | 'ocr' | 'ocr_offline' | 'user';
export type MatchSortKey = 'newest' | 'longest' | 'favorites' | 'highlights' | 'largest';
export type MatchFilterKey = 'all' | 'favorites' | 'suggested' | 'unlabeled' | 'laugh' | 'rage' | 'hype' | 'kill' | 'pinned';

export type FavoriteTargetType = 'clip' | 'moment';

export interface FavoriteRecord {
  id: string;
  clip_id: string;
  target_type: FavoriteTargetType;
  start_ms: number | null;
  end_ms: number | null;
  label: string | null;
  created_at: string;
}

export interface MatchSpanRecord {
  id: string;
  match_id: string;
  clip_id: string;
  source_in_ms: number;
  source_out_ms: number;
  match_offset_ms: number;
  ordinal: number;
  origin: 'backfill' | 'ocr' | 'manual';
  confidence: number;
  locked: boolean;
}

export type ReelCandidateSource = 'favorites' | 'suggested' | 'custom';

export interface ReelScope {
  matchIds?: string[];
  game?: GameId;
  fromUtc?: string;
  toUtc?: string;
  dayLabel?: string;
  sources: ReelCandidateSource[];
  kinds?: MarkerKind[];
  includeDeaths?: boolean;
}

export interface ReelDraftItemRecord {
  id: string;
  draft_id: string;
  clip_id: string;
  start_ms: number;
  end_ms: number;
  ordinal: number;
  favorite_id: string | null;
  event_id: string | null;
  label: string;
  match_id?: string | null;
  match_label?: string | null;
  clip_title?: string | null;
  source_kind?: 'favorite' | 'suggested' | 'custom';
}

export interface ReelDraftRecord {
  id: string;
  title: string;
  scope: ReelScope;
  mix: AudioMixConfig | null;
  updated_at: string;
  items: ReelDraftItemRecord[];
}

export interface Ow2MapEntry {
  canonical: string;
  mode: 'escort' | 'hybrid' | 'control' | 'push' | 'flashpoint' | 'clash' | 'stadium';
  aliases: string[];
}

export interface ValorantMapEntry {
  canonical: string;
  mode: 'standard' | 'team_deathmatch';
  aliases: string[];
}

export interface TheFinalsMapEntry {
  canonical: string;
  aliases: string[];
}

export interface MatchMarkerCounts {
  kill: number;
  multikill: number;
  death: number;
  potg: number;
  victory: number;
  defeat: number;
  round_start: number;
  spike_plant: number;
  clutch: number;
  objective_banner?: number;
  ace: number;
  laugh: number;
  rage: number;
  hype: number;
  bookmark: number;
  total: number;
}

export interface HeroPlayed {
  hero: string;
  role?: string;
  durationSec: number;
  pct: number;
}

export interface LocalPlayerStats {
  e?: number | null;
  a?: number | null;
  d?: number | null;
  dmg?: number | null;
  h?: number | null;
  mit?: number | null;
  k?: number | null;
  acs?: number | null;
}

export interface MatchStats {
  version: 'ms-1';
  preMatchStartSec: number | null;
  trueMatchStartSec: number | null;
  trueMatchEndSec: number | null;
  matchClockSec?: number | null;
  heroesPlayed: HeroPlayed[];
  playerStats: LocalPlayerStats | null;
  /** Second of the scoreboard the numbers come from. */
  playerStatsAtSec?: number | null;
  autoHero?: string | null;
  perks?: string[];
  /** False when the video is not 16:9, the only shape the scoreboard is read from. */
  aspectSupported?: boolean;
}

export interface MatchRecord {
  id: string;
  session_id: string | null;
  game: GameId;
  map_name: string | null;
  game_mode: string | null;
  queue_type: string | null;
  result: string | null;
  started_at: string;
  ended_at: string | null;
  duration_sec: number;
  status: MatchStatus;
  label_source: MatchLabelSource;
  notes: string | null;
  heroOrAgent?: string | null;
  scoreSummary?: string | null;
  gameplayDurationSec?: number | null;
  matchStats?: MatchStats | null;
}

export interface MatchSummary extends MatchRecord {
  clip_count: number;
  total_size_bytes: number;
  has_pinned: boolean;
  favorite_count: number;
  suggested_count: number;
  highlight_count: number;
  marker_counts: MatchMarkerCounts;
  hero_clip_id: string | null;
  hero_thumb_sec: number;
  /** Why the parts of this match could not be joined into one recording. */
  join_refused?: string;
  clips: ClipRecord[];
  spans?: MatchSpanRecord[];
}

export interface ReelMomentCandidate {
  momentId: string;
  matchId: string | null;
  matchLabel: string;
  clipId: string;
  clipTitle: string;
  startSec: number;
  endSec: number;
  peakSec: number;
  durationSec: number;
  kinds: MarkerKind[];
  primaryKind: MarkerKind;
  label: string;
  score: number;
  confidence?: number;
  reviewState?: MarkerReviewState;
  markerIds: string[];
  audioTrackCount: number;
  sourceKind?: 'favorite' | 'suggested' | 'custom';
  favoriteId?: string | null;
  calibrated?: boolean;
}

export interface MarkerRecord {
  id: string;
  clip_id: string | null;
  session_id: string | null;
  match_id?: string | null;
  occurred_at?: string | null;
  dismissed?: boolean;
  timestamp_sec: number;
  end_sec?: number | null;
  kind: MarkerKind;
  label: string;
  confidence: number;
  source: MarkerSource;
  dedupe_key?: string | null;
  detector_version?: string | null;
  review_state?: MarkerReviewState;
  metadata?: Record<string, unknown> | null;
  created_at: string;
}

export interface ClipRecord {
  /** When the player last watched it. */
  viewed_at?: string | null;
  id: string;
  session_id: string | null;
  match_id?: string | null;
  match_offset_sec?: number | null;
  tracks_probed?: boolean;
  title: string;
  game: GameId;
  source_type: ClipSourceType;
  file_path: string;
  duration_sec: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  audio_tracks: AudioTrackMeta[];
  size_bytes: number;
  pinned: boolean;
  reviewed: boolean;
  tags?: string[];
  created_at: string;
  media_available?: boolean;
  media_revision?: number;
  media_state?: 'available' | 'missing' | 'offline' | 'writing';
  favorited?: boolean;
  favorite_id?: string | null;
  favorites?: FavoriteRecord[];
  span_in_sec?: number | null;
  span_out_sec?: number | null;
  markers?: MarkerRecord[];
}

export interface AudioMixTrackConfig {
  enabled: boolean;
  gain: number;
}

export interface AudioMixConfig {
  mode: 'passthrough_track1' | 'custom';
  tracks?: {
    game: AudioMixTrackConfig;
    discord: AudioMixTrackConfig;
    mic: AudioMixTrackConfig;
  };
}

export interface ExportRecord {
  id: string;
  clip_id: string;
  preset: ExportPreset;
  output_path: string;
  status: ExportStatus;
  target_mb: number | null;
  actual_mb: number | null;
  video_kbps: number | null;
  resolution: string | null;
  fps: number | null;
  audio_mix: AudioMixConfig;
  created_at: string;
  error: string | null;
  /** Why it has not started yet, for example because a game is open; null when it does not wait. */
  waiting?: string | null;
  /** 0-99 while the export runs; null when it is not known. */
  progress_pct?: number | null;
  /** Whether the exported file is still on disk (list only). */
  file_available?: boolean;
  /** The recording it was made from (list only). */
  clip_title?: string | null;
  game?: GameId | null;
  map_name?: string | null;
  ffmpeg_args?: string[];
  ffmpeg_command?: string;
}

export interface MontageSegmentInput {
  clipId: string;
  startSec: number;
  endSec: number;
  label?: string;
  /** 0.5 is slow motion, 2 is twice as fast. */
  speed?: number;
}

export interface ResolvedMontageSegment {
  clipId: string;
  clipTitle: string;
  filePath: string;
  game: GameId;
  startSec: number;
  endSec: number;
  durationSec: number;
  label: string;
}

export interface MontagePlan {
  preset: MontagePreset;
  segmentCount: number;
  rawDurationSec: number;
  totalDurationSec: number;
  crossfade: boolean;
  crossfadeDurationSec: number;
  width: number;
  height: number;
  fps: number;
  videoKbps: number;
  audioKbps: number;
  targetMb: number | null;
  estimatedFinalMb: number;
  steppedDown: boolean;
  qualityRating: 'ultra' | 'crisp' | 'acceptable' | 'tight';
  rationale: string;
  smartDiscordPlan: SmartDiscordPlan | null;
  ffmpegArgs: string[];
  ffmpegCommand: string;
}

export interface SmartDiscordPlan {
  durationSec: number;
  targetMb: number;
  theoreticalTotalKbps: number;
  containerOverheadPct: number;
  usableTotalKbps: number;
  audioKbps: number;
  videoKbps: number;
  recommendedWidth: number;
  recommendedHeight: number;
  recommendedFps: number;
  bitsPerPixel: number;
  estimatedFinalMb: number;
  steppedDown: boolean;
  qualityRating: 'ultra' | 'crisp' | 'acceptable' | 'tight';
  rationale: string;
}

export interface ZeroFrameSettings {
  mode: CaptureMode;
  replaySeconds: number;
  maxStorageGb: number;
  obsWsUrl: string;
  obsWsPassword: string;
  obsWsPasswordSet?: boolean;
  clipsDir: string;
  hypeThresholdDb: number;
  hypeMinMs: number;
  hypeCooldownSec: number;
  hypeAftermathSec: number;
  streamTarget: StreamTarget;
  lanSrtHost: string;
  lanSrtPort: number;
  lanSrtBitrateKbps: number;
  streamKitUrl: string;
  streamKitSyncEnabled: boolean;
  gameWatcherEnabled?: boolean;
  autoScanOnExit?: boolean;
  maxFpsSuspendOcrInMatch?: boolean;
  skipMenus?: boolean;
  skipQueue?: boolean;
  skipPractice?: boolean;
  /** VALORANT only. */
  skipDeathmatch?: boolean;
  includePreMatch?: boolean;
  failSafeRecording?: boolean;
  playerName?: string;
  /** Days that replaced originals are kept, 0 = for ever. */
  recycleBinDays?: number;
  /** Cut the menus off the start and end of a finished match (default on). */
  autoTrimMatches?: boolean;
  /** Where archived matches go, '' = the clips folder. */
  archiveDir?: string;
  archiveQuality?: 'small' | 'sharp';
  /** Matches older than this are archived by themselves, 0 = off. */
  autoArchiveDays?: number;
  /** Global shortcuts, "" = switched off. */
  hotkeyClip?: string;
  hotkeyRecord?: string;
  hotkeyBookmark?: string;
  hotkeyCycleMode?: string;
  scannerHighlightMode?: ScannerHighlightMode;
  recordingFormat?: 'mkv' | 'mp4';
  queueAlertsEnabled?: boolean;
  queueAlertLocalChime?: boolean;
  queueAlertAutoFocus?: boolean;
  queueAlertInactivityEnabled?: boolean;
  queueAlertInactivityDefaultSec?: number;
  queueAlertNtfyEnabled?: boolean;
  queueAlertNtfyUrl?: string;
  queueAlertNtfyUrlSet?: boolean;
  queueAlertNtfyToken?: string;
  queueAlertNtfyTokenSet?: boolean;
  queueAlertDiscordEnabled?: boolean;
  queueAlertDiscordWebhookUrl?: string;
  queueAlertDiscordWebhookSet?: boolean;
  queueAlertDiscordMention?: string;
  queueAlertDiscordMatchSummary?: boolean;
  autoAudioHighlightsEnabled?: boolean;
  autoQuotaDeleteEnabled?: boolean;
  streamExtensionEnabled?: boolean;
  streamLanDeckEnabled?: boolean;
  streamLanDeckPort?: number;
  autoStartObs?: boolean;
  captureFeedbackChimes?: boolean;
  captureFeedbackToasts?: boolean;
}

export interface ScanClipResult {
  status: 'COMPLETED' | 'DEFERRED_GAME_ACTIVE' | 'FAILED';
  clipId: string;
  markersAdded: number;
  activeGames: string[];
  detail: string;
}

export interface BenchmarkGateCheck {
  name: string;
  metric_label: string;
  measured: number | null;
  threshold_desc: string;
  status: 'PASS' | 'FAIL' | 'WARN' | 'NA';
  detail: string;
}

export interface BenchmarkTestResult {
  test_id: string;
  name: string;
  description: string;
  gate_profile: string;
  baseline_id: string;
  verdict: 'BASELINE' | 'PASS' | 'FAIL' | 'INVESTIGATE' | string;
  verdict_reasons: string[];
  run_count_total: number;
  run_count_valid: number;
  paired_runs_total: number;
  paired_runs_passed: number;
  paired_runs_required: number;
  avg_fps: number;
  low_1pct_fps: number;
  low_0_1pct_fps: number;
  median_frame_ms: number;
  p95_frame_ms: number;
  p99_frame_ms: number;
  p99_9_frame_ms: number;
  stalls_gt_20ms_median: number;
  new_stalls_gt_20ms_runs_affected: number;
  display_latency_median_ms: number | null;
  pc_latency_available: boolean;
  pc_latency_note: string;
  pc_latency_median_ms: number | null;
  pc_latency_p99_ms: number | null;
  gpu_busy_median_ms: number | null;
  cpu_busy_median_ms: number | null;
  present_mode_pct: Record<string, number>;
  independent_flip_pct: number;
  presentation_mode_changed: boolean;
  half_refresh_detected: boolean;
  half_refresh_severity: 'NONE' | 'WARNING' | 'CRITICAL' | string;
  half_refresh_cluster_pct: number;
  half_refresh_reason: string;
  avg_fps_loss_pct: number;
  low_1pct_loss_pct: number;
  low_0_1pct_loss_pct: number;
  pc_latency_median_delta_ms: number | null;
  pc_latency_p99_delta_ms: number | null;
  obs_present: boolean;
  obs_render_lag_pct: number | null;
  obs_encode_lag_pct: number | null;
  obs_network_dropped_pct: number | null;
  obs_replay_save_ms_p95: number | null;
  obs_audio_dropouts_total: number | null;
  gate_checks: BenchmarkGateCheck[];
}

export interface BenchmarkReportData {
  schema_version: string;
  generated_at_utc: string;
  target_refresh_hz: number;
  frame_budget_ms: number;
  half_refresh_hz: number;
  half_refresh_interval_ms: number;
  primary_baseline_id: string;
  phase0_exit_condition_met: boolean;
  recommended_winner: string | null;
  baseline_warnings: string[];
  gates: Record<string, Record<string, number>>;
  results: Record<string, BenchmarkTestResult>;
}

export interface BenchmarkVerdictEntry {
  id: string;
  sourcePath: string;
  isDemo: boolean;
  modifiedAt: string;
  data: BenchmarkReportData;
}

export type TelemetryImpactMode = 'zero_impact' | 'live_metrics' | 'monitor_and_store';

export interface WidgetPrefs {
  Visible: boolean;
  OnlyShowInGame: boolean;
  TelemetryMode: TelemetryImpactMode;
  AlwaysOnTop: boolean;
  CompactMode: boolean;
  Opacity: number;
  X?: number | null;
  Y?: number | null;
  ShowFpsGraph: boolean;
  ShowCaptureStats: boolean;
  ShowAudioMeters: boolean;
  ShowSessionStrip: boolean;
  ShowQuickActions: boolean;
}

export interface ToastItem {
  id: string;
  kind: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail?: string;
}

// ── Native Graduated Features (Death Reel, Player Telestrator, Tilt Chip, Weekly Recap) ──

export interface DeathReelCandidate {
  markerId: string;
  clipId: string;
  clipSec: number;
  matchSec: number;
  killerName: string | null;
  enemyHint: string | null;
  verified: boolean;
  filterReason: string | null;
}

export interface DeathReelCard {
  index: number;
  markerId: string;
  clipId: string;
  matchSec: number;
  clipSec: number;
  preSec: number;
  slowOutSec: number;
  freezeSec: number;
  totalSec: number;
  sinceLastDeathSec: number | null;
  enemyHint: string | null;
  killerName?: string | null;
  headline: string;
  diagnosis: string[];
}

export interface DeathReelPlan {
  game: GameId | null;
  matchId: string;
  maxDurationSec: number;
  deathCount: number;
  includedCount: number;
  truncated: number;
  omittedMarkerIds?: string[];
  totalSec: number;
  cards: DeathReelCard[];
}

export interface DeathReelRecord {
  id: string;
  match_id: string;
  status: 'planned' | 'rendering' | 'completed' | 'failed';
  death_count: number;
  duration_sec: number;
  output_path: string | null;
  error: string | null;
  created_at: string;
}

export interface LabAsyncJob {
  id: string;
  kind: string;
  targetId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface TiltStopLossSummary {
  verdict: 'CALM' | 'CAUTION' | 'STOP_QUEUEING';
  lossStreak: number;
  afterLossStreakWrPct: number | null;
  afterLossStreakSamples: number;
  rageCountLast45Min: number;
  recommendation: string;
  matchesConsidered: number;
}

export interface WarRoomTiltResponse {
  game: GameId | null;
  tilt: TiltStopLossSummary;
  byGame: Partial<Record<GameId, TiltStopLossSummary>>;
  gameActive: boolean;
  /** Game currently detected as running (null when none). */
  activeGame?: string | null;
  /** Loss streaks only count matches from this many trailing hours (current session). */
  sessionWindowHours?: number;
}

export interface CoachNormPoint {
  x: number;
  y: number;
}

export interface CoachAnnotationRecord {
  id: string;
  clip_id: string;
  match_id: string | null;
  timestamp_sec: number;
  duration_sec: number;
  kind: 'stroke' | 'arrow' | 'circle' | 'box' | 'text';
  color: string;
  label: string;
  points: CoachNormPoint[];
  created_at: string;
}

export interface CoachTagRecord {
  id: string;
  clip_id: string;
  match_id: string | null;
  game: string;
  map_name: string | null;
  hero_or_agent: string | null;
  timestamp_sec: number;
  tag: string;
  note: string;
  created_at: string;
}

export interface WeeklyRecapMatchAward {
  matchId: string;
  game: string;
  mapName: string | null;
  count: number;
}

export interface WeeklyRecapData {
  periodStart: string;
  periodEnd: string;
  days: number;
  squadId: string;
  totalMatches: number;
  labeledMatches?: number;
  unlabeledMatches?: number;
  wins: number;
  losses: number;
  record: string;
  clipCount: number;
  oldestMatchAt?: string | null;
  countsVerified?: boolean;
  topGame: { game: string; matches: number } | null;
  mostKills: WeeklyRecapMatchAward | null;
  mostDeaths: WeeklyRecapMatchAward | null;
  loudestPeak: { kind: string; label: string; deltaDb: number; clipId: string | null } | null;
  topCatchphrase: { phrase: string; count: number } | null;
  feedPosts: number;
  topPoster: { sender: string; posts: number } | null;
}

export type MatchReelMode = 'kills' | 'hype' | 'laughs' | 'rage' | 'deaths' | 'custom';
export type MatchReelFormat = 'landscape_16x9' | 'shorts_9x16_hud' | 'discord_10mb';
export type MatchReelAudioMode = 'game_mic' | 'game_mic_discord' | 'game_only';

export interface MatchReelProvenance {
  tier: 'manual' | 'accepted' | 'ai_verified' | 'fusion_verified' | 'live_dsp' | 'unverified';
  label: string;
  engine: string | null;
  trusted: boolean;
}

export interface MatchReelCandidate {
  markerId: string;
  clipId: string;
  filePath: string;
  clipDurationSec: number;
  audioTrackCount: number;
  kind: string;
  label: string;
  matchSec: number;
  clipSec: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  confidence: number;
  score: number;
  trusted: boolean;
  reviewState: string;
  provenance: MatchReelProvenance;
  killCount?: number;
  squadCorrelated?: boolean;
  gameplayCorrelated?: boolean;
  badge: string;
  thumbSec: number;
}

export interface MatchReelPlan {
  matchId: string;
  game: GameId | null;
  mode: MatchReelMode;
  format: MatchReelFormat;
  audioMode: MatchReelAudioMode;
  includeDiscordAudio: boolean;
  maxDurationSec: number;
  totalCandidates: number;
  trustedCount: number;
  includedCount: number;
  truncated: number;
  totalSec: number;
  cards: Array<{
    index: number;
    markerId: string;
    clipId: string;
    badge: string;
    label: string;
    matchSec: number;
    srcStartSec: number;
    srcDurationSec: number;
  }>;
  warnings: string[];
}

export interface MatchReelRecord {
  id: string;
  match_id: string;
  mode: MatchReelMode;
  format: MatchReelFormat;
  audio_mode: MatchReelAudioMode;
  card_count: number;
  duration_sec: number;
  status: 'planned' | 'rendering' | 'completed' | 'failed';
  output_path: string | null;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface MatchReelsOverview {
  matchId: string;
  game: GameId | null;
  countsByMode: Record<MatchReelMode, { total: number; trusted: number }>;
  availableModes: MatchReelMode[];
}
