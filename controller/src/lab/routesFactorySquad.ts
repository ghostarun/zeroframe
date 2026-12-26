import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import { validateDiscordWebhookUrl } from '../services/security.js';
import { buildWrappedDiscordPayload, computeSundaySquadWrapped } from './squadWrapped.js';

type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;

function fail(res: Response, status: number, error: string): void {
  res.status(status).json({ error });
}

function num(v: unknown, fallback?: number): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function handler(fn: (req: Request, res: Response) => void | Promise<void>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (!res.headersSent) fail(res, 500, err instanceof Error ? err.message : String(err));
    }
  };
}

/** Weekly Recap (graduated native feature). Squad Bus, Squad Sync, and duplicate Clip Factory routes removed. */
export function createFactorySquadLabRouter(
  ctx: ControllerContext,
  opts: { fetchFn?: FetchFn } = {},
): Router {
  const router = Router();

  router.get(
    '/squad-wrapped/weekly',
    handler((req, res) => {
      const wrapped = computeSundaySquadWrapped(ctx.db, {
        days: num(req.query.days, 7),
        squadId: str(req.query.squadId) || 'default',
      });
      res.json({ wrapped, discord: buildWrappedDiscordPayload(wrapped) });
    }),
  );

  router.post(
    '/squad-wrapped/post-discord',
    handler(async (req, res) => {
      const webhookUrl = str(req.body?.webhookUrl) || str(ctx.db.getSettings().queueAlertDiscordWebhookUrl);
      if (!webhookUrl) return fail(res, 400, 'Enter a Discord webhook address first.');
      const check = validateDiscordWebhookUrl(webhookUrl);
      if (!check.ok) return fail(res, 400, check.error || 'This is not a Discord webhook address.');
      const wrapped = computeSundaySquadWrapped(ctx.db, {
        days: num(req.body?.days, 7),
        squadId: str(req.body?.squadId) || 'default',
      });
      const payload = buildWrappedDiscordPayload(wrapped);
      const doFetch: FetchFn =
        opts.fetchFn ??
        (async (u, i) => {
          const r = await fetch(u, i);
          return { ok: r.ok, status: r.status };
        });
      const r = await doFetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!r.ok) return fail(res, 502, `Discord webhook returned HTTP ${r.status}.`);
      res.json({ ok: true, status: r.status, wrapped });
    }),
  );

  return router;
}
