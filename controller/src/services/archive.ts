// v10.1.0: archived matches. A match leaves the library, its video is made small, and a card with the names and a
// picture of every clip stays readable at any time, also while the drive with the video is not connected.
//
// <archive root>/<date map game>/   video.mp4, webcam_1.mp4, Clips.html, pictures/*.jpg, card.json, library.json
// <state folder>/archive-cards/<id>/ card.json, pictures/*.jpg
//
// Zipping a recording saves nothing (0 to 0.2 %), because video is compressed already. So the video is encoded again.
// The original only goes once the small copy was read from start to end and has every picture and every sound track.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import { ARCHIVE_DIR_NAME, getOutputRoot, isLibraryReadOnly } from '../paths.js';
import { listShelf } from '../shelf.js';
import type { ClipRecord, MatchSummary } from '../types.js';
import { lowerPriority, runInBackground } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from './binaryResolver.js';
import { restoreEntry, snapshotRows, type DeletedEntry } from './deletedMedia.js';
import { withMediaLocks } from './mediaLock.js';
import { cleanupClipDerivedArtifacts, isProtectedClip } from './quota.js';
import { isPathInsideRoot } from './security.js';

export type ArchiveQuality = 'small' | 'sharp';
type Encoder = 'hevc_nvenc' | 'hevc_amf' | 'hevc_qsv' | 'libx265';

const CARD_ID_RE = /^arc_\d{13}_[0-9a-f]{8}$/;
const PICTURE_RE = /^[a-z]\d{3}\.jpg$/;
const WORK_PREFIX = '.working-';
const MAX_CLIP_PICTURES = 60;
const OVERVIEW_PICTURES = 8;
/** A second copy that is hardly smaller is not worth the loss: then the video is packed as it is. */
const WORTH_IT = 0.92;
/** The newest matches are never archived by themselves. */
const AUTO_KEEP_NEWEST = 3;

export interface ArchivedClip {
  name: string;
  kept: boolean;
  death: boolean;
  note: string;
  startSec: number;
  endSec: number;
  /** Index into `videos`. */
  video: number;
  picture: string | null;
}

export interface ArchiveCard {
  version: 1;
  id: string;
  matchId: string;
  game: string;
  mapName: string | null;
  title: string;
  hero: string | null;
  mode: string | null;
  result: string | null;
  score: string | null;
  stats: Record<string, number | null> | null;
  startedAt: string;
  durationSec: number;
  notes: string | null;
  archivedAt: string;
  originalBytes: number;
  archivedBytes: number;
  /** False when the video was packed as it was, because it could not get smaller. */
  shrunk: boolean;
  quality: ArchiveQuality;
  videos: Array<{ clipId: string; file: string; durationSec: number; sizeBytes: number }>;
  clips: ArchivedClip[];
  overview: Array<{ sec: number; video: number; picture: string }>;
  webcams: string[];
}

export interface ArchiveItem extends ArchiveCard {
  folder: string;
  /** False while the drive with the folder is not connected, or when the folder was moved. */
  reachable: boolean;
}

export type ArchiveJobState = 'queued' | 'shrinking' | 'checking' | 'saving' | 'failed';
export interface ArchiveJob {
  matchId: string;
  title: string;
  quality: ArchiveQuality;
  state: ArchiveJobState;
  /** 0 to 1 within the state. */
  progress: number;
  /** A game is open or a recording runs. */
  waiting: boolean;
  error: string | null;
  sizeBytes: number;
}

/** What finishes the move when ZeroFrame was closed in the middle of it. */
interface FinishNote {
  matchId: string;
  originals: Array<{ path: string; sizeBytes: number; mtimeMs: number }>;
}
interface LibraryFile {
  entry: DeletedEntry;
  webcams: Array<{ file: string; originalPath: string; row: Record<string, string | number | null> }>;
}

export class ArchiveError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
/** Stopped on purpose, by the player or because a game started. */
class Stopped extends Error {}

export interface ArchiveServiceOptions {
  db: ZeroFrameDB;
  broadcast: (event: string, data: unknown) => void;
  /** A game is open, or something is being recorded: nothing may run. */
  isBusy: () => boolean;
  onLibraryChanged?: () => void;
  stateDir: string;
  /** Tests. */
  encoder?: Encoder;
  retryMs?: number;
}

const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
};
const fileSize = (file: string): number => {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
};
const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const mmss = (sec: number): string => {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  return `${h ? `${h}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}` : Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const GAME_NAMES: Record<string, string> = {
  valorant: 'VALORANT', overwatch2: 'Overwatch 2', the_finals: 'THE FINALS', marvel_rivals: 'Marvel Rivals',
};
const gameName = (g: string): string => GAME_NAMES[g] ?? g.replace(/_/g, ' ');

/** The arguments that make a video small. The sound tracks are copied. */
export function buildShrinkArgs(encoder: Encoder, quality: ArchiveQuality, src: string, out: string, gpuDecode: boolean): string[] {
  const sharp = quality === 'sharp';
  const video: Record<Encoder, string[]> = {
    // Measured on real recordings: sharp is 38 to 81 % of the size of busy minutes (VMAF 94 to 96), small 28 to 65 %
    // (90 to 95, but 79 in hectic fights). Whole matches get smaller than that. The original goes, so sharp is the default.
    hevc_nvenc: [
      '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', sharp ? '30' : '33', '-b:v', '0', '-spatial-aq', '1',
      '-temporal-aq', '1', '-rc-lookahead', '20', '-bf', '3', '-b_ref_mode', 'middle',
    ],
    hevc_amf: ['-quality', 'quality', '-rc', 'cqp', '-qp_i', sharp ? '26' : '29', '-qp_p', sharp ? '28' : '31'],
    hevc_qsv: ['-preset', 'medium', '-global_quality', sharp ? '26' : '29'],
    libx265: ['-preset', 'fast', '-crf', sharp ? '25' : '28', '-x265-params', `log-level=error:pools=${Math.max(1, Math.floor(os.cpus().length / 2))}`],
  };
  return [
    '-y', '-v', 'error', '-nostats', '-progress', 'pipe:1',
    ...(gpuDecode ? ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'] : []),
    '-i', src, '-map', '0:v:0', '-map', '0:a?', '-c:a', 'copy', '-c:v', encoder, ...video[encoder],
    '-tag:v', 'hvc1', '-fps_mode', 'passthrough', '-movflags', '+faststart', out,
  ];
}

export function buildPackArgs(src: string, out: string, codec: string | undefined): string[] {
  return [
    '-y', '-v', 'error', '-nostats', '-progress', 'pipe:1', '-i', src, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy',
    ...(/hevc|265/i.test(codec ?? '') ? ['-tag:v', 'hvc1'] : []), '-movflags', '+faststart', out,
  ];
}

/** The card as a page for any browser, with the video next to it. */
export function buildClipsPage(card: ArchiveCard): string {
  const name = card.mapName || card.title;
  const when = new Date(card.startedAt).toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short' });
  const result = card.result === 'victory' ? 'Won' : card.result === 'defeat' ? 'Lost' : card.result === 'draw' ? 'Draw' : '';
  const stats = Object.entries(card.stats ?? {}).filter(([, v]) => v !== null).map(([k, v]) => `${k.toUpperCase()} ${v}`);
  const facts = [gameName(card.game), result, card.score, card.hero, when, mmss(card.durationSec), ...stats].filter(Boolean);
  const tile = (picture: string | null, video: number, sec: number, title: string, under: string): string =>
    `<button data-v="${video}" data-t="${Math.max(0, sec)}">${picture ? `<img src="pictures/${esc(picture)}" alt="" loading="lazy">` : '<i></i>'}<b>${esc(title)}</b><span>${esc(under)}</span></button>`;
  const clips = card.clips.map((c) => tile(c.picture, c.video, c.startSec, c.name, `${mmss(c.startSec)}${c.kept ? ', kept' : ''}${c.note ? `. ${c.note}` : ''}`));
  const over = card.overview.map((o) => tile(o.picture, o.video, o.sec, mmss(o.sec), ''));
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(name)}, ${esc(when)}</title>
<style>body{margin:0;background:#151718;color:#f5f1e8;font:16px/1.4 "Segoe UI",sans-serif}main{max-width:1200px;margin:auto;padding:28px}h1{margin:0;font-weight:500}p{color:#bdb9b0;margin:.3em 0 1.2em}h2{font-weight:500;margin:1.4em 0 .5em}video{width:100%;max-height:70vh;background:#000;border-radius:8px}div{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px}button{all:unset;cursor:pointer}button:focus-visible{outline:2px solid #f2a474;outline-offset:3px}img,i{display:block;width:100%;aspect-ratio:16/9;object-fit:cover;background:#26292a;border-radius:6px;margin-bottom:6px}b{display:block;font-weight:600}span{color:#bdb9b0;font-size:14px}</style>
<main><h1>${esc(name)}</h1><p>${facts.map(esc).join(' &middot; ')}</p>
<video controls preload="metadata" src="${esc(card.videos[0]?.file ?? '')}"></video>
${card.notes ? `<p>${esc(card.notes)}</p>` : ''}<h2>Clips</h2><div>${clips.join('') || '<p>No clips were found in this match.</p>'}</div>
<h2>The whole match</h2><div>${over.join('')}</div></main>
<script>const v=document.querySelector('video'),f=${JSON.stringify(card.videos.map((x) => x.file)).replace(/</g, '\\u003c')};document.addEventListener('click',e=>{const b=e.target.closest('button[data-t]');if(!b)return;const s=f[b.dataset.v],go=()=>{v.currentTime=+b.dataset.t;v.play()};scrollTo({top:0,behavior:'smooth'});if(!v.src.endsWith('/'+encodeURI(s))){v.src=s;v.addEventListener('loadedmetadata',go,{once:true})}else go()})</script></html>`;
}

export class ArchiveService {
  private readonly db: ZeroFrameDB;
  private readonly indexDir: string;
  private readonly live = new Map<string, { state: ArchiveJobState; progress: number }>();
  private readonly restoring = new Set<string>();
  private abort: { matchId: string; controller: AbortController } | null = null;
  private pumping: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private auto: ReturnType<typeof setInterval> | null = null;
  private encoder: Encoder | null = null;
  private adoptedRoot: string | null = null;
  private lastTold = 0;
  private disposed = false;

  constructor(private readonly opts: ArchiveServiceOptions) {
    this.db = opts.db;
    this.indexDir = path.join(opts.stateDir, 'archive-cards');
    this.encoder = opts.encoder ?? null;
    this.db.getRawDatabase().exec(`CREATE TABLE IF NOT EXISTS archive_jobs (
      match_id TEXT PRIMARY KEY, title TEXT NOT NULL, quality TEXT NOT NULL, state TEXT NOT NULL,
      error TEXT, size_bytes INTEGER NOT NULL DEFAULT 0, added_at INTEGER NOT NULL
    )`);
  }

  /** Finishes what was interrupted, and looks for old matches from time to time. */
  start(): void {
    if (isLibraryReadOnly()) return;
    const round = (): void => {
      if (this.disposed || !this.db.isOpen() || this.opts.isBusy()) return;
      try {
        void this.finishOpenMoves();
        this.queueOldMatches();
      } catch (err) {
        console.warn('[ZeroFrame][Archive]', err instanceof Error ? err.message : err);
      }
      this.pump();
    };
    setTimeout(round, 60_000).unref();
    this.auto = setInterval(round, 30 * 60_000);
    this.auto.unref();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.auto) clearInterval(this.auto);
    this.abort?.controller.abort();
  }

  root(): string {
    const s = this.db.getSettings();
    return path.join(s.archiveDir?.trim() ? path.resolve(s.archiveDir) : getOutputRoot(s.clipsDir), ARCHIVE_DIR_NAME);
  }

  // ---------- what is there ----------

  private readIndex(): ArchiveItem[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.indexDir).filter((n) => CARD_ID_RE.test(n));
    } catch {
      return [];
    }
    return names.flatMap((id) => {
      const card = readJson<ArchiveCard & { folder: string }>(path.join(this.indexDir, id, 'card.json'));
      if (card?.id !== id || !Array.isArray(card.videos) || !Array.isArray(card.clips) || !card.folder) return [];
      return [{ ...card, reachable: card.videos.every((v) => fs.existsSync(path.join(card.folder, path.basename(v.file)))) }];
    });
  }

  private writeIndex(card: ArchiveCard, folder: string): void {
    const dir = path.join(this.indexDir, card.id);
    fs.mkdirSync(path.join(dir, 'pictures'), { recursive: true });
    for (const name of fs.readdirSync(path.join(folder, 'pictures')).filter((n) => PICTURE_RE.test(n))) {
      fs.copyFileSync(path.join(folder, 'pictures', name), path.join(dir, 'pictures', name));
    }
    fs.writeFileSync(path.join(dir, 'card.json'), JSON.stringify({ ...card, folder }), 'utf8');
  }

  /** Archives that lie in the folder but are not known here: after a new installation, or when the folder was moved. */
  adopt(): number {
    const root = this.root();
    this.adoptedRoot = root;
    let added = 0;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      return 0;
    }
    const known = new Map(this.readIndex().map((i) => [i.id, i]));
    for (const ent of names) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const folder = path.join(root, ent.name);
      const card = readJson<ArchiveCard>(path.join(folder, 'card.json'));
      if (!card || !CARD_ID_RE.test(card.id) || known.get(card.id)?.reachable) continue;
      try {
        this.writeIndex(card, folder);
        added += 1;
      } catch {
        // left out until the next look
      }
    }
    return added;
  }

  list(): ArchiveItem[] {
    if (this.adoptedRoot !== this.root()) this.adopt();
    return this.readIndex().sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  get(id: string): ArchiveItem {
    const item = CARD_ID_RE.test(id) ? this.readIndex().find((i) => i.id === id) : undefined;
    if (!item) throw new ArchiveError(404, 'not_found', 'This match is not in the archive any more.');
    return item;
  }

  picture(id: string, name: string): string | null {
    if (!CARD_ID_RE.test(id) || !PICTURE_RE.test(name)) return null;
    const file = path.join(this.indexDir, id, 'pictures', name);
    return fs.existsSync(file) ? file : null;
  }

  video(id: string, index: number): string {
    const item = this.get(id);
    const video = item.videos[index];
    if (!video) throw new ArchiveError(404, 'not_found', 'This video is not in the archive.');
    const file = path.join(item.folder, path.basename(video.file));
    if (!fs.existsSync(file)) throw new ArchiveError(404, 'not_connected', 'The drive with this video is not connected, or the folder was moved.');
    return file;
  }

  // ---------- the queue ----------

  jobs(): ArchiveJob[] {
    const waiting = this.opts.isBusy();
    const rows = this.db.getRawDatabase().prepare('SELECT * FROM archive_jobs ORDER BY added_at, rowid').all() as Array<Record<string, string | number | null>>;
    return rows.map((r) => {
      const now = this.live.get(String(r.match_id));
      return {
        matchId: String(r.match_id),
        title: String(r.title),
        quality: r.quality === 'sharp' ? 'sharp' : 'small',
        state: now?.state ?? (r.state === 'failed' ? 'failed' : 'queued'),
        progress: now?.progress ?? 0,
        waiting: waiting && r.state !== 'failed',
        error: r.error === null ? null : String(r.error),
        sizeBytes: Number(r.size_bytes),
      };
    });
  }

  /** Why a match cannot be archived, or null. */
  private refusal(match: MatchSummary | null): string | null {
    if (!match) return 'It is not in the library any more.';
    if (match.status !== 'completed') return 'It is still being recorded or finished.';
    if (!match.clips.length || match.clips.some((c) => !c.file_path || !fs.existsSync(c.file_path))) return 'Its video is missing on the disk.';
    const shared = this.db.getRawDatabase().prepare('SELECT 1 FROM match_spans WHERE clip_id = ? AND match_id != ? LIMIT 1');
    if (match.clips.some((c) => shared.get(c.id, match.id))) return 'It shares one video with another match. Undo the split first.';
    return null;
  }

  enqueue(matchIds: string[], quality?: ArchiveQuality): { queued: string[]; skipped: Array<{ matchId: string; reason: string }> } {
    if (isLibraryReadOnly()) throw new ArchiveError(403, 'canary_read_only', 'This copy of ZeroFrame is read-only, so nothing can be archived.');
    const use = quality ?? this.db.getSettings().archiveQuality ?? 'sharp';
    const queued: string[] = [];
    const skipped: Array<{ matchId: string; reason: string }> = [];
    const add = this.db.getRawDatabase().prepare(
      `INSERT INTO archive_jobs (match_id, title, quality, state, size_bytes, added_at) VALUES (?, ?, ?, 'queued', ?, ?)
       ON CONFLICT(match_id) DO UPDATE SET state = 'queued', error = NULL, quality = excluded.quality`,
    );
    for (const id of new Set(matchIds)) {
      const match = this.db.getMatchSummary(id);
      const reason = this.refusal(match);
      if (reason || !match) {
        skipped.push({ matchId: id, reason: reason ?? '' });
        continue;
      }
      if (this.live.has(id)) continue;
      add.run(id, match.map_name?.trim() || match.clips[0]!.title || gameName(match.game), use, match.total_size_bytes, Date.now());
      queued.push(id);
    }
    if (queued.length) {
      this.tell(true);
      this.pump();
    }
    return { queued, skipped };
  }

  cancel(matchId: string): boolean {
    const gone = Number(this.db.getRawDatabase().prepare('DELETE FROM archive_jobs WHERE match_id = ?').run(matchId).changes) > 0;
    if (this.abort?.matchId === matchId) this.abort.controller.abort();
    if (gone) this.tell(true);
    return gone;
  }

  private queueOldMatches(): void {
    const days = Number(this.db.getSettings().autoArchiveDays ?? 0);
    if (!(days > 0)) return;
    const before = Date.now() - days * 86_400_000;
    const failed = new Set(this.jobs().map((j) => j.matchId));
    const old = this.db
      .listMatches({ limit: 5000 })
      .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))
      .slice(AUTO_KEEP_NEWEST)
      // What the player pinned, starred, kept or put into a reel stays at hand.
      .filter((m) => Date.parse(m.started_at) < before && !failed.has(m.id) && !m.clips.some((c) => isProtectedClip(this.db, c)) && !this.refusal(m));
    if (old.length) this.enqueue(old.map((m) => m.id));
  }

  private tell(now = false): void {
    if (!now && Date.now() - this.lastTold < 900) return;
    this.lastTold = Date.now();
    this.opts.broadcast('archive.updated', { jobs: this.jobs() });
  }

  /** Works through the queue, one match at a time. Waits while a game is open. */
  pump(): void {
    if (this.pumping || this.disposed) return;
    this.pumping = this.work()
      .catch((err) => console.warn('[ZeroFrame][Archive]', err instanceof Error ? err.message : err))
      .finally(() => {
        this.pumping = null;
      });
  }

  /** Tests: resolves when nothing runs any more. */
  async idle(): Promise<void> {
    while (this.pumping) await this.pumping;
  }

  private async work(): Promise<void> {
    while (!this.disposed && this.db.isOpen()) {
      const job = this.jobs().find((j) => j.state === 'queued');
      if (!job) return;
      if (this.opts.isBusy()) {
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.pump(), this.opts.retryMs ?? 15_000);
        this.timer.unref();
        return;
      }
      const controller = new AbortController();
      this.abort = { matchId: job.matchId, controller };
      try {
        // Gone from the library in the meantime: nothing left to do.
        if (this.db.getMatch(job.matchId)) await this.archiveOne(job, controller.signal);
        this.db.getRawDatabase().prepare('DELETE FROM archive_jobs WHERE match_id = ?').run(job.matchId);
      } catch (err) {
        // Stopped by a game: the job is still there and starts again later. Stopped by the player: it is gone already.
        if (!(err instanceof Stopped) && this.db.isOpen()) {
          const full = (err as NodeJS.ErrnoException).code === 'ENOSPC';
          const text = err instanceof ArchiveError ? err.message : full ? 'The drive is full. The match stays as it is.' : 'The video could not be made smaller. The match stays as it is.';
          if (!(err instanceof ArchiveError)) console.warn('[ZeroFrame][Archive]', job.matchId, err);
          this.db.getRawDatabase().prepare("UPDATE archive_jobs SET state = 'failed', error = ? WHERE match_id = ?").run(text, job.matchId);
        }
      } finally {
        this.live.delete(job.matchId);
        this.abort = null;
      }
      if (this.db.isOpen()) this.tell(true);
    }
  }

  // ---------- one match ----------

  private step(matchId: string, state: ArchiveJobState, progress: number): void {
    const before = this.live.get(matchId)?.state;
    this.live.set(matchId, { state, progress: Math.max(0, Math.min(1, progress)) });
    this.tell(before !== state);
  }

  /** Runs ffmpeg below the priority of everything else. Ends early for a game or when the player cancels. */
  private ffmpeg(args: string[], signal: AbortSignal, onSec?: (sec: number) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(new Stopped());
      const child = spawn(resolveFfmpegBinary(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      lowerPriority(child.pid);
      let stopped = false;
      let err = '';
      const stop = (): void => {
        stopped = true;
        child.kill();
      };
      signal.addEventListener('abort', stop, { once: true });
      const watch = setInterval(() => this.opts.isBusy() && stop(), 500);
      watch.unref();
      child.stdout.on('data', (d: Buffer) => {
        const all = [...String(d).matchAll(/out_time_us=(\d+)/g)];
        if (all.length) onSec?.(Number(all.at(-1)![1]) / 1e6);
      });
      child.stderr.on('data', (d: Buffer) => {
        err = (err + String(d)).slice(-2000);
      });
      const end = (fail?: Error): void => {
        clearInterval(watch);
        signal.removeEventListener('abort', stop);
        if (stopped) reject(new Stopped());
        else if (fail) reject(fail);
        else resolve();
      };
      child.on('error', (e) => end(e));
      child.on('close', (code) => {
        // `-v error` is silent when all is well: a damaged picture is reported here although ffmpeg ends with 0.
        const bad = code !== 0 ? `ffmpeg ended with ${code}` : null;
        end(bad ? new Error(`${bad}: ${err.trim().slice(-600)}`) : undefined);
      });
    });
  }

  private async probe(file: string): Promise<{ frames: number; durationSec: number; codec: string; audio: number }> {
    const { stdout } = await runInBackground(resolveFfprobeBinary(), [
      '-v', 'error', '-count_packets', '-show_entries', 'format=duration:stream=codec_type,codec_name,nb_read_packets:stream_disposition=attached_pic', '-of', 'json', file,
    ], { timeout: 15 * 60_000, maxBuffer: 4 * 1024 * 1024 });
    const info = JSON.parse(String(stdout)) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; nb_read_packets?: string; disposition?: { attached_pic?: number } }> };
    const video = info.streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
    if (!video) throw new ArchiveError(409, 'no_video', 'This file has no video. The match stays as it is.');
    return {
      frames: Number(video.nb_read_packets ?? 0),
      durationSec: Number(info.format?.duration ?? 0),
      codec: video.codec_name ?? '',
      audio: info.streams!.filter((s) => s.codec_type === 'audio').length,
    };
  }

  private async findEncoder(): Promise<Encoder> {
    if (this.encoder) return this.encoder;
    for (const name of ['hevc_nvenc', 'hevc_amf', 'hevc_qsv'] as const) {
      try {
        await runInBackground(resolveFfmpegBinary(), ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=640x360:r=30:d=0.3', '-c:v', name, '-f', 'null', '-'], { timeout: 20_000 });
        return (this.encoder = name);
      } catch {
        // this graphics card cannot do it
      }
    }
    return (this.encoder = 'libx265');
  }

  /** Makes one video small and proves that nothing is missing in it. */
  private async shrink(clip: ClipRecord, out: string, quality: ArchiveQuality, signal: AbortSignal, step: (state: ArchiveJobState, part: number) => void): Promise<boolean> {
    const src = clip.file_path;
    const before = await this.probe(src);
    const srcBytes = fileSize(src);
    const at = (sec: number): number => sec / Math.max(1, before.durationSec);
    let shrunk = false;
    if (!/hevc|av1/i.test(before.codec)) {
      const encoder = await this.findEncoder();
      const run = (gpu: boolean): Promise<void> => this.ffmpeg(buildShrinkArgs(encoder, quality, src, out, gpu), signal, (sec) => step('shrinking', at(sec)));
      if (encoder === 'hevc_nvenc') {
        await run(true).catch((err) => {
          if (err instanceof Stopped) throw err;
          return run(false); // a kind of video the card cannot read
        });
      } else await run(false);
      shrunk = fileSize(out) < srcBytes * WORTH_IT;
    }
    if (!shrunk) await this.ffmpeg(buildPackArgs(src, out, before.codec), signal, (sec) => step('shrinking', at(sec)));

    // Read it from the disk from start to end. `-xerror` ends at the first damaged picture.
    step('checking', 0);
    await this.ffmpeg(['-v', 'error', '-nostats', '-progress', 'pipe:1', '-xerror', ...(this.encoder === 'hevc_nvenc' ? ['-hwaccel', 'cuda'] : []), '-i', out, '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-'], signal, (sec) => step('checking', at(sec)));
    const after = await this.probe(out);
    if (after.frames < before.frames - 2 || after.audio !== before.audio || Math.abs(after.durationSec - before.durationSec) > 1) {
      throw new ArchiveError(500, 'check_failed', `The small copy is not complete (${after.frames} of ${before.frames} pictures, ${after.audio} of ${before.audio} sound tracks). The match stays as it is.`);
    }
    return shrunk;
  }

  private async takePicture(src: string, sec: number, out: string, signal: AbortSignal): Promise<boolean> {
    try {
      await this.ffmpeg(['-y', '-v', 'error', '-ss', sec.toFixed(2), '-i', src, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out], signal);
      return fs.existsSync(out);
    } catch (err) {
      if (err instanceof Stopped) throw err;
      return false;
    }
  }

  private async archiveOne(job: ArchiveJob, signal: AbortSignal): Promise<void> {
    const match = this.db.getMatchSummary(job.matchId);
    const refused = this.refusal(match);
    if (refused || !match) throw new ArchiveError(409, 'refused', refused ?? '');
    const root = this.root();
    fs.mkdirSync(root, { recursive: true });
    const work = path.join(root, `${WORK_PREFIX}${job.matchId.replace(/[^\w-]/g, '_')}`);
    fs.rmSync(work, { recursive: true, force: true });
    const clips = [...match.clips].sort((a, b) => (a.match_offset_sec ?? 0) - (b.match_offset_sec ?? 0));
    const stamp = (file: string): string => {
      const st = fs.statSync(file);
      return `${st.size}:${st.mtimeMs}`;
    };
    const stamps = clips.map((c) => stamp(c.file_path));
    const originalBytes = clips.reduce((n, c) => n + fileSize(c.file_path), 0);
    const st = fs.statfsSync(root);
    if (Number(st.bavail) * Number(st.bsize) < originalBytes + 1e9) {
      throw new ArchiveError(409, 'drive_full', 'There is not enough free space for the small copy next to the original. Free some space and try again.');
    }

    let done = false;
    try {
      fs.mkdirSync(path.join(work, 'pictures'), { recursive: true });
      const total = Math.max(1, clips.reduce((n, c) => n + c.duration_sec, 0));
      let before = 0;
      let shrunk = false;
      const videos: ArchiveCard['videos'] = [];
      for (const [i, clip] of clips.entries()) {
        const file = clips.length > 1 ? `video_${i + 1}.mp4` : 'video.mp4';
        const share = clip.duration_sec / total;
        shrunk = (await this.shrink(clip, path.join(work, file), job.quality, signal, (state, part) => this.step(job.matchId, state, before + part * share))) || shrunk;
        before += share;
        videos.push({ clipId: clip.id, file, durationSec: clip.duration_sec, sizeBytes: fileSize(path.join(work, file)) });
      }

      this.step(job.matchId, 'saving', 0);
      const found = listShelf(this.db, { matchId: match.id, deaths: true });
      const best = new Set([...found].sort((a, b) => Number(b.state === 'kept') - Number(a.state === 'kept') || Number(a.death) - Number(b.death) || b.score - a.score).slice(0, MAX_CLIP_PICTURES).map((c) => c.id));
      const cards: ArchivedClip[] = [];
      for (const [i, c] of [...found].sort((a, b) => a.matchOffsetSec + a.startSec - b.matchOffsetSec - b.startSec).entries()) {
        const video = videos.findIndex((v) => v.clipId === c.clipId);
        if (video < 0) continue;
        const name = `c${String(i).padStart(3, '0')}.jpg`;
        const sec = Math.min(Math.max(0, clips[video]!.duration_sec - 0.5), c.hits[0] ?? (c.startSec + c.endSec) / 2);
        const taken = i < 1000 && best.has(c.id) && (await this.takePicture(clips[video]!.file_path, sec, path.join(work, 'pictures', name), signal));
        cards.push({ name: c.name || c.autoLabel, kept: c.state === 'kept', death: c.death, note: c.note, startSec: c.startSec, endSec: c.endSec, video, picture: taken ? name : null });
        this.step(job.matchId, 'saving', i / (found.length + OVERVIEW_PICTURES));
      }
      const main = videos.reduce((a, v, i) => (v.durationSec > videos[a]!.durationSec ? i : a), 0);
      const overview: ArchiveCard['overview'] = [];
      for (let i = 0; i < OVERVIEW_PICTURES; i += 1) {
        const sec = ((i + 0.5) / OVERVIEW_PICTURES) * clips[main]!.duration_sec;
        const name = `o${String(i).padStart(3, '0')}.jpg`;
        if (await this.takePicture(clips[main]!.file_path, sec, path.join(work, 'pictures', name), signal)) overview.push({ sec, video: main, picture: name });
      }

      // From here on it only takes a moment, and nobody else may touch the videos.
      await withMediaLocks(clips.map((c) => c.file_path), async () => {
        if (signal.aborted) throw new Stopped();
        const now = this.db.getMatchSummary(match.id);
        if (!now || this.refusal(now) || now.clips.length !== clips.length || clips.some((c, i) => now.clips.find((n) => n.id === c.id)?.file_path !== c.file_path || stamp(c.file_path) !== stamps[i])) {
          throw new ArchiveError(409, 'changed', 'The match was changed while it was archived. It stays as it is. Try again.');
        }
        const id = `arc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const title = now.map_name?.trim() || now.clips[0]!.title || gameName(now.game);
        const sidecars = this.db.listWebcamSidecarsForMatch(now.id).filter((w) => fs.existsSync(w.file_path));
        const webcams: LibraryFile['webcams'] = sidecars.map((w, i) => ({
          file: `webcam_${i + 1}${path.extname(w.file_path) || '.mp4'}`,
          originalPath: w.file_path,
          row: this.db.getRawDatabase().prepare('SELECT * FROM webcam_sidecars WHERE id = ?').get(w.id) as Record<string, string | number | null>,
        }));
        // Copied, not moved: until the folder has its final name the match must be able to stay as it is.
        for (const w of webcams) await fs.promises.copyFile(w.originalPath, path.join(work, w.file));
        const camBytes = webcams.reduce((n, w) => n + fileSize(path.join(work, w.file)), 0);
        const s = now.matchStats?.playerStats as Record<string, unknown> | null | undefined;
        const card: ArchiveCard = {
          version: 1,
          id,
          matchId: now.id,
          game: now.game,
          mapName: now.map_name ?? null,
          title,
          hero: now.heroOrAgent ?? null,
          mode: now.game_mode ?? null,
          result: now.result ?? null,
          score: now.scoreSummary ?? null,
          stats: s ? (Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === 'number')) as Record<string, number>) : null,
          startedAt: now.started_at,
          durationSec: now.duration_sec,
          notes: now.notes ?? null,
          archivedAt: new Date().toISOString(),
          originalBytes: originalBytes + camBytes,
          archivedBytes: videos.reduce((n, v) => n + v.sizeBytes, 0) + camBytes,
          shrunk,
          quality: job.quality,
          videos,
          clips: cards,
          overview,
          webcams: webcams.map((w) => w.file),
        };
        const entry: DeletedEntry = {
          version: 1,
          id,
          kind: 'match',
          title,
          deletedAt: card.archivedAt,
          files: videos.map((v, i) => {
            const { dir, name } = path.parse(path.resolve(clips[i]!.file_path));
            return { clipId: v.clipId, originalPath: path.join(dir, `${name}.mp4`), storedName: v.file };
          }),
          rows: snapshotRows(this.db, [now.id], true, now.clips.map((c) => c.id)),
        };
        const clipsRoot = path.resolve(this.db.getSettings().clipsDir);
        const finish: FinishNote = {
          matchId: now.id,
          // Files outside the clips folder belong to the player and stay.
          originals: [...clips.map((c) => c.file_path), ...webcams.map((w) => w.originalPath)]
            .filter((f) => isPathInsideRoot(clipsRoot, path.resolve(f)))
            .map((f) => ({ path: path.resolve(f), sizeBytes: fileSize(f), mtimeMs: fs.statSync(f).mtimeMs })),
        };
        fs.writeFileSync(path.join(work, 'library.json'), JSON.stringify({ entry, webcams } satisfies LibraryFile), 'utf8');
        fs.writeFileSync(path.join(work, 'card.json'), JSON.stringify(card), 'utf8');
        fs.writeFileSync(path.join(work, 'Clips.html'), buildClipsPage(card), 'utf8');
        fs.writeFileSync(path.join(work, 'finish.json'), JSON.stringify(finish), 'utf8');

        const d = new Date(now.started_at);
        const two = (n: number): string => String(n).padStart(2, '0');
        const base = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}-${two(d.getMinutes())} ${gameName(now.game)} ${title}`
          .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').slice(0, 90).replace(/[. ]+$/, '');
        let folder = path.join(root, base);
        for (let n = 2; fs.existsSync(folder); n += 1) folder = path.join(root, `${base} (${n})`);
        fs.renameSync(work, folder);
        done = true;
        this.writeIndex(card, folder);
        this.finishMove(folder);
      });
    } finally {
      if (!done) {
        try {
          fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch {
          // removed at the next try
        }
      }
    }
  }

  /** The archive is complete: the match leaves the library and the originals go. Can be repeated after a crash. */
  private finishMove(folder: string): void {
    const note = readJson<FinishNote>(path.join(folder, 'finish.json'));
    const card = readJson<ArchiveCard>(path.join(folder, 'card.json'));
    if (!note || !card || !card.videos.every((v) => fileSize(path.join(folder, path.basename(v.file))) === v.sizeBytes && v.sizeBytes > 0)) return;
    const clipsDir = this.db.getSettings().clipsDir;
    const match = this.db.getMatchSummary(note.matchId);
    if (match) {
      for (const c of match.clips) cleanupClipDerivedArtifacts(clipsDir, c);
      const gone = this.db.deleteMatch(match.id);
      this.db.deleteWebcamSidecarsForMatch(match.id);
      this.opts.onLibraryChanged?.();
      this.opts.broadcast('clip.deleted', { matchId: match.id, clipIds: gone.clipIds, archived: true });
    }
    const left = note.originals.filter((o) => {
      try {
        const st = fs.statSync(o.path);
        // Something else has this name now.
        if (st.size !== o.sizeBytes || st.mtimeMs !== o.mtimeMs) return false;
        fs.unlinkSync(o.path);
        return false;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== 'ENOENT';
      }
    });
    if (left.length) fs.writeFileSync(path.join(folder, 'finish.json'), JSON.stringify({ ...note, originals: left }), 'utf8');
    else fs.rmSync(path.join(folder, 'finish.json'), { force: true });
  }

  /** After a crash or while a file was open somewhere. */
  private finishOpenMoves(): void {
    for (const item of this.list()) {
      if (item.reachable && !this.restoring.has(item.id) && fs.existsSync(path.join(item.folder, 'finish.json'))) this.finishMove(item.folder);
    }
  }

  // ---------- back, or away for good ----------

  async restore(id: string): Promise<{ matchId: string; clipIds: string[] }> {
    if (isLibraryReadOnly()) throw new ArchiveError(403, 'canary_read_only', 'This copy of ZeroFrame is read-only, so nothing can be brought back.');
    const item = this.get(id);
    if (this.restoring.has(id)) throw new ArchiveError(409, 'in_progress', 'This match is being brought back already.');
    if (!item.reachable) throw new ArchiveError(409, 'not_connected', 'The drive with this match is not connected, or the folder was moved.');
    if (this.db.getMatch(item.matchId)) throw new ArchiveError(409, 'exists', 'This match is in your library already.');
    const saved = readJson<LibraryFile>(path.join(item.folder, 'library.json'));
    if (!saved?.entry?.rows || !Array.isArray(saved.entry.files)) throw new ArchiveError(409, 'damaged', 'The file with the names and marks is damaged. The video still plays from its folder.');
    this.restoring.add(id);
    try {
      this.finishMove(item.folder);
      const clipsDir = this.db.getSettings().clipsDir;
      // The folder is emptied by the restore, so the webcam goes first. Copied: the archive stays whole if it fails.
      const camDir = path.join(path.resolve(clipsDir), 'sidecars');
      const cams: Array<{ target: string; row: LibraryFile['webcams'][number]['row'] }> = [];
      for (const w of saved.webcams ?? []) {
        const from = path.join(item.folder, path.basename(w.file));
        const target = path.join(camDir, path.basename(w.originalPath));
        if (!fs.existsSync(from) || fs.existsSync(target)) continue;
        fs.mkdirSync(camDir, { recursive: true });
        await fs.promises.copyFile(from, target);
        cams.push({ target, row: w.row });
      }
      let back: Awaited<ReturnType<typeof restoreEntry>>;
      try {
        back = await restoreEntry(this.db, clipsDir, item.folder, saved.entry, 'the archive');
      } catch (err) {
        for (const c of cams) fs.rmSync(c.target, { force: true });
        throw err;
      }
      const raw = this.db.getRawDatabase();
      for (const v of item.videos) {
        raw.prepare(`UPDATE clips SET size_bytes = ?, codec = CASE WHEN ? THEN 'hevc' ELSE codec END, media_revision = COALESCE(media_revision, 0) + 1 WHERE id = ?`)
          .run(v.sizeBytes, item.shrunk ? 1 : 0, v.clipId);
      }
      for (const c of cams) {
        const cols = (raw.prepare('PRAGMA table_info(webcam_sidecars)').all() as Array<{ name: string }>).map((x) => x.name).filter((n) => n in c.row);
        raw.prepare(`INSERT OR IGNORE INTO webcam_sidecars (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((n) => (n === 'file_path' ? c.target : c.row[n] ?? null)));
      }
      this.db.refreshMatchAggregates(item.matchId);
      fs.rmSync(path.join(this.indexDir, id), { recursive: true, force: true });
      this.opts.onLibraryChanged?.();
      this.opts.broadcast('match.created', { match: this.db.getMatchSummary(item.matchId) });
      this.tell(true);
      return { matchId: item.matchId, clipIds: back.clipIds };
    } finally {
      this.restoring.delete(id);
    }
  }

  /** For good. The card goes too, so an unconnected drive must be connected first. */
  remove(id: string): number {
    if (isLibraryReadOnly()) throw new ArchiveError(403, 'canary_read_only', 'This copy of ZeroFrame is read-only, so nothing can be deleted.');
    const item = this.get(id);
    if (this.restoring.has(id)) throw new ArchiveError(409, 'in_progress', 'This match is being brought back.');
    // Only a folder that really is this archive is ever deleted.
    if (fs.existsSync(item.folder)) {
      if (readJson<ArchiveCard>(path.join(item.folder, 'card.json'))?.id !== id) throw new ArchiveError(409, 'changed', 'The folder holds something else now. Nothing was deleted.');
      try {
        fs.rmSync(item.folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        throw new ArchiveError(409, 'file_locked', 'The video is open somewhere. Close it and try again.');
      }
    }
    fs.rmSync(path.join(this.indexDir, id), { recursive: true, force: true });
    this.tell(true);
    return item.archivedBytes;
  }
}
