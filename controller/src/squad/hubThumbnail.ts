// ZeroFrame Squad Hub: one small picture per clip, made on the host's PC once the upload is checked.
import { execFile } from 'node:child_process';
import os from 'node:os';

const MAX_BYTES = 1024 * 1024;

function grab(ffmpeg: string, file: string, atSec: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const child = execFile(
      ffmpeg,
      ['-hide_banner', '-v', 'error', '-nostdin', '-threads', '1', '-ss', String(atSec), '-i', file, '-map', '0:v:0', '-frames:v', '1',
        '-vf', "scale='min(640,iw)':-2", '-q:v', '5', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: MAX_BYTES, timeout: 20_000, windowsHide: true },
      (err, stdout) => resolve(!err && stdout.length > 4 && stdout[0] === 0xff && stdout[1] === 0xd8 ? stdout : null),
    );
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch { /* it already ended */ }
  });
}

/** A frame from 3 s in (a clip often opens on a black or loading picture), else the first one. */
export async function hubThumbnail(ffmpeg: string, file: string): Promise<Buffer | null> {
  return (await grab(ffmpeg, file, 3)) ?? grab(ffmpeg, file, 0);
}
