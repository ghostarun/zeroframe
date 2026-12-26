import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyHudLinesForGame,
  type OcrHudLine,
  type Ow2ScreenClassification,
} from '../services/matchDetector.js';
import type { GameId } from '../types.js';

type ReplayGame = Extract<GameId, 'overwatch2' | 'the_finals'>;
type ReplayMode = 'pre' | 'match' | 'full';

interface ReplayArgs {
  video: string;
  game: ReplayGame;
  stepSec: number;
  offsetSec: number;
  maxSec: number | null;
  mode: ReplayMode;
  ffmpegPath: string | null;
  workerPath: string | null;
  cacheDir: string;
  help: boolean;
}

interface CachedOcrResult {
  fileName: string;
  fileSize: number;
  tSec: number;
  mode: ReplayMode;
  width: number;
  height: number;
  ocrMs: number | null;
  lines: OcrHudLine[];
  cachedAt: string;
}

interface TransitionEntry {
  tSec: number;
  timestamp: string;
  from: Ow2ScreenClassification | null;
  to: Ow2ScreenClassification;
  reason: string;
  topText: string;
}

interface ReplayReport {
  video: string;
  game: ReplayGame;
  mode: ReplayMode;
  dimensions: string;
  stepSec: number;
  offsetSec: number;
  durationSec: number;
  maxSec: number | null;
  cacheDir: string;
  cacheHits: number;
  cacheMisses: number;
  totalFrames: number;
  countsByClass: Record<Ow2ScreenClassification, number>;
  avgOcrMs: number;
  p95OcrMs: number;
  detectedTransitions: TransitionEntry[];
}

const DEFAULT_FFMPEG_CANDIDATE =
  'G:\\dev\\projects\\t3\\x1-local-repair\\release\\ZeroFrame\\runtime\\ffmpeg\\ffmpeg.exe';
const DEFAULT_CACHE_DIR = path.join(os.tmpdir(), 'zeroframe-replay-cache');
const VALID_GAMES: readonly ReplayGame[] = ['overwatch2', 'the_finals'];
const VALID_MODES: readonly ReplayMode[] = ['pre', 'match', 'full'];

function printUsage(): void {
  console.log(`ZeroFrame Offline MKV Replay Verification Harness

Usage:
  node dist/src/tools/replayMatchDetector.js --video <path> [options]

Options:
  --video <path>      Required path to a .mkv or .mp4 recording
  --game <id>         overwatch2 | the_finals (default: overwatch2)
  --step <sec>        Sampling interval in seconds (default: 10)
  --offset <sec>      Starting timestamp offset in seconds (default: 0)
  --max-sec <sec>     Optional cap on replay duration from --offset
  --mode <mode>       pre | match | full OCR crop mode (default: match)
  --ffmpeg <path>     Path to ffmpeg.exe (auto-detected if omitted)
  --worker <path>     Path to ow2-ocr-worker.ps1 (auto-detected if omitted)
  --cache-dir <path>  Frame & OCR cache directory (default: ${DEFAULT_CACHE_DIR})
  -h, --help          Show this help text
`);
}

function parseArgs(argv: string[]): ReplayArgs {
  const args: ReplayArgs = {
    video: '',
    game: 'overwatch2',
    stepSec: 10,
    offsetSec: 0,
    maxSec: null,
    mode: 'match',
    ffmpegPath: null,
    workerPath: null,
    cacheDir: DEFAULT_CACHE_DIR,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      args.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }

    const eqIdx = token.indexOf('=');
    const key = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const rawVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[++i];
    if (rawVal === undefined) {
      throw new Error(`Missing value for argument: ${key}`);
    }

    switch (key) {
      case '--video':
        args.video = rawVal;
        break;
      case '--game':
        if (!VALID_GAMES.includes(rawVal as ReplayGame)) {
          throw new Error(`Invalid --game "${rawVal}". Expected: ${VALID_GAMES.join(' | ')}`);
        }
        args.game = rawVal as ReplayGame;
        break;
      case '--step': {
        const val = Number(rawVal);
        if (!Number.isFinite(val) || val <= 0) {
          throw new Error(`Invalid --step "${rawVal}". Must be a positive number.`);
        }
        args.stepSec = val;
        break;
      }
      case '--offset': {
        const val = Number(rawVal);
        if (!Number.isFinite(val) || val < 0) {
          throw new Error(`Invalid --offset "${rawVal}". Must be >= 0.`);
        }
        args.offsetSec = val;
        break;
      }
      case '--max-sec': {
        const val = Number(rawVal);
        if (!Number.isFinite(val) || val <= 0) {
          throw new Error(`Invalid --max-sec "${rawVal}". Must be a positive number.`);
        }
        args.maxSec = val;
        break;
      }
      case '--mode':
        if (!VALID_MODES.includes(rawVal as ReplayMode)) {
          throw new Error(`Invalid --mode "${rawVal}". Expected: ${VALID_MODES.join(' | ')}`);
        }
        args.mode = rawVal as ReplayMode;
        break;
      case '--ffmpeg':
        args.ffmpegPath = rawVal;
        break;
      case '--worker':
        args.workerPath = rawVal;
        break;
      case '--cache-dir':
        args.cacheDir = rawVal;
        break;
      default:
        throw new Error(`Unknown argument: ${key}`);
    }
  }

  return args;
}

function getDimensionsForMode(mode: ReplayMode): { width: number; height: number } {
  return mode === 'pre' ? { width: 640, height: 360 } : { width: 800, height: 450 };
}

function resolveFfmpeg(explicit: string | null): string {
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new Error(`Specified --ffmpeg binary not found: ${explicit}`);
    }
    return path.resolve(explicit);
  }
  if (fs.existsSync(DEFAULT_FFMPEG_CANDIDATE)) {
    return DEFAULT_FFMPEG_CANDIDATE;
  }
  return 'ffmpeg';
}

function resolveFfprobe(ffmpegPath: string): string {
  if (path.isAbsolute(ffmpegPath)) {
    const sibling = path.join(path.dirname(ffmpegPath), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    if (fs.existsSync(sibling)) return sibling;
  }
  const defaultProbe = path.join(path.dirname(DEFAULT_FFMPEG_CANDIDATE), 'ffprobe.exe');
  if (fs.existsSync(defaultProbe)) return defaultProbe;
  return 'ffprobe';
}

function resolveWorkerScript(explicit: string | null): string {
  if (explicit) {
    if (!fs.existsSync(explicit)) {
      throw new Error(`Specified --worker script not found: ${explicit}`);
    }
    return path.resolve(explicit);
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', '..', '..', 'scripts', 'ow2-ocr-worker.ps1'), // from src/tools/
    path.resolve(here, '..', '..', '..', '..', 'scripts', 'ow2-ocr-worker.ps1'), // from dist/src/tools/
    path.resolve(process.cwd(), '..', 'scripts', 'ow2-ocr-worker.ps1'), // cwd = zeroframe/controller
    path.resolve(process.cwd(), '..', '..', 'scripts', 'ow2-ocr-worker.ps1'),
    path.resolve(process.cwd(), 'zeroframe', 'scripts', 'ow2-ocr-worker.ps1'), // cwd = workspace root
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Could not auto-detect ow2-ocr-worker.ps1. Pass --worker <path>. Searched:\n${candidates.map((c) => `  - ${c}`).join('\n')}`,
  );
}

function runProcess(
  command: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`Command timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function probeVideoDurationSec(
  ffmpegPath: string,
  videoPath: string,
): Promise<number | null> {
  const ffprobePath = resolveFfprobe(ffmpegPath);
  try {
    const res = await runProcess(
      ffprobePath,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        videoPath,
      ],
      15_000,
    );
    if (res.code === 0) {
      const parsed = Number.parseFloat(res.stdout.trim());
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  } catch {
    // Fall back to ffmpeg -i stderr parsing
  }

  try {
    const res = await runProcess(ffmpegPath, ['-hide_banner', '-nostdin', '-i', videoPath], 15_000);
    const m = /Duration:\s*(\d{2,}):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(res.stderr);
    if (m) {
      const hours = Number.parseInt(m[1]!, 10);
      const mins = Number.parseInt(m[2]!, 10);
      const secs = Number.parseFloat(m[3]!);
      const total = hours * 3600 + mins * 60 + secs;
      if (Number.isFinite(total) && total > 0) return total;
    }
  } catch {
    // ignore
  }
  return null;
}

async function extractFrame(
  ffmpegPath: string,
  videoPath: string,
  tSec: number,
  width: number,
  height: number,
  outPath: string,
): Promise<boolean> {
  const tmpPath = `${outPath}.${process.pid}.tmp.jpg`;
  const args = [
    '-v',
    'error',
    '-nostdin',
    '-threads',
    '2',
    '-ss',
    tSec.toFixed(3),
    '-i',
    videoPath,
    '-frames:v',
    '1',
    '-vf',
    `scale=${width}:${height}`,
    '-q:v',
    '6',
    '-y',
    tmpPath,
  ];
  try {
    const res = await runProcess(ffmpegPath, args, 20_000);
    if (res.code !== 0 || !fs.existsSync(tmpPath)) {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      return false;
    }
    const stat = fs.statSync(tmpPath);
    if (stat.size < 100) {
      fs.unlinkSync(tmpPath);
      return false;
    }
    fs.renameSync(tmpPath, outPath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    return false;
  }
}

class OcrWorkerClient {
  private readonly scriptPath: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private readyPromise: Promise<void> | null = null;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private nextReqId = 1;
  private pendingReqId: number | null = null;
  private pendingResolve: ((res: { lines: OcrHudLine[]; ocrMs: number | null }) => void) | null = null;

  constructor(scriptPath: string) {
    this.scriptPath = scriptPath;
  }

  public async ensureReady(timeoutMs = 15_000): Promise<void> {
    if (this.child && this.ready) return;
    if (this.readyPromise) return this.readyPromise;

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.ready = false;
      this.stdoutBuffer = '';
      this.stderrBuffer = '';

      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      if (child.pid) {
        try {
          os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          // Non-fatal
        }
      }
      this.child = child;

      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Error(
            `OCR worker did not become ready within ${timeoutMs}ms.${this.stderrBuffer ? `\nstderr: ${this.stderrBuffer.trim()}` : ''}`,
          ),
        );
      }, timeoutMs);

      child.stderr.on('data', (chunk: Buffer) => {
        this.stderrBuffer += chunk.toString('utf8');
      });

      child.stdout.on('data', (chunk: Buffer) => {
        this.stdoutBuffer += chunk.toString('utf8');
        let nl = this.stdoutBuffer.indexOf('\n');
        while (nl !== -1) {
          const line = this.stdoutBuffer.slice(0, nl).trim();
          this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
          if (line) {
            try {
              const parsed = JSON.parse(line.replace(/[\x00-\x1f]/g, ' ')) as {
                ready?: boolean;
                error?: string;
                reqId?: number;
                ocrMs?: number;
                lines?: OcrHudLine[];
              };
              if (parsed.ready) {
                this.ready = true;
                if (!settled) {
                  settled = true;
                  clearTimeout(timer);
                  resolve();
                }
              } else if (!this.ready && parsed.error && !settled) {
                settled = true;
                clearTimeout(timer);
                reject(new Error(`OCR worker startup error: ${parsed.error}`));
              } else if (this.pendingResolve) {
                if (
                  typeof parsed.reqId === 'number' &&
                  parsed.reqId > 0 &&
                  this.pendingReqId !== null &&
                  parsed.reqId !== this.pendingReqId
                ) {
                  nl = this.stdoutBuffer.indexOf('\n');
                  continue;
                }
                const resolveReq = this.pendingResolve;
                this.pendingResolve = null;
                this.pendingReqId = null;
                resolveReq({
                  lines: Array.isArray(parsed.lines) ? parsed.lines : [],
                  ocrMs: typeof parsed.ocrMs === 'number' ? parsed.ocrMs : null,
                });
              }
            } catch {
              if (this.pendingResolve) {
                const resolveReq = this.pendingResolve;
                this.pendingResolve = null;
                this.pendingReqId = null;
                resolveReq({ lines: [], ocrMs: null });
              }
            }
          }
          nl = this.stdoutBuffer.indexOf('\n');
        }
      });

      child.on('error', (err) => {
        this.ready = false;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('exit', (code) => {
        this.ready = false;
        this.child = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(
            new Error(
              `OCR worker exited early with code ${code}.${this.stderrBuffer ? `\nstderr: ${this.stderrBuffer.trim()}` : ''}`,
            ),
          );
        }
        if (this.pendingResolve) {
          const resolveReq = this.pendingResolve;
          this.pendingResolve = null;
          this.pendingReqId = null;
          resolveReq({ lines: [], ocrMs: null });
        }
      });
    });

    return this.readyPromise;
  }

  public async runOcr(
    framePath: string,
    mode: ReplayMode,
    timeoutMs = 10_000,
  ): Promise<{ lines: OcrHudLine[]; ocrMs: number | null }> {
    await this.ensureReady();
    if (!this.child || !this.ready) {
      throw new Error('OCR worker is not running');
    }

    const reqId = this.nextReqId++;
    this.pendingReqId = reqId;
    const t0 = Date.now();

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingReqId === reqId && this.pendingResolve) {
          this.pendingResolve = null;
          this.pendingReqId = null;
          resolve({ lines: [], ocrMs: Date.now() - t0 });
        }
      }, timeoutMs);

      this.pendingResolve = (res) => {
        clearTimeout(timer);
        resolve({
          lines: res.lines,
          ocrMs: res.ocrMs ?? Date.now() - t0,
        });
      };

      try {
        this.child!.stdin.write(`${reqId}|${mode}|${framePath}\n`);
      } catch {
        clearTimeout(timer);
        this.pendingResolve = null;
        this.pendingReqId = null;
        resolve({ lines: [], ocrMs: null });
      }
    });
  }

  public async shutdown(): Promise<void> {
    const child = this.child;
    this.ready = false;
    this.readyPromise = null;
    this.pendingReqId = null;
    this.pendingResolve = null;
    if (!child) return;
    this.child = null;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish();
      }, 1500);
      timer.unref?.();

      child.once('exit', () => {
        clearTimeout(timer);
        finish();
      });

      try {
        child.stdin.write('EXIT\n');
        child.stdin.end();
      } catch {
        clearTimeout(timer);
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish();
      }
    });
  }
}

function formatTimestamp(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const mm = Math.floor(whole / 60);
  const ss = whole % 60;
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function summarizeTopText(lines: OcrHudLine[], maxLen = 80): string {
  if (!lines.length) return '';
  const joined = lines
    .slice(0, 3)
    .map((l) => l.text.trim())
    .filter(Boolean)
    .join(' | ')
    .replace(/\s+/g, ' ');
  return joined.length > maxLen ? `${joined.slice(0, maxLen - 3)}...` : joined;
}

function buildCachePaths(
  cacheDir: string,
  fileName: string,
  fileSize: number,
  tSec: number,
  mode: ReplayMode,
  width: number,
  height: number,
): { framePath: string; ocrJsonPath: string } {
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 60);
  const keyStr = `${fileName}|${fileSize}|${tSec.toFixed(3)}|${mode}|${width}x${height}`;
  const hash = createHash('sha256').update(keyStr).digest('hex').slice(0, 12);
  const tLabel = tSec.toFixed(2).replace(/\.00$/, '').replace('.', 'p');
  const stem = `${safeName}_${fileSize}_t${tLabel}_${mode}_${hash}`;
  return {
    framePath: path.join(cacheDir, `${stem}.jpg`),
    ocrJsonPath: path.join(cacheDir, `${stem}.ocr.json`),
  };
}

function readCachedOcr(ocrJsonPath: string): CachedOcrResult | null {
  try {
    if (!fs.existsSync(ocrJsonPath)) return null;
    const raw = JSON.parse(fs.readFileSync(ocrJsonPath, 'utf8')) as Partial<CachedOcrResult>;
    if (!Array.isArray(raw.lines)) return null;
    return raw as CachedOcrResult;
  } catch {
    return null;
  }
}

function computeStats(samples: number[]): { avg: number; p95: number } {
  if (samples.length === 0) return { avg: 0, p95: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const avg = Math.round((sum / sorted.length) * 10) / 10;
  const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  const p95 = Math.round(sorted[p95Idx]! * 10) / 10;
  return { avg, p95 };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }
  if (!args.video) {
    printUsage();
    throw new Error('Missing required --video <path> argument.');
  }

  const videoPath = path.resolve(args.video);
  if (!fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }

  const stat = fs.statSync(videoPath);
  const fileName = path.basename(videoPath);
  const fileSize = stat.size;
  const ffmpegPath = resolveFfmpeg(args.ffmpegPath);
  const workerPath = resolveWorkerScript(args.workerPath);
  const { width, height } = getDimensionsForMode(args.mode);

  fs.mkdirSync(args.cacheDir, { recursive: true });

  const probedDuration = await probeVideoDurationSec(ffmpegPath, videoPath);
  if (probedDuration === null && args.maxSec === null) {
    throw new Error(`Could not determine video duration for ${videoPath}. Pass --max-sec <sec> to proceed.`);
  }
  const durationSec = probedDuration ?? args.offsetSec + (args.maxSec ?? 0);
  if (args.offsetSec >= durationSec) {
    throw new Error(`--offset (${args.offsetSec}s) is past video duration (${durationSec.toFixed(1)}s).`);
  }

  const endSec =
    args.maxSec !== null ? Math.min(durationSec, args.offsetSec + args.maxSec) : durationSec;
  const timestamps: number[] = [];
  for (let t = args.offsetSec; t < endSec - 0.1; t += args.stepSec) {
    timestamps.push(Math.round(t * 1000) / 1000);
  }
  if (timestamps.length === 0) {
    timestamps.push(Math.round(args.offsetSec * 1000) / 1000);
  }

  console.log('=== ZeroFrame Offline Replay Match Detector ===');
  console.log(`Video:      ${videoPath} (${(fileSize / (1024 * 1024)).toFixed(1)} MB)`);
  console.log(`Game:       ${args.game}`);
  console.log(`Mode:       ${args.mode} (${width}x${height}, -q:v 6)`);
  console.log(
    `Window:     offset=${args.offsetSec}s, step=${args.stepSec}s, end=${endSec.toFixed(1)}s / ${durationSec.toFixed(1)}s (${timestamps.length} samples)`,
  );
  console.log(`FFmpeg:     ${ffmpegPath}`);
  console.log(`Worker:     ${workerPath}`);
  console.log(`Cache dir:  ${args.cacheDir}`);
  console.log('');
  console.log('MM:SS  classification   reason  (top matched text)');
  console.log('-----  ---------------  ---------------------------------------------');

  const countsByClass: Record<Ow2ScreenClassification, number> = {
    in_match: 0,
    match_start: 0,
    match_end: 0,
    menu_or_queue: 0,
    practice_range: 0,
    unknown: 0,
  };
  const ocrMsSamples: number[] = [];
  const transitions: TransitionEntry[] = [];
  let prevClass: Ow2ScreenClassification | null = null;
  let totalFrames = 0;
  let cacheHits = 0;
  let cacheMisses = 0;

  const worker = new OcrWorkerClient(workerPath);
  const onSignal = () => {
    void worker.shutdown().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    for (const tSec of timestamps) {
      const { framePath, ocrJsonPath } = buildCachePaths(
        args.cacheDir,
        fileName,
        fileSize,
        tSec,
        args.mode,
        width,
        height,
      );

      let ocrResult = readCachedOcr(ocrJsonPath);
      if (ocrResult) {
        cacheHits += 1;
      } else {
        cacheMisses += 1;
        const frameReady =
          fs.existsSync(framePath) && fs.statSync(framePath).size >= 100
            ? true
            : await extractFrame(ffmpegPath, videoPath, tSec, width, height, framePath);

        if (!frameReady) {
          continue;
        }

        const res = await worker.runOcr(framePath, args.mode);
        ocrResult = {
          fileName,
          fileSize,
          tSec,
          mode: args.mode,
          width,
          height,
          ocrMs: res.ocrMs,
          lines: res.lines,
          cachedAt: new Date().toISOString(),
        };
        try {
          fs.writeFileSync(ocrJsonPath, JSON.stringify(ocrResult), 'utf8');
        } catch {
          // Non-fatal cache write error
        }
      }

      totalFrames += 1;
      if (typeof ocrResult.ocrMs === 'number' && Number.isFinite(ocrResult.ocrMs)) {
        ocrMsSamples.push(ocrResult.ocrMs);
      }

      const { classification, reason } = classifyHudLinesForGame(args.game, ocrResult.lines);
      countsByClass[classification] += 1;

      if (classification !== prevClass) {
        const timestamp = formatTimestamp(tSec);
        const topText = summarizeTopText(ocrResult.lines);
        transitions.push({
          tSec,
          timestamp,
          from: prevClass,
          to: classification,
          reason,
          topText,
        });
        const suffix = topText ? `  (${topText})` : '';
        console.log(`${timestamp}  ${classification.padEnd(15)}  ${reason}${suffix}`);
        prevClass = classification;
      }
    }
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    await worker.shutdown();
  }

  const { avg: avgOcrMs, p95: p95OcrMs } = computeStats(ocrMsSamples);
  const report: ReplayReport = {
    video: videoPath,
    game: args.game,
    mode: args.mode,
    dimensions: `${width}x${height}`,
    stepSec: args.stepSec,
    offsetSec: args.offsetSec,
    durationSec: Math.round(durationSec * 10) / 10,
    maxSec: args.maxSec,
    cacheDir: args.cacheDir,
    cacheHits,
    cacheMisses,
    totalFrames,
    countsByClass,
    avgOcrMs,
    p95OcrMs,
    detectedTransitions: transitions,
  };

  console.log('');
  console.log('=== Summary ===');
  console.log(`Total frames:  ${totalFrames} (cache hits=${cacheHits}, misses=${cacheMisses})`);
  console.log(`OCR latency:   avg=${avgOcrMs} ms, p95=${p95OcrMs} ms`);
  console.log(
    `Class counts:  in_match=${countsByClass.in_match}, match_start=${countsByClass.match_start}, match_end=${countsByClass.match_end}, menu_or_queue=${countsByClass.menu_or_queue}, practice_range=${countsByClass.practice_range}, unknown=${countsByClass.unknown}`,
  );
  console.log(`Transitions:   ${transitions.length}`);
  console.log('');
  console.log('=== JSON Report ===');
  console.log(JSON.stringify(report, null, 2));
}

const entryArg = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (
  entryArg.endsWith('replayMatchDetector.js') ||
  entryArg.endsWith('replayMatchDetector.ts')
) {
  main().catch((err) => {
    console.error(`[replayMatchDetector] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
