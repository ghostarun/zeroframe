import { useCallback } from 'react';
import { useStudio } from '../../state/studioState';
import type { ClipRecord, MatchSummary } from '../../types';
import { useShelf, type ShelfClip } from '../shelf';

/** Opens a found or kept clip on the match screen. */
export function useOpenClip() {
  const { openMoment } = useStudio();
  return useCallback((c: ShelfClip) => openMoment({ matchId: c.matchId, clipId: c.clipId, start: c.startSec, end: c.endSec, shelfId: c.id }), [openMoment]);
}

/** Opens a match: at the clip or second that was clicked, else at its first new clip, else at the start. */
export function useOpenMatch() {
  const { openRecording, setShelfId } = useStudio();
  const { ofMatch } = useShelf();
  const openClip = useOpenClip();
  return useCallback(async (m: MatchSummary, clip?: ClipRecord, sec = 0): Promise<unknown> => {
    const { fresh, all } = ofMatch(m.id);
    if (clip) {
      const hit = all.find((c) => c.clipId === clip.id && sec >= c.startSec && sec <= c.endSec && c.endSec - c.startSec < clip.duration_sec * 0.9);
      if (hit) return openClip(hit);
      setShelfId(null);
      window.dispatchEvent(new CustomEvent('zf:seek', { detail: { clipId: clip.id, timestampSec: sec } }));
      return;
    }
    const first = fresh.find((c) => c.mediaAvailable);
    if (first) return openClip(first);
    setShelfId(null);
    return openRecording({ matchId: m.id });
  }, [ofMatch, openClip, openRecording, setShelfId]);
}
