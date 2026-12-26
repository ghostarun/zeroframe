// ZeroFrame Squad Hub — SQLite store (W1). Opened ONLY by the hub child process.
// Separate database file (squad-hub.sqlite), WAL, PRAGMA user_version = 3 (v2 = Phase 2, v3 = Phase 3 review rooms; additive).
// Never receives ControllerContext; only contracts + tokens helpers.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  CHUNK_SIZE_BYTES,
  DEFAULT_VAULT_MAX_BYTES,
  MAX_UPLOAD_BYTES,
  MEMBER_COLORS,
  UPLOAD_SESSION_TTL_MS,
  SquadError,
  type AssetKind,
  type FeedItem,
  type FeedResponse,
  type HostIdentity,
  type HubConfig,
  type HubMember,
  type ISquadHubStore,
  type InviteRecord,
  type MemberRole,
  type PublicMember,
  type ReactionEmoji,
  type ShareExpiry,
  type ShareLink,
  type SquadAsset,
  type SquadErrorCode,
  type TunnelMode,
  type UploadInitRequest,
  type UploadSession,
  type UploadState,
} from './contracts.js';
import {
  generateHostKeypair,
  generateInviteCode,
  generateOpaqueToken,
  hashInviteCode,
  hashTokenSha256,
  newId,
  normalizeInviteCode,
  verifyTokenHash,
} from './tokens.js';
import {
  PRESENCE_STATES,
  type MemberPresence,
  type PresenceState,
  type SquadMatch,
  type SquadMoment,
  type SquadMomentStatus,
} from './stackMatcher.js';
import {
  MAX_TAG_LABEL,
  isReviewControlMode,
  isTelestratorTool,
  sanitizePoints,
  type ReviewControlMode,
  type ReviewRoom,
  type ReviewStroke,
  type ReviewTag,
  type TelestratorPoint,
  type TelestratorTool,
} from './reviewRoomProtocol.js';

export const SQUAD_HUB_DB_FILENAME = 'squad-hub.sqlite';
/** v1 = Phase 1 core; v2 = Phase 2 presence / squad_matches / squad_moments; v3 = Phase 3 review rooms (all additive). */
export const SQUAD_HUB_SCHEMA_VERSION = 3;
const LAST_SEEN_THROTTLE_MS = 30_000;
const ASSET_KINDS: readonly AssetKind[] = ['pov_clip', 'shared_clip', 'multipov_export', 'review_source'];
const REACTIONS: readonly ReactionEmoji[] = ['fire', 'skull', 'laugh', 'trophy'];
const TUNNEL_MODES: readonly TunnelMode[] = ['off', 'quick', 'named'];
const CLIENT_UPLOAD_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export interface SquadHubStoreOptions {
  /** Path to squad-hub.sqlite (or ':memory:'). */
  dbPath: string;
  /** Defaults applied only on first open. */
  hubName?: string | null;
  maxVaultBytes?: number | null;
  /** Chunk size for new upload sessions (tests may shrink it). Default CHUNK_SIZE_BYTES. */
  chunkSizeBytes?: number;
  /** Injectable clock (ms since epoch). */
  now?: () => number;
}

type Row = Record<string, unknown>;

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
const bool = (v: unknown): boolean => num(v) !== 0;

function cleanDisplayName(raw: unknown): string {
  const name = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  if (name.length < 1 || name.length > 32) throw new SquadError('invalid_request', 'displayName must be 1..32 characters', 400);
  return name;
}

function cleanText(raw: unknown, max: number): string {
  return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function parseIdList(v: unknown, sort = true): string[] {
  try {
    const arr = JSON.parse(str(v) || '[]');
    if (!Array.isArray(arr)) return [];
    const ids = arr.filter((x): x is string => typeof x === 'string');
    return sort ? ids.sort() : ids;
  } catch {
    return [];
  }
}

const sortedIds = (ids: readonly string[]): string[] => [...new Set(ids.map(String).filter(Boolean))].sort();

/** Phase 2 presence write (store applies sanitisation). */
export interface PresenceInput {
  memberId: string; state: PresenceState; game: string | null; mapName: string | null;
  matchStartedAtUtc: string | null; inPartyWith?: string[];
}

/** Phase 2 (v2) store surface. Kept off the frozen ISquadHubStore; the server feature-detects it. */
export interface ISquadPhase2Store {
  upsertPresence(input: PresenceInput): MemberPresence;
  getPresence(memberId: string): MemberPresence | null;
  listPresence(): MemberPresence[];
  createSquadMatch(input: { game: string; mapName: string | null; startedAt: string; participants: string[]; verified?: boolean; confirmedBy?: string[] }): SquadMatch;
  updateSquadMatch(id: string, patch: Partial<Pick<SquadMatch, 'mapName' | 'startedAt' | 'endedAt' | 'verified' | 'participants' | 'confirmedBy'>>): SquadMatch;
  addSquadMatchConfirmation(id: string, memberId: string): SquadMatch;
  getSquadMatch(id: string): SquadMatch | null;
  listSquadMatches(opts?: { activeOnly?: boolean; limit?: number }): SquadMatch[];
  createSquadMoment(input: { squadMatchId: string; requestedBy: string; momentUtc: string; preSec: number; postSec: number; label?: string }): SquadMoment;
  getSquadMoment(id: string): SquadMoment | null;
  listSquadMoments(squadMatchId: string): SquadMoment[];
  attachSquadMomentAsset(momentId: string, assetId: string, status?: SquadMomentStatus, syncOffsetMs?: number): SquadMoment;
}

export function isPhase2Store(s: unknown): s is ISquadPhase2Store {
  const o = s as Partial<ISquadPhase2Store> | null;
  return !!o && typeof o.upsertPresence === 'function' && typeof o.createSquadMatch === 'function' && typeof o.createSquadMoment === 'function';
}

/** Phase 3 (v3) review-room store surface. Feature-detected by the server/realtime (isReviewStore). */
export interface ISquadReviewStore {
  createReviewRoom(input: { assetId: string; title: string; hostMemberId: string; controlMode?: ReviewControlMode }): { room: ReviewRoom; roomToken: string };
  getReviewRoom(id: string): ReviewRoom | null;
  /** Looks up by capability token (only the sha256 is stored). Returns revoked rooms too; callers check revokedAt. */
  getReviewRoomByToken(roomToken: string): ReviewRoom | null;
  listReviewRooms(opts?: { includeRevoked?: boolean }): ReviewRoom[];
  revokeReviewRoom(id: string): ReviewRoom | null;
  setReviewRoomControlMode(id: string, mode: ReviewControlMode): ReviewRoom;
  appendReviewStroke(input: { roomId: string; authorId: string; authorName: string; color: string; tool: TelestratorTool; points: TelestratorPoint[]; timeSec: number }): ReviewStroke;
  /** Removes the author's most recent stroke; null when there is none. */
  undoReviewStroke(roomId: string, authorId: string): ReviewStroke | null;
  /** Clears every stroke in the room, or only one author's when authorId is given. Returns rows removed. */
  clearReviewStrokes(roomId: string, authorId?: string | null): number;
  listReviewStrokes(roomId: string): ReviewStroke[];
  addReviewTag(input: { roomId: string; authorId: string; authorName: string; label: string; timeSec: number }): ReviewTag;
  listReviewTags(roomId: string): ReviewTag[];
}

export function isReviewStore(s: unknown): s is ISquadReviewStore {
  const o = s as Partial<ISquadReviewStore> | null;
  return !!o && typeof o.createReviewRoom === 'function' && typeof o.getReviewRoomByToken === 'function' && typeof o.appendReviewStroke === 'function';
}

const REVIEW_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

export class SquadHubStore implements ISquadHubStore, ISquadPhase2Store, ISquadReviewStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly chunkSizeBytes: number;
  private closed = false;
  private txDepth = 0;

  constructor(opts: SquadHubStoreOptions) {
    this.dbPath = opts.dbPath;
    this.now = opts.now ?? Date.now;
    this.chunkSizeBytes = Math.max(1, Math.trunc(opts.chunkSizeBytes ?? CHUNK_SIZE_BYTES));
    if (opts.dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(opts.dbPath)), { recursive: true });
    this.db = new DatabaseSync(opts.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
    this.seed(opts);
  }

  // ===================================================================================
  // Schema / infra
  // ===================================================================================
  private migrate(): void {
    const version = num(this.db.prepare('PRAGMA user_version').get()?.user_version);
    if (version > SQUAD_HUB_SCHEMA_VERSION) {
      throw new SquadError('internal', `squad hub db schema v${version} is newer than supported v${SQUAD_HUB_SCHEMA_VERSION}`, 500);
    }
    if (version === SQUAD_HUB_SCHEMA_VERSION) return;
    this.tx(() => {
      if (version < 1) this.migrateV1();
      if (version < 2) this.migrateV2();
      if (version < 3) this.migrateV3();
      this.db.exec(`PRAGMA user_version = ${SQUAD_HUB_SCHEMA_VERSION};`);
    });
  }

  /** v3 (Phase 3, additive): frame-synced review rooms, telestrator strokes, timeline tags. */
  private migrateV3(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS squad_review_rooms (
        id TEXT PRIMARY KEY, room_token TEXT UNIQUE NOT NULL, asset_id TEXT NOT NULL, title TEXT NOT NULL,
        host_member_id TEXT NOT NULL, control_mode TEXT NOT NULL DEFAULT 'host_leads', revoked_at TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS squad_review_strokes (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL, color TEXT NOT NULL,
        tool TEXT NOT NULL, points_json TEXT NOT NULL, time_sec REAL NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS squad_review_strokes_room ON squad_review_strokes(room_id, created_at);
      CREATE TABLE IF NOT EXISTS squad_review_tags (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL, label TEXT NOT NULL,
        time_sec REAL NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS squad_review_tags_room ON squad_review_tags(room_id, time_sec);
    `);
  }

  /** v2 (Phase 2, additive): presence, squad matches (stacks), squad moments. */
  private migrateV2(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hub_presence (
        member_id TEXT PRIMARY KEY, state TEXT NOT NULL, game TEXT, map_name TEXT, match_started_at TEXT,
        in_party_with_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS squad_matches (
        id TEXT PRIMARY KEY, game TEXT NOT NULL, map_name TEXT, started_at TEXT NOT NULL, ended_at TEXT,
        verified INTEGER NOT NULL DEFAULT 0, participants_json TEXT NOT NULL DEFAULT '[]',
        confirmed_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS squad_matches_active ON squad_matches(ended_at, game);
      CREATE INDEX IF NOT EXISTS squad_matches_started ON squad_matches(started_at);
      CREATE TABLE IF NOT EXISTS squad_moments (
        id TEXT PRIMARY KEY, squad_match_id TEXT NOT NULL, requested_by TEXT NOT NULL, moment_utc TEXT NOT NULL,
        pre_sec INTEGER NOT NULL, post_sec INTEGER NOT NULL, label TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
        asset_ids_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS squad_moments_match ON squad_moments(squad_match_id, created_at);
    `);
  }

  private migrateV1(): void {
    {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS members (
          id TEXT PRIMARY KEY, display_name TEXT NOT NULL, color_hex TEXT NOT NULL, role TEXT NOT NULL,
          status TEXT NOT NULL, auth_version INTEGER NOT NULL DEFAULT 1, token_hash TEXT NOT NULL UNIQUE,
          last_seen_at TEXT, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS invites (
          id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, code_hint TEXT NOT NULL, created_by TEXT NOT NULL,
          max_uses INTEGER NOT NULL, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS uploads (
          id TEXT PRIMARY KEY, client_upload_id TEXT NOT NULL, uploader_id TEXT NOT NULL, file_name TEXT NOT NULL,
          total_bytes INTEGER NOT NULL, chunk_size INTEGER NOT NULL, chunk_count INTEGER NOT NULL,
          chunk_sha_json TEXT NOT NULL DEFAULT '{}', expected_sha256 TEXT NOT NULL, kind TEXT NOT NULL,
          title TEXT NOT NULL, moment_id TEXT, includes_discord_audio INTEGER NOT NULL DEFAULT 0, duration_sec REAL,
          state TEXT NOT NULL, asset_id TEXT, reject_code TEXT, reject_message TEXT,
          expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
          UNIQUE (uploader_id, client_upload_id)
        );
        CREATE INDEX IF NOT EXISTS uploads_state ON uploads(state);
        CREATE TABLE IF NOT EXISTS assets (
          id TEXT PRIMARY KEY, kind TEXT NOT NULL, uploader_id TEXT NOT NULL, title TEXT NOT NULL, moment_id TEXT,
          squad_match_id TEXT, file_rel_path TEXT NOT NULL, thumb_rel_path TEXT, size_bytes INTEGER NOT NULL,
          duration_sec REAL, input_sha256 TEXT NOT NULL, sha256 TEXT NOT NULL, sync_offset_ms INTEGER NOT NULL DEFAULT 0,
          includes_discord_audio INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS assets_created ON assets(created_at);
        CREATE TABLE IF NOT EXISTS feed (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
          actor_id TEXT NOT NULL, asset_id TEXT, created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS feed_created ON feed(created_at);
        CREATE TABLE IF NOT EXISTS reactions (
          asset_id TEXT NOT NULL, member_id TEXT NOT NULL, emoji TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY (asset_id, member_id, emoji)
        );
        CREATE TABLE IF NOT EXISTS shares (
          id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, title TEXT NOT NULL, created_by TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE, expires_at TEXT, revoked INTEGER NOT NULL DEFAULT 0,
          views_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
        );
      `);
    }
  }

  private seed(opts: SquadHubStoreOptions): void {
    this.tx(() => {
      if (this.getMeta('config') === null) {
        const cfg: HubConfig = {
          hubId: newId('hub'),
          hubName: cleanText(opts.hubName ?? '', 48) || 'Squad Hub',
          maxVaultBytes: opts.maxVaultBytes && opts.maxVaultBytes > 0 ? Math.trunc(opts.maxVaultBytes) : DEFAULT_VAULT_MAX_BYTES,
          tunnelMode: 'off',
          allowGuestBrowserLinks: true,
          requireApproval: false,
          signingKeyB64: crypto.randomBytes(32).toString('base64'),
        };
        this.setMeta('config', JSON.stringify(cfg));
      }
      if (this.getMeta('host_public_key_pem') === null || this.getMeta('host_private_key_pem') === null) {
        const kp = generateHostKeypair();
        this.setMeta('host_public_key_pem', kp.publicKeyPem);
        this.setMeta('host_private_key_pem', kp.privateKeyPem);
      }
      if (this.getMeta('session_epoch') === null) this.setMeta('session_epoch', '1');
    });
  }

  private getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? str(row.value) : null;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /** Synchronous transaction (BEGIN IMMEDIATE); nested calls join the outer transaction. */
  private tx<T>(fn: () => T): T {
    this.assertOpen();
    if (this.txDepth > 0) {
      this.txDepth++;
      try { return fn(); } finally { this.txDepth--; }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new SquadError('internal', 'squad hub store is closed', 500);
  }

  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  // ===================================================================================
  // Config + identity (A3)
  // ===================================================================================
  getConfig(): HubConfig {
    this.assertOpen();
    return JSON.parse(this.getMeta('config') ?? '{}') as HubConfig;
  }

  updateConfig(patch: Partial<Omit<HubConfig, 'hubId' | 'signingKeyB64'>>): HubConfig {
    return this.tx(() => {
      const cur = this.getConfig();
      const next: HubConfig = { ...cur };
      if (patch.hubName !== undefined) {
        const n = cleanText(patch.hubName, 48);
        if (!n) throw new SquadError('invalid_request', 'hubName must not be empty', 400);
        next.hubName = n;
      }
      if (patch.maxVaultBytes !== undefined) {
        if (!Number.isFinite(patch.maxVaultBytes) || patch.maxVaultBytes <= 0) throw new SquadError('invalid_request', 'maxVaultBytes must be > 0', 400);
        next.maxVaultBytes = Math.trunc(patch.maxVaultBytes);
      }
      if (patch.tunnelMode !== undefined) {
        if (!TUNNEL_MODES.includes(patch.tunnelMode)) throw new SquadError('invalid_request', 'invalid tunnelMode', 400);
        next.tunnelMode = patch.tunnelMode;
      }
      if (patch.allowGuestBrowserLinks !== undefined) next.allowGuestBrowserLinks = !!patch.allowGuestBrowserLinks;
      if (patch.requireApproval !== undefined) next.requireApproval = !!patch.requireApproval;
      this.setMeta('config', JSON.stringify(next));
      return next;
    });
  }

  getHostIdentity(): HostIdentity {
    this.assertOpen();
    return {
      publicKeyPem: this.getMeta('host_public_key_pem') ?? '',
      privateKeyPem: this.getMeta('host_private_key_pem') ?? '',
      sessionEpoch: num(this.getMeta('session_epoch')),
    };
  }

  advanceSessionEpoch(): number {
    return this.tx(() => {
      const next = num(this.getMeta('session_epoch')) + 1;
      this.setMeta('session_epoch', String(next));
      return next;
    });
  }

  // ===================================================================================
  // Members
  // ===================================================================================
  private mapMember(r: Row): HubMember {
    return {
      id: str(r.id), displayName: str(r.display_name), colorHex: str(r.color_hex),
      role: str(r.role) as MemberRole, status: str(r.status) as HubMember['status'],
      authVersion: num(r.auth_version), lastSeenAt: strOrNull(r.last_seen_at), createdAt: str(r.created_at),
    };
  }

  private toPublic(m: HubMember): PublicMember {
    return { id: m.id, displayName: m.displayName, colorHex: m.colorHex, role: m.role };
  }

  /** Creates a member and returns its one-time bearer token (only the sha256 is stored). */
  createMember(input: { displayName: string; role?: MemberRole }): { member: HubMember; token: string } {
    const displayName = cleanDisplayName(input.displayName);
    return this.tx(() => {
      const count = num(this.db.prepare('SELECT COUNT(*) AS n FROM members').get()?.n);
      const token = generateOpaqueToken();
      const id = newId('mem');
      this.db.prepare(`INSERT INTO members(id, display_name, color_hex, role, status, auth_version, token_hash, last_seen_at, created_at)
        VALUES(?, ?, ?, ?, 'active', 1, ?, NULL, ?)`).run(
        id, displayName, MEMBER_COLORS[count % MEMBER_COLORS.length], input.role ?? 'member', hashTokenSha256(token), this.iso(),
      );
      return { member: this.getMember(id)!, token };
    });
  }

  getMember(id: string): HubMember | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM members WHERE id = ?').get(String(id ?? ''));
    return r ? this.mapMember(r) : null;
  }

  getMemberByTokenHash(tokenHashHex: string): HubMember | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM members WHERE token_hash = ?').get(String(tokenHashHex ?? '').toLowerCase());
    return r ? this.mapMember(r) : null;
  }

  listMembers(): HubMember[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM members ORDER BY created_at ASC, rowid ASC').all().map((r) => this.mapMember(r));
  }

  ensureHostMember(displayName: string): { member: HubMember; token: string | null } {
    return this.tx(() => {
      const r = this.db.prepare("SELECT * FROM members WHERE role = 'host' ORDER BY created_at ASC LIMIT 1").get();
      if (r) return { member: this.mapMember(r), token: null };
      return this.createMember({ displayName, role: 'host' });
    });
  }

  rotateHostToken(): string {
    return this.tx(() => {
      const r = this.db.prepare("SELECT id FROM members WHERE role = 'host' ORDER BY created_at ASC LIMIT 1").get();
      if (!r) throw new SquadError('not_found', 'host member not created', 404);
      const token = generateOpaqueToken();
      this.db.prepare('UPDATE members SET token_hash = ?, auth_version = auth_version + 1 WHERE id = ?').run(hashTokenSha256(token), str(r.id));
      return token;
    });
  }

  authenticateMember(token: string): HubMember | null {
    this.assertOpen();
    if (typeof token !== 'string' || token.length === 0 || token.length > 512) return null;
    const hash = hashTokenSha256(token);
    const r = this.db.prepare('SELECT * FROM members WHERE token_hash = ?').get(hash);
    if (!r || !verifyTokenHash(token, str(r.token_hash))) return null;
    const m = this.mapMember(r);
    if (m.status !== 'active') return null;
    const nowMs = this.now();
    if (!m.lastSeenAt || nowMs - Date.parse(m.lastSeenAt) >= LAST_SEEN_THROTTLE_MS) {
      m.lastSeenAt = this.iso(nowMs);
      this.db.prepare('UPDATE members SET last_seen_at = ? WHERE id = ?').run(m.lastSeenAt, m.id);
    }
    return m;
  }

  revokeMember(id: string): HubMember | null {
    return this.tx(() => {
      const m = this.getMember(id);
      if (!m) return null;
      if (m.role === 'host') throw new SquadError('forbidden', 'cannot revoke the host', 403);
      this.db.prepare("UPDATE members SET status = 'revoked', auth_version = auth_version + 1 WHERE id = ?").run(id);
      // Their own browser links, and every open invite: nobody can tell which one they still have.
      this.db.prepare('UPDATE shares SET revoked = 1 WHERE created_by = ?').run(id);
      this.db.prepare('UPDATE invites SET revoked = 1').run();
      return this.getMember(id);
    });
  }

  // ===================================================================================
  // Invites
  // ===================================================================================
  private mapInvite(r: Row): InviteRecord {
    return {
      id: str(r.id), codeHint: str(r.code_hint), createdBy: str(r.created_by), maxUses: num(r.max_uses),
      uses: num(r.uses), expiresAt: str(r.expires_at), revoked: bool(r.revoked), createdAt: str(r.created_at),
    };
  }

  createInvite(input: { createdBy: string; maxUses: number; expiresInMs: number }): { invite: InviteRecord; code: string } {
    const maxUses = Math.trunc(Number(input.maxUses));
    const expiresInMs = Math.trunc(Number(input.expiresInMs));
    if (!Number.isFinite(maxUses) || maxUses < 1 || maxUses > 100) throw new SquadError('invalid_request', 'maxUses must be 1..100', 400);
    if (!Number.isFinite(expiresInMs) || expiresInMs <= 0) throw new SquadError('invalid_request', 'expiresInMs must be > 0', 400);
    return this.tx(() => {
      const code = generateInviteCode();
      const id = newId('inv');
      const nowMs = this.now();
      this.db.prepare(`INSERT INTO invites(id, code_hash, code_hint, created_by, max_uses, uses, expires_at, revoked, created_at)
        VALUES(?, ?, ?, ?, ?, 0, ?, 0, ?)`).run(
        id, hashInviteCode(code), `ZF-…-${normalizeInviteCode(code).slice(-4)}`, String(input.createdBy ?? ''),
        maxUses, this.iso(nowMs + expiresInMs), this.iso(nowMs),
      );
      return { invite: this.mapInvite(this.db.prepare('SELECT * FROM invites WHERE id = ?').get(id)!), code };
    });
  }

  listInvites(): InviteRecord[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM invites ORDER BY created_at DESC, rowid DESC').all().map((r) => this.mapInvite(r));
  }

  revokeInvite(id: string): void {
    this.assertOpen();
    this.db.prepare('UPDATE invites SET revoked = 1 WHERE id = ?').run(String(id ?? ''));
  }

  /** Atomic: validity check + uses++ + member creation + feed item in one IMMEDIATE transaction. */
  redeemInvite(code: string, displayName: string): { member: HubMember; token: string } | null {
    const normalized = normalizeInviteCode(code);
    if (normalized.length !== 8) return null;
    const name = cleanDisplayName(displayName);
    return this.tx(() => {
      const r = this.db.prepare('SELECT * FROM invites WHERE code_hash = ?').get(hashInviteCode(normalized));
      if (!r) return null;
      const inv = this.mapInvite(r);
      if (inv.revoked || Date.parse(inv.expiresAt) <= this.now() || inv.uses >= inv.maxUses) return null;
      const res = this.db.prepare('UPDATE invites SET uses = uses + 1 WHERE id = ? AND revoked = 0 AND uses < max_uses').run(inv.id);
      if (num(res.changes) !== 1) return null;
      const created = this.createMember({ displayName: name, role: 'member' });
      this.insertFeed('member_joined', created.member.id, null);
      return created;
    });
  }

  // ===================================================================================
  // Uploads (A5)
  // ===================================================================================
  private mapUpload(r: Row): UploadSession {
    const shaMap = JSON.parse(str(r.chunk_sha_json) || '{}') as Record<string, string>;
    const chunkSha256: Record<number, string> = {};
    for (const [k, v] of Object.entries(shaMap)) chunkSha256[Number(k)] = v;
    return {
      id: str(r.id), clientUploadId: str(r.client_upload_id), uploaderId: str(r.uploader_id), fileName: str(r.file_name),
      totalBytes: num(r.total_bytes), chunkSize: num(r.chunk_size), chunkCount: num(r.chunk_count),
      receivedChunks: Object.keys(chunkSha256).map(Number).sort((a, b) => a - b), chunkSha256,
      expectedSha256: str(r.expected_sha256), kind: str(r.kind) as AssetKind, title: str(r.title),
      momentId: strOrNull(r.moment_id), includesDiscordAudio: bool(r.includes_discord_audio), durationSec: numOrNull(r.duration_sec),
      state: str(r.state) as UploadState, assetId: strOrNull(r.asset_id),
      rejectCode: strOrNull(r.reject_code) as SquadErrorCode | null, rejectMessage: strOrNull(r.reject_message),
      expiresAt: str(r.expires_at),
    };
  }

  createUpload(uploaderId: string, req: UploadInitRequest): UploadSession {
    if (!req || typeof req !== 'object') throw new SquadError('invalid_request', 'missing upload request', 400);
    if (typeof req.clientUploadId !== 'string' || !CLIENT_UPLOAD_ID_RE.test(req.clientUploadId)) {
      throw new SquadError('invalid_request', 'clientUploadId must be 16..64 chars [A-Za-z0-9_-]', 400);
    }
    const totalBytes = Number(req.totalBytes);
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 1) throw new SquadError('invalid_request', 'totalBytes must be a positive integer', 400);
    if (totalBytes > MAX_UPLOAD_BYTES) throw new SquadError('quota_exceeded', `upload exceeds ${MAX_UPLOAD_BYTES} bytes`, 413);
    const sha = String(req.sha256 ?? '').toLowerCase();
    if (!SHA256_HEX_RE.test(sha)) throw new SquadError('invalid_request', 'sha256 must be 64 hex chars', 400);
    if (!ASSET_KINDS.includes(req.kind)) throw new SquadError('invalid_request', 'invalid kind', 400);
    const fileName = cleanText(path.basename(String(req.fileName ?? '').replace(/\\/g, '/')), 200) || 'clip.mp4';
    const title = cleanText(req.title, 120) || fileName;
    const duration = req.durationSec === undefined || req.durationSec === null ? null : Number(req.durationSec);
    if (duration !== null && (!Number.isFinite(duration) || duration < 0)) throw new SquadError('invalid_request', 'invalid durationSec', 400);

    return this.tx(() => {
      const existing = this.getUploadByClientId(uploaderId, req.clientUploadId);
      if (existing && (existing.state === 'rejected' || (existing.state === 'ready' && !this.getAsset(existing.assetId ?? '')))) {
        this.deleteUpload(existing.id); // refused before, or removed from the squad since: this is a new try
      } else if (existing) {
        if (existing.totalBytes !== totalBytes || existing.expectedSha256 !== sha || existing.kind !== req.kind) {
          throw new SquadError('upload_conflict', 'clientUploadId reused with different content', 409);
        }
        return existing;
      }
      const max = this.getConfig().maxVaultBytes;
      if (this.vaultUsedBytes() + totalBytes > max) {
        throw new SquadError('quota_exceeded', 'vault quota exceeded', 507);
      }
      const id = newId('upl');
      const nowMs = this.now();
      const chunkSize = this.chunkSizeBytes;
      this.db.prepare(`INSERT INTO uploads(id, client_upload_id, uploader_id, file_name, total_bytes, chunk_size, chunk_count,
          chunk_sha_json, expected_sha256, kind, title, moment_id, includes_discord_audio, duration_sec, state, asset_id,
          reject_code, reject_message, expires_at, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, 'receiving', NULL, NULL, NULL, ?, ?)`).run(
        id, req.clientUploadId, String(uploaderId), fileName, totalBytes, chunkSize, Math.ceil(totalBytes / chunkSize),
        sha, req.kind, title, req.momentId ?? null, req.includesDiscordAudio ? 1 : 0, duration,
        this.iso(nowMs + UPLOAD_SESSION_TTL_MS), this.iso(nowMs),
      );
      return this.getUpload(id)!;
    });
  }

  getUpload(id: string): UploadSession | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM uploads WHERE id = ?').get(String(id ?? ''));
    return r ? this.mapUpload(r) : null;
  }

  getUploadByClientId(uploaderId: string, clientUploadId: string): UploadSession | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM uploads WHERE uploader_id = ? AND client_upload_id = ?').get(String(uploaderId ?? ''), String(clientUploadId ?? ''));
    return r ? this.mapUpload(r) : null;
  }

  markChunk(id: string, idx: number, chunkSha256Hex: string): UploadSession {
    const digest = String(chunkSha256Hex ?? '').toLowerCase();
    if (!SHA256_HEX_RE.test(digest)) throw new SquadError('invalid_request', 'chunk sha256 must be 64 hex chars', 400);
    return this.tx(() => {
      const s = this.getUpload(id);
      if (!s) throw new SquadError('not_found', 'upload not found', 404);
      if (!Number.isInteger(idx) || idx < 0 || idx >= s.chunkCount) throw new SquadError('invalid_request', 'chunk index out of range', 400);
      const prior = s.chunkSha256[idx];
      if (prior !== undefined) {
        if (prior !== digest) throw new SquadError('upload_conflict', `chunk ${idx} already received with a different digest`, 409);
        return s; // idempotent retry
      }
      if (s.state !== 'receiving') throw new SquadError('upload_conflict', `upload is ${s.state}`, 409);
      if (Date.parse(s.expiresAt) <= this.now()) throw new SquadError('upload_expired', 'upload session expired', 410);
      const map: Record<string, string> = {};
      for (const [k, v] of Object.entries(s.chunkSha256)) map[k] = v;
      map[String(idx)] = digest;
      this.db.prepare('UPDATE uploads SET chunk_sha_json = ? WHERE id = ?').run(JSON.stringify(map), id);
      return this.getUpload(id)!;
    });
  }

  setUploadState(
    id: string,
    state: Exclude<UploadState, 'ready'>,
    extra?: { assetId?: string; code?: SquadErrorCode; message?: string },
  ): UploadSession {
    return this.tx(() => {
      const s = this.getUpload(id);
      if (!s) throw new SquadError('not_found', 'upload not found', 404);
      if (s.state === 'ready') throw new SquadError('upload_conflict', 'upload already finalized', 409);
      if (s.state === 'rejected' && state !== 'rejected') throw new SquadError('upload_conflict', 'upload was rejected', 409);
      if (state === 'finalizing') {
        if (s.state === 'finalizing') return s; // converge retries on the reserved asset id
        if (s.receivedChunks.length !== s.chunkCount) throw new SquadError('upload_incomplete', 'missing chunks', 409);
        const assetId = extra?.assetId ?? s.assetId ?? newId('ast');
        this.db.prepare("UPDATE uploads SET state = 'finalizing', asset_id = ? WHERE id = ?").run(assetId, id);
      } else if (state === 'rejected') {
        this.db.prepare("UPDATE uploads SET state = 'rejected', reject_code = ?, reject_message = ? WHERE id = ?").run(
          extra?.code ?? 'invalid_request', cleanText(extra?.message ?? 'upload rejected', 300), id,
        );
      } else {
        this.db.prepare("UPDATE uploads SET state = 'receiving' WHERE id = ?").run(id);
      }
      return this.getUpload(id)!;
    });
  }

  finalizeUpload(id: string, asset: Omit<SquadAsset, 'id' | 'createdAt' | 'pinned' | 'syncOffsetMs'>): SquadAsset {
    return this.tx(() => {
      const s = this.getUpload(id);
      if (!s) throw new SquadError('not_found', 'upload not found', 404);
      if (s.state === 'ready' && s.assetId) {
        const a = this.getAsset(s.assetId);
        if (a) return a;
      }
      if (s.state !== 'finalizing' || !s.assetId) throw new SquadError('upload_conflict', `cannot finalize upload in state ${s.state}`, 409);
      const created = this.createAsset({ ...asset, id: s.assetId });
      this.db.prepare("UPDATE uploads SET state = 'ready' WHERE id = ?").run(id);
      const feedType = created.kind === 'multipov_export' ? 'multipov_moment' : created.kind === 'review_source' ? null : 'shared_clip';
      if (feedType) this.insertFeed(feedType, created.uploaderId, created.id);
      return created;
    });
  }

  deleteUpload(id: string): void {
    this.assertOpen();
    this.db.prepare('DELETE FROM uploads WHERE id = ?').run(String(id ?? ''));
  }

  listExpiredUploads(nowMs: number): UploadSession[] {
    this.assertOpen();
    return this.db.prepare("SELECT * FROM uploads WHERE state IN ('receiving', 'rejected') AND expires_at <= ? ORDER BY created_at ASC")
      .all(this.iso(nowMs)).map((r) => this.mapUpload(r));
  }

  listFinalizingUploads(): UploadSession[] {
    this.assertOpen();
    return this.db.prepare("SELECT * FROM uploads WHERE state = 'finalizing' ORDER BY created_at ASC").all().map((r) => this.mapUpload(r));
  }

  /** Every upload row (reconciliation). */
  listUploads(): UploadSession[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM uploads ORDER BY created_at ASC').all().map((r) => this.mapUpload(r));
  }

  // ===================================================================================
  // Assets
  // ===================================================================================
  private mapAsset(r: Row): SquadAsset {
    return {
      id: str(r.id), kind: str(r.kind) as AssetKind, uploaderId: str(r.uploader_id), title: str(r.title),
      momentId: strOrNull(r.moment_id), squadMatchId: strOrNull(r.squad_match_id), fileRelPath: str(r.file_rel_path),
      thumbRelPath: strOrNull(r.thumb_rel_path), sizeBytes: num(r.size_bytes), durationSec: numOrNull(r.duration_sec),
      inputSha256: str(r.input_sha256), sha256: str(r.sha256), syncOffsetMs: num(r.sync_offset_ms),
      includesDiscordAudio: bool(r.includes_discord_audio), pinned: bool(r.pinned), createdAt: str(r.created_at),
    };
  }

  /** Low-level asset insert (no feed item). finalizeUpload is the normal path. */
  createAsset(input: Omit<SquadAsset, 'id' | 'createdAt' | 'pinned' | 'syncOffsetMs'> & Partial<Pick<SquadAsset, 'id' | 'createdAt' | 'pinned' | 'syncOffsetMs'>>): SquadAsset {
    if (!ASSET_KINDS.includes(input.kind)) throw new SquadError('invalid_request', 'invalid kind', 400);
    const id = input.id ?? newId('ast');
    this.assertOpen();
    this.db.prepare(`INSERT INTO assets(id, kind, uploader_id, title, moment_id, squad_match_id, file_rel_path, thumb_rel_path,
        size_bytes, duration_sec, input_sha256, sha256, sync_offset_ms, includes_discord_audio, pinned, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, input.kind, input.uploaderId, cleanText(input.title, 120), input.momentId ?? null, input.squadMatchId ?? null,
      input.fileRelPath, input.thumbRelPath ?? null, Math.trunc(input.sizeBytes), input.durationSec ?? null,
      input.inputSha256, input.sha256, Math.trunc(input.syncOffsetMs ?? 0), input.includesDiscordAudio ? 1 : 0,
      input.pinned ? 1 : 0, input.createdAt ?? this.iso(),
    );
    return this.getAsset(id)!;
  }

  getAsset(id: string): SquadAsset | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM assets WHERE id = ?').get(String(id ?? ''));
    return r ? this.mapAsset(r) : null;
  }

  /** Newest first. */
  listAssets(opts?: { limit?: number }): SquadAsset[] {
    this.assertOpen();
    const limit = Math.max(1, Math.min(1_000_000, Math.trunc(opts?.limit ?? 100)));
    return this.db.prepare('SELECT * FROM assets ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit).map((r) => this.mapAsset(r));
  }

  /** Unpinned assets, oldest first (LRU eviction order). */
  listEvictionCandidates(): SquadAsset[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM assets WHERE pinned = 0 ORDER BY created_at ASC, rowid ASC').all().map((r) => this.mapAsset(r));
  }

  deleteAsset(id: string): void {
    this.tx(() => {
      this.db.prepare('DELETE FROM assets WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM feed WHERE asset_id = ?').run(id);
      this.db.prepare('DELETE FROM reactions WHERE asset_id = ?').run(id);
      this.db.prepare('UPDATE shares SET revoked = 1 WHERE asset_id = ?').run(id);
    });
  }

  setPinned(id: string, pinned: boolean): void {
    this.assertOpen();
    this.db.prepare('UPDATE assets SET pinned = ? WHERE id = ?').run(pinned ? 1 : 0, id);
  }

  vaultUsedBytes(): number {
    this.assertOpen();
    const a = num(this.db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS n FROM assets').get()?.n);
    const u = num(this.db.prepare("SELECT COALESCE(SUM(total_bytes), 0) AS n FROM uploads WHERE state IN ('receiving', 'finalizing')").get()?.n);
    return a + u;
  }

  // ===================================================================================
  // Feed + reactions
  // ===================================================================================
  private insertFeed(type: FeedItem['type'], actorId: string, assetId: string | null): void {
    this.db.prepare('INSERT INTO feed(id, type, actor_id, asset_id, created_at) VALUES(?, ?, ?, ?, ?)').run(newId('fd'), type, actorId, assetId, this.iso());
  }

  private reactionCounts(assetId: string | null): Record<ReactionEmoji, number> {
    const out: Record<ReactionEmoji, number> = { fire: 0, skull: 0, laugh: 0, trophy: 0 };
    if (!assetId) return out;
    for (const r of this.db.prepare('SELECT emoji, COUNT(*) AS n FROM reactions WHERE asset_id = ? GROUP BY emoji').all(assetId)) {
      const e = str(r.emoji) as ReactionEmoji;
      if (REACTIONS.includes(e)) out[e] = num(r.n);
    }
    return out;
  }

  listFeed(memberId: string, before: string | null, limit: number): FeedResponse {
    this.assertOpen();
    const lim = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 20)));
    const rows = before
      ? this.db.prepare('SELECT * FROM feed WHERE created_at < ? ORDER BY created_at DESC, seq DESC LIMIT ?').all(before, lim + 1)
      : this.db.prepare('SELECT * FROM feed ORDER BY created_at DESC, seq DESC LIMIT ?').all(lim + 1);
    const items: FeedItem[] = [];
    for (const r of rows.slice(0, lim)) {
      const actor = this.getMember(str(r.actor_id));
      const assetId = strOrNull(r.asset_id);
      const asset = assetId ? this.getAsset(assetId) : null;
      const mine = assetId
        ? this.db.prepare('SELECT emoji FROM reactions WHERE asset_id = ? AND member_id = ?').all(assetId, memberId).map((x) => str(x.emoji) as ReactionEmoji)
        : [];
      items.push({
        id: str(r.id), type: str(r.type) as FeedItem['type'], createdAt: str(r.created_at),
        actor: actor ? this.toPublic(actor) : { id: str(r.actor_id), displayName: 'Unknown', colorHex: MEMBER_COLORS[0], role: 'member' },
        asset, reactions: this.reactionCounts(assetId), myReactions: mine,
      });
    }
    return { items, nextBefore: rows.length > lim && items.length ? items[items.length - 1].createdAt : null };
  }

  react(assetId: string, memberId: string, emoji: ReactionEmoji, on: boolean): void {
    if (!REACTIONS.includes(emoji)) throw new SquadError('invalid_request', 'invalid emoji', 400);
    this.tx(() => {
      if (!this.getAsset(assetId)) throw new SquadError('not_found', 'asset not found', 404);
      if (on) {
        this.db.prepare('INSERT OR IGNORE INTO reactions(asset_id, member_id, emoji, created_at) VALUES(?, ?, ?, ?)').run(assetId, memberId, emoji, this.iso());
      } else {
        this.db.prepare('DELETE FROM reactions WHERE asset_id = ? AND member_id = ? AND emoji = ?').run(assetId, memberId, emoji);
      }
    });
  }

  // ===================================================================================
  // Share links (public capability tokens)
  // ===================================================================================
  private mapShare(r: Row): ShareLink {
    return {
      id: str(r.id), assetId: str(r.asset_id), title: str(r.title), createdBy: str(r.created_by),
      expiresAt: strOrNull(r.expires_at), revoked: bool(r.revoked), viewsCount: num(r.views_count), createdAt: str(r.created_at),
    };
  }

  createShare(input: { assetId: string; createdBy: string; title: string; expiresIn: ShareExpiry }): { share: ShareLink; token: string } {
    const ttl: Record<ShareExpiry, number | null> = { '24h': 24 * 3600_000, '7d': 7 * 24 * 3600_000, never: null };
    if (!(input.expiresIn in ttl)) throw new SquadError('invalid_request', 'invalid expiresIn', 400);
    return this.tx(() => {
      const asset = this.getAsset(input.assetId);
      if (!asset) throw new SquadError('not_found', 'asset not found', 404);
      const token = generateOpaqueToken();
      const id = newId('shr');
      const nowMs = this.now();
      const t = ttl[input.expiresIn];
      this.db.prepare(`INSERT INTO shares(id, asset_id, title, created_by, token_hash, expires_at, revoked, views_count, created_at)
        VALUES(?, ?, ?, ?, ?, ?, 0, 0, ?)`).run(
        id, asset.id, cleanText(input.title, 120) || asset.title, input.createdBy, hashTokenSha256(token),
        t === null ? null : this.iso(nowMs + t), this.iso(nowMs),
      );
      return { share: this.getShare(id)!, token };
    });
  }

  /** Alias (W1 brief naming). */
  createShareLink(input: { assetId: string; createdBy: string; title: string; expiresIn: ShareExpiry }): { share: ShareLink; token: string } {
    return this.createShare(input);
  }

  getShare(id: string): ShareLink | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM shares WHERE id = ?').get(String(id ?? ''));
    return r ? this.mapShare(r) : null;
  }

  getShareByTokenHash(tokenHashHex: string): ShareLink | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM shares WHERE token_hash = ?').get(String(tokenHashHex ?? '').toLowerCase());
    return r ? this.mapShare(r) : null;
  }

  listShares(opts?: { assetId?: string; createdBy?: string }): ShareLink[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM shares ORDER BY created_at DESC, rowid DESC').all().map((r) => this.mapShare(r))
      .filter((s) => (!opts?.assetId || s.assetId === opts.assetId) && (!opts?.createdBy || s.createdBy === opts.createdBy));
  }

  resolveShare(token: string): { share: ShareLink; asset: SquadAsset } | null {
    this.assertOpen();
    if (typeof token !== 'string' || token.length === 0 || token.length > 512) return null;
    const r = this.db.prepare('SELECT * FROM shares WHERE token_hash = ?').get(hashTokenSha256(token));
    if (!r || !verifyTokenHash(token, str(r.token_hash))) return null;
    const share = this.mapShare(r);
    if (share.revoked) return null;
    if (share.expiresAt && Date.parse(share.expiresAt) <= this.now()) return null;
    const asset = this.getAsset(share.assetId);
    return asset ? { share, asset } : null;
  }

  revokeShare(id: string): void {
    this.assertOpen();
    this.db.prepare('UPDATE shares SET revoked = 1 WHERE id = ?').run(String(id ?? ''));
  }

  incrementShareViews(id: string): void {
    this.assertOpen();
    this.db.prepare('UPDATE shares SET views_count = views_count + 1 WHERE id = ?').run(String(id ?? ''));
  }

  // ===================================================================================
  // Phase 2 (v2): presence, squad matches (stacks), squad moments
  // ===================================================================================
  private mapPresence(r: Row): MemberPresence {
    return {
      memberId: str(r.member_id), state: str(r.state) as PresenceState, game: strOrNull(r.game), mapName: strOrNull(r.map_name),
      matchStartedAtUtc: strOrNull(r.match_started_at), inPartyWith: parseIdList(r.in_party_with_json), updatedAt: str(r.updated_at),
    };
  }

  upsertPresence(input: PresenceInput): MemberPresence {
    if (!PRESENCE_STATES.includes(input.state)) throw new SquadError('invalid_request', 'invalid presence state', 400);
    const memberId = String(input.memberId ?? '');
    if (!memberId) throw new SquadError('invalid_request', 'memberId required', 400);
    const party = [...new Set((input.inPartyWith ?? []).map(String).filter((id) => id && id !== memberId))].sort().slice(0, 16);
    return this.tx(() => {
      this.db.prepare(`INSERT INTO hub_presence(member_id, state, game, map_name, match_started_at, in_party_with_json, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(member_id) DO UPDATE SET state = excluded.state, game = excluded.game, map_name = excluded.map_name,
          match_started_at = excluded.match_started_at, in_party_with_json = excluded.in_party_with_json, updated_at = excluded.updated_at`).run(
        memberId, input.state, input.game ? cleanText(input.game, 64) || null : null, input.mapName ? cleanText(input.mapName, 64) || null : null,
        input.matchStartedAtUtc ?? null, JSON.stringify(party), this.iso(),
      );
      return this.getPresence(memberId)!;
    });
  }

  getPresence(memberId: string): MemberPresence | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM hub_presence WHERE member_id = ?').get(String(memberId ?? ''));
    return r ? this.mapPresence(r) : null;
  }

  /** Presence rows for ACTIVE members only (revoked members never participate in stacks). */
  listPresence(): MemberPresence[] {
    this.assertOpen();
    return this.db.prepare(`SELECT p.* FROM hub_presence p JOIN members m ON m.id = p.member_id
      WHERE m.status = 'active' ORDER BY p.member_id ASC`).all().map((r) => this.mapPresence(r));
  }

  private mapSquadMatch(r: Row): SquadMatch {
    return {
      id: str(r.id), game: str(r.game), mapName: strOrNull(r.map_name), startedAt: str(r.started_at), endedAt: strOrNull(r.ended_at),
      verified: bool(r.verified), participants: parseIdList(r.participants_json), confirmedBy: parseIdList(r.confirmed_json),
      updatedAt: str(r.updated_at),
    };
  }

  createSquadMatch(input: { game: string; mapName: string | null; startedAt: string; participants: string[]; verified?: boolean; confirmedBy?: string[] }): SquadMatch {
    const game = cleanText(input.game, 64);
    if (!game) throw new SquadError('invalid_request', 'game required', 400);
    return this.tx(() => {
      const id = newId('sqm');
      this.db.prepare(`INSERT INTO squad_matches(id, game, map_name, started_at, ended_at, verified, participants_json, confirmed_json, updated_at)
        VALUES(?, ?, ?, ?, NULL, ?, ?, ?, ?)`).run(
        id, game, input.mapName ? cleanText(input.mapName, 64) || null : null, input.startedAt, input.verified ? 1 : 0,
        JSON.stringify(sortedIds(input.participants)), JSON.stringify(sortedIds(input.confirmedBy ?? [])), this.iso(),
      );
      return this.getSquadMatch(id)!;
    });
  }

  updateSquadMatch(id: string, patch: Partial<Pick<SquadMatch, 'mapName' | 'startedAt' | 'endedAt' | 'verified' | 'participants' | 'confirmedBy'>>): SquadMatch {
    return this.tx(() => {
      const cur = this.getSquadMatch(id);
      if (!cur) throw new SquadError('not_found', 'squad match not found', 404);
      const next: SquadMatch = {
        ...cur,
        ...(patch.mapName !== undefined ? { mapName: patch.mapName } : {}),
        ...(patch.startedAt !== undefined ? { startedAt: patch.startedAt } : {}),
        ...(patch.endedAt !== undefined ? { endedAt: patch.endedAt } : {}),
        ...(patch.verified !== undefined ? { verified: !!patch.verified } : {}),
        ...(patch.participants !== undefined ? { participants: sortedIds(patch.participants) } : {}),
        ...(patch.confirmedBy !== undefined ? { confirmedBy: sortedIds(patch.confirmedBy) } : {}),
      };
      this.db.prepare(`UPDATE squad_matches SET map_name = ?, started_at = ?, ended_at = ?, verified = ?, participants_json = ?,
        confirmed_json = ?, updated_at = ? WHERE id = ?`).run(
        next.mapName, next.startedAt, next.endedAt, next.verified ? 1 : 0, JSON.stringify(next.participants),
        JSON.stringify(next.confirmedBy), this.iso(), id,
      );
      return this.getSquadMatch(id)!;
    });
  }

  /** Records a member's explicit party confirmation (idempotent). Verification is decided by the caller (stackMatcher). */
  addSquadMatchConfirmation(id: string, memberId: string): SquadMatch {
    return this.tx(() => {
      const cur = this.getSquadMatch(id);
      if (!cur) throw new SquadError('not_found', 'squad match not found', 404);
      if (cur.confirmedBy.includes(memberId)) return cur;
      return this.updateSquadMatch(id, { confirmedBy: [...cur.confirmedBy, memberId] });
    });
  }

  getSquadMatch(id: string): SquadMatch | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM squad_matches WHERE id = ?').get(String(id ?? ''));
    return r ? this.mapSquadMatch(r) : null;
  }

  /** Newest first. */
  listSquadMatches(opts?: { activeOnly?: boolean; limit?: number }): SquadMatch[] {
    this.assertOpen();
    const limit = Math.max(1, Math.min(500, Math.trunc(opts?.limit ?? 20)));
    const sql = opts?.activeOnly
      ? 'SELECT * FROM squad_matches WHERE ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT ?'
      : 'SELECT * FROM squad_matches ORDER BY started_at DESC, rowid DESC LIMIT ?';
    return this.db.prepare(sql).all(limit).map((r) => this.mapSquadMatch(r));
  }

  private mapMoment(r: Row): SquadMoment {
    return {
      id: str(r.id), squadMatchId: str(r.squad_match_id), requestedBy: str(r.requested_by), momentUtc: str(r.moment_utc),
      preSec: num(r.pre_sec), postSec: num(r.post_sec), label: str(r.label), status: str(r.status) as SquadMomentStatus,
      assetIds: parseIdList(r.asset_ids_json, false), createdAt: str(r.created_at),
    };
  }

  createSquadMoment(input: { squadMatchId: string; requestedBy: string; momentUtc: string; preSec: number; postSec: number; label?: string }): SquadMoment {
    const pre = Math.trunc(Number(input.preSec));
    const post = Math.trunc(Number(input.postSec));
    if (!Number.isFinite(pre) || pre < 0 || pre > 120 || !Number.isFinite(post) || post < 0 || post > 120 || pre + post < 1) {
      throw new SquadError('invalid_request', 'preSec/postSec must be 0..120 and cover at least 1s', 400);
    }
    if (!Number.isFinite(Date.parse(input.momentUtc))) throw new SquadError('invalid_request', 'invalid momentUtc', 400);
    return this.tx(() => {
      if (!this.getSquadMatch(input.squadMatchId)) throw new SquadError('not_found', 'squad match not found', 404);
      const id = newId('mom');
      this.db.prepare(`INSERT INTO squad_moments(id, squad_match_id, requested_by, moment_utc, pre_sec, post_sec, label, status, asset_ids_json, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, 'requested', '[]', ?)`).run(
        id, input.squadMatchId, input.requestedBy, new Date(Date.parse(input.momentUtc)).toISOString(), pre, post,
        cleanText(input.label ?? '', 80), this.iso(),
      );
      return this.getSquadMoment(id)!;
    });
  }

  getSquadMoment(id: string): SquadMoment | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM squad_moments WHERE id = ?').get(String(id ?? ''));
    return r ? this.mapMoment(r) : null;
  }

  listSquadMoments(squadMatchId: string): SquadMoment[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM squad_moments WHERE squad_match_id = ? ORDER BY created_at ASC, rowid ASC').all(String(squadMatchId ?? '')).map((r) => this.mapMoment(r));
  }

  /**
   * Attaches an asset (idempotent), links the asset row to the moment + squad match, and sets status.
   * Status defaults to 'collecting'; the caller passes 'complete' once every participant contributed.
   */
  attachSquadMomentAsset(momentId: string, assetId: string, status?: SquadMomentStatus, syncOffsetMs?: number): SquadMoment {
    return this.tx(() => {
      const m = this.getSquadMoment(momentId);
      if (!m) throw new SquadError('not_found', 'moment not found', 404);
      if (!this.getAsset(assetId)) throw new SquadError('not_found', 'asset not found', 404);
      const ids = m.assetIds.includes(assetId) ? m.assetIds : [...m.assetIds, assetId];
      const nextStatus: SquadMomentStatus = status ?? (m.status === 'complete' ? 'complete' : 'collecting');
      this.db.prepare('UPDATE squad_moments SET asset_ids_json = ?, status = ? WHERE id = ?').run(JSON.stringify(ids), nextStatus, momentId);
      this.db.prepare('UPDATE assets SET moment_id = ?, squad_match_id = ? WHERE id = ?').run(momentId, m.squadMatchId, assetId);
      if (syncOffsetMs !== undefined) this.db.prepare('UPDATE assets SET sync_offset_ms = ? WHERE id = ?').run(Math.trunc(syncOffsetMs), assetId);
      return this.getSquadMoment(momentId)!;
    });
  }

  // ===================================================================================
  // Phase 3 (v3): review rooms, telestrator strokes, tags
  // ===================================================================================
  private mapReviewRoom(r: Row): ReviewRoom {
    const mode = str(r.control_mode);
    return {
      id: str(r.id), assetId: str(r.asset_id), title: str(r.title), hostMemberId: str(r.host_member_id),
      controlMode: isReviewControlMode(mode) ? mode : 'host_leads', revokedAt: strOrNull(r.revoked_at), createdAt: str(r.created_at),
    };
  }

  private mapReviewStroke(r: Row): ReviewStroke {
    let points: TelestratorPoint[] = [];
    try { points = sanitizePoints(JSON.parse(str(r.points_json))) ?? []; } catch { points = []; }
    return {
      id: str(r.id), roomId: str(r.room_id), authorId: str(r.author_id), authorName: str(r.author_name), color: str(r.color),
      tool: str(r.tool) as TelestratorTool, points, timeSec: num(r.time_sec), createdAt: str(r.created_at),
    };
  }

  private mapReviewTag(r: Row): ReviewTag {
    return {
      id: str(r.id), roomId: str(r.room_id), authorId: str(r.author_id), authorName: str(r.author_name), label: str(r.label),
      timeSec: num(r.time_sec), createdAt: str(r.created_at),
    };
  }

  private cleanTimeSec(v: unknown): number {
    const t = Number(v);
    if (!Number.isFinite(t) || t < 0 || t > 86_400) throw new SquadError('invalid_request', 'timeSec must be 0..86400', 400);
    return Math.round(t * 1000) / 1000;
  }

  createReviewRoom(input: { assetId: string; title: string; hostMemberId: string; controlMode?: ReviewControlMode }): { room: ReviewRoom; roomToken: string } {
    const mode = input.controlMode ?? 'host_leads';
    if (!isReviewControlMode(mode)) throw new SquadError('invalid_request', 'invalid controlMode', 400);
    const hostMemberId = String(input.hostMemberId ?? '');
    if (!hostMemberId) throw new SquadError('invalid_request', 'hostMemberId required', 400);
    return this.tx(() => {
      const asset = this.getAsset(input.assetId);
      if (!asset) throw new SquadError('not_found', 'asset not found', 404);
      const roomToken = generateOpaqueToken();
      const id = newId('rvr');
      this.db.prepare(`INSERT INTO squad_review_rooms(id, room_token, asset_id, title, host_member_id, control_mode, revoked_at, created_at)
        VALUES(?, ?, ?, ?, ?, ?, NULL, ?)`).run(
        id, hashTokenSha256(roomToken), asset.id, cleanText(input.title, 120) || asset.title, hostMemberId, mode, this.iso(),
      );
      return { room: this.getReviewRoom(id)!, roomToken };
    });
  }

  getReviewRoom(id: string): ReviewRoom | null {
    this.assertOpen();
    const r = this.db.prepare('SELECT * FROM squad_review_rooms WHERE id = ?').get(String(id ?? ''));
    return r ? this.mapReviewRoom(r) : null;
  }

  getReviewRoomByToken(roomToken: string): ReviewRoom | null {
    this.assertOpen();
    if (typeof roomToken !== 'string' || !REVIEW_TOKEN_RE.test(roomToken)) return null;
    const r = this.db.prepare('SELECT * FROM squad_review_rooms WHERE room_token = ?').get(hashTokenSha256(roomToken));
    if (!r || !verifyTokenHash(roomToken, str(r.room_token))) return null;
    return this.mapReviewRoom(r);
  }

  /** Newest first; active rooms only unless includeRevoked. */
  listReviewRooms(opts?: { includeRevoked?: boolean }): ReviewRoom[] {
    this.assertOpen();
    const sql = opts?.includeRevoked
      ? 'SELECT * FROM squad_review_rooms ORDER BY created_at DESC, rowid DESC'
      : 'SELECT * FROM squad_review_rooms WHERE revoked_at IS NULL ORDER BY created_at DESC, rowid DESC';
    return this.db.prepare(sql).all().map((r) => this.mapReviewRoom(r));
  }

  revokeReviewRoom(id: string): ReviewRoom | null {
    return this.tx(() => {
      const room = this.getReviewRoom(id);
      if (!room) return null;
      if (!room.revokedAt) this.db.prepare('UPDATE squad_review_rooms SET revoked_at = ? WHERE id = ?').run(this.iso(), room.id);
      return this.getReviewRoom(room.id);
    });
  }

  setReviewRoomControlMode(id: string, mode: ReviewControlMode): ReviewRoom {
    if (!isReviewControlMode(mode)) throw new SquadError('invalid_request', 'invalid controlMode', 400);
    return this.tx(() => {
      const room = this.getReviewRoom(id);
      if (!room) throw new SquadError('not_found', 'review room not found', 404);
      this.db.prepare('UPDATE squad_review_rooms SET control_mode = ? WHERE id = ?').run(mode, room.id);
      return this.getReviewRoom(room.id)!;
    });
  }

  appendReviewStroke(input: { roomId: string; authorId: string; authorName: string; color: string; tool: TelestratorTool; points: TelestratorPoint[]; timeSec: number }): ReviewStroke {
    if (!isTelestratorTool(input.tool)) throw new SquadError('invalid_request', 'tool must be pen|arrow|circle', 400);
    const points = sanitizePoints(input.points);
    if (!points) throw new SquadError('invalid_request', 'points must be 1..512 normalized {x,y}', 400);
    const color = /^#[0-9A-Fa-f]{6}$/.test(String(input.color ?? '')) ? String(input.color).toUpperCase() : '#FF5A36';
    const timeSec = this.cleanTimeSec(input.timeSec);
    return this.tx(() => {
      const room = this.getReviewRoom(input.roomId);
      if (!room || room.revokedAt) throw new SquadError('not_found', 'review room not found', 404);
      const id = newId('rvs');
      this.db.prepare(`INSERT INTO squad_review_strokes(id, room_id, author_id, author_name, color, tool, points_json, time_sec, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, room.id, String(input.authorId), cleanText(input.authorName, 32) || 'Guest', color, input.tool, JSON.stringify(points), timeSec, this.iso(),
      );
      return this.mapReviewStroke(this.db.prepare('SELECT * FROM squad_review_strokes WHERE id = ?').get(id)!);
    });
  }

  undoReviewStroke(roomId: string, authorId: string): ReviewStroke | null {
    return this.tx(() => {
      const r = this.db.prepare('SELECT * FROM squad_review_strokes WHERE room_id = ? AND author_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
        .get(String(roomId ?? ''), String(authorId ?? ''));
      if (!r) return null;
      this.db.prepare('DELETE FROM squad_review_strokes WHERE id = ?').run(str(r.id));
      return this.mapReviewStroke(r);
    });
  }

  clearReviewStrokes(roomId: string, authorId?: string | null): number {
    this.assertOpen();
    const res = authorId
      ? this.db.prepare('DELETE FROM squad_review_strokes WHERE room_id = ? AND author_id = ?').run(String(roomId ?? ''), String(authorId))
      : this.db.prepare('DELETE FROM squad_review_strokes WHERE room_id = ?').run(String(roomId ?? ''));
    return num(res.changes);
  }

  listReviewStrokes(roomId: string): ReviewStroke[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM squad_review_strokes WHERE room_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(String(roomId ?? '')).map((r) => this.mapReviewStroke(r));
  }

  addReviewTag(input: { roomId: string; authorId: string; authorName: string; label: string; timeSec: number }): ReviewTag {
    const label = cleanText(input.label, MAX_TAG_LABEL);
    if (!label) throw new SquadError('invalid_request', `label must be 1..${MAX_TAG_LABEL} characters`, 400);
    const timeSec = this.cleanTimeSec(input.timeSec);
    return this.tx(() => {
      const room = this.getReviewRoom(input.roomId);
      if (!room || room.revokedAt) throw new SquadError('not_found', 'review room not found', 404);
      const id = newId('rvt');
      this.db.prepare(`INSERT INTO squad_review_tags(id, room_id, author_id, author_name, label, time_sec, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?)`).run(id, room.id, String(input.authorId), cleanText(input.authorName, 32) || 'Guest', label, timeSec, this.iso());
      return this.mapReviewTag(this.db.prepare('SELECT * FROM squad_review_tags WHERE id = ?').get(id)!);
    });
  }

  listReviewTags(roomId: string): ReviewTag[] {
    this.assertOpen();
    return this.db.prepare('SELECT * FROM squad_review_tags WHERE room_id = ? ORDER BY time_sec ASC, rowid ASC')
      .all(String(roomId ?? '')).map((r) => this.mapReviewTag(r));
  }

  // ===================================================================================
  close(): void {
    if (this.closed) return;
    try { this.db.exec('PRAGMA wal_checkpoint(PASSIVE);'); } catch { /* non-fatal */ }
    this.closed = true;
    this.db.close();
  }
}
