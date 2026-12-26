/** The row of small pictures through a recording. Three at a time, only for rows on screen. */
import { useEffect, useState, type RefObject } from 'react';

export interface StripPicture { url: string; tiles: number }
interface Job { url: string; done: (p: StripPicture | null) => void }
const ready = new Map<string, StripPicture>();
const waiting: Job[] = [];
const AT_ONCE = 3;
let busy = 0;

function next(): void {
  const job = busy >= AT_ONCE ? undefined : waiting.shift();
  if (!job) return;
  busy += 1;
  const img = new Image();
  const end = (p: StripPicture | null) => {
    busy -= 1;
    if (p) ready.set(job.url, p);
    job.done(p);
    next();
  };
  // One picture is 16:9. The strip may have been made earlier with another number of them, so they are counted here.
  img.onload = () => end({ url: job.url, tiles: Math.max(1, Math.round((img.naturalWidth / img.naturalHeight) * (9 / 16))) });
  img.onerror = () => end(null);
  img.src = job.url;
}

export function useStrip(url: string | null, near: boolean, paused: boolean): StripPicture | null {
  const [pic, setPic] = useState<StripPicture | null>(() => (url ? ready.get(url) ?? null : null));
  useEffect(() => {
    const known = url ? ready.get(url) ?? null : null;
    setPic(known);
    if (!url || known || !near) return; // while a match is played the engine only gives what it has
    const job: Job = { url, done: setPic };
    // Rows that only fly by while scrolling never ask.
    const t = window.setTimeout(() => { waiting.push(job); next(); }, 180);
    return () => {
      window.clearTimeout(t);
      job.done = () => {};
      const at = waiting.indexOf(job);
      if (at >= 0) waiting.splice(at, 1);
    };
  }, [url, near, paused]);
  return pic;
}

const watchers = new WeakMap<Element, (on: boolean) => void>();
const eye = new IntersectionObserver((l) => { for (const e of l) watchers.get(e.target)?.(e.isIntersecting); }, { rootMargin: '160px 0px' });
/** True while the element is on screen or close to it. */
export function useNear(ref: RefObject<Element | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    watchers.set(el, setNear);
    eye.observe(el);
    return () => { eye.unobserve(el); watchers.delete(el); };
  }, [ref]);
  return near;
}
