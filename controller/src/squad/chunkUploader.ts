// ZeroFrame Squad — resumable 8 MB chunked uploader (W4).
// - Never runs while a game is active: waits on IdleGate before every chunk and aborts the in-flight
//   chunk the moment the gate reports a game launch; it resumes by itself when the machine is idle again.
// - Also waits while the HOST plays (503 'host_game', or told over the realtime connection). Never a failure.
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
  HOST_GAME_RETRY_MS,
  HOST_WAIT_HEADER,
  MAX_UPLOAD_BYTES,
  SquadError,
  type AssetKind,
  type ChunkAck,
  type IdleGate,
  type SquadAsset,
  type SquadErrorBody,
  type SquadErrorCode,
  type TimeResponse,
  type UploadInitRequest,
  type UploadSession,
  type UploadStatusResponse,
  type UploadWaitReason,
} from './contracts.js';

export type ChunkUploadPhase = 'deferred_game_active' | 'preparing' | 'uploading' | 'finalizing' | 'done' | 'failed';

export interface ChunkUploadProgress {
  phase: ChunkUploadPhase;
  sentBytes: number;
  totalBytes: number;
  uploadId: string | null;
  clientUploadId: string | null;
  assetId: string | null;
  /** Set only while the phase is 'deferred_game_active'. */
  waitReason: UploadWaitReason | null;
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
  /** The host's game as told by the hub. Without it the hub is only asked now and then. */
  hostGate?: IdleGate;
  fetchImpl?: typeof fetch;
  /** Defaults to CHUNK_SIZE_BYTES (8 MiB). Exposed only for tests / server-advertised sizes. */
  chunkSize?: number;
  pollIntervalMs?: number;
  /** Give up polling a `finalizing` upload after this long (default 10 min). */
  maxFinalizeMs?: number;
  /** Transient (network / 5xx) retries per request before failing. */
  maxRetries?: number;
  retryBaseMs?: number;
  /** Pause between two questions whether the host still plays. */
  hostRetryMs?: number;
  signal?: AbortSignal;
  onProgress?: (p: ChunkUploadProgress) => void;
}

export interface FileDigest { totalBytes: number; sha256: string; chunkSha256: string[]; chunkSize: number }

const CLIENT_UPLOAD_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const DIGEST_BLOCK_BYTES = 1024 * 1024;
/** After this many questions without an answer the hub counts as gone, not as busy. */
const MAX_UNANSWERED = 10;

/**
 * Streams the file once, computing the whole-file digest and every chunk digest. Nothing is read or hashed while
 * `beforeBlock` is pending, and the reading then goes on where it stopped.
 */
export async function digestFile(filePath: string, chunkSize = CHUNK_SIZE_BYTES, beforeBlock?: () => Promise<void>): Promise<FileDigest> {
  const total = crypto.createHash('sha256');
  const chunkSha256: string[] = [];
  let totalBytes = 0;
  let chunk = crypto.createHash('sha256');
  let inChunk = 0;
  await beforeBlock?.();
  for await (const block of fs.createReadStream(filePath, { highWaterMark: DIGEST_BLOCK_BYTES }) as AsyncIterable<Buffer>) {
    await beforeBlock?.();
    total.update(block);
    totalBytes += block.length;
    for (let at = 0; at < block.length;) {
      const part = block.subarray(at, at + chunkSize - inChunk);
      chunk.update(part);
      at += part.length;
      inChunk += part.length;
      if (inChunk === chunkSize) {
        chunkSha256.push(chunk.digest('hex'));
        chunk = crypto.createHash('sha256');
        inChunk = 0;
      }
    }
  }
  if (inChunk > 0) chunkSha256.push(chunk.digest('hex'));
  return { totalBytes, sha256: total.digest('hex'), chunkSha256, chunkSize };
}

/** Deterministic idempotency key: same bytes => same key => re-init resumes the same hub session. */
export function deriveClientUploadId(fileSha256: string, totalBytes: number, kind: AssetKind = 'shared_clip', momentId?: string | null): string {
  return 'zfu_' + crypto.createHash('sha256').update(`${kind}|${totalBytes}|${fileSha256}${momentId ? `|${momentId}` : ''}`).digest('base64url').slice(0, 40);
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

/** Abort reason: the player took the upload back. The hub then drops it too, also while it only waits to be checked. */
export class UploadCancelledError extends Error {
  constructor() { super('stopped'); this.name = 'UploadCancelledError'; }
}

class GamePausedError extends Error {
  constructor() { super('paused: game active'); this.name = 'GamePausedError'; }
}

class HostPausedError extends Error {
  constructor() { super('paused: the host is playing'); this.name = 'HostPausedError'; }
}

/** Waits `ms`, or shorter when the hub reports that the host closed the game: then true. */
function sleepOrHostIdle(ms: number, hostGate: IdleGate | undefined, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError(signal));
    const end = () => { clearTimeout(t); off?.(); signal?.removeEventListener('abort', onAbort); };
    const t = setTimeout(() => { end(); resolve(false); }, ms);
    const off = hostGate?.onIdleChange((idleSafe) => { if (idleSafe) { end(); resolve(true); } });
    const onAbort = () => { end(); reject(abortError(signal!)); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
  const hostRetryMs = opts.hostRetryMs ?? HOST_GAME_RETRY_MS;
  const gate = opts.idleGate;
  const hostGate = opts.hostGate;
  const outer = opts.signal;

  const progress: ChunkUploadProgress = { phase: 'preparing', sentBytes: 0, totalBytes: 0, uploadId: null, clientUploadId: null, assetId: null, waitReason: null };
  const emit = (patch: Partial<ChunkUploadProgress>) => {
    Object.assign(progress, patch);
    try { opts.onProgress?.({ ...progress }); } catch { /* listener errors never break the upload */ }
  };

  // Abort the in-flight request the instant a game launches.
  let inflight: AbortController | null = null;
  const offGate = gate.onIdleChange((idleSafe) => {
    if (!idleSafe && inflight) inflight.abort(new GamePausedError());
  });

  const offHost = hostGate?.onIdleChange((idleSafe) => {
    if (!idleSafe && inflight) inflight.abort(new HostPausedError());
  });

  let waitedMs = 0;
  const waiting = async (waitReason: UploadWaitReason, until: () => Promise<void>) => {
    const before = { phase: progress.phase, waitReason: progress.waitReason };
    const outermost = before.waitReason === null;
    const started = Date.now();
    emit({ phase: 'deferred_game_active', waitReason });
    await until();
    if (outermost) waitedMs += Date.now() - started;
    emit(before);
  };

  const waitForOwnGame = () => waiting('own_game', () => waitForIdle(gate, outer));
  const gated = async () => {
    if (outer?.aborted) throw abortError(outer);
    if (gate.isGameActive()) await waitForOwnGame();
  };

  /** Asks with a tiny request: a refused chunk would cost both sides up to 8 MB each time. */
  const waitForHost = () => waiting('host_game', async () => {
    // The answer and the message that the game is closed travel separately and can overtake each other.
    let pause = hostGate && !hostGate.isGameActive() ? Math.min(1_000, hostRetryMs) : hostRetryMs;
    let unanswered = 0;
    while (!(await sleepOrHostIdle(pause, hostGate, outer))) {
      pause = hostRetryMs;
      await gated();
      try {
        const res = await doFetch(`${origin}/hub/time`, { headers: { authorization: `Bearer ${opts.memberToken}` }, redirect: 'manual', signal: outer });
        const text = await res.text();
        if (res.status >= 500) throw new Error(`hub ${res.status}`);
        if (res.status !== 200 || (JSON.parse(text) as TimeResponse).hostPlaying !== true) return;
        unanswered = 0;
      } catch {
        if (outer?.aborted) throw abortError(outer);
        if (++unanswered >= MAX_UNANSWERED) return; // the normal retries decide what happens now
      }
    }
  });

  const bothIdle = async () => {
    await gated();
    while (hostGate?.isGameActive()) {
      await waitForHost();
      await gated();
    }
  };

  /** One HTTP call under the gate with transient retry. Returns status + parsed JSON. */
  const call = async <T>(method: string, urlPath: string, body?: Uint8Array<ArrayBuffer> | string, headers: Record<string, string> = {}): Promise<{ status: number; json: T }> => {
    let attempt = 0;
    for (;;) {
      await bothIdle();
      const ctl = new AbortController();
      const onOuter = () => ctl.abort(outer!.reason);
      outer?.addEventListener('abort', onOuter, { once: true });
      inflight = ctl;
      try {
        const res = await doFetch(origin + urlPath, {
          method,
          headers: { authorization: `Bearer ${opts.memberToken}`, [HOST_WAIT_HEADER]: '1', ...headers },
          body,
          redirect: 'manual',
          signal: ctl.signal,
        });
        const text = await res.text();
        let json: unknown = null;
        if (text) { try { json = JSON.parse(text); } catch { json = null; } }
        if (res.status >= 300 && res.status < 400) throw new SquadError('forbidden', 'hub redirected an upload request; refusing', res.status);
        if (res.status === 503 && (json as SquadErrorBody | null)?.error?.code === 'host_game') throw new HostPausedError();
        if (res.status >= 500 && res.status !== 507) throw Object.assign(new Error(`hub ${res.status}`), { transient: true });
        return { status: res.status, json: json as T };
      } catch (err) {
        if (ctl.signal.aborted && ctl.signal.reason instanceof GamePausedError) {
          // Paused by a game launch: wait for idle and retry the same request (does not count as a failure).
          await waitForOwnGame();
          continue;
        }
        if (err instanceof HostPausedError || (ctl.signal.aborted && ctl.signal.reason instanceof HostPausedError)) {
          await waitForHost();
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
    const digest = await digestFile(opts.filePath, chunkSize, gated);
    if (digest.totalBytes <= 0) throw new SquadError('invalid_request', 'file is empty');
    if (digest.totalBytes > MAX_UPLOAD_BYTES) throw new SquadError('quota_exceeded', 'file exceeds MAX_UPLOAD_BYTES', 413);
    const clientUploadId = opts.clientUploadId ?? deriveClientUploadId(digest.sha256, digest.totalBytes, kind, opts.momentId);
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
          await bothIdle();
          const len = bytesOf(idx);
          const data = await readExactly(fh, buf, len, idx * chunkSize);
          // Copy: `data` aliases the reusable buffer and fetch may retain it.
          const r = await call<ChunkAck>('PUT', `/hub/uploads/${encodeURIComponent(session.id)}/chunk/${idx}`, new Uint8Array(data), {
            'content-type': 'application/octet-stream',
            'x-chunk-sha256': digest.chunkSha256[idx]!,
          });
          // The hub compares the bytes with the digest from before the upload.
          if ((r.json as unknown as SquadErrorBody | null)?.error?.code === 'chunk_hash_mismatch') throw new SquadError('file_hash_mismatch', 'The file changed during the upload.', 409);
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
    const activeNow = () => Date.now() - waitedMs; // a long game of the host is no reason to give up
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
      if (!finalizeStarted) finalizeStarted = activeNow();
      emit({ phase: 'finalizing', assetId: body.assetId ?? null, sentBytes: digest.totalBytes });
      if (activeNow() - finalizeStarted > maxFinalizeMs) throw new SquadError('internal', 'hub finalization timed out', 504);
      if (body.hostPlaying) await waitForHost();
      else await sleep(pollIntervalMs, outer);
      res = await call<UploadStatusResponse>('GET', `/hub/uploads/${encodeURIComponent(session.id)}`);
    }
  } catch (err) {
    if (outer?.reason instanceof UploadCancelledError && progress.uploadId) {
      await doFetch(`${origin}/hub/uploads/${encodeURIComponent(progress.uploadId)}`, {
        method: 'DELETE', headers: { authorization: `Bearer ${opts.memberToken}` }, redirect: 'manual', signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined);
    }
    emit({ phase: 'failed', waitReason: null });
    throw err;
  } finally {
    offGate();
    offHost?.();
  }
}
