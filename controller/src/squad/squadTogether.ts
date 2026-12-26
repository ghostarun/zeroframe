// ZeroFrame Squad — "Played together" on this PC (v9.1.0).
// Reports to the squad that a match runs here, and answers friends who ask for this PC's view of a moment.
//
// NO COST WHILE PLAYING: nothing here polls. One small request goes out when a match starts, gets its map or ends.
// Cutting and uploading a view waits until the game is closed (IdleGate, inside SquadMomentPuller).
//
// PRIVACY: a view is sent only after a click here, or when the player switched automatic sending on AND confirmed
// that match as played together. Asking for a moment yourself counts as the click for your own view of it.
// Both clicks are remembered on this PC: the hub runs on the PC of a friend, so its word is not enough.
import fs from 'node:fs';
import path from 'node:path';
import { SquadError, type ClientCredential, type IdleGate } from './contracts.js';
import {
  SquadMomentPuller,
  calibrateClockOffsetMs,
  createChunkedUploadFn,
  type LocalClip,
  type MomentPullJob,
} from './squadMomentPuller.js';
import { renderPovExtract } from './multiPovExporter.js';
import type { SquadClient } from './squadClient.js';
import { momentBelongsToMatch, type PresenceState, type SquadMoment, type SquadMatch } from './stackMatcher.js';

export interface TogetherClip extends LocalClip { has4Tracks: boolean }
export interface LocalMatchNow { game: string; mapName: string | null; startedAtMs: number }
export interface LocalMarker { kind: string; label: string; atMs: number }

export interface SquadTogetherOptions {
  idleGate: IdleGate;
  stateDir: () => string;
  /** The match that is being recorded right now. */
  matchNow?: () => LocalMatchNow | null;
  /** The game that is open right now. */
  gameNow?: () => string | null;
  listClips?: () => TogetherClip[];
  /** Marks of the own match of `game` that began around `startedAtMs` (local clock). */
  markersOfMatch?: (game: string, startedAtMs: number) => LocalMarker[];
  fetchImpl?: typeof fetch;
  extract?: typeof renderPovExtract;
  onChange?: () => void;
  log?: (msg: string) => void;
}

export type StackWithMoments = SquadMatch & {
  verified: boolean;
  confirmedMemberIds: string[];
  moments?: Array<SquadMoment & { contributorIds?: string[] }>;
};
export interface HubStacks {
  presence: Array<{ memberId: string; state: PresenceState }>;
  stacks: StackWithMoments[];
  members?: Array<{ id: string; displayName: string; colorHex: string; role: string; online: boolean }>;
}
export interface MomentRequestView extends MomentPullJob { label: string; requestedByName: string | null }

type Answer = 'sent' | 'rejected';
interface Saved {
  autoSend: boolean;
  answers: Record<string, Answer>;
  /** Matches this player confirmed, and moments this player asked for. */
  confirmed: string[];
  asked: string[];
}

const MAX_ANSWERS = 500;
/** An id becomes a file name. */
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
/** Friends may have been offline when they were asked; older questions are not brought up again. */
const MOMENT_MAX_AGE_MS = 7 * 24 * 3600_000;

const keepLast = (ids: string[], id: string): string[] => [...ids.filter((x) => x !== id), id].slice(-MAX_ANSWERS);

export class SquadTogether {
  private client: SquadClient | null = null;
  private hubKey: string | null = null;
  private puller: SquadMomentPuller | null = null;
  private offs: Array<() => void> = [];
  private clockOffsetMs = 0;
  private lastPresence: string | null = null;
  private presenceSent: Promise<unknown> = Promise.resolve();
  private saved: Saved | null = null;
  private readonly asked = new Map<string, { label: string; moment: SquadMoment }>();
  private readonly names = new Map<string, string>();
  private disposed = false;

  constructor(private readonly opts: SquadTogetherOptions) {}

  // ---------------------------------------------------------------------------------
  // Which squad this PC takes part in
  // ---------------------------------------------------------------------------------
  /** Called on every change of the squad connection; `null` when there is none. */
  follow(client: SquadClient | null): void {
    if (this.disposed) return;
    const cred = client?.credential() ?? null;
    const key = client && cred ? `${cred.hubId}|${cred.memberId}|${cred.hubUrl}|${cred.memberToken}` : null;
    if (client !== this.client || key !== this.hubKey) {
      this.leave();
      if (!client || !cred) return;
      this.client = client;
      this.hubKey = key;
      this.puller = this.makePuller(client, cred);
      this.offs.push(client.on('event', (e) => this.onEvent(e)));
      this.offs.push(client.on('state', (s) => { if (s === 'online') void this.cameOnline(); }));
      if (client.state() === 'online') void this.cameOnline();
    }
  }

  private leave(): void {
    const old = this.client;
    if (old && old.state() === 'online' && this.lastPresence) void old.sendPresence({ state: 'offline' }).catch(() => undefined);
    for (const off of this.offs.splice(0)) off();
    this.puller?.dispose();
    this.puller = null;
    this.client = null;
    this.hubKey = null;
    this.lastPresence = null;
    this.clockOffsetMs = 0;
    this.asked.clear();
    this.names.clear();
  }

  private async cameOnline(): Promise<void> {
    const client = this.client;
    const cred = client?.credential();
    if (!client || !cred) return;
    this.lastPresence = null; // a hub that restarted does not know it any more
    this.presenceSent = Promise.resolve();
    try {
      this.clockOffsetMs = await calibrateClockOffsetMs(cred.hubUrl, this.opts.fetchImpl ?? fetch, 3, { memberToken: cred.memberToken });
      if (this.client === client && this.puller) this.puller.clockOffsetMs = this.clockOffsetMs;
    } catch { /* both clocks are usually close enough; the next connection tries again */ }
    if (this.client !== client) return;
    this.refreshPresence();
    await this.stacks().catch(() => undefined); // picks up questions asked while this PC was offline
  }

  // ---------------------------------------------------------------------------------
  // "I am in a match"
  // ---------------------------------------------------------------------------------
  /** Cheap to call at any time: sends only when something changed. */
  refreshPresence(): void {
    const client = this.client;
    if (!client || this.disposed || client.state() !== 'online') return;
    const match = this.opts.matchNow?.() ?? null;
    const game = match?.game ?? this.opts.gameNow?.() ?? null;
    const body = match
      ? { state: 'in_match' as const, game: match.game, mapName: match.mapName, matchStartedAtUtc: new Date(match.startedAtMs + this.clockOffsetMs).toISOString() }
      : this.opts.idleGate.isGameActive()
        ? { state: 'in_game' as const, game }
        : { state: 'idle' as const };
    const next = JSON.stringify(body);
    if (next === this.lastPresence) return;
    this.lastPresence = next;
    // One after the other: "the match is over" must not arrive after "the next one began".
    this.presenceSent = this.presenceSent.then(() => client.sendPresence(body)).catch(() => {
      if (this.lastPresence === next) this.lastPresence = null; // sent again with the next change or connection
    });
  }

  // ---------------------------------------------------------------------------------
  // Matches played together + moments
  // ---------------------------------------------------------------------------------
  async stacks(limit?: number): Promise<HubStacks & { requests: MomentRequestView[]; autoSend: boolean }> {
    const client = this.need();
    const res = (await client.stacks(limit)) as HubStacks;
    if (this.client === client) {
      for (const m of res.members ?? []) this.names.set(m.id, m.displayName);
      const me = client.credential()?.memberId;
      for (const s of res.stacks ?? []) {
        for (const m of s.moments ?? []) {
          if (m.contributorIds?.includes(me ?? '') || Date.now() - Date.parse(m.createdAt) > MOMENT_MAX_AGE_MS) continue;
          this.consider(m, s);
        }
      }
    }
    return { ...res, requests: this.requests(), autoSend: this.settings().autoSend };
  }

  /** The player pressed "That was us" here. */
  confirmedHere(stackId: string): void {
    this.settings().confirmed = keepLast(this.settings().confirmed, stackId);
    this.save();
  }

  /** The player asked for this moment here: the own view goes out without another question. */
  askedHere(momentId: string): void {
    this.settings().asked = keepLast(this.settings().asked, momentId);
    this.save();
    this.puller?.approve(momentId);
  }

  private onEvent(e: unknown): void {
    const f = e as { t?: string; event?: string; data?: Record<string, unknown>; snapshot?: unknown };
    if (f.t === 'snapshot' || f.event === 'moment.requested') void this.stacks().catch(() => undefined);
  }

  private consider(m: SquadMoment, s: StackWithMoments): void {
    const p = this.puller;
    const saved = this.settings();
    if (!p || !ID_RE.test(m.id) || saved.answers[m.id] || p.job(m.id)) return;
    const at = Date.parse(m.momentUtc);
    const now = Date.now() + this.clockOffsetMs;
    if (!momentBelongsToMatch(s, at, now)) return;
    // Automatic sending: a match confirmed here, a friend who confirmed it too, and a moment from that match.
    p.trustedMemberIds.clear();
    if (saved.confirmed.includes(s.id) && momentBelongsToMatch(s, at, now, true)) {
      p.confirmedStackIds.add(s.id);
      for (const id of s.confirmedMemberIds ?? []) p.trustedMemberIds.add(id);
    }
    this.asked.set(m.id, { label: m.label, moment: m });
    this.enqueue(m);
    if (saved.asked.includes(m.id)) p.approve(m.id);
  }

  private enqueue(m: SquadMoment): MomentPullJob | null {
    return this.puller?.enqueueMomentPull({
      momentId: m.id, squadMatchId: m.squadMatchId, requestedBy: m.requestedBy, momentUtc: m.momentUtc,
      preSec: m.preSec, postSec: m.postSec, title: m.label || undefined,
    }) ?? null;
  }

  /** Questions of friends and the state of the own views, newest last. */
  requests(): MomentRequestView[] {
    return (this.puller?.jobs() ?? []).map((j) => ({
      ...j, label: this.asked.get(j.momentId)?.label ?? '', requestedByName: this.names.get(j.requestedBy) ?? null,
    }));
  }

  /** `send` also tries again after a failure or when no recording was found the first time. */
  answer(momentId: string, answer: 'send' | 'reject'): MomentRequestView[] {
    const p = this.puller;
    const known = this.asked.get(momentId);
    if (!p || !known) throw new SquadError('not_found', 'This question is no longer open.', 404);
    if (answer === 'reject') {
      if (p.reject(momentId)?.state === 'rejected') this.remember(momentId, 'rejected');
    } else {
      this.enqueue(known.moment);
      p.approve(momentId);
    }
    return this.requests();
  }

  /** Good moments of the own recording of that match, to ask friends about. Times are hub times. */
  suggestions(stack: Pick<SquadMatch, 'game' | 'startedAt'>): Array<{ kind: string; label: string; momentUtc: string }> {
    const start = Date.parse(stack.startedAt) - this.clockOffsetMs;
    if (!Number.isFinite(start)) return [];
    return (this.opts.markersOfMatch?.(stack.game, start) ?? []).map((m) => ({
      kind: m.kind, label: m.label, momentUtc: new Date(m.atMs + this.clockOffsetMs).toISOString(),
    }));
  }

  // ---------------------------------------------------------------------------------
  // Settings + answers on disk
  // ---------------------------------------------------------------------------------
  setAutoSend(on: boolean): void {
    this.settings().autoSend = on;
    if (on && this.puller) this.puller.autoUploadTrusted = true;
    if (!on) this.puller?.holdBack((j) => this.settings().asked.includes(j.momentId));
    this.save();
    this.opts.onChange?.();
  }

  private file(): string { return path.join(this.opts.stateDir(), 'together.json'); }

  private settings(): Saved {
    if (this.saved) return this.saved;
    let s: Partial<Saved> = {};
    try { s = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as Partial<Saved>; } catch { /* first use */ }
    const answers = s?.answers && typeof s.answers === 'object' ? s.answers : {};
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    this.saved = { autoSend: s?.autoSend === true, answers: { ...answers }, confirmed: ids(s?.confirmed), asked: ids(s?.asked) };
    return this.saved;
  }

  private remember(momentId: string, answer: Answer): void {
    const s = this.settings();
    s.answers[momentId] = answer;
    const ids = Object.keys(s.answers);
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_ANSWERS))) delete s.answers[id];
    this.save();
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file()), { recursive: true });
      fs.writeFileSync(`${this.file()}.tmp`, JSON.stringify(this.settings(), null, 2), 'utf8');
      fs.renameSync(`${this.file()}.tmp`, this.file());
    } catch (e) {
      this.opts.log?.(`[squad] could not save the answers: ${(e as Error)?.message}`);
    }
  }

  // ---------------------------------------------------------------------------------
  // Cutting and sending the own view
  // ---------------------------------------------------------------------------------
  private makePuller(client: SquadClient, cred: ClientCredential): SquadMomentPuller {
    const upload = createChunkedUploadFn({
      origin: cred.hubUrl, memberToken: cred.memberToken, idleGate: this.opts.idleGate, hostGate: client.hostGate, fetchImpl: this.opts.fetchImpl,
    });
    const extract = this.opts.extract ?? renderPovExtract;
    const outDir = () => path.join(this.opts.stateDir(), 'pov-out');
    /** How far the view starts late when the recording does not reach back far enough. */
    const lateMs = new Map<string, number>();
    const drop = (momentId?: string) => {
      try { fs.rmSync(momentId ? path.join(outDir(), `${momentId}.mp4`) : outDir(), { recursive: true, force: true }); } catch { /* in use: cleared at the next start */ }
    };
    drop(); // left over from a crash
    return new SquadMomentPuller({
      idleGate: this.opts.idleGate,
      autoUploadTrusted: this.settings().autoSend,
      listLocalClips: () => (this.opts.listClips?.() ?? []).filter((c) => fs.existsSync(c.filePath)),
      extractPovFn: async ({ clip, momentId, lateSec, startSec, endSec, signal }) => {
        fs.mkdirSync(outDir(), { recursive: true });
        const outputPath = path.join(outDir(), `${momentId}.mp4`);
        const has4Tracks = (clip as TogetherClip).has4Tracks;
        if (!has4Tracks) throw new Error('This recording has no separate sound tracks, so your voice chat would be in it. Share it yourself as a clip if you want to.');
        lateMs.set(momentId, Math.round(lateSec * 1000));
        await extract(
          { inputPath: clip.filePath, outputPath, startSec, durationSec: endSec - startSec, has4Tracks },
          { isGameActive: () => this.opts.idleGate.isGameActive(), signal },
        );
        return { filePath: outputPath, durationSec: endSec - startSec };
      },
      uploadFn: upload,
      attachFn: async ({ momentId, assetId }) => {
        await client.attachMoment(momentId, assetId, -(lateMs.get(momentId) ?? 0));
        drop(momentId);
      },
      onJob: (job) => {
        if (job.state === 'done') this.remember(job.momentId, 'sent');
        if (job.state === 'failed') drop(job.momentId);
        this.opts.onChange?.();
      },
      clockOffsetMs: this.clockOffsetMs,
    });
  }

  private need(): SquadClient {
    if (!this.client) throw new SquadError('unauthorized', 'not connected to a squad hub', 409);
    return this.client;
  }

  dispose(): void {
    if (this.disposed) return;
    this.leave();
    this.disposed = true;
  }
}
