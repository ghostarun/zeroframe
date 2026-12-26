// Loopback-only routes for App Impact ("which background app costs FPS"). Mounted at /api/app-impact.
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { isLibraryReadOnly } from '../paths.js';
import { AppImpactError, AppImpactService } from '../services/appImpact.js';
import { isLoopbackAddress } from './diagnosticWatch.js';
import { resolveIntegrationStateDir } from './windowsAndFpsAi.js';

export function createAppImpactService(ctx: ControllerContext): AppImpactService {
  return new AppImpactService({
    stateDir: resolveIntegrationStateDir(ctx),
    isGameOpen: () => ctx.gameWatcher.isBackgroundBlocked(),
  });
}

export function createAppImpactRouter(service: AppImpactService): Router {
  const router = Router();

  router.use((req, res, next) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      res.status(403).json({ error: 'Loopback-only endpoint.' });
      return;
    }
    next();
  });

  const answer = (res: Response, make: () => unknown): void => {
    try {
      res.json(make());
    } catch (err) {
      res.status(err instanceof AppImpactError ? err.status : 500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  };
  const readOnly = (res: Response): boolean => {
    if (!isLibraryReadOnly()) return false;
    res.status(403).json({ error: 'The app test is disabled in Canary / read-only mode.' });
    return true;
  };

  router.get('/', (req: Request, res: Response) => {
    const days = req.query.days === undefined ? undefined : Number(req.query.days);
    answer(res, () => service.getReport(String(req.query.game ?? 'overwatch2'), days));
  });

  router.get('/test', (_req: Request, res: Response) => {
    answer(res, () => service.getTest());
  });

  router.post('/test', (req: Request, res: Response) => {
    if (readOnly(res)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    answer(res, () => service.startTest(body.game, body.apps));
  });

  router.delete('/test', (_req: Request, res: Response) => {
    if (readOnly(res)) return;
    answer(res, () => service.cancelTest());
  });

  router.get('/test/report', (_req: Request, res: Response) => {
    const report = service.getTestReport();
    if (!report) {
      res.status(404).json({ error: 'No test report yet.' });
      return;
    }
    res.json(report);
  });

  return router;
}