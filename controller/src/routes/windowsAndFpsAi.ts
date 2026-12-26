// Loopback-only routes: Windows Integration toggles + FPS Optimization AI Diagnostic Pack.
import os from 'node:os';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import {
  FpsAiDiagnosticsService,
  buildFpsAiPromptMarkdown,
  fpsAiPackFilename,
} from '../services/fpsAiDiagnostics.js';
import {
  WindowsIntegrationError,
  WindowsIntegrationService,
  createDefaultWindowsIntegrationHooks,
  type WindowsIntegrationPatch,
} from '../services/windowsIntegration.js';

export interface WindowsAndFpsAiRouterOptions {
  windowsIntegration?: WindowsIntegrationService;
  fpsAiDiagnostics?: FpsAiDiagnosticsService;
}

/** Same directory family as the SQLite DB (never inside the repo); temp dir for in-memory test DBs. */
export function resolveIntegrationStateDir(ctx: ControllerContext): string {
  if (process.env.ZEROFRAME_STATE_DIR) return process.env.ZEROFRAME_STATE_DIR;
  if (ctx.db.dbPath && ctx.db.dbPath !== ':memory:') return path.dirname(path.resolve(ctx.db.dbPath));
  return path.join(os.tmpdir(), 'zeroframe-state');
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr.startsWith('127.');
}

const PATCH_KEYS: Array<keyof WindowsIntegrationPatch> = [
  'startWithWindows',
  'startMenuShortcut',
  'desktopShortcut',
  'autoStartWithGames',
];

export function createWindowsAndFpsAiRouter(ctx: ControllerContext, opts: WindowsAndFpsAiRouterOptions = {}): Router {
  const router = Router();
  let windowsIntegration = opts.windowsIntegration ?? null;
  const getWindowsIntegration = () => {
    if (!windowsIntegration) {
      windowsIntegration = new WindowsIntegrationService(
        createDefaultWindowsIntegrationHooks(resolveIntegrationStateDir(ctx)),
      );
    }
    return windowsIntegration;
  };
  const fpsAi =
    opts.fpsAiDiagnostics ??
    new FpsAiDiagnosticsService({
      isGameActive: () => ctx.gameWatcher.isAnyGameOpen(),
      listFpsSessions: () => ctx.db.listFpsSessions(100),
    });

  // Defense in depth on top of the app-wide Host / Cloudflare guards.
  router.use(['/system/windows-integration', '/diagnostics/fps-ai-pack'], (req, res, next) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: 'Loopback-only endpoint.' });
      return;
    }
    next();
  });

  router.get('/system/windows-integration', async (_req: Request, res: Response) => {
    try {
      res.json(await getWindowsIntegration().getStatus());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/system/windows-integration', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: WindowsIntegrationPatch = {};
    for (const key of PATCH_KEYS) {
      if (!(key in body)) continue;
      if (typeof body[key] !== 'boolean') {
        res.status(400).json({ error: `${key} must be a boolean.` });
        return;
      }
      patch[key] = body[key] as boolean;
    }
    if (Object.keys(patch).length === 0) {
      res.status(400).json({ error: `Provide at least one of: ${PATCH_KEYS.join(', ')}.` });
      return;
    }
    try {
      const status = await getWindowsIntegration().update(patch);
      ctx.sse.broadcast('system.windowsIntegration', status);
      res.json(status);
    } catch (err) {
      if (err instanceof WindowsIntegrationError) {
        res.status(500).json({ error: err.message, failures: err.failures, status: err.status });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/diagnostics/fps-ai-pack', async (req: Request, res: Response) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const pack = await fpsAi.buildPack({ refresh });
      const markdownPrompt = buildFpsAiPromptMarkdown(pack);
      const format = req.query.format === 'json' ? 'json' : 'md';
      const filename = fpsAiPackFilename(pack, format);
      if (req.query.download === '1' || req.query.download === 'true') {
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Cache-Control', 'no-store');
        if (format === 'json') {
          res.type('application/json').send(JSON.stringify({ pack, markdownPrompt }, null, 2));
        } else {
          res.type('text/markdown; charset=utf-8').send(markdownPrompt);
        }
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({ pack, markdownPrompt, filename });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
