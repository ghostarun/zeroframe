import { useEffect, useRef, useState } from 'react';
import { streamSoundEngine, type StreamSoundCueId } from './soundEngine';
import { resolveGameTheme } from '../games/gameThemes';
import { GameEmblem } from '../components/GameEmblem';

interface StreamAlert {
  id: string;
  type: string;
  title: string;
  subtitle: string;
  durationMs: number;
  sound?: StreamSoundCueId;
  soundEventId?: string;
}

interface StreamFx {
  id: string;
  effect: 'edge_pulse' | 'radial_shockwave';
  primaryColor?: string;
  secondaryColor?: string;
}

interface OverlayStreamState {
  activeScene: 'starting' | 'live_gameplay' | 'brb' | 'ending';
  layoutMode: string;
  theme: 'astra_crimson' | 'obsidian_minimal' | 'cyber_mint' | 'ember_gold';
  gameTitle: string;
  streamTitle: string;
  wins: number;
  losses: number;
  clipsSaved: number;
  tickerMessage: string;
  countdownSeconds: number;
  countdownRunning: boolean;
  goal: { label: string; current: number; target: number; visible: boolean };
}

const THEME_ACCENT: Record<OverlayStreamState['theme'], { primary: string; secondary: string }> = {
  astra_crimson: { primary: '#ff4655', secondary: '#2ee6a6' },
  obsidian_minimal: { primary: '#e2e8f0', secondary: '#38bdf8' },
  cyber_mint: { primary: '#2ee6a6', secondary: '#38bdf8' },
  ember_gold: { primary: '#f59e0b', secondary: '#ff4655' },
};

function fmtCountdown(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Strictly transparent 1920x1080 OBS Browser Source overlay (rgba(0,0,0,0) interior).
 * Astra matte charcoal + crisp crimson/mint aesthetic — zero legacy pirate branding.
 */
export default function StreamOverlayView() {
  const [state, setState] = useState<OverlayStreamState | null>(null);
  const [activeAlert, setActiveAlert] = useState<StreamAlert | null>(null);
  const [activeFx, setActiveFx] = useState<StreamFx | null>(null);
  const [disabledMsg, setDisabledMsg] = useState<string | null>(null);
  const alertTimerRef = useRef<number | null>(null);
  const fxTimerRef = useRef<number | null>(null);

  // Enforce strict transparent background on html/body/#root for OBS Browser Source compositing
  useEffect(() => {
    const prevHtml = document.documentElement.style.background;
    const prevBody = document.body.style.background;
    const prevOverflow = document.body.style.overflow;
    document.documentElement.style.background = 'rgba(0, 0, 0, 0)';
    document.body.style.background = 'rgba(0, 0, 0, 0)';
    document.body.style.overflow = 'hidden';
    const root = document.getElementById('root');
    if (root) root.style.background = 'rgba(0, 0, 0, 0)';
    return () => {
      document.documentElement.style.background = prevHtml;
      document.body.style.background = prevBody;
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  useEffect(() => {
    let closed = false;
    let es: EventSource | null = null;
    let retryTimer: number | null = null;
    let retryDelayMs = 2000;

    const scheduleReconnect = () => {
      if (closed) return;
      if (retryTimer) window.clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        void connect();
      }, retryDelayMs);
      retryDelayMs = Math.min(5000, retryDelayMs + 1000);
    };

    const connect = async () => {
      try {
        es?.close();
        es = null;
        const res = await fetch('/api/stream/extension/status');
        if (!res.ok) {
          scheduleReconnect();
          return;
        }
        const st = (await res.json()) as { enabled?: boolean };
        if (closed) return;
        if (!st.enabled) {
          setDisabledMsg('ZeroFrame Stream extension is OFF');
          scheduleReconnect();
          return;
        }
        setDisabledMsg(null);
        retryDelayMs = 2000;

        es = new EventSource('/api/stream/events');
        es.onerror = () => {
          es?.close();
          es = null;
          scheduleReconnect();
        };
        es.addEventListener('snapshot', (ev) => {
          try {
            const parsed = JSON.parse((ev as MessageEvent).data) as { data: OverlayStreamState };
            setState(parsed.data);
          } catch {
            // ignore
          }
        });
        es.addEventListener('state', (ev) => {
          try {
            const parsed = JSON.parse((ev as MessageEvent).data) as { data: OverlayStreamState };
            setState(parsed.data);
          } catch {
            // ignore
          }
        });
        es.addEventListener('alert', (ev) => {
          try {
            const parsed = JSON.parse((ev as MessageEvent).data) as { data: StreamAlert };
            const alert = parsed.data;
            setActiveAlert(alert);
            if (alert.sound) {
              streamSoundEngine.playCue(alert.sound, alert.soundEventId);
            }
            if (alertTimerRef.current) window.clearTimeout(alertTimerRef.current);
            alertTimerRef.current = window.setTimeout(
              () => setActiveAlert(null),
              Math.max(1800, alert.durationMs || 4000),
            );
          } catch {
            // ignore
          }
        });
        es.addEventListener('soundboard', (ev) => {
          try {
            const parsed = JSON.parse((ev as MessageEvent).data) as {
              data: { cue: StreamSoundCueId; soundEventId?: string };
            };
            streamSoundEngine.playCue(parsed.data.cue, parsed.data.soundEventId);
          } catch {
            // ignore
          }
        });
        es.addEventListener('fx', (ev) => {
          try {
            const parsed = JSON.parse((ev as MessageEvent).data) as { data: StreamFx };
            setActiveFx(parsed.data);
            if (fxTimerRef.current) window.clearTimeout(fxTimerRef.current);
            fxTimerRef.current = window.setTimeout(() => setActiveFx(null), 1600);
          } catch {
            // ignore
          }
        });
      } catch {
        // OBS started before ZeroFrame — keep retrying cleanly until controller is reachable (B10)
        scheduleReconnect();
      }
    };

    void connect();
    return () => {
      closed = true;
      es?.close();
      if (retryTimer) window.clearTimeout(retryTimer);
      if (alertTimerRef.current) window.clearTimeout(alertTimerRef.current);
      if (fxTimerRef.current) window.clearTimeout(fxTimerRef.current);
    };
  }, []);

  if (disabledMsg) {
    return null; // Stay 100% invisible/transparent in OBS when Stream extension is disabled!
  }

  // The default theme (astra_crimson) auto-adapts to the active game's accent so OW2 / THE FINALS /
  // any-game streams are no longer painted Valorant red; an explicitly chosen theme still wins.
  const gameTheme = resolveGameTheme(state?.gameTitle);
  const overlayTheme = state?.theme ?? 'astra_crimson';
  const colors =
    overlayTheme === 'astra_crimson'
      ? { primary: gameTheme.accent, secondary: gameTheme.accentSecondary }
      : (THEME_ACCENT[overlayTheme] ?? THEME_ACCENT.astra_crimson);
  const isBreakScene = state && state.activeScene !== 'live_gameplay';

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        width: '100vw',
        height: '100vh',
        background: 'rgba(0, 0, 0, 0)',
        pointerEvents: 'none',
        overflow: 'hidden',
        fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
        color: '#f3f5f7',
      }}
    >
      {/* Edge Pulse / Radial Shockwave FX */}
      {activeFx?.effect === 'edge_pulse' && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            boxShadow: `inset 0 0 90px ${activeFx.primaryColor || colors.primary}, inset 0 0 24px ${activeFx.secondaryColor || colors.secondary}`,
            transition: 'opacity 300ms ease',
          }}
        />
      )}
      {activeFx?.effect === 'radial_shockwave' && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: `radial-gradient(circle at center, transparent 42%, ${activeFx.primaryColor || colors.primary}44 78%, transparent 100%)`,
          }}
        />
      )}

      {/* Top-Left Minimal Astra Broadcast Pill (visible during live gameplay) */}
      {state && !isBreakScene && state.layoutMode !== 'cinema_clean' && (
        <div
          style={{
            position: 'absolute',
            top: 24,
            left: 28,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 12,
            padding: '8px 16px',
            borderRadius: 10,
            background: 'rgba(13, 15, 18, 0.84)',
            border: `1px solid ${colors.primary}66`,
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.45)',
            backdropFilter: 'blur(8px)',
          }}
        >
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: 99,
              background: colors.primary,
              boxShadow: `0 0 10px ${colors.primary}`,
            }}
          />
          <GameEmblem game={state.gameTitle} size={20} glow />
          {state.gameTitle && (
            <span style={{ fontWeight: 700, fontSize: 14, letterSpacing: '0.4px' }}>
              {state.gameTitle}
            </span>
          )}
          <span style={{ width: 1, height: 14, background: 'rgba(255,255,255,0.16)' }} />
          <span style={{ fontFamily: 'ui-monospace, monospace', fontSize: 13.5, fontWeight: 700 }}>
            <span style={{ color: colors.secondary }}>{state.wins}W</span>
            <span style={{ color: '#6b7280', margin: '0 4px' }}>–</span>
            <span style={{ color: colors.primary }}>{state.losses}L</span>
          </span>
          {state.clipsSaved > 0 && (
            <>
              <span style={{ width: 1, height: 14, background: 'rgba(255,255,255,0.16)' }} />
              <span style={{ fontSize: 12, color: '#9ca3af', fontFamily: 'ui-monospace, monospace' }}>
                {state.clipsSaved} CLIPS
              </span>
            </>
          )}
        </div>
      )}

      {/* Optional Goal Pill (Top-Right) */}
      {state && state.goal.visible && !isBreakScene && (
        <div
          style={{
            position: 'absolute',
            top: 24,
            right: 28,
            minWidth: 210,
            padding: '8px 14px',
            borderRadius: 10,
            background: 'rgba(13, 15, 18, 0.84)',
            border: '1px solid rgba(255,255,255,0.14)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, fontWeight: 650 }}>
            <span>{state.goal.label}</span>
            <span style={{ fontFamily: 'ui-monospace, monospace', color: colors.secondary }}>
              {state.goal.current}/{state.goal.target}
            </span>
          </div>
          <div
            style={{
              height: 5,
              borderRadius: 99,
              marginTop: 6,
              background: 'rgba(255,255,255,0.1)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                height: '100%',
                width: `${Math.min(100, (state.goal.current / Math.max(1, state.goal.target)) * 100)}%`,
                background: colors.primary,
                transition: 'width 260ms ease',
              }}
            />
          </div>
        </div>
      )}

      {/* Starting / BRB / Ending Minimalist Broadcast Card */}
      {isBreakScene && state && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(9, 10, 13, 0.9)',
          }}
        >
          <div
            style={{
              textAlign: 'center',
              padding: '38px 56px',
              borderRadius: 18,
              background: 'rgba(18, 20, 24, 0.94)',
              border: `1px solid ${colors.primary}66`,
              boxShadow: '0 24px 60px rgba(0, 0, 0, 0.65)',
            }}
          >
            <div
              style={{
                fontSize: 13,
                fontWeight: 700,
                letterSpacing: '2.5px',
                color: colors.primary,
                textTransform: 'uppercase',
              }}
            >
              {state.activeScene === 'starting'
                ? 'STARTING SOON'
                : state.activeScene === 'brb'
                  ? 'BE RIGHT BACK'
                  : 'STREAM ENDING'}
            </div>
            <div style={{ fontSize: 44, fontWeight: 800, marginTop: 10, letterSpacing: '-1px' }}>
              {state.streamTitle}
            </div>
            {(state.activeScene === 'starting' || state.activeScene === 'brb') && (
              <div
                style={{
                  fontSize: 64,
                  fontWeight: 800,
                  marginTop: 14,
                  fontFamily: 'ui-monospace, monospace',
                  color: colors.secondary,
                }}
              >
                {fmtCountdown(state.countdownSeconds)}
              </div>
            )}
            {state.tickerMessage && (
              <div style={{ fontSize: 16, color: '#9ca3af', marginTop: 16 }}>
                {state.tickerMessage}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Bottom-Center Broadcast Alert Banner */}
      {activeAlert && (
        <div
          style={{
            position: 'absolute',
            bottom: 44,
            left: '50%',
            transform: 'translateX(-50%)',
            minWidth: 360,
            maxWidth: 640,
            padding: '14px 24px',
            borderRadius: 12,
            background: 'rgba(13, 15, 18, 0.92)',
            borderLeft: `4px solid ${colors.primary}`,
            borderTop: '1px solid rgba(255,255,255,0.12)',
            borderRight: '1px solid rgba(255,255,255,0.12)',
            borderBottom: '1px solid rgba(255,255,255,0.12)',
            boxShadow: `0 16px 40px rgba(0,0,0,0.6), 0 0 24px ${colors.primary}33`,
            textAlign: 'center',
          }}
        >
          <div style={{ fontSize: 20, fontWeight: 800, letterSpacing: '0.6px', color: '#fff' }}>
            {activeAlert.title}
          </div>
          {activeAlert.subtitle && (
            <div style={{ fontSize: 13, fontWeight: 600, color: colors.secondary, marginTop: 4 }}>
              {activeAlert.subtitle}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
