import fs from 'node:fs';
import path from 'node:path';
import { getCacheRoot } from '../paths.js';
import { limitThreads, runInBackground } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary } from './binaryResolver.js';
import type { HardwareVideoEncoder } from './exporter.js';

const MAX_SEC = 15;
const KEEP_FILES = 40;
const inFlight = new Map<string, Promise<string | null>>();
type MomentSource = { id: string; file_path: string; media_revision?: number | null; codec?: string | null };

const range = (fromSec: number, toSec: number): { from: number; len: number } => {
  const from = Math.max(0, Math.round(fromSec * 10) / 10);
  return { from, len: Math.min(MAX_SEC, Math.round((toSec - from) * 10) / 10) };
};
/** Where the excerpt lies, or will lie. Null for a range that makes no sense. */
export function momentFile(clipsDir: string, clip: MomentSource, fromSec: number, toSec: number): string | null {
  const { from, len } = range(fromSec, toSec);
  if (!(len >= 1)) return null;
  const safeId = clip.id.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(getCacheRoot(clipsDir), 'moments', `${safeId}_r${clip.media_revision ?? 1}_${Math.round(from * 10)}_${Math.round(len * 10)}_v2.mp4`);
}

const ENCODER: Record<HardwareVideoEncoder, string[]> = {
  nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-b:v', '0', '-maxrate', '16M', '-bufsize', '16M'],
  amf: ['-c:v', 'h264_amf', '-quality', 'balanced', '-rc', 'vbr_peak', '-b:v', '11M', '-maxrate', '16M', '-bufsize', '16M'],
  qsv: ['-c:v', 'h264_qsv', '-preset', 'faster', '-b:v', '11M', '-maxrate', '16M', '-bufsize', '16M'],
  cpu: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-maxrate', '16M', '-bufsize', '16M'],
};

/**
 * A few silent seconds of a recording for the moving picture on Home. Encoded so that it starts on its first picture and
 * is light to play; when that does not work the pictures are copied as they are.
 */
export async function ensureMomentClip(
  clipsDir: string,
  clip: MomentSource,
  fromSec: number,
  toSec: number,
  blocked: () => boolean,
  encoder: HardwareVideoEncoder = 'cpu',
): Promise<string | null> {
  const out = momentFile(clipsDir, clip, fromSec, toSec);
  if (!out) return null;
  if (fs.existsSync(out)) {
    try { const now = new Date(); fs.utimesSync(out, now, now); } catch { /* only for the clean-up */ }
    return out;
  }
  if (blocked()) return null;
  const running = inFlight.get(out);
  if (running) return running;
  const { from, len } = range(fromSec, toSec);
  const work = (async () => {
    const tmp = `${out}.${Date.now()}.tmp.mp4`;
    const run = (codec: string[]) => runInBackground(
      resolveFfmpegBinary(),
      limitThreads(['-y', '-v', 'error', '-ss', from.toFixed(1), '-i', clip.file_path, '-t', len.toFixed(1), '-map', '0:v:0', ...codec, '-movflags', '+faststart', tmp]),
      { timeout: 60_000, stopWhen: blocked },
    );
    const encode = (e: HardwareVideoEncoder) => run(['-vf', "scale='trunc(min(1920,iw)/2)*2':-2:flags=bicubic", ...ENCODER[e], '-g', '60', '-bf', '0', '-pix_fmt', e === 'qsv' ? 'nv12' : 'yuv420p']);
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const ways = [...(encoder === 'cpu' ? [] : [() => encode(encoder)]), () => encode('cpu'), () => run(['-c', 'copy', ...(/hevc|h265/i.test(clip.codec ?? '') ? ['-tag:v', 'hvc1'] : [])])];
      for (const way of ways) {
        if (blocked()) return null;
        try {
          await way();
          fs.renameSync(tmp, out);
          prune(path.dirname(out), out);
          return out;
        } catch { /* the next way */ }
      }
      return null; // the still picture stays
    } finally {
      fs.rmSync(tmp, { force: true });
      inFlight.delete(out);
    }
  })();
  inFlight.set(out, work);
  return work;
}

function prune(dir: string, keep: string): void {
  const files = fs.readdirSync(dir).filter((n) => n.endsWith('.mp4') && !n.endsWith('.tmp.mp4')).map((n) => path.join(dir, n)).filter((f) => f !== keep);
  const old = files.filter((f) => !f.endsWith('_v2.mp4')); // from 10.1.0, never asked for again
  const byAge = files.filter((f) => f.endsWith('_v2.mp4')).map((f) => ({ f, at: fs.statSync(f).mtimeMs })).sort((a, b) => b.at - a.at);
  for (const f of [...old, ...byAge.slice(KEEP_FILES - 1).map((x) => x.f)]) {
    try { fs.unlinkSync(f); } catch { /* still playing: next time */ }
  }
}
