import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { CaptureStatus } from '../types';
import {
  ArrowRight,
  CheckCircle2,
  Copy,
  Play,
  Square,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  HelpCircle,
  Monitor,
  Radio,
  RefreshCw,
  RotateCcw,
  Trophy,
  Swords,
  Flame,
  ShieldAlert,
  Smartphone,
  Sparkles,
  Tv,
} from 'lucide-react';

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

const SCENE_CARDS: Array<{
  id: StreamState['activeScene'];
  label: string;
  hint: string;
  badgeColor: string;
}> = [
  { id: 'starting', label: 'Starting Soon', hint: 'Warm-up screen while viewers join', badgeColor: '#facc15' },
  { id: 'live_gameplay', label: 'Live Gameplay', hint: 'Clean HUD over your game (W/L + alerts)', badgeColor: '#34d399' },
  { id: 'brb', label: 'Be Right Back', hint: 'Break screen when stepping away', badgeColor: '#38bdf8' },
  { id: 'ending', label: 'Stream Ending', hint: 'Outro screen with session recap', badgeColor: '#f472b6' },
];

const THEME_OPTIONS: Array<{ id: StreamState['theme']; label: string; color: string }> = [
  { id: 'astra_crimson', label: 'Astra Coral', color: '#ff6b4a' },
  { id: 'obsidian_minimal', label: 'Obsidian Clean', color: '#e2e8f0' },
  { id: 'cyber_mint', label: 'Cyber Mint', color: '#34d399' },
  { id: 'ember_gold', label: 'Ember Gold', color: '#facc15' },
];

/**
 * Beginner-Friendly `ZeroFrame Stream` Console (v8.0 rework):
 * - Sequential 3-step visual flow (1. Add OBS Overlay -> 2. Control Live Scene & Alerts -> 3. Optional Phone Remote)
 * - Built-in live visual mini-preview so new streamers immediately see what viewers will see
 * - Plain-English beginner Twitch/YouTube quick guide + collapsible security/token details
 */
export default function StreamExtensionPanel() {
  const [state, setState] = useState<StreamState | null>(null);
  const [lanDeck, setLanDeck] = useState<LanDeckStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [overlayAdded, setOverlayAdded] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  const [showBeginnerGuide, setShowBeginnerGuide] = useState(false);
  const [showAdvancedToken, setShowAdvancedToken] = useState(false);
  const [confirmMacroId, setConfirmMacroId] = useState<string | null>(null);
  useEffect(() => {
    if (!confirmMacroId) return;
    const t = setTimeout(() => setConfirmMacroId(null), 3000);
    return () => clearTimeout(t);
  }, [confirmMacroId]);

  const refresh = useCallback(async () => {
    try {
      const [sRes, dRes] = await Promise.all([
        fetch('/api/stream/state').then((r) => r.json()),
        fetch('/api/stream/lan-deck/status').then((r) => r.json()),
      ]);
      if (sRes?.state) setState(sRes.state);
      if (dRes?.lanDeck) setLanDeck(dRes.lanDeck);
    } catch {
      // ignore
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
    return () => {
      es?.close();
    };
  }, [refresh]);

  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  };
  const post = (url: string, body?: unknown) => call('POST', url, body);
  const patchState = (body: unknown) => call('PATCH', '/api/stream/state', body);

  // OBS broadcast health (polled; guarded start/stop)
  const [capture, setCapture] = useState<CaptureStatus | null>(null);
  const [armed, setArmed] = useState(false);
  const [broadcastBusy, setBroadcastBusy] = useState(false);
  const [broadcastErr, setBroadcastErr] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [gameDraft, setGameDraft] = useState<string | null>(null);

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
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);

  const handleBroadcast = async () => {
    const live = Boolean(capture?.streamingActive);
    if (!armed) {
      setArmed(true);
      return;
    }
    setArmed(false);
    setBroadcastBusy(true);
    setBroadcastErr(null);
    try {
      const res = live ? await api.stopStream() : await api.startStream({ target: 'twitch' });
      setCapture((prev) => ({ ...(prev as CaptureStatus), ...res.status, obsStats: prev?.obsStats ?? null }));
    } catch (err) {
      setBroadcastErr(err instanceof Error ? err.message : 'OBS stream command failed');
    } finally {
      setBroadcastBusy(false);
    }
  };

  // 1-Click Go Live + Record (shared NVENC encoder)
  const [comboArmed, setComboArmed] = useState(false);
  const [comboBusy, setComboBusy] = useState(false);
  const [comboMsg, setComboMsg] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);
  useEffect(() => {
    if (!comboArmed) return;
    const t = setTimeout(() => setComboArmed(false), 4000);
    return () => clearTimeout(t);
  }, [comboArmed]);
  useEffect(() => {
    if (!comboMsg) return;
    const t = setTimeout(() => setComboMsg(null), 5000);
    return () => clearTimeout(t);
  }, [comboMsg]);

  const handleGoLiveRecord = async () => {
    const both = Boolean(capture?.streamingActive) && Boolean(capture?.recordingActive);
    if (!comboArmed) {
      setComboArmed(true);
      return;
    }
    setComboArmed(false);
    setComboBusy(true);
    setComboMsg(null);
    try {
      const res = await post(`/api/capture/stream-and-record/${both ? 'stop' : 'start'}`);
      if (res?.status) {
        setCapture((prev) => ({ ...(prev as CaptureStatus), ...res.status, obsStats: prev?.obsStats ?? null }));
      }
      setComboMsg({
        text: both ? 'Stopped live stream and recording.' : 'Live + recording started on one shared encoder.',
        tone: 'ok',
      });
    } catch (err) {
      setComboMsg({
        text: err instanceof Error ? err.message : 'Go Live + Record failed',
        tone: 'err',
      });
    } finally {
      setComboBusy(false);
    }
  };

  const saveLabels = async (body: { streamTitle?: string; gameTitle?: string }) => {
    try {
      const res = await patchState(body);
      if (res?.state) setState(res.state);
      setTitleDraft(null);
      setGameDraft(null);
      setStatusMsg({ text: 'Overlay labels saved.', tone: 'ok' });
    } catch (err) {
      setStatusMsg({ text: err instanceof Error ? err.message : 'Failed to save labels', tone: 'err' });
    }
  };

  const handleProvisionObsOverlay = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await post('/api/stream/obs/browser-source', {
        width: 1920,
        height: 1080,
        fps: 60,
      });
      setOverlayAdded(true);
      setStatusMsg({
        text: `Overlay added to OBS scene "${res.sceneName}" (${res.action}). You're ready to stream!`,
        tone: 'ok',
      });
    } catch (err) {
      setStatusMsg({
        text: err instanceof Error ? err.message : 'Connect OBS in Settings → OBS & Setup first.',
        tone: 'err',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLanDeck = async (nextEnabled: boolean) => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await post('/api/stream/lan-deck/toggle', { enabled: nextEnabled });
      setLanDeck(res.lanDeck);
      setStatusMsg({
        text: nextEnabled
          ? 'Phone Remote is ON — scan the QR code below with your phone camera (same Wi-Fi).'
          : 'Phone Remote turned OFF (zero local network ports open).',
        tone: 'ok',
      });
    } catch (err) {
      setStatusMsg({
        text: err instanceof Error ? err.message : 'Failed to toggle Phone Remote',
        tone: 'err',
      });
    } finally {
      setBusy(false);
    }
  };

  const activeThemeColor =
    THEME_OPTIONS.find((t) => t.id === state?.theme)?.color ?? '#ff6b4a';
  const activeSceneMeta =
    SCENE_CARDS.find((s) => s.id === state?.activeScene) ?? SCENE_CARDS[1]!;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 10 }}>
      {/* OBS Broadcast Control + Stream Health Strip */}
      {(() => {
        const live = Boolean(capture?.streamingActive);
        const obsOk = Boolean(capture?.connected);
        const st = capture?.obsStats;
        return (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 12,
              padding: '10px 14px',
              borderRadius: 10,
              background: live ? 'rgba(239,68,68,0.10)' : 'rgba(255,255,255,0.03)',
              border: `1px solid ${live ? 'rgba(239,68,68,0.5)' : 'var(--border)'}`,
            }}
          >
            <style>{`@keyframes zfLivePulse{0%,100%{opacity:1}50%{opacity:.35}}`}</style>
            <span
              style={{
                padding: '3px 10px',
                borderRadius: 999,
                fontWeight: 800,
                fontSize: 11.5,
                letterSpacing: '0.06em',
                background: live ? '#ef4444' : 'rgba(255,255,255,0.1)',
                color: live ? '#fff' : 'var(--ink-muted)',
                animation: live ? 'zfLivePulse 1.2s ease-in-out infinite' : undefined,
              }}
            >
              {live ? '● LIVE' : 'OFFLINE'}
            </span>
            <span style={{ fontSize: 12, color: obsOk ? '#34d399' : '#fca5a5' }}>
              OBS {obsOk ? 'connected' : 'not connected'}
            </span>
            {st && (
              <span className="mono" style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums', color: st.lagWarning ? '#facc15' : 'var(--ink-muted)' }}>
                Dropped {st.outputSkippedFrames}/{st.outputTotalFrames} · CPU {st.cpuUsagePct.toFixed(1)}%
              </span>
            )}
            <button
              type="button"
              className="zf-cta"
              disabled={broadcastBusy || !obsOk}
              style={{
                marginLeft: 'auto',
                padding: '8px 16px',
                fontSize: 13,
                background: live ? '#ef4444' : undefined,
                color: live ? '#fff' : undefined,
              }}
              onClick={() => void handleBroadcast()}
            >
              {live ? <Square size={13} /> : <Play size={13} />}
              {broadcastBusy
                ? 'Working…'
                : armed
                  ? live ? 'Click again to STOP' : 'Click again to GO LIVE'
                  : live ? 'Stop OBS Stream' : 'Start OBS Stream'}
            </button>
            {(() => {
              const rec = Boolean(capture?.recordingActive);
              const both = live && rec;
              return (
                <>
                  <button
                    type="button"
                    className="zf-btn"
                    disabled={comboBusy || broadcastBusy || !obsOk}
                    title="Starts stream and recording together on one shared NVENC encoder"
                    style={{
                      padding: '8px 16px',
                      fontSize: 13,
                      fontWeight: 700,
                      background: both ? '#ef4444' : undefined,
                      color: both ? '#fff' : undefined,
                    }}
                    onClick={() => void handleGoLiveRecord()}
                  >
                    {both ? <Square size={13} /> : <Play size={13} />}
                    {comboBusy
                      ? 'Working…'
                      : comboArmed
                        ? both ? 'Click again to STOP BOTH' : 'Click again to GO LIVE + REC'
                        : both ? 'Stop Live + Rec' : 'Go Live + Record'}
                  </button>
                  <span style={{ fontSize: 11, color: 'var(--ink-dim)', whiteSpace: 'nowrap' }}>
                    Shared Encoder · 0 Dual-Encode Tax
                  </span>
                  {both && (
                    <>
                      <span style={{ padding: '3px 10px', borderRadius: 999, fontWeight: 800, fontSize: 11, background: '#ef4444', color: '#fff' }}>
                        ● LIVE
                      </span>
                      <span style={{ padding: '3px 10px', borderRadius: 999, fontWeight: 800, fontSize: 11, background: '#f97316', color: '#fff' }}>
                        ● REC
                      </span>
                    </>
                  )}
                  {comboMsg && (
                    <div style={{ flexBasis: '100%', fontSize: 12, color: comboMsg.tone === 'ok' ? '#34d399' : '#fca5a5' }}>
                      {comboMsg.text}
                    </div>
                  )}
                </>
              );
            })()}
            {(broadcastErr || (!live && capture?.lastError)) && (
              <div style={{ flexBasis: '100%', fontSize: 12, color: '#fca5a5' }}>
                {broadcastErr ?? capture?.lastError}
              </div>
            )}
          </div>
        );
      })()}

      {/* Visual 3-Step Beginner Progress Rail */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 8,
          padding: '10px 14px',
          borderRadius: 10,
          background: 'rgba(255,255,255,0.03)',
          border: '1px solid var(--border)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 650 }}>
          <span
            style={{
              width: 22,
              height: 22,
              borderRadius: 999,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: overlayAdded ? 'rgba(52,211,153,0.2)' : 'var(--accent)',
              color: overlayAdded ? '#34d399' : '#0b0c10',
              fontWeight: 800,
              fontSize: 11.5,
            }}
          >
            {overlayAdded ? '✓' : '1'}
          </span>
          <span style={{ color: 'var(--ink)' }}>Add Overlay to OBS</span>
        </div>

        <ArrowRight size={14} style={{ color: 'var(--ink-dim)' }} />

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 650 }}>
          <span
            style={{
              width: 22,
              height: 22,
              borderRadius: 999,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'rgba(34,211,238,0.18)',
              color: '#22d3ee',
              fontWeight: 800,
              fontSize: 11.5,
            }}
          >
            2
          </span>
          <span style={{ color: 'var(--ink)' }}>Overlay Screen &amp; Score</span>
        </div>

        <ArrowRight size={14} style={{ color: 'var(--ink-dim)' }} />

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 650 }}>
          <span
            style={{
              width: 22,
              height: 22,
              borderRadius: 999,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: lanDeck?.enabled ? 'rgba(52,211,153,0.2)' : 'rgba(255,255,255,0.09)',
              color: lanDeck?.enabled ? '#34d399' : 'var(--ink-muted)',
              fontWeight: 800,
              fontSize: 11.5,
            }}
          >
            3
          </span>
          <span style={{ color: 'var(--ink-muted)' }}>Optional Phone Remote</span>
        </div>

        <button
          type="button"
          className="zf-btn zf-btn-ghost"
          style={{ marginLeft: 'auto', fontSize: 12, padding: '4px 10px', color: '#38bdf8' }}
          onClick={() => setShowBeginnerGuide((v) => !v)}
        >
          <HelpCircle size={13} />
          {showBeginnerGuide ? 'Hide Beginner Guide' : 'First time streaming?'}
        </button>
      </div>

      {/* Collapsible Beginner Twitch / YouTube Quick Guide */}
      {showBeginnerGuide && (
        <div
          style={{
            padding: '12px 14px',
            borderRadius: 10,
            background: 'rgba(56, 189, 248, 0.08)',
            border: '1px solid rgba(56, 189, 248, 0.35)',
            fontSize: 12.5,
            lineHeight: 1.55,
            color: 'var(--ink)',
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6, color: '#7dd3fc' }}>
            <Tv size={14} /> How to Go Live on Twitch or YouTube in 60 Seconds
          </div>
          <ol style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <li>
              In <strong>OBS Studio</strong>, open <strong>Settings → Stream</strong>, select <strong>Twitch</strong> or <strong>YouTube</strong>, and click <strong>Connect Account</strong>.
            </li>
            <li>
              Click the bright <strong>Step 1 · Add Overlay to OBS</strong> button below. ZeroFrame adds a clean transparent HUD on top of your game automatically.
            </li>
            <li>
              Click <strong>Start Streaming</strong> in OBS, then use <strong>Step 2</strong> below (or your phone in <strong>Step 3</strong>) to switch scenes, track Win/Loss score, and trigger Clutch/Ace pop-ups!
            </li>
          </ol>
        </div>
      )}

      {statusMsg && (
        <div
          style={{
            padding: '9px 12px',
            borderRadius: 8,
            fontSize: 12.5,
            background: statusMsg.tone === 'ok' ? 'rgba(52,211,153,0.12)' : 'rgba(239,68,68,0.14)',
            border: `1px solid ${statusMsg.tone === 'ok' ? 'rgba(52,211,153,0.4)' : 'rgba(239,68,68,0.42)'}`,
            color: statusMsg.tone === 'ok' ? '#6ee7b7' : '#fca5a5',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}
        >
          {statusMsg.tone === 'ok' ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
          <span>{statusMsg.text}</span>
        </div>
      )}

      {/* STEP 1 CARD: OBS OVERLAY + INTERACTIVE MINI PREVIEW */}
      <div
        style={{
          padding: 16,
          borderRadius: 12,
          background: 'var(--surface-1)',
          border: `1px solid ${overlayAdded ? 'rgba(52,211,153,0.35)' : 'rgba(255,140,90,0.45)'}`,
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1.25fr) minmax(240px, 0.9fr)',
          gap: 16,
          alignItems: 'center',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span
              style={{
                padding: '2px 8px',
                borderRadius: 6,
                background: 'var(--accent)',
                color: '#0c0d10',
                fontWeight: 800,
                fontSize: 11,
              }}
            >
              STEP 1
            </span>
            <strong style={{ fontSize: 14.5, color: 'var(--ink)' }}>Connect Live Overlay to OBS</strong>
          </div>
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)', lineHeight: 1.5 }}>
            Adds a <strong>transparent 1920×1080 overlay</strong> directly inside your active OBS scene—showing your live{' '}
            <strong>Win/Loss counter</strong>, <strong>scene banner</strong>, and <strong>Clutch / Ace alerts</strong> without blocking your game.
          </p>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              type="button"
              className="zf-cta"
              style={{ padding: '8px 14px', fontSize: 13 }}
              disabled={busy}
              onClick={() => void handleProvisionObsOverlay()}
            >
              <Monitor size={14} />
              {overlayAdded ? 'Update OBS Overlay' : 'Add Overlay to OBS'}
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ padding: '8px 12px', fontSize: 12.5 }}
              onClick={() => window.open(`${window.location.origin}/?view=stream-overlay`, '_blank')}
            >
              <ExternalLink size={13} />
              Full Preview
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ padding: '8px 12px', fontSize: 12.5 }}
              onClick={async () => {
                try {
                  await post('/api/stream/alerts', {
                    type: 'clutch',
                    title: 'CLUTCH PLAY SAVED',
                    subtitle: 'ZeroFrame Live Broadcast Overlay',
                    sound: 'clutch',
                  });
                  setStatusMsg({ text: 'Fired a live test pop-up alert to your overlay!', tone: 'ok' });
                } catch (err) {
                  setStatusMsg({
                    text: err instanceof Error ? err.message : 'Test alert failed',
                    tone: 'err',
                  });
                }
              }}
            >
              <Sparkles size={13} />
              Test Alert
            </button>
          </div>
        </div>

        {/* Live Visual Mini-Preview of What Viewers See */}
        <div
          style={{
            aspectRatio: '16 / 9',
            borderRadius: 10,
            background:
              'linear-gradient(135deg, rgba(16,20,28,0.95) 0%, rgba(9,11,16,0.98) 100%)',
            border: `1px solid ${activeThemeColor}55`,
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            position: 'relative',
            overflow: 'hidden',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '2px 8px',
                borderRadius: 999,
                background: `${activeSceneMeta.badgeColor}22`,
                border: `1px solid ${activeSceneMeta.badgeColor}66`,
                color: activeSceneMeta.badgeColor,
                fontWeight: 700,
              }}
            >
              <Radio size={10} /> {activeSceneMeta.label.toUpperCase()}
            </span>
            <span
              className="mono"
              style={{
                padding: '2px 7px',
                borderRadius: 6,
                background: 'rgba(0,0,0,0.6)',
                border: '1px solid rgba(255,255,255,0.12)',
                fontVariantNumeric: 'tabular-nums',
                fontSize: 12,
                fontWeight: 700,
              }}
            >
              <span style={{ color: '#34d399' }}>{state?.wins ?? 0}W</span>
              <span style={{ color: '#9ca3af' }}> – </span>
              <span style={{ color: '#fb7185' }}>{state?.losses ?? 0}L</span>
            </span>
          </div>

          <div style={{ textAlign: 'center', opacity: 0.85 }}>
            <div style={{ fontSize: 11, color: '#9ca3af', letterSpacing: '0.08em', textTransform: 'uppercase' }}>
              Viewer Preview · Transparent Over Game
            </div>
            <div style={{ fontSize: 13.5, fontWeight: 700, color: activeThemeColor, marginTop: 2 }}>
              {state?.gameTitle || 'Overwatch 2 / Valorant / THE FINALS'}
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#9ca3af' }}>
            <span>Theme: {THEME_OPTIONS.find((t) => t.id === state?.theme)?.label ?? 'Astra Coral'}</span>
            <span>{state?.connectedClients ?? 0} OBS source(s) live</span>
          </div>
        </div>
      </div>

      {/* STEP 2 CARD: LIVE SCENE, THEME & STREAM DECK MACROS */}
      {state && (
        <div
          style={{
            padding: 16,
            borderRadius: 12,
            background: 'var(--surface-1)',
            border: '1px solid var(--border)',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span
                style={{
                  padding: '2px 8px',
                  borderRadius: 6,
                  background: 'rgba(34,211,238,0.2)',
                  color: '#22d3ee',
                  fontWeight: 800,
                  fontSize: 11,
                }}
              >
                STEP 2
              </span>
              <strong style={{ fontSize: 14.5, color: 'var(--ink)' }}>Overlay Screen, Score &amp; On-Screen Triggers</strong>
            </div>

            {/* Overlay Accent Theme Picker */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>Overlay style:</span>
              {THEME_OPTIONS.map((t) => {
                const active = state.theme === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    className={`zf-filter-chip ${active ? 'active' : ''}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      borderColor: active ? t.color : undefined,
                    }}
                    onClick={async () => {
                      try {
                        const res = await patchState( { theme: t.id });
                        if (res?.state) setState(res.state);
                      } catch (err) {
                        setStatusMsg({
                          text: err instanceof Error ? err.message : 'Failed to update overlay style',
                          tone: 'err',
                        });
                      }
                    }}
                  >
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 999,
                        background: t.color,
                        display: 'inline-block',
                      }}
                    />
                    {t.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
            Changes the transparent ZeroFrame overlay banner shown inside your OBS Browser Source (OBS scene switching stays in OBS).
          </div>

          {/* Editable overlay labels */}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {([
              ['Stream Title', titleDraft ?? state.streamTitle ?? '', setTitleDraft, 'streamTitle', titleDraft],
              ['Game Label', gameDraft ?? state.gameTitle ?? '', setGameDraft, 'gameTitle', gameDraft],
            ] as const).map(([label, value, setDraft, key, draft]) => (
              <label key={key} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--ink-muted)', flex: '1 1 220px' }}>
                {label}
                <input
                  value={value}
                  maxLength={80}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={() => draft !== null && void saveLabels({ [key]: draft })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && draft !== null) void saveLabels({ [key]: draft });
                  }}
                  style={{ flex: 1, minWidth: 0, fontSize: 12, padding: '4px 8px', borderRadius: 6, background: 'var(--bg-card)', border: '1px solid var(--border)', color: 'var(--ink)' }}
                />
              </label>
            ))}
          </div>

          {/* 4 Clear Overlay Screen Cards */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: 8 }}>
            {SCENE_CARDS.map((sc) => {
              const active = state.activeScene === sc.id;
              return (
                <button
                  key={sc.id}
                  type="button"
                  onClick={async () => {
                    try {
                      const res = await patchState( { activeScene: sc.id });
                      if (res?.state) setState(res.state);
                    } catch (err) {
                      setStatusMsg({
                        text: err instanceof Error ? err.message : 'Failed to switch overlay screen',
                        tone: 'err',
                      });
                    }
                  }}
                  style={{
                    textAlign: 'left',
                    padding: '10px 12px',
                    borderRadius: 10,
                    cursor: 'pointer',
                    background: active ? `${sc.badgeColor}18` : 'var(--bg-card)',
                    border: `1.5px solid ${active ? sc.badgeColor : 'var(--border)'}`,
                    color: 'var(--ink)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontWeight: 700, fontSize: 13 }}>
                    <span>{sc.label}</span>
                    {active && <span style={{ fontSize: 12, color: sc.badgeColor }}>ACTIVE</span>}
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>{sc.hint}</div>
                </button>
              );
            })}
          </div>

          {/* Quick Win/Loss Score Controls + One-Tap Macro Buttons */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '5px 10px',
                borderRadius: 10,
                background: 'var(--bg-card)',
                border: '1px solid var(--border)',
                fontSize: 12,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              <span style={{ color: 'var(--ink-muted)' }}>Score:</span>
              <strong className="mono" style={{ color: '#34d399' }}>{state.wins}W</strong>
              <span style={{ color: 'var(--ink-dim)' }}>–</span>
              <strong className="mono" style={{ color: '#fb7185' }}>{state.losses}L</strong>
              <button
                type="button"
                className="zf-btn"
                style={{ padding: '2px 8px', fontSize: 12 }}
                onClick={async () => {
                  try {
                    const fresh = await fetch('/api/stream/state').then((r) => r.json()).catch(() => null);
                    const curWins = typeof fresh?.state?.wins === 'number' ? fresh.state.wins : state.wins;
                    const res = await patchState( { wins: curWins + 1 });
                    if (res?.state) setState(res.state);
                  } catch (err) {
                    setStatusMsg({
                      text: err instanceof Error ? err.message : 'Failed to update score',
                      tone: 'err',
                    });
                  }
                }}
              >
                +1 Win
              </button>
              <button
                type="button"
                className="zf-btn"
                style={{ padding: '2px 8px', fontSize: 12 }}
                onClick={async () => {
                  try {
                    const fresh = await fetch('/api/stream/state').then((r) => r.json()).catch(() => null);
                    const curLosses = typeof fresh?.state?.losses === 'number' ? fresh.state.losses : state.losses;
                    const res = await patchState( { losses: curLosses + 1 });
                    if (res?.state) setState(res.state);
                  } catch (err) {
                    setStatusMsg({
                      text: err instanceof Error ? err.message : 'Failed to update score',
                      tone: 'err',
                    });
                  }
                }}
              >
                +1 Loss
              </button>
            </div>

            {state.macros.map((m) => {
              const key = `${m.id} ${m.shortLabel}`.toLowerCase();
              const isReset = /reset/.test(key);
              const isLiveScene = /go.?live|live.?scene/.test(key);
              const isClutch = /clutch|ace|highlight|hype/.test(key);
              const confirming = isReset && confirmMacroId === m.id;
              const MacroIcon = isReset ? RotateCcw : isLiveScene ? Radio : /ace/.test(key) ? Trophy : /clutch/.test(key) ? Flame : isClutch ? Sparkles : Swords;
              const label = isLiveScene ? 'Live Scene' : m.shortLabel;
              const tone = isReset ? '#fb7185' : isLiveScene ? '#34d399' : isClutch ? 'var(--accent)' : 'var(--ink-muted)';
              return (
                <button
                  key={m.id}
                  type="button"
                  className="zf-btn"
                  style={{
                    fontSize: 12.5,
                    padding: '6px 12px',
                    borderRadius: 10,
                    fontWeight: isLiveScene || isClutch ? 700 : 600,
                    letterSpacing: 0,
                    textTransform: 'none',
                    fontVariantNumeric: 'tabular-nums',
                    marginLeft: isReset ? 'auto' : undefined,
                    color: confirming ? '#fff' : isReset ? '#fb7185' : undefined,
                    background: confirming ? '#e11d48' : isLiveScene ? 'rgba(52,211,153,0.12)' : undefined,
                    borderColor: confirming
                      ? '#e11d48'
                      : isReset
                        ? 'rgba(251,113,133,0.4)'
                        : isLiveScene
                          ? 'rgba(52,211,153,0.5)'
                          : 'rgba(255,255,255,0.16)',
                  }}
                  title={isReset ? `${m.description} (click twice to confirm)` : m.description}
                  onClick={async () => {
                    if (isReset && confirmMacroId !== m.id) {
                      setConfirmMacroId(m.id);
                      return;
                    }
                    setConfirmMacroId(null);
                    try {
                      const res = await post(`/api/stream/macros/${encodeURIComponent(m.id)}/run`);
                      if (res?.state) setState(res.state);
                      setStatusMsg({ text: `Triggered "${m.name}" — ${m.description}`, tone: 'ok' });
                    } catch (err) {
                      setStatusMsg({
                        text: err instanceof Error ? err.message : 'Macro failed',
                        tone: 'err',
                      });
                    }
                  }}
                >
                  <MacroIcon size={13} style={{ color: confirming ? '#fff' : tone }} />
                  {confirming ? 'Confirm Reset?' : label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* STEP 3 CARD: OPTIONAL PHONE REMOTE (FREE STREAM DECK ON YOUR PHONE) */}
      <div
        style={{
          padding: 16,
          borderRadius: 12,
          background: 'var(--surface-1)',
          border: '1px solid var(--border)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span
                style={{
                  padding: '2px 8px',
                  borderRadius: 6,
                  background: 'rgba(255,255,255,0.10)',
                  color: 'var(--ink-muted)',
                  fontWeight: 800,
                  fontSize: 11,
                }}
              >
                STEP 3 · OPTIONAL
              </span>
              <strong style={{ fontSize: 14, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Smartphone size={14} /> Use Your Phone as a Free Stream Deck
              </strong>
            </div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 4 }}>
              Switch scenes, update Win/Loss, or fire Clutch alerts from your phone on the same Wi-Fi—no app install required.
            </div>
          </div>

          <button
            type="button"
            className={`zf-switch ${lanDeck?.enabled ? '' : 'off'}`}
            disabled={busy}
            aria-pressed={Boolean(lanDeck?.enabled)}
            aria-label="Toggle Phone Remote"
            onClick={() => void handleToggleLanDeck(!lanDeck?.enabled)}
          />
        </div>

        {lanDeck?.enabled && lanDeck.running && (
          <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap', marginTop: 14 }}>
            {lanDeck.qrDataUrl && (
              <img
                src={lanDeck.qrDataUrl}
                alt="Phone Remote QR Code"
                style={{
                  width: 118,
                  height: 118,
                  borderRadius: 10,
                  background: '#fff',
                  padding: 6,
                  flex: 'none',
                }}
              />
            )}
            <div style={{ flex: 1, minWidth: 220, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 650, color: 'var(--ink)' }}>
                Point your phone camera at this QR code
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                Your phone opens a clean touch remote automatically. It can only trigger stream buttons—it cannot access your files or PC settings.
              </div>
              {lanDeck.recommendedUrl && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <input
                      readOnly
                      className="mono"
                      aria-label="Phone Deck URL"
                      value={lanDeck.recommendedUrl}
                      onFocus={(e) => e.currentTarget.select()}
                      style={{ flex: 1, minWidth: 0, fontSize: 11.5, padding: '4px 8px', borderRadius: 6, background: 'var(--bg-card)', border: '1px solid var(--border)', color: 'var(--ink)' }}
                    />
                    <button
                      type="button"
                      className="zf-btn"
                      style={{ fontSize: 11.5, padding: '4px 9px' }}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(lanDeck.recommendedUrl ?? '');
                          setStatusMsg({ text: 'Phone Deck URL copied.', tone: 'ok' });
                        } catch {
                          setStatusMsg({ text: 'Copy failed — select the URL and press Ctrl+C.', tone: 'err' });
                        }
                      }}
                    >
                      <Copy size={11} /> Copy
                    </button>
                  </div>
                  {/(127\.0\.0\.1|localhost)/.test(lanDeck.recommendedUrl) && (
                    <div style={{ fontSize: 11.5, color: '#facc15' }}>
                      ⚠ This URL points to this PC (127.0.0.1) — your phone cannot reach it. Connect this PC to Wi-Fi/LAN and refresh.
                    </div>
                  )}
                </div>
              )}

              <div>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ fontSize: 11.5, padding: '2px 6px', color: 'var(--ink-muted)' }}
                  onClick={() => setShowAdvancedToken((v) => !v)}
                >
                  {showAdvancedToken ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  Security &amp; Pairing Controls
                </button>
                {showAdvancedToken && (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 8 }}>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                      Pair key: {lanDeck.tokenHint ?? 'none'} · Port :{lanDeck.port}
                    </span>
                    <button
                      type="button"
                      className="zf-btn"
                      style={{ fontSize: 11.5, padding: '4px 9px' }}
                      onClick={async () => {
                        try {
                          const res = await post('/api/stream/lan-deck/rotate-token');
                          if (res?.lanDeck) setLanDeck(res.lanDeck);
                          setStatusMsg({ text: 'Generated a fresh QR code (old phone sessions logged out).', tone: 'ok' });
                        } catch (err) {
                          setStatusMsg({ text: err instanceof Error ? err.message : 'Failed to rotate token', tone: 'err' });
                        }
                      }}
                    >
                      <RefreshCw size={11} /> New QR Code
                    </button>
                    <button
                      type="button"
                      className="zf-btn"
                      style={{ fontSize: 11.5, padding: '4px 9px' }}
                      onClick={async () => {
                        try {
                          const res = await call('DELETE', '/api/stream/lan-deck/token');
                          if (res?.lanDeck) setLanDeck(res.lanDeck);
                          setStatusMsg({ text: 'Revoked active phone remote access.', tone: 'ok' });
                        } catch (err) {
                          setStatusMsg({ text: err instanceof Error ? err.message : 'Failed to revoke phone access', tone: 'err' });
                        }
                      }}
                    >
                      <ShieldAlert size={11} /> Disconnect Phones
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
