// ZeroFrame Squad — Phase 2 client engine (P2-W3):
//   * calibrateClockOffsetMs: 3-ping RTT median clock offset against GET /hub/time.
//   * SquadPresenceEmitter: derives idle / in_game presence from the IdleGate and emits deduped changes.
//   * SquadMomentPuller: trusted auto-upload of local POV clips for squad moments.
//
// PRIVACY GUARDRAIL (A4): a moment request auto-uploads ONLY when
//   autoUploadTrusted === true  AND  trustedMemberIds.has(req.requestedBy)  AND  confirmedStackIds.has(req.squadMatchId).
// Anything else lands in `pendingApproval` and waits for an explicit local `approve(momentId)`.
// IDLE GATE: while a game is active, no FFmpeg extraction and no uploads run; jobs sit in
// `deferred_game_active` and resume automatically once the gate reports idle.
//
// Everything is constructor-injected (no ControllerContext): W5 wires extractPovFn -> multiPovExporter.ts,
// uploadFn -> uploadFileChunked (see createChunkedUploadFn) and attachFn -> hub moment attach.
import { uploadFileChunked } from './chunkUploader.js';
import type { HubEventMap, IdleGate, TimeResponse } from './contracts.js';

// =====================================================================================
// Clock sync
// =====================================================================================
export interface ClockSample { offsetMs: number; rttMs: number; serverUtcMs: number }

export interface CalibrateClockOptions {
  /** /hub/time is bearer-authenticated on the hub. */
  memberToken?: string;
  /** Injectable local clock (tests). */
  now?: () => number;
  signal?: AbortSignal;
}

export function medianOf(values: number[]): number {
  if (values.length === 0) throw new Error('median of empty set');
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** One RTT ping: offset = serverUtcMs - local midpoint of the request. */
export async function sampleClockOffset(hubOrigin: string, fetchFn: typeof fetch = fetch, opts: CalibrateClockOptions = {}): Promise<ClockSample> {
  const now = opts.now ?? Date.now;
  const origin = hubOrigin.replace(/\/+$/, '');
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.memberToken) headers.authorization = `Bearer ${opts.memberToken}`;
  const t0 = now();
  const res = await fetchFn(`${origin}/hub/time`, { method: 'GET', headers, redirect: 'manual', signal: opts.signal });
  const t1 = now();
  if (res.status !== 200) throw new Error(`/hub/time responded ${res.status}`);
  const body = (await res.json()) as TimeResponse;
  if (!body || typeof body.serverUtcMs !== 'number' || !Number.isFinite(body.serverUtcMs)) throw new Error('malformed /hub/time response');
  const midpoint = (t0 + t1) / 2;
  return { offsetMs: body.serverUtcMs - midpoint, rttMs: t1 - t0, serverUtcMs: body.serverUtcMs };
}

/**
 * Performs `samples` (default 3) tiny RTT pings to GET <hubOrigin>/hub/time and returns the median
 * clockOffsetMs = serverUtcMs - localMidpointMs. serverTime ≈ localTime + clockOffsetMs.
 */
export async function calibrateClockOffsetMs(
  hubOrigin: string,
  fetchFn: typeof fetch = fetch,
  samples = 3,
  opts: CalibrateClockOptions = {},
): Promise<number> {
  const n = Math.max(1, Math.floor(samples));
  const offsets: number[] = [];
  for (let i = 0; i < n; i++) offsets.push((await sampleClockOffset(hubOrigin, fetchFn, opts)).offsetMs);
  return Math.round(medianOf(offsets));
}

// =====================================================================================
// Presence
// =====================================================================================
export type SquadPresence = HubEventMap['presence.updated']['presence'];

export interface PresenceEmitterOptions {
  idleGate: IdleGate;
  send: (presence: SquadPresence) => void | Promise<void>;
  /** Optional refinement: game active AND inside a tracked match => 'in_match'. */
  inMatch?: () => boolean;
}

/** Emits presence only on change; never throws out of the gate callback. */
export class SquadPresenceEmitter {
  private last: SquadPresence | null = null;
  private off: (() => void) | null;

  constructor(private readonly opts: PresenceEmitterOptions) {
    this.off = opts.idleGate.onIdleChange(() => this.refresh());
    this.refresh();
  }

  current(): SquadPresence | null { return this.last; }

  compute(): SquadPresence {
    if (!this.opts.idleGate.isGameActive()) return 'idle';
    return this.opts.inMatch?.() ? 'in_match' : 'in_game';
  }

  refresh(): void {
    if (!this.off) return;
    const next = this.compute();
    if (next === this.last) return;
    this.last = next;
    try { void Promise.resolve(this.opts.send(next)).catch(() => {}); } catch { /* presence is best effort */ }
  }

  /** Sends a final 'offline' and detaches from the gate. */
  dispose(): void {
    if (!this.off) return;
    this.off();
    this.off = null;
    if (this.last !== 'offline') {
      this.last = 'offline';
      try { void Promise.resolve(this.opts.send('offline')).catch(() => {}); } catch { /* ignore */ }
    }
  }
}

// =====================================================================================
// Moment puller
// =====================================================================================
export interface MomentPullRequest {
  momentId: string;
  squadMatchId: string;
  /** Hub member id of the squadmate who requested the POV. */
  requestedBy: string;
  /** Moment instant in HUB (server) time: epoch ms or ISO string. */
  momentUtc: number | string;
  /** Seconds before / after the moment to extract (defaults from options). */
  preSec?: number;
  postSec?: number;
  title?: string;
}

export interface LocalClip {
  id: string;
  filePath: string;
  /** Preferred recording start (local clock): epoch ms or ISO. */
  clipStartUtc?: number | string | null;
  /** Fallback start when clipStartUtc is absent. */
  created_at?: number | string | null;
  duration_sec: number;
}

export interface ExtractPovInput {
  clip: LocalClip; momentId: string; squadMatchId: string;
  /** Seconds the view begins late because the recording does not reach back far enough. */
  lateSec: number;
  /** Offsets inside the clip file (seconds, clamped to [0, duration_sec]). */
  startSec: number; endSec: number;
  signal: AbortSignal;
}
export interface ExtractPovResult { filePath: string; durationSec?: number | null }

export interface UploadPovInput {
  filePath: string; title: string; momentId: string; squadMatchId: string;
  durationSec: number | null; signal: AbortSignal;
}

export interface AttachPovInput { momentId: string; squadMatchId: string; assetId: string; localClipId: string }

export type MomentPullState =
  | 'pending_approval' | 'deferred_game_active' | 'queued' | 'extracting' | 'uploading' | 'attaching'
  | 'done' | 'no_local_clip' | 'rejected' | 'failed';

export interface MomentPullJob {
  momentId: string; squadMatchId: string; requestedBy: string; momentUtcMs: number;
  state: MomentPullState;
  /** Why it landed in pending approval (if it did). */
  approvalReason: 'auto_upload_disabled' | 'untrusted_requester' | 'unconfirmed_stack' | null;
  localClipId: string | null; assetId: string | null; error: string | null;
}

export interface SquadMomentPullerOptions {
  idleGate: IdleGate;
  listLocalClips: () => LocalClip[] | Promise<LocalClip[]>;
  extractPovFn: (input: ExtractPovInput) => Promise<ExtractPovResult>;
  uploadFn: (input: UploadPovInput) => Promise<{ id: string }>;
  attachFn: (input: AttachPovInput) => Promise<void>;
  autoUploadTrusted?: boolean;
  trustedMemberIds?: Iterable<string>;
  confirmedStackIds?: Iterable<string>;
  /** serverUtc - localUtc (from calibrateClockOffsetMs). */
  clockOffsetMs?: number;
  defaultPreSec?: number;
  defaultPostSec?: number;
  onJob?: (job: MomentPullJob) => void;
}

class GameActiveAbort extends Error {
  constructor() { super('paused: game active'); this.name = 'GameActiveAbort'; }
}

function toMs(v: number | string | null | undefined): number | null {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** The local clip that covers `localMomentMs` and shows the most of the seconds around it (then the latest start). */
export function findCoveringClip(clips: LocalClip[], localMomentMs: number, preSec = 0, postSec = 0): LocalClip | null {
  let best: { clip: LocalClip; start: number; shownMs: number } | null = null;
  for (const clip of clips) {
    const start = toMs(clip.clipStartUtc) ?? toMs(clip.created_at);
    if (start == null || !(clip.duration_sec > 0)) continue;
    const end = start + clip.duration_sec * 1000;
    if (localMomentMs < start || localMomentMs > end) continue;
    const shownMs = Math.min(end, localMomentMs + postSec * 1000) - Math.max(start, localMomentMs - preSec * 1000);
    if (!best || shownMs > best.shownMs || (shownMs === best.shownMs && start > best.start)) best = { clip, start, shownMs };
  }
  return best?.clip ?? null;
}

export class SquadMomentPuller {
  readonly trustedMemberIds: Set<string>;
  readonly confirmedStackIds: Set<string>;
  autoUploadTrusted: boolean;
  clockOffsetMs: number;

  private readonly jobsById = new Map<string, MomentPullJob>();
  private readonly queue: string[] = [];
  private running: Promise<void> | null = null;
  private inflight: AbortController | null = null;
  private offGate: (() => void) | null;

  constructor(private readonly opts: SquadMomentPullerOptions) {
    this.trustedMemberIds = new Set(opts.trustedMemberIds ?? []);
    this.confirmedStackIds = new Set(opts.confirmedStackIds ?? []);
    this.autoUploadTrusted = opts.autoUploadTrusted === true;
    this.clockOffsetMs = opts.clockOffsetMs ?? 0;
    this.offGate = opts.idleGate.onIdleChange((idleSafe) => {
      if (!idleSafe || opts.idleGate.isGameActive()) this.inflight?.abort(new GameActiveAbort());
      else this.kick();
    });
  }

  /** Requests awaiting explicit local approval (never auto-uploaded). */
  get pendingApproval(): MomentPullJob[] {
    return [...this.jobsById.values()].filter((j) => j.state === 'pending_approval').map((j) => ({ ...j }));
  }

  jobs(): MomentPullJob[] { return [...this.jobsById.values()].map((j) => ({ ...j })); }
  job(momentId: string): MomentPullJob | null { const j = this.jobsById.get(momentId); return j ? { ...j } : null; }

  /** True only if this request satisfies the full trusted auto-upload guardrail. */
  isAutoUploadAllowed(req: Pick<MomentPullRequest, 'requestedBy' | 'squadMatchId'>): boolean {
    return this.autoUploadTrusted === true
      && this.trustedMemberIds.has(req.requestedBy)
      && this.confirmedStackIds.has(req.squadMatchId);
  }

  enqueueMomentPull(req: MomentPullRequest): MomentPullJob {
    const existing = this.jobsById.get(req.momentId);
    if (existing && existing.state !== 'failed' && existing.state !== 'no_local_clip') return { ...existing };
    const momentUtcMs = toMs(req.momentUtc);
    if (momentUtcMs == null) throw new Error('momentUtc is not a valid time');

    const approvalReason: MomentPullJob['approvalReason'] =
      this.autoUploadTrusted !== true ? 'auto_upload_disabled'
        : !this.trustedMemberIds.has(req.requestedBy) ? 'untrusted_requester'
          : !this.confirmedStackIds.has(req.squadMatchId) ? 'unconfirmed_stack'
            : null;

    const job: MomentPullJob = {
      momentId: req.momentId, squadMatchId: req.squadMatchId, requestedBy: req.requestedBy, momentUtcMs,
      state: approvalReason ? 'pending_approval' : 'queued', approvalReason,
      localClipId: null, assetId: null, error: null,
    };
    this.jobsById.set(req.momentId, job);
    this.requests.set(req.momentId, req);
    if (job.state === 'queued') this.schedule(job);
    else this.emit(job);
    return { ...job };
  }

  /** Explicit user approval of a pending request. Still strictly idle-gated. */
  approve(momentId: string): MomentPullJob | null {
    const job = this.jobsById.get(momentId);
    if (!job || job.state !== 'pending_approval') return job ? { ...job } : null;
    job.state = 'queued';
    this.schedule(job);
    return { ...job };
  }

  reject(momentId: string): MomentPullJob | null {
    const job = this.jobsById.get(momentId);
    if (!job || job.state !== 'pending_approval') return job ? { ...job } : null;
    job.state = 'rejected';
    this.emit(job);
    return { ...job };
  }

  /** Automatic sending was switched off: what has not begun yet needs an answer again. */
  holdBack(keep: (job: MomentPullJob) => boolean): void {
    this.autoUploadTrusted = false;
    for (const id of [...this.queue]) {
      const job = this.jobsById.get(id);
      if (!job || job.approvalReason || !['queued', 'deferred_game_active'].includes(job.state) || keep(job)) continue;
      this.queue.splice(this.queue.indexOf(id), 1);
      job.state = 'pending_approval';
      job.approvalReason = 'auto_upload_disabled';
      this.emit(job);
    }
  }

  /** Resolves when the current processing pass finishes (deferred jobs stay deferred). */
  async drain(): Promise<void> {
    while (this.running) await this.running;
  }

  dispose(): void {
    this.offGate?.();
    this.offGate = null;
    this.inflight?.abort(new Error('puller disposed'));
  }

  // ---------------------------------------------------------------------------------
  private readonly requests = new Map<string, MomentPullRequest>();

  private emit(job: MomentPullJob): void {
    try { this.opts.onJob?.({ ...job }); } catch { /* listener errors never break the puller */ }
  }

  private schedule(job: MomentPullJob): void {
    if (!this.queue.includes(job.momentId)) this.queue.push(job.momentId);
    if (this.opts.idleGate.isGameActive()) {
      job.state = 'deferred_game_active';
      this.emit(job);
      return;
    }
    this.emit(job);
    this.kick();
  }

  private kick(): void {
    if (!this.offGate || this.running) return;
    if (this.opts.idleGate.isGameActive()) return;
    this.running = this.processQueue().finally(() => {
      this.running = null;
      if (this.queue.length && !this.opts.idleGate.isGameActive() && this.offGate) this.kick();
    });
  }

  private async processQueue(): Promise<void> {
    while (this.queue.length && this.offGate) {
      if (this.opts.idleGate.isGameActive()) { this.deferAll(); return; }
      const momentId = this.queue[0];
      const job = this.jobsById.get(momentId);
      if (!job) { this.dequeue(momentId); continue; }
      const outcome = await this.runJob(job);
      if (outcome === 'deferred') { this.deferAll(); return; }
      this.dequeue(momentId);
    }
  }

  private dequeue(momentId: string): void {
    const i = this.queue.indexOf(momentId);
    if (i >= 0) this.queue.splice(i, 1);
  }

  private deferAll(): void {
    for (const id of this.queue) {
      const j = this.jobsById.get(id);
      if (j && j.state !== 'deferred_game_active') { j.state = 'deferred_game_active'; this.emit(j); }
    }
  }

  private async runJob(job: MomentPullJob): Promise<'finished' | 'deferred'> {
    const req = this.requests.get(job.momentId)!;
    const gate = this.opts.idleGate;
    const step = async <T>(state: MomentPullState, fn: (signal: AbortSignal) => Promise<T>): Promise<T> => {
      if (gate.isGameActive()) throw new GameActiveAbort();
      job.state = state;
      this.emit(job);
      const ctl = new AbortController();
      this.inflight = ctl;
      try {
        const out = await fn(ctl.signal);
        if (ctl.signal.aborted && ctl.signal.reason instanceof GameActiveAbort) throw ctl.signal.reason;
        return out;
      } catch (err) {
        if (ctl.signal.aborted && ctl.signal.reason instanceof GameActiveAbort) throw ctl.signal.reason;
        throw err;
      } finally {
        if (this.inflight === ctl) this.inflight = null;
      }
    };

    try {
      if (gate.isGameActive()) return 'deferred';
      const clips = await this.opts.listLocalClips();
      const localMomentMs = job.momentUtcMs - this.clockOffsetMs;
      if (job.state === 'pending_approval') return 'finished'; // held back meanwhile
      const pre = req.preSec ?? this.opts.defaultPreSec ?? 10;
      const post = req.postSec ?? this.opts.defaultPostSec ?? 5;
      const clip = findCoveringClip(clips, localMomentMs, pre, post);
      if (!clip) {
        job.state = 'no_local_clip';
        job.error = 'no local recording covers this moment';
        this.emit(job);
        return 'finished';
      }
      job.localClipId = clip.id;
      const clipStart = (toMs(clip.clipStartUtc) ?? toMs(clip.created_at))!;
      const atSec = (localMomentMs - clipStart) / 1000;
      const startSec = Math.max(0, atSec - pre);
      const endSec = Math.min(clip.duration_sec, atSec + post);

      if (!job.assetId) {
        const extracted = await step('extracting', (signal) => this.opts.extractPovFn({
          clip, momentId: job.momentId, squadMatchId: job.squadMatchId, lateSec: Math.max(0, pre - atSec), startSec, endSec, signal,
        }));
        const asset = await step('uploading', (signal) => this.opts.uploadFn({
          filePath: extracted.filePath,
          title: req.title ?? `POV · ${job.momentId}`,
          momentId: job.momentId,
          squadMatchId: job.squadMatchId,
          durationSec: extracted.durationSec ?? Math.max(0, endSec - startSec),
          signal,
        }));
        job.assetId = asset.id;
      }
      const assetId = job.assetId;
      await step('attaching', () => this.opts.attachFn({
        momentId: job.momentId, squadMatchId: job.squadMatchId, assetId, localClipId: clip.id,
      }));
      job.state = 'done';
      job.error = null;
      this.emit(job);
      return 'finished';
    } catch (err) {
      if (err instanceof GameActiveAbort) {
        job.state = 'deferred_game_active';
        this.emit(job);
        return 'deferred';
      }
      job.state = 'failed';
      job.error = err instanceof Error ? err.message : String(err);
      this.emit(job);
      return 'finished';
    }
  }
}

/** Adapter: SquadMomentPuller.uploadFn backed by the resumable chunked uploader (kind 'pov_clip'). */
export function createChunkedUploadFn(base: { origin: string; memberToken: string; idleGate: IdleGate; hostGate?: IdleGate; fetchImpl?: typeof fetch }) {
  return async (input: UploadPovInput): Promise<{ id: string }> => {
    const asset = await uploadFileChunked({
      origin: base.origin, memberToken: base.memberToken, idleGate: base.idleGate, hostGate: base.hostGate, fetchImpl: base.fetchImpl,
      filePath: input.filePath, title: input.title, kind: 'pov_clip', momentId: input.momentId,
      durationSec: input.durationSec, includesDiscordAudio: false, signal: input.signal,
    });
    return { id: asset.id };
  };
}
