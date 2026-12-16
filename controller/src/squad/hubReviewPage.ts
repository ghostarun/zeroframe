// ZeroFrame Squad Hub — Phase 3 browser Review Room page (`/s/review/:roomToken`).
// Self-contained HTML: no CDN, no external assets. Synced <video> + multi-user telestrator canvas,
// shared coach tags and a WebSocket client that authenticates with its FIRST MESSAGE (the room token
// never appears in the WebSocket URL).
//
// Security model:
//  - Every server-supplied string rendered into markup goes through escapeHtml().
//  - Dynamic data (title, token, strokes, tags) lives in a non-executable
//    `<script type="application/json">` block serialized with safeJsonForHtml() (`<` -> < etc).
//  - The single executable inline script is STATIC, so REVIEW_PAGE_CSP can pin it by sha256 hash
//    instead of allowing 'unsafe-inline' scripts.
//  - Client code renders user text with textContent only (never innerHTML).
import crypto from 'node:crypto';
import { escapeHtml } from './hubSharePage.js';

export { escapeHtml };

export type ReviewControlMode = 'host_leads' | 'shared';

export type ReviewPageOptions = {
  roomId: string;
  roomToken: string;
  title: string;
  mediaUrl: string;
  controlMode: 'host_leads' | 'shared';
  initialStrokes?: unknown[];
  initialTags?: unknown[];
  hubName?: string;
};

/** Drift beyond this many milliseconds between local and remote playhead triggers an auto-snap. */
export const REVIEW_DRIFT_SNAP_MS = 250;

const LS_RE = new RegExp(String.fromCharCode(0x2028), 'g');
const PS_RE = new RegExp(String.fromCharCode(0x2029), 'g');

/** JSON that is safe to embed inside an HTML `<script>` element (cannot break out or open comments). */
export function safeJsonForHtml(value: unknown): string {
  return (JSON.stringify(value ?? null) ?? 'null')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(LS_RE, '\\u2028')
    .replace(PS_RE, '\\u2029');
}

const STYLE = `
:root{color-scheme:dark;--bg:#0b0d12;--panel:#121621;--line:#252c3e;--fg:#e6e8ee;--mute:#8b93a7;--acc:#ff6b5a}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{display:flex;align-items:center;gap:10px;padding:12px 18px;border-bottom:1px solid var(--line);flex-wrap:wrap}
header h1{font-size:16px;margin:0;word-break:break-word;flex:1;min-width:160px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--acc)}
.hub{color:var(--mute);font-size:12px;letter-spacing:.04em;text-transform:uppercase}
.badge{padding:3px 9px;border-radius:999px;font-size:12px;border:1px solid var(--line);background:#1b2030}
.badge.host_leads{color:#ffcf6b;border-color:#5a4a20}
.badge.shared{color:#7be0a5;border-color:#245a3c}
.conn{font-size:12px;color:var(--mute)}
.conn.ok{color:#7be0a5}.conn.bad{color:#ff8a7a}
.pills{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.pill{padding:2px 8px;border-radius:999px;background:#1b2030;border:1px solid var(--line);font-size:12px;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.layout{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:16px;padding:16px 18px}
@media (max-width:900px){.layout{grid-template-columns:1fr}}
.stage{position:relative;background:#000;border-radius:10px;overflow:hidden;aspect-ratio:16/9}
.stage video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000}
.stage canvas{position:absolute;inset:0;width:100%;height:100%;cursor:crosshair;touch-action:none}
.bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
button,select,input{font:inherit;color:var(--fg);background:#1b2030;border:1px solid var(--line);border-radius:7px;padding:6px 10px}
button:hover{background:#242b40}
button.on{outline:2px solid var(--acc);outline-offset:-2px}
button:disabled,select:disabled,input:disabled{opacity:.45;cursor:not-allowed}
.swatch{width:24px;height:24px;padding:0;border-radius:50%}
#seek{flex:1;min-width:160px;padding:0}
.time{font-variant-numeric:tabular-nums;color:var(--mute);min-width:96px;text-align:center}
aside{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;display:flex;flex-direction:column;min-height:300px}
aside h2{font-size:13px;margin:0 0 8px;color:var(--mute);text-transform:uppercase;letter-spacing:.05em}
#tags{list-style:none;margin:0;padding:0;overflow:auto;flex:1;max-height:60vh}
#tags li{display:flex;gap:8px;padding:7px 6px;border-radius:6px;cursor:pointer;align-items:baseline}
#tags li:hover{background:#1b2030}
#tags .ts{color:var(--acc);font-variant-numeric:tabular-nums;flex:none}
#tags .tx{word-break:break-word}
#tags .by{color:var(--mute);font-size:11px;margin-left:auto;flex:none}
form.add{display:flex;gap:6px;margin-top:10px}
form.add input{flex:1;min-width:0}
.ended{display:none;position:fixed;inset:0;background:rgba(5,6,10,.86);align-items:center;justify-content:center;z-index:10;text-align:center;padding:24px}
.ended.show{display:flex}
.ended div{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:28px 32px;max-width:420px}
.ended h2{margin:0 0 6px;font-size:20px}
.ended p{margin:0;color:var(--mute)}
.note{color:var(--mute);font-size:12px;margin-top:6px;min-height:1em}
`;

/**
 * Static client script (never interpolated, so its CSP hash is constant).
 * Reads its configuration from `#rv-config` (application/json).
 */
const CLIENT_SCRIPT = `
(function(){
'use strict';
var DRIFT_SNAP_MS = ${REVIEW_DRIFT_SNAP_MS};
var cfgEl = document.getElementById('rv-config');
var CFG = {};
try { CFG = JSON.parse(cfgEl ? cfgEl.textContent : '{}') || {}; } catch (e) { CFG = {}; }
if (cfgEl && cfgEl.parentNode) cfgEl.parentNode.removeChild(cfgEl);

var $ = function(id){ return document.getElementById(id); };
var video = $('rv-video'), canvas = $('rv-canvas'), ctx = canvas.getContext('2d');
var seek = $('seek'), timeEl = $('time'), playBtn = $('play'), rateSel = $('rate');
var modeBadge = $('mode'), countEl = $('count'), pillsEl = $('pills'), connEl = $('conn');
var tagsEl = $('tags'), tagForm = $('tag-form'), tagInput = $('tag-input'), noteEl = $('note');

var state = {
  controlMode: CFG.controlMode === 'host_leads' ? 'host_leads' : 'shared',
  isHost: false,
  tool: 'pen',
  color: '#ff4d4d',
  strokes: [],
  tags: [],
  ended: false,
  applyingRemote: 0,
  myId: '',
  pending: [],
  lastRemote: null
};

function fmt(t){
  t = Math.max(0, Number(t) || 0);
  var m = Math.floor(t / 60), s = Math.floor(t % 60), d = Math.floor((t * 10) % 10);
  return m + ':' + (s < 10 ? '0' : '') + s + '.' + d;
}
function clampNum(x, lo, hi, dflt){ x = Number(x); return isFinite(x) ? Math.min(hi, Math.max(lo, x)) : dflt; }
function canControl(){ return state.controlMode === 'shared' || state.isHost; }
function note(msg){ noteEl.textContent = msg || ''; }

/* ---------------- WebSocket (auth via FIRST MESSAGE; token never in URL) ---------------- */
var ws = null, retry = 0, authed = false;
var displayName = '';
try { displayName = (localStorage.getItem('zf.review.name') || '').slice(0, 32); } catch (e) {}
if (!displayName) displayName = 'Viewer-' + Math.floor(Math.random() * 9000 + 1000);

function send(obj){
  if (!ws || ws.readyState !== 1 || !authed || state.ended) return;
  try { ws.send(JSON.stringify(obj)); } catch (e) {}
}
function connect(){
  if (state.ended) return;
  var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/hub/ws';
  ws = new WebSocket(url);
  connEl.textContent = 'connecting…'; connEl.className = 'conn';
  ws.onopen = function(){
    retry = 0;
    ws.send(JSON.stringify({ type: 'auth', roomToken: CFG.roomToken, displayName: displayName }));
  };
  ws.onmessage = function(ev){
    var msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg && typeof msg === 'object') handle(msg);
  };
  ws.onclose = function(ev){
    authed = false;
    if (ev.code === 4003) { endRoom(); return; }
    if (state.ended) return;
    connEl.textContent = 'reconnecting…'; connEl.className = 'conn bad';
    retry = Math.min(retry + 1, 6);
    setTimeout(connect, 500 * Math.pow(2, retry - 1));
  };
  ws.onerror = function(){};
}

function endRoom(){
  state.ended = true;
  try { video.pause(); } catch (e) {}
  $('ended').className = 'ended show';
  connEl.textContent = 'ended'; connEl.className = 'conn bad';
  try { if (ws && ws.readyState <= 1) ws.close(1000); } catch (e) {}
}

/* ---------------- Remote playback sync with >250 ms drift auto-snap ---------------- */
/* Server frames: rv.state { state: { playing, timeSec, rate, updatedAtMs, controlMode } } (timeSec is live at send). */
function remote(fn){ state.applyingRemote++; try { fn(); } finally { setTimeout(function(){ state.applyingRemote = Math.max(0, state.applyingRemote - 1); }, 60); } }
function remoteNow(){
  var lr = state.lastRemote;
  if (!lr) return null;
  return lr.playing ? lr.timeSec + ((Date.now() - lr.at) / 1000) * lr.rate : lr.timeSec;
}
function snapIfDrifted(t){
  if (t == null || !isFinite(t)) return false;
  var driftMs = Math.abs(video.currentTime - t) * 1000;
  if (driftMs > DRIFT_SNAP_MS) { video.currentTime = t; return true; }
  return false;
}
function applyState(st){
  if (!st || typeof st !== 'object') return;
  remote(function(){
    if (st.controlMode) applyMode(st.controlMode);
    if (st.rate != null) applyRate(st.rate);
    var t = Number(st.timeSec);
    if (isFinite(t)) {
      t = Math.max(0, t);
      state.lastRemote = { playing: st.playing === true, timeSec: t, rate: Number(st.rate) || 1, at: Date.now() };
      snapIfDrifted(t);
    }
    if (st.playing === false && !video.paused) video.pause();
    if (st.playing === true && video.paused) video.play().catch(function(){ note('Click Play to join playback.'); });
  });
}
function applyRate(r){
  r = clampNum(r, 0.25, 2, 1);
  if (video.playbackRate !== r) video.playbackRate = r;
  rateSel.value = String(r);
}
function applyMode(m){
  if (m !== 'host_leads' && m !== 'shared') return;
  state.controlMode = m;
  modeBadge.textContent = m === 'host_leads' ? 'Host Leads' : 'Shared';
  modeBadge.className = 'badge ' + m;
  var lock = !canControl();
  playBtn.disabled = lock; rateSel.disabled = lock;
  note(lock ? 'Host leads playback — click a tag to request a seek.' : '');
}
function applyParticipants(list){
  if (!Array.isArray(list)) return;
  countEl.textContent = String(list.length);
  pillsEl.textContent = '';
  list.slice(0, 12).forEach(function(p){
    var s = document.createElement('span');
    s.className = 'pill';
    var name = p && typeof p === 'object' ? (p.displayName || p.name || 'guest') : String(p);
    s.textContent = String(name).slice(0, 32) + (p && p.isHost ? ' ★' : '');
    pillsEl.appendChild(s);
  });
}

function dropPending(){
  var id = state.pending.shift();
  if (!id) return;
  for (var i = state.strokes.length - 1; i >= 0; i--) if (state.strokes[i].id === id) { state.strokes.splice(i, 1); break; }
}
function handle(msg){
  var type = typeof msg.type === 'string' ? msg.type : msg.t;
  switch (type) {
    case 'rv.joined':
      authed = true;
      connEl.textContent = 'live'; connEl.className = 'conn ok';
      if (msg.you && typeof msg.you === 'object') {
        state.myId = String(msg.you.id || '');
        state.isHost = msg.you.isHost === true;
      }
      state.pending = [];
      applyMode((msg.state && msg.state.controlMode) || (msg.room && msg.room.controlMode) || state.controlMode);
      if (Array.isArray(msg.participants)) applyParticipants(msg.participants);
      if (Array.isArray(msg.strokes)) { state.strokes = msg.strokes.filter(validStroke); redraw(); }
      if (Array.isArray(msg.tags)) { state.tags = msg.tags.filter(validTag); renderTags(); }
      applyState(msg.state);
      break;
    case 'error':
      if (msg.code === 'unauthorized') endRoom(); else note(String(msg.message || 'Connection error').slice(0, 120));
      break;
    case 'rv.revoked':
      endRoom();
      break;
    case 'rv.error':
      if (msg.code === 'not_found' && /room/.test(String(msg.message))) { endRoom(); break; }
      if (msg.code === 'invalid_request' && /stroke|points|tool/.test(String(msg.message))) { dropPending(); redraw(); }
      note(String(msg.message || msg.code || 'Request rejected').slice(0, 120));
      break;
    case 'rv.state':
      applyState(msg.state);
      break;
    case 'rv.participants':
      applyParticipants(msg.participants);
      break;
    case 'rv.stroke':
      if (!validStroke(msg.stroke)) break;
      if (msg.stroke.authorId === state.myId) dropPending();
      state.strokes.push(msg.stroke); redraw();
      break;
    case 'rv.undo':
      undoStroke(msg.strokeId);
      break;
    case 'rv.clear':
      if (msg.authorId) state.strokes = state.strokes.filter(function(s){ return s.authorId !== msg.authorId; });
      else { state.strokes = []; state.pending = []; }
      redraw();
      break;
    case 'rv.tag':
      if (validTag(msg.tag)) { state.tags.push(msg.tag); renderTags(); }
      break;
    case 'rv.seekRequest':
      if (state.isHost && isFinite(Number(msg.timeSec))) note(String(msg.by || 'Someone').slice(0, 32) + ' requested ' + fmt(msg.timeSec));
      break;
  }
}

/* ---------------- Local playback controls ---------------- */
/* Skips events that merely echo the last applied remote state (prevents feedback loops between clients). */
function isEcho(type){
  var lr = state.lastRemote;
  if (!lr) return false;
  var near = Math.abs(video.currentTime - remoteNow()) * 1000 <= DRIFT_SNAP_MS;
  if (type === 'rv.play') return lr.playing && near;
  if (type === 'rv.pause') return !lr.playing && near;
  if (type === 'rv.seek') return near;
  if (type === 'rv.rate') return lr.rate === video.playbackRate;
  return false;
}
function localEvent(type){
  if (state.applyingRemote) return;
  if (!canControl() || isEcho(type)) return;
  var o = { type: type, timeSec: Math.round(video.currentTime * 1000) / 1000 };
  if (type === 'rv.rate') o.rate = video.playbackRate;
  send(o);
}
playBtn.onclick = function(){
  if (!canControl()) return;
  if (video.paused) video.play().catch(function(){}); else video.pause();
};
video.addEventListener('play', function(){ playBtn.textContent = 'Pause'; localEvent('rv.play'); });
video.addEventListener('pause', function(){ playBtn.textContent = 'Play'; localEvent('rv.pause'); });
video.addEventListener('seeked', function(){ localEvent('rv.seek'); });
video.addEventListener('ratechange', function(){ localEvent('rv.rate'); });
video.addEventListener('loadedmetadata', function(){ seek.max = String(video.duration || 0); resize(); });
video.addEventListener('timeupdate', function(){
  if (!seeking) seek.value = String(video.currentTime);
  timeEl.textContent = fmt(video.currentTime) + ' / ' + fmt(video.duration);
});
var seeking = false;
seek.addEventListener('input', function(){ seeking = true; timeEl.textContent = fmt(seek.value) + ' / ' + fmt(video.duration); });
seek.addEventListener('change', function(){
  seeking = false;
  var t = Number(seek.value);
  if (canControl()) video.currentTime = t;
  else { send({ type: 'rv.seekRequest', timeSec: t }); seek.value = String(video.currentTime); note('Seek requested from host.'); }
});
rateSel.addEventListener('change', function(){
  if (!canControl()) { rateSel.value = String(video.playbackRate); return; }
  video.playbackRate = clampNum(rateSel.value, 0.25, 1.5, 1);
});
function seekTo(t){
  t = Math.max(0, Number(t) || 0);
  if (canControl()) video.currentTime = t;
  else { send({ type: 'rv.seekRequest', timeSec: t }); note('Seek to ' + fmt(t) + ' requested from host.'); }
}

/* ---------------- Telestrator (normalized 0..1 coords so every screen size agrees) ---------------- */
/* Wire shapes (hubRealtime): stroke { id, authorId, authorName, color, tool, points: [{x,y}], timeSec };
   tag { id, authorId, authorName, label, timeSec }. */
var TOOLS = { pen: 1, arrow: 1, circle: 1 };
var MAX_POINTS = 512;
function validPoint(p){ return !!p && typeof p === 'object' && isFinite(Number(p.x)) && isFinite(Number(p.y)); }
function validStroke(s){
  return !!s && typeof s === 'object' && TOOLS[s.tool] === 1 && Array.isArray(s.points) && s.points.length >= 1 && s.points.length <= MAX_POINTS
    && s.points.every(validPoint) && typeof s.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(s.color);
}
function validTag(t){ return !!t && typeof t === 'object' && isFinite(Number(t.timeSec)) && typeof t.label === 'string'; }
function resize(){
  var r = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(r.width * dpr));
  canvas.height = Math.max(1, Math.round(r.height * dpr));
  redraw();
}
window.addEventListener('resize', resize);
function px(p){ return [clampNum(p.x, 0, 1, 0) * canvas.width, clampNum(p.y, 0, 1, 0) * canvas.height]; }
function drawStroke(s){
  var pts = s.points; if (!pts.length) return;
  ctx.strokeStyle = s.color; ctx.fillStyle = s.color;
  ctx.lineWidth = Math.max(2, canvas.width / 320); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  var a = px(pts[0]), b = px(pts[pts.length - 1]);
  ctx.beginPath();
  if (s.tool === 'pen') {
    ctx.moveTo(a[0], a[1]);
    for (var i = 1; i < pts.length; i++) { var q = px(pts[i]); ctx.lineTo(q[0], q[1]); }
    ctx.stroke();
  } else if (s.tool === 'circle') {
    var rx = Math.abs(b[0] - a[0]) / 2, ry = Math.abs(b[1] - a[1]) / 2;
    ctx.ellipse((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, Math.max(1, rx), Math.max(1, ry), 0, 0, Math.PI * 2);
    ctx.stroke();
  } else {
    ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
    var ang = Math.atan2(b[1] - a[1], b[0] - a[0]), head = ctx.lineWidth * 5;
    ctx.beginPath(); ctx.moveTo(b[0], b[1]);
    ctx.lineTo(b[0] - head * Math.cos(ang - 0.45), b[1] - head * Math.sin(ang - 0.45));
    ctx.lineTo(b[0] - head * Math.cos(ang + 0.45), b[1] - head * Math.sin(ang + 0.45));
    ctx.closePath(); ctx.fill();
  }
}
function redraw(){
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (var i = 0; i < state.strokes.length; i++) drawStroke(state.strokes[i]);
  if (drawing) drawStroke(drawing);
}
var drawing = null;
function norm(ev){
  var r = canvas.getBoundingClientRect();
  return { x: Math.round(clampNum((ev.clientX - r.left) / r.width, 0, 1, 0) * 10000) / 10000,
           y: Math.round(clampNum((ev.clientY - r.top) / r.height, 0, 1, 0) * 10000) / 10000 };
}
canvas.addEventListener('pointerdown', function(ev){
  if (state.ended || !authed) return;
  canvas.setPointerCapture(ev.pointerId);
  drawing = { id: 'local-' + Math.random().toString(36).slice(2, 12), authorId: state.myId, authorName: displayName,
    tool: state.tool, color: state.color, points: [norm(ev)], timeSec: video.currentTime };
});
canvas.addEventListener('pointermove', function(ev){
  if (!drawing) return;
  var p = norm(ev);
  if (drawing.tool === 'pen') { if (drawing.points.length < MAX_POINTS) drawing.points.push(p); }
  else drawing.points[1] = p;
  redraw();
});
function finish(){
  if (!drawing) return;
  var s = drawing; drawing = null;
  if (s.points.length < 2) s.points.push(s.points[0]);
  // Optimistic local ink; replaced by the server echo (authoritative id) or dropped on rejection.
  state.strokes.push(s); state.pending.push(s.id); redraw();
  send({ type: 'rv.stroke', tool: s.tool, color: s.color, points: s.points, timeSec: Math.round(s.timeSec * 1000) / 1000 });
}
canvas.addEventListener('pointerup', finish);
canvas.addEventListener('pointercancel', finish);
function undoStroke(id){
  if (!id) return;
  for (var i = state.strokes.length - 1; i >= 0; i--) {
    if (state.strokes[i].id === id) { state.strokes.splice(i, 1); break; }
  }
  redraw();
}
Array.prototype.forEach.call(document.querySelectorAll('[data-tool]'), function(b){
  b.onclick = function(){
    state.tool = b.getAttribute('data-tool');
    Array.prototype.forEach.call(document.querySelectorAll('[data-tool]'), function(x){ x.className = x === b ? 'on' : ''; });
  };
});
Array.prototype.forEach.call(document.querySelectorAll('[data-color]'), function(b){
  b.style.background = b.getAttribute('data-color');
  b.onclick = function(){
    state.color = b.getAttribute('data-color');
    Array.prototype.forEach.call(document.querySelectorAll('[data-color]'), function(x){ x.className = 'swatch' + (x === b ? ' on' : ''); });
  };
});
// Undo/clear are server-authoritative: the hub removes this participant's latest stroke and echoes rv.undo / rv.clear.
$('undo').onclick = function(){ send({ type: 'rv.undo' }); };
$('clear').onclick = function(){ send({ type: 'rv.clear', scope: state.isHost ? 'all' : 'mine' }); };

/* ---------------- Shared coach tags ---------------- */
function renderTags(){
  state.tags.sort(function(a, b){ return Number(a.timeSec) - Number(b.timeSec); });
  tagsEl.textContent = '';
  state.tags.forEach(function(tag){
    var li = document.createElement('li');
    var ts = document.createElement('span'); ts.className = 'ts'; ts.textContent = fmt(tag.timeSec);
    var tx = document.createElement('span'); tx.className = 'tx'; tx.textContent = String(tag.label).slice(0, 280);
    li.appendChild(ts); li.appendChild(tx);
    if (tag.authorName) { var by = document.createElement('span'); by.className = 'by'; by.textContent = String(tag.authorName).slice(0, 32); li.appendChild(by); }
    li.title = canControl() ? 'Seek here' : 'Request seek from host';
    li.onclick = function(){ seekTo(tag.timeSec); };
    tagsEl.appendChild(li);
  });
}
tagForm.addEventListener('submit', function(ev){
  ev.preventDefault();
  var text = tagInput.value.trim().slice(0, 80);
  if (!text || state.ended || !authed) return;
  tagInput.value = '';
  send({ type: 'rv.tag', label: text, timeSec: Math.round(video.currentTime * 1000) / 1000 });
});

/* ---------------- Boot ---------------- */
if (Array.isArray(CFG.initialStrokes)) state.strokes = CFG.initialStrokes.filter(validStroke);
if (Array.isArray(CFG.initialTags)) state.tags = CFG.initialTags.filter(validTag);
applyMode(state.controlMode);
renderTags();
resize();
connect();
})();
`;

const CLIENT_SCRIPT_HASH = crypto.createHash('sha256').update(CLIENT_SCRIPT, 'utf8').digest('base64');

/** CSP for the review page: only the static inline script (pinned by hash), same-origin media + WebSocket. */
export const REVIEW_PAGE_CSP = [
  "default-src 'none'",
  `script-src 'sha256-${CLIENT_SCRIPT_HASH}'`,
  "connect-src 'self'",
  "media-src 'self' blob:",
  "img-src 'self' data:",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SWATCHES = ['#ff4d4d', '#ffcf3f', '#4dff88', '#3fb8ff', '#c77dff', '#ffffff'];

export function renderReviewRoomHtml(opts: ReviewPageOptions): string {
  const title = escapeHtml(opts.title || 'Review Room');
  const hub = escapeHtml(opts.hubName || 'ZeroFrame Squad');
  const mode: ReviewControlMode = opts.controlMode === 'host_leads' ? 'host_leads' : 'shared';
  const modeLabel = mode === 'host_leads' ? 'Host Leads' : 'Shared';
  const config = safeJsonForHtml({
    roomId: String(opts.roomId ?? ''),
    roomToken: String(opts.roomToken ?? ''),
    controlMode: mode,
    initialStrokes: Array.isArray(opts.initialStrokes) ? opts.initialStrokes : [],
    initialTags: Array.isArray(opts.initialTags) ? opts.initialTags : [],
  });
  const swatches = SWATCHES.map(
    (c, i) => `<button type="button" class="swatch${i === 0 ? ' on' : ''}" data-color="${escapeHtml(c)}" title="${escapeHtml(c)}" aria-label="Color ${i + 1}"></button>`,
  ).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex,nofollow">
<title>${title} · Review · ${hub}</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<span class="dot"></span><span class="hub">${hub}</span>
<h1>${title}</h1>
<span id="mode" class="badge ${mode}">${modeLabel}</span>
<span class="pills"><span class="badge">&#128101; <span id="count">0</span></span><span id="pills" class="pills"></span></span>
<span id="conn" class="conn">connecting…</span>
</header>
<div class="layout">
<section>
<div class="stage">
<video id="rv-video" playsinline preload="auto" src="${escapeHtml(opts.mediaUrl)}"></video>
<canvas id="rv-canvas" aria-label="Telestrator overlay"></canvas>
</div>
<div class="bar" role="toolbar" aria-label="Playback">
<button type="button" id="play">Play</button>
<input type="range" id="seek" min="0" max="0" step="0.01" value="0" aria-label="Seek">
<span id="time" class="time">0:00.0 / 0:00.0</span>
<select id="rate" aria-label="Speed">
<option value="0.25">0.25x</option>
<option value="0.5">0.5x</option>
<option value="1" selected>1x</option>
<option value="1.5">1.5x</option>
</select>
</div>
<div class="bar" role="toolbar" aria-label="Telestrator">
<button type="button" data-tool="pen" class="on">Freehand Pen</button>
<button type="button" data-tool="arrow">Arrow</button>
<button type="button" data-tool="circle">Circle</button>
${swatches}
<button type="button" id="undo">Undo</button>
<button type="button" id="clear">Clear</button>
</div>
<div id="note" class="note"></div>
</section>
<aside>
<h2>Coach Tags</h2>
<ul id="tags"></ul>
<form id="tag-form" class="add" autocomplete="off">
<input id="tag-input" maxlength="80" placeholder="Tag at current time…" aria-label="New tag">
<button type="submit">Add</button>
</form>
</aside>
</div>
<div id="ended" class="ended" role="alertdialog" aria-live="assertive"><div><h2>Review Room Ended</h2><p>The host closed this room or the link was revoked.</p></div></div>
<script type="application/json" id="rv-config">${config}</script>
<script>${CLIENT_SCRIPT}</script>
</body>
</html>`;
}
