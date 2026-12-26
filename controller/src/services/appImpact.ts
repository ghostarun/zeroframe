// App impact: reads the FPS log and answers which background app goes with lower FPS.
//
// No timers and no statistics during a game: they are made when Studio asks and no game is open. While one is open, the
// last answer is given again without reading a file. Only a running guided test looks at the lines the log got since the
// last question, to show its steps live. The steps are found in the log, so the player never has to click anything.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  USUAL_TEST_APPS,
  analyzeAppImpact,
  analyzeAppTest,
  appTestSteps,
  testableApp,
  type AppImpactAppRow,
  type AppImpactInput,
  type AppImpactReport,
  type AppImpactSample,
  type AppTestStep,
} from './appImpactAnalyzer.js';
import { DIAGNOSTIC_WATCH_GAMES, type DiagnosticWatchGame } from './diagnosticWatchAnalyzer.js';
import { PerfLogTail, cappedRows, defaultPerfDir, numOrNull, perfFileSizes, readPerfRows, type PerfRow } from './perfLog.js';

export interface AppTestStatus {
  state: 'idle' | 'running' | 'ready';
  game: string | null;
  apps: string[];
  steps: AppTestStep[];
  reportId: string | null;
  message: string | null;
}

export interface AppImpactDeps {
  stateDir: string;
  /** Directory holding the perf-YYYY-MM-DD.jsonl files. */
  perfDir?: string;
  isGameOpen: () => boolean;
  now?: () => Date;
}

export class AppImpactError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

interface SavedTest {
  id: string;
  game: DiagnosticWatchGame;
  apps: string[];
  startedAt: string;
  /** What the log held at the start, so that also after a restart only the test is read. */
  logSizes?: Record<string, number>;
  report: AppImpactReport | null;
}

const TEST_FILE = 'app-impact-test.json';
/** In the log folder while a test runs. Agreed with the desktop app (PerfLogger). */
const TEST_FLAG_FILE = 'app-test-active';
/** During a game the log is looked at no more often than this. */
const LIVE_EVERY_MS = 4000;
const TEST_MAX_AGE_MS = 24 * 3600_000;
const DEFAULT_DAYS = 14;
const MAX_DAYS = 60;
/** A long day with app rows is more than the 8 MB the diagnostic watch reads. */
const MAX_BYTES_PER_FILE = 32 * 1024 * 1024;
/** A game that usually runs faster than this is not at 60 FPS by itself: that is a menu, even without a GPU number. */
const FAST_GAME_FPS = 90;
const GAME_OPEN_NOTE = 'Numbers are updated when no game is open.';

function median(xs: number[]): number | null {
  return xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : null;
}

function toAppRow({ ms, o }: PerfRow): AppImpactAppRow | null {
  const sec = numOrNull(o.sec);
  if (o.fg === false || sec === null || !Array.isArray(o.apps)) return null;
  const apps: AppImpactAppRow['apps'] = [];
  for (const a of o.apps as Array<Record<string, unknown> | null>) {
    const cpuPct = numOrNull(a?.cpu);
    if (typeof a?.n !== 'string' || !a.n || cpuPct === null || cpuPct < 0) continue;
    apps.push({ name: a.n, cpuPct, ramMb: numOrNull(a.ram) });
  }
  return { ms, sec, gameCpuPct: numOrNull(o.gameCpu), apps };
}

/** The FPS log rows of one game as input for the analyzer. */
export function appImpactInput(rows: PerfRow[], head: Pick<AppImpactInput, 'game' | 'createdAt' | 'from' | 'to'>): AppImpactInput {
  const seconds = rows.filter((r) => r.o.kind == null);
  // The 60 FPS of OBS are not the FPS of the game.
  const fpsOf = (r: PerfRow) => (r.o.src === 'obs' ? null : numOrNull(r.o.fps));
  const usual = median(seconds.filter((r) => r.o.fg !== false).map(fpsOf).filter((f): f is number => f !== null && (f < 57 || f > 63)));
  const menu = cappedRows(seconds, usual !== null && usual >= FAST_GAME_FPS);
  return {
    ...head,
    samples: seconds.map((r): AppImpactSample => ({
      ms: r.ms,
      fps: fpsOf(r),
      fg: typeof r.o.fg === 'boolean' ? r.o.fg : null,
      gpuPct: numOrNull(r.o.gpu),
      recOn: typeof r.o.rec === 'boolean' ? r.o.rec : null,
      fpsTest: r.o.test === true,
      menu: r.o.cap === true || menu.has(r),
    })),
    appRows: rows.filter((r) => r.o.kind === 'apps').map(toAppRow).filter((r): r is AppImpactAppRow => r !== null),
  };
}

export class AppImpactService {
  private readonly deps: AppImpactDeps;
  private readonly perfDir: string;
  private test: SavedTest | null;
  private lastSteps: AppTestStep[] | null = null;
  private lastLookMs = 0;
  private tail: PerfLogTail | null = null;
  private readonly reports = new Map<string, { log: string; report: AppImpactReport }>();

  constructor(deps: AppImpactDeps) {
    this.deps = deps;
    this.perfDir = deps.perfDir ?? defaultPerfDir();
    this.test = this.loadTest();
    if (this.test && !this.test.report) this.setFlag();
    else this.clearFlag();
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private checkGame(game: unknown): DiagnosticWatchGame {
    const found = DIAGNOSTIC_WATCH_GAMES.find((g) => g === game);
    if (!found) throw new AppImpactError(`game must be one of: ${DIAGNOSTIC_WATCH_GAMES.join(', ')}.`);
    return found;
  }

  private readInput(game: DiagnosticWatchGame, startMs: number, endMs: number): AppImpactInput {
    const rows = readPerfRows(this.perfDir, { startMs, endMs, game, kinds: ['apps'], maxBytesPerFile: MAX_BYTES_PER_FILE });
    return appImpactInput(rows, this.headOf(game, startMs, endMs));
  }

  private headOf(game: DiagnosticWatchGame, startMs: number, endMs: number) {
    return { game, createdAt: this.now().toISOString(), from: new Date(startMs).toISOString(), to: new Date(endMs).toISOString() };
  }

  // ── Ordinary play ──
  getReport(game: unknown, days: number = DEFAULT_DAYS): AppImpactReport {
    const g = this.checkGame(game);
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new AppImpactError(`days must be a whole number from 1 to ${MAX_DAYS}.`);
    const endMs = this.now().getTime();
    const startMs = endMs - days * 24 * 3600_000;
    const key = `${g}|${days}`;
    const last = this.reports.get(key);
    if (this.deps.isGameOpen()) {
      if (!last) throw new AppImpactError('A game is open. The numbers are made when you close it.', 409);
      return { ...last.report, notes: [GAME_OPEN_NOTE, ...last.report.notes] };
    }
    const log = `${this.logState()}|${Math.floor(endMs / (24 * 3600_000))}`;
    if (last?.log === log) return last.report;
    const report = analyzeAppImpact(this.readInput(g, startMs, endMs));
    this.reports.set(key, { log, report });
    return report;
  }

  /** Changes whenever the log does. */
  private logState(): string {
    try {
      return fs
        .readdirSync(this.perfDir)
        .filter((f) => /^perf-.*\.jsonl$/i.test(f))
        .map((f) => {
          const st = fs.statSync(path.join(this.perfDir, f));
          return `${f}:${st.size}:${st.mtimeMs}`;
        })
        .join();
    } catch {
      return '';
    }
  }

  // ── Guided test ──
  startTest(game: unknown, apps: unknown): AppTestStatus {
    const g = this.checkGame(game);
    if (apps !== undefined && !Array.isArray(apps)) throw new AppImpactError('apps must be a list.');
    const asked = (apps as unknown[] | undefined)?.length ? (apps as unknown[]) : [...USUAL_TEST_APPS];
    const names = asked.map((a) => (typeof a === 'string' ? testableApp(a) : null));
    if (names.includes(null)) throw new AppImpactError('Only Discord, Spotify, T3 Code, Opera, Medal and Outplayed can be tested.');
    if (this.getTest().state === 'running') throw new AppImpactError('A test is already running. Stop it first.', 409);
    const now = this.now().toISOString();
    const test: SavedTest = {
      id: `ai-${now.replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`,
      game: g,
      apps: [...new Set(names as string[])],
      startedAt: now,
      logSizes: perfFileSizes(this.perfDir),
      report: null,
    };
    this.saveTest(test);
    this.test = test;
    this.lastSteps = null;
    this.tail = null;
    this.setFlag();
    return this.getTest();
  }

  cancelTest(): AppTestStatus {
    this.test = null;
    this.lastSteps = null;
    this.tail = null;
    this.clearFlag();
    fs.rmSync(this.testPath(), { force: true });
    return this.getTest();
  }

  getTest(): AppTestStatus {
    const t = this.test;
    if (!t) return { state: 'idle', game: null, apps: [], steps: [], reportId: null, message: null };
    const startMs = Date.parse(t.startedAt);
    const nowMs = this.now().getTime();
    const status = (steps: AppTestStep[], message: string | null = null): AppTestStatus => ({
      state: t.report ? 'ready' : 'running',
      game: t.game,
      apps: t.apps,
      steps,
      reportId: t.report ? t.id : null,
      message,
    });
    const head = this.headOf(t.game, startMs, startMs + TEST_MAX_AGE_MS);
    const stepsOf = (rows: PerfRow[]) => appTestSteps(appImpactInput(rows, head), t.apps);

    if (t.report) {
      if (!this.lastSteps) this.lastSteps = stepsOf(this.deps.isGameOpen() ? [] : this.readTestRows(t)).steps;
      return status(this.lastSteps);
    }

    const playing = this.deps.isGameOpen();
    if (playing && this.lastSteps) {
      // Nothing is left to find during the game, or it was looked at a moment ago.
      if (this.lastSteps.every((s) => s.state === 'done')) return status(this.lastSteps);
      if (Math.abs(nowMs - this.lastLookMs) < LIVE_EVERY_MS) return status(this.lastSteps);
    }
    this.lastLookMs = nowMs;
    this.tail ??= new PerfLogTail(this.perfDir, this.testRange(t), t.logSizes);
    const rows = this.tail.read();
    const { steps, complete, hasAppRows } = stepsOf(rows);
    this.lastSteps = steps;
    // No message during the game: Studio takes one as "ask again when the game is closed".
    if (complete) this.clearFlag();
    if (playing) return status(steps);

    if (complete) {
      const input = appImpactInput(this.readTestRows(t), head);
      const all = appTestSteps(input, t.apps);
      this.lastSteps = all.steps;
      if (all.complete) {
        t.report = analyzeAppTest(input, t.apps);
        this.tail = null;
        this.saveTest(t);
      }
      return status(all.steps);
    }
    if (nowMs - startMs > TEST_MAX_AGE_MS) {
      this.cancelTest();
      return { ...this.getTest(), message: 'The test was not finished within a day. Start it again.' };
    }
    const noApps = rows.length > 60 && !hasAppRows;
    return status(steps, noApps ? 'The FPS log has no app numbers. Update ZeroFrame and restart it, then try again.' : null);
  }

  private testRange(t: SavedTest) {
    const startMs = Date.parse(t.startedAt);
    return { startMs, endMs: startMs + TEST_MAX_AGE_MS, game: t.game, kinds: ['apps'] };
  }

  private readTestRows(t: SavedTest): PerfRow[] {
    return readPerfRows(this.perfDir, { ...this.testRange(t), maxBytesPerFile: MAX_BYTES_PER_FILE });
  }

  // ── Flag for the desktop app: write the log every 5 s instead of every 30 s ──
  private flagPath(): string {
    return path.join(this.perfDir, TEST_FLAG_FILE);
  }

  private setFlag(): void {
    try {
      fs.mkdirSync(this.perfDir, { recursive: true });
      fs.writeFileSync(this.flagPath(), this.deps.stateDir, 'utf8');
    } catch (err) {
      console.warn('[ZeroFrame][AppImpact] the log stays slow during the test:', err instanceof Error ? err.message : err);
    }
  }

  /** Only our own: a second controller (Canary, a test run) shares the log folder but not the test. */
  private clearFlag(): void {
    try {
      if (fs.readFileSync(this.flagPath(), 'utf8') === this.deps.stateDir) fs.rmSync(this.flagPath(), { force: true });
    } catch {
      /* not there */
    }
  }

  getTestReport(): AppImpactReport | null {
    return this.test?.report ?? (this.getTest().state === 'ready' ? this.test!.report : null);
  }

  private testPath(): string {
    return path.join(this.deps.stateDir, TEST_FILE);
  }

  private saveTest(test: SavedTest): void {
    fs.mkdirSync(this.deps.stateDir, { recursive: true });
    const tmp = `${this.testPath()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(test), 'utf8');
    fs.renameSync(tmp, this.testPath());
  }

  private loadTest(): SavedTest | null {
    try {
      const t = JSON.parse(fs.readFileSync(this.testPath(), 'utf8')) as SavedTest;
      const ok =
        typeof t.id === 'string' &&
        DIAGNOSTIC_WATCH_GAMES.includes(t.game) &&
        Array.isArray(t.apps) &&
        t.apps.length > 0 &&
        t.apps.every((a) => typeof a === 'string' && testableApp(a) === a) &&
        Number.isFinite(Date.parse(t.startedAt));
      return ok ? { ...t, report: t.report ?? null } : null;
    } catch {
      return null;
    }
  }
}