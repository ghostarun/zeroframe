import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import { ensureLabSchema } from '../lab/labDb.js';
import { isLibraryReadOnly } from '../paths.js';
import { withMediaLock } from './mediaLock.js';
import { isPathInsideRoot } from './security.js';

/** A match or video deleted by hand can be brought back for this long. */
export const DELETED_KEEP_DAYS = 7;

const ENTRY_ID_RE = /^del_(\d{13})_[0-9a-f]{8}$/;
const ENTRY_FILE = 'entry.json';
/** In a folder whose video still belongs to the library: never listed, never removed. */
const IN_USE_FILE = 'in-library';
/** Parents before children: a row must find the row it points to. */
const TABLES = [
  'matches', 'clips', 'markers', 'match_spans', 'favorites', 'shelf_dropped', 'reel_items',
  // The player's drawings and notes.
  'lab_coach_annotations', 'lab_coach_tags',
] as const;

type Row = Record<string, string | number | null>;

export interface DeletedFile {
  clipId: string;
  originalPath: string;
  storedName: string;
}

export interface DeletedEntry {
  version: 1;
  id: string;
  kind: 'match' | 'clip';
  title: string;
  deletedAt: string;
  files: DeletedFile[];
  rows: Record<(typeof TABLES)[number], Row[]>;
}

export interface DeletedMediaItem {
  id: string;
  kind: 'match' | 'clip';
  matchId: string | null;
  clipIds: string[];
  game: string | null;
  title: string;
  result: string | null;
  startedAt: string | null;
  durationSec: number;
  sizeBytes: number;
  fileCount: number;
  markerCount: number;
  deletedAt: string;
  /** After this moment the files are removed for good. */
  expiresAt: string;
}

export interface DeletedFolder {
  id: string;
  dir: string;
  deletedAtMs: number;
  sizeBytes: number;
}

function deletedRoot(clipsDir: string): string {
  return path.join(path.resolve(clipsDir), '.zf_recycle', 'deleted');
}

export async function moveFile(from: string, to: string): Promise<void> {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    // The game folder can be a link to another drive.
    await fs.promises.copyFile(from, to);
    if (fs.statSync(to).size !== fs.statSync(from).size) {
      fs.rmSync(to, { force: true });
      throw err;
    }
    fs.unlinkSync(from);
  }
}

/** Why a video could not be moved, in the words of the player. `nothing` says what did not happen. */
export function moveFailure(err: unknown, nothing: string): { code: string; error: string } {
  const { code, syscall } = (err ?? {}) as NodeJS.ErrnoException;
  if (code === 'ENOSPC') return { code: 'drive_full', error: `The drive is full. ${nothing} Free some space and try again.` };
  if (code === 'ENOENT') return { code: 'file_missing', error: `The video or its folder is not there any more. ${nothing}` };
  if (code === 'EROFS' || ((code === 'EPERM' || code === 'EACCES') && (syscall === 'mkdir' || syscall === 'open'))) {
    return { code: 'no_access', error: `Windows does not let ZeroFrame write to the clips folder. ${nothing}` };
  }
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
    return { code: 'file_locked', error: `The file is in use. ${nothing} Close the programs that use it and try again.` };
  }
  return { code: 'move_failed', error: `The video could not be moved. ${nothing}` };
}

/** The library rows of matches and their clips, as they are now. */
export function snapshotRows(db: ZeroFrameDB, matchIds: string[], wholeMatch: boolean, clipIds: string[]): DeletedEntry['rows'] {
  const raw = ensureLabSchema(db);
  const marksFor = (ids: string[]): string => ids.map(() => '?').join(',') || "''";
  const marks = marksFor(clipIds);
  const all = (sql: string, ...args: string[]): Row[] => raw.prepare(sql).all(...args) as Row[];
  const whole = wholeMatch ? matchIds : [];
  const ofMatch = marksFor(whole);
  return {
    matches: matchIds.flatMap((id) => all('SELECT * FROM matches WHERE id = ?', id)),
    clips: all(`SELECT * FROM clips WHERE id IN (${marks})`, ...clipIds),
    markers: all(`SELECT * FROM markers WHERE clip_id IN (${marks}) OR match_id IN (${ofMatch})`, ...clipIds, ...whole),
    match_spans: all(`SELECT * FROM match_spans WHERE clip_id IN (${marks}) OR match_id IN (${ofMatch})`, ...clipIds, ...whole),
    favorites: all(`SELECT * FROM favorites WHERE clip_id IN (${marks})`, ...clipIds),
    shelf_dropped: all(`SELECT * FROM shelf_dropped WHERE clip_id IN (${marks})`, ...clipIds),
    reel_items: all(`SELECT * FROM reel_items WHERE clip_id IN (${marks})`, ...clipIds),
    lab_coach_annotations: all(`SELECT * FROM lab_coach_annotations WHERE clip_id IN (${marks})`, ...clipIds),
    lab_coach_tags: all(`SELECT * FROM lab_coach_tags WHERE clip_id IN (${marks})`, ...clipIds),
  };
}

/**
 * Moves the files of a match (or of one video) into `.zf_recycle/deleted/<id>` and writes the library rows next to
 * them. The caller removes the rows afterwards. Throws when a file cannot be moved; then everything is back in place.
 */
export async function moveToDeleted(
  db: ZeroFrameDB,
  clipsDir: string,
  input: {
    kind: 'match' | 'clip';
    matchId: string | null;
    /** The other matches cut from the same recording, when they are deleted together. */
    alsoMatchIds?: string[];
    title: string;
    clips: Array<{ id: string; file_path?: string | null }>;
  },
): Promise<{ id: string; movedClipIds: string[] }> {
  if (isLibraryReadOnly()) throw new Error('The library is read-only.');
  const nowMs = Date.now();
  const id = `del_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
  const dir = path.join(deletedRoot(clipsDir), id);
  const files: DeletedFile[] = [];
  for (const clip of input.clips) {
    if (!clip.file_path) continue;
    const from = path.resolve(clip.file_path);
    // Files outside the clips folder belong to the player: only the library entry goes.
    if (!isPathInsideRoot(path.resolve(clipsDir), from) || !fs.existsSync(from) || !fs.statSync(from).isFile()) continue;
    files.push({ clipId: clip.id, originalPath: from, storedName: `${files.length + 1}_${path.basename(from)}` });
  }
  const entry: DeletedEntry = {
    version: 1,
    id,
    kind: input.kind,
    title: input.title,
    deletedAt: new Date(nowMs).toISOString(),
    files,
    rows: snapshotRows(
      db,
      [...(input.matchId ? [input.matchId] : []), ...(input.alsoMatchIds ?? [])],
      input.kind === 'match',
      input.clips.map((c) => c.id),
    ),
  };
  const moved: DeletedFile[] = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, ENTRY_FILE), JSON.stringify(entry), 'utf8');
    for (const f of files) {
      await withMediaLock(f.originalPath, () => moveFile(f.originalPath, path.join(dir, f.storedName)));
      moved.push(f);
    }
  } catch (err) {
    let allBack = true;
    for (const f of moved) {
      const stored = path.join(dir, f.storedName);
      try {
        await moveFile(stored, f.originalPath);
      } catch {
        // The match stays in the library, so it plays from here and this folder must never be emptied.
        allBack = false;
        fs.writeFileSync(path.join(dir, IN_USE_FILE), '');
        db.updateClip(f.clipId, { file_path: stored });
      }
    }
    if (allBack) fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return { id, movedClipIds: moved.map((f) => f.clipId) };
}

function readEntry(dir: string): DeletedEntry | null {
  try {
    const entry = JSON.parse(fs.readFileSync(path.join(dir, ENTRY_FILE), 'utf8')) as DeletedEntry;
    return Array.isArray(entry?.files) && entry.rows ? entry : null;
  } catch {
    return null;
  }
}

/** Everything in the folder of deleted matches, oldest first. Other content of the recycle folder is never listed. */
export function listDeletedFolders(clipsDir: string): DeletedFolder[] {
  if (!clipsDir) return [];
  const root = deletedRoot(clipsDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: DeletedFolder[] = [];
  for (const ent of entries) {
    const stamp = ENTRY_ID_RE.exec(ent.name)?.[1];
    if (!stamp || !ent.isDirectory()) continue;
    const dir = path.join(root, ent.name);
    if (fs.existsSync(path.join(dir, IN_USE_FILE))) continue;
    let sizeBytes = 0;
    try {
      for (const name of fs.readdirSync(dir)) sizeBytes += fs.statSync(path.join(dir, name)).size;
    } catch {
      // counted as far as it can be read
    }
    out.push({ id: ent.name, dir, deletedAtMs: Number(stamp), sizeBytes });
  }
  return out.sort((a, b) => a.deletedAtMs - b.deletedAtMs);
}

/** Removes one deleted match for good. Returns the freed bytes, 0 when it is in use. */
export function removeDeletedFolder(clipsDir: string, id: string): number {
  if (isLibraryReadOnly()) return 0;
  const folder = listDeletedFolders(clipsDir).find((f) => f.id === id);
  if (!folder) return 0;
  try {
    fs.rmSync(folder.dir, { recursive: true, force: true });
    return folder.sizeBytes;
  } catch {
    return 0;
  }
}

/** Removes what was deleted more than 7 days ago. */
export function pruneDeletedMedia(clipsDir: string, nowMs = Date.now()): { deleted: number; freedBytes: number } {
  const out = { deleted: 0, freedBytes: 0 };
  if (isLibraryReadOnly()) return out;
  for (const f of listDeletedFolders(clipsDir)) {
    if (nowMs - f.deletedAtMs < DELETED_KEEP_DAYS * 86_400_000) continue;
    out.freedBytes += removeDeletedFolder(clipsDir, f.id);
    if (!fs.existsSync(f.dir)) out.deleted += 1;
  }
  return out;
}

/** Oldest first, until this many bytes are free: a running recording needs the space more than a deleted match. */
export function freeSpaceFromDeleted(clipsDir: string, neededBytes: number): number {
  let freed = 0;
  for (const f of listDeletedFolders(clipsDir)) {
    if (freed >= neededBytes) break;
    freed += removeDeletedFolder(clipsDir, f.id);
  }
  return freed;
}

/** The name of a deleted recording, for the question before it goes for good. */
export function deletedFolderTitle(folder: DeletedFolder): string {
  const entry = readEntry(folder.dir);
  return String(entry?.rows.matches[0]?.map_name ?? '').trim() || entry?.title || folder.id;
}

/** Newest first. */
export function listDeletedMedia(clipsDir: string, nowMs = Date.now()): DeletedMediaItem[] {
  const items: DeletedMediaItem[] = [];
  for (const f of listDeletedFolders(clipsDir).reverse()) {
    if (nowMs - f.deletedAtMs >= DELETED_KEEP_DAYS * 86_400_000) continue;
    const entry = readEntry(f.dir);
    if (!entry) continue;
    const match = entry.rows.matches[0];
    const clips = entry.rows.clips;
    items.push({
      id: f.id,
      kind: entry.kind,
      matchId: match ? String(match.id) : null,
      clipIds: clips.map((c) => String(c.id)),
      game: String(match?.game ?? clips[0]?.game ?? '') || null,
      title: entry.title,
      result: match?.result ? String(match.result) : null,
      startedAt: String((entry.kind === 'match' ? match?.started_at : clips[0]?.started_at ?? clips[0]?.created_at) ?? '') || null,
      durationSec: Number(entry.kind === 'match' ? (match?.duration_sec ?? 0) : (clips[0]?.duration_sec ?? 0)),
      sizeBytes: f.sizeBytes,
      fileCount: entry.files.length,
      markerCount: entry.rows.markers.length,
      deletedAt: new Date(f.deletedAtMs).toISOString(),
      expiresAt: new Date(f.deletedAtMs + DELETED_KEEP_DAYS * 86_400_000).toISOString(),
    });
  }
  return items;
}

export class RestoreError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Brings a deleted match or video back: files to their old place, library rows with marks, stars and spans. */
export async function restoreDeletedMedia(
  db: ZeroFrameDB,
  clipsDir: string,
  id: string,
): Promise<{ kind: 'match' | 'clip'; matchId: string | null; clipIds: string[]; filesRestored: number }> {
  const folder = ENTRY_ID_RE.test(id) ? listDeletedFolders(clipsDir).find((f) => f.id === id) : undefined;
  const entry = folder ? readEntry(folder.dir) : null;
  if (!folder || !entry) throw new RestoreError(404, 'not_found', 'This match is no longer in the deleted folder.');
  return restoreEntry(db, clipsDir, folder.dir, entry, 'the deleted folder');
}

/** The same for any folder that holds the videos next to such an entry. `place` names it for the player. */
export async function restoreEntry(
  db: ZeroFrameDB,
  clipsDir: string,
  dir: string,
  entry: DeletedEntry,
  place: string,
): Promise<{ kind: 'match' | 'clip'; matchId: string | null; clipIds: string[]; filesRestored: number }> {
  const folder = { dir };
  const raw = ensureLabSchema(db);
  // One half of a split recording: its video went with the other half.
  if (
    entry.kind === 'match' &&
    entry.rows.clips.length === 0 &&
    entry.rows.match_spans.length > 0 &&
    !entry.rows.match_spans.some((s) => raw.prepare('SELECT 1 FROM clips WHERE id = ?').get(s.clip_id ?? null))
  ) {
    throw new RestoreError(409, 'other_half_first', 'The video of this match was deleted with its other half. Bring that one back first.');
  }

  const root = path.resolve(clipsDir);
  const back: Array<{ stored: string; target: string; clipId: string }> = [];
  for (const f of entry.files) {
    const stored = path.join(folder.dir, path.basename(f.storedName));
    if (!fs.existsSync(stored)) throw new RestoreError(409, 'file_missing', `A video of this match is missing in ${place}.`);
    // The clips folder can have been changed since.
    const wanted = isPathInsideRoot(root, path.resolve(f.originalPath))
      ? path.resolve(f.originalPath)
      : path.join(root, path.basename(f.originalPath));
    const { dir: wantedDir, name, ext } = path.parse(wanted);
    let target = wanted;
    // After a crash in the middle of deleting, the entry of this very video is still in the library.
    const taken = (p: string): boolean => fs.existsSync(p) || (db.getClipByFilePath(p) ?? { id: f.clipId }).id !== f.clipId;
    for (let n = 1; taken(target); n += 1) {
      target = path.join(wantedDir, `${name}_restored${n > 1 ? n : ''}${ext}`);
    }
    back.push({ stored, target, clipId: f.clipId });
  }

  const moved: typeof back = [];
  const undo = async (): Promise<void> => {
    for (const f of moved) await moveFile(f.target, f.stored).catch(() => {});
  };
  try {
    for (const f of back) {
      fs.mkdirSync(path.dirname(f.target), { recursive: true });
      await moveFile(f.stored, f.target);
      moved.push(f);
    }
  } catch (err) {
    await undo();
    const { code, error } = moveFailure(err, 'Nothing was restored.');
    throw new RestoreError(409, code, error);
  }

  raw.exec('BEGIN');
  try {
    for (const table of TABLES) {
      const known = new Set((raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      for (const saved of entry.rows[table] ?? []) {
        const row: Row = { ...saved };
        if (table === 'clips') row.file_path = back.find((f) => f.clipId === row.id)?.target ?? row.file_path ?? '';
        if (row.session_id && !raw.prepare('SELECT 1 FROM sessions WHERE id = ?').get(row.session_id)) row.session_id = null;
        const cols = Object.keys(row).filter((c) => known.has(c));
        const insert = raw.prepare(
          `INSERT OR IGNORE INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        );
        try {
          insert.run(...cols.map((c) => row[c] ?? null));
        } catch (err) {
          // A mark or reel entry whose reel is gone is left out; the match and its videos must come back.
          if (table === 'matches' || table === 'clips') throw err;
        }
      }
    }
    for (const f of back) {
      if (!raw.prepare('UPDATE clips SET file_path = ? WHERE id = ?').run(f.target, f.clipId).changes) throw new Error('clip row missing');
    }
    raw.exec('COMMIT');
  } catch {
    raw.exec('ROLLBACK');
    await undo();
    throw new RestoreError(500, 'restore_failed', `The match could not be put back into the library. It stays in ${place}.`);
  }
  try {
    fs.rmSync(folder.dir, { recursive: true, force: true });
  } catch {
    // The match is back; the empty folder goes with the next cleanup.
  }

  const matchId = entry.rows.matches[0] ? String(entry.rows.matches[0].id) : null;
  if (entry.kind === 'clip' && matchId) db.refreshMatchAggregates(matchId);
  return { kind: entry.kind, matchId, clipIds: entry.rows.clips.map((c) => String(c.id)), filesRestored: moved.length };
}