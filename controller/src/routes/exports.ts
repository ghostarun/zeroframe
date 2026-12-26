import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import { getOutputRoot } from '../paths.js';
import { computeSmartDiscordEncodePlan } from '../services/exporter.js';
import { isPathInsideRoot } from '../services/security.js';
import { isAudioMixPresetId, parseMicCleanupOptions } from '../services/audioCleanup.js';
import { parseWebcamOverlayRequest } from '../services/webcamComposite.js';
import { VALID_MONTAGE_PRESETS } from '../services/montage.js';
import { musicDir, musicFile } from './reelMusic.js';
import { streamFileWithRange } from './media.js';
import type {
  AudioMixConfig,
  ExportPreset,
  MontagePreset,
  MontageSegmentInput,
} from '../types.js';

const VALID_PRESETS = new Set<ExportPreset>([
  'fast_trim',
  'exact_trim',
  'discord_10mb',
  'discord_25mb',
  'discord_50mb',
  'shorts_9x16',
]);

export function createExportsRouter(ctx: ControllerContext): Router {
  const router = Router();

  const handlePlan = (req: import('express').Request, res: import('express').Response) => {
    const src = req.method === 'GET' ? req.query : (req.body ?? {});
    const durationSec = Number(src.durationSec ?? 30);
    const targetMb = Number(src.targetMb ?? 10);
    const audioKbps = src.audioKbps !== undefined ? Number(src.audioKbps) : undefined;
    const sourceWidth = src.sourceWidth !== undefined ? Number(src.sourceWidth) : 1920;
    const sourceHeight = src.sourceHeight !== undefined ? Number(src.sourceHeight) : 1080;
    const sourceFps = src.sourceFps !== undefined ? Number(src.sourceFps) : 60;

    if (!Number.isFinite(durationSec) || durationSec <= 0 || !Number.isFinite(targetMb) || targetMb <= 0) {
      res.status(400).json({ error: 'Positive durationSec and targetMb are required.' });
      return;
    }

    const plan = computeSmartDiscordEncodePlan({
      durationSec,
      targetMb,
      audioKbps,
      sourceWidth,
      sourceHeight,
      sourceFps,
    });
    res.json(plan);
  };

  router.post('/plan', handlePlan);
  router.get('/plan', handlePlan);

  router.post('/preview-command', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        clipId?: string;
        preset?: ExportPreset;
        startSec?: number;
        endSec?: number;
        targetMb?: number;
        audioMix?: AudioMixConfig;
        killfeedZoom?: boolean;
        hudRemix?: boolean;
        watermarkText?: string;
        micCleanup?: unknown;
        audioPreset?: unknown;
        webcamOverlay?: unknown;
      };
      if (!body.clipId) {
        res.status(400).json({ error: 'clipId is required.' });
        return;
      }
      if (!body.preset || !VALID_PRESETS.has(body.preset)) {
        res.status(400).json({
          error:
            "Invalid preset. Expected 'fast_trim', 'exact_trim', 'discord_10mb', 'discord_25mb', 'discord_50mb', or 'shorts_9x16'.",
        });
        return;
      }
      const clip = ctx.db.getClip(body.clipId, false);
      if (!clip) {
        res.status(404).json({ error: `Clip not found: ${body.clipId}` });
        return;
      }
      const preview = await ctx.exporter.previewExportCommand(clip, {
        preset: body.preset,
        startSec: body.startSec,
        endSec: body.endSec,
        targetMb: body.targetMb,
        audioMix: body.audioMix,
        killfeedZoom: body.killfeedZoom,
        hudRemix: body.hudRemix,
        watermarkText: typeof body.watermarkText === 'string' ? body.watermarkText : undefined,
        micCleanup: body.micCleanup !== undefined ? parseMicCleanupOptions(body.micCleanup) : undefined,
        audioPreset: isAudioMixPresetId(body.audioPreset) ? body.audioPreset : undefined,
        webcamOverlay: parseWebcamOverlayRequest(body.webcamOverlay),
      });
      res.json(preview);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  const handleMontagePlan = async (
    req: import('express').Request,
    res: import('express').Response,
  ) => {
    try {
      let segments: MontageSegmentInput[] | undefined;
      let preset: MontagePreset;
      let crossfade: boolean;
      let crossfadeDurationSec: number | undefined;
      let title: string | undefined;
      let audioMix: AudioMixConfig | undefined;

      if (req.method === 'GET') {
        preset = (String(req.query.preset || 'youtube_1080p60') as MontagePreset);
        crossfade =
          req.query.crossfade === 'true' ||
          req.query.crossfade === '1';
        crossfadeDurationSec =
          req.query.crossfadeDurationSec !== undefined
            ? Number(req.query.crossfadeDurationSec)
            : undefined;
        title = req.query.title ? String(req.query.title) : undefined;

        if (typeof req.query.segments === 'string' && req.query.segments.trim()) {
          try {
            segments = JSON.parse(req.query.segments) as MontageSegmentInput[];
          } catch {
            res.status(400).json({ error: 'Invalid JSON in segments query parameter.' });
            return;
          }
        } else {
          // Convenience GET mode: auto-derive deduplicated highlight segments from library markers (ZF-10)
          const clips = ctx.db.listClips({ limit: 50 });
          const autoSegments: MontageSegmentInput[] = [];
          for (const clip of clips) {
            const dur = Math.max(1, clip.duration_sec || 60);
            const markers = [...(clip.markers ?? [])]
              .filter((m) => m.kind === 'multikill' || m.kind === 'hype' || m.kind === 'kill')
              .sort((a, b) => a.timestamp_sec - b.timestamp_sec || (a.kind === 'multikill' ? -1 : 1));
            const clipSegs: Array<MontageSegmentInput & { priority: number }> = [];
            for (const m of markers) {
              const startSec = Math.max(0, Number((m.timestamp_sec - 4).toFixed(2)));
              const endSec = Math.min(dur, Number((m.timestamp_sec + 3).toFixed(2)));
              if (endSec - startSec < 0.5) continue;
              const priority = m.kind === 'multikill' ? 3 : m.kind === 'hype' ? 2 : 1;
              const prev = clipSegs[clipSegs.length - 1];
              if (prev && startSec <= prev.endSec + 1.0) {
                prev.endSec = Math.max(prev.endSec, endSec);
                if (priority > prev.priority) {
                  prev.label = m.label;
                  prev.priority = priority;
                }
              } else {
                clipSegs.push({
                  clipId: clip.id,
                  startSec,
                  endSec,
                  label: m.label,
                  priority,
                });
              }
            }
            for (const { priority: _p, ...seg } of clipSegs) {
              autoSegments.push(seg);
            }
          }
          if (autoSegments.length > 0) {
            segments = autoSegments;
          } else {
            res.status(400).json({ error: 'segments array is required.' });
            return;
          }
        }
      } else {
        const body = (req.body ?? {}) as {
          title?: string;
          segments?: MontageSegmentInput[];
          preset?: MontagePreset;
          crossfade?: boolean;
          crossfadeDurationSec?: number;
          audioMix?: AudioMixConfig;
        };
        segments = body.segments;
        preset = (body.preset ?? 'youtube_1080p60') as MontagePreset;
        crossfade = Boolean(body.crossfade);
        crossfadeDurationSec = body.crossfadeDurationSec;
        title = body.title;
        audioMix = body.audioMix;
      }

      if (!VALID_MONTAGE_PRESETS.has(preset)) {
        res.status(400).json({
          error:
            "Invalid montage preset. Expected 'youtube_1080p60', 'discord_10mb', 'discord_25mb', or 'shorts_9x16'.",
        });
        return;
      }
      if (!Array.isArray(segments) || segments.length === 0) {
        res.status(400).json({ error: 'segments must be a non-empty array of highlight segments.' });
        return;
      }

      const result = await ctx.montage.planMontage({
        title,
        segments,
        preset,
        crossfade,
        crossfadeDurationSec,
        audioMix,
      });
      res.json(result);
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };

  router.get('/montage/plan', handleMontagePlan);
  router.post('/montage/plan', handleMontagePlan);

  router.post('/montage', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        title?: string;
        titleText?: string;
        music?: { id?: string; volume?: number; game?: number };
        segments?: MontageSegmentInput[];
        preset?: MontagePreset;
        crossfade?: boolean;
        crossfadeDurationSec?: number;
        audioMix?: AudioMixConfig;
        dryRun?: boolean;
      };

      const preset = (body.preset ?? 'youtube_1080p60') as MontagePreset;
      if (!VALID_MONTAGE_PRESETS.has(preset)) {
        res.status(400).json({
          error:
            "Invalid montage preset. Expected 'youtube_1080p60', 'discord_10mb', 'discord_25mb', or 'shorts_9x16'.",
        });
        return;
      }
      if (!Array.isArray(body.segments) || body.segments.length === 0) {
        res.status(400).json({ error: 'segments must be a non-empty array of highlight segments.' });
        return;
      }

      const song = body.music?.id ? musicFile(musicDir(ctx), body.music.id) : null;
      if (body.music?.id && !song) {
        res.status(400).json({ error: 'The song is no longer there. Choose another one.' });
        return;
      }
      const level = (v: unknown, d: number) => (Number.isFinite(Number(v ?? NaN)) ? Math.min(1, Math.max(0, Number(v))) : d);

      const result = await ctx.montage.createMontageExport({
        title: body.title,
        titleText: typeof body.titleText === 'string' ? body.titleText : undefined,
        music: song ? { file: song, volume: level(body.music!.volume, 0.5), game: level(body.music!.game, 0.6) } : undefined,
        segments: body.segments,
        preset,
        crossfade: Boolean(body.crossfade),
        crossfadeDurationSec: body.crossfadeDurationSec,
        audioMix: body.audioMix,
        dryRun: body.dryRun,
      });

      res.status(201).json({
        export: result.exportRecord,
        plan: result.plan,
        segments: result.segments,
        ffmpegAvailable: result.ffmpegAvailable,
      });
    } catch (err) {
      const status = (err as Error & { statusCode?: number }).statusCode ?? 400;
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/', (req, res) => {
    const clipId = req.query.clipId ? String(req.query.clipId) : undefined;
    const exportsList = ctx.db.listExports({ clipId }).map((record) => {
      const clip = ctx.db.getClip(record.clip_id, false);
      return {
        ...record,
        progress_pct: ctx.exporter.getExportProgress(record.id),
        file_available: record.status === 'completed' && fs.existsSync(record.output_path),
        clip_title: clip?.title ?? null,
        game: clip?.game ?? null,
        map_name: (clip?.match_id && ctx.db.getMatch(clip.match_id)?.map_name) || null,
      };
    });
    res.json({ exports: exportsList });
  });

  router.post('/', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        clipId?: string;
        preset?: ExportPreset;
        startSec?: number;
        endSec?: number;
        targetMb?: number;
        audioMix?: AudioMixConfig;
        killfeedZoom?: boolean;
        hudRemix?: boolean;
        watermarkText?: string;
        micCleanup?: unknown;
        audioPreset?: unknown;
        webcamOverlay?: unknown;
        dryRun?: boolean;
      };

      if (!body.clipId) {
        res.status(400).json({ error: 'clipId is required.' });
        return;
      }
      if (!body.preset || !VALID_PRESETS.has(body.preset)) {
        res.status(400).json({
          error:
            "Invalid preset. Expected 'fast_trim', 'exact_trim', 'discord_10mb', 'discord_25mb', 'discord_50mb', or 'shorts_9x16'.",
        });
        return;
      }

      const clip = ctx.db.getClip(body.clipId, false);
      if (!clip) {
        res.status(404).json({ error: `Clip not found: ${body.clipId}` });
        return;
      }
      if (body.endSec !== undefined && !(Number(body.endSec) > Math.max(0, Number(body.startSec ?? 0)))) {
        res.status(400).json({ error: 'The end has to be after the start. Choose the part again.' });
        return;
      }

      const { exportRecord, plan, ffmpegAvailable } = await ctx.exporter.createExportJob(clip, {
        clipId: clip.id,
        preset: body.preset,
        startSec: body.startSec,
        endSec: body.endSec,
        targetMb: body.targetMb,
        audioMix: body.audioMix,
        killfeedZoom: body.killfeedZoom,
        hudRemix: body.hudRemix,
        watermarkText: typeof body.watermarkText === 'string' ? body.watermarkText : undefined,
        micCleanup: body.micCleanup !== undefined ? parseMicCleanupOptions(body.micCleanup) : undefined,
        audioPreset: isAudioMixPresetId(body.audioPreset) ? body.audioPreset : undefined,
        webcamOverlay: parseWebcamOverlayRequest(body.webcamOverlay),
        dryRun: body.dryRun,
      });

      res.status(201).json({ export: exportRecord, plan, ffmpegAvailable });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/:id', (req, res) => {
    const record = ctx.db.getExport(req.params.id);
    if (!record) {
      res.status(404).json({ error: `Export not found: ${req.params.id}` });
      return;
    }
    res.json({ export: { ...record, progress_pct: ctx.exporter.getExportProgress(record.id) } });
  });

  // Stops FFmpeg and removes the unfinished file. The entry stays, marked as cancelled.
  router.post('/:id/cancel', async (req, res) => {
    if (!ctx.db.getExport(req.params.id)) {
      res.status(404).json({ error: `Export not found: ${req.params.id}` });
      return;
    }
    const cancelled = await ctx.exporter.cancelExport(req.params.id);
    res.json({ cancelled, export: ctx.db.getExport(req.params.id) });
  });

  // Deletes the exported file and its entry. The recording it was made from is never touched.
  router.delete('/:id', (req, res) => {
    const record = ctx.db.getExport(req.params.id);
    if (!record) {
      res.status(404).json({ error: `Export not found: ${req.params.id}` });
      return;
    }
    if (record.status === 'running') {
      res.status(409).json({ error: 'This export is still running. Cancel it first.' });
      return;
    }
    const exportsDir = path.join(getOutputRoot(ctx.db.getSettings().clipsDir), 'exports');
    const filePath = path.resolve(record.output_path);
    // Tidying up the list never deletes a file, also not one that is there again.
    if (req.query.missingOnly === '1' && fs.existsSync(filePath)) {
      res.json({ deleted: false, id: record.id, fileDeleted: false });
      return;
    }
    let fileDeleted = false;
    if (isPathInsideRoot(exportsDir, filePath) && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        fileDeleted = true;
      } catch {
        res.status(409).json({
          error: 'The file is in use. Nothing was deleted. Close the programs that use it and try again.',
        });
        return;
      }
    }
    ctx.db.getRawDatabase().prepare('DELETE FROM exports WHERE id = ?').run(record.id);
    res.json({ deleted: true, id: record.id, fileDeleted });
  });

  router.get('/:id/stream', (req, res) => {
    const record = ctx.db.getExport(req.params.id);
    if (!record) {
      res.status(404).json({ error: `Export not found: ${req.params.id}` });
      return;
    }
    if (record.status !== 'completed') {
      res.status(409).json({ error: `Export is not ready to stream (status: ${record.status}).` });
      return;
    }
    if (!record.output_path || !fs.existsSync(record.output_path)) {
      res.status(404).json({ error: 'Exported video file not yet available on disk.' });
      return;
    }
    streamFileWithRange(req, res, record.output_path, 'video/mp4');
  });

  router.post('/:id/copy-clipboard', async (req, res) => {
    const record = ctx.db.getExport(req.params.id);
    if (!record) {
      res.status(404).json({ error: `Export not found: ${req.params.id}` });
      return;
    }
    if (record.status !== 'completed') {
      res.status(409).json({
        copied: false,
        error: `Export is not ready to copy (status: ${record.status}).`,
      });
      return;
    }
    try {
      const result = await ctx.exporter.copyExportToClipboard(record);
      res.json(result);
    } catch (err) {
      res.status(400).json({
        copied: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return router;
}
