/** Start with Windows and the shortcuts. Rows only: put them inside a panel of the page that shows them (Settings, App). */
import { useCallback, useEffect, useState } from 'react';
import { getWindowsIntegration, updateWindowsIntegration, type WindowsIntegrationPatch, type WindowsIntegrationStatus } from '../../api';
import { useStudio } from '../../state/studioState';
import { Btn, SwitchRow } from '../ui';

type Key = 'startWithWindows' | 'startMenuShortcut' | 'desktopShortcut';
const DONE: Record<Key, readonly [string, string]> = {
  startWithWindows: ['ZeroFrame now starts with Windows.', 'ZeroFrame no longer starts with Windows.'],
  startMenuShortcut: ['ZeroFrame is in the Start menu.', 'ZeroFrame is no longer in the Start menu.'],
  desktopShortcut: ['The shortcut is on your desktop.', 'The shortcut is gone from your desktop.'],
};

export function WindowsStartRows() {
  const { notify } = useStudio();
  const [win, setWin] = useState<WindowsIntegrationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setWin(await getWindowsIntegration());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'This could not be read from Windows.');
    }
  }, []);
  useEffect(() => void load(), [load]);

  const set = async (key: Key, on: boolean) => {
    setBusy(true);
    try {
      const next = await updateWindowsIntegration({ [key]: on } as WindowsIntegrationPatch);
      setWin(next);
      setError(next.lastError ?? null);
      notify(next.lastError ?? DONE[key][on ? 0 : 1], next.lastError ? 'error' : 'mint');
    } catch (err) {
      const text = err instanceof Error ? err.message : 'The setting could not be saved.';
      setError(text);
      notify(text, 'error');
    } finally {
      setBusy(false);
    }
  };

  const off = !win || win.supported === false || busy;
  const row = (key: Key, label: string, hint: string) => (
    <SwitchRow label={label} hint={hint} on={Boolean(win?.[key])} disabled={off} onChange={(on) => void set(key, on)} />
  );
  return (
    <div data-wayfinder="settings-windows-integration">
      {(error || win?.supported === false) && (
        <div className="row" role="alert" style={{ padding: '.4rem 0' }}>
          <span className="loss" style={{ overflowWrap: 'anywhere' }}>{error ?? 'This only works on Windows.'}</span>
          {error && <Btn size="sm" className="sp" onClick={() => void load()}>Try again</Btn>}
        </div>
      )}
      {row('startWithWindows', 'Start with Windows', 'ZeroFrame starts in the background when you sign in.')}
      {row('startMenuShortcut', 'Shortcut in the Start menu', 'Windows search finds ZeroFrame too.')}
      {row('desktopShortcut', 'Shortcut on the desktop', 'Open ZeroFrame with a double-click.')}
      {win && <small style={{ overflowWrap: 'anywhere', paddingTop: '.4rem' }}>The shortcuts open {win.exePath || 'a file that was not found'}</small>}
    </div>
  );
}
