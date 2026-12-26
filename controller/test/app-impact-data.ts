// Seeded play for the app impact tests. The noise is set to what real Overwatch logs show: one second to the next is
// alike (0.7), spread of log FPS about 0.2, slower swings over half a minute, and fights that load the game.
import type { AppImpactAppRow, AppImpactInput, AppImpactSample } from '../src/services/appImpactAnalyzer.js';

export function rng(seed: number) {
  let a = seed * 2654435761;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next());
  return { next, gauss };
}
type Rng = ReturnType<typeof rng>;

/** On/off with random lengths, one value per second. */
export function bursts(r: Rng, n: number, onSec: number, offSec: number): number[] {
  const out: number[] = [];
  let on = r.next() < onSec / (onSec + offSec);
  while (out.length < n) {
    const len = Math.max(3, Math.round(-Math.log(1 - r.next()) * (on ? onSec : offSec)));
    for (let i = 0; i < len && out.length < n; i++) out.push(on ? 1 : 0);
    on = !on;
  }
  return out;
}

export interface PlayApp {
  name: string;
  /** Busy 0..1 per second. */
  busy: (r: Rng, seconds: number, fight: number[]) => number[];
  idleCpu?: number;
  busyCpu?: number;
  /** Share of the FPS lost while busy. */
  cost?: number;
}

export const T0 = Date.parse('2026-12-20T18:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

export function input(samples: AppImpactSample[], appRows: AppImpactAppRow[]): AppImpactInput {
  return { game: 'overwatch2', createdAt: iso(T0 + 86_400_000), from: iso(T0 - 86_400_000), to: iso(T0 + 86_400_000), samples, appRows };
}

export function sample(ms: number, fps: number, over: Partial<AppImpactSample> = {}): AppImpactSample {
  return { ms, fps, fg: true, gpuPct: 80, recOn: true, fpsTest: false, menu: false, ...over };
}

/** Matches with a menu between them. */
export function play(seed: number, opts: { matches?: number; matchSec?: number; apps: PlayApp[]; fightCost?: number }) {
  const r = rng(seed);
  const samples: AppImpactSample[] = [];
  const appRows: AppImpactAppRow[] = [];
  const n = opts.matchSec ?? 600;
  let ms = T0;
  for (let m = 0; m < (opts.matches ?? 4); m++) {
    const level = Math.log(180) + r.gauss() * 0.1;
    const fight = bursts(r, n, 20, 35);
    const busy = opts.apps.map((a) => a.busy(r, n, fight));
    let fast = 0;
    let slow = 0;
    let load = 0;
    for (let i = 0; i < n; i++) {
      ms += 1000;
      fast = 0.6 * fast + r.gauss() * 0.1;
      slow = 0.96 * slow + r.gauss() * 0.03;
      load += 0.5 * (fight[i]! - load);
      let y = level + fast + slow + Math.log(1 - (opts.fightCost ?? 0.2) * load);
      opts.apps.forEach((a, k) => (y += Math.log(1 - (a.cost ?? 0) * busy[k]![i]!)));
      const fps = Math.exp(y);
      samples.push(sample(ms, fps, { gpuPct: Math.min(99, 45 + fps / 6 + r.gauss() * 4) }));
      if (i % 5 === 4) {
        const over5 = (xs: number[]) => (xs[i]! + xs[i - 1]! + xs[i - 2]! + xs[i - 3]! + xs[i - 4]!) / 5;
        appRows.push({
          ms: ms + 40,
          sec: 5,
          gameCpuPct: 30 + 9 * over5(fight) + r.gauss() * 2,
          apps: opts.apps.map((a, k) => {
            const idle = a.idleCpu ?? 0.4;
            const cpu = idle + ((a.busyCpu ?? 7) - idle) * over5(busy[k]!) + Math.abs(r.gauss()) * 0.2;
            return { name: a.name, cpuPct: Math.round(cpu * 10) / 10, ramMb: 500 };
          }),
        });
      }
    }
    for (let i = 0; i < 40; i++) samples.push(sample((ms += 1000), 60, { gpuPct: 20, menu: true }));
  }
  return input(samples, appRows);
}

export const randomBusy: PlayApp['busy'] = (r, n) => bursts(r, n, 25, 45);

/**
 * The guided test: who is closed for how long. `cost` is the share of the FPS an open app takes; `drift` is a share lost
 * from start to end.
 */
export function guided(seed: number, phases: Array<{ closed: string[]; sec: number }>, cost: Record<string, number>, opts: { drift?: number; rec?: (i: number) => boolean } = {}) {
  const r = rng(seed);
  const all = ['Discord', 'Spotify', 'T3 Code (Nightly)', 'opera'];
  const samples: AppImpactSample[] = [];
  const appRows: AppImpactAppRow[] = [];
  const total = phases.reduce((t, p) => t + p.sec, 0);
  let ms = T0;
  let i = 0;
  let fast = 0;
  let slow = 0;
  for (const p of phases) {
    // Alt-Tab to close or open an app.
    for (let k = 0; k < 6; k++) samples.push(sample((ms += 1000), 60, { fg: false }));
    for (let s = 0; s < p.sec; s++, i++) {
      ms += 1000;
      fast = 0.5 * fast + r.gauss() * 0.06;
      slow = 0.95 * slow + r.gauss() * 0.008;
      let y = Math.log(240) + fast + slow + Math.log(1 - (opts.drift ?? 0) * (i / total));
      for (const a of all) if (!p.closed.includes(a)) y += Math.log(1 - (cost[a] ?? 0));
      samples.push(sample(ms, Math.exp(y), { recOn: opts.rec?.(i) ?? false }));
      if (s % 5 === 4) {
        appRows.push({
          ms: ms + 40,
          sec: 5,
          gameCpuPct: 30,
          apps: [...all.filter((a) => !p.closed.includes(a)).map((name) => ({ name, cpuPct: 1, ramMb: 400 })), { name: 'obs64', cpuPct: 2, ramMb: 300 }],
        });
      }
    }
  }
  return input(samples, appRows);
}
