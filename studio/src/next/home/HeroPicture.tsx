import { useEffect, useRef, useState } from 'react';
import type { MatchSummary } from '../../types';
import { backdropStill, backdropVideo, useLook } from '../look';
import type { ShelfClip } from '../shelf';
import { matchThumb } from '../lib';

export interface Layer { url: string; key: number }
/** The size the engine makes ahead of time. Any other would have to be made while somebody waits. */
export const HERO_WIDTH = 1920;

/**
 * The full-quality picture of a match. Words and picture change together: `id` is the match whose picture is shown,
 * and stays the old one until the new picture is there. While a match is played only a picture that is there already comes.
 */
export function useHeroPicture(match: MatchSummary | null, urlOf: (m: MatchSummary, w: number) => string | null, paused: boolean) {
  const [shown, setShown] = useState<{ id: string | null; layers: Layer[] }>({ id: null, layers: [] });
  const count = useRef(0);
  const id = match?.id ?? null;
  const url = match ? urlOf(match, HERO_WIDTH) : null;
  const small = match ? matchThumb(match, 640) : null;
  useEffect(() => {
    if (!id) return;
    if (!url) {
      // The picture that is there may stay, if it is of this match.
      setShown((old) => (old.id === id ? old : { id, layers: [] }));
      return;
    }
    let gone = false;
    const load = (src: string, or: string | null) => {
      const img = new Image();
      img.onload = () => void img.decode().catch(() => {}).then(() => {
        if (gone) return;
        count.current += 1;
        const layer = { url: src, key: count.current };
        setShown((old) => (old.layers.at(-1)?.url === src ? { ...old, id } : { id, layers: [...old.layers.slice(-1), layer] }));
        backdropStill(src);
      });
      img.onerror = () => {
        if (gone) return;
        if (or && or !== src) load(or, null);
        else setShown({ id, layers: [] });
      };
      img.src = src;
    };
    load(url, small);
    return () => { gone = true; };
  }, [id, url, small, paused]);
  return shown;
}

export interface Moment { clipId: string; from: number; to: number }
/** Four seconds before the first hit, twelve seconds long. The engine makes exactly this one ahead of time. */
export const momentOf = (c: ShelfClip): Moment => {
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const from = Math.max(c.startSec, (c.hits[0] ?? c.startSec) - 4);
  return { clipId: c.clipId, from: r1(from), to: r1(Math.min(from + 12, Math.max(c.endSec, from + 6))) };
};
export const momentUrl = (m: Moment, attempt = 0): string =>
  `/api/clips/${encodeURIComponent(m.clipId)}/moment?from=${m.from.toFixed(1)}&to=${m.to.toFixed(1)}${attempt ? `&try=${attempt}` : ''}`;
const RETRY_MS = [1500, 4000, 10_000, 30_000];

/**
 * The best moment, silent. It plays whenever the window can be seen, also while another window has the keyboard. The still
 * picture stays behind it. When the video is not there yet it is asked for again.
 */
function HeroVideo({ moment, onEnd }: { moment: Moment; /** Played to its end. Without it, it starts again. */ onEnd: (() => void) | null }) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [on, setOn] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const again = useRef(0);
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    const go = () => { if (document.hidden) v.pause(); else void v.play().catch(() => {}); };
    go();
    v.addEventListener('canplay', go);
    window.addEventListener('focus', go);
    document.addEventListener('visibilitychange', go);
    return () => {
      window.clearTimeout(again.current);
      v.removeEventListener('canplay', go);
      window.removeEventListener('focus', go);
      document.removeEventListener('visibilitychange', go);
      backdropVideo(null);
      v.pause();
      v.removeAttribute('src');
      v.load();
    };
  }, []);
  const failed = () => {
    setOn(false);
    const wait = RETRY_MS[attempt];
    if (wait === undefined) return;
    window.clearTimeout(again.current);
    again.current = window.setTimeout(() => setAttempt((n) => n + 1), wait);
  };
  const ended = () => {
    if (onEnd) return onEnd();
    const v = video.current;
    if (v) { v.currentTime = 0; void v.play().catch(() => {}); }
  };
  return (
    <video ref={video} className={on ? 'on' : ''} src={momentUrl(moment, attempt)} muted playsInline preload="auto"
      onPlaying={() => { setOn(true); backdropVideo(video.current); }} onEnded={ended} onError={failed} />
  );
}

export function HeroPicture({ layers, moment, onEnd }: { layers: Layer[]; /** Null while a game is open, or when the match has no clip. */ moment: Moment | null; onEnd: (() => void) | null }) {
  const { move } = useLook();
  return (
    <div className="hm-big" aria-hidden="true">
      {layers.map((l) => <img key={l.key} src={l.url} alt="" draggable={false} />)}
      {moment && move && layers.length > 0 && <HeroVideo key={momentUrl(moment)} moment={moment} onEnd={onEnd} />}
    </div>
  );
}