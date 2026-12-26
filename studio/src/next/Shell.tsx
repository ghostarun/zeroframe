/** Frame of the app: backdrop, top bar, recorder menu, look panel, and the page itself. */
import { Suspense, useEffect, useState } from 'react';
import { api } from '../api';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { RecordingSafetyBanner } from '../components/RecordingSafetyBanner';
import type { StudioTab } from '../types';
import { lazyPage } from '../utils/lazyPage';
import { useStudio } from '../state/studioState';
import { Backdrop, backdropStill, LookPanel } from './look';
import { matchThumb, newestFirst } from './lib';
import { useReel } from './reel/model';
import { SquadPage } from './SquadPage';
import { useNotesSync } from './review/review';
import { useShelf, useShelfSync } from './shelf';
import { useFpsTodo } from './fps/todo';
import { Dialog } from './settings/parts';
import { Btn, Icon, IconBtn, Item, Pop } from './ui';

const HomePage = lazyPage(() => import('./home/HomePage'));
const MatchesPage = lazyPage(() => import('./matches/MatchesPage'));
const MatchPage = lazyPage(() => import('./match/MatchPage'));
const ClipsPage = lazyPage(() => import('./clips/ClipsPage'));
const FpsPage = lazyPage(() => import('./fps/FpsPage'));
const ReelPage = lazyPage(() => import('./reel/ReelPage'));
const SettingsPage = lazyPage(() => import('./settings/SettingsPage'));
const UniversalCaptureCard = lazyPage(() => import('../components/UniversalCaptureCard'));

const MODE_TEXT: Record<string, string> = {
  full_match: 'Records every match from start to end.',
  session_continuous: 'Records the whole time a game is open.',
  competitive_replay: 'Only saves a clip when you press the clip key.',
};

/** What the recorder does now, and everything you can tell it to do. */
function Recorder({ onAnyApp }: { onAnyApp: () => void }) {
  const s = useStudio();
  const { settings, headline, backend, obsConnected, engineLost, notify, notifyError, livePreflight } = s;
  const [busy, setBusy] = useState(false);
  const recording = Boolean(backend?.recordingActive && obsConnected);
  const tone = engineLost ? 'bad' : headline?.tone === 'recording' ? 'rec' : headline?.tone === 'problem' ? 'bad' : headline?.tone === 'waiting' ? 'ok' : '';
  const act = async (work: () => Promise<unknown>, ok: string | null, fail: string) => {
    setBusy(true);
    try {
      await work();
      if (ok) notify(ok, 'mint');
      await s.refreshSystem();
    } catch (err) {
      notifyError(err, fail);
    } finally {
      setBusy(false);
    }
  };
  const phone = Boolean(settings?.queueAlertsEnabled && settings.queueAlertNtfyUrlSet && (settings.queueAlertNtfyEnabled ?? true));
  const discord = Boolean(settings?.queueAlertsEnabled && settings.queueAlertDiscordWebhookSet && (settings.queueAlertDiscordEnabled ?? true));
  const alerts = !settings?.queueAlertNtfyUrlSet && !settings?.queueAlertDiscordWebhookSet ? 'Not set up' : s.alertsMuted ? 'Muted' : [phone && 'Phone', discord && 'Discord'].filter(Boolean).join(' and ') || 'Off';
  const live = s.isStreamingLive;
  return (
    <Pop
      label="Recorder"
      width="24rem"
      button={(open, toggle) => (
        <Btn size="sm" onClick={toggle} aria-expanded={open} aria-haspopup="dialog" title={headline?.text ?? 'Asking ZeroFrame what it is doing right now.'}>
          <i className={`led ${tone}`} />
          {headline?.label ?? 'Checking…'}
          {live && <span className="ac">Live</span>}
        </Btn>
      )}
    >
      {(close) => (
        <>
          <p className="ph1"><b>{headline?.text ?? 'Asking ZeroFrame what it is doing right now.'}</b></p>
          {!engineLost && s.captureMode && <p className="ph1 dim" style={{ paddingTop: 0 }}>{MODE_TEXT[s.captureMode]} {obsConnected ? `OBS is connected, ${s.videoSettings.outputHeight}p at ${s.videoSettings.fps} pictures per second.` : 'OBS is not connected.'}</p>}
          {!obsConnected && !engineLost && <Item onClick={() => { close(); void s.reconnectObs(); }}>Connect to OBS again</Item>}
          <Item disabled={busy || !obsConnected} right={<kbd>{settings?.hotkeyClip || 'F8'}</kbd>} onClick={() => { close(); void s.workspaceProps.onSaveReplay(); }}>Save a clip of what just happened</Item>
          <Item disabled={busy || !recording} right={<kbd>{settings?.hotkeyBookmark || 'F10'}</kbd>} onClick={() => void act(() => api.createBookmark(), 'Bookmark set.', 'The bookmark could not be set.').then(close)}>Bookmark this moment</Item>
          <Item disabled={!obsConnected} right={<kbd>{settings?.hotkeyRecord || 'F9'}</kbd>} onClick={() => { close(); onAnyApp(); }}>Record any app or screen</Item>
          <Item disabled={busy || !obsConnected} onClick={() => void act(() => (live ? api.stopStream() : api.startStream({ target: settings?.streamTarget ?? 'twitch' })), live ? 'Your stream has ended.' : 'You are live.', live ? 'The stream could not be stopped.' : 'The stream could not be started.').then(close)}>{live ? 'End the stream' : 'Go live'}</Item>
          <Item right={<span className="dim">{alerts}</span>} onClick={() => { close(); s.setSessionAlertsOpen(true); }}>Match found alerts</Item>
          <Item right={livePreflight && !livePreflight.overallReady ? <span className="ac">Not finished</span> : undefined} onClick={() => { close(); s.setWayfinderOpen(true); }}>Setup guide</Item>
          <Item onClick={() => { close(); s.openSettingsSection('rec'); }}>Recording settings</Item>
        </>
      )}
    </Pop>
  );
}

/** The window of the app has no Windows title bar: these are its buttons. The app window itself acts on data-wc. */
function WindowButtons() {
  if (!(window as { zfWindow?: boolean }).zfWindow) return null;
  return (
    <div className="wcs">
      <button type="button" data-wc="min" title="Minimise" aria-label="Minimise"><svg viewBox="0 0 10 10"><path d="M0 5h10" /></svg></button>
      <button type="button" data-wc="max" title="Maximise or restore (F11 for full screen)" aria-label="Maximise or restore">
        <svg className="up" viewBox="0 0 10 10"><path d="M.5.5h9v9h-9z" /></svg>
        <svg className="down" viewBox="0 0 10 10"><path d="M.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2" /></svg>
      </button>
      <button type="button" data-wc="close" title="Close the window. ZeroFrame keeps running." aria-label="Close the window"><svg viewBox="0 0 10 10"><path d="M0 0l10 10M10 0 0 10" /></svg></button>
    </div>
  );
}

const PAGES: ReadonlyArray<readonly [StudioTab, string]> = [
  ['home', 'Home'], ['matches', 'Matches'], ['library', 'Clips'], ['fps', 'FPS'], ['reels', 'Reel'], ['squad', 'Squad'],
];

export function Shell() {
  const s = useStudio();
  const { tab, setTab, engineLost } = s;
  const shelf = useShelf();
  const reel = useReel();
  useShelfSync();
  useNotesSync();
  const fpsTodo = useFpsTodo();
  const [look, setLook] = useState(false);
  const [anyApp, setAnyApp] = useState(false);
  const notReady = Boolean(s.livePreflight && !s.livePreflight.overallReady);
  const kick = s.inactivityCountdown?.active ? s.inactivityCountdown.kickEpoch - s.inactivityNowSec : 0;
  useEffect(() => {
    if (!look) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      setLook(false);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [look]);
  // Behind every page: the newest match, until a page shows something else.
  const newest = newestFirst(s.matches).find((m) => m.clips.length);
  const picture = newest ? matchThumb(newest, 640) : null;
  useEffect(() => {
    if (tab !== 'sessions') backdropStill(picture);
  }, [tab, picture]);
  const count: Partial<Record<StudioTab, string | number>> = {
    matches: shelf.loaded && shelf.fresh.length ? `${shelf.fresh.length} new` : undefined,
    fps: fpsTodo || undefined,
    reels: reel.pieces.length || undefined,
  };
  const page = tab === 'home' ? <HomePage /> : tab === 'matches' ? <MatchesPage /> : tab === 'sessions' ? <MatchPage /> : tab === 'library' ? <ClipsPage /> : tab === 'fps' ? <FpsPage /> : tab === 'reels' ? <ReelPage /> : tab === 'settings' ? <SettingsPage onLook={() => setLook(true)} onAnyApp={() => setAnyApp(true)} /> : null;
  return (
    <>
      <div className={`zn ${look ? 'lkon' : ''}`}>
        <Backdrop calm={s.previewsPaused} />
        <header className="hd">
          <button type="button" className="logo" onClick={() => setTab('home')}>ZeroFrame</button>
          <nav aria-label="Pages">
            {PAGES.map(([id, name]) => (
              <button
                key={id}
                type="button"
                data-wayfinder={`tab-${id}`}
                className={tab === id || (tab === 'sessions' && id === 'matches') ? 'on' : ''}
                aria-current={tab === id ? 'page' : undefined}
                onClick={() => setTab(id)}
              >
                {name}
                {count[id] && <sup>{count[id]}</sup>}
              </button>
            ))}
          </nav>
          <div className="hr">
            {kick > 0 && <b className="loss" role="alert" title="Overwatch 2 removes you from the match when this reaches 0">Move! Out in {kick} s</b>}
            {s.health?.libraryReadOnly && <span className="dim wide" title="It only reads your recordings and never changes or deletes a video file">Test version</span>}
            {s.updateInfo?.updateAvailable && <Btn size="sm" kind="primary" onClick={() => s.openSettingsSection('app')}>Update to {s.updateInfo.latestVersion}</Btn>}
            {notReady && <Btn size="sm" onClick={() => s.setWayfinderOpen(true)}>Finish setup</Btn>}
            <Recorder onAnyApp={() => setAnyApp(true)} />
            <Btn size="sm" onClick={() => s.setPaletteOpen(true)} title="Find a match, a clip or a setting (Ctrl+K)" aria-label="Find"><Icon n="find" /><span className="wide">Find</span><kbd className="wide">Ctrl K</kbd></Btn>
            <IconBtn n="file" label={s.exportProgress ? 'Exports, one is running' : 'Exports and files'} on={Boolean(s.exportProgress)} onClick={() => s.setExportsOpen(true)} />
            <IconBtn n="look" label="Look" on={look} onClick={() => setLook((v) => !v)} />
            <IconBtn n="gear" label="Settings" data-wayfinder="tab-settings" on={tab === 'settings'} onClick={() => setTab('settings')} />
          </div>
          <WindowButtons />
        </header>
        <RecordingSafetyBanner safety={s.status?.recordingSafety} headline={s.headline ?? null} engineLost={engineLost} onOpenSetup={() => s.setWayfinderOpen(true)} />
        <main className="zn-page">
          <ErrorBoundary name="Page" key={tab}>
            <Suspense fallback={<div className="pg"><div className="top dim">{engineLost ? 'ZeroFrame does not answer. It restarts by itself.' : 'Loading…'}</div></div>}>{page}</Suspense>
          </ErrorBoundary>
          {tab === 'squad' && <div className="zf-old"><SquadPage /></div>}
        </main>
        {look && <LookPanel onClose={() => setLook(false)} />}
      </div>
      {anyApp && (
        <Dialog title="Record any app or screen" hint="For games and apps ZeroFrame does not know. You start and stop the recording yourself." width="46rem" onClose={() => setAnyApp(false)}>
          <Suspense fallback={<p className="se-note">Loading…</p>}>
            <UniversalCaptureCard onToast={(m, t) => s.notify(m, t === 'accent' ? 'error' : 'mint')} obsConnected={s.obsConnected} bookmarkKey={s.health?.channel === 'canary' ? '' : (s.settings?.hotkeyBookmark ?? 'Ctrl+F10')} />
          </Suspense>
        </Dialog>
      )}
    </>
  );
}