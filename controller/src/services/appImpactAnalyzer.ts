// App impact: which background app goes with lower FPS. Pure and deterministic: no I/O, no clock, seeded resampling.
//
// A wrong accusation is worse than none, so every rule below has to agree before an app is named:
// - The unit is a 5 s window (one app row and its FPS seconds), never a second: seconds next to each other are alike.
// - Busy is compared with quiet inside the same match and recording state only.
// - The game's own load is taken out first: a heavy fight is not the app's fault.
// - The effect has to beat the same app timeline moved to other moments of the match ("shift test").
// - rangeFps comes from resampling whole 60 s blocks.
// - Ordinary play gives at most 'likely'. 'measured' needs the guided test, with the app open and closed.

export type AppImpactConfidence = 'measured' | 'likely' | 'unclear' | 'no_effect' | 'not_enough_data';

export interface AppImpactPart {
  seconds: number;
  /** Median. */
  usualFps: number;
  /** 99 % of the seconds are above this. */
  lowFps: number;
}

export interface AppImpactItem {
  app: string;
  label: string;
  confidence: AppImpactConfidence;
  avgCpuPct: number | null;
  maxCpuPct: number | null;
  ramMb: number | null;
  open: AppImpactPart | null;
  closed: AppImpactPart | null;
  busy: AppImpactPart | null;
  quiet: AppImpactPart | null;
  /** Positive = FPS lost. The game's own load is taken out, so it can differ from quiet minus busy. */
  usualFpsLost: number | null;
  lowFpsLost: number | null;
  rangeFps: [number, number] | null;
  sentence: string;
  action: string | null;
}

export interface AppImpactReport {
  schemaVersion: 1;
  createdAt: string;
  game: string;
  from: string;
  to: string;
  gameSeconds: number;
  usualFps: number | null;
  lowFps: number | null;
  items: AppImpactItem[];
  notes: string[];
}

export interface AppTestStep {
  id: string;
  app: string | null;
  kind: 'all_open' | 'app_closed' | 'all_open_again';
  text: string;
  needSeconds: number;
  haveSeconds: number;
  state: 'waiting' | 'measuring' | 'done' | 'wrong_apps';
  hint: string | null;
}

/** One second of the FPS log. */
export interface AppImpactSample {
  ms: number;
  fps: number | null;
  /** The game was in front (null = unknown). */
  fg: boolean | null;
  gpuPct: number | null;
  recOn: boolean | null;
  fpsTest: boolean;
  /** The 60 FPS of a menu or loading screen. */
  menu: boolean;
}

/** One "apps" row: CPU of every app over the last `sec` seconds. */
export interface AppImpactAppRow {
  ms: number;
  sec: number;
  gameCpuPct: number | null;
  apps: Array<{ name: string; cpuPct: number; ramMb: number | null }>;
}

export interface AppImpactInput {
  game: string;
  createdAt: string;
  from: string;
  to: string;
  samples: AppImpactSample[];
  appRows: AppImpactAppRow[];
}

export const APP_IMPACT_RULES = {
  /** Without play for this long, a new match is assumed. */
  matchGapSec: 60,
  /** Seconds left out before and after the game was not in front, and at the start of a match. */
  beforeUnfocusedSec: 5,
  afterUnfocusedSec: 10,
  minSamplesPerWindow: 3,
  minWindowSec: 2,
  maxWindowSec: 12,
  minMatchWindows: 24,
  /** Busy minus quiet, in percent of the whole processor. Less is no contrast. */
  minCpuContrastPct: 1,
  minBusyWindowsPerMatch: 6,
  minBusySec: 60,
  minQuietSec: 60,
  minTotalSec: 300,
  /** Separate busy moments: one long one could just be a heavy part of the map. */
  minBusyEpisodes: 5,
  blockWindows: 12,
  bootstraps: 400,
  shifts: 300,
  /** Effect divided by its spread over moved timelines. High, because up to 25 apps are looked at. */
  minShiftScore: 3.5,
  minLostPct: 4,
  /** An app is cleared when even the top of its range is below this. */
  noEffectPct: 5,
  /** Share of the raw effect that must be left once the game's own load is taken out. */
  minLeftAfterLoad: 0.7,
  maxLoadCorrelation: 0.5,
  /** An app does not make the game work more. One that is busy whenever the game is goes with the fights. */
  maxLoadScore: 2,
  minLoadCoverage: 0.8,
  togetherCorrelation: 0.3,
  inseparableCorrelation: 0.8,
  minLeftBesideOther: 0.6,
  minScoreBesideOther: 2.5,
  maxItems: 25,
  /** The 1 % low of fewer seconds is just the single slowest one. */
  minLowSec: 100,
  testSettleSec: 10,
  /** 120 s per step, less the first 10 s after the change is seen and the rows cut off at its edges. */
  testNeedSec: 95,
  testBlockWindows: 3,
  testMinLostPct: 3,
  /** Stricter than the 95 % range, because several apps are judged against the same two open parts. */
  testClearFactor: 1.5,
  /** Play after the test must not count as its last step. */
  testMaxWindows: 36,
} as const;
const R = APP_IMPACT_RULES;

// ── App names ───────────────────────────────────────────────────────────────────
/** These are in every app row while they run, so a missing one was closed. Only they can be tested. */
/** Outplayed runs inside Overwolf. */
export const TESTABLE_APPS = ['Discord', 'Spotify', 'T3 Code', 'opera', 'Medal', 'Overwolf'] as const;
export const USUAL_TEST_APPS = TESTABLE_APPS.slice(0, 4);

/** Same app, whatever its exact program name: "T3 Code (Nightly)" is T3 Code. */
export function appKey(name: string): string {
  const n = name.trim().toLowerCase().replace(/\.exe$/, '');
  return n.startsWith('t3 code') ? 't3 code' : n;
}

const TESTABLE_BY_KEY = new Map<string, string>(TESTABLE_APPS.map((a) => [appKey(a), a]));

/** The name a testable app has in the results, or null when it cannot be tested. */
export function testableApp(name: string): string | null {
  return TESTABLE_BY_KEY.get(appKey(name)) ?? null;
}

/** Names a player knows, by program name. Everything else keeps its own name. */
const LABELS: Record<string, string> = {
  opera: 'Opera',
  't3 code': 'T3 Code',
  overwolf: 'Outplayed',
  obs64: 'OBS',
  steam: 'Steam',
  steamwebhelper: 'Steam',
  chrome: 'Chrome',
  msedge: 'Edge',
  msedgewebview2: 'Edge WebView',
  firefox: 'Firefox',
  steelseriessonar: 'SteelSeries Sonar',
  rtss: 'RivaTuner (FPS display)',
  msiafterburner: 'MSI Afterburner',
  zeroframe: 'ZeroFrame',
  zeroframedesktop: 'ZeroFrame',
  msmpeng: 'Windows Defender (virus scan)',
  dwm: 'Windows desktop display',
  audiodg: 'Windows sound',
  svchost: 'Windows services',
  explorer: 'Windows Explorer',
  vmmem: 'Linux on Windows (WSL)',
  vmmemwsl: 'Linux on Windows (WSL)',
};
export const appLabel = (name: string): string => LABELS[appKey(name)] ?? name;

/** Parts of Windows. The player is never told to close one. */
const WINDOWS_PARTS = new Set(
  (
    'system,registry,memory compression,secure system,smss,csrss,wininit,winlogon,services,lsass,lsaiso,svchost,explorer,dwm,audiodg,' +
    'fontdrvhost,wudfhost,sihost,taskhostw,ctfmon,conhost,dllhost,rundll32,runtimebroker,applicationframehost,shellexperiencehost,' +
    'startmenuexperiencehost,searchhost,searchindexer,textinputhost,backgroundtaskhost,systemsettings,smartscreen,spoolsv,wmiprvse,' +
    'msmpeng,mpdefendercoreservice,nissrv,securityhealthservice,tiworker,trustedinstaller,mousocoreworker,compattelrunner,' +
    'vmmem,vmmemwsl,vmcompute,vmwp,wslservice,msedgewebview2'
  ).split(','),
);
/** Without ZeroFrame nothing is measured. */
const canClose = (name: string): boolean => !WINDOWS_PARTS.has(appKey(name)) && appLabel(name) !== 'ZeroFrame';

// ── Helpers ─────────────────────────────────────────────────────────────────────
const r1 = (n: number): number => Math.round(n * 10) / 10;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const mean = (xs: ArrayLike<number>): number => {
  let t = 0;
  for (let i = 0; i < xs.length; i++) t += xs[i]!;
  return xs.length ? t / xs.length : 0;
};
const quantile = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))]!;
};
const dot = (a: Float64Array, b: Float64Array): number => {
  let t = 0;
  for (let i = 0; i < a.length; i++) t += a[i]! * b[i]!;
  return t;
};
const correlation = (a: Float64Array, b: Float64Array): number => {
  const d = Math.sqrt(dot(a, a) * dot(b, b));
  return d > 0 ? dot(a, b) / d : 0;
};
const list = (names: string[]): string =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

function part(fps: number[]): AppImpactPart | null {
  if (!fps.length) return null;
  return { seconds: fps.length, usualFps: r1(quantile(fps, 0.5)), lowFps: r1(quantile(fps, 0.01)) };
}

function lowLost(without: AppImpactPart | null, withApp: AppImpactPart | null): number | null {
  if (!without || !withApp || Math.min(without.seconds, withApp.seconds) < R.minLowSec) return null;
  return r1(without.lowFps - withApp.lowFps);
}

/** Small seeded generator (mulberry32), so the same log always gives the same report. */
function seeded(text: string): () => number {
  let a = 2166136261;
  for (let i = 0; i < text.length; i++) a = Math.imul(a ^ text.charCodeAt(i), 16777619);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 95 % factor of Student's t: few blocks need a wider range. */
const tFactor = (df: number): number => 1.96 + 2.4 / Math.max(1, df) + 3 / Math.max(1, df) ** 2;

/** Solves a small symmetric system; a variable that says nothing new gets 0. */
function solve(a: number[][], y: number[]): number[] {
  const n = y.length;
  const m = a.map((row, i) => [...row, y[i]!]);
  const scale = a.map((row, i) => row[i]!);
  const used: boolean[] = [];
  for (let c = 0; c < n; c++) {
    used[c] = m[c]![c]! > 1e-9 * Math.max(scale[c]!, 1e-12);
    if (!used[c]) continue;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r]![c]! / m[c]![c]!;
      for (let k = c; k <= n; k++) m[r]![k]! -= f * m[c]![k]!;
    }
  }
  return y.map((_, i) => (used[i] ? m[i]![n]! / m[i]![i]! : 0));
}

/** Least squares of y on the columns. */
function fit(columns: Float64Array[], y: Float64Array): number[] {
  return solve(
    columns.map((a) => columns.map((b) => dot(a, b))),
    columns.map((a) => dot(a, y)),
  );
}

// ── 5 s windows ─────────────────────────────────────────────────────────────────
interface Window {
  ms: number;
  startMs: number;
  match: number;
  mode: string;
  fps: number[];
  /** Mean of log FPS, so that an effect is a share and not a number that depends on the map. */
  y: number;
  gpu: number | null;
  gameCpu: number | null;
  cpu: Map<string, number>;
}

/** Recording, not recording and the FPS test are never mixed in one comparison. */
const modeOf = (s: AppImpactSample): string => (s.fpsTest ? 'test' : s.recOn === null ? 'unknown' : s.recOn ? 'rec' : 'no_rec');

/** Seconds of real play, each with the number of its match. */
function playSeconds(samples: AppImpactSample[]): Array<AppImpactSample & { fps: number; match: number }> {
  const sorted = samples.filter((s) => isNum(s.ms)).sort((a, b) => a.ms - b.ms);
  const away = sorted.filter((s) => s.fg === false).map((s) => s.ms);
  const out: Array<AppImpactSample & { fps: number; match: number }> = [];
  let match = 0;
  let matchStart = -Infinity;
  let last: AppImpactSample | null = null;
  let menuSince = false;
  let a = 0; // first moment away that can still matter
  for (const s of sorted) {
    if (s.menu) menuSince = true;
    if (s.menu || s.fg === false || !isNum(s.fps) || s.fps < 1) continue;
    while (a < away.length && away[a]! < s.ms - R.afterUnfocusedSec * 1000) a++;
    if (a < away.length && away[a]! <= s.ms + R.beforeUnfocusedSec * 1000) continue;
    if (!last || menuSince || s.ms - last.ms > R.matchGapSec * 1000 || modeOf(s) !== modeOf(last)) {
      match += 1;
      matchStart = s.ms;
    }
    last = s;
    menuSince = false;
    if (s.ms - matchStart < R.afterUnfocusedSec * 1000) continue; // loading in
    out.push({ ...s, fps: s.fps, match });
  }
  return out;
}

function buildWindows(play: ReturnType<typeof playSeconds>, appRows: AppImpactAppRow[]): Window[] {
  const out: Window[] = [];
  let from = 0;
  for (const row of [...appRows].sort((a, b) => a.ms - b.ms)) {
    if (!row.apps.length || row.sec < R.minWindowSec || row.sec > R.maxWindowSec) continue;
    const startMs = row.ms - row.sec * 1000;
    while (from < play.length && play[from]!.ms <= startMs) from++;
    const seconds: typeof play = [];
    for (let i = from; i < play.length && play[i]!.ms <= row.ms; i++) seconds.push(play[i]!);
    if (seconds.length < R.minSamplesPerWindow || seconds[0]!.match !== seconds.at(-1)!.match) continue;
    const cpu = new Map<string, number>();
    for (const a of row.apps) cpu.set(appKey(a.name), (cpu.get(appKey(a.name)) ?? 0) + a.cpuPct);
    const gpu = seconds.map((s) => s.gpuPct).filter(isNum);
    out.push({
      ms: row.ms,
      startMs,
      match: seconds[0]!.match,
      mode: modeOf(seconds[0]!),
      fps: seconds.map((s) => s.fps),
      y: mean(seconds.map((s) => Math.log(s.fps))),
      gpu: gpu.length ? mean(gpu) : null,
      gameCpu: row.gameCpuPct,
      cpu,
    });
  }
  // A frozen second must not decide a whole match.
  for (const m of matchesOf(out)) {
    const mid = quantile(m.map((w) => w.y), 0.5);
    for (const w of m) w.y = Math.min(mid + 0.7, Math.max(mid - 0.7, w.y));
  }
  return out;
}

function matchesOf(windows: Window[]): Window[][] {
  const out: Window[][] = [];
  for (const w of windows) {
    if (out.at(-1)?.[0]!.match === w.match) out.at(-1)!.push(w);
    else out.push([w]);
  }
  return out;
}

// ── Ordinary play ───────────────────────────────────────────────────────────────
/** 0 = as quiet as it gets in this match, 1 = busy; null without enough of both. */
function busyLevel(match: Window[], key: string): Float64Array | null {
  const cpu = match.map((w) => w.cpu.get(key) ?? 0);
  const low = quantile(cpu, 0.2);
  const contrast = quantile(cpu, 0.95) - low;
  if (contrast < R.minCpuContrastPct) return null;
  const level = Float64Array.from(cpu, (c) => Math.min(1, Math.max(0, (c - low) / contrast)));
  const enough = level.filter(isBusy).length >= R.minBusyWindowsPerMatch && level.filter(isQuiet).length >= R.minBusyWindowsPerMatch;
  return enough ? level : null;
}
const isBusy = (v: number): boolean => v >= 0.6;
const isQuiet = (v: number): boolean => v <= 0.25;

/** All matches in one column, each match less its own mean: only differences inside a match are left. */
function column(perMatch: ArrayLike<number | null>[]): Float64Array {
  const values = new Float64Array(perMatch.reduce((n, m) => n + m.length, 0));
  let at = 0;
  for (const m of perMatch) {
    const mid = mean(Array.from(m).filter(isNum));
    for (let i = 0; i < m.length; i++) values[at++] = m[i] === null ? 0 : (m[i] as number) - mid;
  }
  return values;
}

/** Spread of the first coefficient when whole 60 s blocks are drawn again and again. */
function blockSpread(columns: Float64Array[], y: Float64Array, lengths: number[], random: () => number): { se: number; blocks: number } {
  const all = [...columns, y];
  const k = columns.length;
  const blocks: number[][] = [];
  let at = 0;
  for (const n of lengths) {
    const count = Math.max(1, Math.floor(n / R.blockWindows));
    for (let b = 0; b < count; b++) {
      const from = at + Math.floor((b * n) / count);
      const to = at + Math.floor(((b + 1) * n) / count);
      const products: number[] = [];
      for (let i = 0; i < k; i++) {
        for (let j = 0; j <= k; j++) {
          let t = 0;
          for (let w = from; w < to; w++) t += all[i]![w]! * all[j]![w]!;
          products.push(t);
        }
      }
      blocks.push(products);
    }
    at += n;
  }
  const betas: number[] = [];
  for (let d = 0; d < R.bootstraps; d++) {
    const sum = new Array<number>(k * (k + 1)).fill(0);
    for (let b = 0; b < blocks.length; b++) {
      const drawn = blocks[Math.floor(random() * blocks.length)]!;
      for (let i = 0; i < sum.length; i++) sum[i]! += drawn[i]!;
    }
    const rows = columns.map((_, i) => sum.slice(i * (k + 1), i * (k + 1) + k));
    betas.push(solve(rows, columns.map((_, i) => sum[i * (k + 1) + k]!))[0]!);
  }
  const mid = mean(betas);
  const variance = betas.reduce((t, b) => t + (b - mid) ** 2, 0) / (betas.length - 1);
  return { se: Math.sqrt((variance * blocks.length) / Math.max(1, blocks.length - 1)), blocks: blocks.length };
}

/**
 * The spread the effect would have if the app had been busy at other moments: its timeline is moved by a random time
 * inside every match. Keeps the rhythm of the app and of the FPS, whatever that is.
 */
function shiftSpread(level: Float64Array, loads: Float64Array[], rest: Float64Array, lengths: number[], random: () => number): number {
  const moved = new Float64Array(level.length);
  const effects: number[] = [];
  for (let d = 0; d < R.shifts; d++) {
    let at = 0;
    for (const n of lengths) {
      const by = 6 + Math.floor(random() * (n - 11));
      for (let i = 0; i < n; i++) moved[at + ((i + by) % n)] = level[at + i]!;
      at += n;
    }
    const gamma = loads.length ? fit(loads, moved) : [];
    const own = dot(moved, moved) - loads.reduce((t, z, i) => t + gamma[i]! * dot(z, moved), 0);
    effects.push(own > 1e-9 ? dot(moved, rest) / own : 0);
  }
  return Math.sqrt(mean(effects.map((e) => e * e)));
}

interface Effect {
  key: string;
  matches: Window[][];
  levels: Float64Array[];
  lostPct: number;
  range: [number, number];
  /** Effect in units of its spread over moved timelines. */
  score: number;
  rawLostPct: number;
  rawSpread: number;
  loadCorrelation: number;
  /** The same for the game's CPU: above 0 the app is busy when the game is. */
  loadScore: number;
  hasLoad: boolean;
  steady: boolean;
  episodes: number;
  /** Apps busy at the same moments that keep this one from being named. */
  mixedWith: string[];
}

function episodesOf(levels: Float64Array[]): number {
  let n = 0;
  for (const level of levels) {
    let busy = false;
    for (const v of level) {
      if (!busy && isBusy(v)) {
        busy = true;
        n += 1;
      } else if (isQuiet(v)) busy = false;
    }
  }
  return n;
}

function measureApp(key: string, all: Window[][], keys: string[], levelOf: (m: Window[], key: string) => Float64Array | null): Effect | null {
  const matches = all.filter((m) => levelOf(m, key) !== null);
  if (!matches.length) return null;
  const levels = matches.map((m) => levelOf(m, key)!);
  const lengths = matches.map((m) => m.length);
  const flat = levels.flatMap((l) => Array.from(l));
  const secondsWhere = (pred: (v: number) => boolean) =>
    matches.flat().reduce((t, w, i) => t + (pred(flat[i]!) ? w.fps.length : 0), 0);
  if (secondsWhere(() => true) < R.minTotalSec || secondsWhere(isBusy) < R.minBusySec || secondsWhere(isQuiet) < R.minQuietSec) return null;

  const random = seeded(`${key}|${flat.length}`);
  const level = column(levels);
  const y = column(matches.map((m) => m.map((w) => w.y)));
  const gameCpu = column(matches.map((m) => m.map((w) => w.gameCpu)));
  const gpu = column(matches.map((m) => m.map((w) => w.gpu)));
  // More load with fewer FPS is a heavier scene, and that part is not the app's. More load with more FPS is only the
  // result of the FPS, and taking it out would hide a real loss.
  const loads = [gameCpu, gpu].filter((z) => dot(z, z) > 1e-6 && dot(z, y) < 0);

  const columns = [level, ...loads];
  const beta = fit(columns, y);
  const rest = y.map((v, i) => v - columns.reduce((t, c, k) => t + beta[k]! * c[i]!, 0));
  const { se, blocks } = blockSpread(columns, y, lengths, random);
  const spread = shiftSpread(level, loads, rest, lengths, random);
  const rawBeta = fit([level], y)[0]!;
  const rawRest = y.map((v, i) => v - rawBeta * level[i]!);

  const loadSpread = shiftSpread(level, [], gameCpu, lengths, random);

  // From the usual quiet moment to the usual busy one.
  const step = mean(flat.filter(isBusy)) - mean(flat.filter(isQuiet));
  const lost = (b: number): number => (1 - Math.exp(b * step)) * 100;
  const wide = tFactor(blocks - 1) * Math.max(se, spread);

  // Both halves of the time have to agree.
  const half = Math.floor(y.length / 2);
  const halves = [columns.map((c) => c.subarray(0, half)), columns.map((c) => c.subarray(half))];
  const steady = halves.every((h, i) => fit(h, i ? y.subarray(half) : y.subarray(0, half))[0]! < beta[0]! * 0.25);

  const mixedWith: string[] = [];
  for (const other of keys) {
    if (other === key) continue;
    const o = column(matches.map((m) => levelOf(m, other) ?? new Float64Array(m.length)));
    const c = correlation(level, o);
    if (c < R.togetherCorrelation) continue;
    const beside = [level, o, ...loads];
    const left = fit(beside, y)[0]!;
    const besideSe = blockSpread(beside, y, lengths, random).se;
    if (c >= R.inseparableCorrelation || left > beta[0]! * R.minLeftBesideOther || -left < R.minScoreBesideOther * besideSe) mixedWith.push(other);
  }

  return {
    key,
    matches,
    levels,
    lostPct: lost(beta[0]!),
    range: [lost(beta[0]! + wide), lost(beta[0]! - wide)],
    score: spread > 0 ? -beta[0]! / spread : 0,
    rawLostPct: lost(rawBeta),
    rawSpread: shiftSpread(level, [], rawRest, lengths, random) * step * 100,
    loadCorrelation: correlation(level, gameCpu),
    loadScore: loadSpread > 0 ? fit([level], gameCpu)[0]! / loadSpread : 0,
    hasLoad: matches.flat().filter((w) => w.gameCpu !== null).length >= matches.flat().length * R.minLoadCoverage,
    steady,
    episodes: episodesOf(levels),
    mixedWith,
  };
}

interface AppFacts {
  key: string;
  name: string;
  avgCpuPct: number | null;
  maxCpuPct: number | null;
  ramMb: number | null;
}

/** CPU and memory of every app in the rows that count. A closed app has no average; one that is only idle has 0. */
function appFacts(appRows: AppImpactAppRow[], counted: Set<number>): AppFacts[] {
  const found = new Map<string, { name: string; cpu: number[]; ram: number[] }>();
  let rows = 0;
  for (const row of appRows) {
    if (!counted.has(row.ms)) continue;
    rows += 1;
    const seen = new Map<string, { name: string; cpu: number; ram: number | null }>();
    for (const a of row.apps) {
      const s = seen.get(appKey(a.name)) ?? { name: a.name, cpu: 0, ram: null };
      s.cpu += a.cpuPct;
      if (a.ramMb !== null) s.ram = (s.ram ?? 0) + a.ramMb;
      seen.set(appKey(a.name), s);
    }
    for (const [key, s] of seen) {
      const f = found.get(key) ?? { name: s.name, cpu: [], ram: [] };
      f.name = s.name;
      f.cpu.push(s.cpu);
      if (s.ram !== null) f.ram.push(s.ram);
      found.set(key, f);
    }
  }
  return [...found].map(([key, f]) => ({
    key,
    name: f.name,
    avgCpuPct: r1(f.cpu.reduce((a, b) => a + b, 0) / (TESTABLE_BY_KEY.has(key) ? f.cpu.length : rows)),
    maxCpuPct: r1(Math.max(0, ...f.cpu)),
    ramMb: f.ram.length ? Math.round(quantile(f.ram, 0.5)) : null,
  }));
}

/** The same matches with the app open and closed. Shown only; a single switch proves nothing. */
function openAndClosed(key: string, matches: Window[][]): { open: AppImpactPart | null; closed: AppImpactPart | null } {
  const open: number[] = [];
  const closed: number[] = [];
  if (TESTABLE_BY_KEY.has(key)) {
    for (const m of matches) {
      const o = m.filter((w) => w.cpu.has(key)).flatMap((w) => w.fps);
      const c = m.filter((w) => !w.cpu.has(key)).flatMap((w) => w.fps);
      if (o.length < R.minQuietSec || c.length < R.minQuietSec) continue;
      for (const f of o) open.push(f);
      for (const f of c) closed.push(f);
    }
  }
  return { open: part(open), closed: part(closed) };
}

const RANK: Record<AppImpactConfidence, number> = { measured: 0, likely: 1, unclear: 2, no_effect: 3, not_enough_data: 4 };
const sortItems = (items: AppImpactItem[]): AppImpactItem[] =>
  items.sort(
    (a, b) =>
      RANK[a.confidence] - RANK[b.confidence] ||
      (b.usualFpsLost ?? 0) - (a.usualFpsLost ?? 0) ||
      (b.avgCpuPct ?? 0) - (a.avgCpuPct ?? 0) ||
      a.app.localeCompare(b.app),
  );
const span = ([a, b]: [number, number]): string => `${Math.round(a)} to ${Math.round(b)}`;

function head(input: AppImpactInput, play: ReturnType<typeof playSeconds>): Omit<AppImpactReport, 'items' | 'notes'> {
  const all = part(play.map((s) => s.fps));
  return {
    schemaVersion: 1,
    createdAt: input.createdAt,
    game: input.game,
    from: play.length ? new Date(play[0]!.ms).toISOString() : input.from,
    to: play.length ? new Date(play.at(-1)!.ms).toISOString() : input.to,
    gameSeconds: play.length,
    usualFps: all?.usualFps ?? null,
    lowFps: all?.lowFps ?? null,
  };
}

export function analyzeAppImpact(input: AppImpactInput): AppImpactReport {
  const play = playSeconds(input.samples);
  const windows = buildWindows(play, input.appRows);
  const matches = matchesOf(windows).filter((m) => m.length >= R.minMatchWindows);
  const facts = appFacts(input.appRows, new Set(windows.map((w) => w.ms)));

  const cache = new Map<string, Map<Window[], Float64Array | null>>();
  const levelOf = (m: Window[], key: string): Float64Array | null => {
    let perMatch = cache.get(key);
    if (!perMatch) cache.set(key, (perMatch = new Map()));
    let level = perMatch.get(m);
    if (level === undefined) perMatch.set(m, (level = busyLevel(m, key)));
    return level;
  };
  const keys = facts.map((f) => f.key).filter((k) => matches.some((m) => levelOf(m, k) !== null));
  const labels = new Map(facts.map((f) => [f.key, appLabel(testableApp(f.name) ?? f.name)]));

  const byCpu = [...facts].sort((a, b) => (b.avgCpuPct ?? 0) - (a.avgCpuPct ?? 0) || a.key.localeCompare(b.key));
  const shown = byCpu.filter((f) => keys.includes(f.key) || TESTABLE_BY_KEY.has(f.key));
  // No apps at all would read as a log without app numbers.
  const items = (shown.length ? shown : byCpu.slice(0, 3))
    .slice(0, R.maxItems)
    .map((f): AppImpactItem => {
      const e = keys.includes(f.key) ? measureApp(f.key, matches, keys, levelOf) : null;
      return ordinaryItem(f, labels, e, openAndClosed(f.key, matches));
    });

  const notes: string[] = [];
  const covered = windows.reduce((t, w) => t + w.fps.length, 0);
  if (!play.length) notes.push('No play was found in the FPS log for these days.');
  else if (!input.appRows.length) notes.push('The FPS log has no app numbers for these days yet. They are written while you play.');
  else if (covered < play.length * 0.8) {
    notes.push(`App numbers cover ${Math.round(covered / 60)} of ${Math.round(play.length / 60)} minutes of play.`);
  }
  if (new Set(windows.map((w) => w.mode)).size > 1) notes.push('Play with and without recording is compared separately.');
  if (items.some((i) => i.confidence === 'likely')) notes.push('This shows what happened at the same time. Only the test can show what an app costs.');
  return { ...head(input, play), items: sortItems(items), notes };
}

function ordinaryItem(
  f: AppFacts,
  labels: Map<string, string>,
  e: Effect | null,
  switched: { open: AppImpactPart | null; closed: AppImpactPart | null },
): AppImpactItem {
  const label = labels.get(f.key)!;
  const canTest = TESTABLE_BY_KEY.has(f.key);
  const item: AppImpactItem = {
    app: testableApp(f.name) ?? f.name,
    label,
    confidence: 'not_enough_data',
    avgCpuPct: f.avgCpuPct,
    maxCpuPct: f.maxCpuPct,
    ramMb: f.ramMb,
    ...switched,
    busy: null,
    quiet: null,
    usualFpsLost: null,
    lowFpsLost: null,
    rangeFps: null,
    sentence: `Not enough play yet with ${label} both busy and quiet in the same match.`,
    action: canTest ? `Run the test with ${label}.` : null,
  };
  if (!e) return item;

  const seconds = (pred: (v: number) => boolean) => e.matches.flatMap((m, i) => m.flatMap((w, j) => (pred(e.levels[i]![j]!) ? w.fps : [])));
  item.busy = part(seconds(isBusy));
  item.quiet = part(seconds(isQuiet));
  const usual = item.quiet!.usualFps;
  const fps = (pct: number): number => r1((usual * pct) / 100);
  const lower = Math.round(fps(e.lostPct));

  const rawClear = e.rawLostPct >= R.minLostPct && e.rawLostPct >= R.minShiftScore * e.rawSpread;
  const clear = e.score >= R.minShiftScore && e.lostPct >= R.minLostPct && e.range[0] > 0;
  const numbers = (): void => {
    item.usualFpsLost = fps(e.lostPct);
    item.lowFpsLost = lowLost(item.quiet, item.busy);
    item.rangeFps = [fps(e.range[0]), fps(e.range[1])];
  };

  if (clear || rawClear) {
    item.confidence = 'unclear';
    // Which part is whose is not known, so no number is given to this app.
    if (e.mixedWith.length) {
      const others = list(e.mixedWith.map((k) => labels.get(k) ?? k));
      item.sentence = `FPS were lower while ${label} was busy, but ${others} ${e.mixedWith.length > 1 ? 'were' : 'was'} busy at the same moments. This cannot tell which one it was.`;
      return item;
    }
    if (!clear || e.lostPct < e.rawLostPct * R.minLeftAfterLoad || Math.abs(e.loadCorrelation) >= R.maxLoadCorrelation || e.loadScore >= R.maxLoadScore) {
      item.sentence = `FPS were lower while ${label} was busy, but the game itself had more to do then. That does not point to ${label}.`;
      return item;
    }
    if (!e.hasLoad) {
      item.sentence = `FPS were lower while ${label} was busy, but it is not known how much the game itself had to do then.`;
      return item;
    }
    numbers();
    if (!e.steady || e.episodes < R.minBusyEpisodes) {
      item.sentence = `FPS were lower while ${label} was busy, but not often enough to be sure.`;
      return item;
    }
    item.confidence = 'likely';
    item.sentence = `Lower while ${label} was busy: about ${lower} FPS (${span(item.rangeFps!)}).`;
    if (canTest) item.action = `Run the test with ${label} to be sure.`;
    else if (canClose(f.name)) item.action = `Close ${label} before you play and look here again after a few matches.`;
    return item;
  }

  numbers();
  if (e.range[1] < R.noEffectPct) {
    item.confidence = 'no_effect';
    item.sentence = `No clear difference between ${label} busy and quiet.`;
    item.action = null;
  } else {
    item.confidence = 'unclear';
    item.sentence = `Not clear yet for ${label}. The FPS change more from other things in the game.`;
  }
  return item;
}

// ── Guided test ─────────────────────────────────────────────────────────────────
interface TestWindow extends Window {
  closed: string[];
}
interface TestProgress {
  steps: AppTestStep[];
  /** Windows that count, by step id. */
  counted: Map<string, TestWindow[]>;
  hasAppRows: boolean;
  modeChanged: boolean;
}

const secondsOf = (ws: Window[]): number => ws.reduce((t, w) => t + w.fps.length, 0);

/** Finds the steps in the rows alone: which test apps are missing in a row says which step it belongs to. */
function testProgress(input: AppImpactInput, apps: string[]): TestProgress {
  const keys = apps.map(appKey);
  const rows = input.appRows.filter((r) => r.apps.length).sort((a, b) => a.ms - b.ms);
  const windows = new Map(buildWindows(playSeconds(input.samples), rows).map((w) => [w.ms, w]));

  let settled: TestWindow[] = [];
  let lastClosed: string[] = [];
  let changedMs = -Infinity;
  let previous: AppImpactAppRow | null = null;
  for (const row of rows) {
    const open = new Set(row.apps.map((a) => appKey(a.name)));
    const closed = keys.filter((k) => !open.has(k));
    if (!previous || closed.join() !== lastClosed.join() || row.ms - previous.ms > 15_000) changedMs = row.ms;
    previous = row;
    lastClosed = closed;
    const w = windows.get(row.ms);
    if (w && w.startMs >= changedMs + R.testSettleSec * 1000) settled.push({ ...w, closed });
  }

  // Recording costs FPS too, so only the state used most counts.
  const byMode = new Map<string, number>();
  for (const w of settled) byMode.set(w.mode, (byMode.get(w.mode) ?? 0) + w.fps.length);
  const mode = [...byMode].sort((a, b) => b[1] - a[1])[0]?.[0];
  settled = settled.filter((w) => w.mode === mode);

  const need = R.testNeedSec;
  const counted = new Map<string, TestWindow[]>();
  const stepId = (key: string) => `closed:${key}`;
  for (const k of keys) counted.set(stepId(k), settled.filter((w) => w.closed.length === 1 && w.closed[0] === k).slice(0, R.testMaxWindows));
  const allAppsDone = keys.every((k) => secondsOf(counted.get(stepId(k))!) >= need);
  // The first part ends with the first closed app, or later when it was too short.
  const first: TestWindow[] = [];
  let sawClosed = false;
  for (const w of settled) {
    if (w.closed.length) sawClosed = true;
    else if (sawClosed && secondsOf(first) >= need) break;
    else first.push(w);
  }
  counted.set('all_open', first.slice(-R.testMaxWindows)); // the part right before the first closed app
  const lastClosedMs = Math.max(-Infinity, ...keys.flatMap((k) => counted.get(stepId(k))!.map((w) => w.ms)));
  const firstMs = new Set(first.map((w) => w.ms));
  const again = settled.filter((w) => !w.closed.length && w.ms > lastClosedMs && !firstMs.has(w.ms));
  counted.set('all_open_again', allAppsDone ? again.slice(0, R.testMaxWindows) : []);

  const make = (id: string, app: string | null, kind: AppTestStep['kind'], text: string): AppTestStep => {
    const have = secondsOf(counted.get(id)!);
    return { id, app, kind, text, needSeconds: need, haveSeconds: have, state: have >= need ? 'done' : 'waiting', hint: null };
  };
  const names = apps.map(appLabel);
  const steps = [
    make('all_open', null, 'all_open', `Open ${list(names)}. Play 2 minutes in the Practice Range.`),
    ...apps.map((a, i) => make(stepId(keys[i]!), a, 'app_closed', `Close ${names[i]}, nothing else. Play 2 minutes, then open it again.`)),
    make('all_open_again', null, 'all_open_again', 'Everything open again. Play 2 more minutes.'),
  ];

  const now = steps.find((s) => s.state !== 'done');
  if (now && previous) {
    const label = (k: string) => names[keys.indexOf(k)]!;
    const wrong = lastClosed.filter((k) => k !== (now.app && appKey(now.app)));
    const nowClosed = now.app !== null && lastClosed.includes(appKey(now.app));
    if (!wrong.length) {
      if (now.app === null || nowClosed) now.state = 'measuring';
      else now.hint = `Close ${appLabel(now.app)}.`;
    } else {
      const only = lastClosed.length === 1 ? steps.find((s) => s.id === stepId(lastClosed[0]!))! : null;
      const close = now.app !== null && !nowClosed ? ` and close ${appLabel(now.app)}` : '';
      if (only?.state === 'done') now.hint = `Open ${label(wrong[0]!)} again${close}.`; // simply the next thing to do
      else {
        now.state = 'wrong_apps';
        now.hint = `${list(wrong.map(label))} ${wrong.length > 1 ? 'are' : 'is'} closed. Open ${wrong.length > 1 ? 'them' : 'it'}${close}.`;
        if (only) {
          only.state = 'measuring'; // another order is fine, the seconds count for the app that is closed
          now.hint = `${label(wrong[0]!)} is closed, so ${label(wrong[0]!)} is measured now. After 2 minutes open it${close}.`;
        }
      }
    }
  }
  return { steps, counted, hasAppRows: rows.length > 0, modeChanged: byMode.size > 1 };
}

export function appTestSteps(input: AppImpactInput, apps: string[]): { steps: AppTestStep[]; complete: boolean; hasAppRows: boolean } {
  const { steps, hasAppRows } = testProgress(input, apps);
  return { steps, complete: steps.every((s) => s.state === 'done'), hasAppRows };
}

/** Mean of a step and how sure it is, from 15 s blocks. */
function stepMean(ws: Window[], random: () => number): { mean: number; variance: number; blocks: number } {
  const count = Math.max(1, Math.floor(ws.length / R.testBlockWindows));
  const blocks = Array.from({ length: count }, (_, b) =>
    mean(ws.slice(Math.floor((b * ws.length) / count), Math.floor(((b + 1) * ws.length) / count)).map((w) => w.y)),
  );
  const draws = Array.from({ length: R.bootstraps }, () => mean(blocks.map(() => blocks[Math.floor(random() * count)]!)));
  const mid = mean(draws);
  const variance = draws.reduce((t, d) => t + (d - mid) ** 2, 0) / (draws.length - 1);
  return { mean: mean(ws.map((w) => w.y)), variance: count > 1 ? (variance * count) / (count - 1) : Infinity, blocks: count };
}

/** Report of the guided test. Steps that are not done give 'not_enough_data'. */
export function analyzeAppTest(input: AppImpactInput, apps: string[]): AppImpactReport {
  const { steps, counted, modeChanged } = testProgress(input, apps);
  const done = (id: string) => steps.find((s) => s.id === id)!.state === 'done';
  const before = counted.get('all_open')!;
  const after = counted.get('all_open_again')!;
  const openDone = done('all_open') && done('all_open_again');
  const facts = new Map(appFacts(input.appRows, new Set([...before, ...after].map((w) => w.ms))).map((f) => [f.key, f]));
  const open = part([...before, ...after].flatMap((w) => w.fps));

  const items = apps.map((app): AppImpactItem => {
    const key = appKey(app);
    const label = appLabel(app);
    const f = facts.get(key);
    const windows = counted.get(`closed:${key}`)!;
    const closed = part(windows.flatMap((w) => w.fps));
    const item: AppImpactItem = {
      app,
      label,
      confidence: 'not_enough_data',
      avgCpuPct: f?.avgCpuPct ?? null,
      maxCpuPct: f?.maxCpuPct ?? null,
      ramMb: f?.ramMb ?? null,
      open,
      closed,
      busy: null,
      quiet: null,
      usualFpsLost: null,
      lowFpsLost: null,
      rangeFps: null,
      sentence: `The test is not finished for ${label}.`,
      action: null,
    };
    if (!openDone || !done(`closed:${key}`) || !closed) return item;

    const random = seeded(`${key}|${windows.length}`);
    const [a, b, c] = [stepMean(before, random), stepMean(after, random), stepMean(windows, random)];
    const gain = c.mean - (a.mean + b.mean) / 2;
    const drift = Math.abs(a.mean - b.mean);
    // The two open parts should be the same. Half their difference is added to the range, because nobody knows when it came.
    const wide = tFactor(a.blocks + b.blocks + c.blocks - 3) * Math.sqrt(c.variance + (a.variance + b.variance) / 4) + drift / 2;
    const pct = (g: number): number => (1 - Math.exp(-g)) * 100;
    const fps = (g: number): number => r1((closed.usualFps * pct(g)) / 100);
    item.usualFpsLost = fps(gain);
    item.lowFpsLost = lowLost(closed, open);
    item.rangeFps = [fps(gain - wide), fps(gain + wide)];

    if (pct(gain + wide) < R.noEffectPct) {
      item.confidence = 'no_effect';
      item.sentence = `No clear difference with ${label} open or closed.`;
    } else if (drift >= Math.abs(gain)) {
      item.confidence = 'unclear';
      item.sentence = `Not clear for ${label}: the two parts with everything open were not alike either.`;
      item.action = 'Repeat the test. Stay in the same place in the Practice Range.';
    } else if (gain > wide * R.testClearFactor && pct(gain) >= R.testMinLostPct) {
      item.confidence = 'measured';
      item.sentence = `${label} costs about ${Math.round(item.usualFpsLost)} FPS (${span(item.rangeFps)}).`;
      item.action = `Close ${label} before you play.`;
    } else {
      item.confidence = 'unclear';
      item.sentence = `Not clear for ${label}. The FPS changed too much during the test.`;
      item.action = 'Repeat the test. Stay in the same place in the Practice Range.';
    }
    return item;
  });

  const notes = ['Measured in the Practice Range. In a match it can be more or less.'];
  if (modeChanged) notes.push('Recording was switched on or off during the test. Only the longer part counts.');
  return { ...head(input, playSeconds(input.samples)), items: sortItems(items), notes };
}
