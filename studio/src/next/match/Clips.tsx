/** The clips of this match: pictures to choose from, and the open one with keep, drop, name, note and tags. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { mmss, plural } from '../lib';
import { bestFirst, nameOf, picOf, type ShelfClip } from '../shelf';
import { Btn, Icon, IconBtn, Item, Pop, Seg, Thumb } from '../ui';
import { TagField } from './TagField';
import { useMx, type ListFilter } from './useMatchScreen';

const PRESET: Record<string, string> = { discord_10mb: 'Discord, 10 MB', discord_25mb: 'Discord, 25 MB', discord_50mb: 'Discord, 50 MB', exact_trim: 'Full quality', fast_trim: 'Exact copy', shorts_9x16: 'Upright video', youtube_1080p60: 'YouTube' };

/** Few clips get large pictures, many get small ones. Only when even the small ones do not fit, the list scrolls. */
export function useColumns(count: number) {
  const box = useRef<HTMLDivElement | null>(null);
  const [[cols, tiny], setCols] = useState<[number, boolean]>([3, false]);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const fit = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const w = el.clientWidth;
      const h = el.clientHeight;
      const gap = 0.5 * rem;
      const room = (min: number) => Math.max(2, Math.floor((w + gap) / (min * rem + gap)));
      const most = room(5.7);
      let use = 0;
      for (let c = 2; c <= most && !use; c++) {
        const tile = ((w - gap * (c - 1)) / c) * (9 / 16);
        if (Math.ceil(count / c) * (tile + gap) - gap <= h - 0.4 * rem) use = c;
      }
      const n = use || room(7.6);
      setCols((was) => (was[0] === n && was[1] === n > room(7.6) ? was : [n, n > room(7.6)]));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [count]);
  return [box, cols, tiny] as const;
}

export function ClipsTab() {
  const mx = useMx();
  const { own, list, filter, setFilter, open, shelf, act, s, match } = mx;
  const [box, cols, tiny] = useColumns(list.length);
  const hiddenDeaths = own.deaths.filter((d) => d.state !== 'kept').length;
  useEffect(() => {
    if (open) box.current?.querySelector(`[data-id="${CSS.escape(open.id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [open?.id, cols]);
  const best = bestFirst(own.fresh).slice(0, 5);
  const empty = !shelf.loaded
    ? shelf.error ? `The clips could not be loaded. ${shelf.error}` : 'Loading the clips…'
    : filter === 'new' && own.kept.length ? 'You went through all new clips.'
    : filter === 'kept' ? 'Nothing kept yet. Press K on a clip you like.'
    : s.selectedClip ? 'No clips were found in this match. Mark a part on the timeline and keep it, or look again with "Find more".' : 'Clips show up here when the match has a video.';
  return (
    <div className="mx-clips">
      <div className="row mx-head">
        <Seg<ListFilter> label="Which clips" value={filter} onChange={setFilter} options={[['new', `New ${own.fresh.length}`], ['kept', `Kept ${own.kept.length}`], ['all', `All ${own.all.length}`]]} />
        {hiddenDeaths > 0 && <Btn size="sm" on={mx.deaths} aria-pressed={mx.deaths} title="Shows your deaths between the clips" onClick={() => mx.setDeaths((v) => !v)}><Icon n={mx.deaths ? 'ok' : 'plus'} />{plural(hiddenDeaths, 'death')}</Btn>}
        <span className="sp" />
        <Pop label="All clips of this match" width="20rem" button={(o, t) => <IconBtn n="more" label="For all clips of this match" aria-expanded={o} disabled={!own.all.length} onClick={t} />}>
          {(close) => {
            const on = (f: () => unknown) => () => { close(); void f(); };
            return (
              <>
                {own.fresh.length > 5 && <Item onClick={on(() => act.keep(best.map((c) => c.id)))}>Keep the best {best.length}</Item>}
                <Item disabled={!own.fresh.length} onClick={on(() => act.keep(own.fresh.map((c) => c.id)))}>Keep all new clips</Item>
                <Item disabled={!own.fresh.length} onClick={on(() => act.drop(own.fresh.map((c) => c.id)))}>Drop all new clips</Item>
                <Item disabled={!own.kept.length} hint="From the moment, map and hero" onClick={on(() => act.autoname(own.kept.map((c) => c.id)))}>Name the kept clips</Item>
                <Item disabled={!own.kept.length} onClick={on(() => s.openScopedReel({ matchIds: [match!.id], sources: ['favorites'] }))}>Make a reel of the kept clips</Item>
              </>
            );
          }}
        </Pop>
      </div>
      <div ref={box} className="mx-grid scroll" style={{ gridTemplateColumns: `repeat(${cols},minmax(0,1fr))` }} role="listbox" aria-label="Clips of this match">
        {list.map((c) => <Tile key={c.id} c={c} on={open?.id === c.id} small={cols > 3} tiny={tiny} onOpen={() => void mx.openClip(c)} />)}
        {!list.length && <p className="dim mx-none">{empty}</p>}
      </div>
      {s.selectedClip && <Editor key={open?.id ?? 'cut'} slim={list.length > 6} />}
    </div>
  );
}

function Tile({ c, on, small, tiny, onOpen }: { c: ShelfClip; on: boolean; small: boolean; tiny: boolean; onOpen: () => void }) {
  return (
    <button type="button" role="option" aria-selected={on} data-id={c.id} className={`mx-tile ${on ? 'on' : ''} ${small ? 's' : ''} ${tiny ? 't' : ''}`} title={`${nameOf(c)} at ${mmss(c.matchOffsetSec + c.startSec)}, ${(c.endSec - c.startSec).toFixed(0)} s`} onClick={onOpen}>
      <Thumb src={c.mediaAvailable ? picOf(c, 480) : null} />
      {c.state === 'kept' && <i title="Kept"><Icon n="ok" /></i>}
      <span><b>{nameOf(c)}</b><em>{mmss(c.matchOffsetSec + c.startSec)}</em></span>
    </button>
  );
}

/** With many clips an empty note takes one line, so the list gets the space. */
function Editor({ slim }: { slim: boolean }) {
  const mx = useMx();
  const { s, open, moved, draft, setDraft, act } = mx;
  const kept = open?.state === 'kept' ? open : null;
  const len = Math.max(0, s.trimEnd - s.trimStart);
  const [name, setName] = useState(kept ? nameOf(kept) : (draft.name ?? ''));
  const [note, setNote] = useState(kept ? kept.note : (draft.note ?? ''));
  const auto = open?.autoLabel ?? 'Your own cut';
  const tags = kept ? kept.tags : (draft.tags ?? []);
  const now = useRef({ kept, name, note });
  now.current = { kept, name, note };
  // Undo and other windows change them too.
  useEffect(() => { if (kept) setName(nameOf(kept)); }, [kept?.name, kept?.autoLabel]);
  useEffect(() => { if (kept) setNote(kept.note); }, [kept?.note]);
  const saveName = () => {
    const v = name.trim();
    if (!kept) return setDraft({ name: v });
    if (v === nameOf(kept)) return;
    void mx.edit(kept, { name: v && v !== kept.autoLabel ? v : null }, 'Name');
    if (!v) setName(kept.autoLabel);
  };
  const saveNote = () => {
    if (!kept) return setDraft({ note });
    if (note !== kept.note) void mx.edit(kept, { note }, 'Note');
  };
  // Another clip was opened while the note still had the cursor.
  useEffect(() => () => {
    const n = now.current;
    if (n.kept && n.note !== n.kept.note) void mx.edit(n.kept, { note: n.note }, 'Note');
  }, []);
  const out = kept?.exports ?? [];
  return (
    <div className="mx-ed">
      <div className="row">
        <input type="text" className="mx-name" value={name} placeholder={auto} aria-label="Name of the clip" maxLength={120} onChange={(e) => setName(e.target.value)} onBlur={saveName}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { setName(kept ? nameOf(kept) : ''); e.stopPropagation(); e.currentTarget.blur(); } }} />
        <span className="dim mx-l">{moved && !kept ? 'Changed, ' : ''}{len.toFixed(1)} s</span>
      </div>
      <textarea rows={2} className={slim && !note ? 'one' : ''} value={note} placeholder="A note, so you find it again" aria-label="Note" maxLength={4000} onChange={(e) => setNote(e.target.value)} onBlur={saveNote} />
      <div className="row mx-tagrow">
        <TagField tags={tags} onChange={(t) => (kept ? void mx.edit(kept, { tags: t }, 'Tags') : setDraft({ tags: t }))} />
        {out.length > 0 && (
          <Pop label="Exports of this clip" width="25rem" button={(o, t) => <button type="button" className="lk u" aria-expanded={o} onClick={t}>{plural(out.length, 'export')}</button>}>
            {(close) => out.slice(0, 8).map((x) => (
              <div key={x.id} className="mx-out">
                <span>{PRESET[x.preset] ?? x.preset}<small>{x.actualMb != null ? `${x.actualMb.toFixed(1)} MB` : 'Size not measured'}</small></span>
                <Btn size="sm" onClick={() => void api.copyExportToClipboard(x.id).then((r) => (r.copied ? s.notify('Copied. Paste it with Ctrl+V.', 'mint') : s.notify('It could not be copied. Show the file instead.')), (e) => s.notifyError(e, 'It could not be copied.'))}>Copy</Btn>
                <Btn size="sm" onClick={() => { close(); s.handleRevealFile(x.outputPath); }}>Show file</Btn>
              </div>
            ))}
          </Pop>
        )}
      </div>
      <div className="row">
        {kept ? (
          <Btn on title="Takes it out of your clips. It stays in this match." onClick={() => void act.unkeep([kept.id])}><Icon n="ok" />Kept</Btn>
        ) : (
          <Btn kind="primary" title="Keep it in Clips and go on to the next one (K)" onMouseDown={(e) => e.preventDefault()} onClick={() => void mx.keep(true, { name: name.trim(), note })}>Keep</Btn>
        )}
        {open && <Btn title="Take it away and go on to the next one (X). The recording stays." onClick={() => void mx.drop()}>Drop</Btn>}
        <Btn disabled={!mx.neighbour(1)} title="Next clip (Down arrow)" onClick={() => mx.go(1)}>Next clip</Btn>
        <span className="sp" />
        {open && (
          <Pop label="More for this clip" width="19rem" button={(o, t) => <IconBtn n="more" size={undefined} label="More for this clip" aria-expanded={o} onClick={t} />}>
            {(close) => (
              <>
                {moved && !kept && <Item onClick={() => { close(); s.setTrimStart(open.startSec); s.setTrimEnd(open.endSec); }}>Back to the first start and end</Item>}
                <Item hint="Leaves this one as it is" onClick={() => { close(); mx.free(s.trimStart, s.trimEnd); }}>Start a new cut from this part</Item>
                {kept && <Item onClick={() => { close(); void act.autoname([kept.id]); }}>Name it by moment, map and hero</Item>}
                {kept && <Item right={kept.pinned ? <Icon n="ok" /> : undefined} hint="Stays at the top of Clips" onClick={() => { close(); void act.change(kept.id, { pinned: !kept.pinned }); }}>Pin this clip</Item>}
              </>
            )}
          </Pop>
        )}
      </div>
    </div>
  );
}
