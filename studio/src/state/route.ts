import { useCallback, useEffect, useRef, useState } from 'react';
import type { StudioTab } from '../types';
import { settingsPlace, type SettingsGroup } from './shared';

const HASH: Partial<Record<StudioTab, string>> = { sessions: 'match', library: 'clips', reels: 'reel' };
const TABS: Record<string, StudioTab> = {
  home: 'home', matches: 'matches', match: 'sessions', clips: 'library', fps: 'fps', reel: 'reels', squad: 'squad', settings: 'settings',
};

function readHash(): { tab: StudioTab; group: SettingsGroup | null; matchId: string | null } | null {
  const [a, b] = window.location.hash.slice(1).split('/').map(decodeURIComponent);
  const tab = a ? TABS[a] : undefined;
  if (!tab) return null;
  const place = tab === 'settings' && b ? settingsPlace(b) : null;
  return { tab, group: place && place !== 'fps' ? place : null, matchId: tab === 'sessions' && b ? b : null };
}

/** Which page is open. 'capture' and 'stream' of older links land in their group of Settings. */
export function useRoute() {
  const [tab, setRaw] = useState<StudioTab>(() => readHash()?.tab ?? 'home');
  const [settingsGroup, setSettingsGroup] = useState<SettingsGroup>(() => readHash()?.group ?? 'rec');
  /** Where Back on the match screen goes. */
  const [matchFrom, setMatchFrom] = useState<StudioTab>('matches');
  const now = useRef(tab);
  now.current = tab;
  const setTab = useCallback((next: StudioTab) => {
    if (next === 'capture' || next === 'stream') {
      setSettingsGroup(next === 'stream' ? 'str' : 'rec');
      next = 'settings';
    }
    if (next === 'sessions' && now.current !== 'sessions') {
      setMatchFrom(now.current === 'home' || now.current === 'library' ? now.current : 'matches');
    }
    setRaw(next);
  }, []);
  return { tab, setTab, settingsGroup, setSettingsGroup, matchFrom };
}

/** Keeps the address in step, so the Back button of the mouse and Alt+Left work. */
export function useRouteAddress(p: {
  tab: StudioTab;
  settingsGroup: SettingsGroup;
  matchId: string | null;
  setTab: (t: StudioTab) => void;
  setSettingsGroup: (g: SettingsGroup) => void;
  openMatch: (id: string) => void;
}) {
  const { tab, settingsGroup, matchId } = p;
  const last = useRef<StudioTab | null>(null);
  const cb = useRef(p);
  cb.current = p;
  // A match in the address is opened once, before the address is written for the first time.
  useEffect(() => {
    const start = readHash();
    if (start?.matchId) cb.current.openMatch(start.matchId);
    const onPop = () => {
      const r = readHash() ?? { tab: 'home' as StudioTab, group: null, matchId: null };
      last.current = r.tab;
      if (r.group) cb.current.setSettingsGroup(r.group);
      if (r.matchId) cb.current.openMatch(r.matchId);
      cb.current.setTab(r.tab);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    if (tab === 'sessions' && !matchId) return;
    const name = HASH[tab] ?? tab;
    const hash = `#${name}${tab === 'settings' ? `/${settingsGroup}` : tab === 'sessions' ? `/${encodeURIComponent(matchId!)}` : ''}`;
    // Another match or group is the same page: Back leaves the page instead of going through all of them.
    if (window.location.hash !== hash) window.history[last.current === null || last.current === tab ? 'replaceState' : 'pushState'](null, '', hash);
    last.current = tab;
  }, [tab, settingsGroup, matchId]);
}
