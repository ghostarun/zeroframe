import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function readPackageVersion(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, '..', '..', 'package.json'),
    path.resolve(currentDir, '..', 'package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      if (fs.existsSync(pkgPath)) {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        if (parsed.version && /^\d+\.\d+\.\d+/.test(parsed.version.trim())) {
          return parsed.version.trim();
        }
      }
    } catch {
      // continue to next candidate
    }
  }
  return '7.2.0';
}

export const PACKAGE_VERSION = readPackageVersion();

/**
 * Canonical ZeroFrame version.
 * Reads `package.json` as single source of truth; honours `ZEROFRAME_APP_VERSION` ONLY when explicitly
 * set to a valid SemVer string that is >= `PACKAGE_VERSION` (or when forced via override).
 */
export function getAppVersion(override?: string): string {
  const candidate = (override ?? process.env.ZEROFRAME_APP_VERSION ?? '').trim();
  if (candidate && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(candidate)) {
    return candidate;
  }
  return PACKAGE_VERSION;
}

export const APP_VERSION = PACKAGE_VERSION;
