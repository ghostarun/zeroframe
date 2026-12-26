import { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Play, Repeat, Volume2, VolumeX } from 'lucide-react';
import { applyMediaVolumeBoost } from '../utils/audioBoost';
import {
  FloatingFullscreenButton,
  FullscreenIcon,
  FullscreenVideoOverlay,
  useFullscreenStage,
  useHudAutoHide,
} from './FullscreenVideoOverlay';

const SPEED_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2] as const;

function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export interface VideoTransportProps {
  src: string;
  poster?: string;
  startSec?: number;
  endSec?: number;
  autoPlay?: boolean;
  volumePct?: number;
  muted?: boolean;
  videoRef?: React.RefObject<HTMLVideoElement | null>;
  onError?: () => void;
}

/**
 * Shared OLED pitch-black video player with custom dark transport bar (v7.3.0).
 * Replaces jarring bright-white native browser `<video controls>` inside Reel Builder.
 */
export function VideoTransport({
  src,
  poster,
  startSec = 0,
  endSec,
  autoPlay = false,
  volumePct = 100,
  muted: initialMuted = false,
  videoRef: externalRef,
  onError,
}: VideoTransportProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const [el, setEl] = useState<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(startSec);
  const [durationSec, setDurationSec] = useState(endSec ?? 0);
  const [muted, setMuted] = useState(initialMuted);
  const [localVolumePct, setLocalVolumePct] = useState(volumePct);
  const [speedIdx, setSpeedIdx] = useState(3); // 1x
  const [looping, setLooping] = useState(false);
  const [stageHovered, setStageHovered] = useState(false);
  const [hudInteracting, setHudInteracting] = useState(false);

  const { isFullscreen, exitFullscreen, toggleFullscreen } = useFullscreenStage(stageRef);
  const { hudVisible, wakeHud } = useHudAutoHide(isFullscreen, playing, hudInteracting);

  const speed = SPEED_STEPS[speedIdx] ?? 1;
  const minT = Math.max(0, startSec);
  const maxT = endSec && endSec > minT ? endSec : Math.max(durationSec, minT + 1);
  const span = Math.max(0.1, maxT - minT);
  const pct = Math.max(0, Math.min(100, ((currentSec - minT) / span) * 100));

  useEffect(() => {
    setMuted(initialMuted);
  }, [initialMuted]);

  useEffect(() => {
    setLocalVolumePct(volumePct);
  }, [volumePct]);

  useEffect(() => {
    if (!el) return;
    el.playbackRate = speed;
  }, [el, speed]);

  useEffect(() => {
    if (!el) return;
    applyMediaVolumeBoost(el, localVolumePct, muted);
  }, [el, localVolumePct, muted, src]);

  useEffect(() => {
    if (!el) return;
    const seekTo = Math.max(0, startSec);
    if (el.readyState >= 1) {
      el.currentTime = seekTo;
    }
    setCurrentSec(seekTo);
  }, [el, src, startSec]);

  useEffect(() => {
    return () => {
      if (clickTimerRef.current !== null) {
        window.clearTimeout(clickTimerRef.current);
      }
    };
  }, []);

  const togglePlay = useCallback(() => {
    if (!el) return;
    if (el.paused) {
      if (endSec && el.currentTime >= endSec - 0.1) {
        el.currentTime = minT;
      }
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  }, [el, endSec, minT]);

  const seekTo = useCallback(
    (sec: number) => {
      if (!el) return;
      const target = Math.max(minT, Math.min(maxT, sec));
      el.currentTime = target;
      setCurrentSec(target);
    },
    [el, minT, maxT],
  );

  // Keyboard shortcuts when VideoTransport is visible (never steals F when tab is hidden)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const stage = stageRef.current;
      if (!stage || stage.getClientRects().length === 0) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || target?.isContentEditable) return;
      if (!isFullscreen && document.querySelector('[role="dialog"], [aria-modal="true"]')) return;

      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFullscreen();
        wakeHud();
      } else if (isFullscreen) {
        wakeHud();
        if (e.code === 'Space' || e.key === 'k' || e.key === 'K') {
          e.preventDefault();
          togglePlay();
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          seekTo(currentSec - 5);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          seekTo(currentSec + 5);
        } else if (e.key === 'm' || e.key === 'M') {
          e.preventDefault();
          setMuted((m) => !m);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isFullscreen, toggleFullscreen, togglePlay, seekTo, currentSec, wakeHud]);

  const handleVideoClick = () => {
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      togglePlay();
    }, 200);
  };

  const handleVideoDoubleClick = () => {
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    toggleFullscreen();
  };

  return (
    <div
      ref={stageRef}
      onMouseEnter={() => setStageHovered(true)}
      onMouseLeave={() => setStageHovered(false)}
      onMouseMove={isFullscreen ? wakeHud : undefined}
      onPointerDown={isFullscreen ? wakeHud : undefined}
      onTouchStart={isFullscreen ? wakeHud : undefined}
      onDoubleClick={isFullscreen ? handleVideoDoubleClick : undefined}
      style={
        isFullscreen
          ? {
              position: 'fixed',
              inset: 0,
              zIndex: 9999,
              width: '100vw',
              height: '100vh',
              background: '#000',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: hudVisible ? undefined : 'none',
            }
          : {
              position: 'relative',
              display: 'flex',
              flexDirection: 'column',
              width: '100%',
              height: '100%',
              background: '#000',
            }
      }
    >
      <div
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          width: '100%',
          height: isFullscreen ? '100%' : undefined,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#000',
        }}
      >
        <video
          ref={(node) => {
            setEl(node);
            if (externalRef && 'current' in externalRef) {
              (externalRef as React.MutableRefObject<HTMLVideoElement | null>).current = node;
            }
          }}
          key={src}
          src={src}
          poster={poster}
          className="zf-video"
          style={
            isFullscreen
              ? { width: '100%', height: '100%', maxHeight: '100vh', objectFit: 'contain' }
              : undefined
          }
          autoPlay={autoPlay}
          preload="metadata"
          onClick={handleVideoClick}
          onDoubleClick={(e) => {
            e.stopPropagation();
            handleVideoDoubleClick();
          }}
          onError={onError}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (Number.isFinite(v.duration) && v.duration > 0) {
              setDurationSec(v.duration);
            }
            if (minT > 0) {
              v.currentTime = minT;
              setCurrentSec(minT);
            }
            v.playbackRate = speed;
          }}
          onPlay={(e) => {
            setPlaying(true);
            applyMediaVolumeBoost(e.currentTarget, localVolumePct, muted);
            if (endSec && e.currentTarget.currentTime >= endSec - 0.1) {
              e.currentTarget.currentTime = minT;
            }
          }}
          onPause={() => setPlaying(false)}
          onTimeUpdate={(e) => {
            const cur = e.currentTarget.currentTime;
            setCurrentSec(cur);
            if (endSec && cur >= endSec) {
              if (looping) {
                e.currentTarget.currentTime = minT;
              } else {
                e.currentTarget.pause();
              }
            }
          }}
        />

        {!isFullscreen && (
          <FloatingFullscreenButton
            visible={stageHovered}
            onClick={toggleFullscreen}
            title="Fullscreen (F)"
          />
        )}

        {isFullscreen && (
          <FullscreenVideoOverlay
            visible={hudVisible}
            isPlaying={playing}
            currentSec={currentSec}
            durationSec={maxT}
            minSec={minT}
            maxSec={maxT}
            muted={muted}
            volumePct={localVolumePct}
            maxVolumePct={300}
            playbackRate={speed}
            onTogglePlay={togglePlay}
            onSeek={seekTo}
            onToggleMute={() => setMuted((m) => !m)}
            onVolumeChange={(pct) => {
              setLocalVolumePct(pct);
              if (pct > 0 && muted) setMuted(false);
            }}
            onPlaybackRateChange={(rate) => {
              const idx = SPEED_STEPS.findIndex((s) => Math.abs(s - rate) < 0.01);
              if (idx >= 0) setSpeedIdx(idx);
            }}
            onExitFullscreen={() => void exitFullscreen()}
            onInteractChange={setHudInteracting}
          />
        )}
      </div>

      {!isFullscreen && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '6px 10px',
            background: '#08090b',
            borderTop: '1px solid rgba(255,255,255,0.08)',
          }}
        >
          <button
            type="button"
            className="zf-transport-btn"
            style={{ width: 28, height: 28 }}
            onClick={togglePlay}
            title={playing ? 'Pause' : 'Play'}
          >
            {playing ? <Pause size={13} /> : <Play size={13} />}
          </button>

          <span className="mono" style={{ fontSize: 11, color: 'var(--accent)', minWidth: 38 }}>
            {fmtTime(currentSec)}
          </span>

          <div
            role="slider"
            aria-label="Preview timeline"
            aria-valuemin={minT}
            aria-valuemax={maxT}
            aria-valuenow={currentSec}
            aria-valuetext={`${fmtTime(currentSec)} of ${fmtTime(maxT)}`}
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.ctrlKey || e.metaKey || e.altKey) return;
              const step = span < 60 ? 1 : 5;
              let target: number;
              if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') target = currentSec - step;
              else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') target = currentSec + step;
              else if (e.key === 'Home') target = minT;
              else if (e.key === 'End') target = maxT;
              else return;
              e.preventDefault();
              e.stopPropagation();
              seekTo(target);
            }}
            onClick={(e) => {
              if (!el) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
              const target = minT + frac * span;
              el.currentTime = target;
              setCurrentSec(target);
            }}
            style={{
              flex: 1,
              height: 6,
              borderRadius: 99,
              background: 'rgba(255,255,255,0.12)',
              cursor: 'pointer',
              position: 'relative',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                width: `${pct}%`,
                height: '100%',
                background: 'var(--accent)',
                borderRadius: 99,
              }}
            />
          </div>

          <span className="mono" style={{ fontSize: 11, color: 'var(--ink-dim)', minWidth: 38, textAlign: 'right' }}>
            {fmtTime(maxT)}
          </span>

          <button
            type="button"
            className={`zf-filter-chip ${looping ? 'active' : ''}`}
            style={{ padding: '2px 6px', fontSize: 11 }}
            title="Loop moment preview"
            onClick={() => setLooping((v) => !v)}
          >
            <Repeat size={11} />
          </button>

          <button
            type="button"
            className="zf-filter-chip"
            style={{ padding: '2px 6px', fontSize: 11 }}
            title="Cycle playback speed"
            onClick={() => setSpeedIdx((i) => (i + 1) % SPEED_STEPS.length)}
          >
            {speed}×
          </button>

          <button
            type="button"
            className="zf-transport-btn"
            style={{ width: 26, height: 26 }}
            onClick={() => setMuted((m) => !m)}
            title={muted ? 'Unmute' : 'Mute'}
          >
            {muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
          </button>

          <button
            type="button"
            data-testid="fullscreen-btn"
            className="zf-transport-btn"
            style={{ width: 26, height: 26 }}
            onClick={toggleFullscreen}
            title={isFullscreen ? 'Exit fullscreen (F)' : 'Fullscreen (F)'}
            aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
          >
            <FullscreenIcon expanded={isFullscreen} size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
