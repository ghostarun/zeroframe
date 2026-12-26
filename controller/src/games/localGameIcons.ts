/**
 * Local Game Icon Extraction — pulls the real application icon out of the user's own installed game `.exe`.
 *
 * Strictly local-only:
 * - Icons are NEVER bundled in the repo (publisher artwork stays on the user's PC).
 * - Icons are NEVER uploaded to the Squad Hub or any remote service; they are served only by the
 *   loopback-guarded core controller (`GET /api/games/icon/:gameId`).
 * - Extracted PNGs are cached in a private per-user directory.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type IconGameId = 'overwatch2' | 'valorant' | 'the_finals';

export const ICON_GAME_IDS: readonly IconGameId[] = Object.freeze(['overwatch2', 'valorant', 'the_finals']);

export function isIconGameId(value: unknown): value is IconGameId {
  return typeof value === 'string' && (ICON_GAME_IDS as readonly string[]).includes(value);
}

interface LocalGameExeSpec {
  /** Executable file names (first match wins). */
  exeNames: string[];
  /** Process names (without .exe) to probe for a running instance's path. */
  processNames: string[];
  /** Paths relative to a Steam library root (the folder containing `steamapps`). */
  steamRelative: string[];
  /** Paths relative to a drive root (`C:\`), covering Battle.net / Riot / custom installs. */
  driveRelative: string[];
}

export const LOCAL_GAME_EXES: Readonly<Record<IconGameId, LocalGameExeSpec>> = Object.freeze({
  overwatch2: {
    exeNames: ['Overwatch.exe'],
    processNames: ['Overwatch'],
    steamRelative: ['steamapps\\common\\Overwatch\\Overwatch.exe'],
    driveRelative: [
      'Program Files (x86)\\Overwatch\\_retail_\\Overwatch.exe',
      'Program Files\\Overwatch\\_retail_\\Overwatch.exe',
      'Overwatch\\_retail_\\Overwatch.exe',
      'Games\\Overwatch\\_retail_\\Overwatch.exe',
      'Battle.net\\Overwatch\\_retail_\\Overwatch.exe',
      'Program Files (x86)\\Battle.net\\Overwatch\\_retail_\\Overwatch.exe',
    ],
  },
  valorant: {
    exeNames: ['VALORANT-Win64-Shipping.exe', 'VALORANT.exe'],
    processNames: ['VALORANT-Win64-Shipping', 'VALORANT'],
    steamRelative: [],
    driveRelative: [
      'Riot Games\\VALORANT\\live\\ShooterGame\\Binaries\\Win64\\VALORANT-Win64-Shipping.exe',
      'Riot Games\\VALORANT\\live\\VALORANT.exe',
      'Program Files\\Riot Games\\VALORANT\\live\\ShooterGame\\Binaries\\Win64\\VALORANT-Win64-Shipping.exe',
      'Program Files\\Riot Games\\VALORANT\\live\\VALORANT.exe',
      'Games\\Riot Games\\VALORANT\\live\\ShooterGame\\Binaries\\Win64\\VALORANT-Win64-Shipping.exe',
      'Games\\Riot Games\\VALORANT\\live\\VALORANT.exe',
    ],
  },
  the_finals: {
    exeNames: ['Discovery.exe'],
    processNames: ['Discovery'],
    steamRelative: ['steamapps\\common\\The Finals\\Discovery.exe'],
    driveRelative: [],
  },
});

/** Asked only when Windows does not name its drives. */
const FALLBACK_DRIVES = ['C:\\', 'D:\\', 'E:\\', 'F:\\', 'G:\\'];

let localDrives: Promise<string[]> | null = null;

/** The drives in this PC. Network drives are left out: one that is offline would hold everything up for many seconds. */
export function listLocalDrives(): Promise<string[]> {
  localDrives ??= runPowerShell(
    "[IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 'Fixed' } | ForEach-Object { $_.Name }",
    {},
    8_000,
  )
    .then((out) => out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[A-Z]:\\$/i.test(l)))
    .catch(() => [])
    .then((found) => (found.length > 0 ? found : FALLBACK_DRIVES));
  return localDrives;
}

const DEFAULT_STEAM_ROOTS_RELATIVE = [
  'Program Files (x86)\\Steam',
  'Program Files\\Steam',
  'Steam',
  'SteamLibrary',
  'Games\\Steam',
  'Games\\SteamLibrary',
];

function fileExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirExists(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Parses `"path"  "X:\\SteamLibrary"` entries out of a Steam `libraryfolders.vdf`. */
export function parseSteamLibraryFoldersVdf(text: string): string[] {
  const out: string[] = [];
  const re = /"path"\s+"([^"]+)"/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push(m[1]!.replace(/\\\\/g, '\\'));
  }
  return out;
}

/** All Steam library roots discoverable via common Steam install locations and their `libraryfolders.vdf`. */
export function discoverSteamLibraryRoots(drives: string[] = FALLBACK_DRIVES): string[] {
  const roots = new Set<string>();
  const steamInstalls: string[] = [];
  for (const drive of drives) {
    for (const rel of DEFAULT_STEAM_ROOTS_RELATIVE) {
      const root = path.win32.join(drive, rel);
      if (dirExists(path.win32.join(root, 'steamapps'))) {
        roots.add(root);
        steamInstalls.push(root);
      }
    }
  }
  for (const install of steamInstalls) {
    for (const vdf of [
      path.win32.join(install, 'steamapps', 'libraryfolders.vdf'),
      path.win32.join(install, 'config', 'libraryfolders.vdf'),
    ]) {
      try {
        for (const lib of parseSteamLibraryFoldersVdf(fs.readFileSync(vdf, 'utf8'))) {
          if (dirExists(lib)) roots.add(lib);
        }
      } catch {
        // missing / unreadable vdf
      }
    }
  }
  return [...roots];
}

function runPowerShell(script: string, env: Record<string, string>, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env: { ...process.env, ...env }, timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout ?? ''));
      },
    );
  });
}

async function findRunningProcessExe(spec: LocalGameExeSpec): Promise<string | null> {
  if (process.platform !== 'win32' || spec.processNames.length === 0) return null;
  try {
    const stdout = await runPowerShell(
      "$ErrorActionPreference='SilentlyContinue'; $names = $env:ZF_PROC_NAMES -split ','; " +
        'Get-Process -Name $names | Where-Object { $_.Path } | Select-Object -First 1 -ExpandProperty Path',
      { ZF_PROC_NAMES: spec.processNames.join(',') },
      8_000,
    );
    const p = stdout.trim().split(/\r?\n/)[0]?.trim();
    return p && fileExists(p) ? p : null;
  } catch {
    return null;
  }
}

/** Locates the installed `.exe` for a game (fixed install paths, Steam libraries, then running processes). */
export async function findLocalGameExe(gameId: IconGameId): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  const spec = LOCAL_GAME_EXES[gameId];

  const drives = await listLocalDrives();
  for (const drive of drives) {
    for (const rel of spec.driveRelative) {
      const p = path.win32.join(drive, rel);
      if (fileExists(p)) return p;
    }
  }
  if (spec.steamRelative.length > 0) {
    for (const root of discoverSteamLibraryRoots(drives)) {
      for (const rel of spec.steamRelative) {
        const p = path.win32.join(root, rel);
        if (fileExists(p)) return p;
      }
    }
  }
  return findRunningProcessExe(spec);
}

const ICON_EXTRACT_SCRIPT =
  "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Drawing; " +
  '$exe = $env:ZF_ICON_EXE; $outPng = $env:ZF_ICON_OUT; ' +
  '$icon = [System.Drawing.Icon]::ExtractAssociatedIcon($exe); ' +
  '$bmp = $icon.ToBitmap(); ' +
  '$bmp.Save($outPng, [System.Drawing.Imaging.ImageFormat]::Png); ' +
  '$bmp.Dispose(); $icon.Dispose()';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readValidPng(p: string): Buffer | null {
  try {
    const buf = fs.readFileSync(p);
    return buf.length > PNG_SIGNATURE.length && buf.subarray(0, 8).equals(PNG_SIGNATURE) ? buf : null;
  } catch {
    return null;
  }
}

const NOT_INSTALLED_TTL_MS = 10 * 60 * 1000;
const notInstalledUntil = new Map<string, number>();
const inFlight = new Map<string, Promise<Buffer | null>>();

/** Test hook: forget negative-lookup memo. */
export function resetLocalGameIconMemo(): void {
  notInstalledUntil.clear();
}

/**
 * Returns the PNG icon of the locally installed game, extracting (via PowerShell System.Drawing) and caching it in
 * `cacheDir` on first use. Returns `null` when the game is unknown or not installed on this PC.
 * `cachedOnly` (a game is open): starts no program, only gives an icon that was read before.
 */
export async function extractLocalGameIconPng(gameId: string, cacheDir: string, cachedOnly = false): Promise<Buffer | null> {
  if (!isIconGameId(gameId)) return null;
  const cachedPath = path.join(cacheDir, `${gameId}.png`);
  const cached = readValidPng(cachedPath);
  if (cached || cachedOnly) return cached;

  const memoKey = `${cacheDir}|${gameId}`;
  const negUntil = notInstalledUntil.get(memoKey);
  if (negUntil && negUntil > Date.now()) return null;

  const pending = inFlight.get(memoKey);
  if (pending) return pending;

  const job = (async (): Promise<Buffer | null> => {
    const exe = await findLocalGameExe(gameId);
    if (!exe) {
      notInstalledUntil.set(memoKey, Date.now() + NOT_INSTALLED_TTL_MS);
      return null;
    }
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmpOut = path.join(cacheDir, `${gameId}.${process.pid}.${Date.now()}.tmp.png`);
    try {
      await runPowerShell(ICON_EXTRACT_SCRIPT, { ZF_ICON_EXE: exe, ZF_ICON_OUT: tmpOut });
      const png = readValidPng(tmpOut);
      if (!png) return null;
      fs.renameSync(tmpOut, cachedPath);
      return png;
    } catch {
      return null;
    } finally {
      try {
        fs.rmSync(tmpOut, { force: true });
      } catch {
        // ignore
      }
    }
  })();

  inFlight.set(memoKey, job);
  try {
    return await job;
  } finally {
    inFlight.delete(memoKey);
  }
}
