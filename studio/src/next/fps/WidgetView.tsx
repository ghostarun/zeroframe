/** The small window with your FPS on the second screen, and Max-FPS mode. */
import { useEffect, useState } from 'react';
import { useStudio } from '../../state/studioState';
import type { TelemetryImpactMode, WidgetPrefs } from '../../types';
import { Btn, Check, Range, Row, Seg, SwitchRow } from '../ui';
import type { FpsRow } from './data';

const MODES: ReadonlyArray<readonly [TelemetryImpactMode, string]> = [['zero_impact', 'Recording only'], ['live_metrics', 'Live FPS'], ['monitor_and_store', 'Live FPS and history']];
const MODE_TEXT: Record<TelemetryImpactMode, string> = {
  zero_impact: 'Shows the recording and the number of clips. Your FPS are not measured, so the History view gets nothing new.',
  live_metrics: 'Also shows your FPS while you play. Nothing is saved.',
  monitor_and_store: 'Also shows your FPS, and saves them with every drop for the History view.',
};
const PARTS: ReadonlyArray<readonly [keyof WidgetPrefs, string]> = [['ShowFpsGraph', 'FPS graph'], ['ShowCaptureStats', 'Recording details'], ['ShowAudioMeters', 'Sound levels'], ['ShowSessionStrip', 'Clips and storage'], ['ShowQuickActions', 'Buttons']];

export function WidgetView({ rows }: { rows: FpsRow[] }) {
  const s = useStudio();
  const { widgetPrefs: w, engineLost, widgetTroubleshootFeedback: said } = s;
  const p = s.workspaceProps;
  const set = (patch: Partial<WidgetPrefs>) => void s.handleUpdateWidgetPrefs(patch);
  const [op, setOp] = useState(100);
  useEffect(() => setOp(Math.round((w?.Opacity ?? 1) * 100)), [w?.Opacity]);
  const rtss = s.livePreflight?.rtss;
  const screens = s.preflight?.displayCheck?.monitors.length ?? 0;
  const st = s.status?.storage;
  const lib = st && s.matchesLoaded ? { clips: s.matches.reduce((n, m) => n + (m.clip_count ?? 0), 0), space: `${Math.round(st.usedGb)} of ${Math.round(st.maxStorageGb)} GB` } : null;
  const maxFps = Boolean(s.settings?.maxFpsSuspendOcrInMatch ?? s.matchDetector?.suspendInMatch ?? false);
  return (
    <div className="fp-wid">
      <section className="panel sec" id="zf-widget-settings" aria-label="Widget">
        <h2>Widget on your second screen</h2>
        {!w ? <p className="dim fp-none">{engineLost ? 'ZeroFrame does not answer. It restarts by itself.' : 'Loading…'}</p> : (
          <>
            <SwitchRow label="Show the widget" on={w.Visible} disabled={engineLost} onChange={(v) => set({ Visible: v })} />
            <SwitchRow label="Hide it when no game runs" on={w.OnlyShowInGame} disabled={engineLost} onChange={(v) => set({ OnlyShowInGame: v })} />
            <SwitchRow label="Always on top" on={w.AlwaysOnTop} disabled={engineLost} onChange={(v) => set({ AlwaysOnTop: v })} />
            <SwitchRow label="Small size" on={w.CompactMode} disabled={engineLost} onChange={(v) => set({ CompactMode: v })} />
            <Row label="How solid it is"><Range label="How solid it is" min={50} max={100} step={5} unit="%" value={op} disabled={engineLost} onChange={setOp} onDone={(v) => set({ Opacity: v / 100 })} /></Row>
            <Row tall label="What it measures" hint={MODE_TEXT[w.TelemetryMode]}><Seg label="What it measures" value={w.TelemetryMode} options={MODES} disabled={engineLost} onChange={(m) => set({ TelemetryMode: m })} /></Row>
          </>
        )}
      </section>

      <section className="panel sec" aria-label="How it looks">
        <h2>How it looks</h2>
        {w && <Look w={w} op={op} rows={rows} size={`${s.videoSettings.fps} per second`} lib={lib} />}
        {w && <div className="fp-ticks two">{PARTS.map(([k, name]) => <Check key={k} on={Boolean(w[k])} disabled={engineLost || (w.CompactMode && k !== 'ShowQuickActions') || (k === 'ShowFpsGraph' && w.TelemetryMode === 'zero_impact')} onChange={(v) => set({ [k]: v })}>{name}</Check>)}</div>}
        {w?.CompactMode && <p className="dim">The small size only shows the FPS or the clips, and the buttons.</p>}
      </section>

      <div className="fp-side">
        <section className="panel sec" aria-label="Place">
          <h2>Where it is</h2>
          <p className="dim">{screens === 1 ? 'You have one screen. The widget stays hidden while you play, so it never covers the game.' : 'Drag it anywhere, or let ZeroFrame move it. It never takes you out of the game.'}</p>
          <div className="fp-btns">
            <Btn onClick={() => p.onWidgetTroubleshoot?.('snap_secondary')}>To the second screen</Btn>
            <Btn onClick={() => p.onWidgetTroubleshoot?.('snap_primary')}>To the main screen</Btn>
          </div>
          <h3>You do not see it?</h3>
          <div className="fp-btns">
            <Btn onClick={() => p.onWidgetTroubleshoot?.('test_spawn')}>Show it for 10 seconds</Btn>
            <Btn onClick={() => p.onWidgetTroubleshoot?.('reset_defaults')}>Reset the widget</Btn>
          </div>
          <button type="button" className="lk u" onClick={() => p.onOpenExternalUrl?.('ms-settings:display')}>Screen settings in Windows</button>
          {said && <p role="status" className={said.ok ? 'win' : 'loss'}>{said.message}</p>}
        </section>
        <section className="panel sec" aria-label="FPS counter">
          <h2>FPS counter</h2>
          <p>ZeroFrame asks Windows for your FPS. Nothing is put into the game, and you need no other program.</p>
          {rtss?.running && <p className="dim">RTSS is running too. ZeroFrame does not need it, and in Overwatch it can disturb the recording. You can close it.</p>}
        </section>
        <section className="panel sec" aria-label="Max-FPS mode">
          <SwitchRow label={<b>Max-FPS mode</b>} hint="Checks the screen less often in a match. A little less work for your PC. The recording still stops by itself, only a few seconds later." on={maxFps} disabled={!s.settings || engineLost} onChange={(v) => p.onToggleSuspendOcrInMatch(v)} />
        </section>
      </div>
    </div>
  );
}

/** A picture of the widget with your last match, so no number is made up. */
function Look({ w, op, rows, size, lib }: { w: WidgetPrefs; op: number; rows: FpsRow[]; size: string; lib: { clips: number; space: string } | null }) {
  const small = w.CompactMode;
  const live = w.TelemetryMode !== 'zero_impact';
  const last = rows[0];
  if (!w.Visible) return <div className="fp-look"><p className="dim">The widget is hidden.</p></div>;
  return (
    <div className="fp-look">
      <div className={`fp-w ${small ? 'small' : ''}`} style={{ opacity: op / 100 }} aria-label="Example of the widget" role="img">
        <div><div className="row"><i className="led rec" /><b>Recording</b></div><span className="dim">Overwatch 2, in a match</span></div>
        {live && (small || w.ShowFpsGraph) && <div><span className="big">{last ? Math.round(last.on) : '–'}</span> <span className="dim">FPS</span>
          {!small && <svg viewBox="0 0 100 20" preserveAspectRatio="none"><path d="M0 9 8 8 16 10 24 7 32 9 40 8 48 15 56 8 64 9 72 7 80 9 88 8 100 9" /></svg>}</div>}
        {!small && w.ShowAudioMeters && <div className="snd dim">{([['Game', 62], ['Discord', 30], ['Mic', 44]] as const).map(([n, v]) => <span key={n}>{n}<span className="lv"><i style={{ width: `${v}%` }} /></span></span>)}</div>}
        {!small && w.ShowCaptureStats && <div className="row"><span className="dim">Picture</span><span className="sp">{size}</span></div>}
        {(small ? !live : w.ShowSessionStrip) && <div className="row"><span className="dim">Clips</span><span className="sp">{lib ? lib.clips : '–'}</span></div>}
        {!small && w.ShowSessionStrip && <div className="row"><span className="dim">Storage</span><span className="sp">{lib ? lib.space : '–'}</span></div>}
        {w.ShowQuickActions && <><div className="row"><i className="wb">Stop</i><i className="wb">Clip</i><i className="wb">Mark</i></div><div className="row dim"><span>More</span><span className="sp">Open ZeroFrame</span></div></>}
      </div>
      <small>Example{live && last ? ', with the FPS of your last match' : ''}</small>
    </div>
  );
}
