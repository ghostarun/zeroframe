import { randomUUID } from 'node:crypto';
import type { ZeroFrameDB } from '../db.js';
import { ensureLabSchema } from './labDb.js';

export const HEATMAP_GRID = 16;

export interface MapZone {
  label: string;
  /** Normalized top-left + size, all in [0..1] */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MapLayout {
  game: string;
  map_name: string;
  zones: MapZone[];
}

/** Compact zone spec: [label, x, y, w, h] */
type ZoneSpec = [string, number, number, number, number];

function layout(game: string, mapName: string, specs: ZoneSpec[]): MapLayout {
  return { game, map_name: mapName, zones: specs.map(([label, x, y, w, h]) => ({ label, x, y, w, h })) };
}

export const MAP_ZONE_CATALOG: MapLayout[] = [
  // ---- Valorant ----
  layout('valorant', 'Ascent', [
    ['A Site', 0.1, 0.08, 0.26, 0.26], ['A Main', 0.08, 0.36, 0.2, 0.22], ['A Heaven', 0.38, 0.1, 0.16, 0.16],
    ['Mid', 0.38, 0.38, 0.24, 0.26], ['B Main', 0.7, 0.55, 0.2, 0.2], ['B Site', 0.68, 0.78, 0.24, 0.18],
    ['Market', 0.5, 0.68, 0.16, 0.14], ['Attacker Spawn', 0.38, 0.86, 0.24, 0.12], ['Defender Spawn', 0.38, 0.02, 0.24, 0.08],
  ]),
  layout('valorant', 'Bind', [
    ['A Site', 0.1, 0.1, 0.24, 0.24], ['A Short', 0.3, 0.38, 0.18, 0.18], ['A Lamps', 0.08, 0.4, 0.2, 0.2],
    ['Hookah', 0.4, 0.3, 0.2, 0.2], ['B Long', 0.78, 0.4, 0.18, 0.28], ['B Site', 0.66, 0.1, 0.26, 0.24],
    ['Showers', 0.6, 0.38, 0.16, 0.2], ['Attacker Spawn', 0.38, 0.86, 0.24, 0.12], ['Defender Spawn', 0.38, 0.02, 0.24, 0.08],
  ]),
  layout('valorant', 'Haven', [
    ['A Site', 0.08, 0.1, 0.22, 0.22], ['A Long', 0.06, 0.4, 0.2, 0.3], ['Garage', 0.62, 0.38, 0.14, 0.2],
    ['C Site', 0.7, 0.1, 0.22, 0.22], ['C Long', 0.74, 0.4, 0.2, 0.3], ['B Site', 0.38, 0.1, 0.24, 0.24],
    ['Mid', 0.4, 0.4, 0.2, 0.24], ['Attacker Spawn', 0.38, 0.86, 0.24, 0.12],
  ]),
  layout('valorant', 'Split', [
    ['A Site', 0.1, 0.1, 0.24, 0.24], ['A Ramps', 0.08, 0.4, 0.2, 0.2], ['A Main', 0.12, 0.62, 0.18, 0.2],
    ['Mid', 0.4, 0.36, 0.2, 0.3], ['Vents', 0.44, 0.22, 0.12, 0.12], ['B Site', 0.66, 0.1, 0.26, 0.24],
    ['B Main', 0.72, 0.62, 0.18, 0.2], ['Attacker Spawn', 0.38, 0.86, 0.24, 0.12],
  ]),
  layout('valorant', 'Lotus', [
    ['A Site', 0.06, 0.12, 0.22, 0.24], ['A Main', 0.08, 0.42, 0.2, 0.2], ['B Site', 0.38, 0.1, 0.24, 0.24],
    ['B Main', 0.4, 0.42, 0.2, 0.2], ['C Site', 0.72, 0.12, 0.22, 0.24], ['C Main', 0.74, 0.42, 0.2, 0.2],
    ['Rotating Doors', 0.4, 0.66, 0.2, 0.12], ['Attacker Spawn', 0.38, 0.86, 0.24, 0.12],
  ]),
  layout('valorant', 'Sunset', [
    ['A Site', 0.08, 0.1, 0.24, 0.24], ['A Main', 0.08, 0.4, 0.2, 0.22], ['Mid', 0.38, 0.38, 0.24, 0.26],
    ['Market', 0.4, 0.66, 0.2, 0.14], ['B Site', 0.68, 0.1, 0.24, 0.24], ['B Main', 0.72, 0.4, 0.2, 0.22],
    ['Attacker Spawn', 0.38, 0.86, 0.24, 0.12],
  ]),
  // ---- Overwatch 2 ----
  layout('overwatch2', "King's Row", [
    ['First Point', 0.06, 0.4, 0.2, 0.2], ['Street', 0.28, 0.38, 0.2, 0.24], ['Second Point Plaza', 0.52, 0.3, 0.22, 0.26],
    ['Payload Tunnel', 0.5, 0.6, 0.22, 0.14], ['Final Stretch', 0.76, 0.4, 0.2, 0.2], ['Attacker Spawn', 0.02, 0.8, 0.2, 0.16],
  ]),
  layout('overwatch2', 'Rialto', [
    ['Attacker Start', 0.04, 0.4, 0.16, 0.2], ['Canal Bridge', 0.24, 0.38, 0.2, 0.24], ['Plaza', 0.46, 0.3, 0.2, 0.3],
    ['Tunnel', 0.5, 0.64, 0.2, 0.14], ['Final Stretch', 0.72, 0.4, 0.22, 0.24],
  ]),
  layout('overwatch2', 'Watchpoint: Gibraltar', [
    ['Attacker Spawn', 0.04, 0.4, 0.16, 0.2], ['Launch Pad', 0.24, 0.3, 0.2, 0.3], ['Rocket Bay', 0.48, 0.36, 0.2, 0.26],
    ['Cliffside', 0.7, 0.2, 0.22, 0.22], ['Final Stretch', 0.72, 0.5, 0.22, 0.24],
  ]),
  layout('overwatch2', 'Lijiang Tower', [
    ['Night Market', 0.06, 0.1, 0.38, 0.34], ['Garden', 0.56, 0.1, 0.38, 0.34], ['Control Center', 0.06, 0.56, 0.38, 0.34],
    ['Courtyard Mid', 0.4, 0.4, 0.2, 0.2],
  ]),
  layout('overwatch2', 'Ilios', [
    ['Well', 0.06, 0.1, 0.38, 0.34], ['Ruins', 0.56, 0.1, 0.38, 0.34], ['Lighthouse', 0.06, 0.56, 0.38, 0.34],
    ['Center Bridge', 0.4, 0.4, 0.2, 0.2],
  ]),
  // ---- THE FINALS ----
  layout('the_finals', 'Seoul', [
    ['Cashout Plaza', 0.38, 0.38, 0.24, 0.24], ['North Tower', 0.1, 0.06, 0.3, 0.26], ['South Tower', 0.6, 0.7, 0.3, 0.24],
    ['West Street', 0.04, 0.4, 0.28, 0.2], ['East Mall', 0.7, 0.2, 0.24, 0.3],
  ]),
  layout('the_finals', 'Monaco', [
    ['Harbor', 0.06, 0.64, 0.34, 0.28], ['Casino Cashout', 0.38, 0.36, 0.24, 0.26], ['Hotel Rooftops', 0.6, 0.06, 0.32, 0.26],
    ['Marina Street', 0.62, 0.5, 0.3, 0.2], ['Old Town', 0.06, 0.1, 0.3, 0.3],
  ]),
  layout('the_finals', 'Skyway Stadium', [
    ['Field Cashout', 0.34, 0.34, 0.32, 0.32], ['North Stands', 0.14, 0.04, 0.72, 0.2], ['South Stands', 0.14, 0.76, 0.72, 0.2],
    ['West Concourse', 0.02, 0.28, 0.26, 0.44], ['East Concourse', 0.72, 0.28, 0.26, 0.44],
  ]),
  layout('the_finals', 'Fortune Stadium', [
    ['Arena Cashout', 0.34, 0.34, 0.32, 0.32], ['VIP Boxes', 0.14, 0.04, 0.72, 0.2], ['Tunnel Level', 0.14, 0.76, 0.72, 0.2],
    ['West Gate', 0.02, 0.28, 0.26, 0.44], ['East Gate', 0.72, 0.28, 0.26, 0.44],
  ]),
  layout('the_finals', 'Kyoto', [
    ['Temple Cashout', 0.38, 0.36, 0.24, 0.26], ['Bamboo Walk', 0.06, 0.1, 0.3, 0.3], ['Rooftop Run', 0.6, 0.06, 0.32, 0.26],
    ['Tea Gardens', 0.06, 0.6, 0.32, 0.3], ['Shrine Steps', 0.62, 0.6, 0.3, 0.3],
  ]),
];

export function normalizeMapKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function getMapLayout(game: string, mapName: string): MapLayout | null {
  const key = normalizeMapKey(mapName);
  return MAP_ZONE_CATALOG.find((l) => l.game === game && normalizeMapKey(l.map_name) === key) ?? null;
}

/** Returns the smallest callout zone containing the point, or null. */
export function zoneAt(layoutOrNull: MapLayout | null, x: number, y: number): string | null {
  if (!layoutOrNull) return null;
  let best: MapZone | null = null;
  for (const z of layoutOrNull.zones) {
    if (x >= z.x && x <= z.x + z.w && y >= z.y && y <= z.y + z.h) {
      if (!best || z.w * z.h < best.w * best.h) best = z;
    }
  }
  return best?.label ?? null;
}

export interface MapPoint {
  id: string;
  clip_id: string | null;
  match_id: string | null;
  game: string;
  map_name: string;
  side: string;
  kind: string;
  x_norm: number;
  y_norm: number;
  timestamp_sec: number;
  zone_label: string | null;
  created_at: string;
}

export interface MapPointInput {
  clip_id?: string | null;
  match_id?: string | null;
  game: string;
  map_name: string;
  side?: string;
  kind?: string;
  x_norm: number;
  y_norm: number;
  timestamp_sec?: number;
  zone_label?: string | null;
}

function clamp01(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

export function addMapPoint(db: ZeroFrameDB, input: MapPointInput): MapPoint {
  const raw = ensureLabSchema(db);
  if (!input.game || !input.map_name) throw new Error('game and map_name are required');
  const x = clamp01(input.x_norm);
  const y = clamp01(input.y_norm);
  const layoutRec = getMapLayout(input.game, input.map_name);
  const zone = input.zone_label || zoneAt(layoutRec, x, y);
  const pt: MapPoint = {
    id: `pt_${randomUUID()}`,
    clip_id: input.clip_id ?? null,
    match_id: input.match_id ?? null,
    game: input.game,
    map_name: layoutRec?.map_name ?? input.map_name,
    side: (input.side ?? 'unknown').toLowerCase(),
    kind: (input.kind ?? 'death').toLowerCase(),
    x_norm: x,
    y_norm: y,
    timestamp_sec: Number.isFinite(Number(input.timestamp_sec)) ? Number(input.timestamp_sec) : 0,
    zone_label: zone ?? null,
    created_at: new Date().toISOString(),
  };
  raw
    .prepare(
      `INSERT INTO lab_map_points (id, clip_id, match_id, game, map_name, side, kind, x_norm, y_norm, timestamp_sec, zone_label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(pt.id, pt.clip_id, pt.match_id, pt.game, pt.map_name, pt.side, pt.kind, pt.x_norm, pt.y_norm, pt.timestamp_sec, pt.zone_label, pt.created_at);
  return pt;
}

export interface MapPointQuery {
  game: string;
  mapName: string;
  side?: string;
  kind?: string;
}

export function listMapPoints(db: ZeroFrameDB, q: MapPointQuery): MapPoint[] {
  const raw = ensureLabSchema(db);
  const where = ['game = ?', 'LOWER(map_name) = LOWER(?)'];
  const params: string[] = [q.game, getMapLayout(q.game, q.mapName)?.map_name ?? q.mapName];
  if (q.side) {
    where.push('side = ?');
    params.push(q.side.toLowerCase());
  }
  if (q.kind) {
    where.push('kind = ?');
    params.push(q.kind.toLowerCase());
  }
  const rows = raw
    .prepare(`SELECT * FROM lab_map_points WHERE ${where.join(' AND ')} ORDER BY created_at ASC LIMIT 5000`)
    .all(...params) as unknown as MapPoint[];
  return rows.map((r) => ({ ...r, x_norm: Number(r.x_norm), y_norm: Number(r.y_norm), timestamp_sec: Number(r.timestamp_sec) }));
}

export interface HeatmapCell {
  col: number;
  row: number;
  count: number;
  density: number;
}

export interface MapHeatmap {
  game: string;
  map_name: string;
  grid: number;
  total: number;
  max_count: number;
  cells: HeatmapCell[];
  zones: Array<{ label: string; count: number; pct: number }>;
  hotspot: { label: string; count: number; pct: number } | null;
  summary: string;
}

export function buildMapHeatmap(db: ZeroFrameDB, q: MapPointQuery): MapHeatmap {
  const points = listMapPoints(db, q);
  const layoutRec = getMapLayout(q.game, q.mapName);
  const mapName = layoutRec?.map_name ?? q.mapName;
  const counts = new Map<number, number>();
  const zoneCounts = new Map<string, number>();
  for (const p of points) {
    const col = Math.min(HEATMAP_GRID - 1, Math.floor(p.x_norm * HEATMAP_GRID));
    const row = Math.min(HEATMAP_GRID - 1, Math.floor(p.y_norm * HEATMAP_GRID));
    const key = row * HEATMAP_GRID + col;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const zone = p.zone_label ?? zoneAt(layoutRec, p.x_norm, p.y_norm);
    if (zone) zoneCounts.set(zone, (zoneCounts.get(zone) ?? 0) + 1);
  }
  let maxCount = 0;
  for (const c of counts.values()) maxCount = Math.max(maxCount, c);
  const cells: HeatmapCell[] = [...counts.entries()]
    .map(([key, count]) => ({
      col: key % HEATMAP_GRID,
      row: Math.floor(key / HEATMAP_GRID),
      count,
      density: maxCount ? count / maxCount : 0,
    }))
    .sort((a, b) => b.count - a.count || a.row - b.row || a.col - b.col);

  const total = points.length;
  const zones = [...zoneCounts.entries()]
    .map(([label, count]) => ({ label, count, pct: total ? Math.round((count / total) * 100) : 0 }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  const hotspot = zones[0] ?? null;
  const kind = (q.kind ?? 'death').toLowerCase();
  const subject = `${mapName}${q.side ? ` ${q.side.toLowerCase()}` : ''} ${kind}s`;
  const summary = hotspot
    ? `${hotspot.pct}% of your ${subject} are in ${hotspot.label}`
    : total
      ? `${total} ${subject} logged — no callout zone hotspot yet`
      : `No ${subject} plotted yet`;
  return { game: q.game, map_name: mapName, grid: HEATMAP_GRID, total, max_count: maxCount, cells, zones, hotspot, summary };
}

// ---- Stratboards ----

export interface StratActor {
  id: string;
  label: string;
  kind?: 'player' | 'ability' | 'enemy' | 'objective';
  x: number;
  y: number;
}

export interface StratArrow {
  from: { x: number; y: number };
  to: { x: number; y: number };
  color?: string;
}

export interface StratFrame {
  t_sec: number;
  phase: string;
  actors: StratActor[];
  arrows: StratArrow[];
}

export interface Stratboard {
  id: string;
  title: string;
  game: string;
  map_name: string;
  frames: StratFrame[];
  updated_at: string;
}

export interface StratboardInput {
  id?: string;
  title: string;
  game: string;
  map_name: string;
  frames: unknown;
}

function sanitizeFrames(frames: unknown): StratFrame[] {
  if (!Array.isArray(frames)) return [];
  return frames.slice(0, 200).map((f, i) => {
    const fr = (f ?? {}) as Record<string, unknown>;
    const actors = Array.isArray(fr.actors) ? fr.actors : [];
    const arrows = Array.isArray(fr.arrows) ? fr.arrows : [];
    return {
      t_sec: Number.isFinite(Number(fr.t_sec)) ? Math.max(0, Number(fr.t_sec)) : i * 2,
      phase: String(fr.phase ?? `Phase ${i + 1}`).slice(0, 60),
      actors: actors.slice(0, 40).map((a, j) => {
        const ac = (a ?? {}) as Record<string, unknown>;
        return {
          id: String(ac.id ?? `actor_${j}`),
          label: String(ac.label ?? ac.id ?? `Actor ${j + 1}`).slice(0, 40),
          kind: (['player', 'ability', 'enemy', 'objective'].includes(String(ac.kind)) ? ac.kind : 'player') as StratActor['kind'],
          x: clamp01(ac.x),
          y: clamp01(ac.y),
        };
      }),
      arrows: arrows.slice(0, 60).map((a) => {
        const ar = (a ?? {}) as { from?: { x?: unknown; y?: unknown }; to?: { x?: unknown; y?: unknown }; color?: unknown };
        return {
          from: { x: clamp01(ar.from?.x), y: clamp01(ar.from?.y) },
          to: { x: clamp01(ar.to?.x), y: clamp01(ar.to?.y) },
          color: typeof ar.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(ar.color) ? ar.color : undefined,
        };
      }),
    };
  }).sort((a, b) => a.t_sec - b.t_sec);
}

function parseStratRow(row: Record<string, unknown>): Stratboard {
  let frames: StratFrame[] = [];
  try {
    frames = JSON.parse(String(row.frames_json ?? '[]')) as StratFrame[];
  } catch {
    frames = [];
  }
  return {
    id: String(row.id),
    title: String(row.title),
    game: String(row.game),
    map_name: String(row.map_name),
    frames,
    updated_at: String(row.updated_at),
  };
}

export function saveStratboard(db: ZeroFrameDB, input: StratboardInput): Stratboard {
  const raw = ensureLabSchema(db);
  if (!input.title || !input.game || !input.map_name) throw new Error('title, game and map_name are required');
  const frames = sanitizeFrames(input.frames);
  const id = input.id ?? `strat_${randomUUID()}`;
  const updatedAt = new Date().toISOString();
  const existing = raw.prepare(`SELECT id FROM lab_stratboards WHERE id = ?`).get(id);
  if (existing) {
    raw
      .prepare(`UPDATE lab_stratboards SET title = ?, game = ?, map_name = ?, frames_json = ?, updated_at = ? WHERE id = ?`)
      .run(input.title, input.game, input.map_name, JSON.stringify(frames), updatedAt, id);
  } else {
    raw
      .prepare(`INSERT INTO lab_stratboards (id, title, game, map_name, frames_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, input.title, input.game, input.map_name, JSON.stringify(frames), updatedAt);
  }
  return { id, title: input.title, game: input.game, map_name: input.map_name, frames, updated_at: updatedAt };
}

export function listStratboards(db: ZeroFrameDB, filter: { game?: string; mapName?: string } = {}): Stratboard[] {
  const raw = ensureLabSchema(db);
  const where: string[] = [];
  const params: string[] = [];
  if (filter.game) {
    where.push('game = ?');
    params.push(filter.game);
  }
  if (filter.mapName) {
    where.push('LOWER(map_name) = LOWER(?)');
    params.push(filter.mapName);
  }
  const rows = raw
    .prepare(`SELECT * FROM lab_stratboards ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC`)
    .all(...params) as Record<string, unknown>[];
  return rows.map(parseStratRow);
}

export interface StratboardSummary {
  id: string;
  title: string;
  frame_count: number;
  duration_sec: number;
  phases: string[];
  actors: Array<{ id: string; label: string; path_length: number; waypoints: number }>;
  playback: Array<{ t_sec: number; phase: string; actor_count: number; arrow_count: number }>;
}

export function buildStratboardSummary(board: Stratboard): StratboardSummary {
  const frames = board.frames;
  const actorMap = new Map<string, { label: string; last?: { x: number; y: number }; length: number; waypoints: number }>();
  for (const f of frames) {
    for (const a of f.actors) {
      const cur = actorMap.get(a.id) ?? { label: a.label, length: 0, waypoints: 0 };
      if (cur.last) cur.length += Math.hypot(a.x - cur.last.x, a.y - cur.last.y);
      cur.last = { x: a.x, y: a.y };
      cur.waypoints += 1;
      actorMap.set(a.id, cur);
    }
  }
  return {
    id: board.id,
    title: board.title,
    frame_count: frames.length,
    duration_sec: frames.length ? frames[frames.length - 1].t_sec - frames[0].t_sec : 0,
    phases: [...new Set(frames.map((f) => f.phase))],
    actors: [...actorMap.entries()].map(([id, a]) => ({
      id,
      label: a.label,
      path_length: Math.round(a.length * 1000) / 1000,
      waypoints: a.waypoints,
    })),
    playback: frames.map((f) => ({ t_sec: f.t_sec, phase: f.phase, actor_count: f.actors.length, arrow_count: f.arrows.length })),
  };
}

/** Linear interpolation of actor positions at time t between surrounding keyframes. */
export function interpolateStratboard(board: Stratboard, tSec: number): StratActor[] {
  const frames = board.frames;
  if (frames.length === 0) return [];
  if (tSec <= frames[0].t_sec) return frames[0].actors;
  const last = frames[frames.length - 1];
  if (tSec >= last.t_sec) return last.actors;
  let i = 0;
  while (i < frames.length - 1 && frames[i + 1].t_sec <= tSec) i++;
  const a = frames[i];
  const b = frames[i + 1];
  const span = b.t_sec - a.t_sec || 1;
  const k = (tSec - a.t_sec) / span;
  return a.actors.map((actor) => {
    const next = b.actors.find((x) => x.id === actor.id);
    if (!next) return actor;
    return { ...actor, x: actor.x + (next.x - actor.x) * k, y: actor.y + (next.y - actor.y) * k };
  });
}
