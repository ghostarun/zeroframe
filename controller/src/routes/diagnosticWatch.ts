// Loopback-only routes for Diagnostic Watch ("Monitor Next Match / Session"). Mounted at /api/diagnostic-watch.
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { isLibraryReadOnly } from '../paths.js';
import {
  DiagnosticWatchError,
  DiagnosticWatchService,
} from '../services/diagnosticWatch.js';
import {
  DIAGNOSTIC_WATCH_GAMES,
  DIAGNOSTIC_WATCH_SCOPES,
  buildDiagnosticWatchZipBuffer,
  formatAiPromptMarkdown,
  formatVerdictMarkdown,
  redactDiagnosticWatchReport,
  type DiagnosticWatchGame,
  type DiagnosticWatchScope,
} from '../services/diagnosticWatchAnalyzer.js';
import { FpsAiDiagnosticsService } from '../services/fpsAiDiagnostics.js';
import { resolveIntegrationStateDir } from './windowsAndFpsAi.js';

export function createDiagnosticWatchService(
  ctx: ControllerContext,
  overrides: Partial<ConstructorParameters<typeof DiagnosticWatchService>[0]> = {},
): DiagnosticWatchService {
  const fpsAi = new FpsAiDiagnosticsService({
    isGameActive: () => ctx.gameWatcher.isAnyGameOpen(),
    listFpsSessions: () => ctx.db.listFpsSessions(100),
  });
  return new DiagnosticWatchService({
    sse: ctx.sse,
    stateDir: resolveIntegrationStateDir(ctx),
    isGameActive: () => ctx.gameWatcher.isGameActive(),
    getOpenGame: () => {
      const gw = ctx.gameWatcher.getStatus();
      return gw.state === 'GAME_ACTIVE' && gw.activeGame ? { game: gw.activeGame, since: gw.lastTransitionAt } : null;
    },
    getCaptureStatus: () => ctx.backend.getStatus(),
    collectSpecs: () => fpsAi.collectSpecs(),
    getFpsGuardReport: () => ctx.fpsGuard.getReport(),
    ...overrides,
  });
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  return !!addr && (addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.'));
}

export function createDiagnosticWatchRouter(ctx: ControllerContext, service?: DiagnosticWatchService): Router {
  const router = Router();
  const watch = service ?? createDiagnosticWatchService(ctx);

  router.use((req, res, next) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: 'Loopback-only endpoint.' });
      return;
    }
    next();
  });

  router.get('/status', (_req: Request, res: Response) => {
    res.json(watch.getStatus());
  });

  router.post('/arm', async (req: Request, res: Response) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ error: 'Diagnostic Watch is disabled in Canary / read-only mode.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const game = body.game as DiagnosticWatchGame;
    const scope = body.scope as DiagnosticWatchScope;
    if (!DIAGNOSTIC_WATCH_GAMES.includes(game)) {
      res.status(400).json({ error: `game must be one of: ${DIAGNOSTIC_WATCH_GAMES.join(', ')}.` });
      return;
    }
    if (!DIAGNOSTIC_WATCH_SCOPES.includes(scope)) {
      res.status(400).json({ error: `scope must be one of: ${DIAGNOSTIC_WATCH_SCOPES.join(', ')}.` });
      return;
    }
    try {
      res.json(await watch.arm(game, scope));
    } catch (err) {
      const status = err instanceof DiagnosticWatchError ? err.status : 500;
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/cancel', (_req: Request, res: Response) => {
    res.json(watch.cancel());
  });

  router.get('/reports', (_req: Request, res: Response) => {
    res.json({ reports: watch.listReports() });
  });

  router.get('/reports/:id', (req: Request, res: Response) => {
    const report = watch.getReport(String(req.params.id));
    if (!report) {
      res.status(404).json({ error: 'Report not found.' });
      return;
    }
    res.json(report);
  });

  router.get('/reports/:id/export', (req: Request, res: Response) => {
    const report = watch.getReport(String(req.params.id));
    if (!report) {
      res.status(404).json({ error: 'Report not found.' });
      return;
    }
    const format = String(req.query.format ?? 'json').toLowerCase();
    const base = `zeroframe-diagnostic-watch-${report.watchId}`;
    const attach = (name: string) => res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    switch (format) {
      case 'json':
        attach(`${base}.json`);
        res.type('application/json').send(JSON.stringify(redactDiagnosticWatchReport(report), null, 2));
        return;
      case 'prompt':
        attach(`${base}-ai-prompt.md`);
        res.type('text/markdown; charset=utf-8').send(formatAiPromptMarkdown(report));
        return;
      case 'verdict':
        attach(`${base}-verdict.md`);
        res.type('text/markdown; charset=utf-8').send(formatVerdictMarkdown(report));
        return;
      case 'zip':
        attach(`${base}.zip`);
        res.type('application/zip').send(buildDiagnosticWatchZipBuffer(report));
        return;
      default:
        res.status(400).json({ error: 'format must be one of: json, prompt, verdict, zip.' });
    }
  });

  return router;
}
