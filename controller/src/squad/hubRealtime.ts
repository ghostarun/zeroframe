// ZeroFrame Squad Hub — realtime WebSocket fan-out (W2). Implements IRealtimeHub from contracts.ts.
// Rules: first-message auth within WS_AUTH_TIMEOUT_MS (tokens NEVER in the URL), 64 KB max frames,
// capped unauthenticated sockets, slow-consumer close, typed events stamped with {sessionEpoch, seq}.
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  KEEPALIVE_INTERVAL_MS,
  WS_AUTH_TIMEOUT_MS,
  WS_CLIENT_MSG_RATE,
  WS_CLOSE_AUTH_TIMEOUT,
  WS_CLOSE_HUB_SHUTDOWN,
  WS_CLOSE_PROTOCOL,
  WS_CLOSE_REVOKED,
  WS_CLOSE_SLOW_CONSUMER,
  WS_MAX_BUFFERED_BYTES,
  WS_MAX_MESSAGE_BYTES,
  WS_MAX_PENDING_AUTH,
  WS_MISSED_PONG_LIMIT,
  type EventAudience,
  type HubEventMap,
  type HubEventName,
  type HubMember,
  type IRealtimeHub,
  type WsEventFrame,
  type WsPrincipal,
  type WsServerMsg,
} from './contracts.js';
import type { ISquadReviewStore } from './hubDb.js';
import {
  REVIEW_RATES,
  WS_CLOSE_REVIEW_REVOKED,
  canControlPlayback,
  initialPlaybackState,
  isReviewControlMode,
  isTelestratorTool,
  pickParticipantColor,
  projectPlaybackTime,
  sanitizePoints,
  type ReviewErrorCode,
  type ReviewParticipant,
  type ReviewPlaybackState,
  type ReviewRoom,
} from './reviewRoomProtocol.js';
import { newId } from './tokens.js';

export const HUB_WS_PATH = '/hub/ws';
const REVIEW_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

interface RoomBinding {
  roomId: string;
  participant: ReviewParticipant;
}

interface RoomRuntime {
  state: ReviewPlaybackState;
  nextColor: number;
}

export interface SquadRealtimeHubOptions {
  sessionEpoch: number;
  /** Must return null for unknown / revoked members. */
  authenticateMember(token: string): HubMember | null;
  /** Browser share viewer capability (optional). Returns the share id or null. */
  resolveShareToken?(token: string): { shareId: string } | null;
  /** Phase 3 review rooms (optional; rv.* is refused without it). */
  reviewStore?: ISquadReviewStore | null;
  /** Room-scoped member review ticket (Studio). Must return null for invalid / expired / revoked-member tickets. */
  resolveReviewTicket?(ticket: string): { member: HubMember; roomId: string } | null;
  /** Whether the host has a game open (told to members when they connect). */
  hostPlaying?: () => boolean;
  /** Clock for the shared playback state (tests). */
  now?: () => number;
  keepaliveMs?: number;
  authTimeoutMs?: number;
  maxPendingAuth?: number;
  maxBufferedBytes?: number;
}

interface Conn {
  ws: WebSocket;
  principal: WsPrincipal | null;
  missedPongs: number;
  authTimer: NodeJS.Timeout | null;
  rateWindowStart: number;
  rateCount: number;
  closing: boolean;
  /** Member display data (for review participation). */
  member: HubMember | null;
  /** Review room this socket is bound to (guests: fixed at auth; members: via rv.join). */
  room: RoomBinding | null;
  /** Set when authenticated with a review ticket: the socket may only join this room and gets no hub-wide events. */
  ticketRoomId: string | null;
}

function truncateReason(reason: string): string {
  // Close reasons are limited to 123 bytes on the wire.
  let r = String(reason ?? '');
  while (Buffer.byteLength(r, 'utf8') > 120) r = r.slice(0, -1);
  return r;
}

const charRange = (a: number, b: number) => String.fromCharCode(a) + '-' + String.fromCharCode(b);
/** Control chars, zero-width + bidi overrides (display names are rendered to other participants). */
const NAME_STRIP_RE = new RegExp('[' + [charRange(0, 0x1f), charRange(0x7f, 0x7f), charRange(0x200b, 0x200f), charRange(0x2028, 0x202e), charRange(0x2066, 0x2069)].join('') + ']', 'g');

function cleanName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(NAME_STRIP_RE, '').replace(/\s+/g, ' ').trim().slice(0, 32);
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* ignore */ }
  socket.destroy();
}

export class SquadRealtimeHub implements IRealtimeHub {
  readonly sessionEpoch: number;
  private seq = 0;
  private readonly conns = new Set<Conn>();
  private readonly rooms = new Map<string, RoomRuntime>();
  private wss: WebSocketServer | null = null;
  private server: http.Server | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private readonly upgradeHandler = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => this.onUpgrade(req, socket, head);
  private readonly opts: Required<Pick<SquadRealtimeHubOptions, 'keepaliveMs' | 'authTimeoutMs' | 'maxPendingAuth' | 'maxBufferedBytes'>> & SquadRealtimeHubOptions;

  constructor(opts: SquadRealtimeHubOptions) {
    this.sessionEpoch = opts.sessionEpoch;
    this.opts = {
      keepaliveMs: KEEPALIVE_INTERVAL_MS,
      authTimeoutMs: WS_AUTH_TIMEOUT_MS,
      maxPendingAuth: WS_MAX_PENDING_AUTH,
      maxBufferedBytes: WS_MAX_BUFFERED_BYTES,
      ...opts,
    };
  }

  attach(server: http.Server): void {
    if (this.wss) throw new Error('realtime hub already attached');
    this.server = server;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_MESSAGE_BYTES, perMessageDeflate: false });
    server.on('upgrade', this.upgradeHandler);
    this.keepaliveTimer = setInterval(() => this.keepaliveTick(), this.opts.keepaliveMs);
    this.keepaliveTimer.unref?.();
  }

  currentSeq(): number {
    return this.seq;
  }

  socketCount(): number {
    return this.conns.size;
  }

  pendingAuthCount(): number {
    let n = 0;
    for (const c of this.conns) if (!c.principal && !c.closing) n++;
    return n;
  }

  connectedMemberIds(): Set<string> {
    const ids = new Set<string>();
    for (const c of this.conns) if (!c.closing && c.principal?.kind === 'member') ids.add(c.principal.memberId);
    return ids;
  }

  /** Distinct members, without the host, that are connected right now. */
  friendsOnline(): number {
    const ids = new Set<string>();
    for (const c of this.conns) {
      if (!c.closing && c.principal?.kind === 'member' && c.principal.role !== 'host') ids.add(c.principal.memberId);
    }
    return ids.size;
  }

  broadcast<E extends HubEventName>(event: E, data: HubEventMap[E], audience: EventAudience): void {
    this.seq += 1;
    const frame = { t: 'event', sessionEpoch: this.sessionEpoch, seq: this.seq, event, data } as WsEventFrame;
    const payload = JSON.stringify(frame);
    for (const c of this.conns) {
      if (c.closing || !c.principal || c.ticketRoomId) continue;
      if (this.matches(c.principal, audience)) this.sendRaw(c, payload);
    }
  }

  disconnectMember(memberId: string, reason: string): number {
    let n = 0;
    for (const c of this.conns) {
      if (c.principal?.kind === 'member' && c.principal.memberId === memberId) {
        this.closeConn(c, WS_CLOSE_REVOKED, reason || 'revoked');
        n++;
      }
    }
    return n;
  }

  disconnectShare(shareId: string): number {
    let n = 0;
    for (const c of this.conns) {
      if (c.principal?.kind === 'share' && c.principal.shareId === shareId) {
        this.closeConn(c, WS_CLOSE_REVOKED, 'share revoked');
        n++;
      }
    }
    return n;
  }

  /** Revoked review room: notify then close every socket bound to it with 4003. Returns sockets closed. */
  closeReviewRoomSockets(roomId: string): number {
    let n = 0;
    const frame = JSON.stringify({ t: 'rv.revoked', type: 'rv.revoked', roomId });
    for (const c of [...this.conns]) {
      if (c.closing || c.room?.roomId !== roomId) continue;
      this.sendRaw(c, frame);
      c.room = null;
      this.closeConn(c, WS_CLOSE_REVIEW_REVOKED, 'review room revoked');
      n++;
    }
    this.rooms.delete(roomId);
    return n;
  }

  /** Sockets currently bound to a review room. */
  reviewRoomSocketCount(roomId: string): number {
    let n = 0;
    for (const c of this.conns) if (!c.closing && c.room?.roomId === roomId) n++;
    return n;
  }

  async close(): Promise<void> {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    this.server?.off('upgrade', this.upgradeHandler);
    for (const c of [...this.conns]) this.closeConn(c, WS_CLOSE_HUB_SHUTDOWN, 'hub shutdown');
    for (const c of [...this.conns]) c.ws.terminate();
    this.conns.clear();
    const wss = this.wss;
    this.wss = null;
    if (wss) await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  // ---------------------------------------------------------------------------------
  private matches(p: WsPrincipal, a: EventAudience): boolean {
    switch (a.kind) {
      case 'all_members': return p.kind === 'member';
      case 'member': return p.kind === 'member' && p.memberId === a.memberId;
      case 'members': return p.kind === 'member' && a.memberIds.includes(p.memberId);
      case 'host': return p.kind === 'member' && p.role === 'host';
      case 'share': return p.kind === 'share' && p.shareId === a.shareId;
      case 'room': return p.kind === 'room_guest' && p.roomId === a.roomId;
      default: return false;
    }
  }

  private onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const rawUrl = req.url ?? '';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    if (pathname !== HUB_WS_PATH) return rejectUpgrade(socket, 404, 'Not Found');
    // Credentials are never accepted in the URL; refuse any query string outright so tokens don't land in logs.
    if (qIdx !== -1) return rejectUpgrade(socket, 400, 'Bad Request');
    if (!this.wss) return rejectUpgrade(socket, 503, 'Service Unavailable');
    if (this.pendingAuthCount() >= this.opts.maxPendingAuth) return rejectUpgrade(socket, 503, 'Service Unavailable');
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws));
  }

  private onConnection(ws: WebSocket): void {
    const c: Conn = {
      ws, principal: null, missedPongs: 0, authTimer: null, rateWindowStart: Date.now(), rateCount: 0, closing: false, member: null, room: null, ticketRoomId: null,
    };
    this.conns.add(c);
    c.authTimer = setTimeout(() => {
      if (!c.principal) this.closeConn(c, WS_CLOSE_AUTH_TIMEOUT, 'auth timeout');
    }, this.opts.authTimeoutMs);
    c.authTimer.unref?.();
    ws.on('pong', () => { c.missedPongs = 0; });
    ws.on('message', (data, isBinary) => this.onMessage(c, data, isBinary));
    ws.on('error', () => { /* swallow; close follows */ });
    ws.on('close', () => {
      if (c.authTimer) clearTimeout(c.authTimer);
      this.conns.delete(c);
      const roomId = c.room?.roomId;
      c.room = null;
      if (roomId) this.broadcastParticipants(roomId);
    });
  }

  private onMessage(c: Conn, data: RawData, isBinary: boolean): void {
    if (c.closing) return;
    if (isBinary) return this.closeConn(c, WS_CLOSE_PROTOCOL, 'binary frames not accepted');
    let msg: any;
    try {
      msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.concat(data as Buffer[]).toString('utf8'));
    } catch {
      return this.closeConn(c, WS_CLOSE_PROTOCOL, 'invalid json');
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return this.closeConn(c, WS_CLOSE_PROTOCOL, 'invalid message');
    // Hub clients use `t`; the browser review page uses `type`. Both are accepted.
    if (typeof msg.t !== 'string' && typeof msg.type === 'string') msg.t = msg.type;
    if (typeof msg.t !== 'string') return this.closeConn(c, WS_CLOSE_PROTOCOL, 'invalid message');

    if (!c.principal) {
      if (msg.t !== 'auth') return this.closeConn(c, WS_CLOSE_AUTH_TIMEOUT, 'auth required');
      return this.handleAuth(c, msg);
    }

    // Per-socket client message rate limit.
    const now = Date.now();
    if (now - c.rateWindowStart >= WS_CLIENT_MSG_RATE.windowMs) {
      c.rateWindowStart = now;
      c.rateCount = 0;
    }
    if (++c.rateCount > WS_CLIENT_MSG_RATE.max) return this.closeConn(c, WS_CLOSE_PROTOCOL, 'rate limited');

    switch (msg.t) {
      case 'ping': {
        const cnum = Number.isFinite(msg.c) ? Number(msg.c) : 0;
        this.send(c, { t: 'pong', c: cnum, s: Date.now() });
        return;
      }
      case 'auth':
        this.send(c, { t: 'error', code: 'invalid_request', message: 'already authenticated' });
        return;
      default:
        if (msg.t.startsWith('rv.')) {
          if (!this.opts.reviewStore) {
            this.send(c, { t: 'error', code: 'invalid_request', message: 'review rooms are not enabled' });
            return;
          }
          return this.handleReview(c, msg);
        }
        return this.closeConn(c, WS_CLOSE_PROTOCOL, 'unknown message');
    }
  }

  private handleAuth(c: Conn, msg: any): void {
    let principal: WsPrincipal | null = null;
    let guestRoom: ReviewRoom | null = null;
    const ticket = typeof msg.reviewTicket === 'string' ? msg.reviewTicket
      : typeof msg.token === 'string' && msg.token.startsWith('rvt1.') ? msg.token : null;
    if (ticket !== null) {
      const r = this.opts.resolveReviewTicket ? this.safe(() => this.opts.resolveReviewTicket!(ticket)) : null;
      if (r && r.member.status === 'active') {
        principal = { kind: 'member', memberId: r.member.id, role: r.member.role };
        c.member = r.member;
        c.ticketRoomId = r.roomId;
      }
    } else if (typeof msg.token === 'string') {
      const member = this.safe(() => this.opts.authenticateMember(msg.token));
      if (member && member.status === 'active') {
        principal = { kind: 'member', memberId: member.id, role: member.role };
        c.member = member;
      }
    } else if (typeof msg.shareToken === 'string' && this.opts.resolveShareToken) {
      const s = this.safe(() => this.opts.resolveShareToken!(msg.shareToken));
      if (s) principal = { kind: 'share', shareId: s.shareId };
    } else if (typeof msg.roomToken === 'string' && this.opts.reviewStore && REVIEW_TOKEN_RE.test(msg.roomToken)) {
      const room = this.safe(() => this.opts.reviewStore!.getReviewRoomByToken(msg.roomToken));
      if (room && !room.revokedAt) {
        guestRoom = room;
        principal = { kind: 'room_guest', roomId: room.id, guestId: newId('gst') };
      }
    }
    if (!principal) {
      this.send(c, { t: 'error', code: 'unauthorized', message: 'authentication failed' });
      return this.closeConn(c, WS_CLOSE_AUTH_TIMEOUT, 'unauthorized');
    }
    c.principal = principal;
    if (c.authTimer) clearTimeout(c.authTimer);
    c.authTimer = null;
    this.send(c, {
      t: 'ready', principal, sessionEpoch: this.sessionEpoch, seq: this.seq,
      ...(principal.kind === 'member' ? { hostPlaying: this.opts.hostPlaying?.() ?? false } : {}),
    });
    if (principal.kind === 'room_guest' && guestRoom) {
      const name = cleanName(msg.displayName) || 'Guest';
      this.bindRoom(c, guestRoom, { id: principal.guestId, displayName: name, kind: 'guest', isHost: false });
      return;
    }
    if (principal.kind === 'member' && !c.ticketRoomId) {
      const lastEpoch = Number.isFinite(msg.lastEpoch) ? Number(msg.lastEpoch) : null;
      const lastSeq = Number.isFinite(msg.lastSeq) ? Number(msg.lastSeq) : null;
      if (lastEpoch !== null && lastEpoch !== this.sessionEpoch) {
        this.send(c, { t: 'resync', reason: 'epoch_changed', sessionEpoch: this.sessionEpoch, seq: this.seq });
      } else if (lastSeq !== null && lastSeq !== this.seq) {
        // No replay buffer: any gap means the client fetches /hub/snapshot.
        this.send(c, { t: 'resync', reason: 'gap', sessionEpoch: this.sessionEpoch, seq: this.seq });
      }
    }
  }

  // ---------------------------------------------------------------------------------
  // Phase 3 review rooms
  // ---------------------------------------------------------------------------------
  private roomRuntime(room: ReviewRoom): RoomRuntime {
    let rt = this.rooms.get(room.id);
    if (!rt) {
      rt = { state: initialPlaybackState(room.controlMode, this.clock()), nextColor: 0 };
      this.rooms.set(room.id, rt);
    }
    return rt;
  }

  private clock(): number {
    return (this.opts.now ?? Date.now)();
  }

  private bindRoom(c: Conn, room: ReviewRoom, p: Omit<ReviewParticipant, 'color'>): void {
    const store = this.opts.reviewStore!;
    const rt = this.roomRuntime(room);
    const participant: ReviewParticipant = { ...p, color: pickParticipantColor(rt.nextColor++) };
    c.room = { roomId: room.id, participant };
    this.sendRv(c, {
      t: 'rv.joined',
      roomId: room.id,
      room,
      you: participant,
      state: this.stateView(rt),
      strokes: store.listReviewStrokes(room.id),
      tags: store.listReviewTags(room.id),
      participants: this.participants(room.id),
    });
    this.broadcastParticipants(room.id);
  }

  private participants(roomId: string): ReviewParticipant[] {
    const out: ReviewParticipant[] = [];
    for (const c of this.conns) if (!c.closing && c.room?.roomId === roomId) out.push(c.room.participant);
    return out;
  }

  private broadcastParticipants(roomId: string): void {
    if (!this.rooms.has(roomId)) return;
    this.roomSend(roomId, { t: 'rv.participants', roomId, participants: this.participants(roomId) });
  }

  /** State with timeSec projected to "now", so late joiners/receivers start from the live clock. */
  private stateView(rt: RoomRuntime): ReviewPlaybackState {
    const now = this.clock();
    return { ...rt.state, timeSec: projectPlaybackTime(rt.state, now), updatedAtMs: now };
  }

  private sendRv(c: Conn, msg: Record<string, unknown> & { t: string }): void {
    this.sendRaw(c, JSON.stringify({ ...msg, type: msg.t }));
  }

  private rvError(c: Conn, code: ReviewErrorCode, message: string): void {
    this.sendRv(c, { t: 'rv.error', code, message });
  }

  private roomSend(roomId: string, msg: Record<string, unknown> & { t: string }): void {
    const payload = JSON.stringify({ ...msg, type: msg.t });
    for (const c of this.conns) if (!c.closing && c.principal && c.room?.roomId === roomId) this.sendRaw(c, payload);
  }

  private handleReview(c: Conn, msg: any): void {
    const store = this.opts.reviewStore!;
    if (msg.t === 'rv.join') {
      if (c.principal?.kind === 'room_guest') {
        // Guests are bound to exactly one room at auth time.
        const boundId = c.principal.roomId;
        if (msg.roomId !== undefined && msg.roomId !== boundId) return this.rvError(c, 'forbidden', 'guest is bound to another room');
        const room = this.safe(() => store.getReviewRoom(boundId));
        if (!room || room.revokedAt) return this.rvError(c, 'not_found', 'review room not found');
        const rt = this.roomRuntime(room);
        this.sendRv(c, { t: 'rv.state', roomId: room.id, state: this.stateView(rt) });
        return;
      }
      if (c.principal?.kind !== 'member' || !c.member) return this.rvError(c, 'forbidden', 'members only');
      if (typeof msg.roomId !== 'string' || !ID_RE.test(msg.roomId)) return this.rvError(c, 'invalid_request', 'roomId required');
      if (c.ticketRoomId && msg.roomId !== c.ticketRoomId) return this.rvError(c, 'forbidden', 'review ticket is for another room');
      const room = this.safe(() => store.getReviewRoom(msg.roomId));
      if (!room || room.revokedAt) return this.rvError(c, 'not_found', 'review room not found');
      const prev = c.room?.roomId;
      c.room = null;
      if (prev && prev !== room.id) this.broadcastParticipants(prev);
      const isHost = c.member.id === room.hostMemberId || c.member.role === 'host';
      return this.bindRoom(c, room, { id: c.member.id, displayName: c.member.displayName, kind: 'member', isHost });
    }

    const binding = c.room;
    if (!binding) return this.rvError(c, 'not_joined', 'join a review room first');
    if (msg.roomId !== undefined && msg.roomId !== binding.roomId) return this.rvError(c, 'forbidden', 'socket is bound to another room');
    const room = this.safe(() => store.getReviewRoom(binding.roomId));
    if (!room || room.revokedAt) {
      this.rvError(c, 'not_found', 'review room not found');
      return;
    }
    const rt = this.roomRuntime(room);
    const me = binding.participant;
    const now = this.clock();

    switch (msg.t) {
      case 'rv.play':
      case 'rv.pause':
      case 'rv.seek':
      case 'rv.rate': {
        if (!canControlPlayback(rt.state.controlMode, me.isHost)) return this.rvError(c, 'host_only', 'only the host controls playback');
        const cur = projectPlaybackTime(rt.state, now);
        const next: ReviewPlaybackState = { ...rt.state, timeSec: cur, updatedAtMs: now };
        const t = msg.timeSec === undefined ? null : Number(msg.timeSec);
        if (t !== null && (!Number.isFinite(t) || t < 0 || t > 86_400)) return this.rvError(c, 'invalid_request', 'timeSec must be 0..86400');
        if (msg.t === 'rv.play') { next.playing = true; if (t !== null) next.timeSec = t; }
        if (msg.t === 'rv.pause') { next.playing = false; if (t !== null) next.timeSec = t; }
        if (msg.t === 'rv.seek') {
          if (t === null) return this.rvError(c, 'invalid_request', 'timeSec required');
          next.timeSec = t;
        }
        if (msg.t === 'rv.rate') {
          const rate = Number(msg.rate);
          if (!REVIEW_RATES.includes(rate)) return this.rvError(c, 'invalid_request', `rate must be one of ${REVIEW_RATES.join(', ')}`);
          next.rate = rate;
        }
        rt.state = next;
        this.roomSend(room.id, { t: 'rv.state', roomId: room.id, state: { ...next }, by: me.id });
        return;
      }
      case 'rv.control':
      case 'rv.control_mode': {
        if (!me.isHost) return this.rvError(c, 'host_only', 'only the host changes control mode');
        const mode = msg.mode ?? msg.controlMode;
        if (!isReviewControlMode(mode)) return this.rvError(c, 'invalid_request', 'mode must be host_leads|shared');
        this.safe(() => store.setReviewRoomControlMode(room.id, mode));
        rt.state = { ...rt.state, timeSec: projectPlaybackTime(rt.state, now), updatedAtMs: now, controlMode: mode };
        this.roomSend(room.id, { t: 'rv.state', roomId: room.id, state: { ...rt.state }, by: me.id });
        return;
      }
      case 'rv.stroke': {
        const s = msg.stroke && typeof msg.stroke === 'object' ? msg.stroke : msg;
        if (!isTelestratorTool(s.tool)) return this.rvError(c, 'invalid_request', 'tool must be pen|arrow|circle');
        if (!sanitizePoints(s.points)) return this.rvError(c, 'invalid_request', 'points must be 1..512 normalized {x,y}');
        const timeSec = s.timeSec === undefined ? projectPlaybackTime(rt.state, now) : Number(s.timeSec);
        // Telestrator swatch colour when the client picked a valid one; otherwise the participant's colour.
        const color = typeof s.color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(s.color) ? s.color : me.color;
        const stroke = this.safe(() => store.appendReviewStroke({
          roomId: room.id, authorId: me.id, authorName: me.displayName, color, tool: s.tool, points: s.points, timeSec,
        }));
        if (!stroke) return this.rvError(c, 'invalid_request', 'stroke rejected');
        this.roomSend(room.id, { t: 'rv.stroke', roomId: room.id, stroke });
        return;
      }
      case 'rv.undo': {
        const removed = this.safe(() => store.undoReviewStroke(room.id, me.id));
        if (!removed) return this.rvError(c, 'not_found', 'nothing to undo');
        this.roomSend(room.id, { t: 'rv.undo', roomId: room.id, strokeId: removed.id, authorId: me.id });
        return;
      }
      case 'rv.clear': {
        // Host clears the board (scope 'all' by default); everyone else can only clear their own ink.
        const all = me.isHost && msg.scope !== 'mine';
        const removed = this.safe(() => store.clearReviewStrokes(room.id, all ? null : me.id)) ?? 0;
        this.roomSend(room.id, { t: 'rv.clear', roomId: room.id, authorId: all ? null : me.id, removed });
        return;
      }
      case 'rv.tag': {
        const timeSec = msg.timeSec === undefined ? projectPlaybackTime(rt.state, now) : Number(msg.timeSec);
        const tag = this.safe(() => store.addReviewTag({ roomId: room.id, authorId: me.id, authorName: me.displayName, label: String(msg.label ?? ''), timeSec }));
        if (!tag) return this.rvError(c, 'invalid_request', 'tag rejected');
        this.roomSend(room.id, { t: 'rv.tag', roomId: room.id, tag });
        return;
      }
      case 'rv.seekRequest': {
        // Viewer in host_leads mode asks the host(s) to jump; relayed only to host participants.
        const t = Number(msg.timeSec);
        if (!Number.isFinite(t) || t < 0 || t > 86_400) return this.rvError(c, 'invalid_request', 'timeSec must be 0..86400');
        const payload = JSON.stringify({ t: 'rv.seekRequest', type: 'rv.seekRequest', roomId: room.id, timeSec: t, by: me.displayName, byId: me.id });
        for (const o of this.conns) {
          if (!o.closing && o.principal && o.room?.roomId === room.id && o.room.participant.isHost) this.sendRaw(o, payload);
        }
        return;
      }
      case 'rv.leave': {
        if (c.principal?.kind === 'room_guest') return; // guests stay bound until the socket closes
        c.room = null;
        this.broadcastParticipants(room.id);
        return;
      }
      default:
        return this.rvError(c, 'invalid_request', 'unknown review message');
    }
  }

  private safe<T>(fn: () => T): T | null {
    try {
      return fn();
    } catch {
      return null;
    }
  }

  private send(c: Conn, msg: WsServerMsg): void {
    this.sendRaw(c, JSON.stringify(msg));
  }

  private sendRaw(c: Conn, payload: string): void {
    if (c.closing || c.ws.readyState !== WebSocket.OPEN) return;
    if (c.ws.bufferedAmount + Buffer.byteLength(payload) > this.opts.maxBufferedBytes) {
      return this.closeConn(c, WS_CLOSE_SLOW_CONSUMER, 'slow consumer');
    }
    c.ws.send(payload);
  }

  private closeConn(c: Conn, code: number, reason: string): void {
    if (c.closing) return;
    c.closing = true;
    c.principal = null; // stop all further deliveries immediately
    if (c.authTimer) clearTimeout(c.authTimer);
    c.authTimer = null;
    try {
      c.ws.close(code, truncateReason(reason));
    } catch {
      c.ws.terminate();
    }
    // Don't wait on a peer that never acks the close handshake.
    const t = setTimeout(() => c.ws.terminate(), 1_000);
    t.unref?.();
  }

  private keepaliveTick(): void {
    for (const c of this.conns) {
      if (c.closing) continue;
      if (c.missedPongs >= WS_MISSED_PONG_LIMIT) {
        c.ws.terminate();
        continue;
      }
      c.missedPongs++;
      try {
        c.ws.ping();
      } catch { /* ignore */ }
    }
  }
}
