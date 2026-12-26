import fs from 'node:fs';
import path from 'node:path';
import { limitThreads, runInBackground } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary } from './binaryResolver.js';

/** v9.0.0: answers "does recording work on this PC?" before the first match instead of during it. */
export interface TestRecordingResult {
  ok: boolean;
  /** OBS records and saves, but the picture or the sound could not be checked. */
  incomplete?: boolean;
  /** Plain words, shown to the player as is. */
  message: string;
  durationSec: number | null;
  sizeBytes: number | null;
  folder: string | null;
}

export interface TestRecordingDeps {
  start: () => Promise<unknown>;
  /** Resolves once OBS confirmed that it stopped. */
  stop: () => Promise<unknown>;
  getRecordingPath: () => string | null;
  isRecording: () => Promise<boolean | null>;
  probe: (file: string) => Promise<{ probed: boolean; durationSec: number; sizeBytes: number; error?: string }>;
  /** Is there really something to see and hear in the file? Null when it could not be checked. */
  inspect?: (file: string) => Promise<TestVideoContent | null>;
  /** The game that is open right now. Without one a black, silent picture is normal. */
  gameName?: string | null;
  /** The clips folder. In the player's own OBS profile OBS writes elsewhere and matches are moved here afterwards. */
  clipsDir?: string;
  /** Another encoder, when OBS refuses to record with the current one. Null when there is none. */
  tryOtherEncoder?: () => Promise<string | null>;
  /** A match (or another recording job) needs OBS: end the test at once. */
  shouldAbort: () => boolean;
  /** Called with the file as soon as it is known, so it never lands in the library. */
  onFile?: (file: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  seconds?: number;
}

export interface TestVideoContent {
  black: boolean;
  silent: boolean;
}

/** Reads what FFmpeg's blackdetect and volumedetect wrote about a whole file. */
export function parseTestVideoContent(log: string, durationSec: number): TestVideoContent {
  const black = [...log.matchAll(/black_duration:\s*([\d.]+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
  const peak = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(log)?.[1];
  return {
    black: durationSec > 0 && black >= durationSec * 0.9,
    silent: peak === undefined || peak === '-inf' || Number(peak) <= -80,
  };
}

export function inspectTestVideo(file: string): Promise<TestVideoContent | null> {
  const args = ['-hide_banner', '-nostats', '-i', file, '-vf', 'fps=5,scale=320:-2,blackdetect=d=0.2:pix_th=0.08', '-af', 'volumedetect', '-f', 'null', '-'];
  return runInBackground(resolveFfmpegBinary(), limitThreads(args), { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }).then(
    ({ stderr }) => {
      const log = String(stderr);
      const time = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(log);
      return time ? parseTestVideoContent(log, Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3])) : null;
    },
    () => null,
  );
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The test does not try again by itself, and "OBS did not start" need not be said twice. */
function startFailure(err: unknown, otherEncoder: boolean): string {
  const why = text(err)
    .replace(/\s*ZeroFrame keeps trying\.?/i, '')
    .replace(/^OBS (?:could not start|is not starting) the recording\.?\s*/i, '');
  const said = `OBS could not start the recording${otherEncoder ? ', also not with another encoder' : ''}`;
  return `${said}${why ? `: ${why.replace(/\.$/, '')}` : ''}. Check the encoder and the recording folder in OBS, then test again.`;
}

async function removeTestFile(file: string, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      fs.unlinkSync(file);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      await sleep(500); // OBS or a virus scanner still holds it
    }
  }
}

export async function runTestRecording(deps: TestRecordingDeps): Promise<TestRecordingResult> {
  const sleep = deps.sleep ?? wait;
  const now = deps.now ?? Date.now;
  const seconds = deps.seconds ?? 8;
  const fail = (message: string, folder: string | null = null): TestRecordingResult => ({
    ok: false,
    message,
    durationSec: null,
    sizeBytes: null,
    folder,
  });

  let switchedTo: string | null = null;
  try {
    await deps.start();
  } catch (first) {
    switchedTo = (await deps.tryOtherEncoder?.().catch(() => null)) ?? null;
    if (!switchedTo) return fail(startFailure(first, false));
    try {
      await deps.start();
    } catch (second) {
      return fail(startFailure(second, true));
    }
  }

  const startedAt = now();
  let file: string | null = null;
  let died = false;
  let aborted = false;
  while (now() - startedAt < seconds * 1000) {
    if (!file) {
      file = deps.getRecordingPath();
      if (file) deps.onFile?.(file);
    }
    if (deps.shouldAbort()) {
      aborted = true;
      break;
    }
    await sleep(250);
    if (now() - startedAt > 1_500 && (await deps.isRecording()) === false) {
      died = true;
      break;
    }
  }
  file ??= deps.getRecordingPath();
  if (file) deps.onFile?.(file);

  if (!died) {
    try {
      await deps.stop();
    } catch (err) {
      return fail(`The recording started, but OBS did not stop it: ${text(err)}. Stop it in OBS.`);
    }
  }
  const folder = file ? path.dirname(file) : null;
  if (aborted) {
    if (file) await removeTestFile(file, sleep);
    return fail('The test was stopped because a match needs OBS. Run it again later.', folder);
  }
  if (!file) return fail('OBS recorded, but did not say where. Check the recording folder in OBS.');

  let info = await deps.probe(file);
  for (let attempt = 0; attempt < 6 && !(info.probed && info.durationSec > 0); attempt++) {
    await sleep(500); // OBS is still finishing the file
    info = await deps.probe(file);
  }
  const content = !died && info.probed && info.sizeBytes > 0 ? ((await deps.inspect?.(file).catch(() => null)) ?? null) : null;
  await removeTestFile(file, sleep);
  if (died) return fail('The recording stopped by itself after a moment. Check free disk space and the OBS encoder.', folder);
  if (!(info.sizeBytes > 0)) return fail(`OBS wrote no data to ${folder}.`, folder);
  if (!info.probed) return fail('OBS wrote a file that cannot be played.', folder);
  if (info.durationSec < Math.min(3, seconds / 2)) {
    return fail(`Only ${info.durationSec.toFixed(1)} of ${seconds} seconds arrived in the file. OBS may be overloaded.`, folder);
  }
  const changed = switchedTo ? ` The encoder was changed to ${switchedTo}, because the old one failed.` : '';
  if (deps.gameName && content?.black) {
    return fail(
      `OBS saved the video, but the picture is black although ${deps.gameName} is open. Bring the game to the front and test again. If it stays black, run step 2 of the setup guide.${changed}`,
      folder,
    );
  }
  const saved = `OBS records and saves on this PC: ${Math.round(info.durationSec)} seconds were written to ${folder} and removed again.${
    deps.clipsDir && folder && path.resolve(folder).toLowerCase() !== path.resolve(deps.clipsDir).toLowerCase()
      ? ' Finished matches are moved to your clips folder.'
      : ''
  }`;
  const missing =
    deps.inspect && content === null
      ? ' Picture and sound could not be checked.'
      : content?.black
        ? ' No game is open, so there was no picture to check. Test again with your game open to be sure.'
        : content?.silent
          ? deps.gameName
            ? ` The picture is fine, but there is no sound. Check that ${deps.gameName} is not muted.`
            : ' The picture is there, but no sound was playing.'
          : '';
  return {
    ok: true,
    ...(missing ? { incomplete: true } : {}),
    message: `${missing ? saved : saved.replace('OBS records', 'Recording works. OBS records')}${missing}${changed}`,
    durationSec: info.durationSec,
    sizeBytes: info.sizeBytes,
    folder,
  };
}