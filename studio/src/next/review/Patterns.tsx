/** What happens again and again: the reasons of the reviewed deaths, over days and games. One click plays them in a row. */
import { useMemo, useState } from 'react';
import { useStudio } from '../../state/studioState';
import { gameName, newestFirst, nightName, nightOf, plural, thumb } from '../lib';
import { Sheet } from '../Sheet';
import { Btn, Icon, Seg, Select, Thumb } from '../ui';
import { itemsOf, NOTHING, patternsOf, showPatterns, showTab, startRow, useNotes, type Pattern } from './review';
import './review.css';

type Days = 7 | 30 | 0;

export function Patterns() {
  const s = useStudio();
  const { notes, loaded, error } = useNotes();
  const [days, setDays] = useState<Days>(30);
  const [game, setGame] = useState('');
  const matches = useMemo(() => s.matches.filter((m) => !s.hiddenIds.has(m.id)), [s.matches, s.hiddenIds]);
  const games = useMemo(() => [...new Set(matches.map((m) => m.game as string))], [matches]);
  const p = useMemo(() => {
    const from = days ? Date.now() - days * 864e5 : 0;
    return patternsOf(matches.filter((m) => Date.parse(m.started_at) >= from && (!game || m.game === game)), notes);
  }, [matches, notes, days, game]);
  const most = p.list[0]?.moments.length ?? 1;
  const close = () => showPatterns(false);
  const next = useMemo(() => newestFirst(matches).find((m) => itemsOf(m, notes).some((i) => i.death && !i.note)), [matches, notes]);
  const review = () => {
    if (!next) return;
    close();
    s.setShelfId(null);
    showTab('review');
    void s.openRecording({ matchId: next.id });
  };
  const watch = (x: Pattern) => {
    close();
    startRow(x.reason, x.moments);
    s.setTab('sessions');
  };
  return (
    <Sheet title="Your patterns" width="50rem" className="rv-sheet" onClose={close} tools={<>
      {games.length > 1 && <Select label="Game" value={game} options={[['', 'All games'], ...games.map((g) => [g, gameName(g)] as const)]} onChange={setGame} />}
      <Seg<Days> label="Time" value={days} options={[[7, '7 days'], [30, '30 days'], [0, 'All']]} onChange={setDays} />
    </>}>
      <div className="rv-body scroll">
        {!loaded ? <p className="dim rv-lead">{error ? `The notes could not be loaded. ${error}` : 'Loading…'}</p> : p.list.length ? (
          <>
            <p className="rv-lead">You reviewed <b>{p.reviewed}</b> of {plural(p.deaths, 'death')}{p.reviewed < p.deaths && <span className="dim">, so this is only a part of the picture</span>}.</p>
            {p.list.map((x) => {
              const own = x.moments.find((k) => k.note)?.note;
              const at = x.moments[0]!;
              return (
                <button key={x.reason} type="button" className="rv-p" title={`Plays ${x.moments.length === 1 ? 'it' : `all ${x.moments.length}, one after the other`}`} onClick={() => watch(x)}>
                  <span className="rv-pic"><Thumb src={s.previewsPaused ? null : thumb(at.clipId, Math.max(0, at.at - 0.8), 480)} /><i><Icon n="play" /></i></span>
                  <span className="rv-t">
                    <b>{x.reason}</b>
                    <span className="dim">{x.map || x.hero ? `Mostly ${[x.map && `on ${x.map[0]} (${x.map[1]})`, x.hero && `as ${x.hero[0]} (${x.hero[1]})`].filter(Boolean).join(', ')}` : `Last: ${at.map}, ${nightName(nightOf(at.when)).toLowerCase()}`}</span>
                    {own && <span className="rv-q">{own}</span>}
                  </span>
                  <span className="rv-n"><b>{x.moments.length}</b><span className="dim">in {plural(x.matches, 'match')}</span><i style={{ width: `${(x.moments.length / most) * 100}%` }} /></span>
                </button>
              );
            })}
            {p.nothing > 0 && <p className="dim rv-lead">{NOTHING}: {p.nothing}</p>}
          </>
        ) : (
          <div className="rv-none">
            <p>{notes.length ? 'No reasons for this time and game.' : 'Nothing is reviewed yet. Open a match, press Review, and say with one key why you died. What happens again and again shows up here.'}</p>
          </div>
        )}
      </div>
      {next && loaded && <div className="sh-foot"><Btn kind={p.list.length ? undefined : 'primary'} onClick={review}>Review the {next.id === newestFirst(matches)[0]?.id ? 'latest match' : 'next match'}</Btn></div>}
    </Sheet>
  );
}
