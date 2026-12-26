/** What is known about the match, and what the player adds: result, numbers, notes, tags. Fits without scrolling. */
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { resolveGameTheme } from '../../games/gameThemes';
import type { MatchSummary } from '../../types';
import { MATCH_TYPE_CHOICES, matchTypeLabel } from '../../utils/matchType';
import { boardTimeText, missingStatsLanguageNote, missingStatsReason } from '../../utils/matchStatsText';
import { canReadStats } from '../../state/shared';
import { useStudio } from '../../state/studioState';
import { clock, heroOf, mmss, num, size, statsOf } from '../lib';
import { Btn, Pop, Select } from '../ui';
import { TagField } from './TagField';

const MODES: Record<string, readonly string[]> = {
  overwatch2: ['escort', 'hybrid', 'control', 'push', 'flashpoint', 'clash', 'stadium'],
  valorant: ['competitive', 'unrated', 'swiftplay', 'spike_rush', 'team_deathmatch', 'deathmatch', 'premier', 'custom'],
  the_finals: ['quick_cash', 'world_tour', 'ranked_tournament', 'cashout', 'power_shift', 'team_deathmatch', 'terminal_attack', 'bank_it', 'custom'],
};
/** `13-11` out of `13 : 11`. Empty means none, undefined means it is no score. */
function readScore(raw: string): string | null | undefined {
  if (!raw.trim()) return null;
  const m = /^(\d{1,3})\s*[-–—:/]\s*(\d{1,3})$/.exec(raw.trim());
  return m ? `${Number(m[1])}-${Number(m[2])}` : undefined;
}
const withOwn = (l: readonly string[], own: string | null | undefined): string[] => (own && !l.includes(own) ? [own, ...l] : [...l]);

export function StatsTab({ m }: { m: MatchSummary }) {
  const s = useStudio();
  const { selectedClip: rec, matchListProps: p, notify, notifyError } = s;
  const theme = resolveGameTheme(m.game);
  const hero = m.heroOrAgent?.trim() || '';
  const auto = heroOf(m);
  const maps: ReadonlyArray<{ canonical: string; mode?: string }> = m.game === 'overwatch2' ? s.mapCatalog : m.game === 'valorant' ? s.valorantMapCatalog : m.game === 'the_finals' ? s.theFinalsMapCatalog : [];
  const [map, setMap] = useState(m.map_name ?? '');
  const [score, setScore] = useState(m.scoreSummary ?? '');
  const [notes, setNotes] = useState(m.notes ?? '');
  useEffect(() => setMap(m.map_name ?? ''), [m.id, m.map_name]);
  useEffect(() => setScore(m.scoreSummary ?? ''), [m.id, m.scoreSummary]);
  useEffect(() => setNotes(m.notes ?? ''), [m.id, m.notes]);

  const save = async (patch: Partial<Record<'map_name' | 'game_mode' | 'queue_type' | 'result' | 'notes', string | null>>, what: string) => {
    const back = Object.fromEntries(Object.keys(patch).map((k) => [k, m[k as keyof typeof patch] ?? null]));
    try {
      await api.updateMatch(m.id, patch);
      await s.refreshMatches();
      notify(`${what} saved.`, 'mint', { ttlMs: 8000, action: { label: 'Undo', run: () => void api.updateMatch(m.id, back).then(() => s.refreshMatches(), (e) => notifyError(e, 'It could not be put back.')) } });
    } catch (e) {
      notifyError(e, `${what} could not be saved.`);
    }
  };
  const saveMeta = async (meta: { heroOrAgent?: string | null; scoreSummary?: string | null }, what: string) => {
    const back = 'heroOrAgent' in meta ? { heroOrAgent: m.heroOrAgent ?? null } : { scoreSummary: m.scoreSummary ?? null };
    try {
      await p.onUpdateMatchMeta?.(m.id, meta);
      notify(`${what} saved.`, 'mint', { ttlMs: 8000, action: { label: 'Undo', run: () => void p.onUpdateMatchMeta?.(m.id, back) } });
    } catch (e) {
      notifyError(e, `${what} could not be saved.`);
    }
  };
  const saveMap = () => {
    const v = map.trim();
    if (v === (m.map_name ?? '')) return;
    const known = maps.find((x) => x.canonical.toLowerCase() === v.toLowerCase());
    void save({ map_name: known?.canonical ?? (v || null), ...(m.game === 'overwatch2' && known?.mode ? { game_mode: known.mode } : {}) }, 'Map');
  };
  const badScore = readScore(score) === undefined;
  const saveScore = () => {
    const v = readScore(score);
    if (v === undefined || v === (m.scoreSummary ?? null)) return;
    void saveMeta({ scoreSummary: v }, 'Score');
  };
  // Leaving the tab or the match must not lose a note that is being written.
  const last = useRef({ m, notes, save });
  last.current = { m, notes, save };
  useEffect(() => () => {
    const l = last.current;
    if (l.notes !== (l.m.notes ?? '')) void l.save({ notes: l.notes.trim() ? l.notes : null }, 'Note');
  }, [m.id]);

  const job = s.lastStatsJob?.matchId === m.id ? s.lastStatsJob.job : null;
  const stats = statsOf(m);
  const why = missingStatsReason(m, job);
  const lang = missingStatsLanguageNote(m, job);
  const at = boardTimeText(m.matchStats);
  const heroes = [...(m.matchStats?.heroesPlayed ?? [])].filter((h) => h?.hero).sort((a, b) => (b.pct || 0) - (a.pct || 0));
  const perks = m.matchStats?.perks ?? [];
  const reading = s.analyzingMatchId === m.id;
  const modes = withOwn(MODES[m.game] ?? [], m.game_mode);
  const played = m.gameplayDurationSec && m.gameplayDurationSec > 0 ? m.gameplayDurationSec : null;

  return (
    <div className="mx-stats">
      <div className="mx-form">
        <label>Result<Select label="Result" value={(m.result ?? '') as string} options={[['', 'No result'], ['victory', 'Won'], ['defeat', 'Lost'], ['draw', 'Draw']]} onChange={(v) => void save({ result: v || null }, 'Result')} /></label>
        <label>Score<input type="text" value={score} placeholder="2-1" className={badScore ? 'bad' : ''} title={badScore ? 'Write it like 2-1' : undefined} aria-invalid={badScore} onChange={(e) => setScore(e.target.value)} onBlur={saveScore} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} /></label>
        <label>{theme.rosterLabel}{theme.roster.length
          ? <Select label={theme.rosterLabel} value={hero} options={[['', auto && !hero ? auto : 'Not known'], ...withOwn(theme.roster, hero).map((h) => [h, h] as const)]} onChange={(v) => void saveMeta({ heroOrAgent: v || null }, theme.rosterLabel)} />
          : <input type="text" defaultValue={hero} key={hero} placeholder="Not known" onBlur={(e) => { const v = e.target.value.trim(); if (v !== hero) void saveMeta({ heroOrAgent: v || null }, theme.rosterLabel); }} />}</label>
        <label>Map<input type="text" list="mx-maps" value={map} placeholder="Not known" onChange={(e) => setMap(e.target.value)} onBlur={saveMap} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} /></label>
        <label>Mode{modes.length
          ? <Select label="Mode" value={m.game_mode ?? ''} options={[['', 'Not known'], ...modes.map((x) => [x, matchTypeLabel(x) ?? x] as const)]} onChange={(v) => void save({ game_mode: v || null }, 'Mode')} />
          : <input type="text" defaultValue={m.game_mode ?? ''} key={m.game_mode} placeholder="Not known" onBlur={(e) => { const v = e.target.value.trim(); if (v !== (m.game_mode ?? '')) void save({ game_mode: v || null }, 'Mode'); }} />}</label>
        {m.game !== 'valorant' && <label>Type<Select label="Type" value={m.queue_type ?? ''} options={[['', 'Not known'], ...withOwn(MATCH_TYPE_CHOICES, m.queue_type).map((x) => [x, matchTypeLabel(x) ?? x] as const)]} onChange={(v) => void save({ queue_type: v || null }, 'Type')} /></label>}
        <datalist id="mx-maps">{maps.map((x) => <option key={x.canonical} value={x.canonical} />)}</datalist>
      </div>

      <section>
        <div className="row mx-h">
          <h3>Scoreboard</h3>
          {at && stats.length > 0 && <span className="dim" title="From the last scoreboard you opened">{at}</span>}
          <span className="sp" />
          {canReadStats(m) && <button type="button" className="lk u" disabled={reading} title="Reads map, result, heroes and numbers from the video" onClick={() => void s.handleReadStats(m.id)}>{reading ? 'Reading…' : m.matchStats ? 'Read again' : 'Read from the video'}</button>}
        </div>
        {stats.length > 0 && <div className="mx-nums">{stats.map((x) => <div key={x.key}><b>{num(x.value)}</b><span>{x.label}</span></div>)}</div>}
        {!stats.length && <p className="dim">{why ?? 'Not measured.'}{lang && ` ${lang}`}</p>}
      </section>

      {heroes.length > 0 && (
        <section>
          <h3>{theme.rosterLabel} time</h3>
          <div className="mx-hero" role="img" aria-label={heroes.map((h) => `${h.hero} ${Math.round(h.pct)} %`).join(', ')}>{heroes.map((h, i) => <i key={h.hero} style={{ flexGrow: Math.max(1, h.pct), opacity: 1 - Math.min(0.72, i * 0.24) }} />)}</div>
          <p className="mx-legend">{heroes.slice(0, 3).map((h) => <span key={h.hero}><b>{h.hero}</b> <span className="dim">{h.durationSec > 0 ? mmss(h.durationSec) : `${Math.round(h.pct)} %`}</span></span>)}{heroes.length > 3 && <span className="dim" title={heroes.slice(3).map((h) => h.hero).join(', ')}>and {heroes.length - 3} more</span>}{perks.length > 0 && <span className="dim" title={perks.join(', ')}>Perks: {perks.join(', ')}</span>}</p>
        </section>
      )}

      <section className="mx-grow">
        <h3>Notes</h3>
        <textarea value={notes} placeholder="What went well, what to try next time" aria-label="Notes about this match" onChange={(e) => setNotes(e.target.value)} onBlur={() => { if (notes !== (m.notes ?? '')) void save({ notes: notes.trim() ? notes : null }, 'Note'); }} />
      </section>
      {rec && (
        <>
          <TagField tags={rec.tags ?? []} onChange={(t) => {
            const before = rec.tags ?? [];
            const put = (x: string[]) => api.updateClipTags(rec.id, x).then(() => s.refreshMatches());
            void put(t).then(() => notify('Tags saved.', 'mint', { ttlMs: 8000, action: { label: 'Undo', run: () => void put(before).catch((e) => notifyError(e, 'It could not be put back.')) } }), (e) => notifyError(e, 'The tags could not be saved.'));
          }} />
          <div className="row mx-rec">
            <span className="dim">{rec.height}p{Math.round(rec.fps)}, {size(rec.size_bytes)}, {rec.viewed_at ? 'watched' : 'not watched yet'}</span>
            <span className="sp" />
            <Pop label="Recording details" width="26rem" button={(o, t) => <button type="button" className="lk u" aria-expanded={o} onClick={t}>Recording details</button>}>
              {(close) => (
                <dl className="mx-dl">
                  <dt>Recorded</dt><dd>{new Date(rec.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}, {clock(rec.created_at)}</dd>
                  <dt>Match</dt><dd>{played ? mmss(played) : 'Not measured'}{m.matchStats?.matchClockSec ? `, game clock ${mmss(m.matchStats.matchClockSec)}` : ''}</dd>
                  <dt>Recording</dt><dd>{mmss(rec.duration_sec)}</dd>
                  <dt>Picture</dt><dd>{rec.width} x {rec.height}, {Math.round(rec.fps)} pictures per second, {rec.codec || 'format not known'}</dd>
                  <dt>Sound</dt><dd>{rec.audio_tracks?.length ? rec.audio_tracks.map((a) => a.name).join(', ') : 'No sound'}</dd>
                  <dt>Watched</dt><dd>{rec.viewed_at ? new Date(rec.viewed_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' }) : <button type="button" className="lk u" onClick={() => void api.markClipViewed(rec.id).then(() => s.refreshMatches(), (e) => notifyError(e, 'That could not be saved.'))}>Mark it as watched</button>}</dd>
                  <dt>File</dt><dd className="mx-path">{rec.file_path}</dd>
                  <dt /><dd><Btn size="sm" onClick={() => { close(); s.handleRevealFile(rec.file_path); }}>Show file</Btn></dd>
                </dl>
              )}
            </Pop>
          </div>
        </>
      )}
    </div>
  );
}
