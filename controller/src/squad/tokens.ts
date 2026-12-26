// ZeroFrame Squad Hub — pure crypto / validation helpers (W0, frozen). Node built-ins only; no I/O.
import crypto from 'node:crypto';
import {
  ALLOWED_MP4_MAJOR_BRANDS,
  ALLOWED_MP4_TOP_LEVEL_BOXES,
  type MediaKind,
  type Mp4ValidationResult,
  type RebindProof,
  type SignedMediaGrant,
} from './contracts.js';

// =====================================================================================
// Opaque tokens, ids, hashing
// =====================================================================================

/** Opaque bearer secret (member / share / room tokens). Default 32 bytes => 43 base64url chars. */
export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Tokens are stored only as sha256 hex. */
export function hashTokenSha256(token: string): string {
  return sha256Hex(String(token ?? ''));
}

/** Constant-time compare of two hex digests. Returns false (never throws) on malformed/mismatched-length input. */
export function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || a.length !== b.length || a.length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** Hash the presented token and compare in constant time to a stored sha256 hex. */
export function verifyTokenHash(presentedToken: string, storedHashHex: string): boolean {
  if (typeof presentedToken !== 'string' || presentedToken.length === 0 || presentedToken.length > 512) return false;
  return safeEqualHex(hashTokenSha256(presentedToken), storedHashHex);
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
}

// =====================================================================================
// Invite codes: ZF-XXXX-XXXX (32-symbol alphabet, no 0/O/1/I => 40 bits)
// =====================================================================================
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateInviteCode(): string {
  // 256 % 32 === 0 => unbiased.
  const pick = () => Array.from(crypto.randomBytes(4), (b) => INVITE_ALPHABET[b % 32]).join('');
  return `ZF-${pick()}-${pick()}`;
}

/** Case/dash-insensitive canonical form ('zf-abcd-efgh' / 'ABCDEFGH' => 'ABCDEFGH'). */
export function normalizeInviteCode(raw: string): string {
  return String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^ZF(?=[A-Z0-9]{8}$)/, '');
}

/** Invite codes are stored as sha256Hex(normalizeInviteCode(code)). */
export function hashInviteCode(raw: string): string {
  return sha256Hex(normalizeInviteCode(raw));
}

// =====================================================================================
// A3: Host identity (Ed25519) + rebind challenge signatures
// =====================================================================================
export interface HostKeypairPem { publicKeyPem: string; privateKeyPem: string }

export function generateHostKeypair(): HostKeypairPem {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

/** sha256 hex of the SPKI DER — advisory fingerprint shown in hello/UI. */
export function hostKeyFingerprint(publicKeyPem: string): string {
  const der = crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return sha256Hex(der);
}

/** Sign arbitrary bytes with an Ed25519 private key. Returns base64url. */
export function signChallenge(privateKeyPem: string, payload: string | Buffer): string {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  return crypto.sign(null, data, crypto.createPrivateKey(privateKeyPem)).toString('base64url');
}

/** Verify an Ed25519 base64url signature. Never throws. */
export function verifyChallengeSignature(publicKeyPem: string, payload: string | Buffer, signatureB64Url: string): boolean {
  try {
    if (typeof signatureB64Url !== 'string' || !/^[A-Za-z0-9_-]+$/.test(signatureB64Url)) return false;
    const sig = Buffer.from(signatureB64Url, 'base64url');
    if (sig.length !== 64) return false;
    const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    return crypto.verify(null, data, crypto.createPublicKey(publicKeyPem), sig);
  } catch {
    return false;
  }
}

/** Lowercase scheme+host(+non-default port), no path/trailing slash. Throws on non-http(s) or credentials in URL. */
export function canonicalizeOrigin(rawUrl: string): string {
  const u = new URL(String(rawUrl ?? '').trim());
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('origin must be http(s)');
  if (u.username || u.password) throw new Error('origin must not carry credentials');
  return u.origin.toLowerCase();
}

/** Canonical, unambiguous signing payload for RebindProof (fields are newline-free by construction). */
export function canonicalRebindPayload(p: Omit<RebindProof, 'signature'>): string {
  for (const f of [p.hubId, p.canonicalOrigin, p.nonce]) {
    if (typeof f !== 'string' || /[\r\n]/.test(f)) throw new Error('invalid rebind field');
  }
  return [
    'zeroframe-squad-rebind',
    `v=${p.v}`,
    `hub=${p.hubId}`,
    `origin=${p.canonicalOrigin}`,
    `epoch=${Math.trunc(p.sessionEpoch)}`,
    `nonce=${p.nonce}`,
    `exp=${Math.trunc(p.expiresAtMs)}`,
  ].join('\n');
}

export function createRebindProof(
  privateKeyPem: string,
  fields: Omit<RebindProof, 'signature' | 'v'>,
): RebindProof {
  const unsigned: Omit<RebindProof, 'signature'> = { v: 1, ...fields };
  return { ...unsigned, signature: signChallenge(privateKeyPem, canonicalRebindPayload(unsigned)) };
}

export type RebindVerifyResult =
  | { ok: true }
  | { ok: false; reason: 'bad_signature' | 'hub_mismatch' | 'origin_mismatch' | 'nonce_mismatch' | 'expired' | 'epoch_rollback' | 'malformed' };

/** Client-side verification against the PINNED key + expected values. */
export function verifyRebindProof(
  proof: RebindProof,
  expected: { pinnedPublicKeyPem: string; hubId: string; origin: string; nonce: string; minEpoch: number },
  nowMs = Date.now(),
): RebindVerifyResult {
  if (!proof || proof.v !== 1 || typeof proof.signature !== 'string' || !Number.isFinite(proof.sessionEpoch) || !Number.isFinite(proof.expiresAtMs)) {
    return { ok: false, reason: 'malformed' };
  }
  let payload: string;
  try {
    payload = canonicalRebindPayload(proof);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!verifyChallengeSignature(expected.pinnedPublicKeyPem, payload, proof.signature)) return { ok: false, reason: 'bad_signature' };
  if (proof.hubId !== expected.hubId) return { ok: false, reason: 'hub_mismatch' };
  let wantOrigin: string;
  try {
    wantOrigin = canonicalizeOrigin(expected.origin);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (proof.canonicalOrigin !== wantOrigin) return { ok: false, reason: 'origin_mismatch' };
  if (proof.nonce !== expected.nonce) return { ok: false, reason: 'nonce_mismatch' };
  if (proof.expiresAtMs < nowMs) return { ok: false, reason: 'expired' };
  if (proof.sessionEpoch < expected.minEpoch) return { ok: false, reason: 'epoch_rollback' };
  return { ok: true };
}

// =====================================================================================
// A6: member-bound signed media URLs (HMAC-SHA256)
// =====================================================================================
function mediaGrantPayload(g: SignedMediaGrant): string {
  return `zf-media-v1|${g.memberId}|${Math.trunc(g.authVersion)}|${g.assetId}|${g.kind}|${Math.trunc(g.expMs)}`;
}

export function signAssetUrl(keyB64: string, grant: SignedMediaGrant): string {
  return crypto.createHmac('sha256', Buffer.from(keyB64, 'base64')).update(mediaGrantPayload(grant)).digest('base64url');
}

/** Verifies HMAC + expiry only. Callers MUST also check the member is active and authVersion is current. */
export function verifyAssetSig(keyB64: string, grant: SignedMediaGrant, sig: string, nowMs = Date.now()): boolean {
  if (!Number.isFinite(grant.expMs) || grant.expMs < nowMs) return false;
  if (!Number.isFinite(grant.authVersion)) return false;
  const want = Buffer.from(signAssetUrl(keyB64, grant));
  const got = Buffer.from(String(sig ?? ''));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

export function signedMediaQuery(keyB64: string, grant: SignedMediaGrant): string {
  const q = new URLSearchParams({
    m: grant.memberId,
    av: String(Math.trunc(grant.authVersion)),
    exp: String(Math.trunc(grant.expMs)),
    sig: signAssetUrl(keyB64, grant),
  });
  return q.toString();
}

export function parseSignedMediaQuery(
  assetId: string,
  kind: MediaKind,
  query: Record<string, unknown>,
): { grant: SignedMediaGrant; sig: string } | null {
  const m = typeof query.m === 'string' ? query.m : '';
  const av = Number(query.av);
  const exp = Number(query.exp);
  const sig = typeof query.sig === 'string' ? query.sig : '';
  if (!m || !sig || !Number.isInteger(av) || !Number.isInteger(exp)) return null;
  return { grant: { memberId: m, authVersion: av, assetId, kind, expMs: exp }, sig };
}

// =====================================================================================
// Phase 3: member review tickets — room-scoped, short-lived, member-bound (HMAC-SHA256).
// Lets Studio join a review room's WebSocket / media without ever holding the member bearer token.
// =====================================================================================
export interface ReviewTicketGrant {
  roomId: string;
  memberId: string;
  authVersion: number;
  expMs: number;
}

const REVIEW_TICKET_RE = /^rvt1\.([A-Za-z0-9_-]{8,512})\.([A-Za-z0-9_-]{43})$/;

function reviewTicketSig(keyB64: string, body: string): string {
  return crypto.createHmac('sha256', Buffer.from(keyB64, 'base64')).update(`zf-review-ticket-v1|${body}`).digest('base64url');
}

export function mintReviewTicket(keyB64: string, g: ReviewTicketGrant): string {
  const body = Buffer.from(JSON.stringify({ r: g.roomId, m: g.memberId, v: Math.trunc(g.authVersion), e: Math.trunc(g.expMs) }), 'utf8').toString('base64url');
  return `rvt1.${body}.${reviewTicketSig(keyB64, body)}`;
}

/** Verifies HMAC + expiry only. Callers MUST also check the member is active, authVersion current, room not revoked. */
export function verifyReviewTicket(keyB64: string, ticket: unknown, nowMs = Date.now()): ReviewTicketGrant | null {
  if (typeof ticket !== 'string') return null;
  const m = REVIEW_TICKET_RE.exec(ticket);
  if (!m) return null;
  const want = Buffer.from(reviewTicketSig(keyB64, m[1]));
  const got = Buffer.from(m[2]);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
    if (typeof p?.r !== 'string' || typeof p?.m !== 'string' || !Number.isInteger(p?.v) || !Number.isInteger(p?.e)) return null;
    if (p.e < nowMs) return null;
    return { roomId: p.r, memberId: p.m, authVersion: p.v, expMs: p.e };
  } catch {
    return null;
  }
}

// =====================================================================================
// A1: IPC nonce
// =====================================================================================
export function generateIpcNonce(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

/** Constant-time string compare for equal-length secrets (IPC nonce etc.). */
export function safeEqualString(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

// =====================================================================================
// MP4 container magic-byte validation (blocks HLS playlists, HTML/script polyglots, non-ISO-BMFF)
// =====================================================================================
const ASCII_PRINTABLE_FOURCC = /^[\x20-\x7e]{4}$/;

/**
 * Validate the head of an uploaded file. Pass at least the first 32 bytes (ideally MP4_SNIFF_BYTES).
 * Requires: box[0] is `ftyp` with sane size (16..256, multiple of 4 after the 16-byte header),
 * an allowed ISO-BMFF major brand, and — when visible in the buffer — a legal next top-level box.
 */
export function validateMp4MagicBytes(head: Buffer | Uint8Array): Mp4ValidationResult {
  const buf = Buffer.isBuffer(head) ? head : Buffer.from(head.buffer, head.byteOffset, head.byteLength);
  if (buf.length < 16) return { ok: false, reason: 'too_short', detail: `need >= 16 bytes, got ${buf.length}` };

  const asciiHead = buf.subarray(0, Math.min(buf.length, 64)).toString('latin1').replace(/^﻿|^\xEF\xBB\xBF/, '').trimStart();
  if (/^#EXT/i.test(asciiHead)) return { ok: false, reason: 'playlist_signature', detail: 'HLS/M3U playlist' };
  if (/^(<|\{|\[)/.test(asciiHead) && buf.toString('latin1', 4, 8) !== 'ftyp') {
    return { ok: false, reason: 'markup_signature', detail: 'markup/JSON content' };
  }

  if (buf.toString('latin1', 4, 8) !== 'ftyp') return { ok: false, reason: 'missing_ftyp', detail: 'first box is not ftyp' };

  const ftypSize = buf.readUInt32BE(0);
  if (ftypSize < 16 || ftypSize > 256 || (ftypSize - 16) % 4 !== 0) {
    return { ok: false, reason: 'bad_ftyp_size', detail: `ftyp size ${ftypSize}` };
  }

  const majorBrand = buf.toString('latin1', 8, 12);
  if (!ASCII_PRINTABLE_FOURCC.test(majorBrand) || !(ALLOWED_MP4_MAJOR_BRANDS as readonly string[]).includes(majorBrand)) {
    return { ok: false, reason: 'brand_not_allowed', detail: `major brand ${JSON.stringify(majorBrand)}` };
  }

  const compatibleBrands: string[] = [];
  const brandsEnd = Math.min(ftypSize, buf.length);
  for (let off = 16; off + 4 <= brandsEnd; off += 4) {
    const b = buf.toString('latin1', off, off + 4);
    if (!ASCII_PRINTABLE_FOURCC.test(b)) return { ok: false, reason: 'bad_ftyp_size', detail: 'non-printable compatible brand' };
    compatibleBrands.push(b);
  }

  // If the next box header is inside the sniffed bytes, it must be a legal top-level ISO-BMFF box.
  if (buf.length >= ftypSize + 8) {
    const nextSize = buf.readUInt32BE(ftypSize);
    const nextType = buf.toString('latin1', ftypSize + 4, ftypSize + 8);
    const sizeOk = nextSize === 0 || nextSize === 1 || nextSize >= 8;
    if (!sizeOk || !(ALLOWED_MP4_TOP_LEVEL_BOXES as readonly string[]).includes(nextType)) {
      return { ok: false, reason: 'bad_next_box', detail: `next box ${JSON.stringify(nextType)} size ${nextSize}` };
    }
  }

  return { ok: true, majorBrand, compatibleBrands, ftypSize };
}

// =====================================================================================
// Council-draft aliases (kept so W1–W6 briefs that cite §2.2 names compile unchanged)
// =====================================================================================
export const randomToken = generateOpaqueToken;
export const newInviteCode = generateInviteCode;
