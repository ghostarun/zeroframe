import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { comboFromEvent } from '../next/settings/keys';
import { State } from '../next/settings/parts';
import { Btn, Row, Seg, Select, SwitchRow } from '../next/ui';

type Tone = 'mint' | 'accent';

export interface UniversalCaptureCardProps {
  onToast?: (message: string, tone?: Tone) => void;
  /** False while OBS is closed: then nothing records, even if a session is still open. */
  obsConnected?: boolean;
  /** The configured bookmark shortcut; empty when it is switched off. */
  bookmarkKey?: string;
}

const MODES: { id: UniversalCaptureMode; label: string; hint: string }[] = [
  { id: 'focused_window', label: 'The window in front', hint: 'Press Start, then switch to your app. The window in front after 5 seconds is recorded.' },
  { id: 'specific_window', label: 'Choose an app', hint: 'Records only that app, from the list below.' },
  { id: 'display_fullscreen', label: 'The whole screen', hint: 'For games that run in real fullscreen. Everything on the screen is recorded.' },
];

const METHODS: { id: UniversalCaptureMethod; label: string }[] = [
  { id: 'wgc', label: 'Only the window' },
  { id: 'display', label: 'The whole screen' },
];
const methodName = (m: UniversalCaptureMethod): string => (m === 'display' ? 'Whole screen' : 'App window');

/** Seconds to switch to the app before "Focused Window" takes the window in front. */
const FOCUS_COUNTDOWN_SEC = 5;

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

export default function UniversalCaptureCard({ onToast, obsConnected, bookmarkKey = '' }: UniversalCaptureCardProps) {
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
  const [startError, setStartError] = useState<string | null>(null);
  /** Seconds left before the window in front is recorded; null = no countdown running. */
  const [countdown, setCountdown] = useState<number | null>(null);

  const active = Boolean(status?.active);
  // REC is shown only when OBS really records, not merely because a session exists.
  const obsGone = obsConnected === false;
  const recording = active && status?.recording === true && !obsGone;
  const locked = active || countdown !== null;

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
      setError(err instanceof Error ? err.message : 'This is not available right now.');
    }
  }, [applyStatus]);

  const refreshWindows = useCallback(async () => {
    setWindowsLoading(true);
    try {
      const res = await listUniversalWindows();
      setWindows(res.windows ?? []);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The list of open windows could not be loaded.', 'accent');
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
    if (!recording) return;
    const id = window.setInterval(() => setElapsed((e) => e + 1), 1000);
    return () => window.clearInterval(id);
  }, [recording]);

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

  const startNow = useCallback(async () => {
    setBusy(true);
    setStartError(null);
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
      applyStatus(s);
      if (s.recording) toast(`Recording started${s.label ? ` · ${s.label}` : ''}`);
      else setStartError('OBS is not recording.');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'The recording could not be started.';
      // Also kept on the card: after a countdown the user is in another app and would miss the toast.
      setStartError(message);
      toast(message, 'accent');
    } finally {
      setBusy(false);
    }
  }, [mode, method, selectedWindow, label, autoStop, monitorId, applyStatus, toast]);

  // The countdown must survive re-renders, so it reads the newest start function from a ref.
  const startNowRef = useRef(startNow);
  useEffect(() => {
    startNowRef.current = startNow;
  }, [startNow]);

  const handleStart = useCallback(() => {
    if (mode === 'specific_window' && !selectedWindow) {
      toast('Choose a window or app first', 'accent');
      return;
    }
    if (mode === 'focused_window') {
      // Pressing Start puts ZeroFrame in front, so give the user time to switch to the app.
      setStartError(null);
      setCountdown(FOCUS_COUNTDOWN_SEC);
      return;
    }
    void startNow();
  }, [mode, selectedWindow, startNow, toast]);

  useEffect(() => {
    if (countdown === null) return;
    const id = window.setTimeout(() => {
      if (countdown > 1) {
        setCountdown(countdown - 1);
        return;
      }
      setCountdown(null);
      void startNowRef.current();
    }, 1000);
    return () => window.clearTimeout(id);
  }, [countdown]);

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
      const { summary } = await stopUniversalCapture();
      setStatus((cur) => (cur ? { ...cur, active: false, recording: false } : cur));
      if (!summary.recorded) toast('Nothing was recorded.', 'accent');
      else toast(summary.savedFile ? `Saved ${summary.savedFile}` : 'Recording stopped. Look for it in your library.');
      setLabel('');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The recording could not be stopped.', 'accent');
    } finally {
      setBusy(false);
    }
  }, [toast]);

  const dropBookmark = useCallback(
    async (tag?: string) => {
      if (!active) return;
      try {
        const res = await addUniversalBookmark(tag);
        if (res?.bookmark) setBookmarks((prev) => [...prev, res.bookmark]);
        toast(`Bookmark set${tag ? ` · ${tag}` : ''}`);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'The bookmark could not be set.', 'accent');
      }
    },
    [active, toast],
  );

  // The bookmark key also works in a normal browser window. In the desktop app the global shortcut gets it first.
  useEffect(() => {
    if (!active || !bookmarkKey) return;
    const onKey = (e: KeyboardEvent) => {
      if (comboFromEvent(e) === bookmarkKey) {
        e.preventDefault();
        void dropBookmark();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, bookmarkKey, dropBookmark]);

  const handleRemember = useCallback(async () => {
    if (!rememberCandidate) {
      toast('Choose a window first, so ZeroFrame knows which app to remember.', 'accent');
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
      toast(`Remembered ${prettyName(rememberCandidate.processName)} (${methodName(method)})`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'The app could not be saved.', 'accent');
    }
  }, [rememberCandidate, method, mode, autoStop, toast]);

  const handleDeleteProfile = useCallback(
    async (processName: string) => {
      try {
        const res = await deleteCustomGameProfile(processName);
        setProfiles(res?.profiles ?? ((prev) => prev.filter((p) => p.processName !== processName)));
        toast(`Forgot ${prettyName(processName)}`);
      } catch (err) {
        toast(err instanceof Error ? err.message : 'The app could not be removed.', 'accent');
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
        toast(`${p.displayName}: the whole screen`);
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
        match ? `Selected ${p.displayName}` : `${p.displayName} is not running. Start it, then press Refresh.`,
        match ? 'mint' : 'accent',
      );
    },
    [windows, toast],
  );

  const modeHint = MODES.find((m) => m.id === mode)?.hint;

  return (
    <section data-wayfinder="universal-capture-card" aria-label="Record any app or screen">
      <div className="row wrap" role="status" aria-live="polite">
        <State tone={recording ? 'rec' : active && !obsGone ? 'on' : ''}>{recording ? `Recording ${formatClock(elapsed)}` : active && !obsGone ? 'Starting…' : 'Not recording'}</State>
        {status && recording && (status.targetTitle || status.label) && <span className="dim">{status.targetTitle || status.label}, {methodName(status.captureMethod ?? method).toLowerCase()}</span>}
      </div>
      {active && obsGone && <p className="se-err" role="alert">OBS is closed, so nothing is being recorded right now. Press Stop, start OBS and begin again.</p>}
      {startError && !active && <p className="se-err" role="alert">{startError}</p>}
      {error && !status && <p className="se-err" role="alert">The state could not be loaded. {error}</p>}
      {status?.lastError && <p className="se-err" role="alert">{status.lastError}</p>}

      {active ? (
        <>
          <div className="row wrap" style={{ paddingTop: '1rem' }}>
            <Btn kind="primary" disabled={busy} onClick={() => void handleStop()}>{busy ? 'Saving…' : 'Stop and save'}</Btn>
          </div>
          <div className="se-sub">
            <h3>Set a bookmark{bookmarkKey && <> <kbd>{bookmarkKey}</kbd></>}</h3>
            <div className="row wrap">{QUICK_BOOKMARKS.map((tag) => <Btn key={tag} size="sm" onClick={() => void dropBookmark(tag)}>{tag}</Btn>)}</div>
            {bookmarks.length > 0 && (
              <ul className="se-list se-fold" style={{ maxHeight: '11rem' }}>
                {bookmarks.map((b) => <li key={b.id}><span>{b.label || 'Bookmark'}</span><span className="ac">{formatClock(b.offsetSec)}</span></li>)}
              </ul>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="se-sub">
            <h3>What to record</h3>
            <Seg label="What to record" value={mode} disabled={locked} options={MODES.map((m) => [m.id, m.label] as const)} onChange={(id) => { setMode(id); if (id === 'display_fullscreen') setMethod('display'); }} />
            {modeHint && <p className="dim" style={{ paddingTop: '.5rem' }}>{modeHint}</p>}
          </div>
          {mode === 'display_fullscreen' && (
            <Row label="Screen" hint={displays.length ? undefined : 'Start OBS to see your screens. Without a choice, the main screen is recorded.'}>
              {displays.length > 0 && <Select label="Screen to record" value={monitorId} options={displays.map((d) => [d.id, d.name] as const)} onChange={setMonitorId} />}
            </Row>
          )}
          {mode === 'specific_window' && (
            <>
              <div className="row" style={{ paddingTop: '.7rem' }}>
                <input type="search" className="se-field" placeholder="Search the open windows" aria-label="Search the open windows" value={search} disabled={locked} onChange={(e) => setSearch(e.target.value)} />
                <Btn size="sm" onClick={() => void refreshWindows()} disabled={windowsLoading}>{windowsLoading ? 'Refreshing…' : 'Refresh'}</Btn>
              </div>
              <div className="se-apps" role="listbox" aria-label="Open windows">
                {filteredWindows.length === 0 && <p className="dim" style={{ padding: '.6rem .7rem' }}>{windowsLoading ? 'Looking for open windows…' : 'Nothing found. Start the app, then press Refresh.'}</p>}
                {filteredWindows.map((w) => (
                  <button key={w.hwnd} type="button" role="option" aria-selected={w.hwnd === selectedHwnd} className={w.hwnd === selectedHwnd ? 'on' : ''} disabled={locked} onClick={() => setSelectedHwnd(w.hwnd)}>
                    <span>{w.title || prettyName(w.processName)}</span>
                    <span className="dim">{w.processName}{w.isFullscreen ? ', fullscreen' : w.isBorderless ? ', borderless' : ''}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          <Row label="How to record it" hint="Take the whole screen for games in real fullscreen">
            <Seg label="How to record it" value={method} disabled={locked} options={METHODS.map((m) => [m.id, m.label] as const)} onChange={setMethod} />
          </Row>
          <SwitchRow label="Stop by itself when the app closes" on={autoStop} disabled={locked} onChange={setAutoStop} />
          <div className="row" style={{ paddingTop: '1rem' }}>
            <input type="text" className="se-field" placeholder="Name of the recording (optional)" aria-label="Name of the recording" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !busy && countdown === null) handleStart(); }} />
            {countdown !== null && <b role="status" className="ac">Switch to your app now: {countdown}</b>}
            <Btn kind={countdown === null ? 'primary' : undefined} disabled={busy} onClick={() => (countdown === null ? handleStart() : setCountdown(null))}>{busy ? 'Starting…' : countdown !== null ? 'Cancel' : 'Start recording'}</Btn>
          </div>
        </>
      )}

      <div className="se-sub">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h3>Apps ZeroFrame remembers</h3>
          <Btn size="sm" onClick={() => void handleRemember()} disabled={!rememberCandidate} title={rememberCandidate ? `Save ${rememberCandidate.processName} (${methodName(method)})` : 'Choose a window first'}>Remember this app</Btn>
        </div>
        {profiles.length === 0 ? <p className="dim" style={{ paddingTop: '.4rem' }}>None yet. Choose a window and press “Remember this app”. Next time one click is enough.</p> : (
          <div className="row wrap" style={{ paddingTop: '.6rem' }}>
            {profiles.map((p) => (
              <span key={p.processName} className="se-chip">
                <button type="button" disabled={locked} onClick={() => void applyProfile(p)} title={`${p.processName}, ${methodName(p.captureMethod).toLowerCase()}`}>{p.displayName || prettyName(p.processName)}<span className="dim">{methodName(p.captureMethod)}</span></button>
                <button type="button" aria-label={`Forget ${p.displayName || p.processName}`} title="Forget it" onClick={() => void handleDeleteProfile(p.processName)}>×</button>
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
