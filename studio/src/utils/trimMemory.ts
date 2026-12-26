/** Remembers the trim range of each clip, so closing or reloading Studio does not lose it. */
const KEY = 'zf_trim_ranges';
const MAX_CLIPS = 100;

interface SavedTrim {
  id: string;
  start: number;
  end: number;
  /** Length of the clip back then: after the file was cut shorter the range would mean another moment. */
  clipSec: number;
}

function readAll(): SavedTrim[] {
  try {
    const list: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(list) ? (list as SavedTrim[]) : [];
  } catch {
    return [];
  }
}

export function loadTrim(id: string, clipSec: number): { start: number; end: number } | null {
  const saved = readAll().find((t) => t?.id === id);
  if (!saved || !Number.isFinite(saved.start) || !Number.isFinite(saved.end)) return null;
  if (saved.start < 0 || saved.end <= saved.start) return null;
  if (Math.abs(saved.clipSec - clipSec) > 2) return null;
  return { start: saved.start, end: saved.end };
}

export function saveTrim(id: string, clipSec: number, start: number, end: number): void {
  try {
    const others = readAll().filter((t) => t?.id !== id);
    window.localStorage.setItem(KEY, JSON.stringify([{ id, start, end, clipSec }, ...others].slice(0, MAX_CLIPS)));
  } catch {
    // storage is full or blocked: the range only lives as long as the window
  }
}