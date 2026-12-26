import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ResolvedBinary {
  command: string;
  resolvedPath: string | null;
  bundled: boolean;
  available: boolean;
}

export interface PythonRuntimeInfo {
  available: boolean;
  command: string | null;
  version: string | null;
}

function getPortableBaseDirs(): string[] {
  const dirs: string[] = [];
  if (process.env.ZEROFRAME_PORTABLE_ROOT) {
    dirs.push(process.env.ZEROFRAME_PORTABLE_ROOT);
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  // Packaged layout: <root>/app/controller/dist/src/services -> <root> is 5 levels up
  dirs.push(path.resolve(currentDir, '..', '..', '..', '..', '..'));
  // Dev layout: <repo>/zeroframe/controller/dist/src/services -> <repo>/release/ZeroFrame is sibling
  dirs.push(path.resolve(currentDir, '..', '..', '..', '..'));
  return [...new Set(dirs)];
}

function findOnPath(name: string): string | null {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [name], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s && fs.existsSync(s));
    return first ?? null;
  } catch {
    return null;
  }
}

export function resolveFfmpegTool(tool: 'ffmpeg' | 'ffprobe'): ResolvedBinary {
  const exeName = process.platform === 'win32' ? `${tool}.exe` : tool;
  const envKey = tool === 'ffmpeg' ? 'ZEROFRAME_FFMPEG_BIN' : 'ZEROFRAME_FFPROBE_BIN';
  const envBin = process.env[envKey];
  if (envBin && fs.existsSync(envBin)) {
    return { command: envBin, resolvedPath: envBin, bundled: true, available: true };
  }

  const envDir = process.env.ZEROFRAME_FFMPEG_DIR;
  if (envDir) {
    const cand = path.join(envDir, exeName);
    if (fs.existsSync(cand)) {
      return { command: cand, resolvedPath: cand, bundled: true, available: true };
    }
  }

  for (const base of getPortableBaseDirs()) {
    const cand = path.join(base, 'runtime', 'ffmpeg', exeName);
    if (fs.existsSync(cand)) {
      return { command: cand, resolvedPath: cand, bundled: true, available: true };
    }
  }

  const onPath = findOnPath(tool);
  if (onPath) {
    return { command: onPath, resolvedPath: onPath, bundled: false, available: true };
  }

  return { command: tool, resolvedPath: null, bundled: false, available: false };
}

export function resolveFfmpegBinary(): string {
  return resolveFfmpegTool('ffmpeg').command;
}

export function resolveFfprobeBinary(): string {
  return resolveFfmpegTool('ffprobe').command;
}

let cachedPython: { checkedAt: number; info: PythonRuntimeInfo } | null = null;

const PYTHON_CANDIDATES: ReadonlyArray<{ cmd: string; args: string[] }> =
  process.platform === 'win32'
    ? [
        { cmd: 'python', args: ['--version'] },
        { cmd: 'py', args: ['-3', '--version'] },
      ]
    : [
        { cmd: 'python3', args: ['--version'] },
        { cmd: 'python', args: ['--version'] },
      ];

/**
 * The same answer for Studio, which asks about once a minute: the controller goes on while Python starts, and with
 * `lastKnownOnly` (a game is open) nothing is started at all.
 */
export async function readPythonRuntime(opts: { forceRefresh?: boolean; lastKnownOnly?: boolean } = {}): Promise<PythonRuntimeInfo> {
  const now = Date.now();
  if (cachedPython && (opts.lastKnownOnly || (!opts.forceRefresh && now - cachedPython.checkedAt < 60_000))) return cachedPython.info;
  let info: PythonRuntimeInfo = { available: false, command: null, version: null };
  if (opts.lastKnownOnly) return info;
  for (const { cmd, args } of PYTHON_CANDIDATES) {
    const version = await new Promise<string>((resolve) => {
      execFile(cmd, args, { timeout: 2000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout).trim()));
    });
    if (!/^Python\s+3\./i.test(version)) continue;
    info = { available: true, command: cmd, version };
    break;
  }
  cachedPython = { checkedAt: now, info };
  return info;
}

/**
 * Safely checks whether a real Python 3 interpreter is installed.
 * Avoids false positives from Windows' Microsoft Store stub (`WindowsApps\python.exe`)
 * by verifying `--version` exits 0 and prints `Python 3.`.
 */
export function detectPythonRuntime(forceRefresh = false): PythonRuntimeInfo {
  const now = Date.now();
  if (!forceRefresh && cachedPython && now - cachedPython.checkedAt < 60_000) {
    return cachedPython.info;
  }

  for (const cand of PYTHON_CANDIDATES) {
    try {
      const out = execFileSync(cand.cmd, cand.args, {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (/^Python\s+3\./i.test(out)) {
        const info: PythonRuntimeInfo = {
          available: true,
          command: cand.cmd,
          version: out,
        };
        cachedPython = { checkedAt: now, info };
        return info;
      }
    } catch {
      // ignore missing/stubbed python
    }
  }

  const info: PythonRuntimeInfo = { available: false, command: null, version: null };
  cachedPython = { checkedAt: now, info };
  return info;
}
