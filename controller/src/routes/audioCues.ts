// Track 2 game-audio SFX cue templates — loopback API mounted at /api/audio-cues.
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import { isLibraryReadOnly } from '../paths.js';
import type { GameId } from '../types.js';
import {
  cueStateDirForDb,
  cueTemplatePath,
  loadCueTemplateStore,
  summarizeCueTemplates,
  trainCueTemplatesFromLibrary,
  type extractTrack2Pcm,
} from '../services/gameAudioCueDetector.js';

const GAMES: readonly GameId[] = ['overwatch2', 'valorant', 'the_finals', 'marvel_rivals', 'aaa_generic'];

export function createAudioCuesRouter(
  ctx: ControllerContext,
  opts: { extract?: typeof extractTrack2Pcm } = {},
): Router {
  const router = Router();
  const stateDir = () => cueStateDirForDb(ctx.db.dbPath);

  router.get('/status', (_req, res) => {
    const store = loadCueTemplateStore(stateDir());
    res.json({ ...summarizeCueTemplates(store), persisted: Boolean(stateDir()), readOnly: isLibraryReadOnly() });
  });

  router.post('/train', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ error: 'Canary is read-only — train audio cues from stable ZeroFrame.', code: 'canary_read_only' });
      return;
    }
    if (ctx.gameWatcher.isBackgroundBlocked()) {
      res.status(409).json({ error: 'A game is active — audio cue training is idle-only.', code: 'game_active' });
      return;
    }
    const game = String((req.body as { game?: unknown } | undefined)?.game ?? 'overwatch2') as GameId;
    if (!GAMES.includes(game)) {
      res.status(400).json({ error: `Unknown game '${game}'.` });
      return;
    }
    try {
      const r = await trainCueTemplatesFromLibrary({
        db: ctx.db,
        game,
        stateDir: stateDir(),
        isGameActive: () => ctx.gameWatcher.isBackgroundBlocked(),
        extract: opts.extract,
      });
      res.json({
        game,
        clipsUsed: r.clipsUsed,
        clipsSkipped: r.clipsSkipped,
        labelsUsed: r.labelsUsed,
        rejectedTemplates: r.rejectedTemplates,
        ...summarizeCueTemplates(r.store),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/purge-markers', (_req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({
        error: 'Canary is read-only — purge audio cue markers from stable ZeroFrame.',
        code: 'canary_read_only',
      });
      return;
    }
    try {
      const result = ctx.db
        .getRawDatabase()
        .prepare("DELETE FROM markers WHERE source = 'audio_cue' AND review_state = 'suggested'")
        .run();
      res.json({ ok: true, deletedCount: Number(result.changes ?? 0) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/reset', (_req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({
        error: 'Canary is read-only — reset audio cue templates from stable ZeroFrame.',
        code: 'canary_read_only',
      });
      return;
    }
    try {
      const dir = stateDir();
      let quarantinedPath: string | null = null;
      if (dir) {
        const templateFile = cueTemplatePath(dir);
        if (fs.existsSync(templateFile)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const target = path.join(dir, `audio-cue-templates.quarantine.${stamp}.json`);
          fs.renameSync(templateFile, target);
          quarantinedPath = target;
        }
      }
      res.json({ ok: true, quarantinedPath });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
