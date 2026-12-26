// ZeroFrame Squad Hub — child process entrypoint (W2). Forked by the core supervisor with an IPC channel.
// A1: authentication = the private inherited IPC channel + a per-fork ephemeral nonce delivered in `boot`.
//     Messages with a wrong version / direction / generation / nonce are dropped WITHOUT a reply (a reply would echo the nonce).
// A2: background work (upload finalization) only runs while a fresh core-issued idle lease is held.
// Only the child opens the store and the vault. The child never sends commands to core: replies + notices only.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  HUB_IPC_MAX_MESSAGE_BYTES,
  HUB_IPC_VERSION,
  HUB_SHUTDOWN_GRACE_MS,
  SquadError,
  type HubBootConfig,
  type HubChildStatus,
  type HubReady,
  type HubRpcCommand,
  type HubRpcNotice,
  type HubRpcOp,
  type HubRpcReply,
  type HubRpcResultMap,
  type HubState,
  type IdleLease,
  type ISquadHubStore,
  type IVault,
} from './contracts.js';
import { SquadHubServer } from './hubServer.js';
import { canonicalizeOrigin, hostKeyFingerprint, safeEqualString } from './tokens.js';

/** Optional pre-pinned nonce (read once at startup, then deleted from the environment). Boot nonce must match it. */
export const HUB_IPC_NONCE_ENV = 'ZEROFRAME_HUB_IPC_NONCE';
const NONCE_RE = /^[0-9a-f]{64}$/;
const UPLOAD_SWEEP_MS = 10 * 60 * 1000;

export interface HubChildFactories {
  openStore(config: HubBootConfig): ISquadHubStore | Promise<ISquadHubStore>;
  openVault(config: HubBootConfig, store: ISquadHubStore): IVault | Promise<IVault>;
}

export interface HubChildChannel {
  send(msg: HubRpcReply | HubRpcNotice): void;
  onMessage(fn: (msg: unknown) => void): void;
}

export interface HubChildRuntimeOptions {
  /** Pre-pinned nonce (e.g. from env); when set, `boot.nonce` must equal it. */
  expectedNonce?: string | null;
  exit?: (code: number) => void;
  now?: () => number;
  log?: (msg: string) => void;
}

export class HubChildRuntime {
  private nonce: string | null = null;
  private generation: number | null = null;
  private state: HubState = 'off';
  private store: ISquadHubStore | null = null;
  private vault: IVault | null = null;
  private server: SquadHubServer | null = null;
  private config: HubBootConfig | null = null;
  private publicOrigin: string | null = null;
  private hostMemberId: string | null = null;
  private initialHostToken: string | null = null;
  private lease: IdleLease | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private shuttingDown: Promise<void> | null = null;
  private finalizeRunning = false;
  private readonly now: () => number;

  constructor(private readonly factories: HubChildFactories, private readonly channel: HubChildChannel, private readonly opts: HubChildRuntimeOptions = {}) {
    this.now = opts.now ?? Date.now;
    channel.onMessage((m) => {
      void this.handle(m);
    });
  }

  hubServer(): SquadHubServer | null {
    return this.server;
  }

  isIdleLeaseHeld(): boolean {
    const l = this.lease;
    if (!l || !l.idle || l.generation !== this.generation) return false;
    return l.issuedAtMs + l.ttlMs > this.now();
  }

  async handle(raw: unknown): Promise<void> {
    let size = 0;
    try {
      size = Buffer.byteLength(JSON.stringify(raw) ?? '');
    } catch {
      return;
    }
    if (size > HUB_IPC_MAX_MESSAGE_BYTES) return;
    const msg = raw as any;
    if (!msg || typeof msg !== 'object' || msg.v !== HUB_IPC_VERSION || msg.dir !== 'core->hub') return;
    if (!Number.isSafeInteger(msg.generation) || !Number.isSafeInteger(msg.requestId)) return;
    const command = msg.command as HubRpcCommand | undefined;
    if (!command || typeof command !== 'object' || typeof (command as any).op !== 'string') return;

    if (this.nonce === null) {
      // Only `boot` may establish the channel nonce.
      if (command.op !== 'boot') return;
      const n = command.nonce;
      if (typeof n !== 'string' || !NONCE_RE.test(n) || !safeEqualString(n, String(msg.nonce ?? ''))) return;
      if (this.opts.expectedNonce && !safeEqualString(n, this.opts.expectedNonce)) return;
      this.nonce = n;
      this.generation = msg.generation;
    } else {
      if (!safeEqualString(String(msg.nonce ?? ''), this.nonce) || msg.generation !== this.generation) return;
      if (command.op === 'boot') return this.replyErr(msg.requestId, 'boot', new SquadError('invalid_request', 'already booted'));
    }

    try {
      const result = await this.dispatch(command);
      this.reply(msg.requestId, command.op, result);
    } catch (e) {
      const err = e instanceof SquadError ? e : new SquadError('internal', (e as Error)?.message ?? 'internal error', 500);
      this.replyErr(msg.requestId, command.op, err);
      if (command.op === 'boot') {
        this.state = 'failed';
        this.notice({ notice: 'fatal', data: { message: err.message } });
        await this.shutdown('boot failed', 0, 1);
      }
    }
  }

  private async dispatch(command: HubRpcCommand): Promise<HubRpcResultMap[HubRpcOp]> {
    if (command.op !== 'boot' && command.op !== 'status' && command.op !== 'shutdown' && !this.server) {
      throw new SquadError('hub_disabled', 'hub not booted', 409);
    }
    switch (command.op) {
      case 'boot': return this.boot(command.config);
      case 'status': return this.status();
      case 'set_origin': {
        if (command.publicOrigin === null) this.publicOrigin = null;
        else {
          try {
            this.publicOrigin = canonicalizeOrigin(command.publicOrigin);
          } catch {
            throw new SquadError('invalid_request', 'publicOrigin must be an http(s) origin');
          }
        }
        return { publicOrigin: this.publicOrigin };
      }
      case 'invite': {
        const maxUses = Number(command.maxUses);
        const expiresInMs = Number(command.expiresInMs);
        if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 20) throw new SquadError('invalid_request', 'maxUses must be 1..20');
        if (!Number.isFinite(expiresInMs) || expiresInMs < 60_000 || expiresInMs > 7 * 24 * 3600_000) throw new SquadError('invalid_request', 'expiresInMs out of range');
        return this.store!.createInvite({ createdBy: this.hostMemberId!, maxUses, expiresInMs });
      }
      case 'list_members': return this.store!.listMembers();
      case 'revoke_member': {
        if (command.memberId === this.hostMemberId) throw new SquadError('forbidden', 'cannot revoke the host', 403);
        return this.server!.revokeMember(String(command.memberId));
      }
      case 'revoke_invite':
        this.store!.revokeInvite(String(command.inviteId));
        return { ok: true };
      case 'host_token': {
        const token = this.initialHostToken ?? this.store!.rotateHostToken();
        this.initialHostToken = null;
        return { memberId: this.hostMemberId!, token };
      }
      case 'idle_lease': {
        const l = command.lease;
        const valid = l && l.generation === this.generation && Number.isSafeInteger(l.seq) && (!this.lease || l.seq > this.lease.seq)
          && Number.isFinite(l.ttlMs) && l.ttlMs > 0 && Number.isFinite(l.issuedAtMs);
        if (!valid) return { accepted: false };
        this.lease = { generation: l.generation, seq: l.seq, idle: !!l.idle, ttlMs: l.ttlMs, issuedAtMs: l.issuedAtMs };
        // Not isIdleLeaseHeld(): a lease that ran out says nothing about a game.
        this.server!.setHostPlaying(!this.lease.idle);
        if (this.isIdleLeaseHeld()) this.kickFinalize();
        return { accepted: true };
      }
      case 'shutdown': {
        const grace = Math.min(Math.max(0, Number(command.graceMs) || 0), HUB_SHUTDOWN_GRACE_MS);
        setImmediate(() => void this.shutdown(command.reason || 'shutdown', grace, 0));
        return { ok: true };
      }
      default:
        throw new SquadError('invalid_request', 'unknown op');
    }
  }

  private async boot(config: HubBootConfig): Promise<HubReady> {
    if (!config || typeof config !== 'object') throw new SquadError('invalid_request', 'config required');
    for (const k of ['stateDir', 'dbPath', 'vaultDir'] as const) {
      if (typeof config[k] !== 'string' || !path.isAbsolute(config[k])) throw new SquadError('invalid_request', `${k} must be absolute`);
    }
    if (!Number.isInteger(config.preferredPort) || config.preferredPort < 0 || config.preferredPort > 65535) throw new SquadError('invalid_request', 'bad preferredPort');
    if (config.preferredPort !== 0 && config.preferredPort === config.corePort) throw new SquadError('invalid_request', 'hub port must differ from core port');
    this.state = 'starting';
    this.config = config;
    this.publicOrigin = config.publicOrigin ? canonicalizeOrigin(config.publicOrigin) : null;

    const store = await this.factories.openStore(config);
    this.store = store;
    const patch: Parameters<ISquadHubStore['updateConfig']>[0] = {};
    if (config.hubName) patch.hubName = config.hubName;
    if (config.maxVaultBytes && config.maxVaultBytes > 0) patch.maxVaultBytes = config.maxVaultBytes;
    if (Object.keys(patch).length) store.updateConfig(patch);
    const host = store.ensureHostMember(config.hostDisplayName || 'Host');
    this.hostMemberId = host.member.id;
    this.initialHostToken = host.token;

    const vault = await this.factories.openVault(config, store);
    this.vault = vault;
    await vault.reconcileStaged(store);
    const sessionEpoch = store.advanceSessionEpoch();

    const server = new SquadHubServer({
      store,
      vault,
      sessionEpoch,
      preferredPort: config.preferredPort,
      portProbeSpan: config.portProbeSpan,
      corePort: config.corePort,
      getPublicOrigin: () => this.publicOrigin,
      isIdleLeaseHeld: () => this.isIdleLeaseHeld(),
      now: this.now,
      log: this.opts.log,
    });
    this.server = server;
    const boundPort = await server.listen();
    if (boundPort === config.corePort) {
      await server.close();
      throw new SquadError('internal', 'bound the core port');
    }
    this.sweepTimer = setInterval(() => this.sweepExpiredUploads(), UPLOAD_SWEEP_MS);
    this.sweepTimer.unref?.();
    this.state = 'ready';
    const ready: HubReady = {
      generation: this.generation!,
      hubId: store.getConfig().hubId,
      boundPort,
      sessionEpoch,
      hostKeyFingerprint: hostKeyFingerprint(store.getHostIdentity().publicKeyPem),
    };
    this.notice({ notice: 'ready', data: ready });
    return ready;
  }

  private status(): HubChildStatus {
    const cfg = this.store?.getConfig();
    return {
      generation: this.generation ?? 0,
      state: this.state,
      boundPort: this.server?.boundPort() ?? null,
      memberCount: this.store ? this.store.listMembers().filter((m) => m.status === 'active').length : 0,
      socketCount: this.server?.realtime.socketCount() ?? 0,
      friendsOnline: this.server?.realtime.friendsOnline() ?? 0,
      vaultUsedBytes: this.store?.vaultUsedBytes() ?? 0,
      vaultMaxBytes: cfg?.maxVaultBytes ?? 0,
      hubName: cfg?.hubName ?? null,
      backgroundPaused: !this.isIdleLeaseHeld(),
    };
  }

  private kickFinalize(): void {
    if (this.finalizeRunning || !this.server) return;
    this.finalizeRunning = true;
    this.server
      .finalizePendingUploads()
      .catch((e) => this.opts.log?.(`[squad-hub] finalize sweep failed: ${(e as Error)?.message}`))
      .finally(() => {
        this.finalizeRunning = false;
      });
  }

  private sweepExpiredUploads(): void {
    if (!this.store || !this.vault) return;
    try {
      for (const s of this.store.listExpiredUploads(this.now())) {
        if (s.state === 'finalizing') continue;
        this.vault.removeUploadDir(s.id);
        this.store.deleteUpload(s.id);
      }
    } catch (e) {
      this.opts.log?.(`[squad-hub] upload sweep failed: ${(e as Error)?.message}`);
    }
  }

  async shutdown(reason: string, graceMs = HUB_SHUTDOWN_GRACE_MS, code = 0): Promise<void> {
    if (this.shuttingDown) return this.shuttingDown;
    this.shuttingDown = (async () => {
      this.state = 'stopping';
      if (this.sweepTimer) clearInterval(this.sweepTimer);
      const work = (async () => {
        try {
          this.server?.realtime.broadcast('hub.shutdown', { reason }, { kind: 'all_members' });
        } catch { /* ignore */ }
        await this.server?.close().catch(() => undefined);
        try {
          this.store?.close();
        } catch { /* ignore */ }
      })();
      await Promise.race([work, new Promise((r) => setTimeout(r, Math.max(graceMs, 250)).unref?.())]);
      this.state = 'off';
      this.opts.exit?.(code);
    })();
    return this.shuttingDown;
  }

  private reply<O extends HubRpcOp>(requestId: number, op: O, result: HubRpcResultMap[O]): void {
    this.send({ v: HUB_IPC_VERSION, dir: 'hub->core', kind: 'reply', generation: this.generation!, requestId, nonce: this.nonce!, ok: true, op, result } as HubRpcReply);
  }

  private replyErr(requestId: number, op: HubRpcOp, err: SquadError): void {
    this.send({ v: HUB_IPC_VERSION, dir: 'hub->core', kind: 'reply', generation: this.generation!, requestId, nonce: this.nonce!, ok: false, op, error: { code: err.code, message: err.message } } as HubRpcReply);
  }

  private notice(n: Pick<HubRpcNotice, 'notice' | 'data'>): void {
    if (this.nonce === null || this.generation === null) return;
    this.send({ v: HUB_IPC_VERSION, dir: 'hub->core', kind: 'notice', generation: this.generation, nonce: this.nonce, ...n } as HubRpcNotice);
  }

  private send(msg: HubRpcReply | HubRpcNotice): void {
    try {
      this.channel.send(msg);
    } catch { /* channel gone */ }
  }
}

// =====================================================================================
// Process bootstrap
// =====================================================================================

/**
 * Resolve store/vault factories at runtime. Preferred: a `./hubWiring.js` module exporting `hubChildFactories`.
 * Fallback: `./hubStore.js` + `./hubVault.js` exporting `openSquadHubStore|createSquadHubStore(config)` and
 * `openSquadVault|createSquadVault(config, store)`. Dynamic specifiers keep W2 compiling before W1 lands.
 */
export async function loadDefaultFactories(): Promise<HubChildFactories> {
  const imp = async (spec: string): Promise<any | null> => {
    try {
      return await import(new URL(spec, import.meta.url).href);
    } catch {
      return null;
    }
  };
  const wiring = await imp('./hubWiring.js');
  if (wiring?.hubChildFactories) return wiring.hubChildFactories as HubChildFactories;
  const storeMod = await imp('./hubStore.js');
  const vaultMod = await imp('./hubVault.js');
  const openStore = storeMod?.openSquadHubStore ?? storeMod?.createSquadHubStore;
  const openVault = vaultMod?.openSquadVault ?? vaultMod?.createSquadVault ?? vaultMod?.openVault ?? vaultMod?.createVault;
  if (typeof openStore !== 'function' || typeof openVault !== 'function') {
    throw new Error('squad hub store/vault factories not found (expected ./hubWiring.js hubChildFactories)');
  }
  return { openStore, openVault };
}

export function startHubChildProcess(factories: HubChildFactories, early?: { queue: unknown[]; listener: (m: unknown) => void }): HubChildRuntime {
  if (typeof process.send !== 'function') throw new Error('hub child must be forked with an IPC channel');
  const expectedNonce = process.env[HUB_IPC_NONCE_ENV] ?? null;
  delete process.env[HUB_IPC_NONCE_ENV];
  const runtime = new HubChildRuntime(
    factories,
    {
      send: (m) => {
        if (process.connected) process.send!(m);
      },
      onMessage: (fn) => {
        process.on('message', fn);
        if (early) {
          process.off('message', early.listener);
          for (const m of early.queue.splice(0)) fn(m);
        }
      },
    },
    {
      expectedNonce: expectedNonce && NONCE_RE.test(expectedNonce) ? expectedNonce : null,
      exit: (code) => process.exit(code),
      log: (m) => process.stderr.write(`${m}\n`),
    },
  );
  const stop = (why: string) => void runtime.shutdown(why, HUB_SHUTDOWN_GRACE_MS, 0);
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  // Core went away: never outlive the supervisor.
  process.once('disconnect', () => stop('parent disconnected'));
  return runtime;
}

function isMainModule(): boolean {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // Buffer IPC messages (e.g. `boot`) that arrive while factories load; unhandled 'message' events are dropped.
  const queue: unknown[] = [];
  const listener = (m: unknown) => {
    if (queue.length < 16) queue.push(m);
  };
  process.on('message', listener);
  loadDefaultFactories()
    .then((f) => startHubChildProcess(f, { queue, listener }))
    .catch((e) => {
      process.stderr.write(`[squad-hub] fatal: ${(e as Error)?.message}\n`);
      process.exit(1);
    });
}
