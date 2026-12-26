/** Single pictures of recordings, for the cards and for the big picture on Home. */
import fs from 'node:fs';
import path from 'node:path';
import { getCacheRoot } from '../paths.js';
import { limitThreads, runInBackground } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary } from './binaryResolver.js';

const thumbInFlight = new Map<string, Promise<string | null>>();
const MAX_CONCURRENT_THUMBS = 3;
let activeThumbJobs = 0;
const thumbWaitQueue: Array<() => void> = [];

function acquireThumbSlot(): Promise<void> {
  if (activeThumbJobs < MAX_CONCURRENT_THUMBS) {
    activeThumbJobs += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    thumbWaitQueue.push(() => {
      activeThumbJobs += 1;
      resolve();
    });
  });
}

function releaseThumbSlot(): void {
  activeThumbJobs = Math.max(0, activeThumbJobs - 1);
  const next = thumbWaitQueue.shift();
  if (next) next();
}

const PICTURE_W = 160;
const PICTURE_H = 90;

/** Brightness (0-255), sharpness (mean step between neighbours) and red cast of a small RGB picture. */
export function measurePicture(rgb: Uint8Array, width = PICTURE_W): { light: number; detail: number; red: boolean } {
  let r = 0;
  let g = 0;
  let b = 0;
  let steps = 0;
  const count = Math.floor(rgb.length / 3);
  const luma = (i: number): number => 0.3 * rgb[i * 3]! + 0.59 * rgb[i * 3 + 1]! + 0.11 * rgb[i * 3 + 2]!;
  for (let i = 0; i < count; i += 1) {
    r += rgb[i * 3]!;
    g += rgb[i * 3 + 1]!;
    b += rgb[i * 3 + 2]!;
    if (i % width !== 0) steps += Math.abs(luma(i) - luma(i - 1));
  }
  const n = Math.max(1, count);
  return { light: (0.3 * r + 0.59 * g + 0.11 * b) / n, detail: steps / n, red: r > 1.6 * Math.max(g, b, n) };
}

/** The wanted moment, or the nearest one around it with a usable picture. */
async function findGoodPictureSec(filePath: string, sec: number, stopWhen: () => boolean): Promise<number> {
  let best = { sec, score: -1 };
  for (const shift of [0, -2, 4, -8, 12, 25, -25]) {
    const at = sec + shift;
    if (at < 0) continue;
    if (stopWhen()) break;
    let rgb: Buffer;
    try {
      const { stdout } = await runInBackground(
        resolveFfmpegBinary(),
        limitThreads(['-v', 'error', '-skip_frame', 'nokey', '-ss', at.toFixed(2), '-i', filePath, '-frames:v', '1', '-vf',
          `scale=${PICTURE_W}:${PICTURE_H}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']),
        { timeout: 15_000, stopWhen },
      );
      rgb = stdout;
    } catch {
      continue;
    }
    if (rgb.length < PICTURE_W * PICTURE_H * 3) continue; // past the end
    const p = measurePicture(rgb);
    if (!p.red && p.light >= 45 && p.light <= 215 && p.detail >= 4) return at;
    const score = (p.red ? 0.2 : 1) * Math.min(p.light, 120) * Math.min(p.detail, 8);
    if (score > best.score) best = { sec: at, score };
  }
  return best.sec;
}

export async function ensureSingleFrameThumb(
  clipsDir: string,
  clipFilePath: string,
  clipId: string,
  sec: number,
  width: number,
  /** True while the player is in a match: only pictures that exist already. */
  cachedOnly: () => boolean = () => false,
  /** Look around `sec` for a picture that is bright and sharp: no black screen, no red death screen. */
  pick = false,
): Promise<string | null> {
  if (!clipFilePath || !fs.existsSync(clipFilePath)) return null;
  const clampedW = Math.min(2560, Math.max(120, Math.round(width / 2) * 2));
  /** For the big picture on Home: sharp, and never wider than the recording. */
  const large = clampedW > 640;
  const clampedSec = Math.max(0, Number(sec.toFixed(1)));
  const cacheDir = path.join(getCacheRoot(clipsDir), 'thumbs');
  fs.mkdirSync(cacheDir, { recursive: true });
  const safeId = clipId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const outJpg = path.join(cacheDir, `${safeId}_${pick ? 'p' : 't'}${Math.round(clampedSec * 10)}_w${clampedW}.jpg`);
  if (fs.existsSync(outJpg) && fs.statSync(outJpg).size > 512) {
    return outJpg;
  }

  if (cachedOnly()) return null;

  const key = outJpg.toLowerCase();
  const existing = thumbInFlight.get(key);
  if (existing) return existing;

  const work = (async () => {
    const tmpOut = `${outJpg}.${Date.now()}.tmp.jpg`;
    await acquireThumbSlot();
    try {
      if (cachedOnly()) return null; // a match began while this picture was in line
      const ffmpegBin = resolveFfmpegBinary();
      const useSec = pick ? await findGoodPictureSec(clipFilePath, clampedSec, cachedOnly) : clampedSec;
      if (cachedOnly()) return null;
      const takeFrame = async (exact: boolean): Promise<boolean> => {
        await runInBackground(
          ffmpegBin,
          limitThreads([
            '-y',
            '-v',
            'error',
            ...(exact ? [] : ['-skip_frame', 'nokey']),
            '-ss',
            useSec.toFixed(2),
            '-i',
            clipFilePath,
            '-frames:v',
            '1',
            '-vf',
            large ? `scale='trunc(min(${clampedW},iw)/2)*2':-2:flags=lanczos` : `scale=${clampedW}:-2:flags=fast_bilinear`,
            '-q:v',
            large ? '2' : '5',
            tmpOut,
          ]),
          { timeout: exact ? 5_000 : 15_000, stopWhen: cachedOnly },
        );
        return fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 512;
      };
      // The exact frame needs every frame since the last keyframe. When that takes too long, the keyframe has to do.
      // `pick` judged a keyframe, so it has to show that one.
      let done = large && !pick && (await takeFrame(true).catch(() => false));
      if (cachedOnly()) return null;
      done ||= await takeFrame(false);
      if (done) {
        fs.renameSync(tmpOut, outJpg);
        return outJpg;
      }
    } catch {
      // swallow thumbnail errors and clean up in finally
    } finally {
      releaseThumbSlot();
      try {
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      } catch {
        // ignore
      }
      thumbInFlight.delete(key);
    }
    return null;
  })();

  thumbInFlight.set(key, work);
  return work;
}
