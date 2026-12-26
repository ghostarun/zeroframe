/** The whole recording on one line: pictures, sound, marks, clips, and the part that is selected. */
import { useEffect, useMemo, useRef, useState, type PointerEvent as RPointer, type ReactNode } from 'react';
import type { MarkerKind, MarkerRecord } from '../../types';
import { recordingTitle } from '../../utils/gameNames';
import { mmss, plural } from '../lib';
import { nameOf } from '../shelf';
import { isAt, showTab } from '../review/review';
import { Btn, IconBtn, Item, Pop, Seg } from '../ui';
import { KILLS, LOUD, useMx } from './useMatchScreen';

const NAMES: Record<MarkerKind, string> = {
  potg: 'Play of the game', ace: 'Ace', clutch: 'Clutch', objective_banner: 'Objective', victory: 'Won', defeat: 'Lost', multikill: 'Multikill', kill: 'Kill', death: 'Death',
  spike_plant: 'Spike planted', round_start: 'Round starts', hype: 'Loud moment', laugh: 'Laugh', rage: 'Angry shout', bookmark: 'Your bookmark', ultimate: 'Ultimate',
  spike_defuse: 'Spike defused', cashout_steal: 'Cashout stolen', cashout_complete: 'Cashout done', team_wipe: 'Team wiped',
};
export const markName = (k: MarkerKind): string => NAMES[k] ?? 'Event';
const shape = (k: MarkerKind): string => (KILLS.has(k) ? (k === 'kill' ? 'k' : 'k m') : k === 'death' ? 'd' : k === 'ultimate' ? 'u' : LOUD.has(k) ? 'l' : k === 'bookmark' ? 'b' : k === 'round_start' ? 'r' : 'o');
const rank = (k: MarkerKind): number => (k === 'bookmark' ? 6 : KILLS.has(k) ? (k === 'kill' ? 4 : 5) : k === 'death' ? 3 : k === 'round_start' ? 0 : 2);
const ZOOM = [1, 2, 4, 8, 16] as const;

export function Timeline() {
  const mx = useMx();
  const { s, match, rec, own, open, marks, mark, jump, setRange, deaths } = mx;
  const { trimStart, trimEnd, playheadSec, waveformPeaks, filmstripUrl, filmstripStatus } = s;
  const dur = Math.max(1, s.videoDuration || rec?.duration_sec || 30);
  const [zoom, setZoom] = useState<number>(1);
  const [left, setLeft] = useState(0);
  const span = Math.min(dur, Math.max(dur / zoom, Math.min(dur, 10)));
  const from = Math.max(0, Math.min(dur - span, left));
  const track = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<'start' | 'end' | 'scrub' | 'pan' | null>(null);
  const [badTiles, setBadTiles] = useState<Record<string, true>>({});
  const pct = (sec: number) => ((sec - from) / span) * 100;
  const seen = (a: number, b = a) => b >= from && a <= from + span;

  useEffect(() => { setZoom(1); setLeft(0); setBadTiles({}); }, [rec?.id, rec?.media_revision]);
  const zoomTo = (z: number, around?: number) => {
    const mid = around ?? (trimStart >= from && trimEnd <= from + span ? (trimStart + trimEnd) / 2 : playheadSec);
    const next = Math.min(dur, Math.max(dur / z, Math.min(dur, 10)));
    const share = around === undefined ? 0.5 : (around - from) / span;
    setZoom(z);
    setLeft(Math.max(0, Math.min(dur - next, mid - next * share)));
  };
  // The view goes along with the video and with a clip that was opened, but never while the mouse holds something.
  useEffect(() => {
    if (zoom > 1 && !drag && (playheadSec < from || playheadSec > from + span)) setLeft(Math.max(0, Math.min(dur - span, playheadSec - span * 0.1)));
  }, [playheadSec, zoom, drag]);

  const state = useRef({ from, span, dur, trimStart, trimEnd, jump, setRange });
  state.current = { from, span, dur, trimStart, trimEnd, jump, setRange };
  useEffect(() => {
    if (!drag) return;
    const move = (e: globalThis.PointerEvent) => {
      const box = track.current?.getBoundingClientRect();
      if (!box) return;
      const v = state.current;
      const part = Math.max(0, Math.min(1, (e.clientX - box.left) / Math.max(1, box.width)));
      if (drag === 'pan') return setLeft(Math.max(0, Math.min(v.dur - v.span, part * v.dur - v.span / 2)));
      const sec = v.from + part * v.span;
      if (drag === 'start') v.setRange(Math.min(sec, v.trimEnd - 1), v.trimEnd);
      else if (drag === 'end') v.setRange(v.trimStart, Math.max(sec, v.trimStart + 1));
      else v.jump(sec);
    };
    const up = () => setDrag(null);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, [drag]);
  // Ctrl and the wheel zoom around the mouse, the wheel alone moves the view.
  useEffect(() => {
    const el = track.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      const box = el.getBoundingClientRect();
      const at = from + ((e.clientX - box.left) / box.width) * span;
      if (e.ctrlKey) {
        e.preventDefault();
        const z = ZOOM[Math.max(0, Math.min(ZOOM.length - 1, ZOOM.indexOf(zoom as 1) + (e.deltaY < 0 ? 1 : -1)))]!;
        if (z !== zoom) zoomTo(z, at);
      } else if (zoom > 1) {
        e.preventDefault();
        setLeft(Math.max(0, Math.min(dur - span, from + ((e.deltaY + e.deltaX) / box.width) * span)));
      }
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  });

  /* pictures */
  const tiles = useMemo(() => {
    if (!rec || zoom < 2 || dur < 20) return [];
    const level = zoom >= 16 ? 16 : zoom >= 8 ? 8 : 4;
    const len = dur / level;
    const out: Array<{ key: string; url: string; a: number }> = [];
    for (let c = Math.floor(from / len); c <= Math.min(level - 1, Math.floor((from + span - 0.01) / len)); c++) {
      out.push({ key: `${level}_${c}`, url: `/api/clips/${encodeURIComponent(rec.id)}/filmstrip/tile?level=${level}&chunk=${c}&rev=${rec.media_revision ?? 1}`, a: c * len });
    }
    return out.map((t) => ({ ...t, w: (len / span) * 100 }));
  }, [rec?.id, rec?.media_revision, zoom, dur, from, span]);

  const wave = useMemo(() => {
    if (!waveformPeaks.length) return '';
    const a = Math.floor((from / dur) * waveformPeaks.length);
    const cut = waveformPeaks.slice(a, Math.max(a + 4, Math.ceil(((from + span) / dur) * waveformPeaks.length)));
    const step = 1000 / Math.max(1, cut.length - 1);
    const at = (p: number, i: number, up: 1 | -1) => `${(i * step).toFixed(1)} ${(20 - up * Math.max(0.7, Math.min(1, p) * 19)).toFixed(1)}`;
    return `M${cut.map((p, i) => at(p, i, 1)).join('L')}L${cut.map((p, i) => at(p, i, -1)).reverse().join('L')}Z`;  }, [waveformPeaks, from, span, dur]);

  const ticks = useMemo(() => {
    const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600].find((x) => span / x <= 9) ?? 3600;
    const out: number[] = [];
    for (let t = Math.ceil(from / step) * step; t <= from + span - step * 0.35; t += step) out.push(t);
    return out;
  }, [from, span]);

  const clips = useMemo(() => {
    const l = [...own.all, ...(deaths ? own.deaths.filter((d) => d.state !== 'kept') : [])];
    return l.filter((c) => c.clipId === rec?.id);
  }, [own, deaths, rec?.id]);
  const counts = useMemo(() => {
    const n = (f: (m: MarkerRecord) => boolean) => marks.filter(f).length;
    return { kills: n((m) => KILLS.has(m.kind)), deaths: n((m) => m.kind === 'death'), ults: n((m) => m.kind === 'ultimate'), loud: n((m) => LOUD.has(m.kind)), own: n((m) => m.kind === 'bookmark') };
  }, [marks]);
  /** What the player wrote about a death or a spot. */
  const written = useMemo(() => mx.review.items.filter((i) => i.note && i.clipId === rec?.id), [mx.review.items, rec?.id]);
  const about = (m: MarkerRecord): string => { const n = written.find((i) => i.markerId === m.id)?.note; return n ? n.tag || n.note : ''; };
  const [sure, setSure] = useState(false);
  useEffect(() => setSure(false), [mark?.id]);

  if (!rec || !match) return null;
  const busy = s.scanningAudio || s.scanningKills || s.analyzingMatchId === match.id;
  const inA = rec.span_in_sec ?? 0;
  const inB = rec.span_out_sec ?? dur;
  const down = (kind: 'start' | 'end') => (e: RPointer) => { e.stopPropagation(); e.preventDefault(); setDrag(kind); };
  const nudge = (kind: 'start' | 'end') => (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    e.stopPropagation();
    const by = (e.shiftKey ? 1 : 0.1) * (e.key === 'ArrowLeft' ? -1 : 1);
    if (kind === 'start') setRange(Math.min(trimStart + by, trimEnd - 1), trimEnd);
    else setRange(trimStart, trimEnd + by);
  };
  const jumpItem = (label: string, n: number, fits: (m: MarkerRecord) => boolean, key?: string): ReactNode => (
    <Item disabled={!n} right={key ? <kbd>{key}</kbd> : <span className="dim">{n || 'None'}</span>} onClick={() => mx.jumpMark(1, fits) || mx.toMark(marks.find(fits)!)}>{label}</Item>
  );
  const long = Math.max(match.duration_sec, ...match.clips.map((c) => (c.match_offset_sec ?? 0) + c.duration_sec), 1);

  return (
    <section className="mx-tl panel" aria-label="Timeline">
      <div className="mx-cut">
        <b className="mx-len" title="Length of the selected part">{(trimEnd - trimStart).toFixed(1)} s</b>
        <span className="mx-range row g0">
          <button type="button" className="lk" title="Go to the start of the selected part" onClick={() => s.seekTo(trimStart)}>{mmss(trimStart, true)}</button>
          <span className="dim">&nbsp;to&nbsp;</span>
          <button type="button" className="lk" title="Go to the end of the selected part" onClick={() => s.seekTo(Math.max(trimStart, trimEnd - 0.1))}>{mmss(trimEnd, true)}</button>
        </span>
        <span className="mx-tools row">
          {mark ? (
            <>
              <span className="mx-mark"><i className={`mx-dot ${shape(mark.kind)}`} />{markName(mark.kind)} <span className="dim">{mmss(mark.timestamp_sec)}</span></span>
              <IconBtn n="prev" label="Mark before" onClick={() => mx.jumpMark(-1)} />
              <IconBtn n="next" label="Next mark" onClick={() => mx.jumpMark(1)} />
              <Btn size="sm" title="Selects this moment with its lead-up" onClick={() => {
                mx.free(trimStart, trimEnd);
                if (LOUD.has(mark.kind)) s.timelineProps.onTrimComedyMoment?.(mark); else s.handleSelectMarker(mark);
              }}>Select it</Btn>
              <Btn size="sm" onBlur={() => setSure(false)} onClick={() => { if (!sure) return setSure(true); void s.handleDismissMarker(mark.id); mx.setMarkId(null); }}>{sure ? 'Really remove?' : 'Remove'}</Btn>
              <IconBtn n="x" label="Close" onClick={() => mx.setMarkId(null)} />
            </>
          ) : (
            <>
              <Btn size="sm" title="The selected part starts here (I)" onClick={mx.startHere}>Start here</Btn>
              <Btn size="sm" title="The selected part ends here (O)" onClick={mx.endHere}>End here</Btn>
              <Btn size="sm" title="A new cut of 15 seconds around this spot (C)" onClick={mx.cut15}>15 s here</Btn>
              <Pop label="Jump to" width="19rem" button={(o, t) => <Btn size="sm" aria-expanded={o} disabled={!marks.length} onClick={t}>Jump to</Btn>}>
                {() => (
                  <>
                    {jumpItem('Next kill', counts.kills, (m) => KILLS.has(m.kind), 'L')}
                    {jumpItem('Next death', counts.deaths, (m) => m.kind === 'death', 'N')}
                    {jumpItem('Next ultimate', counts.ults, (m) => m.kind === 'ultimate')}
                    {jumpItem('Next laugh or shout', counts.loud, (m) => LOUD.has(m.kind))}
                    {jumpItem('Your next bookmark', counts.own, (m) => m.kind === 'bookmark')}
                    {jumpItem('Next mark of any kind', marks.length, () => true)}
                  </>
                )}
              </Pop>
              <Pop label="Find more" width="25rem" button={(o, t) => <Btn size="sm" aria-expanded={o} disabled={busy} onClick={t}>{busy ? 'Looking…' : 'Find more'}</Btn>}>
                {(close) => (
                  <>
                    <Item hint="Looks through the whole match. Works while no game is open, or in the menu of the game." onClick={() => { close(); void s.handleAnalyzeMatch(match.id); }}>Find highlights</Item>
                    <Item hint="Reads this recording again" onClick={() => { close(); void s.handleScanKills(); }}>{rec.game === 'valorant' ? 'Kills, aces, spikes and rounds' : 'Kills and deaths'}</Item>
                    <Item hint="Laughs and shouts. Still being tested." onClick={() => { close(); void s.handleScanAudio(); }}>Loud moments</Item>
                    {mx.oldCount > 0 && <Item hint="An older version of ZeroFrame set them from loud sounds" onClick={() => { close(); mx.setOldMarks((v) => !v); }}>{mx.oldMarks ? 'Hide' : 'Show'} {plural(mx.oldCount, 'old mark')}</Item>}
                  </>
                )}
              </Pop>
              {(dur > 60 || s.splitParts) && (
                <Pop label="Split the match" width="24rem" button={(o, t) => <Btn size="sm" aria-expanded={o} onClick={t}>Split</Btn>}>
                  {(close) => (
                    <>
                      {dur > 60 && <Item disabled={playheadSec < 10 || playheadSec > dur - 10} hint="For two matches in one video. The video itself is not changed." onClick={() => { close(); void s.handleSplitMatchHere(playheadSec); }}>Split the match at {mmss(playheadSec)}</Item>}
                      {s.splitParts && <Item hint="Makes one match of both parts again" onClick={() => { close(); void s.handleUndoSplit(); }}>Undo the split</Item>}
                    </>
                  )}
                </Pop>
              )}
            </>
          )}
        </span>
        <span className="dim wide">Zoom</span>
        <Seg label="Zoom" value={zoom} options={ZOOM.map((z) => [z, `${z}x`] as const)} onChange={(z) => zoomTo(z)} />
      </div>

      {match.clips.length > 1 && (
        <div className="mx-parts" role="group" aria-label="Recordings of this match">
          {[...match.clips].sort((a, b) => (a.match_offset_sec ?? 0) - (b.match_offset_sec ?? 0)).map((c, i) => (
            <button key={c.id} type="button" className={c.id === rec.id ? 'on' : ''} title={`${recordingTitle(c, match)}, ${mmss(c.duration_sec)}`} aria-label={`Recording ${i + 1}`} aria-pressed={c.id === rec.id}
              style={{ left: `${((c.match_offset_sec ?? 0) / long) * 100}%`, width: `${Math.max(1.2, (c.duration_sec / long) * 100)}%` }}
              onClick={() => { if (c.id !== rec.id) { s.setShelfId(null); s.matchListProps.onSelectClip(match, c); } }} />
          ))}
        </div>
      )}

      <div className="mx-track" ref={track}>
        <div className="mx-ruler" aria-hidden="true">
          {ticks.map((t) => <span key={t} style={{ left: `${pct(t)}%` }} className={pct(t) < 1 ? 'a' : ''}>{mmss(t)}</span>)}
          <span className="z" style={{ left: '100%' }}>{mmss(from + span)}</span>
        </div>
        <div className="mx-marks">
          {marks.filter((m) => seen(m.timestamp_sec)).map((m) => (
            <button key={m.id} type="button" tabIndex={-1} className={mark?.id === m.id ? 'on' : ''} style={{ left: `${pct(m.timestamp_sec)}%`, zIndex: mark?.id === m.id ? 9 : rank(m.kind) }}
              title={`${markName(m.kind)}${about(m) && `: ${about(m)}`}, ${mmss(m.timestamp_sec)}`} aria-label={`${markName(m.kind)} at ${mmss(m.timestamp_sec)}`}
              onClick={() => { const i = mx.review.active && mx.review.items.find((x) => x.markerId === m.id); if (i) mx.review.openItem(i); else mx.toMark(m); }}>
              <i className={`mx-dot ${shape(m.kind)} ${about(m) ? 'ok' : ''}`} />
            </button>
          ))}
          {written.filter((i) => !i.death && seen(i.at)).map((i) => (
            <button key={i.note!.id} type="button" tabIndex={-1} className={mx.review.active && isAt(i, mx.review.open) ? 'on' : ''} style={{ left: `${pct(i.at)}%`, zIndex: 7 }}
              title={`${i.note!.tag || i.note!.note}, ${mmss(i.at)}`} aria-label={`Your note at ${mmss(i.at)}`} onClick={() => { showTab('review'); mx.review.openItem(i); }}>
              <i className="mx-dot n" />
            </button>
          ))}
        </div>
        <div className="mx-spans">
          {clips.filter((c) => seen(c.startSec, c.endSec)).map((c) => {
            const a = Math.max(0, pct(c.startSec));
            return <button key={c.id} type="button" tabIndex={-1} className={`${c.state} ${c.death ? 'death' : ''} ${open?.id === c.id ? 'on' : ''}`} style={{ left: `${a}%`, width: `${Math.max(0.35, Math.min(100, pct(c.endSec)) - a)}%` }}
              title={`${nameOf(c)}, ${mmss(c.startSec)} to ${mmss(c.endSec)}${c.state === 'kept' ? ', kept' : ''}`} aria-label={`Clip ${nameOf(c)}`} onClick={() => void mx.openClip(c)} />;
          })}
        </div>
        <div className="mx-film" onPointerDown={(e) => {
          if (e.button) return;
          const box = e.currentTarget.getBoundingClientRect();
          jump(from + ((e.clientX - box.left) / box.width) * span);
          setDrag('scrub');
        }}>
          {filmstripUrl && <i style={{ backgroundImage: `url("${filmstripUrl}")`, left: `${pct(0)}%`, width: `${(dur / span) * 100}%` }} />}
          {tiles.map((t) => !badTiles[t.key] && <img key={t.key} src={t.url} alt="" draggable={false} style={{ left: `${pct(t.a)}%`, width: `${t.w}%` }} onError={() => setBadTiles((b) => ({ ...b, [t.key]: true }))} />)}
          {!filmstripUrl && <span className="dim">{filmstripStatus === 'deferred_game_active' ? 'The pictures come when you are out of the match' : filmstripStatus === 'loading' ? 'Making the pictures…' : 'No pictures for this recording'}</span>}
          {inA > from + 0.5 && <u style={{ left: 0, width: `${Math.min(100, pct(inA))}%` }} title="Belongs to the match before" />}
          {inB < from + span - 0.5 && <u style={{ left: `${Math.max(0, pct(inB))}%`, right: 0 }} title="Belongs to the match after" />}
        </div>
        <svg className="mx-wave" viewBox="0 0 1000 40" preserveAspectRatio="none" aria-hidden="true"><path d={wave} /></svg>
        <div className="mx-clip">
          {seen(trimStart, trimEnd) && <div className="mx-sel" style={{ left: `${pct(trimStart)}%`, width: `${((trimEnd - trimStart) / span) * 100}%` }} />}
          {seen(playheadSec) && <div className="mx-now" style={{ left: `${pct(playheadSec)}%` }} />}
        </div>
        {seen(trimStart) && <button type="button" className="mx-hd l" style={{ left: `${pct(trimStart)}%` }} aria-label={`Start of the selected part, ${mmss(trimStart, true)}. Arrow keys move it.`} title="Drag to move the start" onPointerDown={down('start')} onKeyDown={nudge('start')} />}
        {seen(trimEnd) && <button type="button" className="mx-hd r" style={{ left: `${pct(trimEnd)}%` }} aria-label={`End of the selected part, ${mmss(trimEnd, true)}. Arrow keys move it.`} title="Drag to move the end" onPointerDown={down('end')} onKeyDown={nudge('end')} />}
      </div>
      <div className={`mx-pan ${zoom > 1 ? 'on' : ''}`} onPointerDown={(e) => {
        if (zoom <= 1) return;
        const box = e.currentTarget.getBoundingClientRect();
        setLeft(Math.max(0, Math.min(dur - span, ((e.clientX - box.left) / box.width) * dur - span / 2)));
        setDrag('pan');
      }}><i style={{ left: `${(from / dur) * 100}%`, width: `${(span / dur) * 100}%` }} /></div>
    </section>
  );
}
