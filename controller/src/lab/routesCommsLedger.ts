import path from 'node:path';
import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import {
  buildAutoBleepFfmpegArgs,
  buildKaraokeAssSubtitle,
  CommsPrivacyError,
  countTranscripts,
  detectProfanityWindows,
  detectWhisperRuntime,
  ingestTranscriptSegments,
  listClipTranscripts,
  purgeDiscordTranscripts,
  runOfflineTranscription,
  searchComms,
  type TranscriptSegmentInput,
  type TranscriptTrackKind,
} from './commsBrain.js';
import { ensureLabSchema } from './labDb.js';
import { LabJobError, runIdleLabJob } from './labJobRunner.js';
import {
  buildGroundedFacts,
  buildLocalLlmNarrationPrompt,
  listTeamfights,
  persistTeamfights,
  segmentMatchTeamfights,
  type LedgerMarker,
  type LedgerSonarEvent,
  type LedgerTranscript,
} from './teamfightLedger.js';

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function createCommsLedgerLabRouter(ctx: ControllerContext): Router {
  const router = Router();

  router.get('/comms/status', async (_req, res) => {
    try {
      const runtime = await detectWhisperRuntime();
      res.json({
        runtime,
        transcriptCount: countTranscripts(ctx.db),
        privacy: {
          defaultTrack: 'mic',
          label: 'Mic-only (Track 4) — Discord Track 3 requires explicit opt-in',
          discordRequiresConsent: true,
          autoPostsExternally: false,
        },
        gameActive: ctx.gameWatcher.isGameActive(),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/comms/transcribe', async (req, res) => {
    try {
      const clipId = str(req.body?.clipId);
      if (!clipId) return res.status(400).json({ error: 'clipId is required' });
      if (ctx.gameWatcher.isGameActive()) {
        return res.status(409).json({ error: 'Game is active — transcription runs idle-only.', deferred: true });
      }
      const clip = ctx.db.getClip(clipId, false);
      if (!clip) return res.status(404).json({ error: 'Clip not found' });
      const consent = req.body?.includeDiscordConsent === true;
      const runtime = await detectWhisperRuntime();
      if (!runtime.available) {
        return res.status(503).json({ error: runtime.message, runtime });
      }
      const kinds: TranscriptTrackKind[] = consent ? ['mic', 'discord'] : ['mic'];
      const results = await runIdleLabJob(ctx, 'comms_transcribe', clipId, async (signal, trackChild) => {
        const out: Array<{ trackKind: TranscriptTrackKind; inserted: number }> = [];
        for (const trackKind of kinds) {
          if (signal.aborted || ctx.gameWatcher.isGameActive()) break;
          const segments = await runOfflineTranscription({
            clipFilePath: clip.file_path,
            trackKind,
            runtime,
            model: str(req.body?.model),
            signal,
            onChild: trackChild,
          });
          const r = ingestTranscriptSegments(ctx.db, {
            clipId,
            matchId: clip.match_id ?? null,
            trackKind,
            includeDiscordConsent: consent,
            segments,
          });
          out.push({ trackKind, inserted: r.inserted });
        }
        return out;
      });
      res.json({ ok: true, results });
    } catch (err) {
      if (err instanceof LabJobError) {
        return res.status(err.status).json({ error: err.message, code: err.code, deferred: true });
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete('/comms/discord', (_req, res) => {
    try {
      const deleted = purgeDiscordTranscripts(ctx.db);
      res.json({ ok: true, deleted });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/comms/ingest', (req, res) => {
    try {
      const clipId = str(req.body?.clipId);
      if (!clipId) return res.status(400).json({ error: 'clipId is required' });
      if (!Array.isArray(req.body?.segments)) return res.status(400).json({ error: 'segments[] is required' });
      const trackKind = (str(req.body?.trackKind) ?? 'mic') as TranscriptTrackKind;
      if (trackKind !== 'mic' && trackKind !== 'discord') {
        return res.status(400).json({ error: "trackKind must be 'mic' or 'discord'" });
      }
      const clip = ctx.db.getClip(clipId, false);
      if (!clip) return res.status(404).json({ error: 'Clip not found' });
      const out = ingestTranscriptSegments(ctx.db, {
        clipId,
        matchId: str(req.body?.matchId) ?? clip.match_id ?? null,
        trackKind,
        includeDiscordConsent: req.body?.includeDiscordConsent === true,
        segments: req.body.segments as TranscriptSegmentInput[],
      });
      res.json({ ok: true, ...out });
    } catch (err) {
      if (err instanceof CommsPrivacyError) return res.status(403).json({ error: err.message, code: err.code });
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/comms/search', (req, res) => {
    try {
      const q = str(req.query.q);
      if (!q) return res.status(400).json({ error: 'q is required' });
      const hits = searchComms(ctx.db, q, { speaker: str(req.query.speaker), limit: num(req.query.limit) });
      res.json({ query: q, count: hits.length, hits });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/comms/karaoke-ass', (req, res) => {
    try {
      const clipId = str(req.body?.clipId);
      if (!clipId) return res.status(400).json({ error: 'clipId is required' });
      const start = num(req.body?.startSec);
      const end = num(req.body?.endSec);
      let segs = listClipTranscripts(ctx.db, clipId);
      if (start !== undefined) segs = segs.filter((s) => s.end_sec >= start);
      if (end !== undefined) segs = segs.filter((s) => s.start_sec <= end);
      if (segs.length === 0) return res.status(404).json({ error: 'No transcripts for this clip yet' });
      res.json({ ok: true, segmentCount: segs.length, ass: buildKaraokeAssSubtitle(segs) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/comms/auto-bleep-plan', (req, res) => {
    try {
      const clipId = str(req.body?.clipId);
      if (!clipId) return res.status(400).json({ error: 'clipId is required' });
      const clip = ctx.db.getClip(clipId, false);
      if (!clip) return res.status(404).json({ error: 'Clip not found' });
      const custom = Array.isArray(req.body?.customWords)
        ? (req.body.customWords as unknown[]).filter((w): w is string => typeof w === 'string')
        : [];
      const consent = req.body?.includeDiscordConsent === true;
      const segs = listClipTranscripts(ctx.db, clipId).filter((s) => s.trackKind === 'mic' || consent);
      const windows = detectProfanityWindows(segs, custom);
      const parsed = path.parse(clip.file_path);
      const plan = buildAutoBleepFfmpegArgs({
        inputPath: clip.file_path,
        outputPath: path.join(parsed.dir, `${parsed.name}.bleeped${parsed.ext || '.mp4'}`),
        bleepWindows: windows,
        profanityWords: custom,
        audioTrackCount: clip.audio_tracks?.length ?? 0,
        includeDiscordConsent: consent,
      });
      res.json({ ok: true, windowCount: windows.length, windows, plan, executed: false });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/teamfights', (req, res) => {
    try {
      const matchId = str(req.query.matchId);
      if (!matchId) return res.status(400).json({ error: 'matchId is required' });
      const fights = listTeamfights(ctx.db, matchId);
      const game = ctx.db.getMatch(matchId)?.game ?? 'unknown';
      res.json({
        matchId,
        fights,
        facts: buildGroundedFacts(game, fights),
        llmPrompt: buildLocalLlmNarrationPrompt(fights, game),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/teamfights/analyze', (req, res) => {
    try {
      const matchId = str(req.body?.matchId);
      if (!matchId) return res.status(400).json({ error: 'matchId is required' });
      const summary = ctx.db.getMatchSummary(matchId);
      if (!summary) return res.status(404).json({ error: 'Match not found' });
      const raw = ensureLabSchema(ctx.db);

      const markers: LedgerMarker[] = [];
      const transcripts: LedgerTranscript[] = [];
      let maxEnd = summary.duration_sec ?? 0;
      for (const clip of summary.clips) {
        const offset = clip.match_offset_sec ?? 0;
        maxEnd = Math.max(maxEnd, offset + (clip.duration_sec ?? 0));
        for (const m of ctx.db.listMarkers({ clipId: clip.id })) {
          if (m.dismissed || m.review_state === 'rejected') continue;
          // Exclude unaccepted audio/sonar suggestions so fake gunshots never inflate engagement stats (P0-2/P1-5)
          if ((m.source === 'hype_audio' || m.source === 'lab_sonar') && m.review_state !== 'accepted') continue;
          const count = typeof m.metadata?.count === 'number' ? m.metadata.count : undefined;
          markers.push({ kind: m.kind, timestamp_sec: offset + m.timestamp_sec, label: m.label, count });
        }
        for (const t of listClipTranscripts(ctx.db, clip.id)) {
          transcripts.push({ start_sec: offset + t.start_sec, end_sec: offset + t.end_sec, text: t.text });
        }
      }
      const sonarRows = raw
        .prepare('SELECT * FROM lab_sonar_events WHERE match_id = ? ORDER BY timestamp_sec ASC')
        .all(matchId) as Array<Record<string, unknown>>;
      const sonarEvents: LedgerSonarEvent[] = sonarRows.map((r) => {
        let side: 'ally' | 'enemy' | undefined;
        try {
          const meta = JSON.parse(String(r.metadata_json || '{}')) as { side?: string };
          if (meta.side === 'ally' || meta.side === 'enemy') side = meta.side;
        } catch {
          // ignore
        }
        return { timestamp_sec: Number(r.timestamp_sec), kind: String(r.kind), label: String(r.label), side };
      });

      const fights = segmentMatchTeamfights({
        game: summary.game,
        matchDurationSec: maxEnd,
        markers,
        sonarEvents,
        transcripts,
      });
      persistTeamfights(ctx.db, matchId, summary.game, fights);
      res.json({
        ok: true,
        matchId,
        fights,
        facts: buildGroundedFacts(summary.game, fights),
        llmPrompt: buildLocalLlmNarrationPrompt(fights, summary.game),
        inputs: { markers: markers.length, sonarEvents: sonarEvents.length, transcripts: transcripts.length },
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
