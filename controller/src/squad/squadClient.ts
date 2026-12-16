// ZeroFrame Squad — friend-side client (W4). Implements ISquadClient.
// - Persists ClientCredential (incl. pinned host Ed25519 key + highest verified sessionEpoch) in <dataDir>/squad-client.json.
// - rebind(): challenge/verify FIRST (no credentials on the wire), only then sends the bearer token to the new origin.
// - Realtime: /hub/ws with first-message auth, 20 s heartbeat, exponential backoff reconnect, resync => GET /hub/snapshot.
// - Uploads go through chunkUploader under the IdleGate (never while a game is active).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import {
  KEEPALIVE_INTERVAL_MS,
  REBIND_NONCE_BYTES,
  SquadError,
  WS_CLOSE_REVOKED,
  WS_MISSED_PONG_LIMIT,
  type ClientCredential,
  type ClientState,
  type CreateShareResponse,
  type FeedItem,
  type FeedResponse,
  type HubSnapshot,
  type IdleGate,
  type ISquadClient,
  type JoinResponse,
  type MeResponse,
  type ReactionEmoji,
  type RebindChallengeRequest,
  type RebindProof,
  type ShareExpiry,
  type ShareLink,
  type SignedAssetUrls,
  type SquadAsset,
  type SquadErrorBody,
  type SquadErrorCode,
  type UploadJobStatus,
  type WsServerMsg,
} from './contracts.js';
import { canonicalizeOrigin, newId, verifyRebindProof } from './tokens.js';
import { uploadFileChunked, type ChunkUploadOptions, type ChunkUploadProgress } from './chunkUploader.js';
import type { ReviewControlMode, ReviewRoom } from './reviewRoomProtocol.js';

export const CLIENT_CREDENTIAL_FILE = 'squad-client.json';

/**
 * Everything Studio needs to open a review room. `authToken` is a room-scoped, short-lived hub review ticket
 * (`rvt1.*`), never the member bearer token.
 */
export interface ReviewRoomSession {
  room: ReviewRoom;
  wsUrl: string;
  mediaUrl: string;
  authToken: string;
  authTokenExpiresAtMs: number;
  isHost: boolean;
  displayName: string;
}

export interface SquadClientOptions {
  /** Directory for the persisted credential file. */
  dataDir: string;
  idleGate: IdleGate;
  fetchImpl?: typeof fetch;
  /** Maintain the /hub/ws connection automatically (default true). */
  realtime?: boolean;
  heartbeatMs?: number;
  reconnect?: { minMs: number; maxMs: number };
  /** Tuning passed to the chunk uploader (tests shrink poll intervals). */
  upload?: Partial<Pick<ChunkUploadOptions, 'chunkSize' | 'pollIntervalMs' | 'maxFinalizeMs' | 'maxRetries' | 'retryBaseMs'>>;
  /** Persist the credential to <dataDir>/squad-client.json (default true). The host's in-process client sets false. */
  persistCredential?: boolean;
}

/** Events emitted on 'event': hub event frames as received, plus a synthetic snapshot after resync. */
export type SquadClientEvent =
  | Extract<WsServerMsg, { t: 'event' }>
  | { t: 'snapshot'; snapshot: HubSnapshot };

type Listener = (payload: unknown) => void;

interface JobRuntime { status: UploadJobStatus; abort: AbortController }

export class SquadClient implements ISquadClient {
  private readonly opts: SquadClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly file: string;
  private cred: ClientCredential | null = null;
  private st: ClientState = 'disconnected';
  private readonly listeners = new Map<string, Set<Listener>>();

  // realtime
  private ws: WebSocket | null = null;
  private wsWanted = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private pingCounter = 0;
  private missedPongs = 0;
  private lastEpoch: number | undefined;
  private lastSeq: number | undefined;
  private resyncing: Promise<void> | null = null;
  private pendingFrames: Extract<WsServerMsg, { t: 'event' }>[] = [];

  // uploads
  private readonly jobList: JobRuntime[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(opts: SquadClientOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.file = path.join(opts.dataDir, CLIENT_CREDENTIAL_FILE);
    this.cred = opts.persistCredential === false ? null : this.loadCredential();
  }

  // ===================================================================================
  // State / events
  // ===================================================================================
  state(): ClientState { return this.st; }
  credential(): ClientCredential | null { return this.cred ? { ...this.cred } : null; }

  on(event: 'state' | 'event' | 'job', fn: Listener): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => { set!.delete(fn); };
  }

  private emit(event: 'state' | 'event' | 'job', payload: unknown): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      try { fn(payload); } catch { /* listener errors are isolated */ }
    }
  }

  private setState(s: ClientState): void {
    if (this.st === s) return;
    this.st = s;
    this.emit('state', s);
  }

  /** Start realtime for a previously persisted credential (no-op without one). */
  start(): void {
    if (this.cred && this.opts.realtime !== false) this.startRealtime();
  }

  // ===================================================================================
  // Credential persistence
  // ===================================================================================
  private loadCredential(): ClientCredential | null {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<ClientCredential>;
      if (
        typeof raw.hubId === 'string' && typeof raw.hubUrl === 'string' && typeof raw.memberId === 'string' &&
        typeof raw.memberToken === 'string' && typeof raw.hostPublicKeyPem === 'string' && Number.isFinite(raw.sessionEpoch)
      ) {
        return {
          hubId: raw.hubId, hubUrl: raw.hubUrl, hubName: String(raw.hubName ?? ''), memberId: raw.memberId,
          memberToken: raw.memberToken, displayName: String(raw.displayName ?? ''), colorHex: String(raw.colorHex ?? ''),
          hostPublicKeyPem: raw.hostPublicKeyPem, sessionEpoch: Number(raw.sessionEpoch),
        };
      }
    } catch { /* missing / corrupt => no credential */ }
    return null;
  }

  private saveCredential(c: ClientCredential): void {
    if (this.opts.persistCredential === false) {
      this.cred = { ...c };
      return;
    }
    fs.mkdirSync(this.opts.dataDir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.cred = { ...c };
  }

  // ===================================================================================
  // HTTP
  // ===================================================================================
  private async http<T>(origin: string, method: string, urlPath: string, init: { body?: unknown; token?: string | null } = {}): Promise<{ status: number; json: T }> {
    const headers: Record<string, string> = {};
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (init.token) headers.authorization = `Bearer ${init.token}`;
    const res = await this.fetchImpl(origin + urlPath, {
      method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: 'manual', // never follow a redirect with (or towards) credentials
    });
    const text = await res.text();
    let json: unknown = null;
    if (text) { try { json = JSON.parse(text); } catch { json = null; } }
    if (res.status >= 300 && res.status < 400) throw new SquadError('forbidden', `hub redirected ${method} ${urlPath}; refusing`, res.status);
    if (res.status >= 400) {
      const e = (json as SquadErrorBody | null)?.error;
      if (res.status === 401 && init.token && this.cred && init.token === this.cred.memberToken && origin === this.cred.hubUrl) {
        // Token no longer accepted by our own hub => revoked.
        this.stopRealtime();
        this.setState('revoked');
      }
      throw new SquadError((e?.code ?? 'internal') as SquadErrorCode, e?.message ?? `hub responded ${res.status}`, res.status);
    }
    return { status: res.status, json: json as T };
  }

  private authed<T>(method: string, urlPath: string, body?: unknown): Promise<{ status: number; json: T }> {
    const c = this.requireCred();
    return this.http<T>(c.hubUrl, method, urlPath, { body, token: c.memberToken });
  }

  private requireCred(): ClientCredential {
    if (!this.cred) throw new SquadError('unauthorized', 'not joined to a squad hub', 401);
    return this.cred;
  }

  // ===================================================================================
  // Join / rebind / disconnect
  // ===================================================================================
  /** Redeem an invite on `origin`; pins the host public key + sessionEpoch from this trusted pairing. */
  async join(origin: string, inviteCode: string, displayName: string): Promise<ClientCredential> {
    const hubUrl = canonicalizeOrigin(origin);
    const prevState = this.st;
    this.setState('connecting');
    let res: { json: JoinResponse };
    try {
      res = await this.http<JoinResponse>(hubUrl, 'POST', '/hub/join', { body: { inviteCode, displayName } });
    } catch (err) {
      this.setState(prevState === 'connecting' ? 'disconnected' : prevState);
      throw err;
    }
    const j = res.json;
    if (!j || typeof j.memberId !== 'string' || typeof j.memberToken !== 'string' || typeof j.hubId !== 'string' ||
        typeof j.hostPublicKeyPem !== 'string' || !Number.isFinite(j.sessionEpoch)) {
      this.setState('disconnected');
      throw new SquadError('invalid_request', 'malformed join response');
    }
    try {
      const k = crypto.createPublicKey(j.hostPublicKeyPem);
      if (k.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519');
    } catch {
      this.setState('disconnected');
      throw new SquadError('identity_mismatch', 'hub presented an invalid host public key');
    }
    this.stopRealtime();
    this.lastEpoch = undefined;
    this.lastSeq = undefined;
    const cred: ClientCredential = {
      hubId: j.hubId, hubUrl, hubName: String(j.hubName ?? ''), memberId: j.memberId, memberToken: j.memberToken,
      displayName, colorHex: String(j.colorHex ?? ''), hostPublicKeyPem: j.hostPublicKeyPem, sessionEpoch: Math.trunc(j.sessionEpoch),
    };
    this.saveCredential(cred);
    if (this.opts.realtime !== false) this.startRealtime(); else this.setState('online');
    return this.credential()!;
  }

  /**
   * Host-only: adopt a credential obtained over the authenticated core<->hub IPC channel (`host_token`), dialing the
   * hub on loopback. The token is verified with GET /hub/me before it is committed; it never crosses a tunnel.
   */
  async adoptCredential(input: Omit<ClientCredential, 'colorHex' | 'hubName'> & { hubName?: string; colorHex?: string }): Promise<ClientCredential> {
    const hubUrl = canonicalizeOrigin(input.hubUrl);
    const { json: me } = await this.http<MeResponse>(hubUrl, 'GET', '/hub/me', { token: input.memberToken });
    if (!me?.member || me.member.id !== input.memberId || me.hub?.hubId !== input.hubId) {
      throw new SquadError('identity_mismatch', 'hub does not recognise the adopted credential', 403);
    }
    this.stopRealtime();
    this.lastEpoch = undefined;
    this.lastSeq = undefined;
    this.saveCredential({
      hubId: input.hubId, hubUrl, hubName: input.hubName ?? me.hub.hubName ?? '', memberId: input.memberId,
      memberToken: input.memberToken, displayName: input.displayName || me.member.displayName,
      colorHex: input.colorHex ?? me.member.colorHex ?? '', hostPublicKeyPem: input.hostPublicKeyPem,
      sessionEpoch: Math.max(0, Math.trunc(Number(me.sessionEpoch ?? input.sessionEpoch) || 0)),
    });
    if (this.opts.realtime !== false) this.startRealtime(); else this.setState('online');
    return this.credential()!;
  }

  connect(input: { hubUrl: string; inviteCode: string; displayName: string }): Promise<ClientCredential> {
    return this.join(input.hubUrl, input.inviteCode, input.displayName);
  }

  /**
   * A3: move to a new origin. The memberToken is sent to `newOrigin` ONLY after a host-signed proof over our fresh
   * nonce verifies against the pinned key, our hubId, the dialed origin, expiry and a non-decreasing epoch.
   * Any failure leaves the stored credential untouched.
   */
  async rebind(newOrigin: string): Promise<ClientCredential> {
    const cred = this.requireCred();
    const origin = canonicalizeOrigin(newOrigin);
    const nonce = crypto.randomBytes(REBIND_NONCE_BYTES).toString('base64url');
    const challenge: RebindChallengeRequest = { v: 1, hubId: cred.hubId, nonce, origin };

    // 1) Unauthenticated challenge (token: null => no Authorization header).
    const { json: proof } = await this.http<RebindProof>(origin, 'POST', '/hub/rebind/challenge', { body: challenge, token: null });
    const verdict = verifyRebindProof(proof, {
      pinnedPublicKeyPem: cred.hostPublicKeyPem, hubId: cred.hubId, origin, nonce, minEpoch: cred.sessionEpoch,
    });
    if (!verdict.ok) {
      const code: SquadErrorCode = verdict.reason === 'epoch_rollback' ? 'epoch_rollback' : 'identity_mismatch';
      throw new SquadError(code, `rebind proof rejected: ${verdict.reason}`, 403);
    }

    // 2) Proof verified: now (and only now) present the bearer token to the new origin.
    const { json: me } = await this.http<MeResponse>(origin, 'GET', '/hub/me', { token: cred.memberToken });
    if (!me?.member || me.member.id !== cred.memberId || me.hub?.hubId !== cred.hubId) {
      throw new SquadError('identity_mismatch', 'new origin does not recognise this member', 403);
    }
    if (me.member.status === 'revoked') throw new SquadError('forbidden', 'membership revoked', 403);

    // 3) Commit.
    const wasRealtime = this.wsWanted;
    this.stopRealtime();
    if (proof.sessionEpoch !== this.lastEpoch) { this.lastEpoch = undefined; this.lastSeq = undefined; }
    this.saveCredential({ ...cred, hubUrl: origin, sessionEpoch: Math.max(cred.sessionEpoch, Math.trunc(proof.sessionEpoch)) });
    if (wasRealtime || this.opts.realtime !== false) this.startRealtime();
    return this.credential()!;
  }

  async disconnect(opts: { forget?: boolean } = {}): Promise<void> {
    this.stopRealtime();
    if (opts.forget) {
      for (const j of this.jobList) j.abort.abort(new Error('credential forgotten'));
      try { fs.rmSync(this.file, { force: true }); } catch { /* ignore */ }
      this.cred = null;
      this.lastEpoch = undefined;
      this.lastSeq = undefined;
    }
    this.setState('disconnected');
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.stopRealtime();
    for (const j of this.jobList) j.abort.abort(new Error('client disposed'));
    await this.queue.catch(() => undefined);
    this.listeners.clear();
  }

  // ===================================================================================
  // Hub API
  // ===================================================================================
  async feed(before?: string | null): Promise<FeedResponse> {
    const q = before ? `?before=${encodeURIComponent(before)}` : '';
    return (await this.authed<FeedResponse>('GET', `/hub/feed${q}`)).json;
  }

  async snapshot(): Promise<HubSnapshot> {
    return (await this.authed<HubSnapshot>('GET', '/hub/snapshot')).json;
  }

  async createShareLink(assetId: string, expiresIn: ShareExpiry): Promise<{ url: string; share: ShareLink }> {
    const { json } = await this.authed<CreateShareResponse>('POST', '/hub/shares', { assetId, expiresIn });
    return { url: this.requireCred().hubUrl + json.path, share: json.share };
  }

  /** Revoke a browser share link (creator or host). */
  async revokeShareLink(shareId: string): Promise<{ ok: boolean }> {
    const { json } = await this.authed<{ ok: boolean }>('DELETE', `/hub/shares/${encodeURIComponent(shareId)}`);
    return { ok: !!json?.ok };
  }

  async signAsset(assetId: string): Promise<{ streamUrl: string; thumbUrl: string | null; expiresAtMs: number }> {
    const { json } = await this.authed<SignedAssetUrls>('POST', `/hub/assets/${encodeURIComponent(assetId)}/sign`);
    const base = this.requireCred().hubUrl;
    return { streamUrl: base + json.streamUrl, thumbUrl: json.thumbUrl ? base + json.thumbUrl : null, expiresAtMs: json.expiresAtMs };
  }

  async react(assetId: string, emoji: ReactionEmoji, on: boolean): Promise<FeedItem> {
    return (await this.authed<FeedItem>('POST', `/hub/assets/${encodeURIComponent(assetId)}/reactions`, { emoji, on })).json;
  }

  // ---------------- Phase 2: stacks + multi-POV moments ----------------
  async stacks(limit?: number): Promise<unknown> {
    const q = limit ? `?limit=${encodeURIComponent(String(limit))}` : '';
    return (await this.authed<unknown>('GET', `/hub/stacks${q}`)).json;
  }

  async confirmStack(stackId: string): Promise<unknown> {
    return (await this.authed<unknown>('POST', `/hub/stacks/${encodeURIComponent(stackId)}/confirm`)).json;
  }

  async createMoment(body: { squadMatchId: string; momentUtc?: string | number; preSec?: number; postSec?: number; label?: string }): Promise<unknown> {
    return (await this.authed<unknown>('POST', '/hub/moments', body)).json;
  }

  async getMoment(momentId: string): Promise<unknown> {
    return (await this.authed<unknown>('GET', `/hub/moments/${encodeURIComponent(momentId)}`)).json;
  }

  // ---------------- Phase 3: frame-synced review rooms ----------------
  /** Active review rooms on the hub. */
  async listReviews(): Promise<{ rooms: ReviewRoom[] }> {
    const { json } = await this.authed<{ rooms?: ReviewRoom[] }>('GET', '/hub/reviews');
    return { rooms: Array.isArray(json?.rooms) ? json.rooms.filter((r) => r && !r.revokedAt) : [] };
  }

  /** Create a review room. URLs are absolute on this client's hub origin (the service maps shareUrl public). */
  async createReview(body: { assetId: string; title?: string; controlMode?: ReviewControlMode }): Promise<ReviewRoomSession & { roomToken: string; shareUrl: string }> {
    const { json } = await this.authed<{ room: ReviewRoom; roomToken: string; shareUrl: string; memberTicket: string; memberTicketExpiresAtMs: number }>(
      'POST', '/hub/reviews', body,
    );
    const base = this.requireCred().hubUrl;
    return { ...this.reviewSession(json.room, json.memberTicket, json.memberTicketExpiresAtMs), roomToken: json.roomToken, shareUrl: base + json.shareUrl };
  }

  /** Re-open an active room (fresh member ticket; the browser roomToken is only revealed at creation). */
  async openReview(roomId: string): Promise<ReviewRoomSession & { strokes: unknown[]; tags: unknown[] }> {
    const { json } = await this.authed<{ room: ReviewRoom; strokes: unknown[]; tags: unknown[]; memberTicket: string; memberTicketExpiresAtMs: number }>(
      'GET', `/hub/reviews/${encodeURIComponent(roomId)}`,
    );
    return { ...this.reviewSession(json.room, json.memberTicket, json.memberTicketExpiresAtMs), strokes: json.strokes ?? [], tags: json.tags ?? [] };
  }

  async revokeReview(roomId: string): Promise<{ ok: boolean; room: ReviewRoom | null; closedSockets: number }> {
    const { json } = await this.authed<{ ok: boolean; room: ReviewRoom | null; closedSockets: number }>('POST', `/hub/reviews/${encodeURIComponent(roomId)}/revoke`);
    return { ok: !!json?.ok, room: json?.room ?? null, closedSockets: Number(json?.closedSockets ?? 0) };
  }

  private reviewSession(room: ReviewRoom, ticket: string, expMs: number): ReviewRoomSession {
    const base = this.requireCred().hubUrl;
    return {
      room,
      wsUrl: base.replace(/^http/, 'ws') + '/hub/ws',
      mediaUrl: `${base}/hub/reviews/${encodeURIComponent(room.id)}/media?ticket=${encodeURIComponent(ticket)}`,
      authToken: ticket,
      authTokenExpiresAtMs: Number(expMs) || 0,
      isHost: room.hostMemberId === this.cred?.memberId,
      displayName: this.cred?.displayName ?? '',
    };
  }

  /** Download a hub asset (via a short-lived signed stream URL) to `destPath` (atomic rename). */
  async downloadAsset(assetId: string, destPath: string): Promise<string> {
    const { streamUrl } = await this.signAsset(assetId);
    const res = await this.fetchImpl(streamUrl, { redirect: 'manual' });
    if (res.status !== 200 || !res.body) throw new SquadError('not_found', `asset download failed (${res.status})`, res.status === 404 ? 404 : 502);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const tmp = `${destPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.part`;
    try {
      fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
      fs.renameSync(tmp, destPath);
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw e;
    }
    return destPath;
  }

  // ===================================================================================
  // Uploads (serial queue, IdleGate-respecting)
  // ===================================================================================
  jobs(): UploadJobStatus[] { return this.jobList.map((j) => ({ ...j.status })); }

  enqueueShare(input: { localClipId: string; filePath: string; title: string; includeDiscordAudio: boolean }): UploadJobStatus {
    const job = this.createJob(input.localClipId, input.title);
    this.runQueued(job, input.filePath, input.includeDiscordAudio).catch(() => undefined);
    return { ...job.status };
  }

  /** Upload a clip (queued behind other jobs) and resolve with the published asset. `game` is folded into an empty title. */
  uploadClip(filePath: string, title: string, game?: string | null, opts: { includeDiscordAudio?: boolean; localClipId?: string | null } = {}): Promise<SquadAsset> {
    const finalTitle = (title && title.trim()) || (game ? `${game} clip` : path.basename(filePath));
    const job = this.createJob(opts.localClipId ?? null, finalTitle);
    return this.runQueued(job, filePath, opts.includeDiscordAudio ?? false);
  }

  private createJob(localClipId: string | null, title: string): JobRuntime {
    const job: JobRuntime = {
      status: { jobId: newId('job'), localClipId, title, state: 'queued', sentBytes: 0, totalBytes: 0, assetId: null, error: null },
      abort: new AbortController(),
    };
    this.jobList.push(job);
    this.emit('job', { ...job.status });
    return job;
  }

  private runQueued(job: JobRuntime, filePath: string, includeDiscordAudio: boolean): Promise<SquadAsset> {
    const run = this.queue.catch(() => undefined).then(() => this.runJob(job, filePath, includeDiscordAudio));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async runJob(job: JobRuntime, filePath: string, includeDiscordAudio: boolean): Promise<SquadAsset> {
    const update = (patch: Partial<UploadJobStatus>) => {
      Object.assign(job.status, patch);
      this.emit('job', { ...job.status });
    };
    try {
      if (this.disposed) throw new Error('client disposed');
      const cred = this.requireCred();
      const asset = await uploadFileChunked({
        ...this.opts.upload,
        origin: cred.hubUrl,
        memberToken: cred.memberToken,
        filePath,
        title: job.status.title,
        kind: 'shared_clip',
        includesDiscordAudio: includeDiscordAudio,
        idleGate: this.opts.idleGate,
        fetchImpl: this.fetchImpl,
        signal: job.abort.signal,
        onProgress: (p: ChunkUploadProgress) => update({ state: p.phase === 'done' ? 'finalizing' : p.phase, sentBytes: p.sentBytes, totalBytes: p.totalBytes, assetId: p.assetId }),
      });
      update({ state: 'done', assetId: asset.id, sentBytes: job.status.totalBytes || asset.sizeBytes, error: null });
      return asset;
    } catch (err) {
      update({ state: 'failed', error: err instanceof Error ? err.message : String(err) });
      throw err;
    }
  }

  // ===================================================================================
  // Realtime (/hub/ws)
  // ===================================================================================
  private startRealtime(): void {
    if (this.disposed || !this.cred) return;
    this.wsWanted = true;
    this.reconnectAttempt = 0;
    this.openSocket();
  }

  private stopRealtime(): void {
    this.wsWanted = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.stopHeartbeat();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      try { ws.terminate(); } catch { /* ignore */ }
    }
  }

  private openSocket(): void {
    const cred = this.cred;
    if (!cred || !this.wsWanted) return;
    this.setState(this.reconnectAttempt > 0 ? 'offline_retrying' : 'connecting');
    const wsUrl = cred.hubUrl.replace(/^http/, 'ws') + '/hub/ws';
    // No token in URL / headers: first-message auth only.
    const ws = new WebSocket(wsUrl, { followRedirects: false, handshakeTimeout: 10_000 });
    this.ws = ws;
    ws.on('open', () => {
      const auth: Record<string, unknown> = { t: 'auth', token: cred.memberToken };
      if (this.lastEpoch !== undefined) auth.lastEpoch = this.lastEpoch;
      if (this.lastSeq !== undefined) auth.lastSeq = this.lastSeq;
      ws.send(JSON.stringify(auth));
    });
    ws.on('message', (raw) => {
      if (this.ws !== ws) return;
      let msg: WsServerMsg;
      try { msg = JSON.parse(raw.toString()) as WsServerMsg; } catch { return; }
      this.onServerMessage(ws, msg);
    });
    ws.on('error', () => undefined);
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      if (code === WS_CLOSE_REVOKED) {
        this.wsWanted = false;
        this.setState('revoked');
        return;
      }
      if (this.wsWanted && !this.disposed) this.scheduleReconnect();
      else this.setState('disconnected');
    });
  }

  private scheduleReconnect(): void {
    const { minMs, maxMs } = this.opts.reconnect ?? { minMs: 1_000, maxMs: 60_000 };
    const base = Math.min(maxMs, minMs * 2 ** this.reconnectAttempt);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.reconnectAttempt++;
    this.setState('offline_retrying');
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.openSocket(); }, delay);
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    this.missedPongs = 0;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws) return;
      if (this.missedPongs >= WS_MISSED_PONG_LIMIT) {
        ws.terminate(); // close handler schedules the reconnect
        return;
      }
      this.missedPongs++;
      try { ws.send(JSON.stringify({ t: 'ping', c: ++this.pingCounter })); } catch { /* close follows */ }
    }, this.opts.heartbeatMs ?? KEEPALIVE_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  private onServerMessage(ws: WebSocket, msg: WsServerMsg): void {
    switch (msg.t) {
      case 'ready': {
        this.reconnectAttempt = 0;
        const epochChanged = this.lastEpoch !== undefined && msg.sessionEpoch !== this.lastEpoch;
        const gap = this.lastSeq !== undefined && !epochChanged && msg.seq > this.lastSeq;
        if (this.lastSeq === undefined && this.lastEpoch === undefined) {
          this.lastEpoch = msg.sessionEpoch;
          this.lastSeq = msg.seq;
        }
        this.startHeartbeat(ws);
        this.setState('online');
        if (epochChanged || gap) void this.resync();
        return;
      }
      case 'pong':
        this.missedPongs = 0;
        return;
      case 'resync':
        void this.resync();
        return;
      case 'event':
        this.onEventFrame(msg);
        return;
      default:
        return;
    }
  }

  private onEventFrame(frame: Extract<WsServerMsg, { t: 'event' }>): void {
    if (this.resyncing) { this.pendingFrames.push(frame); return; }
    if (frame.sessionEpoch === this.lastEpoch && this.lastSeq !== undefined && frame.seq <= this.lastSeq) return; // duplicate
    if (frame.sessionEpoch !== this.lastEpoch || this.lastSeq === undefined || frame.seq !== this.lastSeq + 1) {
      this.pendingFrames.push(frame);
      void this.resync();
      return;
    }
    this.lastSeq = frame.seq;
    this.emit('event', frame);
  }

  /** GET /hub/snapshot, adopt its {sessionEpoch, seq}, then replay any buffered frames past it. */
  resync(): Promise<void> {
    if (this.resyncing) return this.resyncing;
    this.resyncing = (async () => {
      try {
        const snap = await this.snapshot();
        this.lastEpoch = snap.sessionEpoch;
        this.lastSeq = snap.seq;
        this.emit('event', { t: 'snapshot', snapshot: snap } satisfies SquadClientEvent);
      } catch {
        // Leave counters; next reconnect / resync will retry.
      } finally {
        this.resyncing = null;
        const frames = this.pendingFrames.sort((a, b) => a.seq - b.seq);
        this.pendingFrames = [];
        for (const f of frames) {
          if (f.sessionEpoch === this.lastEpoch && this.lastSeq !== undefined && f.seq === this.lastSeq + 1) {
            this.lastSeq = f.seq;
            this.emit('event', f);
          }
        }
      }
    })();
    return this.resyncing;
  }
}
