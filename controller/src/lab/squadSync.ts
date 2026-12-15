import crypto from 'node:crypto';
import type { ZeroFrameDB } from '../db.js';
import { ensureLabSchema } from './labDb.js';

/**
 * Feature #6 — Squad Sync: pure alignment math + auto-director EDL.
 */

// ───────────────────────── FFT (radix-2, in place) ─────────────────────────

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

export interface CrossCorrelationResult {
  /** Positive: sigB is sigA delayed by this many ms (B happens later). */
  delayMs: number;
  lagSamples: number;
  /** Peak-to-mean ratio of the PHAT correlation (higher = more trustworthy). */
  confidence: number;
}

/** GCC-PHAT cross-correlation. Positive delay ⇒ sigB(t) = sigA(t − delay). */
export function estimateCrossCorrelation(
  sigA: Float32Array,
  sigB: Float32Array,
  sampleRate: number,
  maxLagMs = 2000,
): CrossCorrelationResult {
  const n = nextPow2(sigA.length + sigB.length);
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  const br = new Float64Array(n);
  const bi = new Float64Array(n);
  for (let i = 0; i < sigA.length; i++) ar[i] = sigA[i];
  for (let i = 0; i < sigB.length; i++) br[i] = sigB[i];
  fft(ar, ai, false);
  fft(br, bi, false);
  const cr = new Float64Array(n);
  const ci = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    // B · conj(A)
    const xr = br[k] * ar[k] + bi[k] * ai[k];
    const xi = bi[k] * ar[k] - br[k] * ai[k];
    const mag = Math.hypot(xr, xi) || 1;
    cr[k] = xr / (mag + 1e-9);
    ci[k] = xi / (mag + 1e-9);
  }
  fft(cr, ci, true);
  const maxLag = Math.min(Math.floor((maxLagMs / 1000) * sampleRate), Math.floor(n / 2) - 1);
  let best = -Infinity;
  let bestLag = 0;
  let sumAbs = 0;
  let count = 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const v = cr[(lag + n) % n];
    sumAbs += Math.abs(v);
    count++;
    if (v > best) {
      best = v;
      bestLag = lag;
    }
  }
  const mean = count ? sumAbs / count : 1;
  return {
    delayMs: (bestLag / sampleRate) * 1000,
    lagSamples: bestLag,
    confidence: mean > 0 ? best / mean : 0,
  };
}

export function estimateCrossCorrelationDelayMs(
  sigA: Float32Array,
  sigB: Float32Array,
  sampleRate: number,
  maxLagMs = 2000,
): number {
  return estimateCrossCorrelation(sigA, sigB, sampleRate, maxLagMs).delayMs;
}

/**
 * d1 = Δ + L (A's mic heard in B's Discord track), d2 = −Δ + L (B's mic heard in A's Discord track).
 * ⇒ Δ = (d1 − d2)/2, L = (d1 + d2)/2 — Discord network latency cancels out exactly.
 */
export function solveBidirectionalClockOffset(
  d1Ms: number,
  d2Ms: number,
): { clockOffsetMs: number; discordLatencyMs: number } {
  return { clockOffsetMs: (d1Ms - d2Ms) / 2, discordLatencyMs: (d1Ms + d2Ms) / 2 };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export interface DriftFit {
  /** Parts-per-million drift (1 ms/s = 1000 ppm). */
  driftPpm: number;
  interceptMs: number;
  sampleCount: number;
}

/** Theil–Sen (median of pairwise slopes) robust fit of offsetMs over timeSec. */
export function fitLinearClockDriftPpm(
  windows: Array<{ timeSec: number; offsetMs: number }>,
): DriftFit {
  const pts = windows.filter((w) => Number.isFinite(w.timeSec) && Number.isFinite(w.offsetMs));
  if (pts.length < 2) {
    return { driftPpm: 0, interceptMs: pts[0]?.offsetMs ?? 0, sampleCount: pts.length };
  }
  const slopes: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const dt = pts[j].timeSec - pts[i].timeSec;
      if (dt !== 0) slopes.push((pts[j].offsetMs - pts[i].offsetMs) / dt);
    }
  }
  const slopeMsPerSec = median(slopes);
  const interceptMs = median(pts.map((p) => p.offsetMs - slopeMsPerSec * p.timeSec));
  return {
    driftPpm: Number((slopeMsPerSec * 1000).toFixed(3)),
    interceptMs: Number(interceptMs.toFixed(3)),
    sampleCount: pts.length,
  };
}

// ───────────────────────── Auto-director ─────────────────────────

export interface PovMarker {
  timestampSec: number;
  kind: string;
}

export interface SquadPov {
  slot: number; // 1..5
  name: string;
  clockOffsetMs?: number;
  markers: PovMarker[];
}

export interface EdlEntry {
  camera: number;
  name: string;
  startSec: number;
  endSec: number;
  reason: string;
}

const KIND_PRIORITY: Record<string, number> = { kill: 1, multikill: 3, clutch: 3, ace: 4, potg: 2 };

export function buildAutoDirectorEdl(
  povs: SquadPov[],
  opts: { leadSec?: number; holdSec?: number } = {},
): EdlEntry[] {
  const lead = opts.leadSec ?? 2;
  const hold = opts.holdSec ?? 4;
  interface Ev {
    camera: number;
    name: string;
    start: number;
    end: number;
    prio: number;
    reason: string;
  }
  const events: Ev[] = [];
  for (const pov of povs) {
    const cam = Math.min(5, Math.max(1, Math.round(pov.slot)));
    for (const m of pov.markers) {
      const prio = KIND_PRIORITY[m.kind];
      if (!prio) continue;
      const t = m.timestampSec - (pov.clockOffsetMs ?? 0) / 1000;
      events.push({
        camera: cam,
        name: pov.name,
        start: Math.max(0, t - lead),
        end: t + hold,
        prio,
        reason: m.kind,
      });
    }
  }
  events.sort((a, b) => a.start - b.start || b.prio - a.prio || a.camera - b.camera);

  const out: EdlEntry[] = [];
  const push = (e: Ev | null) => {
    if (!e || e.end - e.start <= 1e-6) return;
    const last = out.at(-1);
    if (last && last.camera === e.camera && e.start <= last.endSec + 1e-6) {
      last.endSec = Math.max(last.endSec, Number(e.end.toFixed(3)));
      return;
    }
    out.push({
      camera: e.camera,
      name: e.name,
      startSec: Number(e.start.toFixed(3)),
      endSec: Number(e.end.toFixed(3)),
      reason: e.reason,
    });
  };

  let cur: Ev | null = null;
  for (const ev of events) {
    if (!cur) {
      cur = { ...ev };
    } else if (ev.start >= cur.end) {
      push(cur);
      cur = { ...ev };
    } else if (ev.camera === cur.camera) {
      cur.end = Math.max(cur.end, ev.end);
      if (ev.prio > cur.prio) {
        cur.prio = ev.prio;
        cur.reason = ev.reason;
      }
    } else if (ev.prio > cur.prio) {
      push({ ...cur, end: ev.start });
      cur = { ...ev };
    } else if (ev.end > cur.end) {
      push(cur);
      cur = { ...ev, start: cur.end };
    }
    // else: fully covered by a higher-or-equal priority shot → drop
  }
  push(cur);
  return out;
}

// ───────────────────────── Persistence ─────────────────────────

export interface SquadSyncSessionRow {
  id: string;
  title: string;
  game: string;
  povs: unknown[];
  alignment: Record<string, unknown>;
  director_edl: EdlEntry[];
  created_at: string;
}

function rowToSession(r: Record<string, unknown>): SquadSyncSessionRow {
  return {
    id: String(r.id),
    title: String(r.title),
    game: String(r.game),
    povs: JSON.parse(String(r.povs_json ?? '[]')),
    alignment: JSON.parse(String(r.alignment_json ?? '{}')),
    director_edl: JSON.parse(String(r.director_edl_json ?? '[]')),
    created_at: String(r.created_at),
  };
}

export function createSquadSyncSession(
  db: ZeroFrameDB,
  input: {
    title: string;
    game: string;
    povs?: unknown[];
    alignment?: Record<string, unknown>;
    directorEdl?: EdlEntry[];
  },
): SquadSyncSessionRow {
  const raw = ensureLabSchema(db);
  const id = `sqs_${crypto.randomUUID().slice(0, 12)}`;
  raw
    .prepare(
      `INSERT INTO lab_squad_sync_sessions (id, title, game, povs_json, alignment_json, director_edl_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.title,
      input.game,
      JSON.stringify(input.povs ?? []),
      JSON.stringify(input.alignment ?? {}),
      JSON.stringify(input.directorEdl ?? []),
      new Date().toISOString(),
    );
  return getSquadSyncSession(db, id)!;
}

export function getSquadSyncSession(db: ZeroFrameDB, id: string): SquadSyncSessionRow | null {
  const raw = ensureLabSchema(db);
  const r = raw.prepare('SELECT * FROM lab_squad_sync_sessions WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return r ? rowToSession(r) : null;
}

export function listSquadSyncSessions(db: ZeroFrameDB, limit = 50): SquadSyncSessionRow[] {
  const raw = ensureLabSchema(db);
  return (
    raw
      .prepare('SELECT * FROM lab_squad_sync_sessions ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>
  ).map(rowToSession);
}

export function updateSquadSyncSession(
  db: ZeroFrameDB,
  id: string,
  patch: { povs?: unknown[]; alignment?: Record<string, unknown>; directorEdl?: EdlEntry[] },
): SquadSyncSessionRow | null {
  const raw = ensureLabSchema(db);
  const cur = getSquadSyncSession(db, id);
  if (!cur) return null;
  raw
    .prepare(
      'UPDATE lab_squad_sync_sessions SET povs_json = ?, alignment_json = ?, director_edl_json = ? WHERE id = ?',
    )
    .run(
      JSON.stringify(patch.povs ?? cur.povs),
      JSON.stringify(patch.alignment ?? cur.alignment),
      JSON.stringify(patch.directorEdl ?? cur.director_edl),
      id,
    );
  return getSquadSyncSession(db, id);
}
