import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ZeroFrameDB } from '../db.js';

const DAMAGED_RE = /not a database|malformed|corrupt|disk image/i;
const PARTS = ['', '-wal', '-shm'];
const KEEP_DAILY = 3;
const KEEP_BEFORE_UPDATE = 2;

const copiesDir = (dbPath: string): string => path.join(path.dirname(dbPath), 'library-copies');

function listCopies(dbPath: string): Array<{ file: string; mtimeMs: number }> {
  try {
    const dir = copiesDir(dbPath);
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.sqlite'))
      .map((f) => ({ file: path.join(dir, f), mtimeMs: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

/**
 * Reads through a library file without changing it: opening it the normal way turns an empty file into a new library.
 * Returns how many matches and videos it lists. Throws when it is damaged or no library at all.
 */
function countEntries(file: string): number {
  if (fs.statSync(file).size === 0) throw new Error('database disk image is malformed: 0 bytes');
  // A write that was cut off is finished or undone by SQLite when the file is opened, and that needs write access.
  const db = new DatabaseSync(file, { readOnly: !fs.existsSync(`${file}-journal`) });
  try {
    const answer = String(Object.values(db.prepare('PRAGMA quick_check(1)').get() ?? {})[0] ?? '');
    if (answer !== 'ok') throw new Error(`database disk image is malformed: ${answer}`);
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name));
    if (!tables.has('clips') && !tables.has('settings')) throw new Error('file is not a database of ZeroFrame');
    return ['clips', 'matches']
      .filter((t) => tables.has(t))
      .reduce((sum, t) => sum + Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n), 0);
  } finally {
    db.close();
  }
}

/** The same for a copy, -1 when it cannot be used. */
function copyEntries(file: string): number {
  try {
    return countEntries(file);
  } catch {
    return -1;
  } finally {
    // Reading leaves two helper files behind; one with content is part of the copy.
    try {
      if (fs.statSync(`${file}-wal`).size === 0) for (const part of ['-wal', '-shm']) fs.rmSync(file + part, { force: true });
    } catch {
      // none there, or still open: they do no harm
    }
  }
}

/** Keeps the newest copies, and an older one as long as it lists far more than all of them (the library was reset). */
function prune(dbPath: string, prefix: string, keep: number): void {
  const copies = listCopies(dbPath).filter((c) => path.basename(c.file).startsWith(prefix));
  if (copies.length <= keep) return;
  const most = Math.max(...copies.slice(0, keep).map((c) => copyEntries(c.file)));
  const old = copies.slice(keep).map((c) => ({ file: c.file, entries: copyEntries(c.file) }));
  const fullest = old.reduce((a, b) => (b.entries > a.entries ? b : a));
  for (const c of old) {
    if (c === fullest && c.entries > most * 2) continue;
    for (const part of PARTS) fs.rmSync(c.file + part, { force: true });
  }
}

/** One copy of the library as it was, before a new version touches it. */
function copyBeforeUpdate(dbPath: string, version: string, entries: number): void {
  const marker = path.join(path.dirname(dbPath), 'library-version.txt');
  try {
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === version) return;
    fs.mkdirSync(copiesDir(dbPath), { recursive: true });
    const target = path.join(copiesDir(dbPath), `before-${version.replace(/[^\w.-]/g, '_')}.sqlite`);
    // A library that was reset must not take the place of the full one.
    if (fs.existsSync(target) && copyEntries(target) > entries * 2) return;
    for (const part of ['', '-wal']) {
      if (fs.existsSync(dbPath + part)) fs.copyFileSync(dbPath + part, target + part);
      else fs.rmSync(target + part, { force: true });
    }
    // The newest copy is found by its date, not by the date of the library.
    fs.utimesSync(target, new Date(), new Date());
    prune(dbPath, 'before-', KEEP_BEFORE_UPDATE);
  } catch (err) {
    console.warn('[ZeroFrame][Library] No copy before the update:', err instanceof Error ? err.message : String(err));
  }
}

function rememberVersion(dbPath: string, version: string): void {
  try {
    fs.writeFileSync(path.join(path.dirname(dbPath), 'library-version.txt'), version);
  } catch {
    // only means one more copy next time
  }
}

/** A backup tool or a copy from another drive can leave the library write-protected: SQLite could then only read it. */
function allowWriting(dbPath: string): void {
  for (const part of PARTS) {
    const file = dbPath + part;
    if (!fs.existsSync(file)) continue;
    try {
      fs.accessSync(file, fs.constants.W_OK);
    } catch {
      try {
        fs.chmodSync(file, 0o666);
        fs.accessSync(file, fs.constants.W_OK);
        console.warn(`[ZeroFrame][Library] The file was write-protected, that is changed now: ${file}`);
      } catch {
        throw new Error(`Windows does not let ZeroFrame change its library file: ${file}. Allow writing to this file, then start ZeroFrame again.`);
      }
    }
  }
}

/**
 * Opens the library. A damaged or empty file is put aside (never deleted) and the newest good copy takes its place, or
 * an empty library when there is none: ZeroFrame must always start, because recording does not need the old entries.
 * No file and no copies: the first start.
 */
export function openLibrary(dbPath: string, version: string): { db: ZeroFrameDB; notice: string | null } {
  const start = (): ZeroFrameDB => {
    const db = new ZeroFrameDB(dbPath);
    rememberVersion(dbPath, version);
    return db;
  };
  if (dbPath === ':memory:') return { db: new ZeroFrameDB(dbPath), notice: null };
  allowWriting(dbPath);
  const missing = !fs.existsSync(dbPath);
  if (missing && listCopies(dbPath).length === 0) return { db: start(), notice: null };
  try {
    if (!missing) {
      copyBeforeUpdate(dbPath, version, countEntries(dbPath));
      return { db: start(), notice: null };
    }
  } catch (err) {
    if (!DAMAGED_RE.test(err instanceof Error ? err.message : String(err))) throw err;
    console.error('[ZeroFrame][Library] The library file is damaged:', err instanceof Error ? err.message : err);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const aside = path.join(path.dirname(dbPath), `${path.basename(dbPath, '.sqlite')}.damaged-${stamp}.sqlite`);
  const putAside = (target: string | null) => {
    for (const part of PARTS) {
      if (!fs.existsSync(dbPath + part)) continue;
      if (target) fs.renameSync(dbPath + part, target + part);
      else fs.rmSync(dbPath + part, { force: true });
    }
  };
  putAside(aside);
  // Copies without a single entry come last: they are of a library that had just been reset.
  const copies = listCopies(dbPath).map((c) => ({ ...c, entries: copyEntries(c.file) }));
  for (const copy of [...copies.filter((c) => c.entries > 0), ...copies.filter((c) => c.entries === 0)]) {
    try {
      for (const part of ['', '-wal']) if (fs.existsSync(copy.file + part)) fs.copyFileSync(copy.file + part, dbPath + part);
      countEntries(dbPath);
      const db = start();
      const when = new Date(copy.mtimeMs).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
      return {
        db,
        notice: `The library file was ${missing ? 'missing' : 'damaged'}, so ZeroFrame went back to its copy from ${when}. Newer matches are missing from the list, but their videos are still in your clips folder.`,
      };
    } catch {
      putAside(null); // this copy is damaged too
    }
  }
  return {
    db: start(),
    notice:
      'The library file was damaged and there was no usable copy of it, so the list and the settings start empty. Your videos are still in your clips folder. Check the folder in Settings.',
  };
}

/** One copy a day, made while no game is open; a game that opens stops it. The last three are kept. */
export function startLibraryCopies(db: ZeroFrameDB, isBusy: () => boolean): () => void {
  if (db.dbPath === ':memory:') return () => {};
  let running = false;
  const tick = async (): Promise<void> => {
    if (running || !db.isOpen() || isBusy()) return;
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const target = path.join(copiesDir(db.dbPath), `day-${day}.sqlite`);
    if (fs.existsSync(target) && fs.statSync(target).size > 0) return;
    running = true;
    try {
      const { n } = db.getRawDatabase().prepare('SELECT (SELECT COUNT(*) FROM matches) + (SELECT COUNT(*) FROM clips) AS n').get() as { n: number };
      // An empty library has nothing to save, and its copy would push out the ones that do.
      if (n === 0 && listCopies(db.dbPath).some((c) => copyEntries(c.file) > 0)) return;
      await db.copyTo(target, isBusy);
      prune(db.dbPath, 'day-', KEEP_DAILY);
    } catch (err) {
      console.warn('[ZeroFrame][Library] No daily copy, tried again later:', err instanceof Error ? err.message : String(err));
    } finally {
      running = false;
    }
  };
  const first = setTimeout(() => void tick(), 3 * 60_000);
  const timer = setInterval(() => void tick(), 30 * 60_000);
  first.unref?.();
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
