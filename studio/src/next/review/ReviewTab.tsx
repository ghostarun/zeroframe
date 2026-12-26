/** Tab of the match screen: all deaths with a picture. One key says why, a note says what to do next time. */
import { useEffect, useRef, useState } from 'react';
import type { MatchSummary } from '../../types';
import { mmss, plural, thumb } from '../lib';
import { Btn, Icon, IconBtn, Item, Pop, Thumb } from '../ui';
import { useColumns } from '../match/Clips';
import { useMx } from '../match/useMatchScreen';
import { endRow, goRow, isAt, reasonsOf, showPatterns, useOwnReasons, type ReviewItem } from './review';
import './review.css';

const say = (i: ReviewItem): string => i.note?.tag || i.note?.note || (i.death ? 'Death' : 'Note');

export function ReviewTab({ m }: { m: MatchSummary }) {
  const mx = useMx();
  const { s, review: r, rec } = mx;
  const [box, cols, tiny] = useColumns(r.items.length);
  useEffect(() => { box.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' }); }, [r.open?.at, r.open?.clipId, cols]);
  const first = r.nextOpen(null) ?? r.items[0];
  return (
    <div className="mx-clips">
      {r.row ? (
        <div className="row mx-head rv-row">
          <b title={r.row.title}>{r.row.title}</b>
          <span className="dim">{r.row.i + 1} of {r.row.list.length}</span>
          <span className="sp" />
          <IconBtn n="prev" label="The one before (Up arrow)" disabled={!r.row.i} onClick={() => goRow(r.row!.i - 1)} />
          <IconBtn n="next" label="The next one (Down arrow)" disabled={!r.row.list[r.row.i + 1]} onClick={() => goRow(r.row!.i + 1)} />
          <IconBtn n="x" label="Back to this match" onClick={endRow} />
        </div>
      ) : (
        <div className="row mx-head">
          {r.deaths.length > 0 && <span><b>{r.done}</b> <span className="dim">of</span> <b>{r.deaths.length}</b> <span className="dim">{r.deaths.length === 1 ? 'death' : 'deaths'} reviewed</span></span>}
          <span className="sp" />
          <button type="button" className="lk u" title="What happens again and again over your matches" onClick={() => showPatterns(true)}>Your patterns</button>
          <Pop label="Add" width="20rem" button={(o, t) => <IconBtn n="plus" label="Add a note or a death here" aria-expanded={o} disabled={!rec} onClick={t} />}>
            {(close) => (
              <>
                <Item hint="Something you want to remember, good or bad" right={<span className="dim">{mmss(s.playheadSec)}</span>} onClick={() => { close(); r.noteHere(); }}>A note at this spot</Item>
                <Item hint="ZeroFrame missed it" right={<span className="dim">{mmss(s.playheadSec)}</span>} onClick={() => { close(); void r.deathHere(); }}>A death at this spot</Item>
              </>
            )}
          </Pop>
        </div>
      )}
      <div ref={box} className="mx-grid scroll" style={{ gridTemplateColumns: `repeat(${cols},minmax(0,1fr))` }} role="listbox" aria-label="Deaths and notes of this match">
        {r.items.map((i) => {
          const on = isAt(i, r.open);
          const lost = m.clips.find((c) => c.id === i.clipId)?.media_available === false;
          return (
            <button key={`${i.clipId}${i.at}`} type="button" role="option" aria-selected={on} className={`mx-tile ${on ? 'on' : ''} ${cols > 3 ? 's' : ''} ${tiny ? 't' : ''}`} title={`${say(i)} at ${mmss(i.abs)}`} onClick={() => r.openItem(i)}>
              <Thumb src={lost ? null : thumb(i.clipId, Math.max(0, i.at - 0.8), 480)} />
              {i.note && <i title="Reviewed"><Icon n="ok" /></i>}
              <span><b className={i.note ? '' : 'rv-no'}>{say(i)}</b><em>{mmss(i.abs)}</em></span>
            </button>
          );
        })}
        {!r.items.length && <Nothing m={m} />}
      </div>
      {r.open ? <Editor key={`${r.open.clipId}${r.open.at}`} i={r.open} m={m} /> : first && (
        <div className="mx-ed rv-start">
          <p>Watch each death once and press the key for the reason. After a few matches, <button type="button" className="lk u" onClick={() => showPatterns(true)}>Your patterns</button> shows what happens again and again.</p>
          <Btn kind="primary" onClick={() => r.openItem(first)}>{r.done && r.done < r.deaths.length ? 'Go on' : r.done ? 'Watch them again' : 'Start'}</Btn>
        </div>
      )}
    </div>
  );
}

function Nothing({ m }: { m: MatchSummary }) {
  const { s, review: r, rec } = useMx();
  const busy = s.scanningKills || s.analyzingMatchId === m.id;
  return (
    <div className="mx-none">
      <p className="dim">{r.error && !r.loaded ? `The notes could not be loaded. ${r.error}` : !rec ? 'Deaths show up here when the match has a video.' : 'No deaths were found in this match. Kills and deaths can only be read when the game is in English. You can add a death or a note yourself with the plus.'}</p>
      {rec && <Btn size="sm" disabled={busy} style={{ marginTop: '.8rem' }} onClick={() => void s.handleScanKills()}>{busy ? 'Looking…' : 'Look again'}</Btn>}
    </div>
  );
}

function Editor({ i, m }: { i: ReviewItem; m: MatchSummary }) {
  const mx = useMx();
  const { review: r } = mx;
  const [note, setNote] = useState(i.note?.note ?? '');
  const [own, setOwn] = useState('');
  const tag = i.note?.tag ?? '';
  const mine = useOwnReasons(m.game);
  const fixed = reasonsOf(m.game);
  const extra = tag && ![...fixed, ...mine].some((x) => x.toLowerCase() === tag.toLowerCase()) ? [tag] : [];
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setNote(i.note?.note ?? ''); }, [i.note?.note]);
  // A new note at a spot: the player pressed the button to write.
  useEffect(() => { if (!i.death && !i.note) field.current?.focus({ preventScroll: true }); }, []);
  const save = () => { if (note.trim() !== (i.note?.note ?? '')) void r.write(i, { note }); };
  const last = useRef({ save });
  last.current = { save };
  useEffect(() => () => last.current.save(), []);
  const why = (x: string, key?: number) => (
    <button key={x} type="button" className={x.toLowerCase() === tag.toLowerCase() ? 'on' : ''} aria-pressed={x.toLowerCase() === tag.toLowerCase()} onMouseDown={(e) => e.preventDefault()} onClick={() => void r.mark(x)}>{key && <kbd>{key}</kbd>}{x}</button>
  );
  const next = r.nextOpen(i);
  return (
    <div className="mx-ed">
      <div className="row">
        <b className="rv-h">{i.death ? 'Why did you die?' : 'Your note'}</b>
        <span className="sp" />
        <span className="dim mx-l">{mmss(i.abs)}</span>
      </div>
      <div className="rv-why" role="group" aria-label="Reason">
        {fixed.map((x, n) => why(x, n + 1))}
        {[...mine, ...extra].map((x) => why(x))}
        <input type="text" value={own} placeholder="Another reason" aria-label="Another reason" maxLength={40} onChange={(e) => setOwn(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && own.trim()) { e.preventDefault(); const t = own.trim(); setOwn(''); e.currentTarget.blur(); void r.mark(t); }
            if (e.key === 'Escape') { e.stopPropagation(); setOwn(''); e.currentTarget.blur(); }
          }} />
      </div>
      <textarea ref={field} rows={2} value={note} placeholder={i.death ? 'What to do next time' : 'What happened here'} aria-label="Note" maxLength={500} onChange={(e) => setNote(e.target.value)} onBlur={save} />
      <div className="row">
        {!r.row && (next
          ? <Btn kind={i.note ? 'primary' : undefined} onClick={() => r.openItem(next)}>{i.note ? 'Next death' : 'Skip'}</Btn>
          : <Btn onClick={r.close}>Done</Btn>)}
        <Btn title="Draw on the video (D)" on={mx.s.drawMode} onClick={() => mx.s.setDrawMode((v) => !v)}><Icon n="pen" />Draw</Btn>
        <span className="sp" />
        {(i.death || i.note) && (
          <Pop label="More for this moment" width="19rem" button={(o, t) => <IconBtn n="more" size={undefined} label="More for this moment" aria-expanded={o} onClick={t} />}>
            {(close) => (
              <>
                <Item hint={plural(Math.round(mx.s.trimEnd - mx.s.trimStart), 'second')} onClick={() => { close(); void mx.keep(false, { name: tag || undefined, note }); }}>Keep it as a clip</Item>
                {i.note && <Item onClick={() => { close(); void r.clear(i); }}>Remove the reason and the note</Item>}
                {i.markerId && <Item hint="ZeroFrame was wrong here" onClick={() => { close(); void r.notMine(i); }}>This was not my death</Item>}
              </>
            )}
          </Pop>
        )}
      </div>
    </div>
  );
}
