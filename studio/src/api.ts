import type {
  DeletedMediaItem,
  AnalysisJobKind,
  AnalysisJobRecord,
  AnalysisSchedulerStatus,
  AudioMixConfig,
  BenchmarkVerdictEntry,
  CaptureMethod,
  CaptureMode,
  CaptureStatus,
  ClipRecord,
  ClipSourceType,
  CoachAnnotationRecord,
  CoachNormPoint,
  CoachTagRecord,
  DeathReelCandidate,
  DeathReelPlan,
  DeathReelRecord,
  DiagnosticsExportResult,
  ExportPreset,
  ExportRecord,
  FavoriteRecord,
  FavoriteTargetType,
  FilmstripArtifactMeta,
  FilmstripManifest,
  FpsGuardReport,
  FpsOptimizerReport,
  FpsSessionRecord,
  GameConfigAuditResponse,
  GameId,
  GameProfilePolicy,
  GameWatcherStatus,
  HealthResponse,
  LabAsyncJob,
  MarkerKind,
  MarkerRecord,
  MarkerReviewState,
  MarkerSource,
  MatchDetectorStatus,
  MatchFilterKey,
  MatchRecord,
  MatchSortKey,
  MatchSummary,
  MontagePlan,
  MontagePreset,
  MontageSegmentInput,
  ObsTelemetryStats,
  Ow2MapEntry,
  PerfLogSummary,
  PreflightReport,
  PresentMonHealthStatus,
  ProxyArtifactMeta,
  QueueAlertTestResponse,
  ReelCandidateSource,
  ReelDraftRecord,
  ReelMomentCandidate,
  ReelScope,
  ReleaseUpdateInfo,
  ResolvedMontageSegment,
  TheFinalsMapEntry,
  ScanClipResult,
  ScannerHighlightMode,
  SessionRecord,
  SetupCheckResponse,
  SmartDiscordPlan,
  StorageBackupRecord,
  StorageQuotaPlan,
  StorageQuotaStatus,
  StreamKitDeliveryResult,
  StreamTarget,
  SystemStatusResponse,
  TestRecordingResult,
  UpdateDownloadResult,
  ValorantMapEntry,
  WarRoomTiltResponse,
  WeeklyRecapData,
  WidgetPrefs,
  ZeroFrameSettings,
} from './types';

/** Like fetch; a stopped engine gives a sentence for the player instead of "Failed to fetch". */
export async function fetchFromEngine(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new Error('ZeroFrame does not answer right now. Try again in a moment.');
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetchFromEngine(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }

  if (!res.ok) {
    const errMsg =
      (parsed as { error?: string; detail?: string } | null)?.error ||
      (parsed as { detail?: string } | null)?.detail ||
      `HTTP ${res.status}`;
    throw Object.assign(new Error(errMsg), {
      code: (parsed as { code?: string } | null)?.code,
      status: res.status,
    });
  }

  return parsed as T;
}

export const api = {
  // System
  getHealth: () => request<HealthResponse>('/api/health'),
  getStatus: () => request<SystemStatusResponse>('/api/status'),
  getBenchmarks: () => request<{ verdicts: BenchmarkVerdictEntry[] }>('/api/benchmarks'),
  startQuickCheck: (body?: { processName?: string; durationSec?: number; waitForCompletion?: boolean }) =>
    request<PresentMonHealthStatus & { presentMon: PresentMonHealthStatus; obsStats?: ObsTelemetryStats | null }>(
      '/api/benchmarks/quick-check',
      {
        method: 'POST',
        body: JSON.stringify(body ?? {}),
      },
    ),
  getLiveHealth: () =>
    request<
      PresentMonHealthStatus & {
        presentMon: PresentMonHealthStatus;
        obsStats?: ObsTelemetryStats | null;
        gameWatcher?: GameWatcherStatus;
      }
    >('/api/benchmarks/live-health'),
  stopQuickCheck: () =>
    request<{ stopped: boolean; presentMon: PresentMonHealthStatus }>('/api/benchmarks/quick-check', {
      method: 'DELETE',
    }),
  getSettings: () => request<{ settings: ZeroFrameSettings }>('/api/settings'),
  updateSettings: (patch: Partial<ZeroFrameSettings>) =>
    request<{ settings: ZeroFrameSettings; purgeResult?: { purgedIds: string[]; freedBytes: number } }>(
      '/api/settings',
      {
        method: 'PUT',
        body: JSON.stringify(patch),
      },
    ),
  patchSettings: (patch: Partial<ZeroFrameSettings>) =>
    request<{ settings: ZeroFrameSettings; purgeResult?: { purgedIds: string[]; freedBytes: number } }>(
      '/api/settings',
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    ),
  seedDemoData: (force = false) =>
    request<{
      seeded: boolean;
      counts: { sessions: number; clips: number; markers: number; exports: number };
    }>(`/api/dev/seed-demo${force ? '?force=true' : ''}`, {
      method: 'POST',
    }),
  testStreamKitAlert: (body?: { url?: string; title?: string; subtitle?: string }) =>
    request<StreamKitDeliveryResult>('/api/integrations/streamkit/test', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),

  // Capture control
  setCaptureMode: (body: { mode?: CaptureMode; toggle?: boolean }) =>
    request<{ mode: CaptureMode; status: CaptureStatus; session: SessionRecord }>(
      '/api/capture/mode',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  /** Records a few seconds, checks the file and deletes it again. Takes about 10 seconds. */
  testRecording: () => request<TestRecordingResult>('/api/capture/test-recording', { method: 'POST' }),
  saveReplay: (body?: { reason?: string; title?: string; pin?: boolean; trimSec?: number }) =>
    request<{
      clip: ClipRecord;
      saveDurationMs: number;
      feedbackMs: number;
      /** Set when no clip was saved: a running recording only got a bookmark. */
      fallback?: string;
      message?: string;
      marker?: MarkerRecord;
    }>(
      '/api/capture/save-replay',
      {
        method: 'POST',
        body: JSON.stringify(body ?? {}),
      },
    ),
  createBookmark: (body?: {
    clipId?: string;
    timestampSec?: number;
    label?: string;
    saveReplay?: boolean;
  }) =>
    request<{ marker: MarkerRecord; clip: ClipRecord | null }>('/api/capture/bookmark', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  sendHypeEvent: (body: {
    peakDb: number;
    baselineDb: number;
    deltaDb: number;
    durationMs: number;
    source?: string;
    game?: GameId;
  }) =>
    request<{
      accepted: boolean;
      action: 'scheduled' | 'merged' | 'cooldown_suppressed' | 'ignored';
      aftermathSec: number;
      cooldownRemainingSec: number;
    }>('/api/capture/hype-event', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  switchGameProfile: (game: GameId, captureMethod?: CaptureMethod) =>
    request<{ policy: GameProfilePolicy; status: CaptureStatus }>('/api/capture/game-profile', {
      method: 'POST',
      body: JSON.stringify({ game, captureMethod }),
    }),
  startStream: (body?: {
    target?: StreamTarget;
    sharedEncoder?: boolean;
    bitrateKbps?: number;
    srtHost?: string;
    srtPort?: number;
  }) =>
    request<{ status: CaptureStatus }>('/api/capture/stream/start', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  stopStream: () =>
    request<{ status: CaptureStatus }>('/api/capture/stream/stop', {
      method: 'POST',
    }),
  getGameWatcher: () => request<GameWatcherStatus>('/api/capture/game-watcher'),
  toggleGameWatcher: (body?: { enabled?: boolean; autoScanOnExit?: boolean; startPolling?: boolean }) =>
    request<GameWatcherStatus & { watcher: GameWatcherStatus }>('/api/capture/game-watcher/toggle', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),

  // Match-Parent Library & Reel Builder
  getMatchCatalog: () =>
    request<{
      maps: Ow2MapEntry[];
      valorantMaps?: ValorantMapEntry[];
      theFinalsMaps?: TheFinalsMapEntry[];
    }>('/api/matches/catalog'),
  getMatches: (params?: {
    sort?: MatchSortKey;
    filter?: MatchFilterKey;
    search?: string;
    game?: GameId;
    limit?: number;
  }) => {
    const q = new URLSearchParams();
    if (params?.sort) q.set('sort', params.sort);
    if (params?.filter && params.filter !== 'all') q.set('filter', params.filter);
    if (params?.search?.trim()) q.set('search', params.search.trim());
    if (params?.game) q.set('game', params.game);
    if (params?.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    /** `total` = how many matches fit the filter, not only the loaded ones. */
    return request<{ matches: MatchSummary[]; total?: number }>(`/api/matches${qs ? `?${qs}` : ''}`);
  },
  getMatch: (id: string) => request<{ match: MatchSummary }>(`/api/matches/${encodeURIComponent(id)}`),
  updateMatch: (
    id: string,
    patch: Partial<{
      map_name: string | null;
      game_mode: string | null;
      queue_type: string | null;
      result: string | null;
      notes: string | null;
    }>,
  ) =>
    request<{ match: MatchRecord }>(`/api/matches/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  updateMatchMeta: (matchId: string, meta: { heroOrAgent?: string | null; scoreSummary?: string | null }) =>
    request<{ match?: MatchRecord; heroOrAgent?: string | null; scoreSummary?: string | null }>(
      `/api/matches/${encodeURIComponent(matchId)}/meta`,
      {
        method: 'PATCH',
        body: JSON.stringify(meta),
      },
    ),
  mergeMatches: (targetMatchId: string, sourceMatchId: string) =>
    request<{ match: MatchRecord }>(`/api/matches/${encodeURIComponent(targetMatchId)}/merge`, {
      method: 'POST',
      body: JSON.stringify({ sourceMatchId }),
    }),
  splitMatch: (matchId: string, clipIds: string[]) =>
    request<{ match: MatchRecord }>(`/api/matches/${encodeURIComponent(matchId)}/split`, {
      method: 'POST',
      body: JSON.stringify({ clipIds }),
    }),
  labelLibrary: (limit = 40) =>
    request<{
      queued: number;
      totalUnlabeled: number;
      scheduler: { canRunNow: boolean; activeJobId: string | null; queuedCount: number; pausedForGame: boolean };
    }>('/api/matches/label-library', {
      method: 'POST',
      body: JSON.stringify({ limit }),
    }),
  splitMatchAt: (
    matchId: string,
    body: {
      clipId: string;
      splitSec: number;
      firstSpanEndSec?: number;
      secondSpanStartSec?: number;
      secondMapName?: string | null;
      secondGameMode?: string | null;
      secondResult?: string | null;
    },
  ) =>
    request<{ firstMatch: MatchSummary; secondMatch: MatchSummary }>(
      `/api/matches/${encodeURIComponent(matchId)}/split-at`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  listFavorites: (params?: { clipId?: string; targetType?: FavoriteTargetType }) => {
    const q = new URLSearchParams();
    if (params?.clipId) q.set('clipId', params.clipId);
    if (params?.targetType) q.set('targetType', params.targetType);
    const qs = q.toString();
    return request<{ favorites: FavoriteRecord[] }>(`/api/favorites${qs ? `?${qs}` : ''}`);
  },
  createFavorite: (body: {
    clipId: string;
    targetType: FavoriteTargetType;
    startSec?: number;
    endSec?: number;
    label?: string;
  }) =>
    request<{ favorite: FavoriteRecord }>('/api/favorites', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  toggleClipFavorite: (clipId: string, label?: string) =>
    request<{ favorited: boolean; favorite: FavoriteRecord | null }>(
      `/api/clips/${encodeURIComponent(clipId)}/favorite/toggle`,
      {
        method: 'POST',
        body: JSON.stringify({ label }),
      },
    ),
  deleteFavorite: (id: string) =>
    request<{ deleted: boolean; id: string }>(`/api/favorites/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  getFilmstripManifest: (clipId: string) =>
    request<{ manifest: FilmstripManifest }>(
      `/api/clips/${encodeURIComponent(clipId)}/filmstrip/manifest`,
    ),
  getStorageQuotaPlan: () =>
    request<{ storage: StorageQuotaStatus; plan: StorageQuotaPlan }>('/api/storage/quota/plan'),
  enforceStorageQuota: () =>
    request<{ purgeResult: { purgedIds: string[]; freedBytes: number }; storage: StorageQuotaStatus }>(
      '/api/storage/quota/enforce',
      { method: 'POST' },
    ),
  listStorageBackups: () => request<{ backups: StorageBackupRecord[] }>('/api/storage/backups'),
  createStorageBackup: () =>
    request<{ backup: StorageBackupRecord }>('/api/storage/backup', { method: 'POST' }),
  backfillMatches: () =>
    request<{ matchesCreated: number; clipsLinked: number; totalMatches: number }>('/api/matches/backfill', {
      method: 'POST',
    }),
  /** Refused with an error whose `code` is 'recording', 'file_locked' or 'protected' (ask again, then confirmProtected). */
  deleteMatch: (id: string, deleteFiles = true, confirmProtected = false) =>
    request<{
      deleted: boolean;
      id: string;
      clipsDeleted: number;
      filesDeleted: number;
      filesKept: number;
      deletedClipIds: string[];
      keptClipIds: string[];
    }>(
      `/api/matches/${encodeURIComponent(id)}?deleteFiles=${deleteFiles}${confirmProtected ? '&confirmProtected=true' : ''}`,
      { method: 'DELETE' },
    ),
  bulkDeleteMatches: (matchIds: string[], deleteFiles = true) =>
    request<{
      deleted: boolean;
      matchesDeleted: number;
      clipsDeleted: number;
      filesDeleted: number;
      skippedProtected: string[];
      failedLocked: string[];
    }>(
      '/api/matches/bulk-delete',
      {
        method: 'POST',
        body: JSON.stringify({ matchIds, deleteFiles }),
      },
    ),
  bulkDeleteClips: (clipIds: string[], deleteFiles = true) =>
    request<{
      deleted: boolean;
      clipsDeleted: number;
      filesDeleted: number;
      skippedProtected: string[];
      failedLocked: string[];
    }>(
      '/api/clips/bulk-delete',
      {
        method: 'POST',
        body: JSON.stringify({ clipIds, deleteFiles }),
      },
    ),
  bulkAutoRenameClips: (body: {
    clipIds?: string[];
    matchIds?: string[];
    pattern?: 'smart' | 'numbered';
    prefix?: string;
  }) =>
    request<{ renamed: number; clips: ClipRecord[] }>('/api/clips/bulk-auto-rename', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  dismissMarker: (markerId: string, dismissed = true) =>
    request<{ marker: MarkerRecord }>(`/api/markers/${encodeURIComponent(markerId)}/dismiss`, {
      method: 'PATCH',
      body: JSON.stringify({ dismissed }),
    }),
  updateMarker: (
    markerId: string,
    patch: Partial<{
      label: string;
      timestamp_sec: number;
      end_sec: number | null;
      dismissed: boolean;
      review_state: MarkerReviewState;
    }>,
  ) =>
    request<{ marker: MarkerRecord }>(`/api/markers/${encodeURIComponent(markerId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  analyzeMatch: (
    matchId: string,
    body?: { kind?: AnalysisJobKind; clipId?: string | null },
  ) =>
    request<{ job: AnalysisJobRecord; scheduler: AnalysisSchedulerStatus }>(
      `/api/matches/${encodeURIComponent(matchId)}/analyze`,
      {
        method: 'POST',
        body: JSON.stringify(body ?? {}),
      },
    ),
  reanalyzeMatchStats: (matchId: string, clipId?: string | null) =>
    request<{ job: AnalysisJobRecord; scheduler: AnalysisSchedulerStatus }>(
      `/api/matches/${encodeURIComponent(matchId)}/reanalyze-stats`,
      {
        method: 'POST',
        body: JSON.stringify({ clipId: clipId ?? null }),
      },
    ),
  getMatchMoments: (
    matchId: string,
    params?: { kinds?: MarkerKind[]; includeDeaths?: boolean },
  ) => {
    const q = new URLSearchParams();
    if (params?.kinds && params.kinds.length > 0) q.set('kinds', params.kinds.join(','));
    if (params?.includeDeaths) q.set('includeDeaths', 'true');
    const qs = q.toString();
    return request<{ matchId: string; moments: ReelMomentCandidate[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/moments${qs ? `?${qs}` : ''}`,
    );
  },
  acceptMatchMoments: (matchId: string, markerIds: string[]) =>
    request<{ accepted: number; markers: MarkerRecord[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/moments/accept`,
      {
        method: 'POST',
        body: JSON.stringify({ markerIds }),
      },
    ),
  getAnalysisJobs: (params?: { matchId?: string; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.matchId) q.set('matchId', params.matchId);
    if (params?.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return request<{ scheduler: AnalysisSchedulerStatus; jobs: AnalysisJobRecord[] }>(
      `/api/analysis/jobs${qs ? `?${qs}` : ''}`,
    );
  },
  cancelAnalysisJob: (jobId: string) =>
    request<{ job: AnalysisJobRecord; scheduler: AnalysisSchedulerStatus }>(
      `/api/analysis/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST' },
    ),
  getReelCandidates: (params?: {
    matchId?: string;
    matchIds?: string[];
    game?: GameId;
    fromUtc?: string;
    toUtc?: string;
    sources?: ReelCandidateSource[];
    kinds?: MarkerKind[];
    includeDeaths?: boolean;
    includeLegacyAudio?: boolean;
  }) => {
    const q = new URLSearchParams();
    if (params?.matchId) q.set('matchId', params.matchId);
    if (params?.matchIds && params.matchIds.length > 0) q.set('matchIds', params.matchIds.join(','));
    if (params?.game) q.set('game', params.game);
    if (params?.fromUtc) q.set('fromUtc', params.fromUtc);
    if (params?.toUtc) q.set('toUtc', params.toUtc);
    if (params?.sources && params.sources.length > 0) q.set('sources', params.sources.join(','));
    if (params?.kinds && params.kinds.length > 0) q.set('kinds', params.kinds.join(','));
    if (params?.includeDeaths) q.set('includeDeaths', 'true');
    if (params?.includeLegacyAudio) q.set('includeLegacyAudio', 'true');
    const qs = q.toString();
    return request<{
      candidates: ReelMomentCandidate[];
      favoriteCount?: number;
      suggestedCount?: number;
      totalMatches: number;
    }>(`/api/reels/candidates${qs ? `?${qs}` : ''}`);
  },
  listReelDrafts: () => request<{ drafts: ReelDraftRecord[] }>('/api/reels/drafts'),
  saveReelDraft: (body: {
    id?: string;
    title: string;
    scope: ReelScope;
    mix?: AudioMixConfig | null;
    items: Array<{
      id?: string;
      clipId: string;
      startSec: number;
      endSec: number;
      favorite_id?: string | null;
      event_id?: string | null;
      label: string;
      source_kind?: 'favorite' | 'suggested' | 'custom';
    }>;
  }) =>
    request<{ draft: ReelDraftRecord }>(
      body.id ? `/api/reels/drafts/${encodeURIComponent(body.id)}` : '/api/reels/drafts',
      {
        method: body.id ? 'PUT' : 'POST',
        body: JSON.stringify(body),
      },
    ),
  deleteReelDraft: (id: string) =>
    request<{ deleted: boolean; id: string }>(`/api/reels/drafts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  getExport: (exportId: string) =>
    request<{ export: ExportRecord }>(`/api/exports/${encodeURIComponent(exportId)}`),
  /** Stops a running export and removes its unfinished file. */
  cancelExport: (exportId: string) =>
    request<{ cancelled: boolean; export: ExportRecord | null }>(
      `/api/exports/${encodeURIComponent(exportId)}/cancel`,
      { method: 'POST' },
    ),
  /** Deletes the exported file and its entry. The recording it came from stays. */
  /** `missingOnly`: only takes an entry off the list whose file is gone. */
  deleteExport: (exportId: string, missingOnly = false) =>
    request<{ deleted: boolean; id: string; fileDeleted: boolean }>(
      `/api/exports/${encodeURIComponent(exportId)}${missingOnly ? '?missingOnly=1' : ''}`,
      { method: 'DELETE' },
    ),
  /** Deleted recordings that can still be brought back. Null when this version keeps none. */
  getDeletedMedia: async (): Promise<DeletedMediaItem[] | null> => {
    const res = await fetch('/api/media/deleted');
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { items?: DeletedMediaItem[] } | null;
    return Array.isArray(body?.items) ? body.items : null;
  },
  restoreDeletedMedia: (id: string) =>
    request<{ ok?: boolean }>(`/api/media/deleted/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
  scanFolder: () =>
    request<{
      added: number;
      removedMissing: number;
      /** Entries under 3.5 seconds taken out of the library (their files stay on disk). */
      removedShort: number;
      /** Files under 3.5 seconds that were not added. */
      skippedShort: number;
      clips: ClipRecord[];
    }>('/api/clips/scan-folder', {
      method: 'POST',
    }),
  /** Share of the one-time copy a first play of an MKV waits for. */
  getStreamProgress: (clipId: string) =>
    request<{ preparing: boolean; percent: number | null }>(
      `/api/clips/${encodeURIComponent(clipId)}/stream/progress`,
    ),
  importClipPath: (filePath: string, title?: string) =>
    request<{ clip: ClipRecord }>('/api/clips/import-path', {
      method: 'POST',
      body: JSON.stringify({ filePath, title }),
    }),
  scanClipAudio: (clipId: string) =>
    request<{
      clipId: string;
      status: string;
      markersAdded: number;
      counts?: { laugh: number; rage: number; hype: number };
      peaks?: number[];
      detail?: string;
    }>(`/api/clips/${encodeURIComponent(clipId)}/scan-audio`, { method: 'POST' }),
  getClipWaveform: (clipId: string) =>
    request<{ clipId: string; peaks: number[] }>(`/api/clips/${encodeURIComponent(clipId)}/waveform`),
  getRecordingFormat: () => request<{ format: 'mkv' | 'mp4' }>('/api/capture/recording-format'),
  setRecordingFormat: (format: 'mkv' | 'mp4') =>
    request<{
      ok: boolean;
      format: 'mkv' | 'mp4';
      appliedToObs: boolean;
      obsValue?: string;
      note?: string;
    }>('/api/capture/recording-format', {
      method: 'POST',
      body: JSON.stringify({ format }),
    }),
  convertClip: (body: {
    matchId: string;
    clipId?: string;
    targetFormat: 'mp4' | 'mkv' | 'mov';
    replaceOriginal?: boolean;
  }) =>
    request<{
      ok: boolean;
      matchId: string;
      clipId: string;
      format: 'mp4' | 'mkv' | 'mov';
      sourcePath: string;
      outputPath: string;
      folder: string;
      sizeBytes: number;
      elapsedMs: number;
      usedFallback: boolean;
      replaced: boolean;
      originalDeleted: boolean;
    }>('/api/media/convert', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  /** True while a conversion waits for a game to close. */
  isConversionWaiting: (matchId: string) =>
    request<{ waiting: boolean }>(`/api/media/convert/${encodeURIComponent(matchId)}`),
  cancelWaitingConversion: (matchId: string) =>
    request<{ cancelled: boolean }>(`/api/media/convert/${encodeURIComponent(matchId)}/cancel`, { method: 'POST' }),
  getVideoSettings: () =>
    request<{
      baseWidth: number;
      baseHeight: number;
      outputWidth: number;
      outputHeight: number;
      fps: number;
      /** The quality that is really set in OBS. */
      qualityPreset?: 'compact' | 'balanced' | 'high' | 'ultra_light_0fps';
    }>('/api/capture/video-settings'),
  /** Send either the quality alone, or width, height and fps together. What is left out stays as it is. */
  setVideoSettings: (body: {
    outputWidth?: number;
    outputHeight?: number;
    fps?: number;
    qualityPreset?: 'compact' | 'balanced' | 'high' | 'ultra_light_0fps';
  }) =>
    request<{
      ok: boolean;
      video: { outputWidth: number; outputHeight: number; fps: number; qualityPreset?: string };
    }>('/api/capture/video-settings', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getMatchDetector: () => request<{ matchDetector: MatchDetectorStatus }>('/api/capture/match-detector'),
  setMatchDetector: (enabled: boolean) =>
    request<{ matchDetector: MatchDetectorStatus }>('/api/capture/match-detector', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),
  getSetupCheck: () => request<SetupCheckResponse>('/api/system/setup-check'),
  reconnectObs: () =>
    request<{ ok: boolean; connected?: boolean; message?: string; error?: string; status?: CaptureStatus }>(
      '/api/system/reconnect-obs',
      { method: 'POST' },
    ),
  installObsProfile: () =>
    request<{ ok: boolean; profileName: string; copied: string[] }>('/api/system/install-obs-profile', {
      method: 'POST',
    }),
  getFpsGuard: (refresh = false) =>
    request<{ fpsGuard: FpsGuardReport }>(`/api/system/fps-guard${refresh ? '?refresh=1' : ''}`),
  /** Changes OBS files. Call it only after the user agreed to the list of changes. */
  optimizeFpsGuard: () =>
    request<{ ok: boolean; actions: string[]; fpsGuard: FpsGuardReport }>('/api/system/fps-guard/optimize', {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    }),
  /** Only answers what Optimize would change. Nothing is written. */
  previewFpsGuardOptimize: () =>
    request<{ ok: boolean; plannedChanges: string[] }>('/api/system/fps-guard/optimize', {
      method: 'POST',
      body: JSON.stringify({ dryRun: true }),
    }),
  /** Puts back the OBS files from before the last FPS Guard Optimize. */
  undoFpsGuard: () =>
    request<{ ok: boolean; message?: string }>('/api/system/fps-guard/undo', { method: 'POST' }),
  getFpsSessions: (limit = 20) =>
    request<{ sessions: FpsSessionRecord[] }>(`/api/system/fps-sessions?limit=${limit}`),
  getPerfLogs: () =>
    request<{ available: boolean; summary: PerfLogSummary }>('/api/system/perf-logs'),
  getGameConfigAudit: () => request<GameConfigAuditResponse>('/api/system/game-config-audit'),
  getWidgetPrefs: () => request<{ prefs: WidgetPrefs }>('/api/system/widget-prefs'),
  updateWidgetPrefs: (patch: Partial<WidgetPrefs>) =>
    request<{ prefs: WidgetPrefs }>('/api/system/widget-prefs', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  // Sessions, clips, markers, scanner
  getSessions: (params?: { game?: GameId; limit?: number }) => {
    const q = new URLSearchParams();
    if (params?.game) q.set('game', params.game);
    if (params?.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return request<{ sessions: SessionRecord[] }>(`/api/sessions${qs ? `?${qs}` : ''}`);
  },
  getClips: (params?: {
    game?: GameId;
    sessionId?: string;
    sourceType?: ClipSourceType;
    pinned?: boolean;
    limit?: number;
  }) => {
    const q = new URLSearchParams();
    if (params?.game) q.set('game', params.game);
    if (params?.sessionId) q.set('sessionId', params.sessionId);
    if (params?.sourceType) q.set('sourceType', params.sourceType);
    if (params?.pinned !== undefined) q.set('pinned', String(params.pinned));
    if (params?.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return request<{ clips: ClipRecord[] }>(`/api/clips${qs ? `?${qs}` : ''}`);
  },
  getClip: (id: string) =>
    request<{ clip: ClipRecord; markers: MarkerRecord[]; exports: ExportRecord[] }>(
      `/api/clips/${encodeURIComponent(id)}`,
    ),
  /** Refused with an error whose `code` is 'recording', 'file_locked' or 'protected' (ask again, then confirmProtected). */
  deleteClip: (id: string, deleteFile = false, confirmProtected = false) =>
    request<{ deleted: boolean; id: string; fileDeleted: boolean; fileKept: boolean }>(
      `/api/clips/${encodeURIComponent(id)}?deleteFile=${deleteFile}${confirmProtected ? '&confirmProtected=true' : ''}`,
      { method: 'DELETE' },
    ),
  renameClip: (id: string, title: string) =>
    request<{ clip: ClipRecord }>(`/api/clips/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  togglePinClip: (id: string, pinned?: boolean) =>
    request<{ clip: ClipRecord }>(`/api/clips/${encodeURIComponent(id)}/pin`, {
      method: 'PATCH',
      body: JSON.stringify(pinned !== undefined ? { pinned } : {}),
    }),
  /** The player watched it: only then may the library suggest deleting it. */
  markClipViewed: (id: string) =>
    request<{ clip: ClipRecord }>(`/api/clips/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ viewed: true }),
    }),
  updateClipTags: (id: string, tags: string[]) =>
    request<{ clip: ClipRecord }>(`/api/clips/${encodeURIComponent(id)}/tags`, {
      method: 'PATCH',
      body: JSON.stringify({ tags }),
    }),
  createMarker: (
    clipId: string,
    body: {
      timestampSec: number;
      kind: MarkerKind;
      label: string;
      confidence?: number;
      source?: MarkerSource;
    },
  ) =>
    request<{ marker: MarkerRecord }>(`/api/clips/${encodeURIComponent(clipId)}/markers`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteMarker: (clipId: string, markerId: string) =>
    request<{ deleted: boolean; id: string }>(
      `/api/clips/${encodeURIComponent(clipId)}/markers/${encodeURIComponent(markerId)}`,
      { method: 'DELETE' },
    ),
  scanClip: async (
    clipId: string,
    opts?: { playerName?: string; highlightMode?: ScannerHighlightMode },
  ): Promise<ScanClipResult> => {
    // Handles both 200 (COMPLETED) and 202 (DEFERRED_GAME_ACTIVE) cleanly
    const res = await fetchFromEngine(`/api/clips/${encodeURIComponent(clipId)}/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts ?? {}),
    });
    const data = (await res.json()) as ScanClipResult & { error?: string };
    if (!res.ok && res.status !== 202) {
      throw new Error(data.detail || data.error || `Scan failed (${res.status})`);
    }
    return data;
  },
  getFilmstripMeta: async (clipId: string, tiles?: number): Promise<FilmstripArtifactMeta> => {
    const qs = tiles ? `?meta=1&tiles=${encodeURIComponent(String(tiles))}` : '?meta=1';
    const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/filmstrip${qs}`);
    const data = (await res.json().catch(() => null)) as FilmstripArtifactMeta | null;
    if (data && data.status) return data;
    return {
      status: res.status === 404 ? 'SOURCE_MISSING' : res.status === 503 ? 'FFMPEG_UNAVAILABLE' : 'FAILED',
      clipId,
      idleOnlyEnforced: true,
      tileCount: 12,
      tileWidth: 160,
      tileHeight: 90,
      durationSec: 60,
      cached: false,
      detail: `Filmstrip unavailable (HTTP ${res.status})`,
    };
  },
  getProxyMeta: async (clipId: string): Promise<ProxyArtifactMeta> => {
    const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/proxy?meta=1`);
    const data = (await res.json().catch(() => null)) as ProxyArtifactMeta | null;
    if (data && data.status) return data;
    return {
      status: res.status === 404 ? 'SOURCE_MISSING' : res.status === 503 ? 'FFMPEG_UNAVAILABLE' : 'FAILED',
      clipId,
      idleOnlyEnforced: true,
      cached: false,
      detail: `H.264 preview proxy unavailable (HTTP ${res.status})`,
    };
  },
  checkAudioStemAvailable: async (clipId: string, track: 2 | 3 | 4): Promise<boolean> => {
    try {
      const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/audio/${track}`, {
        method: 'GET',
        headers: { Range: 'bytes=0-1' },
      });
      return res.status === 200 || res.status === 206;
    } catch {
      return false;
    }
  },

  // Exports
  planExport: (body: {
    durationSec: number;
    targetMb: number;
    audioKbps?: number;
    sourceWidth?: number;
    sourceHeight?: number;
    sourceFps?: number;
  }) =>
    request<SmartDiscordPlan>('/api/exports/plan', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listExports: (clipId?: string) => {
    const qs = clipId ? `?clipId=${encodeURIComponent(clipId)}` : '';
    return request<{ exports: ExportRecord[] }>(`/api/exports${qs}`);
  },
  createExport: (body: {
    clipId: string;
    preset: ExportPreset;
    startSec?: number;
    endSec?: number;
    targetMb?: number;
    killfeedZoom?: boolean;
    hudRemix?: boolean;
    watermarkText?: string;
    audioMix?: AudioMixConfig;
    micCleanup?: {
      windCut90Hz?: boolean;
      fanDenoise?: boolean;
      noiseGate?: boolean;
      normalize?: boolean;
    };
    audioPreset?: 'gameplay_only' | 'game_and_mic' | 'full_squad';
    webcamOverlay?: {
      sidecarId: string;
      corner?: 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';
      widthPct?: number;
      shape?: 'rounded' | 'circle' | 'rect';
      mirrorHorizontal?: boolean;
    };
  }) =>
    request<{ export: ExportRecord; plan: SmartDiscordPlan | null; ffmpegAvailable: boolean }>(
      '/api/exports',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  copyExportToClipboard: (exportId: string) =>
    request<{ copied: boolean; outputPath?: string; error?: string }>(
      `/api/exports/${encodeURIComponent(exportId)}/copy-clipboard`,
      { method: 'POST' },
    ),
  previewExportCommand: (body: {
    clipId: string;
    preset: ExportPreset;
    startSec?: number;
    endSec?: number;
    targetMb?: number;
    killfeedZoom?: boolean;
    hudRemix?: boolean;
    watermarkText?: string;
    audioMix?: AudioMixConfig;
    micCleanup?: {
      windCut90Hz?: boolean;
      fanDenoise?: boolean;
      noiseGate?: boolean;
      normalize?: boolean;
    };
    audioPreset?: 'gameplay_only' | 'game_and_mic' | 'full_squad';
    webcamOverlay?: {
      sidecarId: string;
      corner?: 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';
      widthPct?: number;
      shape?: 'rounded' | 'circle' | 'rect';
      mirrorHorizontal?: boolean;
    };
  }) =>
    request<{ ffmpegArgs: string[]; ffmpegCommand: string; plan: SmartDiscordPlan | null }>(
      '/api/exports/preview-command',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  planMontage: (body: {
    title?: string;
    segments: MontageSegmentInput[];
    preset: MontagePreset;
    crossfade?: boolean;
    crossfadeDurationSec?: number;
    audioMix?: AudioMixConfig;
  }) =>
    request<{
      plan: MontagePlan;
      segments: ResolvedMontageSegment[];
      ffmpegAvailable: boolean;
    }>('/api/exports/montage/plan', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createMontage: (body: {
    title?: string;
    titleText?: string;
    music?: { id: string; volume: number; game: number };
    segments: MontageSegmentInput[];
    preset: MontagePreset;
    crossfade?: boolean;
    crossfadeDurationSec?: number;
    audioMix?: AudioMixConfig;
    dryRun?: boolean;
  }) =>
    request<{
      export: ExportRecord;
      plan: MontagePlan;
      segments: ResolvedMontageSegment[];
      ffmpegAvailable: boolean;
    }>('/api/exports/montage', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getPreflight: (refresh = false) =>
    request<{ preflight: PreflightReport }>(
      `/api/system/preflight${refresh ? '?refresh=1' : ''}`,
    ),
  exportDiagnostics: () =>
    request<DiagnosticsExportResult>('/api/system/diagnostics/export', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  generateNtfyTopic: () =>
    request<{ ok: boolean; topic: string; url: string; settings: ZeroFrameSettings }>(
      '/api/alerts/generate-ntfy',
      { method: 'POST', body: JSON.stringify({}) },
    ),
  updateAlertChannels: (body: {
    enabled?: boolean;
    ntfyEnabled?: boolean;
    discordEnabled?: boolean;
    /** Mutes phone and Discord until ZeroFrame is closed (false ends the mute). Changes no saved setting. */
    muteSession?: boolean;
  }) =>
    request<{
      ok: boolean;
      alertChannels: {
        sessionMuted?: boolean;
        enabled: boolean;
        ntfyEnabled: boolean;
        ntfyConfigured: boolean;
        discordEnabled: boolean;
        discordConfigured: boolean;
      };
      settings: ZeroFrameSettings;
    }>('/api/alerts/channels', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  testQueueAlert: (body: {
    channel?: 'all' | 'local' | 'ntfy' | 'discord';
    ntfyUrl?: string;
    ntfyToken?: string;
    discordWebhookUrl?: string;
    playChime?: boolean;
  }) =>
    request<QueueAlertTestResponse>('/api/alerts/test', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  launchObs: (opts?: { minimizeToTray?: boolean }) =>
    request<{ ok: boolean; launched?: string; error?: string }>('/api/system/launch-obs', {
      method: 'POST',
      body: JSON.stringify(opts ?? {}),
    }),
  installObs: () =>
    request<{ ok: boolean; method: 'winget' | 'browser' | 'already_installed'; downloadUrl?: string; message?: string }>(
      '/api/system/install-obs',
      { method: 'POST', body: '{}' },
    ),
  launchRtss: () => request<{ ok: boolean; launched?: string; error?: string }>('/api/system/launch-rtss', { method: 'POST', body: '{}' }),
  getFpsOptimizer: (refresh = false) =>
    request<{ optimizer: FpsOptimizerReport }>(`/api/system/fps-optimizer${refresh ? '?refresh=1' : ''}`),
  applyFpsOptimizations: (body?: { ids?: string[]; includeGameInis?: boolean }) =>
    request<{
      ok: boolean;
      applied: string[];
      failed?: Array<{ id: string; message: string }>;
      report: FpsOptimizerReport;
    }>('/api/system/fps-optimizer/apply', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  rollbackFpsOptimizations: () =>
    request<{ ok: boolean; message: string; report: FpsOptimizerReport }>('/api/system/fps-optimizer/rollback', {
      method: 'POST',
      body: '{}',
    }),
  checkUpdates: (refresh = false) =>
    request<{ update: ReleaseUpdateInfo }>(`/api/system/updates${refresh ? '?refresh=1' : ''}`),
  downloadUpdate: () =>
    request<UpdateDownloadResult>('/api/system/updates/download', { method: 'POST', body: '{}' }),
  /** How far the running update download is; null while none runs. */
  getUpdateDownloadProgress: () =>
    request<{ progress: { receivedBytes: number; totalBytes: number | null } | null }>('/api/system/updates/download'),

  // Native Graduated Features: Death Reel, Tilt Stop-Loss, Player Telestrator & Coach Tags, Weekly Recap
  planDeathReel: (body: {
    matchId: string;
    selectedMarkerIds?: string[];
    maxDurationSec?: number;
    allowLonger?: boolean;
    previewOnly?: boolean;
  }) =>
    request<{
      reel: DeathReelRecord;
      plan: DeathReelPlan;
      candidates: DeathReelCandidate[];
      filteredOutCount: number;
    }>('/api/lab/death-court/plan', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listDeathReels: (matchId: string) =>
    request<{ reels: DeathReelRecord[] }>(
      `/api/lab/death-court/reels?matchId=${encodeURIComponent(matchId)}`,
    ),
  renderDeathReelAsync: (body: { matchId: string; reelId?: string }) =>
    request<{ accepted: boolean; job: LabAsyncJob; reel: DeathReelRecord }>(
      '/api/lab/death-court/render?async=1',
      {
        method: 'POST',
        body: JSON.stringify({ ...body, async: true }),
      },
    ),
  copyDeathReelToClipboard: (reelId: string) =>
    request<{ copied: boolean; outputPath?: string; error?: string }>(
      `/api/lab/death-court/${encodeURIComponent(reelId)}/copy-clipboard`,
      { method: 'POST' },
    ),
  getLabJob: (jobId: string) =>
    request<{ job: LabAsyncJob }>(`/api/lab/jobs/${encodeURIComponent(jobId)}`),
  cancelLabJob: (jobId: string) =>
    request<{ ok: boolean; id: string }>(`/api/lab/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
    }),
  getTiltSummary: (game?: GameId) =>
    request<WarRoomTiltResponse>(
      `/api/lab/war-room/summary${game ? `?game=${encodeURIComponent(game)}` : ''}`,
    ),
  listCoachAnnotations: (clipId: string) =>
    request<{ annotations: CoachAnnotationRecord[] }>(
      `/api/lab/coach/annotations?clip_id=${encodeURIComponent(clipId)}`,
    ),
  createCoachAnnotation: (body: {
    clip_id: string;
    match_id?: string | null;
    timestamp_sec: number;
    duration_sec?: number;
    kind: 'stroke' | 'arrow' | 'circle' | 'box' | 'text';
    color: string;
    label?: string;
    points: CoachNormPoint[];
  }) =>
    request<{ annotation: CoachAnnotationRecord }>('/api/lab/coach/annotations', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteCoachAnnotation: (id: string) =>
    request<{ ok: boolean }>(`/api/lab/coach/annotations/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  listCoachTags: (clipId: string) =>
    request<{ presets: string[]; tags: CoachTagRecord[] }>(
      `/api/lab/coach/tags?clip_id=${encodeURIComponent(clipId)}`,
    ),
  /** The notes of all matches, for the review. */
  listAllCoachTags: () => request<{ tags: CoachTagRecord[] }>('/api/lab/coach/tags?limit=20000'),
  updateCoachTag: (id: string, patch: { tag?: string; note?: string }) =>
    request<{ tag: CoachTagRecord }>(`/api/lab/coach/tags/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  createCoachTag: (body: {
    clip_id: string;
    match_id?: string | null;
    game: string;
    map_name?: string | null;
    hero_or_agent?: string | null;
    timestamp_sec: number;
    tag: string;
    note?: string;
  }) =>
    request<{ tag: CoachTagRecord }>('/api/lab/coach/tags', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteCoachTag: (id: string) =>
    request<{ ok: boolean }>(`/api/lab/coach/tags/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  getWeeklyRecap: (days = 7) =>
    request<{ wrapped: WeeklyRecapData }>(`/api/lab/squad-wrapped/weekly?days=${days}`),
  /** Without webhookUrl the server posts to the saved Discord address. */
  postWeeklyRecapDiscord: (body: { webhookUrl?: string; days?: number }) =>
    request<{ ok: boolean; status: number; wrapped: WeeklyRecapData }>(
      '/api/lab/squad-wrapped/post-discord',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  /** Active browser links made on this PC for the connected Squad Hub. */
  listSquadShareLinks: () =>
    request<{ shares: { url: string; share: import('./squadApi').ShareLink }[] }>('/api/squad/client/shares'),
  /** Go online again with the saved Squad Hub access (after Disconnect). */
  reconnectSquadHub: () =>
    request<import('./squadApi').SquadStatusDto>('/api/squad/client/reconnect', { method: 'POST' }),
  getMatchReelsOverview: (matchId: string) =>
    request<import('./types').MatchReelsOverview>(
      `/api/lab/match-reels/overview?matchId=${encodeURIComponent(matchId)}`,
    ),
  listMatchReels: (matchId: string, mode?: import('./types').MatchReelMode) =>
    request<{ reels: import('./types').MatchReelRecord[] }>(
      `/api/lab/match-reels/list?matchId=${encodeURIComponent(matchId)}${mode ? `&mode=${encodeURIComponent(mode)}` : ''}`,
    ),
  planMatchReel: (body: {
    matchId: string;
    mode: import('./types').MatchReelMode;
    selectedMarkerIds?: string[];
    format?: import('./types').MatchReelFormat;
    audioMode?: import('./types').MatchReelAudioMode;
    includeDiscordAudio?: boolean;
    allowLonger?: boolean;
    previewOnly?: boolean;
  }) =>
    request<{
      plan: import('./types').MatchReelPlan;
      candidates: import('./types').MatchReelCandidate[];
      reel: import('./types').MatchReelRecord | null;
    }>('/api/lab/match-reels/plan', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  renderMatchReelAsync: (reelId: string) =>
    request<{ accepted: boolean; job: LabAsyncJob; reel: import('./types').MatchReelRecord }>(
      '/api/lab/match-reels/render',
      {
        method: 'POST',
        body: JSON.stringify({ reelId, async: true }),
      },
    ),
  copyMatchReelToClipboard: (reelId: string) =>
    request<{ copied: boolean; outputPath?: string; error?: string }>(
      `/api/lab/match-reels/${encodeURIComponent(reelId)}/copy-clipboard`,
      { method: 'POST' },
    ),
};

/** PATCH a match's Hero/Agent/Build and score summary (`null` clears a field; omitted = unchanged). */
export function updateMatchMeta(
  matchId: string,
  meta: { heroOrAgent?: string | null; scoreSummary?: string | null },
) {
  return api.updateMatchMeta(matchId, meta);
}

// ─── Universal Capture (manual recording for any app / fullscreen game) ─────────

export type UniversalCaptureMode = 'focused_window' | 'specific_window' | 'display_fullscreen';
export type UniversalCaptureMethod = 'wgc' | 'display';

export interface CapturableWindow {
  hwnd: string;
  title: string;
  processName: string;
  pid?: number;
  isFullscreen?: boolean;
  isBorderless?: boolean;
  isFocused?: boolean;
  monitorIndex?: number;
  width?: number;
  height?: number;
}

export interface CustomGameProfile {
  processName: string;
  displayName: string;
  captureMethod: UniversalCaptureMethod;
  mode?: UniversalCaptureMode;
  autoStopOnExit?: boolean;
  createdAt?: string;
  lastUsedAt?: string;
}

export interface UniversalBookmark {
  id: string;
  label: string;
  offsetSec: number;
  createdAt: string;
}

export interface UniversalSessionSummary {
  sessionId: string;
  durationSec: number;
  /** False when OBS never recorded during this session. */
  recorded: boolean;
  /** Name of the recorded file; null when unknown or nothing was recorded. */
  savedFile: string | null;
}

export interface UniversalSessionStatus {
  active: boolean;
  /** True only when OBS really started recording for this session. */
  recording?: boolean;
  targetProcess?: string | null;
  targetTitle?: string | null;
  captureMethod?: UniversalCaptureMethod | null;
  sessionId?: string | null;
  label?: string | null;
  mode?: UniversalCaptureMode | null;
  method?: UniversalCaptureMethod | null;
  target?: CapturableWindow | null;
  startedAt?: string | null;
  elapsedSec?: number;
  autoStopOnExit?: boolean;
  bookmarks?: UniversalBookmark[];
  customProfiles?: CustomGameProfile[];
  outputPath?: string | null;
  lastError?: string | null;
}

export interface StartUniversalCaptureOptions {
  mode: UniversalCaptureMode;
  method: UniversalCaptureMethod;
  hwnd?: string;
  processName?: string;
  /** OBS monitor_id for Full Display (omit = primary display). */
  monitorId?: string;
  label?: string;
  autoStopOnExit?: boolean;
}

const UNIVERSAL_BASE = '/api/capture/universal';

export interface CaptureDisplay {
  id: string;
  name: string;
  primary: boolean;
}

/** Displays OBS can capture for Full Display recording (primary first). */
export function getCaptureDisplays() {
  return request<{ displays: CaptureDisplay[] }>('/api/capture/displays');
}

/** URL of a live JPEG of what OBS is recording (`program`) or of the webcam. 204 = no frame. */
export function capturePreviewUrl(target: 'program' | 'webcam', width = 640, nonce = Date.now()) {
  if (target === 'webcam') return `/api/capture/av/webcam/preview?width=${width}&t=${nonce}`;
  return `/api/capture/preview?target=${target}&width=${width}&t=${nonce}`;
}

export function listUniversalWindows() {
  return request<{ windows: CapturableWindow[] }>(`${UNIVERSAL_BASE}/windows`);
}

export function getUniversalCaptureStatus() {
  return request<UniversalSessionStatus>(`${UNIVERSAL_BASE}/status`);
}

export function startUniversalCapture(opts: StartUniversalCaptureOptions) {
  return request<UniversalSessionStatus>(`${UNIVERSAL_BASE}/start`, {
    method: 'POST',
    // The controller reads `captureMethod`; keep `method` for older controllers.
    body: JSON.stringify({ ...opts, captureMethod: opts.method }),
  });
}

export function stopUniversalCapture() {
  return request<{ summary: UniversalSessionSummary }>(`${UNIVERSAL_BASE}/stop`, {
    method: 'POST',
  });
}

export function addUniversalBookmark(label?: string) {
  return request<{ bookmark: UniversalBookmark }>(`${UNIVERSAL_BASE}/bookmark`, {
    method: 'POST',
    body: JSON.stringify(label ? { label } : {}),
  });
}

export function saveCustomGameProfile(profile: CustomGameProfile) {
  return request<{ profiles: CustomGameProfile[] }>(`${UNIVERSAL_BASE}/profiles`, {
    method: 'POST',
    body: JSON.stringify(profile),
  });
}

export function deleteCustomGameProfile(processName: string) {
  return request<{ profiles: CustomGameProfile[] }>(
    `${UNIVERSAL_BASE}/profiles/${encodeURIComponent(processName)}`,
    { method: 'DELETE' },
  );
}

// ─── Windows Launch & Auto-Start Integration ────────────────────────────────

/**
 * Exact JSON contract of GET/POST /api/system/windows-integration
 * (controller/src/services/windowsIntegration.ts `WindowsIntegrationStatus`). Keys are asserted 1:1 in
 * controller/test/windows-and-fps-ai.test.ts — do not rename one side only.
 */
export interface WindowsIntegrationStatus {
  platform: string;
  /** False when the host is not Windows (OS toggles are refused). */
  supported: boolean;
  /** Resolved executable the shortcuts / Run key point at. */
  exePath: string;
  /** Launch ZeroFrame when the user signs into Windows (HKCU Run key). */
  startWithWindows: boolean;
  startMenuShortcut: boolean;
  desktopShortcut: boolean;
  /** Arm capture automatically when a supported or custom game launches. */
  autoStartWithGames: boolean;
  startMenuShortcutPath: string | null;
  /** Real (OneDrive-aware) Desktop shortcut path. */
  desktopShortcutPath: string | null;
  /** Client-side only: set when a POST partially failed (controller returned 500 with `status`). */
  lastError?: string | null;
}

/** POST body: any subset of these exact keys (controller rejects unknown-only bodies with 400). */
export interface WindowsIntegrationPatch {
  startWithWindows?: boolean;
  startMenuShortcut?: boolean;
  desktopShortcut?: boolean;
  autoStartWithGames?: boolean;
}

export const WINDOWS_INTEGRATION_URL = '/api/system/windows-integration';

export function getWindowsIntegration() {
  return request<WindowsIntegrationStatus>(WINDOWS_INTEGRATION_URL);
}

export async function updateWindowsIntegration(patch: WindowsIntegrationPatch): Promise<WindowsIntegrationStatus> {
  const res = await fetchFromEngine(WINDOWS_INTEGRATION_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { error: text };
  }
  if (res.ok) return parsed as WindowsIntegrationStatus;
  const body = (parsed ?? {}) as {
    error?: string;
    status?: WindowsIntegrationStatus;
    failures?: Array<{ toggle: string; error: string }>;
  };
  // Partial failure: controller still returns the fresh status — surface it with the error instead of throwing it away.
  if (body.status && typeof body.status === 'object') {
    const detail = body.failures?.map((f) => `${f.toggle}: ${f.error}`).join('; ');
    return { ...body.status, lastError: detail || body.error || `HTTP ${res.status}` };
  }
  throw new Error(body.error || `HTTP ${res.status}`);
}

// ─── FPS Optimization AI Diagnostic Pack ────────────────────────────────────
// Exact JSON contract of GET /api/diagnostics/fps-ai-pack (controller/src/services/fpsAiDiagnostics.ts).

export type FpsAiOpportunitySeverity = 'high' | 'medium' | 'low';

export interface FpsAiOpportunity {
  area: string;
  severity: FpsAiOpportunitySeverity;
  finding: string;
  exploitIdea: string;
}

export interface FpsAiPcSpecs {
  cpuModel: string | null;
  cpuCores: number | null;
  cpuThreads: number | null;
  totalRamGb: number | null;
  osName: string | null;
  osRelease: string | null;
  windowsBuild: string | null;
  windowsDisplayVersion: string | null;
  gpuName: string | null;
  gpuVramGb: number | null;
  gpuDriverVersion: string | null;
  displayRefreshHz: number | null;
  displayResolution: string | null;
  powerPlan: string | null;
  hagsEnabled: boolean | null;
  gameModeEnabled: boolean | null;
  probeState: 'probed' | 'cached' | 'deferred_game_active' | 'unavailable';
  probeError: string | null;
}

export interface FpsAiGameMetrics {
  game: string;
  sessionCount: number;
  avgFps: number;
  avgLow1PctFps: number;
  lowToAvgRatio: number;
  frameTimeSpikeSessions: number;
  avgRecordingDeltaPct: number | null;
  avgObsRenderLagPct: number;
  totalSampledSec: number;
}

export interface FpsAiDiagnosticPack {
  schema: 'zeroframe.fps-ai-pack/v1';
  generatedAt: string;
  specs: FpsAiPcSpecs;
  metrics: {
    totalSessions: number;
    games: FpsAiGameMetrics[];
    definitions: Record<string, string>;
  };
  opportunities: FpsAiOpportunity[];
}

export interface FpsAiPackResponse {
  pack: FpsAiDiagnosticPack;
  /** Ready-to-paste prompt for ChatGPT / Claude / Gemini. */
  markdownPrompt: string;
  filename: string;
}

export const FPS_AI_PACK_URL = '/api/diagnostics/fps-ai-pack';

export function getFpsAiDiagnosticsPack() {
  return request<FpsAiPackResponse>(FPS_AI_PACK_URL);
}

export function fpsAiPackDownloadUrl(format: 'md' | 'json') {
  return `${FPS_AI_PACK_URL}?download=1&format=${format}`;
}

// ── Diagnostic Watch ("Monitor Next Match / Session") ──
export type DiagnosticWatchGame = 'overwatch2' | 'the_finals' | 'valorant';
export type DiagnosticWatchScope = 'next_match' | 'next_session';
export type DiagnosticWatchVerdictKind = 'fixable_culprits' | 'hardware_ceiling' | 'mixed' | 'clean_capture' | 'insufficient_evidence';

export interface DiagnosticWatchStatus {
  state: 'idle' | 'armed' | 'recording' | 'analyzing' | string;
  game?: DiagnosticWatchGame | null;
  scope?: DiagnosticWatchScope | null;
  armedAt?: string | null;
  message?: string | null;
  lastReportId?: string | null;
}

export interface DiagnosticWatchReportSummary {
  id: string;
  createdAt: string;
  game?: DiagnosticWatchGame | string | null;
  scope?: DiagnosticWatchScope | string | null;
  verdict?: DiagnosticWatchVerdictKind | string | null;
  confidence?: 'low' | 'medium' | 'high' | string | null;
  headline?: string | null;
  avgFps?: number | null;
}

export interface DiagnosticWatchCulprit {
  id?: string;
  title: string;
  severity?: 'high' | 'medium' | 'low' | string;
  observed?: string | null;
  action?: string | null;
  retest?: string | null;
}

export interface DiagnosticWatchSpike {
  atSec?: number | null;
  fps?: number | null;
  durationMs?: number | null;
  processes?: string[] | null;
  note?: string | null;
}

export interface DiagnosticWatchPart {
  id: string;
  label: string;
  seconds: number;
  usualFps: number;
  lowFps: number;
  drops: number;
}

export interface DiagnosticWatchReport extends DiagnosticWatchReportSummary {
  explanation?: string | null;
  summary?: {
    avgFps?: number | null;
    onePercentLowFps?: number | null;
    recordingPenaltyPct?: number | null;
    obsRenderLagPct?: number | null;
    obsEncodeLagPct?: number | null;
    displayHz?: number | null;
  } | null;
  culprits?: DiagnosticWatchCulprit[] | null;
  hardwareCeiling?: {
    cpu?: string | null;
    gpu?: string | null;
    evidence?: string[] | null;
    missingSensors?: string[] | null;
  } | null;
  spikes?: DiagnosticWatchSpike[] | null;
  /** v9.0.2: the same game with and without recording. */
  parts?: DiagnosticWatchPart[] | null;
  comparison?: string | null;
  aiPrompt?: string | null;
}

export function getDiagnosticWatchStatus() {
  return request<DiagnosticWatchStatus>('/api/diagnostic-watch/status');
}

export function armDiagnosticWatch(opts: { game: DiagnosticWatchGame; scope: DiagnosticWatchScope }) {
  return request<DiagnosticWatchStatus>('/api/diagnostic-watch/arm', { method: 'POST', body: JSON.stringify(opts) });
}

export function cancelDiagnosticWatch() {
  return request<DiagnosticWatchStatus>('/api/diagnostic-watch/cancel', { method: 'POST', body: '{}' });
}

function mapVerdictKind(k: unknown): DiagnosticWatchVerdictKind | null {
  if (k === 'fixable' || k === 'fixable_culprits') return 'fixable_culprits';
  if (k === 'hardware_ceiling') return 'hardware_ceiling';
  if (k === 'mixed') return 'mixed';
  if (k === 'clean_capture') return 'clean_capture';
  if (k === 'unknown' || k === 'insufficient_evidence') return 'insufficient_evidence';
  return null;
}

export async function listDiagnosticWatchReports(): Promise<{ reports: DiagnosticWatchReportSummary[] }> {
  const raw = await request<{ reports?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>('/api/diagnostic-watch/reports');
  const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.reports) ? raw.reports : [];
  return {
    reports: arr.map((r) => ({
      id: String(r.id ?? r.watchId ?? ''),
      game: (r.game ?? r.armedForGame) as DiagnosticWatchGame | undefined,
      scope: r.scope as DiagnosticWatchScope | undefined,
      createdAt: String(r.createdAt ?? r.endedAt ?? r.startedAt ?? ''),
      verdict: mapVerdictKind(r.verdict ?? r.verdictKind),
      confidence: (r.confidence ?? null) as string | null,
      headline: (r.headline ?? null) as string | null,
      avgFps: (r.avgFps ?? null) as number | null,
    })),
  };
}

export async function getDiagnosticWatchReport(id: string): Promise<DiagnosticWatchReport> {
  const r = await request<Record<string, unknown>>(`/api/diagnostic-watch/reports/${encodeURIComponent(id)}`);
  // Normalize controller DiagnosticWatchReport (schemaVersion 1) into the UI shape
  if (r && typeof r.verdict === 'object' && r.verdict !== null) {
    const v = r.verdict as Record<string, unknown>;
    const perf = (r.performance ?? {}) as Record<string, unknown>;
    const hw = (r.hardware ?? {}) as Record<string, unknown>;
    const findings = Array.isArray(r.findings) ? (r.findings as Array<Record<string, unknown>>) : [];
    const spikesObj = (r.spikes ?? {}) as { events?: Array<Record<string, unknown>> };
    const spikeEvents = Array.isArray(spikesObj.events) ? spikesObj.events : [];
    return {
      id: String(r.watchId ?? r.id ?? id),
      game: (r.armedForGame ?? r.game) as DiagnosticWatchGame | undefined,
      scope: r.scope as DiagnosticWatchScope | undefined,
      createdAt: String(r.endedAt ?? r.startedAt ?? r.armedAt ?? ''),
      verdict: mapVerdictKind(v.kind),
      confidence: (v.confidence ?? null) as string | null,
      headline: (v.headline ?? null) as string | null,
      explanation: (v.explanation ?? null) as string | null,
      summary: {
        avgFps: (perf.avgFps ?? null) as number | null,
        onePercentLowFps: (perf.low1PctFps ?? perf.onePercentLowFps ?? null) as number | null,
        recordingPenaltyPct: (perf.recordingFpsPenaltyPct ?? null) as number | null,
        obsRenderLagPct: (perf.obsRenderLagPct ?? null) as number | null,
        obsEncodeLagPct: (perf.obsEncodeLagPct ?? null) as number | null,
        displayHz: (hw.displayRefreshHz ?? hw.refreshHz ?? null) as number | null,
      },
      parts: Array.isArray(r.parts) ? (r.parts as DiagnosticWatchPart[]) : null,
      comparison: (r.comparison ?? null) as string | null,
      culprits: findings.map((f) => ({
        id: String(f.id ?? f.ruleId ?? ''),
        title: String(f.title ?? f.ruleId ?? 'Finding'),
        severity: (f.severity ?? 'medium') as string,
        observed: (f.observed ?? f.detail ?? null) as string | null,
        action: (f.action ?? f.recommendation ?? null) as string | null,
        retest: (f.retest ?? f.verification ?? null) as string | null,
      })),
      hardwareCeiling: {
        cpu: (hw.cpu ?? hw.cpuModel ?? null) as string | null,
        gpu: (hw.gpu ?? hw.gpuModel ?? null) as string | null,
        evidence: Array.isArray(v.evidence) ? (v.evidence as string[]) : null,
        missingSensors: Array.isArray(v.missingEvidence) ? (v.missingEvidence as string[]) : null,
      },
      spikes: spikeEvents.map((e) => ({
        atSec: (e.offsetSec ?? e.atSec ?? null) as number | null,
        fps: (e.minFps ?? e.fps ?? null) as number | null,
        durationMs: (e.durationMs ?? null) as number | null,
        processes: Array.isArray(e.processes) ? (e.processes as string[]) : null,
        note: (e.note ?? e.reason ?? null) as string | null,
      })),
    };
  }
  return r as unknown as DiagnosticWatchReport;
}

export function exportDiagnosticWatchUrl(id: string, format: 'json' | 'zip' | 'prompt' | 'verdict') {
  return `/api/diagnostic-watch/reports/${encodeURIComponent(id)}/export?format=${format}`;
}

// ── App impact ("Which app costs FPS?") ──
export type AppImpactGame = DiagnosticWatchGame;
export type AppImpactConfidence = 'measured' | 'likely' | 'unclear' | 'no_effect' | 'not_enough_data';

/** `usualFps` is the median, `lowFps` the 1st percentile of the seconds. */
export interface AppImpactPart {
  seconds: number;
  usualFps: number;
  lowFps: number;
}

export interface AppImpactItem {
  app: string;
  label: string;
  confidence: AppImpactConfidence;
  avgCpuPct: number | null;
  maxCpuPct: number | null;
  ramMb: number | null;
  open: AppImpactPart | null;
  closed: AppImpactPart | null;
  busy: AppImpactPart | null;
  quiet: AppImpactPart | null;
  /** Positive = FPS lost. */
  usualFpsLost: number | null;
  lowFpsLost: number | null;
  /** How far `usualFpsLost` can be off: lowest and highest. */
  rangeFps: [number, number] | null;
  sentence: string;
  action: string | null;
}

export interface AppImpactReport {
  schemaVersion: 1;
  createdAt: string;
  game: string;
  from: string;
  to: string;
  gameSeconds: number;
  usualFps: number | null;
  lowFps: number | null;
  items: AppImpactItem[];
  notes: string[];
}

export interface AppTestStep {
  id: string;
  app: string | null;
  kind: 'all_open' | 'app_closed' | 'all_open_again';
  text: string;
  needSeconds: number;
  haveSeconds: number;
  state: 'waiting' | 'measuring' | 'done' | 'wrong_apps';
  hint: string | null;
}

export interface AppTestStatus {
  state: 'idle' | 'running' | 'ready';
  game: string | null;
  apps: string[];
  steps: AppTestStep[];
  reportId: string | null;
  message: string | null;
}

export function getAppImpact(game: AppImpactGame, days = 14) {
  return request<AppImpactReport>(`/api/app-impact?game=${encodeURIComponent(game)}&days=${days}`);
}

export function getAppImpactTest() {
  return request<AppTestStatus>('/api/app-impact/test');
}

export function startAppImpactTest(opts: { game: AppImpactGame; apps: string[] }) {
  return request<AppTestStatus>('/api/app-impact/test', { method: 'POST', body: JSON.stringify(opts) });
}

export function stopAppImpactTest() {
  return request<AppTestStatus | null>('/api/app-impact/test', { method: 'DELETE' });
}

export function getAppImpactTestReport() {
  return request<AppImpactReport>('/api/app-impact/test/report');
}

// ─── Smart Storage Breakdown & Safe Cleanup (v8.6.0) ────────────────────────
// Exact JSON contract of controller/src/services/quota.ts & routes/media.ts.

export type StorageCleanupAction =
  | 'clear_remux'
  | 'empty_recycle'
  | 'empty_deleted'
  | 'old_unpinned_matches'
  | 'largest_unpinned';

export interface StorageBreakdown {
  maxStorageGb: number;
  usedBytes: number;
  overByBytes: number;
  clipsBytes: number;
  cacheBytes: number;
  recycleBytes: number;
  fullMatches: { bytes: number; count: number; protectedBytes: number };
  replays: { bytes: number; count: number };
  cache: { remuxBytes: number; previewBytes: number; totalBytes: number };
  recycle: { bytes: number; count: number; oldestMs: number | null };
  /** Matches deleted by hand: they can be restored for 7 days. */
  deleted: { bytes: number; count: number; oldestMs: number | null };
  protectedBytes: number;
  reclaimable: {
    remuxBytes: number;
    recycleBytes: number;
    unpinnedMatchesBytes: number;
    totalBytes: number;
  };
  diskFreeBytes: number | null;
}

export interface StorageCleanupPreviewItem {
  kind: 'remux_file' | 'recycle_file' | 'deleted_entry' | 'clip';
  id?: string;
  matchId?: string;
  filePath: string;
  title: string;
  sizeBytes: number;
  createdAt?: string;
}

export interface StorageCleanupPreview {
  previewToken: string;
  action: StorageCleanupAction;
  params: Record<string, unknown>;
  expiresAt: string;
  itemCount: number;
  reclaimableBytes: number;
  skippedProtectedCount: number;
  skippedLockedCount: number;
  items: StorageCleanupPreviewItem[];
}

export interface StorageCleanupApplyResult {
  action: StorageCleanupAction;
  deletedCount: number;
  freedBytes: number;
  deletedClipIds: string[];
  skippedProtectedCount: number;
  skippedLockedCount: number;
  /** Files that are no longer what the preview showed; they were kept. */
  skippedChangedCount?: number;
  storage: StorageBreakdown;
}

export function getStorageBreakdown() {
  return request<StorageBreakdown>('/api/storage/breakdown');
}

export function previewStorageCleanup(
  action: StorageCleanupAction,
  params?: { days?: 7 | 14 | 30; targetGb?: number; limit?: number },
) {
  return request<StorageCleanupPreview>('/api/storage/cleanup/preview', {
    method: 'POST',
    body: JSON.stringify({ action, params: params ?? {} }),
  });
}

export function applyStorageCleanup(previewToken: string) {
  return request<StorageCleanupApplyResult>('/api/storage/cleanup/apply', {
    method: 'POST',
    body: JSON.stringify({ previewToken }),
  });
}

// ─── Audio Noise Gate & Webcam Overlay (v8.8.0) ─────────────────────────────

export type NoiseGateChannel = 'mic' | 'discord';
export type NoiseGatePreset = 'quiet_room' | 'wind_fan' | 'loud_keyboard' | 'custom';

export interface NoiseGateChannelConfig {
  enabled: boolean;
  closeThresholdDb: number;
  openThresholdDb: number;
  attackMs: number;
  holdMs: number;
  releaseMs: number;
  preset: NoiseGatePreset;
  rnnoiseEnabled?: boolean;
}

export type NoiseGateState = Record<NoiseGateChannel, NoiseGateChannelConfig>;

export type WebcamCorner = 'bottom_right' | 'bottom_left' | 'top_right' | 'top_left' | 'custom';
export type WebcamShape = 'rounded' | 'rect' | 'circle';
export type WebcamCaptureMode = 'off' | 'baked_in' | 'sidecar';

export interface WebcamConfig {
  enabled: boolean;
  captureMode?: WebcamCaptureMode;
  deviceName: string | null;
  includeInFullMatch: boolean;
  includeInFullSession: boolean;
  corner: WebcamCorner;
  xPct: number;
  yPct: number;
  widthPct: number;
  shape: WebcamShape;
  mirrorHorizontal: boolean;
  opacity: number;
  borderAccent: boolean;
}

// ─── Webcam Sidecar (v8.8.0) ────────────────────────────────────────────────

export interface WebcamSidecarRecord {
  id: string;
  match_id: string;
  segment_index: number;
  file_path: string;
  started_at: string;
  offset_sec: number;
  duration_sec: number;
  size_bytes: number;
  status: 'recording' | 'completed' | 'failed' | string;
  available: boolean;
}

export function getMatchWebcamSidecars(matchId: string) {
  return request<{ sidecars: WebcamSidecarRecord[] }>(
    `/api/webcam-sidecar/match/${encodeURIComponent(matchId)}`,
  );
}

// ─── UI Profile Engine (v8.8.0) ─────────────────────────────────────────────

export type UiProfileClass =
  | 'menu'
  | 'queue'
  | 'practice'
  | 'match_start'
  | 'in_match'
  | 'match_end';

export interface UiProfileFeature {
  id: string;
  token: string;
  kind: 'text' | 'shape';
  anchor: { x: number; y: number; h: number; rx: number; ry: number };
  weights: Partial<Record<UiProfileClass, number>>;
  support: { frames: number; groups: number };
}

export interface UiProfile {
  schemaVersion: 1;
  game: GameId;
  revision: number;
  status: 'active' | 'candidate';
  trainedAt: string;
  samples: Record<UiProfileClass, number>;
  features: UiProfileFeature[];
  rejected: Array<{ token: string; reason: string }>;
  thresholds: Record<UiProfileClass, { score: number; margin: number }>;
  validation?: { falseStarts: number; falseStops: number; accuracy: number };
}

export interface UiProfileStatusResponse {
  game: GameId;
  active: UiProfile | null;
  candidate: UiProfile | null;
  sampleCounts: Partial<Record<UiProfileClass, number>>;
  totalSamples: number;
  revisions: number[];
}

export function getUiProfile(game: GameId) {
  return request<UiProfileStatusResponse>(`/api/ui-profiles/${encodeURIComponent(game)}`);
}

export function captureUiProfileSample(game: GameId, label: UiProfileClass) {
  return request<{
    ok?: boolean;
    sample?: unknown;
    sampleCounts?: Partial<Record<UiProfileClass, number>>;
    totalSamples?: number;
  }>(`/api/ui-profiles/${encodeURIComponent(game)}/samples/capture`, {
    method: 'POST',
    body: JSON.stringify({ label }),
  });
}

export function trainUiProfile(game: GameId) {
  return request<{
    ok?: boolean;
    candidate?: UiProfile | null;
    profile?: UiProfile | null;
    report?: unknown;
  }>(`/api/ui-profiles/${encodeURIComponent(game)}/train`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function activateUiProfile(game: GameId) {
  return request<{
    ok?: boolean;
    active?: UiProfile | null;
    profile?: UiProfile | null;
  }>(`/api/ui-profiles/${encodeURIComponent(game)}/activate`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function rollbackUiProfile(game: GameId) {
  return request<{
    ok?: boolean;
    active?: UiProfile | null;
    profile?: UiProfile | null;
  }>(`/api/ui-profiles/${encodeURIComponent(game)}/rollback`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export const SSE_EVENT_TYPES = [
  'connected',
  'status.changed',
  'replay.saving',
  'replay.saved',
  'segment.created',
  'bookmark.created',
  'hype.detected',
  'hype.merged',
  'hype.cooldown_suppressed',
  'audio.health',
  'obs.stats',
  'game.started',
  'game.detected',
  'game.exited',
  'game.watcher_updated',
  'telemetry.live',
  'benchmarks.quick_check_completed',
  'thumbnailer.deferred',
  'thumbnailer.filmstrip_ready',
  'thumbnailer.proxy_ready',
  'quota.purged',
  'scanner.started',
  'scanner.deferred',
  'scanner.completed',
  'scanner.failed',
  'analysis.queued',
  'analysis.started',
  'analysis.completed',
  'analysis.deferred',
  'analysis.failed',
  'analysis.cancelled',
  'export.created',
  'export.completed',
  'export.failed',
  'export.updated',
  'settings.updated',
  'streamkit.sync',
  'demo.seeded',
  'match.created',
  'match.updated',
  'match.state',
  'fps.guard',
  'clip.created',
  'clip.updated',
  'clip.deleted',
  'clips.scanned',
  'queue.alert',
  'queue.inactivity_cleared',
  'capture.error',
  'wayfinder.highlight',
  'wayfinder.clear',
  'wayfinder.ack',
  'recording.safety',
  'archive.updated',
  'home.ready',
] as const;

export type SseEventName = (typeof SSE_EVENT_TYPES)[number];

export function subscribeEvents(
  onEvent: (name: SseEventName, payload: unknown) => void,
  onConnectionChange: (connected: boolean) => void,
): () => void {
  const es = new EventSource('/api/events');

  es.onopen = () => {
    onConnectionChange(true);
  };

  es.onerror = () => {
    onConnectionChange(false);
  };

  for (const name of SSE_EVENT_TYPES) {
    es.addEventListener(name, (ev: MessageEvent) => {
      if (name === 'connected') {
        onConnectionChange(true);
      }
      let data: unknown = null;
      try {
        data = ev.data ? JSON.parse(ev.data) : null;
      } catch {
        data = ev.data;
      }
      onEvent(name, data);
    });
  }

  return () => {
    es.close();
  };
}
