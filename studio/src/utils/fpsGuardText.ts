import type { FpsGuardReport } from '../types';

const GRADES: Record<string, string> = {
  'A+': 'OBS costs almost no FPS.',
  B: 'OBS costs a little FPS.',
  C: 'OBS costs some FPS. “Make OBS lighter” can help.',
  D: 'OBS costs FPS. “Make OBS lighter” can help.',
};

/** What the last check of the FPS Guard found. It measures OBS, not the FPS of the game. */
export function fpsGuardLine(guard: FpsGuardReport | null | undefined): string {
  const what = 'Measures how much of your graphics card OBS uses.';
  if (!guard) return what;
  if (guard.grade !== 'N/A') return GRADES[guard.grade] ?? guard.gradeLabel;
  if (guard.deferredDuringGame) return `${what} Nothing is measured while you play, so your game keeps its FPS.`;
  if (guard.latest) {
    // The game can be open without any frames to measure yet.
    const why = /no active game/i.test(guard.gradeLabel) ? 'No game was running' : 'There was nothing to measure';
    return `${what} ${why} at the last check, so there is no grade.`;
  }
  return what;
}