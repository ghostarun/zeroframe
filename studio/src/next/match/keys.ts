/** All keys of the player. They stay quiet while you type and while something is open on top. */
import { useEffect, useRef, type RefObject } from 'react';
import { KILLS, type MatchScreen } from './useMatchScreen';

export function useKeys(mx: MatchScreen, share: RefObject<HTMLSpanElement>): void {
  const run = (e: KeyboardEvent): void => {
    const { s, rec } = mx;
    if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    const el = e.target as HTMLElement | null;
    const tag = el?.tagName;
    const range = tag === 'INPUT' && (el as HTMLInputElement).type === 'range';
    if ((tag === 'INPUT' && !range) || tag === 'SELECT' || tag === 'TEXTAREA' || el?.isContentEditable) return;
    if (e.key === '?' || (e.key === 'Escape' && s.shortcutsOpen)) {
      e.preventDefault();
      s.setShortcutsOpen((v) => !v);
      return;
    }
    if (s.shortcutsOpen || document.querySelector('[role="dialog"],[aria-modal="true"]')) return;
    // Enter and Space press the button that has the focus. After a click on a clip or a player button, Space is for the video.
    if ((e.code === 'Space' || e.key === 'Enter') && (tag === 'BUTTON' || tag === 'A') && (e.key === 'Enter' || !el?.closest('.mx-grid,.mx-bar,.mx-tl') || el.matches(':focus-visible'))) return;
    if (range && /^(Arrow|Page|Home|End)/.test(e.key)) return;
    if (s.isFullscreen) s.wakeFsHud();
    const t = s.videoRef.current?.currentTime ?? s.playheadSec;
    const step = e.shiftKey ? 10 : s.isFullscreen ? 5 : 2;
    const frame = (by: number) => {
      s.videoRef.current?.pause();
      mx.jump(t + by / 60);
    };
    const key = e.key.toLowerCase();
    if (key === 'z') {
      const last = [...s.toasts].reverse().find((x) => x.action?.label === 'Undo');
      if (!last?.action) return;
      e.preventDefault();
      s.closeToast(last.id);
      last.action.run();
      return;
    }
    if (key === 'escape') {
      if (s.isFullscreen || document.querySelector('.look')) return;
      e.preventDefault();
      if (s.drawMode) s.setDrawMode(false);
      else s.setTab(s.matchFrom);
      return;
    }
    const rv = mx.review;
    if (rv.active && !e.shiftKey && (/^[1-8]$/.test(key) || key === 'arrowdown' || key === 'arrowup')) {
      e.preventDefault();
      if (key === 'arrowdown') rv.go(1);
      else if (key === 'arrowup') rv.go(-1);
      else if (!e.repeat) rv.markBy(Number(key));
      return;
    }
    const keys: Record<string, (() => unknown) | undefined> = {
      ' ': s.togglePlay,
      k: () => mx.keep(true),
      s: () => mx.keep(false),
      x: mx.drop,
      delete: mx.drop,
      arrowdown: () => (e.shiftKey ? mx.goMatch(1) : mx.go(1)),
      arrowup: () => (e.shiftKey ? mx.goMatch(-1) : mx.go(-1)),
      pagedown: () => mx.goMatch(1),
      pageup: () => mx.goMatch(-1),
      j: () => (e.shiftKey ? mx.jump(t - 5) : mx.jumpMark(-1, (m) => KILLS.has(m.kind))),
      l: () => (e.shiftKey ? mx.jump(t + 5) : mx.jumpMark(1, (m) => KILLS.has(m.kind))),
      n: () => mx.jumpMark(1, (m) => m.kind === 'death'),
      i: mx.startHere,
      o: mx.endHere,
      c: mx.cut15,
      d: () => s.setDrawMode((v) => !v),
      r: () => s.setLoopSelection((v) => !v),
      m: () => s.setMuted((v) => !v),
      f: s.toggleFullscreen,
      e: () => { if (!s.isFullscreen) share.current?.querySelector('button')?.click(); },
      '[': () => s.setPlaybackSpeedIdx((i) => Math.max(0, i - 1)),
      ']': () => s.setPlaybackSpeedIdx((i) => Math.min(s.PLAYBACK_SPEEDS.length - 1, i + 1)),
      ',': () => frame(-1),
      '.': () => frame(1),
      arrowleft: () => mx.jump(t - step),
      arrowright: () => mx.jump(t + step),
    };
    const work = keys[key];
    const otherMatch = /^page/.test(key) || (e.shiftKey && /^arrow(up|down)/.test(key));
    if (!work || (!rec && !otherMatch)) return;
    e.preventDefault();
    // Held down, only moving through the video goes on.
    if (e.repeat && !/^(arrow|page|[,.[\]])/.test(key)) return;
    void work();
  };
  const now = useRef(run);
  now.current = run;
  useEffect(() => {
    const on = (e: KeyboardEvent) => now.current(e);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
}
