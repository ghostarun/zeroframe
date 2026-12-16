// ZeroFrame Squad — resumable 8 MB chunked uploader (W4).
// - Never runs while a game is active: waits on IdleGate before every chunk and aborts the in-flight
//   chunk the moment the gate reports a game launch; it resumes by itself when the machine is idle again.
// - Idempotent resume: `clientUploadId` is derived from the file digest (or supplied by the caller), so a
//   re-init after a crash / restart returns the existing session and only missing chunks are sent.
// - Per-chunk SHA-256 (x-chunk-sha256) + whole-file SHA-256 in the init request.
// - Never sends thumbnails: UploadInitRequest has no thumbnail field; the hub derives it after validation.
// - Handles 202 `receiving` (re-sends missing chunks) and 202 `finalizing` (polls until `ready` | `rejected`).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  CHUNK_SIZE_BYTES,
  MAX_UPLOAD_BYTES,
  SquadError,
  type AssetKind,
  type ChunkAck,
  type IdleGate,
  type SquadAsset,
  type SquadErrorBody,
  type SquadErrorCode,
  type UploadInitRequest,
  type UploadSession,
  type UploadStatusResponse,
} from './contracts.js';

export type ChunkUploadPhase = 'deferred_game_active' | 'preparing' | 'uploading' | 'finalizing' | 'done' | 'failed';

export interface ChunkUploadProgress {
  phase: ChunkUploadPhase;
  sentBytes: number;
  totalBytes: number;
  uploadId: string | null;
  clientUploadId: string | null;
  assetId: string | null;
}

export interface ChunkUploadOptions {
  /** Hub origin, e.g. https://abc.trycloudflare.com (no trailing slash needed). */
  origin: string;
  memberToken: string;
  filePath: string;
  title: string;
  kind?: AssetKind;
  includesDiscordAudio?: boolean;
  durationSec?: number | null;
  momentId?: string | null;
  /** Override the derived idempotency key (16..64 chars [A-Za-z0-9_-]). */
  clientUploadId?: string;
  idleGate: IdleGate;
  fetchImpl?: typeof fetch;
  /** Defaults to CHUNK_SIZE_BYTES (8 MiB). Exposed only for tests / server-advertised sizes. */
  chunkSize?: number;
  pollIntervalMs?: number;
  /** Give up polling a `finalizing` upload after this long (default 10 min). */
  maxFinalizeMs?: number;
  /** Transient (network / 5xx) retries per request before failing. */
  maxRetries?: number;
  retryBaseMs?: number;
  signal?: AbortSignal;
  onProgress?: (p: ChunkUploadProgress) => void;
}

export interface FileDigest { totalBytes: number; sha256: string; chunkSha256: string[]; chunkSize: number }

const CLIENT_UPLOAD_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

/** Streams the file once, computing the whole-file digest and every chunk digest without buffering > 1 chunk. */
export async function digestFile(filePath: string, chunkSize = CHUNK_SIZE_BYTES): Promise<FileDigest> {
  const total = crypto.createHash('sha256');
  const chunkSha256: string[] = [];
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(size, 1)));
    for (let offset = 0; offset < size; offset += chunkSize) {
      const len = Math.min(chunkSize, size - offset);
      const view = await readExactly(fh, buf, len, offset);
      total.update(view);
      chunkSha256.push(crypto.createHash('sha256').update(view).digest('hex'));
    }
    return { totalBytes: size, sha256: total.digest('hex'), chunkSha256, chunkSize };
  } finally {
    await fh.close();
  }
}

/** Deterministic idempotency key: same bytes => same key => re-init resumes the same hub session. */
export function deriveClientUploadId(fileSha256: string, totalBytes: number, kind: AssetKind = 'shared_clip'): string {
  return 'zfu_' + crypto.createHash('sha256').update(`${kind}|${totalBytes}|${fileSha256}`).digest('base64url').slice(0, 40);
}

async function readExactly(fh: fs.promises.FileHandle, buf: Buffer, len: number, position: number): Promise<Buffer> {
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, position + got);
    if (bytesRead === 0) throw new Error(`file shrank while reading at ${position + got}`);
    got += bytesRead;
  }
  return buf.subarray(0, len);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(abortError(signal!)); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(signal: AbortSignal): Error {
  const r = signal.reason;
  return r instanceof Error ? r : new Error('upload aborted');
}

/** Resolves immediately when no game is active; otherwise waits for the gate to report idle. */
export function waitForIdle(gate: IdleGate, signal?: AbortSignal): Promise<void> {
  if (!gate.isGameActive()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    let off: (() => void) | null = null;
    const done = (err?: Error) => {
      off?.();
      off = null;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err); else resolve();
    };
    const onAbort = () => done(abortError(signal!));
    off = gate.onIdleChange((idleSafe) => { if (idleSafe && !gate.isGameActive()) done(); });
    signal?.addEventListener('abort', onAbort, { once: true });
    // Re-check after subscribing to close the race where the game exited in between.
    if (!gate.isGameActive()) done();
  });
}

class GamePausedError extends Error {
  constructor() { super('paused: game active'); this.name = 'GamePausedError'; }
}

/**
 * Upload a file to the hub in 8 MB chunks. Resolves with the published asset once the hub reports `ready`.
 * Throws SquadError on `rejected` / terminal 4xx; rethrows the abort reason if `signal` aborts.
 */
export async function uploadFileChunked(opts: ChunkUploadOptions): Promise<SquadAsset> {
  const doFetch = opts.fetchImpl ?? fetch;
  const origin = opts.origin.replace(/\/+$/, '');
  const chunkSize = opts.chunkSize ?? CHUNK_SIZE_BYTES;
  if (!(chunkSize > 0 && chunkSize <= CHUNK_SIZE_BYTES)) throw new SquadError('invalid_request', `chunkSize must be 1..${CHUNK_SIZE_BYTES}`);
  const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
  const maxFinalizeMs = opts.maxFinalizeMs ?? 10 * 60_000;
  const maxRetries = opts.maxRetries ?? 5;
  const retryBaseMs = opts.retryBaseMs ?? 500;
  const kind: AssetKind = opts.kind ?? 'shared_clip';
  const gate = opts.idleGate;
  const outer = opts.signal;

  const progress: ChunkUploadProgress = { phase: 'preparing', sentBytes: 0, totalBytes: 0, uploadId: null, clientUploadId: null, assetId: null };
  const emit = (patch: Partial<ChunkUploadProgress>) => {
    Object.assign(progress, patch);
    try { opts.onProgress?.({ ...progress }); } catch { /* listener errors never break the upload */ }
  };

  // Abort the in-flight request the instant a game launches.
  let inflight: AbortController | null = null;
  const offGate = gate.onIdleChange((idleSafe) => {
    if (!idleSafe && inflight) inflight.abort(new GamePausedError());
  });

  const gated = async () => {
    if (gate.isGameActive()) {
      const before = progress.phase;
      emit({ phase: 'deferred_game_active' });
      await waitForIdle(gate, outer);
      emit({ phase: before === 'deferred_game_active' ? 'uploading' : before });
    }
  };

  /** One HTTP call under the gate with transient retry. Returns status + parsed JSON. */
  const call = async <T>(method: string, urlPath: string, body?: Uint8Array<ArrayBuffer> | string, headers: Record<string, string> = {}): Promise<{ status: number; json: T }> => {
    let attempt = 0;
    for (;;) {
      await gated();
      const resumePhase = progress.phase;
      if (outer?.aborted) throw abortError(outer);
      const ctl = new AbortController();
      const onOuter = () => ctl.abort(outer!.reason);
      outer?.addEventListener('abort', onOuter, { once: true });
      inflight = ctl;
      try {
        const res = await doFetch(origin + urlPath, {
          method,
          headers: { authorization: `Bearer ${opts.memberToken}`, ...headers },
          body,
          redirect: 'manual',
          signal: ctl.signal,
        });
        const text = await res.text();
        let json: unknown = null;
        if (text) { try { json = JSON.parse(text); } catch { json = null; } }
        if (res.status >= 300 && res.status < 400) throw new SquadError('forbidden', 'hub redirected an upload request; refusing', res.status);
        if (res.status >= 500 && res.status !== 507) throw Object.assign(new Error(`hub ${res.status}`), { transient: true });
        return { status: res.status, json: json as T };
      } catch (err) {
        if (ctl.signal.aborted && ctl.signal.reason instanceof GamePausedError) {
          // Paused by a game launch: wait for idle and retry the same request (does not count as a failure).
          if (progress.phase !== 'deferred_game_active') emit({ phase: 'deferred_game_active' });
          await waitForIdle(gate, outer);
          emit({ phase: resumePhase === 'deferred_game_active' ? 'uploading' : resumePhase });
          continue;
        }
        if (outer?.aborted) throw abortError(outer);
        if (err instanceof SquadError) throw err;
        if (++attempt > maxRetries) throw err;
        await sleep(Math.min(30_000, retryBaseMs * 2 ** (attempt - 1)), outer);
      } finally {
        outer?.removeEventListener('abort', onOuter);
        if (inflight === ctl) inflight = null;
      }
    }
  };

  const fail = (status: number, json: unknown, fallback: SquadErrorCode): never => {
    const e = (json as SquadErrorBody | null)?.error;
    throw new SquadError(e?.code ?? fallback, e?.message ?? `hub responded ${status}`, status);
  };

  try {
    emit({ phase: 'preparing' });
    await gated();
    const digest = await digestFile(opts.filePath, chunkSize);
    if (digest.totalBytes <= 0) throw new SquadError('invalid_request', 'file is empty');
    if (digest.totalBytes > MAX_UPLOAD_BYTES) throw new SquadError('quota_exceeded', 'file exceeds MAX_UPLOAD_BYTES', 413);
    const clientUploadId = opts.clientUploadId ?? deriveClientUploadId(digest.sha256, digest.totalBytes, kind);
    if (!CLIENT_UPLOAD_ID_RE.test(clientUploadId)) throw new SquadError('invalid_request', 'clientUploadId must be 16..64 chars [A-Za-z0-9_-]');
    emit({ totalBytes: digest.totalBytes, clientUploadId });

    // Explicit field list: nothing else (notably no thumbnail) can ever reach the wire.
    const init: UploadInitRequest = {
      clientUploadId,
      fileName: path.basename(opts.filePath),
      totalBytes: digest.totalBytes,
      sha256: digest.sha256,
      kind,
      title: opts.title,
      durationSec: opts.durationSec ?? null,
      includesDiscordAudio: opts.includesDiscordAudio ?? false,
      momentId: opts.momentId ?? null,
    };
    const initRes = await call<UploadSession>('POST', '/hub/uploads/init', JSON.stringify(init), { 'content-type': 'application/json' });
    if (initRes.status !== 200 && initRes.status !== 201) fail(initRes.status, initRes.json, 'internal');
    let session = initRes.json;
    if (!session || typeof session.id !== 'string') throw new SquadError('internal', 'malformed upload session');
    if (session.chunkSize !== chunkSize || session.chunkCount !== digest.chunkSha256.length) {
      throw new SquadError('upload_conflict', `hub chunk layout ${session.chunkSize}x${session.chunkCount} != local ${chunkSize}x${digest.chunkSha256.length}`, 409);
    }
    emit({ uploadId: session.id });

    const sendMissing = async (received: number[]) => {
      const have = new Set(received);
      const bytesOf = (i: number) => Math.min(chunkSize, digest.totalBytes - i * chunkSize);
      emit({ phase: 'uploading', sentBytes: [...have].reduce((n, i) => n + (i >= 0 && i < digest.chunkSha256.length ? bytesOf(i) : 0), 0) });
      const fh = await fs.promises.open(opts.filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(chunkSize);
        for (let idx = 0; idx < digest.chunkSha256.length; idx++) {
          if (have.has(idx)) continue;
          const len = bytesOf(idx);
          const data = await readExactly(fh, buf, len, idx * chunkSize);
          const hex = crypto.createHash('sha256').update(data).digest('hex');
          if (hex !== digest.chunkSha256[idx]) throw new SquadError('file_hash_mismatch', `local file changed during upload (chunk ${idx})`, 409);
          // Copy: `data` aliases the reusable buffer and fetch may retain it.
          const r = await call<ChunkAck>('PUT', `/hub/uploads/${encodeURIComponent(session.id)}/chunk/${idx}`, new Uint8Array(data), {
            'content-type': 'application/octet-stream',
            'x-chunk-sha256': hex,
          });
          if (r.status !== 200 && r.status !== 201) fail(r.status, r.json, 'internal');
          have.add(idx);
          emit({ phase: 'uploading', sentBytes: progress.sentBytes + len });
        }
      } finally {
        await fh.close();
      }
    };

    await sendMissing(session.receivedChunks ?? []);

    // Complete + finalize. `receiving` => resend what the hub lacks (bounded), `finalizing` => poll.
    let resends = 0;
    let finalizeStarted = 0;
    let res = await call<UploadStatusResponse>('POST', `/hub/uploads/${encodeURIComponent(session.id)}/complete`);
    for (;;) {
      const body = res.json;
      if (res.status >= 400 || body?.state === 'rejected') {
        if (body && body.state === 'rejected') throw new SquadError(body.code, body.message, res.status >= 400 ? res.status : 422);
        fail(res.status, body, 'internal');
      }
      if (!body || typeof body.state !== 'string') throw new SquadError('internal', 'malformed upload status');
      if (body.state === 'ready') {
        emit({ phase: 'done', assetId: body.asset.id, sentBytes: digest.totalBytes });
        return body.asset;
      }
      if (body.state === 'receiving') {
        if (++resends > 3) throw new SquadError('upload_incomplete', 'hub keeps reporting missing chunks');
        session = body.session;
        await sendMissing(session.receivedChunks ?? []);
        res = await call<UploadStatusResponse>('POST', `/hub/uploads/${encodeURIComponent(session.id)}/complete`);
        continue;
      }
      // finalizing
      if (!finalizeStarted) finalizeStarted = Date.now();
      emit({ phase: 'finalizing', assetId: body.assetId ?? null, sentBytes: digest.totalBytes });
      if (Date.now() - finalizeStarted > maxFinalizeMs) throw new SquadError('internal', 'hub finalization timed out', 504);
      await sleep(pollIntervalMs, outer);
      res = await call<UploadStatusResponse>('GET', `/hub/uploads/${encodeURIComponent(session.id)}`);
    }
  } catch (err) {
    emit({ phase: 'failed' });
    throw err;
  } finally {
    offGate();
  }
}
