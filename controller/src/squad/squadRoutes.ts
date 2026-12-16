// ZeroFrame Squad — local-only :4410 `/api/squad/*` routes (W5). Mounted behind ZF-SQ-01 (cf-* => 403) and the
// ZF-01 loopback Host / Origin guard in app.ts. Responses never carry member tokens, tunnel tokens or keys.
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { SquadError, type ReactionEmoji, type ShareExpiry, type TunnelMode } from './contracts.js';
import type { SquadService } from './squadService.js';

const SHARE_EXPIRIES: readonly ShareExpiry[] = ['24h', '7d', 'never'];
const REACTIONS: readonly ReactionEmoji[] = ['fire', 'skull', 'laugh', 'trophy'];
const TUNNEL_MODES: readonly TunnelMode[] = ['quick', 'named', 'off'];
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;

function str(v: unknown, field: string, min: number, max: number): string {
  if (typeof v !== 'string') throw new SquadError('invalid_request', `${field} required`);
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (s.length < min || s.length > max) throw new SquadError('invalid_request', `${field} must be ${min}..${max} characters`);
  return s;
}

function optStr(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  return str(v, field, 1, max);
}

function id(req: Request, name: string): string {
  const v = req.params[name];
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new SquadError('invalid_request', `invalid ${name}`);
  return v;
}

function optInt(v: unknown, field: string): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new SquadError('invalid_request', `${field} must be a number`);
  return n;
}

function wrap(fn: Handler) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const out = await fn(req, res);
      if (!res.headersSent) {
        res.setHeader('Cache-Control', 'no-store');
        res.json(out ?? { ok: true });
      }
    } catch (e) {
      next(e);
    }
  };
}

export function createSquadRouter(squad: SquadService): Router {
  const r = express.Router();

  r.get('/status', wrap(() => squad.status()));

  // ---------------- host ----------------
  const enable = wrap((req) => {
    const b = req.body ?? {};
    const tunnelMode = b.tunnelMode as TunnelMode;
    if (!TUNNEL_MODES.includes(tunnelMode)) throw new SquadError('invalid_request', 'tunnelMode must be quick|named|off');
    const displayName = str(b.displayName, 'displayName', 1, 32);
    const hubName = optStr(b.hubName, 'hubName', 48);
    let namedToken: string | undefined;
    let namedPublicUrl: string | undefined;
    if (tunnelMode === 'named') {
      namedToken = str(b.namedToken, 'namedToken', 20, 4096);
      namedPublicUrl = str(b.namedPublicUrl, 'namedPublicUrl', 8, 512);
      if (!/^https:\/\//i.test(namedPublicUrl)) throw new SquadError('invalid_request', 'namedPublicUrl must be https://');
    }
    return squad.enableHost({ tunnelMode, displayName, hubName, namedToken, namedPublicUrl });
  });
  r.post('/host/enable', enable);
  r.post('/host/start', enable);

  const disable = wrap(() => squad.disableHost());
  r.post('/host/disable', disable);
  r.post('/host/stop', disable);

  const install = wrap(() => squad.installCloudflared());
  r.post('/host/cloudflared/install', install);
  r.post('/host/install-cloudflared', install);

  const invite = wrap((req) => {
    const b = req.body ?? {};
    return squad.createInvite({ maxUses: optInt(b.maxUses, 'maxUses'), expiresInHours: optInt(b.expiresInHours, 'expiresInHours') });
  });
  r.post('/host/invite', invite);
  r.post('/host/invites', invite);

  r.get('/host/members', wrap(() => squad.listMembers()));
  r.post('/host/members/:id/revoke', wrap((req) => squad.revokeMember(id(req, 'id'))));
  r.delete('/host/members/:id', wrap((req) => squad.revokeMember(id(req, 'id'))));

  // ---------------- friend / client ----------------
  const join = wrap((req) => {
    const b = req.body ?? {};
    return squad.join({
      hubUrl: str(b.hubUrl, 'hubUrl', 8, 512),
      inviteCode: str(b.inviteCode, 'inviteCode', 6, 64),
      displayName: str(b.displayName, 'displayName', 1, 32),
    });
  });
  r.post('/client/connect', join);
  r.post('/client/join', join);
  r.post('/client/rebind', wrap((req) => squad.rebind(str(req.body?.hubUrl, 'hubUrl', 8, 512))));
  r.post('/client/disconnect', wrap((req) => squad.disconnect({ forget: req.body?.forget === true })));

  r.get('/client/feed', wrap((req) => {
    const before = typeof req.query.before === 'string' && Number.isFinite(Date.parse(req.query.before)) ? req.query.before : null;
    return squad.feed(before);
  }));

  r.post('/client/share-clip', wrap((req, res) => {
    const b = req.body ?? {};
    const job = squad.shareClip({
      clipId: str(b.clipId, 'clipId', 1, 128),
      title: optStr(b.title, 'title', 120),
      includeDiscordAudio: b.includeDiscordAudio === true,
    });
    res.status(202);
    return job;
  }));

  r.post('/client/shares', wrap((req, res) => {
    const b = req.body ?? {};
    if (typeof b.assetId !== 'string' || !ID_RE.test(b.assetId)) throw new SquadError('invalid_request', 'assetId required');
    if (!SHARE_EXPIRIES.includes(b.expiresIn)) throw new SquadError('invalid_request', 'expiresIn must be 24h|7d|never');
    return squad.createShare(b.assetId, b.expiresIn).then((out) => {
      res.status(201);
      return out; // { url, share } — W6 needs share.id for Revoke
    });
  }));
  r.delete('/client/shares/:id', wrap((req) => squad.revokeShare(id(req, 'id'))));

  r.post('/client/assets/:id/sign', wrap((req) => squad.signAsset(id(req, 'id'))));
  r.post('/client/assets/:id/reactions', wrap((req) => {
    const emoji = req.body?.emoji as ReactionEmoji;
    if (!REACTIONS.includes(emoji) || typeof req.body?.on !== 'boolean') throw new SquadError('invalid_request', 'invalid reaction');
    return squad.react(id(req, 'id'), emoji, req.body.on);
  }));

  r.use('/', (_req: Request, res: Response) => {
    res.status(404).json({ error: { code: 'not_found', message: 'squad route not found' } });
  });

  // Errors => {error:{code,message}} (what studio/src/squadApi.ts unwraps).
  r.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof SquadError) {
      res.status(err.httpStatus || 400).json({ error: { code: err.code, message: err.message } });
      return;
    }
    const message = err instanceof Error ? err.message : 'internal error';
    res.status(500).json({ error: { code: 'internal', message } });
  });

  return r;
}
