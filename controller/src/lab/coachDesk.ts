import { randomUUID } from 'node:crypto';
import type { ZeroFrameDB } from '../db.js';
import type { ControllerContext } from '../context.js';
import { ensureLabSchema } from './labDb.js';

export const COACH_TAG_PRESETS = [
  'Bad rotation',
  'First pick lost',
  'Ult combo',
  'Overpeek',
  'Comms miss',
  'Clean clutch',
] as const;

export type CoachAnnotationKind = 'stroke' | 'arrow' | 'circle' | 'box' | 'text';
export const COACH_ANNOTATION_KINDS: readonly CoachAnnotationKind[] = ['stroke', 'arrow', 'circle', 'box', 'text'];

export interface NormPoint {
  x: number;
  y: number;
}

export interface CoachAnnotation {
  id: string;
  clip_id: string;
  match_id: string | null;
  timestamp_sec: number;
  duration_sec: number;
  kind: CoachAnnotationKind;
  color: string;
  label: string;
  /** Normalized [0..1] points: stroke = path, arrow/box = [from,to], circle = [center, edge], text = [anchor] */
  points: NormPoint[];
  created_at: string;
}

export interface CoachAnnotationInput {
  clip_id: string;
  match_id?: string | null;
  timestamp_sec?: number;
  duration_sec?: number;
  kind?: string;
  color?: string;
  label?: string;
  points?: Array<{ x: unknown; y: unknown }>;
}

export interface CoachTag {
  id: string;
  clip_id: string;
  match_id: string | null;
  game: string;
  map_name: string | null;
  hero_or_agent: string | null;
  timestamp_sec: number;
  tag: string;
  note: string;
  created_at: string;
}

export interface CoachTagInput {
  clip_id: string;
  match_id?: string | null;
  game: string;
  map_name?: string | null;
  hero_or_agent?: string | null;
  timestamp_sec?: number;
  tag: string;
  note?: string;
}

export function clamp01(n: unknown): number {
  const v = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function finiteOr(n: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const v = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

const HEX_COLOR = /^#[0-9a-fA-F]{3,8}$/;

function parseAnnotationRow(row: Record<string, unknown>): CoachAnnotation {
  let points: NormPoint[] = [];
  try {
    const payload = JSON.parse(String(row.payload_json ?? '{}')) as { points?: NormPoint[] };
    points = Array.isArray(payload.points) ? payload.points : [];
  } catch {
    points = [];
  }
  return {
    id: String(row.id),
    clip_id: String(row.clip_id),
    match_id: row.match_id == null ? null : String(row.match_id),
    timestamp_sec: Number(row.timestamp_sec),
    duration_sec: Number(row.duration_sec),
    kind: String(row.kind) as CoachAnnotationKind,
    color: String(row.color),
    label: String(row.label ?? ''),
    points,
    created_at: String(row.created_at),
  };
}

export function createCoachAnnotation(db: ZeroFrameDB, input: CoachAnnotationInput): CoachAnnotation {
  const raw = ensureLabSchema(db);
  if (!input.clip_id || typeof input.clip_id !== 'string') throw new Error('clip_id is required');
  const kind = (input.kind ?? 'stroke') as CoachAnnotationKind;
  if (!COACH_ANNOTATION_KINDS.includes(kind)) throw new Error(`Invalid annotation kind: ${String(input.kind)}`);
  const points = (Array.isArray(input.points) ? input.points : []).slice(0, 2000).map((p) => ({
    x: clamp01(p?.x),
    y: clamp01(p?.y),
  }));
  if (points.length === 0) throw new Error('At least one normalized point is required');
  const color = input.color && HEX_COLOR.test(input.color) ? input.color : '#ff4655';
  const id = `ann_${randomUUID()}`;
  const createdAt = new Date().toISOString();
  const timestamp = finiteOr(input.timestamp_sec, 0, 0);
  const duration = finiteOr(input.duration_sec, 4, 0.1, 600);
  const label = String(input.label ?? '').slice(0, 280);
  raw
    .prepare(
      `INSERT INTO lab_coach_annotations (id, clip_id, match_id, timestamp_sec, duration_sec, kind, color, label, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.clip_id, input.match_id ?? null, timestamp, duration, kind, color, label, JSON.stringify({ points }), createdAt);
  return {
    id,
    clip_id: input.clip_id,
    match_id: input.match_id ?? null,
    timestamp_sec: timestamp,
    duration_sec: duration,
    kind,
    color,
    label,
    points,
    created_at: createdAt,
  };
}

export function listCoachAnnotations(db: ZeroFrameDB, clipId: string): CoachAnnotation[] {
  const raw = ensureLabSchema(db);
  const rows = raw
    .prepare(`SELECT * FROM lab_coach_annotations WHERE clip_id = ? ORDER BY timestamp_sec ASC, created_at ASC`)
    .all(clipId) as Record<string, unknown>[];
  return rows.map(parseAnnotationRow);
}

export function deleteCoachAnnotation(db: ZeroFrameDB, id: string): boolean {
  const raw = ensureLabSchema(db);
  const res = raw.prepare(`DELETE FROM lab_coach_annotations WHERE id = ?`).run(id);
  return Number(res.changes) > 0;
}

export function deleteCoachTag(db: ZeroFrameDB, id: string): boolean {
  const raw = ensureLabSchema(db);
  const res = raw.prepare(`DELETE FROM lab_coach_tags WHERE id = ?`).run(id);
  return Number(res.changes) > 0;
}

/** Annotations visible at a playback time (timestamp <= t < timestamp + duration). */
export function annotationsActiveAt(annotations: CoachAnnotation[], tSec: number): CoachAnnotation[] {
  return annotations.filter((a) => tSec >= a.timestamp_sec && tSec < a.timestamp_sec + a.duration_sec);
}

export function createCoachTag(db: ZeroFrameDB, input: CoachTagInput): CoachTag {
  const raw = ensureLabSchema(db);
  if (!input.clip_id) throw new Error('clip_id is required');
  if (!input.game) throw new Error('game is required');
  const tag = String(input.tag ?? '').trim();
  const note = String(input.note ?? '').trim();
  if (!tag && !note) throw new Error('tag is required');
  const id = `tag_${randomUUID()}`;
  const createdAt = new Date().toISOString();
  const rec: CoachTag = {
    id,
    clip_id: input.clip_id,
    match_id: input.match_id ?? null,
    game: input.game,
    map_name: input.map_name ?? null,
    hero_or_agent: input.hero_or_agent ?? null,
    timestamp_sec: finiteOr(input.timestamp_sec, 0, 0),
    tag: tag.slice(0, 80),
    note: note.slice(0, 500),
    created_at: createdAt,
  };
  raw
    .prepare(
      `INSERT INTO lab_coach_tags (id, clip_id, match_id, game, map_name, hero_or_agent, timestamp_sec, tag, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(rec.id, rec.clip_id, rec.match_id, rec.game, rec.map_name, rec.hero_or_agent, rec.timestamp_sec, rec.tag, rec.note, rec.created_at);
  return rec;
}

/** Another reason or another text for a moment. Null: there is no such note. */
export function updateCoachTag(db: ZeroFrameDB, id: string, patch: { tag?: unknown; note?: unknown }): CoachTag | null {
  const raw = ensureLabSchema(db);
  const row = raw.prepare('SELECT * FROM lab_coach_tags WHERE id = ?').get(id) as unknown as CoachTag | undefined;
  if (!row) return null;
  const tag = patch.tag === undefined ? row.tag : String(patch.tag ?? '').trim().slice(0, 80);
  const note = patch.note === undefined ? row.note : String(patch.note ?? '').trim().slice(0, 500);
  if (!tag && !note) throw new Error('tag is required');
  raw.prepare('UPDATE lab_coach_tags SET tag = ?, note = ? WHERE id = ?').run(tag, note, id);
  return { ...row, timestamp_sec: Number(row.timestamp_sec), tag, note };
}

export interface TagQuery {
  /** At most this many, 500 when left out. */
  limit?: number;
  tag?: string;
  game?: string;
  mapName?: string;
  heroOrAgent?: string;
  clipId?: string;
}

/** Cross-VOD tag playlist: every tagged moment matching the filters, newest clips first. */
export function queryTagPlaylist(db: ZeroFrameDB, query: TagQuery = {}): CoachTag[] {
  const raw = ensureLabSchema(db);
  const where: string[] = [];
  const params: string[] = [];
  if (query.tag) {
    where.push('LOWER(tag) = LOWER(?)');
    params.push(query.tag);
  }
  if (query.game) {
    where.push('game = ?');
    params.push(query.game);
  }
  if (query.mapName) {
    where.push('LOWER(map_name) = LOWER(?)');
    params.push(query.mapName);
  }
  if (query.heroOrAgent) {
    where.push('LOWER(hero_or_agent) = LOWER(?)');
    params.push(query.heroOrAgent);
  }
  if (query.clipId) {
    where.push('clip_id = ?');
    params.push(query.clipId);
  }
  const sql = `SELECT * FROM lab_coach_tags ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, timestamp_sec ASC LIMIT ${Math.min(20_000, Math.max(1, Math.floor(query.limit ?? 500)))}`;
  return (raw.prepare(sql).all(...params) as unknown as CoachTag[]).map((r) => ({
    ...r,
    timestamp_sec: Number(r.timestamp_sec),
  }));
}

export function broadcastTelestratorStroke(
  ctx: Pick<ControllerContext, 'sse'>,
  payload: { clip_id: string; room_id?: string | null; kind?: string; color?: string; points: NormPoint[]; timestamp_sec?: number },
): void {
  ctx.sse.broadcast('lab.telestrator.stroke', {
    clip_id: payload.clip_id,
    room_id: payload.room_id ?? null,
    kind: payload.kind ?? 'stroke',
    color: payload.color ?? '#ff4655',
    points: payload.points.map((p) => ({ x: clamp01(p.x), y: clamp01(p.y) })),
    timestamp_sec: payload.timestamp_sec ?? 0,
  });
}
