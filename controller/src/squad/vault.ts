// ZeroFrame Squad Hub — on-disk vault (W1). Opened ONLY by the hub child process.
// Every path is confined to rootDir (path.resolve + prefix containment); ids are validated segments.
// Layout: uploads/<uploadId>/<idx>.chunk · staging/<uploadId>.partial|.staged.mp4 · scratch/ · assets/<assetId>.mp4 · thumbs/<assetId>.jpg
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import os from 'node:os';
import {
  DEFAULT_VAULT_MAX_BYTES,
  MP4_SNIFF_BYTES,
  SquadError,
  type ISquadHubStore,
  type IVault,
  type MediaProbeSummary,
  type SquadAsset,
  type UploadSession,
} from './contracts.js';
import { validateMp4MagicBytes } from './tokens.js';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PUBLISHED_DURATION_SEC = 600;
const ALLOWED_VIDEO_CODECS = ['h264', 'hevc', 'av1'];
const ALLOWED_AUDIO_CODECS = ['aac', 'opus'];
const SUBDIRS = ['uploads', 'staging', 'scratch', 'assets', 'thumbs'] as const;

export type MediaProbeFn = (absPath: string) => Promise<MediaProbeSummary>;
export type RemuxFn = (srcAbs: string, dstAbs: string) => Promise<void>;
export type ThumbnailFn = (absPath: string) => Promise<Buffer | null>;

export interface SquadVaultOptions {
  rootDir: string;
  /** Overrides the store config quota when set. */
  maxVaultBytes?: number | null;
  /** Convenience alias (GiB). Ignored when maxVaultBytes is set. */
  maxVaultGb?: number | null;
  /** ffprobe replacement (tests). Default spawns `ffprobePath`. */
  probe?: MediaProbeFn;
  /** faststart remux replacement (tests). Default spawns `ffmpeg -c copy -movflags +faststart`. */
  remux?: RemuxFn;
  /** Optional server-side thumbnail derivation; returns JPEG bytes or null. */
  thumbnailer?: ThumbnailFn;
  ffprobePath?: string;
  ffmpegPath?: string;
}

/** True when `candidate` (resolved) is rootDir itself or strictly inside it. */
export function isPathInsideRoot(rootDir: string, candidate: string): boolean {
  const root = path.resolve(rootDir);
  const abs = path.resolve(candidate);
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  return norm(abs) === norm(root) || norm(abs).startsWith(norm(rootWithSep));
}

function assertSafeId(id: string, what: string): string {
  if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) throw new SquadError('invalid_request', `invalid ${what}`, 400);
  return id;
}

function execFileP(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // it already ended
    }
  });
}

async function sha256File(abs: string): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const buf of fs.createReadStream(abs)) h.update(buf as Buffer);
  return h.digest('hex');
}

async function readHead(abs: string, bytes = MP4_SNIFF_BYTES): Promise<Buffer> {
  const fh = await fsp.open(abs, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function rmQuiet(abs: string): Promise<boolean> {
  try {
    await fsp.rm(abs, { force: true, recursive: true });
    return true;
  } catch {
    return false;
  }
}

/** Contract §MP4 step 2. Throws SquadError('invalid_media'). */
export function assertProbeAllowed(p: MediaProbeSummary): void {
  const fail = (m: string) => { throw new SquadError('invalid_media', m, 415); };
  if (!p || typeof p.formatName !== 'string' || !p.formatName.toLowerCase().split(',').some((f) => f.includes('mp4'))) fail('container is not mp4');
  if (!ALLOWED_VIDEO_CODECS.includes(String(p.videoCodec).toLowerCase())) fail(`video codec ${p.videoCodec} not allowed`);
  for (const a of p.audioCodecs ?? []) if (!ALLOWED_AUDIO_CODECS.includes(String(a).toLowerCase())) fail(`audio codec ${a} not allowed`);
  if (!Number.isFinite(p.durationSec) || p.durationSec <= 0 || p.durationSec > MAX_PUBLISHED_DURATION_SEC) fail(`duration ${p.durationSec}s out of range`);
}

export class SquadVault implements IVault {
  readonly rootDir: string;
  private readonly opts: SquadVaultOptions;

  constructor(opts: SquadVaultOptions) {
    if (!opts?.rootDir) throw new SquadError('internal', 'vault rootDir required', 500);
    this.opts = opts;
    this.rootDir = path.resolve(opts.rootDir);
    for (const d of SUBDIRS) fs.mkdirSync(path.join(this.rootDir, d), { recursive: true });
  }

  // ===================================================================================
  // Path confinement
  // ===================================================================================
  /** Resolve a vault-relative path; throws if it escapes rootDir. */
  resolveRel(relPath: string): string {
    if (typeof relPath !== 'string' || relPath.length === 0 || relPath.includes('\0')) {
      throw new SquadError('forbidden', 'invalid vault path', 403);
    }
    if (path.isAbsolute(relPath) || path.win32.isAbsolute(relPath) || path.posix.isAbsolute(relPath)) {
      throw new SquadError('forbidden', 'absolute paths are not allowed', 403);
    }
    const abs = path.resolve(this.rootDir, relPath);
    if (!isPathInsideRoot(this.rootDir, abs) || abs === this.rootDir) throw new SquadError('forbidden', 'path escapes vault', 403);
    return abs;
  }

  private rel(abs: string): string {
    return path.relative(this.rootDir, abs).split(path.sep).join('/');
  }

  private uploadDir(uploadId: string): string {
    return this.resolveRel(`uploads/${assertSafeId(uploadId, 'upload id')}`);
  }

  chunkPath(uploadId: string, idx: number): string {
    if (!Number.isInteger(idx) || idx < 0 || idx > 1_000_000) throw new SquadError('invalid_request', 'invalid chunk index', 400);
    return this.resolveRel(`uploads/${assertSafeId(uploadId, 'upload id')}/${idx}.chunk`);
  }

  resolveAssetPath(asset: Pick<SquadAsset, 'fileRelPath'>): string {
    return this.resolveRel(asset.fileRelPath);
  }

  resolveThumbPath(asset: Pick<SquadAsset, 'thumbRelPath'>): string | null {
    return asset.thumbRelPath ? this.resolveRel(asset.thumbRelPath) : null;
  }

  // ===================================================================================
  // Quota
  // ===================================================================================
  maxBytes(store: ISquadHubStore): number {
    if (this.opts.maxVaultBytes && this.opts.maxVaultBytes > 0) return Math.trunc(this.opts.maxVaultBytes);
    if (this.opts.maxVaultGb && this.opts.maxVaultGb > 0) return Math.trunc(this.opts.maxVaultGb * 1024 ** 3);
    const cfg = store.getConfig().maxVaultBytes;
    return cfg > 0 ? cfg : DEFAULT_VAULT_MAX_BYTES;
  }

  /**
   * Upfront reservation check before store.createUpload: evicts LRU unpinned assets if needed,
   * then throws SquadError('quota_exceeded', 507) if `bytes` still does not fit.
   */
  reserveQuota(store: ISquadHubStore, bytes: number): { usedBytes: number; maxBytes: number; evictedBytes: number } {
    const max = this.maxBytes(store);
    if (!Number.isFinite(bytes) || bytes <= 0) throw new SquadError('invalid_request', 'invalid reservation size', 400);
    if (bytes > max) throw new SquadError('quota_exceeded', 'upload larger than vault quota', 507);
    let evictedBytes = 0;
    const over = store.vaultUsedBytes() + bytes - max;
    if (over > 0) {
      // Feasibility first: never evict data when the reservation would still fail.
      const evictable = store.listAssets({ limit: 1_000_000 }).filter((a) => !a.pinned).reduce((n, a) => n + a.sizeBytes, 0);
      if (evictable < over) throw new SquadError('quota_exceeded', 'vault quota exceeded (pinned/in-flight data)', 507);
      evictedBytes = this.evictLru(store, over);
    }
    const used = store.vaultUsedBytes();
    if (used + bytes > max) throw new SquadError('quota_exceeded', 'vault quota exceeded (pinned/in-flight data)', 507);
    return { usedBytes: used, maxBytes: max, evictedBytes };
  }

  /** Evict until usage <= quota. Returns freed bytes. */
  enforceQuota(store: ISquadHubStore): number {
    const over = store.vaultUsedBytes() - this.maxBytes(store);
    return over > 0 ? this.evictLru(store, over) : 0;
  }

  /** Unpinned assets, oldest first, until `needBytes` freed. Deletes file + thumb + store row. */
  evictLru(store: ISquadHubStore, needBytes: number): number {
    if (!(needBytes > 0)) return 0;
    const candidates = store.listAssets({ limit: 1_000_000 })
      .filter((a) => !a.pinned)
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    let freed = 0;
    for (const a of candidates) {
      if (freed >= needBytes) break;
      this.deleteAssetFile(a);
      store.deleteAsset(a.id);
      freed += a.sizeBytes;
    }
    return freed;
  }

  // ===================================================================================
  // Chunks
  // ===================================================================================
  /**
   * Verifies the chunk bytes against the client digest and expected size, then writes atomically.
   * Same idx + same digest already on disk => no-op; same idx + different digest => 409 upload_conflict.
   * Callers then persist the digest with store.markChunk(session.id, idx, sha256).
   */
  async writeChunk(session: UploadSession, idx: number, data: Buffer, clientSha256Hex?: string): Promise<{ sha256: string; alreadyPresent: boolean }> {
    if (session.state !== 'receiving') throw new SquadError('upload_conflict', `upload is ${session.state}`, 409);
    if (!Number.isInteger(idx) || idx < 0 || idx >= session.chunkCount) throw new SquadError('invalid_request', 'chunk index out of range', 400);
    const expectedLen = idx === session.chunkCount - 1 ? session.totalBytes - session.chunkSize * (session.chunkCount - 1) : session.chunkSize;
    if (!Buffer.isBuffer(data) || data.length !== expectedLen) {
      throw new SquadError('invalid_request', `chunk ${idx} must be ${expectedLen} bytes`, 400);
    }
    const sha = crypto.createHash('sha256').update(data).digest('hex');
    if (clientSha256Hex !== undefined && sha !== String(clientSha256Hex).toLowerCase()) {
      throw new SquadError('chunk_hash_mismatch', `chunk ${idx} digest mismatch`, 422);
    }
    const prior = session.chunkSha256[idx];
    const dest = this.chunkPath(session.id, idx);
    if (prior !== undefined) {
      if (prior !== sha) throw new SquadError('upload_conflict', `chunk ${idx} already received with a different digest`, 409);
      if (fs.existsSync(dest)) return { sha256: sha, alreadyPresent: true };
    }
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, dest);
    return { sha256: sha, alreadyPresent: false };
  }

  removeUploadDir(uploadId: string): void {
    fs.rmSync(this.uploadDir(uploadId), { recursive: true, force: true });
  }

  // ===================================================================================
  // Assembly + publish
  // ===================================================================================
  async assembleUpload(session: UploadSession): Promise<{ stagedRelPath: string; inputSha256: string; sizeBytes: number }> {
    const id = assertSafeId(session.id, 'upload id');
    for (let i = 0; i < session.chunkCount; i++) {
      if (!session.chunkSha256[i] || !fs.existsSync(this.chunkPath(id, i))) {
        throw new SquadError('upload_incomplete', `chunk ${i} missing`, 409);
      }
    }
    const partial = this.resolveRel(`staging/${id}.partial`);
    const staged = this.resolveRel(`staging/${id}.staged.mp4`);
    const total = crypto.createHash('sha256');
    let size = 0;
    const out = fs.createWriteStream(partial, { flags: 'w' });
    const outDone = new Promise<void>((resolve, reject) => {
      out.once('finish', resolve);
      out.once('error', reject);
    });
    outDone.catch(() => undefined); // observed below; avoid unhandled rejection on early write errors
    try {
      for (let i = 0; i < session.chunkCount; i++) {
        const ch = crypto.createHash('sha256');
        for await (const raw of fs.createReadStream(this.chunkPath(id, i))) {
          const buf = raw as Buffer;
          ch.update(buf);
          total.update(buf);
          size += buf.length;
          if (!out.write(buf)) await once(out, 'drain');
        }
        if (ch.digest('hex') !== session.chunkSha256[i]) throw new SquadError('chunk_hash_mismatch', `chunk ${i} on disk does not match its digest`, 422);
      }
      out.end();
      await outDone;
      const inputSha256 = total.digest('hex');
      if (size !== session.totalBytes) throw new SquadError('file_hash_mismatch', `assembled ${size} bytes, expected ${session.totalBytes}`, 422);
      if (inputSha256 !== session.expectedSha256) throw new SquadError('file_hash_mismatch', 'assembled file digest mismatch', 422);
      const magic = validateMp4MagicBytes(await readHead(partial));
      if (!magic.ok) throw new SquadError('invalid_media', `not an allowed MP4 (${magic.reason}: ${magic.detail})`, 415);
      await fsp.rename(partial, staged);
      return { stagedRelPath: this.rel(staged), inputSha256, sizeBytes: size };
    } catch (err) {
      // destroy() without an error emits only 'close' (never 'finish'/'error'), so wait on 'close' — awaiting
      // outDone here would hang forever on every rejected assembly (e.g. a tampered chunk).
      out.destroy();
      await new Promise<void>((resolve) => (out.closed ? resolve() : out.once('close', () => resolve())));
      await rmQuiet(partial);
      throw err;
    }
  }

  async publishValidated(
    session: UploadSession,
    stagedRelPath: string,
    assetId: string,
  ): Promise<{ relPath: string; sha256: string; sizeBytes: number; probe: MediaProbeSummary; thumbRelPath: string | null }> {
    const aid = assertSafeId(assetId, 'asset id');
    const staged = this.resolveRel(stagedRelPath);
    if (!isPathInsideRoot(this.resolveRel('staging'), staged)) throw new SquadError('forbidden', 'staged file must be in staging/', 403);
    if (!fs.existsSync(staged)) throw new SquadError('upload_incomplete', `staged file missing for upload ${session.id}`, 409);
    const scratch = this.resolveRel(`scratch/${aid}.remux.mp4`);
    const dest = this.resolveRel(`assets/${aid}.mp4`);
    try {
      const head = validateMp4MagicBytes(await readHead(staged));
      if (!head.ok) throw new SquadError('invalid_media', `not an allowed MP4 (${head.reason})`, 415);
      const probe = await this.probe(staged);
      assertProbeAllowed(probe);
      await this.remux(staged, scratch);
      const after = validateMp4MagicBytes(await readHead(scratch));
      if (!after.ok) throw new SquadError('invalid_media', `remuxed output invalid (${after.reason})`, 415);
      const sha256 = await sha256File(scratch);
      const sizeBytes = (await fsp.stat(scratch)).size;
      await fsp.rename(scratch, dest);
      await rmQuiet(staged);
      let thumbRelPath: string | null = null;
      if (this.opts.thumbnailer) {
        try {
          const jpeg = await this.opts.thumbnailer(dest);
          if (jpeg) thumbRelPath = this.writeThumb(aid, jpeg);
        } catch { /* thumbnails are best effort */ }
      }
      return { relPath: this.rel(dest), sha256, sizeBytes, probe, thumbRelPath };
    } catch (err) {
      await rmQuiet(scratch);
      if (err instanceof SquadError && err.code === 'invalid_media') await rmQuiet(staged);
      if (err instanceof SquadError) throw err;
      throw new SquadError('invalid_media', `media validation failed: ${(err as Error)?.message ?? err}`, 415);
    }
  }

  private probe(abs: string): Promise<MediaProbeSummary> {
    if (this.opts.probe) return this.opts.probe(abs);
    return defaultFfprobe(this.opts.ffprobePath ?? 'ffprobe', abs);
  }

  private async remux(src: string, dst: string): Promise<void> {
    if (this.opts.remux) return this.opts.remux(src, dst);
    await execFileP(this.opts.ffmpegPath ?? 'ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-i', src, '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', dst], 120_000);
  }

  writeThumb(assetId: string, jpeg: Buffer): string {
    const aid = assertSafeId(assetId, 'asset id');
    if (!Buffer.isBuffer(jpeg) || jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) {
      throw new SquadError('invalid_media', 'thumbnail must be JPEG', 415);
    }
    const dest = this.resolveRel(`thumbs/${aid}.jpg`);
    const tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, jpeg);
    fs.renameSync(tmp, dest);
    return this.rel(dest);
  }

  deleteAssetFile(asset: Pick<SquadAsset, 'fileRelPath' | 'thumbRelPath'>): void {
    for (const rel of [asset.fileRelPath, asset.thumbRelPath]) {
      if (!rel) continue;
      try { fs.rmSync(this.resolveRel(rel), { force: true }); } catch { /* path rejected or already gone */ }
    }
  }

  // ===================================================================================
  // Restart reconciliation (A5)
  // ===================================================================================
  async reconcileStaged(store: ISquadHubStore): Promise<number> {
    let removed = 0;
    const rm = async (abs: string) => { if (await rmQuiet(abs)) removed++; };
    const list = async (sub: string) => {
      try { return await fsp.readdir(this.resolveRel(sub), { withFileTypes: true }); } catch { return []; }
    };

    // uploads/<id>/: drop dirs for unknown/terminal uploads; inside live ones drop *.tmp and unrecorded chunks.
    for (const ent of await list('uploads')) {
      const abs = path.join(this.resolveRel('uploads'), ent.name);
      const s = SAFE_ID_RE.test(ent.name) ? store.getUpload(ent.name) : null;
      if (!ent.isDirectory() || !s || s.state === 'ready' || s.state === 'rejected') { await rm(abs); continue; }
      for (const f of await fsp.readdir(abs)) {
        const m = /^(\d+)\.chunk$/.exec(f);
        if (!m || s.chunkSha256[Number(m[1])] === undefined) await rm(path.join(abs, f));
      }
    }

    // staging/: .partial is always an interrupted assembly; .staged.mp4 kept only for `finalizing` uploads.
    for (const ent of await list('staging')) {
      const abs = path.join(this.resolveRel('staging'), ent.name);
      const m = /^([A-Za-z0-9_-]{1,128})\.staged\.mp4$/.exec(ent.name);
      const s = m ? store.getUpload(m[1]) : null;
      if (!ent.isFile() || !s || s.state !== 'finalizing') await rm(abs);
    }

    // scratch/: always transient.
    for (const ent of await list('scratch')) await rm(path.join(this.resolveRel('scratch'), ent.name));

    // assets/ + thumbs/: files without an asset row, unless reserved by a finalizing upload.
    const reserved = new Set(store.listFinalizingUploads().map((u) => u.assetId).filter((x): x is string => !!x));
    for (const [sub, ext] of [['assets', '.mp4'], ['thumbs', '.jpg']] as const) {
      for (const ent of await list(sub)) {
        const abs = path.join(this.resolveRel(sub), ent.name);
        const id = ent.name.endsWith(ext) ? ent.name.slice(0, -ext.length) : '';
        const known = SAFE_ID_RE.test(id) && (reserved.has(id) || store.getAsset(id) !== null);
        if (!ent.isFile() || !known) await rm(abs);
      }
    }
    return removed;
  }
}

/** Default ffprobe-backed probe. */
export async function defaultFfprobe(ffprobePath: string, abs: string): Promise<MediaProbeSummary> {
  const raw = await execFileP(ffprobePath, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', abs], 30_000);
  const j = JSON.parse(raw) as { format?: { format_name?: string; duration?: string; size?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }> };
  const v = (j.streams ?? []).find((s) => s.codec_type === 'video');
  if (!v) throw new SquadError('invalid_media', 'no video stream', 415);
  return {
    formatName: String(j.format?.format_name ?? ''),
    durationSec: Number(j.format?.duration ?? 0),
    videoCodec: String(v.codec_name ?? ''),
    width: Number(v.width ?? 0),
    height: Number(v.height ?? 0),
    audioCodecs: (j.streams ?? []).filter((s) => s.codec_type === 'audio').map((s) => String(s.codec_name ?? '')),
    sizeBytes: Number(j.format?.size ?? 0),
  };
}
