import { execFile, spawn } from 'node:child_process';
import path from 'node:path';

/**
 * Launch a Windows GUI app so it survives ZeroFrame quitting.
 *
 * The desktop host runs the controller inside a Job Object with KILL_ON_JOB_CLOSE, and every process the
 * controller spawns (even via `cmd /c start` or `detached: true`) inherits that job. So a controller-launched
 * OBS was hard-killed whenever ZeroFrame exited, and OBS 32+ (which dropped `--disable-shutdown-check`) then
 * blocked on its "Crash Detected / Safe Mode" dialog with the WebSocket off: ZeroFrame showed "Needs OBS".
 *
 * `Win32_Process.Create` (WMI) creates the process from the WMI service, outside our job, in the user's
 * interactive session with a normal window. Falls back to `cmd /c start` if WMI is unavailable.
 */
export function launchDetachedWindowsApp(exePath: string, args: string[] = []): Promise<'wmi' | 'cmd'> {
  const dir = path.dirname(exePath);
  const q = (s: string) => `"${s.replace(/"/g, '')}"`;
  const commandLine = [q(exePath), ...args.map(q)].join(' ');
  const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const script =
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${ps(commandLine)}; CurrentDirectory = ${ps(dir)} };` +
    ' if ($r.ReturnValue -ne 0) { exit 3 }';
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 15_000, windowsHide: true },
      (err) => {
        if (!err) {
          resolve('wmi');
          return;
        }
        // Fallback: still detached from our console, though it may remain in the job.
        const line = `/d /c start "" /D ${q(dir)} ${commandLine}`;
        const child = spawn('cmd.exe', [line], {
          cwd: dir,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
        child.unref();
        resolve('cmd');
      },
    );
  });
}
