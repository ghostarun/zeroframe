/** The first look: what recording costs, in your own numbers, and the one thing to do next. */
import { useMemo } from 'react';
import { useStudio } from '../../state/studioState';
import { plural } from '../lib';
import { Btn, GameLogo, Icon } from '../ui';
import { drawProof } from './proof';
import { byGame, type FpsRow, type GameCost } from './data';
import { gameLabel, useFpsFindings } from './todo';
import type { Watch } from './watch';

const whole = (v: number) => Math.round(v);
export const share = (g: Pick<GameCost, 'on' | 'off'>): string => {
  const p = ((g.off - g.on) / g.off) * 100;
  return p < 0.5 ? 'No loss' : `−${p < 9.5 ? p.toFixed(1) : Math.round(p)} %`;
};

function Bars({ g }: { g: GameCost }) {
  const line = (name: string, v: number, cls: string) => (
    <div className="fo-bar"><span>{name}</span><i className={cls} style={{ width: `calc((100% - 15rem) * ${(v / g.off).toFixed(4)})` }} /><b>{whole(v)}</b></div>
  );
  return (
    <div className="fo-game">
      <div className="row"><GameLogo game={g.game} name={gameLabel(g.game)} big /><h3>{gameLabel(g.game)}</h3><span className="dim">{plural(g.tests, 'match')}</span><strong className="sp">{share(g)}</strong></div>
      {line('Not recording', g.off, 'off')}
      {line('Recording', g.on, 'on')}
    </div>
  );
}

export function Overview({ rows, watch, go }: { rows: FpsRow[]; watch: Watch; go: (v: 'fix' | 'apps' | 'history' | 'widget') => void }) {
  const s = useStudio();
  const { open } = useFpsFindings();
  const games = useMemo(() => byGame(rows), [rows]);
  const top = open[0];
  const pc = s.optimizer?.hardware;
  const logs = s.widgetPrefs?.TelemetryMode === 'monitor_and_store';
  const picture = async (how: 'copy' | 'save') => {
    try {
      const png = await drawProof(games, pc ? `${pc.primaryGpu.name}, ${pc.cpuModel.replace(/ \d+-Core Processor$/, '')}` : '');
      if (how === 'copy') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        s.notify('Copied. Paste it into Discord.', 'mint');
      } else {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(png);
        a.download = 'ZeroFrame FPS.png';
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }
    } catch (err) {
      s.notifyError(err, 'The picture could not be made.');
    }
  };
  /* Always exactly one thing to do. */
  const next = !logs && !rows.length
    ? { title: 'Let ZeroFrame count your FPS', text: 'Nothing is counted yet. Turn it on once, then just play.', button: 'Turn it on', run: () => go('widget') }
    : !rows.length
      ? { title: 'Play a match', text: 'ZeroFrame counts your FPS by itself. The result is here afterwards.', button: null, run: () => {} }
      : top
        ? { title: top.title, text: top.why, button: top.fix ? 'Show the fix' : 'Show how', run: () => go('fix') }
        : !games.length
          ? { title: 'Find out what recording costs', text: 'Press “FPS test” on the widget and play one more match. OBS is closed for that one.', button: 'Show the widget', run: () => go('widget') }
          : { title: 'Nothing left to fix', text: 'ZeroFrame found nothing else that costs you FPS. If they drop, let it watch your next match.', button: 'Watch my next match', run: () => go('fix') };
  return (
    <div className="fo">
      <section className="panel sec fo-proof" aria-label="What recording costs you">
        <div className="lh">
          <h2>Your FPS with and without recording</h2>
          <span className="sp" />
          {games.length > 0 && <><Btn size="sm" onClick={() => void picture('copy')}>Copy as picture</Btn><Btn size="sm" onClick={() => void picture('save')}>Save it</Btn></>}
        </div>
        {games.length ? games.map((g) => <Bars key={g.game} g={g} />) : (
          <div className="fp-none"><b>Not compared yet</b><p className="dim">For this ZeroFrame needs one match where it records, and a while in the same game where it does not.</p></div>
        )}
        {games.length > 0 && <p className="dim fo-how">Measured on this PC in ordinary matches, so maps and fights differ a little. Matches where menus were counted are left out. <button type="button" className="lk u" onClick={() => go('history')}>See every match</button></p>}
      </section>
      <div className="fp-side">
        <section className="panel sec fo-next" aria-label="Do this next">
          <span className="ac">{top && rows.length ? 'Do this next' : 'Next'}</span>
          <h2>{next.title}</h2>
          <p>{next.text}</p>
          <div className="row wrap">
            {next.button && <Btn kind="primary" size="big" onClick={next.run}>{next.button}</Btn>}
            {open.length > 1 && <Btn size="big" onClick={() => go('fix')}>All {open.length}</Btn>}
          </div>
          {watch.active && <p className="row" role="status"><i className="led on" />{watch.text}</p>}
        </section>
        <button type="button" className="panel sec fo-go" onClick={() => go('apps')}>
          <span><h2>Which app costs you FPS?</h2><p className="dim">Tests one app at a time: Discord, Spotify, Opera. Also Medal and Outplayed, to compare them with ZeroFrame on your own PC.</p></span><Icon n="next" />
        </button>
        <button type="button" className="panel sec fo-go" onClick={() => go('history')}>
          <span><h2>When did my FPS drop?</h2><p className="dim">Every match, every drop, and what was busy at that moment.</p></span><Icon n="next" />
        </button>
      </div>
    </div>
  );
}
