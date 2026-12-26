import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Pause, Play, RotateCcw, RotateCw, Volume1, Volume2, VolumeX } from 'lucide-react';
import type { MarkerKind, MarkerRecord } from '../types';

const FULLSCREEN_SPEEDS = [0.5, 1, 1.25, 1.5, 2] as const;

const MARKER_COLOR_VAR: Record<MarkerKind, string> = {
  kill: 'var(--pin-kill, #94c5fd)',
  multikill: 'var(--pin-multikill, #ffb378)',
  death: 'var(--pin-death, #ed908e)',
  potg: 'var(--pin-potg, #ffd166)',
  victory: 'var(--pin-victory, #7ad9a4)',
  defeat: 'var(--pin-defeat, #df7d7d)',
  round_start: 'var(--pin-round, #858994)',
  spike_plant: 'var(--pin-spike, #e0917a)',
  clutch: 'var(--pin-clutch, #e8b878)',
  objective_banner: 'var(--pin-round, #858994)',
  ace: 'var(--pin-ace, #ff8c5a)',
  hype: 'var(--pin-hype, #c4a8ed)',
  laugh: 'var(--pin-laugh, #f2d48a)',
  rage: 'var(--pin-rage, #ff8570)',
  bookmark: 'var(--pin-bookmark, #ededed)',
  ultimate: 'var(--pin-clutch, #e8b878)',
  spike_defuse: 'var(--pin-spike, #e0917a)',
  cashout_steal: 'var(--pin-potg, #ffd166)',
  cashout_complete: 'var(--pin-victory, #7ad9a4)',
  team_wipe: 'var(--pin-multikill, #ffb378)',
};

export function formatFullscreenTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

interface FullscreenDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

interface FullscreenElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

function getNativeFullscreenElement(): Element | null {
  const doc = document as FullscreenDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

/**
 * Crisp inline SVG expand / compress icon (zero extra bundle weight).
 */
export function FullscreenIcon({ expanded, size = 14 }: { expanded: boolean; size?: number }) {
  return expanded ? (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 3v3a2 2 0 0 1-2 2H3" />
      <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
      <path d="M3 16h3a2 2 0 0 1 2 2v3" />
      <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
    </svg>
  ) : (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 8V5a2 2 0 0 1 2-2h3" />
      <path d="M16 3h3a2 2 0 0 1 2 2v3" />
      <path d="M21 16v3a2 2 0 0 1-2 2h-3" />
      <path d="M8 21H5a2 2 0 0 1-2-2v-3" />
    </svg>
  );
}

/**
 * Manages native Fullscreen API on a stage container ref with graceful
 * CSS pseudo-fullscreen fallback (`position: fixed; inset: 0; z-index: 9999`).
 */
export function useFullscreenStage(stageRef: RefObject<HTMLElement | null>) {
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [isPseudoFullscreen, setIsPseudoFullscreen] = useState(false);
  const isFullscreen = isNativeFullscreen || isPseudoFullscreen;

  useEffect(() => {
    const syncNative = () => {
      const el = stageRef.current;
      const active = Boolean(el && getNativeFullscreenElement() === el);
      setIsNativeFullscreen(active);
      if (active) {
        setIsPseudoFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', syncNative);
    document.addEventListener('webkitfullscreenchange', syncNative);
    return () => {
      document.removeEventListener('fullscreenchange', syncNative);
      document.removeEventListener('webkitfullscreenchange', syncNative);
    };
  }, [stageRef]);

  const enterFullscreen = useCallback(async () => {
    const el = stageRef.current as FullscreenElement | null;
    if (!el) return;

    if (typeof el.requestFullscreen === 'function') {
      try {
        await el.requestFullscreen();
        if (getNativeFullscreenElement() === el) {
          setIsNativeFullscreen(true);
          setIsPseudoFullscreen(false);
          return;
        }
      } catch {
        setIsPseudoFullscreen(true);
        return;
      }
    }

    if (typeof el.webkitRequestFullscreen === 'function') {
      try {
        const result = el.webkitRequestFullscreen();
        if (result && typeof (result as Promise<void>).then === 'function') {
          await result;
        }
        window.setTimeout(() => {
          if (getNativeFullscreenElement() === el) {
            setIsNativeFullscreen(true);
            setIsPseudoFullscreen(false);
          } else {
            setIsPseudoFullscreen(true);
          }
        }, 50);
        return;
      } catch {
        setIsPseudoFullscreen(true);
        return;
      }
    }

    setIsPseudoFullscreen(true);
  }, [stageRef]);

  const exitFullscreen = useCallback(async () => {
    setIsPseudoFullscreen(false);
    const doc = document as FullscreenDocument;
    if (getNativeFullscreenElement()) {
      try {
        if (typeof doc.exitFullscreen === 'function') {
          await doc.exitFullscreen();
        } else if (typeof doc.webkitExitFullscreen === 'function') {
          await doc.webkitExitFullscreen();
        }
      } catch {
        // Ignore exit rejections (e.g. already exited by browser Escape)
      }
    }
    setIsNativeFullscreen(false);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (isFullscreen) {
      void exitFullscreen();
    } else {
      void enterFullscreen();
    }
  }, [isFullscreen, enterFullscreen, exitFullscreen]);

  // Escape always exits fullscreen cleanly (both native and CSS fallback)
  useEffect(() => {
    if (!isFullscreen) return;
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        void exitFullscreen();
      }
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [isFullscreen, exitFullscreen]);

  return { isFullscreen, isNativeFullscreen, isPseudoFullscreen, enterFullscreen, exitFullscreen, toggleFullscreen };
}

/**
 * Auto-hides fullscreen HUD after 2.5s of mouse inactivity while playing.
 */
export function useHudAutoHide(isFullscreen: boolean, isPlaying: boolean, holdOpen: boolean) {
  const [mouseActive, setMouseActive] = useState(true);
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const wakeHud = useCallback(() => {
    setMouseActive(true);
    clearTimer();
    if (isFullscreen && isPlaying && !holdOpen) {
      timerRef.current = window.setTimeout(() => {
        setMouseActive(false);
      }, 2500);
    }
  }, [clearTimer, isFullscreen, isPlaying, holdOpen]);

  useEffect(() => {
    if (!isFullscreen) {
      clearTimer();
      setMouseActive(true);
      return;
    }
    if (!isPlaying || holdOpen) {
      clearTimer();
      setMouseActive(true);
      return;
    }
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      setMouseActive(false);
    }, 2500);
    return clearTimer;
  }, [isFullscreen, isPlaying, holdOpen, clearTimer]);

  useEffect(() => clearTimer, [clearTimer]);

  const hudVisible = !isFullscreen || !isPlaying || holdOpen || mouseActive;
  return { hudVisible, wakeHud };
}

export interface FloatingFullscreenButtonProps {
  visible: boolean;
  onClick: () => void;
  title?: string;
  testId?: string;
}

/**
 * Subtle translucent dark floating pill positioned at the top-right corner
 * of the video stage so fullscreen is always one effortless click away.
 */
export function FloatingFullscreenButton({
  visible,
  onClick,
  title = 'Fullscreen (F)',
  testId,
}: FloatingFullscreenButtonProps) {
  const [hovered, setHovered] = useState(false);
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label="Enter fullscreen"
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{
        position: 'absolute',
        top: 10,
        right: 10,
        zIndex: 18,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 5,
        height: 30,
        padding: hovered ? '0 10px' : '0 8px',
        borderRadius: 8,
        border: `1px solid ${hovered ? 'var(--accent)' : 'rgba(255,255,255,0.18)'}`,
        background: hovered ? 'rgba(16, 18, 24, 0.92)' : 'rgba(10, 12, 16, 0.68)',
        backdropFilter: 'blur(6px)',
        color: hovered ? 'var(--accent)' : 'var(--ink)',
        fontSize: '.92rem',
        fontWeight: 600,
        cursor: 'pointer',
        opacity: visible || hovered ? 1 : 0.42,
        transition: 'opacity 0.18s ease, border-color 0.15s ease, background 0.15s ease, color 0.15s ease',
        boxShadow: '0 4px 14px rgba(0,0,0,0.45)',
      }}
    >
      <FullscreenIcon expanded={false} size={13} />
      {hovered && <span>Fullscreen</span>}
    </button>
  );
}

export interface FullscreenVideoOverlayProps {
  visible: boolean;
  title?: string;
  isPlaying: boolean;
  currentSec: number;
  durationSec: number;
  minSec?: number;
  maxSec?: number;
  markers?: MarkerRecord[];
  muted: boolean;
  volumePct: number;
  maxVolumePct?: number;
  playbackRate: number;
  onTogglePlay: () => void;
  onSeek: (sec: number) => void;
  onToggleMute: () => void;
  onVolumeChange: (pct: number) => void;
  onPlaybackRateChange: (rate: number) => void;
  onExitFullscreen: () => void;
  onInteractChange?: (interacting: boolean) => void;
}

const hudIconBtnStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 4,
  height: '2.3rem',
  minWidth: '2.3rem',
  padding: '0 8px',
  borderRadius: 7,
  border: '1px solid transparent',
  background: 'rgba(255,255,255,0.06)',
  color: 'var(--ink)',
  cursor: 'pointer',
  fontSize: '.92rem',
  fontWeight: 600,
  transition: 'background 0.14s ease, border-color 0.14s ease, color 0.14s ease',
} as const;

export function FullscreenVideoOverlay({
  visible,
  title,
  isPlaying,
  currentSec,
  durationSec,
  minSec = 0,
  maxSec,
  markers,
  muted,
  volumePct,
  maxVolumePct = 300,
  playbackRate,
  onTogglePlay,
  onSeek,
  onToggleMute,
  onVolumeChange,
  onPlaybackRateChange,
  onExitFullscreen,
  onInteractChange,
}: FullscreenVideoOverlayProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [hoverTrack, setHoverTrack] = useState(false);
  const [hoverFrac, setHoverFrac] = useState<number | null>(null);
  const [hoverHud, setHoverHud] = useState(false);
  /** Only the keyboard can focus the seek bar, so the controls stay visible while it has the focus. */
  const [trackFocused, setTrackFocused] = useState(false);

  const rangeStart = Math.max(0, minSec);
  const rangeEnd = maxSec && maxSec > rangeStart ? maxSec : Math.max(durationSec, rangeStart + 0.1);
  const span = Math.max(0.1, rangeEnd - rangeStart);
  const progressPct = Math.max(0, Math.min(100, ((currentSec - rangeStart) / span) * 100));

  useEffect(() => {
    onInteractChange?.(dragging || hoverHud || trackFocused);
  }, [dragging, hoverHud, trackFocused, onInteractChange]);

  const visibleMarkers = useMemo(() => {
    if (!markers || markers.length === 0) return [];
    return markers.filter(
      (m) => !m.dismissed && Number.isFinite(m.timestamp_sec) && m.timestamp_sec >= rangeStart && m.timestamp_sec <= rangeEnd,
    );
  }, [markers, rangeStart, rangeEnd]);

  const seekFromClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      setHoverFrac(frac);
      onSeek(rangeStart + frac * span);
    },
    [onSeek, rangeStart, span],
  );

  const hoverTimeSec = hoverFrac !== null ? rangeStart + hoverFrac * span : null;
  const effectiveVolume = muted ? 0 : volumePct;
  const boosted = effectiveVolume > 100;

  return (
    <>
      {/* Subtle Top Gradient Title & Quick Exit Strip */}
      <div
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onMouseEnter={() => setHoverHud(true)}
        onMouseLeave={() => setHoverHud(false)}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          zIndex: 24,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '16px 22px 34px',
          background: 'linear-gradient(to bottom, rgba(0,0,0,0.78) 0%, rgba(0,0,0,0) 100%)',
          opacity: visible ? 1 : 0,
          transition: 'opacity 0.22s ease',
          pointerEvents: visible ? 'auto' : 'none',
        }}
      >
        <div
          style={{
            fontSize: '1.2rem',
            fontFamily: 'var(--head, inherit)',
            fontWeight: 400,
            color: 'var(--ink)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            textShadow: '0 1px 6px rgba(0,0,0,0.8)',
          }}
        >
          {title || ''}
        </div>
        <button
          type="button"
          onClick={onExitFullscreen}
          title="Exit fullscreen (Esc)"
          aria-label="Exit fullscreen"
          style={{
            ...hudIconBtnStyle,
            background: 'rgba(10,12,16,0.68)',
            border: '1px solid rgba(255,255,255,0.16)',
            padding: '0 10px',
            fontSize: '.92rem',
          }}
        >
          <FullscreenIcon expanded size={13} />
          <span>Esc</span>
        </button>
      </div>

      {/* Theater-Grade Auto-Hiding Bottom HUD Overlay */}
      <div
        data-testid="fullscreen-hud"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onMouseEnter={() => setHoverHud(true)}
        onMouseLeave={() => setHoverHud(false)}
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 25,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '44px 22px 16px',
          background: 'linear-gradient(to top, rgba(0,0,0,0.88) 0%, rgba(0,0,0,0.5) 62%, rgba(0,0,0,0) 100%)',
          opacity: visible ? 1 : 0,
          transition: 'opacity 0.22s ease',
          pointerEvents: visible ? 'auto' : 'none',
          userSelect: 'none',
        }}
      >
        {/* Scrubbable Progress Bar with Highlight Marker Ticks */}
        <div
          ref={trackRef}
          role="slider"
          aria-label="Fullscreen timeline scrubber"
          aria-valuemin={rangeStart}
          aria-valuemax={rangeEnd}
          aria-valuenow={currentSec}
          aria-valuetext={`${formatFullscreenTime(currentSec)} of ${formatFullscreenTime(rangeEnd)}`}
          tabIndex={0}
          onFocus={() => setTrackFocused(true)}
          onBlur={() => setTrackFocused(false)}
          onKeyDown={(e) => {
            if (e.ctrlKey || e.metaKey || e.altKey || e.target !== e.currentTarget) return;
            const step = e.shiftKey ? 10 : span < 60 ? 1 : 5;
            let target: number;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') target = currentSec - step;
            else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') target = currentSec + step;
            else if (e.key === 'Home') target = rangeStart;
            else if (e.key === 'End') target = rangeEnd;
            else return;
            e.preventDefault();
            e.stopPropagation();
            onSeek(Math.max(rangeStart, Math.min(rangeEnd, target)));
          }}
          onMouseEnter={() => setHoverTrack(true)}
          onMouseLeave={() => {
            setHoverTrack(false);
            if (!dragging) setHoverFrac(null);
          }}
          onPointerDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            setDragging(true);
            seekFromClientX(e.clientX);
          }}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
            setHoverFrac(frac);
            if (dragging) {
              onSeek(rangeStart + frac * span);
            }
          }}
          onPointerUp={(e) => {
            if (dragging) {
              setDragging(false);
              try {
                e.currentTarget.releasePointerCapture(e.pointerId);
              } catch {
                // ignore
              }
            }
          }}
          onPointerCancel={() => setDragging(false)}
          style={{
            position: 'relative',
            height: 20,
            display: 'flex',
            alignItems: 'center',
            cursor: dragging ? 'grabbing' : 'pointer',
            touchAction: 'none',
          }}
        >
          {/* Hover Timestamp Tooltip */}
          {(hoverTrack || dragging) && hoverFrac !== null && hoverTimeSec !== null && (
            <div
              style={{
                position: 'absolute',
                bottom: 24,
                left: `${Math.max(3, Math.min(97, hoverFrac * 100))}%`,
                transform: 'translateX(-50%)',
                padding: '2px 7px',
                borderRadius: 5,
                background: 'rgba(10,12,16,0.92)',
                border: '1px solid rgba(255,255,255,0.16)',
                color: 'var(--ink)',
                fontSize: '.92rem',
                fontVariantNumeric: 'tabular-nums',
                pointerEvents: 'none',
                whiteSpace: 'nowrap',
              }}
            >
              {formatFullscreenTime(hoverTimeSec)}
            </div>
          )}

          {/* Track Background */}
          <div
            style={{
              position: 'relative',
              width: '100%',
              height: hoverTrack || dragging ? 7 : 4.5,
              borderRadius: 999,
              background: 'rgba(255,255,255,0.22)',
              transition: 'height 0.12s ease',
            }}
          >
            {/* Active Progress Fill */}
            <div
              style={{
                width: `${progressPct}%`,
                height: '100%',
                borderRadius: 999,
                background: 'var(--accent)',
              }}
            />

            {/* Highlight Marker Ticks */}
            {visibleMarkers.map((m) => {
              const leftPct = Math.max(0, Math.min(100, ((m.timestamp_sec - rangeStart) / span) * 100));
              const tickColor = MARKER_COLOR_VAR[m.kind] ?? 'var(--mint, #7ad9a4)';
              return (
                <button
                  key={m.id}
                  type="button"
                  title={`${m.label || m.kind} (${formatFullscreenTime(m.timestamp_sec)})`}
                  aria-label={`Jump to ${m.label || m.kind} at ${formatFullscreenTime(m.timestamp_sec)}`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSeek(m.timestamp_sec);
                  }}
                  style={{
                    position: 'absolute',
                    left: `${leftPct}%`,
                    top: '50%',
                    transform: 'translate(-50%, -50%)',
                    width: 4,
                    height: hoverTrack || dragging ? 13 : 10,
                    padding: 0,
                    border: 'none',
                    borderRadius: 2,
                    background: tickColor,
                    opacity: 0.9,
                    cursor: 'pointer',
                    boxShadow: '0 0 4px rgba(0,0,0,0.85)',
                    zIndex: 2,
                  }}
                />
              );
            })}

            {/* Scrubber Thumb Dot */}
            <div
              style={{
                position: 'absolute',
                left: `${progressPct}%`,
                top: '50%',
                transform: 'translate(-50%, -50%)',
                width: hoverTrack || dragging ? 14 : 10,
                height: hoverTrack || dragging ? 14 : 10,
                borderRadius: 999,
                background: '#fff',
                border: '2px solid var(--accent)',
                boxShadow: '0 0 8px rgba(0,0,0,0.65)',
                transition: 'width 0.12s ease, height 0.12s ease',
                pointerEvents: 'none',
                zIndex: 3,
              }}
            />
          </div>
        </div>

        {/* Controls Row */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          {/* Left Cluster: Play/Pause, -5s/+5s, Volume, Timecode */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              onClick={onTogglePlay}
              title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              style={{
                ...hudIconBtnStyle,
                width: '2.6rem',
                height: '2.3rem',
                background: 'var(--accent)',
                color: 'var(--ink-on-accent, #111)',
              }}
            >
              {isPlaying ? <Pause size={15} /> : <Play size={15} />}
            </button>

            <button
              type="button"
              onClick={() => onSeek(Math.max(rangeStart, currentSec - 5))}
              title="Back 5 seconds (←)"
              aria-label="Seek back 5 seconds"
              style={hudIconBtnStyle}
            >
              <RotateCcw size={13} />
              <span style={{ fontSize: '.92rem' }}>5 s</span>
            </button>

            <button
              type="button"
              onClick={() => onSeek(Math.min(rangeEnd, currentSec + 5))}
              title="Forward 5 seconds (→)"
              aria-label="Seek forward 5 seconds"
              style={hudIconBtnStyle}
            >
              <span style={{ fontSize: '.92rem' }}>5 s</span>
              <RotateCw size={13} />
            </button>

            {/* Volume Toggle & Compact Slider */}
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '0 8px 0 4px',
                height: '2.3rem',
                borderRadius: 7,
                background: 'rgba(255,255,255,0.06)',
              }}
            >
              <button
                type="button"
                onClick={onToggleMute}
                title={muted ? 'Unmute (M)' : 'Mute (M)'}
                aria-label={muted ? 'Unmute' : 'Mute'}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 24,
                  height: 24,
                  border: 'none',
                  borderRadius: 5,
                  background: 'transparent',
                  color: boosted ? 'var(--accent)' : 'var(--ink)',
                  cursor: 'pointer',
                  padding: 0,
                }}
              >
                {muted || effectiveVolume === 0 ? (
                  <VolumeX size={14} />
                ) : effectiveVolume < 80 ? (
                  <Volume1 size={14} />
                ) : (
                  <Volume2 size={14} />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={maxVolumePct}
                step={5}
                value={effectiveVolume}
                aria-label="Fullscreen volume"
                onChange={(e) => {
                  const val = Number(e.target.value);
                  onVolumeChange(val);
                }}
                style={{
                  width: '8rem',
                  cursor: 'pointer',
                  accentColor: boosted ? 'var(--accent)' : 'var(--accent)',
                }}
              />
              <span
                style={{
                  fontSize: '.92rem',
                  fontVariantNumeric: 'tabular-nums',
                  color: boosted ? 'var(--accent)' : 'var(--ink-muted)',
                  minWidth: '3.2rem',
                  textAlign: 'right',
                }}
              >
                {effectiveVolume} %
              </span>
            </div>

            {/* Timecode Readout */}
            <span
              style={{
                marginLeft: 6,
                fontSize: '.92rem',
                fontVariantNumeric: 'tabular-nums',
                color: 'var(--ink)',
                whiteSpace: 'nowrap',
              }}
            >
              <span>{formatFullscreenTime(currentSec)}</span>
              <span style={{ color: 'var(--ink-muted)', margin: '0 4px' }}>/</span>
              <span style={{ color: 'var(--ink-muted)' }}>{formatFullscreenTime(rangeEnd)}</span>
            </span>
          </div>

          {/* Right Cluster: Playback Rate Selector & Exit Fullscreen */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div
              role="group"
              aria-label="Playback speed"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 2,
                padding: 2,
                borderRadius: 7,
                background: 'rgba(255,255,255,0.06)',
                border: '1px solid rgba(255,255,255,0.08)',
              }}
            >
              {FULLSCREEN_SPEEDS.map((rate) => {
                const active = Math.abs(playbackRate - rate) < 0.01;
                return (
                  <button
                    key={rate}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onPlaybackRateChange(rate)}
                    style={{
                      height: '1.9rem',
                      padding: '0 7px',
                      borderRadius: 5,
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: '.92rem',
                      fontWeight: active ? 700 : 500,
                      background: active ? 'var(--accent)' : 'transparent',
                      color: active ? 'var(--ink-on-accent, #111)' : 'var(--ink-muted)',
                    }}
                  >
                    {rate}x
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              data-testid="fullscreen-exit-btn"
              onClick={onExitFullscreen}
              title="Exit fullscreen (F / Esc)"
              aria-label="Exit fullscreen"
              style={{
                ...hudIconBtnStyle,
                border: '1px solid rgba(255,255,255,0.18)',
                background: 'rgba(255,255,255,0.08)',
                padding: '0 10px',
                fontSize: '.92rem',
              }}
            >
              <FullscreenIcon expanded size={14} />
              <span>Exit</span>
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
