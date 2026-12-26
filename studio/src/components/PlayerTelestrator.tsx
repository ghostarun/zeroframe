import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { Btn, Icon, IconBtn } from '../next/ui';
import { loadNotes, useNotes } from '../next/review/review';
import { api } from '../api';
import type { CoachAnnotationRecord, CoachNormPoint, CoachTagRecord } from '../types';

interface PlayerTelestratorProps {
  clipId: string;
  matchId: string | null;
  game: string;
  mapName: string | null;
  playheadSec: number;
  drawMode: boolean;
  onExitDrawMode: () => void;
  videoRef: RefObject<HTMLVideoElement | null>;
  onSeek: (sec: number) => void;
  onNotify: (msg: string, tone?: 'mint') => void;
}

type DrawTool = 'stroke' | 'arrow' | 'circle';

const COLORS = [['#ff4655', 'Red'], ['#facc15', 'Yellow'], ['#22d3ee', 'Blue'], ['#4ade80', 'Green']] as const;
const DEFAULT_TAG_PRESETS = [
  'Overpeek',
  'Bad rotation',
  'Ult combo',
  'First pick lost',
  'Comms miss',
  'Clean clutch',
];

interface FittedRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Computes the actual rendered video rectangle inside its letterboxed <video> container. */
function computeFittedVideoRect(video: HTMLVideoElement | null, host: HTMLElement | null): FittedRect | null {
  if (!video || !host) return null;
  const hostRect = host.getBoundingClientRect();
  const vidRect = video.getBoundingClientRect();
  if (vidRect.width <= 0 || vidRect.height <= 0) return null;

  const vw = video.videoWidth || 16;
  const vh = video.videoHeight || 9;
  const containerAspect = vidRect.width / vidRect.height;
  const videoAspect = vw / vh;

  let width = vidRect.width;
  let height = vidRect.height;
  let offsetX = 0;
  let offsetY = 0;

  if (videoAspect > containerAspect) {
    height = vidRect.width / videoAspect;
    offsetY = (vidRect.height - height) / 2;
  } else {
    width = vidRect.height * videoAspect;
    offsetX = (vidRect.width - width) / 2;
  }

  return {
    left: vidRect.left - hostRect.left + offsetX,
    top: vidRect.top - hostRect.top + offsetY,
    width,
    height,
  };
}

function fmtSec(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function PlayerTelestrator({
  clipId,
  matchId,
  game,
  mapName,
  playheadSec,
  drawMode,
  onExitDrawMode,
  videoRef,
  onSeek,
  onNotify,
}: PlayerTelestratorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const [fitted, setFitted] = useState<FittedRect | null>(null);
  const [annotations, setAnnotations] = useState<CoachAnnotationRecord[]>([]);
  const { notes } = useNotes();
  /** While drawing all of them, else only the one of this spot: the picture belongs to the game. */
  const tags = useMemo(
    () => notes.filter((n: CoachTagRecord) => n.clip_id === clipId && (drawMode || (playheadSec >= n.timestamp_sec - 1 && playheadSec <= n.timestamp_sec + 3))).sort((a, b) => a.timestamp_sec - b.timestamp_sec),
    [notes, clipId, drawMode, playheadSec],
  );
  const [tagPresets, setTagPresets] = useState<string[]>(DEFAULT_TAG_PRESETS);

  const [tool, setTool] = useState<DrawTool>('stroke');
  const [color, setColor] = useState<string>(COLORS[0][0]);
  const [draftPoints, setDraftPoints] = useState<CoachNormPoint[]>([]);
  const drawingRef = useRef(false);
  const draftRef = useRef<CoachNormPoint[]>([]);

  // Load saved annotations and tags for this clip
  useEffect(() => {
    let alive = true;
    setDraftPoints([]);
    draftRef.current = [];
    Promise.all([
      api.listCoachAnnotations(clipId).catch(() => ({ annotations: [] as CoachAnnotationRecord[] })),
      api.listCoachTags(clipId).catch(() => ({ presets: DEFAULT_TAG_PRESETS, tags: [] as CoachTagRecord[] })),
    ]).then(([aRes, tRes]) => {
      if (!alive) return;
      setAnnotations(aRes.annotations ?? []);
      if (Array.isArray(tRes.presets) && tRes.presets.length > 0) {
        setTagPresets(tRes.presets);
      }
    });
    return () => {
      alive = false;
    };
  }, [clipId]);

  // Pause video automatically when entering draw mode
  useEffect(() => {
    if (drawMode && videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
    }
  }, [drawMode, videoRef]);

  // Track exact letterboxed video frame rect across resizes and metadata loads
  const recomputeRect = useCallback(() => {
    setFitted(computeFittedVideoRect(videoRef.current, hostRef.current));
  }, [videoRef]);

  useEffect(() => {
    recomputeRect();
    const vid = videoRef.current;
    const host = hostRef.current;
    if (!vid || !host) return;
    const ro = new ResizeObserver(() => recomputeRect());
    ro.observe(host);
    ro.observe(vid);
    vid.addEventListener('loadedmetadata', recomputeRect);
    window.addEventListener('resize', recomputeRect);
    return () => {
      ro.disconnect();
      vid.removeEventListener('loadedmetadata', recomputeRect);
      window.removeEventListener('resize', recomputeRect);
    };
  }, [recomputeRect, videoRef, clipId]);

  /** Synchronously maps a pointer event to normalized [0..1] coords on the fitted SVG (never called inside setState!). */
  const toNormPoint = useCallback((e: PointerEvent<SVGSVGElement>): CoachNormPoint | null => {
    const svg = svgRef.current ?? e.currentTarget;
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) };
  }, []);

  const handlePointerDown = (e: PointerEvent<SVGSVGElement>) => {
    if (!drawMode) return;
    e.stopPropagation();
    e.preventDefault();
    const pt = toNormPoint(e);
    if (!pt) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // synthetic pointer events in tests may skip capture
    }
    drawingRef.current = true;
    draftRef.current = [pt];
    setDraftPoints([pt]);
  };

  const handlePointerMove = (e: PointerEvent<SVGSVGElement>) => {
    if (!drawMode || !drawingRef.current) return;
    e.stopPropagation();
    const pt = toNormPoint(e);
    if (!pt) return;
    if (tool === 'stroke') {
      const prev = draftRef.current[draftRef.current.length - 1];
      if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 0.004) return;
      const next = [...draftRef.current, pt];
      draftRef.current = next;
      setDraftPoints(next);
    } else {
      const start = draftRef.current[0] ?? pt;
      const next = [start, pt];
      draftRef.current = next;
      setDraftPoints(next);
    }
  };

  const commitDraft = async () => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    const pts = draftRef.current;
    draftRef.current = [];
    setDraftPoints([]);
    if (pts.length < 2) return;
    const optimisticId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const ts = Number(playheadSec.toFixed(2));
    const optimistic: CoachAnnotationRecord = {
      id: optimisticId,
      clip_id: clipId,
      match_id: matchId,
      timestamp_sec: ts,
      duration_sec: 3.0,
      kind: tool,
      color,
      label: '',
      points: pts,
      created_at: new Date().toISOString(),
    };
    // Optimistic render: visible immediately (<16ms) with zero blink while POST completes (P2-1)
    setAnnotations((prev) => [...prev, optimistic]);
    try {
      const res = await api.createCoachAnnotation({
        clip_id: clipId,
        match_id: matchId,
        timestamp_sec: ts,
        duration_sec: 3.0,
        kind: tool,
        color,
        points: pts,
      });
      setAnnotations((prev) => prev.map((a) => (a.id === optimisticId ? res.annotation : a)));
    } catch (err) {
      setAnnotations((prev) => prev.filter((a) => a.id !== optimisticId));
      onNotify(err instanceof Error ? err.message : 'The drawing could not be saved.');
    }
  };

  const handleUndo = async () => {
    const last = annotations[annotations.length - 1];
    if (!last) return;
    try {
      await api.deleteCoachAnnotation(last.id);
      setAnnotations((prev) => prev.filter((a) => a.id !== last.id));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'That could not be undone.');
    }
  };

  const handleClearHere = async () => {
    const active = annotations.filter(
      (a) => playheadSec >= a.timestamp_sec - 0.5 && playheadSec <= a.timestamp_sec + a.duration_sec + 0.5,
    );
    if (active.length === 0) return;
    const results = await Promise.allSettled(active.map((a) => api.deleteCoachAnnotation(a.id)));
    const ids = new Set(active.filter((_, i) => results[i]?.status === 'fulfilled').map((a) => a.id));
    setAnnotations((prev) => prev.filter((a) => !ids.has(a.id)));
    const failed = active.length - ids.size;
    if (failed > 0) {
      onNotify(`${failed} drawing${failed === 1 ? '' : 's'} could not be deleted. Try again.`);
      return;
    }
    onNotify(`Removed ${active.length} drawing${active.length === 1 ? '' : 's'} at ${fmtSec(playheadSec)}`);
  };

  const handleAddTag = async (tagLabel: string) => {
    try {
      await api.createCoachTag({
        clip_id: clipId,
        match_id: matchId,
        game,
        map_name: mapName,
        timestamp_sec: Number(playheadSec.toFixed(2)),
        tag: tagLabel,
      });
      void loadNotes();
      onNotify(`Note "${tagLabel}" added at ${fmtSec(playheadSec)}`, 'mint');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'The note could not be saved.');
    }
  };

  const handleDeleteTag = async (tagId: string) => {
    try {
      await api.deleteCoachTag(tagId);
      void loadNotes();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'The note could not be deleted.');
    }
  };

  // Annotations active around current playhead
  const visibleAnnotations = useMemo(() => {
    return annotations.filter(
      (a) => playheadSec >= a.timestamp_sec - 0.35 && playheadSec <= a.timestamp_sec + Math.max(1.5, a.duration_sec),
    );
  }, [annotations, playheadSec]);

  // Aspect-correct viewBox so circles are true circles and arrows never skew on 16:9 / 21:9 frames (P2-2)
  const vbW = 1000;
  const vbH = fitted && fitted.width > 0 ? Math.max(100, Math.round(1000 * (fitted.height / fitted.width))) : 563;

  const renderShape = (
    key: string,
    kind: CoachAnnotationRecord['kind'],
    strokeColor: string,
    pts: CoachNormPoint[],
  ) => {
    if (pts.length < 2) return null;
    if (kind === 'stroke') {
      const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x * vbW} ${p.y * vbH}`).join(' ');
      return (
        <path
          key={key}
          d={d}
          fill="none"
          stroke={strokeColor}
          strokeWidth={4}
          vectorEffect="non-scaling-stroke"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    }
    if (kind === 'arrow') {
      const p0 = pts[0]!;
      const p1 = pts[pts.length - 1]!;
      const x1 = p0.x * vbW;
      const y1 = p0.y * vbH;
      const x2 = p1.x * vbW;
      const y2 = p1.y * vbH;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const head = 18;
      const ax = x2 - head * Math.cos(angle - Math.PI / 6);
      const ay = y2 - head * Math.sin(angle - Math.PI / 6);
      const bx = x2 - head * Math.cos(angle + Math.PI / 6);
      const by = y2 - head * Math.sin(angle + Math.PI / 6);
      return (
        <g
          key={key}
          stroke={strokeColor}
          strokeWidth={4}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <line x1={x1} y1={y1} x2={x2} y2={y2} vectorEffect="non-scaling-stroke" />
          <polyline points={`${ax},${ay} ${x2},${y2} ${bx},${by}`} fill="none" vectorEffect="non-scaling-stroke" />
        </g>
      );
    }
    if (kind === 'circle') {
      const p0 = pts[0]!;
      const p1 = pts[pts.length - 1]!;
      const cx = p0.x * vbW;
      const cy = p0.y * vbH;
      const r = Math.hypot((p1.x - p0.x) * vbW, (p1.y - p0.y) * vbH);
      return (
        <circle
          key={key}
          cx={cx}
          cy={cy}
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeWidth={4}
          vectorEffect="non-scaling-stroke"
        />
      );
    }
    return null;
  };

  return (
    <div
      ref={hostRef}
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 8,
      }}
    >
      {/* Fitted SVG Canvas aligned to exact <video> frame */}
      {fitted && fitted.width > 0 && fitted.height > 0 && (
        <svg
          ref={svgRef}
          viewBox={`0 0 ${vbW} ${vbH}`}
          preserveAspectRatio="xMidYMid meet"
          aria-label="Drawing on the video"
          data-testid="player-telestrator-svg"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={() => void commitDraft()}
          onPointerCancel={() => {
            drawingRef.current = false;
            draftRef.current = [];
            setDraftPoints([]);
          }}
          style={{
            position: 'absolute',
            left: fitted.left,
            top: fitted.top,
            width: fitted.width,
            height: fitted.height,
            pointerEvents: drawMode ? 'auto' : 'none',
            cursor: drawMode ? 'crosshair' : 'default',
            touchAction: 'none',
          }}
        >
          {visibleAnnotations.map((a) => renderShape(a.id, a.kind, a.color, a.points))}
          {draftPoints.length >= 2 && renderShape('draft', tool, color, draftPoints)}
        </svg>
      )}

      {/* Tools at the bottom, so the objective at the top of the game stays visible */}
      {drawMode && (
        <div className="mx-draw" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <div className="row g0">
            <IconBtn n="pen" label="Pen" on={tool === 'stroke'} onClick={() => setTool('stroke')} />
            <IconBtn n="arrow" label="Arrow" on={tool === 'arrow'} onClick={() => setTool('arrow')} />
            <IconBtn n="circle" label="Circle" on={tool === 'circle'} onClick={() => setTool('circle')} />
            <span className="gap" />
            {COLORS.map(([c, name]) => (
              <button key={c} type="button" className={`mx-col ${color === c ? 'on' : ''}`} aria-label={name} title={name} aria-pressed={color === c} onClick={() => setColor(c)}><i style={{ background: c }} /></button>
            ))}
            <span className="gap" />
            <IconBtn n="undo" label="Undo the last drawing" onClick={() => void handleUndo()} disabled={annotations.length === 0} />
            <IconBtn n="bin" label="Remove the drawings at this spot" onClick={() => void handleClearHere()} disabled={visibleAnnotations.length === 0} />
            <span className="sp" />
            <Btn size="sm" onClick={onExitDrawMode} title="Stop drawing (D)">Done</Btn>
          </div>
          <div className="row wrap" role="group" aria-label="Add a note at this spot">
            <span className="dim">Note here</span>
            {tagPresets.map((preset) => <button key={preset} type="button" className="lk" onClick={() => void handleAddTag(preset)}>{preset}</button>)}
          </div>
        </div>
      )}

      {/* Saved notes at the top left, never over the health and squad at the bottom left */}
      {tags.length > 0 && (
        <div className="mx-pins" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          {tags.slice(0, 8).map((t) => (
            <span key={t.id}>
              <button type="button" onClick={() => onSeek(t.timestamp_sec)} title={`Go to ${fmtSec(t.timestamp_sec)}`}><em>{fmtSec(t.timestamp_sec)}</em>{t.tag || t.note}</button>
              <button type="button" aria-label={`Remove the note ${t.tag}`} onClick={() => void handleDeleteTag(t.id)}><Icon n="x" /></button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}