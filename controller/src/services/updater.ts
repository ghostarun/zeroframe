import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAppVersion } from '../version.js';

export const DEFAULT_UPDATES_REPO = 'ghostarun/zeroframe-releases';

export interface ReleaseUpdateInfo {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  installerUrl: string | null;
  installerName: string | null;
  installerSizeMb: number | null;
  checksumsUrl: string | null;
  publishedAt: string | null;
  notesPreview: string | null;
  checkedAt: string;
  error?: string | null;
}

export interface UpdateDownloadResult {
  ok: true;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  checksumVerified: boolean;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    String(v || '0.0.0')
      .replace(/^v/i, '')
      .split('-')[0]!
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (m) {
      map.set(m[2]!.trim(), m[1]!.toLowerCase());
    }
  }
  return map;
}

let cachedUpdateCheck: { checkedAtMs: number; info: ReleaseUpdateInfo } | null = null;

export async function checkForZeroFrameUpdates(opts?: {
  currentVersion?: string;
  repo?: string;
  forceRefresh?: boolean;
  fetchFn?: typeof fetch;
}): Promise<ReleaseUpdateInfo> {
  const currentVersion = getAppVersion(opts?.currentVersion);
  const repo = opts?.repo || DEFAULT_UPDATES_REPO;
  const fetchFn = opts?.fetchFn ?? globalThis.fetch.bind(globalThis);
  const nowMs = Date.now();

  if (!opts?.forceRefresh && cachedUpdateCheck && nowMs - cachedUpdateCheck.checkedAtMs < 10 * 60_000) {
    return cachedUpdateCheck.info;
  }

  try {
    const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `ZeroFrame/${currentVersion}`,
      },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) {
      throw new Error(`GitHub releases API returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      tag_name?: string;
      html_url?: string;
      published_at?: string;
      body?: string;
      assets?: Array<{ name?: string; size?: number; browser_download_url?: string }>;
    };
    const latestVersion = String(data.tag_name || '').replace(/^v/i, '') || null;
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const installer = assets.find((a) => /^ZeroFrame-Setup-v.*\.exe$/i.test(String(a.name || '')));
    const checksums = assets.find((a) => String(a.name || '').toUpperCase() === 'SHA256SUMS.TXT');
    const updateAvailable = Boolean(latestVersion && compareSemver(latestVersion, currentVersion) > 0);

    const info: ReleaseUpdateInfo = {
      currentVersion,
      latestVersion,
      updateAvailable,
      releaseUrl: data.html_url || `https://github.com/${repo}/releases/latest`,
      installerUrl: installer?.browser_download_url || null,
      installerName: installer?.name || null,
      installerSizeMb:
        typeof installer?.size === 'number' ? Number((installer.size / (1024 * 1024)).toFixed(1)) : null,
      checksumsUrl: checksums?.browser_download_url || null,
      publishedAt: data.published_at || null,
      notesPreview: data.body ? String(data.body).slice(0, 600) : null,
      checkedAt: new Date(nowMs).toISOString(),
      error: null,
    };
    cachedUpdateCheck = { checkedAtMs: nowMs, info };
    return info;
  } catch (err) {
    const failedInfo: ReleaseUpdateInfo = {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: `https://github.com/${repo}/releases/latest`,
      installerUrl: null,
      installerName: null,
      installerSizeMb: null,
      checksumsUrl: null,
      publishedAt: null,
      notesPreview: null,
      checkedAt: new Date(nowMs).toISOString(),
      error: err instanceof Error ? err.message : 'Update check failed',
    };
    // Cache failed checks for 10 min too so repeated refreshes don't burn GitHub's 60 req/hr limit (B8)
    cachedUpdateCheck = { checkedAtMs: nowMs, info: failedInfo };
    return failedInfo;
  }
}

export function resetUpdateCheckCacheForTest(): void {
  cachedUpdateCheck = null;
}

/** A slow connection may take as long as it needs. Only a download that stands still this long is given up. */
const DOWNLOAD_STALL_MS = 30_000;
/** Waits before a broken download is continued. Given up when none of these tries gets further. */
const DOWNLOAD_RETRY_WAITS_MS = [2_000, 5_000, 15_000];

export interface UpdateDownloadProgress {
  receivedBytes: number;
  totalBytes: number | null;
}

let downloadProgress: UpdateDownloadProgress | null = null;

/** null while no installer is being downloaded. */
export function getUpdateDownloadProgress(): UpdateDownloadProgress | null {
  return downloadProgress ? { ...downloadProgress } : null;
}

async function hashFile(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const part of fs.createReadStream(file)) hash.update(part as Buffer);
  return hash.digest('hex');
}

const UNCHECKED_UPDATE = 'The update could not be checked, so it was not downloaded. Your version stays as it is. Try again later.';
const DAMAGED_UPDATE = 'The downloaded update is damaged, so it was deleted. Your version stays as it is. Try again later.';

/** What went wrong in plain words. A download never touches the installed version. */
function describeDownloadError(err: unknown): Error {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOSPC') {
    return new Error('There is not enough free space on the Windows drive for the update. Free some space and try again.');
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') {
    return new Error('The update could not be saved because another program is using the file. Try again in a moment.');
  }
  const detail = err instanceof Error ? err.message : String(err);
  if (detail === DAMAGED_UPDATE) return err as Error;
  return new Error(`The update could not be downloaded (${detail}). Check your internet connection and try again.`);
}

export async function downloadVerifiedInstallerUpdate(opts?: {
  repo?: string;
  outputDir?: string;
  fetchFn?: typeof fetch;
  retryWaitsMs?: number[];
  /** True while a game is open: the download stands still and then goes on where it stopped. */
  waitWhile?: () => boolean;
  waitPollMs?: number;
}): Promise<UpdateDownloadResult> {
  const retryWaitsMs = opts?.retryWaitsMs ?? DOWNLOAD_RETRY_WAITS_MS;
  const fetchFn = opts?.fetchFn ?? globalThis.fetch.bind(globalThis);
  const info = await checkForZeroFrameUpdates({ repo: opts?.repo, forceRefresh: true, fetchFn });
  if (!info.installerUrl || !info.installerName) {
    throw new Error(
      info.error
        ? `The update could not be found (${info.error}). Check your internet connection and try again.`
        : 'The latest version has no installer yet. Try again later.',
    );
  }
  if (!info.installerUrl.startsWith('https://github.com/ghostarun/zeroframe-releases/')) {
    throw new Error('The update points to an unknown address, so it was not downloaded.');
  }

  // Fail-closed SHA-256 verification (B8): refuse unverified installers if SHA256SUMS.txt is missing or omits the asset
  if (!info.checksumsUrl || !info.checksumsUrl.startsWith('https://github.com/ghostarun/zeroframe-releases/')) {
    throw new Error(UNCHECKED_UPDATE);
  }
  const sumRes = await fetchFn(info.checksumsUrl, { signal: AbortSignal.timeout(10_000) }).catch((err: unknown) => {
    throw describeDownloadError(err);
  });
  if (!sumRes.ok) {
    throw new Error(`${UNCHECKED_UPDATE} (HTTP ${sumRes.status})`);
  }
  const sums = parseSha256Sums(await sumRes.text());
  const expectedSha = sums.get(info.installerName) ?? null;
  if (!expectedSha) {
    throw new Error(UNCHECKED_UPDATE);
  }

  const outDir = opts?.outputDir || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'updates');
  fs.mkdirSync(outDir, { recursive: true });
  const filePath = path.join(outDir, path.basename(info.installerName));
  const partialPath = `${filePath}.partial`;
  // Downloaded before, for example when a match started just then.
  if (fs.existsSync(filePath)) {
    const sha256 = await hashFile(filePath).catch(() => null);
    if (sha256 === expectedSha) {
      const sizeBytes = fs.statSync(filePath).size;
      return { ok: true, filePath, fileName: path.basename(filePath), sizeBytes, sha256, checksumVerified: true };
    }
  }

  let hash = crypto.createHash('sha256');
  let sizeBytes = 0;
  let totalBytes: number | null = null;
  let stallTimer: NodeJS.Timeout | undefined;
  let stalled = false;

  /** Streams into the .partial file while hashing. Returns the error when the connection broke before the end. */
  const readUntilBreak = async (file: fs.promises.FileHandle): Promise<{ broken: unknown; paused?: true } | null> => {
    const stall = new AbortController();
    const restartStallTimer = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        stall.abort();
      }, DOWNLOAD_STALL_MS);
    };
    stalled = false;
    restartStallTimer();
    let binRes: Response;
    try {
      binRes = await fetchFn(info.installerUrl!, {
        signal: stall.signal,
        ...(sizeBytes > 0 ? { headers: { Range: `bytes=${sizeBytes}-` } } : {}),
      });
    } catch (err) {
      return { broken: err };
    }
    if (!binRes.ok && binRes.status !== 416) {
      const failed = new Error(`Installer download failed with HTTP ${binRes.status}`);
      if (sizeBytes === 0) throw failed;
      return { broken: failed };
    }
    if (sizeBytes > 0) {
      const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(binRes.headers.get('content-range') ?? '');
      const continues =
        binRes.status === 206 && Number(range?.[1]) === sizeBytes && (totalBytes === null || Number(range?.[2]) === totalBytes);
      if (!continues) {
        // The server cannot go on where the download broke, so it starts from the beginning.
        await file.truncate(0);
        hash = crypto.createHash('sha256');
        sizeBytes = 0;
        if (binRes.status !== 200) {
          await binRes.body?.cancel().catch(() => undefined);
          return { broken: new Error('The server did not continue the download.') };
        }
      }
    }
    if (sizeBytes === 0) {
      const announcedBytes = Number(binRes.headers.get('content-length'));
      totalBytes = announcedBytes > 0 ? announcedBytes : null;
    }
    downloadProgress = { receivedBytes: sizeBytes, totalBytes };
    const reader = binRes.body?.getReader();
    while (reader) {
      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await reader.read();
      } catch (err) {
        if (sizeBytes === totalBytes) return null;
        return { broken: err };
      }
      if (part.done) break;
      if (part.value.byteLength === 0) continue;
      hash.update(part.value);
      for (let done = 0; done < part.value.byteLength; ) {
        done += (await file.write(part.value, done, part.value.byteLength - done, sizeBytes + done)).bytesWritten;
      }
      sizeBytes += part.value.byteLength;
      restartStallTimer();
      downloadProgress = { receivedBytes: sizeBytes, totalBytes };
      if (sizeBytes !== totalBytes && opts?.waitWhile?.()) {
        await reader.cancel().catch(() => undefined);
        return { broken: null, paused: true };
      }
    }
    return totalBytes !== null && sizeBytes < totalBytes ? { broken: new Error('The connection was closed too early.') } : null;
  };

  try {
    const file = await fs.promises.open(partialPath, 'w');
    try {
      let mostBytes = 0;
      for (let tries = 0; ; ) {
        const result = await readUntilBreak(file);
        clearTimeout(stallTimer);
        if (!result) break;
        if (result.paused) {
          while (opts?.waitWhile?.()) await new Promise((resolve) => setTimeout(resolve, opts?.waitPollMs ?? 2_000));
          continue;
        }
        if (sizeBytes >= mostBytes + 1024 * 1024) {
          tries = 0; // slow and shaky, but it gets on
          mostBytes = sizeBytes;
        }
        const waitMs = retryWaitsMs[tries];
        if (waitMs === undefined) throw result.broken;
        tries += 1;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    } finally {
      await file.close();
    }

    const actualSha = hash.digest('hex').toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error(DAMAGED_UPDATE);
    }
    fs.renameSync(partialPath, filePath);
    return {
      ok: true,
      filePath,
      fileName: path.basename(filePath),
      sizeBytes,
      sha256: actualSha,
      checksumVerified: true,
    };
  } catch (err) {
    try {
      if (fs.existsSync(partialPath)) fs.unlinkSync(partialPath);
    } catch {
      // ignore cleanup error
    }
    if (stalled) {
      throw new Error('The download stopped: no data for 30 seconds. Check your internet connection and try again.');
    }
    throw describeDownloadError(err);
  } finally {
    clearTimeout(stallTimer);
    downloadProgress = null;
  }
}
