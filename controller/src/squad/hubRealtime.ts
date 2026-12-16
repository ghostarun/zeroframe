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

export const HUB_WS_PATH = '/hub/ws';

export interface SquadRealtimeHubOptions {
  sessionEpoch: number;
  /** Must return null for unknown / revoked members. */
  authenticateMember(token: string): HubMember | null;
  /** Browser share viewer capability (optional). Returns the share id or null. */
  resolveShareToken?(token: string): { shareId: string } | null;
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
}

function truncateReason(reason: string): string {
  // Close reasons are limited to 123 bytes on the wire.
  let r = String(reason ?? '');
  while (Buffer.byteLength(r, 'utf8') > 120) r = r.slice(0, -1);
  return r;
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

  broadcast<E extends HubEventName>(event: E, data: HubEventMap[E], audience: EventAudience): void {
    this.seq += 1;
    const frame = { t: 'event', sessionEpoch: this.sessionEpoch, seq: this.seq, event, data } as WsEventFrame;
    const payload = JSON.stringify(frame);
    for (const c of this.conns) {
      if (c.closing || !c.principal) continue;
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
    const c: Conn = { ws, principal: null, missedPongs: 0, authTimer: null, rateWindowStart: Date.now(), rateCount: 0, closing: false };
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
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return this.closeConn(c, WS_CLOSE_PROTOCOL, 'invalid message');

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
          this.send(c, { t: 'error', code: 'invalid_request', message: 'review rooms are not enabled' });
          return;
        }
        return this.closeConn(c, WS_CLOSE_PROTOCOL, 'unknown message');
    }
  }

  private handleAuth(c: Conn, msg: any): void {
    let principal: WsPrincipal | null = null;
    if (typeof msg.token === 'string') {
      const member = this.safe(() => this.opts.authenticateMember(msg.token));
      if (member && member.status === 'active') principal = { kind: 'member', memberId: member.id, role: member.role };
    } else if (typeof msg.shareToken === 'string' && this.opts.resolveShareToken) {
      const s = this.safe(() => this.opts.resolveShareToken!(msg.shareToken));
      if (s) principal = { kind: 'share', shareId: s.shareId };
    }
    if (!principal) {
      this.send(c, { t: 'error', code: 'unauthorized', message: 'authentication failed' });
      return this.closeConn(c, WS_CLOSE_AUTH_TIMEOUT, 'unauthorized');
    }
    c.principal = principal;
    if (c.authTimer) clearTimeout(c.authTimer);
    c.authTimer = null;
    this.send(c, { t: 'ready', principal, sessionEpoch: this.sessionEpoch, seq: this.seq });
    if (principal.kind === 'member') {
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
