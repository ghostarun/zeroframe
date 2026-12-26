/** One match: video on the left, its clips, numbers and sound on the right, the timeline below. */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useStudio } from '../../state/studioState';
import { postNativeMessage } from '../../state/shared';
import type { ClipRecord, MatchSummary } from '../../types';
import { recordingTitle } from '../../utils/gameNames';
import { backdropStill, backdropVideo } from '../look';
import { ReviewTab } from '../review/ReviewTab';
import { showTab, useView, type MatchTab } from '../review/review';
import { clock, gameName, heroOf, mapOf, matchThumb, mmss, modeOf, nightName, nightOf, plural, resultClass, resultOf, resultText, size } from '../lib';
import { Btn, GameLogo, Icon, IconBtn, Item, Pop, Tick } from '../ui';
import { useArchiveThem } from '../archive/archive';
import { ClipsTab } from './Clips';
import { Share } from './Share';
import { SoundTab } from './Sound';
import { StatsTab } from './Stats';
import { Timeline } from './Timeline';
import { Transport } from './Transport';
import { useKeys } from './keys';
import { MatchContext, useMatchScreen, type MatchScreen } from './useMatchScreen';
import { VideoStage } from './VideoStage';
import './match.css';

const TABS: ReadonlyArray<readonly [MatchTab, string]> = [['clips', 'Clips'], ['review', 'Review'], ['stats', 'Stats'], ['sound', 'Sound and picture']];

export default function MatchPage() {
  const mx = useMatchScreen();
  const { s, match: m, rec } = mx;
  // Stays while the app is open, so going through matches keeps the same tab.
  const { tab } = useView();
  const share = useRef<HTMLSpanElement>(null);

  // The clip that plays is the background of the app. Without a video it is the picture of the match.
  const still = m ? matchThumb(m, 640) : null;
  useEffect(() => {
    if (rec) backdropVideo(s.videoRef.current);
    backdropStill(still);
    return () => backdropVideo(null);
  }, [rec?.id, s.videoProxyClipId, still]);

  // Leaving the page stops everything that makes noise and ends what only this page shows.
  const leave = useRef(s);
  leave.current = s;
  useEffect(() => () => {
    const l = leave.current;
    l.stopStemAudition();
    l.setAuditioning(false);
    l.setIsPlaying(false);
    l.setDrawMode(false);
    l.setLoopSelection(false);
    if (l.isFullscreen) void l.exitFullscreen();
  }, []);

  useKeys(mx, share);

  return (
    <MatchContext.Provider value={mx}>
      <div className="mx">
        <Head mx={mx} share={share} />
        <div className="mx-main">
          <div className="mx-left">
            <VideoStage />
            <Transport />
          </div>
          <aside className="mx-side panel">
            <div className="mx-tabs" role="tablist" aria-label="About this match">
              {TABS.map(([id, name]) => <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => showTab(id)}>{name}</button>)}
            </div>
            <div className="mx-body" role="tabpanel">
              {!m ? <p className="dim">{s.matchesLoaded ? 'Open a match to see its clips.' : 'Loading…'}</p> : tab === 'clips' ? <ClipsTab key={m.id} /> : tab === 'review' ? <ReviewTab key={m.id} m={m} /> : tab === 'stats' ? <StatsTab key={m.id} m={m} /> : <SoundTab />}
            </div>
          </aside>
        </div>
        <Timeline />
      </div>
    </MatchContext.Provider>
  );
}

function Head({ mx, share }: { mx: MatchScreen; share: RefObject<HTMLSpanElement> }) {
  const { s, match: m, rec } = mx;
  const back = <IconBtn n="left" label={`Back to ${s.matchFrom === 'home' ? 'Home' : s.matchFrom === 'library' ? 'Clips' : 'Matches'} (Esc)`} onClick={() => s.setTab(s.matchFrom)} />;
  if (!m) return <header className="mx-top">{back}<h1>{s.matchesLoaded ? 'Match' : 'Loading…'}</h1></header>;
  const r = resultOf(m);
  const hero = heroOf(m);
  const readOnly = Boolean(s.health?.libraryReadOnly);
  const reel = (mode: 'kills' | 'deaths' | undefined) => { s.setMatchReelsInitialMode(mode); s.setDeathReelMatch(m); };
  return (
    <header className="mx-top">
      {back}
      <GameLogo game={m.game} name={gameName(m.game)} big />
      <h1 title={mapOf(m)}>{mapOf(m)}</h1>
      <p className="mx-sub">
        {m.status !== 'recording' && <b className={resultClass(r)}>{resultText(r)}{m.scoreSummary ? ` ${m.scoreSummary}` : ''}</b>}
        {hero && <span>{hero}</span>}
        <span className="dim">{[modeOf(m), `${nightName(nightOf(m.started_at))} ${clock(m.started_at)}`].filter(Boolean).join(', ')}</span>
        {m.status === 'recording' && <span className="row"><i className="led rec" />Recording now</span>}
      </p>
      <span className="sp" />
      {m.clips.length > 1 && <Recordings m={m} rec={rec} />}
      {rec && <Btn size="sm" className="wide" title="Puts the kills, laughs or loud moments of this match together" onClick={() => reel('kills')}>Quick reel</Btn>}
      {rec && <Btn size="sm" className="wide" title="Go through your deaths one by one" onClick={() => showTab('review')}>Review deaths</Btn>}
      {rec && <button type="button" className={`btn ic sm star ${rec.favorited ? 'on' : ''}`} aria-pressed={Boolean(rec.favorited)} title={rec.favorited ? 'No longer a favorite' : 'Favorite. Cleanup never deletes it.'} aria-label="Favorite" onClick={() => void s.handleToggleFavoriteClip(rec)}><Icon n="star" /></button>}
      <Menu mx={mx} m={m} rec={rec} readOnly={readOnly} reel={reel} />
      {rec && <Share anchor={share} />}
      <span className="gap" />
      <IconBtn n="left" label="Newer match (Page Up)" disabled={mx.place <= 0} onClick={() => mx.goMatch(-1)} />
      <span className="dim mx-of wide">{mx.place >= 0 ? `${mx.place + 1} of ${mx.total}` : ''}</span>
      <IconBtn n="right" label="Older match (Page Down)" disabled={mx.place < 0 || mx.place >= mx.total - 1} onClick={() => mx.goMatch(1)} />
    </header>
  );
}

function openInBrowser(rec: ClipRecord): void {
  const url = `${window.location.origin}/?clip=${encodeURIComponent(rec.id)}`;
  if (!postNativeMessage({ type: 'openExternalUrl', url })) window.open(url, '_blank', 'noopener,noreferrer');
}

function Menu({ mx, m, rec, readOnly, reel }: { mx: MatchScreen; m: MatchSummary; rec: ClipRecord | null; readOnly: boolean; reel: (mode: undefined) => void }) {
  const { s } = mx;
  const [reels, setReels] = useState(false);
  const archiveThem = useArchiveThem();
  const day = s.buildLocalDayRange(m.started_at);
  return (
    <Pop label="More" width="22rem" button={(o, t) => <IconBtn n="more" label="More" aria-expanded={o} onClick={() => { setReels(false); t(); }} />}>
      {(close) => {
        const on = (f: () => unknown) => () => { close(); void f(); };
        if (reels) {
          return (
            <>
              <Item onClick={() => setReels(false)}><span className="row"><Icon n="left" />Back</span></Item>
              <hr />
              <Item onClick={on(() => s.openScopedReel({ matchIds: [m.id], sources: ['favorites', 'suggested', 'custom'] }))}>Reel of this match</Item>
              <Item onClick={on(() => s.openScopedReel({ fromUtc: day.fromUtc, toUtc: day.toUtc, dayLabel: day.label, sources: ['favorites', 'suggested'] }))}>Reel of this day</Item>
              <Item onClick={on(() => s.openScopedReel({ game: m.game, sources: ['favorites', 'suggested'] }))}>Reel of all {gameName(m.game)} matches</Item>
              <Item onClick={on(() => s.openScopedReel({ sources: ['favorites'] }))}>Reel of everything you kept</Item>
            </>
          );
        }
        return (
          <>
            {rec && <Rename rec={rec} m={m} done={close} />}
            {rec && <Item onClick={on(() => s.handleBulkAutoRename({ clipIds: [rec.id], pattern: 'smart' }))}>Name it by map and date</Item>}
            {rec && <Item right={rec.pinned ? <Icon n="ok" /> : undefined} onClick={on(s.handleTogglePin)}>Protect it from cleanup</Item>}
            {rec && <Item onClick={on(() => s.handleRevealFile(rec.file_path))}>Show file</Item>}
            {rec && <Item onClick={on(() => openInBrowser(rec))}>Open in the browser</Item>}
            {rec && <Item onClick={on(() => s.setConvertOpen(true))}>Convert the recording</Item>}
            {rec && !readOnly && <Item hint="Less than half the size. Its clips stay visible in Archive." onClick={on(() => archiveThem([m]))}>Archive the match</Item>}
            <hr />
            {rec && <Item onClick={on(() => reel(undefined))}>Quick reels, also of your deaths</Item>}
            <Item right={<Icon n="right" />} onClick={() => setReels(true)}>Open in the reel maker</Item>
            <Item onClick={on(() => s.setTab('squad'))}>Watch it with your squad</Item>
            <Item right={<kbd>?</kbd>} onClick={on(() => s.setShortcutsOpen(true))}>Keyboard shortcuts</Item>
            <hr />
            {rec && m.clips.length > 1 && <Item danger onClick={on(() => s.handleDeleteClip(rec))}>Delete this recording</Item>}
            <Item danger hint={readOnly ? 'The video file stays on the disk' : undefined} onClick={on(async () => { if (await s.handleDeleteMatch(m)) s.setTab(s.matchFrom); })}>{readOnly ? 'Remove the match from the library' : 'Delete the match and its video'}</Item>
          </>
        );
      }}
    </Pop>
  );
}

function Rename({ rec, m, done }: { rec: ClipRecord; m: MatchSummary; done: () => void }) {
  const { handleRenameClip } = useStudio();
  const [v, setV] = useState(recordingTitle(rec, m));
  return (
    <form className="mx-ren" onSubmit={(e) => { e.preventDefault(); void handleRenameClip(rec, v); done(); }}>
      <input type="text" value={v} aria-label="Name of the recording" onChange={(e) => setV(e.target.value)} />
      <button type="submit" className="btn">Rename</button>
    </form>
  );
}

/** Matches in several parts: choose one, or name and delete several. */
function Recordings({ m, rec }: { m: MatchSummary; rec: ClipRecord | null }) {
  const s = useStudio();
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [prefix, setPrefix] = useState('');
  const parts = [...m.clips].sort((a, b) => (a.match_offset_sec ?? 0) - (b.match_offset_sec ?? 0));
  const at = parts.findIndex((c) => c.id === rec?.id);
  const ids = m.clips.filter((c) => ticked.has(c.id)).map((c) => c.id);
  const tick = (id: string, on: boolean) => setTicked((x) => {
    const n = new Set(x);
    if (on) n.add(id); else n.delete(id);
    return n;
  });
  return (
    <Pop label="Recordings of this match" width="32rem" button={(o, t) => <Btn size="sm" aria-expanded={o} onClick={t}>Recording {at + 1} of {m.clips.length}<Icon n="down" /></Btn>}>
      {(close) => (
        <>
          {parts.map((c, i) => (
            <div key={c.id} className={`mx-recl ${c.id === rec?.id ? 'on' : ''}`}>
              <Tick on={ticked.has(c.id)} label="Choose this recording" onChange={(v) => tick(c.id, v)} />
              <button type="button" onClick={() => { close(); s.setShelfId(null); s.matchListProps.onSelectClip(m, c); }}>{recordingTitle(c, m)}<small>{c.source_type === 'segment' ? 'Recording' : 'Saved clip'} {i + 1}, {mmss(c.duration_sec)}, {size(c.size_bytes)}</small></button>
              <button type="button" className={`star ${c.favorited ? 'on' : ''}`} aria-pressed={Boolean(c.favorited)} aria-label="Favorite" title="Favorite" onClick={() => void s.handleToggleFavoriteClip(c)}><Icon n="star" /></button>
            </div>
          ))}
          {ids.length > 0 && (
            <div className="row wrap mx-recf">
              <span>{plural(ids.length, 'recording')}</span>
              <input type="text" value={prefix} placeholder="Name" aria-label="Name for numbering" onChange={(e) => setPrefix(e.target.value)} />
              <Btn size="sm" disabled={!prefix.trim()} title="Gives them this name and a number" onClick={() => void s.handleBulkAutoRename({ clipIds: ids, pattern: 'numbered', prefix: prefix.trim() })}>Number them</Btn>
              <Btn size="sm" onClick={() => void s.handleBulkAutoRename({ clipIds: ids, pattern: 'smart' })}>Name by map</Btn>
              <Btn size="sm" onClick={() => { close(); setTicked(new Set()); void s.handleBulkDeleteClips(ids); }}>Delete</Btn>
            </div>
          )}
        </>
      )}
    </Pop>
  );
}
