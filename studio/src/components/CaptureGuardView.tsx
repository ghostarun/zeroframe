import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bell,
  CheckCircle2,
  Download,
  FolderOpen,
  Gamepad2,
  MessageSquare,
  Mic,
  Monitor,
  Package,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Smartphone,
  Sparkles,
  Wrench,
  ArrowLeft,
} from 'lucide-react';
import { api } from '../api';
import type {
  CaptureMode,
  FpsGuardReport,
  FpsOptimizerReport,
  FpsSessionRecord,
  GameConfigAuditResponse,
  GameId,
  MatchDetectorStatus,
  PerfLogSummary,
  PreflightReport,
  ReleaseUpdateInfo,
  SetupCheckResponse,
  SystemStatusResponse,
  TelemetryImpactMode,
  WidgetPrefs,
  ZeroFrameSettings,
} from '../types';
import { GuidedSetupAndOptimizer } from './GuidedSetupAndOptimizer';
import { GameHubPanel } from './GameHubPanel';
import { LivePreviewPanel } from './LivePreviewPanel';
import { ErrorBoundary } from './ErrorBoundary';

const LazyUniversalCaptureCard = lazy(() => import('./UniversalCaptureCard'));
const LazyAudioWebcamCard = lazy(() => import('./AudioWebcamCard'));
const LazyWindowsAndFpsAiCard = lazy(() => import('./WindowsAndFpsAiCard'));

type SettingsTabId = 'obs' | 'alerts' | 'optimizer' | 'system' | 'windows_ai';

// True Vite code-split lazy import: 0 KB downloaded/parsed while ZeroFrame Stream Extension is OFF!
const LazyStreamExtensionPanel = lazy(() => import('../stream/StreamExtensionPanel'));

interface CaptureGuardViewProps {
  status: SystemStatusResponse | null;
  settings: ZeroFrameSettings | null;
  setup: SetupCheckResponse | null;
  configAudit?: GameConfigAuditResponse | null;
  matchDetector: MatchDetectorStatus | null;
  fpsGuard: FpsGuardReport | null;
  fpsSessions: FpsSessionRecord[];
  perfLogs: PerfLogSummary | null;
  videoSettings: { outputWidth: number; outputHeight: number; fps: number };
  qualityPreset: 'compact' | 'balanced' | 'high' | 'ultra_light_0fps';
  samplingFps: boolean;
  optimizingFps: boolean;
  onModeChange: (mode: CaptureMode) => void;
  onSwitchGameProfile: (game: GameId) => void;
  onToggleMatchDetector: (enabled: boolean) => void;
  onToggleSuspendOcrInMatch: (suspend: boolean) => void;
  onToggleGameWatcher: (enabled: boolean) => void;
  onVideoChange: (width: number, height: number, fps: number, quality: 'compact' | 'balanced' | 'high' | 'ultra_light_0fps') => void;
  onSaveReplay: () => void;
  onMinimizeToTray: () => void;
  onSampleFps: () => Promise<void> | void;
  onOptimizeFps: () => void;
  onReconnectObs: () => void;
  onInstallObsProfile: () => void;
  onPickClipsFolder: () => void;
  onOpenPerfLogs: (dir: string) => void;
  onUpdateThresholdDb: (db: number) => void;
  widgetPrefs?: WidgetPrefs | null;
  onUpdateWidgetPrefs?: (patch: Partial<WidgetPrefs>) => void;
  preflight?: PreflightReport | null;
  onRefreshPreflight?: () => void;
  onExportDiagnostics?: () => Promise<void> | void;
  exportingDiagnostics?: boolean;
  onUpdateAlertSettings?: (patch: Partial<ZeroFrameSettings>) => Promise<void> | void;
  onGenerateNtfyTopic?: () => Promise<{ topic: string; url: string } | null>;
  onTestQueueAlert?: (opts: {
    channel: 'local' | 'ntfy' | 'discord' | 'all';
    ntfyUrl?: string;
    ntfyToken?: string;
    discordWebhookUrl?: string;
  }) => Promise<void> | void;
  optimizer?: FpsOptimizerReport | null;
  updateInfo?: ReleaseUpdateInfo | null;
  workspace?: 'capture' | 'stream' | 'settings';
  channel?: 'canary' | 'stable';
  widgetTroubleshootFeedback?: { ok: boolean; message: string; ts: number } | null;
  onInstallObs?: () => Promise<void>;
  onLaunchObs?: () => Promise<void>;
  onToggleAutoStartObs?: (enabled: boolean) => Promise<void>;
  onLaunchRtss?: () => Promise<void>;
  onSaveObsPassword?: (password: string) => Promise<void>;
  onApplyOptimizer?: (opts: {
    ids?: string[];
    includeGameInis: boolean;
  }) => Promise<{ applied: string[]; failed: Array<{ id: string; message: string }> } | void>;
  onRollbackOptimizer?: () => Promise<void>;
  onCheckUpdates?: () => Promise<void>;
  onDownloadUpdate?: () => Promise<void>;
  onOpenExternalUrl?: (url: string) => void;
  onWidgetTroubleshoot?: (action: 'test_spawn' | 'snap_secondary' | 'snap_primary' | 'reset_defaults') => void;
  onOpenWayfinder?: () => void;
  onNavigateSettings?: (section: SettingsTabId) => void;
  /** Label of the page the user jumped to Settings from; renders a "← Back to …" bar when set. */
  settingsBackLabel?: string;
  onSettingsBack?: () => void;
  /** Persist capture-rule settings (skip phases etc.). */
  onUpdateCaptureRules?: (patch: Partial<ZeroFrameSettings>, message: string) => Promise<void> | void;
  onToast?: (message: string, tone?: 'accent' | 'mint') => void;
  initialSettingsTab?: SettingsTabId;
  initialSettingsTabNonce?: number;
  onToggleAlertChannels?: (patch: {
    enabled?: boolean;
    ntfyEnabled?: boolean;
    discordEnabled?: boolean;
  }) => Promise<void> | void;
}

const LED_COUNT = 48;

function dbToLitCount(peakDb: number | null, muted: boolean): number {
  if (muted || peakDb === null || !Number.isFinite(peakDb)) return 0;
  // Map -60 dBFS .. 0 dBFS to 0 .. 48 segments
  const norm = Math.max(0, Math.min(1, (peakDb + 60) / 60));
  return Math.round(norm * LED_COUNT);
}

const QUALITY_SPECS: Record<
  'compact' | 'balanced' | 'high' | 'ultra_light_0fps',
  { label: string; est: string; detail: string }
> = {
  compact: {
    label: 'Compact',
    est: '~160 MB / 5m',
    detail: 'NVENC HEVC VBR 4.2 Mbps · est. 160 MB / 5 min · next match',
  },
  balanced: {
    label: 'Balanced',
    est: '~245 MB / 5m',
    detail: 'NVENC HEVC VBR 6.5 Mbps (9M cap) · est. 245 MB / 5 min · next match',
  },
  high: {
    label: 'High',
    est: '~450 MB / 5m',
    detail: 'NVENC HEVC VBR 12 Mbps · est. 450 MB / 5 min · next match',
  },
  ultra_light_0fps: {
    label: 'Ultra-Light (0-FPS Loss)',
    est: 'Replay only',
    detail:
      'NVENC H.264 P1 (Fastest) · CQP 23 · 60 fps · Look-ahead & Psycho-AQ OFF · Replay Buffer only (no Full Match dual-encode) · OBS Preview OFF · x264 ultrafast fallback',
  },
};

const QUALITY_PRESET_ORDER = ['compact', 'balanced', 'high', 'ultra_light_0fps'] as const;

const SKIP_PHASES: Array<{ key: 'skipMenus' | 'skipQueue' | 'skipPractice'; label: string; hint: string }> = [
  { key: 'skipMenus', label: 'Menus & lobby', hint: 'Main menu, hero select lobby, post-match screens' },
  { key: 'skipQueue', label: 'Queue', hint: 'While matchmaking is actively searching' },
  { key: 'skipPractice', label: 'Practice / The Range', hint: 'Practice Range, The Range, training & bots' },
];

/** Real per-phase "skip while recording" toggles for match-only recording. */
function SkipPhaseControls(props: {
  settings: ZeroFrameSettings | null;
  disabled?: boolean;
  compact?: boolean;
  onUpdate?: (patch: Partial<ZeroFrameSettings>, message: string) => Promise<void> | void;
}) {
  const skipped = SKIP_PHASES.filter((p) => props.settings?.[p.key] ?? true);
  return (
    <div
      className="zf-skip-phases"
      role="group"
      aria-label="Skip these phases while recording"
      style={props.disabled ? { opacity: 0.55 } : undefined}
    >
      <div className="zf-skip-phases-head">
        <span>Skip while recording</span>
        <small>
          {props.disabled
            ? 'Turn on “Record live matches only” to use these'
            : skipped.length === SKIP_PHASES.length
              ? 'Only live matches are recorded'
              : skipped.length === 0
                ? 'Nothing skipped — records menus, queue and practice too'
                : `Recording ${SKIP_PHASES.filter((p) => !skipped.includes(p)).map((p) => p.label).join(' + ')} as well`}
        </small>
      </div>
      <div className="zf-skip-phases-chips">
        {SKIP_PHASES.map((p) => {
          const isSkipped = props.settings?.[p.key] ?? true;
          return (
            <button
              key={p.key}
              type="button"
              className={`zf-skip-chip ${isSkipped ? 'skipped' : 'recorded'}`}
              aria-pressed={isSkipped}
              disabled={props.disabled || !props.onUpdate}
              title={`${p.hint}. Click to ${isSkipped ? 'record' : 'skip'} it.`}
              onClick={() =>
                void props.onUpdate?.(
                  { [p.key]: !isSkipped } as Partial<ZeroFrameSettings>,
                  isSkipped ? `${p.label} will now be recorded` : `${p.label} will now be skipped`,
                )
              }
            >
              <span className="zf-skip-chip-state">{isSkipped ? 'Skip' : 'Rec'}</span>
              {p.label}
              {!props.compact && <small>{p.hint}</small>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function CaptureGuardView(props: CaptureGuardViewProps) {
  const workspace = props.workspace ?? 'capture';
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>(props.initialSettingsTab ?? 'obs');
  const [captureTab, setCaptureTab] = useState<'games' | 'window' | 'audio'>('games');
  const [busyAction, setBusyAction] = useState(false);
  const [recFormat, setRecFormat] = useState<'mkv' | 'mp4'>(props.settings?.recordingFormat ?? 'mkv');
  const [recFormatBusy, setRecFormatBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    api
      .getRecordingFormat()
      .then((r) => {
        if (!cancelled) setRecFormat(r.format);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const changeRecFormat = async (next: 'mkv' | 'mp4') => {
    if (next === recFormat || recFormatBusy) return;
    const prev = recFormat;
    setRecFormat(next);
    setRecFormatBusy(true);
    try {
      const r = await api.setRecordingFormat(next);
      const label = next === 'mkv' ? 'MKV (Crash-Safe)' : 'MP4 (Instant Share)';
      props.onToast?.(r.appliedToObs ? `Recording format: ${label}` : `Recording format saved: ${label} — ${r.note ?? 'applies on next OBS connect'}`, 'mint');
    } catch (err) {
      setRecFormat(prev);
      props.onToast?.(err instanceof Error ? err.message : 'Could not change recording format', 'accent');
    } finally {
      setRecFormatBusy(false);
    }
  };
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMsg, setBackupMsg] = useState<string | null>(null);
  const [autoAudioOn, setAutoAudioOn] = useState<boolean>(
    Boolean(props.settings?.autoAudioHighlightsEnabled),
  );
  const [autoQuotaOn, setAutoQuotaOn] = useState<boolean>(
    Boolean(props.settings?.autoQuotaDeleteEnabled),
  );
  const [streamExtEnabled, setStreamExtEnabled] = useState<boolean>(
    Boolean(props.settings?.streamExtensionEnabled),
  );
  const [streamExtBusy, setStreamExtBusy] = useState(false);
  const [streamExtError, setStreamExtError] = useState<string | null>(null);
  useEffect(() => {
    setAutoAudioOn(Boolean(props.settings?.autoAudioHighlightsEnabled));
    setAutoQuotaOn(Boolean(props.settings?.autoQuotaDeleteEnabled));
    setStreamExtEnabled(Boolean(props.settings?.streamExtensionEnabled));
  }, [
    props.settings?.autoAudioHighlightsEnabled,
    props.settings?.autoQuotaDeleteEnabled,
    props.settings?.streamExtensionEnabled,
  ]);

  useEffect(() => {
    if (props.initialSettingsTab) {
      setSettingsTab(props.initialSettingsTab);
    }
  }, [props.initialSettingsTab, props.initialSettingsTabNonce]);
  const [ntfyUrlDraft, setNtfyUrlDraft] = useState('');
  const [ntfyTokenDraft, setNtfyTokenDraft] = useState('');
  const [discordWebhookDraft, setDiscordWebhookDraft] = useState('');
  const [discordMentionDraft, setDiscordMentionDraft] = useState('');
  const [generatedNtfy, setGeneratedNtfy] = useState<{ topic: string; url: string } | null>(null);
  const [testingChannel, setTestingChannel] = useState<string | null>(null);

  const backend = props.status?.backend;
  const isRecording = Boolean(backend?.recordingActive);
  const mode: CaptureMode = props.settings?.mode ?? backend?.mode ?? 'full_match';
  const md = props.matchDetector ?? props.status?.matchDetector ?? null;
  const mdEnabled = Boolean(md?.enabled);
  const suspendOcrInMatch = Boolean(props.settings?.maxFpsSuspendOcrInMatch ?? md?.suspendInMatch ?? false);
  const gwEnabled = Boolean(props.settings?.gameWatcherEnabled ?? true);
  const activeGameId: GameId = backend?.game ?? 'overwatch2';

  const liveGameName =
    activeGameId === 'overwatch2'
      ? 'Overwatch 2'
      : activeGameId === 'valorant'
        ? 'Valorant'
        : activeGameId === 'the_finals'
          ? 'THE FINALS'
          : 'PC Capture';
  const obsConnected = Boolean(backend?.connected);
  const liveMapLabel =
    md?.detectedMapName || (isRecording ? 'Live Match' : obsConnected ? 'Standby (0% GPU)' : 'Needs OBS');

  const audioTracks = props.status?.audioHealth?.tracks ?? [
    { track: 1, name: 'Full mix', muted: false, peakDb: null },
    { track: 2, name: 'Game', muted: false, peakDb: null },
    { track: 3, name: 'Discord', muted: false, peakDb: null },
    { track: 4, name: 'Mic', muted: false, peakDb: null },
  ];

  const guard = props.fpsGuard ?? props.status?.fpsGuard ?? null;
  const grade = guard?.grade ?? 'N/A';
  const obsSm = guard?.latest?.obsSmPct ?? guard?.averages?.avgObsSmPct ?? 0;

  // Build honest sparkline path from real FPS Guard samples (never fabricated!)
  const sparklinePath = useMemo(() => {
    const pts = guard?.history ?? [];
    if (pts.length < 2) return null;
    const maxY = Math.max(4, ...pts.map((p) => p.obsSmPct));
    return pts
      .map((p, idx) => {
        const x = (idx / (pts.length - 1)) * 440;
        const y = 110 - Math.min(1, p.obsSmPct / maxY) * 100;
        return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`;
      })
      .join(' ');
  }, [guard?.history]);

  const resValue = `${props.videoSettings.outputWidth}x${props.videoSettings.outputHeight}`;

  return (
    <div className="zf-capture-view">
      {/* Top Astra Live Band (#191A1C) */}
      {workspace === 'capture' && (
      <div className="zf-live-band">
        <div
          className={`zf-rec-dot ${isRecording ? '' : 'idle'}`}
          style={!isRecording && !obsConnected ? { background: 'var(--amber)', boxShadow: 'none' } : undefined}
        />
        <div>
          <h1>
            {liveGameName} <span style={{ color: 'var(--ink-muted)' }}>/</span> {liveMapLabel}
          </h1>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 6, flexWrap: 'wrap' }}>
            {!obsConnected ? (
              <span
                className="zf-auto-tag paused"
                style={{
                  color: 'var(--amber)',
                  borderColor: 'var(--amber)',
                  background: 'rgba(250, 204, 21, 0.10)',
                }}
              >
                ● Needs OBS
              </span>
            ) : (
              <span className={`zf-auto-tag ${mdEnabled ? '' : 'paused'}`} style={{ fontVariantNumeric: 'tabular-nums' }}>
                ● {mdEnabled ? 'Ready (F8)' : 'Auto-Detect Off'}
                {mdEnabled && md?.state ? ` · ${md.state.replace(/_/g, ' ')}` : ''}
                {mdEnabled && md?.lastOcrMode && typeof md.lastOcrMs === 'number'
                  ? ` · ${md.lastOcrMode} ${md.lastOcrMs}ms`
                  : ''}
              </span>
            )}
            <span className="mono" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              {props.videoSettings.outputHeight}p{props.videoSettings.fps} · NVENC HEVC
              {activeGameId === 'valorant'
                ? ' · WGC Vanguard-Safe'
                : activeGameId === 'the_finals'
                  ? ' · WGC EAC-Safe'
                  : ''}
            </span>
          </div>
        </div>

        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {props.settings && props.onToggleAlertChannels && (() => {
            const ntfyReady = Boolean(props.settings.queueAlertNtfyUrlSet);
            const discReady = Boolean(props.settings.queueAlertDiscordWebhookSet);
            const ntfyActive = Boolean(
              ntfyReady && props.settings.queueAlertsEnabled && (props.settings.queueAlertNtfyEnabled ?? true),
            );
            const discActive = Boolean(
              discReady && props.settings.queueAlertsEnabled && (props.settings.queueAlertDiscordEnabled ?? true),
            );
            return (
              <>
                <button
                  type="button"
                  className={`zf-alert-pill ${ntfyActive ? 'on' : ''}`}
                  title={
                    ntfyReady
                      ? 'Toggle Phone Push (ntfy.sh) for this session'
                      : 'ntfy.sh not set up yet — click to open guided setup'
                  }
                  onClick={() => {
                    if (!ntfyReady) {
                      props.onNavigateSettings?.('alerts');
                      return;
                    }
                    void props.onToggleAlertChannels?.({ ntfyEnabled: !ntfyActive });
                  }}
                >
                  <Smartphone size={12} />
                  <span>ntfy {!ntfyReady ? 'Setup' : ntfyActive ? 'ON' : 'OFF'}</span>
                </button>
                <button
                  type="button"
                  className={`zf-alert-pill discord ${discActive ? 'on' : ''}`}
                  title={
                    discReady
                      ? 'Toggle Discord channel alerts for this session'
                      : 'Discord webhook not set up yet — click to open guided setup'
                  }
                  onClick={() => {
                    if (!discReady) {
                      props.onNavigateSettings?.('alerts');
                      return;
                    }
                    void props.onToggleAlertChannels?.({ discordEnabled: !discActive });
                  }}
                >
                  <MessageSquare size={12} />
                  <span>Discord {!discReady ? 'Setup' : discActive ? 'ON' : 'OFF'}</span>
                </button>
              </>
            );
          })()}
          {backend?.replayBufferActive && (
            <button type="button" className="zf-btn" onClick={props.onSaveReplay}>
              Save Replay (F8)
            </button>
          )}
          <button type="button" className="zf-btn zf-btn-ghost" onClick={props.onMinimizeToTray}>
            Minimize to tray ↘
          </button>
        </div>
      </div>
      )}

      {/* Clean 4-Tab Bar ONLY inside Settings workspace (Capture & Stream stay single-purpose and clutter-free!) */}
      {workspace === 'settings' && props.settingsBackLabel && props.onSettingsBack && (
        <div className="zf-settings-backbar">
          <button type="button" className="zf-btn" onClick={props.onSettingsBack} autoFocus>
            <ArrowLeft size={14} />
            Back to {props.settingsBackLabel}
          </button>
          <span>You jumped here from {props.settingsBackLabel}. Changes save instantly.</span>
        </div>
      )}
      {workspace === 'settings' && (
        <div className="zf-capture-subtabs" role="tablist" aria-label="Settings sections">
          <button
            type="button"
            role="tab"
            aria-selected={settingsTab === 'obs'}
            className={`zf-capture-subtab ${settingsTab === 'obs' ? 'active' : ''}`}
            onClick={() => setSettingsTab('obs')}
          >
            <Wrench size={14} />
            OBS &amp; Setup
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={settingsTab === 'alerts'}
            className={`zf-capture-subtab ${settingsTab === 'alerts' ? 'active' : ''}`}
            onClick={() => setSettingsTab('alerts')}
          >
            <Bell size={14} />
            Alerts (ntfy &amp; Discord)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={settingsTab === 'optimizer'}
            className={`zf-capture-subtab ${settingsTab === 'optimizer' ? 'active' : ''}`}
            onClick={() => setSettingsTab('optimizer')}
          >
            <Sparkles size={14} />
            PC Optimizer
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={settingsTab === 'system'}
            className={`zf-capture-subtab ${settingsTab === 'system' ? 'active' : ''}`}
            onClick={() => setSettingsTab('system')}
          >
            <Sliders size={14} />
            Storage, Audio &amp; Support
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={settingsTab === 'windows_ai'}
            className={`zf-capture-subtab ${settingsTab === 'windows_ai' ? 'active' : ''}`}
            onClick={() => setSettingsTab('windows_ai')}
          >
            <Package size={14} />
            Windows &amp; AI Pack
          </button>
        </div>
      )}

      {/* ========================================================================
          DEDICATED TOP-LEVEL STREAM WORKSPACE (0% overhead when OFF)
         ======================================================================== */}
      {workspace === 'stream' && (
        <div style={{ padding: '0 24px 20px' }}>
          <div
            className="zf-bench-card"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div className="zf-setting-row">
              <div>
                <b style={{ fontSize: 14.5 }}>ZeroFrame Stream · Live OBS Overlay &amp; Phone Deck</b>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>
                  {streamExtEnabled
                    ? 'Active · 1920×1080 transparent OBS Browser Source overlay, auto W/L counter, macros & optional QR Phone Deck'
                    : 'Disabled · 0% live overhead (completely unloaded — zero timers, zero ports, zero extra JS, OBS source auto-hidden)'}
                </div>
              </div>
              <button
                type="button"
                className={`zf-switch ${streamExtEnabled ? '' : 'off'}`}
                aria-pressed={streamExtEnabled}
                disabled={streamExtBusy}
                onClick={async () => {
                  const next = !streamExtEnabled;
                  setStreamExtBusy(true);
                  setStreamExtError(null);
                  try {
                    const res = await fetch('/api/stream/extension/toggle', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({ enabled: next }),
                    });
                    if (res.ok) {
                      setStreamExtEnabled(next);
                    } else {
                      const errData = await res.json().catch(() => ({}));
                      setStreamExtError((errData as { error?: string }).error || `Failed to toggle Stream module (HTTP ${res.status})`);
                    }
                  } catch (err) {
                    setStreamExtError(err instanceof Error ? err.message : 'Failed to reach controller');
                  } finally {
                    setStreamExtBusy(false);
                  }
                }}
              />
            </div>

            {streamExtError && (
              <div style={{ fontSize: 11.5, color: '#fca5a5', padding: '6px 9px', borderRadius: 6, background: 'rgba(255,70,85,0.12)', border: '1px solid rgba(255,70,85,0.35)' }}>
                {streamExtError}
              </div>
            )}

            {streamExtEnabled && (
              <Suspense
                fallback={
                  <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                    Loading ZeroFrame Stream module…
                  </div>
                }
              >
                <LazyStreamExtensionPanel />
              </Suspense>
            )}
          </div>
        </div>
      )}

      {/* ========================================================================
          DEDICATED TOP-LEVEL CAPTURE WORKSPACE (Clean Ready-to-Play Console)
         ======================================================================== */}
      {workspace === 'capture' && (
        <LivePreviewPanel status={props.status} matchDetector={md} />
      )}
      {workspace === 'capture' && (
        <div className="zf-capture-subtabs" role="tablist" aria-label="Capture sections">
          <button
            type="button"
            role="tab"
            aria-selected={captureTab === 'games'}
            className={`zf-capture-subtab ${captureTab === 'games' ? 'active' : ''}`}
            onClick={() => setCaptureTab('games')}
          >
            <Gamepad2 size={14} />
            Games &amp; Mode
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={captureTab === 'window'}
            className={`zf-capture-subtab ${captureTab === 'window' ? 'active' : ''}`}
            onClick={() => setCaptureTab('window')}
          >
            <Monitor size={14} />
            Any App / Window
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={captureTab === 'audio'}
            className={`zf-capture-subtab ${captureTab === 'audio' ? 'active' : ''}`}
            onClick={() => setCaptureTab('audio')}
          >
            <Mic size={14} />
            Audio Gate &amp; Webcam
          </button>
        </div>
      )}

      {workspace === 'capture' && captureTab === 'window' && (
        <div style={{ padding: '0 24px 20px' }}>
          <ErrorBoundary name="Universal Capture">
            <Suspense fallback={<div style={{ padding: 16, color: 'var(--ink-muted)' }}>Loading Universal Capture…</div>}>
              <LazyUniversalCaptureCard onToast={props.onToast} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}

      {workspace === 'capture' && captureTab === 'audio' && (
        <div style={{ padding: '0 24px 20px' }}>
          <ErrorBoundary name="Audio Gate & Webcam">
            <Suspense fallback={<div style={{ padding: 16, color: 'var(--ink-muted)' }}>Loading Audio Gate &amp; Webcam…</div>}>
              <LazyAudioWebcamCard onToast={props.onToast} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}

      {workspace === 'settings' && settingsTab === 'windows_ai' && (
        <div style={{ padding: '0 24px 20px' }}>
          <ErrorBoundary name="Windows & FPS AI">
            <Suspense fallback={<div style={{ padding: 16, color: 'var(--ink-muted)' }}>Loading Windows &amp; FPS AI tools…</div>}>
              <LazyWindowsAndFpsAiCard onToast={props.onToast} />
            </Suspense>
          </ErrorBoundary>
        </div>
      )}

      {workspace === 'capture' && captureTab === 'games' && (
        <>
          <div className={`zf-ready-banner ${props.preflight?.overallReady ? 'ok' : 'warn'}`}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <CheckCircle2
                size={16}
                style={{ color: props.preflight?.overallReady ? 'var(--mint)' : 'var(--accent)' }}
              />
              <strong style={{ fontSize: 13 }}>
                {props.preflight?.overallReady
                  ? 'All set — just launch your game and play'
                  : !props.preflight?.obsInstalled
                    ? 'Install OBS Studio (1 click) to start zero-lag clipping'
                    : !props.preflight?.obsWebsocket.connected
                      ? 'Launch OBS Studio & enable WebSocket to connect'
                      : 'Install ZeroFrame OBS Profile to finish setup'}
              </strong>
              <span className="zf-mini-badge ok">
                <ShieldCheck size={10} style={{ display: 'inline', marginRight: 4, verticalAlign: '-1px' }} />
                {backend?.captureMethod === 'wgc'
                  ? 'Capture: WGC (Zero Injection)'
                  : backend?.captureMethod === 'game_capture'
                    ? 'Capture: Stock OBS Game Capture'
                    : backend?.captureMethod === 'desktop_duplication'
                      ? 'Capture: Display Capture'
                      : 'Capture: Stock OBS'}
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>Capture mode</span>
              <div className="zf-choice" role="group" aria-label="Capture mode">
                <button
                  type="button"
                  className={mode === 'session_continuous' ? 'active' : ''}
                  title="Recommended: records continuously from game launch to exit and locates match spans, map, and W/L offline with zero live OCR stops."
                  onClick={() => props.onModeChange('session_continuous')}
                >
                  Continuous session
                </button>
                <button
                  type="button"
                  className={mode === 'full_match' ? 'active' : ''}
                  title="Uses live HUD OCR to start/stop per match (skips menus & queues)."
                  onClick={() => props.onModeChange('full_match')}
                >
                  Full match
                </button>
                <button
                  type="button"
                  className={mode === 'competitive_replay' ? 'active' : ''}
                  title="RAM replay buffer — press F8 to save the last 2 minutes."
                  onClick={() => props.onModeChange('competitive_replay')}
                >
                  Replay buffer
                </button>
              </div>
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginLeft: 6 }}>Recording format</span>
              <div className="zf-choice" role="group" aria-label="Recording format">
                <button
                  type="button"
                  className={recFormat === 'mkv' ? 'active' : ''}
                  disabled={recFormatBusy}
                  title="MKV survives crashes and power loss — recommended."
                  onClick={() => void changeRecFormat('mkv')}
                >
                  MKV (Crash-Safe)
                </button>
                <button
                  type="button"
                  className={recFormat === 'mp4' ? 'active' : ''}
                  disabled={recFormatBusy}
                  title="Fragmented MP4 — plays and uploads anywhere instantly, still resilient to crashes."
                  onClick={() => void changeRecFormat('mp4')}
                >
                  MP4 (Instant Share)
                </button>
              </div>
              {!props.preflight?.obsInstalled && props.onInstallObs && (
                <button type="button" className="zf-cta" onClick={() => void props.onInstallObs?.()}>
                  <Download size={12} />
                  1-Click Install OBS
                </button>
              )}
              {props.preflight?.obsInstalled && !props.preflight?.obsProcessRunning && !props.preflight?.obsWebsocket.connected && props.onLaunchObs && (
                <button type="button" className="zf-cta" onClick={() => void props.onLaunchObs?.()}>
                  Launch OBS Studio
                </button>
              )}
              {!props.preflight?.overallReady && props.onOpenWayfinder && (
                <button type="button" className="zf-cta" onClick={props.onOpenWayfinder}>
                  Open Setup Wayfinder →
                </button>
              )}
              {props.onNavigateSettings && (
                <button
                  type="button"
                  className="zf-btn"
                  onClick={() => props.onNavigateSettings?.('optimizer')}
                >
                  <Sparkles size={12} />
                  PC Optimizer
                </button>
              )}
            </div>
          </div>

          {(mode === 'full_match' || mdEnabled) && (
            <div style={{ padding: '0 24px 12px' }}>
              <SkipPhaseControls
                settings={props.settings}
                compact
                disabled={!mdEnabled}
                onUpdate={props.onUpdateCaptureRules}
              />
            </div>
          )}

          <div style={{ padding: '0 24px' }}>
            <GameHubPanel
              activeGame={activeGameId}
              activeCaptureMethod={backend?.captureMethod ?? null}
              activeProcess={props.status?.gameWatcher?.activeProcess ?? null}
              fpsSessions={props.fpsSessions}
              perfLog={props.perfLogs}
              fpsGuard={guard}
              widgetTroubleshootFeedback={props.widgetTroubleshootFeedback}
              onSelectGame={props.onSwitchGameProfile}
              onRunFpsGuard={async () => {
                await props.onSampleFps();
              }}
              onWidgetTroubleshoot={(action) => props.onWidgetTroubleshoot?.(action)}
              onOpenExternalUrl={(url) => props.onOpenExternalUrl?.(url)}
            />
          </div>

          <div className="zf-normie-grid">
            {/* Left Normie Card: Recording Style, Video Quality & 4-Track Audio */}
            <section className="zf-normie-card">
              <div className="zf-normie-card-head">
                <h2>
                  <Gamepad2 size={16} style={{ color: 'var(--accent)' }} />
                  Recording Quality &amp; 4-Track Audio
                </h2>
                <span className="zf-mini-badge ok">NVENC HEVC · Zero Lag</span>
              </div>

              <div className="zf-setting-row">
                <span>Capture style</span>
                <div className="zf-choice" role="group" aria-label="Capture style">
                  <button
                    type="button"
                    className={mode === 'session_continuous' ? 'active' : ''}
                    title="Recommended: records continuously from launch to exit and splits matches offline"
                    onClick={() => props.onModeChange('session_continuous')}
                  >
                    Continuous
                  </button>
                  <button
                    type="button"
                    className={mode === 'full_match' ? 'active' : ''}
                    onClick={() => props.onModeChange('full_match')}
                  >
                    Auto Match
                  </button>
                  <button
                    type="button"
                    className={mode === 'competitive_replay' ? 'active' : ''}
                    onClick={() => props.onModeChange('competitive_replay')}
                  >
                    Replay (F8)
                  </button>
                </div>
              </div>

              <div className="zf-setting-row">
                <span>Video quality</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <select
                    className="zf-select"
                    aria-label="Resolution"
                    value={resValue}
                    onChange={(e) => {
                      const [w, h] = e.target.value.split('x').map(Number);
                      props.onVideoChange(w, h, props.videoSettings.fps, props.qualityPreset);
                    }}
                  >
                    <option value="2560x1440">1440p (QHD)</option>
                    <option value="1920x1080">1080p</option>
                    <option value="1280x720">720p</option>
                  </select>
                  <select
                    className="zf-select"
                    aria-label="FPS"
                    value={String(props.videoSettings.fps)}
                    onChange={(e) =>
                      props.onVideoChange(
                        props.videoSettings.outputWidth,
                        props.videoSettings.outputHeight,
                        Number(e.target.value),
                        props.qualityPreset,
                      )
                    }
                  >
                    <option value="60">60 fps</option>
                    <option value="30">30 fps</option>
                  </select>
                  <div className="zf-choice">
                    {QUALITY_PRESET_ORDER.map((q) => (
                      <button
                        key={q}
                        type="button"
                        title={QUALITY_SPECS[q].detail}
                        aria-pressed={props.qualityPreset === q}
                        className={props.qualityPreset === q ? 'active' : ''}
                        onClick={() =>
                          props.onVideoChange(
                            props.videoSettings.outputWidth,
                            props.videoSettings.outputHeight,
                            q === 'ultra_light_0fps' ? 60 : props.videoSettings.fps,
                            q,
                          )
                        }
                      >
                        {QUALITY_SPECS[q].label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div style={{ paddingTop: 6, borderTop: '1px solid var(--line)' }}>
                <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginBottom: 8, display: 'flex', justifyContent: 'space-between' }}>
                  <span>Live 4-track audio</span>
                  <span className="mono">Game · Discord · Mic separated</span>
                </div>
                <div className="zf-smooth-meter-list">
                  {audioTracks.map((t) => {
                    const pct = t.muted || t.peakDb === null || !Number.isFinite(t.peakDb)
                      ? 0
                      : Math.round(Math.max(0, Math.min(1, (t.peakDb + 60) / 60)) * 100);
                    return (
                      <div key={t.track} className="zf-smooth-meter-row">
                        <span style={{ color: 'var(--ink)' }}>{t.name.replace(/^Track \d+\s*/i, '')}</span>
                        <div className="zf-smooth-meter-track">
                          <div className="zf-smooth-meter-fill" style={{ width: `${pct}%` }} />
                        </div>
                        <span className="mono" style={{ textAlign: 'right', color: 'var(--ink-muted)', fontSize: 11 }}>
                          {t.muted ? 'Muted' : t.peakDb !== null ? `${Math.round(t.peakDb)} dB` : '—'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* Right Normie Card: Session Notifications, Widget & Shortcuts */}
            <section className="zf-normie-card">
              <div className="zf-normie-card-head">
                <h2>
                  <Bell size={16} style={{ color: 'var(--accent)' }} />
                  Session Notifications
                </h2>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ fontSize: 11.5, padding: '3px 8px' }}
                  onClick={() => props.onNavigateSettings?.('alerts')}
                >
                  Configure →
                </button>
              </div>

              {props.settings && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="zf-setting-row">
                    <div>
                      <div style={{ fontWeight: 600 }}>Phone Push (ntfy.sh)</div>
                      <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                        {props.settings.queueAlertNtfyUrlSet ? 'Topic saved · instant toggle' : 'Not configured yet'}
                      </div>
                    </div>
                    {props.settings.queueAlertNtfyUrlSet ? (
                      <button
                        type="button"
                        className={`zf-switch ${
                          props.settings.queueAlertsEnabled && (props.settings.queueAlertNtfyEnabled ?? true) ? '' : 'off'
                        }`}
                        aria-pressed={Boolean(
                          props.settings.queueAlertsEnabled && (props.settings.queueAlertNtfyEnabled ?? true),
                        )}
                        onClick={() => {
                          const next = !(
                            props.settings?.queueAlertsEnabled && (props.settings?.queueAlertNtfyEnabled ?? true)
                          );
                          void props.onToggleAlertChannels?.({ ntfyEnabled: next });
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="zf-btn"
                        style={{ fontSize: 11.5, padding: '3px 9px' }}
                        onClick={() => props.onNavigateSettings?.('alerts')}
                      >
                        Set Up →
                      </button>
                    )}
                  </div>

                  <div className="zf-setting-row">
                    <div>
                      <div style={{ fontWeight: 600 }}>Discord Channel Alerts</div>
                      <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                        {props.settings.queueAlertDiscordWebhookSet
                          ? props.settings.queueAlertDiscordMention
                            ? `Webhook saved · pings ${props.settings.queueAlertDiscordMention}`
                            : 'Webhook saved · instant toggle'
                          : 'Not configured yet'}
                      </div>
                    </div>
                    {props.settings.queueAlertDiscordWebhookSet ? (
                      <button
                        type="button"
                        className={`zf-switch ${
                          props.settings.queueAlertsEnabled && (props.settings.queueAlertDiscordEnabled ?? true) ? '' : 'off'
                        }`}
                        aria-pressed={Boolean(
                          props.settings.queueAlertsEnabled && (props.settings.queueAlertDiscordEnabled ?? true),
                        )}
                        onClick={() => {
                          const next = !(
                            props.settings?.queueAlertsEnabled && (props.settings?.queueAlertDiscordEnabled ?? true)
                          );
                          void props.onToggleAlertChannels?.({ discordEnabled: next });
                        }}
                      />
                    ) : (
                      <button
                        type="button"
                        className="zf-btn"
                        style={{ fontSize: 11.5, padding: '3px 9px' }}
                        onClick={() => props.onNavigateSettings?.('alerts')}
                      >
                        Set Up →
                      </button>
                    )}
                  </div>

                  <div className="zf-setting-row">
                    <span>Match Found sound chime</span>
                    <button
                      type="button"
                      className={`zf-switch ${(props.settings.queueAlertLocalChime ?? true) ? '' : 'off'}`}
                      aria-pressed={Boolean(props.settings.queueAlertLocalChime ?? true)}
                      onClick={() =>
                        void props.onUpdateAlertSettings?.({
                          queueAlertLocalChime: !(props.settings?.queueAlertLocalChime ?? true),
                        })
                      }
                    />
                  </div>
                </div>
              )}

              {props.settings && props.onToggleAutoStartObs && (
                <div style={{ paddingTop: 10, borderTop: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div className="zf-setting-row">
                    <div>
                      <div style={{ fontWeight: 600 }}>Auto-Start OBS with ZeroFrame</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                        Launches OBS minimized to tray automatically when ZeroFrame starts
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`zf-switch ${props.settings.autoStartObs ? '' : 'off'}`}
                      aria-pressed={Boolean(props.settings.autoStartObs)}
                      onClick={() => void props.onToggleAutoStartObs?.(!props.settings?.autoStartObs)}
                    />
                  </div>
                </div>
              )}

              {props.widgetPrefs && props.onUpdateWidgetPrefs && (
                <div style={{ paddingTop: 10, borderTop: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 13 }}>
                      <Monitor size={14} style={{ color: 'var(--mint)' }} />
                      2nd-Monitor Companion Widget
                    </div>
                    {props.onNavigateSettings && (
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost"
                        style={{ padding: '2px 6px', fontSize: 11.5, color: 'var(--accent)', height: 'auto' }}
                        onClick={() => {
                          props.onNavigateSettings?.('system');
                          setTimeout(() => {
                            document.getElementById('zf-widget-settings')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                          }, 80);
                        }}
                      >
                        Advanced widget settings →
                      </button>
                    )}
                  </div>
                  <div className="zf-setting-row">
                    <span>Show widget on 2nd monitor</span>
                    <button
                      type="button"
                      className={`zf-switch ${props.widgetPrefs.Visible ? '' : 'off'}`}
                      aria-pressed={props.widgetPrefs.Visible}
                      onClick={() => props.onUpdateWidgetPrefs?.({ Visible: !props.widgetPrefs?.Visible })}
                    />
                  </div>
                  <div className="zf-setting-row">
                    <span>Auto-hide when not in a game</span>
                    <button
                      type="button"
                      className={`zf-switch ${props.widgetPrefs.OnlyShowInGame ? '' : 'off'}`}
                      aria-pressed={props.widgetPrefs.OnlyShowInGame}
                      onClick={() =>
                        props.onUpdateWidgetPrefs?.({ OnlyShowInGame: !props.widgetPrefs?.OnlyShowInGame })
                      }
                    />
                  </div>
                  <div className="zf-setting-row">
                    <span>Compact layout (off = Detailed)</span>
                    <button
                      type="button"
                      className={`zf-switch ${props.widgetPrefs.CompactMode ? '' : 'off'}`}
                      aria-pressed={props.widgetPrefs.CompactMode}
                      onClick={() =>
                        props.onUpdateWidgetPrefs?.({ CompactMode: !props.widgetPrefs?.CompactMode })
                      }
                    />
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>FPS &amp; Telemetry</span>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }} role="group" aria-label="Widget telemetry mode">
                      {(
                        [
                          { id: 'zero_impact' as TelemetryImpactMode, label: 'Zero Impact' },
                          { id: 'live_metrics' as TelemetryImpactMode, label: 'Live FPS' },
                          { id: 'monitor_and_store' as TelemetryImpactMode, label: 'Record FPS' },
                        ] as const
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className={`zf-btn ${props.widgetPrefs?.TelemetryMode === m.id ? 'zf-btn-primary' : ''}`}
                          style={{ padding: '3px 8px', fontSize: 11 }}
                          aria-pressed={props.widgetPrefs?.TelemetryMode === m.id}
                          onClick={() => props.onUpdateWidgetPrefs?.({ TelemetryMode: m.id })}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <div style={{ paddingTop: 10, borderTop: '1px solid var(--line)', marginTop: 'auto' }}>
                {props.channel !== 'canary' ? (
                  <div className="zf-shortcut-strip">
                    <div className="zf-shortcut-tile">
                      <kbd>F8</kbd> <span>Save clip</span>
                    </div>
                    <div className="zf-shortcut-tile">
                      <kbd>F9</kbd> <span>Rec on/off</span>
                    </div>
                    <div className="zf-shortcut-tile">
                      <kbd>F10</kbd> <span>Bookmark</span>
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                    Global hotkeys (F8/F9/F10) are intentionally disabled in Canary so they never conflict with Stable.
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                  <button type="button" className="zf-btn" onClick={props.onPickClipsFolder}>
                    <FolderOpen size={12} />
                    Clips Folder
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    disabled={props.exportingDiagnostics}
                    onClick={() => props.onExportDiagnostics?.()}
                  >
                    <Download size={12} />
                    {props.exportingDiagnostics ? 'Packing ZIP…' : 'Support Diagnostics ZIP'}
                  </button>
                  {props.onNavigateSettings && (
                    <>
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost"
                        style={{ color: 'var(--accent)', fontSize: 12 }}
                        onClick={() => props.onNavigateSettings?.('obs')}
                      >
                        OBS &amp; Encoder Settings →
                      </button>
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost"
                        style={{ color: 'var(--accent)', fontSize: 12 }}
                        onClick={() => props.onNavigateSettings?.('system')}
                      >
                        Storage &amp; Audio Settings →
                      </button>
                    </>
                  )}
                </div>
              </div>
            </section>
          </div>
        </>
      )}

      {/* ========================================================================
          SETTINGS TAB 1 & 3: OBS & SETUP  /  PC OPTIMIZER
         ======================================================================== */}
      {workspace === 'settings' && (settingsTab === 'obs' || settingsTab === 'optimizer') && (
        <div style={{ padding: '0 24px 20px' }}>
      {/* Compact System Readiness Strip (deduplicated — OBS 1→2→3→4 Wizard lives directly below!) */}
      {settingsTab === 'obs' && props.preflight && (
        <div
          className="zf-bench-card"
          style={{
            marginBottom: 12,
            padding: '10px 14px',
            borderColor: props.preflight.overallReady
              ? 'rgba(56, 211, 159, 0.25)'
              : 'rgba(255, 146, 97, 0.4)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <CheckCircle2
                size={15}
                style={{ color: props.preflight.overallReady ? 'var(--mint)' : 'var(--accent)' }}
              />
              <strong style={{ fontSize: 13.5 }}>
                {props.preflight.overallReady ? 'System Preflight · Ready to Play' : 'System Readiness'}
              </strong>
              <span
                className="mono"
                style={{
                  fontSize: 10.5,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: 'rgba(56, 211, 159, 0.12)',
                  border: '1px solid rgba(56, 211, 159, 0.35)',
                  color: 'var(--mint)',
                }}
              >
                <ShieldCheck size={10} style={{ display: 'inline', marginRight: 4, verticalAlign: '-1px' }} />
                {props.preflight.vanguardSafe.badge}
              </span>
              <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                FFmpeg: {props.preflight.ffmpeg.bundled ? 'Bundled' : props.preflight.ffmpeg.installed ? 'Ready' : 'Missing'} ·
                OCR: {props.preflight.windowsOcr.hasEnglish ? 'Ready' : 'Fallback'} ·{' '}
                {props.preflight.displayCheck.primaryResolution || 'Display OK'}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="zf-btn"
                style={{ padding: '4px 9px', fontSize: 11.5 }}
                onClick={() => props.onRefreshPreflight?.()}
              >
                <RefreshCw size={11} />
                Re-check
              </button>
              <button
                type="button"
                className="zf-btn"
                style={{ padding: '4px 10px', fontSize: 11.5 }}
                disabled={props.exportingDiagnostics}
                onClick={() => props.onExportDiagnostics?.()}
              >
                <Download size={11} />
                {props.exportingDiagnostics ? 'Packing ZIP…' : 'Export Diagnostics ZIP'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Guided OBS & RTSS Setup Wizard (OBS tab) OR Deterministic Auto PC FPS Optimizer (Optimizer tab) */}
      <GuidedSetupAndOptimizer
        section={settingsTab === 'optimizer' ? 'optimizer' : 'setup'}
        preflight={props.preflight ?? null}
        optimizer={props.optimizer ?? null}
        updateInfo={props.updateInfo ?? null}
        settings={props.settings}
        onInstallObs={async () => {
          await props.onInstallObs?.();
        }}
        onLaunchObs={async () => {
          await props.onLaunchObs?.();
        }}
        onToggleAutoStartObs={async (enabled) => {
          await props.onToggleAutoStartObs?.(enabled);
        }}
        onLaunchRtss={async () => {
          await props.onLaunchRtss?.();
        }}
        onReconnectObs={async () => {
          await props.onReconnectObs();
        }}
        onSaveObsPassword={async (pw) => {
          await props.onSaveObsPassword?.(pw);
        }}
        onInstallObsProfile={async () => {
          await props.onInstallObsProfile();
        }}
        onRefreshAll={async () => {
          await props.onRefreshPreflight?.();
        }}
        onApplyOptimizer={async (opts) => {
          return await props.onApplyOptimizer?.(opts);
        }}
        onRollbackOptimizer={async () => {
          await props.onRollbackOptimizer?.();
        }}
        onCheckUpdates={async () => {
          await props.onCheckUpdates?.();
        }}
        onDownloadUpdate={async () => {
          await props.onDownloadUpdate?.();
        }}
        onOpenExternalUrl={(url) => {
          props.onOpenExternalUrl?.(url);
        }}
      />
        </div>
      )}

      {/* SETTINGS TAB 2 & 4: ALERTS (ntfy & Discord)  /  STORAGE, AUDIO & SUPPORT */}
      {workspace === 'settings' && (settingsTab === 'alerts' || settingsTab === 'system') && (
      <div className="zf-panel-grid">
        {settingsTab === 'system' && (
        <article className="zf-panel-col" style={{ gridColumn: '1 / -1' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <h2 style={{ margin: 0 }}>Capture Automation &amp; Rules</h2>
            <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
              Capture mode, format &amp; Game Hubs live in the Capture tab
            </span>
          </div>

          <div className="zf-setting-row" style={{ alignItems: 'flex-start' }}>
            <div>
              <span>Record live matches only</span>
              <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                Uses on-screen match detection to start and stop recording automatically
              </div>
            </div>
            <button
              type="button"
              className={`zf-switch ${mdEnabled ? '' : 'off'}`}
              aria-pressed={mdEnabled}
              onClick={() => props.onToggleMatchDetector(!mdEnabled)}
            />
          </div>

          <SkipPhaseControls
            settings={props.settings}
            disabled={!mdEnabled}
            onUpdate={props.onUpdateCaptureRules}
          />

          <div className="zf-setting-row">
            <div>
              <span>Max-FPS: pause OCR mid-match</span>
              <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                Suspends HUD screenshots once a live match starts; recording still stops cleanly on game exit or F9
              </div>
            </div>
            <button
              type="button"
              className={`zf-switch ${suspendOcrInMatch ? '' : 'off'}`}
              aria-pressed={suspendOcrInMatch}
              title="Suspends HUD screenshots once a live match starts; recording still stops cleanly on game exit or F9"
              onClick={() => props.onToggleSuspendOcrInMatch(!suspendOcrInMatch)}
            />
          </div>

          <div className="zf-setting-row">
            <div>
              <span>Auto-arm on game launch</span>
              <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                Automatically arms Replay Buffer or Match Recording when a supported game opens
              </div>
            </div>
            <button
              type="button"
              className={`zf-switch ${gwEnabled ? '' : 'off'}`}
              aria-pressed={gwEnabled}
              onClick={() => props.onToggleGameWatcher(!gwEnabled)}
            />
          </div>

          <div style={{ marginTop: 22, paddingTop: 16, borderTop: '1px solid var(--line)', marginBottom: 6 }}>
            <h2 style={{ margin: 0 }}>Notifications &amp; Audio Feedback</h2>
          </div>

          <div className="zf-setting-row">
            <div>
              <span>In-game capture chimes</span>
              <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                Subtle audio ping when match recording starts/stops, F8/F10 saves, or OBS disconnects
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <button
                type="button"
                className="zf-btn"
                style={{ fontSize: 11, padding: '4px 8px' }}
                title="Preview the subtle recording-started audio chime"
                onClick={() => {
                  void fetch('/api/alerts/test-capture-chime', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ style: 'rec_start' }),
                  });
                }}
              >
                Test chime
              </button>
              <button
                type="button"
                className={`zf-switch ${(props.settings?.captureFeedbackChimes ?? true) ? '' : 'off'}`}
                aria-pressed={props.settings?.captureFeedbackChimes ?? true}
                onClick={() =>
                  props.onUpdateAlertSettings?.({
                    captureFeedbackChimes: !(props.settings?.captureFeedbackChimes ?? true),
                  })
                }
              />
            </div>
          </div>

          <div className="zf-setting-row">
            <div>
              <span>Tray status notifications</span>
              <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                Non-focus-stealing Windows tray popups confirming recording &amp; clipping status
              </div>
            </div>
            <button
              type="button"
              className={`zf-switch ${(props.settings?.captureFeedbackToasts ?? true) ? '' : 'off'}`}
              aria-pressed={props.settings?.captureFeedbackToasts ?? true}
              onClick={() =>
                props.onUpdateAlertSettings?.({
                  captureFeedbackToasts: !(props.settings?.captureFeedbackToasts ?? true),
                })
              }
            />
          </div>

          <div className="zf-setting-row">
            <span>Vocal trigger threshold (Laugh / Rage)</span>
            <select
              className="zf-select"
              value={String(props.settings?.hypeThresholdDb ?? 12)}
              onChange={(e) => props.onUpdateThresholdDb(Number(e.target.value))}
            >
              <option value="9">Sensitive (+9 dB)</option>
              <option value="12">Balanced (+12 dB)</option>
              <option value="15">Loud only (+15 dB)</option>
            </select>
          </div>

          {/* 48-Segment LED 4-Track Input Levels */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 18, marginBottom: 8 }}>
            <h2 style={{ margin: 0 }}>Input levels (48 kHz Calibration)</h2>
            <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>48 kHz &nbsp;/&nbsp; dBFS</span>
          </div>

          {audioTracks.slice(0, 4).map((t) => {
            const lit = dbToLitCount(t.peakDb, t.muted);
            const label =
              t.track === 1
                ? 'Full mix'
                : t.track === 2
                  ? 'Game'
                  : t.track === 3
                    ? 'Discord'
                    : 'Mic';
            const dbTxt =
              t.muted
                ? 'MUTE'
                : t.peakDb !== null && Number.isFinite(t.peakDb)
                  ? `${Math.round(t.peakDb)}`
                  : '—';
            return (
              <div key={t.track} className="zf-meter-row">
                <span className="zf-meter-name">{label}</span>
                <div className="zf-meter-led" aria-label={`${label} level ${dbTxt} dBFS`}>
                  {Array.from({ length: LED_COUNT }, (_, idx) => (
                    <i
                      key={idx}
                      className={
                        idx < lit ? (idx >= LED_COUNT - 6 ? 'lit hot' : 'lit') : ''
                      }
                    />
                  ))}
                </div>
                <span className="zf-meter-val">{dbTxt}</span>
              </div>
            );
          })}

          {/* 2nd-Monitor Widget & Telemetry Impact Configuration */}
          {props.widgetPrefs && props.onUpdateWidgetPrefs && (
            <div id="zf-widget-settings" style={{ marginTop: 26, paddingTop: 18, borderTop: '1px solid var(--line)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                <Monitor size={15} style={{ color: 'var(--accent)' }} />
                <h2 style={{ margin: 0 }}>2nd-Monitor Widget &amp; Telemetry</h2>
              </div>

              <div className="zf-setting-row">
                <span>Show widget on 2nd monitor</span>
                <button
                  type="button"
                  className={`zf-switch ${props.widgetPrefs.Visible ? '' : 'off'}`}
                  aria-pressed={props.widgetPrefs.Visible}
                  onClick={() => props.onUpdateWidgetPrefs?.({ Visible: !props.widgetPrefs!.Visible })}
                />
              </div>

              <div className="zf-setting-row" style={{ marginBottom: 12 }}>
                <span>Auto-hide when not in a game</span>
                <button
                  type="button"
                  className={`zf-switch ${props.widgetPrefs.OnlyShowInGame ? '' : 'off'}`}
                  aria-pressed={props.widgetPrefs.OnlyShowInGame}
                  onClick={() =>
                    props.onUpdateWidgetPrefs?.({ OnlyShowInGame: !props.widgetPrefs!.OnlyShowInGame })
                  }
                />
              </div>

              <div className="zf-quality-grid" role="group" aria-label="Telemetry impact mode">
                {(
                  [
                    {
                      id: 'zero_impact' as TelemetryImpactMode,
                      label: 'Zero Impact',
                      est: 'Rec & clips · No logs',
                    },
                    {
                      id: 'live_metrics' as TelemetryImpactMode,
                      label: 'Live Metrics',
                      est: 'Widget · No storage',
                    },
                    {
                      id: 'monitor_and_store' as TelemetryImpactMode,
                      label: 'Monitor & Store',
                      est: 'Post-game FPS logs',
                    },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className="zf-quality-card"
                    aria-pressed={props.widgetPrefs?.TelemetryMode === m.id}
                    onClick={() => props.onUpdateWidgetPrefs?.({ TelemetryMode: m.id })}
                  >
                    {m.label}
                    <small>{m.est}</small>
                  </button>
                ))}
              </div>

              <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginBottom: 10 }}>
                {props.widgetPrefs.TelemetryMode === 'zero_impact'
                  ? 'Ultra-light strip: shows recording status & clips count during game only — pauses RTSS FPS reads and all perf logging.'
                  : props.widgetPrefs.TelemetryMode === 'live_metrics'
                    ? 'Shows recording status, clips count & live FPS on your 2nd monitor without writing perf logs to disk.'
                    : 'Shows live metrics, recording status & clips count, and records FPS drops & focus-steal events for post-game review.'}
              </div>

              <div className="zf-setting-row">
                <span>Compact mode</span>
                <button
                  type="button"
                  className={`zf-switch ${props.widgetPrefs.CompactMode ? '' : 'off'}`}
                  aria-pressed={props.widgetPrefs.CompactMode}
                  onClick={() =>
                    props.onUpdateWidgetPrefs?.({ CompactMode: !props.widgetPrefs!.CompactMode })
                  }
                />
              </div>

              <div className="zf-setting-row">
                <span>Always on top</span>
                <button
                  type="button"
                  className={`zf-switch ${props.widgetPrefs.AlwaysOnTop ? '' : 'off'}`}
                  aria-pressed={props.widgetPrefs.AlwaysOnTop}
                  onClick={() =>
                    props.onUpdateWidgetPrefs?.({ AlwaysOnTop: !props.widgetPrefs!.AlwaysOnTop })
                  }
                />
              </div>

              <div style={{ marginTop: 10 }}>
                <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginBottom: 6 }}>
                  What to show on widget
                </div>
                <div className="zf-filter-row">
                  {(
                    [
                      ['ShowFpsGraph', 'FPS Graph'],
                      ['ShowCaptureStats', 'Capture Stats'],
                      ['ShowAudioMeters', 'Audio Meters'],
                      ['ShowSessionStrip', 'Session & Quota'],
                      ['ShowQuickActions', 'Quick Actions'],
                    ] as Array<[keyof WidgetPrefs, string]>
                  ).map(([key, label]) => {
                    const active = Boolean(props.widgetPrefs?.[key]);
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`zf-filter-chip ${active ? 'active' : ''}`}
                        onClick={() => props.onUpdateWidgetPrefs?.({ [key]: !active })}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

        </article>
        )}

        {/* Dedicated Settings -> Alerts (ntfy & Discord) Panel with Clickable Guides */}
        {settingsTab === 'alerts' && (
        <article className="zf-panel-col" style={{ gridColumn: '1 / -1' }}>
          {/* 100% Read-Only Match Found & Queue Alerts (OW2 + Valorant) */}
          {props.settings && props.onUpdateAlertSettings && (
            <div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Bell size={15} style={{ color: 'var(--accent)' }} />
                  <h2 style={{ margin: 0 }}>Match Found &amp; Queue Alerts (ntfy &amp; Discord)</h2>
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11, padding: '3px 8px' }}
                    onClick={() => props.onOpenExternalUrl?.('https://apps.apple.com/app/ntfy/id1625396347')}
                  >
                    ntfy iOS App ↗
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11, padding: '3px 8px' }}
                    onClick={() => props.onOpenExternalUrl?.('https://play.google.com/store/apps/details?id=io.heckel.ntfy')}
                  >
                    ntfy Android ↗
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11, padding: '3px 8px' }}
                    onClick={() => props.onOpenExternalUrl?.('https://ntfy.sh/')}
                  >
                    ntfy.sh Web ↗
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11, padding: '3px 8px' }}
                    onClick={() => props.onOpenExternalUrl?.('https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks')}
                  >
                    Discord Webhook Guide ↗
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11, padding: '3px 8px' }}
                    onClick={() => props.onOpenExternalUrl?.('https://support.discord.com/hc/en-us/articles/206346498-Where-can-I-find-my-User-Server-Message-ID')}
                  >
                    Find Discord User ID ↗
                  </button>
                  <span
                    className="mono"
                    style={{
                      fontSize: 10,
                      padding: '2px 6px',
                      borderRadius: 999,
                      background: 'rgba(56, 211, 159, 0.1)',
                      border: '1px solid rgba(56, 211, 159, 0.3)',
                      color: 'var(--mint)',
                    }}
                  >
                    Read-Only OCR · 0 Injection
                  </span>
                </div>
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                  gap: 8,
                  marginBottom: 12,
                  fontSize: 11.5,
                  color: 'var(--ink-muted)',
                }}
              >
                <div style={{ padding: '8px 10px', borderRadius: 8, background: 'rgba(255,255,255,0.025)', border: '1px solid var(--border)', lineHeight: 1.5 }}>
                  <strong style={{ color: 'var(--ink)' }}>30-Second Phone Push Guide (ntfy):</strong>
                  <div>1. Install free <strong>ntfy</strong> app (iOS / Android above).</div>
                  <div>2. Click <strong>1-Click Generate Topic</strong> below &amp; copy it.</div>
                  <div>3. In the phone app, tap <strong>+</strong> → paste topic → Subscribe → click <strong>Test ntfy Alert</strong>.</div>
                </div>
                <div style={{ padding: '8px 10px', borderRadius: 8, background: 'rgba(255,255,255,0.025)', border: '1px solid var(--border)', lineHeight: 1.5 }}>
                  <strong style={{ color: 'var(--ink)' }}>45-Second Discord Alert Guide:</strong>
                  <div>1. Right-click your Discord channel → <strong>Edit Channel → Integrations → Webhooks → New Webhook → Copy URL</strong>.</div>
                  <div>2. Paste URL below. For <strong>@you</strong> pings, turn on Discord Developer Mode, right-click your name → <strong>Copy User ID</strong>, paste below &amp; test!</div>
                </div>
              </div>

              <div className="zf-setting-row">
                <span>Enable Match Found &amp; Queue Alerts</span>
                <button
                  type="button"
                  className={`zf-switch ${props.settings.queueAlertsEnabled ? '' : 'off'}`}
                  aria-pressed={Boolean(props.settings.queueAlertsEnabled)}
                  onClick={() =>
                    void props.onUpdateAlertSettings?.({
                      queueAlertsEnabled: !props.settings?.queueAlertsEnabled,
                    })
                  }
                />
              </div>

              <div className="zf-setting-row">
                <span>Local Windows chime (plays even if game muted)</span>
                <button
                  type="button"
                  className={`zf-switch ${(props.settings.queueAlertLocalChime ?? true) ? '' : 'off'}`}
                  aria-pressed={Boolean(props.settings.queueAlertLocalChime ?? true)}
                  onClick={() =>
                    void props.onUpdateAlertSettings?.({
                      queueAlertLocalChime: !(props.settings?.queueAlertLocalChime ?? true),
                    })
                  }
                />
              </div>

              <div className="zf-setting-row">
                <span>Auto-focus game window when alt-tabbed (opt-in)</span>
                <button
                  type="button"
                  className={`zf-switch ${props.settings.queueAlertAutoFocus ? '' : 'off'}`}
                  aria-pressed={Boolean(props.settings.queueAlertAutoFocus)}
                  title="Brings Overwatch 2 or Valorant to foreground on Match Found via standard Win32 SetForegroundWindow (zero key/mouse injection)"
                  onClick={() =>
                    void props.onUpdateAlertSettings?.({
                      queueAlertAutoFocus: !props.settings?.queueAlertAutoFocus,
                    })
                  }
                />
              </div>

              <div className="zf-setting-row">
                <span>OW2 inactivity warning (live kickout countdown)</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <select
                    className="zf-select"
                    aria-label="Default inactivity countdown fallback seconds"
                    value={String(props.settings.queueAlertInactivityDefaultSec ?? 45)}
                    onChange={(e) =>
                      void props.onUpdateAlertSettings?.({
                        queueAlertInactivityDefaultSec: Number(e.target.value),
                      })
                    }
                  >
                    <option value="10">10s fallback</option>
                    <option value="30">30s fallback</option>
                    <option value="45">45s fallback</option>
                  </select>
                  <button
                    type="button"
                    className={`zf-switch ${(props.settings.queueAlertInactivityEnabled ?? true) ? '' : 'off'}`}
                    aria-pressed={Boolean(props.settings.queueAlertInactivityEnabled ?? true)}
                    title="Fires urgent ntfy push + live Discord <t:epoch:R> kickout countdown if OW2 OCR spots inactivity banner"
                    onClick={() =>
                      void props.onUpdateAlertSettings?.({
                        queueAlertInactivityEnabled: !(props.settings?.queueAlertInactivityEnabled ?? true),
                      })
                    }
                  />
                </div>
              </div>

              <div className="zf-setting-row">
                <span>Post Match Summary to Discord on match end</span>
                <button
                  type="button"
                  className={`zf-switch ${props.settings.queueAlertDiscordMatchSummary ? '' : 'off'}`}
                  aria-pressed={Boolean(props.settings.queueAlertDiscordMatchSummary)}
                  onClick={() =>
                    void props.onUpdateAlertSettings?.({
                      queueAlertDiscordMatchSummary: !props.settings?.queueAlertDiscordMatchSummary,
                    })
                  }
                />
              </div>

              {/* ntfy.sh Phone Push */}
              <div style={{ marginTop: 10, padding: '9px 10px', borderRadius: 8, background: 'rgba(255,255,255,0.025)', border: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, fontSize: 12 }}>
                  <span style={{ fontWeight: 600 }}>ntfy.sh Phone Push</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="mono" style={{ fontSize: 10.5, color: props.settings.queueAlertNtfyUrlSet ? 'var(--mint)' : 'var(--ink-muted)' }}>
                      {props.settings.queueAlertNtfyUrlSet ? '● Configured' : 'Not set'}
                    </span>
                    <button
                      type="button"
                      className={`zf-switch ${(props.settings.queueAlertNtfyEnabled ?? true) ? '' : 'off'}`}
                      aria-label="Enable ntfy phone push channel"
                      onClick={() =>
                        void props.onToggleAlertChannels?.({
                          ntfyEnabled: !(props.settings?.queueAlertNtfyEnabled ?? true),
                        })
                      }
                    />
                  </div>
                </div>
                {generatedNtfy && (
                  <div
                    style={{
                      marginBottom: 8,
                      padding: '8px 9px',
                      borderRadius: 6,
                      background: 'rgba(56, 211, 159, 0.08)',
                      border: '1px solid rgba(56, 211, 159, 0.35)',
                      fontSize: 11.5,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span>
                        Your private topic:{' '}
                        <code className="mono" style={{ color: 'var(--mint)', fontWeight: 700 }}>
                          {generatedNtfy.topic}
                        </code>
                      </span>
                      <button
                        type="button"
                        className="zf-btn"
                        style={{ fontSize: 11, padding: '2px 8px' }}
                        onClick={() => {
                          void navigator.clipboard?.writeText(generatedNtfy.topic);
                        }}
                      >
                        Copy Topic
                      </button>
                    </div>
                    <div style={{ color: 'var(--ink-muted)', marginTop: 4, lineHeight: 1.45 }}>
                      1. Install free <strong>ntfy</strong> app on iOS/Android · 2. Tap <strong>+</strong> &amp; paste{' '}
                      <code className="mono">{generatedNtfy.topic}</code> · 3. Click <strong>Test ntfy Alert</strong> below!
                    </div>
                  </div>
                )}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <input
                    type="password"
                    className="zf-input"
                    style={{ flex: '1 1 160px', fontSize: 12, padding: '5px 8px' }}
                    placeholder={props.settings.queueAlertNtfyUrlSet ? 'Saved (paste new topic/URL to replace)' : 'https://ntfy.sh/your-secret-topic'}
                    value={ntfyUrlDraft}
                    onChange={(e) => setNtfyUrlDraft(e.target.value)}
                  />
                  <input
                    type="password"
                    className="zf-input"
                    style={{ flex: '1 1 120px', fontSize: 12, padding: '5px 8px' }}
                    placeholder={props.settings.queueAlertNtfyTokenSet ? 'Token saved' : 'Bearer token (optional)'}
                    value={ntfyTokenDraft}
                    onChange={(e) => setNtfyTokenDraft(e.target.value)}
                  />
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                  {props.onGenerateNtfyTopic && (
                    <button
                      type="button"
                      className="zf-cta"
                      style={{ fontSize: 11.5, padding: '4px 10px' }}
                      onClick={async () => {
                        const created = await props.onGenerateNtfyTopic?.();
                        if (created) setGeneratedNtfy(created);
                      }}
                    >
                      1-Click Generate Topic
                    </button>
                  )}
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5, padding: '4px 9px' }}
                    disabled={!ntfyUrlDraft.trim() && !ntfyTokenDraft.trim()}
                    onClick={async () => {
                      const patch: Partial<ZeroFrameSettings> = {};
                      if (ntfyUrlDraft.trim()) patch.queueAlertNtfyUrl = ntfyUrlDraft.trim();
                      if (ntfyTokenDraft.trim()) patch.queueAlertNtfyToken = ntfyTokenDraft.trim();
                      await props.onUpdateAlertSettings?.(patch);
                      setNtfyUrlDraft('');
                      setNtfyTokenDraft('');
                    }}
                  >
                    Save ntfy
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5, padding: '4px 9px' }}
                    disabled={testingChannel !== null}
                    onClick={async () => {
                      setTestingChannel('ntfy');
                      try {
                        await props.onTestQueueAlert?.({
                          channel: 'ntfy',
                          ...(ntfyUrlDraft.trim() ? { ntfyUrl: ntfyUrlDraft.trim() } : {}),
                          ...(ntfyTokenDraft.trim() ? { ntfyToken: ntfyTokenDraft.trim() } : {}),
                        });
                      } finally {
                        setTestingChannel(null);
                      }
                    }}
                  >
                    {testingChannel === 'ntfy' ? 'Sending…' : 'Test ntfy Alert'}
                  </button>
                  {props.settings.queueAlertNtfyUrlSet && (
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      style={{ fontSize: 11, padding: '4px 8px' }}
                      onClick={() =>
                        void props.onUpdateAlertSettings?.({
                          queueAlertNtfyUrl: '',
                          queueAlertNtfyToken: '',
                        })
                      }
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>

              {/* Discord Webhook */}
              <div style={{ marginTop: 8, padding: '9px 10px', borderRadius: 8, background: 'rgba(255,255,255,0.025)', border: '1px solid var(--border)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, fontSize: 12 }}>
                  <span style={{ fontWeight: 600 }}>Discord Webhook (Match Found + Live Countdown)</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="mono" style={{ fontSize: 10.5, color: props.settings.queueAlertDiscordWebhookSet ? 'var(--mint)' : 'var(--ink-muted)' }}>
                      {props.settings.queueAlertDiscordWebhookSet ? '● Configured' : 'Not set'}
                    </span>
                    <button
                      type="button"
                      className={`zf-switch ${(props.settings.queueAlertDiscordEnabled ?? true) ? '' : 'off'}`}
                      aria-label="Enable Discord webhook alert channel"
                      onClick={() =>
                        void props.onToggleAlertChannels?.({
                          discordEnabled: !(props.settings?.queueAlertDiscordEnabled ?? true),
                        })
                      }
                    />
                  </div>
                </div>
                <input
                  type="password"
                  className="zf-input"
                  style={{ width: '100%', fontSize: 12, padding: '5px 8px', boxSizing: 'border-box' }}
                  placeholder={props.settings.queueAlertDiscordWebhookSet ? 'Webhook saved (paste new URL to replace)' : 'https://discord.com/api/webhooks/...'}
                  value={discordWebhookDraft}
                  onChange={(e) => setDiscordWebhookDraft(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    type="text"
                    className="zf-input"
                    style={{ flex: '1 1 180px', fontSize: 12, padding: '5px 8px' }}
                    placeholder={
                      props.settings.queueAlertDiscordMention
                        ? `Ping: ${props.settings.queueAlertDiscordMention} (paste <@ID> to replace)`
                        : 'Discord Ping ID (type \\@yourname in Discord -> paste <@ID>)'
                    }
                    value={discordMentionDraft}
                    onChange={(e) => setDiscordMentionDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5, padding: '4px 9px' }}
                    disabled={!discordMentionDraft.trim()}
                    onClick={async () => {
                      await props.onUpdateAlertSettings?.({
                        queueAlertDiscordMention: discordMentionDraft.trim(),
                      });
                      setDiscordMentionDraft('');
                    }}
                  >
                    Save Ping
                  </button>
                </div>
                <details style={{ marginTop: 6, fontSize: 11, color: 'var(--ink-muted)' }}>
                  <summary style={{ cursor: 'pointer', color: 'var(--ink-muted)' }}>
                    How to get your Discord Webhook URL &amp; Ping ID (30 seconds)
                  </summary>
                  <div style={{ marginTop: 5, lineHeight: 1.5, paddingLeft: 8 }}>
                    <div>1. In any Discord server channel: click <strong>⚙ Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL</strong> and paste above.</div>
                    <div>2. To get pinged: type <code className="mono">\@yourname</code> in Discord, pick yourself &amp; send — Discord prints <code className="mono">&lt;@123456789...&gt;</code>. Paste it into the Ping box above!</div>
                  </div>
                </details>
                <div style={{ display: 'flex', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5, padding: '4px 9px' }}
                    disabled={!discordWebhookDraft.trim()}
                    onClick={async () => {
                      await props.onUpdateAlertSettings?.({
                        queueAlertDiscordWebhookUrl: discordWebhookDraft.trim(),
                      });
                      setDiscordWebhookDraft('');
                    }}
                  >
                    Save Webhook
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5, padding: '4px 9px' }}
                    disabled={testingChannel !== null}
                    onClick={async () => {
                      setTestingChannel('discord');
                      try {
                        await props.onTestQueueAlert?.({
                          channel: 'discord',
                          ...(discordWebhookDraft.trim() ? { discordWebhookUrl: discordWebhookDraft.trim() } : {}),
                        });
                      } finally {
                        setTestingChannel(null);
                      }
                    }}
                  >
                    {testingChannel === 'discord' ? 'Posting…' : 'Test Webhook'}
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5, padding: '4px 9px' }}
                    disabled={testingChannel !== null}
                    onClick={async () => {
                      setTestingChannel('local');
                      try {
                        await props.onTestQueueAlert?.({ channel: 'local' });
                      } finally {
                        setTestingChannel(null);
                      }
                    }}
                  >
                    Test Chime
                  </button>
                  {props.settings.queueAlertDiscordWebhookSet && (
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      style={{ fontSize: 11, padding: '4px 8px' }}
                      onClick={() =>
                        void props.onUpdateAlertSettings?.({
                          queueAlertDiscordWebhookUrl: '',
                        })
                      }
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
              <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 6 }}>
                Tokens and webhook URLs stay local in SQLite and are automatically stripped from logs &amp; Diagnostics ZIPs.
              </div>
            </div>
          )}
        </article>
        )}

        {/* Storage, Audio, FPS Guard, Perf Logs & Diagnostics */}
        {settingsTab === 'system' && (
        <article className="zf-panel-col alt" style={{ gridColumn: '1 / -1' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Activity size={17} style={{ color: 'var(--mint)' }} />
              <h2 style={{ margin: 0 }}>FPS Guard</h2>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="zf-btn"
                disabled={props.samplingFps}
                onClick={props.onSampleFps}
              >
                <RefreshCw size={12} />
                {props.samplingFps ? 'Sampling…' : 'Sample Now'}
              </button>
              <button
                type="button"
                className="zf-btn"
                disabled={props.optimizingFps}
                onClick={props.onOptimizeFps}
              >
                <ShieldCheck size={12} />
                {props.optimizingFps ? 'Optimizing…' : 'Optimize'}
              </button>
            </div>
          </div>

          <div className="zf-grade-row">
            <span className={`zf-grade ${grade === 'A+' || grade === 'N/A' ? '' : 'warn'}`}>{grade}</span>
            <div>
              <b>{obsSm.toFixed(1)}% OBS GPU 3D</b>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>
                {guard?.gradeLabel || 'On-demand telemetry · zero polling while gaming'}
              </div>
            </div>
          </div>

          {sparklinePath ? (
            <svg viewBox="0 0 480 126" style={{ width: '100%', height: 112, display: 'block', margin: '8px 0' }}>
              <path d="M0 10H440" stroke="#424448" />
              <text x="450" y="14" fill="#a6a8af" fontSize="11">4%</text>
              <path d="M0 60H440" stroke="#424448" />
              <text x="450" y="64" fill="#a6a8af" fontSize="11">2%</text>
              <path d="M0 110H440" stroke="#424448" />
              <text x="450" y="114" fill="#a6a8af" fontSize="11">0%</text>
              <path d={sparklinePath} stroke="#89cfaa" strokeWidth="2" fill="none" />
            </svg>
          ) : (
            <div
              style={{
                padding: '14px 12px',
                border: '1px dashed var(--line)',
                borderRadius: 6,
                fontSize: 12,
                color: 'var(--ink-muted)',
                margin: '10px 0',
              }}
            >
              No GPU samples captured this session yet. Click <b>Sample Now</b> to measure live OBS GPU 3D & NVENC cost.
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
            <span className="zf-tag">
              OBS 3D <b className="mono">{obsSm.toFixed(1)}%</b>
            </span>
            <span className="zf-tag">
              NVENC <b className="mono">{(guard?.latest?.obsEncPct ?? 0).toFixed(1)}%</b>
            </span>
            <span className="zf-tag">
              Render skip <b className="mono">{(guard?.latest?.obsRenderLagPct ?? 0).toFixed(3)}%</b>
            </span>
          </div>

          {/* Read-Only Competitive Config Audit (OW2 + Valorant) */}
          {props.configAudit && props.configAudit.findings.length > 0 && (
            <div className="zf-bench-card" style={{ marginTop: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <h2 style={{ margin: 0, fontSize: 15 }}>Game Config Audit (Read-Only)</h2>
                <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                  OW2 · Valorant WGC
                </span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {props.configAudit.findings.map((f) => (
                  <div
                    key={f.id}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 6,
                      border: `1px solid ${f.severity === 'high' ? 'var(--accent)' : f.severity === 'ok' ? 'var(--line)' : 'var(--line)'}`,
                      background: 'var(--bg-elevated)',
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                      <span
                        style={{
                          color:
                            f.severity === 'ok'
                              ? 'var(--mint)'
                              : f.severity === 'high'
                                ? 'var(--accent)'
                                : 'var(--pin-laugh)',
                        }}
                      >
                        {f.severity === 'ok' ? '●' : '▲'}
                      </span>
                      <span>{f.title}</span>
                    </div>
                    <div style={{ color: 'var(--ink-muted)', marginTop: 3, lineHeight: 1.4 }}>
                      {f.recommendation}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Real Match FPS History Table (Recording ON vs OFF) */}
          <div className="zf-bench-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 style={{ margin: 0, fontSize: 15 }}>Match FPS History (Rec ON vs OFF)</h2>
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                {props.fpsSessions.length > 0 ? `${props.fpsSessions.length} matches` : 'RTSS / OBS'}
              </span>
            </div>

            {props.fpsSessions.length === 0 ? (
              <p style={{ marginTop: 10, fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                No recorded FPS sessions yet. Play a match with the 2nd-monitor widget open and ZeroFrame will log real Recording ON vs OFF averages here.
              </p>
            ) : (
              <table className="zf-bench-table">
                <thead>
                  <tr>
                    <th>Match</th>
                    <th>Rec OFF</th>
                    <th className="mint-col">Rec ON</th>
                    <th>1% Low</th>
                    <th className="mint-col">Delta</th>
                  </tr>
                </thead>
                <tbody>
                  {props.fpsSessions.slice(0, 6).map((s) => (
                    <tr key={s.id}>
                      <td>
                        {s.game === 'overwatch2' ? 'OW2' : s.game} ·{' '}
                        <span style={{ color: 'var(--ink-muted)' }}>{s.source}</span>
                      </td>
                      <td className="mono">
                        {s.recOffAvgFps !== null ? `${s.recOffAvgFps.toFixed(0)} fps` : '—'}
                      </td>
                      <td className="mono mint-col">{s.recOnAvgFps.toFixed(0)} fps</td>
                      <td className="mono">{s.low1PctFps.toFixed(0)} fps</td>
                      <td className="mono mint-col">
                        {s.deltaPct !== null
                          ? `${s.deltaPct >= 0 ? '+' : ''}${s.deltaPct.toFixed(1)}%`
                          : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {/* Zero-FPS-Tax Native C# Background Match Performance Logger & Drop Autopsy */}
          <div className="zf-bench-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <h2 style={{ margin: 0, fontSize: 15 }}>Background FPS Logger (0% FPS Tax)</h2>
              <button
                type="button"
                className="zf-btn"
                style={{ padding: '3px 8px', fontSize: 11 }}
                onClick={() => props.perfLogs?.LogDir && props.onOpenPerfLogs(props.perfLogs.LogDir)}
              >
                <FolderOpen size={11} />
                Open Logs
              </button>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8, fontSize: 11.5, color: 'var(--ink-muted)' }}>
              <span className={`zf-auto-tag ${props.perfLogs?.Active ? '' : 'paused'}`}>
                ● {props.perfLogs?.Active ? `Logging ${props.perfLogs.ActiveGame || 'Game'} · 1 Hz Native` : 'Armed · Sleeps when idle'}
              </span>
              <span className="mono">
                {props.perfLogs?.SamplesLogged ?? 0} samples · {props.perfLogs?.DropCount ?? 0} drops ·{' '}
                {props.perfLogs?.FocusStealCount ?? 0} focus steals
              </span>
              {props.perfLogs?.SysCpuPct ? (
                <span className="mono">
                  CPU {props.perfLogs.SysCpuPct.toFixed(0)}% · RAM {props.perfLogs.RamUsedPct.toFixed(0)}%
                </span>
              ) : null}
            </div>

            {props.perfLogs && props.perfLogs.RecentDrops.length > 0 ? (
              <table className="zf-bench-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>FPS Drop</th>
                    <th>Rec</th>
                    <th>Top Culprit</th>
                  </tr>
                </thead>
                <tbody>
                  {props.perfLogs.RecentDrops.slice(0, 5).map((d, idx) => {
                    const top = d.TopCulprits?.[0];
                    const ts = new Date(d.Timestamp);
                    const clock = Number.isFinite(ts.getTime())
                      ? ts.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
                      : '';
                    return (
                      <tr key={`${d.Timestamp}_${idx}`}>
                        <td className="mono">{clock}</td>
                        <td className="mono" style={{ color: 'var(--accent)' }}>
                          {d.BaselineFps.toFixed(0)}→{d.DropFps.toFixed(0)} ({d.FrameTimeMs.toFixed(0)}ms)
                        </td>
                        <td>{d.RecordingActive ? 'ON' : 'OFF'}</td>
                        <td style={{ color: 'var(--ink)' }}>
                          {top ? `${top.Name} (${top.CpuPct.toFixed(0)}% CPU)` : 'System / GPU'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <p style={{ marginTop: 8, fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                Native C# Win32 + RTSS logger automatically records 1 Hz frametimes and flags any ≥22% FPS drop with the exact culprit process — zero subprocesses, zero GPU hooks.
              </p>
            )}
          </div>

          {/* Collapsible Setup & Diagnostics Disclosure */}
          <details className="zf-disclosure">
            <summary>
              <Wrench size={12} style={{ display: 'inline', marginRight: 6, verticalAlign: '-2px' }} />
              Setup &amp; Diagnostics ({props.setup?.obsConnected ? 'OBS Connected' : 'OBS Offline'})
            </summary>
            <div className="zf-disclosure-body">
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span style={{ color: 'var(--ink-muted)' }}>OBS WebSocket</span>
                <span style={{ color: props.setup?.obsConnected ? 'var(--mint)' : 'var(--accent)' }}>
                  {props.setup?.obsConnected ? 'Connected' : props.setup?.obsLastError || 'Disconnected'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span style={{ color: 'var(--ink-muted)' }}>FFmpeg / FFprobe</span>
                <span style={{ color: props.setup?.ffmpegPath ? 'var(--mint)' : 'var(--accent)' }}>
                  {props.setup?.ffmpegPath ? 'Installed' : 'Missing'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span style={{ color: 'var(--ink-muted)' }}>Valorant WGC Scene (Vanguard-Safe)</span>
                <span style={{ color: props.setup?.valorantSceneInstalled ? 'var(--mint)' : 'var(--accent)' }}>
                  {props.setup?.valorantSceneInstalled ? 'Installed' : 'Click Install OBS Profile'}
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                <span style={{ color: 'var(--ink-muted)' }}>Clips folder</span>
                <span className="mono" style={{ fontSize: 11, maxWidth: 230, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {props.setup?.clipsDir || props.settings?.clipsDir || '—'}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                <button
                  type="button"
                  className="zf-btn"
                  disabled={busyAction}
                  onClick={async () => {
                    setBusyAction(true);
                    try {
                      await props.onReconnectObs();
                    } finally {
                      setBusyAction(false);
                    }
                  }}
                >
                  Reconnect OBS
                </button>
                <button type="button" className="zf-btn" onClick={props.onInstallObsProfile}>
                  Install ZeroFrame OBS Profile
                </button>
                <button type="button" className="zf-btn" onClick={props.onPickClipsFolder}>
                  <FolderOpen size={12} />
                  Change Folder
                </button>
              </div>
            </div>
          </details>

          {/* v7.0 Smart Storage Protection, Audio Scan Opt-in & Online SQLite Backup */}
          <div
            style={{
              marginTop: 14,
              padding: 12,
              borderRadius: 10,
              border: '1px solid var(--border)',
              background: 'var(--surface-2)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <b style={{ fontSize: 13 }}>Library Safety, Storage & Backup</b>
              <span className="mono" style={{ fontSize: 11, color: 'var(--mint)' }}>
                ★ Favorites Protected
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45 }}>
              {props.status?.storage ? (
                <>
                  Used: <b className="mono">{props.status.storage.usedGb.toFixed(2)} GB</b> /{' '}
                  {props.status.storage.maxStorageGb} GB &nbsp;·&nbsp; Protected (★/Pins/Replays):{' '}
                  <b className="mono">
                    {((props.status.storage.protectedBytes ?? 0) / (1024 * 1024 * 1024)).toFixed(2)} GB
                  </b>{' '}
                  &nbsp;·&nbsp; Reclaimable:{' '}
                  <b className="mono">
                    {((props.status.storage.reclaimableBytes ?? 0) / (1024 * 1024 * 1024)).toFixed(2)} GB
                  </b>
                </>
              ) : (
                'Loading storage breakdown…'
              )}
            </div>
            <div className="zf-setting-row">
              <span style={{ fontSize: 12 }}>
                Auto-delete old unstarred VODs over cap{' '}
                <small style={{ color: 'var(--ink-dim)' }}>(OFF = preview-only)</small>
              </span>
              <button
                type="button"
                className={`zf-switch ${autoQuotaOn ? '' : 'off'}`}
                aria-pressed={autoQuotaOn}
                onClick={async () => {
                  const next = !autoQuotaOn;
                  setAutoQuotaOn(next);
                  await api.updateSettings({ autoQuotaDeleteEnabled: next }).catch(() => {});
                }}
              />
            </div>
            <div className="zf-setting-row">
              <span style={{ fontSize: 12 }}>
                Auto experimental audio scan after matches{' '}
                <small style={{ color: 'var(--ink-dim)' }}>(OFF recommended)</small>
              </span>
              <button
                type="button"
                className={`zf-switch ${autoAudioOn ? '' : 'off'}`}
                aria-pressed={autoAudioOn}
                onClick={async () => {
                  const next = !autoAudioOn;
                  setAutoAudioOn(next);
                  await api.updateSettings({ autoAudioHighlightsEnabled: next }).catch(() => {});
                }}
              />
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="zf-btn"
                disabled={backupBusy}
                onClick={async () => {
                  setBackupBusy(true);
                  setBackupMsg(null);
                  try {
                    const res = await api.createStorageBackup();
                    setBackupMsg(`Saved online snapshot: ${res.backup.path}`);
                  } catch (err) {
                    setBackupMsg(err instanceof Error ? err.message : 'Backup failed');
                  } finally {
                    setBackupBusy(false);
                  }
                }}
              >
                <Download size={12} />
                {backupBusy ? 'Creating Snapshot…' : 'Backup Library Now (SQLite)'}
              </button>
              {backupMsg && (
                <span style={{ fontSize: 11, color: 'var(--mint)', wordBreak: 'break-all' }}>
                  {backupMsg}
                </span>
              )}
            </div>
          </div>

        </article>
        )}
      </div>
      )}

      {/* Hotkeys Footer (Astra Exact) */}
      <footer className="zf-footer">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <kbd>F8</kbd> <span className="zf-footer-meta">Save replay</span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <kbd>F9</kbd> <span className="zf-footer-meta">Toggle record</span>
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <kbd>F10</kbd> <span className="zf-footer-meta">Drop bookmark</span>
        </span>
        <span className="zf-footer-hint">
          {props.setup?.obsConnected ? 'OBS connected' : 'OBS offline'} &nbsp;·&nbsp;{' '}
          {props.status?.storage ? `${props.status.storage.usedGb.toFixed(1)} GB used` : ''}
        </span>
      </footer>
    </div>
  );
}
