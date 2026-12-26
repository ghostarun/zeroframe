import { execFile, spawn } from 'node:child_process';
import { obsConfigDir } from '../services/obsConfigDir.js';
import { launchDetachedWindowsApp } from '../services/detachedLaunch.js';
import { DEFAULT_HOTKEYS, HOTKEY_SETTINGS, normalizeHotkey } from '../services/hotkeys.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Router, type Request, type Response } from 'express';

const execFileAsync = promisify(execFile);
import { ARCHIVE_DIR_NAME, getOutputRoot, isCanaryChannel, isFolderWritable, isLibraryReadOnly } from '../paths.js';
import { plainObsError } from '../capture/resilientBackend.js';
import type { ControllerContext } from '../context.js';
import { loadBenchmarkVerdicts } from '../services/benchmarks.js';
import { readPythonRuntime, resolveFfmpegTool } from '../services/binaryResolver.js';
import {
  exportRedactedDiagnosticsZip,
  findObsExecutablePath,
  findRtssExecutablePath,
  runPreflightChecks,
} from '../services/diagnostics.js';
import {
  applyObsFileChanges,
  hasObsFilesBackup,
  planObsFpsChanges,
  undoObsFileChanges,
} from '../services/fpsGuard.js';
import {
  applyFpsOptimizations,
  rollbackFpsOptimizations,
  runFpsOptimizerAudit,
} from '../services/fpsOptimizer.js';
import { withWebSocketServerOn } from '../services/obsLauncher.js';
import {
  checkForZeroFrameUpdates,
  downloadVerifiedInstallerUpdate,
  getUpdateDownloadProgress,
} from '../services/updater.js';
import {
  OBS_PASSWORD_MASK,
  sanitizeSettingsForApi,
  validateDiscordWebhookUrl,
  validateNtfyUrl,
  validateObsWsUrl,
  validateSrtHost,
  validateStreamKitUrl,
} from '../services/security.js';
import { MAX_STREAMKIT_TIMEOUT_MS } from '../services/streamKitBridge.js';
import type { DiagnosticWatchService } from '../services/diagnosticWatch.js';
import type { ClipRecord, ZeroFrameSettings } from '../types.js';
import { GAME_PROFILE_POLICIES } from '../capture/backend.js';
import { getAppVersion } from '../version.js';
import { applyCaptureMode, VALID_CAPTURE_MODES } from './capture.js';

/** Set once the user touched the "start OBS with ZeroFrame" switch, so the setup never overrules that choice. */
const AUTO_START_OBS_CHOSEN_KEY = 'auto_start_obs_chosen';

export interface SystemRouterOptions {
  /** Shared Diagnostic Watch service used by /api/widget-status for pure in-memory status reads. */
  diagnosticWatch?: Pick<DiagnosticWatchService, 'getStatus'> & Partial<Pick<DiagnosticWatchService, 'armForFpsTest'>>;
}

export function createSystemRouter(ctx: ControllerContext, opts: SystemRouterOptions = {}): Router {
  const router = Router();

  router.get('/health', (_req, res) => {
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    res.json({
      ok: true,
      service: 'zeroframe-controller',
      version: getAppVersion(),
      channel: isCanaryChannel() ? 'canary' : 'stable',
      libraryReadOnly: isLibraryReadOnly(),
      uptimeSec: Number(process.uptime().toFixed(2)),
      memoryRssMb: rssMb,
      hotkeys: Object.fromEntries(HOTKEY_SETTINGS.map((name) => [name, ctx.db.getSettings()[name] ?? DEFAULT_HOTKEYS[name]])),
      timestamp: new Date().toISOString(),
    });
  });

  // Loopback-only graceful shutdown hook used by ZeroFrameDesktop QuitApp / Installer upgrade (P2)
  router.post('/system/shutdown', async (req, res) => {
    const remote = req.socket.remoteAddress || '';
    if (remote && remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      res.status(403).json({ error: 'Shutdown endpoint is loopback-only.' });
      return;
    }
    // Quitting must not leave a recording running that nobody watches, unless the player chose that.
    const leaveRecording = (req.body as { leaveRecording?: unknown } | undefined)?.leaveRecording === true;
    // v9.0.2: the FPS test closes OBS afterwards. Whatever the player runs in OBS without ZeroFrame must survive that.
    const forFpsTest = (req.body as { forFpsTest?: unknown } | undefined)?.forFpsTest === true;
    const obsInUse = async (): Promise<string | null> => {
      const st = await ctx.backend.getStatus({ maxWaitMs: 2000 }).catch(() => null);
      if (!st?.connected) return null;
      if (st.streamingActive) return 'OBS is streaming.';
      return st.recordingActive || st.replayBufferActive ? 'OBS is running a recording or replay buffer that you started yourself.' : null;
    };
    const refuse = (why: string) =>
      res.status(409).json({ ok: false, code: 'obs_in_use', message: `${why} End it first, then start the FPS test.` });
    if (forFpsTest && (await ctx.backend.getStatus({ maxWaitMs: 2000 }).catch(() => null))?.streamingActive) {
      refuse('OBS is streaming.');
      return;
    }
    if (!(await ctx.prepareShutdown({ leaveRecording }).catch(() => false))) {
      res.status(409).json({
        ok: false,
        code: 'recording_still_running',
        message: 'OBS did not confirm that your recording stopped. ZeroFrame stays open and keeps watching it.',
      });
      return;
    }
    const inUse = forFpsTest ? await obsInUse() : null;
    if (inUse) {
      refuse(inUse);
      void ctx.reconcileAutoArmCapture('mode_changed');
      return;
    }
    if (forFpsTest) {
      // Without this the numbers are only in the FPS log and nothing puts the two parts of the game side by side.
      await Promise.race([
        opts.diagnosticWatch?.armForFpsTest?.().catch((err: unknown) => console.warn('[ZeroFrame][DiagnosticWatch] no report for the FPS test:', err)),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    }
    res.json({ ok: true, shuttingDown: true });
    if (ctx.requestShutdown) {
      setTimeout(() => {
        void ctx.requestShutdown?.();
      }, 40);
    }
  });

  // Lightweight in-memory status endpoint for the 2nd-monitor widget & PerfLogger.
  // Avoids listClips(50) SQLite scans, storage directory walks, scanner, and fpsGuard payloads during live gameplay.
  let cachedWidgetStorage: { checkedAt: number; value: ReturnType<ControllerContext['quota']['getStorageBreakdown']> } | null = null;
  let cachedWidgetMeta: {
    checkedAt: number;
    sessionSummary: {
      totalClips: number;
      sessionClips: number;
      latestClipTitle: string | null;
      latestClipAt: string | null;
      latestClipMb: number | null;
    };
  } | null = null;

  /** What really arrives right now: a session mute shows both channels as off. */
  const describeAlertChannels = (settings: ZeroFrameSettings) => {
    const sessionMuted = ctx.queueAlerts.isMutedForSession();
    return {
      sessionMuted,
      enabled: Boolean(settings.queueAlertsEnabled),
      ntfyEnabled: !sessionMuted && Boolean(settings.queueAlertNtfyEnabled ?? true),
      ntfyConfigured: Boolean((settings.queueAlertNtfyUrl ?? '').trim()),
      discordEnabled: !sessionMuted && Boolean(settings.queueAlertDiscordEnabled ?? true),
      discordConfigured: Boolean((settings.queueAlertDiscordWebhookUrl ?? '').trim()),
    };
  };

  /** Titles built from a file name are unreadable in the small widget: show the map or the game instead. */
  const shortClipName = (clip: ClipRecord): string => {
    if (clip.title && !/^[A-Z0-9_]+ (Match|OBS Replay)\b|\d{4}-\d{2}-\d{2}/.test(clip.title)) return clip.title;
    const map = clip.match_id ? ctx.db.getMatch(clip.match_id)?.map_name : null;
    return map || GAME_PROFILE_POLICIES[clip.game]?.displayName || 'Clip';
  };

  /** An OBS that hangs must not hang the page that says so: the last known state is good enough. */
  const STATUS_WAIT_MS = 400;
  const readObsStatsSoon = () =>
    Promise.race([
      ctx.backend.getObsStats?.() ?? null,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), STATUS_WAIT_MS).unref()),
    ]);

  router.get('/widget-status', async (req, res) => {
    try {
      // The desktop host adds which program is in front, so with two games open the right one is followed, and
      // whether it fills the screen, so background work also waits for a game ZeroFrame does not know.
      if (typeof req.query.foreground === 'string') {
        ctx.gameWatcher.noteForegroundProcess(req.query.foreground.slice(0, 120), req.query.fullscreen === '1');
      }
      const backend = await ctx.backend.getStatus({ maxWaitMs: STATUS_WAIT_MS });
      backend.activeSessionId = ctx.activeSessionId;
      const audioHealth = await ctx.backend.getAudioHealth({ maxWaitMs: STATUS_WAIT_MS });
      const obsStats = backend.obsStats ?? (await readObsStatsSoon());
      const gameWatcher = ctx.gameWatcher.getStatus();
      const matchDetector = ctx.matchDetector.getStatus();
      const valorantWatching = Boolean(ctx.valorantLogWatcher?.isRunning?.());
      const hype = ctx.hype.getState();

      const now = Date.now();
      const gameActive = ctx.gameWatcher.isAnyGameOpen();
      const metaTtlMs = gameActive ? 15_000 : 3_000;
      // The storage numbers read the clips folder and hold up everything else in this process: once a minute is enough in any game.
      if (!cachedWidgetStorage || now - cachedWidgetStorage.checkedAt >= (gameActive ? 60_000 : 3_000)) {
        cachedWidgetStorage = { checkedAt: now, value: ctx.quota.getStorageBreakdown() };
      }
      if (!cachedWidgetMeta || now - cachedWidgetMeta.checkedAt >= metaTtlMs) {
        const recentClips = ctx.db.listClips({ limit: 50 });
        const sessionClips = ctx.activeSessionId
          ? recentClips.filter((c) => c.session_id === ctx.activeSessionId).length
          : 0;
        const latestClip = recentClips[0] ?? null;
        cachedWidgetMeta = {
          checkedAt: now,
          sessionSummary: {
            totalClips: ctx.db.countClips(),
            sessionClips,
            latestClipTitle: latestClip ? shortClipName(latestClip) : null,
            latestClipAt: latestClip?.created_at ?? null,
            latestClipMb: latestClip ? Number((latestClip.size_bytes / (1024 * 1024)).toFixed(1)) : null,
          },
        };
      }

      const curSettings = ctx.db.getSettings();
      const latestAlert = ctx.queueAlerts.getLatestDesktopAlert();
      const feedbackStyle = ctx.resolveCaptureFeedbackStyle();
      const widgetQueueAlert =
        latestAlert &&
        (latestAlert.kind === 'recording_started' || latestAlert.kind === 'recording_stopped')
          ? { ...latestAlert, feedbackStyle }
          : latestAlert;
      const dw =
        opts.diagnosticWatch?.getStatus() ??
        (ctx as { diagnosticWatch?: Pick<DiagnosticWatchService, 'getStatus'> }).diagnosticWatch?.getStatus();
      const camState =
        typeof ctx.backend.getWebcamSceneState === 'function'
          ? ctx.backend.getWebcamSceneState()
          : { connected: backend.connected, sceneEnabled: false, actuallyActive: false };
      // v8.9.2: LIVE = OBS baked-in webcam really recording/streaming OR the FFmpeg sidecar is recording.
      const webcamActuallyActive = Boolean(
        camState.actuallyActive || ctx.webcamSidecar?.getStatus?.()?.active,
      );
      res.json({
        webcamActuallyActive,
        backend: {
          connected: backend.connected,
          recordingActive: backend.recordingActive,
          replayBufferActive: backend.replayBufferActive,
          mode: backend.mode,
          game: backend.game,
          activeSessionId: backend.activeSessionId,
          webcamActuallyActive,
        },
        recordingSafety: ctx.getRecordingSafetyStatus(),
        headline: ctx.getCaptureHeadline(backend),
        // The real start, so the clock of a widget that was opened (or restarted) mid-match is right.
        matchStartedAt: ctx.activeMatchId ? (ctx.db.getMatch(ctx.activeMatchId)?.started_at ?? null) : null,
        diagnosticWatchActive: Boolean(dw && (dw.state === 'armed' || dw.state === 'recording')),
        diagnosticWatchState: dw?.state ?? 'idle',
        diagnosticWatchGame: dw?.armedForGame ?? null,
        // Without OBS the last numbers are old: the widget draws "--" instead of a healthy green 60.
        obsStats: backend.connected ? obsStats : null,
        gameWatcher: {
          state: gameWatcher.state,
          activeGame: gameWatcher.activeGame,
          activeProcess: gameWatcher.activeProcess,
          activePid: gameWatcher.activePid ?? null,
        },
        matchDetector: {
          enabled: matchDetector.enabled,
          running: matchDetector.running,
          captureFrozen: matchDetector.captureFrozen,
          lastCheckedAt: matchDetector.lastCheckedAt,
          frozenFrameCount: matchDetector.frozenFrameCount,
          freezeAttempts: matchDetector.freezeAttempts,
          state: matchDetector.state,
          recordingTriggered: matchDetector.recordingTriggered,
          detectedMapName: matchDetector.detectedMapName,
          detectedGameMode: matchDetector.detectedGameMode,
          phase: matchDetector.phase ?? null,
          queuePhase: matchDetector.queuePhase ?? null,
          queueStartedAt: matchDetector.queueStartedAt ?? null,
        },
        valorantLogWatcher: {
          running: valorantWatching,
          watching: valorantWatching,
        },
        hype: {
          lastKind: hype.lastKind,
          lastLabel: hype.lastLabel,
          lastTriggeredAt: hype.lastTriggeredAt,
        },
        audioHealth: {
          overallStatus: audioHealth.overallStatus,
          tracks: (backend.connected ? audioHealth.tracks : []).map((t) => ({
            track: t.track,
            name: t.name,
            peakDb: t.peakDb,
            muted: t.muted,
            status: t.status,
          })),
        },
        storage: {
          usedGb: Number((cachedWidgetStorage.value.usedBytes / 1024 ** 3).toFixed(3)),
          maxStorageGb: cachedWidgetStorage.value.maxStorageGb,
        },
        sessionSummary: cachedWidgetMeta.sessionSummary,
        queueAlert: widgetQueueAlert,
        inactivityCountdown: ctx.queueAlerts.getActiveInactivity(),
        alertChannels: describeAlertChannels(curSettings),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/status', async (_req, res) => {
    try {
      const backend = await ctx.backend.getStatus({ maxWaitMs: STATUS_WAIT_MS });
      backend.activeSessionId = ctx.activeSessionId;
      const audioHealth = await ctx.backend.getAudioHealth({ maxWaitMs: STATUS_WAIT_MS });
      const obsStats = backend.obsStats ?? (await readObsStatsSoon());
      const storage = ctx.quota.getStatus();
      const scanner = ctx.scanner.getState();
      const hype = ctx.hype.getState();
      const streamKit = ctx.streamKit.getStatus();
      const gameWatcher = ctx.gameWatcher.getStatus();
      const liveHealth = ctx.presentMon.getLiveHealth();
      const matchDetector = ctx.matchDetector.getStatus();
      const fpsGuard = ctx.fpsGuard.getReport();
      const recentClips = ctx.db.listClips({ limit: 50 });
      const sessionClips = ctx.activeSessionId
        ? recentClips.filter((c) => c.session_id === ctx.activeSessionId).length
        : 0;
      const latestClip = recentClips[0] ?? null;

      res.json({
        backend,
        audioHealth,
        obsStats,
        storage,
        scanner,
        hype,
        streamKit,
        gameWatcher,
        liveHealth,
        matchDetector,
        recordingSafety: ctx.getRecordingSafetyStatus(),
        headline: ctx.getCaptureHeadline(backend),
        libraryNotice: ctx.libraryNotice,
        previewsPaused: ctx.isPlayingNow(),
        fpsGuard,
        inactivityCountdown: ctx.queueAlerts.getActiveInactivity(),
        alertChannels: describeAlertChannels(ctx.db.getSettings()),
        sessionSummary: {
          totalClips: ctx.db.countClips(),
          sessionClips,
          latestClipTitle: latestClip?.title ?? null,
          latestClipAt: latestClip?.created_at ?? null,
          latestClipMb: latestClip ? Number((latestClip.size_bytes / (1024 * 1024)).toFixed(1)) : null,
        },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/benchmarks', (_req, res) => {
    const verdicts = loadBenchmarkVerdicts(ctx.benchDir);
    res.json({ verdicts });
  });

  const handleStartQuickCheck = async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        processName?: string;
        durationSec?: number;
        waitForCompletion?: boolean;
      };
      const defaultProc = ctx.gameWatcher.getStatus().activeProcess ?? 'Overwatch.exe';
      const health = await ctx.presentMon.startQuickCheck({
        processName:
          typeof body.processName === 'string' && body.processName.trim()
            ? body.processName.trim()
            : defaultProc,
        durationSec: body.durationSec,
        waitForCompletion: body.waitForCompletion,
      });
      const obsStats = ctx.backend.getObsStats ? await ctx.backend.getObsStats() : null;
      res.status(200).json({ ...health, presentMon: health, obsStats });
    } catch (err) {
      const statusCode = (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.post('/benchmarks/quick-check', handleStartQuickCheck);
  router.post('/benchmarks/live-probe', handleStartQuickCheck);

  const handleGetLiveHealth = async (_req: Request, res: Response) => {
    try {
      const presentMon = ctx.presentMon.getLiveHealth();
      const obsStats = ctx.backend.getObsStats ? await ctx.backend.getObsStats() : null;
      const gameWatcher = ctx.gameWatcher.getStatus();
      res.json({
        ...presentMon,
        presentMon,
        obsStats,
        gameWatcher,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.get('/benchmarks/live-health', handleGetLiveHealth);
  router.get('/benchmarks/live-probe', handleGetLiveHealth);

  const handleStopLiveProbe = (_req: Request, res: Response) => {
    const stopped = ctx.presentMon.stopProbe();
    res.json({ stopped: true, presentMon: stopped, ...stopped });
  };

  router.delete('/benchmarks/live-probe', handleStopLiveProbe);
  router.delete('/benchmarks/quick-check', handleStopLiveProbe);

  // Real alternating A/B FPS audit (Rec OFF vs Rec ON) via PresentMon ETW — never fabricates results
  router.post('/benchmarks/ab-audit', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { processName?: string; reps?: number; durationSec?: number };
      const st = await ctx.backend.getStatus();
      if (!st.connected) {
        res.status(409).json({ error: 'Connect OBS WebSocket before running an A/B recording audit.' });
        return;
      }
      const proc =
        typeof body.processName === 'string' && body.processName.trim()
          ? body.processName.trim()
          : ctx.gameWatcher.getStatus().activeProcess;
      if (!proc) {
        res.status(409).json({ error: 'No active game process detected. Launch a game or pass processName.' });
        return;
      }
      if (ctx.activeMatchId || st.recordingActive) {
        res.status(409).json({ error: 'A recording is running. Run the audit when it has finished.' });
        return;
      }
      const prevMode = st.mode;
      const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
      // The audit records on purpose, without a match.
      const release = ctx.holdRecordingSupervision();
      try {
        const result = await ctx.presentMon.runAbAudit({
          processName: proc,
          reps: body.reps,
          durationSec: body.durationSec,
          setRecording: async (active) => {
            if (active) {
              await ctx.backend.setMode('session_continuous');
            } else if (typeof standby.enterIdleStandby === 'function') {
              await standby.enterIdleStandby();
            } else {
              await ctx.backend.stopFullMatch();
            }
          },
        });
        res.json(result);
      } finally {
        if (typeof standby.enterIdleStandby === 'function') {
          await standby.enterIdleStandby().catch(() => {});
        }
        // Only replay mode has something to re-arm; the recording modes start with the next match or game.
        if (prevMode === 'competitive_replay') await ctx.backend.setMode(prevMode).catch(() => {});
        else ctx.backend.setModePreference?.(prevMode);
        release();
        if (ctx.gameWatcher.isGameActive()) void ctx.reconcileAutoArmCapture('mode_changed');
      }
    } catch (err) {
      const statusCode = (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ZF-01: Redact plaintext obsWsPassword; return obsWsPasswordSet + masked placeholder
  router.get('/settings', (_req, res) => {
    res.json({ settings: sanitizeSettingsForApi(ctx.db.getSettings()) });
  });

  const handleUpdateSettings = async (req: Request, res: Response) => {
    try {
      const rawPatch = (req.body ?? {}) as Partial<ZeroFrameSettings> & {
        allowExternalSrt?: boolean;
      };
      const patch: Partial<ZeroFrameSettings> = { ...rawPatch };

      // Never persist synthetic read-only indicators or masked placeholders over real secrets
      delete patch.obsWsPasswordSet;
      delete patch.queueAlertNtfyUrlSet;
      delete patch.queueAlertNtfyTokenSet;
      delete patch.queueAlertDiscordWebhookSet;
      if (patch.obsWsPassword === OBS_PASSWORD_MASK) {
        delete patch.obsWsPassword;
      }
      if (patch.queueAlertNtfyUrl === OBS_PASSWORD_MASK) {
        delete patch.queueAlertNtfyUrl;
      }
      if (patch.queueAlertNtfyToken === OBS_PASSWORD_MASK) {
        delete patch.queueAlertNtfyToken;
      }
      if (patch.queueAlertDiscordWebhookUrl === OBS_PASSWORD_MASK) {
        delete patch.queueAlertDiscordWebhookUrl;
      }

      if (patch.mode !== undefined && !VALID_CAPTURE_MODES.has(patch.mode)) {
        res.status(400).json({
          error: "Invalid mode. Expected 'competitive_replay', 'full_match', or 'session_continuous'.",
        });
        return;
      }

      if (patch.captureFeedbackStyle !== undefined) {
        const style = String(patch.captureFeedbackStyle).trim().toLowerCase();
        if (style !== 'voice' && style !== 'chimes' && style !== 'off') {
          res.status(400).json({
            error: "Invalid captureFeedbackStyle. Expected 'voice', 'chimes', or 'off'.",
          });
          return;
        }
        patch.captureFeedbackStyle = style;
      }

      const hotkeys = { ...ctx.db.getSettings() } as Record<string, unknown>;
      for (const name of HOTKEY_SETTINGS) {
        if (patch[name] === undefined) continue;
        const combo = normalizeHotkey(String(patch[name]));
        if (combo === null) {
          res.status(400).json({ error: `"${String(patch[name])}" cannot be a shortcut. Use F1-F24, or Ctrl/Alt with a letter or number.` });
          return;
        }
        patch[name] = combo;
        hotkeys[name] = combo;
      }
      if (HOTKEY_SETTINGS.some((name) => patch[name] !== undefined)) {
        const used = HOTKEY_SETTINGS.map((name) => String(hotkeys[name] ?? '')).filter(Boolean);
        if (new Set(used).size !== used.length) {
          res.status(400).json({ error: 'Two actions cannot share the same shortcut.' });
          return;
        }
      }

      if (patch.maxStorageGb !== undefined) {
        const gb = typeof patch.maxStorageGb === 'number' ? patch.maxStorageGb : Number.NaN;
        if (!(gb >= 1 && gb <= 20_000)) {
          res.status(400).json({ error: 'The storage limit has to be between 1 and 20,000 GB.' });
          return;
        }
      }

      if (patch.recycleBinDays !== undefined) {
        const days = Math.round(Number(patch.recycleBinDays));
        if (!Number.isFinite(days) || days < 0 || days > 365) {
          res.status(400).json({ error: 'recycleBinDays must be between 0 (keep everything) and 365.' });
          return;
        }
        patch.recycleBinDays = days;
      }

      if (patch.autoArchiveDays !== undefined) {
        const days = Math.round(Number(patch.autoArchiveDays));
        if (!Number.isFinite(days) || days < 0 || days > 3650) {
          res.status(400).json({ error: 'autoArchiveDays must be between 0 (off) and 3650.' });
          return;
        }
        patch.autoArchiveDays = days;
      }

      if (patch.archiveQuality !== undefined && patch.archiveQuality !== 'small' && patch.archiveQuality !== 'sharp') {
        res.status(400).json({ error: "archiveQuality must be 'small' or 'sharp'." });
        return;
      }

      if (patch.archiveDir !== undefined && patch.archiveDir !== '') {
        if (typeof patch.archiveDir !== 'string' || !path.isAbsolute(patch.archiveDir)) {
          res.status(400).json({ error: 'Choose a folder with its full path, like D:\\Backups.' });
          return;
        }
        // Picking the archive folder itself must not make another one inside it.
        const wanted = path.resolve(patch.archiveDir);
        const dir = path.basename(wanted).toLowerCase() === ARCHIVE_DIR_NAME.toLowerCase() ? path.dirname(wanted) : wanted;
        if (!isFolderWritable(dir)) {
          res.status(400).json({ error: 'ZeroFrame cannot write to this folder. Choose another one.' });
          return;
        }
        patch.archiveDir = dir;
      }

      if (patch.includePreMatch !== undefined && typeof patch.includePreMatch !== 'boolean') {
        res.status(400).json({ error: 'includePreMatch must be true or false.' });
        return;
      }

      if (patch.skipDeathmatch !== undefined && typeof patch.skipDeathmatch !== 'boolean') {
        res.status(400).json({ error: 'skipDeathmatch must be true or false.' });
        return;
      }

      if (patch.autoTrimMatches !== undefined && typeof patch.autoTrimMatches !== 'boolean') {
        res.status(400).json({ error: 'autoTrimMatches must be true or false.' });
        return;
      }

      if (patch.queueAlertNtfyUrl !== undefined) {
        const check = validateNtfyUrl(String(patch.queueAlertNtfyUrl));
        if (!check.ok) {
          res.status(400).json({ error: check.error });
          return;
        }
        patch.queueAlertNtfyUrl = check.url;
      }

      if (patch.queueAlertDiscordWebhookUrl !== undefined) {
        const check = validateDiscordWebhookUrl(String(patch.queueAlertDiscordWebhookUrl));
        if (!check.ok) {
          res.status(400).json({ error: check.error });
          return;
        }
        patch.queueAlertDiscordWebhookUrl = check.url;
      }

      if (patch.streamKitUrl !== undefined) {
        const check = validateStreamKitUrl(String(patch.streamKitUrl));
        if (!check.ok) {
          res.status(400).json({ error: check.error });
          return;
        }
        patch.streamKitUrl = check.url.toString().replace(/\/+$/, '');
      }

      if (patch.lanSrtHost) {
        const check = validateSrtHost(String(patch.lanSrtHost), {
          allowExternal: Boolean(rawPatch.allowExternalSrt),
        });
        if (!check.ok) {
          res.status(400).json({ error: check.error });
          return;
        }
        patch.lanSrtHost = check.host;
      }

      if (patch.lanSrtPort !== undefined) {
        const portNum = Math.round(Number(patch.lanSrtPort));
        if (!Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
          res.status(400).json({ error: 'lanSrtPort must be an integer between 1 and 65535.' });
          return;
        }
        patch.lanSrtPort = portNum;
      }

      if (patch.obsWsUrl !== undefined) {
        const check = validateObsWsUrl(String(patch.obsWsUrl));
        if (!check.ok) {
          res.status(400).json({ error: check.error });
          return;
        }
        patch.obsWsUrl = check.url;
      }

      if (patch.clipsDir !== undefined && patch.clipsDir !== ctx.db.getSettings().clipsDir && !isLibraryReadOnly()) {
        const dir = String(patch.clipsDir).trim();
        if (!path.isAbsolute(dir)) {
          res.status(400).json({ error: 'Choose a full folder path, for example D:\\ZeroFrame.' });
          return;
        }
        if (!isFolderWritable(dir)) {
          res.status(400).json({ error: `Windows does not allow saving in ${dir}. Choose another folder.` });
          return;
        }
        patch.clipsDir = dir;
      }

      const currentStatus = patch.mode !== undefined ? await ctx.backend.getStatus() : null;
      const previousMode = ctx.db.getSettings().mode;
      const updated = ctx.db.updateSettings(patch);
      if (patch.autoStartObs !== undefined) ctx.db.setAppState(AUTO_START_OBS_CHOSEN_KEY, true);
      if (patch.queueAlertNtfyEnabled === true || patch.queueAlertDiscordEnabled === true) {
        ctx.queueAlerts.clearSessionMute();
      }
      if (patch.gameWatcherEnabled !== undefined || patch.autoScanOnExit !== undefined) {
        ctx.gameWatcher.toggle({
          enabled: updated.gameWatcherEnabled,
          autoScanOnExit: updated.autoScanOnExit,
        });
      }
      if (
        patch.mode !== undefined &&
        currentStatus &&
        (updated.mode !== currentStatus.mode || updated.mode !== previousMode)
      ) {
        await applyCaptureMode(ctx, updated.mode, { alwaysStandbyWhenNoGame: true });
      }
      if (patch.obsWsUrl !== undefined || patch.obsWsPassword !== undefined) {
        const proxy = ctx.backend as unknown as {
          reconnectNow?: (u?: string, p?: string) => Promise<unknown>;
        };
        if (typeof proxy.reconnectNow === 'function') {
          void proxy.reconnectNow(updated.obsWsUrl, updated.obsWsPassword);
        }
      }
      if (patch.clipsDir !== undefined) void ctx.prepareRecordFolder().catch(() => {});
      if (patch.maxFpsSuspendOcrInMatch !== undefined) {
        ctx.matchDetector.setSuspendInMatch(Boolean(updated.maxFpsSuspendOcrInMatch));
      }
      if (patch.skipMenus !== undefined || patch.skipQueue !== undefined || patch.skipPractice !== undefined) {
        ctx.matchDetector.setSkipPhases({
          menus: updated.skipMenus ?? true,
          queue: updated.skipQueue ?? true,
          practice: updated.skipPractice ?? true,
        });
      }
      if (patch.includePreMatch !== undefined) {
        ctx.matchDetector.setIncludePreMatch(updated.includePreMatch ?? true);
      }
      // v7.0 Safety: NEVER auto-delete recordings as a side effect of updating settings!
      const quotaPlan = ctx.quota.planQuota();
      const purgeResult = {
        purgedIds: [] as string[],
        freedBytes: 0,
        remainingBytes: ctx.db.getTotalClipBytes().usedBytes,
      };
      const safeSettings = sanitizeSettingsForApi(updated);
      ctx.sse.broadcast('settings.updated', { settings: safeSettings });
      res.json({ settings: safeSettings, purgeResult, quotaPlan });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.put('/settings', handleUpdateSettings);
  router.patch('/settings', handleUpdateSettings);

  router.get('/events', (_req, res) => {
    ctx.sse.subscribe(res);
  });

  router.post('/integrations/streamkit/test', async (req, res) => {
    const body = (req.body ?? {}) as {
      url?: string;
      title?: string;
      game?: string;
      subtitle?: string;
      timeoutMs?: number;
    };

    const candidateUrl =
      typeof body.url === 'string' && body.url.trim()
        ? body.url.trim()
        : ctx.db.getSettings().streamKitUrl;

    const urlCheck = validateStreamKitUrl(candidateUrl);
    if (!urlCheck.ok) {
      res.status(400).json({
        ok: false,
        delivered: false,
        url: candidateUrl,
        statusCode: null,
        latencyMs: 0,
        error: urlCheck.error,
      });
      return;
    }

    const clampedTimeout =
      typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)
        ? Math.min(MAX_STREAMKIT_TIMEOUT_MS, Math.max(50, Math.round(body.timeoutMs)))
        : undefined;

    const result = await ctx.streamKit.sendTestAlert({
      url: candidateUrl,
      title: typeof body.title === 'string' ? body.title : undefined,
      game: typeof body.game === 'string' ? body.game : undefined,
      timeoutMs: clampedTimeout,
    });
    res.status(200).json(result);
  });

  router.post('/dev/seed-demo', (req, res) => {
    if (process.env.ZEROFRAME_PORTABLE_ROOT && String(process.env.SEED_DEMO).toLowerCase() !== 'true') {
      res.status(404).json({ error: 'Demo seeding is disabled in packaged production builds.' });
      return;
    }
    const force = String(req.query.force) === 'true' || Boolean(req.body?.force);
    const result = ctx.db.seedDemoData(force);
    ctx.sse.broadcast('demo.seeded', result);
    res.json(result);
  });

  // Cached binary paths so /api/system/setup-check never blocks the Node event loop
  let cachedBinaries: {
    ffmpegPath: string | null;
    ffprobePath: string | null;
    ffmpegBundled: boolean;
    obsPath: string | null;
    checkedAt: number;
  } | null = null;

  // Real local machine setup diagnostics (zero mock data)
  router.get('/system/setup-check', async (_req, res) => {
    const now = Date.now();
    if (!cachedBinaries || now - cachedBinaries.checkedAt > 30_000) {
      const ff = resolveFfmpegTool('ffmpeg');
      const fp = resolveFfmpegTool('ffprobe');
      cachedBinaries = {
        ffmpegPath: ff.resolvedPath,
        ffprobePath: fp.resolvedPath,
        ffmpegBundled: ff.bundled,
        obsPath: findObsExecutablePath(),
        checkedAt: now,
      };
    }

    const { ffmpegPath, ffprobePath, ffmpegBundled, obsPath } = cachedBinaries;
    const appDataObs = path.join(obsConfigDir(), 'basic', 'profiles', 'ZeroFrame-Competitive', 'basic.ini');
    const obsProfileInstalled = fs.existsSync(appDataObs);
    const obsScenesDir = path.join(obsConfigDir(), 'basic', 'scenes');
    const valorantSceneInstalled =
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Valorant.json')) ||
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Master.json'));
    const theFinalsSceneInstalled =
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-TheFinals.json')) ||
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Master.json'));

    const settings = ctx.db.getSettings();
    const clipsDir = settings.clipsDir;
    let clipsOnDiskCount = 0;
    try {
      fs.mkdirSync(clipsDir, { recursive: true });
      const entries = fs.readdirSync(clipsDir);
      clipsOnDiskCount = entries.filter((f) => /\.(mkv|mp4|mov|webm)$/i.test(f)).length;
    } catch {
      clipsOnDiskCount = 0;
    }

    const backendStatus = await ctx.backend.getStatus();
    const gameWatcher = ctx.gameWatcher.getStatus();

    const obsRunning = backendStatus.connected;

    let obsWebsocketEnabled: boolean | null = null;
    let obsWebsocketPort: number | null = null;
    try {
      const wsCfgPath = path.join(obsConfigDir(), 'plugin_config',
        'obs-websocket',
        'config.json',
      );
      if (fs.existsSync(wsCfgPath)) {
        const wsCfg = JSON.parse(fs.readFileSync(wsCfgPath, 'utf8')) as {
          server_enabled?: boolean;
          server_port?: number;
        };
        obsWebsocketEnabled = Boolean(wsCfg.server_enabled);
        obsWebsocketPort = typeof wsCfg.server_port === 'number' ? wsCfg.server_port : 4455;
      }
    } catch {
      // ignore
    }

    const py = await readPythonRuntime({ lastKnownOnly: ctx.gameWatcher.isAnyGameOpen() });
    res.json({
      ffmpegPath,
      ffprobePath,
      ffmpegBundled,
      pythonAvailable: py.available,
      obsPath,
      obsRunning,
      obsWebsocketEnabled,
      obsWebsocketPort,
      obsLastError: backendStatus.lastError ?? null,
      obsConnected: backendStatus.connected,
      obsProfileInstalled,
      valorantSceneInstalled,
      theFinalsSceneInstalled,
      clipsDir,
      clipsOnDiskCount,
      overwatchRunning: gameWatcher.activeGame === 'overwatch2',
      valorantRunning: gameWatcher.activeGame === 'valorant',
      theFinalsRunning: gameWatcher.activeGame === 'the_finals',
      activeGame: gameWatcher.activeGame,
      activeProcess: gameWatcher.activeProcess,
    });
  });

  /** Why OBS cannot be reached, in one plain sentence. */
  const explainObsUnreachable = async (lastError: string | null | undefined): Promise<string> => {
    if (lastError && /password/i.test(lastError)) return lastError;
    const problem = await ctx.obsLauncher?.diagnose().catch(() => null);
    if (problem === 'not_running') return 'OBS is not running. Start OBS and try again.';
    return ctx.obsLauncher?.getStatus().message ?? lastError ?? 'OBS is not connected. Start OBS and try again.';
  };

  // ok means connected: a failed attempt used to answer ok and Studio showed "Reconnected".
  router.post('/system/reconnect-obs', async (_req, res) => {
    try {
      const settings = ctx.db.getSettings();
      const proxy = ctx.backend as unknown as {
        reconnectNow?: (u?: string, p?: string) => Promise<unknown>;
      };
      if (typeof proxy.reconnectNow === 'function') {
        await proxy.reconnectNow(settings.obsWsUrl, settings.obsWsPassword);
      } else {
        await ctx.backend.connect();
      }
      const status = await ctx.backend.getStatus();
      if (status.connected) {
        res.json({ ok: true, connected: true, message: 'Connected to OBS.', status });
        return;
      }
      const message = await explainObsUnreachable(status.lastError);
      res.json({ ok: false, connected: false, message, error: message, status });
    } catch (err) {
      const message = plainObsError(err instanceof Error ? err.message : String(err));
      res.json({ ok: false, connected: false, message, error: message });
    }
  });

  router.get('/system/fps-sessions', (req, res) => {
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    res.json({ sessions: ctx.db.listFpsSessions(limit) });
  });

  // Zero-FPS-Tax Native C# Background Perf Logger summary (reads JSON written by ZeroFrameDesktop)
  router.get('/system/perf-logs', (_req, res) => {
    const logDir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'logs', 'perf');
    const summaryPath = path.join(logDir, 'latest-summary.json');
    try {
      if (fs.existsSync(summaryPath)) {
        const parsed = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
        res.json({ available: true, summary: parsed });
        return;
      }
    } catch {
      // fall through to clean empty response
    }
    res.json({
      available: false,
      summary: {
        Active: false,
        LogDir: logDir,
        CurrentLogFile: null,
        SamplesLogged: 0,
        DropCount: 0,
        LastFps: null,
        BaselineFps: null,
        SysCpuPct: 0,
        RamUsedPct: 0,
        ActiveGame: null,
        RecordingActive: false,
        UpdatedAt: null,
        RecentDrops: [],
      },
    });
  });

  router.post('/system/fps-sessions', (req, res) => {
    const body = (req.body ?? {}) as {
      game?: string;
      source?: string;
      recOnAvgFps?: number;
      recOffAvgFps?: number | null;
      low1PctFps?: number;
      deltaPct?: number | null;
      obsRenderLagPct?: number;
      sampleCount?: number;
      durationSec?: number;
    };
    const recOnAvgFps = Number(body.recOnAvgFps);
    const low1PctFps = Number(body.low1PctFps ?? recOnAvgFps);
    if (!Number.isFinite(recOnAvgFps) || recOnAvgFps <= 0) {
      res.status(400).json({ error: 'Valid positive recOnAvgFps is required.' });
      return;
    }
    const recOffAvgFps =
      body.recOffAvgFps !== undefined && body.recOffAvgFps !== null && Number.isFinite(Number(body.recOffAvgFps))
        ? Number(body.recOffAvgFps)
        : null;
    const deltaPct =
      body.deltaPct !== undefined && body.deltaPct !== null && Number.isFinite(Number(body.deltaPct))
        ? Number(body.deltaPct)
        : recOffAvgFps && recOffAvgFps > 1
          ? ((recOnAvgFps - recOffAvgFps) / recOffAvgFps) * 100
          : null;

    const session = ctx.db.recordFpsSession({
      game: typeof body.game === 'string' ? body.game.slice(0, 48) : 'overwatch2',
      source: typeof body.source === 'string' ? body.source.slice(0, 48) : 'OBS',
      recOnAvgFps,
      recOffAvgFps,
      low1PctFps: Number.isFinite(low1PctFps) ? low1PctFps : recOnAvgFps,
      deltaPct,
      obsRenderLagPct: Number.isFinite(Number(body.obsRenderLagPct)) ? Number(body.obsRenderLagPct) : 0,
      sampleCount: Number.isFinite(Number(body.sampleCount)) ? Number(body.sampleCount) : 0,
      durationSec: Number.isFinite(Number(body.durationSec)) ? Number(body.durationSec) : 0,
    });
    res.status(201).json({ session });
  });

  router.delete('/system/fps-sessions/:id', (req, res) => {
    const deleted = ctx.db.deleteFpsSession(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'FPS session not found.' });
      return;
    }
    res.json({ deleted: true, id: req.params.id });
  });

  // Live FPS Guard telemetry (on-demand sample + rolling match averages)
  router.get('/system/fps-guard', async (req, res) => {
    try {
      const fresh = String(req.query.refresh ?? '') === '1' || !ctx.fpsGuard.getReport().latest;
      const report = fresh ? await ctx.fpsGuard.sampleOnce() : ctx.fpsGuard.getReport();
      res.json({ fpsGuard: report, hasBackup: hasObsFilesBackup() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Lowers the FPS cost of OBS: preview off in user.ini/basic.ini, low-cost encoder values, no second output.
  // `{ dryRun: true }` only answers what would change. The old files are saved first; see /system/fps-guard/undo.
  router.post('/system/fps-guard/optimize', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — OBS profile writes are disabled.', code: 'canary_read_only' });
      return;
    }
    const actions: string[] = [];
    try {
      const liveSt = await ctx.backend.getStatus();
      if (liveSt.recordingActive || ctx.gameWatcher.isGameActive()) {
        res.status(409).json({
          ok: false,
          error: 'Stop the recording and close the game first, then try again.',
        });
        return;
      }

      // 1. The OBS files: preview off, and low-cost encoder values on NVIDIA (never write NVENC keys on AMD/Intel!)
      const obsDir = obsConfigDir();
      const optAudit = await runFpsOptimizerAudit(ctx).catch(() => null);
      const changes = planObsFpsChanges(obsDir, optAudit?.hardware.primaryGpu.vendor ?? 'nvidia');
      const plannedChanges = changes.map((c) => c.summary);
      if ((req.body as { dryRun?: unknown } | undefined)?.dryRun === true) {
        res.json({
          ok: true,
          dryRun: true,
          plannedChanges,
          hasBackup: hasObsFilesBackup(),
          actions,
          fpsGuard: ctx.fpsGuard.getReport(),
        });
        return;
      }
      applyObsFileChanges(changes);
      actions.push(...(plannedChanges.length > 0 ? plannedChanges : ['The OBS files already have these settings.']));

      // 2. Enforce single-output or 0%-GPU idle standby if out of match
      const st = await ctx.backend.getStatus();
      const md = ctx.matchDetector.getStatus();
      const settings = ctx.db.getSettings();
      if (ctx.activeMatchId) {
        actions.push('A match is being recorded: left the recording alone');
      } else if (settings.mode === 'full_match' && md.enabled && md.liveOcrEnabled && md.state !== 'in_match') {
        const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
        if (typeof standby.enterIdleStandby === 'function') {
          await standby.enterIdleStandby();
          actions.push('OBS waits for the next match');
        }
      } else if (st.recordingActive && st.replayBufferActive) {
        await ctx.backend.setMode(settings.mode);
        actions.push('Stopped the second recording output');
      }

      const report = await ctx.fpsGuard.sampleOnce();
      res.json({ ok: true, actions, plannedChanges, hasBackup: hasObsFilesBackup(), fpsGuard: report });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Puts back the values "optimize" changed in the OBS files; whatever was changed later stays.
  router.post('/system/fps-guard/undo', async (_req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — OBS profile writes are disabled.', code: 'canary_read_only' });
      return;
    }
    try {
      const liveSt = await ctx.backend.getStatus();
      if (liveSt.recordingActive || ctx.gameWatcher.isGameActive()) {
        res.status(409).json({ ok: false, error: 'Stop the recording and close the game first, then try again.' });
        return;
      }
      const undone = undoObsFileChanges();
      if (!undone) {
        res.status(404).json({ ok: false, error: 'There is nothing to undo.' });
        return;
      }
      res.json({
        ok: true,
        message:
          undone.changedSince.length > 0
            ? `The OBS settings are back to how they were, except what was changed since: ${undone.changedSince.join(', ')}. Restart OBS if it is open.`
            : 'The OBS settings are back to how they were. Restart OBS if it is open.',
        ...undone,
        hasBackup: false,
        fpsGuard: await ctx.fpsGuard.sampleOnce(),
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // One-click writer for real zero-FPS-loss OBS hardware profile (auto-detects NVIDIA NVENC / AMD AMF / Intel QSV!)
  router.post('/system/install-obs-profile', async (_req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — OBS profile installation is disabled.', code: 'canary_read_only' });
      return;
    }
    try {
      const appData = process.env.APPDATA;
      if (!appData) {
        res.status(500).json({ error: 'APPDATA environment variable is not available.' });
        return;
      }
      const zeroframeRoot = ctx.benchDir ? path.resolve(ctx.benchDir, '..') : process.cwd();
      const srcProfileDir = path.join(zeroframeRoot, 'profiles', 'ZeroFrame-Competitive');
      const srcScenesDir = path.join(zeroframeRoot, 'profiles', 'scenes');

      const destProfileDir = path.join(obsConfigDir(), 'basic', 'profiles', 'ZeroFrame-Competitive');
      const destScenesDir = path.join(obsConfigDir(), 'basic', 'scenes');
      fs.mkdirSync(destProfileDir, { recursive: true });
      fs.mkdirSync(destScenesDir, { recursive: true });

      const clipsDir = ctx.db.getSettings().clipsDir;
      fs.mkdirSync(clipsDir, { recursive: true });

      // Detect friend's GPU vendor & native primary monitor resolution cleanly (supports FHD, QHD 1440p, 4K, ultrawide!)
      // The user asked for this, so the PC is checked even with a game open: guessing here means a wrong encoder
      // and a 1080p canvas on a 1440p screen for good.
      const [optAudit, preflight] = await Promise.all([
        runFpsOptimizerAudit(ctx, { evenInGame: true }).catch(() => null),
        runPreflightChecks(ctx, { evenInGame: true }).catch(() => null),
      ]);
      // Unknown card: keep the encoder of the bundled profile. If this PC lacks it, the first recording moves on to
      // the next one by itself.
      const encoderPlan = optAudit?.obsEncoderPlan.known ? optAudit.obsEncoderPlan : undefined;
      const mainMon =
        preflight?.displayCheck?.monitors?.find((m) => m.primary) ?? preflight?.displayCheck?.monitors?.[0] ?? null;
      // Games are never played upright: a turned main screen counts with its long side as the width.
      const primaryMon = mainMon && {
        width: Math.max(mainMon.width, mainMon.height),
        height: Math.min(mainMon.width, mainMon.height),
      };
      const rawBaseW = primaryMon && primaryMon.width >= 1280 && primaryMon.width <= 7680 ? primaryMon.width : 1920;
      const rawBaseH = primaryMon && primaryMon.height >= 720 && primaryMon.height <= 4320 ? primaryMon.height : 1080;
      const baseW = rawBaseW - (rawBaseW % 2);
      const baseH = rawBaseH - (rawBaseH % 2);
      // Keep default output at 1080p for crisp, low-size clips (or match smaller screens 1:1); user can switch to 1440p anytime
      const outW = baseW >= 1920 ? 1920 : baseW;
      const outH = baseW >= 1920 ? Math.round((1920 * baseH) / baseW) - (Math.round((1920 * baseH) / baseW) % 2) : baseH;

      const copied: string[] = [];
      const srcBasic = path.join(srcProfileDir, 'basic.ini');
      if (fs.existsSync(srcBasic)) {
        let content = fs.readFileSync(srcBasic, 'utf8');
        const normalizedClips = clipsDir.replace(/\\/g, '/');
        content = content.replace(/^BaseCX=.*$/m, `BaseCX=${baseW}`);
        content = content.replace(/^BaseCY=.*$/m, `BaseCY=${baseH}`);
        content = content.replace(/^OutputCX=.*$/m, `OutputCX=${outW}`);
        content = content.replace(/^OutputCY=.*$/m, `OutputCY=${outH}`);
        content = content.replace(/^RecFilePath=.*$/m, `RecFilePath=${normalizedClips}`);
        if (encoderPlan?.recEncoder) {
          content = content.replace(/^RecEncoder=.*$/m, `RecEncoder=${encoderPlan.recEncoder}`);
        }
        const dst = path.join(destProfileDir, 'basic.ini');
        fs.writeFileSync(dst, content, 'utf8');
        copied.push(dst);
      }

      const dstEnc = path.join(destProfileDir, 'recordEncoder.json');
      if (encoderPlan?.recordEncoderJson) {
        fs.writeFileSync(dstEnc, JSON.stringify(encoderPlan.recordEncoderJson, null, 2), 'utf8');
        copied.push(dstEnc);
      } else {
        const srcEnc = path.join(srcProfileDir, 'recordEncoder.json');
        if (fs.existsSync(srcEnc)) {
          fs.copyFileSync(srcEnc, dstEnc);
          copied.push(dstEnc);
        }
      }

      // Install the OW2, Valorant (WGC), THE FINALS (WGC) and unified Master scene collections
      // Dynamically fit video capture bounds to the friend's native Base Canvas & keep items unlocked so QHD/4K never crops!
      const VIDEO_CAPTURE_NAMES = new Set([
        'OW2 Game Capture',
        'OW2 WGC Fallback',
        'Valorant WGC Capture',
        'THE FINALS WGC Capture',
      ]);
      for (const sceneFile of ['ZeroFrame-OW2.json', 'ZeroFrame-Valorant.json', 'ZeroFrame-TheFinals.json', 'ZeroFrame-Master.json']) {
        const srcSceneFile = path.join(srcScenesDir, sceneFile);
        if (fs.existsSync(srcSceneFile)) {
          const dstScene = path.join(destScenesDir, sceneFile);
          try {
            const parsed = JSON.parse(fs.readFileSync(srcSceneFile, 'utf8')) as {
              sources?: Array<{ id?: string; settings?: { items?: Array<Record<string, unknown>> } }>;
            };
            for (const src of parsed.sources ?? []) {
              if (src.id !== 'scene' || !Array.isArray(src.settings?.items)) continue;
              for (const item of src.settings.items) {
                if (VIDEO_CAPTURE_NAMES.has(String(item.name ?? ''))) {
                  item.locked = false;
                  item.bounds_type = 2; // OBS_BOUNDS_SCALE_INNER (auto-fit to canvas)
                  item.bounds_align = 0;
                  item.bounds = { x: baseW, y: baseH };
                }
              }
            }
            fs.writeFileSync(dstScene, JSON.stringify(parsed, null, 2), 'utf8');
          } catch {
            fs.copyFileSync(srcSceneFile, dstScene);
          }
          copied.push(dstScene);
        }
      }

      // Detect whether OBS is currently running before writing files
      let obsWasRunning = false;
      if (process.platform === 'win32') {
        try {
          const { stdout } = await execFileAsync(
            'tasklist.exe',
            ['/FI', 'IMAGENAME eq obs64.exe', '/NH'],
            { timeout: 3000, windowsHide: true },
          );
          obsWasRunning = /obs64\.exe/i.test(String(stdout ?? ''));
        } catch {
          obsWasRunning = false;
        }
      }

      // Auto-enable OBS WebSocket v5 (port 4455) when OBS is closed so friends don't have to hunt through Tools -> WebSocket!
      // If OBS is currently running, never clobber its live plugin config (OBS overwrites on exit anyway) — return restartRequired instead.
      let obsWebsocketConfigured = false;
      if (!obsWasRunning) {
        try {
          const wsCfgDir = path.join(obsConfigDir(), 'plugin_config', 'obs-websocket');
          const wsCfgPath = path.join(wsCfgDir, 'config.json');
          fs.mkdirSync(wsCfgDir, { recursive: true });
          let existingWs: Record<string, unknown> | null = null;
          if (fs.existsSync(wsCfgPath)) {
            try {
              existingWs = JSON.parse(fs.readFileSync(wsCfgPath, 'utf8')) as Record<string, unknown>;
            } catch {
              existingWs = null;
            }
          }
          // A connection that already works is left alone.
          if (existingWs?.server_enabled !== true) {
            const nextWs = withWebSocketServerOn(existingWs, ctx.db.getSettings().obsWsPassword);
            fs.writeFileSync(wsCfgPath, JSON.stringify(nextWs, null, 2), 'utf8');
            copied.push(wsCfgPath);
          }
          obsWebsocketConfigured = true;
        } catch {
          // non-fatal
        }
      }

      // If OBS WebSocket is already connected, immediately unlock & auto-fit the live scene too
      const b = ctx.backend as unknown as {
        autoFitGameCaptureItems?: (sceneName?: string) => Promise<number>;
      };
      if (typeof b.autoFitGameCaptureItems === 'function') {
        await b.autoFitGameCaptureItems().catch(() => {});
      }

      // Without OBS nothing is recorded, so setup also switches on "start OBS with ZeroFrame".
      if (!ctx.db.getSettings().autoStartObs && !ctx.db.getAppState<boolean>(AUTO_START_OBS_CHOSEN_KEY)) {
        const updated = ctx.db.updateSettings({ autoStartObs: true });
        ctx.sse.broadcast('settings.updated', { settings: sanitizeSettingsForApi(updated) });
      }

      res.json({
        ok: true,
        autoStartObs: Boolean(ctx.db.getSettings().autoStartObs),
        profileName: 'ZeroFrame-Competitive',
        profileDir: destProfileDir,
        canvasResolution: `${baseW}x${baseH}`,
        outputResolution: `${outW}x${outH}`,
        detectedGpu: encoderPlan?.gpuName ?? null,
        encoderSelected: encoderPlan?.encoderLabel ?? 'NVENC HEVC P1',
        scenesInstalled: ['ZeroFrame-OW2', 'ZeroFrame-Valorant', 'ZeroFrame-TheFinals', 'ZeroFrame-Master'],
        obsWasRunning,
        restartRequired: obsWasRunning,
        obsWebsocketConfigured,
        note: obsWasRunning
          ? 'OBS was open while the profile was installed. Restart OBS once so it loads the new profile and scenes.'
          : obsWebsocketConfigured
            ? 'OBS profile and scenes installed, and the connection to OBS is set up. Start OBS to connect.'
            : 'OBS profile and scenes installed.',
        copied,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Guided 1-Click Launchers & Installer for OBS Studio & RTSS (strictly allowlisted) ----
  router.post('/system/launch-obs', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — launching OBS is disabled in Canary.', code: 'canary_read_only' });
      return;
    }
    const obsPath = findObsExecutablePath();
    if (!obsPath) {
      res.status(404).json({ ok: false, error: 'OBS Studio was not found on this PC. Click Install OBS Studio first.' });
      return;
    }
    const minimizeToTray = Boolean((req.body as { minimizeToTray?: boolean } | undefined)?.minimizeToTray);
    try {
      if (ctx.obsLauncher) {
        const result = await ctx.obsLauncher.launchNow({ minimizeToTray, reason: 'Launch OBS button' });
        if (!result.ok) {
          res.status(500).json({ ok: false, error: result.error });
          return;
        }
        const problem = result.launched ? null : await ctx.obsLauncher.diagnose();
        res.json({
          ok: true,
          launched: obsPath,
          minimizeToTray,
          via: result.via,
          alreadyRunning: !result.launched,
          problem,
          message: problem ? ctx.obsLauncher.getStatus().message : null,
        });
        return;
      }
      // Launch outside ZeroFrame's kill-on-close job so quitting ZeroFrame never hard-kills OBS.
      const how = await launchDetachedWindowsApp(obsPath, minimizeToTray ? ['--minimize-to-tray'] : []);
      res.json({ ok: true, launched: obsPath, minimizeToTray, via: how });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  let obsInstallStatus: {
    active: boolean;
    status: 'idle' | 'installing' | 'installed' | 'failed';
    startedAt: string | null;
    finishedAt: string | null;
    exitCode: number | null;
    obsPath: string | null;
    message: string;
  } = {
    active: false,
    status: 'idle',
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    obsPath: null,
    message: 'Not started.',
  };

  router.get('/system/install-obs/status', (_req, res) => {
    const found = findObsExecutablePath();
    if (found && obsInstallStatus.status !== 'installed') {
      obsInstallStatus = {
        ...obsInstallStatus,
        active: false,
        status: 'installed',
        obsPath: found,
        finishedAt: obsInstallStatus.finishedAt ?? new Date().toISOString(),
        message: 'OBS Studio detected on this PC.',
      };
    }
    res.json({ ok: true, install: obsInstallStatus });
  });

  router.post('/system/install-obs', async (_req, res) => {
    const existing = findObsExecutablePath();
    if (existing) {
      obsInstallStatus = {
        active: false,
        status: 'installed',
        startedAt: obsInstallStatus.startedAt,
        finishedAt: new Date().toISOString(),
        exitCode: 0,
        obsPath: existing,
        message: 'OBS Studio is already installed on this PC.',
      };
      res.json({
        ok: true,
        method: 'already_installed',
        path: existing,
        install: obsInstallStatus,
        message: 'OBS Studio is already installed on this PC.',
      });
      return;
    }
    if (process.platform === 'win32') {
      try {
        await execFileAsync('where.exe', ['winget'], { timeout: 3000, windowsHide: true });
        if (obsInstallStatus.active) {
          res.json({
            ok: true,
            method: 'winget',
            install: obsInstallStatus,
            message: 'OBS Studio installation is already in progress.',
          });
          return;
        }
        obsInstallStatus = {
          active: true,
          status: 'installing',
          startedAt: new Date().toISOString(),
          finishedAt: null,
          exitCode: null,
          obsPath: null,
          message: 'Installing OBS Studio via Windows Package Manager (winget)…',
        };
        // Track winget child process directly so we report true completion / failure rather than fire-and-forget!
        const child = spawn(
          'winget',
          [
            'install',
            '-e',
            '--id',
            'OBSProject.OBSStudio',
            '--accept-package-agreements',
            '--accept-source-agreements',
          ],
          { windowsHide: false, stdio: 'ignore' },
        );
        child.on('exit', (code) => {
          const installedPath = findObsExecutablePath();
          obsInstallStatus = {
            ...obsInstallStatus,
            active: false,
            finishedAt: new Date().toISOString(),
            exitCode: code ?? null,
            obsPath: installedPath,
            status: installedPath || code === 0 ? 'installed' : 'failed',
            message: installedPath
              ? 'OBS Studio installed successfully!'
              : code === 0
                ? 'winget completed — refresh if OBS is installed in a custom folder.'
                : `OBS Studio installer exited with code ${code ?? 'unknown'}.`,
          };
          ctx.sse.broadcast('obs.install_status', obsInstallStatus);
        });
        child.on('error', (err) => {
          obsInstallStatus = {
            ...obsInstallStatus,
            active: false,
            finishedAt: new Date().toISOString(),
            status: 'failed',
            message: err.message,
          };
          ctx.sse.broadcast('obs.install_status', obsInstallStatus);
        });
        res.json({
          ok: true,
          method: 'winget',
          installTracked: true,
          install: obsInstallStatus,
          message: 'Started OBS Studio installer via Windows Package Manager (winget). Follow the UAC prompt to finish.',
        });
        return;
      } catch {
        // winget not available — fall back cleanly to official download URL
      }
    }
    res.json({
      ok: true,
      method: 'browser',
      downloadUrl: 'https://obsproject.com/download',
      message: 'Opening the official OBS Studio download page in your browser…',
    });
  });

  router.post('/system/launch-rtss', (_req, res) => {
    const rtssPath = findRtssExecutablePath();
    if (!rtssPath) {
      res.status(404).json({
        ok: false,
        error: 'RivaTuner Statistics Server (RTSS) is not installed. It is optional and comes with MSI Afterburner.',
      });
      return;
    }
    try {
      const child = spawn(rtssPath, [], {
        cwd: path.dirname(rtssPath),
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      res.json({ ok: true, launched: rtssPath });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Deterministic Zero-LLM Auto-FPS Optimizer (Multi-GPU + Safe Backup & Rollback) ----
  router.get('/system/fps-optimizer', async (req, res) => {
    try {
      const refresh = String(req.query.refresh ?? '') === '1';
      const fast = String(req.query.fast ?? '') === '1';
      const report = await runFpsOptimizerAudit(ctx, { forceRefresh: refresh, skipHostProbe: fast });
      res.json({ optimizer: report });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/system/fps-optimizer/apply', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — PC/game config writes are disabled.', code: 'canary_read_only' });
      return;
    }
    try {
      const body = (req.body ?? {}) as { ids?: string[]; includeGameInis?: boolean };
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : undefined;
      const result = await applyFpsOptimizations(ctx, {
        ids,
        includeGameInis: Boolean(body.includeGameInis),
      });
      res.json(result);
    } catch (err) {
      const code = (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(code).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/system/fps-optimizer/rollback', async (_req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ ok: false, error: 'Canary is read-only — PC/game config rollback is disabled.', code: 'canary_read_only' });
      return;
    }
    try {
      const result = await rollbackFpsOptimizations(ctx);
      res.json(result);
    } catch (err) {
      const code = (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(code).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- 1-Click In-App Auto-Updater (Checks ghostarun/zeroframe-releases + SHA-256 verify) ----
  router.get('/system/updates', async (req, res) => {
    try {
      const refresh = String(req.query.refresh ?? '') === '1';
      const update = await checkForZeroFrameUpdates({ forceRefresh: refresh });
      res.json({ update });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // How far a running download is; progress is null while none runs.
  router.get('/system/updates/download', (_req, res) => {
    res.json({ progress: getUpdateDownloadProgress() });
  });

  /** It may wait hours for a game to close. A second click joins it: two would write the same file. */
  let updateDownload: ReturnType<typeof downloadVerifiedInstallerUpdate> | null = null;
  router.post('/system/updates/download', async (_req, res) => {
    const playing = () => ctx.gameWatcher.isAnyGameOpen();
    if (playing()) {
      res.status(409).json({ ok: false, error: 'Close the game first, then download the update.' });
      return;
    }
    try {
      updateDownload ??= downloadVerifiedInstallerUpdate({ waitWhile: playing }).finally(() => {
        updateDownload = null;
      });
      res.json(await updateDownload);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Read-only competitive config audit for Overwatch 2 & Valorant (never modifies game INI files!)
  router.get('/system/game-config-audit', (_req, res) => {
    interface ConfigFinding {
      id: string;
      game: 'overwatch2' | 'valorant';
      severity: 'high' | 'medium' | 'ok';
      title: string;
      detail: string;
      recommendation: string;
    }

    const findings: ConfigFinding[] = [];
    const ow2Candidates = [
      process.env.OneDrive ? path.join(process.env.OneDrive, 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini') : '',
      path.join(os.homedir(), 'OneDrive', 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini'),
      path.join(os.homedir(), 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini'),
    ].filter(Boolean);
    const ow2IniPath = ow2Candidates.find((p) => fs.existsSync(p)) ?? ow2Candidates[ow2Candidates.length - 1]!;
    let ow2Found = false;

    if (ow2IniPath && fs.existsSync(ow2IniPath)) {
      ow2Found = true;
      try {
        const txt = fs.readFileSync(ow2IniPath, 'utf8');
        const readKey = (k: string) => {
          const m = new RegExp(`^\\s*${k}\\s*=\\s*"?([^"\\r\\n]+)"?`, 'im').exec(txt);
          return m ? m[1]!.trim() : null;
        };
        const hdr = readKey('HDR');
        const reduceBuf = readKey('CpuForceSyncEnabled');
        const reflex = readKey('ReflexMode');
        const atmos = readKey('DolbyAtmosHeadphone');

        if (hdr === '1') {
          findings.push({
            id: 'ow2_hdr_mismatch',
            game: 'overwatch2',
            severity: 'high',
            title: 'OW2 HDR is ON with SDR OBS recording',
            detail: 'HDR="1" forces a 10-bit/FP16 swapchain and per-frame HDR→SDR tone-mapping inside OBS.',
            recommendation: 'Disable HDR in OW2 Video settings (or set HDR="0" while OW2 is closed).',
          });
        }
        if (reduceBuf === '1' && (reflex === '1' || reflex === '2')) {
          findings.push({
            id: 'ow2_reduce_buffering_reflex',
            game: 'overwatch2',
            severity: 'medium',
            title: 'OW2 Reduce Buffering stacked with NVIDIA Reflex',
            detail: 'CpuForceSyncEnabled="1" adds a hard CPU↔GPU sync while ReflexMode already keeps queue depth near zero.',
            recommendation: 'Turn Reduce Buffering OFF in OW2 Video settings and keep NVIDIA Reflex Enabled + Boost.',
          });
        }
        if (atmos === '1') {
          findings.push({
            id: 'ow2_dolby_atmos',
            game: 'overwatch2',
            severity: 'medium',
            title: 'OW2 Dolby Atmos spatial audio is ON',
            detail: 'If SteelSeries Sonar spatial surround is also enabled, double spatialization adds audiodg CPU load.',
            recommendation: 'Keep only one spatializer (either OW2 Atmos OR Sonar Surround, not both).',
          });
        }
        if (!findings.some((f) => f.game === 'overwatch2')) {
          findings.push({
            id: 'ow2_clean',
            game: 'overwatch2',
            severity: 'ok',
            title: 'Overwatch 2 competitive INI looks clean',
            detail: 'SDR pipeline aligned with OBS NVENC HEVC and no Reflex/Reduce-Buffering conflict detected.',
            recommendation: 'Ready for controlled REC ON vs OFF benchmarking.',
          });
        }
      } catch {
        // non-fatal read error
      }
    }

    // Valorant GameUserSettings.ini audit (read-only)
    const valConfigRoot = path.join(process.env.LOCALAPPDATA || '', 'VALORANT', 'Saved', 'Config');
    let valorantIniPath: string | null = null;
    try {
      if (fs.existsSync(valConfigRoot)) {
        let latestMtime = 0;
        for (const entry of fs.readdirSync(valConfigRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const cand = path.join(valConfigRoot, entry.name, 'Windows', 'GameUserSettings.ini');
          if (fs.existsSync(cand)) {
            const mt = fs.statSync(cand).mtimeMs;
            if (mt >= latestMtime) {
              latestMtime = mt;
              valorantIniPath = cand;
            }
          }
        }
      }
    } catch {
      valorantIniPath = null;
    }

    const valorantFound = Boolean(valorantIniPath);
    if (valorantIniPath) {
      try {
        const txt = fs.readFileSync(valorantIniPath, 'utf8');
        const readKey = (k: string) => {
          const m = new RegExp(`^\\s*${k}\\s*=\\s*([^\\r\\n]+)`, 'im').exec(txt);
          return m ? m[1]!.trim() : null;
        };
        const vsync = readKey('bUseVSync');
        const fsMode = readKey('FullscreenMode');
        const dynRes = readKey('bUseDynamicResolution');

        if (vsync && vsync.toLowerCase() === 'true') {
          findings.push({
            id: 'val_vsync_on',
            game: 'valorant',
            severity: 'high',
            title: 'Valorant VSync is enabled',
            detail: 'VSync limits FPS to the refresh rate of your monitor and adds input delay.',
            recommendation: 'Disable VSync in Valorant Video → General settings.',
          });
        }
        if (fsMode === '2') {
          findings.push({
            id: 'val_windowed',
            game: 'valorant',
            severity: 'medium',
            title: 'Valorant is running in Windowed mode',
            detail: 'FullscreenMode=2 forces DWM composition; use Fullscreen or Windowed Fullscreen for WGC capture.',
            recommendation: 'Set Display Mode to Windowed Fullscreen (best for WGC alt-tab) or Fullscreen.',
          });
        }
        if (dynRes && dynRes.toLowerCase() === 'true') {
          findings.push({
            id: 'val_dyn_res',
            game: 'valorant',
            severity: 'medium',
            title: 'Valorant Dynamic Resolution is enabled',
            detail: 'Dynamic scaling shifts internal resolution mid-round and can affect aim consistency.',
            recommendation: 'Disable Dynamic Resolution for reproducible frame pacing.',
          });
        }
        if (!findings.some((f) => f.game === 'valorant')) {
          findings.push({
            id: 'val_clean',
            game: 'valorant',
            severity: 'ok',
            title: 'Valorant settings look fine for recording',
            detail: 'VSync, windowed mode and dynamic resolution are off. ZeroFrame records Valorant with Windows Graphics Capture.',
            recommendation: 'Install the OBS profile in the setup guide if the Valorant scene is missing in OBS.',
          });
        }
      } catch {
        // non-fatal
      }
    }

    const obsScenesDir = path.join(obsConfigDir(), 'basic', 'scenes');
    const valorantSceneReady =
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Valorant.json')) ||
      fs.existsSync(path.join(obsScenesDir, 'ZeroFrame-Master.json'));

    res.json({
      ow2: { found: ow2Found, path: ow2Found ? ow2IniPath : null },
      valorant: {
        found: valorantFound,
        path: valorantIniPath,
        capturePolicy: 'wgc',
        vanguardSafe: true,
        sceneInstalled: valorantSceneReady,
      },
      findings,
    });
  });

  // ---- 2nd-Monitor Telemetry Widget & Impact Mode Preferences (%LOCALAPPDATA%\ZeroFrame\widget-prefs.json) ----
  const widgetPrefsPath = () =>
    process.env.ZEROFRAME_WIDGET_PREFS_PATH ||
    path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'widget-prefs.json');

  const VALID_TELEMETRY_MODES = new Set(['zero_impact', 'live_metrics', 'monitor_and_store']);

  const readWidgetPrefs = () => {
    const defaults = {
      Visible: true,
      OnlyShowInGame: true,
      TelemetryMode: 'monitor_and_store' as 'zero_impact' | 'live_metrics' | 'monitor_and_store',
      AlwaysOnTop: true,
      CompactMode: false,
      Opacity: 1.0,
      X: null as number | null,
      Y: null as number | null,
      ShowFpsGraph: true,
      ShowCaptureStats: true,
      ShowAudioMeters: true,
      ShowSessionStrip: true,
      ShowQuickActions: true,
    };
    const file = widgetPrefsPath();
    if (!fs.existsSync(file)) return defaults;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
      return {
        Visible: parsed.Visible !== undefined ? Boolean(parsed.Visible) : defaults.Visible,
        OnlyShowInGame:
          parsed.OnlyShowInGame !== undefined ? Boolean(parsed.OnlyShowInGame) : defaults.OnlyShowInGame,
        TelemetryMode:
          typeof parsed.TelemetryMode === 'string' && VALID_TELEMETRY_MODES.has(parsed.TelemetryMode)
            ? (parsed.TelemetryMode as 'zero_impact' | 'live_metrics' | 'monitor_and_store')
            : defaults.TelemetryMode,
        AlwaysOnTop:
          parsed.AlwaysOnTop !== undefined ? Boolean(parsed.AlwaysOnTop) : defaults.AlwaysOnTop,
        CompactMode:
          parsed.CompactMode !== undefined ? Boolean(parsed.CompactMode) : defaults.CompactMode,
        Opacity:
          typeof parsed.Opacity === 'number' && Number.isFinite(parsed.Opacity)
            ? Math.min(1, Math.max(0.5, parsed.Opacity))
            : defaults.Opacity,
        X: typeof parsed.X === 'number' && Number.isFinite(parsed.X) ? parsed.X : null,
        Y: typeof parsed.Y === 'number' && Number.isFinite(parsed.Y) ? parsed.Y : null,
        ShowFpsGraph:
          parsed.ShowFpsGraph !== undefined ? Boolean(parsed.ShowFpsGraph) : defaults.ShowFpsGraph,
        ShowCaptureStats:
          parsed.ShowCaptureStats !== undefined
            ? Boolean(parsed.ShowCaptureStats)
            : defaults.ShowCaptureStats,
        ShowAudioMeters:
          parsed.ShowAudioMeters !== undefined
            ? Boolean(parsed.ShowAudioMeters)
            : defaults.ShowAudioMeters,
        ShowSessionStrip:
          parsed.ShowSessionStrip !== undefined
            ? Boolean(parsed.ShowSessionStrip)
            : defaults.ShowSessionStrip,
        ShowQuickActions:
          parsed.ShowQuickActions !== undefined
            ? Boolean(parsed.ShowQuickActions)
            : defaults.ShowQuickActions,
      };
    } catch {
      return defaults;
    }
  };

  router.get('/system/widget-prefs', (_req, res) => {
    res.json({ prefs: readWidgetPrefs() });
  });

  router.put('/system/widget-prefs', (req, res) => {
    try {
      const current = readWidgetPrefs();
      const body = (req.body ?? {}) as Record<string, unknown>;
      const next = {
        ...current,
        ...(body.Visible !== undefined ? { Visible: Boolean(body.Visible) } : {}),
        ...(body.OnlyShowInGame !== undefined ? { OnlyShowInGame: Boolean(body.OnlyShowInGame) } : {}),
        ...(typeof body.TelemetryMode === 'string' && VALID_TELEMETRY_MODES.has(body.TelemetryMode)
          ? { TelemetryMode: body.TelemetryMode as 'zero_impact' | 'live_metrics' | 'monitor_and_store' }
          : {}),
        ...(body.AlwaysOnTop !== undefined ? { AlwaysOnTop: Boolean(body.AlwaysOnTop) } : {}),
        ...(body.CompactMode !== undefined ? { CompactMode: Boolean(body.CompactMode) } : {}),
        ...(typeof body.Opacity === 'number' && Number.isFinite(body.Opacity)
          ? { Opacity: Math.min(1, Math.max(0.5, body.Opacity)) }
          : {}),
        ...(body.ShowFpsGraph !== undefined ? { ShowFpsGraph: Boolean(body.ShowFpsGraph) } : {}),
        ...(body.ShowCaptureStats !== undefined
          ? { ShowCaptureStats: Boolean(body.ShowCaptureStats) }
          : {}),
        ...(body.ShowAudioMeters !== undefined
          ? { ShowAudioMeters: Boolean(body.ShowAudioMeters) }
          : {}),
        ...(body.ShowSessionStrip !== undefined
          ? { ShowSessionStrip: Boolean(body.ShowSessionStrip) }
          : {}),
        ...(body.ShowQuickActions !== undefined
          ? { ShowQuickActions: Boolean(body.ShowQuickActions) }
          : {}),
      };
      const file = widgetPrefsPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf-8');
      ctx.sse.broadcast('settings.updated', { widgetPrefs: next });
      res.json({ prefs: next });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- 1-Click Session Alert Channel Toggles (ntfy.sh & Discord Webhook — Studio, Widget & Tray) ----
  router.post('/alerts/channels', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        enabled?: boolean;
        ntfyEnabled?: boolean;
        discordEnabled?: boolean;
        /** Silence phone and Discord until this session ends. The saved settings stay untouched. */
        muteSession?: boolean;
      };
      if (body.muteSession === true) {
        ctx.queueAlerts.muteForSession();
        const settings = ctx.db.getSettings();
        res.json({ ok: true, alertChannels: describeAlertChannels(settings), settings: sanitizeSettingsForApi(settings) });
        return;
      }
      if (body.muteSession === false || body.enabled || body.ntfyEnabled || body.discordEnabled) {
        ctx.queueAlerts.clearSessionMute();
      }
      const patch: Partial<ZeroFrameSettings> = {};
      if (typeof body.ntfyEnabled === 'boolean') {
        patch.queueAlertNtfyEnabled = body.ntfyEnabled;
      }
      if (typeof body.discordEnabled === 'boolean') {
        patch.queueAlertDiscordEnabled = body.discordEnabled;
      }
      if (typeof body.enabled === 'boolean') {
        patch.queueAlertsEnabled = body.enabled;
      } else if (body.ntfyEnabled === true || body.discordEnabled === true) {
        // Turning on either channel automatically ensures master alerts are armed for this session
        patch.queueAlertsEnabled = true;
      }
      const updated = ctx.db.updateSettings(patch);
      const safeSettings = sanitizeSettingsForApi(updated);
      ctx.sse.broadcast('settings.updated', { settings: safeSettings });
      res.json({
        ok: true,
        alertChannels: describeAlertChannels(updated),
        settings: safeSettings,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- 1-Click Private ntfy.sh Topic Generator (Zero-Friction Friend Setup) ----
  router.post('/alerts/generate-ntfy', (_req, res) => {
    try {
      const hex = crypto.randomBytes(6).toString('hex');
      const topic = `zeroframe-${hex}`;
      const url = `https://ntfy.sh/${topic}`;
      const updated = ctx.db.updateSettings({
        queueAlertsEnabled: true,
        queueAlertLocalChime: true,
        queueAlertInactivityEnabled: true,
        queueAlertNtfyUrl: url,
        queueAlertNtfyEnabled: true,
      });
      ctx.queueAlerts.clearSessionMute();
      const safeSettings = sanitizeSettingsForApi(updated);
      ctx.sse.broadcast('settings.updated', { settings: safeSettings });
      res.json({
        ok: true,
        topic,
        url,
        settings: safeSettings,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- 1-Click Capture Feedback Chime Test Endpoint (rec_start / rec_stop / clip_saved / warning) ----
  router.post('/alerts/test-capture-chime', (req, res) => {
    const rawStyle = typeof req.body?.style === 'string' ? req.body.style.trim() : 'rec_start';
    const allowed = new Set(['rec_start', 'rec_stop', 'clip_saved', 'warning', 'match_found', 'urgent']);
    const style = (allowed.has(rawStyle) ? rawStyle : 'rec_start') as
      | 'rec_start'
      | 'rec_stop'
      | 'clip_saved'
      | 'warning'
      | 'match_found'
      | 'urgent';
    const event = ctx.queueAlerts.sendTestCaptureChime(style);
    res.json({ ok: true, event });
  });

  // ---- 100% Read-Only Match Found & Queue Alerts Test Endpoint ----
  router.post('/alerts/test', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        channel?: 'all' | 'local' | 'ntfy' | 'discord';
        ntfyUrl?: string;
        ntfyToken?: string;
        discordWebhookUrl?: string;
        playChime?: boolean;
      };
      const channel =
        body.channel === 'local' || body.channel === 'ntfy' || body.channel === 'discord'
          ? body.channel
          : 'all';

      const ntfyUrl =
        typeof body.ntfyUrl === 'string' && body.ntfyUrl !== OBS_PASSWORD_MASK
          ? body.ntfyUrl
          : undefined;
      const ntfyToken =
        typeof body.ntfyToken === 'string' && body.ntfyToken !== OBS_PASSWORD_MASK
          ? body.ntfyToken
          : undefined;
      const discordWebhookUrl =
        typeof body.discordWebhookUrl === 'string' &&
        body.discordWebhookUrl !== OBS_PASSWORD_MASK
          ? body.discordWebhookUrl
          : undefined;

      if (ntfyUrl !== undefined && ntfyUrl.trim()) {
        const chk = validateNtfyUrl(ntfyUrl);
        if (!chk.ok) {
          res.status(400).json({ ok: false, error: chk.error });
          return;
        }
      }
      if (discordWebhookUrl !== undefined && discordWebhookUrl.trim()) {
        const chk = validateDiscordWebhookUrl(discordWebhookUrl);
        if (!chk.ok) {
          res.status(400).json({ ok: false, error: chk.error });
          return;
        }
      }

      const result = await ctx.queueAlerts.sendTestAlert({
        channel,
        ntfyUrl,
        ntfyToken,
        discordWebhookUrl,
        playChime: body.playChime,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- First-Run / Setup Preflight Checklist (Friends Beta) ----
  router.get('/system/preflight', async (req, res) => {
    try {
      const refresh = String(req.query.refresh ?? '') === '1';
      const skipHostProbe = String(req.query.fast ?? '') === '1';
      const preflight = await runPreflightChecks(ctx, { forceRefresh: refresh, skipHostProbe });
      res.json({ preflight });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- v7.0 Smart Storage Quota Preview, Explicit Cleanup & Online SQLite Backup ----
  router.get('/storage/quota/plan', (_req, res) => {
    res.json({
      storage: ctx.quota.getStatus(),
      plan: ctx.quota.planQuota(),
    });
  });

  router.post('/storage/quota/enforce', (_req, res) => {
    const purgeResult = ctx.quota.enforceQuotaIfAutoEnabled();
    res.json({
      purgeResult,
      storage: ctx.quota.getStatus(),
    });
  });

  router.get('/storage/backups', (_req, res) => {
    res.json({ backups: ctx.db.listBackups(25) });
  });

  router.post('/storage/backup', async (_req, res) => {
    try {
      const clipsDir = ctx.db.getSettings().clipsDir;
      const now = new Date();
      const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}-${String(now.getSeconds()).padStart(2, '0')}`;
      const destPath = path.join(getOutputRoot(clipsDir), 'Backups', 'Manual', `ZeroFrame-Library-${stamp}.sqlite`);
      const backup = await ctx.db.createOnlineBackup(destPath, getAppVersion());
      res.status(201).json({ backup });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Structured Trigger Decision Log (v8.5.0 Diagnostics) ----
  router.get('/diagnostics/triggers', (_req, res) => {
    res.json({ triggers: ctx.getTriggerDecisions() });
  });

  // ---- 1-Click Redacted Diagnostics ZIP Export (Friends Beta Support) ----
  router.post('/system/diagnostics/export', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { outputDir?: string; fast?: boolean };
      let safeOutputDir: string | undefined;
      if (typeof body.outputDir === 'string' && body.outputDir.trim()) {
        const requested = path.resolve(body.outputDir.trim());
        const allowedRoots = [
          path.resolve(os.tmpdir()),
          path.resolve(path.join(os.homedir(), 'Desktop')),
          path.resolve(ctx.db.getSettings().clipsDir),
          process.env.LOCALAPPDATA ? path.resolve(path.join(process.env.LOCALAPPDATA, 'ZeroFrame')) : '',
        ].filter(Boolean);
        const insideAllowed = allowedRoots.some((root) => {
          const r = root.toLowerCase();
          const t = requested.toLowerCase();
          return t === r || t.startsWith(r.endsWith(path.sep) ? r : `${r}${path.sep}`);
        });
        if (!insideAllowed) {
          res.status(400).json({ ok: false, error: 'Diagnostics outputDir must be inside Desktop, Clips, AppData\\ZeroFrame, or Temp.' });
          return;
        }
        safeOutputDir = requested;
      }
      const result = await exportRedactedDiagnosticsZip(ctx, {
        outputDir: safeOutputDir,
        skipHostProbe: Boolean(body.fast),
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
