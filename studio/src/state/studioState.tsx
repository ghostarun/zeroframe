import { createContext, useContext, type ComponentProps, type ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, subscribeEvents, getFpsAiDiagnosticsPack } from '../api';
import { useEscapeKey } from '../useEscapeKey';
import { useRoute, useRouteAddress } from './route';
import { useFocusTrap } from '../useFocusTrap';
import { useFullscreenStage, useHudAutoHide } from '../components/FullscreenVideoOverlay';
import { exportSound } from '../utils/exportSound';
import { NoAnswerNote } from '../components/WhileEngineAnswers';
import { ALERTS_PROMPT_SUPPRESS_KEY } from '../components/SessionAlertsPrompt';
import { type WayfinderAction } from '../components/WayfinderPalette';
import { type ConfirmRequest } from '../components/ConfirmDialog';
import { type ToastItem, type ToastTone } from '../components/ToastStack';
import { gameName, plainTitle, recordingTitle } from '../utils/gameNames';
import { applyMediaVolumeBoost, resumeAudioBooster } from '../utils/audioBoost';
import { optimizerItemText } from '../utils/optimizerText';
import { deletedFilesNote, idsInEvent, withDeletedClips, withoutRestored } from '../utils/hiddenItems';
import { CAPTURE_MODE_NAMES } from '../utils/captureModes';
import { preloadPages } from '../utils/lazyPage';
import { preflightWithLiveObs, setupWithLiveObs } from '../utils/liveObs';
import { splitNeighbours } from '../utils/splitParts';
import { loadTrim, saveTrim } from '../utils/trimMemory';
import { wayfinderApi, type WayfinderHighlight } from '../wayfinderApi';
import type { AudioMixPresetId, MicCleanupState, QuickExportTarget, WebcamOverlayPreviewState } from '../components/rail/ClipInspectorRailExtras';
import type { ActiveInactivityCountdown, AnalysisJobRecord, AudioMixConfig, CaptureMode, ClipRecord, ExportPreset, ExportRecord, FpsGuardReport, FpsOptimizerReport, FpsSessionRecord, GameConfigAuditResponse, GameId, HealthResponse, MarkerRecord, MatchDetectorStatus, MatchFilterKey, MatchSortKey, MatchSummary, Ow2MapEntry, TheFinalsMapEntry, PerfLogSummary, PreflightReport, ReelScope, ReleaseUpdateInfo, SessionsViewMode, SetupCheckResponse, SmartDiscordPlan, StudioTab, SystemStatusResponse, ValorantMapEntry, WidgetPrefs, ZeroFrameSettings } from '../types';
import { WAYFINDER_TABS, postNativeMessage, formatCompactDur, DEFAULT_AUDIO_MIX, settingsPlace, type SettingsSectionInput, canReadStats, fpsGuardText, MATCH_PAGE, UNDO_DELETE_MS, type PendingDelete, withoutPendingDeletes } from './shared';

/** Everything the app knows and can do. The screens only show it. */
export function useStudioState() {

  // Playback master volume (0..300% Web Audio Gain + Limiter boost!)
  const [volumePct, setVolumePct] = useState<number>(() => {
    try {
      const stored = window.localStorage.getItem('zf_volume_pct');
      if (stored !== null && stored.trim() !== '') {
        const raw = Number(stored);
        if (Number.isFinite(raw) && raw > 0 && raw <= 300) return raw;
      }
    } catch {
      // ignore
    }
    return 100;
  });
  const [muted, setMuted] = useState(false);

  useEffect(() => {
    try {
      window.localStorage.setItem('zf_volume_pct', String(volumePct));
    } catch {
      // ignore
    }
  }, [volumePct]);

  const { tab, setTab, settingsGroup, setSettingsGroup, matchFrom } = useRoute();
  // Wayfinder Spotlight: the overlay chunk is lazy-loaded only while a highlight is active.
  const [wayfinderHighlight, setWayfinderHighlight] = useState<WayfinderHighlight | null>(null);
  const syncWayfinderState = useCallback(() => {
    wayfinderApi
      .getState()
      .then((s) => setWayfinderHighlight(s.active ? s.highlight : null))
      .catch(() => {});
  }, []);
  const switchTabForWayfinder = useCallback((next: string) => {
    if (!WAYFINDER_TABS.includes(next as StudioTab)) return;
    setTab(next as StudioTab);
  }, []);
  const [sessionsMode, setSessionsMode] = useState<SessionsViewMode>(() => {
    try {
      const saved = localStorage.getItem('zf_sessions_mode');
      return saved === 'detailed' ? 'detailed' : 'simple';
    } catch {
      return 'simple';
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('zf_sessions_mode', sessionsMode);
    } catch {
      // ignore
    }
  }, [sessionsMode]);
  /** What the server sent last. `matches` below is this list without the recordings being deleted right now. */
  const [loadedMatches, setLoadedMatches] = useState<MatchSummary[]>([]);
  const [matchesLoaded, setMatchesLoaded] = useState(false);
  const [matchesError, setMatchesError] = useState<string | null>(null);
  const matchesErrorRef = useRef<string | null>(null);
  matchesErrorRef.current = matchesError;
  /** All matches that fit the filter; null while the server does not say. */
  const [matchesTotal, setMatchesTotal] = useState<number | null>(null);
  const [matchLimit, setMatchLimit] = useState(MATCH_PAGE);
  const [loadingMoreMatches, setLoadingMoreMatches] = useState(false);
  /** A recording opened from elsewhere (Library, recap, link) that is not in the loaded list. */
  const [openedMatch, setOpenedMatch] = useState<MatchSummary | null>(null);
  /** Hidden for the 8 seconds in which a delete can be undone. Nothing is deleted before they are over. */
  const [pendingDeletes, setPendingDeletes] = useState<PendingDelete[]>([]);
  const pendingDeleteTimersRef = useRef(new Map<string, number>());
  /** Deleted since the start: other pages may still hold an older list with them. */
  const [deletedItems, setDeletedItems] = useState<PendingDelete[]>([]);
  const deletedItemsRef = useRef<PendingDelete[]>([]);
  deletedItemsRef.current = deletedItems;
  /** This version keeps deleted recordings for a while. */
  const [keepsDeleted, setKeepsDeleted] = useState(false);
  useEffect(() => {
    api.getDeletedMedia().then((items) => setKeepsDeleted(items !== null)).catch(() => {});
  }, []);
  useEffect(() => {
    const timers = pendingDeleteTimersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);
  const [mapCatalog, setMapCatalog] = useState<Ow2MapEntry[]>([]);
  const [valorantMapCatalog, setValorantMapCatalog] = useState<ValorantMapEntry[]>([]);
  const [theFinalsMapCatalog, setTheFinalsMapCatalog] = useState<TheFinalsMapEntry[]>([]);
  const [gameFilter, setGameFilter] = useState<'all' | GameId>('all');
  const [sort, setSort] = useState<MatchSortKey>('newest');
  const [filter, setFilter] = useState<MatchFilterKey>('all');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  const [selectedMatchId, setSelectedMatchId] = useState<string | null>(null);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(() => {
    try {
      return new URLSearchParams(window.location.search).get('clip');
    } catch {
      return null;
    }
  });
  const selectedClipIdRef = useRef<string | null>(selectedClipId);
  selectedClipIdRef.current = selectedClipId;
  const [reelScopeMatchId, setReelScopeMatchId] = useState<string | null>(null);
  const [reelScope, setReelScope] = useState<ReelScope | null>(null);
  const [reelScopeNonce, setReelScopeNonce] = useState(0);
  const [reelMenuOpen, setReelMenuOpen] = useState(false);

  const [status, setStatus] = useState<SystemStatusResponse | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [settings, setSettings] = useState<ZeroFrameSettings | null>(null);
  const [setup, setSetup] = useState<SetupCheckResponse | null>(null);
  const [preflight, setPreflight] = useState<PreflightReport | null>(null);
  const [optimizer, setOptimizer] = useState<FpsOptimizerReport | null>(null);
  const [updateInfo, setUpdateInfo] = useState<ReleaseUpdateInfo | null>(null);
  const [exportingDiagnostics, setExportingDiagnostics] = useState(false);
  const [inactivityCountdown, setInactivityCountdown] = useState<ActiveInactivityCountdown | null>(null);
  const [inactivityNowSec, setInactivityNowSec] = useState<number>(() => Math.floor(Date.now() / 1000));
  const [configAudit, setConfigAudit] = useState<GameConfigAuditResponse | null>(null);
  const [matchDetector, setMatchDetector] = useState<MatchDetectorStatus | null>(null);
  const [fpsGuard, setFpsGuard] = useState<FpsGuardReport | null>(null);
  const [fpsSessions, setFpsSessions] = useState<FpsSessionRecord[]>([]);
  const [perfLogs, setPerfLogs] = useState<PerfLogSummary | null>(null);
  const [videoSettings, setVideoSettings] = useState({ outputWidth: 1920, outputHeight: 1080, fps: 60 });
  const [qualityPreset, setQualityPreset] = useState<'compact' | 'balanced' | 'high' | 'ultra_light_0fps'>('balanced');
  const [widgetPrefs, setWidgetPrefs] = useState<WidgetPrefs | null>(null);

  // Player, Isolated Stem Audition & Timeline state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoStageRef = useRef<HTMLDivElement | null>(null);
  const videoClickTimerRef = useRef<number | null>(null);
  const stemAudioRefs = useRef<{ game?: HTMLAudioElement; discord?: HTMLAudioElement; mic?: HTMLAudioElement }>({});
  const [isPlaying, setIsPlaying] = useState(false);
  const [stageHovered, setStageHovered] = useState(false);
  const [fsHudInteracting, setFsHudInteracting] = useState(false);
  const { isFullscreen, exitFullscreen, toggleFullscreen } = useFullscreenStage(videoStageRef);
  const { hudVisible: fsHudVisible, wakeHud: wakeFsHud } = useHudAutoHide(isFullscreen, isPlaying, fsHudInteracting);
  useEffect(() => {
    return () => {
      if (videoClickTimerRef.current !== null) {
        window.clearTimeout(videoClickTimerRef.current);
      }
    };
  }, []);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [videoDuration, setVideoDuration] = useState(30);
  const [trimStart, setTrimStart] = useState(0);
  const [trimEnd, setTrimEnd] = useState(15);
  /** The range a clip was opened with. Only a range the user changed is remembered. */
  const openedTrimRef = useRef<{ clipId: string; clipSec: number; start: number; end: number; shown: boolean; edited: boolean } | null>(null);
  const [auditioning, setAuditioning] = useState(false);
  const [waveformPeaks, setWaveformPeaks] = useState<number[]>([]);
  const [filmstripUrl, setFilmstripUrl] = useState<string | null>(null);
  const [filmstripStatus, setFilmstripStatus] = useState<'loading' | 'ready' | 'deferred_game_active' | 'unavailable'>('loading');
  const [videoProxyClipId, setVideoProxyClipId] = useState<string | null>(null);
  const [renamingActiveClip, setRenamingActiveClip] = useState(false);
  const [convertOpen, setConvertOpen] = useState(false);
  const [draftActiveClipTitle, setDraftActiveClipTitle] = useState('');

  // Audio Rack & Export state
  const [audioMix, setAudioMix] = useState<AudioMixConfig>(DEFAULT_AUDIO_MIX);

  const [micCleanup, setMicCleanup] = useState<MicCleanupState>({
    windCut90Hz: false,
    fanDenoise: false,
    noiseGate: false,
    normalize: false,
  });
  const [webcamState, setWebcamState] = useState<WebcamOverlayPreviewState>({
    enabled: false,
    sidecarId: null,
    streamUrl: null,
    corner: 'bottom_right',
    widthPct: 22,
    shape: 'rounded',
    mirrorHorizontal: true,
  });
  const webcamVideoRef = useRef<HTMLVideoElement | null>(null);
  const [exportPreset, setExportPreset] = useState<ExportPreset>('discord_10mb');
  const [hudRemix, setHudRemix] = useState(true);
  const [exportPlan, setExportPlan] = useState<SmartDiscordPlan | null>(null);
  const [exporting, setExporting] = useState(false);
  /** The export that runs right now; percent is null when it is not known. */
  const [exportProgress, setExportProgress] = useState<{ id: string; percent: number | null } | null>(null);
  const exportCancelledRef = useRef(false);
  const [exportsOpen, setExportsOpen] = useState(false);
  const [exportDoneCopied, setExportDoneCopied] = useState(false);
  const [lastCompletedExport, setLastCompletedExport] = useState<ExportRecord | null>(null);
  const [previewExportOpen, setPreviewExportOpen] = useState(false);
  useEscapeKey(previewExportOpen, () => setPreviewExportOpen(false));
  useEscapeKey(reelMenuOpen, () => setReelMenuOpen(false));
  const reelMenuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!reelMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!reelMenuRef.current?.contains(e.target as Node)) setReelMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [reelMenuOpen]);
  const exportPreviewRef = useRef<HTMLDivElement>(null);
  useFocusTrap(previewExportOpen, exportPreviewRef);

  // Native Graduated Surface state (Telestrator, Death Reel, Weekly Recap, Tilt, Wayfinder)
  const [drawMode, setDrawMode] = useState(false);
  const [deathReelMatch, setDeathReelMatch] = useState<MatchSummary | null>(null);
  const [matchReelsInitialMode, setMatchReelsInitialMode] = useState<import('../types').MatchReelMode | undefined>(undefined);
  const [weeklyRecapOpen, setWeeklyRecapOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tiltRefreshKey, setTiltRefreshKey] = useState(0);

  // Busy flags & toast
  const [scanningFolder, setScanningFolder] = useState(false);
  const [scanningAudio, setScanningAudio] = useState(false);
  const [scanningKills, setScanningKills] = useState(false);
  const [analyzingMatchId, setAnalyzingMatchId] = useState<string | null>(null);
  /** The analysis the player started by hand and that has not finished yet. */
  const ownAnalysisRef = useRef<{ matchId: string; kind: 'full_match_events' | 'match_stats'; name: string } | null>(null);
  const startOwnAnalysis = (matchId: string, kind: 'full_match_events' | 'match_stats') => {
    const map = matches.find((m) => m.id === matchId)?.map_name?.trim();
    ownAnalysisRef.current = { matchId, kind, name: map ? `Your ${map} match` : 'Your match' };
    setAnalyzingMatchId(matchId);
  };
  const dropOwnAnalysis = () => {
    ownAnalysisRef.current = null;
    setAnalyzingMatchId(null);
  };
  const [samplingFps, setSamplingFps] = useState(false);
  const [sessionAlertsOpen, setSessionAlertsOpen] = useState(false);
  /** Phone and Discord are silent until this session ends (as last answered by the server). */
  const [alertsMuted, setAlertsMuted] = useState(false);
  const [wayfinderOpen, setWayfinderOpen] = useState(false);
  const wayfinderAutoCheckedRef = useRef(false);
  const wayfinderAutoOpenedRef = useRef(false);
  const [widgetTroubleshootFeedback, setWidgetTroubleshootFeedback] = useState<{
    ok: boolean;
    message: string;
    ts: number;
  } | null>(null);
  const openSettingsSection = useCallback((input: SettingsSectionInput) => {
    const place = settingsPlace(input);
    if (place === 'fps') return setTab('fps');
    setSettingsGroup(place);
    setTab('settings');
  }, [setTab, setSettingsGroup]);
  const [optimizingFps, setOptimizingFps] = useState(false);
  const [playbackSpeedIdx, setPlaybackSpeedIdx] = useState(3);
  const [loopSelection, setLoopSelection] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const shortcutsRef = useRef<HTMLDivElement>(null);
  useFocusTrap(shortcutsOpen, shortcutsRef);
  const [preparingProxyClipId, setPreparingProxyClipId] = useState<string | null>(null);
  /** The server found no video file for this clip. */
  const [missingFileClipId, setMissingFileClipId] = useState<string | null>(null);
  /** The player has the picture of this clip, or gave up on it. */
  const [settledVideoClipId, setSettledVideoClipId] = useState<string | null>(null);
  const [streamWait, setStreamWait] = useState<{ percent: number | null } | null>(null);
  const [lastStatsJob, setLastStatsJob] = useState<{ matchId: string; job: AnalysisJobRecord | null } | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(0);
  /** The found or kept clip that is open on the match screen; null for a new cut. */
  const [shelfId, setShelfId] = useState<string | null>(null);
  const pendingRangeRef = useRef<{ clipId: string; start: number; end: number } | null>(null);
  const pendingLabSeekRef = useRef<{ clipId?: string; timestampSec: number } | null>(null);

  const closeToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  /** Messages queue up and go by themselves, errors later. Only an error with a button waits for the player. */
  const notify = useCallback(
    (msg: string, tone: ToastTone = 'accent', opts?: { action?: ToastItem['action']; ttlMs?: number }): void => {
      toastIdRef.current += 1;
      const id = toastIdRef.current;
      setToasts((prev) => {
        const next = [...prev.filter((t) => t.action || t.msg !== msg), { id, msg, tone, action: opts?.action, at: Date.now() }];
        // At most five at once: the oldest message without a button makes room.
        const extra = next.length > 5 ? next.findIndex((t) => !t.action) : -1;
        return extra >= 0 ? next.filter((_, i) => i !== extra) : next;
      });
      if (tone !== 'error') {
        window.setTimeout(() => closeToast(id), opts?.ttlMs ?? 5200);
      } else if (!opts?.action) {
        // Long enough to read it.
        window.setTimeout(() => closeToast(id), Math.min(20_000, Math.max(8000, msg.length * 90)));
      }
    },
    [closeToast],
  );
  // An error belongs to the page it came from. One that is just coming up belongs to the new page.
  useEffect(() => {
    setToasts((prev) => prev.filter((t) => t.tone !== 'error' || t.action || Date.now() - t.at < 1000));
  }, [tab]);
  const notifyError = useCallback(
    (err: unknown, fallback: string) => notify(err instanceof Error && err.message ? err.message : fallback, 'error'),
    [notify],
  );

  /** One question at a time. Resolves false on Cancel, Escape or a click outside. */
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const confirmResolveRef = useRef<((yes: boolean) => void) | null>(null);
  const answerConfirm = useCallback((yes: boolean) => {
    const resolve = confirmResolveRef.current;
    confirmResolveRef.current = null;
    setConfirmRequest(null);
    resolve?.(yes);
  }, []);
  const askConfirm = useCallback((request: ConfirmRequest): Promise<boolean> => {
    confirmResolveRef.current?.(false);
    return new Promise<boolean>((resolve) => {
      confirmResolveRef.current = resolve;
      setConfirmRequest(request);
    });
  }, []);

  const matches = useMemo(
    () =>
      pendingDeletes.length === 0
        ? loadedMatches
        : loadedMatches
            .map((m) => withoutPendingDeletes(m, pendingDeletes))
            .filter((m): m is MatchSummary => m !== null),
    [loadedMatches, pendingDeletes],
  );
  /** Ids of matches and clips that no page may show any more, also while a delete can still be undone. */
  const hiddenIds = useMemo(
    () =>
      new Set([
        ...[...pendingDeletes, ...deletedItems].map((p) => p.id),
        ...loadedMatches.filter((m) => withoutPendingDeletes(m, pendingDeletes) === null).map((m) => m.id),
      ]),
    [loadedMatches, pendingDeletes, deletedItems],
  );

  // Derive selected match & clip cleanly. A chosen match that is not there never turns into another one.
  const selectedMatch = useMemo(() => {
    if (selectedMatchId === null) return matches[0] ?? null;
    const listed = matches.find((m) => m.id === selectedMatchId);
    if (listed) return listed;
    return openedMatch?.id === selectedMatchId ? withoutPendingDeletes(openedMatch, pendingDeletes) : null;
  }, [matches, selectedMatchId, openedMatch, pendingDeletes]);

  const selectedClip: ClipRecord | null = useMemo(() => {
    if (selectedMatch) {
      const hit = selectedMatch.clips.find((c) => c.id === selectedClipId);
      if (hit) return hit;
      return selectedMatch.clips[0] ?? null;
    }
    return null;
  }, [selectedMatch, selectedClipId]);

  useRouteAddress({ tab, settingsGroup, matchId: selectedMatch?.id ?? null, setTab, setSettingsGroup, openMatch: setSelectedMatchId });

  // Debounce search by 250ms so typing never hammers listMatches (Claude P1-10!)
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(search), 250);
    return () => window.clearTimeout(t);
  }, [search]);

  // Fetch matches whenever sort / filter / gameFilter / debouncedSearch changes (no selectedClipId dep!)
  const openedMatchRef = useRef<MatchSummary | null>(null);
  openedMatchRef.current = openedMatch;
  const pendingDeletesRef = useRef<PendingDelete[]>([]);
  pendingDeletesRef.current = pendingDeletes;
  const matchesRequestRef = useRef(0);
  const refreshMatches = useCallback(async () => {
    matchesRequestRef.current += 1;
    const requestNo = matchesRequestRef.current;
    // What is deleted while the answer is on its way can still be in it.
    const goneBefore = new Set(deletedItemsRef.current.map((d) => d.id));
    try {
      const res = await api.getMatches({
        sort,
        filter,
        game: gameFilter === 'all' ? undefined : gameFilter,
        search: debouncedSearch,
        limit: matchLimit,
      });
      // A slower, older answer must not replace a newer one.
      if (requestNo !== matchesRequestRef.current) return;
      setLoadedMatches(res.matches);
      // Brought back in another window: what the server lists is not deleted any more.
      setDeletedItems((prev) =>
        prev.length
          ? withoutRestored(prev, new Set(res.matches.flatMap((m) => [m.id, ...m.clips.map((c) => c.id)]).filter((id) => goneBefore.has(id))))
          : prev,
      );
      setMatchesTotal(typeof res.total === 'number' ? res.total : null);
      setMatchesLoaded(true);
      setMatchesError(null);
      setTiltRefreshKey((k) => k + 1);
      const opened = openedMatchRef.current;
      if (res.matches.length > 0) {
        setSelectedMatchId((prev) => {
          if (prev && (opened?.id === prev || res.matches.some((m) => m.id === prev))) return prev;
          const curClipId = selectedClipIdRef.current;
          if (curClipId) {
            const owner = res.matches.find((m) => m.clips.some((c) => c.id === curClipId));
            if (owner) return owner.id;
          }
          return res.matches.find((m) => withoutPendingDeletes(m, pendingDeletesRef.current))?.id ?? null;
        });
      }
      // The opened recording is not in the list, so it has to be read again on its own.
      if (opened && !res.matches.some((m) => m.id === opened.id)) {
        const fresh = await api.getMatch(opened.id).catch(() => null);
        if (fresh) setOpenedMatch((prev) => (prev?.id === fresh.match.id ? fresh.match : prev));
      }
    } catch (err) {
      // Not an empty library: the last list stays, and the page says that loading failed.
      if (requestNo === matchesRequestRef.current) {
        setMatchesError(err instanceof Error && err.message ? err.message : 'No answer from ZeroFrame.');
      }
    } finally {
      if (requestNo === matchesRequestRef.current) setLoadingMoreMatches(false);
    }
  }, [sort, filter, gameFilter, debouncedSearch, matchLimit]);

  const refreshMatchesRef = useRef(refreshMatches);
  refreshMatchesRef.current = refreshMatches;
  const hasMoreMatches =
    matchesTotal !== null ? loadedMatches.length < matchesTotal : loadedMatches.length >= matchLimit;

  /** Shows exactly this recording, also when it is not in the loaded list. Never another one instead. */
  const loadedMatchesRef = useRef<MatchSummary[]>([]);
  loadedMatchesRef.current = loadedMatches;
  const openRecording = useCallback(
    async (target: { matchId?: string | null; clipId?: string | null }): Promise<boolean> => {
      const { clipId } = target;
      const fits = (m: MatchSummary): boolean =>
        (!target.matchId || m.id === target.matchId) && (!clipId || m.clips.some((c) => c.id === clipId));
      let match: MatchSummary | null = loadedMatchesRef.current.find(fits) ?? null;
      if (!match) {
        try {
          const matchId = target.matchId ?? (clipId ? (await api.getClip(clipId)).clip.match_id : null);
          if (!matchId) {
            notify('This replay does not belong to a match yet. Press “Look now” in Settings, Storage and open it again.');
            return false;
          }
          match = (await api.getMatch(matchId)).match;
          if (match && !fits(match)) match = null;
        } catch (err) {
          if ((err as { status?: number }).status !== 404) {
            notifyError(err, 'This recording could not be opened.');
            return false;
          }
        }
        if (!match) {
          notify('This recording is no longer in the library.', 'error');
          return false;
        }
        setOpenedMatch(match);
      }
      setSelectedMatchId(match.id);
      setSelectedClipId(clipId ?? match.clips[0]?.id ?? null);
      setTab('sessions');
      return true;
    },
    [notify, notifyError],
  );

  // A link with ?clip=… opens that recording, also when it is older than the loaded list.
  const linkedClipIdRef = useRef(selectedClipId);
  useEffect(() => {
    const clipId = linkedClipIdRef.current;
    linkedClipIdRef.current = null;
    if (clipId) void openRecording({ clipId });
  }, [openRecording]);

  const loadVideoSettings = useCallback(async () => {
    const v = await api.getVideoSettings();
    setVideoSettings({
      outputWidth: v.outputWidth || 1920,
      outputHeight: v.outputHeight || 1080,
      fps: v.fps || 60,
    });
    if (v.qualityPreset) setQualityPreset(v.qualityPreset);
  }, []);

  const lastExpensiveRefreshAtRef = useRef<number>(0);
  const systemInFlightRef = useRef<Promise<void> | null>(null);
  const sseDebounceTimerRef = useRef<number | null>(null);
  const ssePendingKindRef = useRef<'status' | 'matches_and_status' | null>(null);
  const lastPlayheadUiRef = useRef<number>(0);

  const refreshSystem = useCallback(async (opts?: { includeExpensive?: boolean }) => {
    if (systemInFlightRef.current) return systemInFlightRef.current;
    const now = Date.now();
    const runExpensive =
      opts?.includeExpensive === true ||
      lastExpensiveRefreshAtRef.current === 0 ||
      now - lastExpensiveRefreshAtRef.current > 60_000;

    const job = (async () => {
      try {
        if (!runExpensive) {
          // Fast path (SSE bursts): ONLY 2 cheap in-memory calls (zero sync fs probes, zero OBS preflight roundtrips)
          const [st, cfg] = await Promise.all([api.getStatus(), api.getSettings()]);
          setStatus(st);
          if (st.alertChannels) setAlertsMuted(Boolean(st.alertChannels.sessionMuted));
          setSettings(cfg.settings);
          if (st.matchDetector) setMatchDetector(st.matchDetector);
          if (st.fpsGuard) setFpsGuard(st.fpsGuard);
          setInactivityCountdown(st.inactivityCountdown ?? null);
          return;
        }

        lastExpensiveRefreshAtRef.current = now;
        void loadVideoSettings().catch(() => {});
        // allSettled: one failing endpoint must never leave Studio half-loaded and silent
        const settled = await Promise.allSettled([
          api.getStatus(),
          api.getSettings(),
          api.getSetupCheck(),
          api.getFpsSessions(60),
          api.getPerfLogs(),
          api.getPreflight(),
          api.getFpsOptimizer(),
          api.getHealth(),
        ]);
        const ok = <T,>(r: PromiseSettledResult<T>): T | null => (r.status === 'fulfilled' ? r.value : null);
        const st = ok(settled[0]);
        const cfg = ok(settled[1]);
        const chk = ok(settled[2]);
        const fpsSess = ok(settled[3]);
        const perf = ok(settled[4]);
        const pf = ok(settled[5]);
        const opt = ok(settled[6]);
        const hlth = ok(settled[7]);
        const failedRequired = (['status', 'settings', 'setup check', 'FPS sessions'] as const).filter(
          (_, i) => settled[i].status === 'rejected',
        );
        if (failedRequired.length > 0) {
          lastExpensiveRefreshAtRef.current = 0; // retry the full load on the next refresh
          notify(`Could not load: ${failedRequired.join(', ')}. ZeroFrame tries again with the next update.`, 'error');
        }
        if (st) setStatus(st);
        if (st?.alertChannels) setAlertsMuted(Boolean(st.alertChannels.sessionMuted));
        if (hlth) setHealth(hlth);
        if (cfg) setSettings(cfg.settings);
        if (chk) setSetup(chk);
        if (st?.matchDetector) setMatchDetector(st.matchDetector);
        if (st?.fpsGuard) setFpsGuard(st.fpsGuard);
        if (fpsSess) setFpsSessions(fpsSess.sessions);
        if (perf?.summary) setPerfLogs(perf.summary);
        if (pf?.preflight) {
          if (!wayfinderAutoCheckedRef.current) {
            wayfinderAutoCheckedRef.current = true;
            let done = false;
            try {
              done =
                window.localStorage.getItem('zeroframe_wayfinder_done_v1') === '1' ||
                window.localStorage.getItem('zeroframe.setupDismissed') === '1';
            } catch {
              // ignore storage restrictions
            }
            if (!done && !pf.preflight.overallReady) {
              // Only on a fresh install. With recordings in the library the banner says what is wrong.
              const library = await api.getMatches({ limit: 1 }).catch(() => null);
              if (library && library.matches.length === 0) {
                wayfinderAutoOpenedRef.current = true;
                setWayfinderOpen(true);
              }
            }
          }
          setPreflight(pf.preflight);
        }
        if (opt?.optimizer) setOptimizer(opt.optimizer);
        setInactivityCountdown(st?.inactivityCountdown ?? null);
      } catch {
        // ignore transient network glitches
      } finally {
        systemInFlightRef.current = null;
      }
    })();

    systemInFlightRef.current = job;
    return job;
  }, [loadVideoSettings, notify]);

  const refreshSystemRef = useRef(refreshSystem);
  refreshSystemRef.current = refreshSystem;

  // Coalesce bursty SSE events (750ms trailing debounce, single-flight) so 10 events = 1 fast refresh instead of 80 requests
  const scheduleSseRefresh = useCallback((kind: 'status' | 'matches_and_status') => {
    if (ssePendingKindRef.current !== 'matches_and_status') {
      ssePendingKindRef.current = kind;
    }
    if (sseDebounceTimerRef.current !== null) return;
    sseDebounceTimerRef.current = window.setTimeout(() => {
      const pending = ssePendingKindRef.current;
      ssePendingKindRef.current = null;
      sseDebounceTimerRef.current = null;
      if (pending === 'matches_and_status') {
        void refreshMatchesRef.current();
      }
      void refreshSystemRef.current({ includeExpensive: false });
    }, 750);
  }, []);

  // Live 1s ticking timer ONLY while an OW2 inactivity kickout countdown is active (0 timers when idle)
  useEffect(() => {
    if (!inactivityCountdown?.active) return;
    setInactivityNowSec(Math.floor(Date.now() / 1000));
    const id = window.setInterval(() => {
      const nowS = Math.floor(Date.now() / 1000);
      setInactivityNowSec(nowS);
      if (nowS > inactivityCountdown.kickEpoch + 1) {
        setInactivityCountdown(null);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [inactivityCountdown]);

  // Refresh matches when sort/filter/search change
  useEffect(() => {
    void refreshMatches();
  }, [refreshMatches]);

  // Asks once, at the first start with an alert channel set up. Later the "Alerts" button in the header opens it.
  // Never on top of the setup guide and never while a game is open: then it waits for the next start.
  const alertsAskCheckedRef = useRef(false);
  useEffect(() => {
    if (!settings || !status || !preflight || alertsAskCheckedRef.current) return;
    alertsAskCheckedRef.current = true;
    if (wayfinderAutoOpenedRef.current || status.gameWatcher?.activeGame || status.backend?.recordingActive) return;
    try {
      const pref = window.localStorage.getItem(ALERTS_PROMPT_SUPPRESS_KEY);
      if (pref === '1') return;
      if (sessionStorage.getItem('zf_session_alerts_prompted_v1')) return;
      const anyConfigured = Boolean(settings.queueAlertNtfyUrlSet || settings.queueAlertDiscordWebhookSet);
      sessionStorage.setItem('zf_session_alerts_prompted_v1', '1');
      if (!anyConfigured) return;
      // '0' = the player ticked "ask every time" in the dialog.
      if (pref !== '0') window.localStorage.setItem(ALERTS_PROMPT_SUPPRESS_KEY, '1');
      setSessionAlertsOpen(true);
    } catch {
      // ignore storage restrictions
    }
  }, [settings, status, preflight]);

  // The other pages, once the first one is there: then they also open while the engine does not answer.
  useEffect(() => {
    const t = window.setTimeout(() => void preloadPages(), 4000);
    return () => window.clearTimeout(t);
  }, []);

  // One-time initial load for system, map catalog, game config audit, and video settings (never re-runs on clip click!)
  useEffect(() => {
    void refreshSystem();
    void Promise.allSettled([
      api.getMatchCatalog().then((r) => {
        setMapCatalog(r.maps);
        if (Array.isArray(r.valorantMaps)) setValorantMapCatalog(r.valorantMaps);
        if (Array.isArray(r.theFinalsMaps)) setTheFinalsMapCatalog(r.theFinalsMaps);
      }),
      api.getGameConfigAudit().then((audit) => setConfigAudit(audit)),
      api.getWidgetPrefs().then((r) => setWidgetPrefs(r.prefs)),
      loadVideoSettings(),
    ]).then((results) => {
      const names = ['map list', 'game settings check', 'widget settings', 'video settings'];
      const failed = names.filter((_, i) => results[i]?.status === 'rejected');
      if (failed.length > 0) notify(`Could not load: ${failed.join(', ')}. Restart ZeroFrame to try again.`, 'error');
    });
  }, [refreshSystem, loadVideoSettings, notify]);

  // Listen to native WebView2 responses (folder picker + verified widget troubleshooter ack)
  useEffect(() => {
    const w = window as unknown as {
      chrome?: { webview?: { addEventListener?: (ev: string, fn: (e: { data: unknown }) => void) => void; removeEventListener?: (ev: string, fn: (e: { data: unknown }) => void) => void } };
    };
    const handler = (e: { data: unknown }) => {
      const data = e.data as {
        type?: string;
        path?: string;
        ok?: boolean;
        message?: string;
        prefsChanged?: boolean;
        purpose?: string;
      } | null;
      if (data?.type === 'folderPicked' && data.path && data.purpose === 'archive') {
        void api
          .updateSettings({ archiveDir: data.path })
          .then((r) => {
            setSettings(r.settings);
            window.dispatchEvent(new CustomEvent('zf:archive', { detail: { jobs: [] } }));
            notify(`New archives go to ${data.path}`, 'mint');
          })
          .catch((err) => notifyError(err, 'The archive folder could not be changed.'));
      } else if (data?.type === 'folderPicked' && data.path) {
        void api
          .updateSettings({ clipsDir: data.path })
          .then(async () => {
            await api.scanFolder().catch((err) => notifyError(err, 'The clips folder could not be searched.'));
            await refreshMatches();
            await refreshSystem({ includeExpensive: true });
            notify(`The clips folder is now ${data.path}`, 'mint');
          })
          .catch((err) => notifyError(err, 'The clips folder could not be changed.'));
      } else if (data?.type === 'widgetTroubleshootResult' && data.message) {
        const ok = Boolean(data.ok);
        setWidgetTroubleshootFeedback({ ok, message: data.message, ts: Date.now() });
        notify(data.message, ok ? 'mint' : 'error');
        if (data.prefsChanged) {
          void api
            .getWidgetPrefs()
            .then((r) => setWidgetPrefs(r.prefs))
            .catch(() => {});
        }
      }
    };
    w.chrome?.webview?.addEventListener?.('message', handler);
    return () => w.chrome?.webview?.removeEventListener?.('message', handler);
  }, [notify, refreshMatches, refreshSystem]);

  /** The engine has not answered for 3 seconds (stopped, or restarting). */
  const [engineLost, setEngineLost] = useState(false);

  // Real-time SSE subscription — mounted ONCE for app lifetime (coalesced refresh; zero request storms)
  useEffect(() => {
    let engineLostTimer: number | null = null;
    let lost = false;
    let stopped = false;
    let welcoming = false;
    /** The pages stay grey until there is a new answer, so the state from before the stop is never shown as now. */
    const welcomeBack = async (): Promise<void> => {
      if (welcoming) return;
      welcoming = true;
      try {
        while (lost && !stopped) {
          const fresh = await api.getStatus().catch(() => null);
          if (stopped) return;
          if (fresh) {
            lost = false;
            setStatus(fresh);
            setMatchDetector(fresh.matchDetector ?? null);
            setPreflight(null);
            setSetup(null);
            setEngineLost(false);
            lastExpensiveRefreshAtRef.current = 0;
            scheduleSseRefresh('matches_and_status');
            return;
          }
          await new Promise((resolve) => window.setTimeout(resolve, 1000));
        }
      } finally {
        welcoming = false;
      }
    };
    const unsubscribe = subscribeEvents(
      (eventName, payload) => {
        if (eventName === 'audio.health' && payload) {
          setStatus((prev) => (prev ? { ...prev, audioHealth: payload as SystemStatusResponse['audioHealth'] } : prev));
        } else if (eventName === 'match.state' && payload) {
          setMatchDetector(payload as MatchDetectorStatus);
        } else if (eventName === 'recording.safety' && payload) {
          const { headline, ...safety } = payload as { headline?: SystemStatusResponse['headline'] };
          setStatus((prev) =>
            prev
              ? {
                  ...prev,
                  recordingSafety: safety as SystemStatusResponse['recordingSafety'],
                  headline: headline ?? prev.headline,
                }
              : prev,
          );
        } else if (eventName === 'fps.guard' && payload) {
          setFpsGuard(payload as FpsGuardReport);
        } else if (
          eventName === 'analysis.completed' ||
          eventName === 'analysis.deferred' ||
          eventName === 'analysis.failed'
        ) {
          // Refreshes the match, also after a failure: the page then says why there are no stats.
          if (eventName !== 'analysis.deferred') scheduleSseRefresh('matches_and_status');
          // ZeroFrame reads other matches in the background. Only the one the player asked for is reported.
          const job = (payload as { job?: Partial<AnalysisJobRecord> } | null)?.job;
          const own = ownAnalysisRef.current;
          if (!job || !own || job.match_id !== own.matchId || job.kind !== own.kind) return;
          ownAnalysisRef.current = null;
          setAnalyzingMatchId(null);
          if (eventName === 'analysis.deferred') {
            notify('You are playing. The analysis goes on when you are back in the menu or close the game.');
          } else if (eventName === 'analysis.failed') {
            notify(job.error || `${own.name} could not be analyzed.`, 'error');
          } else if (own.kind === 'match_stats') {
            notify(`The stats of ${own.name} were read.`, 'mint');
          } else {
            const added = job.markers_added ?? 0;
            notify(`${own.name} is analyzed: ${added > 0 ? `${added} new marks` : 'nothing new found'}.`, 'mint');
          }
        } else if (
          eventName === 'replay.saved' ||
          eventName === 'segment.created' ||
          eventName === 'match.created' ||
          eventName === 'match.updated' ||
          eventName === 'clip.updated' ||
          eventName === 'clip.deleted' ||
          eventName === 'quota.purged' ||
          eventName === 'clips.scanned' ||
          eventName === 'scanner.completed'
        ) {
          // Clip Studio and Library keep their own lists: what was deleted anywhere leaves them at once.
          if (eventName === 'clip.deleted' || eventName === 'quota.purged') {
            setDeletedItems((prev) => withDeletedClips(prev, payload));
          } else if (eventName === 'match.created' || eventName === 'clip.updated') {
            // Brought back in another window, maybe further down than the loaded list.
            setDeletedItems((prev) => (prev.length ? withoutRestored(prev, idsInEvent(payload)) : prev));
          }
          scheduleSseRefresh('matches_and_status');
        } else if (eventName === 'archive.updated') {
          window.dispatchEvent(new CustomEvent('zf:archive', { detail: payload }));
        } else if (eventName === 'home.ready') {
          window.dispatchEvent(new CustomEvent('zf:home-ready', { detail: payload }));
        } else if (eventName === 'queue.alert' && payload) {
          const ev = payload as { kind?: string; title?: string; game?: GameId; kickEpoch?: number | null; kickAtIso?: string | null; remainingSec?: number | null };
          if (ev.kind === 'inactivity_warning' && typeof ev.kickEpoch === 'number') {
            setInactivityCountdown({
              active: true,
              game: ev.game ?? 'overwatch2',
              remainingSec: ev.remainingSec ?? 10,
              kickEpoch: ev.kickEpoch,
              kickAtIso: ev.kickAtIso ?? new Date(ev.kickEpoch * 1000).toISOString(),
              detectedAt: new Date().toISOString(),
            });
            notify(ev.title || 'Overwatch 2 is about to remove you. Move now!');
          } else if (ev.kind === 'match_found') {
            notify(ev.title || 'Match found!', 'mint');
          }
        } else if (eventName === 'queue.inactivity_cleared') {
          setInactivityCountdown(null);
        } else if (eventName === 'capture.error' && payload) {
          const ce = payload as { action?: string; message?: string };
          notify(ce.message || 'The recording has a problem. Check OBS.', 'error');
          scheduleSseRefresh('status');
        } else if (eventName === 'status.changed') {
          scheduleSseRefresh('status');
        } else if (eventName === 'wayfinder.highlight' && payload) {
          setWayfinderHighlight(payload as WayfinderHighlight);
        } else if (eventName === 'wayfinder.clear') {
          setWayfinderHighlight(null);
        } else if (eventName === 'connected') {
          // (Re)connected: pick up a highlight posted while the stream was down.
          syncWayfinderState();
          if (matchesErrorRef.current) scheduleSseRefresh('matches_and_status');
        }
      },
      (connected) => {
        if (connected) {
          if (engineLostTimer !== null) window.clearTimeout(engineLostTimer);
          engineLostTimer = null;
          if (lost) void welcomeBack();
        } else if (engineLostTimer === null && !lost) {
          engineLostTimer = window.setTimeout(() => {
            engineLostTimer = null;
            lost = true;
            setEngineLost(true);
          }, 3000);
        }
      },
    );
    return () => {
      stopped = true;
      unsubscribe();
      if (engineLostTimer !== null) window.clearTimeout(engineLostTimer);
      if (sseDebounceTimerRef.current !== null) {
        window.clearTimeout(sseDebounceTimerRef.current);
        sseDebounceTimerRef.current = null;
      }
    };
  }, [scheduleSseRefresh, notify, syncWayfinderState]);

  // When selectedClip changes: load duration, default trim range, waveform, and idle filmstrip
  useEffect(() => {
    setExportDoneCopied(false);
    setAuditioning(false);
    setIsPlaying(false);
    setPlayheadSec(0);
    setFilmstripUrl(null);
    setFilmstripStatus('loading');
    setWaveformPeaks([]);
    setVideoProxyClipId(null);
    setRenamingActiveClip(false);

    if (!selectedClip) return;
    const dur = Math.max(1, selectedClip.duration_sec || 30);
    setVideoDuration(dur);

    const asked = pendingRangeRef.current?.clipId === selectedClip.id ? pendingRangeRef.current : null;
    pendingRangeRef.current = null;
    const openTrim = (start: number, end: number) => {
      openedTrimRef.current = { clipId: selectedClip.id, clipSec: dur, start, end, shown: false, edited: false };
      setTrimStart(start);
      setTrimEnd(end);
    };

    // The range chosen last time, otherwise the best highlight marker if present
    const savedTrim = asked ?? loadTrim(selectedClip.id, dur);
    const validMarkers = (selectedClip.markers ?? []).filter((m) => !m.dismissed && m.kind !== 'death');
    if (savedTrim || validMarkers.length > 0) {
      const at = validMarkers[0]?.timestamp_sec ?? 0;
      const s = savedTrim?.start ?? Math.max(0, Number((at - 6).toFixed(1)));
      const e = savedTrim?.end ?? Math.min(dur, Number(Math.max(s + 5, at + 9).toFixed(1)));
      openTrim(s, e);
      setPlayheadSec(s);
      // The video starts where the clock stands. A jump somewhere else (search result, timeline) goes first.
      const jump = pendingLabSeekRef.current;
      if (!jump || (jump.clipId && jump.clipId !== selectedClip.id)) {
        pendingLabSeekRef.current = { clipId: selectedClip.id, timestampSec: s };
      }
    } else {
      openTrim(0, Math.min(dur, 15));
      if (pendingLabSeekRef.current?.clipId && pendingLabSeekRef.current.clipId !== selectedClip.id) pendingLabSeekRef.current = null;
    }

    let cancelled = false;
    void api
      .getClipWaveform(selectedClip.id)
      .then((res) => {
        if (!cancelled && Array.isArray(res.peaks)) setWaveformPeaks(res.peaks);
      })
      .catch(() => {});

    void api
      .getFilmstripMeta(selectedClip.id, 16)
      .then((meta) => {
        if (cancelled) return;
        if (meta.status === 'READY') {
          setFilmstripStatus('ready');
          setFilmstripUrl(`/api/clips/${encodeURIComponent(selectedClip.id)}/filmstrip?tiles=16`);
        } else if (meta.status === 'DEFERRED_GAME_ACTIVE') {
          setFilmstripStatus('deferred_game_active');
        } else {
          setFilmstripStatus('unavailable');
        }
      })
      .catch(() => {
        if (!cancelled) setFilmstripStatus('unavailable');
      });

    return () => {
      cancelled = true;
    };
  }, [selectedClip?.id]);

  useEffect(() => {
    const opened = openedTrimRef.current;
    if (!opened || opened.clipId !== selectedClip?.id) return;
    const same = trimStart === opened.start && trimEnd === opened.end;
    if (!opened.shown) {
      opened.shown = same; // until then the sliders still hold the range of the clip before
      return;
    }
    if (same && !opened.edited) return;
    opened.edited = true;
    saveTrim(opened.clipId, opened.clipSec, trimStart, trimEnd);
  }, [selectedClip?.id, trimStart, trimEnd]);

  // Load the deferred filmstrip and waveform as soon as the player is out of the match.
  const activeGameName = status?.gameWatcher?.activeGame ?? null;
  const previewsPaused = status?.previewsPaused ?? activeGameName !== null;
  useEffect(() => {
    if (!selectedClip || previewsPaused || filmstripStatus !== 'deferred_game_active') return;
    let cancelled = false;
    setFilmstripStatus('loading');
    void api
      .getClipWaveform(selectedClip.id)
      .then((res) => {
        if (!cancelled && Array.isArray(res.peaks)) setWaveformPeaks(res.peaks);
      })
      .catch(() => {});
    void api
      .getFilmstripMeta(selectedClip.id, 16)
      .then((meta) => {
        if (cancelled) return;
        if (meta.status === 'READY') {
          setFilmstripStatus('ready');
          setFilmstripUrl(`/api/clips/${encodeURIComponent(selectedClip.id)}/filmstrip?tiles=16`);
        } else if (meta.status === 'DEFERRED_GAME_ACTIVE') {
          setFilmstripStatus('deferred_game_active');
        } else {
          setFilmstripStatus('unavailable');
        }
      })
      .catch(() => {
        if (!cancelled) setFilmstripStatus('unavailable');
      });
    return () => {
      cancelled = true;
    };
  }, [previewsPaused, selectedClip?.id, filmstripStatus]);

  const clipFileMissing = Boolean(
    selectedClip && (selectedClip.media_available === false || missingFileClipId === selectedClip.id),
  );

  // The first play of an MKV waits for a copy of the file: ask once a second how far it is, until the picture is there.
  const waitingClipId =
    tab === 'sessions' && selectedClip && !clipFileMissing && settledVideoClipId !== selectedClip.id
      ? selectedClip.id
      : null;
  useEffect(() => {
    if (!waitingClipId) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      void api
        .getStreamProgress(waitingClipId)
        .then((p) => {
          if (!stopped) setStreamWait(p.preparing ? { percent: p.percent } : null);
        })
        .catch(() => {});
    }, 1000);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      setStreamWait(null);
    };
  }, [waitingClipId]);

  // The last try to read the stats of this match, to say why there are none.
  const statsMissingMatchId =
    selectedMatch && canReadStats(selectedMatch) && !selectedMatch.matchStats ? selectedMatch.id : null;
  useEffect(() => {
    if (!statsMissingMatchId) return;
    let cancelled = false;
    void api
      .getAnalysisJobs({ matchId: statsMissingMatchId, limit: 20 })
      .then((r) => {
        if (cancelled) return;
        setLastStatsJob({ matchId: statsMissingMatchId, job: r.jobs.find((j) => j.kind === 'match_stats') ?? null });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // tiltRefreshKey changes with every refresh of the match list, so a finished job is picked up.
  }, [statsMissingMatchId, analyzingMatchId, tiltRefreshKey]);

  // Live Smart Discord export estimate whenever trim or preset changes
  useEffect(() => {
    const dur = Math.max(1, trimEnd - trimStart);
    if (exportPreset !== 'discord_10mb' && exportPreset !== 'discord_25mb') {
      setExportPlan(null);
      return;
    }
    let cancelled = false;
    const t = window.setTimeout(() => {
      void api
        .planExport({
          durationSec: dur,
          targetMb: exportPreset === 'discord_10mb' ? 10 : 25,
          sourceWidth: selectedClip?.width ?? 1920,
          sourceHeight: selectedClip?.height ?? 1080,
          sourceFps: selectedClip?.fps ?? 60,
        })
        .then((p) => {
          if (!cancelled) setExportPlan(p);
        })
        .catch(() => {});
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [trimStart, trimEnd, exportPreset, selectedClip?.width, selectedClip?.height, selectedClip?.fps]);

  const seekTo = useCallback((sec: number) => {
    const clamped = Math.max(0, Math.min(videoDuration, sec));
    setPlayheadSec(clamped);
    const v = videoRef.current;
    // Still loading: the last chosen time counts as soon as the picture is there.
    if (!v || v.readyState < 1) {
      if (selectedClip) pendingLabSeekRef.current = { clipId: selectedClip.id, timestampSec: clamped };
      return;
    }
    pendingLabSeekRef.current = null;
    v.currentTime = clamped;
  }, [videoDuration, selectedClip?.id]);

  // The video is taken away with the page. Back in Sessions it goes on where the clock stands.
  useEffect(() => {
    if (tab !== 'sessions' && selectedClip) pendingLabSeekRef.current ??= { clipId: selectedClip.id, timestampSec: playheadSec };
  }, [tab]);

  /** Puts a new video on the time the clock shows. */
  const applyPendingSeek = (v: HTMLVideoElement): void => {
    const pending = pendingLabSeekRef.current;
    if (!pending || (pending.clipId && pending.clipId !== selectedClip?.id)) return;
    const length = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Math.max(1, selectedClip?.duration_sec || 30);
    const at = Math.max(0, Math.min(length, pending.timestampSec));
    v.currentTime = at;
    setPlayheadSec(at);
  };

  // Allow Hallucination Lab panels (Sonar, Death Court, Comms Brain, Coach Desk) to jump straight to a clip timestamp (P1-1)
  useEffect(() => {
    const onLabSeek = (ev: Event) => {
      const detail = (ev as CustomEvent<{ clipId?: string; timestampSec?: number; sec?: number }>).detail;
      const targetSec = typeof detail?.timestampSec === 'number'
        ? detail.timestampSec
        : typeof detail?.sec === 'number'
          ? detail.sec
          : null;
      if (targetSec === null || !Number.isFinite(targetSec)) return;
      const targetClipId = detail?.clipId;
      pendingLabSeekRef.current = { clipId: targetClipId, timestampSec: Math.max(0, targetSec) };
      if (targetClipId) {
        void openRecording({ clipId: targetClipId }).then((opened) => {
          if (!opened) pendingLabSeekRef.current = null;
        });
      } else {
        setTab('sessions');
      }
      // If already on the target clip and metadata is loaded, seek immediately; otherwise onLoadedMetadata applies pendingLabSeekRef
      if ((!targetClipId || targetClipId === selectedClip?.id) && videoRef.current && videoRef.current.readyState >= 1) {
        const d = Number.isFinite(videoRef.current.duration) && videoRef.current.duration > 0
          ? videoRef.current.duration
          : videoDuration;
        const clamped = Math.max(0, Math.min(d, targetSec));
        videoRef.current.currentTime = clamped;
        setPlayheadSec(clamped);
        pendingLabSeekRef.current = null;
      }
    };
    window.addEventListener('zf:seek', onLabSeek);
    return () => window.removeEventListener('zf:seek', onLabSeek);
  }, [openRecording, selectedClip?.id, videoDuration]);

  /** Opens a part of a recording on the match screen: the cut is set to it and the video starts there. */
  const openMoment = useCallback(async (m: { matchId?: string | null; clipId: string; start: number; end: number; shelfId?: string | null }) => {
    setShelfId(m.shelfId ?? null);
    if (selectedClip?.id === m.clipId) {
      setTrimStart(m.start);
      setTrimEnd(m.end);
      seekTo(m.start);
      setTab('sessions');
      return true;
    }
    pendingRangeRef.current = { clipId: m.clipId, start: m.start, end: m.end };
    pendingLabSeekRef.current = { clipId: m.clipId, timestampSec: m.start };
    const opened = await openRecording({ matchId: m.matchId, clipId: m.clipId });
    if (!opened) pendingRangeRef.current = pendingLabSeekRef.current = null;
    return opened;
  }, [selectedClip?.id, seekTo, openRecording, setTab]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    resumeAudioBooster();
    if (!auditioning) {
      applyMediaVolumeBoost(v, volumePct, muted);
    }
    if (v.paused) {
      void v.play().catch(() => {});
    } else {
      v.pause();
      setAuditioning(false);
    }
  }, [auditioning, volumePct, muted]);

  const PLAYBACK_SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2] as const;
  const playbackRate = PLAYBACK_SPEEDS[playbackSpeedIdx] ?? 1;

  // Keep HTML5 video playbackRate synced cleanly
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
    }
    const cam = webcamVideoRef.current;
    if (cam && webcamState.enabled && webcamState.streamUrl) {
      cam.playbackRate = playbackRate;
      const main = videoRef.current;
      if (main) {
        if (Math.abs(cam.currentTime - main.currentTime) > 0.25) {
          try { cam.currentTime = main.currentTime; } catch {}
        }
        if (!main.paused && cam.paused) void cam.play().catch(() => {});
        else if (main.paused && !cam.paused) cam.pause();
      }
    }
  }, [playbackRate, selectedClip?.id, videoProxyClipId, webcamState.enabled, webcamState.streamUrl]);

  // Apply master volume/boost live to main video player whenever slider or mute changes
  useEffect(() => {
    if (!auditioning && videoRef.current) {
      applyMediaVolumeBoost(videoRef.current, volumePct, muted);
    }
  }, [volumePct, muted, auditioning, selectedClip?.id, videoProxyClipId]);

  // Auto-pause clip playback when minimized/hidden OR when focusing into an active game
  // so clip audio never bleeds into Overwatch 2 / VALORANT / THE FINALS while playing.
  // previewsPaused: also for a full-screen game ZeroFrame does not know, which has no GAME_ACTIVE state.
  const pauseWhenLeft = status?.gameWatcher?.state === 'GAME_ACTIVE' || status?.previewsPaused === true;
  useEffect(() => {
    const pauseAllMedia = () => {
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
      document.querySelectorAll('video, audio').forEach((el) => {
        const media = el as HTMLMediaElement;
        if (!media.paused) media.pause();
      });
    };
    const onVisibility = () => {
      if (document.hidden) pauseAllMedia();
    };
    const onBlur = () => {
      if (pauseWhenLeft) pauseAllMedia();
    };
    if (pauseWhenLeft && !document.hasFocus()) pauseAllMedia(); // the player was in the game before we heard of it
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
    };
  }, [pauseWhenLeft]);

  // Global Ctrl+K Feature Wayfinder shortcut (works from any tab)
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, []);

  const stopStemAudition = useCallback(() => {
    const refs = stemAudioRefs.current;
    for (const k of ['game', 'discord', 'mic'] as const) {
      const a = refs[k];
      if (a) {
        a.pause();
        a.src = '';
        delete refs[k];
      }
    }
    if (videoRef.current) {
      videoRef.current.muted = false;
    }
  }, []);

  // Update live stem volumes + master boost instantaneously when Audio Rack or master volume moves!
  useEffect(() => {
    if (!auditioning || !audioMix.tracks) return;
    const refs = stemAudioRefs.current;
    for (const k of ['game', 'discord', 'mic'] as const) {
      const a = refs[k];
      const cfg = audioMix.tracks[k];
      if (a && cfg) {
        const effPct = cfg.enabled ? cfg.gain * volumePct : 0;
        applyMediaVolumeBoost(a, effPct, muted);
      }
    }
  }, [auditioning, audioMix, volumePct, muted]);

  // Clean up stem audio on clip change or unmount
  useEffect(() => {
    stopStemAudition();
    return () => stopStemAudition();
  }, [selectedClip?.id, stopStemAudition]);

  const handleToggleAudition = async () => {
    const v = videoRef.current;
    if (!v || !selectedClip) return;
    if (auditioning) {
      v.pause();
      stopStemAudition();
      setAuditioning(false);
      return;
    }

    const useIsolatedStems =
      audioMix.mode === 'custom' &&
      exportPreset !== 'fast_trim' &&
      (selectedClip.audio_tracks?.length ?? 0) >= 4 &&
      Boolean(audioMix.tracks);

    v.currentTime = trimStart;
    setPlayheadSec(trimStart);

    if (useIsolatedStems && audioMix.tracks) {
      stopStemAudition();
      const stemEntries: Array<{ key: 'game' | 'discord' | 'mic'; track: 2 | 3 | 4 }> = [
        { key: 'game', track: 2 },
        { key: 'discord', track: 3 },
        { key: 'mic', track: 4 },
      ];
      let anyReady = false;
      for (const s of stemEntries) {
        const cfg = audioMix.tracks[s.key];
        const qs =
          s.track === 4
            ? new URLSearchParams(
                Object.entries(micCleanup)
                  .filter(([, v]) => v)
                  .map(([k]) => [k, '1']),
              ).toString()
            : '';
        const a = new Audio(
          `/api/clips/${encodeURIComponent(selectedClip.id)}/audio/${s.track}${qs ? `?${qs}` : ''}`,
        );
        a.preload = 'auto';
        applyMediaVolumeBoost(a, cfg.enabled ? cfg.gain * volumePct : 0, muted);
        a.currentTime = trimStart;
        stemAudioRefs.current[s.key] = a;
        anyReady = true;
      }
      if (anyReady) {
        v.muted = true;
        setAuditioning(true);
        await Promise.allSettled([
          v.play(),
          ...Object.values(stemAudioRefs.current).map((a) => {
            a.currentTime = trimStart;
            return a.play();
          }),
        ]);
        return;
      }
    }

    applyMediaVolumeBoost(v, volumePct, muted);
    setAuditioning(true);
    void v.play().catch(() => setAuditioning(false));
  };

  const handleSelectMarker = (m: MarkerRecord) => {
    const windowByKind: Record<string, { pre: number; post: number }> = {
      potg: { pre: 3, post: 14 },
      ace: { pre: 10, post: 5 },
      clutch: { pre: 12, post: 4 },
      victory: { pre: 12, post: 5 },
      defeat: { pre: 12, post: 5 },
      death: { pre: 12, post: 4 },
      kill: { pre: 7, post: 3 },
      multikill: { pre: 8, post: 5 },
      spike_plant: { pre: 6, post: 4 },
      bookmark: { pre: 12, post: 2 },
    };
    const w = windowByKind[m.kind] ?? { pre: 4, post: 4 };
    const start = Math.max(0, Number((m.timestamp_sec - w.pre).toFixed(1)));
    const naturalEnd =
      typeof m.end_sec === 'number' && m.end_sec > m.timestamp_sec
        ? m.end_sec + 2
        : m.timestamp_sec + w.post;
    const end = Math.min(videoDuration, Number(Math.max(start + 6, naturalEnd).toFixed(1)));
    setTrimStart(start);
    setTrimEnd(end);
    seekTo(start);
  };

  const handleDismissMarker = async (markerId: string) => {
    try {
      await api.dismissMarker(markerId, true);
      await refreshMatches();
      notify('Mark removed');
    } catch (err) {
      notifyError(err, 'The mark could not be removed.');
    }
  };

  const handleScanAudio = async () => {
    if (!selectedClip) return;
    setScanningAudio(true);
    try {
      const res = await api.scanClipAudio(selectedClip.id);
      if (res.peaks && res.peaks.length > 0) setWaveformPeaks(res.peaks);
      await refreshMatches();
      const c = res.counts;
      if (c && res.markersAdded > 0) {
        notify(`Found ${c.laugh} laughs, ${c.rage} rage moments and ${c.hype} hype moments`, 'mint');
      } else {
        notify('No new loud moments found.');
      }
    } catch (err) {
      notifyError(err, 'The sound could not be checked.');
    } finally {
      setScanningAudio(false);
    }
  };

  const handleScanKills = async () => {
    if (!selectedClip) return;
    setScanningKills(true);
    try {
      const res = await api.scanClip(selectedClip.id);
      await refreshMatches();
      if (res.status === 'DEFERRED_GAME_ACTIVE') {
        notify('A game is running. Start the scan again after you close it.');
      } else {
        notify(res.markersAdded > 0 ? `${res.markersAdded} new marks found.` : 'Nothing new was found.', 'mint');
      }
    } catch (err) {
      notifyError(err, 'The recording could not be checked.');
    } finally {
      setScanningKills(false);
    }
  };

  const handleAnalyzeMatch = async (matchId?: string) => {
    const targetId = matchId ?? selectedMatch?.id;
    if (!targetId) return;
    startOwnAnalysis(targetId, 'full_match_events');
    try {
      const res = await api.analyzeMatch(targetId, { kind: 'full_match_events' });
      if (res.job.status === 'deferred_game_active') {
        dropOwnAnalysis();
        notify(res.job.error || 'The analysis starts when you are back in the menu or close the game.');
      } else {
        notify('Looking for kills, deaths, Play of the Game and the result…', 'mint');
      }
    } catch (err) {
      dropOwnAnalysis();
      notifyError(err, 'The analysis could not be started.');
    }
  };

  // Ten seconds of playback count as "watched"; only then may the library suggest deleting a match.
  const watchedRef = useRef<{ clipId: string; lastSec: number; watchedSec: number; sent: boolean } | null>(null);
  const noteWatched = (clip: ClipRecord | null, sec: number) => {
    if (!clip || clip.viewed_at) return;
    let w = watchedRef.current;
    if (!w || w.clipId !== clip.id) {
      w = { clipId: clip.id, lastSec: sec, watchedSec: 0, sent: false };
      watchedRef.current = w;
      return;
    }
    const step = sec - w.lastSec;
    w.lastSec = sec;
    if (step > 0 && step < 2) w.watchedSec += step;
    if (!w.sent && w.watchedSec >= 10) {
      w.sent = true;
      void api.markClipViewed(clip.id).catch(() => {});
    }
  };

  const handleReadStats = async (matchId: string) => {
    startOwnAnalysis(matchId, 'match_stats');
    try {
      const res = await api.reanalyzeMatchStats(matchId);
      if (res.job.status === 'deferred_game_active') {
        dropOwnAnalysis();
        notify(res.job.error || 'The stats are read when you are back in the menu or close the game.');
      } else {
        notify('Reading the stats from the video…', 'mint');
      }
    } catch (err) {
      dropOwnAnalysis();
      notifyError(err, 'The stats could not be read');
    }
  };

  const handleApplyAudioPreset = useCallback((preset: AudioMixPresetId) => {
    setAudioMix({
      mode: 'custom',
      tracks: {
        game: { enabled: true, gain: 1.0 },
        discord: { enabled: preset === 'full_squad', gain: preset === 'full_squad' ? 0.85 : 0.7 },
        mic: { enabled: preset !== 'gameplay_only', gain: 1.05 },
      },
    });
  }, []);

  const handleExportAndCopy = async (presetOverride?: ExportPreset) => {
    if (!selectedClip || exporting) return;
    const activePreset = presetOverride ?? exportPreset;
    setExporting(true);
    setExportDoneCopied(false);
    try {
      const hasMicCleanup =
        micCleanup.windCut90Hz ||
        micCleanup.fanDenoise ||
        micCleanup.noiseGate ||
        micCleanup.normalize;
      const webcamOverlay =
        webcamState.enabled && webcamState.sidecarId
          ? {
              sidecarId: webcamState.sidecarId,
              corner: webcamState.corner,
              widthPct: webcamState.widthPct,
              shape: webcamState.shape,
              mirrorHorizontal: webcamState.mirrorHorizontal,
            }
          : undefined;
      const created = await api.createExport({
        clipId: selectedClip.id,
        preset: activePreset,
        startSec: trimStart,
        endSec: trimEnd,
        targetMb: activePreset === 'discord_10mb' ? 10 : activePreset === 'discord_25mb' ? 25 : undefined,
        hudRemix: activePreset === 'shorts_9x16' ? hudRemix : undefined,
        audioMix,
        micCleanup: hasMicCleanup ? micCleanup : undefined,
        webcamOverlay,
      });

      let record = created.export;
      exportCancelledRef.current = false;
      // Poll until FFmpeg really ends (stop immediately if queued-with-error or failed)
      let failedPolls = 0;
      while (!record.waiting && (record.status === 'running' || (record.status === 'queued' && !record.error))) {
        setExportProgress({ id: record.id, percent: record.progress_pct ?? null });
        await new Promise((r) => setTimeout(r, 550));
        try {
          record = (await api.getExport(record.id)).export;
          failedPolls = 0;
        } catch (err) {
          // One missed answer does not end the export; about 10 seconds without any does.
          failedPolls += 1;
          if (failedPolls >= 20) throw err;
        }
      }

      if (record.waiting) {
        // It goes on without this window; more exports can be added meanwhile.
        notify(`${record.waiting}. You can see or cancel it under Exports.`);
      } else if (exportCancelledRef.current && record.status !== 'completed') {
        notify('Export cancelled. The unfinished file was removed.');
      } else if (record.status === 'completed') {
        setLastCompletedExport(record);
        const copied = await api.copyExportToClipboard(record.id);
        if (copied.copied) {
          setExportDoneCopied(true);
          notify(
            `Exported ${record.actual_mb?.toFixed(1) ?? '?'} MB & copied — press Ctrl+V in Discord!`,
            'mint',
          );
        } else {
          notify(`Saved ${record.actual_mb?.toFixed(1) ?? '?'} MB: ${record.output_path}`, 'mint');
        }
      } else {
        notify(record.error || 'The export did not finish.', 'error');
      }
    } catch (err) {
      notifyError(err, 'The export did not work.');
    } finally {
      setExporting(false);
      setExportProgress(null);
    }
  };

  /** Files of a game are only changed with the tick, or with a yes to the question for this one file. */
  const applyOptimizer = async (opts: { ids?: string[]; includeGameInis: boolean }) => {
    const gameItem = opts.includeGameInis
      ? undefined
      : optimizer?.items.find((i) => i.category === 'game' && opts.ids?.includes(i.id));
    let includeGameInis = opts.includeGameInis;
    if (gameItem) {
      const said = optimizerItemText(gameItem);
      includeGameInis = await askConfirm({
        title: `Change the settings file of ${gameItem.id === 'ow2_ini_safe' ? 'Overwatch 2' : 'Valorant'}?`,
        message: `${gameItem.detail}\n\nNow: ${said.now}\nAfter: ${said.better}`,
        confirmLabel: 'Change this file',
      });
      if (!includeGameInis) return;
    }
    try {
      const res = await api.applyFpsOptimizations({ ids: opts.ids, includeGameInis });
      setOptimizer(res.report);
      await refreshSystem();
      const failed = res.failed ?? [];
      const done = `${res.applied.length} ${res.applied.length === 1 ? 'setting' : 'settings'} changed.`;
      if (failed.length > 0) {
        notify(res.applied.length > 0 ? `${done} Not changed: ${failed[0]!.message}` : `Nothing was changed. ${failed[0]!.message}`, 'error');
      } else {
        notify(res.applied.length > 0 ? `${done} Undo All puts it back.` : 'Nothing had to be changed.', 'mint');
      }
      return { applied: res.applied, failed };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'The settings could not be changed.';
      notify(message, 'error');
      return { applied: [], failed: [{ id: 'optimizer', message }] };
    }
  };

  /** Says "connected" only when OBS really is. */
  const reconnectObs = async (): Promise<void> => {
    try {
      const res = await api.reconnectObs();
      await refreshSystem();
      notify(
        res.message || res.error || (res.ok ? 'Connected to OBS.' : 'OBS is not running. Start OBS and try again.'),
        res.ok ? 'mint' : 'error',
      );
    } catch (err) {
      notifyError(err, 'OBS could not be reached.');
    }
  };

  const handleCancelExport = async () => {
    if (!exportProgress) return;
    exportCancelledRef.current = true;
    try {
      // The loop in handleExportAndCopy sees the end and says so.
      await api.cancelExport(exportProgress.id);
    } catch (err) {
      exportCancelledRef.current = false;
      notifyError(err, 'The export could not be cancelled.');
    }
  };

  const handleScanFolder = async () => {
    setScanningFolder(true);
    try {
      const res = await api.scanFolder();
      await refreshMatches();
      await refreshSystem();
      const parts = [
        res.added > 0
          ? `Found ${res.added} new ${res.added === 1 ? 'recording' : 'recordings'} in your clips folder.`
          : 'No new recordings in your clips folder.',
      ];
      if (res.removedShort > 0) {
        parts.push(
          `${res.removedShort} ${res.removedShort === 1 ? 'entry' : 'entries'} under 3.5 seconds removed from the library, files kept.`,
        );
      }
      if (res.skippedShort > 0) {
        parts.push(`${res.skippedShort} ${res.skippedShort === 1 ? 'file' : 'files'} under 3.5 seconds not added.`);
      }
      notify(parts.join(' '), 'mint', parts.length > 1 ? { ttlMs: 9000 } : undefined);
    } catch (err) {
      notifyError(err, 'The clips folder could not be searched.');
    } finally {
      setScanningFolder(false);
    }
  };

  const scanFolderRef = useRef(handleScanFolder);
  scanFolderRef.current = handleScanFolder;

  const pickArchiveFolder = () => {
    if (!postNativeMessage({ type: 'pickFolder', purpose: 'archive', title: 'Choose where archived matches go', currentPath: settings?.archiveDir || setup?.clipsDir || settings?.clipsDir })) {
      notify('Open the ZeroFrame app to choose a folder. It does not work in a browser.');
    }
  };
  const handleRevealFile = (filePath: string) => {
    if (!postNativeMessage({ type: 'revealInExplorer', path: filePath })) {
      notify(`File path: ${filePath}`);
    }
  };

  /** The real delete. A refusal of the server is asked about (protected) or shown (in use, still recording). */
  const deleteOnServer = async (item: PendingDelete, confirmProtected: boolean): Promise<void> => {
    try {
      const filesKept =
        item.kind === 'clip'
          ? (await api.deleteClip(item.id, true, confirmProtected)).fileKept
            ? 1
            : 0
          : (await api.deleteMatch(item.id, true, confirmProtected)).filesKept;
      setDeletedItems((prev) => [...prev, item]);
      setLoadedMatches((prev) =>
        prev.map((m) => withoutPendingDeletes(m, [item])).filter((m): m is MatchSummary => m !== null),
      );
      setOpenedMatch((prev) => (prev ? withoutPendingDeletes(prev, [item]) : prev));
      if (filesKept > 0 && !health?.libraryReadOnly) {
        notify(
          filesKept === 1
            ? 'Removed from the library. The video file is still on disk.'
            : `Removed from the library. ${filesKept} video files are still on disk.`,
        );
      }
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : 'The recording could not be deleted.';
      if ((err as { code?: string }).code === 'protected' && !confirmProtected) {
        const yes = await askConfirm({
          title: 'This recording is protected',
          message,
          confirmLabel: 'Delete anyway',
          danger: true,
        });
        if (yes) await deleteOnServer(item, true);
        return;
      }
      notify(message, 'error');
    }
    await refreshMatchesRef.current();
    await refreshSystemRef.current({ includeExpensive: false });
  };

  /** Hides the recording now and deletes it 8 seconds later. Undo, or closing the window before that, keeps it. */
  const deleteWithUndo = (item: PendingDelete, message: string, confirmProtected: boolean, onUndo: () => void) => {
    const key = `${item.kind}:${item.id}`;
    const timers = pendingDeleteTimersRef.current;
    if (timers.has(key)) return;
    const unhide = () => setPendingDeletes((prev) => prev.filter((p) => p.kind !== item.kind || p.id !== item.id));
    setPendingDeletes((prev) => [...prev, item]);
    timers.set(
      key,
      window.setTimeout(() => {
        timers.delete(key);
        void deleteOnServer(item, confirmProtected).finally(unhide);
      }, UNDO_DELETE_MS),
    );
    notify(message, 'accent', {
      ttlMs: UNDO_DELETE_MS,
      action: {
        label: 'Undo',
        run: () => {
          const timer = timers.get(key);
          if (timer === undefined) return;
          window.clearTimeout(timer);
          timers.delete(key);
          unhide();
          onUndo();
        },
      },
    });
  };

  const isProtectedClip = (c: ClipRecord): boolean =>
    c.pinned || Boolean(c.favorited) || (c.favorites?.length ?? 0) > 0;

  const deletedNote = (filePaths: string[]): string =>
    keepsDeleted ? deletedFilesNote(filePaths, setup?.clipsDir || settings?.clipsDir) : '';

  /** The match next to this one, so the player does not jump to the top of the list. */
  const selectNeighbour = (matchId: string) => {
    const at = matches.findIndex((m) => m.id === matchId);
    const next = at >= 0 ? (matches[at + 1] ?? matches[at - 1]) : matches[0];
    setSelectedMatchId(next?.id ?? null);
    setSelectedClipId(next?.clips[0]?.id ?? null);
  };

  const handleDeleteMatch = async (match: MatchSummary): Promise<boolean> => {
    const label =
      match.map_name || (match.clips[0] ? recordingTitle(match.clips[0], match) : gameName(match.game));
    const isProtected = match.has_pinned || match.favorite_count > 0 || match.clips.some(isProtectedClip);
    if (isProtected && !health?.libraryReadOnly) {
      const yes = await askConfirm({
        title: 'This match is pinned or starred',
        message:
          match.clip_count <= 1
            ? `"${label}" is pinned or starred. Delete it and its video file anyway?`
            : `"${label}" has pinned or starred recordings. Delete the match and all ${match.clip_count} video files anyway?`,
        confirmLabel: 'Delete anyway',
        danger: true,
      });
      if (!yes) return false;
    }
    const wasSelected = selectedMatch?.id === match.id;
    const clipId = selectedClipId;
    if (wasSelected) selectNeighbour(match.id);
    deleteWithUndo(
      { kind: 'match', id: match.id },
      health?.libraryReadOnly
        ? `Removed "${label}" from this view. The file stays.`
        : `Deleted "${label}".${deletedNote(match.clips.map((c) => c.file_path))}`,
      isProtected,
      () => {
        if (!wasSelected) return;
        setSelectedMatchId(match.id);
        setSelectedClipId(clipId);
      },
    );
    return true;
  };

  const handleDeleteClip = async (targetClip?: ClipRecord) => {
    const clip = targetClip ?? selectedClip;
    if (!clip) return;
    const match = selectedMatch?.clips.some((c) => c.id === clip.id)
      ? selectedMatch
      : (matches.find((m) => m.clips.some((c) => c.id === clip.id)) ?? null);
    const label = recordingTitle(clip, match);
    const isProtected = isProtectedClip(clip);
    if (isProtected && !health?.libraryReadOnly) {
      const yes = await askConfirm({
        title: 'This recording is pinned or starred',
        message: `"${label}" is pinned or starred. Delete it and its video file anyway?`,
        confirmLabel: 'Delete anyway',
        danger: true,
      });
      if (!yes) return;
    }
    const wasSelected = selectedClip?.id === clip.id;
    if (wasSelected) {
      const nextClip = match?.clips.find((c) => c.id !== clip.id);
      if (nextClip) setSelectedClipId(nextClip.id);
      else if (match) selectNeighbour(match.id);
    }
    deleteWithUndo(
      { kind: 'clip', id: clip.id },
      health?.libraryReadOnly
        ? `Removed "${label}" from this view. The file stays.`
        : `Deleted "${label}".${deletedNote([clip.file_path])}`,
      isProtected,
      () => {
        if (!wasSelected) return;
        if (match) setSelectedMatchId(match.id);
        setSelectedClipId(clip.id);
      },
    );
  };

  /** ", 3 kept (protected or in use)" for bulk deletes, empty when everything went. */
  const keptNote = (res: { skippedProtected?: string[]; failedLocked?: string[] }): string => {
    const kept = (res.skippedProtected?.length ?? 0) + (res.failedLocked?.length ?? 0);
    return kept > 0 ? `, ${kept} kept (protected or in use)` : '';
  };

  const handleBulkDeleteMatches = async (matchIds: string[]): Promise<boolean> => {
    if (matchIds.length === 0) return false;
    const yes = await askConfirm({
      title: `Delete ${matchIds.length} ${matchIds.length === 1 ? 'session' : 'sessions'}?`,
      message: 'Their videos go too. Videos in your clips folder can be brought back for up to 7 days, in Settings, Storage.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!yes) return false;
    try {
      const res = await api.bulkDeleteMatches(matchIds, true);
      if (selectedMatch && matchIds.includes(selectedMatch.id)) {
        setSelectedMatchId(null);
        setSelectedClipId(null);
      }
      await refreshMatches();
      await refreshSystem();
      const kept = keptNote(res);
      notify(
        `Deleted ${res.matchesDeleted} ${res.matchesDeleted === 1 ? 'session' : 'sessions'} (${res.clipsDeleted} ${res.clipsDeleted === 1 ? 'clip' : 'clips'})${kept}`,
        kept ? 'accent' : 'mint',
      );
      return true;
    } catch (err) {
      notifyError(err, 'The matches could not be deleted.');
      return false;
    }
  };

  const handleBulkDeleteClips = async (clipIds: string[]): Promise<boolean> => {
    if (clipIds.length === 0) return false;
    const yes = await askConfirm({
      title: `Delete ${clipIds.length} ${clipIds.length === 1 ? 'clip' : 'clips'}?`,
      message: 'The videos go too. Videos in your clips folder can be brought back for up to 7 days, in Settings, Storage.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!yes) return false;
    try {
      const res = await api.bulkDeleteClips(clipIds, true);
      if (selectedClip && clipIds.includes(selectedClip.id)) {
        setSelectedClipId(null);
      }
      await refreshMatches();
      await refreshSystem();
      const kept = keptNote(res);
      notify(`Deleted ${res.clipsDeleted} ${res.clipsDeleted === 1 ? 'clip' : 'clips'}${kept}`, kept ? 'accent' : 'mint');
      return true;
    } catch (err) {
      notifyError(err, 'The clips could not be deleted.');
      return false;
    }
  };

  const handleBulkAutoRename = async (opts: {
    clipIds?: string[];
    matchIds?: string[];
    pattern: 'smart' | 'numbered';
    prefix?: string;
  }) => {
    try {
      const res = await api.bulkAutoRenameClips(opts);
      await refreshMatches();
      notify(`Renamed ${res.renamed} ${res.renamed === 1 ? 'clip' : 'clips'}`, 'mint');
    } catch (err) {
      notifyError(err, 'The clips could not be renamed.');
    }
  };

  const handleUpdateWidgetPrefs = async (patch: Partial<WidgetPrefs>) => {
    try {
      const res = await api.updateWidgetPrefs(patch);
      setWidgetPrefs(res.prefs);
      postNativeMessage({ type: 'widgetPrefsUpdated' });
      if (patch.TelemetryMode) {
        const label =
          patch.TelemetryMode === 'zero_impact'
            ? 'Recording only'
            : patch.TelemetryMode === 'live_metrics'
              ? 'Live FPS'
              : 'Live FPS and history';
        notify(`The widget now shows: ${label}`, 'mint');
      } else if (patch.OnlyShowInGame !== undefined) {
        notify(
          patch.OnlyShowInGame
            ? 'The widget shows only while a game is running.'
            : 'The widget can stay on your desktop all the time.',
          'mint',
        );
      }
    } catch (err) {
      notifyError(err, 'The widget settings could not be saved.');
    }
  };

  const handleRenameClip = async (targetClip: ClipRecord, newTitle: string) => {
    const cleaned = newTitle.trim();
    // The readable title in the field is made from map and date. Unchanged, it is not a new name.
    if (!cleaned || cleaned === targetClip.title || cleaned === recordingTitle(targetClip, selectedMatch)) return;
    try {
      await api.renameClip(targetClip.id, cleaned);
      await refreshMatches();
      notify(`Renamed to "${cleaned}"`, 'mint');
    } catch (err) {
      notifyError(err, 'The clip could not be renamed.');
    }
  };

  const handleTogglePin = async () => {
    if (!selectedClip) return;
    try {
      await api.togglePinClip(selectedClip.id, !selectedClip.pinned);
      await refreshMatches();
      notify(selectedClip.pinned ? 'Clip unpinned' : 'Clip pinned. Automatic deletion skips it.', 'mint');
    } catch (err) {
      notifyError(err, 'The pin could not be changed.');
    }
  };

  const handleToggleFavoriteClip = async (targetClip?: ClipRecord | null) => {
    const clip = targetClip ?? selectedClip;
    if (!clip) return;
    try {
      const res = await api.toggleClipFavorite(clip.id, clip.title);
      await refreshMatches();
      const label = recordingTitle(clip, matches.find((m) => m.clips.some((c) => c.id === clip.id)));
      notify(
        res.favorited
          ? `★ Added "${label}" to Favorites. Automatic cleanup keeps it.`
          : `Removed "${label}" from Favorites`,
        'mint',
      );
    } catch (err) {
      notifyError(err, 'The star could not be changed.');
    }
  };

  const handleFavoriteMoment = async (startSec: number, endSec: number) => {
    if (!selectedClip) return;
    try {
      const label = selectedMatch?.map_name
        ? `${selectedMatch.map_name} · ${Math.floor(startSec / 60)}:${String(Math.floor(startSec % 60)).padStart(2, '0')}`
        : `Moment · ${Math.floor(startSec / 60)}:${String(Math.floor(startSec % 60)).padStart(2, '0')}`;
      await api.createFavorite({
        clipId: selectedClip.id,
        targetType: 'moment',
        startSec,
        endSec,
        label,
      });
      await refreshMatches();
      notify(`★ Saved this moment (${(endSec - startSec).toFixed(1)} s)`, 'mint');
    } catch (err) {
      notifyError(err, 'The moment could not be saved.');
    }
  };

  const handleDeleteFavorite = async (favoriteId: string) => {
    try {
      await api.deleteFavorite(favoriteId);
      await refreshMatches();
      notify('Moment removed from your favorites');
    } catch (err) {
      notifyError(err, 'The moment could not be removed.');
    }
  };

  const handleQuickTrim = () => {
    if (!selectedClip) return;
    const dur = Math.max(1, videoDuration || selectedClip.duration_sec || 30);
    // Always 15 seconds: near the start or the end of the video the range moves instead of getting shorter.
    const start = Number(Math.max(0, Math.min(playheadSec - 10, dur - 15)).toFixed(2));
    const end = Number(Math.min(dur, start + 15).toFixed(2));
    setTrimStart(start);
    setTrimEnd(end);
    setExportDoneCopied(false);
    notify(`Selected ${(end - start).toFixed(1)} s around this spot`, 'mint');
  };

  const splitParts = selectedMatch && selectedClip ? splitNeighbours(matches, selectedMatch, selectedClip.id) : null;
  const handleUndoSplit = async () => {
    if (!selectedMatch || !splitParts) return;
    const [first, second] = splitParts;
    const yes = await askConfirm({
      title: `Join this part with the one ${first.id === selectedMatch.id ? 'after' : 'before'} it again?`,
      message: 'The name and the result of the first part stay, those of the second part are gone. The video and all marks stay.',
      confirmLabel: 'Undo the split',
    });
    if (!yes) return;
    try {
      await api.mergeMatches(first.id, second.id);
      setOpenedMatch((await api.getMatch(first.id)).match);
      setSelectedMatchId(first.id);
      await refreshMatches();
      notify('Both parts are one match again.', 'mint');
    } catch (err) {
      notifyError(err, 'The split could not be undone.');
    }
  };

  const handleSplitMatchHere = async (splitSec: number) => {
    if (!selectedMatch || !selectedClip) return;
    const mm = `${Math.floor(splitSec / 60)}:${String(Math.floor(splitSec % 60)).padStart(2, '0')}`;
    const yes = await askConfirm({
      title: `Split "${selectedMatch.map_name || 'this recording'}" at ${mm}?`,
      message: 'It becomes two matches in the list. The video file is not copied, and all favorites stay. You can undo it with “Undo split” in the same place.',
      confirmLabel: 'Split',
    });
    if (!yes) return;
    try {
      const res = await api.splitMatchAt(selectedMatch.id, {
        clipId: selectedClip.id,
        splitSec,
      });
      // Also shown when the active filter leaves the new match out of the list.
      setOpenedMatch(res.secondMatch);
      setSelectedMatchId(res.secondMatch.id);
      await refreshMatches();
      notify(`Split into two matches at ${mm}.`, 'mint');
    } catch (err) {
      notifyError(err, 'The recording could not be split.');
    }
  };

  const openScopedReel = (scope: ReelScope) => {
    setReelMenuOpen(false);
    setReelScope(scope);
    setReelScopeMatchId(scope.matchIds?.[0] ?? null);
    setReelScopeNonce((n) => n + 1);
    setTab('reels');
  };

  const buildLocalDayRange = (isoDate?: string | null): { fromUtc: string; toUtc: string; label: string } => {
    const base = isoDate ? new Date(isoDate) : new Date();
    const d = Number.isFinite(base.getTime()) ? base : new Date();
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
    const end = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
    const label = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return { fromUtc: start.toISOString(), toUtc: end.toISOString(), label };
  };

  // While the engine does not answer, the last answer is old: no page may show it as the state of now.
  const liveStatus = engineLost ? null : status;
  const backend = liveStatus?.backend;
  const obsConnected = Boolean(backend?.connected);
  const obsNow = backend ? obsConnected : undefined;
  const livePreflight = engineLost ? null : preflightWithLiveObs(preflight, obsNow, liveStatus?.headline?.tone === 'problem' ? liveStatus.headline.text : null);
  const liveSetup = engineLost ? null : setupWithLiveObs(setup, obsNow);
  // OBS came or went: the rest of the setup check is old too.
  const checkedObsRef = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (obsNow === undefined) return;
    const before = checkedObsRef.current;
    checkedObsRef.current = obsNow;
    if (before === undefined || before === obsNow) return;
    void api.getPreflight(true).then((r) => setPreflight(r.preflight)).catch(() => {});
    void api.getSetupCheck().then(setSetup).catch(() => {});
  }, [obsNow]);
  // OBS is usually up a few seconds after Studio. From then on it knows the real values.
  useEffect(() => {
    if (obsConnected) void loadVideoSettings().catch(() => {});
  }, [obsConnected, loadVideoSettings]);
  const isStreamingLive = obsConnected && backend?.streamingActive === true;
  const libraryNotice = status?.libraryNotice ?? null;
  useEffect(() => {
    if (!libraryNotice) return;
    // Restored from a copy: the newer matches are only missing from the list. Without a copy the folder may be wrong too.
    const fromCopy = /missing from the list/i.test(libraryNotice);
    notify(libraryNotice, 'error', {
      action: fromCopy
        ? { label: 'Find them again', run: () => void scanFolderRef.current() }
        : { label: 'Open Settings', run: () => openSettingsSection('storage') },
    });
  }, [libraryNotice, notify, openSettingsSection]);
  /** The one status sentence of the controller; null until the first answer. */
  const headline: SystemStatusResponse['headline'] = engineLost
    ? {
        tone: 'problem',
        label: 'No answer',
        text: 'ZeroFrame does not answer, so nothing is recorded right now. It restarts by itself; if this stays, close ZeroFrame and open it again.',
      }
    : (status?.headline ?? null);
  const captureMode = settings?.mode ?? backend?.mode ?? null;
  /** What the first screen may promise: exactly what the chosen mode does. */
  const firstRunModeText =
    captureMode === 'full_match'
      ? 'ZeroFrame records every match of a supported game by itself.'
      : captureMode === 'session_continuous'
        ? 'ZeroFrame records the whole time a supported game is open.'
        : captureMode === 'competitive_replay'
          ? `In the chosen mode whole matches are not recorded: press ${settings?.hotkeyClip || 'F8'} in a game to save the last minutes, or choose another mode in Settings.`
          : '';
  const totalFavorites = useMemo(
    () => matches.reduce((sum, m) => sum + (m.favorite_count ?? 0), 0),
    [matches],
  );

  const exportCtaLabel = exporting
    ? exportProgress?.percent != null
      ? `Exporting… ${exportProgress.percent} %`
      : 'Exporting…'
    : exportDoneCopied
      ? exportPreset === 'shorts_9x16'
        ? 'Copied · ready to upload'
        : 'Copied · Ctrl+V in Discord'
      : exportPreset === 'discord_10mb'
        ? 'Export & copy <10 MB'
        : exportPreset === 'discord_25mb'
          ? 'Export & copy <25 MB'
          : exportPreset === 'shorts_9x16'
            ? hudRemix
              ? 'Export with kill feed'
              : 'Export for phones'
            : exportPreset === 'fast_trim'
              ? 'Export & copy lossless'
              : 'Export & copy';

  /** Which sound the chosen export really contains. The same words in Simple and Detailed. */
  const soundFor = (preset: ExportPreset) =>
    exportSound({
      preset,
      trackCount: Array.isArray(selectedClip?.audio_tracks) ? selectedClip.audio_tracks.length : undefined,
      audioMix,
      micCleanup: Object.values(micCleanup).some(Boolean),
      webcam: Boolean(webcamState.enabled && webcamState.sidecarId),
    });
  const sound = soundFor(exportPreset);
  const soundWithMix = soundFor('exact_trim');

  const footerMeta =
    exportPreset === 'shorts_9x16'
      ? `1080×1920 · upright${hudRemix ? ' with kill feed' : ''}  ·  ${Math.max(0, trimEnd - trimStart).toFixed(1)} s`
      : exportPlan
        ? `${exportPlan.recommendedHeight}p${exportPlan.recommendedFps}  ·  est. ${exportPlan.estimatedFinalMb.toFixed(1)} MB`
        : `${selectedClip?.height ?? 1080}p${Math.round(selectedClip?.fps ?? 60)}  ·  ${Math.max(0, trimEnd - trimStart).toFixed(1)} s selection`;

  const footerHint =
    exportPreset === 'shorts_9x16'
      ? 'Ready for YouTube Shorts, TikTok & Reels'
      : exportPreset === 'fast_trim'
        ? 'Copies the video as it is'
        : 'Then paste it in Discord';

  const wayfinderActions: WayfinderAction[] = useMemo(
    () => [
      {
        id: 'draw-telestrator',
        group: 'Watch and clip',
        title: 'Draw on the video',
        description: 'Arrows, circles and notes, saved at this spot of the match.',
        location: 'Matches › a match › below the video',
        shortcut: 'D',
        keywords: 'telestrator draw annotate coach tag arrow circle',
        icon: 'draw',
        disabled: !selectedClip,
        onSelect: () => {
          setTab('sessions');
          setDrawMode(true);
        },
      },
      {
        id: 'kills-reel',
        group: 'Watch and clip',
        title: 'Quick reels: kills, hype, laughs and rage',
        description: 'Makes one video of the best moments of a match.',
        location: 'Matches › a match',
        keywords: 'quick reels match reels kills hype laughs rage comedy compilation montage shorts',
        icon: 'reel',
        disabled: !selectedMatch,
        onSelect: () => {
          setTab('sessions');
          if (selectedMatch) {
            setMatchReelsInitialMode('kills');
            setDeathReelMatch(selectedMatch);
          }
        },
      },
      {
        id: 'death-reel',
        group: 'Watch and clip',
        title: 'Death review',
        description: 'Your deaths of this match in slow motion, to learn from them.',
        location: 'Matches › a match',
        keywords: 'death reel court review slow motion deaths',
        icon: 'death',
        disabled: !selectedMatch,
        onSelect: () => {
          setTab('sessions');
          if (selectedMatch) {
            setMatchReelsInitialMode('deaths');
            setDeathReelMatch(selectedMatch);
          }
        },
      },
      {
        id: 'weekly-recap',
        group: 'Watch and clip',
        title: 'Recap of your week',
        description: 'Wins, losses and your best moments of the last 7 or 30 days.',
        location: 'Home › Recap',
        keywords: 'recap wrapped weekly stats record wins losses',
        icon: 'recap',
        onSelect: () => {
          setTab('sessions');
          setWeeklyRecapOpen(true);
        },
      },
      {
        id: 'quick-trim',
        group: 'Watch and clip',
        title: 'Select 15 seconds here',
        description: 'Selects the 15 seconds around the spot you are watching.',
        location: 'Matches › a match › timeline',
        shortcut: 'I / O',
        keywords: 'trim cut clip selection 15s',
        icon: 'trim',
        disabled: !selectedClip,
        onSelect: () => {
          setTab('sessions');
          handleQuickTrim();
        },
      },
      {
        id: 'export-shorts-hud',
        group: 'Export and share',
        title: 'Export for phones, with kill feed',
        description: 'An upright video for Shorts, TikTok and Reels.',
        location: 'Matches › a match › Share',
        keywords: 'shorts tiktok reels vertical 9:16 hud remix',
        icon: 'shorts',
        disabled: !selectedClip,
        onSelect: () => {
          setTab('sessions');
          setExportPreset('shorts_9x16');
          setHudRemix(true);
          notify('Set to an upright video with the kill feed. Now click the export button at the bottom right.', 'mint');
        },
      },
      {
        id: 'export-discord',
        group: 'Export and share',
        title: 'Export for Discord, under 10 MB',
        description: 'Makes a small file and copies it. Then press Ctrl+V in Discord.',
        location: 'Matches › a match › Share',
        keywords: 'discord 10mb share clipboard paste',
        icon: 'discord',
        disabled: !selectedClip,
        onSelect: () => {
          setTab('sessions');
          setExportPreset('discord_10mb');
          notify('Set to Discord, under 10 MB. Now click the export button at the bottom right.', 'mint');
        },
      },
      {
        id: 'reel-builder',
        group: 'Export and share',
        title: 'Reel',
        description: 'Joins the best moments of many matches into one video.',
        location: 'Top bar › Reel',
        keywords: 'clip studio montage reel builder highlights favorites combine share',
        icon: 'reel',
        onSelect: () => {
          setTab('reels');
        },
      },
      {
        id: 'capture-console',
        group: 'Recording',
        title: 'Capture: what is recorded, and how',
        description: 'See if OBS is connected and choose what ZeroFrame records.',
        location: 'Settings › Recording',
        keywords: 'obs record capture mode full match replay buffer',
        icon: 'capture',
        onSelect: () => setTab('capture'),
      },
      {
        id: 'setup-wayfinder',
        group: 'Recording',
        title: 'Setup guide',
        description: 'Four short steps until your first recording.',
        location: 'Recorder › Setup guide',
        keywords: 'setup onboarding install obs profile first time guide',
        icon: 'wayfinder',
        onSelect: () => setWayfinderOpen(true),
      },
      {
        id: 'phone-alerts',
        group: 'Alerts and stream',
        title: 'Match found alerts',
        description: 'On your phone or in Discord when a match is found.',
        location: 'Settings › Alerts',
        keywords: 'ntfy phone push discord webhook queue alert afk',
        icon: 'alerts',
        onSelect: () => openSettingsSection('alerts'),
      },
      {
        id: 'stream-extension',
        group: 'Alerts and stream',
        title: 'Streaming tools',
        description: 'An overlay for your stream, and buttons on your phone.',
        location: 'Settings › Streaming',
        keywords: 'stream twitch overlay browser source phone deck qr',
        icon: 'stream',
        onSelect: () => setTab('stream'),
      },
      {
        id: 'squad-hub',
        group: 'Alerts and stream',
        title: 'Squad: share clips with friends',
        description: 'A private place for you and your friends. Invite them and share clips.',
        location: 'Top bar › Squad',
        keywords: 'squad hub friends locker room invite join share clip link tunnel cloudflare team',
        icon: 'discord',
        onSelect: () => setTab('squad'),
      },
      {
        id: 'squad-hub-tour',
        group: 'Alerts and stream',
        title: 'Tour of the Squad page',
        description: 'Shows step by step how to invite friends and share clips.',
        location: 'Top bar › Squad › Tour',
        keywords: 'tour guide tutorial walkthrough spotlight help squad hub new',
        icon: 'discord',
        onSelect: () => {
          void wayfinderApi
            .startTour('squad-hub-v8')
            .then((s) => setWayfinderHighlight(s.highlight))
            .catch((err: unknown) => notifyError(err, 'The tour could not be started.'));
        },
      },
      {
        id: 'pc-fps-optimizer',
        group: 'Performance',
        title: 'PC settings for more FPS',
        description: 'Checks Windows, OBS and your games. You decide what changes.',
        location: 'FPS',
        keywords: 'fps optimizer lag stutter performance ini settings',
        icon: 'fps',
        onSelect: () => openSettingsSection('performance'),
      },
      {
        id: 'game-hubs-fps',
        group: 'Performance',
        title: 'Your games: recording, FPS and widget',
        description: 'How each game is recorded, its FPS, and help when the widget does not show.',
        location: 'Settings › Recording',
        keywords: 'game hub overwatch valorant finals fps history widget monitor troubleshoot',
        icon: 'capture',
        onSelect: () => setTab('capture'),
      },
      {
        id: 'copy-fps-ai-prompt',
        group: 'Performance',
        title: 'Ask an AI chat about your FPS',
        description: 'Copies a text about your PC that you can paste into ChatGPT, Claude or Gemini.',
        location: 'FPS',
        keywords: 'copy fps ai prompt llm chatgpt claude gemini optimize diagnostics pack',
        icon: 'fps',
        onSelect: () => {
          openSettingsSection('performance');
          void getFpsAiDiagnosticsPack()
            .then(async (res) => {
              try {
                await navigator.clipboard.writeText(res.markdownPrompt);
                notify('Copied. Paste it into ChatGPT, Claude or Gemini.', 'mint');
              } catch {
                notify('The text could not be copied. Use “Copy the text” here in Settings.');
              }
            })
            .catch((err: unknown) => notifyError(err, 'The text could not be made. Try again in Settings.'));
        },
      },
      {
        id: 'fps-guard-check',
        group: 'Performance',
        title: 'Measure the load of OBS',
        description: 'Shows how much of your graphics card OBS uses right now.',
        location: 'FPS',
        keywords: 'fps guard gpu health check obs lag benchmark',
        icon: 'fps',
        onSelect: () => {
          openSettingsSection('performance');
          // The page is still being built. The parts above it push it down once more.
          for (const ms of [150, 600, 1500]) {
            window.setTimeout(() => document.getElementById('zf-obs-load')?.scrollIntoView({ block: 'start' }), ms);
          }
          void api
            .getFpsGuard(true)
            .then((res) => {
              setFpsGuard(res.fpsGuard);
              notify(fpsGuardText(res.fpsGuard), 'mint');
            })
            .catch((err: unknown) => notifyError(err, 'The load could not be measured.'));
        },
      },
    ],
    [selectedClip, selectedMatch, notify, openSettingsSection],
  );

  const pageLoading = engineLost ? <NoAnswerNote /> : <div style={{ padding: 32, color: 'var(--ink-muted)' }}>Loading…</div>;
  const workspaceProps: import('../next/settings/types').WorkspaceProps = {
    channel: health?.channel ?? 'stable',
    widgetTroubleshootFeedback: widgetTroubleshootFeedback,
    onOpenWayfinder: () => setWayfinderOpen(true),
    onNavigateSettings: (section) => openSettingsSection(section),
    onToast: (message, tone) => notify(message, tone === 'accent' ? 'error' : 'mint'),
    engineLost: engineLost,
    status: liveStatus,
    settings: settings,
    onToggleAlertChannels: async (patch) => {
            try {
              const res = await api.updateAlertChannels(patch);
              setSettings(res.settings);
              setAlertsMuted(Boolean(res.alertChannels.sessionMuted));
              const onList = [
                res.alertChannels.ntfyEnabled && res.alertChannels.ntfyConfigured ? 'phone' : null,
                res.alertChannels.discordEnabled && res.alertChannels.discordConfigured ? 'Discord' : null,
              ].filter(Boolean);
              notify(
                onList.length > 0
                  ? `Alerts are on: ${onList.join(' and ')}`
                  : 'Phone and Discord alerts are off until you switch them on again.',
                'mint',
              );
            } catch (err) {
              notifyError(err, 'The alerts could not be changed.');
            }
          },
    setup: liveSetup,
    configAudit: configAudit,
    matchDetector: engineLost ? null : matchDetector,
    fpsGuard: fpsGuard,
    fpsSessions: fpsSessions,
    perfLogs: perfLogs,
    videoSettings: videoSettings,
    qualityPreset: qualityPreset,
    samplingFps: samplingFps,
    optimizingFps: optimizingFps,
    onModeChange: async (mode: CaptureMode) => {
            try {
              await api.setCaptureMode({ mode });
              await refreshSystem();
              notify(`ZeroFrame now records: ${CAPTURE_MODE_NAMES[mode]}`, 'mint');
            } catch (err) {
              notifyError(err, 'The capture mode could not be changed.');
            }
          },
    onSwitchGameProfile: async (game: GameId) => {
            try {
              const res = await api.switchGameProfile(
                game,
                game === 'valorant' || game === 'the_finals' ? 'wgc' : undefined,
              );
              await refreshSystem();
              notify(`Capture is set up for ${res.policy.displayName}.`, 'mint');
            } catch (err) {
              notifyError(err, 'The game could not be switched.');
            }
          },
    onToggleMatchDetector: async (enabled) => {
            try {
              const res = await api.setMatchDetector(enabled);
              setMatchDetector(res.matchDetector);
              notify(enabled ? 'ZeroFrame finds and records your matches by itself.' : 'Matches are no longer found by themselves. Record with your record key.');
            } catch (err) {
              notifyError(err, 'The setting could not be saved.');
            }
          },
    onUpdateCaptureRules: async (patch, message) => {
            try {
              const res = await api.patchSettings(patch);
              setSettings(res.settings);
              notify(message, 'mint');
            } catch (err) {
              notifyError(err, 'The setting could not be saved.');
            }
          },
    onToggleSuspendOcrInMatch: async (suspend) => {
            try {
              const res = await api.updateSettings({ maxFpsSuspendOcrInMatch: suspend });
              setSettings(res.settings);
              await refreshSystem();
              notify(
                suspend
                  ? 'Max-FPS on: the screen is checked less often during a match'
                  : 'Max-FPS off: the screen is checked every few seconds during a match',
                'mint',
              );
            } catch (err) {
              notifyError(err, 'The setting could not be saved.');
            }
          },
    onToggleGameWatcher: async (enabled) => {
            try {
              await api.toggleGameWatcher({ enabled });
              await refreshSystem();
              notify(enabled ? 'ZeroFrame gets ready when a game starts.' : 'ZeroFrame no longer gets ready by itself when a game starts.');
            } catch (err) {
              notifyError(err, 'The setting could not be saved.');
            }
          },
    onVideoChange: async (w, h, fps, quality) => {
            const before = { video: videoSettings, quality: qualityPreset };
            const sizeChanged =
              w !== videoSettings.outputWidth || h !== videoSettings.outputHeight || fps !== videoSettings.fps;
            setVideoSettings({ outputWidth: w, outputHeight: h, fps });
            if (quality) setQualityPreset(quality);
            try {
              // Only what was changed is sent, so the other setting stays what it is.
              await api.setVideoSettings({
                ...(sizeChanged || !quality ? { outputWidth: w, outputHeight: h, fps } : {}),
                ...(quality ? { qualityPreset: quality } : {}),
              });
              notify(
                quality && !sizeChanged ? 'Quality saved for the next recording.' : `Saved ${h}p${fps} for the next recording.`,
                'mint',
              );
            } catch (err) {
              setVideoSettings(before.video);
              setQualityPreset(before.quality);
              notifyError(err, 'The video settings could not be saved.');
            }
          },
    onSaveReplay: async () => {
            try {
              const res = await api.saveReplay({ reason: 'studio_button' });
              await refreshMatches();
              notify(
                res.fallback
                  ? res.marker
                    ? `Bookmarked at ${formatCompactDur(res.marker.timestamp_sec)} in the running recording. No separate clip was saved.`
                    : 'Bookmarked in the running recording. No separate clip was saved.'
                  : 'Replay saved!',
                'mint',
              );
            } catch (err) {
              notifyError(err, 'The clip could not be saved.');
            }
          },
    onMinimizeToTray: () => {
            if (!postNativeMessage({ type: 'minimizeToTray' })) {
              notify('Close this tab to leave ZeroFrame running in the Windows tray');
            }
          },
    onSampleFps: async () => {
            setSamplingFps(true);
            try {
              const res = await api.getFpsGuard(true);
              setFpsGuard(res.fpsGuard);
              notify(fpsGuardText(res.fpsGuard), 'mint');
            } catch (err) {
              notifyError(err, 'The load could not be measured.');
            } finally {
              setSamplingFps(false);
            }
          },
    onOptimizeFps: async () => {
            setOptimizingFps(true);
            try {
              const res = await api.optimizeFpsGuard();
              setFpsGuard(res.fpsGuard);
              notify(res.actions.length > 0 ? res.actions.join(' ') : 'Nothing had to be changed in OBS.', 'mint');
            } catch (err) {
              notifyError(err, 'The OBS settings could not be changed.');
            } finally {
              setOptimizingFps(false);
            }
          },
    onReconnectObs: async () => {
            await reconnectObs();
          },
    onInstallObsProfile: async () => {
            try {
              await api.installObsProfile();
              await Promise.all([refreshSystem(), loadVideoSettings().catch(() => {})]);
              notify('OBS is set up for your games.', 'mint');
            } catch (err) {
              notifyError(err, 'OBS could not be set up.');
            }
          },
    onPickClipsFolder: () => {
            if (!postNativeMessage({ type: 'pickFolder', currentPath: setup?.clipsDir || settings?.clipsDir })) {
              notify('Open the ZeroFrame app to choose a folder. It does not work in a browser.');
            }
          },
    onOpenPerfLogs: (dir) => handleRevealFile(dir),
    onUpdateThresholdDb: async (db) => {
            try {
              const res = await api.updateSettings({ hypeThresholdDb: db });
              setSettings(res.settings);
              notify('Saved. Used from the next match on.', 'mint');
            } catch (err) {
              notifyError(err, 'The setting could not be saved.');
            }
          },
    widgetPrefs: widgetPrefs,
    onUpdateWidgetPrefs: (patch) => void handleUpdateWidgetPrefs(patch),
    preflight: livePreflight,
    exportingDiagnostics: exportingDiagnostics,
    onRefreshPreflight: async () => {
            try {
              const [pf, opt] = await Promise.all([
                api.getPreflight(true),
                api.getFpsOptimizer(true).catch(() => null),
              ]);
              setPreflight(pf.preflight);
              if (opt?.optimizer) setOptimizer(opt.optimizer);
              await refreshSystem();
              notify('Checked again.', 'mint');
            } catch (err) {
              notifyError(err, 'The check did not work.');
            }
          },
    onExportDiagnostics: async () => {
            setExportingDiagnostics(true);
            try {
              const res = await api.exportDiagnostics();
              handleRevealFile(res.zipPath);
              notify(
                `Support file saved: ${res.fileName}. Passwords and private links are not in it.`,
                'mint',
              );
            } catch (err) {
              notifyError(err, 'The support file could not be saved.');
            } finally {
              setExportingDiagnostics(false);
            }
          },
    onUpdateAlertSettings: async (patch) => {
            try {
              const res = await api.updateSettings(patch);
              setSettings(res.settings);
              notify('Saved', 'mint');
            } catch (err) {
              notifyError(err, 'The alert settings could not be saved.');
            }
          },
    onGenerateNtfyTopic: async () => {
            try {
              const res = await api.generateNtfyTopic();
              setSettings(res.settings);
              notify('Your private address is ready. Type it into the ntfy app on your phone.', 'mint');
              return { topic: res.topic, url: res.url };
            } catch (err) {
              notifyError(err, 'The address could not be made.');
              return null;
            }
          },
    onTestQueueAlert: async (opts) => {
            try {
              const res = await api.testQueueAlert(opts);
              if (opts.channel === 'local') {
                notify('You should hear a sound now.', 'mint');
              } else if (opts.channel === 'ntfy') {
                notify(
                  res.ntfy.sent
                    ? 'Sent. Look at your phone.'
                    : res.ntfy.error || 'The test alert was not delivered.',
                  res.ntfy.sent ? 'mint' : 'error',
                );
              } else if (opts.channel === 'discord') {
                notify(
                  res.discord.sent
                    ? 'Sent. Look at your Discord channel.'
                    : res.discord.error || 'The test alert was not delivered.',
                  res.discord.sent ? 'mint' : 'error',
                );
              }
            } catch (err) {
              notifyError(err, 'The test alert could not be sent.');
            }
          },
    optimizer: optimizer,
    updateInfo: updateInfo,
    onInstallObs: async () => {
            try {
              const res = await api.installObs();
              if (res.method === 'browser' && res.downloadUrl) {
                if (!postNativeMessage({ type: 'openExternalUrl', url: res.downloadUrl })) {
                  window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
                }
              }
              notify(res.message || 'The OBS Studio installer starts now.', 'mint');
            } catch (err) {
              notifyError(err, 'The OBS installer could not be started.');
            }
          },
    onLaunchObs: async () => {
            try {
              await api.launchObs({ minimizeToTray: false });
              notify('Starting OBS Studio…', 'mint');
              window.setTimeout(() => void refreshSystem(), 3500);
            } catch (err) {
              notifyError(err, 'OBS Studio could not be started.');
            }
          },
    onToggleAutoStartObs: async (enabled) => {
            try {
              const res = await api.updateSettings({ autoStartObs: enabled });
              setSettings(res.settings);
              notify(
                enabled
                  ? 'OBS now starts together with ZeroFrame.'
                  : 'OBS no longer starts by itself.',
                'mint',
              );
            } catch (err) {
              notifyError(err, 'The setting could not be saved.');
            }
          },
    onLaunchRtss: async () => {
            try {
              await api.launchRtss();
              notify('RTSS was started.', 'mint');
              window.setTimeout(() => void refreshSystem(), 2000);
            } catch (err) {
              notifyError(err, 'RTSS could not be started.');
            }
          },
    onSaveObsPassword: async (pw) => {
            try {
              const res = await api.updateSettings({ obsWsPassword: pw });
              setSettings(res.settings);
              notify('Password saved', 'mint');
            } catch (err) {
              notifyError(err, 'The password could not be saved.');
            }
          },
    onApplyOptimizer: applyOptimizer,
    onRollbackOptimizer: async () => {
            try {
              const res = await api.rollbackFpsOptimizations();
              setOptimizer(res.report);
              await refreshSystem();
              notify(res.message, 'mint');
            } catch (err) {
              notifyError(err, 'The old settings could not be put back.');
            }
          },
    onCheckUpdates: async () => {
            try {
              const res = await api.checkUpdates(true);
              setUpdateInfo(res.update);
              notify(
                res.update.updateAvailable
                  ? `ZeroFrame ${res.update.latestVersion} is ready to install.`
                  : `You have the newest version (${res.update.currentVersion}).`,
                'mint',
              );
            } catch (err) {
              notifyError(err, 'ZeroFrame could not look for updates.');
            }
          },
    onDownloadUpdate: async () => {
            try {
              const res = await api.downloadUpdate();
              if (!res.checksumVerified) {
                notify('The update was not installed: the downloaded file could not be verified.', 'error');
                return;
              }
              notify('The download is complete. The installer starts now.', 'mint');
              if (!postNativeMessage({ type: 'launchInstaller', path: res.filePath, sha256: res.sha256 })) {
                handleRevealFile(res.filePath);
              }
            } catch (err) {
              notifyError(err, 'The update could not be downloaded.');
            }
          },
    onOpenExternalUrl: (url) => {
            if (!postNativeMessage({ type: 'openExternalUrl', url })) {
              window.open(url, '_blank', 'noopener,noreferrer');
            }
          },
    onWidgetTroubleshoot: (action) => {
            if (!postNativeMessage({ type: 'widgetTroubleshoot', action })) {
              const msg = 'This only works in the ZeroFrame app, not in a browser.';
              setWidgetTroubleshootFeedback({ ok: false, message: msg, ts: Date.now() });
              notify(msg, 'error');
            }
          },
  };

  const matchListProps: ComponentProps<typeof import('../components/MatchSidebar').MatchSidebar> = {
    previewsPaused: previewsPaused,
    mode: sessionsMode,
    onModeChange: setSessionsMode,
    matches: matches,
    mapCatalog: mapCatalog,
    valorantMapCatalog: valorantMapCatalog,
    theFinalsMapCatalog: theFinalsMapCatalog,
    gameFilter: gameFilter,
    selectedMatchId: selectedMatch?.id ?? null,
    selectedClipId: selectedClip?.id ?? null,
    sort: sort,
    filter: filter,
    search: search,
    storage: status?.storage ?? null,
    scanningFolder: scanningFolder,
    libraryReadOnly: Boolean(health?.libraryReadOnly),
    analyzingMatchId: analyzingMatchId,
    onSortChange: setSort,
    onFilterChange: setFilter,
    onGameFilterChange: setGameFilter,
    onSearchChange: setSearch,
    onSelectMatch: (match) => {
              setOpenedMatch(null);
              setSelectedMatchId(match.id);
              const firstClip = match.clips[0] ?? null;
              setSelectedClipId(firstClip?.id ?? null);
            },
    onSelectClip: (match, clip) => {
              setSelectedMatchId(match.id);
              setSelectedClipId(clip.id);
            },
    onToggleFavoriteClip: handleToggleFavoriteClip,
    onRenameClip: handleRenameClip,
    onDeleteClip: (clip) => handleDeleteClip(clip),
    onDeleteMatch: handleDeleteMatch,
    onBulkDeleteMatches: handleBulkDeleteMatches,
    onBulkDeleteClips: handleBulkDeleteClips,
    loaded: matchesLoaded,
    loadError: matchesError,
    onRetryLoad: () => void refreshMatches(),
    totalMatches: matchesTotal,
    hasMore: hasMoreMatches,
    loadingMore: loadingMoreMatches,
    onLoadMore: () => {
              setLoadingMoreMatches(true);
              setMatchLimit((n) => n + MATCH_PAGE);
            },
    onUpdateMatchMeta: async (matchId, meta) => {
              await api.updateMatchMeta(matchId, meta);
              await refreshMatches();
            },
    onBulkAutoRename: handleBulkAutoRename,
    onSaveMatchMeta: async (matchId, mapName, gameMode, result, matchType) => {
              await api.updateMatch(matchId, {
                map_name: mapName,
                game_mode: gameMode,
                ...(result !== undefined ? { result } : {}),
                ...(matchType !== undefined ? { queue_type: matchType } : {}),
              });
              await refreshMatches();
              notify(mapName ? `Map saved: ${mapName}` : 'Saved', 'mint');
            },
    onSaveMatchNotes: async (matchId, notes) => {
              await api.updateMatch(matchId, { notes });
              await refreshMatches();
              notify('Note saved', 'mint');
            },
    onBuildMatchReel: (match) => {
              openScopedReel({
                matchIds: [match.id],
                sources: ['favorites', 'suggested', 'custom'],
              });
            },
    onOpenDeathReel: (match) => {
              setMatchReelsInitialMode(undefined);
              setDeathReelMatch(match);
            },
    onOpenWeeklyRecap: () => setWeeklyRecapOpen(true),
    onAnalyzeMatch: (match) => void handleAnalyzeMatch(match.id),
    onLabelLibrary: () => {
              void api
                .labelLibrary(40)
                .then((res) => {
                  if (res.queued > 0) {
                    notify(
                      res.scheduler.canRunNow
                        ? `Labeling ${res.queued} match${res.queued === 1 ? '' : 'es'} in background (pauses if you launch a game)`
                        : `Queued ${res.queued} match${res.queued === 1 ? '' : 'es'} — will auto-label once game exits`,
                      'mint',
                    );
                  } else {
                    notify('All matches are read already, or in the queue', 'mint');
                  }
                })
                .catch((err) => notifyError(err, 'The matches could not be read.'));
            },
    onScanFolder: () => void handleScanFolder(),
    onOpenFolder: () => {
              const dir = setup?.clipsDir || settings?.clipsDir;
              if (dir) handleRevealFile(dir);
            },
    onOpenStorage: () => openSettingsSection('storage'),
  };

  const timelineProps: ComponentProps<typeof import('../components/PrecisionTimeline').PrecisionTimeline> = {
    mode: sessionsMode,
    match: selectedMatch,
    clip: selectedClip,
    durationSec: videoDuration,
    playheadSec: playheadSec,
    trimStart: trimStart,
    trimEnd: trimEnd,
    markers: selectedClip?.markers ?? [],
    favorites: selectedClip?.favorites ?? [],
    waveformPeaks: waveformPeaks,
    filmstripUrl: filmstripUrl,
    filmstripStatus: filmstripStatus,
    scanningAudio: scanningAudio,
    scanningKills: scanningKills,
    analyzingMatch: Boolean(selectedMatch && analyzingMatchId === selectedMatch.id),
    onSeek: seekTo,
    onTrimChange: (s, e) => {
                setTrimStart(s);
                setTrimEnd(e);
                setExportDoneCopied(false);
              },
    onSelectMarker: handleSelectMarker,
    onDismissMarker: (id) => void handleDismissMarker(id),
    onFavoriteMoment: (s, e) => void handleFavoriteMoment(s, e),
    onDeleteFavorite: (id) => void handleDeleteFavorite(id),
    onQuickTrim: handleQuickTrim,
    onTrimComedyMoment: (marker) => {
                const dur = Math.max(1, videoDuration);
                // Unified smart reaction window table: Laugh -10/+3, Hype -6/+4, Rage -7/+2
                const pre = marker.kind === 'laugh' ? 10 : marker.kind === 'rage' ? 7 : 6;
                const post = marker.kind === 'laugh' ? 3 : marker.kind === 'rage' ? 2 : 4;
                const s = Math.max(0, Number((marker.timestamp_sec - pre).toFixed(1)));
                const e = Math.min(dur, Number((marker.timestamp_sec + post).toFixed(1)));
                setTrimStart(s);
                setTrimEnd(Math.max(s + 1, e));
                setExportPreset('discord_10mb');
                setExportDoneCopied(false);
                seekTo(s);
                notify(`Clip Reaction (${Math.round(e - s)}s) around "${marker.label || marker.kind}" for Discord <10 MB`, 'mint');
              },
    onSplitMatchHere: (sec) => void handleSplitMatchHere(sec),
    onUndoSplit: splitParts ? () => void handleUndoSplit() : undefined,
    onScanAudio: () => void handleScanAudio(),
    onScanKills: () => void handleScanKills(),
    onAnalyzeMatch: () => void handleAnalyzeMatch(),
  };

  const railProps: ComponentProps<typeof import('../components/rail/ClipInspectorRailExtras').default> = {
    matchId: selectedMatch?.id ?? null,
    clipId: selectedClip?.id ?? null,
    hasMultiTrackAudio: (selectedClip?.audio_tracks?.length ?? 0) >= 4,
    micCleanup: micCleanup,
    onMicCleanupChange: setMicCleanup,
    onApplyAudioPreset: handleApplyAudioPreset,
    webcamState: webcamState,
    onWebcamStateChange: setWebcamState,
    onQuickExport: (target: QuickExportTarget) => {
                        const presetMap: Record<QuickExportTarget, ExportPreset> = {
                          discord_10mb: 'discord_10mb',
                          discord_25mb: 'discord_25mb',
                          full_quality: 'exact_trim',
                          shorts_9_16: 'shorts_9x16',
                        };
                        const nextPreset = presetMap[target];
                        setExportPreset(nextPreset);
                        void handleExportAndCopy(nextPreset);
                      },
  };

  const libraryProps: ComponentProps<typeof import('../components/library/LibraryView').default> = {
    previewsPaused: previewsPaused,
    onOpenMatch: (matchId, clipId) =>
                  // A replay without a match comes with its own id as match id.
                  void openRecording(matchId === clipId ? { clipId } : { matchId, clipId }),
    onToast: (msg, tone) =>
                  notify(msg, tone === 'success' ? 'mint' : tone === 'error' ? 'error' : 'accent'),
    hiddenIds: hiddenIds,
    onRestored: (item) => {
                  setDeletedItems((prev) => withoutRestored(prev, new Set([item.matchId ?? '', ...(item.clipIds ?? [])])));
                  notify(`"${plainTitle(item.title, item.game ?? '')}" is back.`, 'mint');
                },
    onLibraryChanged: () => {
                  void refreshMatches();
                  void refreshSystem({ includeExpensive: false });
                },
  };

  return {
    volumePct,
    setVolumePct,
    muted,
    setMuted,
    tab,
    setTab,
    wayfinderHighlight,
    setWayfinderHighlight,
    syncWayfinderState,
    switchTabForWayfinder,
    sessionsMode,
    setSessionsMode,
    loadedMatches,
    setLoadedMatches,
    matchesLoaded,
    setMatchesLoaded,
    matchesError,
    setMatchesError,
    matchesErrorRef,
    matchesTotal,
    setMatchesTotal,
    matchLimit,
    setMatchLimit,
    loadingMoreMatches,
    setLoadingMoreMatches,
    openedMatch,
    setOpenedMatch,
    pendingDeletes,
    setPendingDeletes,
    pendingDeleteTimersRef,
    deletedItems,
    setDeletedItems,
    deletedItemsRef,
    keepsDeleted,
    setKeepsDeleted,
    mapCatalog,
    setMapCatalog,
    valorantMapCatalog,
    setValorantMapCatalog,
    theFinalsMapCatalog,
    setTheFinalsMapCatalog,
    gameFilter,
    setGameFilter,
    sort,
    setSort,
    filter,
    setFilter,
    search,
    setSearch,
    debouncedSearch,
    setDebouncedSearch,
    selectedMatchId,
    setSelectedMatchId,
    selectedClipId,
    setSelectedClipId,
    selectedClipIdRef,
    reelScopeMatchId,
    setReelScopeMatchId,
    reelScope,
    setReelScope,
    reelScopeNonce,
    setReelScopeNonce,
    reelMenuOpen,
    setReelMenuOpen,
    status,
    setStatus,
    health,
    setHealth,
    settings,
    setSettings,
    setup,
    setSetup,
    preflight,
    setPreflight,
    optimizer,
    setOptimizer,
    updateInfo,
    setUpdateInfo,
    exportingDiagnostics,
    setExportingDiagnostics,
    inactivityCountdown,
    setInactivityCountdown,
    inactivityNowSec,
    setInactivityNowSec,
    configAudit,
    setConfigAudit,
    matchDetector,
    setMatchDetector,
    fpsGuard,
    setFpsGuard,
    fpsSessions,
    setFpsSessions,
    perfLogs,
    setPerfLogs,
    videoSettings,
    setVideoSettings,
    qualityPreset,
    setQualityPreset,
    widgetPrefs,
    setWidgetPrefs,
    videoRef,
    videoStageRef,
    videoClickTimerRef,
    stemAudioRefs,
    isPlaying,
    setIsPlaying,
    stageHovered,
    setStageHovered,
    fsHudInteracting,
    setFsHudInteracting,
    isFullscreen,
    exitFullscreen,
    toggleFullscreen,
    fsHudVisible,
    wakeFsHud,
    playheadSec,
    setPlayheadSec,
    videoDuration,
    setVideoDuration,
    trimStart,
    setTrimStart,
    trimEnd,
    setTrimEnd,
    openedTrimRef,
    auditioning,
    setAuditioning,
    waveformPeaks,
    setWaveformPeaks,
    filmstripUrl,
    setFilmstripUrl,
    filmstripStatus,
    setFilmstripStatus,
    videoProxyClipId,
    setVideoProxyClipId,
    renamingActiveClip,
    setRenamingActiveClip,
    convertOpen,
    setConvertOpen,
    draftActiveClipTitle,
    setDraftActiveClipTitle,
    audioMix,
    setAudioMix,
    micCleanup,
    setMicCleanup,
    webcamState,
    setWebcamState,
    webcamVideoRef,
    exportPreset,
    setExportPreset,
    hudRemix,
    setHudRemix,
    exportPlan,
    setExportPlan,
    exporting,
    setExporting,
    exportProgress,
    setExportProgress,
    exportCancelledRef,
    exportsOpen,
    setExportsOpen,
    exportDoneCopied,
    setExportDoneCopied,
    lastCompletedExport,
    setLastCompletedExport,
    previewExportOpen,
    setPreviewExportOpen,
    reelMenuRef,
    exportPreviewRef,
    drawMode,
    setDrawMode,
    deathReelMatch,
    setDeathReelMatch,
    matchReelsInitialMode,
    setMatchReelsInitialMode,
    weeklyRecapOpen,
    setWeeklyRecapOpen,
    paletteOpen,
    setPaletteOpen,
    tiltRefreshKey,
    setTiltRefreshKey,
    scanningFolder,
    setScanningFolder,
    scanningAudio,
    setScanningAudio,
    scanningKills,
    setScanningKills,
    analyzingMatchId,
    setAnalyzingMatchId,
    ownAnalysisRef,
    startOwnAnalysis,
    dropOwnAnalysis,
    samplingFps,
    setSamplingFps,
    sessionAlertsOpen,
    setSessionAlertsOpen,
    alertsMuted,
    setAlertsMuted,
    wayfinderOpen,
    setWayfinderOpen,
    wayfinderAutoCheckedRef,
    wayfinderAutoOpenedRef,
    widgetTroubleshootFeedback,
    setWidgetTroubleshootFeedback,
    openSettingsSection,
    optimizingFps,
    setOptimizingFps,
    playbackSpeedIdx,
    setPlaybackSpeedIdx,
    loopSelection,
    setLoopSelection,
    shortcutsOpen,
    setShortcutsOpen,
    shortcutsRef,
    preparingProxyClipId,
    setPreparingProxyClipId,
    missingFileClipId,
    setMissingFileClipId,
    settledVideoClipId,
    setSettledVideoClipId,
    streamWait,
    setStreamWait,
    lastStatsJob,
    setLastStatsJob,
    toasts,
    setToasts,
    toastIdRef,
    pendingLabSeekRef,
    closeToast,
    notify,
    notifyError,
    confirmRequest,
    setConfirmRequest,
    confirmResolveRef,
    answerConfirm,
    askConfirm,
    matches,
    hiddenIds,
    selectedMatch,
    selectedClip,
    openedMatchRef,
    pendingDeletesRef,
    matchesRequestRef,
    refreshMatches,
    refreshMatchesRef,
    hasMoreMatches,
    loadedMatchesRef,
    openRecording,
    linkedClipIdRef,
    loadVideoSettings,
    lastExpensiveRefreshAtRef,
    systemInFlightRef,
    sseDebounceTimerRef,
    ssePendingKindRef,
    lastPlayheadUiRef,
    refreshSystem,
    refreshSystemRef,
    scheduleSseRefresh,
    alertsAskCheckedRef,
    engineLost,
    setEngineLost,
    activeGameName,
    previewsPaused,
    clipFileMissing,
    waitingClipId,
    statsMissingMatchId,
    seekTo,
    openMoment,
    shelfId,
    setShelfId,
    pickArchiveFolder,
    settingsGroup,
    setSettingsGroup,
    matchFrom,
    applyPendingSeek,
    togglePlay,
    PLAYBACK_SPEEDS,
    playbackRate,
    pauseWhenLeft,
    stopStemAudition,
    handleToggleAudition,
    handleSelectMarker,
    handleDismissMarker,
    handleScanAudio,
    handleScanKills,
    handleAnalyzeMatch,
    watchedRef,
    noteWatched,
    handleReadStats,
    handleApplyAudioPreset,
    handleExportAndCopy,
    applyOptimizer,
    reconnectObs,
    handleCancelExport,
    handleScanFolder,
    scanFolderRef,
    handleRevealFile,
    deleteOnServer,
    deleteWithUndo,
    isProtectedClip,
    deletedNote,
    selectNeighbour,
    handleDeleteMatch,
    handleDeleteClip,
    keptNote,
    handleBulkDeleteMatches,
    handleBulkDeleteClips,
    handleBulkAutoRename,
    handleUpdateWidgetPrefs,
    handleRenameClip,
    handleTogglePin,
    handleToggleFavoriteClip,
    handleFavoriteMoment,
    handleDeleteFavorite,
    handleQuickTrim,
    splitParts,
    handleUndoSplit,
    handleSplitMatchHere,
    openScopedReel,
    buildLocalDayRange,
    liveStatus,
    backend,
    obsConnected,
    obsNow,
    livePreflight,
    liveSetup,
    checkedObsRef,
    isStreamingLive,
    libraryNotice,
    headline,
    captureMode,
    firstRunModeText,
    totalFavorites,
    exportCtaLabel,
    soundFor,
    sound,
    soundWithMix,
    footerMeta,
    footerHint,
    wayfinderActions,
    pageLoading,
    workspaceProps,
    matchListProps,
    timelineProps,
    railProps,
    libraryProps,
  };
}

export type StudioState = ReturnType<typeof useStudioState>;
const StudioContext = createContext<StudioState | null>(null);

export function StudioProvider({ children }: { children: ReactNode }) {
  return <StudioContext.Provider value={useStudioState()}>{children}</StudioContext.Provider>;
}

export function useStudio(): StudioState {
  const value = useContext(StudioContext);
  if (!value) throw new Error('useStudio needs StudioProvider');
  return value;
}
