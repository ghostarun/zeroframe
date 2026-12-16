// ZeroFrame Squad Hub — cloudflared tunnel manager (W3).
// Owns the cloudflared child process that exposes the hub port (127.0.0.1:<4440|4442>) publicly.
//
// Security invariants:
//  - Named tunnel token travels ONLY in the child's env (TUNNEL_TOKEN). Never in argv, so tasklist/WMI
//    command-line inspection cannot read it. It is never logged, never stored, never put in TunnelStatus.
//  - Always `--protocol http2 --no-autoupdate`.
//  - HOME/USERPROFILE point at a private dir under toolsDir so a user's own ~/.cloudflared config.yml
//    (which breaks quick tunnels / could route elsewhere) never interferes. Inherited TUNNEL_* /
//    CLOUDFLARED* env vars are stripped.
//  - Installed binary is pinned to an exact GitHub release URL + SHA-256.
//  - A PID file in toolsDir lets dev runs (outside ZeroFrame.exe's Job Object) reap orphans on boot.

import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ICloudflaredManager, TunnelMode, TunnelStatus } from './contracts.js';

// =====================================================================================
// Pinned release
// =====================================================================================
export interface PinnedRelease { version: string; url: string; sha256: string; sizeBytes: number | null }

/** cloudflared 2026.12.1 windows-amd64 (sha256 from the GitHub release notes / asset digest). */
export const CLOUDFLARED_PINNED_RELEASE: PinnedRelease = Object.freeze({
  version: '2026.12.1',
  url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.12.1/cloudflared-windows-amd64.exe',
  sha256: 'a2d069c637a199e208a83fc38247ae7cccd128d90d2335ed74f31224cb83db3b',
  sizeBytes: 55_949_712,
});

export const CLOUDFLARED_START_TIMEOUT_MS = 45_000;
export const CLOUDFLARED_STOP_GRACE_MS = 3_000;
export const CLOUDFLARED_RESTART_BACKOFF = { minMs: 2_000, maxMs: 30_000, maxRestarts: 5 } as const;

const PID_FILE_NAME = 'cloudflared.pid';
const VERSION_FILE_NAME = 'cloudflared.version';
const HOME_DIR_NAME = 'cloudflared-home';
const BINARY_NAME = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
const QUICK_URL_RE = /https:\/\/([a-z0-9][a-z0-9-]*)\.trycloudflare\.com\b/gi;
const NAMED_READY_RE = /Registered tunnel connection|Connection [0-9a-f-]+ registered/i;
const LOG_TAIL_LINES = 40;

export type FetchFn = (url: string, init?: { redirect?: 'follow' | 'error' | 'manual'; signal?: AbortSignal }) => Promise<Response>;

export interface CloudflaredManagerOptions {
  /** Default: %LOCALAPPDATA%\ZeroFrame\tools */
  toolsDir?: string;
  /** Explicit binary override (tests: a fake .js/.mjs script, run via the current node). */
  binaryPath?: string;
  /** PATH used for lookup (default process.env.PATH). Pass '' to disable PATH lookup. */
  pathEnv?: string;
  fetchFn?: FetchFn;
  release?: PinnedRelease;
  startTimeoutMs?: number;
  stopGraceMs?: number;
  restartBackoff?: { minMs: number; maxMs: number; maxRestarts: number };
  /** Base env for the child (default process.env). Sensitive / cloudflared-related keys are stripped regardless. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Verifies a PID from a stale PID file is really our cloudflared before killing it. */
  isOurProcess?: (pid: number, imageName: string) => Promise<boolean>;
  log?: (line: string) => void;
}

export interface StartOptions {
  mode: Exclude<TunnelMode, 'off'>;
  targetPort?: number;
  /** Alias of targetPort. */
  localPort?: number;
  namedToken?: string;
  namedPublicUrl?: string;
}

interface PidFileRecord { pid: number; imageName: string; binaryPath: string; startedAtMs: number }

export function defaultToolsDir(): string {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'ZeroFrame', 'tools');
}

/** Builds the argv for a mode. Exported for tests; NEVER contains a token. */
export function buildCloudflaredArgs(mode: Exclude<TunnelMode, 'off'>, targetPort: number): string[] {
  const common = ['tunnel', '--no-autoupdate', '--protocol', 'http2'];
  if (mode === 'quick') return [...common, '--url', `http://127.0.0.1:${targetPort}`];
  return [...common, 'run'];
}

/** Finds the first trycloudflare.com URL in a chunk of output (ignores the api.* endpoint). */
export function parseQuickTunnelUrl(text: string): string | null {
  for (const m of text.matchAll(QUICK_URL_RE)) {
    const slug = m[1]!.toLowerCase();
    if (slug === 'api' || slug === 'www') continue;
    return `https://${slug}.trycloudflare.com`;
  }
  return null;
}

function isScript(p: string): boolean {
  return /\.(c|m)?js$/i.test(p);
}

function fileExists(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function defaultIsOurProcess(pid: number, imageName: string): Promise<boolean> {
  if (!isAlive(pid)) return false;
  const want = imageName.toLowerCase();
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5_000 }, (err, stdout) => {
        if (err) return resolve(false);
        const first = stdout.trim().split(/\r?\n/)[0] ?? '';
        const name = (first.match(/^"([^"]+)"/)?.[1] ?? '').toLowerCase();
        resolve(name === want);
      });
    } else {
      execFile('ps', ['-p', String(pid), '-o', 'comm='], { timeout: 5_000 }, (err, stdout) => {
        if (err) return resolve(false);
        resolve(path.basename(stdout.trim()).toLowerCase() === want.replace(/\.exe$/, ''));
      });
    }
  });
}

/** Env for the child: strips inherited tunnel/cloudflared config and isolates HOME. */
function buildChildEnv(base: NodeJS.ProcessEnv, homeDir: string, namedToken: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    const up = k.toUpperCase();
    if (up.startsWith('TUNNEL_') || up.startsWith('CLOUDFLARED') || up.startsWith('TS_TUNNEL')) continue;
    if (up === 'HOME' || up === 'USERPROFILE' || up === 'HOMEDRIVE' || up === 'HOMEPATH' || up === 'XDG_CONFIG_HOME') continue;
    env[k] = v;
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.XDG_CONFIG_HOME = path.join(homeDir, '.config');
  if (namedToken) env.TUNNEL_TOKEN = namedToken;
  return env;
}

// =====================================================================================
// installBinary (standalone helper; injectable fetch for tests)
// =====================================================================================
export interface InstallBinaryOptions {
  destPath: string;
  release?: PinnedRelease;
  fetchFn?: FetchFn;
  onProgress?: (pct: number) => void;
  signal?: AbortSignal;
}

/**
 * Downloads the pinned release into `<destPath>.partial`, hashing as it streams, verifies SHA-256
 * (and size, when pinned), then atomically renames into place. On any mismatch the partial is deleted
 * and the existing binary (if any) is left untouched.
 */
export async function installBinary(opts: InstallBinaryOptions): Promise<{ path: string; sha256: string; sizeBytes: number; version: string }> {
  const release = opts.release ?? CLOUDFLARED_PINNED_RELEASE;
  const fetchFn: FetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init as RequestInit));
  if (!/^https:\/\//i.test(release.url)) throw new Error('cloudflared install: release URL must be https');
  if (!/^[0-9a-f]{64}$/i.test(release.sha256)) throw new Error('cloudflared install: pinned sha256 is malformed');

  fs.mkdirSync(path.dirname(opts.destPath), { recursive: true });
  const partial = `${opts.destPath}.partial`;
  try { fs.rmSync(partial, { force: true }); } catch { /* ignore */ }

  const res = await fetchFn(release.url, { redirect: 'follow', signal: opts.signal });
  if (!res.ok || !res.body) throw new Error(`cloudflared install: download failed (HTTP ${res.status})`);
  const headerLen = Number(res.headers.get('content-length') ?? '');
  const total = release.sizeBytes ?? (Number.isFinite(headerLen) && headerLen > 0 ? headerLen : null);

  const hash = createHash('sha256');
  const fd = fs.openSync(partial, 'w');
  let received = 0;
  let lastPct = -1;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      received += value.byteLength;
      if (total !== null && received > total) throw new Error('cloudflared install: download larger than pinned size');
      hash.update(value);
      fs.writeSync(fd, value);
      if (opts.onProgress && total) {
        const pct = Math.min(100, Math.floor((received / total) * 100));
        if (pct !== lastPct) { lastPct = pct; opts.onProgress(pct); }
      }
    }
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(partial, { force: true });
    throw e;
  }
  fs.closeSync(fd);

  const digest = hash.digest('hex');
  if (digest.toLowerCase() !== release.sha256.toLowerCase()) {
    fs.rmSync(partial, { force: true });
    throw new Error(`cloudflared install: SHA-256 mismatch (expected ${release.sha256}, got ${digest})`);
  }
  if (release.sizeBytes !== null && received !== release.sizeBytes) {
    fs.rmSync(partial, { force: true });
    throw new Error(`cloudflared install: size mismatch (expected ${release.sizeBytes}, got ${received})`);
  }
  fs.renameSync(partial, opts.destPath);
  if (opts.onProgress && lastPct !== 100) opts.onProgress(100);
  return { path: opts.destPath, sha256: digest, sizeBytes: received, version: release.version };
}

// =====================================================================================
// Manager
// =====================================================================================
export class CloudflaredManager implements ICloudflaredManager {
  readonly toolsDir: string;
  private readonly opts: CloudflaredManagerOptions;
  private readonly events = new EventEmitter();
  private st: TunnelStatus = {
    state: 'stopped', mode: 'off', publicUrl: null, pid: null, restarts: 0, lastError: null, binaryPath: null, binaryVersion: null,
  };
  private child: ChildProcess | null = null;
  /** Only held in memory while running, to allow restarts. Never surfaced. */
  private lastStart: { mode: Exclude<TunnelMode, 'off'>; targetPort: number; namedToken?: string; namedPublicUrl?: string } | null = null;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private installing: Promise<string> | null = null;
  private logTail: string[] = [];

  constructor(opts: CloudflaredManagerOptions = {}) {
    this.opts = opts;
    this.toolsDir = opts.toolsDir ?? defaultToolsDir();
    this.st.binaryPath = this.resolveBinary();
    this.st.binaryVersion = this.readInstalledVersion();
  }

  get pidFilePath(): string { return path.join(this.toolsDir, PID_FILE_NAME); }
  get homeDir(): string { return path.join(this.toolsDir, HOME_DIR_NAME); }
  get installPath(): string { return path.join(this.toolsDir, BINARY_NAME); }

  status(): TunnelStatus { return { ...this.st }; }

  on(event: 'status', fn: (s: TunnelStatus) => void): () => void {
    this.events.on(event, fn);
    return () => { this.events.off(event, fn); };
  }

  resolveBinary(): string | null {
    if (this.opts.binaryPath) return fileExists(this.opts.binaryPath) ? this.opts.binaryPath : null;
    if (fileExists(this.installPath)) return this.installPath;
    const pathEnv = this.opts.pathEnv ?? process.env.PATH ?? '';
    for (const dir of pathEnv.split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir.replace(/^"|"$/g, ''), BINARY_NAME);
      if (fileExists(candidate)) return candidate;
    }
    return null;
  }

  install(onProgress?: (pct: number) => void): Promise<string> {
    if (this.installing) return this.installing;
    const prevState = this.st.state;
    this.patch({ state: 'installing', lastError: null });
    this.installing = (async () => {
      try {
        const res = await installBinary({
          destPath: this.installPath, release: this.opts.release, fetchFn: this.opts.fetchFn, onProgress,
        });
        try { fs.writeFileSync(path.join(this.toolsDir, VERSION_FILE_NAME), res.version, 'utf8'); } catch { /* ignore */ }
        this.patch({ state: prevState === 'installing' ? 'stopped' : prevState, binaryPath: this.resolveBinary(), binaryVersion: res.version });
        return res.path;
      } catch (e) {
        this.patch({ state: 'error', lastError: (e as Error).message });
        throw e;
      } finally {
        this.installing = null;
      }
    })();
    return this.installing;
  }

  async start(opts: StartOptions): Promise<TunnelStatus> {
    const targetPort = opts.targetPort ?? opts.localPort;
    if (!Number.isInteger(targetPort) || targetPort! < 1 || targetPort! > 65535) throw new Error('cloudflared: invalid target port');
    if (opts.mode !== 'quick' && opts.mode !== 'named') throw new Error('cloudflared: invalid tunnel mode');
    if (opts.mode === 'named') {
      if (!opts.namedToken || !/^[A-Za-z0-9+/=_.-]{20,4096}$/.test(opts.namedToken)) throw new Error('cloudflared: named tunnel token missing or malformed');
      if (!opts.namedPublicUrl || !/^https:\/\/[^\s/]+\/?$/i.test(opts.namedPublicUrl)) throw new Error('cloudflared: named tunnel public URL must be an https origin');
    }
    if (this.child) await this.stop();
    await this.reapOrphans();

    this.stopping = false;
    this.lastStart = { mode: opts.mode, targetPort: targetPort!, namedToken: opts.namedToken, namedPublicUrl: opts.namedPublicUrl };
    this.patch({ restarts: 0, lastError: null });
    return this.launch();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const child = this.child;
    this.lastStart = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          setTimeout(resolve, 200);
        }, this.opts.stopGraceMs ?? CLOUDFLARED_STOP_GRACE_MS);
        child.once('exit', done);
        try { child.kill('SIGTERM'); } catch { done(); }
      });
    }
    this.child = null;
    this.removePidFile(child?.pid ?? null);
    this.patch({ state: 'stopped', mode: 'off', publicUrl: null, pid: null });
  }

  async reapOrphans(): Promise<number> {
    let rec: PidFileRecord | null = null;
    try { rec = JSON.parse(fs.readFileSync(this.pidFilePath, 'utf8')) as PidFileRecord; } catch { return 0; }
    if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 0 || rec.pid === process.pid || (this.child && rec.pid === this.child.pid)) {
      if (!this.child || rec?.pid !== this.child.pid) this.removePidFile(null);
      return 0;
    }
    const check = this.opts.isOurProcess ?? defaultIsOurProcess;
    let killed = 0;
    try {
      if (await check(rec.pid, String(rec.imageName ?? BINARY_NAME))) {
        try { process.kill(rec.pid, 'SIGKILL'); killed = 1; } catch { /* already gone */ }
      }
    } finally {
      this.removePidFile(null);
    }
    if (killed) this.log(`reaped orphan cloudflared pid ${rec.pid}`);
    return killed;
  }

  // -----------------------------------------------------------------------------------
  private launch(): Promise<TunnelStatus> {
    const spec = this.lastStart;
    if (!spec) return Promise.reject(new Error('cloudflared: not started'));
    const bin = this.resolveBinary();
    if (!bin) {
      this.patch({ state: 'error', lastError: 'cloudflared binary not found; install it first', binaryPath: null });
      return Promise.reject(new Error('cloudflared binary not found'));
    }
    fs.mkdirSync(this.homeDir, { recursive: true });
    const args = buildCloudflaredArgs(spec.mode, spec.targetPort);
    const env = buildChildEnv(this.opts.baseEnv ?? process.env, this.homeDir, spec.mode === 'named' ? spec.namedToken : undefined);
    const command = isScript(bin) ? process.execPath : bin;
    const argv = isScript(bin) ? [bin, ...args] : args;

    this.logTail = [];
    this.patch({ state: 'starting', mode: spec.mode, publicUrl: null, pid: null, binaryPath: bin });

    let child: ChildProcess;
    try {
      child = spawn(command, argv, { env, cwd: this.homeDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: false });
    } catch (e) {
      this.patch({ state: 'error', lastError: `spawn failed: ${(e as Error).message}` });
      return Promise.reject(e);
    }
    this.child = child;

    return new Promise<TunnelStatus>((resolve, reject) => {
      let settled = false;
      let buf = '';
      const settle = (err: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          this.patch({ state: 'error', lastError: err.message });
          if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
          reject(err);
        } else {
          resolve(this.status());
        }
      };
      const timeoutMs = this.opts.startTimeoutMs ?? CLOUDFLARED_START_TIMEOUT_MS;
      const timer = setTimeout(() => settle(new Error(`cloudflared did not come online within ${timeoutMs}ms`)), timeoutMs);

      const onData = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) if (line.trim()) this.pushLog(line);
        if (settled) return;
        buf = (buf + text).slice(-16_384);
        if (spec.mode === 'quick') {
          const url = parseQuickTunnelUrl(buf);
          if (url) { this.patch({ state: 'online', publicUrl: url, lastError: null }); settle(null); }
        } else if (NAMED_READY_RE.test(buf)) {
          this.patch({ state: 'online', publicUrl: spec.namedPublicUrl!.replace(/\/$/, ''), lastError: null });
          settle(null);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);

      child.once('spawn', () => {
        if (child.pid) {
          this.writePidFile({ pid: child.pid, imageName: path.basename(command), binaryPath: bin, startedAtMs: Date.now() });
          this.patch({ pid: child.pid });
        }
      });
      child.once('error', (e) => settle(new Error(`cloudflared failed to start: ${e.message}`)));
      child.once('exit', (code, signal) => {
        if (this.child === child) this.child = null;
        this.removePidFile(child.pid ?? null);
        if (!settled) {
          const tail = this.logTail.slice(-3).join(' | ');
          settle(new Error(`cloudflared exited before online (code ${code ?? 'null'}, signal ${signal ?? 'null'})${tail ? `: ${tail}` : ''}`));
          return;
        }
        if (this.stopping || this.lastStart !== spec) return;
        this.scheduleRestart(`cloudflared exited unexpectedly (code ${code ?? 'null'})`);
      });
    });
  }

  private scheduleRestart(reason: string): void {
    const backoff = this.opts.restartBackoff ?? CLOUDFLARED_RESTART_BACKOFF;
    const n = this.st.restarts;
    if (n >= backoff.maxRestarts) {
      this.lastStart = null;
      this.patch({ state: 'error', pid: null, publicUrl: null, lastError: `${reason}; restart limit reached` });
      return;
    }
    const delay = Math.min(backoff.maxMs, backoff.minMs * 2 ** n);
    this.patch({ state: 'restarting', pid: null, publicUrl: null, restarts: n + 1, lastError: reason });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping || !this.lastStart) return;
      this.launch().catch((e) => {
        if (this.stopping || !this.lastStart) return;
        this.scheduleRestart((e as Error).message);
      });
    }, delay);
    this.restartTimer.unref?.();
  }

  private writePidFile(rec: PidFileRecord): void {
    try {
      fs.mkdirSync(this.toolsDir, { recursive: true });
      fs.writeFileSync(this.pidFilePath, JSON.stringify(rec), 'utf8');
    } catch (e) { this.log(`pid file write failed: ${(e as Error).message}`); }
  }

  /** Removes the PID file if it belongs to `pid` (or unconditionally when pid is null). */
  private removePidFile(pid: number | null): void {
    try {
      if (pid !== null) {
        const rec = JSON.parse(fs.readFileSync(this.pidFilePath, 'utf8')) as PidFileRecord;
        if (rec.pid !== pid) return;
      }
      fs.rmSync(this.pidFilePath, { force: true });
    } catch { /* missing or unreadable */ }
  }

  private readInstalledVersion(): string | null {
    if (this.st.binaryPath !== this.installPath) return null;
    try { return fs.readFileSync(path.join(this.toolsDir, VERSION_FILE_NAME), 'utf8').trim() || null; } catch { return null; }
  }

  private pushLog(line: string): void {
    // Defense in depth: never retain anything token-shaped from child output.
    const tok = this.lastStart?.namedToken;
    const safe = tok ? line.split(tok).join('[redacted]') : line;
    this.logTail.push(safe.slice(0, 500));
    if (this.logTail.length > LOG_TAIL_LINES) this.logTail.shift();
    this.log(safe);
  }

  private log(line: string): void { this.opts.log?.(`[cloudflared] ${line}`); }

  private patch(p: Partial<TunnelStatus>): void {
    this.st = { ...this.st, ...p };
    this.events.emit('status', this.status());
  }
}
