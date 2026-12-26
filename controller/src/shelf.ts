// v10 clips shelf: one idea of "a clip" on top of recordings, markers, favorites (kept spans) and saved replay files.
// Reads never write. A kept span IS a row in `favorites`, so there is no second copy of anything.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeClipTags, type ZeroFrameDB } from './db.js';
import { isTrustedMarker } from './services/markerTrust.js';
import { resolveClipStartMs } from './services/matchLibrary.js';

export interface ShelfExport {
  id: string;
  preset: string;
  outputPath: string;
  actualMb: number | null;
  createdAt: string;
}

export interface ShelfClip {
  id: string;
  kind: 'span' | 'file';
  state: 'new' | 'kept';
  death: boolean;
  matchId: string | null;
  clipId: string;
  startSec: number;
  endSec: number;
  matchOffsetSec: number;
  hits: number[];
  markerIds: string[];
  autoLabel: string;
  name: string | null;
  note: string;
  tags: string[];
  pinned: boolean;
  score: number;
  game: string;
  mapName: string | null;
  hero: string | null;
  result: string | null;
  playedAt: string;
  createdAt: string;
  mediaAvailable: boolean;
  exports: ShelfExport[];
}

export interface ShelfPatch {
  name?: string | null;
  note?: string;
  tags?: string[];
  pinned?: boolean;
  startSec?: number;
  endSec?: number;
}

export type ShelfKeepItem = ShelfPatch & {
  id?: string;
  clipId?: string;
  label?: string;
  markerIds?: string[];
};

/** An answer for people: `message` is shown as it is. */
export class ShelfError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Row = Record<string, string | number | null>;

/** A mark a kept or dropped moment was made from. Reading a match again gives its marks new ids, but the same time. */
interface Mark {
  id: string;
  /** Real time in ms: it survives joining and trimming, the second inside the file does not. */
  at: number;
}

interface ClipRow {
  id: string;
  match_id: string | null;
  match_offset_sec: number;
  title: string;
  game: string;
  source_type: string;
  file_path: string;
  duration_sec: number;
  pinned: number;
  tags_json: string;
  created_at: string;
  started_at: string | null;
  shelf_note: string | null;
  shelf_in_ms: number | null;
  shelf_out_ms: number | null;
}

interface MatchRow {
  id: string;
  game: string;
  map_name: string | null;
  hero_or_agent: string | null;
  result: string | null;
  started_at: string;
}

/** Something that happened at a time of a recording. */
interface GameEvent {
  key: string;
  markerId: string;
  kind: string;
  sec: number;
  start: number;
  end: number;
  hits: number[];
  kills: number;
  label: string;
  manual: boolean;
}

/** Part of a recording that belongs to one match. */
interface Section {
  matchId: string | null;
  from: number;
  to: number;
  offset: number;
}

interface Moment {
  id: string;
  clip: ClipRow;
  section: Section;
  death: boolean;
  start: number;
  end: number;
  events: GameEvent[];
  marks: Mark[];
  hits: number[];
  createdAt: string;
  /** Favorites that hold this moment; empty while nobody decided. */
  keptBy: string[];
  dropped: boolean;
}

interface Shelf {
  clips: ShelfClip[];
  moments: Map<string, Moment>;
}

/** Seconds shown before and after what happened. */
const WINDOW: Record<string, { pre: number; post: number; score: number }> = {
  kill: { pre: 7, post: 4, score: 0 },
  multikill: { pre: 7, post: 4, score: 0 },
  ace: { pre: 8, post: 5, score: 14 },
  clutch: { pre: 12, post: 4, score: 12 },
  team_wipe: { pre: 10, post: 4, score: 10 },
  cashout_steal: { pre: 12, post: 4, score: 8 },
  cashout_complete: { pre: 10, post: 4, score: 4 },
  spike_defuse: { pre: 10, post: 4, score: 5 },
  potg: { pre: 1, post: 12, score: 8 },
  bookmark: { pre: 12, post: 2, score: 10 }, // pressed after the play
  laugh: { pre: 6, post: 4, score: 5 },
  rage: { pre: 5, post: 3, score: 4 },
  hype: { pre: 6, post: 3, score: 3 },
  death: { pre: 8, post: 2, score: 1 },
};
const KILL_KINDS = new Set(['kill', 'multikill', 'ace']);
/** These stand alone: the play of the game is a replay after the match, and a death is never part of a good moment. */
const ALONE = new Set(['potg', 'death']);
const NEIGHBOUR_SEC = 10;
const LONGEST_MOMENT_SEC = 45;
const SAME_MARK_MS = 2500;
const MULTI_NAMES = ['', 'Kill', 'Double kill', 'Triple kill', 'Quad kill', 'Five kills', 'Six kills'];
const KILL_COUNT_NAMES = ['', 'Kill', 'Two kills', 'Three kills', 'Four kills', 'Five kills', 'Six kills', 'Seven kills', 'Eight kills'];
const MIN_SPAN_SEC = 0.5;
const UNDO_KEPT = 100;

const r2 = (n: number): number => Math.round(n * 100) / 100;
const text = (v: string | null | undefined): string | null => v?.trim() || null;

function parseList<T>(raw: string | null | undefined): T[] {
  if (!raw || raw === '[]') return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

/** Names ZeroFrame gives files by itself. Everything else was typed by the player, or is the name of the file they added. */
function isAutoTitle(title: string): boolean {
  return /\d{4}-\d{2}-\d{2}[ _]\d{2}-\d{2}-\d{2}/.test(title) || /\bReplay( —|$)/.test(title) || /^\S+ Clip \(\+/.test(title);
}

/** The name a player gave a kept span, or null. Stars of older versions carry a label the app made up. */
function keptName(row: Row, clipTitle: string): string | null {
  const label = text(row.label as string | null);
  if (!label) return null;
  if (row.auto_label !== null) return label === row.auto_label ? null : label;
  if (row.target_type === 'clip' && label === clipTitle) return null;
  return /^(Favorite Moment|Note)$/.test(label) || / · \d+:\d\d$/.test(label) ? null : label;
}

function toEvent(m: Row, duration: number): GameEvent | null {
  const kind = String(m.kind);
  const win = WINDOW[kind];
  if (!win) return null;
  // Laughs and rage are only offered, so they need no confirmation. A loud moment alone says too little.
  const offered = (kind === 'laugh' || kind === 'rage') && !m.dismissed && m.review_state !== 'rejected';
  if (!offered && !isTrustedMarker(m)) return null;
  // "Play of the Game (SOMEONE ELSE)" is not a moment of this player.
  if (kind === 'potg' && m.source !== 'manual' && /^Play of the Game \(/.test(String(m.label))) return null;
  const sec = Number(m.timestamp_sec);
  if (!Number.isFinite(sec) || sec < 0 || sec > duration + 2) return null;

  let kills = kind === 'kill' ? 1 : kind === 'multikill' ? 2 : kind === 'ace' ? 5 : 0;
  let hits = [sec];
  if ((kind === 'multikill' || kind === 'ace') && m.metadata_json) {
    try {
      const meta = JSON.parse(String(m.metadata_json)) as { killCount?: number; killTimestamps?: number[] };
      kills = Math.max(kills, Math.min(9, Number(meta.killCount) || 0));
      const times = (meta.killTimestamps ?? []).filter((t) => Number.isFinite(t));
      // Trimming moves the mark but not these times: only their distance counts.
      if (times.length > 1) hits = times.map((t) => sec + t - times[0]!);
    } catch {
      // the mark still counts
    }
  }
  hits = hits.filter((h) => h <= duration).map(r2);
  if (hits.length === 0) hits = [r2(Math.min(sec, duration))];
  const last = hits[hits.length - 1]!;
  const explicitEnd = m.end_sec === null ? 0 : Number(m.end_sec);
  return {
    key: String(m.dedupe_key ?? m.id),
    markerId: String(m.id),
    kind,
    sec,
    start: hits[0]! - win.pre,
    end: Math.max(last + win.post, Math.min(explicitEnd, last + 20)),
    hits,
    kills,
    label: String(m.label),
    manual: m.source === 'manual',
  };
}

function labelOf(events: GameEvent[]): string | null {
  const has = (kind: string): GameEvent | undefined => events.find((e) => e.kind === kind);
  if (has('ace')) return 'Ace';
  if (has('clutch')) return 'Clutch';
  if (has('team_wipe')) return 'Team wipe';
  if (has('cashout_steal')) return 'Cashout steal';
  const kills = events.reduce((n, e) => n + e.kills, 0);
  if (kills > 1) {
    // "Double kill" only when the game would say so; kills further apart are just counted.
    const quick = Math.max(...events.map((e) => (e.kind === 'multikill' ? e.kills : 0)));
    return (quick === kills ? MULTI_NAMES[kills] : KILL_COUNT_NAMES[kills]) ?? `${kills} kills`;
  }
  if (has('potg')) return 'Play of the game';
  if (has('spike_defuse')) return 'Spike defused';
  if (has('cashout_complete')) return 'Cashout';
  if (has('laugh')) return 'Laugh';
  if (has('rage')) return 'Rage';
  if (kills === 1) return 'Kill';
  const mark = has('bookmark');
  if (mark) return mark.manual && !/^(Bookmark|Saved moment)$/i.test(mark.label) && mark.label ? mark.label.slice(0, 60) : 'Marked by you';
  if (has('hype')) return 'Loud moment';
  if (has('death')) return 'Death';
  return null;
}

function scoreOf(events: GameEvent[], loud: boolean): number {
  let score = 0;
  const kinds = new Set<string>();
  for (const e of events) {
    score += e.kills * 4 + (e.kind === 'multikill' ? e.kills * 2 : 0);
    if (!kinds.has(e.kind)) score += WINDOW[e.kind]!.score;
    kinds.add(e.kind);
  }
  return score + (loud && !kinds.has('hype') ? 3 : 0);
}

/** Neighbouring events become one moment. */
function groupEvents(events: GameEvent[]): GameEvent[][] {
  const groups: GameEvent[][] = [];
  let open: GameEvent[] | null = null;
  for (const e of [...events].sort((a, b) => a.sec - b.sec || (a.key < b.key ? -1 : 1))) {
    if (ALONE.has(e.kind)) {
      groups.push([e]);
      continue;
    }
    const last = open ? Math.max(...open.map((o) => o.hits[o.hits.length - 1]!)) : 0;
    if (open && e.sec - last <= NEIGHBOUR_SEC && e.end - open[0]!.start <= LONGEST_MOMENT_SEC) open.push(e);
    else groups.push((open = [e]));
  }
  return groups;
}

function groupBy<T>(rows: T[], key: (row: T) => string | null): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    if (!k) continue;
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}

/** At least half of the marks are among the others, by id or by time. */
function sameMarks(marks: Mark[], others: Mark[]): boolean {
  if (others.length === 0 || marks.length === 0) return false;
  const n = marks.filter((m) => others.some((o) => o.id === m.id || Math.abs(o.at - m.at) <= SAME_MARK_MS)).length;
  return n * 2 >= marks.length;
}

const share = (hits: number[], start: number, end: number): number =>
  hits.filter((h) => h >= start - 0.5 && h <= end + 0.5).length / Math.max(1, hits.length);

/** Reads each folder once: asking for hundreds of files one by one takes as long as the rest of the list. */
function fileChecker(): (file: string) => boolean {
  const folders = new Map<string, Set<string>>();
  return (file) => {
    if (!file) return false;
    const dir = path.dirname(file);
    let names = folders.get(dir);
    if (!names) {
      try {
        names = new Set(fs.readdirSync(dir));
      } catch {
        names = new Set();
      }
      folders.set(dir, names);
    }
    // Written with other capital letters, or not there.
    return names.has(path.basename(file)) || fs.existsSync(file);
  };
}

function buildShelf(db: ZeroFrameDB): Shelf {
  const hasFile = fileChecker();
  const raw = db.getRawDatabase();
  const all = <T>(sql: string): T[] => raw.prepare(sql).all() as T[];

  const matches = new Map(
    all<MatchRow>('SELECT id, game, map_name, hero_or_agent, result, started_at FROM matches').map((m) => [m.id, m]),
  );
  const clips = all<ClipRow>(
    `SELECT id, match_id, match_offset_sec, title, game, source_type, file_path, duration_sec, pinned, tags_json,
            created_at, started_at, shelf_note, shelf_in_ms, shelf_out_ms FROM clips`,
  );
  const spans = groupBy(
    all<{ match_id: string; clip_id: string; source_in_ms: number; source_out_ms: number; match_offset_ms: number }>(
      'SELECT match_id, clip_id, source_in_ms, source_out_ms, match_offset_ms FROM match_spans ORDER BY source_in_ms',
    ),
    (s) => s.clip_id,
  );
  const kinds = Object.keys(WINDOW).map((k) => `'${k}'`).join(',');
  const markers = groupBy(
    all<Row>(
      `SELECT id, clip_id, timestamp_sec, end_sec, kind, label, source, dismissed, review_state, detector_version, dedupe_key,
              created_at, CASE WHEN kind IN ('multikill', 'ace') THEN metadata_json END AS metadata_json
       FROM markers WHERE clip_id IS NOT NULL AND kind IN (${kinds}) ORDER BY clip_id, timestamp_sec`,
    ),
    (m) => m.clip_id as string,
  );
  const favorites = groupBy(all<Row>('SELECT * FROM favorites ORDER BY start_ms'), (f) => f.clip_id as string);
  const dropped = groupBy(all<Row>('SELECT clip_id, death, marks_json FROM shelf_dropped'), (d) => d.clip_id as string);
  const exports = groupBy(
    all<Row>(
      `SELECT id, clip_id, preset, output_path, actual_mb, created_at, start_sec, end_sec
       FROM exports WHERE status = 'completed' AND clip_id IS NOT NULL ORDER BY created_at DESC`,
    ),
    (e) => e.clip_id as string,
  );
  const hasNotes = raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lab_coach_tags'").get();
  const notes = groupBy(
    hasNotes ? all<Row>('SELECT clip_id, timestamp_sec, tag, note FROM lab_coach_tags ORDER BY timestamp_sec') : [],
    (n) => n.clip_id as string,
  );

  const out: ShelfClip[] = [];
  const moments = new Map<string, Moment>();

  for (const clip of clips) {
    const favs = favorites.get(clip.id) ?? [];
    const marks = markers.get(clip.id) ?? [];
    const isFile = clip.source_type !== 'segment';
    if (!isFile && favs.length === 0 && marks.length === 0) continue;

    const duration = Math.max(0, Number(clip.duration_sec) || 0);
    const startMs = resolveClipStartMs(clip);
    const mediaAvailable = hasFile(clip.file_path);
    const clipExports = exports.get(clip.id) ?? [];
    const whole: Section = {
      matchId: clip.match_id && matches.has(clip.match_id) ? clip.match_id : null,
      from: 0,
      to: duration,
      offset: Number(clip.match_offset_sec ?? 0),
    };
    const sections: Section[] = (spans.get(clip.id) ?? [])
      .filter((s) => matches.has(s.match_id))
      .map((s) => {
        const from = s.source_in_ms / 1000;
        return {
          matchId: s.match_id,
          from,
          to: s.source_out_ms > s.source_in_ms ? s.source_out_ms / 1000 : duration,
          offset: r2(s.match_offset_ms / 1000 - from),
        };
      });
    const sectionAt = (sec: number): Section | null => {
      if (sections.length === 0) return whole;
      return (
        sections.find((s) => sec >= s.from && sec <= s.to) ?? sections.find((s) => sec >= s.from - 1 && sec <= s.to + 1) ?? null
      );
    };

    const add = (item: Pick<ShelfClip, 'id' | 'kind' | 'state' | 'death' | 'hits' | 'markerIds' | 'autoLabel' | 'name' | 'note' | 'tags' | 'pinned' | 'score' | 'createdAt'> & { start: number; end: number; section: Section }): void => {
      const { start, end, section } = item;
      const match = section.matchId ? matches.get(section.matchId) : undefined;
      out.push({
        id: item.id,
        kind: item.kind,
        state: item.state,
        death: item.death,
        hits: item.hits,
        markerIds: item.markerIds,
        autoLabel: item.autoLabel,
        name: item.name,
        note: item.note,
        tags: item.tags,
        pinned: item.pinned,
        score: item.score,
        createdAt: item.createdAt,
        matchId: section.matchId,
        clipId: clip.id,
        startSec: r2(start),
        endSec: r2(end),
        matchOffsetSec: section.offset,
        game: match?.game ?? clip.game,
        mapName: text(match?.map_name),
        hero: text(match?.hero_or_agent),
        result: text(match?.result),
        playedAt: match?.started_at ?? new Date(startMs).toISOString(),
        mediaAvailable,
        exports: clipExports
          .filter((e) => {
            if (item.kind === 'file') return true;
            if (e.start_sec === null || e.end_sec === null) return false;
            const [from, to] = [Number(e.start_sec), Number(e.end_sec)];
            const common = Math.min(end, to) - Math.max(start, from);
            return common > 0 && common >= 0.6 * Math.max(end - start, to - from);
          })
          .map((e) => ({
            id: String(e.id),
            preset: String(e.preset),
            outputPath: String(e.output_path),
            actualMb: e.actual_mb === null ? null : Number(e.actual_mb),
            createdAt: String(e.created_at),
          })),
      });
    };

    const events: GameEvent[] = [];
    const createdAt = new Map<string, string>();
    for (const m of marks) {
      const e = toEvent(m, duration);
      if (!e) continue;
      events.push(e);
      createdAt.set(e.markerId, String(m.created_at));
    }
    // How loud the microphone was only moves a moment up in the list.
    const loud = marks.filter((m) => m.kind === 'hype' && !m.dismissed && m.review_state !== 'rejected').map((m) => Number(m.timestamp_sec));
    const isLoud = (from: number, to: number): boolean => loud.some((t) => t >= from && t <= to);

    // 1. Found moments. A replay file is a copy of a moment, so nothing is looked for in it.
    const found: Moment[] = [];
    if (!isFile) {
      const bySection = new Map<Section, GameEvent[]>();
      for (const e of events) {
        // Outside of every match: menus. Only a mark of the player still counts there.
        const section = sectionAt(e.sec) ?? (e.manual ? whole : null);
        if (!section) continue;
        const list = bySection.get(section);
        if (list) list.push(e);
        else bySection.set(section, [e]);
      }
      for (const [section, list] of bySection) {
        for (const group of groupEvents(list)) {
          const low = Math.max(0, Math.min(section.from, group[0]!.sec));
          const high = Math.min(duration, Math.max(section.to, group[group.length - 1]!.sec));
          const start = Math.max(low, Math.min(...group.map((e) => e.start)));
          const end = Math.min(high, Math.max(...group.map((e) => e.end)));
          if (end - start < MIN_SPAN_SEC) continue;
          found.push({
            // Reading a match again keeps the key of a mark, not its id.
            id: `n:${clip.id}.${group[0]!.key.replace(/[^A-Za-z0-9]+/g, '-')}`,
            clip,
            section,
            death: group[0]!.kind === 'death',
            start: r2(start),
            end: r2(end),
            events: group,
            marks: group.flatMap((e) => e.hits.map((h) => ({ id: e.markerId, at: Math.round(startMs + h * 1000) }))),
            hits: [...new Set(group.flatMap((e) => e.hits))].sort((a, b) => a - b),
            createdAt: createdAt.get(group[0]!.markerId)!,
            keptBy: [],
            dropped: false,
          });
        }
      }
    }

    // 2. Kept spans.
    for (const fav of favs) {
      const isWhole = fav.target_type !== 'moment';
      if (isWhole && isFile) continue; // the file itself is in the list
      const id = String(fav.id);
      const only = sections.length === 1 ? sections[0]! : whole;
      const start = isWhole ? only.from : Number(fav.start_ms ?? 0) / 1000;
      const end = isWhole ? only.to : Number(fav.end_ms ?? start * 1000 + 15_000) / 1000;
      const stored = parseList<Mark>(fav.marks_json as string | null);
      const inside = events.filter((e) => e.hits.some((h) => h >= start - 0.5 && h <= end + 0.5));
      const good = inside.filter((e) => e.kind !== 'death');
      const autoLabel = String(fav.auto_label ?? (isWhole ? 'Whole match' : (labelOf(good.length ? good : inside) ?? 'Clip')));
      const death = autoLabel === 'Death';
      const own = inside.filter((e) => (e.kind === 'death') === death);
      if (!isWhole) {
        for (const m of found) {
          if (sameMarks(m.marks, stored) || (m.death === death && share(m.hits, start, end) >= 0.5)) m.keptBy.push(id);
        }
      }
      add({
        id: `k:${id}`,
        kind: 'span',
        state: 'kept',
        death,
        start,
        end,
        section: (isWhole ? only : (sectionAt((start + end) / 2) ?? sectionAt(start) ?? sectionAt(end))) ?? whole,
        hits: [...new Set(own.flatMap((e) => e.hits))].filter((h) => h >= start - 0.5 && h <= end + 0.5).sort((a, b) => a - b),
        markerIds: own.map((e) => e.markerId),
        autoLabel,
        name: keptName(fav, clip.title),
        note:
          (fav.note as string | null) ??
          (notes.get(clip.id) ?? [])
            .filter((n) => !isWhole && Number(n.timestamp_sec) >= start && Number(n.timestamp_sec) <= end)
            .map((n) => [n.tag, n.note].filter(Boolean).join(': '))
            .join('\n'),
        tags: parseList<string>(fav.tags_json as string | null),
        pinned: Number(fav.pinned) === 1,
        // A whole match holds every kill of it: that must not make it the best clip.
        score: isWhole ? 1 : scoreOf(own, isLoud(start, end)),
        createdAt: String(fav.created_at),
      });
    }

    // 3. What nobody decided yet.
    const gone = (dropped.get(clip.id) ?? []).map((d) => ({ death: Number(d.death) === 1, marks: parseList<Mark>(d.marks_json as string) }));
    for (const m of found) {
      m.dropped = gone.some((d) => d.death === m.death && sameMarks(m.marks, d.marks));
      moments.set(m.id, m);
      if (m.keptBy.length > 0 || m.dropped) continue;
      add({
        id: m.id,
        kind: 'span',
        state: 'new',
        death: m.death,
        start: m.start,
        end: m.end,
        section: m.section,
        hits: m.hits,
        markerIds: m.events.map((e) => e.markerId),
        autoLabel: labelOf(m.events)!,
        name: null,
        note: '',
        tags: [],
        pinned: false,
        score: scoreOf(m.events, !m.death && isLoud(m.start, m.end)),
        createdAt: m.createdAt,
      });
    }

    // 4. The file itself. The player saved or added it, so there is nothing left to decide.
    if (isFile) {
      const good = events.filter((e) => e.kind !== 'death');
      add({
        id: `f:${clip.id}`,
        kind: 'file',
        state: 'kept',
        death: false,
        start: Number(clip.shelf_in_ms ?? 0) / 1000,
        end: clip.shelf_out_ms === null ? duration : Math.min(duration || Infinity, clip.shelf_out_ms / 1000),
        section: whole,
        hits: [...new Set(good.flatMap((e) => e.hits))].sort((a, b) => a - b),
        markerIds: good.map((e) => e.markerId),
        autoLabel: labelOf(good) ?? (isAutoTitle(clip.title) ? 'Replay' : 'Video'),
        name: isAutoTitle(clip.title) ? null : clip.title,
        note: clip.shelf_note ?? '',
        tags: parseList<string>(clip.tags_json),
        pinned: Number(clip.pinned) === 1,
        score: 10 + scoreOf(good, loud.length > 0),
        createdAt: clip.created_at,
      });
    }
  }

  out.sort((a, b) => (a.playedAt < b.playedAt ? 1 : a.playedAt > b.playedAt ? -1 : 0) || a.matchOffsetSec + a.startSec - (b.matchOffsetSec + b.startSec));
  return { clips: out, moments };
}

export interface ShelfQuery {
  matchId?: string;
  state?: 'new' | 'kept' | 'all';
  /** Deaths nobody kept are only listed when asked for. */
  deaths?: boolean;
  limit?: number;
}

const listed = (c: ShelfClip, deaths: boolean): boolean => c.state === 'kept' || !c.death || deaths;

export function listShelf(db: ZeroFrameDB, q: ShelfQuery = {}): ShelfClip[] {
  const state = q.state ?? 'all';
  const clips = buildShelf(db).clips.filter(
    (c) => listed(c, q.deaths ?? false) && (state === 'all' || c.state === state) && (!q.matchId || c.matchId === q.matchId),
  );
  return q.limit === undefined ? clips : clips.slice(0, q.limit);
}

export interface ShelfCounts {
  byMatch: Record<string, { new: number; kept: number }>;
  newTotal: number;
  keptTotal: number;
}

/** Counted from the list itself, so both always say the same. */
export function countShelf(db: ZeroFrameDB): ShelfCounts {
  const out: ShelfCounts = { byMatch: {}, newTotal: 0, keptTotal: 0 };
  for (const c of listShelf(db)) {
    if (c.state === 'new') out.newTotal += 1;
    else out.keptTotal += 1;
    if (c.matchId) (out.byMatch[c.matchId] ??= { new: 0, kept: 0 })[c.state] += 1;
  }
  return out;
}

function transaction<T>(raw: DatabaseSync, work: () => T): T {
  raw.exec('BEGIN');
  try {
    const result = work();
    raw.exec('COMMIT');
    return result;
  } catch (err) {
    raw.exec('ROLLBACK');
    throw err;
  }
}

const newId = (prefix: string): string => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;

function insertRow(raw: DatabaseSync, table: 'favorites' | 'shelf_dropped', row: Row): void {
  const cols = Object.keys(row);
  raw.prepare(`INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]!));
}

const favoriteRow = (raw: DatabaseSync, id: string): Row | undefined =>
  raw.prepare('SELECT * FROM favorites WHERE id = ?').get(id) as Row | undefined;

const badRange = (): ShelfError => new ShelfError(400, 'bad_range', 'The end has to be after the start, inside the recording.');
const gone = (): ShelfError => new ShelfError(404, 'gone', 'This clip is not there any more.');

function checkRange(startSec: unknown, endSec: unknown, duration: number): { start: number; end: number } {
  const start = Number(startSec);
  const end = duration > 0 ? Math.min(Number(endSec), duration) : Number(endSec);
  if (typeof startSec !== 'number' || typeof endSec !== 'number' || !(start >= 0) || !(end - start >= MIN_SPAN_SEC)) throw badRange();
  return { start, end };
}

/** Only fields that were sent, checked. */
function readPatch(p: ShelfPatch): ShelfPatch {
  const bad = (what: string): never => {
    throw new ShelfError(400, 'bad_request', `${what} is not valid.`);
  };
  const out: ShelfPatch = {};
  if (p.name !== undefined) out.name = p.name === null ? null : typeof p.name === 'string' ? p.name.trim().slice(0, 120) || null : bad('The name');
  if (p.note !== undefined) out.note = typeof p.note === 'string' ? p.note.slice(0, 4000) : bad('The note');
  if (p.tags !== undefined) {
    out.tags = Array.isArray(p.tags) && p.tags.every((t) => typeof t === 'string') ? normalizeClipTags(p.tags) : bad('The list of tags');
  }
  if (p.pinned !== undefined) out.pinned = typeof p.pinned === 'boolean' ? p.pinned : bad('pinned');
  for (const key of ['startSec', 'endSec'] as const) {
    if (p[key] !== undefined) out[key] = typeof p[key] === 'number' && Number.isFinite(p[key]) ? p[key] : bad(key);
  }
  return out;
}

function writeFields(raw: DatabaseSync, favoriteId: string, p: ShelfPatch, autoLabel: string): void {
  const set = (sql: string, ...args: Array<string | number>): void => {
    raw.prepare(`UPDATE favorites SET ${sql} WHERE id = ?`).run(...args, favoriteId);
  };
  // The old pages show `label`, so it is the one place for the name.
  if (p.name !== undefined) set('label = ?, auto_label = ?', p.name ?? autoLabel, autoLabel);
  if (p.note !== undefined) set('note = ?', p.note);
  if (p.tags !== undefined) set('tags_json = ?', JSON.stringify(p.tags));
  if (p.pinned !== undefined) set('pinned = ?', p.pinned ? 1 : 0);
}

const pick = (db: ZeroFrameDB, ids: Iterable<string>): ShelfClip[] => {
  const byId = new Map(buildShelf(db).clips.map((c) => [c.id, c]));
  return [...new Set(ids)].flatMap((id) => byId.get(id) ?? []);
};

export function keepOnShelf(db: ZeroFrameDB, items: ShelfKeepItem[]): ShelfClip[] {
  const raw = db.getRawDatabase();
  const shelf = buildShelf(db);
  const known = new Set(shelf.clips.map((c) => c.id));
  const kept: string[] = [];

  transaction(raw, () => {
    const insert = (clipId: string, start: number, end: number, autoLabel: string, marks: Mark[], fields: ShelfPatch): void => {
      const [startMs, endMs] = [Math.round(start * 1000), Math.round(end * 1000)];
      const same = raw
        .prepare("SELECT id FROM favorites WHERE clip_id = ? AND target_type = 'moment' AND start_ms = ? AND end_ms = ?")
        .get(clipId, startMs, endMs) as { id: string } | undefined;
      const id = same?.id ?? newId('fav');
      if (!same) {
        raw
          .prepare(
            `INSERT INTO favorites (id, clip_id, target_type, start_ms, end_ms, label, auto_label, marks_json, created_at)
             VALUES (?, ?, 'moment', ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, clipId, startMs, endMs, autoLabel, autoLabel, JSON.stringify(marks), new Date().toISOString());
      }
      writeFields(raw, id, fields, autoLabel);
      kept.push(`k:${id}`);
    };

    for (const item of items) {
      const fields = readPatch(item);
      if (item.id !== undefined) {
        if (typeof item.id !== 'string') throw gone();
        const moment = shelf.moments.get(item.id);
        if (!moment) {
          if (!known.has(item.id)) throw gone();
          kept.push(item.id); // kept already
        } else if (moment.keptBy.length > 0) {
          kept.push(`k:${moment.keptBy[0]}`); // asked twice
        } else {
          insert(moment.clip.id, moment.start, moment.end, labelOf(moment.events)!, moment.marks, fields);
        }
        continue;
      }
      const clip =
        typeof item.clipId === 'string'
          ? (raw.prepare('SELECT id, duration_sec, file_path, created_at, started_at FROM clips WHERE id = ?').get(item.clipId) as unknown as ClipRow | undefined)
          : undefined;
      if (!clip) throw new ShelfError(404, 'gone', 'This recording is not in the library any more.');
      const { start, end } = checkRange(fields.startSec, fields.endSec, Number(clip.duration_sec));
      const label = typeof item.label === 'string' ? item.label.trim().slice(0, 60) : '';
      const wanted = new Set(Array.isArray(item.markerIds) ? item.markerIds.map(String) : []);
      const inside = [...shelf.moments.values()].filter(
        (m) => m.clip.id === clip.id && (m.events.some((e) => wanted.has(e.markerId)) || share(m.hits, start, end) >= 0.5),
      );
      const good = inside.filter((m) => !m.death);
      const own = good.length > 0 && label !== 'Death' ? good : inside;
      const autoLabel = label || labelOf(own.flatMap((m) => m.events)) || 'Clip';
      insert(clip.id, start, end, autoLabel, own.filter((m) => !m.dropped).flatMap((m) => m.marks), fields);
    }
  });
  return pick(db, kept);
}

function defaultTitle(clip: { game: string; file_path: string }): string {
  return `${clip.game.toUpperCase()} Replay — ${path.basename(clip.file_path, path.extname(clip.file_path))}`;
}

export function patchShelfClip(db: ZeroFrameDB, id: string, body: ShelfPatch): ShelfClip {
  const raw = db.getRawDatabase();
  const shelf = buildShelf(db);
  const item = shelf.clips.find((c) => c.id === id);
  if (!item) throw gone();
  if (item.state === 'new') throw new ShelfError(409, 'not_kept', 'Keep this clip first, then you can change it.');
  const p = readPatch(body);
  const ranged = p.startSec !== undefined || p.endSec !== undefined;
  const clip = db.getClip(item.clipId, false)!;
  const range = ranged ? checkRange(p.startSec ?? item.startSec, p.endSec ?? item.endSec, clip.duration_sec) : null;

  if (item.kind === 'file') {
    transaction(raw, () => {
      if (range) {
        raw
          .prepare('UPDATE clips SET shelf_in_ms = ?, shelf_out_ms = ? WHERE id = ?')
          .run(Math.round(range.start * 1000), Math.round(range.end * 1000), clip.id);
      }
      if (p.note !== undefined) raw.prepare('UPDATE clips SET shelf_note = ? WHERE id = ?').run(p.note, clip.id);
      if (p.name !== undefined || p.tags !== undefined || p.pinned !== undefined) {
        db.updateClip(clip.id, {
          title: p.name === undefined ? undefined : (p.name ?? defaultTitle(clip)),
          tags: p.tags,
          pinned: p.pinned,
        });
      }
    });
    return pick(db, [id])[0]!;
  }

  const favoriteId = id.slice(2);
  transaction(raw, () => {
    if (range) {
      const [startMs, endMs] = [Math.round(range.start * 1000), Math.round(range.end * 1000)];
      const same = raw
        .prepare("SELECT 1 FROM favorites WHERE clip_id = ? AND target_type = 'moment' AND start_ms = ? AND end_ms = ? AND id != ?")
        .get(clip.id, startMs, endMs, favoriteId);
      if (same) throw new ShelfError(409, 'same_range', 'You already keep a clip with exactly this start and end.');
      // What it holds now stays decided, also when the new range leaves a kill out.
      const marks = [...shelf.moments.values()].filter((m) => m.keptBy.includes(favoriteId)).flatMap((m) => m.marks);
      raw
        .prepare(
          `UPDATE favorites SET target_type = 'moment', start_ms = ?, end_ms = ?,
             auto_label = CASE WHEN target_type = 'moment' THEN auto_label END,
             marks_json = COALESCE(marks_json, ?) WHERE id = ?`,
        )
        .run(startMs, endMs, JSON.stringify(marks), favoriteId);
    }
    writeFields(raw, favoriteId, p, item.autoLabel);
  });
  return pick(db, [id])[0]!;
}

interface UndoPayload {
  favorites: Row[];
  /** Rows that say "dropped", written by the change. */
  added: string[];
  /** Such rows the change removed. */
  removed: Row[];
  /** Entries of the deleted folder. */
  files: string[];
}

function saveUndo(raw: DatabaseSync, payload: UndoPayload): string {
  const id = newId('undo');
  raw.prepare('INSERT INTO shelf_undo (id, payload_json, created_at) VALUES (?, ?, ?)').run(id, JSON.stringify(payload), new Date().toISOString());
  raw.prepare('DELETE FROM shelf_undo WHERE rowid NOT IN (SELECT rowid FROM shelf_undo ORDER BY rowid DESC LIMIT ?)').run(UNDO_KEPT);
  return id;
}

/** Found moments go back to "new". A cut the player made by hand has nothing to go back to: it is gone until undo. */
export function unkeepOnShelf(db: ZeroFrameDB, ids: string[]): { clips: ShelfClip[]; undo: string } {
  const raw = db.getRawDatabase();
  const shelf = buildShelf(db);
  const wanted = new Set(ids);
  const payload: UndoPayload = { favorites: [], added: [], removed: [], files: [] };
  const freed = [...shelf.moments.values()].filter((m) => m.keptBy.some((f) => wanted.has(`k:${f}`)));
  const undo = transaction(raw, () => {
    for (const id of wanted) {
      const row = id.startsWith('k:') ? favoriteRow(raw, id.slice(2)) : undefined;
      if (!row) continue;
      payload.favorites.push(row);
      raw.prepare('DELETE FROM favorites WHERE id = ?').run(row.id!);
      const marks = parseList<Mark>(row.marks_json as string | null);
      for (const d of raw.prepare('SELECT * FROM shelf_dropped WHERE clip_id = ?').all(row.clip_id!) as Row[]) {
        if (!sameMarks(parseList<Mark>(d.marks_json as string), marks)) continue;
        payload.removed.push(d);
        raw.prepare('DELETE FROM shelf_dropped WHERE id = ?').run(d.id!);
      }
    }
    if (payload.favorites.length === 0 && !ids.some((id) => shelf.clips.some((c) => c.id === id))) throw gone();
    return saveUndo(raw, payload);
  });
  return { clips: pick(db, freed.map((m) => m.id)), undo };
}

/** `files` are the entries of the deleted folder the caller already made for the `f:` ids. */
export function dropFromShelf(db: ZeroFrameDB, ids: string[], files: string[] = []): string {
  const raw = db.getRawDatabase();
  const shelf = buildShelf(db);
  const wanted = new Set(ids);
  const payload: UndoPayload = { favorites: [], added: [], removed: [], files };
  return transaction(raw, () => {
    const dismiss = (m: Moment): void => {
      if (m.dropped) return;
      const id = newId('drop');
      raw
        .prepare('INSERT INTO shelf_dropped (id, clip_id, death, marks_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, m.clip.id, m.death ? 1 : 0, JSON.stringify(m.marks), new Date().toISOString());
      payload.added.push(id);
    };
    for (const id of wanted) {
      const row = id.startsWith('k:') ? favoriteRow(raw, id.slice(2)) : undefined;
      if (!row) continue;
      payload.favorites.push(row);
      raw.prepare('DELETE FROM favorites WHERE id = ?').run(row.id!);
    }
    for (const m of shelf.moments.values()) {
      const wasListed = m.keptBy.length === 0 && wanted.has(m.id);
      // The moment inside a dropped clip must not come back as "new".
      const lostLast = m.keptBy.length > 0 && m.keptBy.every((f) => wanted.has(`k:${f}`));
      if (wasListed || lostLast) dismiss(m);
    }
    if (payload.favorites.length + payload.added.length + files.length === 0) throw gone();
    return saveUndo(raw, payload);
  });
}

/** Puts a drop or an unkeep back exactly as it was. `restoreFile` brings back an entry of the deleted folder. */
export async function undoOnShelf(db: ZeroFrameDB, token: string, restoreFile: (id: string) => Promise<void>): Promise<void> {
  const raw = db.getRawDatabase();
  const read = (): UndoPayload | null => {
    const row = raw.prepare('SELECT payload_json FROM shelf_undo WHERE id = ?').get(token) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as UndoPayload) : null;
  };
  const first = read();
  if (!first) throw new ShelfError(404, 'gone', 'This can no longer be undone.');
  for (const file of [...first.files]) {
    await restoreFile(file);
    // One that came back is not asked for again when a later one fails.
    first.files = first.files.filter((f) => f !== file);
    raw.prepare('UPDATE shelf_undo SET payload_json = ? WHERE id = ?').run(JSON.stringify(first), token);
  }
  transaction(raw, () => {
    const payload = read();
    if (!payload) return; // a second click was faster
    const hasClip = (id: unknown): boolean => Boolean(raw.prepare('SELECT 1 FROM clips WHERE id = ?').get(String(id)));
    if (payload.favorites.some((f) => !hasClip(f.clip_id))) {
      throw new ShelfError(409, 'recording_gone', 'The recording of this clip was deleted. Bring the match back first.');
    }
    for (const id of payload.added) raw.prepare('DELETE FROM shelf_dropped WHERE id = ?').run(id);
    for (const row of payload.removed) if (hasClip(row.clip_id)) insertRow(raw, 'shelf_dropped', row);
    for (const row of payload.favorites) {
      const again = raw
        .prepare('SELECT * FROM favorites WHERE clip_id = ? AND target_type = ? AND start_ms IS ? AND end_ms IS ?')
        .get(row.clip_id!, row.target_type!, row.start_ms!, row.end_ms!) as Row | undefined;
      // Kept once more since: only a new note or tags are worth more than the old ones.
      if (again && !again.note && !again.tags_json) raw.prepare('DELETE FROM favorites WHERE id = ?').run(again.id!);
      insertRow(raw, 'favorites', row);
    }
    raw.prepare('DELETE FROM shelf_undo WHERE id = ?').run(token);
  });
}

/** "Triple kill on Ilios as Ana". Found moments have no name of their own until they are kept, so they are left out. */
export function autonameShelf(db: ZeroFrameDB, ids: string[]): ShelfClip[] {
  const clips = buildShelf(db).clips.filter((c) => c.state === 'kept');
  const wanted = new Set(ids);
  const taken = new Set(clips.filter((c) => !wanted.has(c.id) && c.name).map((c) => c.name!.toLowerCase()));
  const chosen = clips.filter((c) => wanted.has(c.id)).sort((a, b) => (a.playedAt < b.playedAt ? -1 : a.playedAt > b.playedAt ? 1 : 0) || a.startSec - b.startSec);
  for (const c of chosen) {
    const base = `${c.autoLabel}${c.mapName ? ` on ${c.mapName}` : ''}${c.hero ? ` as ${c.hero}` : ''}`.slice(0, 110);
    let name = base;
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${base} (${n})`;
    taken.add(name.toLowerCase());
    if (c.kind === 'file') db.updateClip(c.clipId, { title: name });
    else writeFields(db.getRawDatabase(), c.id.slice(2), { name }, c.autoLabel);
  }
  return pick(db, chosen.map((c) => c.id));
}
