// ZeroFrame Studio — Squad Hub client for the local :4410 `/api/squad/*` routes.
// Kept separate from api.ts on purpose (no merge conflicts). Types mirror the frozen
// controller contracts in controller/src/squad/contracts.ts (protocol v1). The studio is a
// separate package, so the shapes it needs are copied here, not imported.
// No DTO here ever carries member tokens, tunnel tokens, signing keys or host private keys.

import { fetchFromEngine } from './api';

// ---------------------------------------------------------------------------------------
// Mirrored contract types
// ---------------------------------------------------------------------------------------
export type TunnelMode = 'off' | 'quick' | 'named';
export type MemberRole = 'host' | 'member';
export type MemberStatus = 'active' | 'revoked';
export type AssetKind = 'pov_clip' | 'shared_clip' | 'multipov_export' | 'review_source';
export type ShareExpiry = '24h' | '7d' | 'never';
export type ReactionEmoji = 'fire' | 'skull' | 'laugh' | 'trophy';
export type HubState = 'off' | 'starting' | 'ready' | 'backoff' | 'failed' | 'stopping';
export type TunnelState = 'stopped' | 'installing' | 'starting' | 'probing' | 'online' | 'restarting' | 'error';
export type ClientState = 'disconnected' | 'connecting' | 'online' | 'offline_retrying' | 'revoked';

export const DEFAULT_VAULT_MAX_BYTES = 10 * 1024 * 1024 * 1024;

export interface HubMember {
  id: string;
  displayName: string;
  colorHex: string;
  role: MemberRole;
  status: MemberStatus;
  authVersion: number;
  lastSeenAt: string | null;
  createdAt: string;
}
export type PublicMember = Pick<HubMember, 'id' | 'displayName' | 'colorHex' | 'role'>;

export interface SquadAsset {
  id: string;
  kind: AssetKind;
  uploaderId: string;
  title: string;
  momentId: string | null;
  squadMatchId: string | null;
  fileRelPath: string;
  thumbRelPath: string | null;
  sizeBytes: number;
  durationSec: number | null;
  inputSha256: string;
  sha256: string;
  syncOffsetMs: number;
  includesDiscordAudio: boolean;
  pinned: boolean;
  createdAt: string;
}

export interface ShareLink {
  id: string;
  assetId: string;
  title: string;
  createdBy: string;
  expiresAt: string | null;
  revoked: boolean;
  viewsCount: number;
  createdAt: string;
}

export interface FeedItem {
  id: string;
  type: 'shared_clip' | 'member_joined' | 'multipov_moment';
  createdAt: string;
  actor: PublicMember;
  asset: SquadAsset | null;
  reactions: Record<ReactionEmoji, number>;
  myReactions: ReactionEmoji[];
}
export interface FeedResponse {
  items: FeedItem[];
  nextBefore: string | null;
}

export interface TunnelStatus {
  state: TunnelState;
  mode: TunnelMode;
  publicUrl: string | null;
  pid: number | null;
  restarts: number;
  lastError: string | null;
  binaryPath: string | null;
  binaryVersion: string | null;
}

export interface UploadJobStatus {
  jobId: string;
  localClipId: string | null;
  title: string;
  state: 'queued' | 'deferred_game_active' | 'preparing' | 'uploading' | 'finalizing' | 'done' | 'failed';
  sentBytes: number;
  totalBytes: number;
  assetId: string | null;
  error: string | null;
  /** Waits for the own game, or for the game of the friend who hosts. */
  waitReason?: 'own_game' | 'host_game' | null;
}

export interface SquadStatusDto {
  host: {
    enabled: boolean;
    hubState: HubState;
    port: number | null;
    tunnel: TunnelStatus;
    memberCount: number;
    vaultUsedBytes: number;
    vaultMaxBytes: number;
    hubName: string | null;
    /** Friends connected now, without the host. */
    friendsOnline?: number | null;
    /** The hub came back after a restart with another address. */
    addressChanged?: boolean;
  };
  client: {
    state: ClientState;
    hubUrl: string | null;
    hubName: string | null;
    memberId: string | null;
    displayName: string | null;
    jobs: UploadJobStatus[];
    /** The friend who hosts is in a game: videos and uploads wait. */
    hostPlaying?: boolean;
  };
}

// ---------------------------------------------------------------------------------------
// Request bodies / responses (local :4410 API)
// ---------------------------------------------------------------------------------------
export interface StartHostInput {
  tunnelMode: 'quick' | 'named';
  displayName: string;
  hubName?: string;
  /** Named Tunnel (Pro) only. Sent once to the local controller; never echoed back. */
  namedToken?: string;
  namedPublicUrl?: string;
}

export interface CreateInviteInput {
  maxUses?: number; // 1..20
  expiresInHours?: number; // 1..168
}
export interface InviteResult {
  /** `ZF-XXXX-XXXX` */
  code: string;
  hubUrl: string;
  inviteText: string;
  squadLink: string;
}

export interface JoinHubInput {
  hubUrl: string;
  inviteCode: string;
  displayName: string;
}

export interface ShareClipInput {
  clipId: string;
  title?: string;
  includeDiscordAudio?: boolean;
  startSec?: number;
  endSec?: number;
}

export interface CreateShareLinkResult {
  /** Absolute browser URL: `<hub>/s/clip/<token>` */
  url: string;
  /** Present when the controller returns the share record (needed to revoke). */
  share?: ShareLink;
}

// ---------------------------------------------------------------------------------------
// Phase 2: squad stacks, multi-POV moments, multi-POV exports
// ---------------------------------------------------------------------------------------
export type PresenceState = 'idle' | 'in_game' | 'in_match' | 'offline';
export interface MemberPresence {
  memberId: string;
  state: PresenceState;
  game: string | null;
  mapName: string | null;
  matchStartedAtUtc: string | null;
  inPartyWith: string[];
  updatedAt: string;
}
export interface SquadStack {
  id: string;
  game: string;
  mapName: string | null;
  startedAt: string;
  endedAt: string | null;
  verified: boolean;
  participants: string[];
  confirmedBy: string[];
  updatedAt: string;
  label: string;
  autoPovEnabled: boolean;
  confirmedMemberIds: string[];
  /** Missing when the friend who hosts still runs 9.0. */
  moments?: Array<SquadMoment & { contributorIds?: string[] }>;
}
export type SquadPerson = PublicMember & { online: boolean };
/** A friend's question for the own view of a moment, or the state of sending it. */
export interface MomentRequest {
  momentId: string;
  squadMatchId: string;
  requestedBy: string;
  requestedByName: string | null;
  label: string;
  momentUtcMs: number;
  state:
    | 'pending_approval' | 'deferred_game_active' | 'queued' | 'extracting' | 'uploading' | 'attaching'
    | 'done' | 'no_local_clip' | 'rejected' | 'failed';
  error: string | null;
}
export interface StacksResponse {
  presence: MemberPresence[];
  stacks: SquadStack[];
  suggestedLabel: string;
  /** Missing when the friend who hosts still runs 9.0. */
  members?: SquadPerson[];
  requests: MomentRequest[];
  autoSend: boolean;
}
export interface MomentSuggestion {
  kind: string;
  label: string;
  momentUtc: string;
}
export type SquadMomentStatus = 'requested' | 'collecting' | 'complete';
export interface SquadMoment {
  id: string;
  squadMatchId: string;
  requestedBy: string;
  momentUtc: string;
  preSec: number;
  postSec: number;
  label: string;
  status: SquadMomentStatus;
  assetIds: string[];
  createdAt: string;
}
export interface MomentDetail {
  moment: SquadMoment;
  stack: SquadStack;
  assets: SquadAsset[];
}
export interface CreateMomentInput {
  squadMatchId: string;
  momentUtc?: string | number;
  preSec?: number;
  postSec?: number;
  label?: string;
}
export interface ExportQuadGridInput {
  povs: Array<{ assetId: string; label: string; syncOffsetMs: number; muted?: boolean }>;
  preset: '1080p' | 'discord_10mb';
  title?: string;
}
export interface ExportDirectorCutInput {
  cuts: Array<{ assetId: string; startSec: number; endSec: number; label: string }>;
  format: '16x9' | '9x16' | 'discord_10mb';
  title?: string;
}
export interface MultiPovExportResult {
  outputPath: string;
  bytes?: number;
}
// ---------------------------------------------------------------------------------------
// Request helper (matches api.ts style; also unwraps squad `{error:{code,message}}` bodies)
// ---------------------------------------------------------------------------------------
export class SquadApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string | null,
  ) {
    super(message);
    this.name = 'SquadApiError';
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetchFromEngine(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }

  if (!res.ok) {
    const body = parsed as { error?: unknown; detail?: string; message?: string } | null;
    let message = `HTTP ${res.status}`;
    let code: string | null = null;
    if (body?.error && typeof body.error === 'object') {
      const e = body.error as { code?: string; message?: string };
      code = e.code ?? null;
      message = e.message || code || message;
    } else if (typeof body?.error === 'string') {
      message = body.error;
    } else if (body?.detail) {
      message = body.detail;
    } else if (body?.message) {
      message = body.message;
    }
    throw new SquadApiError(message, res.status, code);
  }

  return parsed as T;
}

function post<T>(url: string, body?: unknown): Promise<T> {
  return request<T>(url, { method: 'POST', body: JSON.stringify(body ?? {}) });
}

// ---------------------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------------------
export const squadApi = {
  getStatus: () => request<SquadStatusDto>('/api/squad/status'),

  // Host
  startHost: (input: StartHostInput) => post<SquadStatusDto>('/api/squad/host/enable', input),
  stopHost: () => post<SquadStatusDto>('/api/squad/host/disable'),
  addressCopied: (publicUrl: string) => post<SquadStatusDto>('/api/squad/host/address-copied', { publicUrl }),
  installCloudflared: () => post<TunnelStatus>('/api/squad/host/cloudflared/install'),
  createInvite: (input?: CreateInviteInput) => post<InviteResult>('/api/squad/host/invite', input),
  listMembers: () => request<HubMember[]>('/api/squad/host/members'),
  revokeMember: (memberId: string) =>
    post<HubMember>(`/api/squad/host/members/${encodeURIComponent(memberId)}/revoke`),

  // Friend / client
  joinHub: (input: JoinHubInput) => post<SquadStatusDto>('/api/squad/client/connect', input),
  rebindHub: (hubUrl: string) => post<SquadStatusDto>('/api/squad/client/rebind', { hubUrl }),
  disconnectHub: (opts?: { forget?: boolean }) =>
    post<SquadStatusDto>('/api/squad/client/disconnect', opts ?? {}),

  // Locker room
  getFeed: (before?: string | null) =>
    request<FeedResponse>(
      `/api/squad/client/feed${before ? `?before=${encodeURIComponent(before)}` : ''}`,
    ),
  shareClip: (input: ShareClipInput) => post<UploadJobStatus>('/api/squad/client/share-clip', input),
  createShareLink: (assetId: string, expiresIn: ShareExpiry) =>
    post<CreateShareLinkResult>('/api/squad/client/shares', { assetId, expiresIn }),
  /** Revokes a browser share link (creator or host). */
  revokeShareLink: (shareId: string) =>
    request<{ ok: boolean }>(`/api/squad/client/shares/${encodeURIComponent(shareId)}`, {
      method: 'DELETE',
    }),
  /** Removes a posted clip from the hub for everyone (uploader or host). */
  deletePost: (assetId: string) =>
    request<{ ok: boolean }>(`/api/squad/client/assets/${encodeURIComponent(assetId)}`, { method: 'DELETE' }),
  react: (assetId: string, emoji: ReactionEmoji, on: boolean) =>
    post<FeedItem>(`/api/squad/client/assets/${encodeURIComponent(assetId)}/reactions`, { emoji, on }),
  removeJob: (jobId: string) =>
    request<unknown>(`/api/squad/client/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }),
  retryJob: (jobId: string) => post<unknown>(`/api/squad/client/jobs/${encodeURIComponent(jobId)}/retry`),
  signAsset: (assetId: string) =>
    post<{ streamUrl: string; thumbUrl: string | null; expiresAtMs: number }>(
      `/api/squad/client/assets/${encodeURIComponent(assetId)}/sign`,
    ),

  // Phase 2: stacks + multi-POV
  getStacks: () => request<StacksResponse>('/api/squad/client/stacks'),
  confirmStack: (stackId: string) =>
    post<SquadStack>(`/api/squad/client/stacks/${encodeURIComponent(stackId)}/confirm`),
  suggestMoments: (stackId: string) =>
    request<{ moments: MomentSuggestion[] }>(`/api/squad/client/stacks/${encodeURIComponent(stackId)}/suggestions`),
  answerMoment: (momentId: string, answer: 'send' | 'reject') =>
    post<{ requests: MomentRequest[] }>(`/api/squad/client/moments/${encodeURIComponent(momentId)}/answer`, { answer }),
  setAutoSend: (on: boolean) =>
    request<{ autoSend: boolean }>('/api/squad/client/auto-send', { method: 'PUT', body: JSON.stringify({ on }) }),
  createMoment: (input: CreateMomentInput) => post<SquadMoment>('/api/squad/client/moments', input),
  getMoment: (momentId: string) =>
    request<MomentDetail>(`/api/squad/client/moments/${encodeURIComponent(momentId)}`),
  exportQuadGrid: (input: ExportQuadGridInput) =>
    post<MultiPovExportResult>('/api/squad/client/multipov/quad', input),
  exportDirectorCut: (input: ExportDirectorCutInput) =>
    post<MultiPovExportResult>('/api/squad/client/multipov/director', input),

  // Phase 3: frame-synced VOD review rooms
  listSquadReviews: () => listSquadReviews(),
  createSquadReview: (input: CreateSquadReviewInput) => createSquadReview(input),
  openSquadReview: (roomId: string) => openSquadReview(roomId),
  revokeSquadReview: (roomId: string) => revokeSquadReview(roomId),
};

// ---------------------------------------------------------------------------------------
// Phase 3: review rooms. `authToken` is a short-lived, room-scoped hub review ticket (never the member token).
// ---------------------------------------------------------------------------------------
export type SquadReviewControlMode = 'host_leads' | 'shared';

export interface SquadReviewRoom {
  id: string;
  assetId: string;
  title: string;
  hostMemberId: string;
  controlMode: SquadReviewControlMode;
  revokedAt: string | null;
  createdAt: string;
}

export interface SquadReviewSession {
  room: SquadReviewRoom;
  wsUrl: string;
  mediaUrl: string;
  authToken: string;
  authTokenExpiresAtMs: number;
  isHost: boolean;
  displayName: string;
}

export interface CreateSquadReviewResult extends SquadReviewSession {
  /** Browser guest capability; only revealed at creation. */
  roomToken: string;
  /** Public `/s/review/:roomToken` link (tunnel origin while hosting). */
  shareUrl: string;
}

export interface CreateSquadReviewInput {
  assetId: string;
  title?: string;
  controlMode?: SquadReviewControlMode;
}

export function listSquadReviews(): Promise<{ rooms: SquadReviewRoom[] }> {
  return request<{ rooms: SquadReviewRoom[] }>('/api/squad/client/reviews');
}

export function createSquadReview(input: CreateSquadReviewInput): Promise<CreateSquadReviewResult> {
  return post<CreateSquadReviewResult>('/api/squad/client/reviews', input);
}

export function openSquadReview(roomId: string): Promise<SquadReviewSession & { strokes: unknown[]; tags: unknown[] }> {
  return request<SquadReviewSession & { strokes: unknown[]; tags: unknown[] }>(
    `/api/squad/client/reviews/${encodeURIComponent(roomId)}`,
  );
}

export function revokeSquadReview(roomId: string): Promise<{ ok: boolean; room: SquadReviewRoom | null; closedSockets: number }> {
  return post<{ ok: boolean; room: SquadReviewRoom | null; closedSockets: number }>(
    `/api/squad/client/reviews/${encodeURIComponent(roomId)}/revoke`,
  );
}
// ---------------------------------------------------------------------------------------
// Live updates: core SSE emits 'squad.status' | 'squad.feed' | 'squad.job'.
// ---------------------------------------------------------------------------------------
export type SquadSseEvent = 'squad.status' | 'squad.feed' | 'squad.job';
const SQUAD_SSE_EVENTS: readonly SquadSseEvent[] = ['squad.status', 'squad.feed', 'squad.job'];

export function subscribeSquadEvents(onEvent: (name: SquadSseEvent, payload: unknown) => void): () => void {
  if (typeof EventSource === 'undefined') return () => {};
  const es = new EventSource('/api/events');
  for (const name of SQUAD_SSE_EVENTS) {
    es.addEventListener(name, (ev: MessageEvent) => {
      let data: unknown = null;
      try {
        data = ev.data ? JSON.parse(ev.data) : null;
      } catch {
        data = ev.data;
      }
      onEvent(name, data);
    });
  }
  return () => es.close();
}

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------
/**
 * Normalizes whatever a friend pastes (bare host, full URL, rebind link, `?hub=` link)
 * to the hub origin, e.g. `https://abc.trycloudflare.com`. Returns null if unparseable.
 */
export function parseHubUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(withScheme);
    const nested = url.searchParams.get('hub');
    if (nested) return parseHubUrl(nested);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Rebind link a host sends after a restart: the hub origin with a `zf=rebind` marker. */
export function buildRebindLink(publicUrl: string): string {
  const origin = parseHubUrl(publicUrl) ?? publicUrl;
  return `${origin}/?zf=rebind`;
}


/**
 * Reads whatever a friend pastes: the whole invite message, only its link, or an address with a code.
 * A link without a code is the new address of a squad this PC already belongs to.
 */
export function parseInvite(input: string): { hubUrl: string; code: string | null } | null {
  const code = /\bZF-[A-Z0-9]{4}-[A-Z0-9]{4}\b/i.exec(input)?.[0].toUpperCase() ?? null;
  const link = /https?:\/\/\S+/i.exec(input)?.[0] ?? /\b[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?\b/i.exec(input)?.[0];
  const hubUrl = link ? parseHubUrl(link) : null;
  return hubUrl ? { hubUrl, code } : null;
}
