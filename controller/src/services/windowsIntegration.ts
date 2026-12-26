// Windows Integration: Start with Windows (HKCU Run key), Start Menu + Desktop shortcuts, Auto-Start with Games.
// Every OS touch goes through injectable hooks so unit tests never write the real Registry or real shortcuts.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Exact JSON contract of GET/POST /api/system/windows-integration.
 * Studio's `WindowsIntegrationStatus` (studio/src/api.ts) mirrors these keys 1:1 — keep them in sync
 * (asserted in controller/test/windows-and-fps-ai.test.ts).
 */
export type WindowsIntegrationStatus = {
  platform: string;
  /** False off Windows: OS toggles are refused (autoStartWithGames still persists). */
  supported: boolean;
  exePath: string;
  startWithWindows: boolean;
  startMenuShortcut: boolean;
  desktopShortcut: boolean;
  autoStartWithGames: boolean;
  startMenuShortcutPath: string | null;
  desktopShortcutPath: string | null;
};

export type WindowsIntegrationPatch = {
  startWithWindows?: boolean;
  startMenuShortcut?: boolean;
  desktopShortcut?: boolean;
  autoStartWithGames?: boolean;
};

export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const RUN_VALUE_NAME = 'ZeroFrame';
export const SHORTCUT_FILE_NAME = 'ZeroFrame.lnk';
export const STATE_FILE_NAME = 'windows-integration.json';

export interface ShortcutSpec {
  lnkPath: string;
  targetPath: string;
  workingDirectory: string;
  description: string;
}

export interface WindowsIntegrationHooks {
  platform: string;
  exePath: string;
  stateDir: string;
  env: { APPDATA?: string; USERPROFILE?: string };
  fileExists(p: string): boolean;
  readFile(p: string): string | null;
  writeFile(p: string, data: string): void;
  removeFile(p: string): void;
  /** Returns the registry value data, or null when the value is absent. */
  regQueryRun(name: string): Promise<string | null>;
  regSetRun(name: string, data: string): Promise<void>;
  regDeleteRun(name: string): Promise<void>;
  createShortcut(spec: ShortcutSpec): Promise<void>;
  /**
   * Real Desktop folder (honors OneDrive / redirected Desktop, e.g. E:\OneDrive\Desktop).
   * Optional: when absent or it yields nothing, falls back to %USERPROFILE%\Desktop.
   */
  resolveDesktopDir?(): Promise<string | null>;
}

export class WindowsIntegrationError extends Error {
  constructor(
    message: string,
    public readonly status: WindowsIntegrationStatus,
    public readonly failures: Array<{ toggle: keyof WindowsIntegrationPatch; error: string }>,
  ) {
    super(message);
    this.name = 'WindowsIntegrationError';
  }
}

function execFileText(file: string, args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      file,
      args,
      { windowsHide: true, timeout: opts.timeoutMs ?? 8000, env: opts.env ?? process.env, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code: number }).code) : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      },
    );
  });
}

/** Resolve the launcher to register: explicit env override, packaged ZeroFrame.exe up to 4 levels above node, else node itself. */
export function resolveDefaultExePath(): string {
  if (process.env.ZEROFRAME_EXE_PATH) return process.env.ZEROFRAME_EXE_PATH;
  let dir = path.dirname(process.execPath);
  for (let i = 0; i < 4; i++) {
    const candidate = path.join(dir, 'ZeroFrame.exe');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.execPath;
}

/** Real hooks: reg.exe for the HKCU Run value and WScript.Shell (via PowerShell, paths passed as env vars) for .lnk files. */
export function createDefaultWindowsIntegrationHooks(stateDir: string, exePath = resolveDefaultExePath()): WindowsIntegrationHooks {
  return {
    platform: process.platform,
    exePath,
    stateDir,
    env: { APPDATA: process.env.APPDATA, USERPROFILE: process.env.USERPROFILE },
    fileExists: (p) => fs.existsSync(p),
    readFile: (p) => {
      try {
        return fs.readFileSync(p, 'utf8');
      } catch {
        return null;
      }
    },
    writeFile: (p, data) => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, data, 'utf8');
    },
    removeFile: (p) => {
      fs.rmSync(p, { force: true });
    },
    regQueryRun: async (name) => {
      const r = await execFileText('reg.exe', ['query', RUN_KEY, '/v', name]);
      if (r.code !== 0) return null;
      const line = r.stdout.split(/\r?\n/).find((l) => l.trim().startsWith(name));
      if (!line) return null;
      const m = line.match(/REG_(?:EXPAND_)?SZ\s+(.*)$/);
      return m ? m[1].trim() : '';
    },
    regSetRun: async (name, data) => {
      const r = await execFileText('reg.exe', ['add', RUN_KEY, '/v', name, '/t', 'REG_SZ', '/d', data, '/f']);
      if (r.code !== 0) throw new Error(`reg add failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
    },
    regDeleteRun: async (name) => {
      const r = await execFileText('reg.exe', ['delete', RUN_KEY, '/v', name, '/f']);
      // exit 1 when the value is already gone is fine
      if (r.code !== 0 && !/unable to find|cannot find/i.test(r.stderr)) {
        throw new Error(`reg delete failed: ${r.stderr.trim() || `exit ${r.code}`}`);
      }
    },
    createShortcut: async (spec) => {
      fs.mkdirSync(path.dirname(spec.lnkPath), { recursive: true });
      const script =
        '$ErrorActionPreference="Stop";$w=New-Object -ComObject WScript.Shell;' +
        '$s=$w.CreateShortcut($env:ZF_LNK);$s.TargetPath=$env:ZF_TARGET;' +
        '$s.WorkingDirectory=$env:ZF_WORKDIR;$s.Description=$env:ZF_DESC;$s.IconLocation=$env:ZF_TARGET+",0";$s.Save()';
      const r = await execFileText(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        {
          env: {
            ...process.env,
            ZF_LNK: spec.lnkPath,
            ZF_TARGET: spec.targetPath,
            ZF_WORKDIR: spec.workingDirectory,
            ZF_DESC: spec.description,
          },
        },
      );
      if (r.code !== 0) throw new Error(`shortcut creation failed: ${r.stderr.trim() || `exit ${r.code}`}`);
    },
    resolveDesktopDir: async () => {
      if (process.platform !== 'win32') return null;
      const r = await execFileText(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', "[Environment]::GetFolderPath('Desktop')"],
        { timeoutMs: 6000 },
      );
      const dir = r.stdout.trim().split(/\r?\n/).pop()?.trim() ?? '';
      return r.code === 0 && dir ? dir : null;
    },
  };
}

export class WindowsIntegrationService {
  private desktopDirCache: string | null = null;
  private desktopDirResolved = false;

  constructor(private readonly hooks: WindowsIntegrationHooks) {}

  get startMenuShortcutPath(): string {
    const appData = this.hooks.env.APPDATA ?? '';
    return path.win32.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', SHORTCUT_FILE_NAME);
  }

  /** Fallback Desktop shortcut path (%USERPROFILE%\Desktop) — use resolveDesktopShortcutPath() for the real one. */
  get desktopShortcutPath(): string {
    const profile = this.hooks.env.USERPROFILE ?? '';
    return path.win32.join(profile, 'Desktop', SHORTCUT_FILE_NAME);
  }

  /** Real Desktop folder (OneDrive-aware), resolved once and cached; null when it cannot be located. */
  async resolveDesktopDir(): Promise<string | null> {
    if (!this.desktopDirResolved) {
      let dir: string | null = null;
      if (this.hooks.resolveDesktopDir) {
        try {
          dir = (await this.hooks.resolveDesktopDir())?.trim() || null;
        } catch {
          dir = null;
        }
      }
      if (!dir && this.hooks.env.USERPROFILE) dir = path.win32.join(this.hooks.env.USERPROFILE, 'Desktop');
      this.desktopDirCache = dir;
      this.desktopDirResolved = true;
    }
    return this.desktopDirCache;
  }

  async resolveDesktopShortcutPath(): Promise<string | null> {
    const dir = await this.resolveDesktopDir();
    return dir ? path.win32.join(dir, SHORTCUT_FILE_NAME) : null;
  }

  get stateFilePath(): string {
    return path.join(this.hooks.stateDir, STATE_FILE_NAME);
  }

  private get isWindows(): boolean {
    return this.hooks.platform === 'win32';
  }

  private readPersisted(): { autoStartWithGames: boolean } {
    const raw = this.hooks.readFile(this.stateFilePath);
    if (!raw) return { autoStartWithGames: false };
    try {
      const parsed = JSON.parse(raw) as { autoStartWithGames?: unknown };
      return { autoStartWithGames: parsed.autoStartWithGames === true };
    } catch {
      return { autoStartWithGames: false };
    }
  }

  private writePersisted(state: { autoStartWithGames: boolean }): void {
    this.hooks.writeFile(
      this.stateFilePath,
      JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2),
    );
  }

  private runValueData(): string {
    return `"${this.hooks.exePath}" --tray`;
  }

  async getStatus(): Promise<WindowsIntegrationStatus> {
    const persisted = this.readPersisted();
    let startWithWindows = false;
    let startMenuShortcut = false;
    let desktopShortcut = false;
    let startMenuShortcutPath: string | null = null;
    let desktopShortcutPath: string | null = null;
    if (this.isWindows) {
      try {
        startWithWindows = (await this.hooks.regQueryRun(RUN_VALUE_NAME)) !== null;
      } catch {
        startWithWindows = false;
      }
      startMenuShortcutPath = this.hooks.env.APPDATA ? this.startMenuShortcutPath : null;
      desktopShortcutPath = await this.resolveDesktopShortcutPath();
      startMenuShortcut = startMenuShortcutPath !== null && this.hooks.fileExists(startMenuShortcutPath);
      desktopShortcut =
        (desktopShortcutPath !== null && this.hooks.fileExists(desktopShortcutPath)) ||
        // legacy shortcut created before the OneDrive-aware resolver
        (Boolean(this.hooks.env.USERPROFILE) && this.hooks.fileExists(this.desktopShortcutPath));
    }
    return {
      platform: this.hooks.platform,
      supported: this.isWindows,
      exePath: this.hooks.exePath,
      startWithWindows,
      startMenuShortcut,
      desktopShortcut,
      autoStartWithGames: persisted.autoStartWithGames,
      startMenuShortcutPath,
      desktopShortcutPath,
    };
  }

  private shortcutSpec(lnkPath: string): ShortcutSpec {
    return {
      lnkPath,
      targetPath: this.hooks.exePath,
      workingDirectory: path.win32.dirname(this.hooks.exePath),
      description: 'ZeroFrame — capture controller & Clip Studio',
    };
  }

  async update(patch: WindowsIntegrationPatch): Promise<WindowsIntegrationStatus> {
    const failures: Array<{ toggle: keyof WindowsIntegrationPatch; error: string }> = [];
    const attempt = async (toggle: keyof WindowsIntegrationPatch, fn: () => Promise<void> | void) => {
      try {
        await fn();
      } catch (err) {
        failures.push({ toggle, error: err instanceof Error ? err.message : String(err) });
      }
    };
    const requireWindows = () => {
      if (!this.isWindows) throw new Error(`Windows integration is unavailable on platform '${this.hooks.platform}'.`);
    };

    if (typeof patch.autoStartWithGames === 'boolean') {
      const value = patch.autoStartWithGames;
      await attempt('autoStartWithGames', () => this.writePersisted({ autoStartWithGames: value }));
    }
    if (typeof patch.startWithWindows === 'boolean') {
      const value = patch.startWithWindows;
      await attempt('startWithWindows', async () => {
        requireWindows();
        if (value) await this.hooks.regSetRun(RUN_VALUE_NAME, this.runValueData());
        else await this.hooks.regDeleteRun(RUN_VALUE_NAME);
      });
    }
    const toggleShortcut = async (
      toggle: 'startMenuShortcut',
      value: boolean,
      lnkPath: string,
      envKey: 'APPDATA',
    ) => {
      await attempt(toggle, async () => {
        requireWindows();
        if (!this.hooks.env[envKey]) throw new Error(`%${envKey}% is not set; cannot locate ${toggle} path.`);
        if (value) await this.hooks.createShortcut(this.shortcutSpec(lnkPath));
        else if (this.hooks.fileExists(lnkPath)) this.hooks.removeFile(lnkPath);
      });
    };
    if (typeof patch.startMenuShortcut === 'boolean') {
      await toggleShortcut('startMenuShortcut', patch.startMenuShortcut, this.startMenuShortcutPath, 'APPDATA');
    }
    if (typeof patch.desktopShortcut === 'boolean') {
      const value = patch.desktopShortcut;
      await attempt('desktopShortcut', async () => {
        requireWindows();
        const lnkPath = await this.resolveDesktopShortcutPath();
        if (!lnkPath) throw new Error('Desktop folder could not be located; cannot place desktopShortcut.');
        if (value) {
          await this.hooks.createShortcut(this.shortcutSpec(lnkPath));
        } else {
          for (const p of new Set([lnkPath, this.hooks.env.USERPROFILE ? this.desktopShortcutPath : lnkPath])) {
            if (this.hooks.fileExists(p)) this.hooks.removeFile(p);
          }
        }
      });
    }

    const status = await this.getStatus();
    if (failures.length > 0) {
      throw new WindowsIntegrationError(
        `Windows integration update failed for: ${failures.map((f) => f.toggle).join(', ')}`,
        status,
        failures,
      );
    }
    return status;
  }
}
