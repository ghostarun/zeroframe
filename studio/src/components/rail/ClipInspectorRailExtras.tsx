import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  AlertTriangle,
  Camera,
  Download,
  FlipHorizontal2,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import type { WebcamSidecarRecord } from '../../api';

export interface MicCleanupState {
  windCut90Hz: boolean;
  fanDenoise: boolean;
  noiseGate: boolean;
  normalize: boolean;
}

export interface WebcamOverlayPreviewState {
  enabled: boolean;
  sidecarId: string | null;
  streamUrl: string | null;
  corner: 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';
  widthPct: number;
  shape: 'rounded' | 'circle';
  mirrorHorizontal: boolean;
}

export type AudioMixPresetId = 'gameplay_only' | 'game_and_mic' | 'full_squad';
export type QuickExportTarget =
  | 'discord_10mb'
  | 'discord_25mb'
  | 'full_quality'
  | 'shorts_9_16';

export interface ClipInspectorRailExtrasProps {
  matchId: string | null;
  clipId: string | null;
  hasMultiTrackAudio: boolean;
  micCleanup: MicCleanupState;
  onMicCleanupChange: (next: MicCleanupState) => void;
  onApplyAudioPreset: (preset: AudioMixPresetId) => void;
  webcamState: WebcamOverlayPreviewState;
  onWebcamStateChange: (next: WebcamOverlayPreviewState) => void;
  onQuickExport?: (target: QuickExportTarget) => void;
}

const AUDIO_PRESETS: ReadonlyArray<{
  id: AudioMixPresetId;
  label: string;
  title: string;
}> = [
  { id: 'gameplay_only', label: 'Game only', title: 'Only the sound of the game' },
  { id: 'game_and_mic', label: 'Game + mic', title: 'The game and your mic' },
  { id: 'full_squad', label: 'Everyone', title: 'The game, Discord and your mic' },
];

const MIC_CLEANUP_CHIPS: ReadonlyArray<{
  key: keyof MicCleanupState;
  label: string;
  title: string;
}> = [
  { key: 'windCut90Hz', label: 'Less rumble', title: 'Takes out deep rumble and desk bumps' },
  { key: 'noiseGate', label: 'Quiet pauses', title: 'Turns the mic down while you are not talking' },
  { key: 'fanDenoise', label: 'Less fan noise', title: 'Takes out steady noise from fans and the room' },
  { key: 'normalize', label: 'Even volume', title: 'Makes your voice equally loud all the time' },
];

const CORNER_OPTIONS: ReadonlyArray<{
  id: WebcamOverlayPreviewState['corner'];
  label: string;
  title: string;
}> = [
  { id: 'top_left', label: 'TL', title: 'Top left corner' },
  { id: 'top_right', label: 'TR', title: 'Top right corner' },
  { id: 'bottom_left', label: 'BL', title: 'Bottom left corner' },
  { id: 'bottom_right', label: 'BR', title: 'Bottom right corner' },
];

const QUICK_EXPORT_TARGETS: ReadonlyArray<{
  id: QuickExportTarget;
  label: string;
  title: string;
}> = [
  { id: 'discord_10mb', label: 'Discord, 10 MB', title: 'Small file for Discord' },
  { id: 'discord_25mb', label: 'Discord, 25 MB', title: 'Better picture, for servers that allow 25 MB' },
  { id: 'full_quality', label: 'Full quality', title: 'Full size and best picture' },
  { id: 'shorts_9_16', label: '9:16 Shorts', title: 'Upright video for Shorts, Reels and TikTok' },
];

const MIN_WEBCAM_WIDTH_PCT = 15;
const MAX_WEBCAM_WIDTH_PCT = 32;

function buildSidecarStreamUrl(sidecarId: string): string {
  return `/api/webcam-sidecar/${encodeURIComponent(sidecarId)}/stream`;
}

function formatDurationShort(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const rounded = Math.round(sec);
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

const styles = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    marginTop: 10,
    color: 'var(--ink)',
  } satisfies CSSProperties,

  section: {
    background: 'var(--surface-2)',
    border: '1px solid var(--border)',
    borderRadius: 8,
    padding: '9px 10px',
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  } satisfies CSSProperties,

  sectionHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  } satisfies CSSProperties,

  sectionTitle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: '0.06em',
    textTransform: 'uppercase',
    color: 'var(--ink-muted)',
    margin: 0,
  } satisfies CSSProperties,

  subLabel: {
    fontSize: 11,
    color: 'var(--ink-muted)',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
  } satisfies CSSProperties,

  rowWrap: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 5,
  } satisfies CSSProperties,

  grid2: {
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: 5,
  } satisfies CSSProperties,

  grid4: {
    display: 'grid',
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
    gap: 4,
  } satisfies CSSProperties,

  note: {
    margin: 0,
    fontSize: 11,
    lineHeight: 1.35,
    color: 'var(--ink-muted)',
  } satisfies CSSProperties,

  amberNote: {
    margin: 0,
    fontSize: 11,
    lineHeight: 1.35,
    color: 'var(--amber)',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
  } satisfies CSSProperties,

  controlRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  } satisfies CSSProperties,

  controlLabel: {
    fontSize: 11,
    color: 'var(--ink-muted)',
    whiteSpace: 'nowrap',
  } satisfies CSSProperties,

  rangeInput: {
    flex: 1,
    minWidth: 0,
    accentColor: 'var(--accent)',
    cursor: 'pointer',
    height: 16,
  } satisfies CSSProperties,

  valueBadge: {
    fontSize: 11,
    fontVariantNumeric: 'tabular-nums',
    color: 'var(--ink)',
    minWidth: 30,
    textAlign: 'right',
  } satisfies CSSProperties,

  select: {
    width: '100%',
    background: 'var(--surface-2)',
    border: '1px solid var(--border)',
    borderRadius: 6,
    color: 'var(--ink)',
    fontSize: 11,
    padding: '4px 6px',
    outline: 'none',
  } satisfies CSSProperties,
};

function pillStyle(opts: {
  active?: boolean;
  tone?: 'accent' | 'mint' | 'amber';
  disabled?: boolean;
  hovered?: boolean;
  compact?: boolean;
}): CSSProperties {
  const { active = false, tone = 'accent', disabled = false, hovered = false, compact = false } = opts;
  const toneVar = tone === 'mint' ? 'var(--mint)' : tone === 'amber' ? 'var(--amber)' : 'var(--accent)';

  return {
    appearance: 'none',
    background: active
      ? `color-mix(in srgb, ${toneVar} 14%, transparent)`
      : hovered && !disabled
        ? 'color-mix(in srgb, var(--ink) 6%, transparent)'
        : 'transparent',
    border: `1px solid ${
      active ? toneVar : hovered && !disabled ? 'var(--ink-muted)' : 'var(--border)'
    }`,
    borderRadius: 6,
    color: disabled ? 'var(--ink-muted)' : active ? toneVar : 'var(--ink)',
    fontSize: 11,
    fontWeight: active ? 600 : 500,
    lineHeight: 1.2,
    padding: compact ? '4px 6px' : '5px 7px',
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.45 : 1,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    transition: 'border-color 120ms ease, background-color 120ms ease, color 120ms ease',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  };
}

function dotStyle(active: boolean, tone: 'accent' | 'mint' = 'mint'): CSSProperties {
  const toneVar = tone === 'mint' ? 'var(--mint)' : 'var(--accent)';
  return {
    width: 6,
    height: 6,
    borderRadius: 999,
    flexShrink: 0,
    background: active ? toneVar : 'transparent',
    border: `1px solid ${active ? toneVar : 'var(--border)'}`,
  };
}

export function ClipInspectorRailExtras({
  matchId,
  clipId,
  hasMultiTrackAudio,
  micCleanup,
  onMicCleanupChange,
  onApplyAudioPreset,
  webcamState,
  onWebcamStateChange,
  onQuickExport,
}: ClipInspectorRailExtrasProps) {
  const [sidecars, setSidecars] = useState<WebcamSidecarRecord[]>([]);
  const [sidecarLoading, setSidecarLoading] = useState(false);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [lastPresetByClip, setLastPresetByClip] = useState<{
    clipId: string | null;
    preset: AudioMixPresetId;
  } | null>(null);

  const webcamStateRef = useRef(webcamState);
  webcamStateRef.current = webcamState;
  const onWebcamStateChangeRef = useRef(onWebcamStateChange);
  onWebcamStateChangeRef.current = onWebcamStateChange;

  useEffect(() => {
    const trimmedMatchId = matchId?.trim() ?? '';
    if (!trimmedMatchId) {
      setSidecars([]);
      setSidecarLoading(false);
      const cur = webcamStateRef.current;
      if (cur.enabled || cur.sidecarId !== null || cur.streamUrl !== null) {
        onWebcamStateChangeRef.current({
          ...cur,
          enabled: false,
          sidecarId: null,
          streamUrl: null,
        });
      }
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    setSidecarLoading(true);

    fetch(`/api/webcam-sidecar/match/${encodeURIComponent(trimmedMatchId)}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return (await res.json()) as { sidecars?: WebcamSidecarRecord[] };
      })
      .then((payload) => {
        if (cancelled) return;
        const available = (payload.sidecars ?? []).filter((item) => item.available);
        setSidecars(available);

        const cur = webcamStateRef.current;
        if (available.length === 0) {
          if (cur.enabled || cur.sidecarId !== null || cur.streamUrl !== null) {
            onWebcamStateChangeRef.current({
              ...cur,
              enabled: false,
              sidecarId: null,
              streamUrl: null,
            });
          }
          return;
        }

        const existingMatch = cur.sidecarId
          ? available.find((item) => item.id === cur.sidecarId)
          : undefined;
        const chosen =
          existingMatch ??
          available.find((item) => item.status === 'completed') ??
          available[0];
        const nextStreamUrl = buildSidecarStreamUrl(chosen.id);

        if (cur.sidecarId !== chosen.id || cur.streamUrl !== nextStreamUrl) {
          onWebcamStateChangeRef.current({
            ...cur,
            sidecarId: chosen.id,
            streamUrl: nextStreamUrl,
          });
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setSidecars([]);
        const cur = webcamStateRef.current;
        if (cur.enabled || cur.sidecarId !== null || cur.streamUrl !== null) {
          onWebcamStateChangeRef.current({
            ...cur,
            enabled: false,
            sidecarId: null,
            streamUrl: null,
          });
        }
      })
      .finally(() => {
        if (!cancelled) setSidecarLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [matchId]);

  const activeSidecar = useMemo(() => {
    if (sidecars.length === 0) return null;
    return (
      (webcamState.sidecarId
        ? sidecars.find((item) => item.id === webcamState.sidecarId)
        : undefined) ??
      sidecars.find((item) => item.status === 'completed') ??
      sidecars[0]
    );
  }, [sidecars, webcamState.sidecarId]);

  const activeMicCleanupCount = useMemo(
    () =>
      Number(micCleanup.windCut90Hz) +
      Number(micCleanup.noiseGate) +
      Number(micCleanup.fanDenoise) +
      Number(micCleanup.normalize),
    [micCleanup],
  );

  const clampedWidthPct = Math.max(
    MIN_WEBCAM_WIDTH_PCT,
    Math.min(MAX_WEBCAM_WIDTH_PCT, Math.round(webcamState.widthPct)),
  );

  const highlightedPreset =
    hasMultiTrackAudio && lastPresetByClip && lastPresetByClip.clipId === clipId
      ? lastPresetByClip.preset
      : null;

  const canExport = Boolean(clipId && onQuickExport);
  const webcamOverlayActive = Boolean(activeSidecar && webcamState.enabled);

  const handleToggleMicChip = (key: keyof MicCleanupState) => {
    onMicCleanupChange({
      ...micCleanup,
      [key]: !micCleanup[key],
    });
  };

  const handleSelectPreset = (preset: AudioMixPresetId) => {
    if (!hasMultiTrackAudio) return;
    setLastPresetByClip({ clipId, preset });
    onApplyAudioPreset(preset);
  };

  const handleToggleWebcam = () => {
    if (!activeSidecar) return;
    onWebcamStateChange({
      ...webcamState,
      enabled: !webcamState.enabled,
      sidecarId: activeSidecar.id,
      streamUrl: buildSidecarStreamUrl(activeSidecar.id),
    });
  };

  const handleSelectSidecar = (id: string) => {
    const found = sidecars.find((item) => item.id === id);
    if (!found) return;
    onWebcamStateChange({
      ...webcamState,
      sidecarId: found.id,
      streamUrl: buildSidecarStreamUrl(found.id),
    });
  };

  const hoverProps = (key: string) => ({
    onMouseEnter: () => setHoveredKey(key),
    onMouseLeave: () => setHoveredKey((prev) => (prev === key ? null : prev)),
  });

  return (
    <div style={styles.root} aria-label="Sound, webcam and export">
      {/* 1. Audio Mix Presets & Post-Game Mic Cleanup */}
      <section style={styles.section} aria-label="Sound of the export and mic">
        <div style={styles.sectionHead}>
          <h3 style={styles.sectionTitle}>
            <SlidersHorizontal size={11} />
            Sound &amp; mic
          </h3>
          {activeMicCleanupCount > 0 && (
            <span style={{ ...styles.subLabel, color: 'var(--mint)' }}>
              {activeMicCleanupCount} active
            </span>
          )}
        </div>

        <div style={styles.rowWrap}>
          {AUDIO_PRESETS.map((preset) => {
            const key = `preset:${preset.id}`;
            const disabled = !hasMultiTrackAudio;
            return (
              <button
                key={preset.id}
                type="button"
                disabled={disabled}
                aria-pressed={highlightedPreset === preset.id}
                title={
                  disabled
                    ? 'This recording has only one sound track, so game, Discord and mic cannot be separated'
                    : preset.title
                }
                style={{
                  ...pillStyle({
                    active: highlightedPreset === preset.id,
                    tone: 'accent',
                    disabled,
                    hovered: hoveredKey === key,
                    compact: true,
                  }),
                  flex: '1 1 auto',
                }}
                onClick={() => handleSelectPreset(preset.id)}
                {...hoverProps(key)}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
          <span style={styles.subLabel}>
            <Sparkles size={10} />
            Clean up your mic
          </span>
          <div style={styles.grid2}>
            {MIC_CLEANUP_CHIPS.map((chip) => {
              const key = `mic:${chip.key}`;
              const active = micCleanup[chip.key];
              return (
                <button
                  key={chip.key}
                  type="button"
                  aria-pressed={active}
                  title={`${chip.title} (non-destructive)`}
                  style={{
                    ...pillStyle({
                      active,
                      tone: 'mint',
                      hovered: hoveredKey === key,
                      compact: true,
                    }),
                    justifyContent: 'flex-start',
                  }}
                  onClick={() => handleToggleMicChip(chip.key)}
                  {...hoverProps(key)}
                >
                  <span style={dotStyle(active, 'mint')} aria-hidden="true" />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {chip.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <p style={styles.note}>
          {hasMultiTrackAudio
            ? 'Your recording stays as it is. This changes only the preview and the export.'
            : 'This recording has only one sound track, so there is nothing to separate.'}
        </p>
      </section>

      {/* 2. Webcam (Post-Recording Sidecar) */}
      <section style={styles.section} aria-label="Webcam in the export">
        <div style={styles.sectionHead}>
          <h3 style={styles.sectionTitle}>
            <Camera size={11} />
            Webcam
          </h3>
          {activeSidecar && (
            <span style={styles.subLabel}>
              {formatDurationShort(activeSidecar.duration_sec) || 'Recorded'}
            </span>
          )}
        </div>

        {!activeSidecar ? (
          <p style={styles.note}>
            {sidecarLoading
              ? 'Looking for the webcam video of this match…'
              : 'No webcam video for this match. You can switch it on in Capture, under Sound & webcam.'}
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <button
              type="button"
              aria-pressed={webcamState.enabled}
              style={{
                ...pillStyle({
                  active: webcamState.enabled,
                  tone: 'mint',
                  hovered: hoveredKey === 'webcam:toggle',
                }),
                justifyContent: 'space-between',
                width: '100%',
              }}
              onClick={handleToggleWebcam}
              {...hoverProps('webcam:toggle')}
            >
              <span>Show webcam</span>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  letterSpacing: '0.05em',
                  color: webcamState.enabled ? 'var(--mint)' : 'var(--ink-muted)',
                }}
              >
                {webcamState.enabled ? 'ON' : 'OFF'}
              </span>
            </button>

            {sidecars.length > 1 && (
              <select
                aria-label="Part of the webcam video"
                value={activeSidecar.id}
                onChange={(e) => handleSelectSidecar(e.target.value)}
                style={styles.select}
              >
                {sidecars.map((item) => {
                  const dur = formatDurationShort(item.duration_sec);
                  return (
                    <option key={item.id} value={item.id}>
                      Segment {item.segment_index + 1}
                      {dur ? ` · ${dur}` : ''}
                    </option>
                  );
                })}
              </select>
            )}

            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 7,
                opacity: webcamState.enabled ? 1 : 0.65,
              }}
            >
              {/* 4-Corner picker */}
              <div style={styles.controlRow}>
                <span style={styles.controlLabel}>Corner</span>
                <div style={{ ...styles.grid4, flex: 1 }}>
                  {CORNER_OPTIONS.map((corner) => {
                    const key = `corner:${corner.id}`;
                    const active = webcamState.corner === corner.id;
                    return (
                      <button
                        key={corner.id}
                        type="button"
                        aria-pressed={active}
                        title={corner.title}
                        style={pillStyle({
                          active,
                          tone: 'accent',
                          hovered: hoveredKey === key,
                          compact: true,
                        })}
                        onClick={() =>
                          onWebcamStateChange({
                            ...webcamState,
                            sidecarId: activeSidecar.id,
                            streamUrl: buildSidecarStreamUrl(activeSidecar.id),
                            corner: corner.id,
                          })
                        }
                        {...hoverProps(key)}
                      >
                        {corner.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Size slider (15%–32%) */}
              <div style={styles.controlRow}>
                <label htmlFor="zf-rail-webcam-size" style={styles.controlLabel}>
                  Size
                </label>
                <input
                  id="zf-rail-webcam-size"
                  type="range"
                  min={MIN_WEBCAM_WIDTH_PCT}
                  max={MAX_WEBCAM_WIDTH_PCT}
                  step={1}
                  value={clampedWidthPct}
                  aria-label="Size of the webcam picture"
                  style={styles.rangeInput}
                  onChange={(e) =>
                    onWebcamStateChange({
                      ...webcamState,
                      sidecarId: activeSidecar.id,
                      streamUrl: buildSidecarStreamUrl(activeSidecar.id),
                      widthPct: Number(e.target.value),
                    })
                  }
                />
                <span style={styles.valueBadge}>{clampedWidthPct}%</span>
              </div>

              {/* Shape & Mirror */}
              <div style={styles.controlRow}>
                <div style={{ ...styles.grid2, flex: 1 }}>
                  {(['rounded', 'circle'] as const).map((shape) => {
                    const key = `shape:${shape}`;
                    const active = webcamState.shape === shape;
                    return (
                      <button
                        key={shape}
                        type="button"
                        aria-pressed={active}
                        style={pillStyle({
                          active,
                          tone: 'accent',
                          hovered: hoveredKey === key,
                          compact: true,
                        })}
                        onClick={() =>
                          onWebcamStateChange({
                            ...webcamState,
                            sidecarId: activeSidecar.id,
                            streamUrl: buildSidecarStreamUrl(activeSidecar.id),
                            shape,
                          })
                        }
                        {...hoverProps(key)}
                      >
                        {shape === 'rounded' ? 'Rounded' : 'Circle'}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  aria-pressed={webcamState.mirrorHorizontal}
                  title="Mirror the webcam picture"
                  style={pillStyle({
                    active: webcamState.mirrorHorizontal,
                    tone: 'accent',
                    hovered: hoveredKey === 'webcam:mirror',
                    compact: true,
                  })}
                  onClick={() =>
                    onWebcamStateChange({
                      ...webcamState,
                      sidecarId: activeSidecar.id,
                      streamUrl: buildSidecarStreamUrl(activeSidecar.id),
                      mirrorHorizontal: !webcamState.mirrorHorizontal,
                    })
                  }
                  {...hoverProps('webcam:mirror')}
                >
                  <FlipHorizontal2 size={11} />
                  Mirror
                </button>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* 3. Quick Export Polish */}
      <section style={styles.section} aria-label="Quick export">
        <div style={styles.sectionHead}>
          <h3 style={styles.sectionTitle}>
            <Download size={11} />
            Quick Export
          </h3>
          {webcamOverlayActive && (
            <span style={{ ...styles.subLabel, color: 'var(--amber)' }}>With webcam</span>
          )}
        </div>

        <div style={styles.grid2}>
          {QUICK_EXPORT_TARGETS.map((target) => {
            const key = `export:${target.id}`;
            return (
              <button
                key={target.id}
                type="button"
                disabled={!canExport}
                title={!clipId ? 'Select a clip to export' : target.title}
                style={pillStyle({
                  disabled: !canExport,
                  hovered: hoveredKey === key,
                })}
                onClick={() => onQuickExport?.(target.id)}
                {...hoverProps(key)}
              >
                {target.label}
              </button>
            );
          })}
        </div>

        {webcamOverlayActive && (
          <p style={styles.amberNote}>
            <AlertTriangle size={11} style={{ flexShrink: 0 }} />
            Puts the webcam into the video, which takes a little longer
          </p>
        )}
      </section>
    </div>
  );
}

export default ClipInspectorRailExtras;
