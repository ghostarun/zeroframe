import { obsConfigDir } from './obsConfigDir.js';
import fs from 'node:fs';
import path from 'node:path';

/**
 * v9.0.0: which recording encoders this PC really has. OBS lists them in its log at every start; the GPU brand
 * alone says nothing about HEVC support, laptops have two GPUs, and older OBS versions use other ids.
 */

export interface RecordingEncoder {
  id: string;
  vendor: 'nvidia' | 'amd' | 'intel' | 'software';
  codec: 'hevc' | 'h264';
  label: string;
  settings: Record<string, unknown>;
}

const NVENC_SETTINGS = {
  keyint_sec: 2,
  preset2: 'p1',
  preset: 'p1',
  tune: 'hq',
  multipass: 'disabled',
  lookahead: false,
  psycho_aq: false,
  adaptive_quantization: false,
  bf: 0,
  repeat_headers: false,
};
const HEVC_RATE = { rate_control: 'VBR', bitrate: 6500, max_bitrate: 9000, profile: 'main' };
const H264_RATE = { rate_control: 'VBR', bitrate: 10_000, max_bitrate: 14_000, profile: 'high' };

/** Best first within each vendor; x264 always works and is therefore last. */
export const RECORDING_ENCODERS: readonly RecordingEncoder[] = [
  { id: 'obs_nvenc_hevc_tex', vendor: 'nvidia', codec: 'hevc', label: 'NVIDIA HEVC', settings: { ...HEVC_RATE, ...NVENC_SETTINGS } },
  { id: 'jim_hevc_nvenc', vendor: 'nvidia', codec: 'hevc', label: 'NVIDIA HEVC (older OBS)', settings: { ...HEVC_RATE, ...NVENC_SETTINGS } },
  { id: 'obs_nvenc_h264_tex', vendor: 'nvidia', codec: 'h264', label: 'NVIDIA H.264', settings: { ...H264_RATE, ...NVENC_SETTINGS } },
  { id: 'jim_nvenc', vendor: 'nvidia', codec: 'h264', label: 'NVIDIA H.264 (older OBS)', settings: { ...H264_RATE, ...NVENC_SETTINGS } },
  { id: 'h265_texture_amf', vendor: 'amd', codec: 'hevc', label: 'AMD HEVC', settings: { ...HEVC_RATE, keyint_sec: 2, preset: 'speed', bf: 0 } },
  { id: 'h264_texture_amf', vendor: 'amd', codec: 'h264', label: 'AMD H.264', settings: { ...H264_RATE, keyint_sec: 2, preset: 'speed', bf: 0 } },
  { id: 'obs_qsv11_hevc', vendor: 'intel', codec: 'hevc', label: 'Intel HEVC', settings: { ...HEVC_RATE, keyint_sec: 2, target_usage: 'TU7', bframes: 0 } },
  { id: 'obs_qsv11_v2', vendor: 'intel', codec: 'h264', label: 'Intel H.264', settings: { ...H264_RATE, keyint_sec: 2, target_usage: 'TU7', bframes: 0 } },
  {
    id: 'obs_x264',
    vendor: 'software',
    codec: 'h264',
    label: 'x264 (processor)',
    settings: { rate_control: 'VBR', bitrate: 8000, keyint_sec: 2, preset: 'ultrafast', tune: 'zerolatency', bf: 0 },
  },
];

/** Video encoder ids from an OBS log, or null when the log has no such list (older OBS). */
export function parseAvailableEncoders(logText: string): string[] | null {
  const lines = logText.split(/\r?\n/);
  let at = -1;
  lines.forEach((line, i) => {
    if (/\bVideo Encoders:\s*$/.test(line)) at = i;
  });
  if (at < 0) return null;
  const ids: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const m = /-\s+([a-z0-9_]+)\s+\(/i.exec(line);
    if (!m) break;
    ids.push(m[1]!);
  }
  return ids.length > 0 ? ids : null;
}

/** Reads the newest OBS log. Null = unknown, which must be treated as "could be anything". */
export function readAvailableObsEncoders(appData?: string): string[] | null {
  try {
    const dir = path.join(appData ? path.join(appData, 'obs-studio') : obsConfigDir(), 'logs');
    const logs = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.txt'))
      .map((f) => ({ f, at: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
      .slice(0, 3);
    for (const { f } of logs) {
      const fd = fs.openSync(path.join(dir, f), 'r');
      try {
        const buf = Buffer.alloc(256 * 1024);
        const read = fs.readSync(fd, buf, 0, buf.length, 0);
        const found = parseAvailableEncoders(buf.toString('utf8', 0, read));
        if (found) return found;
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // no OBS yet, or a portable one
  }
  return null;
}

/** All encoders worth trying on this PC, best first: the vendor's own, then any other hardware, then the processor. */
export function encoderCandidates(
  vendor: RecordingEncoder['vendor'],
  available: readonly string[] | null,
): RecordingEncoder[] {
  const usable = RECORDING_ENCODERS.filter((e) => available === null || available.includes(e.id) || e.id === 'obs_x264');
  const software = usable.filter((e) => e.vendor === 'software');
  const own = usable.filter((e) => e.vendor === vendor && e.vendor !== 'software');
  // Without the list another vendor's encoder is only a guess that costs a failed start.
  const others = available === null ? [] : usable.filter((e) => e.vendor !== vendor && e.vendor !== 'software');
  return [...own, ...others, ...software];
}

/** The next encoder to try after `current` failed, or null when everything was tried. */
export function nextRecordingEncoder(
  current: string,
  available: readonly string[] | null,
  failed: ReadonlySet<string>,
): RecordingEncoder | null {
  const vendor = RECORDING_ENCODERS.find((e) => e.id === current)?.vendor ?? 'software';
  return encoderCandidates(vendor, available).find((e) => e.id !== current && !failed.has(e.id)) ?? null;
}
