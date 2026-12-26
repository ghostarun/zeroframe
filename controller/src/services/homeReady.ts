import fs from 'node:fs';
import type { ZeroFrameDB } from '../db.js';
import { listShelf, type ShelfClip } from '../shelf.js';
import type { ClipRecord, MatchSummary } from '../types.js';
import type { HardwareVideoEncoder } from './exporter.js';
import { ensureMomentClip, momentFile } from './momentClip.js';
import { ensureSingleFrameThumb } from './pictures.js';

/** The best moment of a match whose video lies ready, so it plays the instant Home opens. */
export interface ReadyMoment { matchId: string; clipId: string; shelfId: string; from: number; to: number }
export interface HomeReadyStatus { items: ReadyMoment[]; preparing: string[] }

/** This many matches get a moving picture. */
const MOVING = 8;
/** This many matches get their strip: more than one page of Matches. */
const STRIPS = 30;
const SETTLE_MS = 1500;
export const HERO_WIDTH = 1920;

const r1 = (n: number): number => Math.round(n * 10) / 10;

/** Four seconds before the first hit, twelve seconds long. Studio asks for the same numbers. */
export function momentOf(c: Pick<ShelfClip, 'startSec' | 'endSec' | 'hits'>): { from: number; to: number } {
  const from = Math.max(c.startSec, (c.hits[0] ?? c.startSec) - 4);
  return { from: r1(from), to: r1(Math.min(from + 12, Math.max(c.endSec, from + 6))) };
}
/** Like bestFirst() in Studio. */
const byScore = (l: ShelfClip[]): ShelfClip[] => l.filter((c) => !c.death || c.state === 'kept').sort((a, b) => b.score - a.score);
const bestOf = (l: ShelfClip[]): ShelfClip | null => byScore(l).find((c) => c.mediaAvailable && c.kind === 'span' && c.hits.length > 0) ?? null;
/** The second of a picture, like picOf() in Studio. */
const pictureSec = (c: ShelfClip): number => (c.hits.length ? Math.max(c.startSec, c.hits[0]! - 0.6) : (c.startSec + c.endSec) / 2);

export interface HomeReadyOptions {
  db: ZeroFrameDB;
  /** A match is being played. Checked before every step, and it ends the step that runs. */
  blocked: () => boolean;
  /** The kills of this match are still being read: its best moment is not known yet. */
  isPending: (matchId: string) => boolean;
  strip: (clip: ClipRecord) => Promise<unknown>;
  encoder: () => Promise<HardwareVideoEncoder>;
  changed: (s: HomeReadyStatus) => void;
}

/**
 * Makes everything Home and Matches show before somebody looks: right after a match, in the menu or once the game is
 * closed, never during one. Studio only puts matches on the big picture that are in the list this gives.
 */
export class HomeReadyService {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again = false;
  private disposed = false;
  private told = '';

  constructor(private readonly o: HomeReadyOptions) {}

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /** Something changed. Several changes in a row make one run. */
  kick(delayMs = SETTLE_MS): void {
    if (this.disposed) return;
    if (this.running) { this.again = true; return; }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.run(); }, delayMs);
    this.timer.unref?.();
  }

  private stop(): boolean {
    return this.disposed || !this.o.db.isOpen() || this.o.blocked();
  }

  private newest(n: number): MatchSummary[] {
    return this.o.db.listMatches({ sort: 'newest', limit: 200 })
      .filter((m) => m.status === 'completed' && m.clips.some((c) => c.file_path && fs.existsSync(c.file_path)))
      .slice(0, n);
  }

  private shelf(): Map<string, ShelfClip[]> {
    const by = new Map<string, ShelfClip[]>();
    for (const c of listShelf(this.o.db, { state: 'all', deaths: true })) if (c.matchId) by.has(c.matchId) ? by.get(c.matchId)!.push(c) : by.set(c.matchId, [c]);
    return by;
  }

  /** Cheap: only looks which files are there. */
  status(): HomeReadyStatus {
    if (!this.o.db.isOpen()) return { items: [], preparing: [] };
    const clipsDir = this.o.db.getSettings().clipsDir;
    const shelf = this.shelf();
    const items: ReadyMoment[] = [];
    const preparing: string[] = [];
    for (const m of this.newest(MOVING * 2)) {
      if (this.o.isPending(m.id)) { preparing.push(m.id); continue; }
      const best = bestOf(shelf.get(m.id) ?? []);
      const clip = best && m.clips.find((c) => c.id === best.clipId);
      if (!best || !clip) continue;
      const { from, to } = momentOf(best);
      const file = momentFile(clipsDir, clip, from, to);
      if (file && fs.existsSync(file)) items.push({ matchId: m.id, clipId: best.clipId, shelfId: best.id, from, to });
    }
    return { items: items.slice(0, MOVING), preparing };
  }

  private tell(): void {
    const s = this.status();
    const key = JSON.stringify(s);
    if (key === this.told) return;
    this.told = key;
    this.o.changed(s);
  }

  /** Resolves when everything that can be made now is made. */
  async run(): Promise<void> {
    if (this.running) { this.again = true; return; }
    this.running = true;
    try {
      do {
        this.again = false;
        await this.pass();
      } while (this.again && !this.stop());
    } catch (err) {
      console.warn('[ZeroFrame][HomeReady] stopped:', err instanceof Error ? err.message : String(err));
    } finally {
      this.running = false;
    }
  }

  private async pass(): Promise<void> {
    if (this.stop()) return;
    const clipsDir = this.o.db.getSettings().clipsDir;
    const shelf = this.shelf();
    const matches = this.newest(200);
    const known = matches.filter((m) => !this.o.isPending(m.id));
    const picture = (clip: ClipRecord, sec: number, w: number) => {
      const at = Math.max(0, Math.min(Math.max(0, clip.duration_sec - 0.5), r1(sec)));
      return ensureSingleFrameThumb(clipsDir, clip.file_path, clip.id, at, w, () => this.stop());
    };

    const movingOf = async (m: MatchSummary): Promise<boolean> => {
      const best = bestOf(shelf.get(m.id) ?? []);
      const clip = best && m.clips.find((c) => c.id === best.clipId);
      if (!best || !clip) return false;
      const { from, to } = momentOf(best);
      await picture(clip, pictureSec(best), HERO_WIDTH);
      const made = await ensureMomentClip(clipsDir, clip, from, to, () => this.stop(), await this.o.encoder());
      this.tell();
      return Boolean(made);
    };

    // 1. What the first glance needs: one big picture with its video.
    let moving = 0;
    let next = 0;
    const first = (async () => {
      while (moving < 1 && next < known.length && !this.stop()) if (await movingOf(known[next++]!)) moving += 1;
    })();
    // 2. Meanwhile every small picture of every page, newest match first: about a tenth of a second each.
    for (const m of matches) {
      if (this.stop()) break;
      const hero = m.clips.find((c) => c.id === (m.hero_clip_id ?? m.clips[0]?.id));
      if (hero?.file_path && fs.existsSync(hero.file_path)) for (const w of [480, 640]) await picture(hero, m.hero_thumb_sec ?? 5, w);
      const wanted = [...(shelf.get(m.id) ?? [])].filter((x) => x.mediaAvailable).sort((a, b) => b.score - a.score);
      await Promise.all([0, 1].map(async (lane) => {
        for (let i = lane; i < wanted.length && !this.stop(); i += 2) {
          const clip = m.clips.find((x) => x.id === wanted[i]!.clipId);
          if (clip) await picture(clip, pictureSec(wanted[i]!), 480);
        }
      }));
    }
    await first;
    // 3. The rows of Matches. A match that is still being read has its strip made afterwards: joining its parts changes
    // the recording.
    for (const m of known.slice(0, STRIPS)) {
      if (this.stop()) return;
      const main = m.clips.reduce<ClipRecord | null>((a, c) => (!a || c.duration_sec > a.duration_sec ? c : a), null);
      if (main) await this.o.strip(main);
    }
    // 4. The other videos Home goes through.
    while (moving < MOVING && next < known.length && !this.stop()) if (await movingOf(known[next++]!)) moving += 1;
    this.tell();
  }
}
