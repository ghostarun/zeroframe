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

/** Moves a finalized clip into `<clipsDir>/<Game>/`; returns the new path, or the original on any failure/read-only. */
export function organizeSavedClipFile(
  filePath: string,
  clipsDir: string,
  opts: { game: string; mode?: string; timestamp?: Date },
): string {
  try {
    if (!filePath || !clipsDir || isLibraryReadOnly() || !fs.existsSync(filePath)) return filePath;
    const target = buildOrganizedClipPath(clipsDir, {
      ...opts,
      ext: path.extname(filePath) || '.mkv',
    });
    if (path.resolve(target).toLowerCase() === path.resolve(filePath).toLowerCase()) return filePath;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const parsed = path.parse(target);
    let candidate = target;
    for (let n = 2; fs.existsSync(candidate); n++) {
      if (n > 999) return filePath;
      candidate = path.join(parsed.dir, `${parsed.name}-${n}${parsed.ext}`);
    }
    try {
      fs.renameSync(filePath, candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') {
        const code = (err as NodeJS.ErrnoException)?.code ?? '';
        const msg =
          code === 'EBUSY' || code === 'EPERM'
            ? `${path.basename(filePath)} still in use (OBS finishing the file); will retry`
            : `Could not move ${path.basename(filePath)} into ${path.basename(path.dirname(candidate))}\\: ${code} ${(err as Error)?.message ?? err}`;
        (code === 'EBUSY' || code === 'EPERM' ? console.log : console.warn)(`[ZeroFrame][ClipOrganizer] ${msg}`);
        return filePath;
      }
      fs.copyFileSync(filePath, candidate, fs.constants.COPYFILE_EXCL);
      fs.unlinkSync(filePath);
    }
    return candidate;
  } catch (err) {
    console.warn(`[ZeroFrame][ClipOrganizer] Organize failed for ${path.basename(filePath)}: ${(err as Error)?.message ?? err}`);
    return filePath;
  }
}
