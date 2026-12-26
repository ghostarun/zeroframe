/** The streaming tools: going live, the overlay in OBS, screen and score, the phone as a remote. Only loaded while they are switched on. */
import { useCallback, useEffect, useState } from 'react';
import { api, fetchFromEngine } from '../api';
import type { ConfirmRequest } from '../components/ConfirmDialog';
import { Cols, Dialog, errorText, Panel, S, State, Sw } from '../next/settings/parts';
import { Btn, Pop, Row, Select } from '../next/ui';
import type { CaptureStatus, ZeroFrameSettings } from '../types';

interface StreamMacro {
  id: string;
  name: string;
  shortLabel: string;
  description: string;
  accent: string;
}

interface StreamState {
  activeScene: 'starting' | 'live_gameplay' | 'brb' | 'ending';
  theme: 'astra_crimson' | 'obsidian_minimal' | 'cyber_mint' | 'ember_gold';
  gameTitle: string;
  streamTitle?: string;
  wins: number;
  losses: number;
  clipsSaved: number;
  connectedClients: number;
  macros: StreamMacro[];
}

interface LanDeckStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  tokenActive: boolean;
  tokenHint: string | null;
  recommendedUrl: string | null;
  qrDataUrl: string | null;
}

const SCENES: ReadonlyArray<{ id: StreamState['activeScene']; label: string; hint: string }> = [
  { id: 'starting', label: 'Starting soon', hint: 'While viewers join' },
  { id: 'live_gameplay', label: 'Live', hint: 'Your game with score and alerts on top' },
  { id: 'brb', label: 'Be right back', hint: 'When you take a break' },
  { id: 'ending', label: 'Stream ending', hint: 'Goodbye, with your score of today' },
];

const THEMES: ReadonlyArray<{ id: StreamState['theme']; label: string; color: string }> = [
  { id: 'astra_crimson', label: 'Coral', color: '#ff6b4a' },
  { id: 'obsidian_minimal', label: 'White', color: '#e2e8f0' },
  { id: 'cyber_mint', label: 'Mint', color: '#34d399' },
  { id: 'ember_gold', label: 'Gold', color: '#facc15' },
];

type Say = { text: string; tone: 'ok' | 'err' } | null;

export interface StreamExtensionPanelProps {
  settings: ZeroFrameSettings | null;
  askConfirm: (request: ConfirmRequest) => Promise<boolean>;
}

export default function StreamExtensionPanel({ settings, askConfirm }: StreamExtensionPanelProps) {
  const [state, setState] = useState<StreamState | null>(null);
  const [deck, setDeck] = useState<LanDeckStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState(false);
  const [say, setSay] = useState<Say>(null);
  const [guide, setGuide] = useState(false);
  const [capture, setCapture] = useState<CaptureStatus | null>(null);
  const [air, setAir] = useState<'live' | 'both' | null>(null);
  const [airSay, setAirSay] = useState<Say>(null);
  const [drafts, setDrafts] = useState<{ streamTitle?: string; gameTitle?: string }>({});

  const refresh = useCallback(async () => {
    try {
      const [sRes, dRes] = await Promise.all([
        fetch('/api/stream/state').then((r) => r.json()),
        fetch('/api/stream/lan-deck/status').then((r) => r.json()),
      ]);
      if (sRes?.state) setState(sRes.state);
      if (dRes?.lanDeck) setDeck(dRes.lanDeck);
      setFailed(!sRes?.state || !dRes?.lanDeck);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    let es: EventSource | null = null;
    try {
      es = new EventSource('/api/stream/events');
      const onState = (ev: MessageEvent) => {
        try {
          const env = JSON.parse(ev.data) as Record<string, any>;
          const payload = (env?.data ?? env) as Record<string, any>;
          const next = (payload?.state ?? (typeof payload?.wins === 'number' ? payload : null)) as StreamState | null;
          if (next) setState(next);
        } catch {
          // ignore malformed SSE frame
        }
      };
      es.addEventListener('state', onState);
      es.addEventListener('snapshot', onState);
    } catch {
      // EventSource unavailable in non-browser environment
    }
    return () => es?.close();
  }, [refresh]);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const s = await api.getStatus();
        if (alive) setCapture({ ...s.backend, obsStats: s.obsStats ?? s.backend.obsStats ?? null });
      } catch {
        if (alive) setCapture(null);
      }
    };
    void poll();
    const t = setInterval(() => void poll(), 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  useEffect(() => {
    if (airSay?.tone !== 'ok') return;
    const t = setTimeout(() => setAirSay(null), 5000);
    return () => clearTimeout(t);
  }, [airSay]);

  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetchFromEngine(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  };
  const post = (url: string, body?: unknown) => call('POST', url, body);
  /** Runs one action and says under the buttons how it went. */
  const act = async (work: () => Promise<{ state?: StreamState; lanDeck?: LanDeckStatus; sceneName?: string } | undefined>, fail: string, ok?: string | ((res: { sceneName?: string } | undefined) => string)) => {
    try {
      const res = await work();
      if (res?.state) setState(res.state);
      if (res?.lanDeck) setDeck(res.lanDeck);
      setSay(ok ? { text: typeof ok === 'string' ? ok : ok(res), tone: 'ok' } : null);
      return true;
    } catch (err) {
      setSay({ text: errorText(err, fail), tone: 'err' });
      return false;
    }
  };
  const patch = (body: unknown, fail: string, ok?: string) => act(() => call('PATCH', '/api/stream/state', body), fail, ok);

  const live = Boolean(capture?.streamingActive);
  const recording = Boolean(capture?.recordingActive);
  const both = live && recording;
  const obsOk = Boolean(capture?.connected);
  const stats = capture?.obsStats;

  const goLive = async () => {
    if (!(await askConfirm(live ? { title: 'End the stream?', message: 'Your viewers see that the stream is over.', confirmLabel: 'End the stream', danger: true } : { title: 'Go live now?', message: 'Your stream starts right away, with what OBS shows now.', confirmLabel: 'Go live' }))) return;
    setAir('live');
    setAirSay(null);
    try {
      const res = live ? await api.stopStream() : await api.startStream({ target: settings?.streamTarget ?? 'twitch' });
      setCapture((prev) => ({ ...(prev as CaptureStatus), ...res.status, obsStats: prev?.obsStats ?? null }));
    } catch (err) {
      setAirSay({ text: errorText(err, 'OBS did not start or stop the stream. Check OBS and try again.'), tone: 'err' });
    } finally {
      setAir(null);
    }
  };
  const goBoth = async () => {
    if (!(await askConfirm(both ? { title: 'End the stream and the recording?', message: 'Both stop now. The recording is saved.', confirmLabel: 'End both', danger: true } : { title: 'Go live and record?', message: 'Your stream and a recording start right away.', confirmLabel: 'Go live and record' }))) return;
    setAir('both');
    setAirSay(null);
    try {
      const res = await post(`/api/capture/stream-and-record/${both ? 'stop' : 'start'}`);
      if (res?.status) setCapture((prev) => ({ ...(prev as CaptureStatus), ...res.status, obsStats: prev?.obsStats ?? null }));
      setAirSay({ text: both ? 'The stream and the recording have ended.' : 'You are live and recording.', tone: 'ok' });
    } catch (err) {
      setAirSay({ text: errorText(err, 'That did not work. Check OBS and try again.'), tone: 'err' });
    } finally {
      setAir(null);
    }
  };
  const addOverlay = async () => {
    setBusy(true);
    const ok = await act(() => post('/api/stream/obs/browser-source', { width: 1920, height: 1080, fps: 60 }), 'OBS is not connected. Open OBS and try again.', (res) => `The overlay is in OBS, in the scene “${res?.sceneName ?? ''}”.`);
    if (ok) setAdded(true);
    setBusy(false);
  };
  const toggleDeck = async (enabled: boolean) => {
    setBusy(true);
    await act(() => post('/api/stream/lan-deck/toggle', { enabled }), 'The phone remote could not be switched', enabled ? 'The phone remote is on. Scan the code with your phone, in the same Wi-Fi.' : 'The phone remote is off. No phone can connect.');
    setBusy(false);
  };
  /** The phone can count at the same time: add to the newest score, not to the one shown here. */
  const count = async (what: 'wins' | 'losses') => {
    const fresh = await fetch('/api/stream/state').then((r) => r.json()).catch(() => null);
    const now = typeof fresh?.state?.[what] === 'number' ? fresh.state[what] : (state?.[what] ?? 0);
    await patch({ [what]: now + 1 }, 'The score could not be changed');
  };
  const run = async (m: StreamMacro) => {
    if (/reset/.test(`${m.id} ${m.shortLabel}`.toLowerCase()) && !(await askConfirm({ title: `${m.name}?`, message: m.description, confirmLabel: 'Reset', danger: true }))) return;
    await act(() => post(`/api/stream/macros/${encodeURIComponent(m.id)}/run`), 'That did not work. Check OBS and try again.', `Done: ${m.name}`);
  };
  const saveText = (key: 'streamTitle' | 'gameTitle') => {
    const value = drafts[key];
    if (value === undefined || value === (state?.[key] ?? '')) return;
    void patch({ [key]: value }, 'The texts could not be saved', 'Saved.').then((ok) => ok && setDrafts((d) => ({ ...d, [key]: undefined })));
  };
  const theme = THEMES.find((t) => t.id === state?.theme) ?? THEMES[0]!;
  const scene = SCENES.find((s) => s.id === state?.activeScene) ?? SCENES[1]!;
  const inObs = !state ? 'Not known' : state.connectedClients > 0 ? 'In OBS' : 'Not in OBS yet';
  const text = (key: 'streamTitle' | 'gameTitle', label: string) => (
    <input type="text" aria-label={label} maxLength={80} disabled={!state} style={{ width: '16rem' }} value={drafts[key] ?? state?.[key] ?? ''} onChange={(e) => setDrafts((d) => ({ ...d, [key]: e.target.value }))} onBlur={() => saveText(key)} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      {(failed || say) && (
        <div className="panel se-lost" role={failed || say?.tone === 'err' ? 'alert' : 'status'} style={{ marginBottom: 0 }}>
          <i className={`led ${failed || say?.tone === 'err' ? 'bad' : 'ok'}`} />
          <span style={{ flex: 1 }}>{failed ? 'The stream status could not be loaded. What you see here may be out of date.' : say?.text}</span>
          {failed && <Btn size="sm" onClick={() => void refresh()}>Try again</Btn>}
        </div>
      )}
      <Cols
        panels={[
          [1, 1, (
            <Panel key="live" title="Go live" right={<Btn size="sm" onClick={() => setGuide(true)}>First time streaming?</Btn>}>
              <S id="live">
                <div className="se-air">
                  <State tone={both || live ? 'rec' : obsOk ? 'ok' : 'bad'}>{!capture ? 'OBS: not known' : both ? 'Live and recording' : live ? 'You are live' : obsOk ? 'Not live. OBS is connected.' : 'OBS is not connected'}</State>
                  <span className="sp" />
                  <Btn size="sm" kind={live ? undefined : 'primary'} disabled={air !== null || !obsOk} onClick={() => void goLive()}>{air === 'live' ? 'Working…' : live ? 'End the stream' : 'Go live'}</Btn>
                  <Btn size="sm" disabled={air !== null || !obsOk} title="Recording while you stream costs almost no extra FPS" onClick={() => void goBoth()}>{air === 'both' ? 'Working…' : both ? 'End stream and recording' : 'Go live and record'}</Btn>
                </div>
                {stats && <p className={stats.lagWarning ? 'ac' : 'dim'} style={{ paddingBottom: '.4rem' }}>Lost pictures {stats.outputSkippedFrames} of {stats.outputTotalFrames}. Processor used by OBS {stats.cpuUsagePct.toFixed(1)}%.</p>}
              </S>
              {(airSay || (!live && capture?.lastError)) && <p className={airSay?.tone === 'ok' ? 'se-note' : 'se-err'} role={airSay?.tone === 'ok' ? 'status' : 'alert'}>{airSay?.text ?? capture?.lastError}</p>}
            </Panel>
          )],
          [1, 1, (
            <Panel key="overlay" title="Overlay on the game" right={<span className="dim">{inObs}</span>}>
              <div className="se-view" aria-label="What your viewers see on top of the game">
                <p><span className="row"><i className="se-dot" style={{ background: theme.color }} />{scene.label}</span><b>{state ? `${state.wins} won, ${state.losses} lost` : 'Score not known'}</b></p>
                <p className="mid" style={{ color: theme.color }}>{state?.gameTitle || 'No game yet'}</p>
                <p className="dim"><span>{state?.streamTitle || 'No title yet'}</span></p>
              </div>
              <S id="overlay">
                <Row label="Overlay in OBS" hint="Added to the scene that is open in OBS">
                  <Btn size="sm" onClick={() => window.open(`${window.location.origin}/?view=stream-overlay`, '_blank')}>Preview</Btn>
                  <Btn size="sm" onClick={() => void act(() => post('/api/stream/alerts', { type: 'clutch', title: 'CLUTCH PLAY SAVED', subtitle: 'ZeroFrame Live Broadcast Overlay', sound: 'clutch' }), 'The test alert could not be shown', 'A test alert is showing on your overlay.')}>Test alert</Btn>
                  <Btn size="sm" kind={added || (state?.connectedClients ?? 0) > 0 ? undefined : 'primary'} disabled={busy} onClick={() => void addOverlay()}>{added || (state?.connectedClients ?? 0) > 0 ? 'Update it' : 'Add it'}</Btn>
                </Row>
              </S>
              <S id="overlaystyle">
                <Row label="Colour">
                  <Select label="Colour of the overlay" value={state?.theme ?? 'astra_crimson'} disabled={!state} options={THEMES.map((t) => [t.id, t.label] as const)} onChange={(v) => void patch({ theme: v }, 'The style could not be changed')} />
                </Row>
              </S>
              <S id="overlaytext"><Row label="Stream title">{text('streamTitle', 'Stream title')}</Row></S>
              <S id="overlaygame"><Row label="Game">{text('gameTitle', 'Game on the overlay')}</Row></S>
            </Panel>
          )],
          [2, 2, (
            <Panel key="screen" title="Screen and score" right={<span className="dim">Your OBS scenes stay as they are</span>}>
              {!state ? <p className="se-note">{failed ? 'Not known right now.' : 'Loading…'}</p> : (
                <>
                  <S id="screen">
                    <div className="se-kinds" role="group" aria-label="What the overlay shows" style={{ gridTemplateColumns: 'repeat(2,minmax(0,1fr))', padding: '.4rem 0 .7rem' }}>
                      {SCENES.map((s) => <Btn key={s.id} on={state.activeScene === s.id} aria-pressed={state.activeScene === s.id} title={s.hint} onClick={() => void patch({ activeScene: s.id }, 'The screen could not be changed')}>{s.label}</Btn>)}
                    </div>
                  </S>
                  <S id="score">
                    <Row label="Score of today">
                      <b>{state.wins} won, {state.losses} lost</b>
                      <Btn size="sm" onClick={() => void count('wins')}>+1 win</Btn>
                      <Btn size="sm" onClick={() => void count('losses')}>+1 loss</Btn>
                    </Row>
                  </S>
                  {state.macros.length > 0 && (
                    <S id="macros">
                      <Row tall label="Quick buttons" hint="The same ones as on your phone">
                        {state.macros.map((m) => <Btn key={m.id} size="sm" title={m.description} onClick={() => void run(m)}>{/go.?live|live.?scene/.test(`${m.id} ${m.shortLabel}`.toLowerCase()) ? 'Live screen' : m.name}</Btn>)}
                      </Row>
                    </S>
                  )}
                </>
              )}
            </Panel>
          )],
          [2, 3, (
            <Panel
              key="phone"
              title="Your phone as a remote"
              right={deck?.enabled && (
                <Pop label="Phones that may connect" width="23rem" button={(open, toggle) => <Btn size="sm" aria-expanded={open} aria-haspopup="dialog" onClick={toggle}>Phones</Btn>}>
                  {(close) => (
                    <div className="se-pop">
                      <p className="dim">Key {deck.tokenHint ?? 'none'}, port {deck.port}</p>
                      <div className="row wrap" style={{ padding: '.4rem 0' }}>
                        <Btn size="sm" onClick={() => void act(() => post('/api/stream/lan-deck/rotate-token'), 'The new code could not be made', 'New code made. Phones that were connected must scan it.').then(close)}>New code</Btn>
                        <Btn size="sm" onClick={() => void act(() => call('DELETE', '/api/stream/lan-deck/token'), 'The phones could not be disconnected', 'All phones are disconnected.').then(close)}>Disconnect all phones</Btn>
                      </div>
                    </div>
                  )}
                </Pop>
              )}
            >
              <S id="deck">
                <Row label="Phone remote" hint="Same Wi-Fi, no app needed. It only has these stream buttons and cannot see your files or change your PC.">
                  <Sw label="Phone remote" on={Boolean(deck?.enabled)} disabled={busy || !deck} onChange={(v) => void toggleDeck(v)} />
                </Row>
              </S>
              {deck?.enabled && !deck.running && <p className="se-err">The remote is on, but it does not run. Switch it off and on again.</p>}
              {deck?.enabled && deck.running && (
                <div className="se-qr">
                  {deck.qrDataUrl && <img src={deck.qrDataUrl} alt="Code for the phone remote" />}
                  <div>
                    <p>Point the camera of your phone at this code, or open the link:</p>
                    {deck.recommendedUrl && (
                      <div className="row" style={{ paddingTop: '.6rem' }}>
                        <input type="text" readOnly aria-label="Link for your phone" value={deck.recommendedUrl} onFocus={(e) => e.currentTarget.select()} />
                        <Btn size="sm" onClick={() => void navigator.clipboard.writeText(deck.recommendedUrl ?? '').then(() => setSay({ text: 'Link copied.', tone: 'ok' }), () => setSay({ text: 'Could not copy. Select the link and copy it yourself.', tone: 'err' }))}>Copy</Btn>
                      </div>
                    )}
                    {deck.recommendedUrl && /(127\.0\.0\.1|localhost)/.test(deck.recommendedUrl) && <p className="se-err">Your phone cannot open this link, because this PC is not in a network. Connect the PC to your Wi-Fi or router, then switch the remote off and on.</p>}
                  </div>
                </div>
              )}
            </Panel>
          )],
        ]}
      />
      {guide && (
        <Dialog title="How to go live on Twitch or YouTube" width="38rem" onClose={() => setGuide(false)}>
          <ol style={{ paddingLeft: '1.2rem', display: 'grid', gap: '.6rem' }}>
            <li>In OBS open <b>Settings, Stream</b>, choose <b>Twitch</b> or <b>YouTube</b> and press <b>Connect Account</b>.</li>
            <li>Here, press <b>Add it</b> next to “Overlay in OBS”. ZeroFrame puts the overlay on top of your game.</li>
            <li>Press <b>Go live</b> here, or <b>Start Streaming</b> in OBS. Under “Screen and score”, or with your phone, you change the screen, count wins and losses and show alerts.</li>
          </ol>
          <div className="se-end"><Btn onClick={() => setGuide(false)}>Close</Btn></div>
        </Dialog>
      )}
    </div>
  );
}
