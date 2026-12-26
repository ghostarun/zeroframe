/** Reel: one click makes a first version, everything after that is changing it while you watch. */
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { api } from '../../api';
import type { ExportRecord, MontagePlan, MontagePreset, ReelDraftRecord } from '../../types';
import { useStudio } from '../../state/studioState';
import { gameName, mmss, nightName, nightOf, plural, thumb } from '../lib';
import { bestFirst, nameOf, picOf, secondsOf, useShelf, type ShelfClip } from '../shelf';
import { Btn, Icon, IconBtn, Item, Pop, Range, Row, Seg, Select, SwitchRow, Thumb } from '../ui';
import { Player, type PlayerKeys } from './Player';
import {
  canSlow, canUndo, change, EMPTY, lenOf, MAX_PIECES, mixOf, ofScope, openDraft, ordered, pieceOf, recipes, reelNow, rememberExtra, replayHit, slowHit, start, toLength, toPace, totalOf, undo, useReel,
  type Order, type Pace, type Piece, type Sound,
} from './model';
import './reel.css';

const LENGTHS = [[30, '30 s'], [60, '1 min'], [120, '2 min'], [0, 'All']] as const;
const PACES: ReadonlyArray<readonly [Pace, string]> = [['calm', 'Whole clip'], ['normal', 'Tight'], ['fast', 'Fast']];
const FORMATS: ReadonlyArray<readonly [MontagePreset, string]> = [['discord_10mb', 'Discord, up to 10 MB'], ['discord_25mb', 'Discord, up to 25 MB'], ['youtube_1080p60', 'YouTube, 1080p at 60 FPS'], ['shorts_9x16', 'Upright, for Shorts and TikTok']];
const SOUNDS: ReadonlyArray<readonly [Sound, string]> = [['all', 'Everything'], ['mic', 'Game and my voice'], ['game', 'Only the game'], ['none', 'None, only music']];
const SPEEDS = [[0.5, '½'], [1, '1'], [1.5, '1½'], [2, '2']] as const;
const LOOKS: Record<MontagePlan['qualityRating'], string> = { ultra: 'very sharp', crisp: 'sharp', acceptable: 'a little soft', tight: 'blurry: make it shorter' };
const JOB = 'zn_reel_job';
const jobId = {
  get: (): string | null => { try { return window.localStorage.getItem(JOB); } catch { return null; } },
  set: (v: string | null) => { try { if (v) window.localStorage.setItem(JOB, v); else window.localStorage.removeItem(JOB); } catch { /* only for this visit then */ } },
};
let lastScope = 0;
const newest = (l: ShelfClip[]): ShelfClip[] => [...l].sort((a, b) => Date.parse(b.playedAt) - Date.parse(a.playedAt) || b.startSec - a.startSec);

function Start({ right }: { right: ReactNode }) {
  const shelf = useShelf();
  const reel = useReel();
  const list = useMemo(() => recipes(shelf.clips, gameName), [shelf.clips]);
  return (
    <div className="pg rl">
      <header className="top"><h1>Make a reel</h1><span className="sp" />{right}</header>
      <div className="scroll">
        <div className="row wrap rl-how">
          <p>Pick one. ZeroFrame puts the best clips together, you watch it and change what you like.</p>
          <span className="sp" /><span className="dim">Length</span>
          <Seg label="Length" value={reel.target} options={LENGTHS} onChange={(target) => change({ target }, 'target')} />
        </div>
        {!shelf.loaded ? <p className="dim">Loading your clips…</p> : !list.length ? <div className="empty"><h2>No clips yet</h2><p>Play a match with ZeroFrame open. Your kills show up here a few minutes after it.</p></div> : (
          <div className="rl-cards">
            {list.map((r) => (
              <button key={r.id} type="button" className="rl-card" onClick={() => start(r.name, r.clips, reel.target)}>
                <Thumb src={picOf(r.pic, 640)} />
                <span><b>{r.name}</b><small>{r.hint}</small><small>{plural(r.clips.length, 'clip')}, {mmss(secondsOf(r.clips))}</small></span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function AddClips() {
  const shelf = useShelf();
  const reel = useReel();
  const [from, setFrom] = useState<'best' | 'new' | 'kept' | 'deaths'>('best');
  const list = useMemo(() => {
    const can = shelf.clips.filter((c) => c.mediaAvailable);
    return (from === 'best' ? bestFirst(can) : newest(can.filter((c) => (from === 'new' ? !c.death : from === 'kept' ? c.state === 'kept' : c.death)))).slice(0, 60);
  }, [shelf.clips, from]);
  const flip = (c: ShelfClip) => change((r) => (r.pieces.some((p) => p.shelfId === c.id)
    ? { pieces: r.pieces.filter((p) => p.shelfId !== c.id) }
    : r.pieces.length < MAX_PIECES ? { pieces: [...r.pieces, pieceOf(c, r.pace)], order: 'own' } : {}));
  return (
    <Pop label="Add clips" width="34rem" button={(open, toggle) => <button type="button" className="rl-add" aria-expanded={open} onClick={toggle}><Icon n="plus" /><span>Add clips</span></button>}>
      {() => (
        <div className="rl-pick">
          <Seg label="Which clips" value={from} onChange={setFrom} options={[['best', 'Best'], ['new', 'Newest'], ['kept', 'Kept'], ['deaths', 'Deaths']]} />
          {!list.length && <p className="dim pad">Nothing here yet.</p>}
          <div>
            {list.map((c) => {
              const on = reel.pieces.some((p) => p.shelfId === c.id);
              return (
                <button key={c.id} type="button" className={on ? 'on' : ''} aria-pressed={on} onClick={() => flip(c)}>
                  <Thumb src={picOf(c)} />{on && <i><Icon n="ok" /></i>}
                  <b>{nameOf(c)}</b><small>{[c.mapName, nightName(nightOf(c.playedAt))].filter(Boolean).join(', ')}</small>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </Pop>
  );
}

function Board({ pieces, sel, onSel }: { pieces: Piece[]; sel: string | null; onSel: (key: string) => void }) {
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => { box.current?.querySelector(`[data-key="${sel}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [sel]);
  /** In front of another piece, or to the end. */
  const move = (key: string, before: string | null) => key !== before && change((r) => {
    const p = r.pieces.find((x) => x.key === key);
    const l = r.pieces.filter((x) => x.key !== key);
    if (!p) return {};
    const i = before ? l.findIndex((x) => x.key === before) : -1;
    l.splice(i < 0 ? l.length : i, 0, p);
    return { pieces: l, order: 'own' };
  });
  const place = (e: DragEvent, i: number): number => { const r = e.currentTarget.getBoundingClientRect(); return e.clientX > r.left + r.width / 2 ? i + 1 : i; };
  const keyAt = (i: number): string | null => pieces[i]?.key ?? null;
  return (
    <div className="rl-board scroll" ref={box} role="list" aria-label="Clips in the reel"
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null); }}
      onWheel={(e) => { if (!e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY; }}>
      {pieces.map((p, i) => (
        <div key={p.key} role="listitem" data-key={p.key} draggable
          className={`rl-tile ${sel === p.key ? 'on' : ''} ${drag === p.key ? 'drag' : ''} ${over === i ? 'before' : over === i + 1 && i === pieces.length - 1 ? 'after' : ''}`}
          onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', p.key); setDrag(p.key); }}
          onDragEnd={() => { setDrag(null); setOver(null); }}
          onDragOver={(e) => { if (drag) { e.preventDefault(); setOver(place(e, i)); } }}
          onDrop={(e) => { e.preventDefault(); if (drag) move(drag, keyAt(place(e, i))); setDrag(null); setOver(null); }}>
          <button type="button" className="t" aria-label={`${i + 1}, ${p.label}, ${lenOf(p).toFixed(1)} seconds. Shift and an arrow key moves it.`} onClick={() => onSel(p.key)}
            onKeyDown={(e) => {
              if (!e.shiftKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
              e.preventDefault();
              if (e.key === 'ArrowLeft' ? i > 0 : i < pieces.length - 1) move(p.key, keyAt(e.key === 'ArrowLeft' ? i - 1 : i + 2));
            }}>
            <Thumb src={thumb(p.clipId, p.picSec)} />
            <em>{lenOf(p).toFixed(1)} s</em>
            {p.speed !== 1 && <em className="sp1">{p.speed === 0.5 ? 'Slow' : `${p.speed}×`}</em>}
            <span>{p.label}</span>
          </button>
          <button type="button" className="rm" aria-label={`Take ${p.label} out`} title="Take out" onClick={() => change((r) => ({ pieces: r.pieces.filter((x) => x.key !== p.key) }))}><Icon n="x" /></button>
        </div>
      ))}
      <AddClips />
    </div>
  );
}

/** Two ends to pull. The picture above follows the end that is being pulled. */
function Trim({ p, look, done }: { p: Piece; look: (sec: number) => void; done: () => void }) {
  const box = useRef<HTMLDivElement | null>(null);
  // Fixed while the ends are pulled, so nothing moves away under the pointer.
  const [span] = useState({ from: Math.max(0, p.startSec - 6), to: p.endSec + 6 });
  const wide = span.to - span.from;
  const pct = (sec: number) => `${((sec - span.from) / wide) * 100}%`;
  const set = (edge: 'startSec' | 'endSec', sec: number) => {
    const v = Math.round((edge === 'startSec' ? Math.min(Math.max(span.from, sec), p.endSec - 0.8) : Math.max(Math.min(span.to, sec), p.startSec + 0.8)) * 10) / 10;
    look(edge === 'startSec' ? v : v - 0.05);
    change((r) => ({ pieces: r.pieces.map((x) => (x.key === p.key ? { ...x, [edge]: v, own: true } : x)) }), `trim${p.key}${edge}`);
  };
  const end = (edge: 'startSec' | 'endSec', name: string) => (
    <button type="button" className="h" role="slider" aria-label={name} aria-valuemin={span.from} aria-valuemax={span.to} aria-valuenow={p[edge]} style={{ left: pct(p[edge]) }}
      onPointerDown={(e) => { e.preventDefault(); e.currentTarget.focus(); e.currentTarget.setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => { const r = box.current?.getBoundingClientRect(); if (r && e.currentTarget.hasPointerCapture(e.pointerId)) set(edge, span.from + ((e.clientX - r.left) / r.width) * wide); }}
      onPointerUp={done}
      onKeyDown={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); set(edge, p[edge] + (e.key === 'ArrowLeft' ? -0.1 : 0.1)); } }} />
  );
  return (
    <div className="rl-trim" ref={box}>
      <i className="in" style={{ left: pct(p.startSec), width: `${((p.endSec - p.startSec) / wide) * 100}%` }} />
      {p.hits.filter((h) => h > span.from && h < span.to).map((h) => <i key={h} className="hit" title="Kill" style={{ left: pct(h) }} />)}
      {end('startSec', 'Start of the clip')}{end('endSec', 'End of the clip')}
    </div>
  );
}

interface Song { id: string; name: string }
function Music() {
  const reel = useReel();
  const { notifyError } = useStudio();
  const [songs, setSongs] = useState<Song[]>([]);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement | null>(null);
  useEffect(() => { void fetch('/api/reel-music').then((r) => r.json()).then((r: { items: Song[] }) => setSongs(r.items)).catch(() => {}); }, []);
  const use = (m: Song) => change((r) => ({ music: { volume: r.music?.volume ?? 0.4, game: r.music?.game ?? 0.7, id: m.id, name: m.name } }));
  const add = async (f: File) => {
    setBusy(true);
    try {
      const res = await fetch(`/api/reel-music?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'Content-Type': f.type.startsWith('audio/') ? f.type : 'audio/mpeg' }, body: f });
      const r = (await res.json().catch(() => ({}))) as { item?: Song; error?: string };
      if (!r.item) throw new Error(r.error ?? 'The song could not be added. 60 MB is the most.');
      setSongs((l) => [r.item!, ...l]);
      use(r.item);
    } catch (err) { notifyError(err, 'The song could not be added.'); } finally { setBusy(false); }
  };
  const forget = async (id: string) => {
    await fetch(`/api/reel-music/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null);
    setSongs((l) => l.filter((x) => x.id !== id));
    if (reelNow().music?.id === id) change({ music: null });
  };
  const m = reel.music;
  return (
    <>
      <Row label="Music">
        <input ref={file} type="file" aria-label="Song" accept=".mp3,.m4a,.aac,.wav,.ogg,.opus,.flac,audio/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void add(f); e.target.value = ''; }} />
        <Pop label="Music" width="20rem" button={(open, toggle) => <Btn size="sm" className="rl-song" onClick={toggle} aria-expanded={open} disabled={busy}><span>{busy ? 'Adding…' : m ? m.name : 'Add a song'}</span></Btn>}>
          {(close) => (
            <>
              {songs.map((x) => (
                <div key={x.id} className="row rl-line">
                  <Item right={m?.id === x.id ? <Icon n="ok" /> : undefined} onClick={() => { close(); use(x); }}>{x.name}</Item>
                  <IconBtn n="bin" label={`Remove ${x.name} from ZeroFrame`} onClick={() => void forget(x.id)} />
                </div>
              ))}
              {m && <Item onClick={() => { close(); change({ music: null }); }}>No music</Item>}
              <Item hint="MP3, M4A, WAV, OGG or FLAC" onClick={() => { close(); file.current?.click(); }}>Choose a song from this PC…</Item>
            </>
          )}
        </Pop>
      </Row>
      {m && <Row label="Song volume"><Range label="Song volume" min={0} max={100} step={5} unit="%" value={Math.round(m.volume * 100)} onChange={(v) => change((r) => ({ music: r.music && { ...r.music, volume: v / 100 } }), 'mv')} /></Row>}
      {m && reel.sound !== 'none' && <Row label="Clip volume"><Range label="Clip volume" min={0} max={100} step={5} unit="%" value={Math.round(m.game * 100)} onChange={(v) => change((r) => ({ music: r.music && { ...r.music, game: v / 100 } }), 'gv')} /></Row>}
    </>
  );
}

/** Follows the file that is being made, also after another page was open. */
function useJob() {
  const { notify, notifyError } = useStudio();
  const [job, setJob] = useState<ExportRecord | null>(null);
  const [id, setIdRaw] = useState<string | null>(jobId.get);
  const [starting, setStarting] = useState(false);
  const setId = useCallback((v: string | null) => { jobId.set(v); setIdRaw(v); if (!v) setJob(null); }, []);
  useEffect(() => {
    if (!id) return;
    let t = 0;
    let gone = false;
    const ask = async () => {
      const r = await api.getExport(id).catch((e: unknown) => (/not found|404/i.test(String(e)) ? ('none' as const) : null));
      if (gone) return;
      if (r === 'none') return setId(null);
      if (r) setJob(r.export);
      if (!r || r.export.status === 'running' || (r.export.status === 'queued' && !r.export.error)) t = window.setTimeout(() => void ask(), 1000);
    };
    void ask();
    return () => { gone = true; window.clearTimeout(t); };
  }, [id, setId]);
  const make = async (pieces: Piece[]) => {
    const r = reelNow();
    setStarting(true);
    try {
      const res = await api.createMontage({
        title: r.title.trim() || r.name || 'Reel', titleText: r.title.trim() || undefined, preset: r.preset, crossfade: r.cross && pieces.length > 1, audioMix: mixOf(r.sound),
        music: r.music ? { id: r.music.id, volume: r.music.volume, game: r.music.game } : undefined,
        segments: pieces.map((p) => ({ clipId: p.clipId, startSec: p.startSec, endSec: p.endSec, label: p.label, speed: p.speed })),
      });
      setJob(res.export);
      setId(res.export.id);
    } catch (err) { notifyError(err, 'The reel could not be started.'); } finally { setStarting(false); }
  };
  const copy = async () => {
    if (!id) return;
    try {
      const r = await api.copyExportToClipboard(id);
      notify(r.copied ? 'Copied. Press Ctrl+V in Discord.' : r.error || 'The reel could not be copied.', r.copied ? 'mint' : 'accent');
    } catch (err) { notifyError(err, 'The reel could not be copied.'); }
  };
  const cancel = async () => { if (id) { await api.cancelExport(id).catch(() => null); setId(null); } };
  return { job, starting, make, copy, cancel, close: () => setId(null) };
}

function Saved() {
  const shelf = useShelf();
  const reel = useReel();
  const { notify, notifyError } = useStudio();
  const [list, setList] = useState<ReelDraftRecord[] | null>(null);
  const load = () => void api.listReelDrafts().then((r) => setList(r.drafts)).catch(() => setList([]));
  const save = async () => {
    const r = reelNow();
    try {
      const res = await api.saveReelDraft({
        id: r.draftId ?? undefined, title: r.title.trim() || r.name || 'My reel', scope: { sources: ['favorites', 'suggested', 'custom'] }, mix: mixOf(r.sound),
        items: r.pieces.map((p) => ({ clipId: p.clipId, startSec: p.startSec, endSec: p.endSec, favorite_id: null, event_id: p.markerId, label: p.label, source_kind: 'custom' as const })),
      });
      change({ draftId: res.draft.id });
      rememberExtra(res.draft.id, r);
      notify('Reel saved. Its recordings are not deleted automatically while it is saved.', 'mint');
    } catch (err) { notifyError(err, 'The reel could not be saved.'); }
  };
  const remove = async (d: ReelDraftRecord) => {
    try {
      await api.deleteReelDraft(d.id);
      rememberExtra(d.id, null);
      if (reelNow().draftId === d.id) change({ draftId: null });
      load();
    } catch (err) { notifyError(err, 'The reel could not be deleted.'); }
  };
  return (
    <Pop label="Saved reels" width="24rem" button={(open, toggle) => <Btn size="sm" aria-expanded={open} onClick={() => { if (!open) load(); toggle(); }}>Saved reels</Btn>}>
      {(close) => (
        <>
          {reel.pieces.length > 0 && <Item hint="To go on with it another day" onClick={() => { close(); void save(); }}>{reel.draftId ? 'Save the changes' : 'Save this reel'}</Item>}
          {list === null ? <p className="ph1 dim">Loading…</p> : !list.length ? <p className="ph1 dim">No saved reels yet.</p> : list.map((d) => (
            <div key={d.id} className="row rl-line">
              <Item right={<span className="dim">{plural(d.items.length, 'clip')}</span>} onClick={() => { close(); openDraft(d, shelf.clips); }}>{d.title}</Item>
              <IconBtn n="bin" label={`Delete the saved reel ${d.title}. Clips and recordings stay.`} onClick={() => void remove(d)} />
            </div>
          ))}
        </>
      )}
    </Pop>
  );
}

function Make({ pieces }: { pieces: Piece[] }) {
  const s = useStudio();
  const reel = useReel();
  const { job, starting, make, copy, cancel, close } = useJob();
  const [plan, setPlan] = useState<MontagePlan | null>(null);
  const shape = JSON.stringify([reel.preset, reel.cross, pieces.map((x) => [x.clipId, x.startSec, x.endSec, x.speed])]);
  useEffect(() => {
    let gone = false;
    const segments = pieces.map(({ clipId, startSec, endSec, speed }) => ({ clipId, startSec, endSec, speed }));
    const t = window.setTimeout(() => void api.planMontage({ preset: reel.preset, crossfade: reel.cross, segments }).then((r) => { if (!gone) setPlan(r.plan); }).catch(() => { if (!gone) setPlan(null); }), 400);
    return () => { gone = true; window.clearTimeout(t); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape]);
  if (job && (job.status === 'running' || (job.status === 'queued' && !job.error))) return (
    <div className="panel sec rl-make">
      <p role="status">{job.waiting ?? `Making your reel${job.progress_pct != null ? `, ${job.progress_pct}%` : '…'}`}</p>
      <div className="lv"><i style={{ width: `${job.progress_pct ?? 2}%` }} /></div>
      <Btn onClick={() => void cancel()}>Stop</Btn>
    </div>
  );
  if (job?.status === 'completed') return (
    <div className="panel sec rl-make">
      <p role="status"><b>Your reel is ready.</b> {job.actual_mb != null && <span className="dim">{job.actual_mb.toFixed(1)} MB</span>}</p>
      <div className="row"><Btn kind="primary" onClick={() => void copy()}>Copy for Discord</Btn><Btn onClick={() => s.handleRevealFile(job.output_path)}>Show the file</Btn><IconBtn n="x" label="Close, to make another one" onClick={close} /></div>
    </div>
  );
  return (
    <div className="panel sec rl-make">
      {job && <p className="loss" role="alert">{job.error ?? 'The reel could not be made.'}</p>}
      <Select className="wide1" label="Made for" value={reel.preset} options={FORMATS} onChange={(preset) => change({ preset })} />
      <p className="dim">{plan ? `About ${plan.estimatedFinalMb.toFixed(plan.estimatedFinalMb < 10 ? 1 : 0)} MB, ${Math.min(plan.width, plan.height)}p, ${LOOKS[plan.qualityRating]}` : ' '}</p>
      <Btn kind="primary" size="big" disabled={starting} onClick={() => void make(pieces)}>Make the video</Btn>
    </div>
  );
}

export default function ReelPage() {
  const s = useStudio();
  const shelf = useShelf();
  const all = useReel();
  const keys = useRef<PlayerKeys | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  // Clips of a deleted match go at once.
  const reel = useMemo(() => ({ ...all, pieces: all.pieces.filter((p) => !s.hiddenIds.has(p.clipId) && !(p.matchId && s.hiddenIds.has(p.matchId))) }), [all, s.hiddenIds]);
  const p = reel.pieces.find((x) => x.key === sel) ?? reel.pieces[0];
  const pool = useMemo(() => { const ids = new Set(reel.pool); return shelf.clips.filter((c) => ids.has(c.id)); }, [reel.pool, shelf.clips]);

  // Another page asked for a reel of a match, a night or the kept clips.
  const { reelScope: scope, reelScopeNonce: nonce, matches, notify } = s;
  useEffect(() => {
    if (!shelf.loaded || !scope || nonce === lastScope) return;
    lastScope = nonce;
    const c = ofScope(shelf.clips, scope);
    if (!c.length) return notify('There are no clips for this reel yet.');
    const m = scope.matchIds?.length === 1 ? matches.find((x) => x.id === scope.matchIds![0]) : null;
    const chosen = scope.sources.every((x) => x === 'favorites');
    const had = reelNow().pieces.length > 0;
    start(m?.map_name ?? scope.dayLabel ?? (chosen ? 'Clips you kept' : scope.game ? gameName(scope.game) : 'Your reel'), c, chosen ? 0 : reelNow().target);
    if (had) notify('A new reel was started.', 'mint', { ttlMs: 8000, action: { label: 'Back to the old one', run: undo } });
  }, [shelf.loaded, shelf.clips, scope, nonce, matches, notify]);

  const key = p?.key;
  useEffect(() => {
    const press = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.defaultPrevented || el.closest('input:not([type=range]),textarea,select,[role=dialog]')) return;
      if (e.ctrlKey && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
      else if (e.key === ' ' && !el.closest('button:not(.t)')) { e.preventDefault(); keys.current?.toggle(); }
      else if (e.key === 'Delete' && key) { e.preventDefault(); change((r) => ({ pieces: r.pieces.filter((x) => x.key !== key) })); }
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, [key]);

  if (!reel.pieces.length || !p) return <Start right={<>{canUndo() && <Btn size="sm" icon="undo" onClick={undo}>Undo</Btn>}<Saved /></>} />;
  const swap = (l: Piece[]) => { change((r) => ({ pieces: r.pieces.flatMap((x) => (x.key === p.key ? l : [x])), order: 'own' })); setSel(l[0]!.key); };
  const why = canSlow(p) ? undefined : 'Only for a clip with a kill, at normal speed';
  const longer = pool.some((c) => !reel.pieces.some((x) => x.shelfId === c.id));
  const orders: Array<readonly [Order, string]> = [['time', 'As you played'], ['best', 'Best one last'], ['mix', 'Shuffled'], ...(reel.order === 'own' ? [['own', 'Your own'] as const] : [])];
  return (
    <div className="pg rl">
      <header className="top">
        <h1>{reel.name || 'Your reel'}</h1>
        <span className="dim">{plural(reel.pieces.length, 'clip')}, {mmss(totalOf(reel))}</span>
        <span className="sp" />
        <Btn size="sm" icon="undo" disabled={!canUndo()} title="Ctrl+Z" onClick={undo}>Undo</Btn>
        <Saved />
        <Btn size="sm" onClick={() => change((r) => ({ ...EMPTY, target: r.target, preset: r.preset, pace: r.pace }))}>New reel</Btn>
      </header>
      <div className="rl-main">
        <section className="rl-left">
          <Player reel={reel} keys={keys} onPiece={setSel} />
          <Board pieces={reel.pieces} sel={p.key} onSel={(k) => { setSel(k); keys.current?.play(k); }} />
        </section>
        <aside className="rl-side">
          <div className="scroll">
            <div className="panel sec">
              <h2>The whole reel</h2>
              <Row label="Length" hint={!longer && reel.target !== 0 && totalOf(reel) < reel.target - 5 ? 'No more clips of this kind' : undefined}><Seg label="Length" value={reel.target} options={LENGTHS} onChange={(t) => change((r) => toLength(r, t, pool))} /></Row>
              <Row label="Cut"><Seg label="Cut" value={reel.pace} options={PACES} onChange={(x) => change((r) => toPace(r, x, shelf.byId))} /></Row>
              <Row label="Order">
                {reel.order === 'mix' && <IconBtn n="loop" label="Shuffle again" onClick={() => change((r) => ({ pieces: ordered(r.pieces, 'mix') }))} />}
                <Select label="Order" value={reel.order} options={orders} onChange={(o) => change((r) => ({ order: o, pieces: ordered(r.pieces, o) }))} />
              </Row>
              <Row label="Title"><input type="text" value={reel.title} maxLength={40} placeholder="None" aria-label="Title at the start" onChange={(e) => change({ title: e.target.value }, 'title')} /></Row>
              <Music />
              <Row label="Clip sound" hint={reel.sound === 'mic' || reel.sound === 'game' ? 'Only in the finished video' : undefined}><Select label="Clip sound" value={reel.sound} options={SOUNDS} onChange={(sound) => change({ sound })} /></Row>
              <SwitchRow label="Soft fades between clips" on={reel.cross} onChange={(cross) => change({ cross })} />
            </div>
            <div className="panel sec">
              <h2>This clip: {p.label}</h2>
              <Trim key={p.key} p={p} look={(t) => keys.current?.look(p.key, t)} done={() => keys.current?.play(p.key)} />
              <Row label="Speed"><Seg label="Speed" value={p.speed} options={SPEEDS} onChange={(speed) => change((r) => ({ pieces: r.pieces.map((x) => (x.key === p.key ? { ...x, speed } : x)) }))} /></Row>
              <div className="row wrap rl-tools">
                <Btn size="sm" disabled={!canSlow(p) || reel.cross} title={why ?? (reel.cross ? 'Turn the soft fades off first' : undefined)} onClick={() => swap(slowHit(p))}>Slow down the kill</Btn>
                <Btn size="sm" disabled={!canSlow(p)} title={why} onClick={() => swap(replayHit(p))}>Add a slow replay</Btn>
              </div>
            </div>
          </div>
          <Make pieces={reel.pieces} />
        </aside>
      </div>
    </div>
  );
}
