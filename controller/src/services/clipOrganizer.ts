import fs from 'node:fs';
import path from 'node:path';
import { isLibraryReadOnly } from '../paths.js';

const KNOWN_FOLDERS: Record<string, string> = {
  overwatch2: 'Overwatch 2',
  overwatch: 'Overwatch 2',
  valorant: 'VALORANT',
  the_finals: 'THE FINALS',
  thefinals: 'THE FINALS',
  universal: 'Desktop',
  desktop: 'Desktop',
};

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Maps a game id or custom app name to a clean, filesystem-safe folder title. */
export function sanitizeFolderName(gameName: string): string {
  const raw = String(gameName ?? '').trim();
  const known = KNOWN_FOLDERS[raw.toLowerCase().replace(/[\s-]+/g, '_')];
  if (known) return known;
  let clean = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!clean) return 'Desktop';
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(clean)) clean = `${clean}_`;
  return clean.slice(0, 80);
}

function fileSafe(name: string): string {
  return name.replace(/\s+/g, '_');
}

function stamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

export function buildOrganizedClipPath(
  clipsDir: string,
  opts: { game: string; mode?: string; timestamp?: Date; ext?: string },
): string {
  const folder = sanitizeFolderName(opts.game);
  const modeRaw = String(opts.mode ?? 'Clip').trim();
  const mode = fileSafe(sanitizeFolderName(modeRaw || 'Clip')) || 'Clip';
  const modeName = modeRaw ? mode.charAt(0).toUpperCase() + mode.slice(1) : 'Clip';
  let ext = opts.ext ?? '.mkv';
  if (ext && !ext.startsWith('.')) ext = `.${ext}`;
  const ts = opts.timestamp && !Number.isNaN(opts.timestamp.getTime()) ? opts.timestamp : new Date();
  const file = `${stamp(ts)}_${fileSafe(folder)}_${modeName}${ext}`;
  return path.join(clipsDir, folder, file);
}

/** First free `<clipsDir>/<Game>/<name>[-n].<ext>`, or null when the file already sits there / nothing is free. */
function pickTarget(filePath: string, clipsDir: string, opts: { game: string; mode?: string; timestamp?: Date }): string | null {
  const target = buildOrganizedClipPath(clipsDir, { ...opts, ext: path.extname(filePath) || '.mkv' });
  if (path.resolve(target).toLowerCase() === path.resolve(filePath).toLowerCase()) return null;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const parsed = path.parse(target);
  let candidate = target;
  for (let n = 2; fs.existsSync(candidate); n++) {
    if (n > 999) return null;
    candidate = path.join(parsed.dir, `${parsed.name}-${n}${parsed.ext}`);
  }
  return candidate;
}

/**
 * Moves a finalized clip into `<clipsDir>/<Game>/`; returns the new path, or the original on any failure/read-only.
 * Never copies between drives: a multi-GB synchronous copy froze the whole controller (detection included).
 * Callers retry with `organizeSavedClipFileAsync`, which can.
 */
export function organizeSavedClipFile(
  filePath: string,
  clipsDir: string,
  opts: { game: string; mode?: string; timestamp?: Date },
): string {
  try {
    if (!filePath || !clipsDir || isLibraryReadOnly() || !fs.existsSync(filePath)) return filePath;
    const candidate = pickTarget(filePath, clipsDir, opts);
    if (!candidate) return filePath;
    try {
      fs.renameSync(filePath, candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? '';
      const expected = code === 'EBUSY' || code === 'EPERM' || code === 'EXDEV';
      const msg = expected
        ? `${path.basename(filePath)} ${code === 'EXDEV' ? 'is on another drive' : 'still in use (OBS finishing the file)'}; will move it in the background`
        : `Could not move ${path.basename(filePath)} into ${path.basename(path.dirname(candidate))}\\: ${code} ${(err as Error)?.message ?? err}`;
      (expected ? console.log : console.warn)(`[ZeroFrame][ClipOrganizer] ${msg}`);
      return filePath;
    }
    return candidate;
  } catch (err) {
    console.warn(`[ZeroFrame][ClipOrganizer] Organize failed for ${path.basename(filePath)}: ${(err as Error)?.message ?? err}`);
    return filePath;
  }
}

/** Same as `organizeSavedClipFile` without blocking, including a safe copy when the target is on another drive. */
export async function organizeSavedClipFileAsync(
  filePath: string,
  clipsDir: string,
  opts: { game: string; mode?: string; timestamp?: Date },
): Promise<string> {
  let partial: string | null = null;
  try {
    if (!filePath || !clipsDir || isLibraryReadOnly() || !fs.existsSync(filePath)) return filePath;
    const candidate = pickTarget(filePath, clipsDir, opts);
    if (!candidate) return filePath;
    try {
      await fs.promises.rename(filePath, candidate);
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') return filePath;
    }
    // Copy next to the final name first, so a crash or full disk never leaves a half file in the library.
    partial = path.join(path.dirname(candidate), `.zf_move_${process.pid}_${path.basename(candidate)}.tmp`);
    const before = await fs.promises.stat(filePath);
    await fs.promises.copyFile(filePath, partial);
    const [after, copied] = await Promise.all([fs.promises.stat(filePath), fs.promises.stat(partial)]);
    if (after.size !== before.size || copied.size !== before.size) {
      throw new Error('the file changed while it was being copied');
    }
    await fs.promises.rename(partial, candidate);
    partial = null;
    await fs.promises.unlink(filePath).catch(() => {});
    return candidate;
  } catch (err) {
    if (partial) await fs.promises.unlink(partial).catch(() => {});
    console.warn(`[ZeroFrame][ClipOrganizer] Could not move ${path.basename(filePath)}: ${(err as Error)?.message ?? err}`);
    return filePath;
  }
}
