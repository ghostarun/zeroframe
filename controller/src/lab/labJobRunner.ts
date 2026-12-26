import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import type { ControllerContext } from '../context.js';

export type LabJobKind = 'sonar' | 'death_court' | 'match_reel' | 'comms_transcribe';

/** queued: waits until the game is closed. */
export type LabJobStatus = 'queued' | 'running' | 'completed' | 'aborted_game_active' | 'cancelled' | 'failed';

export interface LabJobSnapshot {
  id: string;
  kind: LabJobKind;
  targetId: string;
  status: LabJobStatus;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

export class LabJobError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: 'DEFERRED' | 'BUSY' | 'ABORTED',
  ) {
    super(message);
    this.name = 'LabJobError';
  }
}

interface ActiveSlot {
  job: LabJobSnapshot;
  controller: AbortController;
  children: Set<ChildProcess>;
  pollTimer: ReturnType<typeof setInterval>;
}

const activeByKind = new Map<LabJobKind, ActiveSlot>();
const recentJobs: LabJobSnapshot[] = [];
const MAX_RECENT = 50;
let seq = 0;

function recordFinished(job: LabJobSnapshot): void {
  recentJobs.unshift({ ...job });
  if (recentJobs.length > MAX_RECENT) recentJobs.length = MAX_RECENT;
}

export function listLabJobs(): LabJobSnapshot[] {
  const running = [...activeByKind.values()].map((s) => ({ ...s.job }));
  return [...running, ...recentJobs];
}

export function getLabJob(id: string): LabJobSnapshot | null {
  for (const s of activeByKind.values()) {
    if (s.job.id === id) return { ...s.job };
  }
  return recentJobs.find((j) => j.id === id) ?? null;
}

export function isLabJobBusy(kind: LabJobKind): boolean {
  return activeByKind.has(kind);
}

/** Explicitly cancels an active Lab job by ID and kills any spawned child processes immediately. */
export function cancelLabJob(id: string): boolean {
  for (const slot of activeByKind.values()) {
    if (slot.job.id === id) {
      slot.job.status = 'cancelled';
      slot.job.error = 'Cancelled';
      if (!slot.controller.signal.aborted) {
        slot.controller.abort();
      }
      for (const ch of slot.children) {
        try {
          ch.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
      return true;
    }
  }
  return false;
}

/**
 * Spawns a child process at PRIORITY_LOW with AbortSignal + timeout enforcement.
 * If the AbortSignal fires (e.g. a competitive game launches mid-job), the child is killed immediately; the promise
 * ends once it is gone, so its unfinished file can be removed.
 */
export function spawnLowPriority(
  binary: string,
  args: string[],
  opts: {
    signal?: AbortSignal;
    timeoutMs?: number;
    collectStdout?: boolean;
    onChild?: (child: ChildProcess) => void;
  } = {},
): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new LabJobError(409, 'Game became active — Lab job aborted before spawn', 'DEFERRED'));
      return;
    }
    const child = spawn(binary, args, { windowsHide: true });
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      /* best-effort low priority */
    }
    opts.onChild?.(child);

    const chunks: Buffer[] = [];
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    let stopped: Error | null = null;
    const stop = (why: Error) => {
      stopped = why;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      setTimeout(() => finish(() => reject(why)), 3000).unref();
    };
    const onAbort = () => stop(new LabJobError(409, 'Game started — Lab job aborted to protect FPS', 'DEFERRED'));

    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
    const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
    const timer = setTimeout(() => stop(new Error(`Lab process timed out after ${timeoutMs}ms`)), timeoutMs);

    if (opts.collectStdout) {
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
    } else {
      child.stdout.resume();
    }
    child.stderr.on('data', (c: Buffer) => {
      stderr = (stderr + c.toString()).slice(-3000);
    });
    child.on('error', (err) => finish(() => reject(err)));
    child.on('close', (code) => {
      finish(() => {
        if (stopped) {
          reject(stopped);
        } else if (code === 0) {
          resolve({ stdout: opts.collectStdout ? Buffer.concat(chunks) : Buffer.alloc(0), stderr });
        } else {
          reject(new Error(`Process exited ${code}: ${stderr.trim().split('\n').slice(-4).join(' | ')}`));
        }
      });
    });
  });
}

/**
 * Runs a single-flight, idle-gated Lab job with live game-start watch & abort.
 * - Refuses immediately with 409 DEFERRED if a game is already running.
 * - Refuses with 409 BUSY if another job of the same kind is already running.
 * - Polls `ctx.gameWatcher.isBackgroundBlocked()` every 1s and aborts + kills child processes immediately if a game launches.
 * With `waitForIdle` a game is no refusal: the job waits as 'queued' and starts again from the beginning after it.
 */
export async function runIdleLabJob<T>(
  ctx: ControllerContext,
  kind: LabJobKind,
  targetId: string,
  work: (signal: AbortSignal, trackChild: (child: ChildProcess) => void) => Promise<T>,
  waitForIdle = false,
): Promise<T> {
  if (!waitForIdle && ctx.gameWatcher.isBackgroundBlocked()) {
    throw new LabJobError(409, `Game is running — ${kind} deferred until idle`, 'DEFERRED');
  }
  if (activeByKind.has(kind)) {
    throw new LabJobError(409, `Another ${kind} job is already running`, 'BUSY');
  }

  const id = `labjob_${kind}_${Date.now().toString(36)}_${(seq++).toString(36)}`;
  const children = new Set<ChildProcess>();
  const job: LabJobSnapshot = {
    id,
    kind,
    targetId,
    status: ctx.gameWatcher.isBackgroundBlocked() ? 'queued' : 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  };

  const pollTimer = setInterval(() => {
    if (ctx.gameWatcher.isBackgroundBlocked() && !slot.controller.signal.aborted) {
      slot.controller.abort();
      for (const ch of children) {
        try {
          ch.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
  }, 1000);
  pollTimer.unref?.();

  const slot: ActiveSlot = { job, controller: new AbortController(), children, pollTimer };
  activeByKind.set(kind, slot);
  const isCancelled = () => job.status === 'cancelled'; // set by cancelLabJob while this waits or works

  try {
    for (;;) {
      while (waitForIdle && ctx.gameWatcher.isBackgroundBlocked() && !isCancelled()) {
        job.status = 'queued';
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (isCancelled()) throw new LabJobError(409, 'Cancelled', 'ABORTED');
      job.status = 'running';
      slot.controller = new AbortController();
      try {
        const result = await work(slot.controller.signal, (ch) => {
          children.add(ch);
          ch.once('close', () => children.delete(ch));
        });
        job.status = 'completed';
        return result;
      } catch (err) {
        const gameCame = slot.controller.signal.aborted || (err as { code?: string }).code === 'DEFERRED';
        if (waitForIdle && gameCame && !isCancelled()) continue;
        if (!isCancelled()) {
          job.error = err instanceof Error ? err.message : String(err);
          job.status = slot.controller.signal.aborted ? 'aborted_game_active' : 'failed';
        }
        throw err;
      }
    }
  } finally {
    job.finishedAt = new Date().toISOString();
    clearInterval(pollTimer);
    activeByKind.delete(kind);
    recordFinished(job);
  }
}

/**
 * Fires a Lab job in the background and immediately returns its tracking handle (for HTTP 202). While a game is open it
 * waits. The line lives in memory: closing ZeroFrame gives a waiting job up.
 */
export function startIdleLabJobAsync(
  ctx: ControllerContext,
  kind: LabJobKind,
  targetId: string,
  work: (signal: AbortSignal, trackChild: (child: ChildProcess) => void) => Promise<unknown>,
): LabJobSnapshot {
  if (activeByKind.has(kind)) {
    throw new LabJobError(409, `Another ${kind} job is already running`, 'BUSY');
  }
  const p = runIdleLabJob(ctx, kind, targetId, work, true);
  p.catch(() => undefined);
  const slot = activeByKind.get(kind);
  return slot ? { ...slot.job } : recentJobs[0];
}
