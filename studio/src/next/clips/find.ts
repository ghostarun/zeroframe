/** What Find (Ctrl+K) shows next to the features: matches and clips. */
import { useCallback, useMemo } from 'react';
import type { FoundThings } from '../../components/WayfinderPalette';
import { useStudio } from '../../state/studioState';
import { clock, gameName, heroOf, mapOf, matchThumb, newestFirst, nightName, nightOf, resultOf, resultText } from '../lib';
import { nameOf, picOf, useShelf, type ShelfClip } from '../shelf';
import { showInClips } from './open';
import { askedFor, clipText, fits, heroOfClip, matchText, whereOf } from './search';

const at = (iso: string): string => `${nightName(nightOf(iso))}, ${clock(iso)}`;

export function useFind(): (query: string, max: number) => FoundThings {
  const { matches, setTab, openMoment, openRecording } = useStudio();
  const { clips } = useShelf();
  const all = useMemo(() => {
    const byId = new Map(matches.map((m) => [m.id, m]));
    const time = (c: ShelfClip) => Date.parse(c.playedAt) + (c.matchOffsetSec + c.startSec) * 1000;
    return {
      matches: newestFirst(matches),
      // Kept ones first: these are the ones someone looks for. A death only when it was kept.
      clips: clips.filter((c) => c.state === 'kept' || !c.death).map((c) => ({ c, hero: heroOfClip(c, c.matchId ? byId.get(c.matchId) : null), t: time(c) }))
        .sort((a, b) => Number(b.c.state === 'kept') - Number(a.c.state === 'kept') || b.t - a.t),
    };
  }, [matches, clips]);
  return useCallback((query, max) => {
    const words = askedFor(query);
    const hitC = words.length ? all.clips.filter((x) => fits(clipText(x.c, x.hero), words)) : all.clips.filter((x) => x.c.state === 'kept');
    const hitM = words.length ? all.matches.filter((m) => fits(matchText(m), words)) : all.matches;
    return {
      clipTotal: hitC.length,
      clips: hitC.slice(0, max).map(({ c, hero }) => ({
        id: c.id, title: nameOf(c), text: whereOf(c, hero), extra: c.note || c.tags.join(', '), when: `${c.state === 'new' ? 'New, ' : ''}${at(c.playedAt)}`,
        picture: c.mediaAvailable ? picOf(c, 480) : null,
        onSelect: () => {
          // A clip nobody decided on yet lives in its match.
          if (c.state === 'new') return void openMoment({ matchId: c.matchId, clipId: c.clipId, start: c.startSec, end: c.endSec, shelfId: c.id });
          showInClips({ clip: c.id });
          setTab('library');
        },
      })),
      matchTotal: hitM.length,
      matches: hitM.slice(0, max).map((m) => {
        const r = resultOf(m);
        const title = [mapOf(m), heroOf(m)].filter(Boolean).join(', ');
        return { id: m.id, title, text: `${title === gameName(m.game) ? 'Map not known' : gameName(m.game)}${r ? `, ${resultText(r).toLowerCase()}` : ''}`, when: at(m.started_at), picture: matchThumb(m, 480), onSelect: () => void openRecording({ matchId: m.id }) };
      }),
    };
  }, [all, openMoment, openRecording, setTab]);
}
