// Independent crash-safe sidecar webcam recorder (FFmpeg DirectShow -> fragmented MP4).
// Never throws into capture callers: hardware/encoder failures degrade cleanly without affecting gameplay capture.
import { spawn, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { WebcamSidecarRecord, ZeroFrameDB } from '../db.js';
import { lowerPriority } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary } from './binaryResolver.js';

export type SidecarEncoder = 'h264_nvenc' | 'libx264';
/**
 * small: ask the camera for 640x360. native_nv12: its own size, but in the pixels NVENC takes as they are (a quarter
 * less data than YUYV). native: whatever the camera offers first. Each refusal moves on to the next one.
 */
export type SidecarInput = 'small' | 'native_nv12' | 'native';

export interface ChildProcessWritableLike {
  write(chunk: string): unknown;
  end?(): unknown;
}

export interface ChildProcessReadableLike {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
}

export interface ChildProcessLike {
  stdin?: ChildProcessWritableLike | null;
  stdout?: ChildProcessReadableLike | null;
  stderr?: ChildProcessReadableLike | null;
  pid?: number;
  killed?: boolean;
  exitCode?: number | null;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'exit' | 'close', listener: (code: number | null, signal?: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
  once(event: 'exit' | 'close', listener: (code: number | null, signal?: NodeJS.Signals | null) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  kill(signal?: NodeJS.Signals | number): unknown;
}

export type SidecarSpawnFn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcessLike;

export interface WebcamSidecarServiceOptions {
  db: ZeroFrameDB;
  clipsDirProvider: () => string;
  ffmpegPath?: string;
  spawnFn?: SidecarSpawnFn;
  logger?: (message: string, detail?: unknown) => void;
  startupProbeMs?: number;
  stopTimeoutMs?: number;
}

export interface StartWebcamSidecarInput {
  matchId: string;
  deviceName: string;
  offsetSec?: number;
  matchStartedAt?: string;
}

export interface StartWebcamSidecarResult {
  started: boolean;
  sidecar?: WebcamSidecarRecord;
  filePath?: string;
  encoder?: SidecarEncoder;
  error?: string;
  /** The match was over (or the next one began) before the camera was up. Not a failure. */
  cancelled?: boolean;
}

export interface StopWebcamSidecarResult {
  stopped: boolean;
  sidecar: WebcamSidecarRecord | null;
  error?: string;
}

export interface WebcamSidecarStatusSnapshot {
  active: boolean;
  matchId: string | null;
  sidecarId: string | null;
  filePath: string | null;
  lastError: string | null;
}

interface ActiveSidecarState {
  sidecarId: string;
  matchId: string;
  filePath: string;
  encoder: SidecarEncoder;
  startedAtMs: number;
  proc: ChildProcessLike;
  exited: boolean;
  exitCode: number | null;
  stopping: boolean;
  stderrTail: string;
  exitWaiters: Array<(code: number | null) => void>;
}

const MAX_STDERR_TAIL = 4096;
const NVENC_ERROR_RE =
  /nvenc|cuda|nvcuda|openencodesession|unknown encoder|encoder.*not found|error while opening encoder|no nvenc capable/i;
const DEVICE_ERROR_RE =
  /could not find video device|no video devices|cannot open|device.*busy|already in use|access denied|input\/output error|i\/o error|error opening input/i;

/** Many cameras offer no 640x360 at all; FFmpeg then refuses to open them (seen live 2026-12-24: 1920x1080 only). */
const FORMAT_ERROR_RE = /could not set video options/i;

/** Formats the cameras refused before, so a match does not start FFmpeg two or three times. */
const CAMERA_FORMATS_KEY = 'webcam_formats';

/** v9.0.0: what went wrong, for the player. The raw FFmpeg text stays in the log. */
export function explainWebcamError(raw: string): string {
  if (FORMAT_ERROR_RE.test(raw)) return 'The camera offers no picture format ZeroFrame can use.';
  if (/could not find video device|no video devices/i.test(raw)) return 'The camera was not found. Is it plugged in?';
  if (/no webcam device configured/i.test(raw)) return 'No camera is chosen.';
  if (/could not run graph|already in use|device.*busy|access denied|i\/o error|input\/output error|cannot open/i.test(raw)) {
    return 'The camera could not be opened. Another program may be using it.';
  }
  return 'The camera recording stopped unexpectedly.';
}

export function buildSidecarFfmpegArgs(
  deviceName: string,
  outPath: string,
  encoder: SidecarEncoder = 'h264_nvenc',
  input: SidecarInput = 'small',
): string[] {
  const codecArgs =
    encoder === 'h264_nvenc'
      ? ['-c:v', 'h264_nvenc', '-preset', 'p1', '-b:v', '1500k', '-pix_fmt', 'nv12']
      : ['-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-b:v', '1500k', '-pix_fmt', 'yuv420p'];

  const inputArgs =
    input === 'small' ? ['-video_size', '640x360', '-framerate', '30'] : input === 'native_nv12' ? ['-pixel_format', 'nv12'] : [];
  const filterArgs = input === 'small' ? [] : ['-vf', 'fps=30,scale=640:-2:flags=fast_bilinear'];

  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'warning',
    '-filter_threads',
    '1',
    '-f',
    'dshow',
    // FFmpeg runs below the game's priority: this holds about 2.7 s of 1080p NV12 pictures while it has to wait.
    '-rtbufsize',
    '256M',
    ...inputArgs,
    '-threads',
    '1',
    '-i',
    `video=${deviceName}`,
    ...filterArgs,
    ...codecArgs,
    '-movflags',
    '+frag_keyframe+empty_moov+default_base_moof',
    '-an',
    outPath,
  ];
}

function safeFileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96) || 'match';
}

function appendTail(current: string, chunk: Buffer | string): string {
  const next = current + String(chunk ?? '');
  return next.length > MAX_STDERR_TAIL ? next.slice(next.length - MAX_STDERR_TAIL) : next;
}

function isNvencFailure(stderr: string): boolean {
  if (!stderr) return false;
  if (DEVICE_ERROR_RE.test(stderr)) return false;
  return NVENC_ERROR_RE.test(stderr);
}

export class WebcamSidecarService {
  private readonly db: ZeroFrameDB;
  private readonly clipsDirProvider: () => string;
  private readonly ffmpegPath?: string;
  private readonly spawnFn: SidecarSpawnFn;
  private readonly logger: (message: string, detail?: unknown) => void;
  private readonly startupProbeMs: number;
  private readonly stopTimeoutMs: number;

  private active: ActiveSidecarState | null = null;
  private stopPromise: Promise<StopWebcamSidecarResult> | null = null;
  private lastError: string | null = null;
  /** Goes up with every start and stop: a start that is no longer wanted when the camera is up ends itself. */
  private generation = 0;

  constructor(opts: WebcamSidecarServiceOptions) {
    this.db = opts.db;
    this.clipsDirProvider = opts.clipsDirProvider;
    this.ffmpegPath = opts.ffmpegPath;
    this.spawnFn =
      opts.spawnFn ??
      ((command, args, options) => spawn(command, args, options) as unknown as ChildProcessLike);
    this.logger = opts.logger ?? ((message, detail) => console.warn(`[webcam-sidecar] ${message}`, detail ?? ''));
    // Opening a camera takes FFmpeg up to a second; a refusal within this time can still be answered.
    this.startupProbeMs = Math.max(0, opts.startupProbeMs ?? 1500);
    this.stopTimeoutMs = Math.max(50, opts.stopTimeoutMs ?? 3000);
  }

  private cameraFormats(): Record<string, SidecarInput> {
    return this.db.getAppState<Record<string, SidecarInput>>(CAMERA_FORMATS_KEY) ?? {};
  }

  getStatus(): WebcamSidecarStatusSnapshot {
    return {
      active: Boolean(this.active && !this.active.exited),
      matchId: this.active?.matchId ?? null,
      sidecarId: this.active?.sidecarId ?? null,
      filePath: this.active?.filePath ?? null,
      lastError: this.lastError,
    };
  }

  async startForMatch(input: StartWebcamSidecarInput): Promise<StartWebcamSidecarResult> {
    try {
      const matchId = String(input?.matchId ?? '').trim();
      const deviceName = String(input?.deviceName ?? '').trim();
      if (!matchId) {
        const error = 'Missing matchId for webcam sidecar recording.';
        this.lastError = error;
        this.logger(error);
        return { started: false, error };
      }
      if (!deviceName) {
        const error = 'No webcam device configured for sidecar recording.';
        this.lastError = error;
        this.logger(error);
        return { started: false, error };
      }

      // The camera can only be open once: wait for the previous recording to let go of it.
      const previous = this.active ? this.stopActive() : this.stopPromise;
      const generation = ++this.generation;
      if (previous) await previous;
      if (this.generation !== generation) return { started: false, cancelled: true };

      const clipsDir = this.clipsDirProvider();
      const sidecarsDir = path.join(clipsDir, 'sidecars');
      fs.mkdirSync(sidecarsDir, { recursive: true });

      const existing = this.db.listWebcamSidecarsForMatch(matchId);
      const segmentIndex = existing.length;
      const filePath = path.join(sidecarsDir, `${sanitizeSegment(matchId)}_cam_${segmentIndex}.mp4`);

      const startedAtMs = Date.now();
      const startedAt = new Date(startedAtMs).toISOString();
      let offsetSec = 0;
      if (typeof input.offsetSec === 'number' && Number.isFinite(input.offsetSec)) {
        offsetSec = Math.max(0, input.offsetSec);
      } else if (input.matchStartedAt) {
        const matchStartMs = Date.parse(input.matchStartedAt);
        if (Number.isFinite(matchStartMs)) {
          offsetSec = Math.max(0, Number(((startedAtMs - matchStartMs) / 1000).toFixed(3)));
        }
      }

      const sidecar = this.db.insertWebcamSidecar({
        match_id: matchId,
        segment_index: segmentIndex,
        file_path: filePath,
        started_at: startedAt,
        offset_sec: offsetSec,
        duration_sec: 0,
        size_bytes: 0,
        status: 'recording',
      });

      const ffmpegBin = this.ffmpegPath || resolveFfmpegBinary();

      // Primary attempt: 640x360 from the camera and hardware h264_nvenc. Each refusal switches the part refused.
      let encoder: SidecarEncoder = 'h264_nvenc';
      let format: SidecarInput = this.cameraFormats()[deviceName] ?? 'small';
      let launchedAtMs = startedAtMs;
      const launch = () => {
        launchedAtMs = Date.now();
        return this.launchAttempt({ ffmpegBin, sidecar, matchId, deviceName, filePath, startedAtMs: launchedAtMs, encoder, input: format });
      };
      let attempt = await launch();
      while (!attempt.ok && this.generation === generation) {
        if (format !== 'native' && FORMAT_ERROR_RE.test(attempt.error ?? '')) {
          this.logger(`Camera refused the format "${format}" for ${matchId}; trying the next one`, attempt.error);
          format = format === 'small' ? 'native_nv12' : 'native';
        } else if (attempt.retryWithLibx264 && encoder === 'h264_nvenc') {
          this.logger(`NVENC sidecar failed for ${matchId}; falling back to libx264 ultrafast`, attempt.error);
          encoder = 'libx264';
        } else {
          break;
        }
        attempt = await launch();
      }

      // Only a format that worked: a camera that refuses all of them has another problem and is asked anew next time.
      if (attempt.ok && format !== 'small' && this.cameraFormats()[deviceName] !== format) {
        this.db.setAppState(CAMERA_FORMATS_KEY, { ...this.cameraFormats(), [deviceName]: format });
      }

      if (this.generation !== generation) {
        if (attempt.state) await this.finishState(attempt.state);
        const dropped = this.db.updateWebcamSidecar(sidecar.id, { status: 'failed' });
        return { started: false, cancelled: true, sidecar: dropped ?? sidecar, filePath };
      }

      if (!attempt.ok || !attempt.state) {
        const error = attempt.error ?? 'Failed to start FFmpeg webcam sidecar.';
        this.lastError = error;
        const failed = this.db.updateWebcamSidecar(sidecar.id, {
          status: 'failed',
          size_bytes: safeFileSize(filePath),
          duration_sec: 0,
        });
        this.logger(`Sidecar failed to start for ${matchId}`, error);
        return { started: false, sidecar: failed ?? sidecar, filePath, error };
      }

      this.active = attempt.state;
      this.lastError = null;
      // A second attempt began later than noted above; the webcam would run ahead of the game by that much.
      const lateSec = (launchedAtMs - startedAtMs) / 1000;
      const onTime =
        lateSec > 0.1
          ? this.db.updateWebcamSidecar(sidecar.id, {
              started_at: new Date(launchedAtMs).toISOString(),
              offset_sec: Number((offsetSec + lateSec).toFixed(3)),
            })
          : null;
      return {
        started: true,
        sidecar: onTime ?? sidecar,
        filePath,
        encoder: attempt.state.encoder,
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.lastError = error;
      this.logger('Unexpected error starting webcam sidecar', error);
      return { started: false, error };
    }
  }

  private async launchAttempt(params: {
    ffmpegBin: string;
    sidecar: WebcamSidecarRecord;
    matchId: string;
    deviceName: string;
    filePath: string;
    startedAtMs: number;
    encoder: SidecarEncoder;
    input: SidecarInput;
  }): Promise<{ ok: boolean; state?: ActiveSidecarState; error?: string; retryWithLibx264?: boolean }> {
    const args = buildSidecarFfmpegArgs(params.deviceName, params.filePath, params.encoder, params.input);
    let proc: ChildProcessLike;
    try {
      proc = this.spawnFn(params.ffmpegBin, args, {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      lowerPriority(proc.pid);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        retryWithLibx264: false,
      };
    }

    const state: ActiveSidecarState = {
      sidecarId: params.sidecar.id,
      matchId: params.matchId,
      filePath: params.filePath,
      encoder: params.encoder,
      startedAtMs: params.startedAtMs,
      proc,
      exited: false,
      exitCode: null,
      stopping: false,
      stderrTail: '',
      exitWaiters: [],
    };

    let spawnError: string | null = null;
    let settled = false;

    const finishEarlyExit = (code: number | null, errMsg?: string) => {
      state.exited = true;
      state.exitCode = code;
      for (const resolve of state.exitWaiters.splice(0)) resolve(code);

      if (!settled) return; // Handled by startup probe below.

      // Unexpected exit after startup succeeded (and not triggered by stopActive).
      if (state.stopping) return;
      if (this.active === state) {
        this.active = null;
      }
      const durationSec = Math.max(0, Number(((Date.now() - state.startedAtMs) / 1000).toFixed(2)));
      const sizeBytes = safeFileSize(state.filePath);
      const ok = code === 0 && !errMsg;
      if (!ok) {
        const reason = errMsg || state.stderrTail.trim() || `FFmpeg exited with code ${code ?? 'unknown'}`;
        this.lastError = reason;
        this.logger(`Sidecar exited unexpectedly for ${state.matchId}`, reason);
      }
      try {
        this.db.updateWebcamSidecar(state.sidecarId, {
          duration_sec: durationSec,
          size_bytes: sizeBytes,
          status: ok ? 'completed' : 'failed',
        });
      } catch (dbErr) {
        this.logger('Failed updating sidecar status after exit', dbErr);
      }
    };

    proc.stderr?.on('data', (chunk) => {
      state.stderrTail = appendTail(state.stderrTail, chunk);
    });

    proc.on('error', (err) => {
      spawnError = err?.message || String(err);
      if (!state.exited) finishEarlyExit(-1, spawnError);
    });

    proc.on('exit', (code) => {
      if (!state.exited) finishEarlyExit(code ?? null);
    });

    proc.on('close', (code) => {
      if (!state.exited) finishEarlyExit(code ?? null);
    });

    // Probe briefly so immediate spawn/device/NVENC failures are caught synchronously by startForMatch.
    if (this.startupProbeMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.startupProbeMs);
        timer.unref?.();
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        if (state.exited) wake();
        else state.exitWaiters.push(wake);
      });
    }

    settled = true;

    if (state.exited || spawnError !== null) {
      const stderr = state.stderrTail.trim();
      const error = spawnError || stderr || `FFmpeg exited immediately with code ${state.exitCode ?? 'unknown'}`;
      const retryWithLibx264 =
        params.encoder === 'h264_nvenc' && spawnError === null && isNvencFailure(stderr);
      return { ok: false, error, retryWithLibx264 };
    }

    return { ok: true, state };
  }

  async stopActive(): Promise<StopWebcamSidecarResult> {
    this.generation += 1;
    if (this.stopPromise) return this.stopPromise;
    const state = this.active;
    if (!state) {
      return { stopped: false, sidecar: null };
    }
    this.active = null;
    const run = this.finishState(state).finally(() => {
      this.stopPromise = null;
    });
    this.stopPromise = run;
    return run;
  }

  private async finishState(state: ActiveSidecarState): Promise<StopWebcamSidecarResult> {
    state.stopping = true;

    try {
      if (!state.exited) {
        try {
          state.proc.stdin?.write('q\n');
        } catch {
          // stdin may already be closed
        }

        const exitedGracefully = await new Promise<boolean>((resolve) => {
          if (state.exited) {
            resolve(true);
            return;
          }
          const timer = setTimeout(() => resolve(false), this.stopTimeoutMs);
          timer.unref?.();
          state.exitWaiters.push(() => {
            clearTimeout(timer);
            resolve(true);
          });
        });

        if (!exitedGracefully && !state.exited) {
          try {
            state.proc.kill('SIGKILL');
          } catch {
            // ignore kill errors on already-exited processes
          }
          await new Promise<void>((resolve) => {
            if (state.exited) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 500);
            timer.unref?.();
            state.exitWaiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      }

      const durationSec = Math.max(0, Number(((Date.now() - state.startedAtMs) / 1000).toFixed(2)));
      const sizeBytes = safeFileSize(state.filePath);
      const updated = this.db.updateWebcamSidecar(state.sidecarId, {
        duration_sec: durationSec,
        size_bytes: sizeBytes,
        status: 'completed',
      });
      return { stopped: true, sidecar: updated };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.lastError = error;
      this.logger('Error stopping webcam sidecar', error);
      try {
        const updated = this.db.updateWebcamSidecar(state.sidecarId, {
          duration_sec: Math.max(0, Number(((Date.now() - state.startedAtMs) / 1000).toFixed(2))),
          size_bytes: safeFileSize(state.filePath),
          status: 'completed',
        });
        return { stopped: true, sidecar: updated, error };
      } catch {
        return { stopped: false, sidecar: null, error };
      }
    }
  }
}
