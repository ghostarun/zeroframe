import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Minus,
  Plus,
  Scissors,

  Split,
  Star,

  Wand2,
} from 'lucide-react';
import type {
  ClipRecord,
  FavoriteRecord,
  MarkerKind,
  MarkerRecord,
  MatchSummary,
  SessionsViewMode,
} from '../types';

interface PrecisionTimelineProps {
  mode?: SessionsViewMode;
  match: MatchSummary | null;
  clip: ClipRecord | null;
  durationSec: number;
  playheadSec: number;
  trimStart: number;
  trimEnd: number;
  markers: MarkerRecord[];
  favorites?: FavoriteRecord[];
  waveformPeaks: number[];
  filmstripUrl: string | null;
  filmstripStatus?: 'loading' | 'ready' | 'deferred_game_active' | 'unavailable';
  scanningAudio: boolean;
  scanningKills: boolean;
  analyzingMatch?: boolean;
  onSeek: (sec: number) => void;
  onTrimChange: (startSec: number, endSec: number) => void;
  onSelectMarker: (marker: MarkerRecord) => void;
  onDismissMarker: (markerId: string) => void;
  onFavoriteMoment?: (startSec: number, endSec: number) => void;
  onDeleteFavorite?: (favoriteId: string) => void;
  onQuickTrim?: () => void;
  onTrimComedyMoment?: (marker: MarkerRecord) => void;
  onSplitMatchHere?: (sec: number) => void;
  /** Only there when this recording was split into two matches. */
  onUndoSplit?: () => void;
  onScanAudio: () => void;
  onScanKills: () => void;
  onAnalyzeMatch?: () => void;
}

const PIN_META: Record<MarkerKind, { glyph: string; short: string; color: string }> = {
  potg: { glyph: '🏆', short: 'POTG', color: 'var(--pin-potg)' },
  ace: { glyph: '♛', short: 'ACE', color: 'var(--pin-ace)' },
  clutch: { glyph: '❖', short: 'Clutch', color: 'var(--pin-clutch)' },
  objective_banner: { glyph: '◈', short: 'Obj', color: 'var(--ink-dim)' },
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
  bookmark: { glyph: '⚑', short: 'Mark', color: 'var(--pin-bookmark)' },
  ultimate: { glyph: '✺', short: 'Ult', color: 'var(--pin-clutch)' },
  spike_defuse: { glyph: '◉', short: 'Defuse', color: 'var(--pin-spike)' },
  cashout_steal: { glyph: '$', short: 'Steal', color: 'var(--pin-potg)' },
  cashout_complete: { glyph: '$', short: 'Cashout', color: 'var(--pin-victory)' },
  team_wipe: { glyph: '✦', short: 'Wipe', color: 'var(--pin-multikill)' },
};
/** A kind this version does not know is an event, not a bookmark of the player. */
const OTHER_PIN = { glyph: '•', short: 'Event', color: 'var(--ink-dim)' };

function isLegacyAudioSpam(m: MarkerRecord): boolean {
  return (m.source === 'hype_audio' || m.source === 'lab_sonar') && m.review_state !== 'accepted';
}

function pickTileLevel(zoomFactor: number): 2 | 4 | 8 | 16 {
  if (zoomFactor >= 10) return 16;
  if (zoomFactor >= 5) return 8;
  if (zoomFactor >= 2.5) return 4;
  return 2;
}

function fmtMmSs(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function PrecisionTimeline({
  mode = 'simple',
  match,
  clip,
  durationSec,
  playheadSec,
  trimStart,
  trimEnd,
  markers,
  favorites = [],
  waveformPeaks,
  filmstripUrl,
  filmstripStatus,
  scanningAudio,
  scanningKills,
  analyzingMatch = false,
  onSeek,
  onTrimChange,
  onSelectMarker,
  onDismissMarker,
  onFavoriteMoment,
  onDeleteFavorite,
  onQuickTrim,
  onTrimComedyMoment,
  onSplitMatchHere,
  onUndoSplit,
  onScanAudio,
  onScanKills,
  onAnalyzeMatch,
}: PrecisionTimelineProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState<'start' | 'end' | 'scrub' | null>(null);
  const [activeMarkerIdx, setActiveMarkerIdx] = useState(0);
  // Detail zoom window: zoomFactor=1 shows full clip, higher values zoom around trim/playhead
  const [zoomFactor, setZoomFactor] = useState(1);
  const [showLegacyAudio, setShowLegacyAudio] = useState(false);
  const [failedTileKeys, setFailedTileKeys] = useState<Record<string, boolean>>({});
  /** The pin whose × was pressed once and now asks before it removes anything. */
  const [confirmPinId, setConfirmPinId] = useState<string | null>(null);
  /** Left edge of the visible range at the moment a drag began. */
  const dragViewStartRef = useRef<number | null>(null);

  const safeDur = Math.max(1, durationSec || clip?.duration_sec || 30);
  const legacyAudioCount = useMemo(
    () => markers.filter((m) => !m.dismissed && isLegacyAudioSpam(m)).length,
    [markers],
  );
  const visibleMarkers = useMemo(
    () =>
      markers
        .filter((m) => {
          if (m.dismissed || m.review_state === 'rejected') return false;
          if (!showLegacyAudio && isLegacyAudioSpam(m)) return false;
          return true;
        })
        .sort((a, b) => a.timestamp_sec - b.timestamp_sec),
    [markers, showLegacyAudio],
  );

  // Reset tile error state when clip or media revision changes
  useEffect(() => {
    setFailedTileKeys({});
  }, [clip?.id, clip?.media_revision]);

  // Clamp activeMarkerIdx whenever markers change (e.g. after dismiss!)
  useEffect(() => {
    setActiveMarkerIdx((prev) =>
      visibleMarkers.length === 0 ? 0 : Math.min(prev, visibleMarkers.length - 1),
    );
  }, [visibleMarkers.length]);

  // Reset zoom on clip change: long VODs (>10 min) open at 1x full-match overview so entire match is visible first (v7.3.0)
  useEffect(() => {
    setActiveMarkerIdx(0);
    if (safeDur > 150 && safeDur <= 600) {
      setZoomFactor(Math.min(4, Math.max(2, Math.round(safeDur / 120))));
    } else {
      setZoomFactor(1);
    }
  }, [clip?.id, safeDur]);

  // Compute visible detail window [viewStart, viewEnd] inside [0, safeDur]
  const viewSpan = Math.max(Math.min(safeDur, 15), safeDur / zoomFactor);
  const centerSec = (trimStart + trimEnd) / 2;
  const rawViewStart = Math.max(0, Math.min(safeDur - viewSpan, centerSec - viewSpan / 2));
  const liveViewStart = zoomFactor <= 1 ? 0 : Number(rawViewStart.toFixed(2));
  // The visible range follows the trim. While dragging it must stand still, or the handle runs away from the mouse.
  const viewStart = dragging !== null && dragViewStartRef.current !== null ? dragViewStartRef.current : liveViewStart;
  const viewEnd = zoomFactor <= 1 ? safeDur : Number(Math.min(safeDur, viewStart + viewSpan).toFixed(2));
  const viewLen = Math.max(1, viewEnd - viewStart);

  const secToViewPct = (sec: number) =>
    Math.max(0, Math.min(100, ((sec - viewStart) / viewLen) * 100));

  const beginDrag = (kind: 'start' | 'end' | 'scrub') => {
    dragViewStartRef.current = viewStart;
    setDragging(kind);
  };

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
    window.addEventListener('pointercancel', handleUp);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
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
  /** True when the open clip covers only a part of the match shown in the overview. */
  const clipIsPart = Boolean(clip) && safeDur < matchTotalDur * 0.98;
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
        if (m.dismissed || m.review_state === 'rejected') continue;
        if (!showLegacyAudio && isLegacyAudioSpam(m)) continue;
        list.push({
          id: m.id,
          absSec: off + m.timestamp_sec,
          label: `${PIN_META[m.kind]?.short ?? m.kind} @ ${fmtMmSs(off + m.timestamp_sec)}`,
          isActive: c.id === clip?.id && m.id === activeMarker?.id,
        });
      }
      for (const fav of c.favorites ?? []) {
        const sec = (fav.start_ms ?? 0) / 1000;
        list.push({
          id: `fav_${fav.id}`,
          absSec: off + sec,
          label: `★ ${fav.label || 'Favorite'} @ ${fmtMmSs(off + sec)}`,
          isActive: false,
        });
      }
    }
    return list;
  }, [match, visibleMarkers, clipOffset, clip?.id, activeMarker?.id, showLegacyAudio]);

  const vpLeftPct = Math.max(0, Math.min(96, ((clipOffset + viewStart) / matchTotalDur) * 100));
  const vpWidthPct = Math.max(3, Math.min(100 - vpLeftPct, (viewLen / matchTotalDur) * 100));

  const windowMarkers = visibleMarkers.filter(
    (m) => m.timestamp_sec >= viewStart - 0.5 && m.timestamp_sec <= viewEnd + 0.5,
  );
  const windowFavorites = favorites.filter((f) => {
    const s = (f.start_ms ?? 0) / 1000;
    return s >= viewStart - 1 && s <= viewEnd + 1;
  });

  // Compute exact multi-resolution visible-window tiles when zoomed in (>= 1.8x)
  const zoomedTiles = useMemo(() => {
    if (!clip || zoomFactor < 1.8 || safeDur < 20) return [];
    const level = pickTileLevel(zoomFactor);
    const chunkDur = safeDur / level;
    const rev = clip.media_revision ?? 1;
    const firstChunk = Math.max(0, Math.floor(viewStart / chunkDur));
    const lastChunk = Math.min(level - 1, Math.floor(Math.max(viewStart, viewEnd - 0.01) / chunkDur));
    const tiles: Array<{ key: string; url: string; leftPct: number; widthPct: number }> = [];
    for (let c = firstChunk; c <= lastChunk; c++) {
      const cStart = c * chunkDur;
      const cEnd = Math.min(safeDur, (c + 1) * chunkDur);
      const leftPct = ((cStart - viewStart) / viewLen) * 100;
      const widthPct = ((cEnd - cStart) / viewLen) * 100;
      const key = `${clip.id}_r${rev}_l${level}_c${c}`;
      tiles.push({
        key,
        url: `/api/clips/${encodeURIComponent(clip.id)}/filmstrip/tile?level=${level}&chunk=${c}&rev=${rev}`,
        leftPct,
        widthPct,
      });
    }
    return tiles;
  }, [clip, zoomFactor, safeDur, viewStart, viewEnd, viewLen]);

  // Exact subpixel background mapping for the overview filmstrip (ALWAYS visible at 1x..16x!)
  const overviewFilmstripStyle = useMemo(() => {
    if (!filmstripUrl) return undefined;
    if (zoomFactor <= 1.02 || viewLen >= safeDur - 0.1) {
      return {
        backgroundImage: `url("${filmstripUrl}")`,
        backgroundSize: '100% 100%',
        backgroundPosition: '0% 0%',
      };
    }
    const scalePct = (safeDur / viewLen) * 100;
    const maxStart = Math.max(0.001, safeDur - viewLen);
    const posPct = Math.max(0, Math.min(100, (viewStart / maxStart) * 100));
    return {
      backgroundImage: `url("${filmstripUrl}")`,
      backgroundSize: `${scalePct.toFixed(2)}% 100%`,
      backgroundPosition: `${posPct.toFixed(3)}% 0%`,
    };
  }, [filmstripUrl, zoomFactor, viewLen, safeDur, viewStart]);

  return (
    <div className="zf-timeline" aria-label="Precision timeline">
      {/* Tier 1: Full-Match Overview Rail */}
      <div className="zf-overview-row">
        <span className="zf-overview-label">Full match</span>
        <div
          className="zf-overview-rail"
          title={clipIsPart ? 'The bright part is the open clip. Click inside it to jump there.' : undefined}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
            const absMatchSec = frac * matchTotalDur;
            // A click outside the open clip cannot be shown: do not jump to its edge instead.
            const slackSec = matchTotalDur * 0.01;
            if (absMatchSec < clipOffset - slackSec || absMatchSec > clipOffset + safeDur + slackSec) return;
            const clipRelSec = Math.max(0, Math.min(safeDur, absMatchSec - clipOffset));
            onSeek(Number(clipRelSec.toFixed(2)));
          }}
        >
          {clipIsPart && (
            <span
              className="zf-overview-clip"
              style={{
                left: `${Math.min(100, (clipOffset / matchTotalDur) * 100)}%`,
                width: `${Math.min(100, (safeDur / matchTotalDur) * 100)}%`,
              }}
            />
          )}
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

      {/* Tier 2: Favorites + Suggested Navigator + Mode-Aware Tools + I / O Readout + Zoom */}
      <div className="zf-tl-header">
        <div className="zf-hl-nav">
          {onFavoriteMoment && (
            <button
              type="button"
              className="zf-btn"
              disabled={!clip}
              onClick={() => onFavoriteMoment(trimStart, trimEnd)}
              title="Keep the selected part as a favorite moment. The automatic cleanup never deletes it."
              style={{
                borderColor: 'rgba(250, 204, 21, 0.45)',
                color: '#facc15',
                background: 'rgba(250, 204, 21, 0.08)',
              }}
            >
              <Star size={12} fill="currentColor" />
              Favorite Moment
            </button>
          )}
          {onQuickTrim && (
            <button
              type="button"
              className="zf-btn"
              disabled={!clip}
              onClick={onQuickTrim}
              title="Select 15 seconds around this point"
            >
              <Scissors size={12} />
              Select 15 s
            </button>
          )}

          {activeMarker ? (
            <>
              <span style={{ color: (PIN_META[activeMarker.kind] ?? OTHER_PIN).color, fontWeight: 650, marginLeft: 4 }}>
                {(PIN_META[activeMarker.kind] ?? OTHER_PIN).glyph} {(PIN_META[activeMarker.kind] ?? OTHER_PIN).short}
              </span>
              <span style={{ color: 'var(--ink-muted)', fontSize: 12 }}>
                {activeMarkerIdx + 1}/{visibleMarkers.length}
              </span>
              {onTrimComedyMoment &&
                (activeMarker.kind === 'laugh' || activeMarker.kind === 'rage' || activeMarker.kind === 'hype') && (
                  <button
                    type="button"
                    className="zf-btn"
                    style={{
                      padding: '2px 7px',
                      fontSize: 11,
                      borderColor: 'rgba(250, 204, 21, 0.45)',
                      color: '#fde047',
                    }}
                    title="Select this reaction with its lead-up, ready for Discord"
                    onClick={() => onTrimComedyMoment(activeMarker)}
                  >
                    <Scissors size={11} />
                    Select reaction
                  </button>
                )}
            </>
          ) : (
            <>
              <span style={{ color: 'var(--ink-muted)', fontSize: 11.5, marginLeft: 4 }}>
                {favorites.length > 0
                  ? `${favorites.length} ★ saved`
                  : 'No suggested highlights yet'}
              </span>
              {/* Detailed mode has its own Analyze button further right */}
              {mode !== 'detailed' && match && clip && onAnalyzeMatch && favorites.length === 0 && (
                <button
                  type="button"
                  className="zf-btn"
                  disabled={analyzingMatch}
                  onClick={onAnalyzeMatch}
                  title="Look for highlights in this match (works while no game is open, or in the game's menu)"
                >
                  <Wand2 size={12} />
                  {analyzingMatch ? 'Looking…' : 'Find highlights'}
                </button>
              )}
            </>
          )}
          {visibleMarkers.length > 0 && (
            <>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                onClick={() => jumpMarker(-1)}
                title="Previous suggested highlight"
              >
                <ChevronLeft size={14} />
              </button>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                onClick={() => jumpMarker(1)}
                title="Next suggested highlight"
              >
                <ChevronRight size={14} />
              </button>
            </>
          )}

          {mode === 'detailed' && combatMarkers.length > 0 && (
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              onClick={() => jumpInSubset(combatMarkers, 1)}
              title={`Next kill or play (${combatMarkers.length})`}
              style={{ color: 'var(--pin-kill)', fontSize: 11, padding: '2px 6px' }}
            >
              ◆ Next Kill
            </button>
          )}

          {mode === 'detailed' && deathMarkers.length > 0 && (
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              onClick={() => jumpInSubset(deathMarkers, 1)}
              title={`Next death (${deathMarkers.length})`}
              style={{ color: 'var(--pin-death)', fontSize: 11, padding: '2px 6px' }}
            >
              × Next Death
            </button>
          )}
        </div>

        {mode === 'detailed' && (
          <>
            {/* The whole match is looked at with "Find highlights" on its card. */}
            <select
              className="zf-select"
              aria-label="Find moments in this video"
              title="Looks for one kind of moment in this video"
              style={{ fontSize: 11.5 }}
              value=""
              disabled={!clip || scanningAudio || scanningKills}
              onChange={(e) => (e.target.value === 'loud' ? onScanAudio() : onScanKills())}
            >
              <option value="" disabled>
                {scanningAudio || scanningKills ? 'Looking…' : 'Find in this video…'}
              </option>
              <option value="kills">{clip?.game === 'valorant' ? 'Kills, aces, spikes and rounds' : 'Kills and deaths'}</option>
              <option value="loud">Loud moments (still being tested)</option>
            </select>

            {match && clip && onSplitMatchHere && safeDur > 60 && (
              <button
                type="button"
                className="zf-btn"
                disabled={playheadSec < 10 || playheadSec > safeDur - 10}
                onClick={() => onSplitMatchHere(playheadSec)}
                title="Is this two matches in one video? Split it here into two. The video itself is not changed."
              >
                <Split size={12} />
                Split Here
              </button>
            )}
            {onUndoSplit && (
              <button type="button" className="zf-btn" onClick={onUndoSplit} title="Makes one match of both parts again">
                Undo split
              </button>
            )}

            {legacyAudioCount > 0 && (
              <button
                type="button"
                className={`zf-btn zf-btn-ghost ${showLegacyAudio ? 'active' : ''}`}
                style={{ fontSize: 11, color: showLegacyAudio ? 'var(--accent)' : 'var(--ink-dim)' }}
                onClick={() => setShowLegacyAudio((v) => !v)}
                title="Marks an older version of ZeroFrame set from loud sounds"
              >
                {showLegacyAudio ? `Hide old marks (${legacyAudioCount})` : `Old marks (${legacyAudioCount})`}
              </button>
            )}
          </>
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
              title="Zoom out"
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
              title="Zoom in"
              disabled={zoomFactor >= 16}
              onClick={() => setZoomFactor((z) => Math.min(16, Number((z * 1.6).toFixed(2))))}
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

      {/* Gold ★ User Favorite Moment Pins + Suggested Marker Pins + Multi-Res Filmstrip + Waveform */}
      <div className="zf-strip-stage">
        {windowFavorites.map((fav) => {
          const s = (fav.start_ms ?? 0) / 1000;
          const e = (fav.end_ms ?? (s + 15) * 1000) / 1000;
          const pct = secToViewPct(s);
          return (
            <div
              key={fav.id}
              className="zf-pin"
              style={{
                left: `${pct}%`,
                color: '#facc15',
                borderColor: 'rgba(250, 204, 21, 0.55)',
                background: 'rgba(250, 204, 21, 0.14)',
                zIndex: 4,
                transform: pct > 88 ? 'translateX(-100%)' : undefined,
              }}
              title={`★ ${fav.label || 'Favorite'} (${fmtMmSs(s)}–${fmtMmSs(e)})`}
              onMouseLeave={() => setConfirmPinId(null)}
              onClick={() => {
                onTrimChange(s, Math.min(safeDur, Math.max(s + 1, e)));
                onSeek(s);
              }}
            >
              <span>★ {fav.label ? fav.label.slice(0, 14) : 'Fav'}</span>
              {onDeleteFavorite && (
                <button
                  type="button"
                  className="zf-pin-x"
                  title="Remove favorite"
                  aria-label={confirmPinId === fav.id ? 'Press again to remove this favorite' : 'Remove favorite'}
                  onBlur={() => setConfirmPinId(null)}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    if (confirmPinId !== fav.id) {
                      setConfirmPinId(fav.id);
                      return;
                    }
                    setConfirmPinId(null);
                    onDeleteFavorite(fav.id);
                  }}
                >
                  {confirmPinId === fav.id ? 'Remove?' : '×'}
                </button>
              )}
            </div>
          );
        })}

        {(() => {
          // Always-on greedy percentage-gap layout so marker chips never stack/overlap
          // (even in dense clusters <= 18), while boosting deaths alongside kills & showing a +N overflow badge (P3-1).
          const MIN_PIN_GAP_PCT = 5.4;
          const MAX_PINS = 18;
          const pinPriority = (kind: string): number => {
            if (kind === 'ace' || kind === 'potg' || kind === 'victory' || kind === 'defeat') return 5;
            if (kind === 'multikill' || kind === 'bookmark') return 4;
            if (kind === 'clutch' || kind === 'kill' || kind === 'death') return 3;
            if (kind === 'laugh' || kind === 'rage' || kind === 'hype') return 2;
            return 1;
          };
          const activeM = visibleMarkers[activeMarkerIdx];
          const ranked = [...windowMarkers].sort((a, b) => {
            const aAct = activeM && a.id === activeM.id ? 1 : 0;
            const bAct = activeM && b.id === activeM.id ? 1 : 0;
            if (aAct !== bAct) return bAct - aAct;
            const dp = pinPriority(b.kind) - pinPriority(a.kind);
            if (dp !== 0) return dp;
            return (b.confidence ?? 0) - (a.confidence ?? 0) || a.timestamp_sec - b.timestamp_sec;
          });
          const picked: Array<{ m: MarkerRecord; pct: number }> = [];
          for (const m of ranked) {
            if (picked.length >= MAX_PINS) break;
            const pct = secToViewPct(m.timestamp_sec);
            if (picked.some((p) => Math.abs(p.pct - pct) < MIN_PIN_GAP_PCT)) continue;
            picked.push({ m, pct });
          }
          picked.sort((a, b) => a.m.timestamp_sec - b.m.timestamp_sec);
          const hiddenCount = Math.max(0, windowMarkers.length - picked.length);
          return (
            <>
              {picked.map(({ m, pct }) => {
                const meta = PIN_META[m.kind] ?? OTHER_PIN;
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
                    onMouseLeave={() => setConfirmPinId(null)}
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
                      aria-label={confirmPinId === m.id ? 'Press again to remove this marker' : 'Remove marker'}
                      onBlur={() => setConfirmPinId(null)}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (confirmPinId !== m.id) {
                          setConfirmPinId(m.id);
                          return;
                        }
                        setConfirmPinId(null);
                        onDismissMarker(m.id);
                      }}
                    >
                      {confirmPinId === m.id ? 'Remove?' : '×'}
                    </button>
                  </div>
                );
              })}
              {hiddenCount > 0 && (
                <div
                  className="zf-pin mono"
                  style={{
                    right: 4,
                    left: 'auto',
                    color: 'var(--ink-muted)',
                    opacity: 0.85,
                    pointerEvents: 'none',
                  }}
                  title={`${hiddenCount} more marks. Zoom in to see them all.`}
                >
                  +{hiddenCount} more
                </div>
              )}
            </>
          );
        })()}

        <div
          ref={trackRef}
          className="zf-cut-box"
          onPointerDown={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
            onSeek(Number((viewStart + frac * viewLen).toFixed(2)));
            beginDrag('scrub');
          }}
        >
          {/* Layer 1: Overview filmstrip ALWAYS visible across 1x..16x zoom */}
          <div className="zf-filmstrip" style={overviewFilmstripStyle}>
            {/* Layer 2: Progressive high-resolution zoomed FFmpeg frame tiles */}
            {zoomedTiles.map((tile) =>
              failedTileKeys[tile.key] ? null : (
                <img
                  key={tile.key}
                  src={tile.url}
                  alt=""
                  draggable={false}
                  style={{
                    position: 'absolute',
                    top: 0,
                    bottom: 0,
                    left: `${tile.leftPct}%`,
                    width: `${tile.widthPct}%`,
                    height: '100%',
                    objectFit: 'fill',
                    pointerEvents: 'none',
                  }}
                  onError={() =>
                    setFailedTileKeys((prev) => ({ ...prev, [tile.key]: true }))
                  }
                />
              ),
            )}
            {Array.from({ length: 16 }, (_, i) => (
              <div key={i} className="zf-filmstrip-cell" />
            ))}
            {!filmstripUrl && (filmstripStatus === 'deferred_game_active' || filmstripStatus === 'loading') && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  pointerEvents: 'none',
                  zIndex: 2,
                }}
              >
                <span
                  className="mono"
                  style={{
                    fontSize: 11,
                    padding: '3px 9px',
                    borderRadius: 999,
                    background: 'rgba(10, 12, 16, 0.82)',
                    border: '1px solid var(--border)',
                    color: 'var(--ink-muted)',
                  }}
                >
                  {filmstripStatus === 'deferred_game_active'
                    ? 'Pictures come when you are out of the match'
                    : 'Making the pictures…'}
                </span>
              </div>
            )}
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
            title="Start of the clip"
            onPointerDown={(e) => {
              e.stopPropagation();
              beginDrag('start');
            }}
          />
          <div
            className="zf-trim-handle right"
            style={{ left: `${endPct}%` }}
            title="End of the clip"
            onPointerDown={(e) => {
              e.stopPropagation();
              beginDrag('end');
            }}
          />
        </div>

        <div className="zf-needle" style={{ left: `${playPct}%` }} />
      </div>
    </div>
  );
}
