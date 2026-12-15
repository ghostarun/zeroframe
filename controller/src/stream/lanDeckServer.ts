import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import express, { type Request, type Response } from 'express';
import QRCode from 'qrcode';
import type { StreamStateStore } from './stateStore.js';
import type { LanDeckAddressInfo, LanDeckStatus, StreamSceneId, StreamSoundCueId } from './types.js';

export function isTailscaleIp(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127;
}

export function isPrivateLanIp(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  if (nums[0] === 10) return true;
  if (nums[0] === 172 && nums[1] >= 16 && nums[1] <= 31) return true;
  if (nums[0] === 192 && nums[1] === 168) return true;
  return false;
}

export function isAllowedLanHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (isPrivateLanIp(host) || isTailscaleIp(host)) return true;
  return false;
}

export function isAllowedLanOrigin(originHeader: string): boolean {
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isAllowedLanHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function isAllowedLanHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim();
  if (!trimmed) return false;
  const withoutPort = trimmed.startsWith('[')
    ? trimmed.slice(0, trimmed.indexOf(']') + 1)
    : trimmed.split(':')[0] ?? '';
  return isAllowedLanHostname(withoutPort);
}

function parseCookieHeader(raw: string | undefined, name: string): string {
  if (!raw) return '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return '';
}

function timingSafeTokenEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function discoverLanDeckAddresses(port: number, token: string): LanDeckAddressInfo[] {
  const interfaces = os.networkInterfaces();
  const out: LanDeckAddressInfo[] = [];

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      const lower = name.toLowerCase();
      const tailscale = isTailscaleIp(entry.address) || lower.includes('tailscale');
      const lan = isPrivateLanIp(entry.address);
      if (!tailscale && !lan) continue;
      out.push({
        interfaceName: name,
        address: entry.address,
        kind: tailscale ? 'tailscale' : 'lan',
        deckUrl: `http://${entry.address}:${port}/deck?token=${encodeURIComponent(token)}`,
      });
    }
  }

  out.sort((a, b) => {
    const rank = (x: LanDeckAddressInfo): number => {
      const n = x.interfaceName.toLowerCase();
      if (/vethernet|wsl|docker|vbox|vmware/.test(n)) return 4;
      if (/wi-fi|wlan|ethernet/.test(n)) return 0;
      if (x.kind === 'tailscale') return 1;
      return 2;
    };
    return rank(a) - rank(b);
  });
  return out;
}

/**
 * Self-contained 390x844 zero-overflow mobile macro deck HTML/JS served over opt-in LAN port.
 * Includes Astra matte charcoal styling, touch-friendly pads, and 140ms Web Audio cue deduplication.
 */
function renderMobileDeckHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover" />
<title>ZeroFrame Deck</title>
<style>
  :root {
    --bg: #000000;
    --surface: #121417;
    --surface-2: #1a1d22;
    --border: rgba(255,255,255,0.1);
    --ink: #f3f5f7;
    --muted: #8b95a1;
    --crimson: #ff4655;
    --mint: #2ee6a6;
    --amber: #facc15;
    --cyan: #38bdf8;
    --violet: #a78bfa;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  html, body {
    margin: 0; padding: 0; width: 100%; max-width: 100vw; overflow-x: hidden;
    background: var(--bg); color: var(--ink);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif;
  }
  .deck {
    max-width: 440px; margin: 0 auto; padding: 14px 12px 24px;
    display: flex; flex-direction: column; gap: 12px;
  }
  .head {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 12px; border-radius: 12px;
    background: var(--surface); border: 1px solid var(--border);
  }
  .brand { font-weight: 700; font-size: 15px; letter-spacing: -0.3px; display: flex; align-items: center; gap: 8px; }
  .dot { width: 8px; height: 8px; border-radius: 99px; background: var(--mint); box-shadow: 0 0 8px var(--mint); }
  .dot.off { background: var(--crimson); box-shadow: none; }
  .meta { font-size: 11px; color: var(--muted); font-family: ui-monospace, monospace; }
  .sec-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.7px; color: var(--muted); padding: 0 2px; }
  .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px; }
  .pad {
    border: 1px solid var(--border); background: var(--surface); color: var(--ink);
    border-radius: 12px; padding: 14px 10px; text-align: left;
    display: flex; flex-direction: column; gap: 4px; cursor: pointer;
    transition: transform 80ms ease, border-color 120ms ease;
    min-width: 0;
  }
  .pad:active { transform: scale(0.96); }
  .pad b { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pad small { font-size: 10.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .pad.crimson { border-color: rgba(255,70,85,0.45); background: rgba(255,70,85,0.1); }
  .pad.mint { border-color: rgba(46,230,166,0.45); background: rgba(46,230,166,0.09); }
  .pad.cyan { border-color: rgba(56,189,248,0.45); background: rgba(56,189,248,0.09); }
  .pad.violet { border-color: rgba(167,139,250,0.45); background: rgba(167,139,250,0.09); }
  .pad.amber { border-color: rgba(250,204,21,0.45); background: rgba(250,204,21,0.09); }
  .scene-btn {
    border: 1px solid var(--border); background: var(--surface); color: var(--muted);
    border-radius: 9px; padding: 10px 4px; font-size: 11px; font-weight: 650;
    text-align: center; cursor: pointer;
  }
  .scene-btn.active { border-color: var(--crimson); color: #fff; background: rgba(255,70,85,0.18); }
  .counter-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 10px 12px; display: flex; align-items: center; justify-content: space-between;
  }
  .counter-val { font-size: 18px; font-weight: 700; font-family: ui-monospace, monospace; }
  .mini-btn {
    border: 1px solid var(--border); background: var(--surface-2); color: var(--ink);
    border-radius: 8px; width: 32px; height: 32px; font-size: 16px; font-weight: 700; cursor: pointer;
  }
  .toast {
    position: fixed; bottom: 14px; left: 50%; transform: translateX(-50%);
    background: var(--surface-2); border: 1px solid var(--mint); color: var(--mint);
    padding: 7px 14px; border-radius: 999px; font-size: 12px; font-weight: 600;
    opacity: 0; pointer-events: none; transition: opacity 150ms ease;
  }
  .toast.show { opacity: 1; }
</style>
</head>
<body>
<div class="deck">
  <div class="head">
    <div class="brand"><span id="dot" class="dot off"></span>ZeroFrame Deck</div>
    <div id="gameLabel" class="meta">Connecting…</div>
  </div>

  <div class="sec-title">Scenes</div>
  <div class="grid-4" id="scenes">
    <button class="scene-btn" data-scene="starting">Start</button>
    <button class="scene-btn" data-scene="live_gameplay">Live</button>
    <button class="scene-btn" data-scene="brb">BRB</button>
    <button class="scene-btn" data-scene="ending">End</button>
  </div>

  <div class="sec-title">Broadcast Macros</div>
  <div class="grid-2" id="macros"></div>

  <div class="sec-title">Session Score</div>
  <div class="grid-2">
    <div class="counter-card">
      <div><div class="meta">WINS</div><div id="winsVal" class="counter-val" style="color:var(--mint)">0</div></div>
      <div style="display:flex;gap:6px">
        <button class="mini-btn" onclick="bump('wins',-1)">−</button>
        <button class="mini-btn" onclick="bump('wins',1)">+</button>
      </div>
    </div>
    <div class="counter-card">
      <div><div class="meta">LOSSES</div><div id="lossesVal" class="counter-val" style="color:var(--crimson)">0</div></div>
      <div style="display:flex;gap:6px">
        <button class="mini-btn" onclick="bump('losses',-1)">−</button>
        <button class="mini-btn" onclick="bump('losses',1)">+</button>
      </div>
    </div>
  </div>

  <div class="sec-title">Soundboard</div>
  <div class="grid-4">
    <button class="scene-btn" onclick="sfx('clutch')">Clutch</button>
    <button class="scene-btn" onclick="sfx('airhorn')">Airhorn</button>
    <button class="scene-btn" onclick="sfx('victory')">Victory</button>
    <button class="scene-btn" onclick="sfx('horn')">Horn</button>
  </div>
</div>
<div id="toast" class="toast"></div>
<script>
  // Immediately scrub pairing token from address bar & history once HttpOnly session cookie is issued
  const params = new URLSearchParams(location.search);
  const TOKEN = params.get('token') || '';
  if (TOKEN && history.replaceState) {
    try { history.replaceState(null, '', '/deck'); } catch {}
  }
  const headers = { 'Content-Type': 'application/json' };
  if (TOKEN) headers['Authorization'] = 'Bearer ' + TOKEN;
  let toastTimer = null;
  let lastCueAt = 0;

  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
  }

  async function post(path, body) {
    const res = await fetch(path, { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify(body || {}) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  async function runMacro(id, label) {
    try { await post('/api/deck/macros/' + encodeURIComponent(id) + '/run'); showToast('Fired: ' + label); }
    catch (e) { showToast('Auth or connection error'); }
  }
  async function bump(target, delta) {
    try { await post('/api/deck/counters/' + target, { delta }); } catch {}
  }
  async function sfx(cue) {
    const now = Date.now();
    if (now - lastCueAt < 140) return;
    lastCueAt = now;
    try { await post('/api/deck/sound/' + cue, { triggerAlert: true }); showToast('SFX: ' + cue.toUpperCase()); } catch {}
  }

  document.querySelectorAll('#scenes button').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try { await post('/api/deck/scene', { scene: btn.dataset.scene }); showToast('Scene: ' + btn.textContent); } catch {}
    });
  });

  function render(st) {
    document.getElementById('gameLabel').textContent = st.gameTitle || 'ZeroFrame';
    document.getElementById('winsVal').textContent = String(st.wins ?? 0);
    document.getElementById('lossesVal').textContent = String(st.losses ?? 0);
    document.querySelectorAll('#scenes button').forEach((b) => {
      b.classList.toggle('active', b.dataset.scene === st.activeScene);
    });
    const host = document.getElementById('macros');
    host.innerHTML = '';
    (st.macros || []).forEach((m) => {
      const btn = document.createElement('button');
      btn.className = 'pad ' + (m.accent || 'crimson');
      btn.innerHTML = '<b>' + m.shortLabel.replace(/</g,'&lt;') + '</b><small>' + m.name.replace(/</g,'&lt;') + '</small>';
      btn.onclick = () => runMacro(m.id, m.shortLabel);
      host.appendChild(btn);
    });
  }

  const es = new EventSource('/api/deck/events');
  es.onopen = () => document.getElementById('dot').classList.remove('off');
  es.onerror = () => document.getElementById('dot').classList.add('off');
  es.addEventListener('snapshot', (e) => { try { render(JSON.parse(e.data).data); } catch {} });
  es.addEventListener('state', (e) => { try { render(JSON.parse(e.data).data); } catch {} });
</script>
</body>
</html>`;
}

/**
 * Opt-in LAN Phone Deck server (0.0.0.0:<port>) — ONLY started when explicitly enabled by user.
 * Enforces QR-paired revocable macro-only bearer token + strict LAN/Tailscale/loopback Host & Origin policy (403 on untrusted origins).
 */
export class LanDeckServer {
  private server: http.Server | null = null;
  private token: string | null = null;
  private boundPort = 4412;
  private running = false;

  constructor(private readonly store: StreamStateStore) {}

  public isRunning(): boolean {
    return this.running;
  }

  public getBoundPort(): number {
    return this.boundPort;
  }

  public getToken(): string | null {
    return this.token;
  }

  public rotateToken(): string {
    this.token = crypto.randomBytes(24).toString('base64url');
    return this.token;
  }

  public revokeToken(): void {
    this.token = null;
  }

  public async start(port = 4412): Promise<LanDeckStatus> {
    if (this.running && this.server) {
      return this.getStatus();
    }
    if (!this.token) {
      this.rotateToken();
    }

    const app = express();
    app.disable('x-powered-by');
    app.use(express.json({ limit: '128kb' }));

    // Strict LAN / Tailscale / Loopback Host & Origin firewall (403 on untrusted origins!)
    app.use((req, res, next) => {
      if (!isAllowedLanHostHeader(req.headers.host)) {
        res.status(403).json({ error: 'Forbidden Host header on ZeroFrame LAN Deck.' });
        return;
      }
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (origin && !isAllowedLanOrigin(origin)) {
        res.status(403).json({ error: `Untrusted Origin rejected: ${origin}` });
        return;
      }
      if (origin && isAllowedLanOrigin(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-ZeroFrame-Deck-Token');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      }
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
    });

    const requireToken = (req: Request, res: Response, next: () => void) => {
      if (!this.token) {
        res.status(401).json({ error: 'LAN Deck pairing token has been revoked. Rotate token in ZeroFrame.' });
        return;
      }
      const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
      const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
      const headerTok = typeof req.headers['x-zeroframe-deck-token'] === 'string'
        ? req.headers['x-zeroframe-deck-token'].trim()
        : '';
      const cookieTok = parseCookieHeader(req.headers.cookie, 'zf_deck_session');
      const queryTok = typeof req.query.token === 'string' ? req.query.token.trim() : '';
      const supplied = bearer || headerTok || cookieTok || queryTok;
      if (!timingSafeTokenEquals(supplied, this.token)) {
        res.status(401).json({ error: 'Invalid or missing ZeroFrame LAN Deck pairing token.' });
        return;
      }
      next();
    };

    app.get('/pair', requireToken, (_req, res) => {
      if (this.token) {
        res.setHeader(
          'Set-Cookie',
          `zf_deck_session=${encodeURIComponent(this.token)}; Path=/; HttpOnly; SameSite=Strict`,
        );
      }
      res.redirect(302, '/deck');
    });

    app.get('/deck', requireToken, (_req, res) => {
      // Issue HttpOnly session cookie on initial QR scan so subsequent fetches & SSE never need ?token= in URL
      if (this.token) {
        res.setHeader(
          'Set-Cookie',
          `zf_deck_session=${encodeURIComponent(this.token)}; Path=/; HttpOnly; SameSite=Strict`,
        );
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(renderMobileDeckHtml());
    });

    app.get('/api/deck/state', requireToken, (_req, res) => {
      res.json({ state: this.store.getState() });
    });

    app.get('/api/deck/events', requireToken, (req, res) => {
      this.store.subscribeSse(res);
      req.on('close', () => {
        // handled by store
      });
    });

    app.post('/api/deck/macros/:id/run', requireToken, (req, res) => {
      try {
        const id = Array.isArray(req.params.id) ? req.params.id[0]! : req.params.id;
        const result = this.store.runMacro(id);
        res.json(result);
      } catch (err) {
        res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.post('/api/deck/sound/:cue', requireToken, (req, res) => {
      try {
        const cue = (Array.isArray(req.params.cue) ? req.params.cue[0]! : req.params.cue) as StreamSoundCueId;
        const trigger = this.store.triggerSound(cue, { triggerAlert: Boolean(req.body?.triggerAlert) });
        res.json({ trigger });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    app.post('/api/deck/scene', requireToken, (req, res) => {
      const scene = String(req.body?.scene ?? '') as StreamSceneId;
      const state = this.store.updateState({ activeScene: scene });
      res.json({ state });
    });

    app.post('/api/deck/counters/:target', requireToken, (req, res) => {
      const raw = Array.isArray(req.params.target) ? req.params.target[0]! : req.params.target;
      if (!['wins', 'losses', 'clips', 'hype'].includes(raw)) {
        res.status(400).json({ error: 'Invalid counter target.' });
        return;
      }
      const delta = typeof req.body?.delta === 'number' ? req.body.delta : undefined;
      const value = typeof req.body?.value === 'number' ? req.body.value : undefined;
      const state = this.store.bumpCounter(raw as 'wins' | 'losses' | 'clips' | 'hype', { delta, value });
      res.json({ state });
    });

    // Explicitly refuse any non-deck / ZeroFrame-core paths
    app.use((_req, res) => {
      res.status(403).json({ error: 'Macro-only LAN Deck endpoint: core ZeroFrame APIs are loopback-only.' });
    });

    await new Promise<void>((resolve, reject) => {
      const srv = http.createServer(app);
      srv.once('error', reject);
      srv.listen(port, '0.0.0.0', () => {
        srv.removeListener('error', reject);
        const addr = srv.address();
        this.boundPort = typeof addr === 'object' && addr ? addr.port : port;
        this.server = srv;
        this.running = true;
        resolve();
      });
    });

    return this.getStatus();
  }

  public async stop(): Promise<void> {
    if (!this.server) {
      this.running = false;
      return;
    }
    const srv = this.server;
    this.server = null;
    this.running = false;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 2000);
      timer.unref?.();
      try {
        srv.close(() => finish());
        srv.closeIdleConnections?.();
        srv.closeAllConnections?.();
      } catch {
        finish();
      }
    });
  }

  public async getStatus(): Promise<LanDeckStatus> {
    const tok = this.token;
    const addresses = this.running && tok ? discoverLanDeckAddresses(this.boundPort, tok) : [];
    const fallbackLocal = this.running && tok
      ? `http://127.0.0.1:${this.boundPort}/deck?token=${encodeURIComponent(tok)}`
      : null;
    const recommendedUrl = addresses[0]?.deckUrl ?? fallbackLocal;
    let qrDataUrl: string | null = null;
    if (recommendedUrl) {
      try {
        qrDataUrl = await QRCode.toDataURL(recommendedUrl, {
          width: 220,
          margin: 2,
          color: { dark: '#0b0d10', light: '#f8fafc' },
        });
      } catch {
        qrDataUrl = null;
      }
    }
    return {
      enabled: this.running,
      running: this.running,
      port: this.boundPort,
      tokenActive: Boolean(tok),
      tokenHint: tok ? `${tok.slice(0, 6)}…${tok.slice(-4)}` : null,
      recommendedUrl,
      qrDataUrl,
      addresses,
    };
  }
}
