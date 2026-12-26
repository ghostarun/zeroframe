// ZeroFrame Squad Hub — isolated HTTP + WebSocket server (W2). Runs inside the hub child process only.
// Zero-trust: loopback origin is NEVER treated as authenticated (the Cloudflare tunnel terminates on 127.0.0.1).
// Only ISquadHubStore / IVault / IRealtimeHub are injected; no ControllerContext here.
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  CHUNK_SIZE_BYTES,
  CLOUDFLARE_TUNNEL_HEADERS,
  HOST_GAME_RETRY_MS,
  HOST_WAIT_HEADER,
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
  type EventAudience,
  type FeedItem,
  type FeedResponse,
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
import { isPhase2Store, isReviewStore, type ISquadPhase2Store, type ISquadReviewStore } from './hubDb.js';
import { isReviewControlMode, type ReviewControlMode, type ReviewRoom } from './reviewRoomProtocol.js';
import { SquadRealtimeHub } from './hubRealtime.js';
import {
  PRESENCE_STATES,
  SUGGESTED_STACK_LABEL,
  evaluateStackCandidate,
  momentBelongsToMatch,
  normalizeGame,
  resolveStackVerification,
  stackLabel,
  type PresenceState,
  type SquadMatch,
  type SquadMoment,
  STACK_WINDOW_MS,
} from './stackMatcher.js';
import { SHARE_PAGE_CSP, renderInvitePage, renderSharePage, renderShareUnavailablePage, safeDownloadName } from './hubSharePage.js';
import { REVIEW_PAGE_CSP, renderReviewRoomHtml } from './hubReviewPage.js';
import {
  canonicalizeOrigin,
  createRebindProof,
  hostKeyFingerprint,
  mintReviewTicket,
  newId,
  verifyReviewTicket,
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
/** Member review tickets cover a long review session; revocation / authVersion bump ends them early. */
const REVIEW_TICKET_TTL_MS = 12 * 60 * 60_000;

// While the host has a game open:
/** Video for all friends together (8 Mbit/s). */
export const HOST_GAME_VIDEO_BYTES_PER_SEC = 1_000_000;
export const HOST_GAME_MAX_VIDEOS = 2;
/** Skipping in a video opens a new request before the old one is gone. */
const VIDEO_SLOT_WAIT_MS = 2_000;
/** A paused video makes room for somebody else after this. Players go on with a new request. */
const VIDEO_STALLED_MS = 60_000;
/** Uploaders up to 9.0.2 cannot wait, so their pieces trickle in (1 Mbit/s: 8 MB in 67 s, below Cloudflare's 100 s). */
const HOST_GAME_OLD_UPLOAD_BYTES_PER_SEC = 125_000;
/** Shorter than the first pause of the uploader (1 s), so that its next question does not land on the line that is cut. */
const REFUSED_UPLOAD_LINGER_MS = 500;

/** Static page for unknown / revoked review rooms (no scripts; safe under REVIEW_PAGE_CSP). */
const REVIEW_ENDED_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">
<title>Review Room Ended or Not Found</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0d12;color:#e6e8ee;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;text-align:center;padding:24px}
div{background:#121621;border:1px solid #252c3e;border-radius:12px;padding:28px 32px;max-width:420px}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#8b93a7}</style>
</head><body><div><h1>Review Room Ended or Not Found</h1><p>This review link was revoked by the host or never existed.</p></div></body></html>`;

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

/**
 * The tunnel also connects from 127.0.0.1, but Cloudflare always sets these headers and a visitor cannot remove them.
 * x-forwarded-for covers any other proxy on this PC. A request without them was made by a program on this PC.
 */
export function cameThroughProxy(headers: http.IncomingHttpHeaders): boolean {
  return [...CLOUDFLARE_TUNNEL_HEADERS, 'x-forwarded-for'].some((h) => headers[h] !== undefined);
}

/** Tells each viewer how long to hold back its next piece, so that all of them together stay under the rate. */
class SendPacer {
  private next = 0;
  constructor(private readonly bytesPerSec: number) {}

  delayMs(bytes: number): number {
    const now = performance.now();
    const at = Math.max(now, this.next);
    this.next = at + (bytes * 1000) / this.bytesPerSec;
    return at - now;
  }
}

/** Passes one piece at a time; a slow or closed viewer stops the reading from disk. */
function paced(delayMs: (bytes: number) => number): Transform {
  let timer: NodeJS.Timeout | undefined;
  return new Transform({
    transform(piece: Buffer, _enc, done) {
      const wait = delayMs(piece.length);
      if (wait > 0) timer = setTimeout(done, wait, null, piece);
      else done(null, piece);
    },
    destroy(err, done) {
      clearTimeout(timer);
      done(err);
    },
  });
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

async function sendMediaFile(req: Request, res: Response, absPath: string, opts: { downloadName?: string; delayMs?: (bytes: number) => number } = {}): Promise<void> {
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
  const file = fs.createReadStream(absPath, { start, end });
  try {
    await (opts.delayMs ? pipeline(file, paced(opts.delayMs), res) : pipeline(file, res));
  } catch {
    res.destroy(); // the viewer left, or the file could not be read
  }
}

// =====================================================================================
// Small validation helpers
// =====================================================================================
const charRange = (a: number, b: number) => String.fromCharCode(a) + '-' + String.fromCharCode(b);
const STRIP_TEXT_RE = new RegExp('[' + [charRange(0, 0x1f), charRange(0x7f, 0x7f), charRange(0x200b, 0x200f), charRange(0x2028, 0x202e), charRange(0x2066, 0x2069)].join('') + ']', 'g');

function bad(message: string): SquadError {
  return new SquadError('invalid_request', message, 400);
}

function hostGame(): SquadError {
  return new SquadError('host_game', 'The host is playing right now. Try again when the game is closed.', 503);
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
  if (err.code === 'host_game') res.setHeader('Retry-After', String(HOST_GAME_RETRY_MS / 1000));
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
  private hostPlaying = false;
  private readonly videoPacer = new SendPacer(HOST_GAME_VIDEO_BYTES_PER_SEC);
  /** Videos on their way to other PCs, oldest first, with the time of their last piece. */
  private readonly remoteVideos = new Map<Response, number>();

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
      reviewStore: isReviewStore(opts.store) ? opts.store : null,
      resolveReviewTicket: (t) => this.resolveReviewTicket(t),
      hostPlaying: () => this.hostPlaying,
      now: this.now,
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
    if (isReviewStore(this.store)) {
      for (const room of this.store.listReviewRooms().filter((r) => r.hostMemberId === memberId)) {
        this.store.revokeReviewRoom(room.id);
        this.realtime.closeReviewRoomSockets(room.id);
      }
    }
    this.realtime.broadcast('member.revoked', { memberId }, { kind: 'all_members' });
    return m;
  }

  /** The host opened or closed a game. Friends are told at once, so waiting uploads go on without asking. */
  setHostPlaying(playing: boolean): void {
    if (this.hostPlaying === playing) return;
    this.hostPlaying = playing;
    if (playing) for (const res of [...this.remoteVideos.keys()].slice(HOST_GAME_MAX_VIDEOS)) res.destroy();
    this.realtime.broadcast('host.playing', { playing }, { kind: 'all_members' });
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

  /** Answered before the body is read. Node would still fetch the rest at full speed, so the line is cut soon after. */
  private uploadWaits = (req: Request, res: Response, next: NextFunction): void => {
    if (!this.hostPlaying || req.headers[HOST_WAIT_HEADER] === undefined) return next();
    this.slowBodyWhilePlaying(req, res, () => sendError(res, hostGame()));
    // Not at once: that could lose the answer on its way.
    setTimeout(() => { if (!req.complete) req.destroy(); }, REFUSED_UPLOAD_LINGER_MS).unref();
  };

  private slowBodyWhilePlaying = (req: Request, _res: Response, next: NextFunction): void => {
    req.on('data', (piece: Buffer) => {
      if (!this.hostPlaying) return;
      req.pause();
      setTimeout(() => req.resume(), (piece.length * 1000) / HOST_GAME_OLD_UPLOAD_BYTES_PER_SEC);
    });
    next(); // the body parser listens in the same tick, so it misses nothing
  };

  /** Videos for friends are few and slow while the host plays. On the host's own PC nothing is limited. */
  private async sendVideo(req: Request, res: Response, absPath: string, opts: { downloadName?: string } = {}): Promise<void> {
    if (!cameThroughProxy(req.headers)) return sendMediaFile(req, res, absPath, opts);
    const giveUpAt = Date.now() + VIDEO_SLOT_WAIT_MS;
    while (this.hostPlaying && this.remoteVideos.size >= HOST_GAME_MAX_VIDEOS) {
      const stalled = [...this.remoteVideos].find(([, lastPieceAt]) => Date.now() - lastPieceAt > VIDEO_STALLED_MS);
      stalled?.[0].destroy();
      if (Date.now() >= giveUpAt || res.closed) throw hostGame();
      await sleep(100);
    }
    if (res.closed) return;
    this.remoteVideos.set(res, Date.now());
    res.once('close', () => this.remoteVideos.delete(res));
    const delayMs = (bytes: number) => {
      if (this.remoteVideos.has(res)) this.remoteVideos.set(res, Date.now());
      return this.hostPlaying ? this.videoPacer.delayMs(bytes) : 0;
    };
    await sendMediaFile(req, res, absPath, { ...opts, delayMs });
  }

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
        return { status: 202, body: { state: 'finalizing', ...base, assetId: s.assetId ?? '', ...(this.hostPlaying ? { hostPlaying: true as const } : {}) } };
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
        thumbRelPath: pub.thumbRelPath ?? null,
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
      const memberIds = this.store.listMembers().filter((m) => this.canSee(m, asset)).map((m) => m.id);
      if (item) this.realtime.broadcast('feed.item', { ...item, myReactions: [] }, { kind: 'members', memberIds });
    } catch { /* feed is advisory */ }
  }

  /** A view that was asked for belongs to the players of that match, not to the whole squad. */
  private canSee(member: HubMember, asset: SquadAsset): boolean {
    if (asset.kind !== 'pov_clip' || !asset.momentId || asset.uploaderId === member.id || member.role === 'host') return true;
    if (!isPhase2Store(this.store)) return false;
    const moment = this.store.getSquadMoment(asset.momentId);
    return !!moment && !!this.store.getSquadMatch(moment.squadMatchId)?.participants.includes(member.id);
  }

  private visibleAsset(member: HubMember, assetId: string): SquadAsset {
    const asset = this.store.getAsset(assetId);
    if (!asset || !this.canSee(member, asset)) throw new SquadError('not_found', 'asset not found', 404);
    return asset;
  }

  private feedFor(member: HubMember, before: string | null, limit: number): FeedResponse {
    const items: FeedItem[] = [];
    let page: FeedResponse;
    do {
      page = this.store.listFeed(member.id, before, limit - items.length);
      items.push(...page.items.filter((i) => !i.asset || this.canSee(member, i.asset)));
      before = page.nextBefore;
    } while (before && items.length < limit);
    return { items, nextBefore: before };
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
      res.json({ serverUtcMs: this.now(), hostPlaying: this.hostPlaying });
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
      res.json(this.feedFor(res.locals.member as HubMember, before, limit));
    });

    app.get('/hub/snapshot', auth, (_req, res) => {
      const member = res.locals.member as HubMember;
      const snap: HubSnapshot = {
        sessionEpoch: this.sessionEpoch,
        seq: this.realtime.currentSeq(),
        members: this.store.listMembers().filter((m) => m.status === 'active').map(publicMember),
        feed: this.feedFor(member, null, 20),
      };
      res.json(snap);
    });

    // ---------------- uploads ----------------
    app.post('/hub/uploads/init', auth, this.uploadWaits, json, (req, res) => {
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

    app.delete('/hub/uploads/:id', auth, (req, res) => {
      const s = this.ownedUpload(req, res);
      if (s.state === 'receiving' || s.state === 'finalizing') this.rejectUpload(s, 'invalid_request', 'The upload was stopped.');
      res.json({ ok: true });
    });

    app.put('/hub/uploads/:id/chunk/:idx', auth, this.uploadWaits, this.slowBodyWhilePlaying, raw, async (req, res) => {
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
      const asset = this.visibleAsset(member, paramId(req, 'id'));
      const key = this.store.getConfig().signingKeyB64;
      const expMs = this.now() + SIGNED_URL_TTL_MS;
      const mk = (kind: MediaKind) =>
        `/hub/assets/${encodeURIComponent(asset.id)}/${kind}?${signedMediaQuery(key, { memberId: member.id, authVersion: member.authVersion, assetId: asset.id, kind, expMs })}`;
      const out: SignedAssetUrls = { streamUrl: mk('stream'), thumbUrl: asset.thumbRelPath ? mk('thumb') : null, expiresAtMs: expMs };
      res.json(out);
    });

    const mediaRoute = (kind: MediaKind) => async (req: Request, res: Response) => {
      const assetId = paramId(req, 'id');
      const asset = this.visibleAsset(this.authorizeMedia(req, assetId, kind), assetId);
      const rel = kind === 'stream' ? asset.fileRelPath : asset.thumbRelPath;
      if (!rel) throw new SquadError('not_found', 'asset not found', 404);
      // The Studio is another origin than the hub: without this the browser refuses to show the video there.
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      const file = this.vault.resolveRel(rel);
      await (kind === 'stream' ? this.sendVideo(req, res, file) : sendMediaFile(req, res, file));
    };
    app.get('/hub/assets/:id/stream', mediaRoute('stream'));
    app.get('/hub/assets/:id/thumb', mediaRoute('thumb'));

    app.post('/hub/assets/:id/reactions', auth, json, (req, res) => {
      const member = res.locals.member as HubMember;
      const assetId = paramId(req, 'id');
      const asset = this.visibleAsset(member, assetId);
      const emoji = req.body?.emoji;
      if (!REACTIONS.includes(emoji) || typeof req.body?.on !== 'boolean') throw bad('invalid reaction');
      this.store.react(assetId, member.id, emoji, req.body.on);
      // The clip can be far down the feed: read the page that ends just after it.
      const item = this.store.listFeed(member.id, new Date(Date.parse(asset.createdAt) + 5000).toISOString(), 50).items.find((i) => i.asset?.id === assetId);
      if (!item) throw new SquadError('not_found', 'feed item not found', 404);
      this.realtime.broadcast('feed.reaction', { assetId, reactions: item.reactions }, { kind: 'all_members' });
      res.json(item);
    });

    app.delete('/hub/assets/:id', auth, (req, res) => {
      const member = res.locals.member as HubMember;
      const asset = this.store.getAsset(paramId(req, 'id'));
      if (!asset) throw new SquadError('not_found', 'asset not found', 404);
      if (asset.uploaderId !== member.id && member.role !== 'host') throw new SquadError('forbidden', 'only the uploader or host may delete', 403);
      this.vault.deleteAssetFile?.(asset);
      this.store.deleteAsset(asset.id); // also switches off its browser links
      if (isReviewStore(this.store)) {
        for (const room of this.store.listReviewRooms().filter((r) => r.assetId === asset.id)) {
          this.store.revokeReviewRoom(room.id);
          this.realtime.closeReviewRoomSockets(room.id);
        }
      }
      this.realtime.broadcast('asset.deleted', { assetId: asset.id }, { kind: 'all_members' });
      res.json({ ok: true });
    });

    // ---------------- Phase 2: presence, stacks, multi-POV moments ----------------
    app.post('/hub/presence', auth, json, (req, res) => {
      const p2 = this.phase2();
      const member = res.locals.member as HubMember;
      const b = req.body ?? {};
      if (!PRESENCE_STATES.includes(b.state)) throw bad('state must be idle|in_game|in_match|offline');
      const state = b.state as PresenceState;
      const game = b.game == null || b.game === '' ? null : cleanText(b.game, 'game', 1, 64);
      const mapName = b.mapName == null || b.mapName === '' ? null : cleanText(b.mapName, 'mapName', 1, 64);
      let matchStartedAtUtc: string | null = null;
      if (b.matchStartedAtUtc != null) {
        const t = typeof b.matchStartedAtUtc === 'number' ? b.matchStartedAtUtc : Date.parse(String(b.matchStartedAtUtc));
        if (!Number.isFinite(t) || t <= 0) throw bad('matchStartedAtUtc must be an ISO timestamp or epoch ms');
        matchStartedAtUtc = new Date(t).toISOString();
      }
      if (state === 'in_match' && (!game || !matchStartedAtUtc)) throw bad('in_match requires game and matchStartedAtUtc');
      let inPartyWith: string[] = [];
      if (b.inPartyWith != null) {
        if (!Array.isArray(b.inPartyWith) || b.inPartyWith.length > 16 || !b.inPartyWith.every((x: unknown) => typeof x === 'string' && ID_RE.test(x))) {
          throw bad('inPartyWith must be an array of up to 16 member ids');
        }
        inPartyWith = b.inPartyWith;
      }
      const presence = p2.upsertPresence({
        memberId: member.id, state, game: state === 'offline' ? null : game, mapName: state === 'offline' ? null : mapName,
        matchStartedAtUtc: state === 'in_match' ? matchStartedAtUtc : null, inPartyWith: state === 'in_match' ? inPartyWith : [],
      });
      this.realtime.broadcast('presence.updated', { memberId: member.id, presence: presence.state }, { kind: 'all_members' });
      const changed = this.reconcileStacks(p2);
      const mine = changed.filter((m) => m.participants.includes(member.id)).map((m) => this.stackView(p2, m));
      res.json({ presence, stacks: mine });
    });

    app.get('/hub/stacks', auth, (req, res) => {
      const p2 = this.phase2();
      const limitRaw = Number(req.query.limit ?? 20);
      const limit = Number.isInteger(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 20;
      const presence = p2.listPresence().filter((p) => p.state !== 'offline');
      const me = (res.locals.member as HubMember).id;
      const online = this.realtime.connectedMemberIds();
      res.json({
        presence,
        // `online` is the live connection: a PC that lost power never says goodbye.
        members: this.store.listMembers().filter((m) => m.status === 'active').map((m) => ({ ...publicMember(m), online: online.has(m.id) })),
        stacks: p2.listSquadMatches({ limit }).map((m) => ({
          ...this.stackView(p2, m),
          moments: m.participants.includes(me)
            ? p2.listSquadMoments(m.id).map((mo) => ({
              ...mo,
              contributorIds: [...new Set(mo.assetIds.map((id) => this.store.getAsset(id)?.uploaderId).filter((id): id is string => !!id))],
            }))
            : [],
        })),
        suggestedLabel: SUGGESTED_STACK_LABEL,
      });
    });

    app.post('/hub/stacks/:id/confirm', auth, (req, res) => {
      const p2 = this.phase2();
      const member = res.locals.member as HubMember;
      const match = p2.getSquadMatch(paramId(req, 'id'));
      if (!match) throw new SquadError('not_found', 'stack not found', 404);
      if (!match.participants.includes(member.id)) throw new SquadError('forbidden', 'only stack participants may confirm the party', 403);
      // Also after the match: nobody confirms a party while still playing.
      let next = p2.addSquadMatchConfirmation(match.id, member.id);
      const v = resolveStackVerification(next.participants, p2.listPresence(), next.confirmedBy);
      if (v.verified && !next.verified) next = p2.updateSquadMatch(next.id, { verified: true });
      this.broadcastStack(p2, next);
      res.json(this.stackView(p2, next));
    });

    app.post('/hub/moments', auth, json, (req, res) => {
      const p2 = this.phase2();
      const member = res.locals.member as HubMember;
      const b = req.body ?? {};
      if (typeof b.squadMatchId !== 'string' || !ID_RE.test(b.squadMatchId)) throw bad('squadMatchId required');
      const match = p2.getSquadMatch(b.squadMatchId);
      if (!match) throw new SquadError('not_found', 'stack not found', 404);
      if (!match.participants.includes(member.id)) throw new SquadError('forbidden', 'only stack participants may request a moment', 403);
      // A4 privacy guardrail: POV requests only for party-verified stacks (never timing-only suggestions).
      if (!match.verified) throw new SquadError('forbidden', `stack is not verified: ${SUGGESTED_STACK_LABEL}`, 403);
      const tRaw = b.momentUtc ?? this.now();
      const t = typeof tRaw === 'number' ? tRaw : Date.parse(String(tRaw));
      if (!Number.isFinite(t) || t <= 0) throw bad('momentUtc must be an ISO timestamp or epoch ms');
      if (!momentBelongsToMatch(match, t, this.now())) throw bad('This moment is not part of the match.');
      const preSec = b.preSec == null ? 15 : Number(b.preSec);
      const postSec = b.postSec == null ? 10 : Number(b.postSec);
      if (!Number.isInteger(preSec) || !Number.isInteger(postSec)) throw bad('preSec/postSec must be integers');
      const label = b.label == null || b.label === '' ? '' : cleanText(b.label, 'label', 1, 80);
      const moment = p2.createSquadMoment({ squadMatchId: match.id, requestedBy: member.id, momentUtc: new Date(t).toISOString(), preSec, postSec, label });
      this.emit('moment.requested', {
        momentId: moment.id, squadMatchId: match.id, requestedBy: member.id, momentUtc: moment.momentUtc,
        preSec: moment.preSec, postSec: moment.postSec, label: moment.label,
      }, { kind: 'members', memberIds: match.participants });
      res.status(201).json(moment);
    });

    app.get('/hub/moments/:id', auth, (req, res) => {
      const p2 = this.phase2();
      const { moment, match } = this.momentFor(p2, req, res.locals.member as HubMember);
      res.json({ moment, stack: this.stackView(p2, match), assets: moment.assetIds.map((id) => this.store.getAsset(id)).filter((a): a is SquadAsset => !!a) });
    });

    app.post('/hub/moments/:id/attach', auth, json, (req, res) => {
      const p2 = this.phase2();
      const member = res.locals.member as HubMember;
      const { moment, match } = this.momentFor(p2, req, member);
      const assetId = req.body?.assetId;
      if (typeof assetId !== 'string' || !ID_RE.test(assetId)) throw bad('assetId required');
      const asset = this.store.getAsset(assetId);
      if (!asset) throw new SquadError('not_found', 'asset not found', 404);
      if (asset.uploaderId !== member.id) throw new SquadError('forbidden', 'only your own POV can be attached', 403);
      if (asset.momentId && asset.momentId !== moment.id) throw new SquadError('upload_conflict', 'asset already attached to another moment', 409);
      const assetIds = moment.assetIds.includes(assetId) ? moment.assetIds : [...moment.assetIds, assetId];
      const contributors = new Set(assetIds.map((id) => (id === assetId ? asset : this.store.getAsset(id))?.uploaderId).filter(Boolean));
      const complete = match.participants.every((id) => contributors.has(id));
      const offset = Number(req.body?.syncOffsetMs ?? 0);
      if (!Number.isFinite(offset) || Math.abs(offset) > 120_000) throw bad('syncOffsetMs out of range');
      const next = p2.attachSquadMomentAsset(moment.id, assetId, complete ? 'complete' : 'collecting', Math.trunc(offset));
      this.emit('moment.asset_attached', {
        momentId: next.id, squadMatchId: match.id, assetId, uploaderId: member.id, assetIds: next.assetIds, status: next.status,
      }, { kind: 'members', memberIds: match.participants });
      res.json(next);
    });

    // ---------------- Phase 3: frame-synced review rooms ----------------
    app.post('/hub/reviews', auth, json, (req, res) => {
      const rv = this.reviews();
      const member = res.locals.member as HubMember;
      const b = req.body ?? {};
      if (typeof b.assetId !== 'string' || !ID_RE.test(b.assetId)) throw bad('assetId required');
      const asset = this.visibleAsset(member, b.assetId);
      const title = b.title == null || b.title === '' ? asset.title : cleanText(b.title, 'title', 1, 120);
      let controlMode: ReviewControlMode = 'host_leads';
      if (b.controlMode != null) {
        if (!isReviewControlMode(b.controlMode)) throw bad('controlMode must be host_leads|shared');
        controlMode = b.controlMode;
      }
      const { room, roomToken } = rv.createReviewRoom({ assetId: asset.id, title, hostMemberId: member.id, controlMode });
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({ room, roomToken, shareUrl: `/s/review/${roomToken}`, ...this.reviewTicketFor(member, room.id) });
    });

    app.get('/hub/reviews', auth, (_req, res) => {
      res.json({ rooms: this.reviews().listReviewRooms() });
    });

    app.get('/hub/reviews/:id', auth, (req, res) => {
      const rv = this.reviews();
      const member = res.locals.member as HubMember;
      const room = rv.getReviewRoom(paramId(req, 'id'));
      if (!room || room.revokedAt) throw new SquadError('not_found', 'review room not found', 404);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ room, strokes: rv.listReviewStrokes(room.id), tags: rv.listReviewTags(room.id), ...this.reviewTicketFor(member, room.id) });
    });

    app.post('/hub/reviews/:id/revoke', auth, (req, res) => {
      const rv = this.reviews();
      const member = res.locals.member as HubMember;
      const room = rv.getReviewRoom(paramId(req, 'id'));
      if (!room) throw new SquadError('not_found', 'review room not found', 404);
      if (room.hostMemberId !== member.id && member.role !== 'host') throw new SquadError('forbidden', 'only the room host or hub host may revoke', 403);
      const revoked = rv.revokeReviewRoom(room.id);
      const closedSockets = this.realtime.closeReviewRoomSockets(room.id);
      res.json({ ok: true, room: revoked, closedSockets });
    });

    app.get('/hub/reviews/:id/media', async (req, res) => {
      const rv = this.reviews();
      const room = this.authorizeReviewMedia(rv, req, paramId(req, 'id'));
      const asset = this.store.getAsset(room.assetId);
      if (!asset) throw new SquadError('not_found', 'asset not found', 404);
      // Capability-gated (roomToken / ticket / bearer, re-checked per Range request), so Studio's <video> on the
      // loopback controller origin may load it cross-origin.
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      await this.sendVideo(req, res, this.vault.resolveRel(asset.fileRelPath));
    });

    // ---------------- shares ----------------
    app.post('/hub/shares', auth, json, (req, res) => {
      const member = res.locals.member as HubMember;
      const cfg = this.store.getConfig();
      if (!cfg.allowGuestBrowserLinks) throw new SquadError('forbidden', 'browser share links are disabled on this hub', 403);
      const b = req.body ?? {};
      if (typeof b.assetId !== 'string' || !ID_RE.test(b.assetId)) throw bad('assetId required');
      if (!SHARE_EXPIRIES.includes(b.expiresIn)) throw bad('expiresIn must be 24h|7d|never');
      const asset = this.visibleAsset(member, b.assetId);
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

    // Friends click the invite before they paste it.
    app.get('/', (_req, res) => {
      res.setHeader('Content-Security-Policy', SHARE_PAGE_CSP);
      res.setHeader('Cache-Control', 'no-store');
      res.type('html').send(renderInvitePage());
    });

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
      await this.sendVideo(req, res, this.vault.resolveRel(r.asset.fileRelPath), dl ? { downloadName: safeDownloadName(r.share.title || r.asset.title) } : {});
    });

    app.get('/s/clip/:token/thumb', async (req, res) => {
      const r = resolveShareParam(req);
      if (!r || !r.asset.thumbRelPath) throw new SquadError('not_found', 'share not found', 404);
      await sendMediaFile(req, res, this.vault.resolveRel(r.asset.thumbRelPath));
    });

    // ---------------- public review-room capability (browser guests) ----------------
    app.get('/s/review/:roomToken', (req, res) => {
      res.setHeader('Content-Security-Policy', REVIEW_PAGE_CSP);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      const roomToken = req.params.roomToken;
      const rv = isReviewStore(this.store) ? this.store : null;
      const room = rv && typeof roomToken === 'string' && SHARE_TOKEN_RE.test(roomToken) ? rv.getReviewRoomByToken(roomToken) : null;
      if (!rv || !room || room.revokedAt) return void res.status(404).send(REVIEW_ENDED_HTML);
      res.status(200).send(
        renderReviewRoomHtml({
          roomId: room.id,
          roomToken,
          title: room.title,
          hubName: this.store.getConfig().hubName,
          mediaUrl: `/hub/reviews/${encodeURIComponent(room.id)}/media?roomToken=${encodeURIComponent(roomToken)}`,
          controlMode: room.controlMode,
          initialStrokes: rv.listReviewStrokes(room.id),
          initialTags: rv.listReviewTags(room.id),
        }),
      );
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

  // ---------------------------------------------------------------------------------
  // Phase 2 helpers
  // ---------------------------------------------------------------------------------
  private phase2(): ISquadPhase2Store {
    const s = this.store as unknown as Partial<ISquadPhase2Store>;
    if (typeof s.upsertPresence !== 'function' || typeof s.createSquadMatch !== 'function' || typeof s.createSquadMoment !== 'function') {
      throw new SquadError('hub_disabled', 'squad presence/stacks are not supported by this hub store', 503);
    }
    return s as ISquadPhase2Store;
  }

  private reviews(): ISquadReviewStore {
    if (!isReviewStore(this.store)) throw new SquadError('hub_disabled', 'review rooms are not supported by this hub store', 503);
    return this.store;
  }

  /** Room-scoped member ticket (Studio WS + media). Never the member bearer token. */
  private reviewTicketFor(member: HubMember, roomId: string): { memberTicket: string; memberTicketExpiresAtMs: number } {
    const expMs = this.now() + REVIEW_TICKET_TTL_MS;
    const memberTicket = mintReviewTicket(this.store.getConfig().signingKeyB64, { roomId, memberId: member.id, authVersion: member.authVersion, expMs });
    return { memberTicket, memberTicketExpiresAtMs: expMs };
  }

  /** HMAC + expiry + member still active at the same authVersion (revocation kills tickets instantly). */
  private resolveReviewTicket(ticket: unknown): { member: HubMember; roomId: string } | null {
    try {
      const g = verifyReviewTicket(this.store.getConfig().signingKeyB64, ticket, this.now());
      if (!g || !ID_RE.test(g.roomId)) return null;
      const member = this.store.getMember(g.memberId);
      if (!member || member.status !== 'active' || member.authVersion !== g.authVersion) return null;
      return { member, roomId: g.roomId };
    } catch {
      return null;
    }
  }

  /**
   * Review media: member Bearer (room must exist and be active => else 404) OR `?roomToken=` capability
   * (must resolve to this exact, non-revoked room => else 401). Re-checked on every Range request.
   */
  private authorizeReviewMedia(rv: ISquadReviewStore, req: Request, roomId: string): ReviewRoom {
    if (req.headers.authorization) {
      if (!this.bearer(req)) throw new SquadError('unauthorized', 'invalid member token', 401);
      const room = rv.getReviewRoom(roomId);
      if (!room || room.revokedAt) throw new SquadError('not_found', 'review room not found', 404);
      return room;
    }
    if (typeof req.query.ticket === 'string') {
      const t = this.resolveReviewTicket(req.query.ticket);
      if (!t || t.roomId !== roomId) throw new SquadError('unauthorized', 'review ticket invalid or expired', 401);
      const room = rv.getReviewRoom(roomId);
      if (!room || room.revokedAt) throw new SquadError('unauthorized', 'review room revoked', 401);
      return room;
    }
    const token = typeof req.query.roomToken === 'string' ? req.query.roomToken : null;
    if (!token || !SHARE_TOKEN_RE.test(token)) throw new SquadError('unauthorized', 'room token required', 401);
    const room = rv.getReviewRoomByToken(token);
    if (!room || room.id !== roomId || room.revokedAt) throw new SquadError('unauthorized', 'room token invalid or revoked', 401);
    return room;
  }

  /**
   * Phase 2 events beyond the frozen HubEventMap shapes (extra fields / 'moment.asset_attached').
   * Contracts are frozen, so the payload is widened here; frame envelope + audience rules are unchanged.
   */
  private emit(event: string, data: Record<string, unknown>, audience: EventAudience): void {
    (this.realtime.broadcast as (e: string, d: unknown, a: EventAudience) => void).call(this.realtime, event, data, audience);
  }

  private stackView(p2: ISquadPhase2Store, m: SquadMatch) {
    const v = resolveStackVerification(m.participants, p2.listPresence(), m.confirmedBy);
    const verified = m.verified || v.verified;
    return {
      ...m,
      verified,
      label: stackLabel(verified),
      autoPovEnabled: verified && !m.endedAt,
      confirmedMemberIds: v.confirmedMemberIds,
    };
  }

  private broadcastStack(p2: ISquadPhase2Store, m: SquadMatch): void {
    const view = this.stackView(p2, m);
    this.emit('stack.updated', {
      squadMatchId: m.id, memberIds: m.participants, game: m.game, mapName: m.mapName, verified: view.verified,
      label: view.label, autoPovEnabled: view.autoPovEnabled, endedAt: m.endedAt,
    }, { kind: 'members', memberIds: m.participants });
  }

  /**
   * Runs the pure matcher over current presence and persists the result: creates / extends active squad_matches,
   * re-evaluates verification (explicit confirmation only; sticky once verified), and ends stacks that fell below
   * 2 members still in that match. Returns every match that changed (each was broadcast to its participants).
   */
  private reconcileStacks(p2: ISquadPhase2Store): SquadMatch[] {
    const presences = p2.listPresence();
    const active = p2.listSquadMatches({ activeOnly: true, limit: 500 });
    const changed = new Map<string, SquadMatch>();
    /** The same players can be in their next match before the hub heard that the last one ended. */
    const sameStart = (m: SquadMatch, startedAt: string | null) => Math.abs(Date.parse(m.startedAt) - Date.parse(startedAt ?? '')) <= STACK_WINDOW_MS;
    for (const c of evaluateStackCandidate(presences)) {
      const existing = active.find((m) => normalizeGame(m.game) === c.game && sameStart(m, c.startedAtUtc) && m.participants.some((id) => c.memberIds.includes(id)));
      if (!existing) {
        // A lost connection in the middle of a match ends it here; the same match must not show up twice.
        const same = p2.listSquadMatches({ limit: 20 }).find((m) => m.endedAt && normalizeGame(m.game) === c.game
          && sameStart(m, c.startedAtUtc)
          && m.participants.filter((id) => c.memberIds.includes(id)).length >= 2);
        if (same) {
          const reopened = p2.updateSquadMatch(same.id, { endedAt: null, participants: [...new Set([...same.participants, ...c.memberIds])], mapName: same.mapName ?? c.mapName });
          active.push(reopened);
          changed.set(reopened.id, reopened);
          continue;
        }
        const created = p2.createSquadMatch({ game: c.game, mapName: c.mapName, startedAt: c.startedAtUtc, participants: c.memberIds, verified: c.verified, confirmedBy: [] });
        active.push(created);
        changed.set(created.id, created);
        continue;
      }
      const participants = [...new Set([...existing.participants, ...c.memberIds])].sort();
      const verified = existing.verified || resolveStackVerification(participants, presences, existing.confirmedBy).verified;
      const sameMembers = participants.length === existing.participants.length;
      if (sameMembers && verified === existing.verified && (existing.mapName || !c.mapName)) continue;
      const updated = p2.updateSquadMatch(existing.id, { participants, verified, mapName: existing.mapName ?? c.mapName });
      active.splice(active.indexOf(existing), 1, updated);
      changed.set(updated.id, updated);
    }
    const byId = new Map(presences.map((p) => [p.memberId, p]));
    const nowIso = new Date(this.now()).toISOString();
    for (const m of active) {
      const stillIn = m.participants.filter((id) => {
        const p = byId.get(id);
        return p?.state === 'in_match' && normalizeGame(p.game) === normalizeGame(m.game) && sameStart(m, p.matchStartedAtUtc);
      });
      if (stillIn.length < 2) changed.set(m.id, p2.updateSquadMatch(m.id, { endedAt: nowIso }));
    }
    for (const m of changed.values()) this.broadcastStack(p2, m);
    return [...changed.values()];
  }

  private momentFor(p2: ISquadPhase2Store, req: Request, member: HubMember): { moment: SquadMoment; match: SquadMatch } {
    const moment = p2.getSquadMoment(paramId(req, 'id'));
    const match = moment ? p2.getSquadMatch(moment.squadMatchId) : null;
    if (!moment || !match) throw new SquadError('not_found', 'moment not found', 404);
    if (!match.participants.includes(member.id) && member.role !== 'host') throw new SquadError('not_found', 'moment not found', 404);
    return { moment, match };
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
