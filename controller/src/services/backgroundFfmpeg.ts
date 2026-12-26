import { execFile, type ExecFileOptions } from 'node:child_process';
import os from 'node:os';

/** Windows only passes a low priority on by itself when the controller already runs below normal. */
export function lowerPriority(pid: number | undefined): void {
  if (!pid) return;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // it already ended
  }
}

/** At most two threads per step. A command that opens many inputs reads each of them with one. */
export function limitThreads(args: string[]): string[] {
  const perInput = args.filter((a) => a === '-i').length > 2 ? '1' : '2';
  const limited = args.flatMap((a) => (a === '-i' ? ['-threads', perInput, a] : [a]));
  return ['-filter_threads', '2', '-filter_complex_threads', '2', ...limited.slice(0, -1), '-threads', '2', ...limited.slice(-1)];
}

/**
 * Runs a program below the priority of a game. `stopWhen` or `signal` ends it, for example as soon as a game starts;
 * the promise ends once it is gone. (The signal of execFile reports earlier, while the unfinished file is still open.)
 */
export function runInBackground(
  bin: string,
  args: string[],
  opts: ExecFileOptions & { stopWhen?: () => boolean } = {},
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  const { stopWhen, signal, ...execOpts } = opts;
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { windowsHide: true, ...execOpts, encoding: 'buffer' }, (err, stdout, stderr) => {
      clearInterval(watch);
      signal?.removeEventListener('abort', stop);
      if (err) reject(Object.assign(err, { stderr: String(stderr ?? '') }));
      else resolve({ stdout: stdout as unknown as Buffer, stderr: stderr as unknown as Buffer });
    });
    lowerPriority(child.pid);
    const stop = () => child.kill();
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    const watch = stopWhen
      ? setInterval(() => {
          if (stopWhen()) child.kill();
        }, 500)
      : undefined;
    watch?.unref();
  });
}