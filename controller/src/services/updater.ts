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

export async function downloadVerifiedInstallerUpdate(opts?: {
  repo?: string;
  outputDir?: string;
  fetchFn?: typeof fetch;
}): Promise<UpdateDownloadResult> {
  const fetchFn = opts?.fetchFn ?? globalThis.fetch.bind(globalThis);
  const info = await checkForZeroFrameUpdates({ repo: opts?.repo, forceRefresh: true, fetchFn });
  if (!info.installerUrl || !info.installerName) {
    throw new Error(info.error || 'No Windows installer asset found in the latest release.');
  }
  if (!info.installerUrl.startsWith('https://github.com/ghostarun/zeroframe-releases/')) {
    throw new Error('Blocked unexpected installer download URL.');
  }

  // Fail-closed SHA-256 verification (B8): refuse unverified installers if SHA256SUMS.txt is missing or omits the asset
  if (!info.checksumsUrl || !info.checksumsUrl.startsWith('https://github.com/ghostarun/zeroframe-releases/')) {
    throw new Error('Refusing unverified installer: release is missing SHA256SUMS.txt.');
  }
  const sumRes = await fetchFn(info.checksumsUrl, { signal: AbortSignal.timeout(10_000) });
  if (!sumRes.ok) {
    throw new Error(`Refusing unverified installer: SHA256SUMS.txt fetch failed (HTTP ${sumRes.status}).`);
  }
  const sums = parseSha256Sums(await sumRes.text());
  const expectedSha = sums.get(info.installerName) ?? null;
  if (!expectedSha) {
    throw new Error(`Refusing unverified installer: ${info.installerName} is not listed in SHA256SUMS.txt.`);
  }

  const outDir = opts?.outputDir || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'updates');
  fs.mkdirSync(outDir, { recursive: true });
  const filePath = path.join(outDir, path.basename(info.installerName));
  const partialPath = `${filePath}.partial`;

  const binRes = await fetchFn(info.installerUrl, { signal: AbortSignal.timeout(120_000) });
  if (!binRes.ok) {
    throw new Error(`Installer download failed with HTTP ${binRes.status}`);
  }

  // Stream installer directly to .partial file while hashing incrementally (no 225MB RAM buffer)
  const hash = crypto.createHash('sha256');
  let sizeBytes = 0;
  try {
    if (fs.existsSync(partialPath)) fs.unlinkSync(partialPath);
    const outStream = fs.createWriteStream(partialPath);
    try {
      if (binRes.body && typeof binRes.body.getReader === 'function') {
        const reader = binRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            hash.update(chunk);
            sizeBytes += chunk.length;
            if (!outStream.write(chunk)) {
              await new Promise<void>((res, rej) => {
                outStream.once('drain', res);
                outStream.once('error', rej);
              });
            }
          }
        }
      } else {
        const buf = Buffer.from(await binRes.arrayBuffer());
        hash.update(buf);
        sizeBytes = buf.length;
        outStream.write(buf);
      }
      await new Promise<void>((res, rej) => {
        outStream.end(() => res());
        outStream.once('error', rej);
      });
    } catch (writeErr) {
      outStream.destroy();
      throw writeErr;
    }

    const actualSha = hash.digest('hex').toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error(`SHA-256 mismatch! Expected ${expectedSha.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…`);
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
    throw err;
  }
}
