import { useFocusTrap } from '../useFocusTrap';
// ZeroFrame Studio — Squad VOD Review Room modal (lazy-loadable; default export).
// Shared, frame-synced VOD playback over the hub WebSocket with a multi-user vector telestrator,
// timestamped coach tags, live participant pills, share-link copy and host room revocation.
// Auth is always the FIRST WebSocket message (never in the URL).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { resolveGameTheme } from '../games/gameThemes';
import { GameEmblem } from './GameEmblem';

export type ReviewControlMode = 'host_leads' | 'shared';

export type ReviewStroke = {
  id: string;
  authorId: string;
  authorName: string;
  color: string;
  tool: 'pen' | 'arrow' | 'circle';
  points: Array<{ x: number; y: number }>;
  timeSec: number;
};

export type ReviewTag = {
  id: string;
  authorId: string;
  authorName: string;
  label: string;
  timeSec: number;
};

export type SquadReviewRoomModalProps = {
  open: boolean;
  roomId: string;
  title: string;
  mediaUrl: string;
  wsUrl: string;
  authToken: string;
  displayName: string;
  isHost: boolean;
  shareUrl?: string;
  initialControlMode?: ReviewControlMode;
  /** Game id / name for per-game Coach Tag Presets; falls back to detecting it from `title`. */
  game?: string | null;
  onRevokeRoom?: (roomId: string) => Promise<void> | void;
  onClose: () => void;
};

type ConnStatus = 'connecting' | 'synced' | 'reconnecting' | 'ended';
type Tool = ReviewStroke['tool'];
type Notice = { tone: 'info' | 'error'; text: string } | null;
type Participant = { id: string; name: string; color: string; isHost?: boolean };
type AnyMsg = Record<string, unknown>;
type RemotePlayback = { positionSec?: number; playing?: boolean; rate?: number; anchorMs?: number };

const DRIFT_SNAP_SEC = 0.25;
const SPEEDS = [0.25, 0.5, 1, 1.5] as const;
const SWATCHES = ['#ff4d6d', '#ffd166', '#06d6a0', '#4cc9f0', '#b388ff', '#ffffff'];
const PARTICIPANT_COLORS = ['#4cc9f0', '#f72585', '#ffd166', '#06d6a0', '#ff8c42', '#b388ff', '#90e0ef', '#ff6b6b'];
const TOOLS: { value: Tool; label: string }[] = [
  { value: 'pen', label: '✎ Pen' },
  { value: 'arrow', label: '➚ Arrow' },
  { value: 'circle', label: '◯ Circle' },
];
const STROKE_WINDOW_BEFORE_SEC = 0.5;
const STROKE_WINDOW_AFTER_SEC = 4;
const SEEK_THROTTLE_MS = 150;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15000;
const WS_CLOSE_REVOKED = 4403; // member access revoked
const WS_CLOSE_REVIEW_REVOKED = 4003; // review room revoked
/** Hub MAX_STROKE_POINTS is 512. */
const MAX_PEN_POINTS = 500;

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const t = Math.floor((sec % 1) * 10);
  return `${m}:${String(s).padStart(2, '0')}.${t}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function obj(v: unknown): AnyMsg | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as AnyMsg) : undefined;
}

function hashColor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return PARTICIPANT_COLORS[Math.abs(h) % PARTICIPANT_COLORS.length];
}

function makeId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return type !== 'range' && type !== 'checkbox' && type !== 'button';
  }
  return false;
}

function normalizeMode(v: unknown): ReviewControlMode | undefined {
  if (v === 'host_leads' || v === 'host_only') return 'host_leads';
  if (v === 'shared') return 'shared';
  return undefined;
}

function normalizeTool(v: unknown): Tool {
  if (v === 'arrow' || v === 'circle') return v;
  return 'pen'; // 'pen' | 'stroke' (controller contract name)
}

function normalizeStroke(raw: unknown, nameOf: (id: string) => string | undefined): ReviewStroke | null {
  const r = obj(raw);
  if (!r) return null;
  const id = str(r.id);
  if (!id || !Array.isArray(r.points)) return null;
  const points: Array<{ x: number; y: number }> = [];
  for (const p of r.points) {
    const po = obj(p);
    const x = num(po?.x);
    const y = num(po?.y);
    if (x === undefined || y === undefined) continue;
    points.push({ x: clamp(x, 0, 1), y: clamp(y, 0, 1) });
  }
  if (!points.length) return null;
  const authorId = str(r.authorId) ?? 'unknown';
  return {
    id,
    authorId,
    authorName: str(r.authorName) ?? nameOf(authorId) ?? 'Guest',
    color: str(r.color) ?? hashColor(authorId),
    tool: normalizeTool(r.tool),
    points,
    timeSec: num(r.timeSec) ?? num(r.mediaSec) ?? 0,
  };
}

function normalizeTag(raw: unknown, nameOf: (id: string) => string | undefined): ReviewTag | null {
  const r = obj(raw);
  if (!r) return null;
  const id = str(r.id);
  const label = str(r.label);
  if (!id || !label) return null;
  const authorId = str(r.authorId) ?? 'unknown';
  return {
    id,
    authorId,
    authorName: str(r.authorName) ?? nameOf(authorId) ?? 'Guest',
    label,
    timeSec: num(r.timeSec) ?? num(r.mediaSec) ?? 0,
  };
}

function normalizeParticipant(raw: unknown): Participant | null {
  const r = obj(raw);
  if (!r) return null;
  const id = str(r.id) ?? str(r.memberId) ?? str(r.guestId);
  if (!id) return null;
  return {
    id,
    name: str(r.displayName) ?? str(r.name) ?? 'Guest',
    color: str(r.color) ?? hashColor(id),
    isHost: r.isHost === true || r.role === 'host',
  };
}

/** Rectangle (in container px) that the video's picture occupies under object-fit: contain. */
function contentRect(video: HTMLVideoElement | null, w: number, h: number) {
  const vw = video?.videoWidth ?? 0;
  const vh = video?.videoHeight ?? 0;
  if (!vw || !vh || !w || !h) return { left: 0, top: 0, width: w, height: h };
  const scale = Math.min(w / vw, h / vh);
  const width = vw * scale;
  const height = vh * scale;
  return { left: (w - width) / 2, top: (h - height) / 2, width, height };
}

function drawStroke(ctx: CanvasRenderingContext2D, s: Pick<ReviewStroke, 'tool' | 'points' | 'color'>, w: number, h: number) {
  if (!s.points.length) return;
  const px = s.points.map((p) => ({ x: p.x * w, y: p.y * h }));
  const lw = Math.max(2, Math.min(w, h) * 0.006);
  ctx.save();
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = lw;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.shadowColor = 'rgba(0,0,0,0.65)';
  ctx.shadowBlur = 4;
  if (s.tool === 'pen') {
    ctx.beginPath();
    ctx.moveTo(px[0].x, px[0].y);
    if (px.length === 1) ctx.lineTo(px[0].x + 0.1, px[0].y + 0.1);
    for (let i = 1; i < px.length; i++) ctx.lineTo(px[i].x, px[i].y);
    ctx.stroke();
  } else if (px.length >= 2) {
    const a = px[0];
    const b = px[px.length - 1];
    if (s.tool === 'arrow') {
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const head = Math.max(10, lw * 4);
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - head * Math.cos(ang - Math.PI / 7), b.y - head * Math.sin(ang - Math.PI / 7));
      ctx.lineTo(b.x - head * Math.cos(ang + Math.PI / 7), b.y - head * Math.sin(ang + Math.PI / 7));
      ctx.closePath();
      ctx.fill();
    } else {
      const r = Math.hypot(b.x - a.x, b.y - a.y);
      ctx.beginPath();
      ctx.arc(a.x, a.y, Math.max(1, r), 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.restore();
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (!ok) throw new Error('Clipboard unavailable');
}

export default function SquadReviewRoomModal({
  open,
  roomId,
  title,
  mediaUrl,
  wsUrl,
  authToken,
  displayName,
  isHost,
  shareUrl,
  initialControlMode = 'host_leads',
  game,
  onRevokeRoom,
  onClose,
}: SquadReviewRoomModalProps) {
  const gameTheme = useMemo(() => resolveGameTheme(game || title), [game, title]);
  const [status, setStatus] = useState<ConnStatus>('connecting');
  const [controlMode, setControlMode] = useState<ReviewControlMode>(initialControlMode);
  const [selfId, setSelfId] = useState<string>(() => `local-${makeId()}`);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [strokes, setStrokes] = useState<ReviewStroke[]>([]);
  const [tags, setTags] = useState<ReviewTag[]>([]);
  const [playing, setPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [rate, setRate] = useState<number>(1);
  const [tool, setTool] = useState<Tool>('pen');
  const [color, setColor] = useState<string>(SWATCHES[0]);
  const [showAllStrokes, setShowAllStrokes] = useState(false);
  const [tagInput, setTagInput] = useState('');
  const [copied, setCopied] = useState(false);
  const [revokeArmed, setRevokeArmed] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [driftSnaps, setDriftSnaps] = useState(0);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  const [draftVersion, setDraftVersion] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const endedRef = useRef(false);
  const pendingRemoteRef = useRef<RemotePlayback | null>(null);
  const draftRef = useRef<ReviewStroke | null>(null);
  const seekTimerRef = useRef<number | null>(null);
  const lastSeekSentRef = useRef(0);
  const pendingSeekRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const participantsRef = useRef<Participant[]>([]);
  participantsRef.current = participants;
  const selfIdRef = useRef(selfId);
  selfIdRef.current = selfId;
  /** Optimistic local stroke / tag ids awaiting the hub echo (FIFO). */
  const pendingStrokeIdsRef = useRef<string[]>([]);
  const pendingTagIdsRef = useRef<string[]>([]);

  const canControl = isHost || controlMode === 'shared';

  // Reset per open / room.
  useEffect(() => {
    if (!open) return;
    setStrokes([]);
    setTags([]);
    setParticipants([]);
    setControlMode(initialControlMode);
    setPlaying(false);
    setCurrentSec(0);
    setRate(1);
    setNotice(null);
    setDriftSnaps(0);
    setRevokeArmed(false);
    setCopied(false);
    setStatus('connecting');
    endedRef.current = false;
    pendingRemoteRef.current = null;
    draftRef.current = null;
    // initialControlMode intentionally only seeds on (re)open.
  }, [open, roomId]);

  const nameOf = useCallback((id: string) => participantsRef.current.find((p) => p.id === id)?.name, []);

  const colorOfParticipant = useCallback(
    (id: string) => participants.find((p) => p.id === id)?.color ?? hashColor(id),
    [participants],
  );

  // ---------- WebSocket ----------
  const send = useCallback(
    (type: string, payload: AnyMsg = {}) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return false;
      // `t` mirrors `type` for compatibility with the controller's frozen envelope.
      ws.send(JSON.stringify({ type, t: type, roomId, ...payload }));
      return true;
    },
    [roomId],
  );

  const applyRemote = useCallback((pb: RemotePlayback) => {
    const el = videoRef.current;
    if (!el || el.readyState < 1) {
      pendingRemoteRef.current = { ...pendingRemoteRef.current, ...pb };
      return;
    }
    if (pb.rate !== undefined && pb.rate > 0) {
      if (el.playbackRate !== pb.rate) el.playbackRate = pb.rate;
      setRate(pb.rate);
    }
    if (pb.positionSec !== undefined) {
      let target = pb.positionSec;
      const willPlay = pb.playing ?? !el.paused;
      if (willPlay && pb.anchorMs !== undefined) {
        const elapsed = (Date.now() - pb.anchorMs) / 1000;
        if (elapsed > 0 && elapsed < 5) target += elapsed * (pb.rate ?? el.playbackRate);
      }
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Number.POSITIVE_INFINITY;
      target = clamp(target, 0, dur);
      if (Math.abs(el.currentTime - target) > DRIFT_SNAP_SEC) {
        try {
          el.currentTime = target;
          setDriftSnaps((n) => n + 1);
        } catch {
          /* media not seekable yet */
        }
        setCurrentSec(target);
      }
    }
    if (pb.playing === true && el.paused) {
      void el.play().catch(() =>
        setNotice({ tone: 'error', text: 'Press Play to watch together.' }),
      );
    } else if (pb.playing === false && !el.paused) {
      el.pause();
    }
  }, []);

  const handleMessage = useCallback(
    (msg: AnyMsg) => {
      const type = str(msg.type) ?? str(msg.t);
      if (!type) return;
      if (type !== 'error' && type !== 'pong') setStatus((s) => (s === 'ended' ? s : 'synced'));

      // Self identity / roster / snapshot (any message may carry these).
      const principal = obj(msg.principal);
      const sid = str(msg.selfId) ?? str(msg.you) ?? str(obj(msg.you)?.id) ?? str(principal?.memberId) ?? str(principal?.guestId);
      if (sid) setSelfId(sid);
      if (Array.isArray(msg.participants)) {
        const list = msg.participants.map(normalizeParticipant).filter((p): p is Participant => !!p);
        setParticipants(list);
      }
      const mode = normalizeMode(msg.controlMode) ?? normalizeMode(msg.leadMode) ?? normalizeMode(msg.mode);
      if (mode) setControlMode(mode);
      if (Array.isArray(msg.strokes)) {
        setStrokes(msg.strokes.map((s) => normalizeStroke(s, nameOf)).filter((s): s is ReviewStroke => !!s));
      }
      if (Array.isArray(msg.tags)) {
        setTags(
          msg.tags
            .map((t) => normalizeTag(t, nameOf))
            .filter((t): t is ReviewTag => !!t)
            .sort((a, b) => a.timeSec - b.timeSec),
        );
      }

      const timeOf = (m: AnyMsg) => num(m.timeSec) ?? num(m.positionSec) ?? num(m.currentTime);

      switch (type) {
        case 'rv.joined':
        case 'rv.state': {
          if (type === 'rv.joined') {
            pendingStrokeIdsRef.current = [];
            pendingTagIdsRef.current = [];
            const p = normalizeParticipant(msg.participant);
            if (p) setParticipants((prev) => [...prev.filter((x) => x.id !== p.id), p]);
            const rm = normalizeMode(obj(msg.room)?.controlMode);
            if (rm) setControlMode(rm);
            if (!obj(msg.state)) break;
          }
          const st = obj(msg.state) ?? msg;
          const m = normalizeMode(st.leadMode) ?? normalizeMode(st.controlMode);
          if (m) setControlMode(m);
          applyRemote({
            positionSec: timeOf(st),
            playing: typeof st.playing === 'boolean' ? st.playing : undefined,
            rate: num(st.rate),
            anchorMs: num(st.anchorServerMs) ?? num(st.anchorMs),
          });
          break;
        }
        case 'rv.play':
          applyRemote({ positionSec: timeOf(msg), playing: true, anchorMs: num(msg.anchorMs) });
          break;
        case 'rv.pause':
          applyRemote({ positionSec: timeOf(msg), playing: false });
          break;
        case 'rv.seek':
          applyRemote({ positionSec: timeOf(msg) });
          break;
        case 'rv.rate':
          applyRemote({ rate: num(msg.rate) });
          break;
        case 'rv.cmd': {
          const cmd = str(msg.cmd);
          if (cmd === 'play') applyRemote({ playing: true, positionSec: timeOf(msg) });
          else if (cmd === 'pause') applyRemote({ playing: false, positionSec: timeOf(msg) });
          else if (cmd === 'seek') applyRemote({ positionSec: timeOf(msg) });
          else if (cmd === 'rate') applyRemote({ rate: num(msg.rate) });
          break;
        }
        case 'rv.control':
        case 'rv.mode':
          break; // handled by the generic mode parse above
        case 'rv.stroke': {
          const s = normalizeStroke(msg.stroke, nameOf);
          if (!s) break;
          // Our own echo replaces the optimistic local stroke (the hub assigns the authoritative id).
          const localId = s.authorId === selfIdRef.current ? pendingStrokeIdsRef.current.shift() : undefined;
          setStrokes((prev) => {
            const base = localId ? prev.filter((x) => x.id !== localId) : prev;
            return base.some((x) => x.id === s.id) ? base.map((x) => (x.id === s.id ? s : x)) : [...base, s];
          });
          break;
        }
        case 'rv.undo': {
          const strokeId = str(msg.strokeId);
          const authorId = str(msg.authorId);
          setStrokes((prev) => {
            if (strokeId) return prev.filter((s) => s.id !== strokeId);
            if (!authorId) return prev;
            for (let i = prev.length - 1; i >= 0; i--) {
              if (prev[i].authorId === authorId) return [...prev.slice(0, i), ...prev.slice(i + 1)];
            }
            return prev;
          });
          break;
        }
        case 'rv.clear': {
          const authorId = str(msg.authorId);
          if (!authorId || msg.scope === 'all') setStrokes([]);
          else setStrokes((prev) => prev.filter((s) => s.authorId !== authorId));
          break;
        }
        case 'rv.tag': {
          const t = normalizeTag(msg.tag, nameOf);
          if (!t) break;
          const localId = t.authorId === selfIdRef.current ? pendingTagIdsRef.current.shift() : undefined;
          setTags((prev) => {
            const base = localId ? prev.filter((x) => x.id !== localId) : prev;
            return (base.some((x) => x.id === t.id) ? base.map((x) => (x.id === t.id ? t : x)) : [...base, t]).sort(
              (a, b) => a.timeSec - b.timeSec,
            );
          });
          break;
        }
        case 'rv.seekRequest': {
          const t = num(msg.timeSec);
          if (t !== undefined) setNotice({ tone: 'info', text: `${str(msg.by) ?? 'A viewer'} wants to go to ${formatClock(t)}.` });
          break;
        }
        case 'rv.error': {
          const code = str(msg.code);
          const message = str(msg.message) ?? code ?? 'Something went wrong in this room';
          // A rejected stroke/tag must not linger as optimistic local ink.
          if (code === 'invalid_request' && /stroke|points|tool/.test(message)) {
            const id = pendingStrokeIdsRef.current.shift();
            if (id) setStrokes((prev) => prev.filter((s) => s.id !== id));
          } else if (code === 'invalid_request' && /tag/.test(message)) {
            const id = pendingTagIdsRef.current.shift();
            if (id) setTags((prev) => prev.filter((x) => x.id !== id));
          }
          setNotice({ tone: 'error', text: message });
          break;
        }
        case 'rv.presence': {
          const p = normalizeParticipant(msg.participant);
          if (p) setParticipants((prev) => [...prev.filter((x) => x.id !== p.id), p]);
          break;
        }
        case 'rv.left': {
          const id = str(msg.participantId) ?? str(obj(msg.participant)?.id);
          if (id) setParticipants((prev) => prev.filter((x) => x.id !== id));
          break;
        }
        case 'rv.revoked':
        case 'rv.closed':
        case 'rv.ended': {
          endedRef.current = true;
          setStatus('ended');
          videoRef.current?.pause();
          const reason = str(msg.reason);
          setNotice({ tone: 'info', text: `The room is closed${reason ? ` (${reason})` : ''}.` });
          wsRef.current?.close(1000, 'room ended');
          break;
        }
        case 'error': {
          setNotice({ tone: 'error', text: str(msg.message) ?? str(msg.code) ?? 'Something went wrong in this room' });
          break;
        }
        default:
          break;
      }
    },
    [applyRemote, nameOf],
  );

  const handleMessageRef = useRef(handleMessage);
  handleMessageRef.current = handleMessage;

  useEffect(() => {
    if (!open || !wsUrl) return;
    let disposed = false;
    let attempt = 0;
    let retryTimer: number | null = null;

    const connect = () => {
      if (disposed || endedRef.current) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        setNotice({ tone: 'error', text: `The room could not be opened: ${errorText(err)}` });
        scheduleRetry();
        return;
      }
      wsRef.current = ws;
      ws.onopen = () => {
        attempt = 0;
        // First message is always auth; the token never travels in the URL.
        // Room-scoped review tickets (`rvt1.*`) authenticate as the member for this room only.
        const cred = authToken.startsWith('rvt1.') ? { reviewTicket: authToken } : { token: authToken };
        ws.send(JSON.stringify({ type: 'auth', t: 'auth', ...cred }));
        ws.send(JSON.stringify({ type: 'rv.join', t: 'rv.join', roomId, displayName }));
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        try {
          const parsed: unknown = JSON.parse(ev.data);
          const m = obj(parsed);
          if (m) handleMessageRef.current(m);
        } catch {
          /* ignore malformed frame */
        }
      };
      ws.onclose = (ev) => {
        if (wsRef.current === ws) wsRef.current = null;
        if (disposed) return;
        if (ev.code === WS_CLOSE_REVOKED || ev.code === WS_CLOSE_REVIEW_REVOKED) {
          endedRef.current = true;
          setStatus('ended');
          videoRef.current?.pause();
          setNotice({
            tone: 'info',
            text: ev.code === WS_CLOSE_REVIEW_REVOKED ? 'The room is closed.' : 'You no longer have access to this room.',
          });
          return;
        }
        if (endedRef.current) return;
        scheduleRetry();
      };
      ws.onerror = () => {
        /* onclose follows */
      };
    };

    const scheduleRetry = () => {
      if (disposed || endedRef.current) return;
      setStatus('reconnecting');
      const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** attempt) + Math.random() * 300;
      attempt++;
      retryTimer = window.setTimeout(connect, delay);
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.onclose = null;
        ws.onmessage = null;
        try {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'rv.leave', t: 'rv.leave', roomId }));
          ws.close(1000, 'closed');
        } catch {
          /* already closed */
        }
      }
    };
  }, [open, wsUrl, authToken, roomId, displayName]);

  // ---------- Playback ----------
  const readTime = () => videoRef.current?.currentTime ?? 0;

  const denyControl = useCallback(() => {
    setNotice({ tone: 'info', text: 'The host controls the video. Ask them to switch to shared control.' });
  }, []);

  const togglePlay = useCallback(() => {
    const el = videoRef.current;
    if (!el || status === 'ended') return;
    if (!canControl) return denyControl();
    const t = el.currentTime;
    if (el.paused) {
      void el.play().catch((err) => setNotice({ tone: 'error', text: `The video could not be played: ${errorText(err)}` }));
      send('rv.play', { timeSec: t, positionSec: t, anchorMs: Date.now() });
    } else {
      el.pause();
      send('rv.pause', { timeSec: t, positionSec: t });
    }
  }, [canControl, denyControl, send, status]);

  const flushSeek = useCallback(() => {
    if (seekTimerRef.current !== null) {
      window.clearTimeout(seekTimerRef.current);
      seekTimerRef.current = null;
    }
    const t = pendingSeekRef.current;
    if (t === null) return;
    pendingSeekRef.current = null;
    lastSeekSentRef.current = performance.now();
    send('rv.seek', { timeSec: t, positionSec: t });
  }, [send]);

  const seekTo = useCallback(
    (sec: number, opts: { emit?: boolean; immediate?: boolean } = {}) => {
      const el = videoRef.current;
      if (!el) return;
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : Math.max(sec, 0);
      const t = clamp(sec, 0, dur);
      try {
        el.currentTime = t;
      } catch {
        /* not seekable yet */
      }
      setCurrentSec(t);
      if (opts.emit === false || !canControl) return;
      pendingSeekRef.current = t;
      const since = performance.now() - lastSeekSentRef.current;
      if (opts.immediate || since >= SEEK_THROTTLE_MS) flushSeek();
      else if (seekTimerRef.current === null) seekTimerRef.current = window.setTimeout(flushSeek, SEEK_THROTTLE_MS - since);
    },
    [canControl, flushSeek],
  );

  const changeRate = (r: number) => {
    if (!canControl) return denyControl();
    const el = videoRef.current;
    if (el) el.playbackRate = r;
    setRate(r);
    send('rv.rate', { rate: r });
  };

  const changeMode = (m: ReviewControlMode) => {
    if (!isHost || m === controlMode) return;
    setControlMode(m);
    send('rv.control_mode', { mode: m });
  };

  // Smooth clock while playing.
  useEffect(() => {
    if (!open || !playing) return;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      if (now - last > 66) {
        last = now;
        setCurrentSec(readTime());
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [open, playing]);

  useEffect(
    () => () => {
      if (seekTimerRef.current !== null) window.clearTimeout(seekTimerRef.current);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  // ---------- Telestrator ----------
  useEffect(() => {
    if (!open) return;
    const stage = stageRef.current;
    if (!stage) return;
    const update = () => setStageSize({ w: stage.clientWidth, h: stage.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [open]);

  const [videoDims, setVideoDims] = useState({ w: 0, h: 0 });
  const rect = useMemo(
    () => contentRect(videoDims.w ? videoRef.current : null, stageSize.w, stageSize.h),
    [videoDims, stageSize],
  );

  const visibleStrokes = useMemo(() => {
    if (showAllStrokes) return strokes;
    return strokes.filter(
      (s) => currentSec >= s.timeSec - STROKE_WINDOW_BEFORE_SEC && currentSec <= s.timeSec + STROKE_WINDOW_AFTER_SEC,
    );
  }, [strokes, currentSec, showAllStrokes]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    for (const s of visibleStrokes) drawStroke(ctx, s, w, h);
    if (draftRef.current) drawStroke(ctx, draftRef.current, w, h);
  }, [rect, visibleStrokes, draftVersion]);

  const pointFromEvent = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: round4(clamp((e.clientX - r.left) / Math.max(1, r.width), 0, 1)),
      y: round4(clamp((e.clientY - r.top) / Math.max(1, r.height), 0, 1)),
    };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || status === 'ended') return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = pointFromEvent(e);
    draftRef.current = {
      id: makeId(),
      authorId: selfIdRef.current,
      authorName: displayName,
      color,
      tool,
      points: tool === 'pen' ? [p] : [p, p],
      timeSec: readTime(),
    };
    setDraftVersion((v) => v + 1);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const d = draftRef.current;
    if (!d) return;
    const p = pointFromEvent(e);
    if (d.tool === 'pen') {
      const last = d.points[d.points.length - 1];
      if (Math.hypot(p.x - last.x, p.y - last.y) < 0.002) return;
      if (d.points.length >= MAX_PEN_POINTS) return;
      d.points.push(p);
    } else {
      d.points = [d.points[0], p];
    }
    setDraftVersion((v) => v + 1);
  };

  const finishStroke = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const d = draftRef.current;
    if (!d) return;
    draftRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    const [a, b] = [d.points[0], d.points[d.points.length - 1]];
    const tiny = d.tool !== 'pen' && Math.hypot(b.x - a.x, b.y - a.y) < 0.005;
    if (tiny) {
      setDraftVersion((v) => v + 1);
      return;
    }
    setStrokes((prev) => [...prev, d]);
    pendingStrokeIdsRef.current.push(d.id);
    send('rv.stroke', {
      stroke: {
        id: d.id,
        authorName: d.authorName,
        color: d.color,
        tool: d.tool,
        points: d.points,
        timeSec: d.timeSec,
        mediaSec: d.timeSec,
      },
    });
  };

  const undo = useCallback(() => {
    const me = selfIdRef.current;
    let target: ReviewStroke | undefined;
    for (let i = strokes.length - 1; i >= 0; i--) {
      if (strokes[i].authorId === me) {
        target = strokes[i];
        break;
      }
    }
    if (!target) return;
    const id = target.id;
    setStrokes((prev) => prev.filter((s) => s.id !== id));
    send('rv.undo', { strokeId: id });
  }, [send, strokes]);

  const clearStrokes = () => {
    if (isHost) {
      setStrokes([]);
      send('rv.clear', { scope: 'all' });
    } else {
      const me = selfIdRef.current;
      setStrokes((prev) => prev.filter((s) => s.authorId !== me));
      send('rv.clear', { scope: 'mine' });
    }
  };

  // ---------- Tags ----------
  const addTag = (preset?: string) => {
    const label = (preset ?? tagInput).trim();
    if (!label || status === 'ended') return;
    const t = readTime();
    const tag: ReviewTag = { id: makeId(), authorId: selfIdRef.current, authorName: displayName, label, timeSec: t };
    setTags((prev) => [...prev, tag].sort((a, b) => a.timeSec - b.timeSec));
    pendingTagIdsRef.current.push(tag.id);
    send('rv.tag', { tag: { id: tag.id, label, timeSec: t, authorName: displayName }, id: tag.id, label, timeSec: t, mediaSec: t });
    if (preset === undefined) setTagInput('');
  };

  // ---------- Top bar actions ----------
  const copyLink = async () => {
    if (!shareUrl) return;
    try {
      await copyText(shareUrl);
      setCopied(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      setNotice({ tone: 'error', text: `It could not be copied: ${errorText(err)}` });
    }
  };

  const revoke = async () => {
    if (!onRevokeRoom || revoking) return;
    if (!revokeArmed) {
      setRevokeArmed(true);
      return;
    }
    setRevoking(true);
    try {
      await onRevokeRoom(roomId);
      endedRef.current = true;
      setStatus('ended');
      videoRef.current?.pause();
      setNotice({ tone: 'info', text: 'The room is closed. Guests are out.' });
    } catch (err) {
      setNotice({ tone: 'error', text: `The room could not be closed: ${errorText(err)}` });
    } finally {
      setRevoking(false);
      setRevokeArmed(false);
    }
  };

  // ---------- Keyboard ----------
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!revoking) onClose();
        return;
      }
      if (isTypingTarget(e.target)) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        undo();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, revoking, onClose, togglePlay, undo]);

  const focusTrapRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(open, focusTrapRef);

  if (!open) return null;

  // Roster always shows self, even before the server sends a list.
  const roster: Participant[] = participants.some((p) => p.id === selfId)
    ? participants
    : [{ id: selfId, name: displayName, color: hashColor(selfId), isHost }, ...participants];

  const badge: { label: string; color: string } =
    status === 'synced'
      ? { label: 'Synced', color: '#06d6a0' }
      : status === 'ended'
        ? { label: 'Room closed', color: '#ff6b6b' }
        : status === 'reconnecting'
          ? { label: 'Connecting again…', color: '#ffd166' }
          : { label: 'Connecting…', color: '#ffd166' };

  const pill = (bg: string): CSSProperties => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    padding: '3px 10px',
    borderRadius: 999,
    fontSize: 11,
    fontWeight: 700,
    background: bg,
    border: '1px solid var(--border)',
    whiteSpace: 'nowrap',
  });

  const dot = (c: string): CSSProperties => ({ width: 8, height: 8, borderRadius: '50%', background: c, flex: '0 0 auto' });

  const ended = status === 'ended';
  const safeDur = Math.max(0.1, durationSec);

  return (
    <div
      className="zf-modal-backdrop"
      ref={focusTrapRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Watch together: ${title}`}
      onClick={(e) => {
        if (e.target === e.currentTarget && !revoking) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        background: 'rgba(5, 7, 11, 0.82)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div
        style={{
          width: 'min(1280px, 96vw)',
          maxHeight: 'calc(94vh / var(--zf-zoom, 1))',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--surface-1)',
          border: '1px solid var(--border)',
          borderRadius: 12,
          overflow: 'hidden',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.65)',
        }}
      >
        {/* Top action bar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '12px 16px',
            borderBottom: '1px solid var(--border)',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ flex: '1 1 200px', minWidth: 180 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontWeight: 700, fontSize: 15 }}>{title}</span>
              <span role="status" aria-live="polite" style={pill('rgba(0,0,0,0.35)')}>
                <span style={dot(badge.color)} />
                {badge.label}
              </span>
            </div>
            <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
              Watch together · Space play/pause · Ctrl+Z undo · Esc close
              {driftSnaps > 0 ? ` · adjusted ${driftSnaps} time${driftSnaps === 1 ? '' : 's'}` : ''}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', maxWidth: '45%' }} aria-label="Participants">
            {roster.map((p) => (
              <span key={p.id} style={pill('rgba(255,255,255,0.04)')} title={p.isHost ? `${p.name} (host)` : p.name}>
                <span style={dot(p.color)} />
                {p.name}
                {p.id === selfId ? ' (you)' : ''}
                {p.isHost ? ' ★' : ''}
              </span>
            ))}
          </div>
          {shareUrl && (
            <button type="button" className="zf-btn" onClick={() => void copyLink()} title={shareUrl}>
              {copied ? 'Copied' : 'Copy link'}
            </button>
          )}
          {isHost && onRevokeRoom && (
            <button
              type="button"
              className="zf-btn zf-btn-danger"
              onClick={() => void revoke()}
              onBlur={() => setRevokeArmed(false)}
              disabled={revoking || ended}
            >
              {revoking ? 'Closing…' : revokeArmed ? 'Click again to close' : 'Close the room'}
            </button>
          )}
          <button type="button" className="zf-btn zf-btn-ghost" onClick={onClose} disabled={revoking} aria-label="Close">
            ✕
          </button>
        </div>

        <div style={{ display: 'flex', gap: 14, padding: 16, overflow: 'hidden', minHeight: 0, flex: 1 }}>
          {/* Main column */}
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto' }}>
            {/* Stage */}
            <div
              ref={stageRef}
              style={{
                position: 'relative',
                width: '100%',
                aspectRatio: '16 / 9',
                background: '#000',
                borderRadius: 8,
                overflow: 'hidden',
                flex: '0 0 auto',
              }}
            >
              <video
                ref={videoRef}
                src={mediaUrl}
                preload="auto"
                playsInline
                onLoadedMetadata={(e) => {
                  const el = e.currentTarget;
                  setDurationSec(Number.isFinite(el.duration) ? el.duration : 0);
                  setVideoDims({ w: el.videoWidth, h: el.videoHeight });
                  el.playbackRate = rate;
                  const pending = pendingRemoteRef.current;
                  pendingRemoteRef.current = null;
                  if (pending) applyRemote(pending);
                }}
                onDurationChange={(e) => {
                  const d = e.currentTarget.duration;
                  if (Number.isFinite(d)) setDurationSec(d);
                }}
                onPlay={() => setPlaying(true)}
                onPause={() => {
                  setPlaying(false);
                  setCurrentSec(readTime());
                }}
                onSeeked={() => setCurrentSec(readTime())}
                onTimeUpdate={() => {
                  if (!playing) setCurrentSec(readTime());
                }}
                onError={() => setNotice({ tone: 'error', text: 'The video could not be loaded.' })}
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
              />
              <canvas
                ref={canvasRef}
                aria-label="Drawing on the video"
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={finishStroke}
                onPointerCancel={finishStroke}
                style={{
                  position: 'absolute',
                  left: rect.left,
                  top: rect.top,
                  width: rect.width,
                  height: rect.height,
                  cursor: ended ? 'default' : 'crosshair',
                  touchAction: 'none',
                }}
              />
              {ended && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    background: 'rgba(0,0,0,0.55)',
                    color: '#fff',
                    fontWeight: 700,
                    fontSize: 18,
                  }}
                >
                  Room closed
                </div>
              )}
            </div>

            {/* Transport */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="zf-cta zf-cta-sm"
                onClick={togglePlay}
                disabled={ended || !canControl}
                aria-label={playing ? 'Pause' : 'Play'}
                title={canControl ? 'Space' : 'The host controls the video'}
              >
                {playing ? '❚❚ Pause' : '▶ Play'}
              </button>
              <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12, minWidth: 92 }}>
                {formatClock(currentSec)} / {formatClock(durationSec)}
              </span>
              <div style={{ position: 'relative', flex: '1 1 220px' }}>
                <input
                  type="range"
                  min={0}
                  max={safeDur}
                  step={0.01}
                  value={Math.min(currentSec, safeDur)}
                  disabled={ended || !canControl}
                  onChange={(e) => seekTo(Number(e.target.value))}
                  onPointerUp={flushSeek}
                  onKeyUp={flushSeek}
                  aria-label="Seek"
                  style={{ width: '100%', margin: '2px 0' }}
                />
                {durationSec > 0 &&
                  tags.map((t) => (
                    <span
                      key={t.id}
                      title={`${t.label} @ ${formatClock(t.timeSec)}`}
                      style={{
                        position: 'absolute',
                        left: `${clamp(t.timeSec / durationSec, 0, 1) * 100}%`,
                        top: -4,
                        width: 3,
                        height: 10,
                        borderRadius: 2,
                        background: colorOfParticipant(t.authorId),
                        pointerEvents: 'none',
                      }}
                    />
                  ))}
              </div>
              <div style={{ display: 'flex', gap: 4 }} role="radiogroup" aria-label="Playback speed">
                {SPEEDS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    role="radio"
                    aria-checked={rate === s}
                    className={`zf-filter-chip${rate === s ? ' active' : ''}`}
                    onClick={() => changeRate(s)}
                    disabled={ended || !canControl}
                  >
                    {s}x
                  </button>
                ))}
              </div>
              {isHost ? (
                <div style={{ display: 'flex', gap: 4 }} role="radiogroup" aria-label="Control mode">
                  {(
                    [
                      { value: 'host_leads', label: 'Host controls' },
                      { value: 'shared', label: 'Shared' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      role="radio"
                      aria-checked={controlMode === m.value}
                      className={`zf-filter-chip${controlMode === m.value ? ' active' : ''}`}
                      onClick={() => changeMode(m.value)}
                      disabled={ended}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              ) : (
                <span style={pill('rgba(255,255,255,0.04)')} title="Set by the host">
                  {controlMode === 'shared' ? 'Shared control' : 'Host controls'}
                </span>
              )}
            </div>

            {/* Telestrator toolbar */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', gap: 4 }} role="radiogroup" aria-label="Drawing tool">
                {TOOLS.map((t) => (
                  <button
                    key={t.value}
                    type="button"
                    role="radio"
                    aria-checked={tool === t.value}
                    className={`zf-filter-chip${tool === t.value ? ' active' : ''}`}
                    onClick={() => setTool(t.value)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 6 }} role="radiogroup" aria-label="Color">
                {SWATCHES.map((c) => (
                  <button
                    key={c}
                    type="button"
                    role="radio"
                    aria-checked={color === c}
                    aria-label={`Color ${c}`}
                    onClick={() => setColor(c)}
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: '50%',
                      background: c,
                      border: color === c ? '2px solid var(--ink, #fff)' : '2px solid transparent',
                      boxShadow: color === c ? `0 0 0 2px ${c}55` : 'none',
                      cursor: 'pointer',
                      padding: 0,
                    }}
                  />
                ))}
              </div>
              <button type="button" className="zf-btn zf-btn-ghost" onClick={undo} disabled={ended} title="Undo my last drawing (Ctrl+Z)">
                ↶ Undo
              </button>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                onClick={clearStrokes}
                disabled={ended}
                title={isHost ? 'Remove all drawings for everyone' : 'Remove my drawings'}
              >
                {isHost ? 'Clear all' : 'Clear mine'}
              </button>
              <button
                type="button"
                className={`zf-filter-chip${showAllStrokes ? ' active' : ''}`}
                aria-pressed={showAllStrokes}
                onClick={() => setShowAllStrokes((v) => !v)}
                title="Show every drawing, not only those near this spot"
              >
                Always show drawings
              </button>
              <span style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                {visibleStrokes.length}/{strokes.length} drawings shown
              </span>
            </div>

            {notice && (
              <div
                role={notice.tone === 'error' ? 'alert' : 'status'}
                style={{ fontSize: 12, color: notice.tone === 'error' ? 'var(--danger, #ff6b6b)' : 'var(--ink-muted)' }}
              >
                {notice.text}
              </div>
            )}
          </div>

          {/* Coach tags rail */}
          <div
            className="zf-bench-card"
            style={{
              width: 280,
              flex: '0 0 280px',
              padding: 10,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              minHeight: 0,
            }}
          >
            <strong style={{ fontSize: 13 }}>Notes ({tags.length})</strong>
            <div role="group" aria-label={`${gameTheme.name} quick notes`} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--ink-muted)' }}>
                <GameEmblem game={gameTheme.id} size={16} />
                {gameTheme.name} quick notes at {formatClock(currentSec)}
              </span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                {gameTheme.coachTagPresets.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => addTag(preset)}
                    disabled={ended}
                    title={`Drop "${preset}" tag at ${formatClock(currentSec)}`}
                    style={{
                      fontSize: 11,
                      fontWeight: 650,
                      padding: '3px 8px',
                      borderRadius: 999,
                      background: gameTheme.accentSoft,
                      border: `1px solid ${gameTheme.accent}66`,
                      color: gameTheme.accent,
                      cursor: ended ? 'default' : 'pointer',
                      opacity: ended ? 0.5 : 1,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    + {preset}
                  </button>
                ))}
              </div>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <input
                type="text"
                value={tagInput}
                maxLength={120}
                placeholder="e.g. Late rotate, missed trade"
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addTag();
                  }
                }}
                disabled={ended}
                aria-label="Note"
                style={{
                  background: 'rgba(0,0,0,0.3)',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                  color: 'var(--ink)',
                  padding: '6px 8px',
                  fontSize: 12,
                }}
              />
              <button type="button" className="zf-btn" onClick={() => addTag()} disabled={ended || !tagInput.trim()}>
                + Add a note at {formatClock(currentSec)}
              </button>
            </div>
            <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4, flex: 1, minHeight: 80 }}>
              {tags.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', padding: '8px 2px' }}>No notes yet.</div>
              ) : (
                tags.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => seekTo(t.timeSec, { immediate: true })}
                    title={canControl ? 'Everyone goes to this spot' : 'Only you go to this spot'}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'flex-start',
                      gap: 2,
                      textAlign: 'left',
                      background: Math.abs(currentSec - t.timeSec) < 1 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.2)',
                      border: '1px solid var(--border)',
                      borderLeft: `3px solid ${colorOfParticipant(t.authorId)}`,
                      borderRadius: 6,
                      color: 'var(--ink)',
                      padding: '6px 8px',
                      cursor: 'pointer',
                    }}
                  >
                    <span style={{ fontSize: 12, fontWeight: 600 }}>{t.label}</span>
                    <span style={{ fontSize: 11, color: 'var(--ink-muted)', fontVariantNumeric: 'tabular-nums' }}>
                      {formatClock(t.timeSec)} · {t.authorName}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
