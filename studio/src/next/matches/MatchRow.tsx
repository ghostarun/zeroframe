import { memo, useMemo, useRef, type CSSProperties, type MouseEvent } from 'react';
import type { ClipRecord, MatchSummary } from '../../types';
import { clock, gameName, heroOf, mapOf, mmss, modeOf, plural, resultClass, resultOf, resultText, statsOf } from '../lib';
import type { ShelfClip } from '../shelf';
import { GameLogo, Icon, Tick } from '../ui';
import { noVideo, starred } from './filters';
import { useNear, useStrip } from './strips';

export interface RowActions {
  open: (m: MatchSummary) => void;
  seek: (m: MatchSummary, clip: ClipRecord, sec: number) => void;
  pick: (m: MatchSummary, on: boolean) => void;
  star: (l: MatchSummary[]) => void;
  pin: (l: MatchSummary[]) => void;
  remove: (m: MatchSummary) => void;
}

/** The recording the strip shows: the longest one of the match. */
const mainClip = (m: MatchSummary): ClipRecord | null => m.clips.reduce<ClipRecord | null>((a, c) => (!a || c.duration_sec > a.duration_sec ? c : a), null);

/** The match in small pictures. In colour where a clip is, with a mark under it: accent for new, white for kept. */
function Strip({ m, clip, clips, near, paused, onSeek }: { m: MatchSummary; clip: ClipRecord; clips: ShelfClip[]; near: boolean; paused: boolean; onSeek: RowActions['seek'] }) {
  const dur = Math.max(1, clip.duration_sec);
  const pic = useStrip(clip.media_available === false ? null : `/api/clips/${encodeURIComponent(clip.id)}/filmstrip?tiles=16&v=${clip.media_revision ?? 0}`, near, paused);
  const here = clips.filter((c) => c.clipId === clip.id && c.endSec - c.startSec < dur * 0.9);
  const n = pic?.tiles ?? 1;
  const lit = new Set(here.map((c) => Math.min(n - 1, Math.floor(((c.hits[0] ?? (c.startSec + c.endSec) / 2) / dur) * n))));
  const click = (e: MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    onSeek(m, clip, ((e.clientX - r.left) / r.width) * dur);
  };
  return (
    <div className={`mt-strip ${pic ? '' : near ? 'pic-wait' : 'pic-none'}`} onClick={click} title="Click to watch from there" aria-hidden="true" style={{ '--n': n } as CSSProperties}>
      {pic && Array.from({ length: n }, (_, i) => <i key={i} className={lit.has(i) ? 'c' : ''} style={{ backgroundImage: `url("${pic.url}")`, '--i': i } as CSSProperties} />)}
      {here.map((c) => <u key={c.id} className={c.state} style={{ left: `${(c.startSec / dur) * 100}%`, width: `${((c.endSec - c.startSec) / dur) * 100}%` }} />)}
    </div>
  );
}

const some = (n: number, w: string): string => `${Math.round(n)} ${w}${Math.round(n) === 1 ? '' : 's'}`;

export const MatchRow = memo(function MatchRow({ m, clips, shelfReady, selected, paused, reading, on }: {
  m: MatchSummary; clips: ShelfClip[]; shelfReady: boolean; selected: boolean; paused: boolean; reading: string | null; on: RowActions;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const near = useNear(ref);
  const live = m.status === 'recording';
  const finishing = m.status === 'finalizing';
  const clip = useMemo(() => mainClip(m), [m]);
  const res = resultOf(m);
  const hero = heroOf(m);
  const others = (m.matchStats?.heroesPlayed ?? []).filter((h) => h.hero !== hero);
  const name = mapOf(m);
  const st = statsOf(m);
  const kills = st.find((s) => s.key === 'kills');
  const deaths = st.find((s) => s.key === 'deaths');
  const fresh = clips.filter((c) => c.state === 'new').length;
  const kept = clips.length - fresh;
  const star = starred(m);
  const long = m.gameplayDurationSec && m.gameplayDurationSec > 0 ? m.gameplayDurationSec : m.duration_sec;
  const game = gameName(m.game);
  const under = [name === game ? null : game, hero && `${hero}${others.length ? ` +${others.length}` : ''}`].filter(Boolean).join(', ');
  const numbers = [kills && some(kills.value, m.game === 'valorant' ? 'kill' : 'elim'), deaths && some(deaths.value, 'death')].filter(Boolean).join(', ');
  return (
    <div ref={ref} className={`mt-row ${selected ? 'sel' : ''}`} role="listitem" data-id={m.id}
      onClick={(e) => { if (!(e.target as HTMLElement).closest('button,.mt-strip:not(.mt-none)')) on.open(m); }}>
      {live ? <span className="mt-live"><i className="led rec" /></span> : <Tick on={selected} onChange={(v) => on.pick(m, v)} label={`Select ${name}`} />}
      <GameLogo game={m.game} name={game} big />
      <div className="mt-name">
        <button type="button" className="mt-open" onClick={() => on.open(m)}><h2>{name}</h2></button>
        <span className="dim" title={[name === game ? null : game, hero, ...others.map((h) => h.hero), modeOf(m)].filter(Boolean).join(', ')}>{under || (live || finishing ? '' : 'Map and hero not read')}</span>
      </div>
      {clip && !noVideo(m) ? <Strip m={m} clip={clip} clips={clips} near={near} paused={paused} onSeek={on.seek} />
        : <div className="mt-strip mt-none dim">{live ? 'The video is here shortly after the match.' : finishing ? 'Finishing the recording. It is here in a moment.' : 'No video. It was deleted, moved, or never reached the disk.'}</div>}
      <div className="mt-info">
        <span title={m.matchStats?.playerStatsAtSec != null ? `From the scoreboard at ${mmss(m.matchStats.playerStatsAtSec)}` : undefined}>{numbers || (live || finishing ? '' : <span className="dim">No scoreboard</span>)}</span>
        {reading ? <span className="ac">{reading}</span>
          : live || finishing || !shelfReady ? null
            : fresh ? <span><span className="ac">{plural(fresh, 'new clip')}</span>{kept > 0 && <span className="dim">, {kept} kept</span>}</span>
              : <span className="dim">{kept ? `${plural(kept, 'clip')} kept` : 'No new clips'}</span>}
      </div>
      <div className="mt-res">
        <b className={live ? 'ac' : finishing ? 'dim' : resultClass(res)}>{live ? 'Recording now' : finishing ? 'Finishing' : <>{resultText(res)}{m.scoreSummary && <span className="mt-score"> {m.scoreSummary}</span>}</>}</b>
        <span className="dim" title={m.gameplayDurationSec ? `Whole recording ${mmss(m.duration_sec)}` : undefined}>{clock(m.started_at)}{!live && long > 0 && `, ${mmss(long)}`}</span>
      </div>
      <div className="mt-acts">
        {!live && <button type="button" className="star mt-bin" aria-label={`Delete ${name}`} title="Delete" onClick={() => on.remove(m)}><Icon n="bin" /></button>}
        {!live && m.clips.length > 0 && (
          <>
            <button type="button" className={`star ${m.has_pinned ? 'on' : ''}`} aria-pressed={m.has_pinned} aria-label={`Pin ${name}`} title={m.has_pinned ? 'Pinned. Click to unpin.' : 'Pin. The clean-up never removes it.'} onClick={() => on.pin([m])}><Icon n="pin" /></button>
            <button type="button" className={`star ${star ? 'on' : ''}`} aria-pressed={star} aria-label={`Favorite ${name}`} title={star ? 'Favorite. Click to take it off.' : 'Favorite. The clean-up never removes it.'} onClick={() => on.star([m])}><Icon n="star" /></button>
          </>
        )}
      </div>
    </div>
  );
});
