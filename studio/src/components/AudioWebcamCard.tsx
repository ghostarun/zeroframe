/** Noise gate and webcam: the state behind them, and their panels in Settings, Sound and webcam. */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  capturePreviewUrl,
  type NoiseGateChannel as Channel,
  type NoiseGateChannelConfig as GateConfig,
  type NoiseGatePreset as GatePreset,
  type NoiseGateState as GateState,
  type WebcamCaptureMode,
  type WebcamConfig,
  type WebcamCorner as Corner,
  type WebcamShape as Shape,
  fetchFromEngine,
} from '../api';
import { Panel, S, State } from '../next/settings/parts';
import { Btn, Check, IconBtn, Pop, Range, Row, Seg, Select, SwitchRow } from '../next/ui';

const BASE = '/api/capture/av';
const MARGIN = 2;
const HARDWARE_POLL_MS = 5000;

interface WebcamHardwareStatus {
  active: boolean;
  reason: 'off' | 'standby' | 'obs_baked_in' | 'sidecar_recording';
  sidecarRecording?: boolean;
  obsSceneEnabled?: boolean;
  /** Why the webcam was not recorded with the last match. */
  error?: string;
}

interface WebcamApiResponse {
  config: WebcamConfig;
  hardware?: WebcamHardwareStatus;
}

const PRESETS: { id: Exclude<GatePreset, 'custom'>; label: string }[] = [
  { id: 'quiet_room', label: 'Quiet room' },
  { id: 'wind_fan', label: 'Wind or fan' },
  { id: 'loud_keyboard', label: 'Keyboard' },
];

const CORNERS: { id: Corner; label: string }[] = [
  { id: 'top_left', label: 'Top left' },
  { id: 'top_right', label: 'Top right' },
  { id: 'bottom_left', label: 'Bottom left' },
  { id: 'bottom_right', label: 'Bottom right' },
  { id: 'custom', label: 'Custom' },
];

const SHAPES: { id: Shape; label: string }[] = [
  { id: 'rounded', label: 'Rounded' },
  { id: 'rect', label: 'Square' },
  { id: 'circle', label: 'Circle' },
];

const WEBCAM_MODES: { id: WebcamCaptureMode; label: string }[] = [
  { id: 'off', label: 'Off' },
  { id: 'baked_in', label: 'Part of the video' },
  { id: 'sidecar', label: 'Own file' },
];

const modeOf = (cam: WebcamConfig): WebcamCaptureMode => cam.captureMode ?? (cam.enabled ? 'baked_in' : 'off');

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetchFromEngine(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? 'That did not work. Try again.');
  return data;
}

/** Top-left position of the overlay in % of canvas, mirroring the controller's corner math. */
function previewPos(cfg: WebcamConfig): { x: number; y: number; w: number; h: number } {
  const w = cfg.widthPct;
  const h = cfg.shape === 'circle' ? (w * 16) / 9 : w; // % of canvas height: 16:9 box → h% == w%; square → w*16/9
  let x: number;
  let y: number;
  switch (cfg.corner) {
    case 'top_left': x = MARGIN; y = MARGIN; break;
    case 'top_right': x = 100 - MARGIN - w; y = MARGIN; break;
    case 'bottom_left': x = MARGIN; y = 100 - MARGIN - h; break;
    case 'bottom_right': x = 100 - MARGIN - w; y = 100 - MARGIN - h; break;
    default: x = cfg.xPct; y = cfg.yPct;
  }
  return {
    x: Math.min(Math.max(0, x), Math.max(0, 100 - w)),
    y: Math.min(Math.max(0, y), Math.max(0, 100 - h)),
    w,
    h,
  };
}

function formatPreviewError(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'OBS is using the camera. Open the OBS preview to see it.';
  }
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'ZeroFrame may not use the camera. Allow it in the Windows privacy settings.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No camera found. Plug it in and press Refresh.';
  }
  if (name === 'OverconstrainedError') {
    return 'This camera cannot show a preview here.';
  }
  return err instanceof Error ? err.message : 'The camera preview could not be started.';
}

/** Lives as long as the Sound and webcam group is open: the camera is let go when it closes. */
export function useAudioWebcam(onToast?: (message: string, tone?: 'mint' | 'accent') => void) {
  const [gate, setGate] = useState<GateState | null>(null);
  const [cam, setCam] = useState<WebcamConfig | null>(null);
  const [hardware, setHardware] = useState<WebcamHardwareStatus | null>(null);
  const [devices, setDevices] = useState<string[]>([]);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewActive, setPreviewActive] = useState(false);
  const [previewStarting, setPreviewStarting] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [obsPreviewBusy, setObsPreviewBusy] = useState(false);
  const [obsPreviewMsg, setObsPreviewMsg] = useState<{ text: string; tone: 'muted' | 'error' } | null>(null);

  const camTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Changes that wait for the slider to rest. They are sent together, so a quick second change never drops the first. */
  const camPending = useRef<Partial<WebcamConfig>>({});
  const gatePending = useRef<Partial<Record<Channel, Partial<GateConfig>>>>({});
  const gateTimers = useRef<Partial<Record<Channel, ReturnType<typeof setTimeout>>>>({});
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const previewReqIdRef = useRef(0);
  const mountedRef = useRef(true);
  const captureModeRef = useRef<WebcamCaptureMode>('off');
  const hardwareActiveRef = useRef(false);
  const toast = onToast;

  const stopPreview = useCallback(() => {
    previewReqIdRef.current += 1;
    const stream = streamRef.current;
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    const video = previewVideoRef.current;
    if (video) {
      video.srcObject = null;
    }
    if (mountedRef.current) {
      setPreviewActive(false);
      setPreviewStarting(false);
    }
  }, []);

  const applyHardware = useCallback((next: WebcamHardwareStatus | undefined) => {
    if (!next) return;
    hardwareActiveRef.current = Boolean(next.active);
    setHardware(next);
    if (next.active) {
      stopPreview();
    }
  }, [stopPreview]);

  const currentCaptureMode: WebcamCaptureMode = cam ? modeOf(cam) : 'off';
  captureModeRef.current = currentCaptureMode;
  hardwareActiveRef.current = Boolean(hardware?.active);

  // Sync MediaStream onto <video> once previewActive mounts the element.
  useEffect(() => {
    const video = previewVideoRef.current;
    if (previewActive && video && streamRef.current) {
      if (video.srcObject !== streamRef.current) {
        video.srcObject = streamRef.current;
      }
      void video.play().catch(() => {});
    }
  }, [previewActive]);

  // Strict privacy release when switching mode to 'off' or when real recording starts.
  useEffect(() => {
    if (currentCaptureMode === 'off' || hardware?.active) {
      stopPreview();
    }
  }, [currentCaptureMode, hardware?.active, stopPreview]);

  const refreshDevices = useCallback(async () => {
    setLoadingDevices(true);
    try {
      const r = await call<{ devices: string[] }>('GET', '/webcam/devices');
      setDevices(r.devices);
    } catch (e) {
      setDevices([]);
      setError(e instanceof Error ? e.message : 'The list of cameras could not be loaded.');
    } finally {
      setLoadingDevices(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let alive = true;
    (async () => {
      try {
        const [g, w] = await Promise.all([
          call<{ config: GateState }>('GET', '/noise-gate'),
          call<WebcamApiResponse>('GET', '/webcam'),
        ]);
        if (!alive) return;
        setGate(g.config);
        setCam(w.config);
        applyHardware(w.hardware);
        void refreshDevices();
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : 'ZeroFrame does not answer right now.');
      }
    })();

    // Light 5s poll so the hardware status badge updates live when a match starts/stops recording.
    const pollId = window.setInterval(() => {
      void call<WebcamApiResponse>('GET', '/webcam')
        .then((w) => {
          if (!alive) return;
          applyHardware(w.hardware);
          if (camTimer.current === null) {
            setCam(w.config);
          }
        })
        .catch(() => {
          // Keep last known status silently during transient disconnects.
        });
    }, HARDWARE_POLL_MS);

    const timers = gateTimers.current;
    return () => {
      alive = false;
      mountedRef.current = false;
      window.clearInterval(pollId);
      if (camTimer.current) clearTimeout(camTimer.current);
      Object.values(timers).forEach((t) => t && clearTimeout(t));
      stopPreview();
    };
  }, [refreshDevices, applyHardware, stopPreview]);

  const startPreview = useCallback(async () => {
    if (previewStarting || previewActive) return;
    if (captureModeRef.current === 'off' || hardwareActiveRef.current) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setPreviewError('The camera preview does not work here.');
      return;
    }

    const reqId = ++previewReqIdRef.current;
    const isStale = () =>
      !mountedRef.current ||
      reqId !== previewReqIdRef.current ||
      captureModeRef.current === 'off' ||
      hardwareActiveRef.current;
    setPreviewStarting(true);
    setPreviewError(null);
    setObsPreviewMsg(null);

    try {
      const idealVideo = { width: { ideal: 640 }, height: { ideal: 360 } };
      let matchedDeviceId: string | null = null;
      const targetName = cam?.deviceName?.trim().toLowerCase() ?? '';
      if (targetName && typeof navigator.mediaDevices.enumerateDevices === 'function') {
        try {
          const list = await navigator.mediaDevices.enumerateDevices();
          const match = list.find(
            (d) =>
              d.kind === 'videoinput' &&
              Boolean(d.deviceId) &&
              Boolean(d.label) &&
              d.label.toLowerCase().includes(targetName),
          );
          if (match) matchedDeviceId = match.deviceId;
        } catch {
          // Fall back to default camera constraints below.
        }
      }

      let stream: MediaStream;
      if (matchedDeviceId) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: matchedDeviceId }, ...idealVideo },
            audio: false,
          });
        } catch (err) {
          const errName = err instanceof Error ? err.name : '';
          if (errName === 'OverconstrainedError' || errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
            stream = await navigator.mediaDevices.getUserMedia({
              video: idealVideo,
              audio: false,
            });
          } else {
            throw err;
          }
        }
      } else {
        stream = await navigator.mediaDevices.getUserMedia({
          video: idealVideo,
          audio: false,
        });
      }

      if (isStale()) {
        stream.getTracks().forEach((t) => t.stop());
        if (mountedRef.current) setPreviewStarting(false);
        return;
      }

      stream.getVideoTracks().forEach((track) => {
        track.addEventListener(
          'ended',
          () => {
            if (streamRef.current === stream) {
              stopPreview();
              if (mountedRef.current) {
                setPreviewError('The camera stopped. It was unplugged, or another app uses it.');
              }
            }
          },
          { once: true },
        );
      });

      streamRef.current = stream;
      setPreviewActive(true);
      setPreviewStarting(false);
      if (previewVideoRef.current) {
        previewVideoRef.current.srcObject = stream;
        void previewVideoRef.current.play().catch(() => {});
      }
    } catch (err) {
      if (!mountedRef.current || reqId !== previewReqIdRef.current) return;
      setPreviewStarting(false);
      setPreviewError(formatPreviewError(err));
    }
  }, [cam?.deviceName, previewActive, previewStarting, stopPreview]);

  const handleOpenObsPreview = useCallback(async () => {
    if (obsPreviewBusy) return;
    setObsPreviewBusy(true);
    setObsPreviewMsg(null);
    try {
      await call<{ ok?: boolean; error?: string }>('POST', '/webcam/obs-preview');
      setObsPreviewMsg({ text: 'The OBS preview is open.', tone: 'muted' });
      if (toast) toast('The OBS preview is open.', 'mint');
    } catch (e) {
      setObsPreviewMsg({
        text: e instanceof Error ? e.message : 'Start OBS first.',
        tone: 'error',
      });
    } finally {
      if (mountedRef.current) setObsPreviewBusy(false);
    }
  }, [obsPreviewBusy, toast]);

  const patchGate = (ch: Channel, patch: Partial<GateConfig>) => {
    const isToggle = 'enabled' in patch || 'rnnoiseEnabled' in patch;
    setGate((cur) => (cur ? { ...cur, [ch]: { ...cur[ch], ...patch, ...(patch.preset || isToggle ? {} : { preset: 'custom' as GatePreset }) } } : cur));
    const pending = gateTimers.current[ch];
    if (pending) clearTimeout(pending);
    // A preset sets every value itself.
    gatePending.current[ch] = patch.preset ? patch : { ...gatePending.current[ch], ...patch };
    const send = async () => {
      const all = gatePending.current[ch] ?? {};
      delete gatePending.current[ch];
      try {
        const r = await call<{ config: GateState; obs: Record<Channel, { applied: boolean }> }>('POST', '/noise-gate', { [ch]: all });
        setGate(r.config);
        setError(null);
        if (toast) {
          if ('rnnoiseEnabled' in patch) {
            toast(`Noise removal for the mic is ${patch.rnnoiseEnabled ? 'on' : 'off'}${r.obs[ch].applied ? '' : '. OBS gets it when it is connected.'}`, 'mint');
          } else if ('enabled' in patch) {
            toast(`Noise gate for ${ch === 'mic' ? 'your mic' : 'voice chat'} is ${patch.enabled ? 'on' : 'off'}${r.obs[ch].applied ? '' : '. OBS gets it when it is connected.'}`, 'mint');
          }
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'The noise gate could not be changed.');
      }
    };
    // Presets/toggles are instant; slider drags are debounced.
    if (patch.preset || isToggle) void send();
    else gateTimers.current[ch] = setTimeout(send, 250);
  };

  const patchCam = (patch: Partial<WebcamConfig>, immediate = false) => {
    if (patch.captureMode === 'off') {
      captureModeRef.current = 'off';
      stopPreview();
      setPreviewError(null);
    }
    setCam((cur) => (cur ? { ...cur, ...patch } : cur));
    if (camTimer.current) {
      clearTimeout(camTimer.current);
      camTimer.current = null;
    }
    camPending.current = { ...camPending.current, ...patch };
    const send = async () => {
      camTimer.current = null;
      const all = camPending.current;
      camPending.current = {};
      try {
        const r = await call<WebcamApiResponse>('POST', '/webcam', all);
        setCam(r.config);
        applyHardware(r.hardware);
        setError(null);
        if ('captureMode' in patch && toast) {
          const labelText = patch.captureMode === 'sidecar' ? 'own file' : patch.captureMode === 'baked_in' ? 'part of the video' : 'off';
          toast(`Camera: ${labelText}`, 'mint');
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'The webcam could not be changed.');
      }
    };
    if (immediate) void send();
    else camTimer.current = setTimeout(send, 200);
  };

  return {
    gate, cam, hardware, devices, loadingDevices, error, previewActive, previewStarting, previewError, obsPreviewBusy, obsPreviewMsg, previewVideoRef,
    refreshDevices, startPreview, stopPreview, clearPreviewError: () => setPreviewError(null), handleOpenObsPreview, patchGate, patchCam,
  };
}
export type AudioWebcam = ReturnType<typeof useAudioWebcam>;

function GateRows({ channel, cfg, onChange }: { channel: Channel; cfg: GateConfig; onChange: (patch: Partial<GateConfig>) => void }) {
  const tune = (label: string, key: 'closeThresholdDb' | 'openThresholdDb' | 'attackMs' | 'holdMs' | 'releaseMs', min: number, max: number, unit: string) => (
    <Row label={label}><Range label={label} value={cfg[key]} min={min} max={max} unit={unit} onChange={(v) => onChange({ [key]: v } as Partial<GateConfig>)} /></Row>
  );
  return (
    <>
      <S id={`gate-${channel}`}>
        <SwitchRow label="Noise gate" hint={channel === 'mic' ? 'Closes the mic while you are not talking, so fan and keyboard are not recorded in the pauses' : 'Silent while none of your friends speaks'} on={cfg.enabled} onChange={(v) => onChange({ enabled: v })} />
      </S>
      {cfg.enabled && (
        <S id={`room-${channel}`}>
          <Row label="Made for">
            <Seg
              label={channel === 'mic' ? 'Your room' : 'Room of your friends'}
              value={cfg.preset}
              options={[...PRESETS.map((x) => [x.id, x.label] as const), ...(cfg.preset === 'custom' ? [['custom', 'Custom'] as const] : [])] as ReadonlyArray<readonly [GatePreset, string]>}
              onChange={(v) => v !== 'custom' && onChange({ preset: v })}
            />
            <Pop
              label="Fine tuning of the noise gate"
              width="27rem"
              className="se-pop"
              button={(open, toggle) => <IconBtn n="gear" label="Fine tuning" aria-expanded={open} onClick={toggle} />}
            >
              {() => (
                <>
                  {tune('Closes below', 'closeThresholdDb', -80, 0, 'dB')}
                  {tune('Opens above', 'openThresholdDb', -80, 0, 'dB')}
                  {tune('Opens in', 'attackMs', 1, 200, 'ms')}
                  {tune('Stays open', 'holdMs', 0, 500, 'ms')}
                  {tune('Closes in', 'releaseMs', 1, 500, 'ms')}
                </>
              )}
            </Pop>
          </Row>
        </S>
      )}
    </>
  );
}

export function MicPanel({ av }: { av: AudioWebcam }) {
  const { gate } = av;
  return (
    <Panel title="Your mic">
      {!gate ? <p className={av.error ? 'se-err' : 'se-note'} role={av.error ? 'alert' : undefined}>{av.error ?? 'Loading…'}</p> : (
        <>
          <GateRows channel="mic" cfg={gate.mic} onChange={(patch) => av.patchGate('mic', patch)} />
          <S id="denoise">
            <SwitchRow label="Remove wind and fan noise" hint="Changes your mic in the recording for good. For a single clip you can also do it later." on={Boolean(gate.mic.rnnoiseEnabled)} onChange={(v) => av.patchGate('mic', { rnnoiseEnabled: v })} />
          </S>
        </>
      )}
    </Panel>
  );
}

export function VoicePanel({ av }: { av: AudioWebcam }) {
  return av.gate ? (
    <Panel title="Voice chat (Discord)"><GateRows channel="discord" cfg={av.gate.discord} onChange={(patch) => av.patchGate('discord', patch)} /></Panel>
  ) : null;
}

function Position({ cfg, hardware, previewActive, previewVideoRef }: { cfg: WebcamConfig; hardware: WebcamHardwareStatus | null; previewActive: boolean; previewVideoRef: RefObject<HTMLVideoElement> }) {
  const pos = previewPos(cfg);
  const isCircle = cfg.shape === 'circle';
  const [frame, setFrame] = useState<string | null>(null);
  const [noSignal, setNoSignal] = useState(false);
  const mode = modeOf(cfg);
  // Only poll OBS JPEG frames when local <video> preview is off and OBS is actively running the camera
  // (or controller does not yet report hardware status).
  const obsFrameActive = !previewActive && mode === 'baked_in' && Boolean(cfg.deviceName) && (hardware === null || hardware.reason === 'obs_baked_in');

  useEffect(() => {
    if (!obsFrameActive) {
      setFrame(null);
      setNoSignal(false);
      return undefined;
    }
    let cancelled = false;
    let busy = false;
    const tick = () => {
      if (busy || document.visibilityState !== 'visible') return;
      busy = true;
      fetch(capturePreviewUrl('webcam', 480), { cache: 'no-store' })
        .then(async (r) => {
          if (cancelled) return;
          if (r.status === 204 || !r.ok) {
            setNoSignal(true);
            return;
          }
          const url = URL.createObjectURL(await r.blob());
          setFrame(url);
          setNoSignal(false);
        })
        .catch(() => !cancelled && setNoSignal(true))
        .finally(() => {
          busy = false;
        });
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [obsFrameActive, cfg.deviceName]);

  useEffect(() => () => {
    if (frame) URL.revokeObjectURL(frame);
  }, [frame]);

  const mirror = cfg.mirrorHorizontal ? 'mir' : undefined;
  return (
    <div className="se-frame" aria-label="Where the camera will be shown">
      <div
        className={`se-camera ${cfg.borderAccent ? 'edge' : ''}`}
        style={{
          left: `${pos.x}%`,
          top: `${pos.y}%`,
          width: `${pos.w}%`,
          height: isCircle ? undefined : `${pos.h}%`,
          aspectRatio: isCircle ? '1 / 1' : undefined,
          borderRadius: isCircle ? '50%' : cfg.shape === 'rounded' ? '.6rem' : 0,
          opacity: Math.max(0, Math.min(1, cfg.opacity / 100)),
        }}
      >
        {previewActive ? (
          <video ref={previewVideoRef} autoPlay playsInline muted aria-label="Live webcam preview" className={mirror} />
        ) : frame ? (
          <img src={frame} alt="Live webcam" className={mirror} />
        ) : (
          <span>{obsFrameActive && noSignal ? 'No signal' : 'You'}</span>
        )}
      </div>
    </div>
  );
}

function cameraState(mode: WebcamCaptureMode, hardware: WebcamHardwareStatus | null, previewActive: boolean): readonly ['rec' | 'on' | 'ok' | '', string] {
  if (hardware?.reason === 'sidecar_recording') return ['rec', 'Camera on, own file is being recorded'];
  if (hardware?.reason === 'obs_baked_in') return ['rec', 'Camera on, part of the video'];
  if (previewActive) return ['on', 'Camera on, preview only'];
  if (hardware?.error) return ['on', 'Webcam not recorded last match'];
  return mode === 'off' ? ['', 'Camera off'] : ['ok', 'Camera off, starts with the match'];
}

const MODE_HINT: Record<WebcamCaptureMode, string> = {
  off: 'The camera is not recorded',
  baked_in: 'The camera picture is in every recording and cannot be taken out later',
  sidecar: 'The match video stays clean. After the match you decide for each clip if your camera is shown.',
};

export function WebcamPanel({ av }: { av: AudioWebcam }) {
  const { cam, hardware, previewActive, patchCam } = av;
  if (!cam) return <Panel title="Webcam"><p className={av.error ? 'se-err' : 'se-note'} role={av.error ? 'alert' : undefined}>{av.error ?? 'Loading…'}</p></Panel>;
  const mode = modeOf(cam);
  const off = mode === 'off';
  const options = cam.deviceName && !av.devices.includes(cam.deviceName) ? [cam.deviceName, ...av.devices] : av.devices;
  const [tone, text] = cameraState(mode, hardware, previewActive);
  const canStart = !off && !hardware?.active && !av.previewStarting;
  return (
    <Panel title="Webcam" right={<span role="status" aria-live="polite" className="dim"><State tone={tone}>{text}</State></span>}>
      {av.error && <p className="se-err" role="alert">{av.error}</p>}
      <S id="webcam">
        <Row tall label="Record the camera" hint={MODE_HINT[mode]}>
          <Seg label="Record the camera" value={mode} options={WEBCAM_MODES.map((m) => [m.id, m.label] as const)} onChange={(id) => patchCam({ captureMode: id, enabled: id !== 'off' }, true)} />
        </Row>
      </S>
      {hardware?.error && !hardware.active && <p className="se-err" role="alert">{hardware.error} ZeroFrame tries again at the next match.</p>}
      {(!off || previewActive) && (
        <>
          <S id="camera">
            <Row label="Camera">
              <Select label="Camera" value={cam.deviceName ?? ''} disabled={off} onChange={(v) => patchCam({ deviceName: v || null })} options={[['', options.length ? 'Choose a camera…' : 'No camera found'], ...options.map((d) => [d, d] as const)]} />
              <IconBtn n="loop" label={av.loadingDevices ? 'Looking for cameras…' : 'Look for cameras again'} disabled={av.loadingDevices} onClick={() => void av.refreshDevices()} />
            </Row>
          </S>
          <S id="camwhen">
            <Row label="Record it in">
              <Check on={cam.includeInFullMatch} disabled={off} onChange={(v) => patchCam({ includeInFullMatch: v })}>Matches</Check>
              <Check on={cam.includeInFullSession} disabled={off} onChange={(v) => patchCam({ includeInFullSession: v })}>Whole sessions</Check>
            </Row>
          </S>
          <S id="camplace">
            <div className="se-cam">
              <div>
                <Position cfg={cam} hardware={hardware} previewActive={previewActive} previewVideoRef={av.previewVideoRef} />
                <div className="row wrap" style={{ paddingTop: '.7rem' }}>
                  <Btn
                    size="sm"
                    on={previewActive}
                    disabled={previewActive ? false : !canStart}
                    title={previewActive ? 'Switches the camera off again' : hardware?.active ? 'The camera is recording right now' : 'Shows your camera here. Nothing is recorded.'}
                    onClick={() => {
                      if (previewActive) {
                        av.stopPreview();
                        av.clearPreviewError();
                      } else void av.startPreview();
                    }}
                  >
                    {previewActive ? 'Stop the preview' : av.previewStarting ? 'Starting…' : 'Show my camera'}
                  </Btn>
                  <Btn size="sm" disabled={av.obsPreviewBusy} onClick={() => void av.handleOpenObsPreview()}>{av.obsPreviewBusy ? 'Opening…' : 'OBS preview'}</Btn>
                </div>
                {av.previewError && <p className="se-err" role="alert">{av.previewError}</p>}
                {av.obsPreviewMsg && <p className={av.obsPreviewMsg.tone === 'error' ? 'se-err' : 'se-note'} role={av.obsPreviewMsg.tone === 'error' ? 'alert' : 'status'}>{av.obsPreviewMsg.text}</p>}
              </div>
              <div>
                <Row label="Corner"><Select label="Corner" value={cam.corner} disabled={off} options={CORNERS.map((c) => [c.id, c.label] as const)} onChange={(v) => patchCam({ corner: v })} /></Row>
                {cam.corner === 'custom' && (
                  <Row label="Place, in %">
                    <input type="number" aria-label="From the left, in %" min={0} max={100} value={Math.round(cam.xPct)} disabled={off} onChange={(e) => patchCam({ xPct: Number(e.target.value) })} />
                    <input type="number" aria-label="From the top, in %" min={0} max={100} value={Math.round(cam.yPct)} disabled={off} onChange={(e) => patchCam({ yPct: Number(e.target.value) })} />
                  </Row>
                )}
                <Row label="Shape"><Select label="Shape" value={cam.shape} disabled={off} options={SHAPES.map((c) => [c.id, c.label] as const)} onChange={(v) => patchCam({ shape: v })} /></Row>
                <Row label="Size"><Range label="Size" value={cam.widthPct} min={12} max={35} unit="%" disabled={off} onChange={(v) => patchCam({ widthPct: v })} /></Row>
                <Row label="Opacity"><Range label="Opacity" value={cam.opacity} min={0} max={100} unit="%" disabled={off} onChange={(v) => patchCam({ opacity: v })} /></Row>
                <div className="row wrap se-checks" style={{ paddingTop: '.4rem' }}>
                  <Check on={cam.mirrorHorizontal} disabled={off} onChange={(v) => patchCam({ mirrorHorizontal: v })}>Mirror it</Check>
                  <Check on={cam.borderAccent} disabled={off} onChange={(v) => patchCam({ borderAccent: v })}>Coloured border</Check>
                </div>
              </div>
            </div>
          </S>
        </>
      )}
    </Panel>
  );
}
