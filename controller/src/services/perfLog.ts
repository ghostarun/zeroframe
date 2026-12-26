// The FPS log the desktop app writes (%LOCALAPPDATA%\ZeroFrame\logs\perf, one JSON line per second). Read only, and only
// while no game is open.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DiagnosticWatchGame } from './diagnosticWatchAnalyzer.js';

export interface PerfRow {
  ms: number;
  o: Record<string, unknown>;
}

const PERF_FILE = /^perf-.*\.jsonl$/i;
const MAX_PERF_BYTES = 8 * 1024 * 1024;
const GAME_PROCESS: Record<DiagnosticWatchGame, RegExp> = {
  overwatch2: /^overwatch/i,
  valorant: /^valorant/i,
  the_finals: /^discovery/i,
};

export function defaultPerfDir(): string {
  return path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'logs', 'perf');
}

export function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

interface RowFilter {
  startMs: number;
  endMs: number;
  game: DiagnosticWatchGame | null;
  kinds?: readonly string[];
}

/** One line of the log, or null when it is torn or not asked for. */
function parseRow(text: string, f: RowFilter): PerfRow | null {
  const line = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // the first line of a day has a byte order mark
  if (!line.startsWith('{')) return null;
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    const ms = typeof o.t === 'string' ? Date.parse(o.t) : NaN;
    if (!Number.isFinite(ms) || ms < f.startMs || ms > f.endMs) return null;
    if (o.kind != null && !f.kinds?.includes(String(o.kind))) return null;
    if (typeof o.game === 'string' && f.game && !GAME_PROCESS[f.game].test(o.game)) return null;
    return { ms, o };
  } catch {
    return null;
  }
}

/** Size of every log file right now, by name. */
export function perfFileSizes(perfDir: string): Record<string, number> {
  if (!fs.existsSync(perfDir)) return {};
  return Object.fromEntries(
    fs.readdirSync(perfDir).filter((f) => PERF_FILE.test(f)).map((f) => [f, fs.statSync(path.join(perfDir, f)).size]),
  );
}

/**
 * Follows the log while it grows: every read() takes only the bytes added since the last one. A line that is not
 * finished yet is taken when it is. A new file at midnight is read from its start, and so is one that became shorter.
 */
export class PerfLogTail {
  private readonly perfDir: string;
  private readonly filter: RowFilter;
  /** Bytes that were already there and do not matter, by file name. */
  private readonly skip: Record<string, number>;
  private readonly files = new Map<string, { offset: number; rows: PerfRow[] }>();
  /** Bytes taken by the last read(). */
  lastBytes = 0;

  constructor(perfDir: string, filter: RowFilter, skip: Record<string, number> = {}) {
    this.perfDir = perfDir;
    this.filter = filter;
    this.skip = skip;
  }

  /** All rows so far, oldest first. */
  read(): PerfRow[] {
    this.lastBytes = 0;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.perfDir).filter((f) => PERF_FILE.test(f));
    } catch {
      /* no log yet */
    }
    for (const name of names) {
      try {
        this.readFile(name);
      } catch {
        /* being written or just deleted: next time */
      }
    }
    return [...this.files.values()].flatMap((f) => f.rows).sort((a, b) => a.ms - b.ms);
  }

  private readFile(name: string): void {
    const full = path.join(this.perfDir, name);
    const { size, mtimeMs } = fs.statSync(full);
    let file = this.files.get(name);
    if (!file) {
      if (mtimeMs < this.filter.startMs - 60_000) return;
      this.files.set(name, (file = { offset: this.skip[name] ?? 0, rows: [] }));
    }
    if (size < file.offset) Object.assign(file, { offset: 0, rows: [] });
    if (size === file.offset) return;
    const added = Buffer.alloc(size - file.offset);
    const fd = fs.openSync(full, 'r');
    let got: number;
    try {
      got = fs.readSync(fd, added, 0, added.length, file.offset);
    } finally {
      fs.closeSync(fd);
    }
    this.lastBytes += got;
    const end = added.subarray(0, got).lastIndexOf(10) + 1; // the rest is a line still being written
    file.offset += end;
    for (const line of added.toString('utf8', 0, end).split(/\r?\n/)) {
      const row = parseRow(line, this.filter);
      if (row) file.rows.push(row);
    }
  }
}

/**
 * Rows of one game between two moments, oldest first. A row with a `kind` is not an FPS second: such rows are left out
 * unless their kind is asked for.
 */
export function readPerfRows(
  perfDir: string,
  opts: RowFilter & { maxBytesPerFile?: number },
): PerfRow[] {
  const { startMs, endMs } = opts;
  const maxBytes = opts.maxBytesPerFile ?? MAX_PERF_BYTES;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs || !fs.existsSync(perfDir)) return [];
  const files = fs
    .readdirSync(perfDir)
    .filter((f) => PERF_FILE.test(f))
    .map((name) => ({ full: path.join(perfDir, name), st: fs.statSync(path.join(perfDir, name)) }))
    .filter((f) => f.st.mtimeMs >= startMs - 60_000)
    .sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);

  const rows: PerfRow[] = [];
  for (const f of files) {
    let text: string;
    try {
      const buf = fs.readFileSync(f.full);
      text = (buf.length > maxBytes ? buf.subarray(buf.length - maxBytes) : buf).toString('utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const row = parseRow(line, opts);
      if (row) rows.push(row);
    }
  }
  rows.sort((a, b) => a.ms - b.ms);
  return rows;
}

/**
 * Menus and loading screens hold the game at 60 FPS with little to do for the graphics card. A flat stretch of that is
 * no FPS drop. Logs before 9.1.0 marked every second of it as one.
 * gpuUnknownToo: also when the log has no graphics card number. Only right for a game that normally runs far above 60.
 */
export function cappedRows(rows: PerfRow[], gpuUnknownToo = false): Set<PerfRow> {
  const found = new Set<PerfRow>();
  let run: PerfRow[] = [];
  const close = () => {
    if (run.length >= 5) for (const r of run) found.add(r);
    run = [];
  };
  for (const row of rows) {
    const fps = row.o.src === 'obs' ? null : numOrNull(row.o.fps);
    const gpu = numOrNull(row.o.gpu);
    const flat = fps !== null && fps >= 57 && fps <= 63 && (gpu !== null ? gpu < 50 : gpuUnknownToo);
    if (!flat || (run.length > 0 && row.ms - run.at(-1)!.ms > 3000)) close();
    if (flat) run.push(row);
  }
  close();
  return found;
}