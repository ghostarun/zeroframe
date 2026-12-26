// ZeroFrame Squad — core (:4410) orchestration (W5). Owns the HubSupervisor (host side), the CloudflaredManager,
// the friend SquadClient and the host's in-process SquadClient (auto-connected with `host_token` over IPC so the
// host sees its own Locker Room). Never opens the hub store / vault. No DTO carries tokens or keys.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SQUAD_DEFAULT_PORT_CANARY,
  SQUAD_DEFAULT_PORT_STABLE,
  SQUAD_PORT_PROBE_SPAN,
  SquadError,
  type ClientCredential,
  type FeedItem,
  type FeedResponse,
  type HubBootConfig,
  type HubChildStatus,
  type HubMember,
  type HubReady,
  type ICloudflaredManager,
  type IdleGate,
  type IHubSupervisor,
  type ReactionEmoji,
  type ShareExpiry,
  type ShareLink,
  type SquadStatusDto,
  type TunnelMode,
  type TunnelStatus,
  type UploadJobStatus,
} from './contracts.js';
import { CloudflaredManager } from './cloudflaredManager.js';
import { HubSupervisor } from './hubSupervisor.js';
import { SquadClient, type ReviewRoomSession, type SquadClientOptions } from './squadClient.js';
import type { ReviewControlMode, ReviewRoom } from './reviewRoomProtocol.js';
import { canonicalizeOrigin, newId } from './tokens.js';
import { planShare, renderShareFile, type ShareSource } from './squadShareFile.js';
import { SquadTogether, type SquadTogetherOptions } from './squadTogether.js';
import {
  MultiPovError,
  renderDirectorCut,
  renderQuadGrid,
  type DirectorCutOptions,
  type QuadGridOptions,
} from './multiPovExporter.js';

export interface MultiPovQuadInput {
  povs: Array<{ assetId: string; label: string; syncOffsetMs: number; muted?: boolean }>;
  preset: QuadGridOptions['preset'];
  maxDurationSec?: number;
  startSec?: number;
  title?: string;
}

export interface MultiPovDirectorInput {
  cuts: Array<{ assetId: string; startSec: number; endSec: number; label: string }>;
  format: DirectorCutOptions['format'];
  title?: string;
}

export interface SquadSseSink { broadcast(event: string, data: unknown): void }

export interface SquadServiceOptions {
  /** Root for hub state + client credentials. Resolved lazily (nothing touches disk until squad is used). */
  stateDir: string | (() => string);
  corePort: number;
  sse?: SquadSseSink;
  isGameActive?: () => boolean;
  /** Resolve a local library clip for share-clip. */
  resolveClip?: (clipId: string) => ShareSource | null;
  /** "Played together": what happens on this PC. */
  together?: Pick<SquadTogetherOptions, 'matchNow' | 'gameNow' | 'listClips' | 'markersOfMatch' | 'extract'>;
  /** Render override (tests). */
  renderShare?: SquadTogetherOptions['extract'];
  /** Hub listen port (0 = ephemeral, tests). Default 4440 (stable) / 4442 (canary). */
  hubPort?: number;
  createSupervisor?: () => IHubSupervisor;
  createTunnel?: () => ICloudflaredManager;
  /** Phase 2 multi-POV render output dir (default `<stateDir>/exports`). */
  exportsDir?: string | (() => string);
  /** Phase 2: resolve a hub asset to a local file (default: download via a signed URL into `<stateDir>/pov-cache`). */
  resolveAssetFile?: (assetId: string) => Promise<string>;
  /** Phase 2: render overrides (tests). Default = multiPovExporter.renderQuadGrid / renderDirectorCut. */
  renderQuadGrid?: typeof renderQuadGrid;
  renderDirectorCut?: typeof renderDirectorCut;
  /** Extra SquadClient options (tests: reconnect / upload tuning). */
  clientOptions?: Partial<Omit<SquadClientOptions, 'dataDir' | 'idleGate'>>;
  /** Waits before each new try to host again after a restart (tests). */
  resumeHostRetryMs?: number[];
  log?: (msg: string) => void;
}

export interface EnableHostInput {
  tunnelMode: TunnelMode;
  displayName: string;
  hubName?: string | null;
  namedToken?: string;
  namedPublicUrl?: string;
}

/** What is needed to host again after a restart. A named tunnel needs its token, which is never stored. */
interface SavedHost { tunnelMode: 'quick' | 'off'; displayName: string; hubName: string | null; publicOrigin: string | null }

/** After a Windows start the network may need a moment. */
const RESUME_HOST_RETRY_MS = [15_000, 60_000, 300_000];

/** `path` is relative to the hub, because the hub address can change after a restart. */
interface SavedShareLink { hubId: string; memberId: string; path: string; share: ShareLink }

const STOPPED_TUNNEL: TunnelStatus = {
  state: 'stopped', mode: 'off', publicUrl: null, pid: null, restarts: 0, lastError: null, binaryPath: null, binaryVersion: null,
};

export class SquadService {
  private readonly opts: SquadServiceOptions;
  private resolvedDir: string | null = null;
  private supervisor: IHubSupervisor | null = null;
  private tunnel: ICloudflaredManager | null = null;
  private friend: SquadClient | null = null;
  private hostClient: SquadClient | null = null;
  private hostEnabled = false;
  private hostInput: EnableHostInput | null = null;
  /** Includes the named-tunnel token (memory only) so a restarted hub can re-point the tunnel. */
  private hostInputFull: EnableHostInput | null = null;
  private wiredPort: number | null = null;
  private publicOrigin: string | null = null;
  private lastChild: HubChildStatus | null = null;
  private wiredGeneration = 0;
  private enabling: Promise<SquadStatusDto> | null = null;
  private enablingInput: string | null = null;
  /** Counts every Start with new input and every Stop: only the last one counts. */
  private hostOrder = 0;
  private readonly idleListeners = new Set<(idleSafe: boolean) => void>();
  private readonly unsubs: Array<() => void> = [];
  private disposed = false;
  private resumeHostTimer: NodeJS.Timeout | null = null;
  private addressChanged = false;
  private outboxCleared = false;
  readonly together: SquadTogether;
  readonly idleGate: IdleGate;

  constructor(opts: SquadServiceOptions) {
    this.opts = opts;
    this.idleGate = {
      isGameActive: () => {
        try { return !!opts.isGameActive?.(); } catch { return true; }
      },
      onIdleChange: (fn) => {
        this.idleListeners.add(fn);
        return () => { this.idleListeners.delete(fn); };
      },
    };
    this.together = new SquadTogether({
      ...opts.together,
      idleGate: this.idleGate,
      stateDir: () => this.stateDir(),
      fetchImpl: opts.clientOptions?.fetchImpl,
      onChange: () => { if (!this.disposed) this.opts.sse?.broadcast('squad.feed', { t: 'requests' }); },
      log: opts.log,
    });
  }

  /** A match started, got its map or ended, or a game was opened or closed. Sends only changes; never throws. */
  refreshPresence(): void {
    try { this.together.refreshPresence(); } catch { /* the recording comes first */ }
  }

  // ===================================================================================
  // Infra
  // ===================================================================================
  stateDir(): string {
    if (!this.resolvedDir) {
      const d = typeof this.opts.stateDir === 'function' ? this.opts.stateDir() : this.opts.stateDir;
      this.resolvedDir = path.resolve(d);
    }
    return this.resolvedDir;
  }

  /** Called by the core game watcher on idle transitions (A2 lease + upload gate). */
  notifyIdleChange(idleSafe: boolean): void {
    this.supervisor?.sendIdleLease(idleSafe);
    for (const fn of [...this.idleListeners]) {
      try { fn(idleSafe); } catch { /* isolate */ }
    }
    this.refreshPresence();
  }

  private hub(): IHubSupervisor {
    if (!this.supervisor) {
      this.supervisor = this.opts.createSupervisor?.() ?? new HubSupervisor({ isGameActive: this.opts.isGameActive, log: this.opts.log });
      this.unsubs.push(this.supervisor.on('state', (s) => this.onHubState(s as string)));
      this.unsubs.push(this.supervisor.on('notice', (n) => {
        const notice = n as { notice: string; data: unknown };
        if (notice?.notice === 'status') this.lastChild = notice.data as HubChildStatus;
      }));
    }
    return this.supervisor;
  }

  private cloudflared(): ICloudflaredManager {
    if (!this.tunnel) {
      this.tunnel = this.opts.createTunnel?.() ?? new CloudflaredManager({ log: this.opts.log });
      this.unsubs.push(this.tunnel.on('status', () => this.pushStatus()));
    }
    return this.tunnel;
  }

  private makeClient(dir: string, persist: boolean): SquadClient {
    const client = new SquadClient({
      ...this.opts.clientOptions,
      dataDir: dir,
      idleGate: this.idleGate,
      persistCredential: persist,
    });
    this.unsubs.push(client.on('state', () => {
      this.together.follow(this.activeClient());
      this.pushStatus();
    }));
    this.unsubs.push(client.on('event', (e) => {
      if (this.activeClient() === client) this.opts.sse?.broadcast('squad.feed', e);
    }));
    this.unsubs.push(client.on('host', () => this.pushStatus()));
    this.unsubs.push(client.on('job', (j) => this.opts.sse?.broadcast('squad.job', j)));
    return client;
  }

  private friendClient(): SquadClient {
    if (!this.friend) this.friend = this.makeClient(path.join(this.stateDir(), 'client'), true);
    return this.friend;
  }

  private hostSideClient(): SquadClient {
    if (!this.hostClient) this.hostClient = this.makeClient(path.join(this.stateDir(), 'host-client'), false);
    return this.hostClient;
  }

  /** While hosting, the Locker Room shows the host's own hub; otherwise the friend credential. */
  private activeClient(): SquadClient | null {
    if (this.hostEnabled && this.hostClient?.credential()) return this.hostClient;
    return this.friend ?? (this.hasPersistedFriend() ? this.friendClient() : null);
  }

  private hasPersistedFriend(): boolean {
    try {
      return fs.existsSync(path.join(this.stateDir(), 'client', 'squad-client.json'));
    } catch {
      return false;
    }
  }

  private requireActiveClient(): SquadClient {
    const c = this.activeClient();
    if (!c || !c.credential()) throw new SquadError('unauthorized', 'not connected to a squad hub', 409);
    return c;
  }

  /** Controller boot: resume a persisted friend credential's realtime connection and the hub that was running. */
  resumePersisted(): void {
    if (this.disposed) return;
    if (this.hasPersistedFriend()) this.friendClient().start();
    this.resumeHost(0);
  }

  private resumeHost(attempt: number): void {
    const saved = this.loadSavedHost();
    if (!saved || this.disposed || this.hostEnabled || this.enabling) return;
    const { publicOrigin: before, ...input } = saved;
    this.enableHost(input).then(
      () => {
        this.addressChanged = input.tunnelMode === 'quick' && this.publicOrigin !== before;
        this.pushStatus();
      },
      (e) => {
        this.opts.log?.(`[squad] hosting again failed: ${(e as Error)?.message}`);
        const wait = (this.opts.resumeHostRetryMs ?? RESUME_HOST_RETRY_MS)[attempt];
        if (wait === undefined || this.disposed) return;
        this.resumeHostTimer = setTimeout(() => this.resumeHost(attempt + 1), wait);
        this.resumeHostTimer.unref();
      },
    );
  }

  private savedHostFile(): string {
    return path.join(this.stateDir(), 'hosting.json');
  }

  private loadSavedHost(): SavedHost | null {
    try {
      const s = JSON.parse(fs.readFileSync(this.savedHostFile(), 'utf8')) as SavedHost;
      if ((s?.tunnelMode !== 'quick' && s?.tunnelMode !== 'off') || typeof s.displayName !== 'string' || !s.displayName) return null;
      return { tunnelMode: s.tunnelMode, displayName: s.displayName, hubName: s.hubName ?? null, publicOrigin: s.publicOrigin ?? null };
    } catch {
      return null;
    }
  }

  /** null (stopped, or a tunnel that needs a token): nothing is started at the next boot. */
  private saveHost(input: EnableHostInput | null): void {
    const file = this.savedHostFile();
    try {
      if (!input || input.tunnelMode === 'named') return void fs.rmSync(file, { force: true });
      const saved: SavedHost = {
        tunnelMode: input.tunnelMode, displayName: input.displayName, hubName: input.hubName ?? null, publicOrigin: this.publicOrigin,
      };
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(saved, null, 2), 'utf8');
      fs.renameSync(`${file}.tmp`, file);
    } catch (e) {
      this.opts.log?.(`[squad] could not save the hosting state: ${(e as Error)?.message}`);
    }
  }

  private pushStatus(): void {
    if (!this.opts.sse || this.disposed) return;
    this.status(false).then((s) => this.opts.sse?.broadcast('squad.status', s)).catch(() => undefined);
  }

  // ===================================================================================
  // Status
  // ===================================================================================
  async status(refresh = true): Promise<SquadStatusDto> {
    const sup = this.supervisor;
    if (refresh && sup && sup.state() === 'ready') {
      try { this.lastChild = await sup.call({ op: 'status' }); } catch { /* keep last */ }
    }
    const child = sup && sup.state() !== 'off' ? this.lastChild : null;
    const client = this.activeClient();
    const cred = client?.credential() ?? null;
    return {
      host: {
        enabled: this.hostEnabled,
        hubState: sup?.state() ?? 'off',
        port: child?.boundPort ?? (sup && 'lastReady' in sup ? ((sup as HubSupervisor).lastReady()?.boundPort ?? null) : null),
        tunnel: this.tunnel?.status() ?? { ...STOPPED_TUNNEL },
        memberCount: child?.memberCount ?? 0,
        vaultUsedBytes: child?.vaultUsedBytes ?? 0,
        vaultMaxBytes: child?.vaultMaxBytes ?? 0,
        hubName: child?.hubName ?? null,
        friendsOnline: child?.friendsOnline ?? null,
        addressChanged: this.hostEnabled && this.addressChanged,
      },
      client: {
        state: client?.state() ?? 'disconnected',
        hubUrl: cred ? (client === this.hostClient ? this.publicOrigin ?? cred.hubUrl : cred.hubUrl) : null,
        hubName: cred?.hubName || null,
        memberId: cred?.memberId ?? null,
        displayName: cred?.displayName ?? null,
        jobs: client?.jobs() ?? [],
        hostPlaying: !!client && client !== this.hostClient && client.hostPlaying(),
      },
    };
  }

  // ===================================================================================
  // Host
  // ===================================================================================
  enableHost(input: EnableHostInput): Promise<SquadStatusDto> {
    const running = this.enabling;
    // Without a hub name the saved input holds null, a new one undefined.
    const wanted = JSON.stringify([input.tunnelMode, input.displayName, input.hubName, input.namedToken, input.namedPublicUrl]);
    if (running && wanted === this.enablingInput) return running;
    const order = ++this.hostOrder;
    this.enablingInput = wanted;
    // The old hub may still be coming back after a restart. What was entered now counts, not what was saved.
    if (running) void this.tunnel?.stop().catch(() => undefined); // waiting for its address can take most of a minute
    const start = (running ? running.then(() => undefined, () => undefined) : Promise.resolve())
      .then(() => this.doEnableHost(input, order))
      .finally(() => { if (this.enabling === start) this.enabling = null; });
    this.enabling = start;
    return start;
  }

  private assertStillWanted(order: number): void {
    if (order !== this.hostOrder) throw new SquadError('hub_disabled', 'Hosting was stopped before the link was ready.', 409);
  }

  private async doEnableHost(input: EnableHostInput, order: number): Promise<SquadStatusDto> {
    if (this.disposed) throw new SquadError('hub_disabled', 'controller shutting down', 503);
    this.assertStillWanted(order);
    const sup = this.hub();
    const dir = path.join(this.stateDir(), 'hub');
    fs.mkdirSync(dir, { recursive: true });
    const config: HubBootConfig = {
      stateDir: dir,
      dbPath: path.join(dir, 'squad-hub.sqlite'),
      vaultDir: path.join(dir, 'vault'),
      preferredPort: this.opts.hubPort ?? (process.env.ZEROFRAME_CHANNEL === 'canary' ? SQUAD_DEFAULT_PORT_CANARY : SQUAD_DEFAULT_PORT_STABLE),
      portProbeSpan: SQUAD_PORT_PROBE_SPAN,
      corePort: this.opts.corePort,
      hostDisplayName: input.displayName,
      hubName: input.hubName ?? null,
      maxVaultBytes: null,
      publicOrigin: null,
    };
    const ready = await sup.start(config);
    this.hostInput = { ...input, namedToken: undefined };
    this.hostInputFull = { ...input };
    try {
      this.assertStillWanted(order);
      let origin = `http://127.0.0.1:${ready.boundPort}`;
      if (input.tunnelMode !== 'off') {
        const t = await this.cloudflared().start({
          mode: input.tunnelMode,
          targetPort: ready.boundPort,
          namedToken: input.namedToken,
          namedPublicUrl: input.namedPublicUrl,
        });
        if (!t.publicUrl) throw new SquadError('internal', 'tunnel came online without a public URL', 502);
        origin = t.publicUrl;
      }
      this.assertStillWanted(order);
      this.publicOrigin = canonicalizeOrigin(origin);
      this.hostEnabled = true;
      await this.wireHost(ready);
      this.assertStillWanted(order);
      this.addressChanged = false;
      this.saveHost(input);
    } catch (e) {
      this.hostEnabled = false;
      this.publicOrigin = null;
      await this.tunnel?.stop().catch(() => undefined);
      await sup.stop('host enable failed').catch(() => undefined);
      throw e;
    }
    return this.status();
  }

  /** set_origin + host_token => the host's own in-process client joins its Locker Room over loopback. */
  private async wireHost(ready: HubReady): Promise<void> {
    const sup = this.hub();
    this.wiredGeneration = ready.generation;
    this.wiredPort = ready.boundPort;
    await sup.call({ op: 'set_origin', publicOrigin: this.publicOrigin });
    const { memberId, token } = await sup.call({ op: 'host_token' });
    await this.hostSideClient().adoptCredential({
      hubId: ready.hubId,
      hubUrl: `http://127.0.0.1:${ready.boundPort}`,
      memberId,
      memberToken: token,
      displayName: this.hostInput?.displayName ?? 'Host',
      // The host never rebinds its in-process client (it re-adopts after every hub restart), so no key is pinned.
      hostPublicKeyPem: '',
      sessionEpoch: ready.sessionEpoch,
    });
    this.pushStatus();
  }

  /**
   * A2 restart recovery: a supervisor-restarted hub gets its origin back (re-pointing the tunnel if the hub had to
   * bind a different port — friends then Rebind to the new URL) and the host client re-adopts a rotated host token.
   */
  private onHubState(s: string): void {
    this.pushStatus();
    const sup = this.supervisor as HubSupervisor | null;
    if (s !== 'ready' || !this.hostEnabled || !sup || typeof sup.lastReady !== 'function') return;
    const ready = sup.lastReady();
    if (!ready || ready.generation === this.wiredGeneration) return;
    this.wiredGeneration = ready.generation;
    this.rewireAfterRestart(ready).catch((e) => this.opts.log?.(`[squad] host rewire failed: ${(e as Error)?.message}`));
  }

  private async rewireAfterRestart(ready: HubReady): Promise<void> {
    const input = this.hostInputFull;
    if (!input) return;
    if (ready.boundPort !== this.wiredPort) {
      if (input.tunnelMode === 'off') {
        this.publicOrigin = `http://127.0.0.1:${ready.boundPort}`;
      } else {
        await this.tunnel?.stop().catch(() => undefined);
        const t = await this.cloudflared().start({ mode: input.tunnelMode, targetPort: ready.boundPort, namedToken: input.namedToken, namedPublicUrl: input.namedPublicUrl });
        if (t.publicUrl) {
          const origin = canonicalizeOrigin(t.publicUrl);
          if (origin !== this.publicOrigin) this.addressChanged = true;
          this.publicOrigin = origin;
        }
      }
    }
    await this.wireHost(ready);
  }

  /** The host copied the new address to send it to friends, so the note about it has done its job. */
  confirmAddressCopied(url: string): Promise<SquadStatusDto> {
    if (url === this.publicOrigin) this.addressChanged = false;
    return this.status(false);
  }

  async disableHost(): Promise<SquadStatusDto> {
    this.hostOrder += 1; // also ends a start that is still under way
    this.enablingInput = null;
    this.hostEnabled = false;
    if (this.resumeHostTimer) clearTimeout(this.resumeHostTimer);
    this.saveHost(null);
    this.hostInputFull = null;
    this.publicOrigin = null;
    await this.hostClient?.disconnect({ forget: true }).catch(() => undefined);
    await this.tunnel?.stop().catch(() => undefined);
    await this.supervisor?.stop('host disabled').catch(() => undefined);
    this.lastChild = null;
    this.together.follow(this.activeClient());
    return this.status(false);
  }

  async installCloudflared(): Promise<TunnelStatus> {
    await this.cloudflared().install();
    return this.cloudflared().status();
  }

  async createInvite(input: { maxUses?: number; expiresInHours?: number }): Promise<{ code: string; hubUrl: string; inviteText: string; squadLink: string }> {
    if (!this.hostEnabled || !this.publicOrigin) throw new SquadError('hub_disabled', 'start hosting first', 409);
    const maxUses = input.maxUses ?? 5;
    const hours = input.expiresInHours ?? 24;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 20) throw new SquadError('invalid_request', 'maxUses must be 1..20');
    if (!Number.isFinite(hours) || hours < 1 || hours > 168) throw new SquadError('invalid_request', 'expiresInHours must be 1..168');
    const { code } = await this.hub().call({ op: 'invite', maxUses, expiresInMs: Math.round(hours * 3600_000) });
    const hubUrl = this.publicOrigin;
    const squadLink = `${hubUrl}/?zf=join&code=${encodeURIComponent(code)}`;
    const inviteText = `Join my ZeroFrame squad. Open Squad in ZeroFrame and paste this:\n${squadLink}`;
    return { code, hubUrl, inviteText, squadLink };
  }

  async listMembers(): Promise<HubMember[]> {
    if (!this.hostEnabled) throw new SquadError('hub_disabled', 'start hosting first', 409);
    return this.hub().call({ op: 'list_members' });
  }

  async revokeMember(memberId: string): Promise<HubMember> {
    if (!this.hostEnabled) throw new SquadError('hub_disabled', 'start hosting first', 409);
    const m = await this.hub().call({ op: 'revoke_member', memberId });
    if (!m) throw new SquadError('not_found', 'member not found', 404);
    this.pushStatus();
    return m;
  }

  // ===================================================================================
  // Friend / client
  // ===================================================================================
  async join(input: { hubUrl: string; inviteCode: string; displayName: string }): Promise<SquadStatusDto> {
    if (this.hostEnabled || this.enabling) throw new SquadError('invalid_request', 'Your own squad is running. Stop it before you join a friend.', 409);
    await this.friendClient().connect(input);
    return this.status(false);
  }

  async rebind(hubUrl: string): Promise<SquadStatusDto> {
    await this.friendClient().rebind(hubUrl);
    return this.status(false);
  }

  /** Go online again with the access that Disconnect keeps (the same step as after a controller restart). */
  async reconnect(): Promise<SquadStatusDto> {
    const client = this.friendClient();
    if (client.state() === 'disconnected') client.start();
    return this.status(false);
  }

  async disconnect(opts: { forget?: boolean }): Promise<SquadStatusDto> {
    await this.friendClient().disconnect({ forget: !!opts.forget });
    return this.status(false);
  }

  async feed(before: string | null): Promise<FeedResponse> {
    const c = this.activeClient();
    if (!c || !c.credential()) return { items: [], nextBefore: null };
    return c.feed(before);
  }

  /** A converted copy that a crash left behind is of no use to anyone. */
  private outbox(): string {
    const dir = path.join(this.stateDir(), 'outbox');
    if (!this.outboxCleared) {
      this.outboxCleared = true;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* in use */ }
    }
    return dir;
  }

  shareClip(input: { clipId: string; title?: string; includeDiscordAudio?: boolean; startSec?: number; endSec?: number }): UploadJobStatus {
    const client = this.requireActiveClient();
    const clip = this.opts.resolveClip?.(input.clipId) ?? null;
    if (!clip || !clip.filePath || !fs.existsSync(clip.filePath)) throw new SquadError('not_found', 'clip not found', 404);
    const title = (input.title ?? '').trim().slice(0, 120) || clip.title || path.basename(clip.filePath);
    const plan = planShare(clip, { startSec: input.startSec, endSec: input.endSec, includeVoiceChat: !!input.includeDiscordAudio });
    return client.enqueueShare({
      localClipId: input.clipId, filePath: clip.filePath, title, includeDiscordAudio: plan.includesVoiceChat, durationSec: plan.durationSec,
      prepare: plan.asIs ? undefined : async (signal) => {
        const out = path.join(this.outbox(), `${newId('out')}.mp4`);
        const dispose = () => fs.rmSync(out, { force: true });
        try {
          await renderShareFile(clip, plan, out, { isGameActive: () => this.idleGate.isGameActive(), signal }, this.opts.renderShare);
        } catch (e) {
          dispose();
          throw e;
        }
        return { filePath: out, dispose };
      },
    });
  }

  removeJob(jobId: string): { ok: boolean } {
    return { ok: this.activeClient()?.removeJob(jobId) ?? false };
  }

  retryJob(jobId: string): UploadJobStatus {
    const job = this.requireActiveClient().retryJob(jobId);
    if (!job) throw new SquadError('not_found', 'upload not found', 404);
    return job;
  }

  async createShare(assetId: string, expiresIn: ShareExpiry): Promise<{ url: string; share: ShareLink }> {
    const client = this.requireActiveClient();
    const out = await client.createShareLink(assetId, expiresIn);
    const cred = client.credential();
    if (cred && out.url.startsWith(cred.hubUrl)) {
      this.saveShareLinks([
        ...this.loadShareLinks(),
        { hubId: cred.hubId, memberId: cred.memberId, path: out.url.slice(cred.hubUrl.length), share: out.share },
      ]);
    }
    return { url: this.publicUrlFor(client, out.url), share: out.share };
  }

  /** Active browser links made on this PC for the connected hub, newest first. */
  listShares(): { shares: Array<{ url: string; share: ShareLink }> } {
    const client = this.activeClient();
    const cred = client?.credential() ?? null;
    if (!client || !cred) return { shares: [] };
    const shares = this.loadShareLinks()
      .filter((s) => s.hubId === cred.hubId && s.memberId === cred.memberId)
      .map((s) => ({ url: this.publicUrlFor(client, cred.hubUrl + s.path), share: s.share }))
      .reverse();
    return { shares };
  }

  async revokeShare(shareId: string): Promise<{ ok: boolean }> {
    const links = this.loadShareLinks();
    const known = links.some((s) => s.share.id === shareId);
    let out: { ok: boolean };
    try {
      out = await this.requireActiveClient().revokeShareLink(shareId);
    } catch (e) {
      // The hub no longer has this link, so it is already off: only our own list still shows it.
      if (!known || !(e instanceof SquadError) || e.code !== 'not_found') throw e;
      out = { ok: true };
    }
    if (known && out.ok) this.saveShareLinks(this.loadShareLinks().filter((s) => s.share.id !== shareId));
    return out;
  }

  private shareLinksFile(): string {
    return path.join(this.stateDir(), 'share-links.json');
  }

  /** The hub only keeps a hash of a link and has no list route, so the links made here are remembered here. */
  private loadShareLinks(): SavedShareLink[] {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(this.shareLinksFile(), 'utf8')); } catch { return []; }
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    return (raw as SavedShareLink[]).filter((s) =>
      typeof s?.hubId === 'string' && typeof s.memberId === 'string' && typeof s.path === 'string' && typeof s.share?.id === 'string'
      && (!s.share.expiresAt || Date.parse(s.share.expiresAt) > now));
  }

  private saveShareLinks(links: SavedShareLink[]): void {
    const file = this.shareLinksFile();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(links, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch (e) {
      this.opts.log?.(`[squad] could not save the list of browser links: ${(e as Error)?.message}`);
    }
  }

  async signAsset(assetId: string): Promise<{ streamUrl: string; thumbUrl: string | null; expiresAtMs: number }> {
    return this.requireActiveClient().signAsset(assetId);
  }

  /** Take a posted clip off the hub, for everyone. The clip in the own library stays. */
  async deleteAsset(assetId: string): Promise<{ ok: boolean }> {
    const out = await this.requireActiveClient().deleteAsset(assetId);
    if (out.ok) this.saveShareLinks(this.loadShareLinks().filter((s) => s.share.assetId !== assetId));
    return out;
  }

  async react(assetId: string, emoji: ReactionEmoji, on: boolean): Promise<FeedItem> {
    return this.requireActiveClient().react(assetId, emoji, on);
  }

  // ===================================================================================
  // Phase 2: stacks, moments, multi-POV renders
  // ===================================================================================
  stacks(limit?: number): Promise<unknown> {
    this.together.follow(this.requireActiveClient());
    return this.together.stacks(limit);
  }

  async momentSuggestions(stackId: string): Promise<{ moments: ReturnType<SquadTogether['suggestions']> }> {
    this.together.follow(this.requireActiveClient());
    const stack = (await this.together.stacks(100)).stacks.find((s) => s.id === stackId);
    if (!stack) throw new SquadError('not_found', 'match not found', 404);
    return { moments: this.together.suggestions(stack) };
  }

  async confirmStack(stackId: string): Promise<unknown> {
    const out = await this.requireActiveClient().confirmStack(stackId);
    this.together.confirmedHere(stackId);
    return out;
  }

  async createMoment(input: { squadMatchId: string; momentUtc?: string | number; preSec?: number; postSec?: number; label?: string }): Promise<unknown> {
    const out = await this.requireActiveClient().createMoment(input);
    this.together.askedHere((out as { id: string }).id);
    return out;
  }

  getMoment(momentId: string): Promise<unknown> {
    return this.requireActiveClient().getMoment(momentId);
  }

  // ===================================================================================
  // Phase 3: frame-synced review rooms (on the connected hub, or the host's own hub while hosting)
  // ===================================================================================
  listReviews(): Promise<{ rooms: ReviewRoom[] }> {
    return this.requireActiveClient().listReviews();
  }

  async createReview(input: { assetId: string; title?: string; controlMode?: ReviewControlMode }): Promise<ReviewRoomSession & { roomToken: string; shareUrl: string }> {
    const client = this.requireActiveClient();
    const out = await client.createReview(input);
    // wsUrl / mediaUrl stay on the client's own origin (loopback for the host); the browser link must be public.
    return { ...out, shareUrl: this.publicUrlFor(client, out.shareUrl) };
  }

  openReview(roomId: string): Promise<ReviewRoomSession & { strokes: unknown[]; tags: unknown[] }> {
    return this.requireActiveClient().openReview(roomId);
  }

  revokeReview(roomId: string): Promise<{ ok: boolean; room: ReviewRoom | null; closedSockets: number }> {
    return this.requireActiveClient().revokeReview(roomId);
  }

  private exportsDir(): string {
    const d = this.opts.exportsDir;
    return path.resolve(d === undefined ? path.join(this.stateDir(), 'exports') : typeof d === 'function' ? d() : d);
  }

  private async assetFile(assetId: string): Promise<string> {
    if (this.opts.resolveAssetFile) return this.opts.resolveAssetFile(assetId);
    const client = this.requireActiveClient();
    const dest = path.join(this.stateDir(), 'pov-cache', `${assetId}.mp4`);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return dest;
    return client.downloadAsset(assetId, dest);
  }

  private outputPathFor(kind: string, title: string | undefined, suffix: string): string {
    const stem = (title ?? '').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '_').slice(0, 48) || 'Squad';
    const dir = this.exportsDir();
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `${stem}_${kind}_${suffix}_${Date.now()}.mp4`);
  }

  private renderGate(): { isGameActive: () => boolean } {
    if (this.idleGate.isGameActive()) throw new SquadError('invalid_request', 'A game is running. Try again when it is closed.', 409);
    return { isGameActive: () => this.idleGate.isGameActive() };
  }

  private mapRenderError(e: unknown): never {
    if (e instanceof MultiPovError) {
      throw new SquadError(e.status >= 500 ? 'internal' : 'invalid_request', e.message, e.status);
    }
    throw e;
  }

  async exportQuadGrid(input: MultiPovQuadInput): Promise<{ outputPath: string; bytes: number }> {
    const run = this.renderGate();
    try {
      const povs = [];
      for (const p of input.povs) {
        povs.push({ filePath: await this.assetFile(p.assetId), label: p.label, syncOffsetMs: p.syncOffsetMs, muted: p.muted, hasAudio: true });
      }
      const outputPath = this.outputPathFor('QuadGrid', input.title, input.preset);
      const render = this.opts.renderQuadGrid ?? renderQuadGrid;
      return await render({
        povs, outputPath, preset: input.preset,
        maxDurationSec: input.maxDurationSec ?? (input.preset === 'discord_10mb' ? 60 : 120),
        startSec: input.startSec,
      }, run);
    } catch (e) {
      return this.mapRenderError(e);
    }
  }

  async exportDirectorCut(input: MultiPovDirectorInput): Promise<{ outputPath: string; bytes: number }> {
    const run = this.renderGate();
    try {
      const files = new Map<string, string>();
      for (const c of input.cuts) {
        if (!files.has(c.assetId)) files.set(c.assetId, await this.assetFile(c.assetId));
      }
      const segments = input.cuts.map((c) => ({ filePath: files.get(c.assetId)!, startSec: c.startSec, endSec: c.endSec, label: c.label, hasAudio: true }));
      const outputPath = this.outputPathFor('DirectorCut', input.title, input.format);
      const render = this.opts.renderDirectorCut ?? renderDirectorCut;
      return await render({ segments, outputPath, format: input.format }, run);
    } catch (e) {
      return this.mapRenderError(e);
    }
  }

  /** Host share links are minted on loopback; rewrite them onto the public tunnel origin friends can reach. */
  private publicUrlFor(client: SquadClient, url: string): string {
    const cred: ClientCredential | null = client.credential();
    if (client !== this.hostClient || !cred || !this.publicOrigin) return url;
    return url.startsWith(cred.hubUrl) ? this.publicOrigin + url.slice(cred.hubUrl.length) : url;
  }

  // ===================================================================================
  // Dispose
  // ===================================================================================
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.resumeHostTimer) clearTimeout(this.resumeHostTimer);
    this.hostEnabled = false;
    for (const u of this.unsubs.splice(0)) {
      try { u(); } catch { /* ignore */ }
    }
    this.together.dispose();
    await Promise.allSettled([
      this.hostClient?.dispose(),
      this.friend?.dispose(),
      this.tunnel?.stop(),
      this.supervisor?.stop('controller shutdown'),
    ]);
  }
}

/** Default state dir: next to the controller DB, or a per-process temp dir for in-memory DBs (tests). */
export function defaultSquadStateDir(dbPath: string): string {
  if (process.env.ZEROFRAME_SQUAD_DIR) return process.env.ZEROFRAME_SQUAD_DIR;
  if (dbPath && dbPath !== ':memory:') return path.join(path.dirname(path.resolve(dbPath)), 'squad');
  return path.join(os.tmpdir(), `zeroframe-squad-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
}
