/** The clips as pictures, in groups. Only what is on the screen exists, so 2,000 clips are as smooth as 20. */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react';
import { clock, gameName, nightName, nightOf, plural } from '../lib';
import { lengthOf, nameOf, picOf, secondsOf, type ShelfClip } from '../shelf';
import { GameLogo, Icon, Thumb, Tick } from '../ui';
import { whereOf } from './search';

export interface Group { key: string; title: string; game?: string; clips: ShelfClip[] }
export const lengthText = (sec: number): string => {
  if (sec < 60) return `${sec.toFixed(1)} s`;
  const m = Math.floor(sec / 60);
  return `${m}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
};
const totalText = (l: ShelfClip[]): string => `${plural(l.length, 'clip')}, ${lengthText(secondsOf(l))}`;

interface CardProps {
  c: ShelfClip; hero: string | null; ticked: boolean; open: boolean; focusable: boolean; logo: boolean; paused: boolean;
  onOpen: (c: ShelfClip, e: MouseEvent) => void; onTick: (c: ShelfClip, range: boolean) => void;
}
const Card = memo(function Card({ c, hero, ticked, open, focusable, logo, paused, onOpen, onTick }: CardProps) {
  const mb = c.exports[0]?.actualMb;
  return (
    <div className={`cl-c ${ticked ? 'tick-on' : ''} ${open ? 'on' : ''}`}>
      <button type="button" className="cl-hit" data-clip={c.id} tabIndex={focusable ? 0 : -1} aria-current={open || undefined} aria-label={`${nameOf(c)}, ${whereOf(c, hero)}, ${nightName(nightOf(c.playedAt))}`} onClick={(e) => onOpen(c, e)}>
        <span className="cl-pic">
          <Thumb key={paused ? 'p' : 'r'} src={c.mediaAvailable ? picOf(c) : null} />
          {!c.mediaAvailable && <span className="cl-gone">The video file is missing</span>}
          <span className="cl-len">{lengthText(lengthOf(c))}</span>
          {c.exports.length > 0 && <span className="cl-exp" title={c.exports.length === 1 ? 'Shared once' : `${c.exports.length} exports`}><Icon n="share" />{mb != null ? `${mb.toFixed(1)} MB` : c.exports.length}</span>}
        </span>
        <span className="cl-n"><b>{nameOf(c)}</b>{logo && <GameLogo game={c.game} name={gameName(c.game)} />}</span>
        <span className="cl-m">{whereOf(c, hero)}</span>
        <span className="cl-m">{nightName(nightOf(c.playedAt))}, {clock(c.playedAt)}{c.tags.length > 0 && <i>{c.tags.join(', ')}</i>}</span>
        {c.note && <span className="cl-note">{c.note}</span>}
      </button>
      <span className="cl-tick" onClickCapture={(e) => { if (e.shiftKey) { e.stopPropagation(); onTick(c, true); } }}>
        <Tick on={ticked} onChange={() => onTick(c, false)} label={`Choose ${nameOf(c)}`} />
      </span>
      {c.pinned && <em className="cl-pin" title="Pinned"><Icon n="pin" /></em>}
    </div>
  );
});

type Row = { top: number; h: number; group: Group; clips: ShelfClip[] | null; pic: number };

export function Grid(p: {
  groups: Group[]; heroOf: (c: ShelfClip) => string | null; ticked: ReadonlySet<string>; openId: string | null; cursorId: string | null;
  paused: boolean; byGame: boolean; startAt: number; scroller: RefObject<HTMLDivElement | null>;
  onOpen: CardProps['onOpen']; onTick: CardProps['onTick']; onTickGroup: (g: Group) => void; onScrolled: (top: number) => void;
  /** Tells how many clips are side by side, for the arrow keys. */
  onCols: (n: number) => void;
  footer?: ReactNode;
}) {
  const { scroller } = p;
  const inner = useRef<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ w: 0, h: 0, rem: 16 });
  const [top, setTop] = useState(p.startAt);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !inner.current) return;
    const measure = () => {
      const next = { w: inner.current?.clientWidth ?? 0, h: el.clientHeight, rem: parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 };
      setBox((b) => (b.w === next.w && b.h === next.h && b.rem === next.rem ? b : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(inner.current);
    // The text size changes the root size without changing this box.
    const mo = new MutationObserver(measure);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    return () => { ro.disconnect(); mo.disconnect(); };
  }, [scroller]);

  const { rem, w } = box;
  const gap = rem;
  const cols = Math.max(1, Math.floor((w + gap) / (14.5 * rem + gap)));
  const colW = (w - gap * (cols - 1)) / cols;
  const { onCols } = p;
  useEffect(() => onCols(cols), [cols, onCols]);
  const { rows, height } = useMemo(() => {
    const out: Row[] = [];
    let y = 0;
    const pic = Math.round((colW * 9) / 16);
    for (const g of p.groups) {
      if (g.title) {
        out.push({ top: y, h: 2.7 * rem, group: g, clips: null, pic });
        y += 2.7 * rem;
      }
      for (let i = 0; i < g.clips.length; i += cols) {
        const clips = g.clips.slice(i, i + cols);
        const h = pic + (5.1 + (clips.some((c) => c.note) ? 2.55 : 0)) * rem;
        out.push({ top: y, h, group: g, clips, pic });
        y += h + 0.8 * rem;
      }
      y += 0.7 * rem;
    }
    return { rows: out, height: y };
  }, [p.groups, cols, colW, rem]);

  // Back at the same place after a look at another page.
  const started = useRef(false);
  useLayoutEffect(() => {
    if (started.current || !w || !scroller.current) return;
    started.current = true;
    scroller.current.scrollTop = p.startAt;
  }, [w, p.startAt, scroller]);
  const { onScrolled } = p;
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let raf = 0;
    const read = () => { raf = 0; setTop(el.scrollTop); onScrolled(el.scrollTop); };
    const on = () => { raf ||= requestAnimationFrame(read); };
    el.addEventListener('scroll', on, { passive: true });
    return () => { el.removeEventListener('scroll', on); cancelAnimationFrame(raf); };
  }, [scroller, onScrolled]);

  // The clip the arrow keys reached, or the one that is open, is always in view.
  const place = useRef('');
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!p.cursorId || !el || !w) return;
    const key = `${p.cursorId}|${cols}`;
    if (place.current === key) return;
    const first = place.current === '';
    place.current = key;
    if (first && p.startAt) return;
    const r = rows.find((x) => x.clips?.some((c) => c.id === p.cursorId));
    if (!r) return;
    if (r.top < el.scrollTop) el.scrollTop = Math.max(0, r.top - 2.8 * rem);
    else if (r.top + r.h > el.scrollTop + el.clientHeight) el.scrollTop = r.top + r.h - el.clientHeight + rem;
    setTop(el.scrollTop);
  }, [p.cursorId, rows, cols, rem, w, p.startAt, scroller]);

  const over = box.h * 0.6;
  const shown = rows.filter((r) => r.top + r.h > top - over && r.top < top + box.h + over);
  const focusId = p.cursorId && rows.some((r) => r.clips?.some((c) => c.id === p.cursorId)) ? p.cursorId : (p.groups[0]?.clips[0]?.id ?? null);
  return (
    <>
      <div ref={inner} className="cl-in" style={{ height }}>
        {w > 0 && shown.map((r) => (r.clips
          ? (
            <div key={`${r.group.key}|${r.clips[0]!.id}`} className="cl-row" style={{ top: r.top, height: r.h, gridTemplateColumns: `repeat(${cols},1fr)`, '--pic': `${r.pic}px` } as React.CSSProperties}>
              {r.clips.map((c) => <Card key={c.id} c={c} hero={p.heroOf(c)} ticked={p.ticked.has(c.id)} open={c.id === p.openId} focusable={c.id === focusId} logo={!p.byGame} paused={p.paused} onOpen={p.onOpen} onTick={p.onTick} />)}
            </div>
          ) : (
            <div key={r.group.key} className="cl-head" style={{ top: r.top, height: r.h }}>
              {r.group.game && <GameLogo game={r.group.game} name={r.group.title} big />}
              <h2>{r.group.title}</h2>
              <span className="dim">{totalText(r.group.clips)}</span>
              <button type="button" className="lk u sp" onClick={() => p.onTickGroup(r.group)}>{r.group.clips.every((c) => p.ticked.has(c.id)) ? 'Select none' : 'Select all'}</button>
            </div>
          )))}
      </div>
      {p.footer}
    </>
  );
}
