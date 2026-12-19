import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import { isLibraryReadOnly } from '../paths.js';
import { estimateRecordingSize, type RecordingQualityPreset } from '../capture/recordingSize.js';
import { validateSrtHost } from '../services/security.js';
import type {
  CaptureMethod,
  CaptureMode,
  GameId,
  RecordingFormat,
  RecordingFormatResult,
  StreamTarget,
} from '../types.js';

const VALID_MODES = new Set<CaptureMode>(['competitive_replay', 'full_match', 'session_continuous']);
const VALID_GAMES = new Set<GameId>(['overwatch2', 'valorant', 'the_finals', 'marvel_rivals', 'aaa_generic']);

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
      } else if (body.mode && VALID_MODES.has(body.mode)) {
        nextMode = body.mode;
      } else {
        res.status(400).json({
          error:
            "Invalid mode. Expected 'competitive_replay', 'full_match', 'session_continuous', or { toggle: true }.",
        });
        return;
      }

      const mdStatus = ctx.matchDetector.getStatus();
      let status;
      if (nextMode === 'full_match' && mdStatus.running && mdStatus.enabled && mdStatus.state !== 'in_match') {
        // Smart Full-Match mode: stay in 0%-GPU standby while in menu/queue/practice range until match starts!
        const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
        if (typeof standby.enterIdleStandby === 'function') {
          await standby.enterIdleStandby();
        }
        status = await ctx.backend.getStatus();
        status.mode = 'full_match';
      } else if (nextMode === 'session_continuous' && !ctx.gameWatcher.isGameActive()) {
        // Continuous Session mode: stay in 0%-GPU idle standby until a supported game launches, then record continuously until game exit
        const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
        if (typeof standby.enterIdleStandby === 'function') {
          await standby.enterIdleStandby();
        }
        status = await ctx.backend.getStatus();
        status.mode = 'session_continuous';
      } else {
        status = await ctx.backend.setMode(nextMode);
      }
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
            title: 'ZeroFrame — Recording Started (F9)',
            body: `Capturing ${status.game} (${nextMode}).`,
          });
        } else {
          ctx.queueAlerts.notifyCaptureFeedback({
            kind: 'recording_stopped',
            chimeStyle: 'rec_stop',
            game: status.game,
            title: 'ZeroFrame — Replay Buffer Armed (F9)',
            body: 'Continuous recording stopped; press F8 anytime to save last 2 minutes.',
          });
        }
      }

      res.json({ mode: nextMode, status, session });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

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
    if (ctx.gameWatcher.isGameActive()) {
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

  router.get('/video-settings', async (_req, res) => {
    try {
      const b = ctx.backend as unknown as {
        getVideoSettings?: () => Promise<{
          baseWidth: number;
          baseHeight: number;
          outputWidth: number;
          outputHeight: number;
          fps: number;
        }>;
      };
      const q = typeof _req.query?.qualityPreset === 'string' ? _req.query.qualityPreset : undefined;
      const preset: RecordingQualityPreset =
        q === 'compact' || q === 'balanced' || q === 'high' || q === 'ultra_light_0fps' ? q : 'balanced';
      const video =
        typeof b.getVideoSettings !== 'function'
          ? { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fps: 60 }
          : await b.getVideoSettings();
      res.json({
        ...video,
        estimate: estimateRecordingSize(video.outputWidth, video.outputHeight, video.fps, preset),
      });
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/video-settings', async (req, res) => {
    try {
      const outputWidth = Math.round(Number(req.body?.outputWidth));
      const outputHeight = Math.round(Number(req.body?.outputHeight));
      const fps = Math.round(Number(req.body?.fps));

      if (
        !Number.isFinite(outputWidth) ||
        outputWidth < 640 ||
        outputWidth > 3840 ||
        !Number.isFinite(outputHeight) ||
        outputHeight < 360 ||
        outputHeight > 2160 ||
        !Number.isFinite(fps) ||
        fps < 15 ||
        fps > 240
      ) {
        res.status(400).json({ error: 'Invalid resolution or FPS value.' });
        return;
      }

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
        }>;
      };
      if (typeof b.setVideoSettings !== 'function') {
        res.status(501).json({ error: 'Active capture backend does not support video settings.' });
        return;
      }

      const video = await b.setVideoSettings({ outputWidth, outputHeight, fps, qualityPreset });
      ctx.sse.broadcast('status.changed', { status: await ctx.backend.getStatus() });
      const estimate = estimateRecordingSize(
        video.outputWidth,
        video.outputHeight,
        video.fps,
        qualityPreset ?? 'balanced',
      );
      res.json({ ok: true, video: { ...video, estimate }, estimate });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/match-detector', (_req, res) => {
    res.json({ matchDetector: ctx.matchDetector.getStatus() });
  });

  router.post('/match-detector', async (req, res) => {
    const enabled = Boolean(req.body?.enabled);
    const md = ctx.matchDetector.setEnabled(enabled);
    if (enabled && ctx.db.getSettings().mode === 'full_match' && md.state !== 'in_match') {
      const standby = ctx.backend as unknown as { enterIdleStandby?: () => Promise<void> };
      if (typeof standby.enterIdleStandby === 'function') {
        await standby.enterIdleStandby();
      }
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
      const result = await ctx.saveAndPersistReplay({
        reason: body.reason ?? 'manual_f8',
        title: body.title,
        pin: body.pin ?? true,
        trimSec: body.trimSec,
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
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
        clip = recent[0] ?? null;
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
        label: body.label?.trim() || 'F10 Bookmark',
        confidence: 1.0,
        source: 'manual',
      });

      ctx.sse.broadcast('bookmark.created', { marker, clip });
      ctx.queueAlerts.notifyCaptureFeedback({
        kind: 'clip_saved',
        chimeStyle: 'clip_saved',
        game: status.game,
        title: 'ZeroFrame — Bookmark Dropped (F10)',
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
    try {
      const body = (req.body ?? {}) as { target?: StreamTarget; bitrateKbps?: number };
      const settings = ctx.db.getSettings();
      const target = body.target ?? settings.streamTarget;
      const obs = ctx.backend as unknown as {
        shareStreamEncoderForRecording?: () => Promise<boolean>;
      };

      const before = await ctx.backend.getStatus();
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
  });

  router.post('/stream-and-record/stop', async (_req, res) => {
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
      if (typeof obs.restoreRecordingEncoder === 'function') {
        await obs.restoreRecordingEncoder().catch(() => {});
      }
      const final = await ctx.backend.getStatus();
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
  });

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
