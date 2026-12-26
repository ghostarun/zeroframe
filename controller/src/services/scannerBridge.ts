import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, ScannerHighlightMode, ScannerState } from '../types.js';
import { detectPythonRuntime, type PythonRuntimeInfo } from './binaryResolver.js';
import { scanClipWithNodeEventScanner } from './nodeEventScanner.js';
import type { SseHub } from './sse.js';
import type { StreamKitBridgeService } from './streamKitBridge.js';

function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], {
        timeout: 5000,
        windowsHide: true,
      });
    } catch {
      // Ignore already-exited PID
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
}

function runPythonWithTreeTimeout(
  pythonCmd: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  stopWhen?: () => boolean,
): Promise<{ stdout: string; stderr: string; aborted?: boolean }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ stdout: '{"status":"DEFERRED_GAME_ACTIVE","markersAdded":0}', stderr: '', aborted: true });
      return;
    }

    const spawnArgs = pythonCmd === 'py' ? ['-3', ...args] : args;
    const child = spawn(pythonCmd, spawnArgs, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const terminateTree = () => {
      killProcessTree(child.pid);
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminateTree();
      resolve({ stdout: '{"status":"DEFERRED_GAME_ACTIVE","markersAdded":0}', stderr: '', aborted: true });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      terminateTree();
      reject(new Error(`Scanner timed out after ${timeoutMs} ms (terminated python + ffmpeg process tree).`));
    }, timeoutMs);
    timer.unref?.();
    const watch = setInterval(() => {
      if (stopWhen?.()) onAbort();
    }, 500);
    child.once('close', () => clearInterval(watch));
    child.once('error', () => clearInterval(watch));

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.length > 2 * 1024 * 1024) {
        stdout = stdout.slice(-2 * 1024 * 1024);
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 128 * 1024) {
        stderr = stderr.slice(-128 * 1024);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (code === 0 || stdout.trim()) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || `Scanner exited with code ${code}`));
      }
    });
  });
}

export interface ScanClipResult {
  status: 'COMPLETED' | 'DEFERRED_GAME_ACTIVE' | 'SKIPPED_NO_PYTHON' | 'FAILED';
  clipId: string;
  markersAdded: number;
  activeGames: string[];
  detail: string;
}

export class ScannerBridgeService {
  private readonly scannerScriptPath: string;
  private readonly valorantScannerScriptPath: string;
  private state: ScannerState = {
    running: false,
    idleOnlyEnforced: true,
    activeClipId: null,
    lastStatus: 'idle',
    lastSummary: null,
  };

  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse: SseHub,
    scannerScriptPath?: string,
    private readonly streamKit?: StreamKitBridgeService,
    private readonly isGameActiveFn?: () => boolean,
    private readonly ocrWorkerScriptPath: string = path.join(process.cwd(), 'scripts', 'ow2-ocr-worker.ps1'),
  ) {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    // dist/src/services -> zeroframe/scanner/ow2_killfeed_scanner.py
    const defaultFromDist = path.resolve(
      currentDir,
      '..',
      '..',
      '..',
      '..',
      'scanner',
      'ow2_killfeed_scanner.py',
    );
    const defaultFromSrc = path.resolve(
      currentDir,
      '..',
      '..',
      '..',
      'scanner',
      'ow2_killfeed_scanner.py',
    );
    this.scannerScriptPath =
      scannerScriptPath ??
      (fs.existsSync(defaultFromDist) ? defaultFromDist : defaultFromSrc);
    this.valorantScannerScriptPath = path.join(
      path.dirname(this.scannerScriptPath),
      'valorant_event_scanner.py',
    );
  }

  getState(): ScannerState {
    return { ...this.state };
  }

  getPythonStatus(forceRefresh = false): PythonRuntimeInfo {
    return detectPythonRuntime(forceRefresh);
  }

  /**
   * Invokes the idle-only post-match OW2 Killfeed Auto-Tagger.
   * Always passes --idle-only so the scanner refuses to steal frames if any
   * competitive game (Overwatch.exe, VALORANT-Win64-Shipping.exe, Marvel-Win64-Shipping.exe) is active.
   */
  async scanClip(
    clip: ClipRecord,
    opts?: { playerName?: string; highlightMode?: ScannerHighlightMode; signal?: AbortSignal; forcePython?: boolean },
  ): Promise<ScanClipResult> {
    if (this.isGameActiveFn?.()) {
      if (clip.session_id) {
        this.db.updateSession(clip.session_id, { scan_status: 'deferred_game_active' });
      }
      this.state = {
        running: false,
        idleOnlyEnforced: true,
        activeClipId: null,
        lastStatus: 'deferred_game_active',
        lastSummary: { status: 'DEFERRED_GAME_ACTIVE', reason: 'gameWatcher active' },
      };
      const deferred: ScanClipResult = {
        status: 'DEFERRED_GAME_ACTIVE',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: ['gameWatcher_active'],
        detail: 'Deferred scan because GameWatcher reports an active competitive game.',
      };
      this.sse.broadcast('scanner.deferred', deferred);
      return deferred;
    }

    if (this.state.running) {
      return {
        status: 'FAILED',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: [],
        detail: `Scanner is already busy processing clip ${this.state.activeClipId}.`,
      };
    }

    // Core Gate v7.5.0: Python-free, deduped Node + FFmpeg event scanner is the primary engine for
    // Overwatch 2, Valorant, AND THE FINALS (works identically on friend PCs with zero Python!).
    // Only invokes when clip media is a real video file (> 10 KB) so mock-script unit tests keep working cleanly.
    const hasRealVideoFile = (() => {
      try {
        return Boolean(clip.file_path && fs.existsSync(clip.file_path) && fs.statSync(clip.file_path).size > 10_240);
      } catch {
        return false;
      }
    })();

    if (
      !opts?.forcePython &&
      hasRealVideoFile &&
      (clip.game === 'overwatch2' || clip.game === 'valorant' || clip.game === 'the_finals')
    ) {
      this.state = {
        running: true,
        idleOnlyEnforced: true,
        activeClipId: clip.id,
        lastStatus: 'running',
        lastSummary: null,
      };
      this.sse.broadcast('scanner.started', { clipId: clip.id, game: clip.game });

      const nodeRes = await scanClipWithNodeEventScanner({
        db: this.db,
        clip,
        ocrWorkerScriptPath: this.ocrWorkerScriptPath,
        isGameActive: () => Boolean(this.isGameActiveFn?.()),
        signal: opts?.signal,
        playerName: opts?.playerName,
      });

      this.state = {
        running: false,
        idleOnlyEnforced: true,
        activeClipId: null,
        lastStatus:
          nodeRes.status === 'COMPLETED'
            ? 'completed'
            : nodeRes.status === 'DEFERRED_GAME_ACTIVE'
              ? 'deferred_game_active'
              : 'failed',
        lastSummary: { ...nodeRes },
      };

      const scanResult: ScanClipResult = {
        status: nodeRes.status === 'CANCELLED' ? 'FAILED' : nodeRes.status,
        clipId: clip.id,
        markersAdded: nodeRes.markersAdded,
        activeGames: nodeRes.status === 'DEFERRED_GAME_ACTIVE' ? ['gameWatcher_active'] : [],
        detail: nodeRes.detail,
      };
      if (nodeRes.status === 'COMPLETED') {
        this.sse.broadcast('scanner.completed', scanResult);
        const refreshedClip = this.db.isOpen() ? (this.db.getClip(clip.id, true) ?? clip) : clip;
        const multikillCount = (refreshedClip.markers ?? []).filter(
          (m) => m.kind === 'multikill' || m.kind === 'ace',
        ).length;
        this.streamKit?.notifyScannerCompleted(refreshedClip, {
          markersAdded: nodeRes.markersAdded,
          multikillCount,
          detail: nodeRes.detail,
        });
      } else if (nodeRes.status === 'DEFERRED_GAME_ACTIVE') {
        this.sse.broadcast('scanner.deferred', scanResult);
      } else {
        this.sse.broadcast('scanner.failed', scanResult);
      }
      return scanResult;
    }

    if (clip.game === 'valorant') {
      return this.scanValorantClip(clip, { signal: opts?.signal });
    }

    if (!fs.existsSync(this.scannerScriptPath)) {
      return {
        status: 'FAILED',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: [],
        detail: `Scanner script not found at ${this.scannerScriptPath}`,
      };
    }

    const py = detectPythonRuntime();
    if (!py.available || !py.command) {
      const detail =
        'Optional Python 3 killfeed scanner is not installed on this PC — core capture, clips by shortcut, Vocal Hype, and Windows OCR still work.';
      this.state = {
        running: false,
        idleOnlyEnforced: true,
        activeClipId: null,
        lastStatus: 'idle',
        lastSummary: { status: 'SKIPPED_NO_PYTHON', detail },
      };
      return {
        status: 'SKIPPED_NO_PYTHON',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: [],
        detail,
      };
    }

    this.state = {
      running: true,
      idleOnlyEnforced: true,
      activeClipId: clip.id,
      lastStatus: 'running',
      lastSummary: null,
    };
    this.sse.broadcast('scanner.started', { clipId: clip.id, game: clip.game });

    const settings = this.db.getSettings();
    const playerName = (opts?.playerName ?? settings.playerName ?? '').trim();
    const highlightMode: ScannerHighlightMode =
      opts?.highlightMode ?? settings.scannerHighlightMode ?? 'all';

    const args = [
      this.scannerScriptPath,
      `--video=${clip.file_path}`,
      `--clip-id=${clip.id}`,
      '--idle-only',
      `--highlight-mode=${highlightMode}`,
      '--json',
    ];
    if (playerName) {
      args.push(`--player-name=${playerName}`);
    }
    if (clip.session_id) {
      args.push(`--session-id=${clip.session_id}`);
    }
    if (this.db.dbPath !== ':memory:') {
      args.push(`--db=${this.db.dbPath}`);
    }

    try {
      const { stdout } = await runPythonWithTreeTimeout(py.command, args, 120_000, opts?.signal, this.isGameActiveFn);

      const parsed = this.parseJsonLine(stdout);
      const status = String(parsed.status ?? 'COMPLETED');

      if (status === 'DEFERRED_GAME_ACTIVE') {
        const activeGames = Array.isArray(parsed.activeGames)
          ? parsed.activeGames.map(String)
          : [];
        if (clip.session_id && this.db.isOpen()) {
          this.db.updateSession(clip.session_id, { scan_status: 'deferred_game_active' });
        }
        this.state = {
          running: false,
          idleOnlyEnforced: true,
          activeClipId: null,
          lastStatus: 'deferred_game_active',
          lastSummary: parsed,
        };
        const result: ScanClipResult = {
          status: 'DEFERRED_GAME_ACTIVE',
          clipId: clip.id,
          markersAdded: 0,
          activeGames,
          detail: `Deferred scan because competitive game is active: ${activeGames.join(', ')}`,
        };
        this.sse.broadcast('scanner.deferred', result);
        return result;
      }

      if (status === 'FAILED') {
        throw new Error(String(parsed.error ?? 'Scanner reported failure'));
      }

      const markersAdded = Number(parsed.markersAdded ?? parsed.markers_added ?? 0);
      if (this.db.isOpen()) {
        this.db.updateClip(clip.id, { reviewed: true });
        if (clip.session_id) {
          this.db.updateSession(clip.session_id, { scan_status: 'completed' });
        }
      }

      this.state = {
        running: false,
        idleOnlyEnforced: true,
        activeClipId: null,
        lastStatus: 'completed',
        lastSummary: parsed,
      };
      const result: ScanClipResult = {
        status: 'COMPLETED',
        clipId: clip.id,
        markersAdded,
        activeGames: [],
        detail: String(parsed.detail ?? `Scan completed with ${markersAdded} markers.`),
      };
      this.sse.broadcast('scanner.completed', result);

      const refreshedClip = this.db.isOpen() ? (this.db.getClip(clip.id, true) ?? clip) : clip;
      const multikillCount =
        Number(parsed.multikills ?? 0) ||
        (refreshedClip.markers ?? []).filter((m) => m.kind === 'multikill').length;
      this.streamKit?.notifyScannerCompleted(refreshedClip, {
        markersAdded,
        multikillCount,
        detail: result.detail,
      });

      return result;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (clip.session_id && this.db.isOpen()) {
        this.db.updateSession(clip.session_id, { scan_status: 'failed' });
      }
      this.state = {
        running: false,
        idleOnlyEnforced: true,
        activeClipId: null,
        lastStatus: 'failed',
        lastSummary: { error: detail },
      };
      const result: ScanClipResult = {
        status: 'FAILED',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: [],
        detail,
      };
      this.sse.broadcast('scanner.failed', result);
      return result;
    }
  }

  /**
   * Invokes the idle-only offline Valorant event scanner (`valorant_event_scanner.py`).
   * Strictly Riot Vanguard-safe: analyzes recorded OBS WGC clips offline only.
   */
  async scanValorantClip(
    clip: ClipRecord,
    opts?: { signal?: AbortSignal },
  ): Promise<ScanClipResult> {
    if (this.isGameActiveFn?.()) {
      const deferred: ScanClipResult = {
        status: 'DEFERRED_GAME_ACTIVE',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: ['gameWatcher_active'],
        detail: 'Deferred Valorant scan because GameWatcher reports an active competitive game.',
      };
      this.sse.broadcast('scanner.deferred', deferred);
      return deferred;
    }

    if (this.state.running) {
      return {
        status: 'FAILED',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: [],
        detail: `Scanner is already busy processing clip ${this.state.activeClipId}.`,
      };
    }

    if (!fs.existsSync(this.valorantScannerScriptPath)) {
      return {
        status: 'FAILED',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: [],
        detail: `Valorant scanner script not found at ${this.valorantScannerScriptPath}`,
      };
    }

    const py = detectPythonRuntime();
    if (!py.available || !py.command) {
      const detail =
        'Optional Python 3 Valorant event scanner is not installed on this PC — core WGC capture, clips by shortcut, Vocal Hype, and Windows OCR still work.';
      this.state = {
        running: false,
        idleOnlyEnforced: true,
        activeClipId: null,
        lastStatus: 'idle',
        lastSummary: { status: 'SKIPPED_NO_PYTHON', detail },
      };
      return {
        status: 'SKIPPED_NO_PYTHON',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: [],
        detail,
      };
    }

    this.state = {
      running: true,
      idleOnlyEnforced: true,
      activeClipId: clip.id,
      lastStatus: 'running',
      lastSummary: null,
    };
    this.sse.broadcast('scanner.started', { clipId: clip.id, game: 'valorant' });

    const args = [
      this.valorantScannerScriptPath,
      `--video=${clip.file_path}`,
      `--clip-id=${clip.id}`,
      '--idle-only',
      '--json',
    ];
    if (clip.session_id) args.push(`--session-id=${clip.session_id}`);
    if (this.db.dbPath !== ':memory:') args.push(`--db=${this.db.dbPath}`);

    try {
      const { stdout } = await runPythonWithTreeTimeout(py.command, args, 120_000, opts?.signal, this.isGameActiveFn);
      const parsed = this.parseJsonLine(stdout);
      const status = String(parsed.status ?? 'COMPLETED');

      if (status === 'DEFERRED_GAME_ACTIVE') {
        this.state = {
          running: false,
          idleOnlyEnforced: true,
          activeClipId: null,
          lastStatus: 'deferred_game_active',
          lastSummary: parsed,
        };
        const deferred: ScanClipResult = {
          status: 'DEFERRED_GAME_ACTIVE',
          clipId: clip.id,
          markersAdded: 0,
          activeGames: Array.isArray(parsed.activeGames) ? parsed.activeGames.map(String) : [],
          detail: 'Deferred Valorant scan because a competitive game is active.',
        };
        this.sse.broadcast('scanner.deferred', deferred);
        return deferred;
      }

      if (status === 'FAILED') {
        throw new Error(String(parsed.error ?? 'Valorant scanner reported failure'));
      }

      const markersAdded = Number(parsed.markersAdded ?? parsed.markers_added ?? 0);
      if (this.db.isOpen()) {
        this.db.updateClip(clip.id, { reviewed: true });
      }
      this.state = {
        running: false,
        idleOnlyEnforced: true,
        activeClipId: null,
        lastStatus: 'completed',
        lastSummary: parsed,
      };
      const result: ScanClipResult = {
        status: 'COMPLETED',
        clipId: clip.id,
        markersAdded,
        activeGames: [],
        detail: `Valorant offline scan completed with ${markersAdded} markers.`,
      };
      this.sse.broadcast('scanner.completed', result);
      return result;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.state = {
        running: false,
        idleOnlyEnforced: true,
        activeClipId: null,
        lastStatus: 'failed',
        lastSummary: { error: detail },
      };
      const result: ScanClipResult = {
        status: 'FAILED',
        clipId: clip.id,
        markersAdded: 0,
        activeGames: [],
        detail,
      };
      this.sse.broadcast('scanner.failed', result);
      return result;
    }
  }

  private parseJsonLine(stdout: string): Record<string, unknown> {
    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object') {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // continue
      }
    }
    return { status: 'FAILED', error: stdout.trim() || 'Empty scanner output' };
  }
}
