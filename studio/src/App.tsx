import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import './styles/studio.css';
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Clipboard,
  Compass,
  Edit3,
  ExternalLink,
  Eye,
  Film,
  FolderOpen,
  Repeat,
  Palette,
  Pause,
  Pencil,
  Pin,
  Play,
  Search,
  SkipBack,
  SkipForward,
  Star,
  Trash2,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { api, subscribeEvents, getFpsAiDiagnosticsPack } from './api';
import { AudioRack } from './components/AudioRack';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useEscapeKey } from './useEscapeKey';
import { PlayerTelestrator } from './components/PlayerTelestrator';
import { ALERTS_PROMPT_SUPPRESS_KEY, SessionAlertsPrompt } from './components/SessionAlertsPrompt';
import { MatchSidebar } from './components/MatchSidebar';
import { ConvertClipModal } from './components/ConvertClipModal';
import { PrecisionTimeline } from './components/PrecisionTimeline';
import { TiltChip } from './components/TiltChip';
import { WayfinderPalette, type WayfinderAction } from './components/WayfinderPalette';
import { applyMediaVolumeBoost, resumeAudioBooster } from './utils/audioBoost';
import { wayfinderApi, type WayfinderHighlight } from './wayfinderApi';

// Lazy-loaded heavy workspaces & modals (keeps initial Studio paint lean and fast!)
const CaptureGuardView = lazy(() =>
  import('./components/CaptureGuardView').then((m) => ({ default: m.CaptureGuardView })),
);
const ReelBuilderView = lazy(() =>
  import('./components/ReelBuilderView').then((m) => ({ default: m.ReelBuilderView })),
);
const MatchReelsModal = lazy(() =>
  import('./components/MatchReelsModal').then((m) => ({ default: m.MatchReelsModal })),
);
const SetupWayfinderModal = lazy(() =>
  import('./components/SetupWayfinderModal').then((m) => ({ default: m.SetupWayfinderModal })),
);
const WeeklyRecapModal = lazy(() =>
  import('./components/WeeklyRecapModal').then((m) => ({ default: m.WeeklyRecapModal })),
);
const SquadHubView = lazy(() => import('./components/SquadHubView'));
const WayfinderSpotlightOverlay = lazy(() => import('./components/WayfinderSpotlightOverlay'));
const WAYFINDER_TABS: readonly StudioTab[] = ['sessions', 'reels', 'capture', 'stream', 'squad', 'settings'];
import type {
  ActiveInactivityCountdown,
  AudioMixConfig,
  CaptureMode,
  ClipRecord,
  ExportPreset,
  ExportRecord,
  FpsGuardReport,
  FpsOptimizerReport,
  FpsSessionRecord,
  GameConfigAuditResponse,
  GameId,
  HealthResponse,
  MarkerRecord,
  MatchDetectorStatus,
  MatchFilterKey,
  MatchSortKey,
  MatchSummary,
  Ow2MapEntry,
  TheFinalsMapEntry,
  PerfLogSummary,
  PreflightReport,
  ReelScope,
  ReleaseUpdateInfo,
  SessionsViewMode,
  SetupCheckResponse,
  SmartDiscordPlan,
  StudioTab,
  SystemStatusResponse,
  ValorantMapEntry,
  WidgetPrefs,
  ZeroFrameSettings,
} from './types';

function postNativeMessage(msg: Record<string, unknown>): boolean {
  try {
    const w = window as unknown as {
      chrome?: { webview?: { postMessage?: (data: unknown) => void } };
    };
    if (w.chrome?.webview?.postMessage) {
      w.chrome.webview.postMessage(msg);
      return true;
    }
  } catch {
    // running in standalone browser
  }
  return false;
}

function formatTimecodeMs(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.000';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.floor((sec - Math.floor(sec)) * 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

const DEFAULT_AUDIO_MIX: AudioMixConfig = {
  mode: 'custom',
  tracks: {
    game: { enabled: true, gain: 1.0 },
    discord: { enabled: false, gain: 0.7 },
    mic: { enabled: true, gain: 1.05 },
  },
};

type ThemeProfileId =
  | 'oled_violet'
  | 'oled_gold'
  | 'oled_emerald'
  | 'oled_sakura'
  | 'oled_ice'
  | 'oled-pitch'
  | 'oled-crimson'
  | 'oled-ember'
  | 'astra-charcoal'
  | 'cyber-mint'
  | 'cobalt-contrast';

type FontSizePreset = 'compact' | 'standard' | 'large';
type SurfacePreset = 'solid' | 'subtle' | 'glass';

const THEME_PROFILES: Array<{ id: ThemeProfileId; label: string; swatch: string; ring: string; oled?: boolean }> = [
  { id: 'oled_violet', label: 'OLED Violet', swatch: '#E879F9', ring: '#A855F7', oled: true },
  { id: 'oled_gold', label: 'OLED Championship Gold', swatch: '#F59E0B', ring: '#FACC15', oled: true },
  { id: 'oled_emerald', label: 'OLED Emerald', swatch: '#34D399', ring: '#10B981', oled: true },
  { id: 'oled_sakura', label: 'OLED Sakura', swatch: '#F472B6', ring: '#FB7185', oled: true },
  { id: 'oled_ice', label: 'OLED Glacial Ice', swatch: '#60A5FA', ring: '#38BDF8', oled: true },
  { id: 'oled-pitch', label: 'OLED Pitch', swatch: '#000000', ring: '#ff8c5a' },
  { id: 'oled-crimson', label: 'OLED Crimson', swatch: '#000000', ring: '#ff4655' },
  { id: 'oled-ember', label: 'OLED Ember', swatch: '#000000', ring: '#f2b84b' },
  { id: 'astra-charcoal', label: 'Astra Charcoal', swatch: '#1b1c1f', ring: '#ff9261' },
  { id: 'cyber-mint', label: 'Cyber Mint', swatch: '#081115', ring: '#2ee6b8' },
  { id: 'cobalt-contrast', label: 'Cobalt Contrast', swatch: '#0c1322', ring: '#38bdf8' },
];

type SettingsSection = 'obs' | 'performance' | 'alerts' | 'storage' | 'windows';
/** Legacy ids from older Wayfinder / command links map onto the 5 clean Settings tabs. */
const LEGACY_SETTINGS_SECTIONS = { optimizer: 'performance', system: 'storage', windows_ai: 'performance' } as const;
type SettingsSectionInput = SettingsSection | keyof typeof LEGACY_SETTINGS_SECTIONS;

const STUDIO_TAB_LABELS: Record<StudioTab, string> = {
  sessions: 'Sessions',
  reels: 'Reels',
  capture: 'Capture',
  stream: 'Stream',
  squad: 'Squad Hub',
  settings: 'Settings',
};

export function App() {
  const [theme, setTheme] = useState<ThemeProfileId>(() => {
    try {
      const saved = window.localStorage.getItem('zf_theme') as ThemeProfileId | null;
      if (saved && THEME_PROFILES.some((t) => t.id === saved)) return saved;
    } catch {}
    return 'oled-pitch';
  });
  const [fontSizePreset, setFontSizePreset] = useState<FontSizePreset>(() => {
    try {
      const s = window.localStorage.getItem('zf_font_size') as FontSizePreset | null;
      if (s === 'compact' || s === 'standard' || s === 'large') return s;
    } catch {}
    return 'standard';
  });
  const [surfacePreset, setSurfacePreset] = useState<SurfacePreset>(() => {
    try {
      const s = window.localStorage.getItem('zf_surface_mode') as SurfacePreset | null;
      if (s === 'solid' || s === 'subtle' || s === 'glass') return s;
    } catch {}
    return 'solid';
  });
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [themeAnchor, setThemeAnchor] = useState<{ top: number; right: number } | null>(null);
  const themeBtnRef = useRef<HTMLButtonElement | null>(null);
  const themePopRef = useRef<HTMLDivElement | null>(null);
  const toggleThemePopover = () => {
    const r = themeBtnRef.current?.getBoundingClientRect();
    if (r) setThemeAnchor({ top: r.bottom + 8, right: Math.max(8, window.innerWidth - r.right) });
    setAppearanceOpen((v) => !v);
  };
  useEffect(() => {
    if (!appearanceOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAppearanceOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (themePopRef.current?.contains(t) || themeBtnRef.current?.contains(t)) return;
      setAppearanceOpen(false);
    };
    const onResize = () => setAppearanceOpen(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', onResize);
    };
  }, [appearanceOpen]);
  const [hasMountedReels, setHasMountedReels] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem('zf_theme', theme);
    } catch {}
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.fontSize = fontSizePreset;
    try {
      window.localStorage.setItem('zf_font_size', fontSizePreset);
    } catch {}
  }, [fontSizePreset]);

  useEffect(() => {
    document.documentElement.dataset.surface = surfacePreset;
    try {
      window.localStorage.setItem('zf_surface_mode', surfacePreset);
    } catch {}
  }, [surfacePreset]);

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

  const [tab, setTab] = useState<StudioTab>('sessions');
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
    if (next === 'reels') setHasMountedReels(true);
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
  const [matches, setMatches] = useState<MatchSummary[]>([]);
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
  const [reelDraftCount, setReelDraftCount] = useState(0);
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
  const stemAudioRefs = useRef<{ game?: HTMLAudioElement; discord?: HTMLAudioElement; mic?: HTMLAudioElement }>({});
  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [videoDuration, setVideoDuration] = useState(30);
  const [trimStart, setTrimStart] = useState(0);
  const [trimEnd, setTrimEnd] = useState(15);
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
  const [exportPreset, setExportPreset] = useState<ExportPreset>('discord_10mb');
  const [hudRemix, setHudRemix] = useState(true);
  const [exportPlan, setExportPlan] = useState<SmartDiscordPlan | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportDoneCopied, setExportDoneCopied] = useState(false);
  const [lastCompletedExport, setLastCompletedExport] = useState<ExportRecord | null>(null);
  const [previewExportOpen, setPreviewExportOpen] = useState(false);
  useEscapeKey(previewExportOpen, () => setPreviewExportOpen(false));

  // Native Graduated Surface state (Telestrator, Death Reel, Weekly Recap, Tilt, Wayfinder)
  const [drawMode, setDrawMode] = useState(false);
  const [deathReelMatch, setDeathReelMatch] = useState<MatchSummary | null>(null);
  const [matchReelsInitialMode, setMatchReelsInitialMode] = useState<import('./types').MatchReelMode | undefined>(undefined);
  const [weeklyRecapOpen, setWeeklyRecapOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tiltRefreshKey, setTiltRefreshKey] = useState(0);

  // Busy flags & toast
  const [scanningFolder, setScanningFolder] = useState(false);
  const [scanningAudio, setScanningAudio] = useState(false);
  const [scanningKills, setScanningKills] = useState(false);
  const [analyzingMatchId, setAnalyzingMatchId] = useState<string | null>(null);
  const [samplingFps, setSamplingFps] = useState(false);
  const [sessionAlertsOpen, setSessionAlertsOpen] = useState(false);
  const [wayfinderOpen, setWayfinderOpen] = useState(false);
  const wayfinderAutoCheckedRef = useRef(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsSection>('obs');
  const [settingsTabNonce, setSettingsTabNonce] = useState(0);
  const [settingsReturn, setSettingsReturn] = useState<{ tab: StudioTab; scrollTop: number } | null>(null);
  const workspaceScrollRef = useRef<HTMLDivElement | null>(null);
  const tabRef = useRef<StudioTab>('sessions');
  useEffect(() => {
    tabRef.current = tab;
    // Leaving Settings by any route other than the Back button drops the stale return point.
    if (tab !== 'settings') setSettingsReturn(null);
  }, [tab]);
  const [widgetTroubleshootFeedback, setWidgetTroubleshootFeedback] = useState<{
    ok: boolean;
    message: string;
    ts: number;
  } | null>(null);
  const openSettingsSection = useCallback((input: SettingsSectionInput) => {
    const section: SettingsSection = LEGACY_SETTINGS_SECTIONS[input as keyof typeof LEGACY_SETTINGS_SECTIONS] ?? (input as SettingsSection);
    // Remember where the user jumped from so Settings can offer a "← Back to …" button.
    const fromTab = tabRef.current;
    if (fromTab !== 'settings') {
      setSettingsReturn({ tab: fromTab, scrollTop: workspaceScrollRef.current?.scrollTop ?? 0 });
    }
    setSettingsInitialTab(section);
    setSettingsTabNonce((n) => n + 1);
    setTab('settings');
  }, []);
  const [optimizingFps, setOptimizingFps] = useState(false);
  const [playbackSpeedIdx, setPlaybackSpeedIdx] = useState(3);
  const [loopSelection, setLoopSelection] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [preparingProxyClipId, setPreparingProxyClipId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: 'accent' | 'mint' } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const pendingLabSeekRef = useRef<{ clipId?: string; timestampSec: number } | null>(null);

  const notify = useCallback((msg: string, tone: 'accent' | 'mint' = 'accent') => {
    setToast({ msg, tone });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  // Derive selected match & clip cleanly
  const selectedMatch = useMemo(
    () => matches.find((m) => m.id === selectedMatchId) ?? matches[0] ?? null,
    [matches, selectedMatchId],
  );

  const selectedClip: ClipRecord | null = useMemo(() => {
    if (selectedMatch) {
      const hit = selectedMatch.clips.find((c) => c.id === selectedClipId);
      if (hit) return hit;
      return selectedMatch.clips[0] ?? null;
    }
    return null;
  }, [selectedMatch, selectedClipId]);

  // Debounce search by 250ms so typing never hammers listMatches (Claude P1-10!)
  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(search), 250);
    return () => window.clearTimeout(t);
  }, [search]);

  // Fetch matches whenever sort / filter / gameFilter / debouncedSearch changes (no selectedClipId dep!)
  const refreshMatches = useCallback(async () => {
    try {
      const res = await api.getMatches({
        sort,
        filter,
        game: gameFilter === 'all' ? undefined : gameFilter,
        search: debouncedSearch,
        limit: 150,
      });
      setMatches(res.matches);
      setTiltRefreshKey((k) => k + 1);
      if (res.matches.length > 0) {
        setSelectedMatchId((prev) => {
          if (prev && res.matches.some((m) => m.id === prev)) return prev;
          const curClipId = selectedClipIdRef.current;
          if (curClipId) {
            const owner = res.matches.find((m) => m.clips.some((c) => c.id === curClipId));
            if (owner) return owner.id;
          }
          return res.matches[0]!.id;
        });
      }
    } catch {
      // ignore transient network glitches
    }
  }, [sort, filter, gameFilter, debouncedSearch]);

  const refreshMatchesRef = useRef(refreshMatches);
  refreshMatchesRef.current = refreshMatches;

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
          setSettings(cfg.settings);
          if (st.matchDetector) setMatchDetector(st.matchDetector);
          if (st.fpsGuard) setFpsGuard(st.fpsGuard);
          setInactivityCountdown(st.inactivityCountdown ?? null);
          return;
        }

        lastExpensiveRefreshAtRef.current = now;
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
          notify(`Could not load ${failedRequired.join(', ')} from the ZeroFrame controller. Retrying…`);
        }
        if (st) setStatus(st);
        if (hlth) setHealth(hlth);
        if (cfg) setSettings(cfg.settings);
        if (chk) setSetup(chk);
        if (st?.matchDetector) setMatchDetector(st.matchDetector);
        if (st?.fpsGuard) setFpsGuard(st.fpsGuard);
        if (fpsSess) setFpsSessions(fpsSess.sessions);
        if (perf?.summary) setPerfLogs(perf.summary);
        if (pf?.preflight) {
          setPreflight(pf.preflight);
          if (!wayfinderAutoCheckedRef.current) {
            wayfinderAutoCheckedRef.current = true;
            try {
              const done =
                window.localStorage.getItem('zeroframe_wayfinder_done_v1') === '1' ||
                window.localStorage.getItem('zeroframe.setupDismissed') === '1';
              if (!done && !pf.preflight.overallReady) {
                setWayfinderOpen(true);
              }
            } catch {
              // ignore storage restrictions
            }
          }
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
  }, []);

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

  // Only prompt on startup if user has configured at least one alert channel AND hasn't opted out
  useEffect(() => {
    if (!settings) return;
    try {
      if (window.localStorage.getItem(ALERTS_PROMPT_SUPPRESS_KEY) === '1') return;
      if (sessionStorage.getItem('zf_session_alerts_prompted_v1')) return;
      const anyConfigured = Boolean(settings.queueAlertNtfyUrlSet || settings.queueAlertDiscordWebhookSet);
      sessionStorage.setItem('zf_session_alerts_prompted_v1', '1');
      if (!anyConfigured) return;
      setSessionAlertsOpen(true);
    } catch {
      // ignore storage restrictions
    }
  }, [settings]);

  // One-time initial load for system, map catalog, game config audit, and video settings (never re-runs on clip click!)
  useEffect(() => {
    void refreshSystem();
    void api
      .getMatchCatalog()
      .then((r) => {
        setMapCatalog(r.maps);
        if (Array.isArray(r.valorantMaps)) setValorantMapCatalog(r.valorantMaps);
        if (Array.isArray(r.theFinalsMaps)) setTheFinalsMapCatalog(r.theFinalsMaps);
      })
      .catch(() => {});
    void api
      .getGameConfigAudit()
      .then((audit) => setConfigAudit(audit))
      .catch(() => {});
    void api
      .getWidgetPrefs()
      .then((r) => setWidgetPrefs(r.prefs))
      .catch(() => {});
    void api
      .getVideoSettings()
      .then((v) =>
        setVideoSettings({
          outputWidth: v.outputWidth || 1920,
          outputHeight: v.outputHeight || 1080,
          fps: v.fps || 60,
        }),
      )
      .catch(() => {});
  }, [refreshSystem]);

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
      } | null;
      if (data?.type === 'folderPicked' && data.path) {
        void api
          .updateSettings({ clipsDir: data.path })
          .then(async () => {
            await api.scanFolder();
            await refreshMatches();
            await refreshSystem({ includeExpensive: true });
            notify(`Clips folder updated to ${data.path}`, 'mint');
          })
          .catch((err) => notify(err instanceof Error ? err.message : 'Folder update failed'));
      } else if (data?.type === 'widgetTroubleshootResult' && data.message) {
        const ok = Boolean(data.ok);
        setWidgetTroubleshootFeedback({ ok, message: data.message, ts: Date.now() });
        notify(data.message, ok ? 'mint' : 'accent');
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

  // Real-time SSE subscription — mounted ONCE for app lifetime (coalesced refresh; zero request storms)
  useEffect(() => {
    const unsubscribe = subscribeEvents(
      (eventName, payload) => {
        if (eventName === 'audio.health' && payload) {
          setStatus((prev) => (prev ? { ...prev, audioHealth: payload as SystemStatusResponse['audioHealth'] } : prev));
        } else if (eventName === 'match.state' && payload) {
          setMatchDetector(payload as MatchDetectorStatus);
        } else if (eventName === 'fps.guard' && payload) {
          setFpsGuard(payload as FpsGuardReport);
        } else if (eventName === 'analysis.completed') {
          setAnalyzingMatchId(null);
          scheduleSseRefresh('matches_and_status');
          const job = (payload as { job?: { markers_added?: number } } | null)?.job;
          const added = job?.markers_added ?? 0;
          notify(
            added > 0
              ? `Match analysis complete (+${added} event markers)`
              : 'Match analysis complete (up to date)',
            'mint',
          );
        } else if (eventName === 'analysis.deferred') {
          setAnalyzingMatchId(null);
          notify('Analysis paused while game is active — will auto-resume when idle');
        } else if (eventName === 'analysis.failed') {
          setAnalyzingMatchId(null);
          const errMsg = (payload as { job?: { error?: string } } | null)?.job?.error;
          notify(errMsg || 'Match analysis failed');
        } else if (
          eventName === 'replay.saved' ||
          eventName === 'segment.created' ||
          eventName === 'match.created' ||
          eventName === 'match.updated' ||
          eventName === 'clip.updated' ||
          eventName === 'clip.deleted' ||
          eventName === 'clips.scanned' ||
          eventName === 'scanner.completed'
        ) {
          scheduleSseRefresh('matches_and_status');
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
            notify(ev.title || 'INACTIVITY WARNING — Move in-game now!');
          } else if (ev.kind === 'match_found') {
            notify(ev.title || 'Match Found!', 'mint');
          }
        } else if (eventName === 'queue.inactivity_cleared') {
          setInactivityCountdown(null);
        } else if (eventName === 'capture.error' && payload) {
          const ce = payload as { action?: string; message?: string };
          notify(`Capture error${ce.action ? ` (${ce.action})` : ''}: ${ce.message || 'Check OBS recording settings'}`);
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
        }
      },
      () => {},
    );
    return () => {
      unsubscribe();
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

    // Center initial trim window on the best highlight marker if present
    const validMarkers = (selectedClip.markers ?? []).filter((m) => !m.dismissed && m.kind !== 'death');
    if (validMarkers.length > 0) {
      const m = validMarkers[0]!;
      const s = Math.max(0, Number((m.timestamp_sec - 6).toFixed(1)));
      const e = Math.min(dur, Number(Math.max(s + 5, m.timestamp_sec + 9).toFixed(1)));
      setTrimStart(s);
      setTrimEnd(e);
      setPlayheadSec(s);
    } else {
      setTrimStart(0);
      setTrimEnd(Math.min(dur, 15));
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

  // Auto-load deferred filmstrip & waveform the exact moment the active game closes!
  const activeGameName = status?.gameWatcher?.activeGame ?? null;
  useEffect(() => {
    if (!selectedClip || activeGameName || filmstripStatus !== 'deferred_game_active') return;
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
  }, [activeGameName, selectedClip?.id, filmstripStatus]);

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
    if (videoRef.current) {
      videoRef.current.currentTime = clamped;
    }
  }, [videoDuration]);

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
        const ownerMatch = matches.find((m) => m.clips.some((c) => c.id === targetClipId));
        if (ownerMatch) {
          setSelectedMatchId(ownerMatch.id);
        }
        setSelectedClipId(targetClipId);
      }
      setTab('sessions');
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
  }, [matches, selectedClip?.id, videoDuration]);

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
  }, [playbackRate, selectedClip?.id, videoProxyClipId]);

  // Apply master volume/boost live to main video player whenever slider or mute changes
  useEffect(() => {
    if (!auditioning && videoRef.current) {
      applyMediaVolumeBoost(videoRef.current, volumePct, muted);
    }
  }, [volumePct, muted, auditioning, selectedClip?.id, videoProxyClipId]);

  // Auto-pause clip playback when minimized/hidden OR when focusing into an active game
  // so clip audio never bleeds into Overwatch 2 / VALORANT / THE FINALS while playing.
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
      if (status?.gameWatcher?.state === 'GAME_ACTIVE') pauseAllMedia();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
    };
  }, [status?.gameWatcher?.state]);

  // VOD Review Keyboard Shortcuts in Sessions tab (v7.3.0)
  useEffect(() => {
    if (tab !== 'sessions') return;
    const onKey = (e: KeyboardEvent) => {
      // Never hijack browser/OS chords (Ctrl+F, Ctrl+R, Alt+Left, ...)
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (e.key === 'Escape' && shortcutsOpen) {
        e.preventDefault();
        setShortcutsOpen(false);
        return;
      }
      // Any open modal/dialog owns the keyboard; keys on focused buttons/links keep their native behaviour
      if (shortcutsOpen || document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      if ((e.code === 'Space' || e.key === 'Enter') && (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY')) return;
      if (e.code === 'Space' || e.key === 'k' || e.key === 'K') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'j' || e.key === 'J') {
        e.preventDefault();
        seekTo(playheadSec - 5);
      } else if (e.key === 'l' || e.key === 'L') {
        e.preventDefault();
        seekTo(playheadSec + 5);
      } else if (e.key === ',') {
        e.preventDefault();
        if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
        seekTo(playheadSec - 1 / 60);
      } else if (e.key === '.') {
        e.preventDefault();
        if (videoRef.current && !videoRef.current.paused) videoRef.current.pause();
        seekTo(playheadSec + 1 / 60);
      } else if (e.key === '[') {
        e.preventDefault();
        setPlaybackSpeedIdx((i) => Math.max(0, i - 1));
      } else if (e.key === ']') {
        e.preventDefault();
        setPlaybackSpeedIdx((i) => Math.min(PLAYBACK_SPEEDS.length - 1, i + 1));
      } else if (e.key === 'd' || e.key === 'D') {
        if (selectedClip) {
          e.preventDefault();
          setDrawMode((v) => !v);
        }
      } else if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        setLoopSelection((v) => !v);
      } else if (e.key === 'f' || e.key === 'F') {
        if (selectedClip) {
          e.preventDefault();
          void handleToggleFavoriteClip(selectedClip);
        }
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        setMuted((v) => !v);
      } else if (e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        const s = Math.max(0, Math.min(playheadSec, trimEnd - 1));
        setTrimStart(Number(s.toFixed(1)));
      } else if (e.key === 'o' || e.key === 'O') {
        e.preventDefault();
        const end = Math.min(videoDuration, Math.max(playheadSec, trimStart + 1));
        setTrimEnd(Number(end.toFixed(1)));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        seekTo(playheadSec - (e.shiftKey ? 10 : 2));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        seekTo(playheadSec + (e.shiftKey ? 10 : 2));
      } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && matches.length > 1) {
        e.preventDefault();
        const curIdx = matches.findIndex((m) => m.id === selectedMatch?.id);
        const nextIdx =
          e.key === 'ArrowUp'
            ? Math.max(0, (curIdx < 0 ? 0 : curIdx) - 1)
            : Math.min(matches.length - 1, (curIdx < 0 ? 0 : curIdx) + 1);
        const target = matches[nextIdx];
        if (target) {
          setSelectedMatchId(target.id);
          setSelectedClipId(target.clips[0]?.id ?? null);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tab, togglePlay, playheadSec, trimStart, trimEnd, videoDuration, seekTo, shortcutsOpen, selectedClip, matches, selectedMatch]);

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
        const a = new Audio(`/api/clips/${encodeURIComponent(selectedClip.id)}/audio/${s.track}`);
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
      notify('Marker dismissed');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to dismiss marker');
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
        notify(`Found ${c.laugh} Laugh · ${c.rage} Rage · ${c.hype} Hype moments`, 'mint');
      } else {
        notify(res.detail || 'Audio scanned — no new vocal spikes above threshold');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Audio scan failed');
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
        notify('Deferred while game is running (0% FPS impact)');
      } else {
        notify(res.detail || `Event scan finished (${res.markersAdded} markers)`, 'mint');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Event scan failed');
    } finally {
      setScanningKills(false);
    }
  };

  const handleAnalyzeMatch = async (matchId?: string) => {
    const targetId = matchId ?? selectedMatch?.id;
    if (!targetId) return;
    setAnalyzingMatchId(targetId);
    try {
      const res = await api.analyzeMatch(targetId, { kind: 'full_match_events' });
      if (res.job.status === 'deferred_game_active') {
        setAnalyzingMatchId(null);
        notify('Queued — will run automatically as soon as your game closes (0% FPS tax)');
      } else {
        notify('Idle match analysis running (Kills, Deaths, POTG, Win/Loss & Audio)…', 'mint');
      }
    } catch (err) {
      setAnalyzingMatchId(null);
      notify(err instanceof Error ? err.message : 'Could not queue match analysis');
    }
  };

  const handleExportAndCopy = async () => {
    if (!selectedClip || exporting) return;
    setExporting(true);
    setExportDoneCopied(false);
    try {
      const created = await api.createExport({
        clipId: selectedClip.id,
        preset: exportPreset,
        startSec: trimStart,
        endSec: trimEnd,
        targetMb: exportPreset === 'discord_10mb' ? 10 : exportPreset === 'discord_25mb' ? 25 : undefined,
        hudRemix: exportPreset === 'shorts_9x16' ? hudRemix : undefined,
        audioMix,
      });

      let record = created.export;
      // Poll until FFmpeg finishes (stop immediately if queued-with-error or failed! Claude P1-4)
      const deadline = Date.now() + 90_000;
      while (
        (record.status === 'running' || (record.status === 'queued' && !record.error)) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 550));
        const polled = await api.getExport(record.id);
        record = polled.export;
      }

      if (record.status === 'completed') {
        setLastCompletedExport(record);
        const copied = await api.copyExportToClipboard(record.id);
        if (copied.copied) {
          setExportDoneCopied(true);
          notify(
            `Exported ${record.actual_mb?.toFixed(1) ?? '?'} MB & copied — press Ctrl+V in Discord!`,
            'mint',
          );
        } else {
          notify(`Exported ${record.actual_mb?.toFixed(1) ?? '?'} MB to ${record.output_path}`, 'mint');
        }
      } else {
        notify(record.error || `Export finished with status: ${record.status}`);
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  const handleScanFolder = async () => {
    setScanningFolder(true);
    try {
      const res = await api.scanFolder();
      await refreshMatches();
      await refreshSystem();
      notify(`Scanned clips folder (+${res.added} new, ${res.clips.length} total)`, 'mint');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Folder scan failed');
    } finally {
      setScanningFolder(false);
    }
  };

  const handleRevealFile = (filePath: string) => {
    if (!postNativeMessage({ type: 'revealInExplorer', path: filePath })) {
      notify(`File path: ${filePath}`);
    }
  };

  const handleDeleteClip = async (targetClip?: ClipRecord) => {
    const clipToDelete = targetClip ?? selectedClip;
    if (!clipToDelete) return;
    const msg = health?.libraryReadOnly
      ? `Remove "${clipToDelete.title}" from Canary's library view? (Your real VOD file on disk will NOT be touched.)`
      : `Delete "${clipToDelete.title}" from library and disk?`;
    if (!window.confirm(msg)) return;
    try {
      await api.deleteClip(clipToDelete.id, true);
      if (selectedClip?.id === clipToDelete.id) {
        setSelectedClipId(null);
      }
      await refreshMatches();
      await refreshSystem();
      notify('Clip deleted');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const handleDeleteMatch = async (match: MatchSummary) => {
    const label = match.map_name || (match.clip_count <= 1 ? match.clips[0]?.title || 'this clip' : `${match.clip_count} clips`);
    const prompt = health?.libraryReadOnly
      ? `Remove "${label}" from Canary's library view? (Your real VOD files on disk will NOT be touched.)`
      : match.clip_count <= 1
        ? `Delete "${label}" from library and disk?`
        : `Delete "${label}" and all ${match.clip_count} child clips from library and disk?`;
    if (!window.confirm(prompt)) return;
    try {
      const res = await api.deleteMatch(match.id, true);
      if (selectedMatch?.id === match.id) {
        setSelectedMatchId(null);
        setSelectedClipId(null);
      }
      await refreshMatches();
      await refreshSystem();
      notify(
        res.clipsDeleted <= 1
          ? 'Clip deleted'
          : `Deleted match and ${res.clipsDeleted} clips`,
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const handleBulkDeleteMatches = async (matchIds: string[]) => {
    if (matchIds.length === 0) return;
    if (
      !window.confirm(
        `Delete ${matchIds.length} selected ${matchIds.length === 1 ? 'session' : 'sessions'} and all their clips from library and disk?`,
      )
    ) {
      return;
    }
    try {
      const res = await api.bulkDeleteMatches(matchIds, true);
      if (selectedMatch && matchIds.includes(selectedMatch.id)) {
        setSelectedMatchId(null);
        setSelectedClipId(null);
      }
      await refreshMatches();
      await refreshSystem();
      notify(`Deleted ${res.matchesDeleted} sessions (${res.clipsDeleted} clips)`, 'mint');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Bulk delete failed');
    }
  };

  const handleBulkDeleteClips = async (clipIds: string[]) => {
    if (clipIds.length === 0) return;
    if (
      !window.confirm(
        `Delete ${clipIds.length} selected ${clipIds.length === 1 ? 'clip' : 'clips'} from library and disk?`,
      )
    ) {
      return;
    }
    try {
      const res = await api.bulkDeleteClips(clipIds, true);
      if (selectedClip && clipIds.includes(selectedClip.id)) {
        setSelectedClipId(null);
      }
      await refreshMatches();
      await refreshSystem();
      notify(`Deleted ${res.clipsDeleted} clips`, 'mint');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Bulk clip delete failed');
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
      notify(`Auto-renamed ${res.renamed} ${res.renamed === 1 ? 'clip' : 'clips'}`, 'mint');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Bulk auto-rename failed');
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
            ? 'Zero Impact (Widget Off · No Logs)'
            : patch.TelemetryMode === 'live_metrics'
              ? 'Live Metrics Only (No Storage)'
              : 'Monitor & Store (Post-Game Analysis)';
        notify(`Telemetry mode: ${label}`, 'mint');
      } else if (patch.OnlyShowInGame !== undefined) {
        notify(
          patch.OnlyShowInGame
            ? 'Widget set to auto-show ONLY while a game is active'
            : 'Widget pinned available on desktop',
          'mint',
        );
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Widget preferences update failed');
    }
  };

  const handleRenameClip = async (targetClip: ClipRecord, newTitle: string) => {
    const cleaned = newTitle.trim();
    if (!cleaned || cleaned === targetClip.title) return;
    try {
      await api.renameClip(targetClip.id, cleaned);
      await refreshMatches();
      notify(`Renamed clip to "${cleaned}"`, 'mint');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Rename failed');
    }
  };

  const handleTogglePin = async () => {
    if (!selectedClip) return;
    try {
      await api.togglePinClip(selectedClip.id, !selectedClip.pinned);
      await refreshMatches();
      notify(selectedClip.pinned ? 'Clip unpinned' : 'Clip pinned (protected from auto-purge)', 'mint');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Pin update failed');
    }
  };

  const handleToggleFavoriteClip = async (targetClip?: ClipRecord | null) => {
    const clip = targetClip ?? selectedClip;
    if (!clip) return;
    try {
      const res = await api.toggleClipFavorite(clip.id, clip.title);
      await refreshMatches();
      notify(
        res.favorited
          ? `★ Added "${clip.title}" to Favorites (protected from quota)`
          : `Removed "${clip.title}" from Favorites`,
        'mint',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not update favorite');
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
      notify(`★ Saved favorite moment (${(endSec - startSec).toFixed(1)}s) — survives rescans!`, 'mint');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not save favorite moment');
    }
  };

  const handleDeleteFavorite = async (favoriteId: string) => {
    try {
      await api.deleteFavorite(favoriteId);
      await refreshMatches();
      notify('Removed favorite moment');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not remove favorite');
    }
  };

  const handleQuickTrim = () => {
    if (!selectedClip) return;
    const dur = Math.max(1, videoDuration || selectedClip.duration_sec || 30);
    const start = Math.max(0, Number((playheadSec - 10).toFixed(2)));
    const end = Math.min(dur, Number(Math.max(start + 2, playheadSec + 5).toFixed(2)));
    setTrimStart(start);
    setTrimEnd(end);
    setExportDoneCopied(false);
    notify(`Quick Trim set (${(end - start).toFixed(1)}s around playhead)`, 'mint');
  };

  const handleSplitMatchHere = async (splitSec: number) => {
    if (!selectedMatch || !selectedClip) return;
    const mm = `${Math.floor(splitSec / 60)}:${String(Math.floor(splitSec % 60)).padStart(2, '0')}`;
    if (
      !window.confirm(
        `Split "${selectedMatch.map_name || 'this VOD'}" at ${mm} into two separate matches?\n\nThe physical MP4 file is NOT duplicated, and all ★ Favorites stay intact.`,
      )
    ) {
      return;
    }
    try {
      const res = await api.splitMatchAt(selectedMatch.id, {
        clipId: selectedClip.id,
        splitSec,
      });
      await refreshMatches();
      setSelectedMatchId(res.secondMatch.id);
      notify(`Split VOD into 2 logical matches cleanly at ${mm}!`, 'mint');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not split VOD');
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

  const backend = status?.backend;
  const isRecording = Boolean(backend?.recordingActive);
  const obsConnected = Boolean(backend?.connected);
  const isStreamingLive = obsConnected && backend?.streamingActive === true;
  const totalFavorites = useMemo(
    () => matches.reduce((sum, m) => sum + (m.favorite_count ?? 0), 0),
    [matches],
  );

  const exportCtaLabel = exporting
    ? 'Encoding…'
    : exportDoneCopied
      ? exportPreset === 'shorts_9x16'
        ? 'Copied · Ready to Upload'
        : 'Copied · Ctrl+V in Discord'
      : exportPreset === 'discord_10mb'
        ? 'Export & copy <10 MB'
        : exportPreset === 'discord_25mb'
          ? 'Export & copy <25 MB'
          : exportPreset === 'shorts_9x16'
            ? hudRemix
              ? 'Export 9:16 +HUD'
              : 'Export 9:16 Short'
            : 'Export & copy lossless';

  const footerMeta =
    exportPreset === 'shorts_9x16'
      ? `1080×1920 · 9:16 Vertical${hudRemix ? ' (+HUD)' : ''}  ·  ${Math.max(0, trimEnd - trimStart).toFixed(1)} s`
      : exportPlan
        ? `${exportPlan.recommendedHeight}p${exportPlan.recommendedFps}  ·  est. ${exportPlan.estimatedFinalMb.toFixed(1)} MB`
        : `${selectedClip?.height ?? 1080}p${Math.round(selectedClip?.fps ?? 60)}  ·  ${Math.max(0, trimEnd - trimStart).toFixed(1)} s selection`;

  const footerHint =
    exportPreset === 'shorts_9x16'
      ? 'Ready for YouTube Shorts, TikTok & Reels'
      : exportPreset === 'fast_trim'
        ? 'Instant lossless stream copy'
        : 'Then Ctrl + V in Discord';

  const wayfinderActions: WayfinderAction[] = useMemo(
    () => [
      {
        id: 'draw-telestrator',
        group: 'Review & Clip',
        title: 'Draw on VOD & Add Coach Tags',
        description: 'Sketch arrows, circles, or freehand notes directly on the video and save timestamped coach tags.',
        location: 'Sessions › Player Bar',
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
        group: 'Review & Clip',
        title: 'Match Reels Studio (Kills, Hype, Laughs & Rage)',
        description: 'Curate kills, multikills, squad laughs, hype pop-offs, or rage moments into 16:9, Shorts 9:16 +HUD, or Discord <10 MB.',
        location: 'Sessions › Focused Match',
        keywords: 'match reels kills hype laughs rage comedy compilation montage shorts',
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
        group: 'Review & Clip',
        title: 'Match Death Reel Picker',
        description: 'Pick deaths from the current match and render a slow-mo review reel with freeze cards.',
        location: 'Sessions › Focused Match',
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
        group: 'Review & Clip',
        title: 'Weekly Session Recap',
        description: 'See your 7-day or 30-day match record, top game, and optional Discord summary.',
        location: 'Sessions › Sidebar Header',
        keywords: 'recap wrapped weekly stats record wins losses',
        icon: 'recap',
        onSelect: () => {
          setTab('sessions');
          setWeeklyRecapOpen(true);
        },
      },
      {
        id: 'quick-trim',
        group: 'Review & Clip',
        title: 'Quick Trim 15s Around Playhead',
        description: 'Set a clean 15-second In/Out selection around where you are watching.',
        location: 'Sessions › Timeline Bar',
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
        group: 'Export & Share',
        title: 'Export Vertical Short (9:16 +HUD)',
        description: 'Switch the Export Footer to 1080×1920 vertical with pinned killfeed & health HUD.',
        location: 'Sessions › Export Footer',
        keywords: 'shorts tiktok reels vertical 9:16 hud remix',
        icon: 'shorts',
        disabled: !selectedClip,
        onSelect: () => {
          setTab('sessions');
          setExportPreset('shorts_9x16');
          setHudRemix(true);
          notify('Export Footer switched to Shorts 9:16 +HUD — click Export 9:16 +HUD at bottom-right', 'mint');
        },
      },
      {
        id: 'export-discord',
        group: 'Export & Share',
        title: 'Export for Discord (<10 MB Auto-Copy)',
        description: 'Encode under 10 MB and copy the file straight to your clipboard for Ctrl+V in Discord.',
        location: 'Sessions › Export Footer',
        keywords: 'discord 10mb share clipboard paste',
        icon: 'discord',
        disabled: !selectedClip,
        onSelect: () => {
          setTab('sessions');
          setExportPreset('discord_10mb');
          notify('Export Footer switched to Discord <10 MB', 'mint');
        },
      },
      {
        id: 'reel-builder',
        group: 'Export & Share',
        title: 'Clip Studio (Montages & Sharing)',
        description: 'Combine favorites and best moments across matches into one smooth montage for Discord or YouTube.',
        location: 'Top Nav › Clip Studio',
        keywords: 'clip studio montage reel builder highlights favorites combine share',
        icon: 'reel',
        onSelect: () => {
          setHasMountedReels(true);
          setTab('reels');
        },
      },
      {
        id: 'capture-console',
        group: 'Record & OBS',
        title: 'Capture Mode & Live Recording Console',
        description: 'Check OBS connection, active game profile, and recording/replay mode.',
        location: 'Top Nav › Capture',
        keywords: 'obs record capture mode full match replay buffer',
        icon: 'capture',
        onSelect: () => setTab('capture'),
      },
      {
        id: 'setup-wayfinder',
        group: 'Record & OBS',
        title: '2-Minute First-Time Setup Guide',
        description: 'Step-by-step checklist for OBS WebSocket, game profiles, FPS fix, and alerts.',
        location: 'Header › Setup Guide',
        keywords: 'setup onboarding install obs profile first time guide',
        icon: 'wayfinder',
        onSelect: () => setWayfinderOpen(true),
      },
      {
        id: 'phone-alerts',
        group: 'Alerts & Stream',
        title: 'Match Found Phone Push (ntfy) & Discord Alerts',
        description: 'Get pinged on your phone or Discord when queue pops or inactivity countdown triggers.',
        location: 'Settings › Alerts',
        keywords: 'ntfy phone push discord webhook queue alert afk',
        icon: 'alerts',
        onSelect: () => openSettingsSection('alerts'),
      },
      {
        id: 'stream-extension',
        group: 'Alerts & Stream',
        title: 'ZeroFrame Stream Overlay & Phone Deck',
        description: 'Opt-in OBS Browser Source overlay and QR-paired LAN phone remote.',
        location: 'Top Nav › Stream',
        keywords: 'stream twitch overlay browser source phone deck qr',
        icon: 'stream',
        onSelect: () => setTab('stream'),
      },
      {
        id: 'squad-hub',
        group: 'Alerts & Stream',
        title: 'Squad Hub & Locker Room (Host or Join Friends)',
        description: 'Host a private Squad Hub via Cloudflare Tunnel, invite friends, share clips to the Locker Room, and create browser share links.',
        location: 'Top Nav › Squad',
        keywords: 'squad hub friends locker room invite join share clip link tunnel cloudflare team',
        icon: 'discord',
        onSelect: () => setTab('squad'),
      },
      {
        id: 'squad-hub-tour',
        group: 'Alerts & Stream',
        title: 'Guided Tour: Squad Hub (v8.0)',
        description: 'Step-by-step spotlight tour: host or join, start a Quick Tunnel, invite friends, share clips, Squad Stacks, and VOD Review Rooms.',
        location: 'Top Nav › Squad › Guided Tour',
        keywords: 'tour guide tutorial walkthrough spotlight help squad hub new',
        icon: 'discord',
        onSelect: () => {
          void wayfinderApi
            .startTour('squad-hub-v8')
            .then((s) => setWayfinderHighlight(s.highlight))
            .catch((err: unknown) => notify(err instanceof Error ? err.message : 'Could not start the tour'));
        },
      },
      {
        id: 'pc-fps-optimizer',
        group: 'Performance',
        title: '1-Click PC FPS Optimizer & Game INI Audit',
        description: 'Audit Windows capture settings, OBS encoder, and OW2/Valorant config files.',
        location: 'Settings › PC Optimizer',
        keywords: 'fps optimizer lag stutter performance ini settings',
        icon: 'fps',
        onSelect: () => openSettingsSection('performance'),
      },
      {
        id: 'game-hubs-fps',
        group: 'Performance',
        title: 'Game Hubs, Per-Game FPS History & Widget Fixer',
        description: 'View Overwatch 2, Valorant & THE FINALS capture profiles, per-game match FPS history, FPS Guard schedule, and 2nd-monitor widget self-troubleshooter.',
        location: 'Top Nav › Capture',
        keywords: 'game hub overwatch valorant finals fps history widget monitor troubleshoot',
        icon: 'capture',
        onSelect: () => setTab('capture'),
      },
      {
        id: 'copy-fps-ai-prompt',
        group: 'Performance',
        title: 'Copy FPS AI Prompt',
        description: 'Copies the FPS Optimization AI prompt (PC specs + OBS data) to your clipboard and jumps to Settings to paste it into ChatGPT / Claude / Gemini.',
        location: 'Settings › FPS Optimization AI',
        keywords: 'copy fps ai prompt llm chatgpt claude gemini optimize diagnostics pack',
        icon: 'fps',
        onSelect: () => {
          openSettingsSection('performance');
          void getFpsAiDiagnosticsPack()
            .then(async (res) => {
              try {
                await navigator.clipboard.writeText(res.markdownPrompt);
                notify('FPS AI prompt copied — paste into ChatGPT / Claude / Gemini', 'mint');
              } catch {
                notify('Clipboard blocked — use “Copy Pastable AI / LLM Prompt” in Settings');
              }
            })
            .catch(() => notify('Could not build FPS AI prompt — use the Settings card'));
        },
      },
      {
        id: 'fps-guard-check',
        group: 'Performance',
        title: 'Run FPS Guard Health Check Now',
        description: 'Verify OBS GPU 3D usage and render lag are near 0% before queueing ranked.',
        location: 'Capture › FPS Guard',
        keywords: 'fps guard gpu health check obs lag benchmark',
        icon: 'fps',
        onSelect: () => {
          setTab('capture');
          void api
            .getFpsGuard(true)
            .then((res) => {
              setFpsGuard(res.fpsGuard);
              notify(
                `FPS Guard: Grade ${res.fpsGuard.grade} (${(res.fpsGuard.latest?.obsSmPct ?? 0).toFixed(1)}% OBS GPU)`,
                'mint',
              );
            })
            .catch(() => notify('FPS Guard check failed'));
        },
      },
    ],
    [selectedClip, selectedMatch, notify, openSettingsSection],
  );

  return (
    <div className="zf-shell">
      {/* 55px Astra Broadcast Header */}
      <header className="zf-header">
        <div className="zf-brand">
          <img src="/logo.png" alt="ZeroFrame" className="zf-logo" />
          <strong>ZeroFrame</strong>
          {(preflight?.version || updateInfo?.currentVersion) && (
            <button
              type="button"
              className="mono"
              title={
                updateInfo?.updateAvailable
                  ? `Update available: v${updateInfo.latestVersion} — click to open Setup & Updates`
                  : `ZeroFrame v${preflight?.version || updateInfo?.currentVersion} — click to check updates`
              }
              style={{
                marginLeft: 4,
                padding: '1px 6px',
                borderRadius: 999,
                fontSize: 10,
                cursor: 'pointer',
                background: updateInfo?.updateAvailable ? 'rgba(255, 146, 97, 0.18)' : 'rgba(255,255,255,0.06)',
                border: `1px solid ${updateInfo?.updateAvailable ? 'rgba(255, 146, 97, 0.5)' : 'var(--border)'}`,
                color: updateInfo?.updateAvailable ? 'var(--accent)' : 'var(--ink-muted)',
              }}
              onClick={() => openSettingsSection('obs')}
            >
              v{preflight?.version || updateInfo?.currentVersion}
              {updateInfo?.updateAvailable ? ' ↑' : ''}
            </button>
          )}
        </div>

        <nav className="zf-nav" aria-label="Primary navigation">
          <button
            type="button"
            className={`zf-nav-btn ${tab === 'sessions' ? 'active' : ''}`}
            data-wayfinder="tab-sessions"
            onClick={() => setTab('sessions')}
          >
            Sessions
            <span className="zf-nav-count">{matches.length}</span>
          </button>
          <button
            type="button"
            className={`zf-nav-btn ${tab === 'reels' ? 'active' : ''}`}
            data-wayfinder="tab-reels"
            onClick={() => {
              setHasMountedReels(true);
              setTab('reels');
            }}
          >
            Clip Studio
            {reelDraftCount > 0 ? (
              <span className="zf-nav-count">{reelDraftCount}</span>
            ) : totalFavorites > 0 ? (
              <span className="zf-nav-count" style={{ color: '#facc15' }}>★{totalFavorites}</span>
            ) : null}
          </button>
          <button
            type="button"
            className={`zf-nav-btn ${tab === 'capture' ? 'active' : ''}`}
            data-wayfinder="tab-capture"
            onClick={() => setTab('capture')}
          >
            Capture
          </button>
          <button
            type="button"
            className={`zf-nav-btn ${tab === 'stream' ? 'active' : ''}`}
            data-wayfinder="tab-stream"
            onClick={() => setTab('stream')}
          >
            Stream
            {isStreamingLive && (
              <span
                className="zf-nav-count zf-nav-live"
                title="Streaming live to your platform right now"
              >
                LIVE
              </span>
            )}
          </button>
          <button
            type="button"
            className={`zf-nav-btn ${tab === 'squad' ? 'active' : ''}`}
            data-wayfinder="tab-squad"
            onClick={() => setTab('squad')}
          >
            Squad
          </button>
          <button
            type="button"
            className={`zf-nav-btn ${tab === 'settings' ? 'active' : ''}`}
            data-wayfinder="tab-settings"
            onClick={() => setTab('settings')}
          >
            Settings
          </button>
        </nav>

        <div className="zf-header-right">
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            onClick={() => setPaletteOpen(true)}
            title="Find any ZeroFrame feature and jump directly to it (Ctrl+K)"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '3px 9px',
              fontSize: 11.5,
              border: '1px solid var(--border)',
              borderRadius: 999,
              background: 'var(--surface-2)',
              color: 'var(--ink-muted)',
            }}
          >
            <Search size={12} style={{ color: 'var(--accent)' }} />
            <span>Find feature…</span>
            <kbd className="mono" style={{ fontSize: 10, opacity: 0.75 }}>Ctrl+K</kbd>
          </button>
          {health?.libraryReadOnly && (
            <span
              className="mono"
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                padding: '3px 8px',
                borderRadius: 999,
                background: 'rgba(34, 211, 238, 0.14)',
                border: '1px solid rgba(34, 211, 238, 0.45)',
                color: '#67e8f9',
                whiteSpace: 'nowrap',
              }}
              title="Canary channel: reads your stable VOD library without modifying or deleting any VODs"
            >
              Canary · RO
            </span>
          )}
          <ErrorBoundary name="Tilt indicator">
            <TiltChip
              refreshKey={tiltRefreshKey}
              onSelectGameFilter={(g) => {
                setGameFilter(g);
                setTab('sessions');
              }}
            />
          </ErrorBoundary>
          {inactivityCountdown?.active && inactivityCountdown.kickEpoch > inactivityNowSec && (
            <span
              className="mono"
              style={{
                fontSize: 11.5,
                fontWeight: 700,
                padding: '3px 9px',
                borderRadius: 999,
                background: 'rgba(255, 70, 85, 0.22)',
                border: '1px solid rgba(255, 70, 85, 0.65)',
                color: '#ff6b78',
              }}
              title="Read-only OW2 inactivity banner countdown"
            >
              ⚠ KICKOUT IN {Math.max(0, inactivityCountdown.kickEpoch - inactivityNowSec)}s
            </span>
          )}
          {settings && (() => {
            const ntfyActive = Boolean(
              settings.queueAlertsEnabled &&
                settings.queueAlertNtfyUrlSet &&
                (settings.queueAlertNtfyEnabled ?? true),
            );
            const discActive = Boolean(
              settings.queueAlertsEnabled &&
                settings.queueAlertDiscordWebhookSet &&
                (settings.queueAlertDiscordEnabled ?? true),
            );
            const anyConfigured = Boolean(settings.queueAlertNtfyUrlSet || settings.queueAlertDiscordWebhookSet);
            const activeStr = [ntfyActive ? 'ntfy' : null, discActive ? 'Discord' : null]
              .filter(Boolean)
              .join('+');
            return (
              <button
                type="button"
                className={`zf-alert-pill ${activeStr ? 'on' : ''}`}
                title="Configure or toggle ntfy Phone Push & Discord Alerts"
                onClick={() => setSessionAlertsOpen(true)}
              >
                <span>
                  Alerts: {!anyConfigured ? 'Setup' : activeStr || 'Off'}
                </span>
              </button>
            );
          })()}

          {/* Sleek Appearance Popover (6 Color Profiles · Transparency · Readability Font Scale) */}
          <div style={{ position: 'relative' }}>
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              style={{ padding: '4px 8px', fontSize: 11.5, border: '1px solid var(--border)', borderRadius: 999 }}
              title="Appearance: Color profiles, transparency & font size"
              ref={themeBtnRef}
              aria-haspopup="dialog"
              aria-expanded={appearanceOpen}
              onClick={toggleThemePopover}
            >
              <Palette size={13} style={{ color: 'var(--accent)' }} />
            </button>
            {appearanceOpen && themeAnchor && createPortal(
              <div
                ref={themePopRef}
                role="dialog"
                aria-label="Theme"
                style={{
                  position: 'fixed',
                  top: themeAnchor.top,
                  right: themeAnchor.right,
                  zIndex: 9000,
                  width: 288,
                  maxHeight: `calc(100vh - ${themeAnchor.top + 12}px)`,
                  overflowY: 'auto',
                  padding: 12,
                  borderRadius: 12,
                  background: 'var(--surface-1)',
                  border: '1px solid var(--border)',
                  boxShadow: '0 18px 48px rgba(0,0,0,0.75)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 11,
                  whiteSpace: 'normal',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 12.5 }}>Appearance &amp; Readability</strong>
                  <button
                    type="button"
                    className="zf-btn zf-btn-ghost"
                    style={{ padding: 2 }}
                    onClick={() => setAppearanceOpen(false)}
                  >
                    <X size={13} />
                  </button>
                </div>

                <div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 6 }}>Color Profile</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {THEME_PROFILES.map((tp, i) => (
                      <div key={tp.id} style={{ display: 'contents' }}>
                        {i === THEME_PROFILES.findIndex((x) => !x.oled) && (
                          <div style={{ fontSize: 10, letterSpacing: 0.6, color: 'var(--ink-dim)', margin: '6px 2px 2px', textTransform: 'uppercase' }}>
                            Classic profiles
                          </div>
                        )}
                        <button
                          type="button"
                          aria-pressed={theme === tp.id}
                          onClick={() => {
                            document.documentElement.setAttribute('data-theme', tp.id);
                            try {
                              window.localStorage.setItem('zf_theme', tp.id);
                            } catch {}
                            setTheme(tp.id);
                            notify(`Theme: ${tp.label}`, 'mint');
                          }}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 9,
                            padding: '6px 9px',
                            borderRadius: 8,
                            fontSize: 12,
                            fontWeight: theme === tp.id ? 700 : 500,
                            border: `1px solid ${theme === tp.id ? tp.ring : 'var(--border)'}`,
                            background: theme === tp.id ? 'var(--surface-2)' : 'var(--bg-card)',
                            color: 'var(--ink)',
                            cursor: 'pointer',
                            textAlign: 'left',
                          }}
                        >
                          <span
                            style={{
                              width: 14,
                              height: 14,
                              borderRadius: 999,
                              background: `linear-gradient(135deg, ${tp.ring} 0%, ${tp.ring} 50%, ${tp.swatch} 50%, ${tp.swatch} 100%)`,
                              boxShadow: `0 0 8px ${tp.ring}99, 0 0 0 1px ${tp.ring}55`,
                              flex: 'none',
                            }}
                          />
                          <span style={{ flex: 1 }}>{tp.label}</span>
                          {tp.oled && (
                            <span
                              style={{
                                fontSize: 9,
                                fontWeight: 800,
                                letterSpacing: 0.5,
                                padding: '1px 5px',
                                borderRadius: 999,
                                color: tp.ring,
                                border: `1px solid ${tp.ring}77`,
                              }}
                            >
                              OLED
                            </span>
                          )}
                          {theme === tp.id && <Check size={13} style={{ color: tp.ring }} />}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 5 }}>Text Size &amp; Readability</div>
                  <div style={{ display: 'flex', gap: 5 }}>
                    {([
                      { id: 'compact', label: 'Compact' },
                      { id: 'standard', label: 'Standard' },
                      { id: 'large', label: 'Large' },
                    ] as const).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        className={`zf-filter-chip ${fontSizePreset === f.id ? 'active' : ''}`}
                        style={{ flex: 1, justifyContent: 'center' }}
                        onClick={() => setFontSizePreset(f.id)}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginBottom: 5 }}>Card Surface Contrast</div>
                  <div style={{ display: 'flex', gap: 5 }}>
                    {([
                      { id: 'solid', label: 'Flat' },
                      { id: 'subtle', label: 'Tinted' },
                      { id: 'glass', label: 'Elevated' },
                    ] as const).map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        className={`zf-filter-chip ${surfacePreset === s.id ? 'active' : ''}`}
                        style={{ flex: 1, justifyContent: 'center' }}
                        onClick={() => setSurfacePreset(s.id)}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>,
              document.body,
            )}
          </div>

          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            style={{
              padding: '3px 9px',
              fontSize: 11.5,
              border: preflight && !preflight.overallReady ? '1px solid rgba(255, 146, 97, 0.55)' : '1px solid var(--border)',
              background: preflight && !preflight.overallReady ? 'rgba(255, 146, 97, 0.14)' : 'transparent',
              color: preflight && !preflight.overallReady ? 'var(--accent)' : 'var(--ink-muted)',
            }}
            title="Open step-by-step Quick Setup Wayfinder"
            onClick={() => setWayfinderOpen(true)}
          >
            <Compass size={12} />
            {preflight && !preflight.overallReady ? 'Setup Guide' : 'Guide'}
          </button>

          <button
            type="button"
            className={`zf-status-pill ${
              !obsConnected
                ? 'offline'
                : isStreamingLive || isRecording
                  ? 'recording'
                  : backend?.replayBufferActive
                    ? ''
                    : 'warn'
            }`}
            style={{ cursor: 'pointer', background: undefined }}
            title={
              !obsConnected
                ? 'OBS offline — click for Quick Setup Wayfinder'
                : isStreamingLive || isRecording
                  ? 'OBS is live / recording — open Capture dashboard'
                  : backend?.replayBufferActive
                    ? 'OBS connected and replay buffer armed — open Capture dashboard'
                    : 'OBS connected but replay buffer is not armed — click to arm Replay Buffer'
            }
            onClick={async () => {
              if (!obsConnected) {
                setWayfinderOpen(true);
                return;
              }
              if (!isStreamingLive && !isRecording && !backend?.replayBufferActive) {
                try {
                  await api.setCaptureMode({ mode: 'competitive_replay' });
                  await refreshSystem();
                  notify('Replay Buffer armed — press F8 anytime to save!', 'mint');
                } catch (err) {
                  notify(err instanceof Error ? err.message : 'Could not arm Replay Buffer');
                  setTab('capture');
                }
                return;
              }
              setTab('capture');
            }}
          >
            <span className="zf-status-dot" />
            {!obsConnected
              ? 'Needs OBS'
              : isStreamingLive
                ? 'LIVE'
                : isRecording
                  ? 'Recording'
                  : backend?.replayBufferActive
                    ? 'Ready'
                    : 'Arm Replay'}
          </button>
        </div>
      </header>

      {/* TAB 1: SESSIONS & HIGHLIGHTS */}
      {tab === 'sessions' && (
        <div className="zf-workspace">
          <MatchSidebar
            mode={sessionsMode}
            onModeChange={setSessionsMode}
            matches={matches}
            mapCatalog={mapCatalog}
            valorantMapCatalog={valorantMapCatalog}
            theFinalsMapCatalog={theFinalsMapCatalog}
            gameFilter={gameFilter}
            selectedMatchId={selectedMatch?.id ?? null}
            selectedClipId={selectedClip?.id ?? null}
            sort={sort}
            filter={filter}
            search={search}
            storage={status?.storage ?? null}
            scanningFolder={scanningFolder}
            libraryReadOnly={Boolean(health?.libraryReadOnly)}
            analyzingMatchId={analyzingMatchId}
            onSortChange={setSort}
            onFilterChange={setFilter}
            onGameFilterChange={setGameFilter}
            onSearchChange={setSearch}
            onSelectMatch={(match) => {
              setSelectedMatchId(match.id);
              const firstClip = match.clips[0] ?? null;
              setSelectedClipId(firstClip?.id ?? null);
            }}
            onSelectClip={(match, clip) => {
              setSelectedMatchId(match.id);
              setSelectedClipId(clip.id);
            }}
            onToggleFavoriteClip={handleToggleFavoriteClip}
            onRenameClip={handleRenameClip}
            onDeleteClip={(clip) => handleDeleteClip(clip)}
            onDeleteMatch={handleDeleteMatch}
            onBulkDeleteMatches={handleBulkDeleteMatches}
            onBulkDeleteClips={handleBulkDeleteClips}
            onBulkAutoRename={handleBulkAutoRename}
            onSaveMatchMeta={async (matchId, mapName, gameMode, result) => {
              await api.updateMatch(matchId, {
                map_name: mapName,
                game_mode: gameMode,
                ...(result !== undefined ? { result } : {}),
              });
              await refreshMatches();
              notify(mapName ? `Match updated: ${mapName}` : 'Match metadata saved', 'mint');
            }}
            onSaveMatchNotes={async (matchId, notes) => {
              await api.updateMatch(matchId, { notes });
              await refreshMatches();
              notify('Match note saved', 'mint');
            }}
            onBuildMatchReel={(match) => {
              openScopedReel({
                matchIds: [match.id],
                sources: ['favorites', 'suggested', 'custom'],
              });
            }}
            onOpenDeathReel={(match) => {
              setMatchReelsInitialMode(undefined);
              setDeathReelMatch(match);
            }}
            onOpenWeeklyRecap={() => setWeeklyRecapOpen(true)}
            onAnalyzeMatch={(match) => void handleAnalyzeMatch(match.id)}
            onLabelLibrary={() => {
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
                    notify('All matches are already indexed or queued', 'mint');
                  }
                })
                .catch((err) => notify(err instanceof Error ? err.message : 'Library labeling failed'));
            }}
            onScanFolder={() => void handleScanFolder()}
            onOpenFolder={() => {
              const dir = setup?.clipsDir || settings?.clipsDir;
              if (dir) handleRevealFile(dir);
            }}
          />

          <main className="zf-main">
            <div className="zf-stage">
              {/* Video Player Stage (#111214) */}
              <div className="zf-player-stage">
                <div className="zf-player-topbar">
                  {renamingActiveClip && selectedClip ? (
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, flex: '0 1 320px' }}>
                      <input
                        type="text"
                        className="zf-input"
                        style={{ flex: 1, padding: '3px 8px', fontSize: 12.5 }}
                        value={draftActiveClipTitle}
                        autoFocus
                        onChange={(e) => setDraftActiveClipTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            void handleRenameClip(selectedClip, draftActiveClipTitle).then(() =>
                              setRenamingActiveClip(false),
                            );
                          }
                          if (e.key === 'Escape') setRenamingActiveClip(false);
                        }}
                      />
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost"
                        title="Save clip title"
                        onClick={() =>
                          void handleRenameClip(selectedClip, draftActiveClipTitle).then(() =>
                            setRenamingActiveClip(false),
                          )
                        }
                      >
                        <Check size={13} />
                      </button>
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost"
                        title="Cancel"
                        onClick={() => setRenamingActiveClip(false)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  ) : (
                    <>
                      <span className="zf-player-title">
                        {selectedClip
                          ? selectedClip.title
                          : selectedMatch?.map_name || 'No clip selected'}
                      </span>
                      {selectedClip && (
                        <button
                          type="button"
                          className="zf-btn zf-btn-ghost"
                          style={{ padding: '2px 5px' }}
                          title="Rename clip"
                          onClick={() => {
                            setDraftActiveClipTitle(selectedClip.title);
                            setRenamingActiveClip(true);
                          }}
                        >
                          <Edit3 size={11} />
                        </button>
                      )}
                    </>
                  )}
                  {selectedMatch?.game_mode && (
                    <span className="zf-mode-tag">{selectedMatch.game_mode}</span>
                  )}
                  {selectedClip && (
                    <span className="zf-player-sub">
                      {selectedClip.height}p{Math.round(selectedClip.fps)} ·{' '}
                      {(selectedClip.size_bytes / (1024 * 1024)).toFixed(0)} MB
                    </span>
                  )}

                  {selectedClip && (
                    <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost"
                        title={
                          selectedClip.favorited
                            ? 'Remove clip from ★ Favorites'
                            : 'Star this clip as a ★ Favorite (protected from quota)'
                        }
                        style={
                          selectedClip.favorited
                            ? { color: '#facc15', background: 'rgba(250, 204, 21, 0.1)' }
                            : undefined
                        }
                        onClick={() => void handleToggleFavoriteClip(selectedClip)}
                      >
                        <Star size={12} fill={selectedClip.favorited ? 'currentColor' : 'none'} />
                        {selectedClip.favorited ? 'Favorited' : 'Favorite'}
                      </button>
                      {sessionsMode === 'detailed' && (
                        <>
                          <button
                            type="button"
                            className="zf-btn zf-btn-ghost"
                            title="Open in default browser (useful for Discord screenshare with audio)"
                            onClick={() => {
                              const url = `${window.location.origin}/?clip=${encodeURIComponent(selectedClip.id)}`;
                              if (!postNativeMessage({ type: 'openExternalUrl', url })) {
                                window.open(url, '_blank');
                              }
                            }}
                          >
                            <ExternalLink size={12} />
                            Browser Audio
                          </button>
                          <button
                            type="button"
                            className="zf-btn zf-btn-ghost"
                            title="Show in Windows Explorer"
                            onClick={() => handleRevealFile(selectedClip.file_path)}
                          >
                            <FolderOpen size={12} />
                          </button>
                          <button
                            type="button"
                            className="zf-btn zf-btn-ghost"
                            title="Convert this video to MP4 / MKV / MOV"
                            disabled={!selectedMatch}
                            onClick={() => setConvertOpen(true)}
                          >
                            <Repeat size={12} />
                            Convert Format
                          </button>
                          <button
                            type="button"
                            className="zf-btn zf-btn-ghost"
                            title={selectedClip.pinned ? 'Unpin clip' : 'Pin clip'}                            style={selectedClip.pinned ? { color: 'var(--accent)' } : undefined}
                            onClick={() => void handleTogglePin()}
                          >
                            <Pin size={12} />
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost zf-btn-danger"
                        title="Delete clip"
                        onClick={() => void handleDeleteClip()}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  )}
                </div>

                <div className="zf-video-wrap" style={{ position: 'relative' }}>
                  {selectedClip ? (
                    <>
                      <video
                        ref={videoRef}
                        key={`${selectedClip.id}_${videoProxyClipId === selectedClip.id ? 'proxy' : 'raw'}`}
                        src={
                          videoProxyClipId === selectedClip.id
                            ? `/api/clips/${encodeURIComponent(selectedClip.id)}/proxy`
                            : `/api/clips/${encodeURIComponent(selectedClip.id)}/stream`
                        }
                        poster={`/api/clips/${encodeURIComponent(selectedClip.id)}/thumb?t=${Math.min(5, Math.floor((selectedClip.duration_sec || 10) * 0.15))}&w=640`}
                        className="zf-video"
                        preload="metadata"
                        onClick={togglePlay}
                        onError={() => {
                          if (videoProxyClipId === selectedClip.id) return;
                          setPreparingProxyClipId(selectedClip.id);
                          void api
                            .getProxyMeta(selectedClip.id)
                            .then((meta) => {
                              if (meta.status === 'READY') {
                                setPreparingProxyClipId(null);
                                setVideoProxyClipId(selectedClip.id);
                                notify('Switched to H.264 preview proxy for WebView2 playback', 'mint');
                              } else if (meta.status === 'DEFERRED_GAME_ACTIVE') {
                                setPreparingProxyClipId(null);
                                notify('HEVC preview fallback deferred while game is running');
                              }
                            })
                            .catch(() => setPreparingProxyClipId(null));
                        }}
                        onLoadedMetadata={(e) => {
                          setPreparingProxyClipId(null);
                          e.currentTarget.playbackRate = playbackRate;
                          const d = e.currentTarget.duration;
                          if (Number.isFinite(d) && d > 0) {
                            setVideoDuration(d);
                            setTrimEnd((prev) => Math.min(d, prev > 0 ? prev : Math.min(d, 15)));
                          }
                          const pending = pendingLabSeekRef.current;
                          if (pending && (!pending.clipId || pending.clipId === selectedClip?.id)) {
                            const maxD = Number.isFinite(d) && d > 0 ? d : Math.max(1, selectedClip?.duration_sec || 30);
                            const clamped = Math.max(0, Math.min(maxD, pending.timestampSec));
                            e.currentTarget.currentTime = clamped;
                            setPlayheadSec(clamped);
                            pendingLabSeekRef.current = null;
                          }
                        }}
                        onPlay={(e) => {
                          setIsPlaying(true);
                          e.currentTarget.playbackRate = playbackRate;
                          if (!auditioning) {
                            applyMediaVolumeBoost(e.currentTarget, volumePct, muted);
                          }
                        }}
                        onPause={() => {
                          setIsPlaying(false);
                          stopStemAudition();
                          setAuditioning(false);
                        }}
                        onTimeUpdate={(e) => {
                          const cur = e.currentTarget.currentTime;
                          if (loopSelection && trimEnd > trimStart + 0.5 && cur >= trimEnd) {
                            e.currentTarget.currentTime = trimStart;
                            lastPlayheadUiRef.current = trimStart;
                            setPlayheadSec(trimStart);
                            return;
                          }
                          if (auditioning && cur >= trimEnd) {
                            e.currentTarget.pause();
                            stopStemAudition();
                            setAuditioning(false);
                            lastPlayheadUiRef.current = cur;
                            setPlayheadSec(cur);
                            return;
                          }
                          // Throttle React tree commits during playback to <= 5 Hz (200 ms) while keeping loop/audition exact
                          if (Math.abs(cur - lastPlayheadUiRef.current) >= 0.2) {
                            lastPlayheadUiRef.current = cur;
                            setPlayheadSec(cur);
                          }
                        }}
                      />
                      <ErrorBoundary name="Player Telestrator">
                        <PlayerTelestrator
                          clipId={selectedClip.id}
                          matchId={selectedMatch?.id ?? null}
                          game={selectedClip.game}
                          mapName={selectedMatch?.map_name ?? null}
                          playheadSec={playheadSec}
                          drawMode={drawMode}
                          onExitDrawMode={() => setDrawMode(false)}
                          videoRef={videoRef}
                          onSeek={seekTo}
                          onNotify={notify}
                        />
                      </ErrorBoundary>
                      {preparingProxyClipId === selectedClip.id && (
                        <div
                          style={{
                            position: 'absolute',
                            bottom: 12,
                            left: '50%',
                            transform: 'translateX(-50%)',
                            padding: '6px 12px',
                            borderRadius: 6,
                            background: 'rgba(10, 12, 16, 0.9)',
                            border: '1px solid var(--border)',
                            fontSize: 11.5,
                            color: 'var(--ink)',
                          }}
                        >
                          Preparing H.264 compatible preview for WebView2…
                        </div>
                      )}
                    </>
                  ) : preflight && !preflight.overallReady ? (
                    <div className="zf-video-empty" style={{ maxWidth: 440, textAlign: 'left' }}>
                      <b style={{ fontSize: 15 }}>Welcome to ZeroFrame — 2-Minute Setup</b>
                      <p style={{ marginTop: 6, fontSize: 12, color: 'var(--ink-muted)' }}>
                        Finish these checks once and ZeroFrame will auto-record & label every OW2, Valorant, and THE FINALS match:
                      </p>
                      <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
                        <div>{preflight.obsWebsocket.connected ? '✓' : '○'} OBS WebSocket v5 {preflight.obsWebsocket.connected ? 'connected' : 'not connected yet'}</div>
                        <div>{preflight.obsScenes.allInstalled ? '✓' : '○'} ZeroFrame OBS profiles & scenes {preflight.obsScenes.allInstalled ? 'installed' : 'ready to 1-click install'}</div>
                        <div>{preflight.ffmpeg.installed ? '✓' : '○'} Bundled FFmpeg & Windows OCR {preflight.ffmpeg.installed ? 'ready' : 'missing'}</div>
                      </div>
                      <button
                        type="button"
                        className="zf-cta zf-cta-sm"
                        style={{ marginTop: 14 }}
                        onClick={() => setWayfinderOpen(true)}
                      >
                        Open Quick Setup Wayfinder →
                      </button>
                    </div>
                  ) : (
                    <div className="zf-video-empty">
                      <b>No match clips loaded yet</b>
                      <p style={{ marginTop: 6, fontSize: 12 }}>
                        Record a match with OBS or click Scan clips folder in the left rail to index existing recordings.
                      </p>
                    </div>
                  )}
                </div>

                {/* Custom 45px Astra Transport Bar with 300% Web Audio Boost */}
                <div className="zf-transport">
                  <span className="zf-timecode accent">{formatTimecodeMs(playheadSec)}</span>

                  <div className="zf-transport-center">
                    <button
                      type="button"
                      className="zf-transport-btn"
                      title="Jump to trim In"
                      disabled={!selectedClip}
                      onClick={() => seekTo(trimStart)}
                    >
                      <SkipBack size={15} />
                    </button>
                    <button
                      type="button"
                      className="zf-transport-btn zf-transport-play"
                      title="Play / Pause (Space)"
                      disabled={!selectedClip}
                      onClick={togglePlay}
                    >
                      {isPlaying ? <Pause size={17} /> : <Play size={17} />}
                    </button>
                    <button
                      type="button"
                      className="zf-transport-btn"
                      title="Jump to trim Out"
                      disabled={!selectedClip}
                      onClick={() => seekTo(trimEnd)}
                    >
                      <SkipForward size={15} />
                    </button>
                  </div>

                  <div className="zf-transport-right">
                    <button
                      type="button"
                      className={`zf-filter-chip ${drawMode ? 'active' : ''}`}
                      style={{
                        padding: '2px 8px',
                        fontSize: 10.5,
                        whiteSpace: 'nowrap',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                      }}
                      title="Draw telestrator strokes & add coach tags on this frame (D)"
                      disabled={!selectedClip}
                      onClick={() => setDrawMode((v) => !v)}
                    >
                      <Pencil size={11} />
                      Draw
                    </button>
                    <button
                      type="button"
                      className={`zf-filter-chip ${loopSelection ? 'active' : ''}`}
                      style={{ padding: '2px 7px', fontSize: 10.5, whiteSpace: 'nowrap' }}
                      title="Loop I→O selection (R)"
                      disabled={!selectedClip}
                      onClick={() => setLoopSelection((v) => !v)}
                    >
                      Loop I→O
                    </button>
                    <button
                      type="button"
                      className="zf-filter-chip"
                      style={{ padding: '2px 7px', fontSize: 10.5, whiteSpace: 'nowrap' }}
                      title="Playback speed ([ / ])"
                      disabled={!selectedClip}
                      onClick={() => setPlaybackSpeedIdx((i) => (i + 1) % PLAYBACK_SPEEDS.length)}
                    >
                      {playbackRate}×
                    </button>
                    <button
                      type="button"
                      className="zf-filter-chip"
                      style={{ padding: '2px 6px', fontSize: 10.5 }}
                      title="Keyboard shortcuts (?)"
                      onClick={() => setShortcutsOpen((v) => !v)}
                    >
                      ?
                    </button>
                    <div
                      className="zf-vol-control"
                      title="Master playback volume & boost (up to 300% with safety limiter; M to mute)"
                    >
                      <button
                        type="button"
                        className={`zf-vol-btn ${!muted && volumePct > 100 ? 'boosted' : ''}`}
                        aria-label={muted ? 'Unmute' : 'Mute'}
                        onClick={() => setMuted((m) => !m)}
                      >
                        {muted || volumePct === 0 ? (
                          <VolumeX size={13} />
                        ) : volumePct < 80 ? (
                          <Volume1 size={13} />
                        ) : (
                          <Volume2 size={13} />
                        )}
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={300}
                        step={5}
                        aria-label="Playback volume and boost"
                        className={`zf-vol-slider ${!muted && volumePct > 100 ? 'boosted' : ''}`}
                        value={muted ? 0 : volumePct}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setVolumePct(v);
                          if (v > 0 && muted) setMuted(false);
                        }}
                      />
                      <button
                        type="button"
                        className={`zf-vol-pct ${!muted && volumePct > 100 ? 'boosted' : ''}`}
                        title="Click to toggle 100% / 200% boost"
                        onClick={() => {
                          setMuted(false);
                          setVolumePct((v) => (v === 100 ? 200 : 100));
                        }}
                      >
                        {muted ? '0%' : `${volumePct}%`}
                      </button>
                    </div>
                    <span className="zf-timecode total">{formatTimecodeMs(videoDuration)}</span>
                  </div>
                </div>
              </div>

              {/* Right 226px Audio Rack — Full 4-track stem mixer in Detailed mode (Simple mode keeps canvas wide!) */}
              {sessionsMode === 'detailed' && (
                <AudioRack
                  clip={selectedClip}
                  audioMix={audioMix}
                  exportPreset={exportPreset}
                  auditioning={auditioning}
                  onChange={setAudioMix}
                  onReset={() => setAudioMix(DEFAULT_AUDIO_MIX)}
                  onToggleAudition={() => void handleToggleAudition()}
                />
              )}
            </div>

            {/* Two-Tier Precision Timeline */}
            <PrecisionTimeline
              mode={sessionsMode}
              match={selectedMatch}
              clip={selectedClip}
              durationSec={videoDuration}
              playheadSec={playheadSec}
              trimStart={trimStart}
              trimEnd={trimEnd}
              markers={selectedClip?.markers ?? []}
              favorites={selectedClip?.favorites ?? []}
              waveformPeaks={waveformPeaks}
              filmstripUrl={filmstripUrl}
              filmstripStatus={filmstripStatus}
              scanningAudio={scanningAudio}
              scanningKills={scanningKills}
              analyzingMatch={Boolean(selectedMatch && analyzingMatchId === selectedMatch.id)}
              onSeek={seekTo}
              onTrimChange={(s, e) => {
                setTrimStart(s);
                setTrimEnd(e);
                setExportDoneCopied(false);
              }}
              onSelectMarker={handleSelectMarker}
              onDismissMarker={(id) => void handleDismissMarker(id)}
              onFavoriteMoment={(s, e) => void handleFavoriteMoment(s, e)}
              onDeleteFavorite={(id) => void handleDeleteFavorite(id)}
              onQuickTrim={handleQuickTrim}
              onTrimComedyMoment={(marker) => {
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
              }}
              onSplitMatchHere={(sec) => void handleSplitMatchHere(sec)}
              onScanAudio={() => void handleScanAudio()}
              onScanKills={() => void handleScanKills()}
              onAnalyzeMatch={() => void handleAnalyzeMatch()}
            />

            {/* Bottom Astra Export Footer + Connected Build Reel ▾ Menu */}
            <footer className="zf-footer">
              <div style={{ position: 'relative' }}>
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontWeight: 600 }}
                  onClick={() => setReelMenuOpen((v) => !v)}
                  title="Open Reel Builder scoped to this match, game, day, or ★ Favorites"
                >
                  <Film size={13} />
                  Build Reel
                  <ChevronDown size={12} />
                </button>
                {reelMenuOpen && (
                  <div
                    style={{
                      position: 'absolute',
                      bottom: 'calc(100% + 6px)',
                      left: 0,
                      minWidth: 195,
                      background: 'var(--surface-2)',
                      border: '1px solid var(--border-strong, var(--border))',
                      borderRadius: 8,
                      padding: 5,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 2,
                      boxShadow: '0 10px 28px rgba(0,0,0,0.55)',
                      zIndex: 50,
                    }}
                  >
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      style={{ justifyContent: 'flex-start', width: '100%' }}
                      disabled={!selectedMatch}
                      onClick={() =>
                        selectedMatch &&
                        openScopedReel({
                          matchIds: [selectedMatch.id],
                          sources: ['favorites', 'suggested', 'custom'],
                        })
                      }
                    >
                      This Match
                    </button>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      style={{ justifyContent: 'flex-start', width: '100%' }}
                      disabled={!selectedMatch}
                      onClick={() =>
                        selectedMatch &&
                        openScopedReel({
                          game: selectedMatch.game,
                          sources: ['favorites', 'suggested', 'custom'],
                        })
                      }
                    >
                      This Game ({selectedMatch?.game === 'the_finals' ? 'THE FINALS' : selectedMatch?.game === 'valorant' ? 'Valorant' : 'OW2'})
                    </button>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      style={{ justifyContent: 'flex-start', width: '100%' }}
                      onClick={() => {
                        const day = buildLocalDayRange(selectedMatch?.started_at);
                        openScopedReel({
                          fromUtc: day.fromUtc,
                          toUtc: day.toUtc,
                          dayLabel: day.label,
                          sources: ['favorites', 'suggested', 'custom'],
                        });
                      }}
                    >
                      This Day ({buildLocalDayRange(selectedMatch?.started_at).label})
                    </button>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      style={{ justifyContent: 'flex-start', width: '100%', color: '#facc15' }}
                      onClick={() =>
                        openScopedReel({
                          sources: ['favorites'],
                        })
                      }
                    >
                      ★ Favorites Only
                    </button>
                  </div>
                )}
              </div>

              <select
                className="zf-select"
                aria-label="Export preset"
                style={{ fontWeight: 620, padding: '6px 10px' }}
                value={exportPreset}
                onChange={(e) => {
                  setExportPreset(e.target.value as ExportPreset);
                  setExportDoneCopied(false);
                }}
              >
                <option value="discord_10mb">Discord  &lt;10 MB</option>
                <option value="discord_25mb">Discord  &lt;25 MB</option>
                <option value="fast_trim">Lossless Copy</option>
                <option value="shorts_9x16">Shorts 9:16</option>
              </select>

              {exportPreset === 'shorts_9x16' && (
                <button
                  type="button"
                  className={`zf-filter-chip ${hudRemix ? 'active' : ''}`}
                  style={{ padding: '4px 9px', fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap' }}
                  title="Overlay pinned killfeed + bottom HUD crop onto the 1080×1920 vertical canvas"
                  onClick={() => setHudRemix((v) => !v)}
                >
                  +HUD {hudRemix ? 'ON' : 'OFF'}
                </button>
              )}

              <span className="zf-footer-meta mono">{footerMeta}</span>

              {sessionsMode === 'simple' && (
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ fontSize: 11, color: 'var(--ink-muted)' }}
                  title="Switch to Detailed mode to adjust 4-track audio stems"
                  onClick={() => setSessionsMode('detailed')}
                >
                  Mix: {audioMix.mode === 'passthrough_track1' ? 'Full' : 'Game+Mic'}
                </button>
              )}

              <span className="zf-footer-hint">{footerHint}</span>

              {lastCompletedExport && lastCompletedExport.clip_id === selectedClip?.id && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 11.5 }}
                  title="Watch the rendered export inline"
                  onClick={() => setPreviewExportOpen(true)}
                >
                  <Eye size={13} />
                  Preview
                </button>
              )}

              <button
                type="button"
                className="zf-cta"
                disabled={!selectedClip || exporting}
                onClick={() => void handleExportAndCopy()}
              >
                {exportDoneCopied ? <CheckCircle2 size={14} /> : <Clipboard size={14} />}
                {exportCtaLabel}
              </button>
            </footer>
          </main>
        </div>
      )}

      {/* TAB 2: CLIP STUDIO (lazy-loaded on first open, kept mounted afterwards so curated reel state is never lost!) */}
      {(tab === 'reels' || hasMountedReels) && (
        <div style={{ display: tab === 'reels' ? 'contents' : 'none' }}>
          <ErrorBoundary name="Clip Studio">
            <Suspense fallback={<div style={{ padding: 32, color: 'var(--ink-muted)' }}>Loading Clip Studio…</div>}>
              <ReelBuilderView
                active={tab === 'reels'}
                matches={matches}
                initialMatchId={reelScopeMatchId ?? selectedMatch?.id ?? null}
                initialScope={reelScope}
                explicitScopeNonce={reelScopeNonce}
                audioMix={audioMix}
                volumePct={volumePct}
                muted={muted}
                onDraftCountChange={setReelDraftCount}
                onBackToSessions={() => setTab('sessions')}
                onNotify={notify}
                onRevealFile={handleRevealFile}
              />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}

      {/* SQUAD HUB (lazy-loaded; host / join / Locker Room) */}
      {tab === 'squad' && (
        <ErrorBoundary name="Squad Hub">
          <Suspense fallback={<div style={{ padding: 32, color: 'var(--ink-muted)' }}>Loading Squad Hub…</div>}>
            <SquadHubView onToast={(message, tone) => notify(message, tone === 'error' ? 'accent' : 'mint')} />
          </Suspense>
        </ErrorBoundary>
      )}

      {/* TAB 3 / 4 / 5: CAPTURE · STREAM · SETTINGS (Single scrollable workspace container) */}
      {(tab === 'capture' || tab === 'stream' || tab === 'settings') && (
        <div ref={workspaceScrollRef} style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
        <ErrorBoundary name="Workspace">
          <Suspense fallback={<div style={{ padding: 32, color: 'var(--ink-muted)' }}>Loading workspace…</div>}>
            <CaptureGuardView
          workspace={tab}
          settingsBackLabel={tab === 'settings' && settingsReturn ? STUDIO_TAB_LABELS[settingsReturn.tab] ?? 'previous page' : undefined}
          onSettingsBack={() => {
            const ret = settingsReturn;
            if (!ret) return;
            setSettingsReturn(null);
            setTab(ret.tab);
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                if (workspaceScrollRef.current) workspaceScrollRef.current.scrollTop = ret.scrollTop;
              });
            });
          }}
          channel={health?.channel ?? 'stable'}
          initialSettingsTab={settingsInitialTab}
          initialSettingsTabNonce={settingsTabNonce}
          widgetTroubleshootFeedback={widgetTroubleshootFeedback}
          onOpenWayfinder={() => setWayfinderOpen(true)}
          onNavigateSettings={(section) => openSettingsSection(section)}
          onToast={(message, tone) => notify(message, tone === 'accent' ? 'accent' : 'mint')}
          status={status}
          settings={settings}
          onToggleAlertChannels={async (patch) => {
            try {
              const res = await api.updateAlertChannels(patch);
              setSettings(res.settings);
              const activeLabels = [
                res.alertChannels.ntfyEnabled ? 'Phone (ntfy)' : null,
                res.alertChannels.discordEnabled ? 'Discord' : null,
              ].filter(Boolean);
              notify(
                activeLabels.length > 0
                  ? `Session alerts: ${activeLabels.join(' + ')} ON`
                  : 'Session alerts muted (saved URLs kept)',
                'mint',
              );
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Failed to toggle alert channels');
            }
          }}
          setup={setup}
          configAudit={configAudit}
          matchDetector={matchDetector}
          fpsGuard={fpsGuard}
          fpsSessions={fpsSessions}
          perfLogs={perfLogs}
          videoSettings={videoSettings}
          qualityPreset={qualityPreset}
          samplingFps={samplingFps}
          optimizingFps={optimizingFps}
          onModeChange={async (mode: CaptureMode) => {
            try {
              await api.setCaptureMode({ mode });
              await refreshSystem();
              notify(`Capture mode set to ${mode === 'full_match' ? 'Full match' : mode === 'session_continuous' ? 'Continuous session' : 'Replay buffer'}`, 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Mode change failed');
            }
          }}
          onSwitchGameProfile={async (game: GameId) => {
            try {
              const res = await api.switchGameProfile(
                game,
                game === 'valorant' || game === 'the_finals' ? 'wgc' : undefined,
              );
              await refreshSystem();
              notify(
                `Armed ${res.policy.displayName} (${res.policy.activeCaptureMethod.toUpperCase()})`,
                'mint',
              );
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Profile switch failed');
            }
          }}
          onToggleMatchDetector={async (enabled) => {
            try {
              const res = await api.setMatchDetector(enabled);
              setMatchDetector(res.matchDetector);
              notify(enabled ? 'Match Auto-Detect armed (skips menus & queue)' : 'Match Auto-Detect paused');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Toggle failed');
            }
          }}
          onUpdateCaptureRules={async (patch, message) => {
            try {
              const res = await api.updateSettings(patch);
              setSettings(res.settings);
              notify(message, 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Setting update failed');
            }
          }}
          onToggleSuspendOcrInMatch={async (suspend) => {
            try {
              const res = await api.updateSettings({ maxFpsSuspendOcrInMatch: suspend });
              setSettings(res.settings);
              await refreshSystem();
              notify(
                suspend
                  ? 'Max-FPS Mode ON: gameplay OCR suspended after match start (stops on exit / F9)'
                  : 'Automatic match-end OCR detection restored',
                'mint',
              );
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Setting update failed');
            }
          }}
          onToggleGameWatcher={async (enabled) => {
            try {
              await api.toggleGameWatcher({ enabled });
              await refreshSystem();
              notify(enabled ? 'Auto-arm on game launch enabled' : 'Auto-arm paused');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Toggle failed');
            }
          }}
          onVideoChange={async (w, h, fps, quality) => {
            setVideoSettings({ outputWidth: w, outputHeight: h, fps });
            setQualityPreset(quality);
            try {
              await api.setVideoSettings({ outputWidth: w, outputHeight: h, fps, qualityPreset: quality });
              notify(`Saved ${h}p${fps} · ${quality} preset for next match`, 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Could not update video settings');
            }
          }}
          onSaveReplay={async () => {
            try {
              await api.saveReplay({ reason: 'studio_button' });
              await refreshMatches();
              notify('Replay saved!', 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Save replay failed');
            }
          }}
          onMinimizeToTray={() => {
            if (!postNativeMessage({ type: 'minimizeToTray' })) {
              notify('Close this tab to leave ZeroFrame running in the Windows tray');
            }
          }}
          onSampleFps={async () => {
            setSamplingFps(true);
            try {
              const res = await api.getFpsGuard(true);
              setFpsGuard(res.fpsGuard);
              notify(
                `FPS Guard sampled: ${res.fpsGuard.grade} (${(res.fpsGuard.latest?.obsSmPct ?? 0).toFixed(1)}% OBS GPU)`,
                'mint',
              );
            } catch (err) {
              notify(err instanceof Error ? err.message : 'FPS sample failed');
            } finally {
              setSamplingFps(false);
            }
          }}
          onOptimizeFps={async () => {
            setOptimizingFps(true);
            try {
              const res = await api.optimizeFpsGuard();
              setFpsGuard(res.fpsGuard);
              notify(res.actions[0] || 'Zero-FPS-loss OBS optimizations applied', 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Optimize failed');
            } finally {
              setOptimizingFps(false);
            }
          }}
          onReconnectObs={async () => {
            const res = await api.reconnectObs();
            await refreshSystem();
            notify(res.ok ? 'Reconnected to OBS WebSocket' : res.error || 'OBS offline', res.ok ? 'mint' : 'accent');
          }}
          onInstallObsProfile={async () => {
            try {
              const res = await api.installObsProfile();
              await refreshSystem();
              notify(`Installed ${res.profileName} OBS profile (${res.copied.length} files)`, 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Profile install failed');
            }
          }}
          onPickClipsFolder={() => {
            if (!postNativeMessage({ type: 'pickFolder', currentPath: setup?.clipsDir || settings?.clipsDir })) {
              notify('Folder picker is available inside ZeroFrame.exe desktop window');
            }
          }}
          onOpenPerfLogs={(dir) => handleRevealFile(dir)}
          onUpdateThresholdDb={async (db) => {
            try {
              const res = await api.updateSettings({ hypeThresholdDb: db });
              setSettings(res.settings);
              notify(`Vocal trigger threshold set to +${db} dB`, 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Setting update failed');
            }
          }}
          widgetPrefs={widgetPrefs}
          onUpdateWidgetPrefs={(patch) => void handleUpdateWidgetPrefs(patch)}
          preflight={preflight}
          exportingDiagnostics={exportingDiagnostics}
          onRefreshPreflight={async () => {
            try {
              const [pf, opt] = await Promise.all([
                api.getPreflight(true),
                api.getFpsOptimizer(true).catch(() => null),
              ]);
              setPreflight(pf.preflight);
              if (opt?.optimizer) setOptimizer(opt.optimizer);
              await refreshSystem();
              notify(pf.preflight.overallReady ? 'Preflight & PC FPS scan refreshed' : 'Preflight refreshed', 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Preflight check failed');
            }
          }}
          onExportDiagnostics={async () => {
            setExportingDiagnostics(true);
            try {
              const res = await api.exportDiagnostics();
              handleRevealFile(res.zipPath);
              notify(
                `Redacted Diagnostics ZIP saved (${res.fileName}, ${(res.sizeBytes / 1024).toFixed(0)} KB) — ready to drop in Discord!`,
                'mint',
              );
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Diagnostics export failed');
            } finally {
              setExportingDiagnostics(false);
            }
          }}
          onUpdateAlertSettings={async (patch) => {
            try {
              const res = await api.updateSettings(patch);
              setSettings(res.settings);
              notify('Queue alert settings saved', 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Failed to save alert settings');
            }
          }}
          onGenerateNtfyTopic={async () => {
            try {
              const res = await api.generateNtfyTopic();
              setSettings(res.settings);
              notify(`Private ntfy topic created (${res.topic}) — subscribe in the ntfy phone app!`, 'mint');
              return { topic: res.topic, url: res.url };
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Could not generate ntfy topic');
              return null;
            }
          }}
          onTestQueueAlert={async (opts) => {
            try {
              const res = await api.testQueueAlert(opts);
              if (opts.channel === 'local') {
                notify('Local chime test triggered!', 'mint');
              } else if (opts.channel === 'ntfy') {
                notify(
                  res.ntfy.sent
                    ? `ntfy push delivered (${res.ntfy.latencyMs} ms)`
                    : res.ntfy.error || 'ntfy delivery failed',
                  res.ntfy.sent ? 'mint' : 'accent',
                );
              } else if (opts.channel === 'discord') {
                notify(
                  res.discord.sent
                    ? `Discord webhook delivered (${res.discord.latencyMs} ms)`
                    : res.discord.error || 'Discord webhook failed',
                  res.discord.sent ? 'mint' : 'accent',
                );
              }
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Alert test failed');
            }
          }}
          optimizer={optimizer}
          updateInfo={updateInfo}
          onInstallObs={async () => {
            try {
              const res = await api.installObs();
              if (res.method === 'browser' && res.downloadUrl) {
                if (!postNativeMessage({ type: 'openExternalUrl', url: res.downloadUrl })) {
                  window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
                }
              }
              notify(res.message || 'Started OBS Studio installer', 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Could not start OBS installer');
            }
          }}
          onLaunchObs={async () => {
            try {
              await api.launchObs({ minimizeToTray: false });
              notify('Launching OBS Studio — connecting WebSocket shortly…', 'mint');
              window.setTimeout(() => void refreshSystem(), 3500);
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Could not launch OBS Studio');
            }
          }}
          onToggleAutoStartObs={async (enabled) => {
            try {
              const res = await api.updateSettings({ autoStartObs: enabled });
              setSettings(res.settings);
              notify(
                enabled
                  ? 'Auto-Start OBS ON — OBS will launch minimized whenever ZeroFrame starts'
                  : 'Auto-Start OBS OFF',
                'mint',
              );
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Could not update Auto-Start OBS setting');
            }
          }}
          onLaunchRtss={async () => {
            try {
              await api.launchRtss();
              notify('Launched RivaTuner Statistics Server (RTSS)', 'mint');
              window.setTimeout(() => void refreshSystem(), 2000);
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Could not launch RTSS');
            }
          }}
          onSaveObsPassword={async (pw) => {
            try {
              const res = await api.updateSettings({ obsWsPassword: pw });
              setSettings(res.settings);
              notify('Saved OBS WebSocket password', 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Could not save OBS password');
            }
          }}
          onApplyOptimizer={async (opts) => {
            try {
              const res = await api.applyFpsOptimizations({
                ids: opts.ids,
                includeGameInis: opts.includeGameInis,
              });
              setOptimizer(res.report);
              await refreshSystem();
              const failed = res.failed ?? [];
              if (res.applied.length > 0 && failed.length === 0) {
                notify(
                  `Applied ${res.applied.length} reversible FPS optimization(s) (Score: ${res.report.score}%)`,
                  'mint',
                );
              } else if (res.applied.length > 0 && failed.length > 0) {
                notify(
                  `Applied ${res.applied.length} fix(es); ${failed.length} skipped: ${failed[0]!.message}`,
                );
              } else if (failed.length > 0) {
                notify(`Could not apply fix: ${failed[0]!.message}`);
              } else {
                notify('All selected checks are already optimal!', 'mint');
              }
              return { applied: res.applied, failed };
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'FPS optimization failed';
              notify(msg);
              return { applied: [], failed: [{ id: 'optimizer', message: msg }] };
            }
          }}
          onRollbackOptimizer={async () => {
            try {
              const res = await api.rollbackFpsOptimizations();
              setOptimizer(res.report);
              await refreshSystem();
              notify(`Restored original settings (${res.restored.length} item(s))`, 'mint');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Rollback failed');
            }
          }}
          onCheckUpdates={async () => {
            try {
              const res = await api.checkUpdates(true);
              setUpdateInfo(res.update);
              notify(
                res.update.updateAvailable
                  ? `ZeroFrame v${res.update.latestVersion} is available! Click Install Update.`
                  : `You're on the latest ZeroFrame (v${res.update.currentVersion})`,
                'mint',
              );
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Could not check for updates');
            }
          }}
          onDownloadUpdate={async () => {
            try {
              const res = await api.downloadUpdate();
              if (!res.checksumVerified) {
                notify('Refused unverified update installer (SHA-256 verification required).');
                return;
              }
              notify(`Verified ${res.fileName} (SHA-256 OK) — launching installer…`, 'mint');
              if (!postNativeMessage({ type: 'launchInstaller', path: res.filePath, sha256: res.sha256 })) {
                handleRevealFile(res.filePath);
              }
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Update download failed');
            }
          }}
          onOpenExternalUrl={(url) => {
            if (!postNativeMessage({ type: 'openExternalUrl', url })) {
              window.open(url, '_blank', 'noopener,noreferrer');
            }
          }}
          onWidgetTroubleshoot={(action) => {
            if (!postNativeMessage({ type: 'widgetTroubleshoot', action })) {
              const msg = 'Widget Troubleshooter requires the ZeroFrame desktop app window.';
              setWidgetTroubleshootFeedback({ ok: false, message: msg, ts: Date.now() });
              notify(msg);
            }
          }}
        />
          </Suspense>
        </ErrorBoundary>

        </div>
      )}

      {wayfinderOpen && (
        <ErrorBoundary name="Setup Wayfinder">
        <Suspense fallback={null}>
          <ConvertClipModal
            open={convertOpen && Boolean(selectedMatch && selectedClip)}
            matchId={selectedMatch?.id ?? ''}
            clipId={selectedClip?.id}
            filePath={selectedClip?.file_path ?? ''}
            onClose={() => setConvertOpen(false)}
            onRevealFolder={handleRevealFile}
            onConverted={(r) => {
              notify(`Converted to ${r.format.toUpperCase()}`, 'mint');
              void refreshMatches();
            }}
          />
          <SetupWayfinderModal        open={wayfinderOpen}
        preflight={preflight}
        optimizer={optimizer}
        fpsGuard={fpsGuard}
        settings={settings}
        setup={setup}
        onSampleFpsGuard={async () => {
          try {
            const res = await api.getFpsGuard(true);
            setFpsGuard(res.fpsGuard);
            notify(
              `FPS Guard: Grade ${res.fpsGuard.grade} (${(res.fpsGuard.latest?.obsSmPct ?? 0).toFixed(1)}% OBS GPU)`,
              'mint',
            );
          } catch (err) {
            notify(err instanceof Error ? err.message : 'FPS Guard check failed');
          }
        }}
        onClose={(markCompleted) => {
          setWayfinderOpen(false);
          try {
            // "Later" / Esc / backdrop: don't nag again on every launch (re-open via Setup Guide)
            window.localStorage.setItem('zeroframe.setupDismissed', '1');
          } catch {
            // ignore
          }
          if (markCompleted) {
            try {
              window.localStorage.setItem('zeroframe_wayfinder_done_v1', '1');
            } catch {
              // ignore
            }
          }
        }}
        onRefreshLive={async () => {
          const [pf, opt] = await Promise.all([
            api.getPreflight(true).catch(() => null),
            api.getFpsOptimizer(true).catch(() => null),
          ]);
          if (pf?.preflight) setPreflight(pf.preflight);
          if (opt?.optimizer) setOptimizer(opt.optimizer);
        }}
        onInstallObs={async () => {
          try {
            const res = await api.installObs();
            if (res.method === 'browser' && res.downloadUrl) {
              if (!postNativeMessage({ type: 'openExternalUrl', url: res.downloadUrl })) {
                window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
              }
            }
            notify(res.message || 'Started OBS Studio installer', 'mint');
          } catch (err) {
            notify(err instanceof Error ? err.message : 'Could not start OBS installer');
          }
        }}
        onLaunchObs={async () => {
          try {
            await api.launchObs({ minimizeToTray: false });
            notify('Launching OBS Studio…', 'mint');
          } catch (err) {
            notify(err instanceof Error ? err.message : 'Could not launch OBS Studio');
          }
        }}
        onToggleAutoStartObs={async (enabled) => {
          try {
            const res = await api.updateSettings({ autoStartObs: enabled });
            setSettings(res.settings);
            notify(
              enabled
                ? 'Auto-Start OBS ON — OBS will launch minimized whenever ZeroFrame starts'
                : 'Auto-Start OBS OFF',
              'mint',
            );
          } catch (err) {
            notify(err instanceof Error ? err.message : 'Could not update Auto-Start OBS setting');
          }
        }}
        onLaunchRtss={async () => {
          try {
            await api.launchRtss();
            notify('Launching RTSS…', 'mint');
          } catch (err) {
            notify(err instanceof Error ? err.message : 'Could not launch RTSS');
          }
        }}
        onReconnectObs={async () => {
          try {
            await api.reconnectObs();
            await refreshSystem();
            notify('Reconnected to OBS WebSocket!', 'mint');
          } catch (err) {
            notify(err instanceof Error ? err.message : 'OBS WebSocket reconnect failed');
          }
        }}
        onSaveObsPassword={async (pw) => {
          const res = await api.updateSettings({ obsWsPassword: pw });
          setSettings(res.settings);
          notify('Saved OBS WebSocket password', 'mint');
        }}
        onInstallObsProfile={async () => {
          try {
            const res = await api.installObsProfile();
            await refreshSystem();
            notify(`Installed ${res.profileName} OBS profile (${res.copied.length} files)`, 'mint');
          } catch (err) {
            notify(err instanceof Error ? err.message : 'Profile install failed');
          }
        }}
        onApplyOptimizer={async (opts) => {
          try {
            const res = await api.applyFpsOptimizations({
              ids: opts.ids,
              includeGameInis: opts.includeGameInis,
            });
            setOptimizer(res.report);
            await refreshSystem();
            const failed = res.failed ?? [];
            if (res.applied.length > 0 && failed.length === 0) {
              notify(`Applied ${res.applied.length} reversible FPS fix(es) (Score: ${res.report.score}%)`, 'mint');
            } else if (res.applied.length > 0 && failed.length > 0) {
              notify(`Applied ${res.applied.length} fix(es); ${failed.length} skipped: ${failed[0]!.message}`);
            } else if (failed.length > 0) {
              notify(`Could not apply fix: ${failed[0]!.message}`);
            }
            return { applied: res.applied, failed };
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'FPS optimization failed';
            notify(msg);
            return { applied: [], failed: [{ id: 'optimizer', message: msg }] };
          }
        }}
        onRollbackOptimizer={async () => {
          try {
            const res = await api.rollbackFpsOptimizations();
            setOptimizer(res.report);
            await refreshSystem();
            notify(`Restored original settings (${res.restored.length} item(s))`, 'mint');
          } catch (err) {
            notify(err instanceof Error ? err.message : 'Rollback failed');
          }
        }}
        onPickClipsFolder={() => {
          if (!postNativeMessage({ type: 'pickFolder', currentPath: setup?.clipsDir || settings?.clipsDir })) {
            notify('Folder picker is available inside ZeroFrame.exe desktop window');
          }
        }}
        onGenerateNtfyTopic={async () => {
          try {
            const res = await api.generateNtfyTopic();
            setSettings(res.settings);
            notify(`Private ntfy topic created (${res.topic}) — subscribe in the ntfy phone app!`, 'mint');
            return { topic: res.topic, url: res.url };
          } catch (err) {
            notify(err instanceof Error ? err.message : 'Could not generate ntfy topic');
            return null;
          }
        }}
        onTestQueueAlert={async (opts) => {
          try {
            const res = await api.testQueueAlert(opts);
            notify(
              res.ntfy?.sent
                ? `ntfy push delivered (${res.ntfy.latencyMs} ms)`
                : res.ntfy?.error || 'Test alert sent!',
              res.ntfy?.sent ? 'mint' : 'accent',
            );
          } catch (err) {
            notify(err instanceof Error ? err.message : 'Alert test failed');
          }
        }}
        onOpenExternalUrl={(url) => {
          if (!postNativeMessage({ type: 'openExternalUrl', url })) {
            window.open(url, '_blank', 'noopener,noreferrer');
          }
        }}
        onFinishToPlay={() => {
          setTab('capture');
        }}
      />
        </Suspense>
        </ErrorBoundary>
      )}

      {settings && (
        <SessionAlertsPrompt
          open={sessionAlertsOpen}
          settings={settings}
          onSaveChannels={async (patch) => {
            const res = await api.updateAlertChannels(patch);
            setSettings(res.settings);
            const onList = [
              res.alertChannels.ntfyEnabled ? 'ntfy' : null,
              res.alertChannels.discordEnabled ? 'Discord' : null,
            ].filter(Boolean);
            notify(
              onList.length > 0
                ? `Session notifications active: ${onList.join(' + ')}`
                : 'Silent session — ntfy & Discord paused (URLs saved)',
              'mint',
            );
          }}
          onOpenSetup={() => openSettingsSection('alerts')}
          onDismiss={() => setSessionAlertsOpen(false)}
        />
      )}

      {shortcutsOpen && (
        <div
          className="zf-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Keyboard Shortcuts"
          onClick={() => setShortcutsOpen(false)}
        >
          <div className="zf-modal" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <b style={{ fontSize: 14 }}>VOD Review Shortcuts</b>
              <button type="button" className="zf-btn zf-btn-ghost" onClick={() => setShortcutsOpen(false)}>
                Close
              </button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '110px 1fr', gap: '7px 12px', fontSize: 12 }}>
              <span className="mono" style={{ color: 'var(--accent)' }}>Space / K</span><span>Play / Pause</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>J / L</span><span>Jump −5s / +5s</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>← / →</span><span>Jump −2s / +2s (Shift = ±10s)</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>, / .</span><span>Step backward / forward 1 frame</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>[ / ]</span><span>Slower / faster (0.25× – 2×)</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>I / O</span><span>Set trim In / Out point</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>R</span><span>Toggle I→O selection loop</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>D</span><span>Toggle Telestrator Draw mode</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>F</span><span>Toggle ★ Favorite clip</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>↑ / ↓</span><span>Previous / next match</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>M</span><span>Mute / Unmute</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>Ctrl + K</span><span>Open Feature Wayfinder (jump anywhere)</span>
              <span className="mono" style={{ color: 'var(--accent)' }}>?</span><span>Toggle this overlay</span>
            </div>
          </div>
        </div>
      )}

      <WayfinderPalette
        open={paletteOpen}
        actions={wayfinderActions}
        onClose={() => setPaletteOpen(false)}
      />

      {wayfinderHighlight && (
        <ErrorBoundary name="Wayfinder Spotlight">
          <Suspense fallback={null}>
            <WayfinderSpotlightOverlay
              highlight={wayfinderHighlight}
              currentTab={tab}
              onSwitchTab={switchTabForWayfinder}
              onHighlightChange={setWayfinderHighlight}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {deathReelMatch && (
        <ErrorBoundary name="Match Reels">
          <Suspense fallback={null}>
            <MatchReelsModal
              match={deathReelMatch}
              initialMode={matchReelsInitialMode}
              onClose={() => {
                setDeathReelMatch(null);
                setMatchReelsInitialMode(undefined);
              }}
              onJumpToClip={(clipId, ts) => {
                const owner = matches.find((m) => m.clips.some((c) => c.id === clipId));
                if (owner) setSelectedMatchId(owner.id);
                setSelectedClipId(clipId);
                pendingLabSeekRef.current = { clipId, timestampSec: ts };
                if (selectedClip?.id === clipId) {
                  seekTo(ts);
                  pendingLabSeekRef.current = null;
                }
              }}
              onNotify={notify}
              onRevealFile={handleRevealFile}
              gameActive={Boolean(activeGameName)}
              onMarkersChanged={() => void refreshMatches()}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {weeklyRecapOpen && (
        <ErrorBoundary name="Weekly Recap">
          <Suspense fallback={null}>
            <WeeklyRecapModal
              defaultDiscordWebhook={settings?.queueAlertDiscordWebhookUrl}
              onClose={() => setWeeklyRecapOpen(false)}
              onJumpToMatch={(matchId) => {
                const m = matches.find((x) => x.id === matchId);
                if (m) {
                  setSelectedMatchId(m.id);
                  setSelectedClipId(m.clips[0]?.id ?? null);
                  setTab('sessions');
                }
              }}
              onNotify={notify}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {previewExportOpen && lastCompletedExport && (
        <div
          className="zf-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Export Preview"
          onClick={() => setPreviewExportOpen(false)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 85,
            background: 'rgba(5, 7, 11, 0.8)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 20,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: 'min(760px, 94vw)',
              background: 'var(--surface-1)',
              border: '1px solid var(--border)',
              borderRadius: 12,
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 13.5, fontWeight: 650 }}>
                Export Preview ({lastCompletedExport.preset} · {lastCompletedExport.actual_mb?.toFixed(1) ?? '?'} MB)
              </span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 11.5 }}
                  onClick={() =>
                    void api.copyExportToClipboard(lastCompletedExport.id).then((r) => {
                      notify(r.copied ? 'Copied to clipboard — Ctrl+V in Discord!' : r.error || 'Copy failed', r.copied ? 'mint' : 'accent');
                    })
                  }
                >
                  <Clipboard size={12} />
                  Copy file
                </button>
                {lastCompletedExport.output_path && (
                  <button
                    type="button"
                    className="zf-btn zf-btn-ghost"
                    style={{ fontSize: 11.5 }}
                    onClick={() => handleRevealFile(lastCompletedExport.output_path)}
                  >
                    <ExternalLink size={12} />
                    Reveal
                  </button>
                )}
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  onClick={() => setPreviewExportOpen(false)}
                >
                  <X size={14} />
                </button>
              </div>
            </div>
            <video
              key={lastCompletedExport.id}
              src={`/api/exports/${encodeURIComponent(lastCompletedExport.id)}/stream`}
              controls
              autoPlay
              style={{
                width: '100%',
                maxHeight: '70vh',
                borderRadius: 8,
                background: '#000',
              }}
            />
          </div>
        </div>
      )}

      {toast && <div className={`zf-toast ${toast.tone}`}>{toast.msg}</div>}
    </div>
  );
}
export default App;
