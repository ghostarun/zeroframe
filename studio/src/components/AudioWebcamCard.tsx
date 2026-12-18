import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { capturePreviewUrl } from '../api';

type Channel = 'mic' | 'discord';
type GatePreset = 'quiet_room' | 'wind_fan' | 'loud_keyboard' | 'custom';
type Corner = 'bottom_right' | 'bottom_left' | 'top_right' | 'top_left' | 'custom';
type Shape = 'rounded' | 'rect' | 'circle';

interface GateConfig {
  enabled: boolean;
  closeThresholdDb: number;
  openThresholdDb: number;
  attackMs: number;
  holdMs: number;
  releaseMs: number;
  preset: GatePreset;
}
type GateState = Record<Channel, GateConfig>;

interface WebcamConfig {
  enabled: boolean;
  deviceName: string | null;
  includeInFullMatch: boolean;
  includeInFullSession: boolean;
  corner: Corner;
  xPct: number;
  yPct: number;
  widthPct: number;
  shape: Shape;
  mirrorHorizontal: boolean;
  opacity: number;
  borderAccent: boolean;
}

export interface AudioWebcamCardProps {
  onToast?: (message: string, tone?: 'mint' | 'accent') => void;
}

const BASE = '/api/capture/av';
const MARGIN = 2;

const CHANNELS: { id: Channel; label: string }[] = [
  { id: 'mic', label: 'Mic (Track 4)' },
  { id: 'discord', label: 'Discord (Track 3)' },
];

const PRESETS: { id: Exclude<GatePreset, 'custom'>; label: string }[] = [
  { id: 'quiet_room', label: 'Quiet Room' },
  { id: 'wind_fan', label: 'Wind / Fan (-38 dB)' },
  { id: 'loud_keyboard', label: 'Keyboard (-32 dB)' },
];

const CORNERS: { id: Corner; label: string }[] = [
  { id: 'top_left', label: 'Top Left' },
  { id: 'top_right', label: 'Top Right' },
  { id: 'bottom_left', label: 'Bottom Left' },
  { id: 'bottom_right', label: 'Bottom Right' },
  { id: 'custom', label: 'Custom' },
];

const SHAPES: { id: Shape; label: string }[] = [
  { id: 'rounded', label: 'Rounded' },
  { id: 'rect', label: 'Rect' },
  { id: 'circle', label: 'Circle' },
];

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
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

const card: CSSProperties = {
  background: 'var(--bg-card)',
  border: '1px solid var(--border)',
  borderRadius: 12,
  padding: 18,
  display: 'flex',
  flexDirection: 'column',
  gap: 18,
  color: 'var(--ink)',
  fontVariantNumeric: 'tabular-nums',
  fontSize: 13,
};
const section: CSSProperties = {
  border: '1px solid var(--border)',
  borderRadius: 10,
  padding: 14,
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
};
const heading: CSSProperties = { fontSize: 14, fontWeight: 700, margin: 0 };
const dim: CSSProperties = { fontSize: 12, color: 'var(--ink-dim)' };
const label: CSSProperties = { fontSize: 12, color: 'var(--ink-dim)', letterSpacing: '0.06em', textTransform: 'uppercase' };
const row: CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' };
const pill = (active: boolean, disabled = false): CSSProperties => ({
  padding: '6px 12px',
  fontSize: 12,
  borderRadius: 10,
  border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
  background: active ? 'rgba(124,92,255,0.18)' : 'transparent',
  color: active ? 'var(--ink)' : 'var(--ink-dim)',
  cursor: disabled ? 'not-allowed' : 'pointer',
  opacity: disabled ? 0.5 : 1,
});
const select: CSSProperties = {
  background: 'var(--bg-elevated, rgba(255,255,255,0.04))',
  color: 'var(--ink)',
  border: '1px solid var(--border)',
  borderRadius: 10,
  padding: '6px 10px',
  fontSize: 12,
  minWidth: 220,
};
const numInput: CSSProperties = { ...select, minWidth: 0, width: 72 };

function Toggle({ checked, onChange, text, disabled }: { checked: boolean; onChange: (v: boolean) => void; text: string; disabled?: boolean }) {
  return (
    <label style={{ ...row, gap: 8, fontSize: 12, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1 }}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{text}</span>
    </label>
  );
}

function Slider({
  text, value, min, max, step = 1, unit, onChange, disabled,
}: { text: string; value: number; min: number; max: number; step?: number; unit: string; onChange: (v: number) => void; disabled?: boolean }) {
  return (
    <label style={{ display: 'grid', gridTemplateColumns: '130px 1fr 72px', alignItems: 'center', gap: 10, fontSize: 12 }}>
      <span style={{ color: 'var(--ink-dim)' }}>{text}</span>
      <input type="range" min={min} max={max} step={step} value={value} disabled={disabled} onChange={(e) => onChange(Number(e.target.value))} />
      <span style={{ textAlign: 'right' }}>{value} {unit}</span>
    </label>
  );
}

function GateEditor({ channel, title, cfg, onChange }: { channel: Channel; title: string; cfg: GateConfig; onChange: (patch: Partial<GateConfig>) => void }) {
  const off = !cfg.enabled;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: '1 1 320px', minWidth: 300 }} data-channel={channel}>
      <div style={{ ...row, justifyContent: 'space-between' }}>
        <strong style={{ fontSize: 13 }}>{title}</strong>
        <Toggle checked={cfg.enabled} onChange={(v) => onChange({ enabled: v })} text={cfg.enabled ? 'Gate on' : 'Gate off'} />
      </div>
      <div style={row}>
        {PRESETS.map((p) => (
          <button key={p.id} type="button" style={pill(cfg.preset === p.id)} onClick={() => onChange({ preset: p.id })}>
            {p.label}
          </button>
        ))}
        {cfg.preset === 'custom' && <span style={pill(true, true)}>Custom</span>}
      </div>
      <Slider text="Close threshold" value={cfg.closeThresholdDb} min={-80} max={0} unit="dB" disabled={off} onChange={(v) => onChange({ closeThresholdDb: v })} />
      <Slider text="Open threshold" value={cfg.openThresholdDb} min={-80} max={0} unit="dB" disabled={off} onChange={(v) => onChange({ openThresholdDb: v })} />
      <Slider text="Attack" value={cfg.attackMs} min={1} max={200} unit="ms" disabled={off} onChange={(v) => onChange({ attackMs: v })} />
      <Slider text="Hold" value={cfg.holdMs} min={0} max={500} unit="ms" disabled={off} onChange={(v) => onChange({ holdMs: v })} />
      <Slider text="Release" value={cfg.releaseMs} min={1} max={500} unit="ms" disabled={off} onChange={(v) => onChange({ releaseMs: v })} />
    </div>
  );
}

function PositionPreview({ cfg }: { cfg: WebcamConfig }) {
  const p = previewPos(cfg);
  const radius = cfg.shape === 'circle' ? '50%' : cfg.shape === 'rounded' ? 10 : 2;
  const [frame, setFrame] = useState<string | null>(null);
  const [noSignal, setNoSignal] = useState(false);
  const camOn = cfg.enabled && Boolean(cfg.deviceName);

  // Real camera frames straight from the OBS webcam input (~1 fps, only while this card is visible).
  useEffect(() => {
    if (!camOn) {
      setFrame(null);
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
          setFrame((prev) => {
            if (prev) URL.revokeObjectURL(prev);
            return url;
          });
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
  }, [camOn, cfg.deviceName]);

  return (
    <div
      aria-label="Webcam live preview and position"
      style={{
        position: 'relative',
        width: 320,
        aspectRatio: '16 / 9',
        background: 'linear-gradient(135deg, #14161f, #0b0c12)',
        border: '1px solid var(--border)',
        borderRadius: 10,
        overflow: 'hidden',
        flex: '0 0 auto',
      }}
    >
      <div
        style={{
          position: 'absolute',
          left: `${p.x}%`,
          top: `${p.y}%`,
          width: `${p.w}%`,
          height: `${p.h}%`,
          borderRadius: radius,
          background: frame ? '#000' : 'rgba(124,92,255,0.45)',
          opacity: Math.max(0.15, cfg.opacity / 100),
          border: cfg.borderAccent ? '2px solid var(--accent)' : '1px solid rgba(255,255,255,0.25)',
          boxSizing: 'border-box',
          overflow: 'hidden',
          display: 'grid',
          placeItems: 'center',
          fontSize: 11,
          color: 'var(--ink)',
        }}
      >
        {frame ? (
          <img
            src={frame}
            alt="Live webcam"
            style={{
              width: '100%',
              height: '100%',
              objectFit: 'cover',
              transform: cfg.mirrorHorizontal ? 'scaleX(-1)' : undefined,
            }}
          />
        ) : (
          <span style={{ textAlign: 'center', padding: 2 }}>
            {!camOn ? 'CAM off' : noSignal ? 'No signal' : 'CAM…'}
          </span>
        )}
      </div>
    </div>
  );
}

export default function AudioWebcamCard({ onToast }: AudioWebcamCardProps) {
  const [gate, setGate] = useState<GateState | null>(null);
  const [cam, setCam] = useState<WebcamConfig | null>(null);
  const [devices, setDevices] = useState<string[]>([]);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const camTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gateTimers = useRef<Partial<Record<Channel, ReturnType<typeof setTimeout>>>>({});
  const toast = onToast;

  const refreshDevices = useCallback(async () => {
    setLoadingDevices(true);
    try {
      const r = await call<{ devices: string[] }>('GET', '/webcam/devices');
      setDevices(r.devices);
    } catch (e) {
      setDevices([]);
      setError(e instanceof Error ? e.message : 'Could not list webcams.');
    } finally {
      setLoadingDevices(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [g, w] = await Promise.all([
          call<{ config: GateState }>('GET', '/noise-gate'),
          call<{ config: WebcamConfig }>('GET', '/webcam'),
        ]);
        if (!alive) return;
        setGate(g.config);
        setCam(w.config);
        void refreshDevices();
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : 'Controller unreachable.');
      }
    })();
    const timers = gateTimers.current;
    return () => {
      alive = false;
      if (camTimer.current) clearTimeout(camTimer.current);
      Object.values(timers).forEach((t) => t && clearTimeout(t));
    };
  }, [refreshDevices]);

  const patchGate = (ch: Channel, patch: Partial<GateConfig>) => {
    setGate((cur) => (cur ? { ...cur, [ch]: { ...cur[ch], ...patch, ...(patch.preset ? {} : 'enabled' in patch ? {} : { preset: 'custom' as GatePreset }) } } : cur));
    const pending = gateTimers.current[ch];
    if (pending) clearTimeout(pending);
    const send = async () => {
      try {
        const r = await call<{ config: GateState; obs: Record<Channel, { applied: boolean }> }>('POST', '/noise-gate', { [ch]: patch });
        setGate(r.config);
        setError(null);
        if ('enabled' in patch && toast) toast(`${ch === 'mic' ? 'Mic' : 'Discord'} noise gate ${patch.enabled ? 'on' : 'off'}${r.obs[ch].applied ? '' : ' (saved; applies when OBS connects)'}`, 'mint');
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Noise gate update failed.');
      }
    };
    // Presets/toggles are instant; slider drags are debounced.
    if (patch.preset || 'enabled' in patch) void send();
    else gateTimers.current[ch] = setTimeout(send, 250);
  };

  const patchCam = (patch: Partial<WebcamConfig>) => {
    setCam((cur) => (cur ? { ...cur, ...patch } : cur));
    if (camTimer.current) clearTimeout(camTimer.current);
    camTimer.current = setTimeout(async () => {
      try {
        const r = await call<{ config: WebcamConfig }>('POST', '/webcam', patch);
        setCam(r.config);
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Webcam update failed.');
      }
    }, 200);
  };

  if (!gate || !cam) {
    return (
      <section style={card} aria-label="Audio and webcam">
        <h3 style={heading}>Noise Gate &amp; Webcam</h3>
        <span style={dim}>{error ?? 'Loading…'}</span>
      </section>
    );
  }

  const deviceOptions = cam.deviceName && !devices.includes(cam.deviceName) ? [cam.deviceName, ...devices] : devices;
  const camOff = !cam.enabled;

  return (
    <section style={card} aria-label="Audio and webcam">
      {error && <div style={{ ...dim, color: 'var(--danger, #ff6b6b)' }} role="alert">{error}</div>}

      <div style={section}>
        <div>
          <h3 style={heading}>Noise Gate (Mic &amp; Discord)</h3>
          <span style={dim}>Cuts fan, wind and keyboard bleed before it reaches the recording. Each channel is independent.</span>
        </div>
        <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
          {CHANNELS.map((c) => (
            <GateEditor key={c.id} channel={c.id} title={c.label} cfg={gate[c.id]} onChange={(p) => patchGate(c.id, p)} />
          ))}
        </div>
      </div>

      <div style={section}>
        <div style={{ ...row, justifyContent: 'space-between' }}>
          <div>
            <h3 style={heading}>Webcam Overlay (Full Session &amp; Full Match)</h3>
            <span style={dim}>Burned into the recording; clips and exports inherit it.</span>
          </div>
          <Toggle checked={cam.enabled} onChange={(v) => patchCam({ enabled: v })} text={cam.enabled ? 'Webcam on' : 'Webcam off'} />
        </div>

        <div style={row}>
          <span style={label}>Device</span>
          <select
            style={select}
            value={cam.deviceName ?? ''}
            disabled={camOff}
            onChange={(e) => patchCam({ deviceName: e.target.value || null })}
          >
            <option value="">{deviceOptions.length ? 'Select a webcam…' : 'No webcams found'}</option>
            {deviceOptions.map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
          <button type="button" style={pill(false, loadingDevices)} disabled={loadingDevices} onClick={() => void refreshDevices()}>
            {loadingDevices ? 'Scanning…' : 'Refresh'}
          </button>
        </div>

        <div style={row}>
          <Toggle checked={cam.includeInFullMatch} disabled={camOff} onChange={(v) => patchCam({ includeInFullMatch: v })} text="Include in Full Match" />
          <Toggle checked={cam.includeInFullSession} disabled={camOff} onChange={(v) => patchCam({ includeInFullSession: v })} text="Include in Full Session" />
        </div>

        <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: '1 1 320px', minWidth: 300 }}>
            <div>
              <div style={label}>Corner position</div>
              <div style={{ ...row, marginTop: 6 }}>
                {CORNERS.map((c) => (
                  <button key={c.id} type="button" disabled={camOff} style={pill(cam.corner === c.id, camOff)} onClick={() => patchCam({ corner: c.id })}>
                    {c.label}
                  </button>
                ))}
              </div>
              {cam.corner === 'custom' && (
                <div style={{ ...row, marginTop: 8 }}>
                  <label style={{ ...row, gap: 6, fontSize: 12 }}>
                    <span style={dim}>X %</span>
                    <input type="number" min={0} max={100} style={numInput} value={Math.round(cam.xPct)} disabled={camOff} onChange={(e) => patchCam({ xPct: Number(e.target.value) })} />
                  </label>
                  <label style={{ ...row, gap: 6, fontSize: 12 }}>
                    <span style={dim}>Y %</span>
                    <input type="number" min={0} max={100} style={numInput} value={Math.round(cam.yPct)} disabled={camOff} onChange={(e) => patchCam({ yPct: Number(e.target.value) })} />
                  </label>
                </div>
              )}
            </div>

            <Slider text="Window size" value={cam.widthPct} min={12} max={35} unit="%" disabled={camOff} onChange={(v) => patchCam({ widthPct: v })} />

            <div>
              <div style={label}>Shape</div>
              <div style={{ ...row, marginTop: 6 }}>
                {SHAPES.map((s) => (
                  <button key={s.id} type="button" disabled={camOff} style={pill(cam.shape === s.id, camOff)} onClick={() => patchCam({ shape: s.id })}>
                    {s.label}
                  </button>
                ))}
              </div>
            </div>

            <Slider text="Opacity" value={cam.opacity} min={0} max={100} unit="%" disabled={camOff} onChange={(v) => patchCam({ opacity: v })} />

            <div style={row}>
              <Toggle checked={cam.mirrorHorizontal} disabled={camOff} onChange={(v) => patchCam({ mirrorHorizontal: v })} text="Mirror Horizontal" />
              <Toggle checked={cam.borderAccent} disabled={camOff} onChange={(v) => patchCam({ borderAccent: v })} text="Accent border" />
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={label}>Webcam preview (live camera, on-screen position)</div>
            <PositionPreview cfg={cam} />
          </div>
        </div>
      </div>
    </section>
  );
}
