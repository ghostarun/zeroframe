import fs from 'node:fs';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import { GENERATED_VIDEO_DIRS, isLibraryReadOnly } from '../paths.js';

export type ZeroFrameDatabase = ZeroFrameDB;

export interface RelinkLibraryResult {
  checked: number;
  relinked: number;
  stillMissing: number;
  ambiguous: number;
  updatedIds: string[];
}

export interface SweepTempResult {
  deleted: number;
  freedBytes: number;
}

export interface PruneRecycleResult {
  deleted: number;
  freedBytes: number;
}

const SKIP_INDEX_DIRS = new Set(['.zeroframe-cache', '.zf_recycle', 'exports', ...GENERATED_VIDEO_DIRS]);
const SIZE_MATCH_TOLERANCE_BYTES = 4096;
const RECYCLE_DIR_NAME = '.zf_recycle';

interface IndexedFileEntry {
  fullPath: string;
  sizeBytes: number;
}

interface ClipRelinkRow {
  id: string;
  file_path: string;
  size_bytes: number;
}

function normalizePathKey(filePath: string): string {
  return path.resolve(filePath).toLowerCase();
}

function isTempArtifactName(name: string): boolean {
  return /\.tmp\./i.test(name) || /^\.zf_.*\.tmp$/i.test(name) || /^\.zf_concat_.*\.txt$/i.test(name);
}

function indexLibraryFiles(clipsDir: string): Map<string, IndexedFileEntry[]> {
  const byBasename = new Map<string, IndexedFileEntry[]>();
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_INDEX_DIRS.has(ent.name.toLowerCase())) {
          continue;
        }
        walk(fullPath);
      } else if (ent.isFile()) {
        if (isTempArtifactName(ent.name)) continue;
        try {
          const st = fs.statSync(fullPath);
          const key = ent.name.toLowerCase();
          const list = byBasename.get(key) ?? [];
          list.push({ fullPath: path.resolve(fullPath), sizeBytes: st.size });
          byBasename.set(key, list);
        } catch {
          // skip unreadable file
        }
      }
    }
  };
  walk(path.resolve(clipsDir));
  return byBasename;
}

/**
 * Relinks clips whose recorded `file_path` no longer exists on disk to uniquely matching
 * real files under `clipsDir` (skipping `.zeroframe-cache`, `.zf_recycle`, and `exports`).
 * Updates `clips.file_path` and increments `media_revision` in a single SQLite transaction
 * without duplicating rows or losing match links, pins, favorites, spans, or markers.
 */
export function relinkMissingLibraryFiles(
  db: ZeroFrameDatabase,
  clipsDir: string,
): RelinkLibraryResult {
  const result: RelinkLibraryResult = {
    checked: 0,
    relinked: 0,
    stillMissing: 0,
    ambiguous: 0,
    updatedIds: [],
  };

  if (!db.isOpen()) {
    return result;
  }

  const rawDb = db.getRawDatabase();
  const rows = rawDb
    .prepare('SELECT id, file_path, size_bytes FROM clips')
    .all() as unknown as ClipRelinkRow[];

  result.checked = rows.length;
  if (rows.length === 0) {
    return result;
  }

  const missing: ClipRelinkRow[] = [];
  const occupiedPaths = new Set<string>();

  for (const row of rows) {
    const fp = String(row.file_path ?? '').trim();
    if (!fp) {
      result.stillMissing += 1;
      continue;
    }
    if (fs.existsSync(fp)) {
      occupiedPaths.add(normalizePathKey(fp));
      continue;
    }
    missing.push(row);
  }

  if (missing.length === 0) {
    return result;
  }

  if (!clipsDir || !fs.existsSync(clipsDir)) {
    result.stillMissing += missing.length;
    return result;
  }

  const fileIndex = indexLibraryFiles(clipsDir);
  const updates: Array<{ id: string; newPath: string }> = [];

  for (const clip of missing) {
    const baseKey = path.basename(clip.file_path).toLowerCase();
    const candidates = fileIndex.get(baseKey) ?? [];

    if (candidates.length === 0) {
      result.stillMissing += 1;
      continue;
    }

    let chosen: IndexedFileEntry | null = null;
    if (candidates.length === 1) {
      chosen = candidates[0]!;
    } else {
      const targetSize = Number(clip.size_bytes || 0);
      if (targetSize > 0) {
        const sizeMatches = candidates.filter(
          (c) => Math.abs(c.sizeBytes - targetSize) <= SIZE_MATCH_TOLERANCE_BYTES,
        );
        if (sizeMatches.length === 1) {
          chosen = sizeMatches[0]!;
        }
      }
    }

    if (!chosen) {
      result.ambiguous += 1;
      continue;
    }

    const normChosen = normalizePathKey(chosen.fullPath);
    if (occupiedPaths.has(normChosen)) {
      result.ambiguous += 1;
      continue;
    }

    occupiedPaths.add(normChosen);
    updates.push({ id: clip.id, newPath: chosen.fullPath });
  }

  if (updates.length === 0) {
    return result;
  }

  try {
    rawDb.exec('BEGIN');
    const updateStmt = rawDb.prepare(
      `UPDATE clips
       SET file_path = ?,
           media_revision = COALESCE(media_revision, 1) + 1,
           media_state = 'available'
       WHERE id = ?`,
    );
    for (const upd of updates) {
      updateStmt.run(upd.newPath, upd.id);
      result.updatedIds.push(upd.id);
    }
    rawDb.exec('COMMIT');
    result.relinked = result.updatedIds.length;
  } catch {
    try {
      rawDb.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    result.updatedIds = [];
    result.relinked = 0;
    result.stillMissing += updates.length;
  }

  return result;
}

/**
 * Deletes stale `*.tmp.*` and `.zf_*.tmp` files older than `maxAgeMs` (default 1 hour)
 * under `clipsDir` and `<clipsDir>/.zeroframe-cache`.
 */
export function sweepStaleTempFiles(
  clipsDir: string,
  maxAgeMs = 3_600_000,
): SweepTempResult {
  const result: SweepTempResult = { deleted: 0, freedBytes: 0 };
  if (!clipsDir || isLibraryReadOnly() || !fs.existsSync(clipsDir)) {
    return result;
  }

  const now = Date.now();
  const safeMaxAge = Math.max(0, Number(maxAgeMs) || 0);
  const visitedDirs = new Set<string>();

  const walk = (dir: string, skipRecycleAndExports: boolean) => {
    const resolvedDir = path.resolve(dir);
    const key = resolvedDir.toLowerCase();
    if (visitedDirs.has(key) || !fs.existsSync(resolvedDir)) return;
    visitedDirs.add(key);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of entries) {
      const fullPath = path.join(resolvedDir, ent.name);
      if (ent.isDirectory()) {
        const lower = ent.name.toLowerCase();
        if (skipRecycleAndExports && (lower === RECYCLE_DIR_NAME || lower === 'exports')) {
          continue;
        }
        walk(fullPath, skipRecycleAndExports);
      } else if (ent.isFile() && isTempArtifactName(ent.name)) {
        try {
          const st = fs.statSync(fullPath);
          if (now - st.mtimeMs > safeMaxAge) {
            fs.unlinkSync(fullPath);
            result.deleted += 1;
            result.freedBytes += st.size;
          }
        } catch {
          // skip locked/disappeared temp file
        }
      }
    }
  };

  walk(clipsDir, true);
  walk(path.join(clipsDir, '.zeroframe-cache'), false);
  return result;
}

/**
 * Moves a superseded original file into `<clipsDir>/.zf_recycle/<timestamp>_<basename>`.
 * On cross-device (`EXDEV`) moves, copies and verifies matching byte size BEFORE unlinking source.
 * Returns the recycled destination path, or `null` if skipped/failed.
 */
export function moveToRecycleBin(filePath: string, clipsDir: string): string | null {
  if (!filePath || !clipsDir || isLibraryReadOnly()) {
    return null;
  }

  const resolvedSrc = path.resolve(filePath);
  let srcStat: fs.Stats;
  try {
    srcStat = fs.statSync(resolvedSrc);
  } catch {
    return null;
  }
  if (!srcStat.isFile()) {
    return null;
  }

  const recycleDir = path.join(path.resolve(clipsDir), RECYCLE_DIR_NAME);
  try {
    fs.mkdirSync(recycleDir, { recursive: true });
  } catch {
    return null;
  }

  const baseName = path.basename(resolvedSrc);
  const stamp = Date.now();
  let destPath = path.join(recycleDir, `${stamp}_${baseName}`);
  let suffix = 1;
  while (fs.existsSync(destPath)) {
    destPath = path.join(recycleDir, `${stamp}_${suffix}_${baseName}`);
    suffix += 1;
  }

  try {
    fs.renameSync(resolvedSrc, destPath);
    return destPath;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EXDEV') {
      return null;
    }
    try {
      fs.copyFileSync(resolvedSrc, destPath);
      const destStat = fs.statSync(destPath);
      if (destStat.size !== srcStat.size) {
        try {
          fs.unlinkSync(destPath);
        } catch {
          // best-effort cleanup
        }
        return null;
      }
      fs.unlinkSync(resolvedSrc);
      return destPath;
    } catch {
      try {
        if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
      } catch {
        // best-effort cleanup
      }
      return null;
    }
  }
}

const RECYCLED_STAMP_RE = /^(\d{13})_/;

/**
 * Extracts the epoch-ms timestamp when a file was moved into `.zf_recycle` from its
 * leading `^(\d{13})_` filename prefix, falling back to `fallbackMs` (e.g. `stat.mtimeMs`).
 */
export function parseRecycledTimestampMs(fileName: string, fallbackMs: number): number {
  const match = RECYCLED_STAMP_RE.exec(fileName);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallbackMs;
}

export interface RecycleEntry {
  filePath: string;
  sizeBytes: number;
  recycledAtMs: number;
}

/**
 * Lists every file sitting in a `.zf_recycle` folder: `<clipsDir>/.zf_recycle` PLUS the
 * `.zf_recycle` folder of every immediate child folder (e.g. `<clipsDir>/VALORANT/.zf_recycle`,
 * where `matchStitcher` falls back to when it recycles a per-game original).
 */
export function listAllRecycleEntries(clipsDir: string): RecycleEntry[] {
  const out: RecycleEntry[] = [];
  if (!clipsDir) return out;
  const root = path.resolve(clipsDir);

  const recycleDirs: string[] = [path.join(root, RECYCLE_DIR_NAME)];
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const lower = ent.name.toLowerCase();
      if (lower === RECYCLE_DIR_NAME || lower === '.zeroframe-cache' || lower === 'exports') continue;
      recycleDirs.push(path.join(root, ent.name, RECYCLE_DIR_NAME));
    }
  } catch {
    // unreadable root: only the (possibly absent) root recycle dir is considered
  }

  for (const dir of recycleDirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const filePath = path.join(dir, ent.name);
      try {
        const st = fs.statSync(filePath);
        out.push({
          filePath,
          sizeBytes: st.size,
          recycledAtMs: parseRecycledTimestampMs(ent.name, st.mtimeMs),
        });
      } catch {
        // skip unreadable/disappeared file
      }
    }
  }
  return out;
}

/**
 * v9.0.1: makes room by deleting recycled files for good, oldest first, and stops once `needBytes` are free. For
 * automatic cleanup, where an old copy always goes before a match that is still in the library.
 */
export function freeSpaceFromRecycleBin(clipsDir: string, needBytes: number, dryRun = false): number {
  if (!clipsDir || isLibraryReadOnly()) return 0;
  let freed = 0;
  for (const entry of listAllRecycleEntries(clipsDir).sort((a, b) => a.recycledAtMs - b.recycledAtMs)) {
    if (freed >= needBytes) break;
    try {
      if (!dryRun) fs.unlinkSync(entry.filePath);
      freed += entry.sizeBytes;
    } catch {
      // in use: the next one
    }
  }
  return freed;
}

/**
 * Permanently removes files inside EVERY `.zf_recycle` folder (`<clipsDir>/.zf_recycle` and each
 * `<clipsDir>/<Subfolder>/.zf_recycle`) older than `maxAgeDays` (default 7).
 * Uses the leading epoch-ms recycle timestamp in the filename (`^(\d{13})_`), falling back to
 * `stat.mtimeMs` only if no leading timestamp is present. 0 is the setting "For ever": nothing is removed.
 */
export function pruneRecycleBin(
  clipsDir: string,
  maxAgeDays = 7,
  dryRun = false,
): PruneRecycleResult {
  const result: PruneRecycleResult = { deleted: 0, freedBytes: 0 };
  if (!clipsDir || isLibraryReadOnly()) {
    return result;
  }

  const maxAgeMs = (Number(maxAgeDays) || 0) * 86_400_000;
  if (!(maxAgeMs > 0)) return result;
  const now = Date.now();

  for (const entry of listAllRecycleEntries(clipsDir)) {
    if (now - entry.recycledAtMs > maxAgeMs) {
      try {
        if (!dryRun) fs.unlinkSync(entry.filePath);
        result.deleted += 1;
        result.freedBytes += entry.sizeBytes;
      } catch {
        // skip locked/unreadable file
      }
    }
  }

  return result;
}