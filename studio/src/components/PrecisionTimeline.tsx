import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Minus, Plus, Sparkles, Volume2, Wand2 } from 'lucide-react';
import type { ClipRecord, MarkerKind, MarkerRecord, MatchSummary } from '../types';

interface PrecisionTimelineProps {
  match: MatchSummary | null;
  clip: ClipRecord | null;
  durationSec: number;
  playheadSec: number;
  trimStart: number;
  trimEnd: number;
  markers: MarkerRecord[];
  waveformPeaks: number[];
  filmstripUrl: string | null;
  scanningAudio: boolean;
  scanningKills: boolean;
  analyzingMatch?: boolean;
  onSeek: (sec: number) => void;
  onTrimChange: (startSec: number, endSec: number) => void;
  onSelectMarker: (marker: MarkerRecord) => void;
  onDismissMarker: (markerId: string) => void;
  onScanAudio: () => void;
  onScanKills: () => void;
  onAnalyzeMatch?: () => void;
}

const PIN_META: Record<MarkerKind, { glyph: string; short: string; color: string }> = {
  potg: { glyph: '★', short: 'POTG', color: 'var(--pin-potg)' },
  ace: { glyph: '♛', short: 'ACE', color: 'var(--pin-ace)' },
  clutch: { glyph: '❖', short: 'Clutch', color: 'var(--pin-clutch)' },
  victory: { glyph: '▲', short: 'Win', color: 'var(--pin-victory)' },
  defeat: { glyph: '▼', short: 'Loss', color: 'var(--pin-defeat)' },
  multikill: { glyph: '✦', short: 'Multi', color: 'var(--pin-multikill)' },
  kill: { glyph: '◆', short: 'Kill', color: 'var(--pin-kill)' },
  death: { glyph: '×', short: 'Death', color: 'var(--pin-death)' },
  spike_plant: { glyph: '◎', short: 'Spike', color: 'var(--pin-spike)' },
  round_start: { glyph: '▸', short: 'Round', color: 'var(--pin-round)' },
  hype: { glyph: '∿', short: 'Hype', color: 'var(--pin-hype)' },
  laugh: { glyph: '☺', short: 'Laugh', color: 'var(--pin-laugh)' },
  rage: { glyph: 'ϟ', short: 'Rage', color: 'var(--pin-rage)' },
  bookmark: { glyph: '⚑', short: 'F10', color: 'var(--pin-bookmark)' },
};

function fmtMmSs(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function PrecisionTimeline({
  match,
  clip,
  durationSec,
  playheadSec,
  trimStart,
  trimEnd,
  markers,
  waveformPeaks,
  filmstripUrl,
  scanningAudio,
  scanningKills,
  analyzingMatch = false,
  onSeek,
  onTrimChange,
  onSelectMarker,
  onDismissMarker,
  onScanAudio,
  onScanKills,
  onAnalyzeMatch,
}: PrecisionTimelineProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState<'start' | 'end' | 'scrub' | null>(null);
  const [activeMarkerIdx, setActiveMarkerIdx] = useState(0);
  // Detail zoom window: zoomFactor=1 shows full clip, higher values zoom around trim/playhead
  const [zoomFactor, setZoomFactor] = useState(1);

  const safeDur = Math.max(1, durationSec || clip?.duration_sec || 30);
  const visibleMarkers = useMemo(
    () =>
      markers
        .filter((m) => !m.dismissed)
        .sort((a, b) => a.timestamp_sec - b.timestamp_sec),
    [markers],
  );

  // Clamp activeMarkerIdx whenever markers change (e.g. after dismiss!)
  useEffect(() => {
    setActiveMarkerIdx((prev) =>
      visibleMarkers.length === 0 ? 0 : Math.min(prev, visibleMarkers.length - 1),
    );
  }, [visibleMarkers.length]);

  // Reset zoom on clip change (auto-zoom gently on >120s segments so 15s trim is easy to grab)
  useEffect(() => {
    setActiveMarkerIdx(0);
    if (safeDur > 150) {
      setZoomFactor(Math.min(8, Math.max(2, Math.round(safeDur / 45))));
    } else {
      setZoomFactor(1);
    }
  }, [clip?.id, safeDur]);

  // Compute visible detail window [viewStart, viewEnd] inside [0, safeDur]
  const viewSpan = Math.max(Math.min(safeDur, 15), safeDur / zoomFactor);
  const centerSec = (trimStart + trimEnd) / 2;
  const rawViewStart = Math.max(0, Math.min(safeDur - viewSpan, centerSec - viewSpan / 2));
  const viewStart = zoomFactor <= 1 ? 0 : Number(rawViewStart.toFixed(2));
  const viewEnd = zoomFactor <= 1 ? safeDur : Number(Math.min(safeDur, viewStart + viewSpan).toFixed(2));
  const viewLen = Math.max(1, viewEnd - viewStart);

  const secToViewPct = (sec: number) =>
    Math.max(0, Math.min(100, ((sec - viewStart) / viewLen) * 100));

  useEffect(() => {
    if (!dragging) return;
    const handleMove = (ev: PointerEvent) => {
      const el = trackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (ev.clientX - rect.left) / Math.max(1, rect.width)));
      const sec = Number((viewStart + frac * viewLen).toFixed(2));
      if (dragging === 'start') {
        const nextStart = Math.max(0, Math.min(sec, trimEnd - 1));
        onTrimChange(nextStart, trimEnd);
      } else if (dragging === 'end') {
        const nextEnd = Math.min(safeDur, Math.max(sec, trimStart + 1));
        onTrimChange(trimStart, nextEnd);
      } else {
        onSeek(sec);
      }
    };
    const handleUp = () => setDragging(null);
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };
  }, [dragging, safeDur, viewStart, viewLen, trimStart, trimEnd, onSeek, onTrimChange]);

  const startPct = secToViewPct(trimStart);
  const endPct = Math.max(startPct, secToViewPct(trimEnd));
  const playPct = secToViewPct(playheadSec);
  const trimLen = Math.max(0, trimEnd - trimStart);

  const rulerTicks = useMemo(() => {
    const count = 7;
    return Array.from({ length: count }, (_, i) => fmtMmSs(viewStart + (viewLen * i) / (count - 1)));
  }, [viewStart, viewLen]);

  const activeMarker = visibleMarkers[activeMarkerIdx] ?? null;

  const deathMarkers = useMemo(
    () => visibleMarkers.filter((m) => m.kind === 'death'),
    [visibleMarkers],
  );

  const combatMarkers = useMemo(
    () =>
      visibleMarkers.filter(
        (m) =>
          m.kind === 'kill' ||
          m.kind === 'multikill' ||
          m.kind === 'ace' ||
          m.kind === 'clutch' ||
          m.kind === 'potg',
      ),
    [visibleMarkers],
  );

  const jumpMarker = (delta: number) => {
    if (visibleMarkers.length === 0) return;
    const nextIdx = (activeMarkerIdx + delta + visibleMarkers.length) % visibleMarkers.length;
    setActiveMarkerIdx(nextIdx);
    const m = visibleMarkers[nextIdx];
    if (m) onSelectMarker(m);
  };

  const jumpInSubset = (subset: MarkerRecord[], delta: number) => {
    if (subset.length === 0) return;
    const curPos = activeMarker ? subset.findIndex((m) => m.id === activeMarker.id) : -1;
    let target: MarkerRecord;
    if (curPos >= 0) {
      target = subset[(curPos + delta + subset.length) % subset.length]!;
    } else if (delta >= 0) {
      target = subset.find((m) => m.timestamp_sec > playheadSec + 0.5) ?? subset[0]!;
    } else {
      target = [...subset].reverse().find((m) => m.timestamp_sec < playheadSec - 0.5) ?? subset[subset.length - 1]!;
    }
    const globalIdx = visibleMarkers.findIndex((m) => m.id === target.id);
    if (globalIdx >= 0) setActiveMarkerIdx(globalIdx);
    onSelectMarker(target);
  };

  // Slice waveform peaks strictly to the visible zoom window [viewStart, viewEnd]
  const wavePaths = useMemo(() => {
    const allBins = waveformPeaks.length > 0 ? waveformPeaks : Array.from({ length: 120 }, () => 0.14);
    const i0 = Math.max(0, Math.floor((viewStart / safeDur) * allBins.length));
    const i1 = Math.max(i0 + 4, Math.min(allBins.length, Math.ceil((viewEnd / safeDur) * allBins.length)));
    const slice = allBins.slice(i0, i1);
    const width = 920;
    const step = width / Math.max(1, slice.length);
    return slice.map((amp, i) => {
      const h = Math.max(2, Math.min(26, amp * 26));
      const y = (29 - h) / 2;
      const x = (i * step + step * 0.5).toFixed(1);
      return { x, y: y.toFixed(1), h: h.toFixed(1) };
    });
  }, [waveformPeaks, viewStart, viewEnd, safeDur]);

  // All markers across the entire parent match for the overview rail (Claude P1-5 fix!)
  const matchTotalDur = Math.max(safeDur, match?.duration_sec ?? safeDur);
  const clipOffset = Math.max(0, clip?.match_offset_sec ?? 0);
  const overviewMarkers = useMemo(() => {
    if (!match) {
      return visibleMarkers.map((m) => ({
        id: m.id,
        absSec: clipOffset + m.timestamp_sec,
        label: `${PIN_META[m.kind]?.short ?? m.kind} @ ${fmtMmSs(m.timestamp_sec)}`,
        isActive: m.id === activeMarker?.id,
      }));
    }
    const list: Array<{ id: string; absSec: number; label: string; isActive: boolean }> = [];
    for (const c of match.clips) {
      const off = Math.max(0, c.match_offset_sec ?? 0);
      for (const m of c.markers ?? []) {
        if (m.dismissed) continue;
        list.push({
          id: m.id,
          absSec: off + m.timestamp_sec,
          label: `${PIN_META[m.kind]?.short ?? m.kind} @ ${fmtMmSs(off + m.timestamp_sec)}`,
          isActive: c.id === clip?.id && m.id === activeMarker?.id,
        });
      }
    }
    return list;
  }, [match, visibleMarkers, clipOffset, clip?.id, activeMarker?.id]);

  const vpLeftPct = Math.max(0, Math.min(96, ((clipOffset + viewStart) / matchTotalDur) * 100));
  const vpWidthPct = Math.max(3, Math.min(100 - vpLeftPct, (viewLen / matchTotalDur) * 100));

  const windowMarkers = visibleMarkers.filter(
    (m) => m.timestamp_sec >= viewStart - 0.5 && m.timestamp_sec <= viewEnd + 0.5,
  );

  return (
    <div className="zf-timeline" aria-label="Precision timeline">
      {/* Tier 1: Full-Match Overview Rail */}
      <div className="zf-overview-row">
        <span className="zf-overview-label">Full match</span>
        <div
          className="zf-overview-rail"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
            const absMatchSec = frac * matchTotalDur;
            const clipRelSec = Math.max(0, Math.min(safeDur, absMatchSec - clipOffset));
            onSeek(Number(clipRelSec.toFixed(2)));
          }}
        >
          {overviewMarkers.map((m) => {
            const leftPct = Math.max(1, Math.min(99, (m.absSec / matchTotalDur) * 100));
            return (
              <span
                key={m.id}
                className={`zf-overview-tick ${m.isActive ? 'active' : ''}`}
                style={{ left: `${leftPct}%` }}
                title={m.label}
              />
            );
          })}
          <div
            className="zf-overview-viewport"
            style={{ left: `${vpLeftPct}%`, width: `${vpWidthPct}%` }}
          />
        </div>
        <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
          {fmtMmSs(matchTotalDur)}
        </span>
      </div>

      {/* Tier 2: Highlight Navigator + Scanners + I / O Readout + Zoom */}
      <div className="zf-tl-header">
        <div className="zf-hl-nav">
          {activeMarker ? (
            <>
              <span style={{ color: PIN_META[activeMarker.kind]?.color ?? 'var(--accent)', fontWeight: 650 }}>
                {PIN_META[activeMarker.kind]?.glyph} {PIN_META[activeMarker.kind]?.short}
              </span>
              <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>
                Highlight {activeMarkerIdx + 1} of {visibleMarkers.length}
              </span>
            </>
          ) : (
            <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>
              No markers on this clip yet
            </span>
          )}
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            disabled={visibleMarkers.length === 0}
            onClick={() => jumpMarker(-1)}
            title="Previous highlight"
          >
            <ChevronLeft size={14} />
          </button>
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            disabled={visibleMarkers.length === 0}
            onClick={() => jumpMarker(1)}
            title="Next highlight"
          >
            <ChevronRight size={14} />
          </button>

          {combatMarkers.length > 0 && (
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              onClick={() => jumpInSubset(combatMarkers, 1)}
              title={`Jump to next Kill / Play (${combatMarkers.length})`}
              style={{ color: 'var(--pin-kill)', fontSize: 11, padding: '2px 6px' }}
            >
              ◆ Next Kill
            </button>
          )}

          {deathMarkers.length > 0 && (
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              onClick={() => jumpInSubset(deathMarkers, 1)}
              title={`Jump to next Death (${deathMarkers.length})`}
              style={{ color: 'var(--pin-death)', fontSize: 11, padding: '2px 6px' }}
            >
              × Next Death
            </button>
          )}
        </div>

        <button
          type="button"
          className="zf-btn"
          disabled={!clip || scanningAudio}
          onClick={onScanAudio}
          title="Scan Mic & Discord tracks for Laugh, Rage & Hype"
        >
          <Volume2 size={12} />
          {scanningAudio ? 'Scanning audio…' : 'Scan Laugh / Rage'}
        </button>

        <button
          type="button"
          className="zf-btn"
          disabled={!clip || scanningKills}
          onClick={onScanKills}
          title={
            clip?.game === 'valorant'
              ? 'Scan Valorant HUD offline for Kills, Aces, Spike & Rounds (Vanguard-safe)'
              : 'Scan OW2 killfeed offline for Kills, Multikills & Deaths'
          }
        >
          <Sparkles size={12} />
          {scanningKills
            ? 'Scanning…'
            : clip?.game === 'valorant'
              ? 'Scan Events'
              : 'Scan Kills'}
        </button>

        {match && onAnalyzeMatch && (
          <button
            type="button"
            className="zf-btn"
            disabled={analyzingMatch}
            onClick={onAnalyzeMatch}
            title="Idle-gated full match analysis: Kills, Deaths, POTG, Win/Loss & Vocal highlights"
          >
            <Wand2 size={12} />
            {analyzingMatch ? 'Analyzing…' : 'Analyze Match'}
          </button>
        )}

        <div className="zf-tl-io">
          <span>
            <kbd>I</kbd>&nbsp;<span className="mono">{fmtMmSs(trimStart)}</span>
          </span>
          <span>
            <kbd>O</kbd>&nbsp;<span className="mono">{fmtMmSs(trimEnd)}</span>
          </span>
          <b className="mono">{trimLen.toFixed(1)} s</b>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, marginLeft: 4 }}>
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              title="Zoom out timeline"
              disabled={zoomFactor <= 1}
              onClick={() => setZoomFactor((z) => Math.max(1, Number((z / 1.6).toFixed(2))))}
            >
              <Minus size={12} />
            </button>
            <span className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', minWidth: 28, textAlign: 'center' }}>
              {zoomFactor <= 1.05 ? '1×' : `${zoomFactor.toFixed(0)}×`}
            </span>
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              title="Zoom in timeline detail window"
              disabled={zoomFactor >= 12}
              onClick={() => setZoomFactor((z) => Math.min(12, Number((z * 1.6).toFixed(2))))}
            >
              <Plus size={12} />
            </button>
          </span>
        </div>
      </div>

      {/* Dotted Timecode Ruler */}
      <div className="zf-ruler">
        {rulerTicks.map((label, i) => (
          <span key={i}>{label}</span>
        ))}
      </div>

      {/* Flagged Pins + Filmstrip + 120-bin Waveform + Trim Box + White Needle */}
      <div className="zf-strip-stage">
        {windowMarkers.slice(0, 18).map((m) => {
          const pct = secToViewPct(m.timestamp_sec);
          const meta = PIN_META[m.kind] ?? PIN_META.bookmark;
          const globalIdx = visibleMarkers.findIndex((vm) => vm.id === m.id);
          return (
            <div
              key={m.id}
              className={`zf-pin ${globalIdx === activeMarkerIdx ? 'active' : ''}`}
              style={{
                left: `${pct}%`,
                color: meta.color,
                transform: pct > 88 ? 'translateX(-100%)' : undefined,
              }}
              title={`${m.label} (${fmtMmSs(m.timestamp_sec)})`}
              onClick={() => {
                if (globalIdx >= 0) setActiveMarkerIdx(globalIdx);
                onSelectMarker(m);
              }}
            >
              <span>
                {meta.glyph} {meta.short}
              </span>
              <button
                type="button"
                className="zf-pin-x"
                title="Dismiss marker"
                onClick={(e) => {
                  e.stopPropagation();
                  onDismissMarker(m.id);
                }}
              >
                ×
              </button>
            </div>
          );
        })}

        <div
          ref={trackRef}
          className="zf-cut-box"
          onPointerDown={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
            onSeek(Number((viewStart + frac * viewLen).toFixed(2)));
            setDragging('scrub');
          }}
        >
          <div
            className="zf-filmstrip"
            style={
              filmstripUrl && zoomFactor <= 1.05
                ? { backgroundImage: `url("${filmstripUrl}")` }
                : undefined
            }
          >
            {Array.from({ length: 16 }, (_, i) => (
              <div key={i} className="zf-filmstrip-cell" />
            ))}
          </div>

          <svg className="zf-wave-svg" viewBox="0 0 920 29" preserveAspectRatio="none">
            {wavePaths.map((p, i) => (
              <line
                key={i}
                x1={p.x}
                x2={p.x}
                y1={p.y}
                y2={Number(p.y) + Number(p.h)}
                stroke="#a3acb4"
                strokeWidth="2.4"
              />
            ))}
          </svg>

          {/* Dimmed Outside-Selection Masks */}
          <div className="zf-trim-mask-left" style={{ width: `${startPct}%` }} />
          <div className="zf-trim-mask-right" style={{ width: `${100 - endPct}%` }} />

          {/* Coral Active Trim Range & Inner-Edge 8px Handles (Always grabbable at 0% & 100%!) */}
          <div
            className="zf-trim-range"
            style={{ left: `${startPct}%`, width: `${Math.max(0.5, endPct - startPct)}%` }}
          />
          <div
            className="zf-trim-handle left"
            style={{ left: `${startPct}%` }}
            title="Drag trim In handle"
            onPointerDown={(e) => {
              e.stopPropagation();
              setDragging('start');
            }}
          />
          <div
            className="zf-trim-handle right"
            style={{ left: `${endPct}%` }}
            title="Drag trim Out handle"
            onPointerDown={(e) => {
              e.stopPropagation();
              setDragging('end');
            }}
          />
        </div>

        <div className="zf-needle" style={{ left: `${playPct}%` }} />
      </div>
    </div>
  );
}
