// ZeroFrame Squad Hub — wire + module contracts (protocol v1). FROZEN after W0.
// Changes require coordinator sign-off. Source: COUNCIL-SQUAD-HUB-OPUS-MED §2.1 + ADVISOR-SQUAD-HUB-ASTRA-MED amendments:
//   (A1) supervised :4440 child process + authenticated IPC envelope with per-fork ephemeral nonce
//   (A2) hub lifecycle / idle lease
//   (A3) cryptographic host identity (Ed25519) challenge on Rebind
//   (A4) trusted-squadmate stack evidence + owner-local PovGrant (Phase 2 types frozen now)
//   (A5) upload recovery: clientUploadId, per-chunk digests, receiving|finalizing|ready|rejected
//   (A6) typed realtime events with explicit audience + {sessionEpoch, seq}; member-bound signed media grants
// Plus the MP4 container validation contract (no HLS / playlist / polyglot uploads).
//
// Hard rule: nothing under squad/hub* receives ControllerContext. Only these interfaces are injected.

// =====================================================================================
// Constants
// =====================================================================================
export const SQUAD_PROTOCOL_VERSION = 1 as const;
export const SQUAD_DEFAULT_PORT_STABLE = 4440;
export const SQUAD_DEFAULT_PORT_CANARY = 4442;
export const SQUAD_PORT_PROBE_SPAN = 5;
export const CHUNK_SIZE_BYTES = 8 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB per asset
export const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const KEEPALIVE_INTERVAL_MS = 20_000;
export const WS_MISSED_PONG_LIMIT = 2;
export const WS_AUTH_TIMEOUT_MS = 5_000;
export const WS_MAX_MESSAGE_BYTES = 64 * 1024;
export const WS_MAX_PENDING_AUTH = 32; // A6: cap unauthenticated sockets
export const WS_MAX_BUFFERED_BYTES = 1024 * 1024; // A6: slow consumer => close + client resync
export const WS_CLIENT_MSG_RATE = { max: 30, windowMs: 1_000 } as const;
export const HTTP_JSON_LIMIT_BYTES = 64 * 1024; // A5: no inline thumbnails; thumbs are derived server-side
export const SIGNED_URL_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_VAULT_MAX_BYTES = 10 * 1024 * 1024 * 1024;
export const JOIN_RATE_LIMIT = { max: 5, windowMs: 10 * 60 * 1000 } as const;
export const REBIND_CHALLENGE_RATE_LIMIT = { max: 20, windowMs: 10 * 60 * 1000 } as const;
export const REBIND_PROOF_TTL_MS = 60_000;
export const REBIND_NONCE_BYTES = 32;
/** How long a friend waits before it asks again whether the host still plays (also sent as Retry-After). */
export const HOST_GAME_RETRY_MS = 30_000;
/** Sent by uploaders that understand 'host_game'. Up to 9.0.2 they give up after five 5xx answers in a row. */
export const HOST_WAIT_HEADER = 'x-squad-host-wait';
export const MEMBER_COLORS = ['#FF6B5A', '#22D3EE', '#A3E635', '#FBBF24', '#A78BFA', '#F472B6', '#34D399', '#60A5FA'] as const;

/** Headers whose presence on core :4410 means the request came through a Cloudflare tunnel (rejected with 403). */
export const CLOUDFLARE_TUNNEL_HEADERS = ['cf-connecting-ip', 'cf-ray', 'cf-visitor'] as const;

// =====================================================================================
// Enums / unions
// =====================================================================================
export type TunnelMode = 'off' | 'quick' | 'named';
export type MemberRole = 'host' | 'member';
export type MemberStatus = 'active' | 'revoked';
export type AssetKind = 'pov_clip' | 'shared_clip' | 'multipov_export' | 'review_source';
export type ShareExpiry = '24h' | '7d' | 'never';
export type ReactionEmoji = 'fire' | 'skull' | 'laugh' | 'trophy';
export type MediaKind = 'stream' | 'thumb';

export type SquadErrorCode =
  | 'unauthorized' | 'forbidden' | 'not_found' | 'rate_limited' | 'invalid_request'
  | 'invite_invalid' | 'quota_exceeded' | 'chunk_hash_mismatch' | 'upload_incomplete'
  | 'file_hash_mismatch' | 'upload_expired' | 'upload_conflict' | 'invalid_media'
  | 'protocol_mismatch' | 'identity_mismatch' | 'epoch_rollback' | 'hub_disabled' | 'internal'
  /** 503: the host has a game open. Not a failure: the same request works once the game is closed. */
  | 'host_game';
export interface SquadErrorBody { error: { code: SquadErrorCode; message: string } }

export class SquadError extends Error {
  constructor(public readonly code: SquadErrorCode, message: string, public readonly httpStatus = 400) {
    super(message);
    this.name = 'SquadError';
  }
}

// =====================================================================================
// DB records
// =====================================================================================
export interface HubConfig {
  hubId: string; hubName: string; maxVaultBytes: number; tunnelMode: TunnelMode;
  allowGuestBrowserLinks: boolean; requireApproval: boolean;
  /** HMAC key for signed media URLs. Never leaves the hub child process. */
  signingKeyB64: string;
}

/** A3: long-lived host identity. Private key never leaves the hub child; public key is pinned by members at join. */
export interface HostIdentity {
  publicKeyPem: string;   // Ed25519 SPKI PEM
  privateKeyPem: string;  // Ed25519 PKCS8 PEM (secret)
  /** Monotonic, persisted. Bumped on every hub (re)start / URL change. Clients reject rollback. */
  sessionEpoch: number;
}

export interface HubMember {
  id: string; displayName: string; colorHex: string; role: MemberRole; status: MemberStatus;
  /** A6: bumped on revoke / token rotation; signed media grants carry it and die with it. */
  authVersion: number;
  lastSeenAt: string | null; createdAt: string;
}
export type PublicMember = Pick<HubMember, 'id' | 'displayName' | 'colorHex' | 'role'>;

export interface InviteRecord {
  id: string; codeHint: string; createdBy: string; maxUses: number; uses: number;
  expiresAt: string; revoked: boolean; createdAt: string;
}

export interface SquadAsset {
  id: string; kind: AssetKind; uploaderId: string; title: string; momentId: string | null;
  squadMatchId: string | null; fileRelPath: string; thumbRelPath: string | null; sizeBytes: number;
  durationSec: number | null;
  /** A5: SHA-256 of the bytes the uploader sent (verified at assembly). */
  inputSha256: string;
  /** A5: SHA-256 of the published (validated / faststart-remuxed) file actually served. */
  sha256: string;
  syncOffsetMs: number; includesDiscordAudio: boolean;
  pinned: boolean; createdAt: string;
}

/** A5: upload lifecycle. `receiving` and `finalizing` answer 202; `ready` 200; `rejected` 4xx body. */
export type UploadState = 'receiving' | 'finalizing' | 'ready' | 'rejected';

export interface UploadInitRequest {
  /** A5: owner-scoped idempotency key (client generated, 16..64 chars [A-Za-z0-9_-]). Re-init with the same id resumes. */
  clientUploadId: string;
  fileName: string; totalBytes: number; sha256: string; kind: AssetKind; title: string;
  durationSec?: number | null; includesDiscordAudio: boolean; momentId?: string | null;
  // NOTE (A5): no inline thumbnail. Hub derives the thumbnail after MP4 validation.
}

export interface UploadSession {
  id: string; clientUploadId: string; uploaderId: string; fileName: string; totalBytes: number;
  chunkSize: number; chunkCount: number; receivedChunks: number[];
  /** A5: persisted per-chunk SHA-256 (hex) keyed by chunk index; a retry with a different digest => upload_conflict. */
  chunkSha256: Record<number, string>;
  expectedSha256: string; kind: AssetKind; title: string; momentId: string | null;
  includesDiscordAudio: boolean; durationSec: number | null;
  state: UploadState;
  /** Stable once `ready` (also reserved during `finalizing` so retries converge on one asset). */
  assetId: string | null;
  rejectCode: SquadErrorCode | null; rejectMessage: string | null;
  expiresAt: string;
}

export interface ShareLink {
  id: string; assetId: string; title: string; createdBy: string; expiresAt: string | null;
  revoked: boolean; viewsCount: number; createdAt: string;
}

export interface FeedItem {
  id: string; type: 'shared_clip' | 'member_joined' | 'multipov_moment';
  createdAt: string; actor: PublicMember; asset: SquadAsset | null;
  reactions: Record<ReactionEmoji, number>; myReactions: ReactionEmoji[];
}

// =====================================================================================
// MP4 container validation contract (uploads, shares, review sources)
// =====================================================================================
/** Only ISO-BMFF MP4 brands browsers play. QuickTime ('qt  '), HLS, DASH manifests, and polyglots are rejected. */
export const ALLOWED_MP4_MAJOR_BRANDS = ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash', 'msnv'] as const;
/** Top-level box types that may legally follow `ftyp`. */
export const ALLOWED_MP4_TOP_LEVEL_BOXES = ['moov', 'mdat', 'free', 'skip', 'wide', 'uuid', 'pdin', 'meta', 'styp', 'sidx', 'moof', 'mfra', 'udta'] as const;
export const MP4_SNIFF_BYTES = 4096;
export type Mp4RejectReason =
  | 'too_short' | 'missing_ftyp' | 'bad_ftyp_size' | 'brand_not_allowed'
  | 'bad_next_box' | 'playlist_signature' | 'markup_signature';
export type Mp4ValidationResult =
  | { ok: true; majorBrand: string; compatibleBrands: string[]; ftypSize: number }
  | { ok: false; reason: Mp4RejectReason; detail: string };
/**
 * Full publish contract (enforced by the hub before `ready`):
 *  1. validateMp4MagicBytes(first MP4_SNIFF_BYTES) ok;
 *  2. ffprobe: format_name contains 'mp4', >=1 video stream h264|hevc|av1, audio aac|opus only, duration > 0 and <= 600s;
 *  3. publish from a faststart remux (`-c copy -movflags +faststart`) into vault scratch; record published sha256.
 */
export interface MediaProbeSummary {
  formatName: string; durationSec: number; videoCodec: string; width: number; height: number;
  audioCodecs: string[]; sizeBytes: number;
}

// =====================================================================================
// HTTP wire (all JSON unless noted; errors => SquadErrorBody)
// =====================================================================================
export interface HelloResponse {
  protocolVersion: number; hubId: string; hubName: string; serverUtcMs: number;
  /** A3: advisory only (unauthenticated). Clients trust only a verified RebindProof against their pinned key. */
  hostKeyFingerprint: string; // sha256 hex of SPKI DER
  sessionEpoch: number;
}
export interface JoinRequest { inviteCode: string; displayName: string }
export interface JoinResponse {
  memberId: string; memberToken: string; hubId: string; hubName: string; serverUtcMs: number; colorHex: string;
  /** A3: pinned by the client at trusted initial pairing (invite delivered out of band). */
  hostPublicKeyPem: string;
  sessionEpoch: number;
}
export interface TimeResponse { serverUtcMs: number; hostPlaying?: boolean }
export interface MeResponse { member: HubMember; hub: Pick<HubConfig, 'hubId' | 'hubName'>; sessionEpoch: number }
export interface FeedResponse { items: FeedItem[]; nextBefore: string | null }
export interface ChunkAck { receivedChunks: number[]; complete: boolean }

/** A5: same discriminated body from GET /hub/uploads/:id and POST /hub/uploads/:id/complete. */
export type UploadStatusResponse =
  | { state: 'receiving'; uploadId: string; clientUploadId: string; session: UploadSession }       // 202 on complete (missing chunks)
  | { state: 'finalizing'; uploadId: string; clientUploadId: string; assetId: string; hostPlaying?: true } // 202
  | { state: 'ready'; uploadId: string; clientUploadId: string; asset: SquadAsset }                // 200
  | { state: 'rejected'; uploadId: string; clientUploadId: string; code: SquadErrorCode; message: string }; // 4xx
/** Alias retained from the council draft (W5 recommendation). */
export type CompleteResponse = UploadStatusResponse;

export interface SignedAssetUrls { streamUrl: string; thumbUrl: string | null; expiresAtMs: number } // relative paths
/** A6: signed media grant is bound to member + authVersion + asset + kind + expiry. Query: ?m=&av=&exp=&sig= */
export interface SignedMediaGrant { memberId: string; authVersion: number; assetId: string; kind: MediaKind; expMs: number }

export interface CreateShareRequest { assetId: string; title?: string; expiresIn: ShareExpiry }
export interface CreateShareResponse { share: ShareLink; path: string } // path = /s/clip/<token>
export interface ReactRequest { emoji: ReactionEmoji; on: boolean }

/** A3: rebind challenge. Client sends a fresh random nonce + the origin it dialed. */
export interface RebindChallengeRequest { v: 1; hubId: string; nonce: string /* base64url, REBIND_NONCE_BYTES */; origin: string }
/** A3: host-signed proof over canonicalRebindPayload(). The origin is the host's OWN active public origin. */
export interface RebindProof {
  v: 1; hubId: string; canonicalOrigin: string; sessionEpoch: number; nonce: string; expiresAtMs: number;
  signature: string; // base64url Ed25519 signature
}

/** A6: snapshot used by clients after a seq gap or epoch change. */
export interface HubSnapshot { sessionEpoch: number; seq: number; members: PublicMember[]; feed: FeedResponse }

/* Routes (hub child, 127.0.0.1:<4440|4442>):
 GET  /hub/hello                         public
 POST /hub/join                          public, rate-limited (JOIN_RATE_LIMIT per cf-connecting-ip)
 POST /hub/rebind/challenge              public, rate-limited; RebindChallengeRequest -> RebindProof
                                          (no Authorization accepted; credentials sent only after proof verifies)
 GET  /hub/time | /hub/me | /hub/members bearer
 GET  /hub/snapshot                      bearer -> HubSnapshot
 GET  /hub/feed?before=<iso>&limit=<1..50> bearer
 POST /hub/uploads/init                  bearer -> UploadSession (quota reserved; idempotent on clientUploadId)
 GET  /hub/uploads/:id                   bearer(owner) -> UploadStatusResponse
 PUT  /hub/uploads/:id/chunk/:idx        bearer(owner), body application/octet-stream <= CHUNK_SIZE_BYTES,
                                          header x-chunk-sha256 (hex) -> ChunkAck (idempotent; differing digest => 409 upload_conflict)
 POST /hub/uploads/:id/complete          bearer(owner) -> UploadStatusResponse (serialized; 202 receiving|finalizing, 200 ready)
 POST /hub/assets/:id/sign               bearer -> SignedAssetUrls
 GET  /hub/assets/:id/stream             bearer OR ?m=&av=&exp=&sig= ; Range => 206 ; authorization re-checked per request
 GET  /hub/assets/:id/thumb              bearer OR ?m=&av=&exp=&sig=
 POST /hub/assets/:id/reactions          bearer ReactRequest -> FeedItem
 DELETE /hub/assets/:id                  bearer (uploader or host): file, feed item, links and review rooms of the clip
 POST /hub/shares                        bearer CreateShareRequest -> CreateShareResponse
 DELETE /hub/shares/:id                  bearer (creator or host)
 GET  /hub/ws                            WebSocket upgrade (first-message auth)
 GET  /s/clip/:token  | /s/clip/:token/video (Range) | /s/clip/:token/thumb   public capability
 NO admin routes on the hub port. Host admin happens over HubRpc (core -> child IPC) from :4410. */

// =====================================================================================
// WebSocket (/hub/ws): first message {t:'auth'} within WS_AUTH_TIMEOUT_MS (else close 4401),
// server ping every KEEPALIVE_INTERVAL_MS, terminate after WS_MISSED_PONG_LIMIT missed pongs,
// revoke => close 4403. Tokens are NEVER sent in the query string.
// =====================================================================================
export const WS_CLOSE_AUTH_TIMEOUT = 4401;
export const WS_CLOSE_REVOKED = 4403;
export const WS_CLOSE_SLOW_CONSUMER = 4408;
export const WS_CLOSE_PROTOCOL = 4400;
export const WS_CLOSE_HUB_SHUTDOWN = 4503;

export type HubEventName =
  | 'feed.item' | 'feed.reaction' | 'member.joined' | 'member.revoked' | 'asset.ready' | 'asset.deleted' | 'upload.status'
  | 'presence.updated' | 'stack.updated' | 'moment.requested' | 'hub.shutdown' | 'host.playing';

/** A6: every event payload is typed (no `unknown`). Phase 2 payloads are frozen minimal shapes. */
export interface HubEventMap {
  'feed.item': FeedItem;
  'feed.reaction': { assetId: string; reactions: Record<ReactionEmoji, number> };
  'member.joined': PublicMember;
  'member.revoked': { memberId: string };
  'asset.ready': { assetId: string; uploadId: string; uploaderId: string };
  'asset.deleted': { assetId: string };
  'upload.status': UploadStatusResponse;
  'presence.updated': { memberId: string; presence: 'idle' | 'in_game' | 'in_match' | 'offline' };
  'stack.updated': { squadMatchId: string; memberIds: string[] };
  'moment.requested': { momentId: string; squadMatchId: string };
  'hub.shutdown': { reason: string };
  'host.playing': { playing: boolean };
}

/** A6: explicit audience on every broadcast (replaces optional filter). */
export type EventAudience =
  | { kind: 'all_members' }
  | { kind: 'member'; memberId: string }
  | { kind: 'members'; memberIds: string[] }
  | { kind: 'host' }
  | { kind: 'share'; shareId: string }
  | { kind: 'room'; roomId: string };

export type WsAuth =
  | { t: 'auth'; token: string; lastEpoch?: number; lastSeq?: number }  // member
  | { t: 'auth'; shareToken: string }                                   // browser share viewer (view counts only)
  | { t: 'auth'; roomToken: string };                                   // browser review guest (Phase 3)
export type WsClientMsg = WsAuth | { t: 'ping'; c: number } | ReviewClientMsg;

export type WsEventFrame = {
  [E in HubEventName]: { t: 'event'; sessionEpoch: number; seq: number; event: E; data: HubEventMap[E] }
}[HubEventName];

export type WsServerMsg =
  | { t: 'ready'; principal: WsPrincipal; sessionEpoch: number; seq: number; hostPlaying?: boolean }
  | { t: 'pong'; c: number; s: number }
  | WsEventFrame
  /** A6: client must GET /hub/snapshot then continue from snapshot.seq. */
  | { t: 'resync'; reason: 'gap' | 'epoch_changed' | 'slow_consumer'; sessionEpoch: number; seq: number }
  | { t: 'error'; code: SquadErrorCode; message: string }
  | ReviewServerMsg;

export type WsPrincipal =
  | { kind: 'member'; memberId: string; role: MemberRole }
  | { kind: 'share'; shareId: string }
  | { kind: 'room_guest'; roomId: string; guestId: string };

// ---- Review Room (Phase 3; types frozen now) ----
export type DrawTool = 'stroke' | 'arrow' | 'circle'; // matches studio PlayerTelestrator
export interface NormPoint { x: number; y: number }    // 0..1, 4dp
export interface ReviewStroke { id: string; authorId: string; color: string; tool: DrawTool; points: NormPoint[]; mediaSec: number; povAssetId: string; createdAtMs: number }
export interface ReviewTag { id: string; authorId: string; label: string; mediaSec: number; createdAtMs: number }
export interface ReviewPlaybackState {
  roomId: string; seq: number; playing: boolean; positionSec: number; rate: number;
  anchorServerMs: number; activePovAssetId: string; leadMode: 'host_only' | 'shared';
}
export type ReviewCmd =
  | { cmd: 'play' } | { cmd: 'pause' } | { cmd: 'seek'; positionSec: number }
  | { cmd: 'rate'; rate: 0.25 | 0.5 | 1 | 1.5 | 2 } | { cmd: 'step'; frames: -1 | 1 }
  | { cmd: 'pov'; povAssetId: string };
export type ReviewClientMsg =
  | ({ t: 'rv.cmd'; roomId: string; baseSeq: number } & ReviewCmd)
  | { t: 'rv.stroke'; roomId: string; stroke: Omit<ReviewStroke, 'authorId' | 'color' | 'createdAtMs'> }
  | { t: 'rv.clear'; roomId: string; scope: 'mine' | 'all' }
  | { t: 'rv.tag'; roomId: string; label: string; mediaSec: number };
export type ReviewServerMsg =
  | { t: 'rv.state'; state: ReviewPlaybackState }
  | { t: 'rv.stroke'; roomId: string; stroke: ReviewStroke }
  | { t: 'rv.clear'; roomId: string; authorId: string | null }
  | { t: 'rv.tag'; roomId: string; tag: ReviewTag }
  | { t: 'rv.closed'; roomId: string; reason: 'revoked' | 'expired' };

// =====================================================================================
// A1/A2: Supervised hub child process (core :4410 forks hub on :4440) — IPC envelope
// Authentication = possession of the private inherited Node IPC channel + a fresh per-fork
// nonce delivered in the `boot` command (never env/argv). Child is forked with a minimal env
// allowlist (no inherited full env, no core secrets). Only the child opens the vault and store.
// The child never sends commands to core: only replies and notices.
// =====================================================================================
export const HUB_IPC_VERSION = 1 as const;
export const HUB_IPC_MAX_MESSAGE_BYTES = 256 * 1024;
export const HUB_IPC_REQUEST_TIMEOUT_MS = 10_000;
export const HUB_IPC_MAX_PENDING = 64;
export const HUB_BOOT_TIMEOUT_MS = 15_000;
export const HUB_SHUTDOWN_GRACE_MS = 3_000;
export const HUB_RESTART_BACKOFF = { minMs: 2_000, maxMs: 60_000, maxRestarts: 5, windowMs: 10 * 60 * 1000 } as const;
export const HUB_IPC_NONCE_BYTES = 32;
/** Env keys the core may pass to the child. Everything else is stripped. */
export const HUB_CHILD_ENV_ALLOWLIST = ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'NODE_ENV', 'ZEROFRAME_CHANNEL'] as const;

export type HubState = 'off' | 'starting' | 'ready' | 'backoff' | 'failed' | 'stopping';

export interface HubBootConfig {
  stateDir: string; dbPath: string; vaultDir: string;
  preferredPort: number; portProbeSpan: number;
  /** Child asserts boundPort !== corePort. */
  corePort: number;
  hostDisplayName: string; hubName: string | null; maxVaultBytes: number | null;
  /** Origin the host currently advertises (tunnel URL). Updated via `set_origin`. */
  publicOrigin: string | null;
}

/** A2: published only after an actual bind. Core publishes the invite only after a matching public probe. */
export interface HubReady { generation: number; hubId: string; boundPort: number; sessionEpoch: number; hostKeyFingerprint: string }

/** A2: core-issued idle lease. Missing, stale (older seq / generation) or expired lease => hub pauses background work. */
export interface IdleLease { generation: number; seq: number; idle: boolean; ttlMs: number; issuedAtMs: number }

export interface HubChildStatus {
  generation: number; state: HubState; boundPort: number | null; memberCount: number;
  socketCount: number; vaultUsedBytes: number; vaultMaxBytes: number; hubName: string | null;
  /** Members connected right now, without the host. */
  friendsOnline: number;
  backgroundPaused: boolean;
}

export type HubRpcCommand =
  | { op: 'boot'; nonce: string; config: HubBootConfig }
  | { op: 'status' }
  | { op: 'set_origin'; publicOrigin: string | null }
  | { op: 'invite'; maxUses: number; expiresInMs: number }
  | { op: 'list_members' }
  | { op: 'revoke_member'; memberId: string }
  | { op: 'revoke_invite'; inviteId: string }
  | { op: 'host_token' }
  | { op: 'idle_lease'; lease: IdleLease }
  | { op: 'shutdown'; reason: string; graceMs: number };
export type HubRpcOp = HubRpcCommand['op'];

export interface HubRpcResultMap {
  boot: HubReady;
  status: HubChildStatus;
  set_origin: { publicOrigin: string | null };
  invite: { invite: InviteRecord; code: string };
  list_members: HubMember[];
  revoke_member: HubMember | null;
  revoke_invite: { ok: true };
  /** Host's own member token for the in-process client (returned once at creation, else rotated). */
  host_token: { memberId: string; token: string };
  idle_lease: { accepted: boolean };
  shutdown: { ok: true };
}

/** core -> hub */
export interface HubRpcRequest<C extends HubRpcCommand = HubRpcCommand> {
  v: typeof HUB_IPC_VERSION; dir: 'core->hub'; generation: number; requestId: number;
  /** Must equal the boot nonce (boot itself carries it in command.nonce too). */
  nonce: string;
  command: C;
}

/** hub -> core reply (echoes generation + requestId). */
export type HubRpcReply<O extends HubRpcOp = HubRpcOp> =
  | { v: typeof HUB_IPC_VERSION; dir: 'hub->core'; kind: 'reply'; generation: number; requestId: number; nonce: string; ok: true; op: O; result: HubRpcResultMap[O] }
  | { v: typeof HUB_IPC_VERSION; dir: 'hub->core'; kind: 'reply'; generation: number; requestId: number; nonce: string; ok: false; op: O; error: { code: SquadErrorCode; message: string } };

/** hub -> core unsolicited notice (never a command). */
export type HubRpcNotice =
  | { v: typeof HUB_IPC_VERSION; dir: 'hub->core'; kind: 'notice'; generation: number; nonce: string; notice: 'ready'; data: HubReady }
  | { v: typeof HUB_IPC_VERSION; dir: 'hub->core'; kind: 'notice'; generation: number; nonce: string; notice: 'status'; data: HubChildStatus }
  | { v: typeof HUB_IPC_VERSION; dir: 'hub->core'; kind: 'notice'; generation: number; nonce: string; notice: 'feed'; data: FeedItem }
  | { v: typeof HUB_IPC_VERSION; dir: 'hub->core'; kind: 'notice'; generation: number; nonce: string; notice: 'fatal'; data: { message: string } };

export type HubIpcMessage = HubRpcRequest | HubRpcReply | HubRpcNotice;

/** Core-side supervisor (W5). Late messages from prior generations are ignored. */
export interface IHubSupervisor {
  state(): HubState;
  generation(): number;
  start(config: HubBootConfig): Promise<HubReady>;
  call<O extends HubRpcOp>(command: Extract<HubRpcCommand, { op: O }>): Promise<HubRpcResultMap[O]>;
  sendIdleLease(idle: boolean): void;
  stop(reason: string): Promise<void>;
  on(event: 'state' | 'notice', fn: (payload: unknown) => void): () => void;
}

// =====================================================================================
// A4: Trusted squadmates + stack evidence + owner-local PovGrant (Phase 2; frozen now)
// Automatic POV pulls stay DISABLED in Phase 1. The hub can never mint a grant.
// =====================================================================================
export type StackEvidenceSource = 'game_party_api' | 'lobby_roster' | 'manual_confirm';
export interface GameIdentity { game: string; accountIdHash: string } // sha256 of platform account id, never raw
export interface TrustedSquadmate {
  hubId: string; memberId: string; displayName: string;
  gameIdentities: GameIdentity[];
  /** Bumped whenever the owner edits trust; grants with an older trustVersion are invalid. */
  trustVersion: number; trustedAtMs: number;
}
export interface StackEvidence {
  source: StackEvidenceSource;
  game: string;
  authoritativeMatchId: string | null; // null => manual selection required
  partyMemberAccountHashes: string[];
  matchStartUtcMs: number | null; matchEndUtcMs: number | null;
  clockUncertaintyMs: number;
  verifiedAtMs: number;
}
export interface PovGrant {
  grantId: string; hubId: string; requesterId: string; game: string;
  authoritativeMatchId: string; localMatchId: string; recordingId: string;
  startPts: number; endPts: number; trustVersion: number; expiresAtMs: number;
  momentId: string; evidence: StackEvidence;
}

// =====================================================================================
// Module interfaces (constructor-injected; no ControllerContext inside squad/hub*)
// =====================================================================================
export interface ISquadHubStore {
  getConfig(): HubConfig;
  updateConfig(patch: Partial<Omit<HubConfig, 'hubId' | 'signingKeyB64'>>): HubConfig;
  /** A3: created on first open (generateHostKeypair). */
  getHostIdentity(): HostIdentity;
  /** A3: persisted monotonic bump; returns the new epoch. */
  advanceSessionEpoch(): number;
  ensureHostMember(displayName: string): { member: HubMember; token: string | null }; // token only on first creation
  rotateHostToken(): string;
  createInvite(input: { createdBy: string; maxUses: number; expiresInMs: number }): { invite: InviteRecord; code: string };
  revokeInvite(id: string): void; listInvites(): InviteRecord[];
  redeemInvite(code: string, displayName: string): { member: HubMember; token: string } | null; // null = invalid/expired/exhausted
  authenticateMember(token: string): HubMember | null; // constant-time on sha256; touches lastSeenAt (throttled 30s)
  getMember(id: string): HubMember | null;
  listMembers(): HubMember[];
  revokeMember(id: string): HubMember | null; // bumps authVersion
  /** Idempotent on (uploaderId, clientUploadId). Throws SquadError('quota_exceeded', …, 507) / ('upload_conflict', …, 409). */
  createUpload(uploaderId: string, req: UploadInitRequest): UploadSession;
  getUpload(id: string): UploadSession | null;
  getUploadByClientId(uploaderId: string, clientUploadId: string): UploadSession | null;
  /** Persists the chunk digest. Same idx + different digest => SquadError('upload_conflict', …, 409). */
  markChunk(id: string, idx: number, chunkSha256Hex: string): UploadSession;
  /** receiving -> finalizing (reserves assetId) | rejected. */
  setUploadState(id: string, state: Exclude<UploadState, 'ready'>, extra?: { assetId?: string; code?: SquadErrorCode; message?: string }): UploadSession;
  /** finalizing -> ready, atomically inserting the asset + feed item + quota charge exactly once. Re-call returns the same asset. */
  finalizeUpload(id: string, asset: Omit<SquadAsset, 'id' | 'createdAt' | 'pinned' | 'syncOffsetMs'>): SquadAsset;
  deleteUpload(id: string): void;
  listExpiredUploads(nowMs: number): UploadSession[];
  /** A5: uploads in `finalizing` for restart reconciliation (before any cleanup). */
  listFinalizingUploads(): UploadSession[];
  getAsset(id: string): SquadAsset | null; listAssets(opts?: { limit?: number }): SquadAsset[];
  deleteAsset(id: string): void; setPinned(id: string, pinned: boolean): void;
  vaultUsedBytes(): number; // finalized assets + reserved upload bytes
  listFeed(memberId: string, before: string | null, limit: number): FeedResponse;
  react(assetId: string, memberId: string, emoji: ReactionEmoji, on: boolean): void;
  createShare(input: { assetId: string; createdBy: string; title: string; expiresIn: ShareExpiry }): { share: ShareLink; token: string };
  resolveShare(token: string): { share: ShareLink; asset: SquadAsset } | null; // null if revoked/expired/asset gone
  revokeShare(id: string): void; incrementShareViews(id: string): void; getShare(id: string): ShareLink | null;
  close(): void;
}

export interface IVault {
  readonly rootDir: string;
  chunkPath(uploadId: string, idx: number): string;           // inside rootDir/uploads/<id>/
  /** Streams chunks in order into a .partial while hashing; verifies expectedSha256; does NOT publish. */
  assembleUpload(session: UploadSession): Promise<{ stagedRelPath: string; inputSha256: string; sizeBytes: number }>;
  /** MP4 magic + ffprobe + faststart remux into scratch, then atomic rename into assets/. Throws SquadError('invalid_media'). */
  publishValidated(session: UploadSession, stagedRelPath: string, assetId: string): Promise<{ relPath: string; sha256: string; sizeBytes: number; probe: MediaProbeSummary; thumbRelPath?: string | null }>;
  writeThumb(assetId: string, jpeg: Buffer): string;          // returns relPath (thumbs derived server-side)
  resolveRel(relPath: string): string;                        // throws if escapes rootDir (isPathInsideRoot)
  evictLru(store: ISquadHubStore, needBytes: number): number; // unpinned, oldest first; returns freed bytes
  deleteAssetFile?(asset: Pick<SquadAsset, 'fileRelPath' | 'thumbRelPath'>): void;
  removeUploadDir(uploadId: string): void;
  /** A5: reconcile staged/partial files against store state on restart. Returns files removed. */
  reconcileStaged(store: ISquadHubStore): Promise<number>;
}

export interface IRealtimeHub {
  attach(server: import('node:http').Server): void;
  readonly sessionEpoch: number;
  currentSeq(): number;
  /** A6: typed payload + explicit audience. Increments seq. */
  broadcast<E extends HubEventName>(event: E, data: HubEventMap[E], audience: EventAudience): void;
  disconnectMember(memberId: string, reason: string): number; // closes with WS_CLOSE_REVOKED; returns sockets closed
  disconnectShare(shareId: string): number;
  socketCount(): number;
  close(): Promise<void>;
}

export type TunnelState = 'stopped' | 'installing' | 'starting' | 'probing' | 'online' | 'restarting' | 'error';
export interface TunnelStatus { state: TunnelState; mode: TunnelMode; publicUrl: string | null; pid: number | null; restarts: number; lastError: string | null; binaryPath: string | null; binaryVersion: string | null }
export interface ICloudflaredManager {
  status(): TunnelStatus;
  resolveBinary(): string | null;
  install(onProgress?: (pct: number) => void): Promise<string>;   // returns path; pinned sha256 enforced
  start(opts: { mode: Exclude<TunnelMode, 'off'>; targetPort: number; namedToken?: string; namedPublicUrl?: string }): Promise<TunnelStatus>; // resolves at 'online' or throws
  stop(): Promise<void>;
  reapOrphans(): Promise<number>;
  on(event: 'status', fn: (s: TunnelStatus) => void): () => void;
}

export type ClientState = 'disconnected' | 'connecting' | 'online' | 'offline_retrying' | 'revoked';
export interface ClientCredential {
  hubId: string; hubUrl: string; hubName: string; memberId: string; memberToken: string; displayName: string; colorHex: string;
  /** A3: pinned at trusted initial pairing; never replaced by rebind. */
  hostPublicKeyPem: string;
  /** A3: highest verified epoch; proofs with a lower epoch are rejected (epoch_rollback). */
  sessionEpoch: number;
}
/** Why an upload in state 'deferred_game_active' waits: a game on this PC, or one on the PC of the host. */
export type UploadWaitReason = 'own_game' | 'host_game';
export interface UploadJobStatus {
  jobId: string; localClipId: string | null; title: string;
  state: 'queued' | 'deferred_game_active' | 'preparing' | 'uploading' | 'finalizing' | 'done' | 'failed';
  sentBytes: number; totalBytes: number; assetId: string | null; error: string | null;
  /** Set only while the state is 'deferred_game_active'. */
  waitReason: UploadWaitReason | null;
}
export interface ISquadClient {
  state(): ClientState; credential(): ClientCredential | null;
  connect(input: { hubUrl: string; inviteCode: string; displayName: string }): Promise<ClientCredential>;
  /**
   * A3: POST /hub/rebind/challenge with a fresh nonce; verify signature against the pinned key, hubId,
   * canonicalOrigin === candidate origin, expiry, epoch >= stored; refuse redirects. Only then GET /hub/me
   * and require member.id === stored memberId before committing. Failure leaves the old credential intact.
   */
  rebind(hubUrl: string): Promise<ClientCredential>;
  disconnect(opts?: { forget?: boolean }): Promise<void>;
  feed(before?: string | null): Promise<FeedResponse>;
  enqueueShare(input: { localClipId: string; filePath: string; title: string; includeDiscordAudio: boolean; durationSec?: number | null }): UploadJobStatus;
  jobs(): UploadJobStatus[];
  createShareLink(assetId: string, expiresIn: ShareExpiry): Promise<{ url: string; share: ShareLink }>;
  signAsset(assetId: string): Promise<{ streamUrl: string; thumbUrl: string | null; expiresAtMs: number }>; // absolute
  react(assetId: string, emoji: ReactionEmoji, on: boolean): Promise<FeedItem>;
  on(event: 'state' | 'event' | 'job', fn: (payload: unknown) => void): () => void;
  dispose(): Promise<void>;
}
export interface IdleGate { isGameActive(): boolean; onIdleChange(fn: (idleSafe: boolean) => void): () => void }

// =====================================================================================
// :4410 local API DTOs (studio mirrors these in studio/src/squad/squadTypes.ts)
// No DTO ever carries memberToken, named tunnel token, signingKey, or host private key.
// =====================================================================================
export interface SquadStatusDto {
  host: {
    enabled: boolean; hubState: HubState; port: number | null; tunnel: TunnelStatus; memberCount: number;
    vaultUsedBytes: number; vaultMaxBytes: number; hubName: string | null;
    /** Friends connected right now; null when the hub did not answer. */
    friendsOnline: number | null;
    /** The hub came back after a restart of ZeroFrame with another address: friends need the new link. */
    addressChanged: boolean;
  };
  client: {
    state: ClientState; hubUrl: string | null; hubName: string | null; memberId: string | null; displayName: string | null; jobs: UploadJobStatus[];
    /** The host of the joined squad has a game open: uploads wait and videos are limited. Always false on the host's own PC. */
    hostPlaying: boolean;
  };
}
/* :4410 routes (routes/squad.ts, loopback-only via existing ZF-01; cf-* headers rejected by ZF-SQ-01):
 GET  /api/squad/status -> SquadStatusDto
 POST /api/squad/host/enable {tunnelMode:'quick'|'named', namedToken?, namedPublicUrl?, hubName?, displayName} -> SquadStatusDto
 POST /api/squad/host/disable -> SquadStatusDto
 POST /api/squad/host/cloudflared/install -> TunnelStatus
 POST /api/squad/host/invite {maxUses?:1..20, expiresInHours?:1..168} -> { code, hubUrl, inviteText, squadLink }
 GET  /api/squad/host/members -> HubMember[]
 POST /api/squad/host/members/:id/revoke -> HubMember
 POST /api/squad/client/connect {hubUrl, inviteCode, displayName} -> SquadStatusDto
 POST /api/squad/client/rebind {hubUrl} -> SquadStatusDto
 POST /api/squad/client/reconnect -> SquadStatusDto (saved access, no new code)
 POST /api/squad/client/disconnect {forget?} -> SquadStatusDto
 GET  /api/squad/client/feed?before= -> FeedResponse
 POST /api/squad/client/share-clip {clipId, title?, includeDiscordAudio?} -> UploadJobStatus
 POST /api/squad/client/shares {assetId, expiresIn} -> {url}
 GET  /api/squad/client/shares -> {shares: {url, share}[]} (active links made on this PC)
 POST /api/squad/client/assets/:id/sign -> {streamUrl, thumbUrl, expiresAtMs}
 POST /api/squad/client/assets/:id/reactions {emoji,on} -> FeedItem
 Core SSE (existing ctx.sse) events: 'squad.status', 'squad.feed', 'squad.job' */
