// ZeroFrame Squad Hub — core-side supervisor (W5). Implements IHubSupervisor.
// A1: forks dist/src/squad/hubChildMain.js with a sanitized env (HUB_CHILD_ENV_ALLOWLIST only) and an IPC channel.
//     A fresh per-fork nonce travels ONLY inside the `boot` command (never env / argv). Replies and notices are
//     accepted only when version, direction, generation and nonce all match; everything else is dropped silently.
// A2: bounded restart backoff (HUB_RESTART_BACKOFF) and a refreshed core-issued idle lease (game watcher driven).
import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  HUB_BOOT_TIMEOUT_MS,
  HUB_CHILD_ENV_ALLOWLIST,
  HUB_IPC_MAX_MESSAGE_BYTES,
  HUB_IPC_MAX_PENDING,
  HUB_IPC_NONCE_BYTES,
  HUB_IPC_REQUEST_TIMEOUT_MS,
  HUB_IPC_VERSION,
  HUB_RESTART_BACKOFF,
  HUB_SHUTDOWN_GRACE_MS,
  SquadError,
  type HubBootConfig,
  type HubReady,
  type HubRpcCommand,
  type HubRpcNotice,
  type HubRpcOp,
  type HubRpcReply,
  type HubRpcRequest,
  type HubRpcResultMap,
  type HubState,
  type IdleLease,
  type IHubSupervisor,
  type SquadErrorCode,
} from './contracts.js';
import { generateIpcNonce, safeEqualString } from './tokens.js';

export const DEFAULT_IDLE_LEASE_TTL_MS = 60_000;
export const DEFAULT_IDLE_LEASE_REFRESH_MS = 20_000;

export interface HubSupervisorOptions {
  /** Child entry module. Default: hubChildMain.js next to this file (falls back to .ts under tsx). */
  childModulePath?: string;
  /** Node flags for the child (default: none — never inherit the parent's execArgv). */
  execArgv?: string[];
  /** Env source; only HUB_CHILD_ENV_ALLOWLIST keys are copied. Default process.env. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Idle source (game watcher). When omitted the hub is always considered idle-safe. */
  isGameActive?: () => boolean;
  leaseTtlMs?: number;
  leaseRefreshMs?: number;
  backoff?: { minMs: number; maxMs: number; maxRestarts: number; windowMs: number };
  bootTimeoutMs?: number;
  requestTimeoutMs?: number;
  log?: (msg: string) => void;
}

interface Pending {
  op: HubRpcOp;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  timer: NodeJS.Timeout;
}

type Listener = (payload: unknown) => void;

/** Copies only allow-listed keys (case-insensitive: Windows uses `Path`, `SystemRoot`, …). */
export function sanitizeHubChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const allowed = new Map<string, string>(HUB_CHILD_ENV_ALLOWLIST.map((k) => [k.toUpperCase(), k]));
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== 'string') continue;
    if (allowed.has(k.toUpperCase())) out[k] = v;
  }
  return out;
}

function defaultChildModule(): { modulePath: string; execArgv: string[] } {
  const js = fileURLToPath(new URL('./hubChildMain.js', import.meta.url));
  if (fs.existsSync(js)) return { modulePath: js, execArgv: [] };
  const ts = fileURLToPath(new URL('./hubChildMain.ts', import.meta.url));
  if (fs.existsSync(ts)) return { modulePath: ts, execArgv: ['--import', 'tsx'] };
  return { modulePath: js, execArgv: [] };
}

export class HubSupervisor implements IHubSupervisor {
  private st: HubState = 'off';
  private gen = 0;
  private child: ChildProcess | null = null;
  private nonce: string | null = null;
  private config: HubBootConfig | null = null;
  private ready: HubReady | null = null;
  private wantRunning = false;
  private requestSeq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private restartTimes: number[] = [];
  private restartTimer: NodeJS.Timeout | null = null;
  private leaseTimer: NodeJS.Timeout | null = null;
  private leaseSeq = 0;
  private lastIdle = true;
  private stderrTail: string[] = [];
  private stopping: Promise<void> | null = null;
  private readonly opts: HubSupervisorOptions;

  constructor(opts: HubSupervisorOptions = {}) {
    this.opts = opts;
  }

  state(): HubState { return this.st; }
  generation(): number { return this.gen; }
  lastReady(): HubReady | null { return this.ready ? { ...this.ready } : null; }
  childPid(): number | null { return this.child?.pid ?? null; }
  stderr(): string[] { return [...this.stderrTail]; }

  on(event: 'state' | 'notice', fn: Listener): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(fn);
    return () => { set!.delete(fn); };
  }

  private emit(event: 'state' | 'notice', payload: unknown): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      try { fn(payload); } catch { /* isolate listeners */ }
    }
  }

  private setState(s: HubState): void {
    if (this.st === s) return;
    this.st = s;
    this.emit('state', s);
  }

  // ===================================================================================
  // Lifecycle
  // ===================================================================================
  async start(config: HubBootConfig): Promise<HubReady> {
    if (this.stopping) await this.stopping;
    if (this.child && this.st === 'ready' && this.ready) return { ...this.ready };
    if (this.child) await this.stop('restart with new config');
    this.config = { ...config };
    this.wantRunning = true;
    this.restartTimes = [];
    try {
      return await this.spawn();
    } catch (e) {
      this.wantRunning = false;
      this.setState('failed');
      throw e;
    }
  }

  private async spawn(): Promise<HubReady> {
    if (!this.config) throw new SquadError('hub_disabled', 'hub not configured', 409);
    const generation = ++this.gen;
    const nonce = generateIpcNonce(HUB_IPC_NONCE_BYTES);
    this.nonce = nonce;
    this.ready = null;
    this.stderrTail = [];
    this.setState('starting');

    const def = defaultChildModule();
    const modulePath = this.opts.childModulePath ?? def.modulePath;
    const execArgv = this.opts.execArgv ?? (this.opts.childModulePath ? [] : def.execArgv);
    const child = fork(modulePath, [], {
      env: sanitizeHubChildEnv(this.opts.baseEnv ?? process.env),
      execArgv,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'json',
      windowsHide: true,
    });
    this.child = child;
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line) continue;
        this.stderrTail.push(line.slice(0, 500));
        if (this.stderrTail.length > 40) this.stderrTail.shift();
        this.opts.log?.(`[squad-hub:${generation}] ${line}`);
      }
    });
    child.on('message', (m) => this.onMessage(generation, m));
    child.on('error', (e) => this.opts.log?.(`[squad-hub] child error: ${e.message}`));
    child.on('exit', (code, signal) => this.onExit(generation, code, signal));

    try {
      const ready = await this.request({ op: 'boot', nonce, config: this.config }, this.opts.bootTimeoutMs ?? HUB_BOOT_TIMEOUT_MS, true);
      if (generation !== this.gen) throw new SquadError('internal', 'superseded', 500);
      if (ready.generation !== generation) throw new SquadError('internal', 'boot generation mismatch', 500);
      this.ready = ready;
      this.setState('ready');
      this.startLeaseLoop();
      return { ...ready };
    } catch (e) {
      if (generation === this.gen) {
        this.killChild(child);
      }
      throw e;
    }
  }

  async stop(reason: string): Promise<void> {
    if (this.stopping) return this.stopping;
    this.wantRunning = false;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    this.stopLeaseLoop();
    const child = this.child;
    if (!child) {
      this.setState('off');
      return;
    }
    this.stopping = (async () => {
      this.setState('stopping');
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve();
        child.once('exit', () => resolve());
      });
      try {
        await this.request({ op: 'shutdown', reason, graceMs: HUB_SHUTDOWN_GRACE_MS }, 2_000);
      } catch { /* fall through to kill */ }
      const timer = setTimeout(() => this.killChild(child), HUB_SHUTDOWN_GRACE_MS + 2_000);
      timer.unref?.();
      await exited;
      clearTimeout(timer);
      if (this.child === child) this.child = null;
      this.ready = null;
      this.setState('off');
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }

  private killChild(child: ChildProcess): void {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }

  private onExit(generation: number, code: number | null, signal: NodeJS.Signals | null): void {
    if (generation !== this.gen) return;
    this.child = null;
    this.ready = null;
    this.stopLeaseLoop();
    this.rejectAll(new SquadError('hub_disabled', `hub process exited (${code ?? signal ?? 'unknown'})`, 503));
    if (!this.wantRunning || this.stopping) {
      if (!this.stopping) this.setState(this.st === 'failed' ? 'failed' : 'off');
      return;
    }
    this.opts.log?.(`[squad-hub] child exited unexpectedly (${code ?? signal}); scheduling restart`);
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    const b = this.opts.backoff ?? HUB_RESTART_BACKOFF;
    const now = Date.now();
    this.restartTimes = this.restartTimes.filter((t) => now - t < b.windowMs);
    if (this.restartTimes.length >= b.maxRestarts) {
      this.wantRunning = false;
      this.setState('failed');
      this.opts.log?.(`[squad-hub] restart budget exhausted (${b.maxRestarts} in ${b.windowMs} ms)`);
      return;
    }
    const delay = Math.min(b.maxMs, b.minMs * 2 ** this.restartTimes.length);
    this.restartTimes.push(now);
    this.setState('backoff');
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.wantRunning) return;
      this.spawn().catch((e) => {
        this.opts.log?.(`[squad-hub] restart failed: ${(e as Error)?.message}`);
        // The failed child is killed in spawn(); its exit drives the next backoff step.
        if (!this.child && this.wantRunning && !this.restartTimer) this.scheduleRestart();
      });
    }, delay);
    this.restartTimer.unref?.();
  }

  // ===================================================================================
  // RPC
  // ===================================================================================
  call<O extends HubRpcOp>(command: Extract<HubRpcCommand, { op: O }>): Promise<HubRpcResultMap[O]> {
    if (command.op === 'boot') return Promise.reject(new SquadError('invalid_request', 'boot is supervisor-internal', 400));
    if (!this.child || (this.st !== 'ready' && command.op !== 'status' && command.op !== 'shutdown')) {
      return Promise.reject(new SquadError('hub_disabled', `hub is ${this.st}`, 409));
    }
    const p = this.request(command) as Promise<HubRpcResultMap[O]>;
    if (command.op === 'set_origin' && this.config) {
      const origin = (command as Extract<HubRpcCommand, { op: 'set_origin' }>).publicOrigin;
      return p.then((r) => {
        if (this.config) this.config.publicOrigin = origin;
        return r;
      });
    }
    return p;
  }

  private request<C extends HubRpcCommand>(command: C, timeoutMs = this.opts.requestTimeoutMs ?? HUB_IPC_REQUEST_TIMEOUT_MS, isBoot = false): Promise<HubRpcResultMap[C['op']]> {
    const child = this.child;
    const nonce = this.nonce;
    if (!child || !nonce || !child.connected) return Promise.reject(new SquadError('hub_disabled', 'hub process not connected', 503));
    if (this.pending.size >= HUB_IPC_MAX_PENDING) return Promise.reject(new SquadError('rate_limited', 'too many pending hub requests', 429));
    if (!isBoot && command.op === 'boot') return Promise.reject(new SquadError('invalid_request', 'boot is internal', 400));
    const requestId = ++this.requestSeq;
    const msg: HubRpcRequest = { v: HUB_IPC_VERSION, dir: 'core->hub', generation: this.gen, requestId, nonce, command };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new SquadError('internal', `hub ${command.op} timed out`, 504));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { op: command.op, resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        child.send(msg, (err) => {
          if (!err) return;
          const p = this.pending.get(requestId);
          if (!p) return;
          clearTimeout(p.timer);
          this.pending.delete(requestId);
          reject(new SquadError('hub_disabled', `hub IPC send failed: ${err.message}`, 503));
        });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new SquadError('hub_disabled', `hub IPC send failed: ${(e as Error).message}`, 503));
      }
    });
  }

  private rejectAll(err: SquadError): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  /** Authenticates every inbound message: version, direction, current generation and the boot nonce. */
  private onMessage(generation: number, raw: unknown): void {
    if (generation !== this.gen || !this.nonce) return;
    let size = 0;
    try { size = Buffer.byteLength(JSON.stringify(raw) ?? ''); } catch { return; }
    if (size > HUB_IPC_MAX_MESSAGE_BYTES) return;
    const msg = raw as HubRpcReply | HubRpcNotice;
    if (!msg || typeof msg !== 'object' || msg.v !== HUB_IPC_VERSION || msg.dir !== 'hub->core') return;
    if (msg.generation !== generation || typeof msg.nonce !== 'string' || !safeEqualString(msg.nonce, this.nonce)) return;
    if (msg.kind === 'reply') {
      const p = this.pending.get(msg.requestId);
      if (!p || p.op !== msg.op) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.requestId);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new SquadError(msg.error.code, msg.error.message, httpStatusFor(msg.error.code)));
      return;
    }
    if (msg.kind === 'notice') {
      if (msg.notice === 'fatal') this.opts.log?.(`[squad-hub] fatal: ${msg.data.message}`);
      this.emit('notice', { notice: msg.notice, data: msg.data, generation });
    }
  }

  // ===================================================================================
  // A2: idle lease
  // ===================================================================================
  sendIdleLease(idle: boolean): void {
    this.lastIdle = idle;
    if (!this.child || this.st !== 'ready') return;
    const lease: IdleLease = {
      generation: this.gen,
      seq: ++this.leaseSeq,
      idle,
      ttlMs: this.opts.leaseTtlMs ?? DEFAULT_IDLE_LEASE_TTL_MS,
      issuedAtMs: Date.now(),
    };
    this.request({ op: 'idle_lease', lease }).catch(() => undefined);
  }

  private currentIdle(): boolean {
    try {
      return this.opts.isGameActive ? !this.opts.isGameActive() : this.lastIdle;
    } catch {
      return false;
    }
  }

  private startLeaseLoop(): void {
    this.stopLeaseLoop();
    this.sendIdleLease(this.currentIdle());
    this.leaseTimer = setInterval(() => this.sendIdleLease(this.currentIdle()), this.opts.leaseRefreshMs ?? DEFAULT_IDLE_LEASE_REFRESH_MS);
    this.leaseTimer.unref?.();
  }

  private stopLeaseLoop(): void {
    if (this.leaseTimer) { clearInterval(this.leaseTimer); this.leaseTimer = null; }
  }
}

export function httpStatusFor(code: SquadErrorCode): number {
  switch (code) {
    case 'unauthorized': return 401;
    case 'forbidden': case 'invite_invalid': case 'identity_mismatch': case 'epoch_rollback': return 403;
    case 'not_found': return 404;
    case 'upload_conflict': case 'hub_disabled': return 409;
    case 'upload_expired': return 410;
    case 'invalid_media': return 415;
    case 'chunk_hash_mismatch': case 'file_hash_mismatch': case 'upload_incomplete': return 422;
    case 'rate_limited': return 429;
    case 'quota_exceeded': return 507;
    case 'internal': return 500;
    default: return 400;
  }
}
