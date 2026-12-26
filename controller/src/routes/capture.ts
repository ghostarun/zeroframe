import fs from 'node:fs';
import { obsConfigDir } from '../services/obsConfigDir.js';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { isLibraryReadOnly } from '../paths.js';
import { estimateRecordingSize, recommendBitrateKbps, type RecordingQualityPreset } from '../capture/recordingSize.js';
import { describeCaptureKeys, hotkeyLabel, hotkeyTag } from '../services/hotkeys.js';
import { validateSrtHost } from '../services/security.js';
import type {
  CaptureMethod,
  CaptureMode,
  CaptureStatus,
  GameId,
  RecordingFormat,
  RecordingFormatResult,
  StreamTarget,
} from '../types.js';

export const VALID_CAPTURE_MODES = new Set<CaptureMode>([
  'competitive_replay',
  'full_match',
  'session_continuous',
]);
const VALID_GAMES = new Set<GameId>(['overwatch2', 'valorant', 'the_finals', 'marvel_rivals', 'aaa_generic']);

/** "Press F8 to save this moment first" with the chosen key; or without a key when that shortcut is off. */
function clipKeyHint(ctx: ControllerContext): string {
  const key = hotkeyLabel(ctx.db.getSettings(), 'hotkeyClip');
  return key ? `Press ${key} to save this moment first` : 'Save a clip first';
}

/** The quality that is really set in the OBS profile; null when it cannot be read or was changed by hand. */
function readStoredQualityPreset(width: number, height: number, fps: number): RecordingQualityPreset | null {
  try {
    const file = path.join(obsConfigDir(), 'basic',
      'profiles',
      'ZeroFrame-Competitive',
      'recordEncoder.json',
    );
    const enc = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    if ((enc.rate_control === 'CQP' && enc.cqp === 23) || (enc.rate_control === 'CRF' && enc.crf === 23)) {
      return 'ultra_light_0fps';
    }
    const presets: RecordingQualityPreset[] = ['compact', 'balanced', 'high'];
    return presets.find((p) => recommendBitrateKbps(width, height, fps, p).bitrate === enc.bitrate) ?? null;
  } catch {
    return null;
  }
}

interface VideoNow {
  baseWidth: number;
  baseHeight: number;
  outputWidth: number;
  outputHeight: number;
  fps: number;
  qualityPreset?: string;
}

/** Size and frame rate of ZeroFrame's OBS profile on disk, for the time OBS is closed. */
function readStoredVideo(): VideoNow {
  const video: VideoNow = { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fps: 60 };
  try {
    const ini = fs.readFileSync(
      path.join(obsConfigDir(), 'basic', 'profiles', 'ZeroFrame-Competitive', 'basic.ini'),
      'utf8',
    );
    const read = (key: string, fallback: number): number => {
      const n = Number(new RegExp(`^${key}=(\\d+)`, 'm').exec(ini)?.[1]);
      return n > 0 ? n : fallback;
    };
    video.baseWidth = read('BaseCX', video.baseWidth);
    video.baseHeight = read('BaseCY', video.baseHeight);
    video.outputWidth = read('OutputCX', video.outputWidth);
    video.outputHeight = read('OutputCY', video.outputHeight);
    video.fps = read('FPSCommon', video.fps);
  } catch {
    // not set up yet
  }
  return video;
}

/** What the next recording will use: OBS itself, or the profile on disk, plus a change that waits for OBS. */
async function readNextVideo(backend: ControllerContext['backend']): Promise<VideoNow> {
  const b = backend as unknown as {
    getVideoSettings?: () => Promise<VideoNow>;
    getPendingVideoSettings?: () => Partial<VideoNow> | null;
  };
  const video =
    typeof b.getVideoSettings !== 'function'
      ? { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fps: 60 }
      : (await backend.getStatus()).connected
        ? await b.getVideoSettings()
        : readStoredVideo();
  const waiting = b.getPendingVideoSettings?.();
  if (!waiting) return video;
  return {
    ...video,
    outputWidth: waiting.outputWidth ?? video.outputWidth,
    outputHeight: waiting.outputHeight ?? video.outputHeight,
    fps: waiting.fps ?? video.fps,
    qualityPreset: waiting.qualityPreset ?? video.qualityPreset,
  };
}

function setBackendModeStandby(backend: ControllerContext['backend'], mode: CaptureMode): void {
  const proxyLike = backend as unknown as {
    desiredMode?: CaptureMode | null;
    primary?: { mode?: CaptureMode };
    mode?: CaptureMode;
  };
  if (proxyLike.primary && typeof proxyLike.primary === 'object') {
    // Keep ResilientBackendProxy from calling primary.setMode(...) on reconnect while idle in standby.
    if ('desiredMode' in proxyLike) {
      proxyLike.desiredMode = null;
    }
    if ('mode' in proxyLike.primary) {
      proxyLike.primary.mode = mode;
    }
  } else if ('mode' in proxyLike) {
    proxyLike.mode = mode;
  }
}

interface ApplyModeOptions {
  /** Always enter 0%-GPU idle standby when no game is active (even on MockCaptureBackend, e.g. PATCH /api/settings). */
  alwaysStandbyWhenNoGame?: boolean;
}

/**
 * Switches the capture mode. v9.0.0: never overlaps with a match that is starting or ending, a running match keeps
 * its recording, and a game that is already open is armed for the new mode right away instead of on its next launch.
 */
export async function applyCaptureMode(
  ctx: ControllerContext,
  nextMode: CaptureMode,
  opts?: ApplyModeOptions,
): Promise<CaptureStatus> {
  const status = await ctx.runExclusive(() => switchCaptureMode(ctx, nextMode, opts));
  const game = ctx.gameWatcher.getStatus().activeGame;
  const hasMatchSignal = game === 'overwatch2' || game === 'the_finals' || game === 'valorant';
  const recordsRightAway = nextMode === 'session_continuous' || (nextMode === 'full_match' && !hasMatchSignal);
  if (!game || !recordsRightAway || ctx.isManualCaptureOwned()) return status;
  // Outside the lock: this queues behind other arming work, which needs the lock itself.
  await ctx.reconcileAutoArmCapture('mode_changed');
  return { ...(await ctx.backend.getStatus()), mode: nextMode };
}

async function switchCaptureMode(
  ctx: ControllerContext,
  nextMode: CaptureMode,
  opts?: ApplyModeOptions,
): Promise<CaptureStatus> {
  const currentStatus = await ctx.backend.getStatus();

  if (nextMode === 'full_match' || nextMode === 'session_continuous') {
    ctx.clearManualStopForCurrentSession();
  } else if (
    nextMode === 'competitive_replay' &&
    currentStatus.recordingActive &&
    ctx.gameWatcher.isGameActive()
  ) {
    ctx.markManualStopForCurrentSession();
  }

  // Always persist mode & sync menu-only OCR policy BEFORE deciding standby vs setMode.
  ctx.db.updateSettings({ mode: nextMode });
  ctx.syncMenuOnlyOcrPolicy();
  // P0 #4: Switching to Full Match while VALORANT is already open arms ShooterGame.log immediately.
  if (nextMode === 'full_match') {
    ctx.armValorantLogWatcherIfActive();
  }

  // Do NOT trigger gameWatcher.pollNow() during a live OBS full_match switch:
  // onGameStarted -> reconcileAutoArmCapture would race StartRecord against standby below.
  // The normal watcher poll arms MatchDetector / ValorantLogWatcher cleanly on the next tick.

  const mdStatus = ctx.matchDetector.getStatus();
  const gameActive = ctx.gameWatcher.isGameActive();
  const activeGame = ctx.gameWatcher.getStatus().activeGame;
  const updatedSettings = ctx.db.getSettings();
  const skipAnyPhase = Boolean(
    (updatedSettings.skipMenus ?? true) ||
    (updatedSettings.skipQueue ?? true) ||
    (updatedSettings.skipPractice ?? true),
  );
  const isCueTrackedGame = activeGame === 'overwatch2' || activeGame === 'the_finals';
  const waitingOnValorantLog = activeGame === 'valorant' && ctx.valorantLogWatcher.isRunning();
  const waitingOnSkipPhaseGuard = Boolean(
    nextMode === 'full_match' && isCueTrackedGame && skipAnyPhase && mdStatus.state !== 'in_match',
  );
  const waitingOnLiveOcr = Boolean(
    mdStatus.running &&
      mdStatus.enabled &&
      (mdStatus.liveOcrEnabled || mdStatus.menuOnlyOcr) &&
      mdStatus.state !== 'in_match',
  );
  const manualOwned = ctx.isManualCaptureOwned();
  const standbyForNoGame =
    !gameActive &&
    !manualOwned &&
    (Boolean(opts?.alwaysStandbyWhenNoGame) || currentStatus.backendType === 'obs');

  ctx.handOverActiveMatch(nextMode);

  let status: CaptureStatus;
  if (nextMode === 'full_match' && currentStatus.backendType === 'obs') {
    // Switching to full_match on live OBS arms auto-match standby only — never start recording immediately!
    // Auto-match detection (VALORANT ShooterGame.log, OW2 / THE FINALS MatchDetector) starts recording when
    // the next match begins, and dedicated F9 (POST /api/capture/record/toggle) force-starts recording anytime.
    if (!currentStatus.recordingActive) {
      const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
      if (typeof standby.enterIdleStandby === 'function') {
        await standby.enterIdleStandby();
      }
    }
    setBackendModeStandby(ctx.backend, 'full_match');
    status = await ctx.backend.getStatus();
    status.mode = 'full_match';
    ctx.sse.broadcast('status.changed', status);
    ctx.recordTriggerDecision({
      source: 'mode_switch',
      game: status.game,
      event: 'apply_mode',
      decision: 'triggered',
      reason: 'standby_armed',
      detail: {
        nextMode,
        backendType: currentStatus.backendType,
        recordingActive: status.recordingActive,
        gameActive,
      },
    });
  } else if (
    nextMode === 'full_match' &&
    (waitingOnLiveOcr || waitingOnSkipPhaseGuard || waitingOnValorantLog || standbyForNoGame)
  ) {
    // Smart Full-Match mode (legacy MockCaptureBackend path): stay in standby while waiting for match start.
    const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
    if (typeof standby.enterIdleStandby === 'function') {
      await standby.enterIdleStandby();
    }
    setBackendModeStandby(ctx.backend, 'full_match');
    status = await ctx.backend.getStatus();
    status.mode = 'full_match';
    ctx.sse.broadcast('status.changed', status);
    ctx.recordTriggerDecision({
      source: 'mode_switch',
      game: status.game,
      event: 'apply_mode',
      decision: 'triggered',
      reason: 'standby_armed',
      detail: {
        nextMode,
        waitingOnLiveOcr,
        waitingOnSkipPhaseGuard,
        waitingOnValorantLog,
        standbyForNoGame,
      },
    });
  } else if (nextMode === 'session_continuous' && !gameActive && !manualOwned) {
    // Continuous Session mode: stay in 0%-GPU idle standby until a supported game launches, then record continuously until game exit
    const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
    if (typeof standby.enterIdleStandby === 'function') {
      await standby.enterIdleStandby();
    }
    setBackendModeStandby(ctx.backend, 'session_continuous');
    status = await ctx.backend.getStatus();
    status.mode = 'session_continuous';
    ctx.sse.broadcast('status.changed', status);
    ctx.recordTriggerDecision({
      source: 'mode_switch',
      game: status.game,
      event: 'apply_mode',
      decision: 'triggered',
      reason: 'standby_armed',
      detail: { nextMode, gameActive },
    });
  } else {
    status = await ctx.backend.setMode(nextMode);
    ctx.recordTriggerDecision({
      source: 'mode_switch',
      game: status.game,
      event: 'apply_mode',
      decision: 'triggered',
      reason: 'mode_applied',
      detail: {
        nextMode,
        recordingActive: status.recordingActive,
        replayBufferActive: status.replayBufferActive,
      },
    });
  }

  // Replay mode records nothing, so a match that was waiting for OBS is not started later either.
  if (!status.recordingActive && (currentStatus.recordingActive || nextMode === 'competitive_replay')) {
    ctx.endActiveMatch();
  }
  return status;
}

export function createCaptureRouter(ctx: ControllerContext): Router {
  const router = Router();

  // Canary read-only lockdown: never let Canary capture, save/trim replays, or send OBS output commands (P0-3 / P2-7)
  router.use((req, res, next) => {
    if (isLibraryReadOnly() && req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(403).json({
        error: 'Canary is read-only — use stable ZeroFrame to capture, save replays, or control OBS.',
        code: 'canary_read_only',
      });
      return;
    }
    next();
  });

  router.post('/mode', async (req, res) => {
    try {
      const body = (req.body ?? {}) as { mode?: CaptureMode; toggle?: boolean };
      const currentStatus = await ctx.backend.getStatus();

      let nextMode: CaptureMode;
      if (body.toggle) {
        nextMode = currentStatus.mode === 'competitive_replay' ? 'full_match' : 'competitive_replay';
      } else if (body.mode && VALID_CAPTURE_MODES.has(body.mode)) {
        nextMode = body.mode;
      } else {
        res.status(400).json({
          error:
            "Invalid mode. Expected 'competitive_replay', 'full_match', 'session_continuous', or { toggle: true }.",
        });
        return;
      }

      const status = await applyCaptureMode(ctx, nextMode);
      ctx.db.updateSettings({ mode: nextMode });
      const session = await ctx.ensureActiveSession({ mode: nextMode });
      status.activeSessionId = session.id;

      // Notify user cleanly when F9/manual toggle arms or stops live recording
      if (body.toggle) {
        if (status.recordingActive) {
          ctx.queueAlerts.notifyCaptureFeedback({
            kind: 'recording_started',
            chimeStyle: 'rec_start',
            game: status.game,
            title: `ZeroFrame — Recording Started${hotkeyTag(ctx.db.getSettings(), 'hotkeyRecord')}`,
            body: `Capturing ${status.game} (${nextMode}).`,
          });
        } else {
          ctx.queueAlerts.notifyCaptureFeedback({
            kind: 'recording_stopped',
            chimeStyle: 'rec_stop',
            game: status.game,
            title: `ZeroFrame — Clips Ready`,
            body: `The recording was stopped. ${describeCaptureKeys({ ...ctx.db.getSettings(), hotkeyBookmark: '' })}`.trim(),
          });
        }
      }

      res.json({ mode: nextMode, status, session });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** v9.0.0: record a few seconds, check the file, delete it. Used by the setup guide. */
  router.post('/test-recording', async (_req, res) => {
    try {
      res.json(await ctx.runTestRecording());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * Dedicated F9 recording toggle: starts or stops OBS recording WITHOUT ever modifying settings.mode!
   */
  router.post('/record/toggle', async (req, res) => {
    try {
      // Read after any start/stop that is still under way, so one key press never undoes what just happened.
      await ctx.runExclusive(() => toggleRecording(res, req.body?.source === 'hotkey'));
    } catch (err) {
      ctx.recordTriggerDecision({
        source: 'manual_f9',
        game: ctx.gameWatcher.getStatus().activeGame,
        event: 'record_toggle',
        decision: 'failed',
        reason: 'toggle_error',
        detail: { error: err instanceof Error ? err.message : String(err) },
      });
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  const HOTKEY_CONFIRM_MS = 5_000;
  let lastHotkeyStopRequestMs = 0;
  const toggleRecording = async (res: Response, viaHotkey: boolean): Promise<void> => {
      const before = await ctx.backend.getStatus();
      if (before.backendType === 'obs' && !before.connected) {
        ctx.recordTriggerDecision({
          source: 'manual_f9',
          game: before.game,
          event: 'record_toggle',
          decision: 'failed',
          reason: 'obs_not_connected',
          detail: { lastError: before.lastError ?? null },
        });
        res.status(503).json({
          ok: false,
          error: before.lastError || 'OBS is not connected — cannot toggle recording.',
          recordingActive: false,
          mode: ctx.db.getSettings().mode,
          status: before,
        });
        return;
      }

      const savedMode = ctx.db.getSettings().mode;
      let status: CaptureStatus;
      let frozenStartWarning: string | undefined;
      const b = ctx.backend as unknown as {
        enterIdleStandby?: () => Promise<void>;
        startRecordOnly?: () => Promise<CaptureStatus>;
        stopRecordOnly?: () => Promise<CaptureStatus>;
        primary?: {
          enterIdleStandby?: () => Promise<void>;
          startRecordOnly?: () => Promise<CaptureStatus>;
          stopRecordOnly?: () => Promise<CaptureStatus>;
        };
      };

      if (before.recordingActive) {
        // Overwatch 2 uses F9 itself ("capture highlight"), so one press must not throw away the rest of a match.
        const sinceLastPress = Date.now() - lastHotkeyStopRequestMs;
        if (viaHotkey && ctx.stopNeedsSecondPress() && sinceLastPress > HOTKEY_CONFIRM_MS) {
          lastHotkeyStopRequestMs = Date.now();
          res.json({ ...before, mode: savedMode, recordingActive: true, needsConfirm: true });
          return;
        }
        lastHotkeyStopRequestMs = 0;
        if (ctx.gameWatcher.isGameActive()) {
          ctx.markManualStopForCurrentSession();
        }
        if (typeof b.stopRecordOnly === 'function') {
          status = await b.stopRecordOnly();
        } else if (typeof b.primary?.stopRecordOnly === 'function') {
          status = await b.primary.stopRecordOnly();
        } else if (typeof b.enterIdleStandby === 'function') {
          await b.enterIdleStandby();
          setBackendModeStandby(ctx.backend, savedMode);
          status = await ctx.backend.getStatus();
        } else {
          await ctx.backend.stopFullMatch();
          setBackendModeStandby(ctx.backend, savedMode);
          status = await ctx.backend.getStatus();
        }
      } else {
        ctx.clearManualStopForCurrentSession();
        if (ctx.matchDetector?.getStatus?.().captureFrozen) {
          const activeGame = ctx.gameWatcher.getStatus().activeGame ?? before.game;
          void ctx.backend.rebindActiveGameCapture?.(activeGame).catch(() => {});
          frozenStartWarning = 'Game capture appeared frozen — requested OBS re-hook.';
        }
        if (typeof b.startRecordOnly === 'function') {
          status = await b.startRecordOnly();
        } else if (typeof b.primary?.startRecordOnly === 'function') {
          status = await b.primary.startRecordOnly();
        } else {
          await ctx.backend.setMode('full_match');
          setBackendModeStandby(ctx.backend, savedMode);
          status = await ctx.backend.getStatus();
        }
      }

      // Preserve saved mode strictly — never mutate settings.mode on F9 record toggle.
      status = { ...status, mode: savedMode };
      if (before.recordingActive && !status.recordingActive) ctx.endActiveMatch();
      if (!before.recordingActive && status.recordingActive) {
        await ctx.beginManualMatch(ctx.gameWatcher.getStatus().activeGame ?? status.game);
      }
      if (!before.recordingActive && status.recordingActive && ctx.webcamOverlay) {
        const cfg = ctx.webcamOverlay.get();
        if (cfg.enabled && cfg.includeInFullMatch) {
          await ctx.webcamOverlay.applyToObs().catch(() => {});
        }
      }
      const session = await ctx.ensureActiveSession({ mode: savedMode });
      status.activeSessionId = session.id;
      ctx.sse.broadcast('status.changed', status);
      ctx.recordTriggerDecision({
        source: 'manual_f9',
        game: status.game,
        event: 'record_toggle',
        decision: 'triggered',
        reason: status.recordingActive ? 'recording_started' : 'recording_stopped',
        detail: { mode: savedMode },
      });

      if (status.recordingActive) {
        ctx.queueAlerts.notifyCaptureFeedback({
          kind: 'recording_started',
          chimeStyle: 'rec_start',
          game: status.game,
          title: `ZeroFrame — Recording Started${hotkeyTag(ctx.db.getSettings(), 'hotkeyRecord')}`,
          body: `Recording active (${savedMode}).`,
        });
      } else {
        ctx.queueAlerts.notifyCaptureFeedback({
          kind: 'recording_stopped',
          chimeStyle: 'rec_stop',
          game: status.game,
          title: `ZeroFrame — Recording Stopped${hotkeyTag(ctx.db.getSettings(), 'hotkeyRecord')}`,
          body: 'Recording stopped cleanly.',
        });
      }

      res.json({
        ok: true,
        recordingActive: Boolean(status.recordingActive),
        mode: savedMode,
        status,
        ...(frozenStartWarning ? { warning: frozenStartWarning } : {}),
      });
  };

  router.get('/recording-format', (_req, res) => {
    res.json({ format: ctx.db.getSettings().recordingFormat ?? 'mkv' });
  });

  router.post('/recording-format', async (req, res) => {
    try {
      const raw = typeof req.body?.format === 'string' ? req.body.format.trim().toLowerCase() : '';
      if (raw !== 'mkv' && raw !== 'mp4') {
        res.status(400).json({ error: "Invalid format. Expected 'mkv' or 'mp4'." });
        return;
      }
      const format: RecordingFormat = raw;
      // Always persist the preference first, even if OBS is offline/recording.
      ctx.db.updateSettings({ recordingFormat: format });
      const b = ctx.backend as unknown as {
        setRecordingFormat?: (f: RecordingFormat) => Promise<RecordingFormatResult>;
      };
      let result: RecordingFormatResult;
      if (typeof b.setRecordingFormat === 'function') {
        try {
          result = await b.setRecordingFormat(format);
        } catch (err) {
          result = {
            ok: true,
            format,
            appliedToObs: false,
            note: `Preference saved; OBS apply failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      } else {
        result = { ok: true, format, appliedToObs: false, note: 'Preference saved.' };
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** Displays OBS can capture for Full Display recording (primary first). */
  router.get('/displays', async (_req, res) => {
    const b = ctx.backend as unknown as {
      listDisplays?: () => Promise<Array<{ id: string; name: string; primary: boolean }>>;
    };
    try {
      res.json({ displays: typeof b.listDisplays === 'function' ? await b.listDisplays() : [] });
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : String(err), displays: [] });
    }
  });

  /**
   * Live preview: a JPEG of exactly what OBS is recording right now (`target=program`, default)
   * or of the webcam input (`target=webcam`). 204 when OBS is offline / no frame.
   */
  router.get('/preview', async (req, res) => {
    // Zero-FPS-tax: never issue an OBS GetSourceScreenshot (GPU readback) during competitive gameplay,
    // even if Studio or a stray browser tab keeps polling.
    if (ctx.gameWatcher.isAnyGameOpen()) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-ZeroFrame-Preview-Paused', 'game_active');
      res.status(204).end();
      return;
    }
    const target = req.query.target === 'webcam' ? 'webcam' : 'program';
    const width = Number(req.query.width) || 640;
    const b = ctx.backend as unknown as {
      getPreviewFrame?: (t: 'program' | 'webcam', w?: number) => Promise<Buffer | null>;
    };
    const frame = typeof b.getPreviewFrame === 'function' ? await b.getPreviewFrame(target, width).catch(() => null) : null;
    res.setHeader('Cache-Control', 'no-store');
    if (!frame) {
      res.status(204).end();
      return;
    }
    res.type('image/jpeg').send(frame);
  });

  let lastQualityPreset: RecordingQualityPreset = 'ultra_light_0fps';

  router.get('/video-settings', async (req, res) => {
    try {
      const q = typeof req.query?.qualityPreset === 'string' ? req.query.qualityPreset : undefined;
      const video = await readNextVideo(ctx.backend);
      const effectivePreset: RecordingQualityPreset =
        video.qualityPreset === 'compact' ||
        video.qualityPreset === 'balanced' ||
        video.qualityPreset === 'high' ||
        video.qualityPreset === 'ultra_light_0fps'
          ? video.qualityPreset
          : (readStoredQualityPreset(video.outputWidth, video.outputHeight, video.fps) ?? lastQualityPreset);
      const estimatePreset: RecordingQualityPreset =
        q === 'compact' || q === 'balanced' || q === 'high' || q === 'ultra_light_0fps' ? q : effectivePreset;
      res.json({
        ...video,
        qualityPreset: effectivePreset,
        estimate: estimateRecordingSize(video.outputWidth, video.outputHeight, video.fps, estimatePreset),
      });
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/video-settings', async (req, res) => {
    try {
      const rawQuality = typeof req.body?.qualityPreset === 'string' ? req.body.qualityPreset : undefined;
      const qualityPreset =
        rawQuality === 'compact' ||
        rawQuality === 'balanced' ||
        rawQuality === 'high' ||
        rawQuality === 'ultra_light_0fps'
          ? rawQuality
          : undefined;

      const b = ctx.backend as unknown as {
        setVideoSettings?: (opts: {
          outputWidth: number;
          outputHeight: number;
          fps: number;
          qualityPreset?: 'compact' | 'balanced' | 'high' | 'ultra_light_0fps';
        }) => Promise<{
          baseWidth: number;
          baseHeight: number;
          outputWidth: number;
          outputHeight: number;
          fps: number;
          qualityPreset?: string;
          deferred?: boolean;
        }>;
      };

      const hasWidth = req.body?.outputWidth !== undefined && req.body?.outputWidth !== null;
      const hasHeight = req.body?.outputHeight !== undefined && req.body?.outputHeight !== null;
      const hasFps = req.body?.fps !== undefined && req.body?.fps !== null;
      const qualityOnly = Boolean(qualityPreset) && !hasWidth && !hasHeight && !hasFps;

      let outputWidth: number;
      let outputHeight: number;
      let fps: number;
      if (qualityOnly) {
        const cur = await readNextVideo(ctx.backend);
        outputWidth = cur.outputWidth;
        outputHeight = cur.outputHeight;
        fps = qualityPreset === 'ultra_light_0fps' ? 60 : cur.fps;
      } else {
        outputWidth = Math.round(Number(req.body?.outputWidth));
        outputHeight = Math.round(Number(req.body?.outputHeight));
        fps = Math.round(Number(req.body?.fps));
      }

      if (
        !Number.isFinite(outputWidth) ||
        outputWidth < 640 ||
        outputWidth > 7680 ||
        !Number.isFinite(outputHeight) ||
        outputHeight < 360 ||
        outputHeight > 4320 ||
        !Number.isFinite(fps) ||
        fps < 15 ||
        fps > 240 ||
        // No encoder keeps up with more than 4K at 240 (= 8K at 60).
        outputWidth * outputHeight * fps > 3840 * 2160 * 240
      ) {
        res.status(400).json({ error: 'Invalid resolution or FPS value.' });
        return;
      }

      if (typeof b.setVideoSettings !== 'function') {
        res.status(501).json({ error: 'Active capture backend does not support video settings.' });
        return;
      }

      // Only the size or frame rate changes: keep the quality that is set, with its bitrate for the new size.
      let keep: RecordingQualityPreset | null = null;
      if (!qualityPreset) {
        const cur = await readNextVideo(ctx.backend);
        keep =
          (cur.qualityPreset as RecordingQualityPreset | undefined) ??
          readStoredQualityPreset(cur.outputWidth, cur.outputHeight, cur.fps);
        // Ultra-Light has no bitrate to adapt, and applying it again would force 60 fps.
        if (keep === 'ultra_light_0fps') keep = null;
      }
      const video = await b.setVideoSettings({ outputWidth, outputHeight, fps, qualityPreset: qualityPreset ?? keep ?? undefined });
      lastQualityPreset = qualityPreset ?? keep ?? lastQualityPreset;
      ctx.sse.broadcast('status.changed', { status: await ctx.backend.getStatus() });
      const estimate = estimateRecordingSize(
        video.outputWidth,
        video.outputHeight,
        video.fps,
        qualityPreset ?? lastQualityPreset,
      );
      res.json({ ok: true, video: { ...video, estimate }, estimate });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/rehook', async (_req, res) => {
    try {
      const backendStatus = await ctx.backend.getStatus();
      const game = ctx.gameWatcher.getStatus().activeGame ?? backendStatus.game;
      const result = await ctx.backend.rebindActiveGameCapture?.(game);
      const rebound = Boolean(result?.rebound);
      const switchedToWgc = Boolean(result?.switchedToWgc);
      const reason = result?.reason ?? 'Re-hook not supported by backend.';
      ctx.recordTriggerDecision({
        source: 'manual_f9',
        game,
        event: 'rehook_requested',
        decision: rebound ? 'triggered' : 'failed',
        reason,
        detail: { rebound, switchedToWgc, trigger: 'api_rehook' },
      });
      res.json({ ok: rebound, rebound, switchedToWgc, reason });
    } catch (err) {
      res.status(500).json({
        ok: false,
        rebound: false,
        switchedToWgc: false,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  });

  router.get('/match-detector', (_req, res) => {
    res.json({ matchDetector: ctx.matchDetector.getStatus() });
  });

  router.post('/match-detector', async (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    const md = ctx.matchDetector.setEnabled(enabled);
    if (enabled && md.liveOcrEnabled && ctx.db.getSettings().mode === 'full_match' && md.state !== 'in_match') {
      await ctx.runExclusive(async () => {
        if (!ctx.activeMatchId && !ctx.isManualCaptureOwned()) await ctx.returnToStandby();
      });
    }
    res.json({ matchDetector: md });
  });

  router.post('/save-replay', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        reason?: string;
        title?: string;
        pin?: boolean;
        trimSec?: number;
      };
      const status = await ctx.backend.getStatus();
      // During active full-match recording with no replay buffer, never drop F8 — store a durable pending highlight bookmark!
      if (status.recordingActive && !status.replayBufferActive) {
        const session = await ctx.ensureActiveSession();
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const offsetSec =
          ctx.activeMatchId && ctx.activeMatchStartedMs
            ? Number(Math.max(0, (nowMs - ctx.activeMatchStartedMs) / 1000).toFixed(2))
            : 0;
        const marker = ctx.db.createMarker({
          clip_id: null,
          session_id: session.id,
          match_id: ctx.activeMatchId,
          timestamp_sec: offsetSec,
          occurred_at: nowIso,
          kind: 'bookmark',
          label: body.title?.trim() || 'Saved moment',
          confidence: 1.0,
          source: 'manual',
        });
        ctx.sse.broadcast('bookmark.created', { marker, clip: null });
        ctx.queueAlerts.notifyCaptureFeedback({
          kind: 'clip_saved',
          chimeStyle: 'clip_saved',
          game: status.game,
          title: `ZeroFrame — Highlight Marked${hotkeyTag(ctx.db.getSettings(), 'hotkeyClip')}`,
          body: 'Highlight marked in active match recording.',
        });
        res.status(200).json({
          ok: true,
          fallback: 'highlight_bookmark',
          message: 'Highlight marked in active match recording',
          marker,
        });
        return;
      }

      const result = await ctx.saveAndPersistReplay({
        reason: body.reason ?? 'manual_f8',
        title: body.title,
        pin: body.pin ?? true,
        trimSec: body.trimSec,
      });
      res.json(result);
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      const status = typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
      const payload: { error: string; code?: string } = {
        error: err instanceof Error ? err.message : String(err),
      };
      if (typeof e?.code === 'string' && e.code) {
        payload.code = e.code;
      }
      res.status(status).json(payload);
    }
  });

  router.post('/bookmark', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        clipId?: string;
        timestampSec?: number;
        label?: string;
        saveReplay?: boolean;
      };

      const session = await ctx.ensureActiveSession();
      const status = await ctx.backend.getStatus();
      let clip = body.clipId ? ctx.db.getClip(body.clipId) : null;

      // In live full-match recording with no explicit clipId, store as pending live marker with wall-clock `occurred_at`
      // so it binds accurately to the in-progress segment on flush (instead of landing 5 min early on a stale segment!)
      const isLiveFullMatch =
        !clip &&
        !body.saveReplay &&
        (status.mode === 'full_match' || status.mode === 'session_continuous') &&
        status.recordingActive &&
        !status.replayBufferActive;

      if (!clip && body.saveReplay) {
        const saved = await ctx.saveAndPersistReplay({
          reason: 'bookmark_f10',
          title: body.label || 'Bookmarked Replay',
          pin: true,
        });
        clip = saved.clip;
      } else if (!clip && !isLiveFullMatch) {
        const recent = ctx.db.listClips({ sessionId: session.id, limit: 1 });
        const candidate = recent[0] ?? null;
        if (!status.recordingActive) {
          // Nothing is recording: only the clip that was just finished can be meant, never one from hours ago.
          const createdMs = candidate ? Date.parse(candidate.created_at) : NaN;
          const isRecent = Number.isFinite(createdMs) && Date.now() - createdMs <= 120_000;
          if (!isRecent) {
            ctx.queueAlerts.notifyCaptureFeedback({
              kind: 'capture_warning',
              chimeStyle: 'warning',
              game: status.game,
              title: `ZeroFrame — No Recent Clip${hotkeyTag(ctx.db.getSettings(), 'hotkeyBookmark')}`,
              body:
                status.mode === 'competitive_replay'
                  ? clipKeyHint(ctx)
                  : 'Nothing is being recorded right now, so there is nothing to mark.',
            });
            res.status(200).json({
              ok: true,
              pending: true,
              message:
                status.mode === 'competitive_replay'
                  ? clipKeyHint(ctx)
                  : 'Nothing is being recorded right now',
            });
            return;
          }
          clip = candidate;
        } else {
          clip = candidate;
        }
      }

      // Protect bookmarked footage from auto-purge
      if (clip && !clip.pinned) {
        clip = ctx.db.updateClip(clip.id, { pinned: true });
      }

      const timestampSec =
        body.timestampSec !== undefined && Number.isFinite(Number(body.timestampSec))
          ? Number(body.timestampSec)
          : clip
            ? Math.max(0, Number((clip.duration_sec - 5).toFixed(2)))
            : 0;

      const marker = ctx.db.createMarker({
        clip_id: clip?.id ?? null,
        session_id: session.id,
        match_id: clip?.match_id ?? ctx.activeMatchId,
        timestamp_sec: timestampSec,
        occurred_at: isLiveFullMatch ? new Date().toISOString() : null,
        kind: 'bookmark',
        label: body.label?.trim() || 'Bookmark',
        confidence: 1.0,
        source: 'manual',
      });

      ctx.sse.broadcast('bookmark.created', { marker, clip });
      ctx.queueAlerts.notifyCaptureFeedback({
        kind: 'clip_saved',
        chimeStyle: 'clip_saved',
        game: status.game,
        title: `ZeroFrame — Bookmark Dropped${hotkeyTag(ctx.db.getSettings(), 'hotkeyBookmark')}`,
        body: marker.label,
      });
      res.status(201).json({ marker, clip });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/hype-event', async (req, res) => {
    const body = (req.body ?? {}) as {
      kind?: 'hype' | 'laugh' | 'rage';
      peakDb?: number;
      baselineDb?: number;
      deltaDb?: number;
      durationMs?: number;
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
    };

    const peakDb = Number(body.peakDb ?? -10);
    const baselineDb = Number(body.baselineDb ?? -26);
    const deltaDb = Number(body.deltaDb ?? peakDb - baselineDb);
    const durationMs = Number(body.durationMs ?? 150);

    if (!Number.isFinite(deltaDb) || !Number.isFinite(durationMs)) {
      res.status(400).json({ error: 'Invalid hype event metrics.' });
      return;
    }

    const kind = body.kind === 'laugh' || body.kind === 'rage' ? body.kind : 'hype';

    // Never auto-clip off-game desktop yapping!
    // 1) In full_match mode, vocal hype ONLY drops markers during an active recording (never starts OBS Replay Buffer).
    // 2) On live OBS, vocal hype is suppressed whenever no protected game is active and no recording is running.
    const curStatus = await ctx.backend.getStatus();
    if (curStatus.mode === 'full_match' && !curStatus.recordingActive) {
      res.status(200).json({
        accepted: false,
        action: 'ignored_not_recording',
        kind,
        aftermathSec: 0,
        cooldownRemainingSec: 0,
        mergedCount: 0,
      });
      return;
    }
    if (
      curStatus.backendType === 'obs' &&
      !ctx.gameWatcher.isGameActive() &&
      !curStatus.recordingActive
    ) {
      res.status(200).json({
        accepted: false,
        action: 'ignored_no_game_active',
        kind,
        aftermathSec: 0,
        cooldownRemainingSec: 0,
        mergedCount: 0,
      });
      return;
    }

    const result =
      curStatus.mode === 'full_match' || curStatus.mode === 'session_continuous'
        ? await ctx.recordLiveVocalMarker({
            kind,
            peakDb,
            baselineDb,
            deltaDb,
            durationMs,
            burstCount: body.burstCount !== undefined ? Number(body.burstCount) : undefined,
            clipRatio: body.clipRatio !== undefined ? Number(body.clipRatio) : undefined,
            confidence: body.confidence !== undefined ? Number(body.confidence) : undefined,
            source: body.source ?? 'mic_hype',
            game: body.game,
            timestamp: body.timestamp,
            eventStartUtc: body.eventStartUtc,
            peakUtc: body.peakUtc,
            speechAnchorDb: body.speechAnchorDb !== undefined ? Number(body.speechAnchorDb) : undefined,
            intermittency: body.intermittency !== undefined ? Number(body.intermittency) : undefined,
            voicingRatio: body.voicingRatio !== undefined ? Number(body.voicingRatio) : undefined,
            discordCorrelated: body.discordCorrelated,
            discordDeltaDb: body.discordDeltaDb !== undefined ? Number(body.discordDeltaDb) : undefined,
          })
        : ctx.hype.handleEvent({
            kind,
            peakDb,
            baselineDb,
            deltaDb,
            durationMs,
            burstCount: body.burstCount !== undefined ? Number(body.burstCount) : undefined,
            clipRatio: body.clipRatio !== undefined ? Number(body.clipRatio) : undefined,
            confidence: body.confidence !== undefined ? Number(body.confidence) : undefined,
            source: body.source ?? 'mic_hype',
            game: body.game,
            timestamp: body.timestamp,
            eventStartUtc: body.eventStartUtc,
            peakUtc: body.peakUtc,
            speechAnchorDb: body.speechAnchorDb !== undefined ? Number(body.speechAnchorDb) : undefined,
            intermittency: body.intermittency !== undefined ? Number(body.intermittency) : undefined,
            voicingRatio: body.voicingRatio !== undefined ? Number(body.voicingRatio) : undefined,
            discordCorrelated: body.discordCorrelated,
            discordDeltaDb: body.discordDeltaDb !== undefined ? Number(body.discordDeltaDb) : undefined,
          });

    res.status(result.accepted ? 202 : 200).json(result);
  });

  router.post('/game-profile', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        game?: GameId;
        captureMethod?: CaptureMethod;
      };
      if (!body.game || !VALID_GAMES.has(body.game)) {
        res.status(400).json({
          error: "Invalid game. Expected 'overwatch2', 'valorant', 'marvel_rivals', or 'aaa_generic'.",
        });
        return;
      }

      // Another scene in the middle of a recording would film the rest of the match from the wrong source.
      const current = await ctx.backend.getStatus();
      if (current.recordingActive && current.game !== body.game) {
        res.status(409).json({ error: 'A recording is running. Stop it first, then switch to another game.' });
        return;
      }

      const policy = await ctx.backend.switchGameProfile(body.game, body.captureMethod);
      const status = await ctx.backend.getStatus();
      const session = await ctx.ensureActiveSession({ game: body.game });
      status.activeSessionId = session.id;

      res.json({ policy, status });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/stream/start', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        target?: StreamTarget;
        sharedEncoder?: boolean;
        bitrateKbps?: number;
        srtHost?: string;
        srtPort?: number;
        allowExternalSrt?: boolean;
      };
      const settings = ctx.db.getSettings();
      const target = body.target ?? settings.streamTarget;
      let resolvedSrtHost = body.srtHost ?? settings.lanSrtHost;
      const resolvedSrtPort = Math.round(Number(body.srtPort ?? settings.lanSrtPort));

      if (target === 'lan_srt') {
        const hostCheck = validateSrtHost(resolvedSrtHost, {
          allowExternal: Boolean(body.allowExternalSrt),
        });
        if (!hostCheck.ok) {
          res.status(400).json({ error: hostCheck.error });
          return;
        }
        resolvedSrtHost = hostCheck.host;
        if (!Number.isFinite(resolvedSrtPort) || resolvedSrtPort < 1 || resolvedSrtPort > 65535) {
          res.status(400).json({ error: 'srtPort must be an integer between 1 and 65535.' });
          return;
        }
      }

      const status = await ctx.backend.startStream({
        target,
        sharedEncoder: body.sharedEncoder,
        bitrateKbps: body.bitrateKbps ?? settings.lanSrtBitrateKbps,
        srtHost: resolvedSrtHost,
        srtPort: resolvedSrtPort,
        allowExternalSrt: Boolean(body.allowExternalSrt),
      });
      res.json({ status });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/stream/stop', async (_req, res) => {
    try {
      const status = await ctx.backend.stopStream();
      res.json({ status });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // 1-Click Stream + Record: one NVENC session feeds both outputs (no dual-encode GPU tax).
  router.post('/stream-and-record/start', async (req, res) => {
    await ctx.runExclusive(() => startStreamAndRecord(req, res));
  });

  const startStreamAndRecord = async (req: Request, res: Response): Promise<void> => {
    try {
      const body = (req.body ?? {}) as { target?: StreamTarget; bitrateKbps?: number };
      const settings = ctx.db.getSettings();
      const target = body.target ?? settings.streamTarget;
      const obs = ctx.backend as unknown as {
        shareStreamEncoderForRecording?: () => Promise<boolean>;
      };

      const before = await ctx.backend.getStatus();
      ctx.clearManualStopForCurrentSession();
      let sharedEncoder = false;
      if (before.connected && typeof obs.shareStreamEncoderForRecording === 'function') {
        // Must happen while neither output runs; best-effort (falls back to dual encode).
        sharedEncoder = await obs.shareStreamEncoderForRecording().catch(() => false);
      }

      let afterStream = before;
      if (!before.streamingActive) {
        afterStream = await ctx.backend.startStream({
          target,
          sharedEncoder,
          bitrateKbps: body.bitrateKbps ?? settings.lanSrtBitrateKbps,
        });
      }
      let afterRecord = afterStream;
      if (!afterStream.recordingActive) {
        afterRecord = await ctx.backend.setMode('full_match'); // StartRecord
      }
      const final = await ctx.backend.getStatus().catch(() => afterRecord);
      if (!before.recordingActive && final.recordingActive) {
        await ctx.beginManualMatch(ctx.gameWatcher.getStatus().activeGame ?? final.game);
      }
      res.json({
        ok: true,
        streamingActive: Boolean(final.streamingActive),
        recordingActive: Boolean(final.recordingActive),
        sharedEncoder,
        status: final,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.post('/stream-and-record/stop', async (_req, res) => {
    await ctx.runExclusive(() => stopStreamAndRecord(res));
  });

  const stopStreamAndRecord = async (res: Response): Promise<void> => {
    try {
      const obs = ctx.backend as unknown as { restoreRecordingEncoder?: () => Promise<void> };
      let streamError: string | null = null;
      try {
        await ctx.backend.stopStream();
      } catch (err) {
        streamError = err instanceof Error ? err.message : String(err);
      }
      let recordError: string | null = null;
      try {
        await ctx.backend.stopFullMatch(); // StopRecord (re-arms replay buffer)
      } catch (err) {
        recordError = err instanceof Error ? err.message : String(err);
      }
      if (ctx.gameWatcher.isGameActive()) {
        ctx.markManualStopForCurrentSession();
      }
      if (typeof obs.restoreRecordingEncoder === 'function') {
        await obs.restoreRecordingEncoder().catch(() => {});
      }
      const final = await ctx.backend.getStatus();
      if (!final.recordingActive) ctx.endActiveMatch();
      const ok = !streamError && !recordError;
      res.status(ok ? 200 : 500).json({
        ok,
        streamingActive: Boolean(final.streamingActive),
        recordingActive: Boolean(final.recordingActive),
        ...(streamError ? { streamError } : {}),
        ...(recordError ? { recordError } : {}),
        status: final,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.get('/game-watcher', (_req, res) => {
    res.json(ctx.gameWatcher.getStatus());
  });

  router.post('/game-watcher/toggle', (req, res) => {
    const body = (req.body ?? {}) as {
      enabled?: boolean;
      autoScanOnExit?: boolean;
      startPolling?: boolean;
    };
    const status = ctx.gameWatcher.toggle({
      enabled: body.enabled,
      autoScanOnExit: body.autoScanOnExit,
      startPolling: body.startPolling,
    });
    ctx.db.updateSettings({
      gameWatcherEnabled: status.enabled,
      autoScanOnExit: status.autoScanOnExit,
    });
    res.json({ ...status, watcher: status });
  });

  return router;
}
