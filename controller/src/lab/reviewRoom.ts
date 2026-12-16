import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord } from '../types.js';
import { ensureLabSchema } from './labDb.js';

export interface ReviewRoomStroke {
  kind: string;
  color: string;
  points: Array<{ x: number; y: number }>;
  author: string;
  at_sec: number;
}

export interface ReviewRoom {
  id: string;
  clip_id: string;
  match_id: string | null;
  title: string;
  host_name: string;
  access_token: string;
  playback_sec: number;
  playing: boolean;
  playback_rate: number;
  tunnel_url: string | null;
  strokes: ReviewRoomStroke[];
  updated_at: string;
}

const MAX_STROKES = 500;

function parseRoom(row: Record<string, unknown>): ReviewRoom {
  let strokes: ReviewRoomStroke[] = [];
  try {
    const parsed = JSON.parse(String(row.strokes_json ?? '[]'));
    strokes = Array.isArray(parsed) ? parsed : [];
  } catch {
    strokes = [];
  }
  return {
    id: String(row.id),
    clip_id: String(row.clip_id),
    match_id: row.match_id == null ? null : String(row.match_id),
    title: String(row.title),
    host_name: String(row.host_name),
    access_token: String(row.access_token),
    playback_sec: Number(row.playback_sec),
    playing: Number(row.playing) === 1,
    playback_rate: Number(row.playback_rate),
    tunnel_url: row.tunnel_url == null ? null : String(row.tunnel_url),
    strokes,
    updated_at: String(row.updated_at),
  };
}

export function createReviewRoom(
  db: ZeroFrameDB,
  input: { clip_id: string; match_id?: string | null; title?: string; host_name?: string; tunnel_url?: string | null },
): ReviewRoom {
  const raw = ensureLabSchema(db);
  if (!input.clip_id) throw new Error('clip_id is required');
  const id = `room_${randomUUID()}`;
  const token = randomBytes(24).toString('hex');
  const now = new Date().toISOString();
  raw
    .prepare(
      `INSERT INTO lab_review_rooms (id, clip_id, match_id, title, host_name, access_token, playback_sec, playing, playback_rate, tunnel_url, strokes_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1.0, ?, '[]', ?)`,
    )
    .run(id, input.clip_id, input.match_id ?? null, (input.title || 'Review Room').slice(0, 120), (input.host_name || 'Host').slice(0, 40), token, input.tunnel_url ?? null, now);
  return getReviewRoom(db, id)!;
}

export function getReviewRoom(db: ZeroFrameDB, id: string): ReviewRoom | null {
  const raw = ensureLabSchema(db);
  const row = raw.prepare(`SELECT * FROM lab_review_rooms WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  return row ? parseRoom(row) : null;
}

export function listReviewRooms(db: ZeroFrameDB, clipId?: string): ReviewRoom[] {
  const raw = ensureLabSchema(db);
  const rows = (clipId
    ? raw.prepare(`SELECT * FROM lab_review_rooms WHERE clip_id = ? ORDER BY updated_at DESC`).all(clipId)
    : raw.prepare(`SELECT * FROM lab_review_rooms ORDER BY updated_at DESC LIMIT 100`).all()) as Record<string, unknown>[];
  return rows.map(parseRoom);
}

/** Constant-time access-token check. */
export function verifyRoomToken(room: ReviewRoom, token: unknown): boolean {
  if (typeof token !== 'string' || token.length === 0) return false;
  const a = Buffer.from(room.access_token);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Revokes the current token by rotating it; old watch links stop working immediately. */
export function revokeRoomToken(db: ZeroFrameDB, id: string): ReviewRoom | null {
  const raw = ensureLabSchema(db);
  const token = randomBytes(24).toString('hex');
  const res = raw.prepare(`UPDATE lab_review_rooms SET access_token = ?, updated_at = ? WHERE id = ?`).run(token, new Date().toISOString(), id);
  return Number(res.changes) > 0 ? getReviewRoom(db, id) : null;
}

export function syncReviewRoom(
  db: ZeroFrameDB,
  id: string,
  state: { playbackSec?: number; playing?: boolean; playbackRate?: number },
): ReviewRoom | null {
  const raw = ensureLabSchema(db);
  const room = getReviewRoom(db, id);
  if (!room) return null;
  const sec = Number.isFinite(Number(state.playbackSec)) && state.playbackSec !== undefined ? Math.max(0, Number(state.playbackSec)) : room.playback_sec;
  const playing = typeof state.playing === 'boolean' ? state.playing : room.playing;
  const rate =
    state.playbackRate !== undefined && Number.isFinite(Number(state.playbackRate))
      ? Math.min(4, Math.max(0.25, Number(state.playbackRate)))
      : room.playback_rate;
  raw
    .prepare(`UPDATE lab_review_rooms SET playback_sec = ?, playing = ?, playback_rate = ?, updated_at = ? WHERE id = ?`)
    .run(sec, playing ? 1 : 0, rate, new Date().toISOString(), id);
  return getReviewRoom(db, id);
}

export function appendRoomStroke(
  db: ZeroFrameDB,
  id: string,
  stroke: { kind?: string; color?: string; points: Array<{ x: unknown; y: unknown }>; author?: string; at_sec?: number },
): { room: ReviewRoom; stroke: ReviewRoomStroke } | null {
  const raw = ensureLabSchema(db);
  const room = getReviewRoom(db, id);
  if (!room) return null;
  const clean = (p: { x: unknown; y: unknown }) => ({
    x: Math.min(1, Math.max(0, Number(p.x) || 0)),
    y: Math.min(1, Math.max(0, Number(p.y) || 0)),
  });
  const points = (Array.isArray(stroke.points) ? stroke.points : []).slice(0, 2000).map(clean);
  if (points.length === 0) throw new Error('stroke requires at least one point');
  const entry: ReviewRoomStroke = {
    kind: stroke.kind || 'stroke',
    color: stroke.color && /^#[0-9a-fA-F]{3,8}$/.test(stroke.color) ? stroke.color : '#ff4655',
    points,
    author: String(stroke.author ?? 'Guest').slice(0, 40),
    at_sec: Number.isFinite(Number(stroke.at_sec)) ? Number(stroke.at_sec) : room.playback_sec,
  };
  const strokes = [...room.strokes, entry].slice(-MAX_STROKES);
  raw
    .prepare(`UPDATE lab_review_rooms SET strokes_json = ?, updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(strokes), new Date().toISOString(), id);
  return { room: getReviewRoom(db, id)!, stroke: entry };
}

/** Public view of a room: never leaks the access token via SSE payloads. */
export function publicRoomState(room: ReviewRoom) {
  return {
    id: room.id,
    clip_id: room.clip_id,
    playbackSec: room.playback_sec,
    playing: room.playing,
    playbackRate: room.playback_rate,
    updated_at: room.updated_at,
  };
}

/** Redacted room metadata for list/sync responses: never exposes live access_token. */
export function sanitizeRoomForList(room: ReviewRoom): Omit<ReviewRoom, 'access_token'> & { has_token: boolean } {
  const { access_token, ...rest } = room;
  return { ...rest, has_token: access_token.length > 0 };
}

/**
 * Zero-re-encode fMP4 HLS remux plan. Stream-copies video + audio (`-c copy`) into CMAF segments,
 * so a watch-party viewer can scrub the VOD without any transcoding cost on the gaming PC.
 */
export function buildHlsRemuxFfmpegArgs(inputPath: string, outDir: string, opts: { segmentSec?: number } = {}): string[] {
  const seg = Math.max(1, Math.round(opts.segmentSec ?? 4));
  const sep = outDir.includes('\\') ? '\\' : '/';
  const base = outDir.replace(/[\\/]+$/, '');
  return [
    '-hide_banner',
    '-y',
    '-i',
    inputPath,
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-c',
    'copy',
    '-f',
    'hls',
    '-hls_segment_type',
    'fmp4',
    '-hls_time',
    String(seg),
    '-hls_playlist_type',
    'vod',
    '-hls_fmp4_init_filename',
    'init.mp4',
    '-hls_segment_filename',
    `${base}${sep}seg_%05d.m4s`,
    `${base}${sep}index.m3u8`,
  ];
}

/** Local-only notice: main controller is strictly loopback-bound and must never be tunnelled with Host rewriting. */
export function buildTunnelInstructions(port = 4410): {
  remote_enabled: false;
  port: number;
  tailscale: string;
  cloudflared: string;
  note: string;
} {
  const p = Math.max(1, Math.min(65535, Math.floor(port)));
  return {
    remote_enabled: false,
    port: p,
    tailscale: '',
    cloudflared: '',
    note: `Local preview only on 127.0.0.1:${p}. ZeroFrame's main controller enforces strict loopback Host validation and must NOT be exposed through a reverse proxy or tunnel (rewriting Host would expose local controller routes). Remote Watch Party requires a dedicated isolated viewer listener.`,
  };
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Embeds JSON safely inside a <script> block. */
function jsonForScript(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** Self-contained zero-install Watch Party viewer: synced <video>, SSE sync, transparent <canvas> telestrator. */
export function renderReviewRoomViewerHtml(room: ReviewRoom, clip: Pick<ClipRecord, 'id' | 'title'>): string {
  const boot = {
    roomId: room.id,
    token: room.access_token,
    clipId: clip.id,
    state: publicRoomState(room),
    strokes: room.strokes,
  };
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(room.title)} — ZeroFrame Watch Party</title>
<style>
html,body{margin:0;background:#000;color:#e8e8ea;font:14px system-ui,sans-serif;height:100%}
header{display:flex;gap:12px;align-items:center;padding:10px 16px;background:#0a0a0c;border-bottom:1px solid #1d1d22}
h1{font-size:15px;margin:0;font-weight:600}.sub{color:#8a8a94}.dot{width:8px;height:8px;border-radius:50%;background:#555}.dot.live{background:#3ddc84}
#stage{position:relative;max-width:1280px;margin:12px auto;background:#000}
video{display:block;width:100%;background:#000}
canvas{position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:crosshair}
.bar{max-width:1280px;margin:0 auto;padding:0 12px;display:flex;gap:8px;align-items:center}
button,input{background:#141418;color:#e8e8ea;border:1px solid #2a2a31;border-radius:6px;padding:6px 10px}
</style></head><body>
<header><span class="dot" id="dot"></span><h1>${esc(room.title)}</h1><span class="sub">${esc(clip.title)} · hosted by ${esc(room.host_name)}</span></header>
<div id="stage"><video id="v" controls playsinline preload="auto" src="/api/clips/${encodeURIComponent(clip.id)}/stream"></video><canvas id="c"></canvas></div>
<div class="bar"><input type="color" id="color" value="#ff4655"><button id="clear">Hide drawings</button><span class="sub" id="status">Connecting…</span></div>
<script>
(function(){
var BOOT=${jsonForScript(boot)};
var v=document.getElementById('v'),c=document.getElementById('c'),ctx=c.getContext('2d');
var CID=Math.random().toString(36).slice(2),strokes=BOOT.strokes.slice(),hidden=false,drawing=null,applying=false;
function fit(){c.width=v.clientWidth;c.height=v.clientHeight;redraw();}
function paint(s){var p=s.points;if(!p.length)return;ctx.strokeStyle=s.color;ctx.fillStyle=s.color;ctx.lineWidth=3;ctx.lineCap='round';ctx.lineJoin='round';
 var W=c.width,H=c.height;
 if(s.kind==='arrow'&&p.length>=2){var a=p[0],b=p[p.length-1];ctx.beginPath();ctx.moveTo(a.x*W,a.y*H);ctx.lineTo(b.x*W,b.y*H);ctx.stroke();
  var ang=Math.atan2((b.y-a.y)*H,(b.x-a.x)*W);ctx.beginPath();ctx.moveTo(b.x*W,b.y*H);ctx.lineTo(b.x*W-14*Math.cos(ang-0.4),b.y*H-14*Math.sin(ang-0.4));ctx.lineTo(b.x*W-14*Math.cos(ang+0.4),b.y*H-14*Math.sin(ang+0.4));ctx.closePath();ctx.fill();return;}
 ctx.beginPath();ctx.moveTo(p[0].x*W,p[0].y*H);for(var i=1;i<p.length;i++)ctx.lineTo(p[i].x*W,p[i].y*H);if(p.length===1)ctx.lineTo(p[0].x*W+0.1,p[0].y*H);ctx.stroke();}
function redraw(){ctx.clearRect(0,0,c.width,c.height);if(hidden)return;strokes.forEach(paint);if(drawing)paint(drawing);}
function pt(e){var r=c.getBoundingClientRect();return{x:Math.min(1,Math.max(0,(e.clientX-r.left)/r.width)),y:Math.min(1,Math.max(0,(e.clientY-r.top)/r.height))};}
c.addEventListener('pointerdown',function(e){c.setPointerCapture(e.pointerId);drawing={kind:'stroke',color:document.getElementById('color').value,points:[pt(e)]};});
c.addEventListener('pointermove',function(e){if(!drawing)return;drawing.points.push(pt(e));redraw();});
c.addEventListener('pointerup',function(){if(!drawing)return;var s=drawing;drawing=null;s.author='Viewer';s.client_id=CID;s.at_sec=v.currentTime;strokes.push(s);redraw();
 fetch('/api/lab/review-room/'+BOOT.roomId+'/stroke?token='+encodeURIComponent(BOOT.token),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(s)}).catch(function(){});});
document.getElementById('clear').onclick=function(){hidden=!hidden;this.textContent=hidden?'Show drawings':'Hide drawings';redraw();};
function applyState(s){applying=true;v.playbackRate=s.playbackRate||1;
 if(Math.abs(v.currentTime-s.playbackSec)>0.75)v.currentTime=s.playbackSec;
 if(s.playing){v.play().catch(function(){});}else{v.pause();}
 setTimeout(function(){applying=false;},100);}
window.addEventListener('resize',fit);v.addEventListener('loadedmetadata',function(){fit();applyState(BOOT.state);});fit();
try{var es=new EventSource('/api/events');
 es.addEventListener('connected',function(){document.getElementById('dot').className='dot live';document.getElementById('status').textContent='Live sync connected';});
 es.addEventListener('review_room.sync',function(e){var d=JSON.parse(e.data);if(d.id===BOOT.roomId)applyState(d);});
 es.addEventListener('review_room.stroke',function(e){var d=JSON.parse(e.data);if(d.room_id===BOOT.roomId&&d.stroke&&d.client_id!==CID){strokes.push(d.stroke);redraw();}});
 es.onerror=function(){document.getElementById('dot').className='dot';document.getElementById('status').textContent='Reconnecting…';};
}catch(err){document.getElementById('status').textContent='Live sync unavailable';}
})();
</script></body></html>`;
}
