import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, Eye, EyeOff } from 'lucide-react';
import { capturePreviewUrl, getUniversalCaptureStatus } from '../api';
import type { MatchDetectorStatus, SystemStatusResponse } from '../types';

const GAME_NAMES: Record<string, string> = {
  overwatch2: 'Overwatch 2',
  valorant: 'VALORANT',
  the_finals: 'THE FINALS',
};
const COLLAPSE_KEY = 'zf.livePreview.collapsed';
/** Mean luma (0-255) below this for consecutive frames = capture is black. */
const BLACK_LUMA = 8;

type Check = { label: string; value: string; tone: 'ok' | 'warn' | 'bad' | 'idle' };

/** Average luminance of an <img> via a tiny canvas (same-origin, so readable). */
function meanLuma(img: HTMLImageElement): number | null {
  try {
    const c = document.createElement('canvas');
    c.width = 32;
    c.height = 18;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) return null;
    g.drawImage(img, 0, 0, 32, 18);
    const d = g.getImageData(0, 0, 32, 18).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    return sum / (d.length / 4);
  } catch {
    return null;
  }
}

/**
 * Live "what is OBS actually recording" monitor: a ~1 fps frame of the OBS program output plus a plain
 * readiness checklist (OBS, detected game, mode, recording / replay, match state) and a black-frame alarm.
 * Polls only while expanded and while the Studio window is visible.
 */
export function LivePreviewPanel(props: {
  status: SystemStatusResponse | null;
  matchDetector: MatchDetectorStatus | null;
}) {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return globalThis.localStorage?.getItem(COLLAPSE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [paused, setPaused] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const [noFrame, setNoFrame] = useState(false);
  const [blackStreak, setBlackStreak] = useState(0);
  const [lastFrameAt, setLastFrameAt] = useState<number | null>(null);
  const [universal, setUniversal] = useState<Record<string, unknown> | null>(null);
  const timer = useRef<number | null>(null);
  const loading = useRef(false);

  const backend = props.status?.backend;
  const gw = props.status?.gameWatcher;
  const md = props.matchDetector ?? props.status?.matchDetector ?? null;
  const connected = Boolean(backend?.connected);
  const live = !collapsed && !paused && connected;

  const toggleCollapsed = () => {
    setCollapsed((c) => {
      try {
        globalThis.localStorage?.setItem(COLLAPSE_KEY, c ? '0' : '1');
      } catch {
        // storage unavailable: keep the in-memory state only
      }
      return !c;
    });
  };

  const fetchFrame = useCallback(() => {
    if (loading.current || document.visibilityState !== 'visible') return;
    loading.current = true;
    const url = capturePreviewUrl('program', 640);
    fetch(url, { cache: 'no-store' })
      .then(async (r) => {
        if (r.status === 204 || !r.ok) {
          setNoFrame(true);
          return;
        }
        const blob = await r.blob();
        const next = URL.createObjectURL(blob);
        setSrc((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return next;
        });
        setNoFrame(false);
        setLastFrameAt(Date.now());
      })
      .catch(() => setNoFrame(true))
      .finally(() => {
        loading.current = false;
      });
  }, []);

  useEffect(() => {
    if (!live) return undefined;
    fetchFrame();
    timer.current = window.setInterval(fetchFrame, 1000);
    return () => {
      if (timer.current) window.clearInterval(timer.current);
      timer.current = null;
    };
  }, [live, fetchFrame]);

  // Universal Capture state isn't in the SSE status snapshot; a light 3 s poll while visible.
  useEffect(() => {
    if (collapsed) return undefined;
    let cancelled = false;
    const tick = () =>
      getUniversalCaptureStatus()
        .then((s) => !cancelled && setUniversal(s as unknown as Record<string, unknown>))
        .catch(() => {});
    tick();
    const id = window.setInterval(tick, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [collapsed]);

  useEffect(() => () => {
    if (src) URL.revokeObjectURL(src);
  }, [src]);

  const onFrameLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const l = meanLuma(e.currentTarget);
    setBlackStreak((n) => (l !== null && l < BLACK_LUMA ? n + 1 : 0));
  };

  const recording = Boolean(backend?.recordingActive);
  const replay = Boolean(backend?.replayBufferActive);
  const uActive = Boolean(universal?.active);
  const uLabel = String(universal?.label ?? '') || 'Desktop';
  const uMode = String(universal?.mode ?? '');
  const detectedGame = gw?.activeGame ? GAME_NAMES[gw.activeGame] ?? gw.activeGame : null;
  const isBlack = blackStreak >= 3;

  const checks: Check[] = [
    {
      label: 'OBS',
      value: connected ? 'Connected' : backend?.reconnecting ? 'Reconnecting…' : 'Not connected',
      tone: connected ? 'ok' : 'bad',
    },
    {
      label: 'Game detected',
      value: detectedGame
        ? `${detectedGame}${gw?.activeProcess ? ` (${gw.activeProcess})` : ''}`
        : uActive
          ? `Custom: ${uLabel}`
          : 'None running',
      tone: detectedGame || uActive ? 'ok' : 'idle',
    },
    {
      label: 'Recording',
      value: recording
        ? uActive
          ? `REC · ${uMode === 'display_fullscreen' ? 'Full display' : uLabel}`
          : 'REC · Full match'
        : 'Not recording',
      tone: recording ? 'ok' : 'idle',
    },
    {
      label: 'Clipping (F8)',
      value: replay ? `Ready · last ${backend?.replaySeconds ?? 120}s` : 'Replay buffer off — F8 won’t save',
      tone: replay ? 'ok' : connected ? 'warn' : 'bad',
    },
  ];
  if (md?.enabled && (detectedGame || md.state !== 'idle')) {
    const stateLabel: Record<string, string> = {
      idle: 'Waiting for a game',
      menu_or_queue: md.queuePhase === 'searching' ? 'In queue' : 'In menus',
      practice_range: 'Practice / Range',
      in_match: 'In match',
      match_ending: 'Match ending',
    };
    checks.push({
      label: 'Match detection',
      value: `${stateLabel[md.state] ?? md.state}${md.detectedMapName ? ` · ${md.detectedMapName}` : ''}`,
      tone: md.state === 'in_match' ? 'ok' : 'idle',
    });
  }

  const headline = !connected
    ? { text: 'OBS offline — nothing can record', tone: 'bad' as const }
    : isBlack && (recording || replay)
      ? { text: 'Capturing a BLACK screen — fix the source before you play', tone: 'bad' as const }
      : recording
        ? { text: 'Recording — this is what’s being saved', tone: 'rec' as const }
        : replay
          ? { text: 'Ready to clip — F8 saves what you see here', tone: 'ok' as const }
          : { text: 'Standby — not recording or buffering', tone: 'warn' as const };

  const ageSec = lastFrameAt ? Math.round((Date.now() - lastFrameAt) / 1000) : null;

  return (
    <section className={`zf-live-preview ${collapsed ? 'collapsed' : ''}`} aria-label="Live capture preview">
      <header className="zf-live-preview-head">
        <button type="button" className="zf-live-preview-toggle" onClick={toggleCollapsed} aria-expanded={!collapsed}>
          {collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
          Live preview
        </button>
        <span className={`zf-live-pill tone-${headline.tone}`}>
          {headline.tone === 'rec' && <span className="zf-rec-dot" />}
          {headline.text}
        </span>
        {!collapsed && connected && (
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            style={{ marginLeft: 'auto', fontSize: 12 }}
            onClick={() => setPaused((p) => !p)}
            title={paused ? 'Resume the live preview' : 'Pause the preview (saves a little GPU while gaming)'}
          >
            {paused ? <Eye size={13} /> : <EyeOff size={13} />}
            {paused ? 'Resume' : 'Pause'}
          </button>
        )}
      </header>

      {!collapsed && (
        <div className="zf-live-preview-body">
          <div className={`zf-live-frame ${isBlack ? 'is-black' : ''}`}>
            {connected && src && !noFrame ? (
              <img src={src} alt="What OBS is recording right now" onLoad={onFrameLoad} />
            ) : (
              <div className="zf-live-frame-empty">
                {!connected ? 'Start OBS to see the preview' : paused ? 'Preview paused' : 'Waiting for a frame…'}
              </div>
            )}
            {recording && (
              <span className="zf-live-badge rec">
                <span className="zf-rec-dot" /> REC
              </span>
            )}
            {!recording && replay && <span className="zf-live-badge buf">BUFFER</span>}
            {isBlack && (
              <div className="zf-live-black-warn">
                <AlertTriangle size={16} />
                <div>
                  <strong>The capture is black.</strong>
                  <span>
                    {uActive && uMode === 'display_fullscreen'
                      ? 'Full Display isn’t bound to a monitor. Stop, pick a display, and start again.'
                      : detectedGame
                        ? 'The game isn’t being captured. Switch it to borderless/windowed or use Full Display.'
                        : 'Nothing is in view. Open the game/app, or pick Full Display under Any App / Window.'}
                  </span>
                </div>
              </div>
            )}
          </div>
          <ul className="zf-live-checks">
            {checks.map((c) => (
              <li key={c.label} className={`tone-${c.tone}`}>
                <span className="dot" />
                <span className="label">{c.label}</span>
                <span className="value">{c.value}</span>
              </li>
            ))}
            {connected && !paused && (
              <li className="zf-live-meta">
                {ageSec === null ? 'No frame yet' : ageSec <= 2 ? 'Live · ~1 fps' : `Last frame ${ageSec}s ago`}
              </li>
            )}
          </ul>
        </div>
      )}
    </section>
  );
}
