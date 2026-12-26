import path from 'node:path';

interface LockQueueEntry {
  tail: Promise<void>;
  active: number;
}

const activeQueues = new Map<string, LockQueueEntry>();

function isPathLike(value: string): boolean {
  return /[\\/]/.test(value) || /^[A-Za-z]:/.test(value);
}

/**
 * Normalizes a file path (or clip ID) into a canonical lock key.
 * On Windows, resolves and normalizes slashes and lowercases the result.
 */
export function normalizeMediaLockKey(filePathOrId: string): string {
  const trimmed = String(filePathOrId ?? '').trim();
  if (!trimmed) return '';
  const normalized = isPathLike(trimmed)
    ? path.normalize(path.resolve(trimmed))
    : trimmed;
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Returns true if there is currently an active or queued operation holding the lock for `key`.
 */
export function isMediaLocked(key: string): boolean {
  const norm = normalizeMediaLockKey(key);
  if (!norm) return false;
  const entry = activeQueues.get(norm);
  return Boolean(entry && entry.active > 0);
}

/**
 * Runs `fn` inside an in-process async FIFO mutex scoped to `normalizeMediaLockKey(key)`.
 */
export async function withMediaLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const norm = normalizeMediaLockKey(key);
  if (!norm) {
    return fn();
  }

  let entry = activeQueues.get(norm);
  if (!entry) {
    entry = { tail: Promise.resolve(), active: 0 };
    activeQueues.set(norm, entry);
  }

  entry.active += 1;
  const previous = entry.tail;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  entry.tail = previous.then(() => current);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    entry.active -= 1;
    if (entry.active <= 0 && activeQueues.get(norm) === entry) {
      activeQueues.delete(norm);
    }
  }
}

/**
 * Acquires locks for multiple keys in deterministic sorted order to prevent deadlocks.
 */
export async function withMediaLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const uniqueSorted = [...new Set(keys.map(normalizeMediaLockKey).filter(Boolean))].sort();
  const runAt = (index: number): Promise<T> => {
    if (index >= uniqueSorted.length) {
      return fn();
    }
    return withMediaLock(uniqueSorted[index]!, () => runAt(index + 1));
  };
  return runAt(0);
}
