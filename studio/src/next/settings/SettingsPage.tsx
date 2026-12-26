/** Settings: seven groups on the left, one of them on the right, and a search over every setting. */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKey } from 'react';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import type { SettingsGroup } from '../../state/shared';
import { useStudio } from '../../state/studioState';
import { WindowsStartRows } from '../fps/WindowsStart';
import { view } from '../archive/archive';
import { Btn } from '../ui';
import { AlertsGroup } from './Alerts';
import { AppGroup } from './AppSettings';
import { ClipsGroup } from './ClipSettings';
import { findSettings, GROUPS, type Setting } from './find';
import { RecordingGroup } from './Recording';
import { SoundGroup } from './Sound';
import { StorageGroup } from './Storage';
import { StreamingGroup } from './Streaming';
import type { GroupProps } from './types';
import './settings.css';

const FilesPage = lazy(() => import('../../components/library/LibraryView'));

export const GROUP_VIEW: Record<SettingsGroup, (p: GroupProps) => React.ReactNode> = {
  rec: (p) => <RecordingGroup {...p} />,
  snd: (p) => <SoundGroup {...p} />,
  clp: (p) => <ClipsGroup {...p} />,
  alr: (p) => <AlertsGroup {...p} />,
  sto: (p) => <StorageGroup {...p} />,
  str: (p) => <StreamingGroup {...p} />,
  app: (p) => <AppGroup {...p} />,
};

export default function SettingsPage(o: { onLook?: () => void; onAnyApp?: () => void }) {
  const s = useStudio();
  const { settingsGroup: group, setSettingsGroup, engineLost } = s;
  const [text, setText] = useState('');
  const [files, setFiles] = useState(false);
  useEffect(() => setFiles(false), [group]);
  const [at, setAt] = useState(0);
  const main = useRef<HTMLDivElement | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const hits = useMemo(() => findSettings(text), [text]);
  useEffect(() => setAt(0), [text]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (main.current) main.current.scrollTop = 0;
  }, [group]);

  /** Some lines load a moment later, so it looks for the line for up to two seconds. */
  const show = useCallback((hit: Setting) => {
    window.clearTimeout(timer.current);
    let tries = 0;
    const look = () => {
      const find = (id: string) => main.current?.querySelector<HTMLElement>(`[data-set="${id}"]`);
      const el = find(hit.id) ?? (hit.or && tries >= 8 ? find(hit.or) : null);
      if (!el) {
        tries += 1;
        if (tries < 20) timer.current = window.setTimeout(look, 100);
        return;
      }
      el.scrollIntoView({ block: 'nearest' });
      el.classList.remove('se-hit');
      void el.offsetWidth;
      el.classList.add('se-hit');
      timer.current = window.setTimeout(() => el.classList.remove('se-hit'), 2600);
      el.querySelector<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled)')?.focus({ preventScroll: true });
    };
    timer.current = window.setTimeout(look, 30);
  }, []);
  const open = (hit: Setting | undefined) => {
    if (!hit) return;
    setText('');
    if (hit.group === 'fps') return s.setTab('fps');
    setSettingsGroup(hit.group);
    show(hit);
  };
  const keys = (e: ReactKey<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (hits.length) setAt((i) => (i + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length);
    } else if (e.key === 'Enter') open(hits[at]);
    else if (e.key === 'Escape' && text) {
      e.preventDefault();
      setText('');
    }
  };
  useEffect(() => {
    document.getElementById(`se-hit-${at}`)?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const props: GroupProps = {
    ...s.workspaceProps,
    askConfirm: s.askConfirm,
    onSettings: s.setSettings,
    onAnyApp: o.onAnyApp,
    onFiles: () => setFiles(true),
    onArchive: () => { view.now = 'archive'; s.setTab('matches'); },
    onLook: o.onLook,
    onShortcuts: () => s.setShortcutsOpen(true),
    onReveal: s.handleRevealFile,
    onScanFolder: () => void s.handleScanFolder(),
    scanningFolder: s.scanningFolder,
    onLibraryChanged: () => void s.refreshMatches(),
    alertsMuted: s.alertsMuted,
    onAlertsMuted: s.setAlertsMuted,
    version: s.health?.version ?? null,
    windowsRows: <WindowsStartRows />,
  };

  if (files) {
    return (
      <Suspense fallback={<div className="pg"><div className="top dim">Loading…</div></div>}>
        <FilesPage {...s.libraryProps} onBack={() => setFiles(false)} readOnly={Boolean(s.health?.libraryReadOnly)} />
      </Suspense>
    );
  }
  return (
    <div className="pg se">
      <aside className="panel se-rail">
        <h1>Settings</h1>
        <input type="search" role="combobox" aria-expanded={Boolean(text.trim())} aria-controls="se-hits" aria-activedescendant={hits.length ? `se-hit-${at}` : undefined} aria-label="Find a setting" placeholder="Find a setting" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={keys} />
        {text.trim() ? (
          <div className="se-nav se-hits" id="se-hits" role="listbox" aria-label="Settings found">
            {hits.length === 0 && <p className="dim">Nothing found. Try another word.</p>}
            {hits.map((h, i) => (
              <button key={`${h.group}-${h.id}`} id={`se-hit-${i}`} type="button" role="option" aria-selected={i === at} className={i === at ? 'at' : ''} onClick={() => open(h)}>
                <b title={h.label}>{h.label}</b>
                <small>{h.group === 'fps' ? 'On the FPS page' : GROUPS.find((x) => x.id === h.group)?.name}</small>
              </button>
            ))}
          </div>
        ) : (
          <>
            <nav className="se-nav" aria-label="Groups of settings">
              {GROUPS.map((x) => (
                <button key={x.id} type="button" className={x.id === group ? 'on' : ''} aria-current={x.id === group ? 'page' : undefined} onClick={() => setSettingsGroup(x.id)}>
                  <b>{x.name}</b>
                  <small>{x.about}</small>
                </button>
              ))}
            </nav>
            <div className="se-foot dim">
              <p>FPS, the widget and the PC check have their own page.</p>
              <Btn size="sm" style={{ marginTop: '.5rem' }} onClick={() => s.setTab('fps')}>Open FPS</Btn>
            </div>
          </>
        )}
      </aside>
      <div className="scroll se-main" ref={main}>
        {engineLost && <div className="panel se-lost" role="alert"><i className="led bad" />ZeroFrame does not answer right now. It restarts by itself. Until then nothing can be changed.</div>}
        <ErrorBoundary name={GROUPS.find((x) => x.id === group)?.name ?? 'Settings'} key={group}>{GROUP_VIEW[group](props)}</ErrorBoundary>
      </div>
    </div>
  );
}
