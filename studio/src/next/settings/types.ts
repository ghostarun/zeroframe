import type { ReactNode } from 'react';
import type { ConfirmRequest } from '../../components/ConfirmDialog';
import type { SettingsSectionInput } from '../../state/shared';
import type { CaptureMode, FpsGuardReport, FpsOptimizerReport, FpsSessionRecord, GameConfigAuditResponse, GameId, MatchDetectorStatus, PerfLogSummary, PreflightReport, ReleaseUpdateInfo, SetupCheckResponse, SystemStatusResponse, WidgetPrefs, ZeroFrameSettings } from '../../types';

/** The state and the handlers of `workspaceProps` in studioState.tsx: what Settings and the FPS page read and change. */
export interface WorkspaceProps {
  status: SystemStatusResponse | null;
  settings: ZeroFrameSettings | null;
  setup: SetupCheckResponse | null;
  configAudit?: GameConfigAuditResponse | null;
  /** The engine does not answer: nothing on this page is known right now. */
  engineLost?: boolean;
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
  /** `quality` is left out when only the size or the frame rate changes, so the set quality is not overwritten. */
  onVideoChange: (width: number, height: number, fps: number, quality?: 'compact' | 'balanced' | 'high' | 'ultra_light_0fps') => void;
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
  onNavigateSettings?: (section: SettingsSectionInput) => void;
  /** Persist capture-rule settings (skip phases etc.). */
  onUpdateCaptureRules?: (patch: Partial<ZeroFrameSettings>, message: string) => Promise<void> | void;
  onToast?: (message: string, tone?: 'accent' | 'mint') => void;
  onToggleAlertChannels?: (patch: {
    enabled?: boolean;
    ntfyEnabled?: boolean;
    discordEnabled?: boolean;
  }) => Promise<void> | void;
}

export type Patch = Partial<ZeroFrameSettings>;

/** What a group of Settings gets on top. Plain values, so a test can render every group without the app. */
export interface GroupProps extends WorkspaceProps {
  askConfirm: (request: ConfirmRequest) => Promise<boolean>;
  onSettings: (settings: ZeroFrameSettings) => void;
  onAnyApp?: () => void;
  /** Opens the table of all recordings. */
  onFiles?: () => void;
  /** Opens the archived matches. */
  onArchive?: () => void;
  onLook?: () => void;
  onShortcuts?: () => void;
  onReveal?: (path: string) => void;
  onScanFolder?: () => void;
  scanningFolder?: boolean;
  /** Matches went or came back: load the lists again. */
  onLibraryChanged?: () => void;
  alertsMuted?: boolean;
  onAlertsMuted?: (muted: boolean) => void;
  version?: string | null;
  /** The rows of the FPS page for the start with Windows. */
  windowsRows?: ReactNode;
}
