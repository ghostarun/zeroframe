import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { api, capturePreviewUrl, getUniversalCaptureStatus } from '../api';
import { Dialog, Panel, S, State } from '../next/settings/parts';
import { Btn, IconBtn } from '../next/ui';
import { NO_ANSWER } from './WhileEngineAnswers';
import type { MatchDetectorStatus, SystemStatusResponse, TestRecordingResult } from '../types';

const GAME_NAMES: Record<string, string> = {
  overwatch2: 'Overwatch 2',
  valorant: 'VALORANT',
  the_finals: 'THE FINALS',
};
const COLLAPSE_KEY = 'zf.livePreview.collapsed';
/** Mean luma (0-255) below this for consecutive frames = capture is black. */
const BLACK_LUMA = 8;

const HEADLINE_TONE = { recording: 'rec', waiting: 'ok', off: '', problem: 'bad' } as const;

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
  engineLost?: boolean;
  /** The clip key the player set; empty when it is switched off. */
  clipKey?: string;
  onReveal?: (path: string) => void;
}) {
  const [large, setLarge] = useState(false);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<TestRecordingResult | null>(null);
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
  /** The server sends no picture while a game runs, so the preview costs no performance. */
  const [offForGame, setOffForGame] = useState(false);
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
        const off = r.headers.get('X-ZeroFrame-Preview-Paused') === 'game_active';
        setOffForGame(off);
        // No frames arrive while it is off, so an old black-picture alarm must not stay on screen.
        if (off) setBlackStreak(0);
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
  // Without a game OBS has nothing to show. That is the normal state and no reason for a red warning.
  const somethingToSee = detectedGame !== null || uActive || recording || replay;
  const isBlack = blackStreak >= 3 && somethingToSee;
  const nothingOpen = blackStreak >= 1 && !somethingToSee;

  const checks: Check[] = [
    {
      label: 'OBS',
      value: connected ? 'Connected' : backend?.reconnecting ? 'Connecting again…' : 'Not connected',
      tone: connected ? 'ok' : 'bad',
    },
    {
      label: 'Game detected',
      value: detectedGame
        ? detectedGame
        : uActive
          ? uLabel
          : 'None running',
      tone: detectedGame || uActive ? 'ok' : 'idle',
    },
    {
      label: 'Recording',
      value: recording
        ? uActive
          ? `Recording ${uMode === 'display_fullscreen' ? 'the whole screen' : uLabel}`
          : 'Recording the match'
        : 'Not recording',
      tone: recording ? 'ok' : 'idle',
    },
    {
      label: 'Clips',
      value: replay
        ? `Ready: ${props.clipKey ? `${props.clipKey} saves` : 'keeps'} the last ${backend?.replaySeconds ?? 120} s`
        : !connected
          ? 'Needs OBS'
          : recording
            ? 'Marks a highlight in the recording'
            : 'Works once your game or match is running',
      tone: replay || (connected && recording) ? 'ok' : connected ? 'idle' : 'bad',
    },
  ];
  if (md?.enabled && (detectedGame || md.state !== 'idle')) {
    const stateLabel: Record<string, string> = {
      idle: 'Waiting for a game',
      menu_or_queue: md.queuePhase === 'searching' ? 'In queue' : 'In menus',
      practice_range: 'Practice range',
      in_match: 'In match',
      match_ending: 'Match ending',
    };
    // While the screen cannot be read, the last state is old and would contradict the headline.
    const blind = Boolean(props.status?.recordingSafety?.detectionProblem);
    checks.push({
      label: 'Match detection',
      value: blind
        ? 'Cannot see the game right now'
        : `${stateLabel[md.state] ?? md.state}${md.detectedMapName ? ` · ${md.detectedMapName}` : ''}`,
      tone: blind ? 'bad' : md.state === 'in_match' ? 'ok' : 'idle',
    });
  }

  if (props.engineLost) {
    checks.length = 4;
    for (const check of checks) Object.assign(check, { value: NO_ANSWER, tone: 'idle' });
  }

  // The server decides what this says, so every place in the app shows the same sentence.
  const headline = props.status?.headline ?? null;

  const ageSec = lastFrameAt ? Math.round((Date.now() - lastFrameAt) / 1000) : null;

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      setTest(await api.testRecording());
    } catch (err) {
      setTest({ ok: false, message: err instanceof Error ? err.message : 'The test recording did not work.', durationSec: null, sizeBytes: null, folder: null });
    } finally {
      setTesting(false);
    }
  };

  const frame = (
    <div className="se-frame">
      {connected && src && !noFrame && nothingOpen && <p className="say">No game is open. The picture appears when your game starts.</p>}
      {connected && src && !noFrame ? (
        <img src={src} alt="What OBS is recording right now" onLoad={onFrameLoad} style={nothingOpen ? { display: 'none' } : undefined} />
      ) : (
        <p className="say">
          {props.engineLost
            ? NO_ANSWER
            : !connected
              ? 'Start OBS to see the picture'
              : paused
                ? 'Paused'
                : offForGame
                  ? uActive
                    ? 'Off during this recording'
                    : 'Off while you play, so it costs no FPS'
                  : 'Waiting for a picture…'}
        </p>
      )}
      {recording && <span className="tag"><i className="led rec" />Recording</span>}
      {!recording && replay && <span className="tag"><i className="led ok" />Clip key ready</span>}
    </div>
  );
  const black = isBlack && (
    <p className="se-err" role="alert">
      <b>The picture is black.</b>{' '}
      {uActive && uMode === 'display_fullscreen'
        ? 'No screen is chosen. Stop, choose a screen and start again.'
        : detectedGame
          ? 'OBS does not see the game. Set the game to borderless window, or record the whole screen with “Any other app or screen”.'
          : 'OBS sees nothing. Open the app, or record the whole screen with “Any other app or screen”.'}
    </p>
  );

  return (
    <Panel
      title="What OBS sees"
      right={
        <>
          {!collapsed && connected && <IconBtn n={paused ? 'play' : 'pause'} label={paused ? 'Resume the picture' : 'Pause the picture'} onClick={() => setPaused((p) => !p)} />}
          {!collapsed && connected && <IconBtn n="full" label="Show it large" onClick={() => setLarge(true)} />}
          <Btn size="sm" aria-expanded={!collapsed} onClick={toggleCollapsed}>{collapsed ? 'Show' : 'Hide'}</Btn>
        </>
      }
    >
      <S id="preview">
        {collapsed ? (
          <p className="se-note"><State tone={headline && !props.engineLost ? HEADLINE_TONE[headline.tone] : ''}>{props.engineLost ? NO_ANSWER : (headline?.text ?? 'Checking…')}</State></p>
        ) : (
          <>
            <div className="se-live">
              {frame}
              <dl className="se-facts">
                {checks.map((c) => (
                  <Fragment key={c.label}>
                    <dt><i className={`led ${c.tone === 'ok' ? 'ok' : c.tone === 'idle' ? '' : 'bad'}`} />{c.label}</dt>
                    <dd>{c.value}</dd>
                  </Fragment>
                ))}
              </dl>
            </div>
            {connected && !paused && !offForGame && !props.engineLost && ageSec !== null && ageSec > 2 && <small>This picture is {ageSec} s old.</small>}
            {black}
          </>
        )}
      </S>
      <S id="test">
        <div className="st">
          <span>
            Test recording
            <small className={test ? (test.ok ? (test.incomplete ? 'ac' : 'win') : 'loss') : undefined} role={test ? 'status' : undefined}>
              {testing ? 'Recording for about ten seconds…' : test ? test.message : 'About ten seconds. Then ZeroFrame checks picture and sound.'}
            </small>
          </span>
          <span className="row">
            {test?.folder && props.onReveal && <Btn size="sm" onClick={() => props.onReveal?.(test.folder!)}>Open the folder</Btn>}
            <Btn size="sm" disabled={testing || !connected || recording || props.engineLost} title={recording ? 'A recording is running' : undefined} onClick={() => void runTest()}>{testing ? 'Testing…' : 'Start'}</Btn>
          </span>
        </div>
      </S>
      {large && (
        <Dialog title="What OBS sees" hint={props.engineLost ? NO_ANSWER : headline?.text} width="min(90vw, 78rem)" onClose={() => setLarge(false)}>
          <div className="se-big">{frame}{black}</div>
        </Dialog>
      )}
    </Panel>
  );
}
