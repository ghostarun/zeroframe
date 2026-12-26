/** The matches whose moving picture lies ready. Only these come on the big picture by themselves. */
import { useEffect, useState } from 'react';
import { useStudio } from '../../state/studioState';

export interface ReadyMoment { matchId: string; clipId: string; shelfId: string; from: number; to: number }
export interface HomeReady { loaded: boolean; items: ReadyMoment[]; /** Matches ZeroFrame is still reading. */ preparing: string[] }

let known: HomeReady = { loaded: false, items: [], preparing: [] };

export function useHomeReady(): HomeReady {
  const { engineLost, tiltRefreshKey } = useStudio();
  const [ready, setReady] = useState(known);
  useEffect(() => {
    if (engineLost) return;
    let gone = false;
    const take = (r: Partial<HomeReady> | null) => {
      if (gone) return;
      // Without an answer Home shows the newest match, as it did before there was a list.
      known = { loaded: true, items: r?.items ?? known.items, preparing: r?.preparing ?? known.preparing };
      setReady(known);
    };
    const onEvent = (e: Event) => take((e as CustomEvent<HomeReady>).detail);
    window.addEventListener('zf:home-ready', onEvent);
    void fetch('/api/home/ready').then((r) => (r.ok ? (r.json() as Promise<HomeReady>) : null)).catch(() => null).then(take);
    return () => { gone = true; window.removeEventListener('zf:home-ready', onEvent); };
  }, [engineLost, tiltRefreshKey]);
  return ready;
}
