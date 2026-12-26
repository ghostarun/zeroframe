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
  // Game-specific highlight markers (shared taxonomy: src/games/gameEventTaxonomy.ts)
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
  | 'match_detector'
  | 'audio_cue';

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
  markers_added: number;
  detector_version: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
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
  obsSceneCollection?: string;
  obsScene: string;
  alternateScenes?: string[];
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

export interface SavedReplayResult {
  filePath: string;
  saveDurationMs: number;
  durationSec: number;
  sizeBytes: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  createdAt: string;
  audioTracks?: AudioTrackMeta[];
  probed?: boolean;
  trimmed?: boolean;
}

export interface StreamStartOptions {
  target?: StreamTarget;
  sharedEncoder?: boolean;
  bitrateKbps?: number;
  srtHost?: string;
  srtPort?: number;
  allowExternalSrt?: boolean;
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
  heroOrAgent?: string | null;
  scoreSummary?: string | null;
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
  timeZone?: string;
  sources: ReelCandidateSource[];
  selectionIds?: string[];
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
  /** When the scoreboard was read, in seconds of the recording. */
  playerStatsAtSec?: number | null;
  /** Deaths on that scoreboard. `playerStats.d` also counts the ones the kill feed showed afterwards. */
  boardDeaths?: number | null;
  /** False: the picture is not 16:9, so heroes and the scoreboard cannot be read. */
  aspectSupported?: boolean;
  autoHero?: string | null;
  perks?: string[];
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
  analysis_version?: string | null;
  label_confidence?: number | null;
  /** Hero (OW2) / Agent (Valorant) / Build (THE FINALS) played, when known. */
  heroOrAgent?: string | null;
  /** Final score line, e.g. '13-11' or '2nd place'. */
  scoreSummary?: string | null;
  /** Who wrote the score. Null = stored before 9.0.0, nobody knows. */
  scoreSource?: 'ocr' | 'user' | null;
  /** Effective gameplay duration (seconds), excluding menus/queue/post-match padding. */
  gameplayDurationSec?: number | null;
  /** Extracted match timeline & scoreboard statistics (schema version ms-1). */
  matchStats?: MatchStats | null;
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
  objective_banner: number;
  ace: number;
  laugh: number;
  rage: number;
  hype: number;
  bookmark: number;
  ultimate: number;
  spike_defuse: number;
  cashout_steal: number;
  cashout_complete: number;
  team_wipe: number;
  total: number;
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

export interface ClipRecord {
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
  tags: string[];
  created_at: string;
  media_available?: boolean;
  media_revision?: number;
  media_state?: 'available' | 'missing' | 'offline' | 'writing';
  /** v9.0.0: when the first frame of this file was recorded. Null for clips made before v9.0.0. */
  started_at?: string | null;
  /** v9.0.0: when the player last watched it. `reviewed` only says that the scanner is done with it. */
  viewed_at?: string | null;
  favorited?: boolean;
  favorite_id?: string | null;
  favorites?: FavoriteRecord[];
  span_in_sec?: number | null;
  span_out_sec?: number | null;
  markers?: MarkerRecord[];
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

export interface AudioMixTrackConfig {
  enabled: boolean;
  gain: number; // 0.0 .. 2.0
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
  /** Why the export has not started yet, for the player; null when it does not wait. */
  waiting?: string | null;
  ffmpeg_args?: string[];
  ffmpeg_command?: string;
}

export type ScannerHighlightMode = 'all' | 'personal_only' | 'weighted';

export type RecordingFormat = 'mkv' | 'mp4';

export type CaptureFeedbackStyle = 'voice' | 'chimes' | 'off';

export type TriggerDecisionSource =
  | 'valorant_log'
  | 'match_detector'
  | 'game_watcher'
  | 'manual_f9'
  | 'mode_switch'
  /** v9.0.0: the recording safety net (resume, late start, fail-safe, abandoned match). */
  | 'supervisor';

export type TriggerDecisionOutcome = 'triggered' | 'skipped' | 'failed';

export interface TriggerDecisionEntry {
  seq: number;
  timestamp: string;
  source: TriggerDecisionSource;
  game: GameId | null;
  event: string;
  decision: TriggerDecisionOutcome;
  reason: string;
  detail?: Record<string, unknown>;
}

export interface RecordingFormatResult {
  ok: boolean;
  format: RecordingFormat;
  appliedToObs: boolean;
  /** OBS container value actually written (e.g. 'fragmented_mp4'), when applied. */
  obsValue?: string;
  note?: string;
}

export interface ZeroFrameSettings {
  mode: CaptureMode;
  recordingFormat?: RecordingFormat;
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
  /** Match-only recording: skip menus / lobby / post-match screens (default true). */
  skipMenus?: boolean;
  /** Match-only recording: skip active matchmaking queue search (default true). */
  skipQueue?: boolean;
  /** Match-only recording: skip Practice Range / The Range / training (default true). */
  skipPractice?: boolean;
  /** v9.0.0: VALORANT only, do not record Deathmatch (default false). Team Deathmatch is still recorded. */
  skipDeathmatch?: boolean;
  /** Include pre-match lobby / hero select / buy phase in match playback/duration (default true). */
  includePreMatch?: boolean;
  /**
   * v9.0.0: when match detection cannot work (OCR broken, log missing, screens never recognised), record
   * continuously and warn instead of silently recording nothing (default true).
   */
  failSafeRecording?: boolean;
  playerName?: string;
  /** v9.0.0: replaced originals and dropped recordings are kept this many days, 0 = for ever. */
  recycleBinDays?: number;
  /** v9.0.0: cut the menus off the start and end of a finished match (default true). */
  autoTrimMatches?: boolean;
  /** v10.1.0: where archived matches go, '' = the clips folder. */
  archiveDir?: string;
  archiveQuality?: 'small' | 'sharp';
  /** v10.1.0: matches older than this many days are archived by themselves, 0 = off. */
  autoArchiveDays?: number;
  /** v9.0.0: global shortcuts ("F9", "Ctrl+Shift+F9", "" = off). */
  hotkeyClip?: string;
  hotkeyRecord?: string;
  hotkeyBookmark?: string;
  hotkeyCycleMode?: string;
  scannerHighlightMode?: ScannerHighlightMode;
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
  captureFeedbackStyle?: CaptureFeedbackStyle;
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
  activePid?: number | null;
  detectedProcesses: string[];
  idleWorkersPaused: boolean;
  lastTransitionAt: string | null;
  lastPollAt: string | null;
  transitionsCount: number;
  /** v9.0.0: every supported game that is open right now (more than one is possible). */
  runningGames?: GameId[];
  /** v9.0.0: consecutive failed process scans; ZeroFrame cannot see games while this keeps growing. */
  scanFailures?: number;
  /** v9.0.0: the watcher hung and is being started again; no game is seen until its next check. */
  stalled?: boolean;
}

export interface ProbedMediaInfo {
  probed: boolean;
  filePath: string;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  sizeBytes: number;
  audioTracks: AudioTrackMeta[];
  containerFormat?: string;
  error?: string;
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

export type StreamKitAlertType = 'boop' | 'clutch' | 'follower' | 'tilt' | 'horn' | 'custom';

export type StreamKitSoundCue =
  | 'boop'
  | 'clutch'
  | 'horn'
  | 'tilt'
  | 'follower'
  | 'victory'
  | 'defeat'
  | 'airhorn';

export interface StreamKitAlertPayload {
  type: StreamKitAlertType;
  title: string;
  subtitle: string;
  durationMs: number;
  sound?: StreamKitSoundCue;
}

export type StreamKitZeroFrameEventType = 'replay_saved' | 'hype_detected' | 'multikill';

export interface StreamKitEventPayload {
  event: StreamKitZeroFrameEventType;
  title: string;
  game: string;
  count: number;
  eventId: string;
}

export interface StreamKitDeliveryResult {
  ok: boolean;
  delivered: boolean;
  url: string;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
  payload: StreamKitEventPayload;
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

export interface SmartDiscordPlanInput {
  durationSec: number;
  targetMb: number;
  audioKbps?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  sourceFps?: number;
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

export interface StorageQuotaStatus {
  clipsDir: string;
  usedBytes: number;
  usedGb: number;
  clipsBytes?: number;
  cacheBytes?: number;
  orphanFilesCount?: number;
  orphanFilesBytes?: number;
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

export interface PurgeResult {
  purgedIds: string[];
  freedBytes: number;
  remainingBytes: number;
}

export interface HypeEventInput {
  kind?: VocalEmotionKind;
  peakDb: number;
  baselineDb: number;
  deltaDb: number;
  durationMs: number;
  burstCount?: number;
  clipRatio?: number;
  confidence?: number;
  source?: string;
  game?: GameId;
  timestamp?: string;
  eventStartUtc?: string;
  peakUtc?: string;
  speechAnchorDb?: number;
  intermittency?: number;
  voicingRatio?: number;
  discordCorrelated?: boolean;
  discordDeltaDb?: number;
}

export interface ScannerState {
  running: boolean;
  idleOnlyEnforced: boolean;
  activeClipId: string | null;
  lastStatus: string;
  lastSummary: Record<string, unknown> | null;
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

export interface CreateMontageRequest {
  title?: string;
  /** Shown over the first seconds. */
  titleText?: string;
  /** `volume` of the song and `game` of the recording, 0 to 1. */
  music?: { file: string; volume: number; game: number };
  segments: MontageSegmentInput[];
  preset: MontagePreset;
  crossfade?: boolean;
  crossfadeDurationSec?: number;
  audioMix?: AudioMixConfig;
  dryRun?: boolean;
}
