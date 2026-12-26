// Independent post-match sidecar webcam API (status, match listing, HTTP byte-range streaming).
import fs from 'node:fs';
import { Router } from 'express';
import type { ZeroFrameDB } from '../db.js';
import { isPathInsideRoot } from '../services/security.js';
import type { WebcamSidecarService } from '../services/webcamSidecar.js';
import { streamFileWithRange } from './media.js';

export interface WebcamSidecarRouterDeps {
  db: ZeroFrameDB;
  sidecarService: WebcamSidecarService;
  clipsDirProvider?: () => string;
}

export function createWebcamSidecarRouter(deps: WebcamSidecarRouterDeps): Router {
  const router = Router();

  router.get('/status', (_req, res) => {
    res.json(deps.sidecarService.getStatus());
  });

  router.get('/match/:matchId', (req, res) => {
    const matchId = String(req.params.matchId ?? '').trim();
    if (!matchId) {
      res.status(400).json({ error: 'matchId is required.' });
      return;
    }
    const rows = deps.db.listWebcamSidecarsForMatch(matchId);
    const sidecars = rows.map((row) => ({
      ...row,
      available: Boolean(row.file_path && fs.existsSync(row.file_path)),
    }));
    res.json({ sidecars });
  });

  router.get('/:id/stream', (req, res) => {
    const id = String(req.params.id ?? '').trim();
    const sidecar = id ? deps.db.getWebcamSidecar(id) : null;
    if (!sidecar) {
      res.status(404).json({ error: `Webcam sidecar not found: ${id}` });
      return;
    }
    if (!sidecar.file_path) {
      res.status(404).json({ error: 'Sidecar file path is empty.' });
      return;
    }
    if (deps.clipsDirProvider) {
      const clipsDir = deps.clipsDirProvider();
      if (clipsDir && !isPathInsideRoot(clipsDir, sidecar.file_path)) {
        res.status(403).json({ error: 'Sidecar path is outside clips directory.' });
        return;
      }
    }
    if (!fs.existsSync(sidecar.file_path)) {
      res.status(404).json({ error: 'Sidecar media file not found on disk.' });
      return;
    }
    streamFileWithRange(req, res, sidecar.file_path, 'video/mp4');
  });

  return router;
}
