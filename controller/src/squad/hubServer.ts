// ZeroFrame Squad Hub — isolated HTTP + WebSocket server (W2). Runs inside the hub child process only.
// Zero-trust: loopback origin is NEVER treated as authenticated (the Cloudflare tunnel terminates on 127.0.0.1).
// Only ISquadHubStore / IVault / IRealtimeHub are injected; no ControllerContext here.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  CHUNK_SIZE_BYTES,
  HTTP_JSON_LIMIT_BYTES,
  JOIN_RATE_LIMIT,
  MAX_UPLOAD_BYTES,
  MEMBER_COLORS,
  MP4_SNIFF_BYTES,
  REBIND_CHALLENGE_RATE_LIMIT,
  REBIND_NONCE_BYTES,
  REBIND_PROOF_TTL_MS,
  SIGNED_URL_TTL_MS,
  SQUAD_DEFAULT_PORT_STABLE,
  SQUAD_PORT_PROBE_SPAN,
  SQUAD_PROTOCOL_VERSION,
  SquadError,
  type AssetKind,
  type CreateShareResponse,
  type HelloResponse,
  type HubMember,
  type HubSnapshot,
  type ISquadHubStore,
  type IVault,
  type JoinResponse,
  type MediaKind,
  type PublicMember,
  type ReactionEmoji,
  type ShareExpiry,
  type SignedAssetUrls,
  type SquadAsset,
  type SquadErrorBody,
  type SquadErrorCode,
  type UploadInitRequest,
  type UploadSession,
  type UploadStatusResponse,
} from './contracts.js';
import { SquadRealtimeHub } from './hubRealtime.js';
import { SHARE_PAGE_CSP, renderSharePage, renderShareUnavailablePage, safeDownloadName } from './hubSharePage.js';
import {
  canonicalizeOrigin,
  createRebindProof,
  hostKeyFingerprint,
  newId,
  parseSignedMediaQuery,
  sha256Hex,
  signedMediaQuery,
  validateMp4MagicBytes,
  verifyAssetSig,
} from './tokens.js';

/** The core controller port. The hub must never bind it. */
export const CORE_CONTROLLER_PORT = 4410;
export const HUB_BIND_HOST = '127.0.0.1';

const ASSET_KINDS: readonly AssetKind[] = ['pov_clip', 'shared_clip', 'multipov_export', 'review_source'];
const SHARE_EXPIRIES: readonly ShareExpiry[] = ['24h', '7d', 'never'];
const REACTIONS: readonly ReactionEmoji[] = ['fire', 'skull', 'laugh', 'trophy'];
const CLIENT_UPLOAD_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

// =====================================================================================
// Rate limiting (fixed window). Key is NEVER derived from X-Forwarded-For.
// =====================================================================================
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { start: number; count: number }>();
  constructor(private readonly max: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}

  hit(key: string): { ok: boolean; retryAfterMs: number } {
    const t = this.now();
    if (this.buckets.size > 10_000) {
      for (const [k, b] of this.buckets) if (t - b.start >= this.windowMs) this.buckets.delete(k);
    }
    let b = this.buckets.get(key);
    if (!b || t - b.start >= this.windowMs) {
      b = { start: t, count: 0 };
      this.buckets.set(key, b);
    }
    b.count++;
    if (b.count > this.max) return { ok: false, retryAfterMs: b.start + this.windowMs - t };
    return { ok: true, retryAfterMs: 0 };
  }

  reset(): void {
    this.buckets.clear();
  }
}

/**
 * cf-connecting-ip is only meaningful when the request actually traversed Cloudflare (cf-ray present).
 * Everything else (direct loopback, spoofed headers without cf-ray) shares one fixed global bucket.
 */
export function rateLimitKey(headers: http.IncomingHttpHeaders): string {
  const ray = headers['cf-ray'];
  const ip = headers['cf-connecting-ip'];
  if (typeof ray === 'string' && ray.length > 0 && typeof ip === 'string' && /^[0-9A-Fa-f:.]{2,45}$/.test(ip.trim())) {
    return `cf:${ip.trim().toLowerCase()}`;
  }
  return 'global';
}

// =====================================================================================
// HTTP Range helper
// =====================================================================================
export type ParsedRange = { start: number; end: number } | 'unsatisfiable' | null;

/** Single-range parser. null => serve full body; 'unsatisfiable' => 416. */
export function parseRangeHeader(header: string | undefined, size: number): ParsedRange {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return header.includes(',') ? null : 'unsatisfiable';
  const [, a, b] = m;
  if (a === '' && b === '') return 'unsatisfiable';
  let start: number;
  let end: number;
  if (a === '') {
    const suffix = Number(b);
    if (suffix <= 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

async function sendMediaFile(req: Request, res: Response, absPath: string, opts: { downloadName?: string } = {}): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch {
    throw new SquadError('not_found', 'media not found', 404);
  }
  if (!stat.isFile()) throw new SquadError('not_found', 'media not found', 404);
  const size = stat.size;
  const isThumb = absPath.toLowerCase().endsWith('.jpg') || absPath.toLowerCase().endsWith('.jpeg');
  res.setHeader('Content-Type', isThumb ? 'image/jpeg' : 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store');
  if (opts.downloadName) res.setHeader('Content-Disposition', `attachment; filename="${opts.downloadName}"`);
  const range = parseRangeHeader(typeof req.headers.range === 'string' ? req.headers.range : undefined, size);
  if (range === 'unsatisfiable') {
    res.status(416).setHeader('Content-Range', `bytes */${size}`);
    res.end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  if (range) {
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  } else {
    res.status(200);
  }
  res.setHeader('Content-Length', String(size === 0 ? 0 : end - start + 1));
  if (req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }
  await new Promise<void>((resolve) => {
    const stream = fs.createReadStream(absPath, { start, end });
    stream.on('error', () => {
      res.destroy();
      resolve();
    });
    res.on('close', () => {
      stream.destroy();
      resolve();
    });
    stream.pipe(res);
  });
}

// =====================================================================================
// Small validation helpers
// =====================================================================================
const charRange = (a: number, b: number) => String.fromCharCode(a) + '-' + String.fromCharCode(b);
const STRIP_TEXT_RE = new RegExp('[' + [charRange(0, 0x1f), charRange(0x7f, 0x7f), charRange(0x200b, 0x200f), charRange(0x2028, 0x202e), charRange(0x2066, 0x2069)].join('') + ']', 'g');

function bad(message: string): SquadError {
  return new SquadError('invalid_request', message, 400);
}

function cleanText(raw: unknown, field: string, min: number, max: number): string {
  if (typeof raw !== 'string') throw bad(`${field} must be a string`);
  const v = raw.normalize('NFC').replace(STRIP_TEXT_RE, '').trim();
  if (v.length < min || v.length > max) throw bad(`${field} must be ${min}..${max} characters`);
  return v;
}

function paramId(req: Request, name: string): string {
  const v = req.params[name];
  if (typeof v !== 'string' || !ID_RE.test(v)) throw new SquadError('not_found', 'not found', 404);
  return v;
}

function publicMember(m: HubMember): PublicMember {
  return { id: m.id, displayName: m.displayName, colorHex: m.colorHex, role: m.role };
}

function rejectHttpStatus(code: SquadErrorCode): number {
  switch (code) {
    case 'invalid_media': return 415;
    case 'upload_conflict': return 409;
    case 'upload_expired': return 410;
    case 'quota_exceeded': return 507;
    case 'file_hash_mismatch':
    case 'chunk_hash_mismatch':
    case 'upload_incomplete': return 422;
    case 'forbidden': return 403;
    case 'not_found': return 404;
    default: return 500;
  }
}

function sendError(res: Response, err: SquadError): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body: SquadErrorBody = { error: { code: err.code, message: err.message } };
  res.status(err.httpStatus || 400).json(body);
}

// =====================================================================================
// Server
// =====================================================================================
export interface SquadHubServerOptions {
  store: ISquadHubStore;
  vault: IVault;
  /** Already-advanced epoch for this hub run (store.advanceSessionEpoch() at boot). */
  sessionEpoch: number;
  preferredPort?: number;
  portProbeSpan?: number;
  /** Core controller port; the hub refuses to bind it (and always refuses 4410). */
  corePort?: number;
  /** Host's active public origin (tunnel URL) — used for rebind proofs and share OpenGraph URLs. */
  getPublicOrigin?: () => string | null;
  /** A2: heavy finalization (assemble/validate/remux) runs only while the core-issued idle lease is held. */
  isIdleLeaseHeld?: () => boolean;
  now?: () => number;
  realtime?: SquadRealtimeHub;
  log?: (msg: string) => void;
}

export class SquadHubServer {
  readonly app: express.Express;
  readonly realtime: SquadRealtimeHub;
  readonly httpServer: http.Server;
  readonly joinLimiter: FixedWindowRateLimiter;
  readonly rebindLimiter: FixedWindowRateLimiter;
  private readonly store: ISquadHubStore;
  private readonly vault: IVault;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<{ status: number; body: UploadStatusResponse }>>();
  private fingerprint: string | null = null;
  private bound: number | null = null;

  constructor(private readonly opts: SquadHubServerOptions) {
    this.store = opts.store;
    this.vault = opts.vault;
    this.now = opts.now ?? Date.now;
    this.joinLimiter = new FixedWindowRateLimiter(JOIN_RATE_LIMIT.max, JOIN_RATE_LIMIT.windowMs, this.now);
    this.rebindLimiter = new FixedWindowRateLimiter(REBIND_CHALLENGE_RATE_LIMIT.max, REBIND_CHALLENGE_RATE_LIMIT.windowMs, this.now);
    this.realtime = opts.realtime ?? new SquadRealtimeHub({
      sessionEpoch: opts.sessionEpoch,
      authenticateMember: (t) => this.store.authenticateMember(t),
      resolveShareToken: (t) => {
        if (!SHARE_TOKEN_RE.test(t)) return null;
        const r = this.store.resolveShare(t);
        return r ? { shareId: r.share.id } : null;
      },
    });
    this.app = this.buildApp();
    this.httpServer = http.createServer(this.app);
    this.httpServer.headersTimeout = 30_000;
    this.httpServer.requestTimeout = 10 * 60_000; // allow slow 8 MB chunk uploads
    this.httpServer.keepAliveTimeout = 5_000;
    this.realtime.attach(this.httpServer);
  }

  get sessionEpoch(): number {
    return this.realtime.sessionEpoch;
  }

  boundPort(): number | null {
    return this.bound;
  }

  /** Binds 127.0.0.1 only, probing preferredPort..preferredPort+span-1. Port 0 = ephemeral (tests). */
  async listen(): Promise<number> {
    const preferred = this.opts.preferredPort ?? SQUAD_DEFAULT_PORT_STABLE;
    const span = Math.max(1, this.opts.portProbeSpan ?? SQUAD_PORT_PROBE_SPAN);
    const forbidden = new Set<number>([CORE_CONTROLLER_PORT]);
    if (this.opts.corePort) forbidden.add(this.opts.corePort);
    const candidates = preferred === 0 ? [0] : Array.from({ length: span }, (_, i) => preferred + i).filter((p) => !forbidden.has(p));
    let lastErr: unknown = new Error('no candidate ports');
    for (const port of candidates) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onErr = (e: Error) => {
            this.httpServer.off('listening', onOk);
            reject(e);
          };
          const onOk = () => {
            this.httpServer.off('error', onErr);
            resolve();
          };
          this.httpServer.once('error', onErr);
          this.httpServer.once('listening', onOk);
          this.httpServer.listen(port, HUB_BIND_HOST);
        });
        const addr = this.httpServer.address() as AddressInfo;
        if (addr.address !== HUB_BIND_HOST || forbidden.has(addr.port)) {
          await new Promise<void>((r) => this.httpServer.close(() => r()));
          throw new Error(`refusing bind ${addr.address}:${addr.port}`);
        }
        this.bound = addr.port;
        return addr.port;
      } catch (e) {
        lastErr = e;
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') break;
      }
    }
    throw lastErr;
  }

  /** Revoke + immediately kill realtime sockets (4403) + announce. Signed media dies via authVersion bump. */
  revokeMember(memberId: string): HubMember | null {
    const m = this.store.revokeMember(memberId);
    if (!m) return null;
    this.realtime.disconnectMember(memberId, 'revoked');
    this.realtime.broadcast('member.revoked', { memberId }, { kind: 'all_members' });
    return m;
  }

  /** A2/A5: drive `finalizing` uploads to ready|rejected (only while the idle lease is held). */
  async finalizePendingUploads(): Promise<number> {
    if (!this.idleHeld()) return 0;
    let n = 0;
    for (const s of this.store.listFinalizingUploads()) {
      if (!this.idleHeld()) break;
      await this.finalizeSerialized(s);
      n++;
    }
    return n;
  }

  async close(): Promise<void> {
    await this.realtime.close();
    if (!this.httpServer.listening) return;
    this.httpServer.closeIdleConnections?.();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.httpServer.closeAllConnections?.();
      }, 2_000);
      t.unref?.();
      this.httpServer.close(() => {
        clearTimeout(t);
        resolve();
      });
    });
    this.bound = null;
  }

  // ---------------------------------------------------------------------------------
  private idleHeld(): boolean {
    try {
      return this.opts.isIdleLeaseHeld ? this.opts.isIdleLeaseHeld() : false;
    } catch {
      return false;
    }
  }

  private hostFingerprint(): string {
    if (!this.fingerprint) this.fingerprint = hostKeyFingerprint(this.store.getHostIdentity().publicKeyPem);
    return this.fingerprint;
  }

  private bearer(req: Request): HubMember | null {
    const h = req.headers.authorization;
    if (typeof h !== 'string') return null;
    const m = /^Bearer ([A-Za-z0-9_\-.~+/=]{16,512})$/.exec(h.trim());
    if (!m) return null;
    const member = this.store.authenticateMember(m[1]);
    return member && member.status === 'active' ? member : null;
  }

  private requireMember = (req: Request, res: Response, next: NextFunction): void => {
    const member = this.bearer(req);
    if (!member) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return sendError(res, new SquadError('unauthorized', 'missing or invalid member token', 401));
    }
    res.locals.member = member;
    next();
  };

  private ownedUpload(req: Request, res: Response): UploadSession {
    const id = paramId(req, 'id');
    const s = this.store.getUpload(id);
    const member = res.locals.member as HubMember;
    if (!s || s.uploaderId !== member.id) throw new SquadError('not_found', 'upload not found', 404);
    return s;
  }

  private statusOf(s: UploadSession): { status: number; body: UploadStatusResponse } {
    const base = { uploadId: s.id, clientUploadId: s.clientUploadId };
    switch (s.state) {
      case 'receiving':
        return { status: 202, body: { state: 'receiving', ...base, session: s } };
      case 'finalizing':
        return { status: 202, body: { state: 'finalizing', ...base, assetId: s.assetId ?? '' } };
      case 'ready': {
        const asset = s.assetId ? this.store.getAsset(s.assetId) : null;
        if (!asset) return { status: 410, body: { state: 'rejected', ...base, code: 'not_found', message: 'asset no longer exists' } };
        return { status: 200, body: { state: 'ready', ...base, asset } };
      }
      case 'rejected':
      default: {
        const code = s.rejectCode ?? 'internal';
        return { status: rejectHttpStatus(code), body: { state: 'rejected', ...base, code, message: s.rejectMessage ?? 'upload rejected' } };
      }
    }
  }

  private isExpired(s: UploadSession): boolean {
    const t = Date.parse(s.expiresAt);
    return Number.isFinite(t) && t < this.now();
  }

  private rejectUpload(s: UploadSession, code: SquadErrorCode, message: string): UploadSession {
    const r = this.store.setUploadState(s.id, 'rejected', { code, message });
    try {
      this.vault.removeUploadDir(s.id);
    } catch { /* best effort */ }
    this.realtime.broadcast('upload.status', this.statusOf(r).body, { kind: 'member', memberId: s.uploaderId });
    return r;
  }

  private finalizeSerialized(s: UploadSession): Promise<{ status: number; body: UploadStatusResponse }> {
    const existing = this.inflight.get(s.id);
    if (existing) return existing;
    const p = this.finalize(s).finally(() => this.inflight.delete(s.id));
    this.inflight.set(s.id, p);
    return p;
  }

  private async finalize(session: UploadSession): Promise<{ status: number; body: UploadStatusResponse }> {
    const fresh = this.store.getUpload(session.id) ?? session;
    if (fresh.state !== 'finalizing') return this.statusOf(fresh);
    const assetId = fresh.assetId ?? newId('ast');
    try {
      const staged = await this.vault.assembleUpload(fresh);
      // Defense in depth: re-sniff the assembled head even though chunk 0 was checked on receipt.
      const head = await readHead(this.vault.resolveRel(staged.stagedRelPath), MP4_SNIFF_BYTES);
      const sniff = validateMp4MagicBytes(head);
      if (!sniff.ok) throw new SquadError('invalid_media', `not an MP4 container (${sniff.reason})`, 415);
      const pub = await this.vault.publishValidated(fresh, staged.stagedRelPath, assetId);
      const asset = this.store.finalizeUpload(fresh.id, {
        kind: fresh.kind,
        uploaderId: fresh.uploaderId,
        title: fresh.title,
        momentId: fresh.momentId,
        squadMatchId: null,
        fileRelPath: pub.relPath,
        thumbRelPath: null,
        sizeBytes: pub.sizeBytes,
        durationSec: Number.isFinite(pub.probe?.durationSec) ? pub.probe.durationSec : fresh.durationSec,
        inputSha256: staged.inputSha256,
        sha256: pub.sha256,
        includesDiscordAudio: fresh.includesDiscordAudio,
      });
      try {
        this.vault.removeUploadDir(fresh.id);
      } catch { /* best effort */ }
      this.announceAsset(asset, fresh.id);
      const done = this.store.getUpload(fresh.id);
      return done ? this.statusOf(done) : { status: 200, body: { state: 'ready', uploadId: fresh.id, clientUploadId: fresh.clientUploadId, asset } };
    } catch (e) {
      const err = e instanceof SquadError ? e : new SquadError('internal', 'finalization failed', 500);
      if (!(e instanceof SquadError)) this.opts.log?.(`[squad-hub] finalize ${fresh.id} failed: ${(e as Error)?.message}`);
      return this.statusOf(this.rejectUpload(fresh, err.code, err.message));
    }
  }

  private announceAsset(asset: SquadAsset, uploadId: string): void {
    this.realtime.broadcast('asset.ready', { assetId: asset.id, uploadId, uploaderId: asset.uploaderId }, { kind: 'all_members' });
    try {
      const item = this.store.listFeed(asset.uploaderId, null, 10).items.find((i) => i.asset?.id === asset.id);
      if (item) this.realtime.broadcast('feed.item', { ...item, myReactions: [] }, { kind: 'all_members' });
    } catch { /* feed is advisory */ }
  }

  private buildApp(): express.Express {
    const app = express();
    app.disable('x-powered-by');
    app.set('trust proxy', false); // never derive identity from X-Forwarded-*
    app.set('etag', false);
    const json = express.json({ limit: HTTP_JSON_LIMIT_BYTES, type: 'application/json' });
    const raw = express.raw({ type: () => true, limit: CHUNK_SIZE_BYTES });
    const auth = this.requireMember;

    app.use((_req, res, next) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      next();
    });

    // ---------------- public ----------------
    app.get('/hub/hello', (_req, res) => {
      const cfg = this.store.getConfig();
      const body: HelloResponse = {
        protocolVersion: SQUAD_PROTOCOL_VERSION,
        hubId: cfg.hubId,
        hubName: cfg.hubName,
        serverUtcMs: this.now(),
        hostKeyFingerprint: this.hostFingerprint(),
        sessionEpoch: this.sessionEpoch,
      };
      res.json(body);
    });

    app.post('/hub/join', (req, res, next) => {
      const rl = this.joinLimiter.hit(rateLimitKey(req.headers));
      if (!rl.ok) {
        res.setHeader('Retry-After', String(Math.ceil(rl.retryAfterMs / 1000)));
        return sendError(res, new SquadError('rate_limited', 'too many join attempts', 429));
      }
      next();
    }, json, (req, res) => {
      const body = req.body ?? {};
      const inviteCode = cleanText(body.inviteCode, 'inviteCode', 6, 64);
      const displayName = cleanText(body.displayName, 'displayName', 1, 32);
      const redeemed = this.store.redeemInvite(inviteCode, displayName);
      if (!redeemed) throw new SquadError('invite_invalid', 'invite code is invalid, expired, or used up', 403);
      const cfg = this.store.getConfig();
      const identity = this.store.getHostIdentity();
      const out: JoinResponse = {
        memberId: redeemed.member.id,
        memberToken: redeemed.token,
        hubId: cfg.hubId,
        hubName: cfg.hubName,
        serverUtcMs: this.now(),
        colorHex: redeemed.member.colorHex || MEMBER_COLORS[0],
        hostPublicKeyPem: identity.publicKeyPem,
        sessionEpoch: this.sessionEpoch,
      };
      this.realtime.broadcast('member.joined', publicMember(redeemed.member), { kind: 'all_members' });
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(out);
    });

    app.post('/hub/rebind/challenge', (req, res, next) => {
      const rl = this.rebindLimiter.hit(rateLimitKey(req.headers));
      if (!rl.ok) {
        res.setHeader('Retry-After', String(Math.ceil(rl.retryAfterMs / 1000)));
        return sendError(res, new SquadError('rate_limited', 'too many challenges', 429));
      }
      next();
    }, json, (req, res) => {
      // Credentials are sent only AFTER the proof verifies; refuse them here so a hostile origin can't harvest them.
      if (req.headers.authorization || req.headers.cookie) throw bad('credentials are not accepted on rebind challenge');
      const body = req.body ?? {};
      const cfg = this.store.getConfig();
      if (body.v !== 1) throw new SquadError('protocol_mismatch', 'unsupported rebind version', 400);
      if (body.hubId !== cfg.hubId) throw new SquadError('identity_mismatch', 'hub id mismatch', 409);
      if (typeof body.nonce !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(body.nonce) || Buffer.from(body.nonce, 'base64url').length !== REBIND_NONCE_BYTES) {
        throw bad('nonce must be 32 random bytes, base64url');
      }
      if (typeof body.origin !== 'string' || body.origin.length > 512) throw bad('origin required');
      const active = this.opts.getPublicOrigin?.() ?? null;
      if (!active) throw new SquadError('hub_disabled', 'hub has no public origin', 503);
      let canonicalOrigin: string;
      try {
        canonicalOrigin = canonicalizeOrigin(active);
      } catch {
        throw new SquadError('internal', 'invalid host origin', 500);
      }
      const identity = this.store.getHostIdentity();
      const proof = createRebindProof(identity.privateKeyPem, {
        hubId: cfg.hubId,
        canonicalOrigin,
        sessionEpoch: this.sessionEpoch,
        nonce: body.nonce,
        expiresAtMs: this.now() + REBIND_PROOF_TTL_MS,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(proof);
    });

    // ---------------- member (bearer) ----------------
    app.get('/hub/time', auth, (_req, res) => {
      res.json({ serverUtcMs: this.now() });
    });

    app.get('/hub/me', auth, (_req, res) => {
      const cfg = this.store.getConfig();
      res.json({ member: res.locals.member as HubMember, hub: { hubId: cfg.hubId, hubName: cfg.hubName }, sessionEpoch: this.sessionEpoch });
    });

    app.get('/hub/members', auth, (_req, res) => {
      res.json(this.store.listMembers().filter((m) => m.status === 'active').map(publicMember));
    });

    app.get('/hub/feed', auth, (req, res) => {
      const before = typeof req.query.before === 'string' && Number.isFinite(Date.parse(req.query.before)) ? req.query.before : null;
      const limitRaw = Number(req.query.limit ?? 20);
      const limit = Number.isInteger(limitRaw) ? Math.min(50, Math.max(1, limitRaw)) : 20;
      res.json(this.store.listFeed((res.locals.member as HubMember).id, before, limit));
    });

    app.get('/hub/snapshot', auth, (_req, res) => {
      const member = res.locals.member as HubMember;
      const snap: HubSnapshot = {
        sessionEpoch: this.sessionEpoch,
        seq: this.realtime.currentSeq(),
        members: this.store.listMembers().filter((m) => m.status === 'active').map(publicMember),
        feed: this.store.listFeed(member.id, null, 20),
      };
      res.json(snap);
    });

    // ---------------- uploads ----------------
    app.post('/hub/uploads/init', auth, json, (req, res) => {
      const member = res.locals.member as HubMember;
      const b = req.body ?? {};
      if (typeof b.clientUploadId !== 'string' || !CLIENT_UPLOAD_ID_RE.test(b.clientUploadId)) throw bad('clientUploadId must be 16..64 [A-Za-z0-9_-]');
      if (!Number.isSafeInteger(b.totalBytes) || b.totalBytes <= 0 || b.totalBytes > MAX_UPLOAD_BYTES) throw bad('totalBytes out of range');
      if (typeof b.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(b.sha256)) throw bad('sha256 must be 64 hex chars');
      if (!ASSET_KINDS.includes(b.kind)) throw bad('invalid kind');
      if (typeof b.includesDiscordAudio !== 'boolean') throw bad('includesDiscordAudio must be boolean');
      const durationSec = b.durationSec == null ? null : Number(b.durationSec);
      if (durationSec !== null && (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec > 600)) throw bad('durationSec out of range');
      const momentId = b.momentId == null ? null : String(b.momentId);
      if (momentId !== null && !ID_RE.test(momentId)) throw bad('invalid momentId');
      const reqBody: UploadInitRequest = {
        clientUploadId: b.clientUploadId,
        fileName: cleanText(b.fileName, 'fileName', 1, 200).replace(/[\\/:*?"<>|]/g, '_'),
        totalBytes: b.totalBytes,
        sha256: b.sha256.toLowerCase(),
        kind: b.kind,
        title: cleanText(b.title, 'title', 1, 120),
        durationSec,
        includesDiscordAudio: b.includesDiscordAudio,
        momentId,
      };
      let session: UploadSession;
      try {
        session = this.store.createUpload(member.id, reqBody);
      } catch (e) {
        if (!(e instanceof SquadError) || e.code !== 'quota_exceeded') throw e;
        this.vault.evictLru(this.store, reqBody.totalBytes);
        session = this.store.createUpload(member.id, reqBody);
      }
      res.status(201).json(session);
    });

    app.get('/hub/uploads/:id', auth, (req, res) => {
      const { status, body } = this.statusOf(this.ownedUpload(req, res));
      res.status(status).json(body);
    });

    app.put('/hub/uploads/:id/chunk/:idx', auth, raw, async (req, res) => {
      let s = this.ownedUpload(req, res);
      if (s.state !== 'receiving') throw new SquadError('upload_conflict', `upload is ${s.state}`, 409);
      if (this.isExpired(s)) {
        this.rejectUpload(s, 'upload_expired', 'upload session expired');
        throw new SquadError('upload_expired', 'upload session expired', 410);
      }
      const idxRaw = req.params.idx;
      const idx = typeof idxRaw === 'string' && /^\d{1,6}$/.test(idxRaw) ? Number(idxRaw) : -1;
      if (idx < 0 || idx >= s.chunkCount) throw bad('chunk index out of range');
      const body = Buffer.isBuffer(req.body) ? (req.body as Buffer) : Buffer.alloc(0);
      const expectedLen = idx === s.chunkCount - 1 ? s.totalBytes - idx * s.chunkSize : s.chunkSize;
      if (body.length !== expectedLen) throw bad(`chunk ${idx} must be ${expectedLen} bytes, got ${body.length}`);
      const claimed = String(req.headers['x-chunk-sha256'] ?? '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(claimed)) throw bad('x-chunk-sha256 header required');
      const actual = sha256Hex(body);
      if (actual !== claimed) throw new SquadError('chunk_hash_mismatch', 'chunk digest mismatch', 422);
      const prior = s.chunkSha256?.[idx];
      if (prior && prior !== actual) throw new SquadError('upload_conflict', 'chunk already received with a different digest', 409);
      if (idx === 0) {
        // Reject playlists / markup / polyglots as early as possible (no bytes for them ever land in the vault).
        const sniff = validateMp4MagicBytes(body.subarray(0, MP4_SNIFF_BYTES));
        if (!sniff.ok) {
          this.rejectUpload(s, 'invalid_media', `not an MP4 container (${sniff.reason})`);
          throw new SquadError('invalid_media', `not an MP4 container (${sniff.reason})`, 415);
        }
      }
      if (!prior) {
        const dest = this.vault.chunkPath(s.id, idx);
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
        await fs.promises.writeFile(tmp, body);
        await fs.promises.rename(tmp, dest);
      }
      s = this.store.markChunk(s.id, idx, actual);
      res.json({ receivedChunks: s.receivedChunks, complete: s.receivedChunks.length >= s.chunkCount });
    });

    app.post('/hub/uploads/:id/complete', auth, async (req, res) => {
      let s = this.ownedUpload(req, res);
      if (s.state === 'receiving') {
        if (this.isExpired(s)) s = this.rejectUpload(s, 'upload_expired', 'upload session expired');
        else if (new Set(s.receivedChunks).size < s.chunkCount) {
          const { status, body } = this.statusOf(s);
          return void res.status(status).json(body);
        } else {
          s = this.store.setUploadState(s.id, 'finalizing', { assetId: newId('ast') });
        }
      }
      if (s.state === 'finalizing' && this.idleHeld()) {
        const { status, body } = await this.finalizeSerialized(s);
        return void res.status(status).json(body);
      }
      const { status, body } = this.statusOf(s);
      res.status(status).json(body);
    });

    // ---------------- assets ----------------
    app.post('/hub/assets/:id/sign', auth, (req, res) => {
      const member = res.locals.member as HubMember;
      const asset = this.store.getAsset(paramId(req, 'id'));
      if (!asset) throw new SquadError('not_found', 'asset not found', 404);
      const key = this.store.getConfig().signingKeyB64;
      const expMs = this.now() + SIGNED_URL_TTL_MS;
      const mk = (kind: MediaKind) =>
        `/hub/assets/${encodeURIComponent(asset.id)}/${kind}?${signedMediaQuery(key, { memberId: member.id, authVersion: member.authVersion, assetId: asset.id, kind, expMs })}`;
      const out: SignedAssetUrls = { streamUrl: mk('stream'), thumbUrl: asset.thumbRelPath ? mk('thumb') : null, expiresAtMs: expMs };
      res.json(out);
    });

    const mediaRoute = (kind: MediaKind) => async (req: Request, res: Response) => {
      const assetId = paramId(req, 'id');
      this.authorizeMedia(req, assetId, kind);
      const asset = this.store.getAsset(assetId);
      const rel = asset ? (kind === 'stream' ? asset.fileRelPath : asset.thumbRelPath) : null;
      if (!asset || !rel) throw new SquadError('not_found', 'asset not found', 404);
      await sendMediaFile(req, res, this.vault.resolveRel(rel));
    };
    app.get('/hub/assets/:id/stream', mediaRoute('stream'));
    app.get('/hub/assets/:id/thumb', mediaRoute('thumb'));

    app.post('/hub/assets/:id/reactions', auth, json, (req, res) => {
      const member = res.locals.member as HubMember;
      const assetId = paramId(req, 'id');
      if (!this.store.getAsset(assetId)) throw new SquadError('not_found', 'asset not found', 404);
      const emoji = req.body?.emoji;
      if (!REACTIONS.includes(emoji) || typeof req.body?.on !== 'boolean') throw bad('invalid reaction');
      this.store.react(assetId, member.id, emoji, req.body.on);
      const item = this.store.listFeed(member.id, null, 50).items.find((i) => i.asset?.id === assetId);
      if (!item) throw new SquadError('not_found', 'feed item not found', 404);
      this.realtime.broadcast('feed.reaction', { assetId, reactions: item.reactions }, { kind: 'all_members' });
      res.json(item);
    });

    // ---------------- shares ----------------
    app.post('/hub/shares', auth, json, (req, res) => {
      const member = res.locals.member as HubMember;
      const cfg = this.store.getConfig();
      if (!cfg.allowGuestBrowserLinks) throw new SquadError('forbidden', 'browser share links are disabled on this hub', 403);
      const b = req.body ?? {};
      if (typeof b.assetId !== 'string' || !ID_RE.test(b.assetId)) throw bad('assetId required');
      if (!SHARE_EXPIRIES.includes(b.expiresIn)) throw bad('expiresIn must be 24h|7d|never');
      const asset = this.store.getAsset(b.assetId);
      if (!asset) throw new SquadError('not_found', 'asset not found', 404);
      const title = b.title == null ? asset.title : cleanText(b.title, 'title', 1, 120);
      const { share, token } = this.store.createShare({ assetId: asset.id, createdBy: member.id, title, expiresIn: b.expiresIn });
      const out: CreateShareResponse = { share, path: `/s/clip/${token}` };
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(out);
    });

    app.delete('/hub/shares/:id', auth, (req, res) => {
      const member = res.locals.member as HubMember;
      const share = this.store.getShare(paramId(req, 'id'));
      if (!share) throw new SquadError('not_found', 'share not found', 404);
      if (share.createdBy !== member.id && member.role !== 'host') throw new SquadError('forbidden', 'only the creator or host may revoke', 403);
      this.store.revokeShare(share.id);
      this.realtime.disconnectShare(share.id);
      res.json({ ok: true });
    });

    // ---------------- public share capability ----------------
    const resolveShareParam = (req: Request) => {
      const token = req.params.token;
      if (typeof token !== 'string' || !SHARE_TOKEN_RE.test(token)) return null;
      const r = this.store.resolveShare(token);
      return r ? { token, ...r } : null;
    };

    app.get('/s/clip/:token', (req, res) => {
      res.setHeader('Content-Security-Policy', SHARE_PAGE_CSP);
      res.setHeader('Cache-Control', 'no-store');
      res.type('html');
      const r = resolveShareParam(req);
      if (!r) return void res.status(404).send(renderShareUnavailablePage());
      try {
        this.store.incrementShareViews(r.share.id);
      } catch { /* advisory */ }
      res.send(
        renderSharePage({
          shareToken: r.token,
          title: r.share.title || r.asset.title,
          hubName: this.store.getConfig().hubName,
          createdAt: r.share.createdAt,
          durationSec: r.asset.durationSec,
          sizeBytes: r.asset.sizeBytes,
          publicOrigin: this.opts.getPublicOrigin?.() ?? null,
        }),
      );
    });

    app.get('/s/clip/:token/video', async (req, res) => {
      const r = resolveShareParam(req);
      if (!r) throw new SquadError('not_found', 'share not found', 404);
      const dl = req.query.dl === '1';
      await sendMediaFile(req, res, this.vault.resolveRel(r.asset.fileRelPath), dl ? { downloadName: safeDownloadName(r.share.title || r.asset.title) } : {});
    });

    app.get('/s/clip/:token/thumb', async (req, res) => {
      const r = resolveShareParam(req);
      if (!r || !r.asset.thumbRelPath) throw new SquadError('not_found', 'share not found', 404);
      await sendMediaFile(req, res, this.vault.resolveRel(r.asset.thumbRelPath));
    });

    // ---------------- fallbacks ----------------
    app.use((_req, res) => sendError(res, new SquadError('not_found', 'not found', 404)));
    app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof SquadError) return sendError(res, err);
      if (err?.type === 'entity.too.large') return sendError(res, new SquadError('invalid_request', 'payload too large', 413));
      if (err?.type === 'entity.parse.failed') return sendError(res, bad('malformed JSON'));
      this.opts.log?.(`[squad-hub] unhandled: ${err?.message ?? err}`);
      sendError(res, new SquadError('internal', 'internal error', 500));
    });
    return app;
  }

  /** Bearer OR member-bound signed grant. Re-checked on every request (revocation / authVersion bump kills it). */
  private authorizeMedia(req: Request, assetId: string, kind: MediaKind): HubMember {
    if (req.headers.authorization) {
      const m = this.bearer(req);
      if (!m) throw new SquadError('unauthorized', 'invalid member token', 401);
      return m;
    }
    const parsed = parseSignedMediaQuery(assetId, kind, req.query as Record<string, unknown>);
    if (!parsed) throw new SquadError('unauthorized', 'signed URL required', 401);
    const key = this.store.getConfig().signingKeyB64;
    if (!verifyAssetSig(key, parsed.grant, parsed.sig, this.now())) throw new SquadError('forbidden', 'invalid or expired signature', 403);
    const member = this.store.getMember(parsed.grant.memberId);
    if (!member || member.status !== 'active' || member.authVersion !== parsed.grant.authVersion) {
      throw new SquadError('forbidden', 'grant no longer valid', 403);
    }
    return member;
  }
}

async function readHead(absPath: string, n: number): Promise<Buffer> {
  const fh = await fs.promises.open(absPath, 'r');
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}
