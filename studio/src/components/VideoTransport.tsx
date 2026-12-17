import { useEffect, useState } from 'react';
import { Pause, Play, Repeat, Volume2, VolumeX } from 'lucide-react';
import { applyMediaVolumeBoost } from '../utils/audioBoost';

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
  const [el, setEl] = useState<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(startSec);
  const [durationSec, setDurationSec] = useState(endSec ?? 0);
  const [muted, setMuted] = useState(initialMuted);
  const [speedIdx, setSpeedIdx] = useState(3); // 1x
  const [looping, setLooping] = useState(false);

  const speed = SPEED_STEPS[speedIdx] ?? 1;
  const minT = Math.max(0, startSec);
  const maxT = endSec && endSec > minT ? endSec : Math.max(durationSec, minT + 1);
  const span = Math.max(0.1, maxT - minT);
  const pct = Math.max(0, Math.min(100, ((currentSec - minT) / span) * 100));

  useEffect(() => {
    setMuted(initialMuted);
  }, [initialMuted]);

  useEffect(() => {
    if (!el) return;
    el.playbackRate = speed;
  }, [el, speed]);

  useEffect(() => {
    if (!el) return;
    applyMediaVolumeBoost(el, volumePct, muted);
  }, [el, volumePct, muted, src]);

  const togglePlay = () => {
    if (!el) return;
    if (el.paused) {
      if (endSec && el.currentTime >= endSec - 0.1) {
        el.currentTime = minT;
      }
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', background: '#000' }}>
      <div style={{ flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#000' }}>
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
          autoPlay={autoPlay}
          preload="metadata"
          onClick={togglePlay}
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
            applyMediaVolumeBoost(e.currentTarget, volumePct, muted);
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
      </div>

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
          tabIndex={0}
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
          style={{ padding: '2px 6px', fontSize: 10.5 }}
          title="Loop moment preview"
          onClick={() => setLooping((v) => !v)}
        >
          <Repeat size={11} />
        </button>

        <button
          type="button"
          className="zf-filter-chip"
          style={{ padding: '2px 6px', fontSize: 10.5 }}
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
      </div>
    </div>
  );
}
