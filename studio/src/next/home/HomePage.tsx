/** A glance at everything, and a door to each part. Nothing is edited here. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useStudio } from '../../state/studioState';
import type { MatchSummary } from '../../types';
import { clock, gameName, heroOf, lostIn, mapOf, matchThumb, mmss, nightDay, nightName, nights, num, plural, resultClass, resultOf, resultText, statsOf, thumb, wonIn } from '../lib';
import { bestFirst, picOf, useShelf } from '../shelf';
import { useWholeList } from '../matches/filters';
import { useOpenClip, useOpenMatch } from '../matches/open';
import { Btn, GameLogo, Icon, Thumb } from '../ui';
import { ClipsCell, FormCell, FpsCell, RecorderCell, SpaceCell, spaceMatters } from './cells';
import { HERO_WIDTH, HeroPicture, momentOf, useHeroPicture } from './HeroPicture';
import { useHomeReady } from './ready';
import './home.css';

function FirstRun() {
  const s = useStudio();
  const pf = s.livePreflight;
  const checks: Array<readonly [boolean, string, string]> = pf ? [
    [pf.obsWebsocket.connected, 'OBS is connected', 'OBS is not connected yet'],
    [pf.obsScenes.allInstalled, 'OBS is set up for your games', 'OBS is not set up for your games yet'],
    [pf.ffmpeg.installed, 'The video tools are ready', 'The video tools (FFmpeg) are missing'],
  ] : [];
  const ready = Boolean(pf?.overallReady);
  return (
    <div className="hm-first">
      <h1>No matches yet</h1>
      <p className="hm-lead">{s.firstRunModeText || 'Play a match, and it shows up here.'}{ready ? ' Everything is ready. Start a game.' : ''}</p>
      {checks.length > 0 && <ul>{checks.map(([ok, yes, no]) => <li key={yes} className={ok ? '' : 'ac'}><span className={ok ? 'win' : ''}><Icon n={ok ? 'ok' : 'circle'} /></span>{ok ? yes : no}</li>)}</ul>}
      <div className="row">
        <Btn size="big" kind="primary" onClick={() => s.setWayfinderOpen(true)}>{ready ? 'Setup guide' : 'Finish the setup'}</Btn>
        <Btn size="big" disabled={s.scanningFolder} onClick={() => void s.handleScanFolder()}>{s.scanningFolder ? 'Searching…' : 'Find older recordings'}</Btn>
      </div>
    </div>
  );
}

/** How many matches fit next to each other in the row. */
function useRoom(): number {
  const get = () => (window.innerWidth <= 1250 ? 6 : 7);
  const [n, setN] = useState(get);
  useEffect(() => {
    const f = () => setN(get());
    window.addEventListener('resize', f);
    return () => window.removeEventListener('resize', f);
  }, []);
  return n;
}

export default function HomePage() {
  const s = useStudio();
  const { matches, matchesLoaded, matchesError, engineLost, previewsPaused, setTab } = s;
  useWholeList();
  const shelf = useShelf();
  const openMatch = useOpenMatch();
  const openClip = useOpenClip();
  const room = useRoom();
  const byNight = useMemo(() => nights(matches), [matches]);
  const now = byNight[0] ?? null;

  /* The row: this night, and when that is only a few, what was before it. */
  const row = useMemo(() => {
    const out: Array<{ night: string; matches: MatchSummary[] }> = [];
    let left = room;
    for (const n of byNight) {
      if (left <= 0 || (out.length && room - left >= 5)) break;
      const part = n.matches.slice(0, left);
      out.push({ night: n.night, matches: part });
      left -= part.length;
    }
    return out;
  }, [byNight, room]);
  const rest = now ? now.matches.length - (row[0]?.matches.length ?? 0) : 0;

  /* The big picture: the best moments of the last matches one after the other, or of the match under the mouse.
     A match comes there by itself only when its video lies ready, so nobody ever waits in front of it. */
  const ready = useHomeReady();
  const all = useMemo(() => byNight.flatMap((n) => n.matches), [byNight]);
  const latest = all[0] ?? null;
  const show = useMemo(() => all.filter((m) => ready.items.some((i) => i.matchId === m.id)), [all, ready]);
  const [turn, setTurn] = useState<string | null>(null);
  const newest = useMemo(() => {
    const seen = all.filter((m) => m.clips.some((c) => c.media_available !== false));
    return show.find((m) => m.id === turn) ?? show[0] ?? seen.find((m) => !ready.preparing.includes(m.id)) ?? seen[0] ?? latest;
  }, [all, show, ready, turn, latest]);
  const [wish, setWish] = useState<string | null>(null);
  const hover = useRef(0);
  const look = (id: string | null) => {
    window.clearTimeout(hover.current);
    hover.current = window.setTimeout(() => setWish(id), id ? 140 : 400);
  };
  useEffect(() => () => window.clearTimeout(hover.current), []);
  const wanted = matches.find((m) => m.id === wish) ?? newest;
  const bestOf = (m: MatchSummary) => bestFirst(shelf.ofMatch(m.id).all).find((c) => c.mediaAvailable && c.kind === 'span' && c.hits.length) ?? null;
  const bigUrl = (m: MatchSummary, w: number): string | null => {
    const best = bestOf(m);
    return best ? picOf(best, w) : m.clips.length ? thumb(m.hero_clip_id ?? m.clips[0]!.id, m.hero_thumb_sec || 5, w) : null;
  };
  // Until the clips are known the best moment is not, and the picture would change right after it came.
  const pic = useHeroPicture((shelf.loaded || shelf.error) && ready.loaded ? wanted : null, bigUrl, previewsPaused);
  const m = matches.find((x) => x.id === pic.id) ?? newest;
  const best = m && !previewsPaused ? bestOf(m) : null;
  const at = show.findIndex((x) => x.id === m?.id);
  const after = wish === null && show.length > 1 ? show[(at + 1) % show.length]! : null;
  /* The next picture is fetched while this one plays, so the change has nothing to wait for. */
  const afterUrl = after && !previewsPaused ? bigUrl(after, HERO_WIDTH) : null;
  useEffect(() => { if (afterUrl) new Image().src = afterUrl; }, [afterUrl]);

  if (!matchesLoaded && !matches.length) {
    return (
      <div className="hm-first">
        <h1>{engineLost || matchesError ? 'No answer from ZeroFrame' : 'One moment'}</h1>
        <p className="hm-lead">{engineLost ? 'Nothing is recorded right now. It restarts by itself. If this stays, close ZeroFrame and open it again.' : matchesError ?? 'Loading your matches…'}</p>
        {(engineLost || matchesError) && <div className="row"><Btn size="big" onClick={() => void s.refreshMatches()}>Try again</Btn></div>}
      </div>
    );
  }
  if (!now || !m) return <FirstRun />;

  const fresh = now.matches.reduce((n, x) => n + shelf.ofMatch(x.id).fresh.length, 0);
  const old = shelf.fresh.length - fresh;
  const name = nightName(now.night);
  const live = now.matches.find((x) => x.status === 'recording');
  const todo = !shelf.loaded ? (shelf.error ? 'The clips could not be loaded.' : '')
    : fresh ? `ZeroFrame found ${plural(fresh, 'clip')} you have not decided on.`
      : old > 0 ? `Nothing new here, but ${plural(old, 'clip')} from before ${old === 1 ? 'is' : 'are'} still waiting.`
        : shelf.kept.length ? 'You have been through every clip.' : 'No clips found yet.';
  const start = () => {
    const first = byNight.flatMap((n) => n.matches).map((x) => shelf.ofMatch(x.id).fresh.find((c) => c.mediaAvailable)).find(Boolean) ?? shelf.fresh.find((c) => c.mediaAvailable);
    if (first) void openClip(first);
    else setTab('matches');
  };
  const res = resultOf(m);
  const hero = heroOf(m);
  const stats = statsOf(m).slice(0, 5);
  const st = engineLost ? null : s.status?.storage ?? null;
  const space = spaceMatters(st);
  const won = wonIn(now.matches);
  const lost = lostIn(now.matches);

  return (
    <div className="hm">
      <HeroPicture layers={pic.layers} moment={best ? momentOf(best) : null} onEnd={after ? () => setTurn(after.id) : null} />
      <section className="hm-hi">
        <h1>{name}</h1>
        <p className="hm-lead">
          <b>{plural(now.matches.length, 'match')}{won + lost > 0 && `, ${won} won, ${lost} lost`}.</b>
          {live && <> <span className="ac">Recording {live.map_name?.trim() || gameName(live.game)} now.</span></>} {todo}
        </p>
        <div className="row">
          {shelf.fresh.length > 0
            ? <Btn size="big" kind="primary" icon="play" onClick={start}>Go through them</Btn>
            : <Btn size="big" kind="primary" onClick={() => setTab('library')}>Your clips</Btn>}
          <Btn size="big" onClick={() => setTab('matches')}>All matches</Btn>
        </div>
      </section>
      <button type="button" className="hm-hero" key={m.id} aria-label={`Open ${mapOf(m)}`} onClick={() => void openMatch(m)}>
        <span className="hm-of"><GameLogo game={m.game} name={gameName(m.game)} />{gameName(m.game)}, {m.id === latest?.id ? 'latest match' : nightName(nights([m])[0]!.night).toLowerCase()}, {clock(m.started_at)}</span>
        <h2>{mapOf(m)}</h2>
        <span className="hm-res">{m.status === 'recording' ? <span className="ac">Recording now</span> : <span className={resultClass(res)}>{resultText(res)}{m.scoreSummary && ` ${m.scoreSummary}`}</span>}{hero && ` as ${hero}`}</span>
        {stats.length > 0 && <span className="nums">{stats.map((x) => <span key={x.key}><b>{num(x.value)}</b>{x.label}</span>)}</span>}
        {previewsPaused && !pic.layers.length && <span className="hm-off">No pictures while a game is open.</span>}
      </button>

      <section className="hm-row" aria-label="Your last matches" onMouseLeave={() => look(null)}>
        {row.map((g, i) => (
          <div key={g.night} className="hm-night" style={{ flexGrow: g.matches.length + (i === 0 && rest > 0 ? 0.6 : 0) }}>
            {row.length > 1 && <h3>{nightName(g.night)}{nightName(g.night) !== nightDay(g.night) && <span> {nightDay(g.night)}</span>}</h3>}
            <div>
              {g.matches.map((x) => {
                const n = shelf.ofMatch(x.id).fresh.length;
                const r = resultOf(x);
                const now1 = x.status === 'recording';
                return (
                  <button key={x.id} type="button" className={x.id === m.id ? 'on' : ''} title={`${mapOf(x)}, ${gameName(x.game)}${x.duration_sec > 0 ? `, ${mmss(x.duration_sec)} long` : ''}`}
                    onMouseEnter={() => look(x.id)} onFocus={() => look(x.id)} onBlur={() => look(null)} onClick={() => void openMatch(x)}>
                    <span className="hm-pic"><Thumb src={matchThumb(x, 480)} />{n > 0 && <em>{n} new</em>}{now1 && <em className="rec"><i className="led rec" />Recording</em>}{!now1 && ready.preparing.includes(x.id) && <em className="wait" title="ZeroFrame is still finding the clips of this match. It goes on when you are not in a match.">Preparing</em>}</span>
                    <span className="hm-cap"><b>{mapOf(x)}</b><span><span className={resultClass(r)}>{now1 ? '' : r ? resultText(r) : ''}</span> <span className="dim">{clock(x.started_at)}</span></span></span>
                  </button>
                );
              })}
              {i === 0 && rest > 0 && <button type="button" className="hm-rest" onClick={() => setTab('matches')}><span className="hm-pic"><b>{rest}</b>more</span><span className="hm-cap"><span className="dim">All matches</span></span></button>}
            </div>
          </div>
        ))}
      </section>

      <div className={`hm-dock panel ${space ? 'five' : ''}`}>
        <FpsCell />
        <ClipsCell />
        <FormCell />
        {space && st && <SpaceCell st={st} />}
        <RecorderCell />
      </div>
    </div>
  );
}
