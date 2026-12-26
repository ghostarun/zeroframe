import fs from 'node:fs';
import path from 'node:path';
import { findObsExecutablePath } from './diagnostics.js';

/** Where this PC's OBS keeps its settings: %APPDATA%, or its own folder when it is a portable copy. */
export function obsConfigDir(exePath: string | null = findObsExecutablePath()): string {
  if (exePath) {
    const root = path.resolve(path.dirname(exePath), '..', '..'); // <root>\bin\64bit\obs64.exe
    if (['portable_mode.txt', 'obs_portable_mode.txt', 'portable_mode'].some((f) => fs.existsSync(path.join(root, f)))) {
      return path.join(root, 'config', 'obs-studio');
    }
  }
  return path.join(process.env.APPDATA || '', 'obs-studio');
}
