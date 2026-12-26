import fs from 'node:fs';
import path from 'node:path';

const RECORDING_EXTS = new Set(['.mkv', '.mp4', '.mov']);

export interface RecordingFile {
  path: string;
  /** Creation time = when OBS opened the file = when its footage starts. */
  startedAtMs: number;
  /** Last write = when its footage ends (or "still being written"). */
  finishedAtMs: number;
  sizeBytes: number;
}

/**
 * v9.0.0: recordings OBS wrote straight into `dir` since `sinceMs`, oldest first. Used to pick up files whose
 * "finished" event ZeroFrame never saw (OBS crash, controller restart, dropped WebSocket). Replay-buffer saves
 * and temp files are skipped; sub-folders are ignored because ZeroFrame's own organized clips live there.
 *
 * Ordering and filtering use the CREATION time: at a 5-minute split OBS opens the next file before it closes the
 * previous one, so "last modified" can point at the finished file instead of the running one.
 */
export function listRecordingFiles(dir: string, sinceMs = 0): RecordingFile[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ file: RecordingFile; writtenAtMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!RECORDING_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
    if (/^replay/i.test(entry.name) || /\.tmp\./i.test(entry.name) || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    try {
      const st = fs.statSync(full);
      const startedAtMs = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
      if (startedAtMs < sinceMs) continue;
      out.push({
        file: {
          path: full,
          startedAtMs,
          finishedAtMs: Math.max(startedAtMs, st.mtimeMs),
          sizeBytes: st.size,
        },
        writtenAtMs: st.mtimeMs,
      });
    } catch {
      // unreadable or just deleted
    }
  }
  // Same creation instant: the file written last is the running one.
  return out
    .sort(
      (a, b) =>
        a.file.startedAtMs - b.file.startedAtMs ||
        a.writtenAtMs - b.writtenAtMs ||
        a.file.path.localeCompare(b.file.path),
    )
    .map((o) => o.file);
}

/** Case- and separator-insensitive path comparison (OBS reports `F:/CLIPS/x.mkv`, Node `F:\CLIPS\x.mkv`). */
export function samePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return normalizePathKey(a) === normalizePathKey(b);
}

export function normalizePathKey(p: string): string {
  const n = path.normalize(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}
