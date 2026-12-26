import { normalizePathKey } from '../capture/recordingFiles.js';
import type { ZeroFrameDB } from '../db.js';

const PLAYER_RECORDINGS_KEY = 'player_recordings';

/**
 * v9.0.1: the one place that knows which files the player recorded in OBS without ZeroFrame. Such a file is used for
 * its match, but nothing automatic may move, cut, hide or delete it.
 */
export function isPlayerRecording(db: ZeroFrameDB, filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  return (db.getAppState<string[]>(PLAYER_RECORDINGS_KEY) ?? []).includes(normalizePathKey(filePath));
}

export function notePlayerRecording(db: ZeroFrameDB, filePath: string): void {
  const known = db.getAppState<string[]>(PLAYER_RECORDINGS_KEY) ?? [];
  const key = normalizePathKey(filePath);
  if (!known.includes(key)) db.setAppState(PLAYER_RECORDINGS_KEY, [...known, key].slice(-2000));
}
