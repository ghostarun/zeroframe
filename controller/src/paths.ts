import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Central path & read-only library policy for ZeroFrame.
 * In Canary (`ZEROFRAME_CHANNEL=canary`), all generated outputs and caches are strictly
 * confined to `%LOCALAPPDATA%\ZeroFrame-Canary\{exports,cache}` and the user's real
 * `clipsDir` (`F:\CLIPS\Zeroframe`) is strictly READ-ONLY (zero writes, zero quota purges,
 * zero physical file deletes).
 */

export function isCanaryChannel(): boolean {
  return String(process.env.ZEROFRAME_CHANNEL ?? '').trim().toLowerCase() === 'canary';
}

export function isLibraryReadOnly(): boolean {
  return (
    isCanaryChannel() ||
    String(process.env.ZEROFRAME_LIBRARY_READONLY ?? '').trim() === '1' ||
    String(process.env.ZEROFRAME_LIBRARY_READONLY ?? '').trim().toLowerCase() === 'true'
  );
}

/** A folder can exist and still refuse files: Windows folder protection, a read-only drive, another user's folder. */
export function isFolderWritable(dir: string): boolean {
  const probe = path.join(dir, `.zeroframe-write-test-${process.pid}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, 'ok');
  } catch {
    return false;
  }
  fs.rm(probe, { force: true, maxRetries: 3 }, () => {});
  return true;
}

/** Root directory for all generated outputs (exports, death-court reels, montages, backups). */
export function getOutputRoot(clipsDir?: string | null): string {
  const override = String(process.env.ZEROFRAME_OUTPUT_ROOT ?? '').trim();
  if (override) {
    const resolved = path.resolve(override);
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch {
      /* caller handles */
    }
    return resolved;
  }
  if (clipsDir && clipsDir.trim()) {
    return path.resolve(clipsDir);
  }
  return os.tmpdir();
}

/** Folder of the shrunk matches, in the clips folder or in the folder the player chose for them. */
export const ARCHIVE_DIR_NAME = 'ZeroFrame Archive';

/** Folders of finished reels and archived matches inside the clips folder. Their videos are not recordings to import. */
export const GENERATED_VIDEO_DIRS: readonly string[] = ['match-reels', 'death-court', ARCHIVE_DIR_NAME.toLowerCase()];

/** Root directory for all derived caches (thumbnails, filmstrips, remuxes, proxies, death strips). */
export function getCacheRoot(clipsDir?: string | null): string {
  const override = String(process.env.ZEROFRAME_CACHE_ROOT ?? '').trim();
  if (override) {
    const resolved = path.resolve(override);
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch {
      /* caller handles */
    }
    return resolved;
  }
  return path.join(getOutputRoot(clipsDir), '.zeroframe-cache');
}
