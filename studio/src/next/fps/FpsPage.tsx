/** FPS: the one place for everything that costs or gives FPS. */
import { useMemo, useState } from 'react';
import { useStudio } from '../../state/studioState';
import { plural } from '../lib';
import { Seg } from '../ui';
import { AppsView } from './AppsView';
import { fpsRows, headline } from './data';
import { FixView } from './FixView';
import { HistoryView } from './HistoryView';
import { Overview } from './Overview';
import { ReportDialog } from './ReportDialog';
import { useFpsFindings } from './todo';
import { useWatch } from './watch';
import { WidgetView } from './WidgetView';
import './fps.css';

type View = 'start' | 'fix' | 'apps' | 'history' | 'widget';
const VIEWS: ReadonlyArray<readonly [View, string]> = [['start', 'Overview'], ['fix', 'More FPS'], ['apps', 'Apps'], ['history', 'History'], ['widget', 'Widget']];

export default function FpsPage() {
  const s = useStudio();
  const [view, setView] = useState<View>('start');
  const [report, setReport] = useState<string | null>(null);
  const watch = useWatch();
  const { open } = useFpsFindings();
  const rows = useMemo(() => fpsRows(s.fpsSessions, s.matches), [s.fpsSessions, s.matches]);
  const gameOpen = Boolean(s.liveStatus?.gameWatcher?.activeGame || s.liveStatus?.gameWatcher?.idleWorkersPaused);
  const h = headline(rows);
  const checked = s.optimizer?.checkedAt;
  return (
    <div className="pg fp">
      <header className="fp-top">
        <div>
          <h1>{h.title}</h1>
          <p>{h.text} {!checked ? '' : open.length ? <>ZeroFrame found <b>{plural(open.length, 'thing')}</b> that can give FPS back.</> : 'Nothing else is left to do.'}</p>
        </div>
        <Seg label="Part of the page" value={view} options={VIEWS} onChange={setView} />
      </header>
      {view !== 'fix' && <span id="zf-obs-load" ref={(el) => el && Object.assign(el, { scrollIntoView: () => setView('fix') })} hidden />}
      {view === 'start' ? <Overview rows={rows} watch={watch} go={setView} /> : view === 'fix' ? <FixView watch={watch} rows={rows} gameOpen={gameOpen} onReport={setReport} /> : view === 'apps' ? <AppsView rows={rows} gameOpen={gameOpen} /> : view === 'history' ? <HistoryView rows={rows} onWidget={() => setView('widget')} /> : <WidgetView rows={rows} />}
      {report && <ReportDialog id={report} watch={watch} onClose={() => setReport(null)} />}
    </div>
  );
}
