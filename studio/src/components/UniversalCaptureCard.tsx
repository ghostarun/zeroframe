import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import {
  addUniversalBookmark,
  deleteCustomGameProfile,
  getCaptureDisplays,
  type CaptureDisplay,
  getUniversalCaptureStatus,
  listUniversalWindows,
  saveCustomGameProfile,
  startUniversalCapture,
  stopUniversalCapture,
  type CapturableWindow,
  type CustomGameProfile,
  type UniversalBookmark,
  type UniversalCaptureMethod,
  type UniversalCaptureMode,
  type UniversalSessionStatus,
} from '../api';

type Tone = 'mint' | 'accent';

export interface UniversalCaptureCardProps {
  onToast?: (message: string, tone?: Tone) => void;
}

const MODES: { id: UniversalCaptureMode; label: string; hint: string }[] = [
  { id: 'focused_window', label: 'Focused Window', hint: 'Captures whichever app or borderless game you focus.' },
  { id: 'specific_window', label: 'Pick Window / App', hint: 'Choose a specific live window or app to record.' },
  { id: 'display_fullscreen', label: 'Full Display', hint: 'Captures the entire monitor — best for exclusive-fullscreen games.' },
];

const METHODS: { id: UniversalCaptureMethod; label: string }[] = [
  { id: 'wgc', label: 'WGC Window (Anti-Cheat Safe)' },
  { id: 'display', label: 'Display Capture (Exclusive Fullscreen)' },
];

const QUICK_BOOKMARKS = ['Clutch', 'Highlight', 'Funny', 'Bug'] as const;

function formatClock(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function prettyName(processName: string): string {
  return processName.replace(/\.exe$/i, '');
}

const card: CSSProperties = {
  background: 'var(--bg-card)',
  border: '1px solid var(--border)',
  borderRadius: 12,
  padding: 18,
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  color: 'var(--ink)',
  fontVariantNumeric: 'tabular-nums',
};
const sectionLabel: CSSProperties = {
  fontSize: 12,
  letterSpacing: '0.08em',
  textTransform: 'uppercase',
  color: 'var(--ink-dim)',
  marginBottom: 6,
};
const pill = (active: boolean, disabled?: boolean): CSSProperties => ({
  padding: '7px 14px',
  borderRadius: 999,
  border: `1px solid ${active ? 'var(--accent)' : 'var(--line-btn)'}`,
  background: active ? 'var(--bg-quality-active)' : 'var(--bg-btn)',
  color: active ? 'var(--accent)' : 'var(--ink)',
  fontSize: 13,
  fontWeight: active ? 600 : 500,
  cursor: disabled ? 'not-allowed' : 'pointer',
  opacity: disabled && !active ? 0.5 : 1,
});
const btn: CSSProperties = {
  padding: '7px 12px',
  borderRadius: 8,
  border: '1px solid var(--line-btn)',
  background: 'var(--bg-btn)',
  color: 'var(--ink)',
  fontSize: 13,
  cursor: 'pointer',
};
const input: CSSProperties = {
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid var(--line-btn)',
  background: 'var(--bg-input)',
  color: 'var(--ink)',
  fontSize: 13,
};
const badge = (color: string): CSSProperties => ({
  fontSize: 12,
  fontWeight: 700,
  padding: '1px 6px',
  borderRadius: 4,
  border: `1px solid ${color}`,
  color,
  marginLeft: 6,
  textTransform: 'uppercase',
  letterSpacing: '0.04em',
});

export default function UniversalCaptureCard({ onToast }: UniversalCaptureCardProps) {
  const [status, setStatus] = useState<UniversalSessionStatus | null>(null);
  const [mode, setMode] = useState<UniversalCaptureMode>('focused_window');
  const [method, setMethod] = useState<UniversalCaptureMethod>('wgc');
  const [displays, setDisplays] = useState<CaptureDisplay[]>([]);
  const [monitorId, setMonitorId] = useState<string>('');
  const [autoStop, setAutoStop] = useState(true);
  const [label, setLabel] = useState('');
  const [windows, setWindows] = useState<CapturableWindow[]>([]);
  const [windowsLoading, setWindowsLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [selectedHwnd, setSelectedHwnd] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<CustomGameProfile[]>([]);
  const [bookmarks, setBookmarks] = useState<UniversalBookmark[]>([]);
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const active = Boolean(status?.active);

  const toast = useCallback(
    (message: string, tone: Tone = 'mint') => {
      onToast?.(message, tone);
    },
    [onToast],
  );

  const applyStatus = useCallback((s: UniversalSessionStatus) => {
    setStatus(s);
    if (s.customProfiles) setProfiles(s.customProfiles);
    if (s.active) {
      if (s.bookmarks) setBookmarks(s.bookmarks);
      if (typeof s.elapsedSec === 'number') setElapsed(s.elapsedSec);
      else if (s.startedAt) setElapsed((Date.now() - Date.parse(s.startedAt)) / 1000);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const s = await getUniversalCaptureStatus();
      applyStatus(s);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Universal capture service unavailable');
    }
  }, [applyStatus]);

  const refreshWindows = useCallback(async () => {
    setWindowsLoading(true);
    try {
      const res = await listUniversalWindows();
      setWindows(res.windows ?? []);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not list windows', 'accent');
    } finally {
      setWindowsLoading(false);
    }
  }, [toast]);

  // Poll status: 3s while recording (resyncs the REC clock and catches auto-stop), 5s while idle.
  useEffect(() => {
    void refreshStatus();
    const id = window.setInterval(() => void refreshStatus(), active ? 3000 : 5000);
    return () => window.clearInterval(id);
  }, [refreshStatus, active]);

  // Local tick so the REC clock advances smoothly between polls.
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setElapsed((e) => e + 1), 1000);
    return () => window.clearInterval(id);
  }, [active]);

  useEffect(() => {
    if (mode === 'specific_window' && windows.length === 0) void refreshWindows();
  }, [mode, windows.length, refreshWindows]);

  const filteredWindows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return windows;
    return windows.filter(
      (w) => w.title.toLowerCase().includes(q) || w.processName.toLowerCase().includes(q),
    );
  }, [windows, search]);

  const selectedWindow = useMemo(
    () => windows.find((w) => w.hwnd === selectedHwnd) ?? null,
    [windows, selectedHwnd],
  );

  // The app/game "Remember This" would save: explicit pick > active session target > focused window.
  const rememberCandidate: CapturableWindow | null =
    selectedWindow ?? status?.target ?? windows.find((w) => w.isFocused) ?? null;

  const handleStart = useCallback(async () => {
    if (mode === 'specific_window' && !selectedWindow) {
      toast('Pick a window or app first', 'accent');
      return;
    }
    setBusy(true);
    try {
      const s = await startUniversalCapture({
        mode,
        method,
        hwnd: mode === 'specific_window' ? selectedWindow?.hwnd : undefined,
        processName: mode === 'specific_window' ? selectedWindow?.processName : undefined,
        monitorId: mode === 'display_fullscreen' && monitorId ? monitorId : undefined,
        label: label.trim() || undefined,
        autoStopOnExit: autoStop,
      });
      setBookmarks([]);
      setElapsed(0);
      applyStatus({ ...s, active: s.active ?? true });
      toast(`Recording started${s.target?.processName ? ` · ${prettyName(s.target.processName)}` : ''}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to start recording', 'accent');
    } finally {
      setBusy(false);
    }
  }, [mode, method, selectedWindow, label, autoStop, monitorId, applyStatus, toast]);

  // Full Display: list the monitors OBS can capture so the user picks one explicitly.
  useEffect(() => {
    if (mode !== 'display_fullscreen') return;
    let cancelled = false;
    getCaptureDisplays()
      .then((r) => {
        if (cancelled) return;
        setDisplays(r.displays);
        setMonitorId((cur) => (cur && r.displays.some((d) => d.id === cur) ? cur : r.displays[0]?.id ?? ''));
      })
      .catch(() => !cancelled && setDisplays([]));
    return () => {
      cancelled = true;
    };
  }, [mode]);

  const handleStop = useCallback(async () => {
    setBusy(true);
    try {
      const s = await stopUniversalCapture();
      applyStatus({ ...s, active: false });
      toast(s.savedPath || s.outputPath ? `Session saved → ${s.savedPath ?? s.outputPath}` : 'Session saved');
      setLabel('');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Failed to stop recording', 'accent');
    } finally {
      setBusy(false);
    }
  }, [applyStatus, toast]);

  const dropBookmark = useCallback(
    async (tag?: string) => {
      if (!active) return;
      try {
        const res = await addUniversalBookmark(tag);
        if (res?.bookmark) setBookmarks((prev) => [...prev, res.bookmark]);
        toast(`Bookmark dropped${tag ? ` · ${tag}` : ''}`);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Bookmark failed', 'accent');
      }
    },
    [active, toast],
  );

  // F10 drops a bookmark while the Studio window is focused (the controller hotkey covers in-game).
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F10') {
        e.preventDefault();
        void dropBookmark();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, dropBookmark]);

  const handleRemember = useCallback(async () => {
    if (!rememberCandidate) {
      toast('Pick a window (or start a session) so we know which app to remember', 'accent');
      return;
    }
    try {
      const res = await saveCustomGameProfile({
        processName: rememberCandidate.processName,
        displayName: rememberCandidate.title || prettyName(rememberCandidate.processName),
        captureMethod: method,
        mode: mode === 'display_fullscreen' ? 'display_fullscreen' : 'specific_window',
        autoStopOnExit: autoStop,
      });
      if (res?.profiles) setProfiles(res.profiles);
      toast(`Remembered ${prettyName(rememberCandidate.processName)} (${method.toUpperCase()})`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not save custom game', 'accent');
    }
  }, [rememberCandidate, method, mode, autoStop, toast]);

  const handleDeleteProfile = useCallback(
    async (processName: string) => {
      try {
        const res = await deleteCustomGameProfile(processName);
        setProfiles(res?.profiles ?? ((prev) => prev.filter((p) => p.processName !== processName)));
        toast(`Forgot ${prettyName(processName)}`);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Could not remove custom game', 'accent');
      }
    },
    [toast],
  );

  const applyProfile = useCallback(
    async (p: CustomGameProfile) => {
      setMethod(p.captureMethod);
      if (typeof p.autoStopOnExit === 'boolean') setAutoStop(p.autoStopOnExit);
      if (p.mode === 'display_fullscreen') {
        setMode('display_fullscreen');
        toast(`${p.displayName}: Full Display · ${p.captureMethod.toUpperCase()}`);
        return;
      }
      setMode('specific_window');
      let list = windows;
      try {
        const res = await listUniversalWindows();
        list = res.windows ?? [];
        setWindows(list);
      } catch {
        /* keep cached list */
      }
      const match = list.find((w) => w.processName.toLowerCase() === p.processName.toLowerCase());
      setSelectedHwnd(match?.hwnd ?? null);
      toast(
        match ? `Selected ${p.displayName}` : `${p.displayName} isn't running — launch it, then Refresh`,
        match ? 'mint' : 'accent',
      );
    },
    [windows, toast],
  );

  const modeHint = MODES.find((m) => m.id === mode)?.hint;

  return (
    <section data-wayfinder="universal-capture-card" style={card} aria-label="Universal Capture">
      <style>{`@keyframes zfUcPulse{0%,100%{opacity:1}50%{opacity:.45}}`}</style>

      {/* Header */}
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Universal Capture · Any App or Fullscreen Game</h3>
          <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>
            Manual session recording for anything ZeroFrame doesn&apos;t auto-detect.
          </div>
        </div>
        <span
          role="status"
          aria-live="polite"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '4px 10px',
            borderRadius: 999,
            fontSize: 12,
            fontWeight: 700,
            fontVariantNumeric: 'tabular-nums',
            background: active ? 'rgba(255,94,77,0.15)' : 'var(--bg-btn)',
            border: `1px solid ${active ? 'var(--accent-rec)' : 'var(--line-btn)'}`,
            color: active ? 'var(--accent-rec)' : 'var(--ink-muted)',
            animation: active ? 'zfUcPulse 1.4s ease-in-out infinite' : undefined,
          }}
        >
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: active ? 'var(--accent-rec)' : 'var(--ink-dim)',
            }}
          />
          {active ? `REC ${formatClock(elapsed)}` : 'Standby'}
        </span>
      </header>

      {error && !status && (
        <div style={{ fontSize: 12, color: 'var(--amber)' }}>Capture service unreachable: {error}</div>
      )}
      {status?.lastError && <div style={{ fontSize: 12, color: 'var(--accent-rec)' }}>{status.lastError}</div>}

      {/* Target mode */}
      <div>
        <div style={sectionLabel}>Target</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }} role="radiogroup" aria-label="Capture target">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={mode === m.id}
              disabled={active}
              style={pill(mode === m.id, active)}
              title={m.hint}
              onClick={() => {
                setMode(m.id);
                if (m.id === 'display_fullscreen') setMethod('display');
              }}
            >
              {m.label}
            </button>
          ))}
        </div>
        {modeHint && <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 6 }}>{modeHint}</div>}

        {mode === 'display_fullscreen' && (
          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Display</span>
            {displays.length > 0 ? (
              <select
                style={{ ...input, minWidth: 260 }}
                value={monitorId}
                disabled={active}
                onChange={(e) => setMonitorId(e.target.value)}
                aria-label="Display to record"
              >
                {displays.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            ) : (
              <span style={{ fontSize: 12, color: 'var(--ink-dim)' }}>
                Connect OBS to list displays (primary display is used by default)
              </span>
            )}
          </div>
        )}

        {mode === 'specific_window' && (
          <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                style={{ ...input, flex: 1 }}
                placeholder="Search windows or .exe…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                disabled={active}
              />
              <button type="button" style={btn} onClick={() => void refreshWindows()} disabled={windowsLoading}>
                {windowsLoading ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
            <div
              role="listbox"
              aria-label="Live windows"
              style={{
                maxHeight: 200,
                overflowY: 'auto',
                border: '1px solid var(--line)',
                borderRadius: 8,
                background: 'var(--bg-input)',
              }}
            >
              {filteredWindows.length === 0 && (
                <div style={{ padding: 10, fontSize: 12, color: 'var(--ink-dim)' }}>
                  {windowsLoading ? 'Scanning windows…' : 'No matching windows. Launch the app, then Refresh.'}
                </div>
              )}
              {filteredWindows.map((w) => {
                const selected = w.hwnd === selectedHwnd;
                return (
                  <div
                    key={w.hwnd}
                    role="option"
                    aria-selected={selected}
                    tabIndex={0}
                    onClick={() => !active && setSelectedHwnd(w.hwnd)}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && !active) {
                        e.preventDefault();
                        setSelectedHwnd(w.hwnd);
                      }
                    }}
                    style={{
                      padding: '8px 10px',
                      fontSize: 13,
                      cursor: active ? 'default' : 'pointer',
                      background: selected ? 'var(--bg-selected)' : 'transparent',
                      borderLeft: `3px solid ${selected ? 'var(--accent)' : 'transparent'}`,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                    }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {w.title || prettyName(w.processName)}
                      <span style={{ color: 'var(--ink-dim)', marginLeft: 6, fontSize: 12 }}>{w.processName}</span>
                    </span>
                    <span style={{ flexShrink: 0 }}>
                      {w.isFullscreen && <span style={badge('var(--accent)')}>Fullscreen</span>}
                      {w.isBorderless && <span style={badge('var(--mint)')}>Borderless</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Capture method */}
      <div>
        <div style={sectionLabel}>Capture Method</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }} role="radiogroup" aria-label="Capture method">
          {METHODS.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={method === m.id}
              disabled={active}
              style={pill(method === m.id, active)}
              onClick={() => setMethod(m.id)}
            >
              {m.label}
            </button>
          ))}
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, marginLeft: 4 }}>
            <input
              type="checkbox"
              checked={autoStop}
              disabled={active}
              onChange={(e) => setAutoStop(e.target.checked)}
            />
            Auto-stop when app/game closes
          </label>
        </div>
      </div>

      {/* Primary action row */}
      {!active ? (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            style={{ ...input, flex: 1, minWidth: 180 }}
            placeholder="Session label (optional)"
            value={label}
            maxLength={80}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy) void handleStart();
            }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleStart()}
            style={{
              ...btn,
              border: 'none',
              padding: '9px 18px',
              fontWeight: 700,
              background: 'linear-gradient(90deg, var(--accent), var(--accent-rec))',
              color: 'var(--ink-on-accent)',
              opacity: busy ? 0.6 : 1,
            }}
          >
            {busy ? 'Starting…' : '● Start Session Recording'}
          </button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStop()}
              style={{
                ...btn,
                fontWeight: 700,
                padding: '9px 18px',
                border: '1px solid var(--accent-rec)',
                color: 'var(--accent-rec)',
                opacity: busy ? 0.6 : 1,
              }}
            >
              {busy ? 'Saving…' : '■ Stop & Save Session'}
            </button>
            <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              Drop Bookmark (<kbd>F10</kbd>):
            </span>
            {QUICK_BOOKMARKS.map((tag) => (
              <button key={tag} type="button" style={btn} onClick={() => void dropBookmark(tag)}>
                {tag}
              </button>
            ))}
          </div>
          {status?.target && (
            <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              Recording {status.target.title || prettyName(status.target.processName)} ·{' '}
              {(status.method ?? method).toUpperCase()}
              {status.label ? ` · “${status.label}”` : ''}
            </div>
          )}
          {bookmarks.length > 0 && (
            <ul
              style={{
                listStyle: 'none',
                margin: 0,
                padding: 0,
                maxHeight: 140,
                overflowY: 'auto',
                fontSize: 13,
                border: '1px solid var(--line)',
                borderRadius: 8,
              }}
            >
              {bookmarks.map((b) => (
                <li
                  key={b.id}
                  style={{ padding: '6px 10px', display: 'flex', gap: 10, borderBottom: '1px solid var(--line-sep)' }}
                >
                  <span style={{ fontVariantNumeric: 'tabular-nums', color: 'var(--accent)' }}>
                    {formatClock(b.offsetSec)}
                  </span>
                  <span>{b.label || 'Bookmark'}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Saved custom games */}
      <div>
        <div style={{ ...sectionLabel, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>Saved Custom Games</span>
          <button
            type="button"
            style={{ ...btn, fontSize: 12, padding: '4px 10px', textTransform: 'none', letterSpacing: 0 }}
            onClick={() => void handleRemember()}
            disabled={!rememberCandidate}
            title={
              rememberCandidate
                ? `Save ${rememberCandidate.processName} with ${method.toUpperCase()}`
                : 'Pick a window first'
            }
          >
            ★ Remember This App/Game
          </button>
        </div>
        {profiles.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--ink-dim)' }}>
            No custom games yet — pick a window and hit “Remember This App/Game” for 1-click setup next time.
          </div>
        ) : (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {profiles.map((p) => (
              <span
                key={p.processName}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  borderRadius: 999,
                  border: '1px solid var(--line-btn)',
                  background: 'var(--bg-btn)',
                  fontSize: 12,
                  overflow: 'hidden',
                }}
              >
                <button
                  type="button"
                  disabled={active}
                  onClick={() => void applyProfile(p)}
                  title={`${p.processName} · ${p.captureMethod.toUpperCase()}`}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--ink)',
                    padding: '5px 4px 5px 10px',
                    cursor: active ? 'not-allowed' : 'pointer',
                    fontSize: 12,
                  }}
                >
                  {p.displayName || prettyName(p.processName)}
                  <span style={{ color: 'var(--ink-dim)', marginLeft: 6 }}>{p.captureMethod.toUpperCase()}</span>
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${p.displayName || p.processName}`}
                  onClick={() => void handleDeleteProfile(p.processName)}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: 'var(--ink-dim)',
                    padding: '5px 10px 5px 6px',
                    cursor: 'pointer',
                    fontSize: 12,
                  }}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
