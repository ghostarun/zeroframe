/** The result of one FPS check. */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { exportDiagnosticWatchUrl, type DiagnosticWatchGame, type DiagnosticWatchScope } from '../../api';
import { useStudio } from '../../state/studioState';
import { useEscapeKey } from '../../useEscapeKey';
import { useFocusTrap } from '../../useFocusTrap';
import { mmss, plural } from '../lib';
import { Btn, IconBtn } from '../ui';
import { copyText, saveUrl, when } from './data';
import { gameLabel } from './todo';
import { loadWatchReport, scopeText, verdictOf, watchPrompt, type Watch, type WatchReport } from './watch';

const DROPS = 8;
export function ReportDialog({ id, watch, onClose }: { id: string; watch: Watch; onClose: () => void }) {
  const { notify, notifyError } = useStudio();
  const [r, setR] = useState<WatchReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  useEscapeKey(true, onClose);
  useFocusTrap(true, box);
  useEffect(() => {
    let on = true;
    loadWatchReport(id).then((x) => on && setR(x), (e: unknown) => on && setError(e instanceof Error ? e.message : 'The result could not be opened.'));
    return () => void (on = false);
  }, [id]);
  const copy = async () => {
    try {
      const ok = await copyText(await watchPrompt(id));
      notify(ok ? 'Copied. Paste it into ChatGPT, Claude or Gemini.' : 'It could not be copied. Save it as a file instead.', ok ? 'mint' : 'error');
    } catch (err) {
      notifyError(err, 'The text could not be made.');
    }
  };
  const v = verdictOf(r?.verdict);
  return createPortal(
    <div className="zn" style={{ position: 'static', display: 'contents' }}>
      <div className="fp-back" onClick={(e) => e.target === e.currentTarget && onClose()}>
        <div ref={box} className="fp-dlg" role="dialog" aria-modal="true" aria-label="Result of the FPS check">
          <div className="lh">
            <div><h2>{r?.title ?? 'FPS check'}</h2>{r && <small>{gameLabel(r.game)}, {when(r.at)}, {scopeText(r.scope).toLowerCase()}</small>}</div>
            <span className="sp" /><IconBtn n="x" label="Close" onClick={onClose} />
          </div>
          {error && <p className="loss" role="alert">{error}</p>}
          {!r && !error && <p className="dim">Loading…</p>}
          {r && (
            <div className="scroll fp-dbody">
              <p>{r.title !== v.label && <b className={v.tone}>{v.label}. </b>}{r.text.join(' ')}</p>
              <div className="fp-nums">{r.stats.map(([k, val]) => <div key={k}><b className={val === 'Not measured' ? 'none' : ''}>{val}</b><span>{k}</span></div>)}</div>
              {r.comparison && <p>{r.comparison}</p>}
              {r.parts.length > 1 && <table className="fp-table"><thead><tr><th>Part</th><th>Usually</th><th>Slowest 1 %</th><th>Drops</th><th>Length</th></tr></thead><tbody>{r.parts.map((p) => <tr key={p.id}><td>{p.label}</td><td>{Math.round(p.usualFps)} FPS</td><td>{Math.round(p.lowFps)}</td><td>{p.drops}</td><td>{Math.max(1, Math.round(p.seconds / 60))} min</td></tr>)}</tbody></table>}
              <div className="fp-cols">
                <div>
                  <h3>What you can do</h3>
                  {r.finds.map((f) => <div key={f.id} className="fp-find"><b>{f.title}</b>{f.action && <p>{f.action}</p>}<small>{f.seen}</small></div>)}
                  {!r.finds.length && <p className="dim">Nothing to fix was found.</p>}
                  {r.busy.length > 0 && <><h3>Running next to the game</h3>{r.busy.slice(0, 5).map((b) => <div key={b.name} className="st"><span>{b.name}</span><span className="dim">at most {b.max.toFixed(1)} %</span></div>)}</>}
                  {r.missing.length > 0 && <p className="dim" style={{ marginTop: '.7rem' }}><b>Not measured:</b> {r.missing.join('. ')}.</p>}
                </div>
                <div>
                  <h3>{plural(r.dropCount, 'FPS drop')}</h3>
                  {r.drops.length === 0 ? <p className="dim">No big FPS drops.</p> : (
                    <table className="fp-table"><tbody>{(all ? r.drops : r.drops.slice(0, DROPS)).map((d, i) => <tr key={i}><td>{mmss(d.at)}</td><td>{Math.round(d.from)} to <b>{Math.round(d.fps)}</b></td><td className="dim">{d.apps.join(', ')}</td></tr>)}</tbody></table>
                  )}
                  {r.drops.length > DROPS && <button type="button" className="lk u" onClick={() => setAll((x) => !x)}>{all ? 'Show less' : `Show all ${r.drops.length}`}</button>}
                </div>
              </div>
            </div>
          )}
          {r && (
            <div className="row wrap fp-dfoot">
              <Btn kind="primary" onClick={() => void copy()}>Copy for an AI chat</Btn>
              <Btn onClick={() => saveUrl(exportDiagnosticWatchUrl(id, 'json'), `zeroframe-watch-${id}.json`)}>Save the data</Btn>
              <Btn onClick={() => saveUrl(exportDiagnosticWatchUrl(id, 'zip'), `zeroframe-watch-${id}.zip`)}>Save all</Btn>
              <Btn className="sp" disabled={watch.active || watch.busy} onClick={() => { onClose(); void watch.arm(r.game as DiagnosticWatchGame, (r.scope || 'next_match') as DiagnosticWatchScope); }}>Check again</Btn>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
