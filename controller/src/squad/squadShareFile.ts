// ZeroFrame Squad — turns a library recording into a file the squad accepts (v9.1.0).
// The hub takes MP4 only, up to 10 minutes and 1 GB, while recordings are MKV with four sound tracks. A browser also
// plays only the first sound track, so a copy with one mixed track is made. This runs only while no game is open.
import fs from 'node:fs';
import path from 'node:path';
import { MAX_UPLOAD_BYTES, SquadError } from './contracts.js';
import { renderPovExtract, type MultiPovRunOptions } from './multiPovExporter.js';

export const SHARE_MAX_SEC = 600;
/** Keeps 10 minutes well below 1 GB and lets friends watch over an ordinary home upload. */
export const SHARE_VIDEO_KBPS = 9_000;

export interface ShareSource {
  filePath: string;
  title: string;
  durationSec?: number | null;
  codec?: string | null;
  trackCount?: number | null;
  sizeBytes?: number | null;
}
export interface SharePlan {
  /** The file goes up as it is. */
  asIs: boolean;
  startSec: number;
  durationSec: number | null;
  has4Tracks: boolean;
  hasAudio: boolean;
  includesVoiceChat: boolean;
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** Decides up front, so a refusal shows at once and not after an upload of many minutes. */
export function planShare(src: ShareSource, part: { startSec?: number; endSec?: number; includeVoiceChat: boolean }): SharePlan {
  const total = finite(src.durationSec);
  const start = Math.max(0, part.startSec ?? 0);
  const end = Math.min(part.endSec ?? total ?? Infinity, total ?? Infinity);
  if (end <= start) throw new SquadError('invalid_request', 'The end must come after the start.');
  const wanted = Number.isFinite(end) ? end - start : null;
  if (wanted !== null && wanted > SHARE_MAX_SEC + 0.5) {
    throw new SquadError('invalid_request', 'A squad clip can be 10 minutes long. Choose a part of this recording.');
  }
  const length = wanted === null ? null : Math.min(wanted, SHARE_MAX_SEC);
  const whole = start === 0 && length === wanted && (total === null || end >= total);
  const has4Tracks = (src.trackCount ?? 0) >= 4;
  const size = src.sizeBytes ?? 0;
  const asIs = whole && path.extname(src.filePath).toLowerCase() === '.mp4' && (src.trackCount ?? 1) <= 1
    && (!src.codec || /^(h264|avc1?)$/i.test(src.codec)) && size <= MAX_UPLOAD_BYTES;
  return { asIs, startSec: start, durationSec: length, has4Tracks, hasAudio: src.trackCount !== 0, includesVoiceChat: has4Tracks ? part.includeVoiceChat : true };
}

export async function renderShareFile(
  src: ShareSource, plan: SharePlan, outputPath: string, run: MultiPovRunOptions, render: typeof renderPovExtract = renderPovExtract,
): Promise<string> {
  if (!fs.existsSync(src.filePath)) throw new SquadError('not_found', 'The recording is no longer there.', 404);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  await render({
    inputPath: src.filePath, outputPath, startSec: plan.startSec, durationSec: plan.durationSec ?? SHARE_MAX_SEC,
    maxSec: SHARE_MAX_SEC, videoKbps: SHARE_VIDEO_KBPS, has4Tracks: plan.has4Tracks, hasAudio: plan.hasAudio, includeDiscordAudio: plan.includesVoiceChat,
  }, { timeoutMs: 45 * 60_000, ...run });
  return outputPath;
}
