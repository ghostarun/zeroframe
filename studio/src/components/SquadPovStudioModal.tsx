import { useFocusTrap } from '../useFocusTrap';
// ZeroFrame Studio — Squad Multi-POV Synced Player & Director modal (lazy-loadable; default export).
// Plays up to four squad POVs in lockstep against one shared timeline clock, with per-POV sync
// nudges, mute/solo audio, three layouts and a director cut list for exporting a single reel.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

export interface PovClipItem {
  assetId: string;
  memberName: string;
  colorHex?: string;
  streamUrl: string;
  durationSec: number;
  syncOffsetMs?: number;
}

export interface SquadPovStudioModalProps {
  open: boolean;
  title: string;
  povs: PovClipItem[];
  onClose: () => void;
  /** Both resolve with the path of the finished file. */
  onExportQuad?: (opts: {
    preset: '1080p' | 'discord_10mb';
    offsetsMs: Record<string, number>;
    mutedIds: string[];
  }) => Promise<string>;
  onExportDirector?: (opts: {
    format: '16x9' | '9x16' | 'discord_10mb';
    cuts: Array<{ assetId: string; startSec: number; endSec: number; label: string }>;
  }) => Promise<string>;
}

type LayoutMode = 'quad' | 'pip' | 'solo';
type QuadPreset = '1080p' | 'discord_10mb';
type DirectorFormat = '16x9' | '9x16' | 'discord_10mb';
type Notice = { tone: 'info' | 'error'; text: string } | null;

interface CutPoint {
  id: number;
  atSec: number; // timeline seconds
  assetId: string;
}

const NUDGE_RANGE_MS = 500;
const NUDGE_STEP_MS = 50;
const DRIFT_TOLERANCE_SEC = 0.2;
/** After this long one ready moment is enough to go on; before that the views fill up first. */
const MAX_FILL_MS = 2000;
const FALLBACK_COLORS = ['#4cc9f0', '#f72585', '#ffd166', '#06d6a0'];

const LAYOUTS: { value: LayoutMode; label: string }[] = [
  { value: 'quad', label: 'Side by side' },
  { value: 'pip', label: 'Main + small' },
  { value: 'solo', label: 'Only one' },
];

const QUAD_PRESETS: { value: QuadPreset; label: string }[] = [
  { value: 'discord_10mb', label: 'Discord <10 MB' },
  { value: '1080p', label: '1080p' },
];

const DIRECTOR_FORMATS: { value: DirectorFormat; label: string }[] = [
  { value: '16x9', label: '16:9' },
  { value: '9x16', label: '9:16' },
  { value: 'discord_10mb', label: '<10 MB' },
];

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const t = Math.floor((sec % 1) * 10);
  return `${m}:${String(s).padStart(2, '0')}.${t}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const type = (target as HTMLInputElement).type;
    return type !== 'range' && type !== 'checkbox' && type !== 'button';
  }
  return false;
}

export default function SquadPovStudioModal({
  open,
  title,
  povs,
  onClose,
  onExportQuad,
  onExportDirector,
}: SquadPovStudioModalProps) {
  const [layout, setLayout] = useState<LayoutMode>('quad');
  const [primaryIdx, setPrimaryIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [clockSec, setClockSec] = useState(0);
  const [loading, setLoading] = useState(false);
  const [nudgesMs, setNudgesMs] = useState<Record<string, number>>({});
  const [mutedIds, setMutedIds] = useState<Set<string>>(() => new Set());
  const [soloAudioId, setSoloAudioId] = useState<string | null>(null);
  const [quadPreset, setQuadPreset] = useState<QuadPreset>('discord_10mb');
  const [directorFormat, setDirectorFormat] = useState<DirectorFormat>('16x9');
  const [cutPoints, setCutPoints] = useState<CutPoint[]>([]);
  const [busy, setBusy] = useState<'quad' | 'director' | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const clockRef = useRef(0);
  const playAnchorRef = useRef<{ perf: number; clock: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastUiTickRef = useRef(0);
  const cutIdRef = useRef(1);

  const povKey = povs.map((p) => p.assetId).join('|');

  // Reset everything when the modal opens or the POV set changes.
  useEffect(() => {
    if (!open) return;
    setNudgesMs({});

    setMutedIds(new Set());
    setSoloAudioId(null);
    setPrimaryIdx(0);
    setPlaying(false);
    setCutPoints([]);
    setNotice(null);
    clockRef.current = 0;
    setClockSec(0);
    playAnchorRef.current = null;
  }, [open, povKey]);

  // Effective offset = clip's base sync offset + the ±500 ms fine nudge.
  const offsetsMs = useMemo(() => {
    const out: Record<string, number> = {};
    for (const p of povs) out[p.assetId] = Math.round(p.syncOffsetMs ?? 0) + (nudgesMs[p.assetId] ?? 0);
    return out;
  }, [povs, nudgesMs]);

  const offsetFor = useCallback((assetId: string) => offsetsMs[assetId] ?? 0, [offsetsMs]);

  const assetDuration = useCallback(
    (pov: PovClipItem) => {
      const el = videoRefs.current.get(pov.assetId);
      const d = el && Number.isFinite(el.duration) && el.duration > 0 ? el.duration : pov.durationSec;
      return Math.max(0, d || 0);
    },
    [],
  );

  // Timeline length: the furthest any POV reaches once its offset is applied.
  const timelineSec = useMemo(() => {
    let max = 0;
    for (const p of povs) max = Math.max(max, (p.durationSec || 0) - (offsetsMs[p.assetId] ?? 0) / 1000);
    return Math.max(0, max);
  }, [povs, offsetsMs]);

  const primary = povs[clamp(primaryIdx, 0, Math.max(0, povs.length - 1))];

  const isAudible = useCallback(
    (assetId: string) => (soloAudioId ? soloAudioId === assetId : !mutedIds.has(assetId)),
    [mutedIds, soloAudioId],
  );

  // Place every video at the timeline position (local time = clock + offset).
  const syncAll = useCallback(
    (clock: number, force: boolean, shouldPlay: boolean) => {
      for (const p of povs) {
        const el = videoRefs.current.get(p.assetId);
        if (!el) continue;
        const dur = assetDuration(p);
        const target = clock + offsetFor(p.assetId) / 1000;
        const inRange = target >= 0 && (dur <= 0 || target < dur);
        const desired = clamp(target, 0, dur > 0 ? dur : Math.max(0, target));
        if (force || Math.abs(el.currentTime - desired) > DRIFT_TOLERANCE_SEC) {
          try {
            el.currentTime = desired;
          } catch {
            /* media not ready yet */
          }
        }
        if (shouldPlay && inRange) {
          if (el.paused) void el.play().catch(() => undefined);
        } else if (!el.paused) {
          el.pause();
        }
      }
    },
    [povs, assetDuration, offsetFor],
  );

  /** A view that should run now but has no picture yet. */
  const lacksVideo = useCallback(
    (clock: number, readyState: number) =>
      povs.some((p) => {
        const el = videoRefs.current.get(p.assetId);
        if (!el || el.error) return false;
        const target = clock + offsetFor(p.assetId) / 1000;
        return target >= 0 && target < assetDuration(p) - 0.25 && el.readyState < readyState;
      }),
    [povs, assetDuration, offsetFor],
  );

  // Master clock loop while playing.
  useEffect(() => {
    if (!open || !playing) return;
    playAnchorRef.current = { perf: performance.now(), clock: clockRef.current };
    syncAll(clockRef.current, true, true);
    let heldSince = 0;
    const tick = (now: number) => {
      const anchor = playAnchorRef.current;
      if (!anchor) return;
      // On a slow line all views wait together. Seeking after the clock would throw away what was just loaded.
      const fill = heldSince > 0 && now - heldSince < MAX_FILL_MS;
      if (lacksVideo(clockRef.current, fill ? HTMLMediaElement.HAVE_ENOUGH_DATA : HTMLMediaElement.HAVE_FUTURE_DATA)) {
        if (!heldSince) heldSince = now;
        else if (now - heldSince > 300) setLoading(true);
        for (const el of videoRefs.current.values()) if (!el.paused) el.pause();
        rafRef.current = requestAnimationFrame(tick);
        return;
      }
      if (heldSince) {
        heldSince = 0;
        setLoading(false);
        anchor.perf = now;
        anchor.clock = clockRef.current;
      }
      const clock = anchor.clock + (now - anchor.perf) / 1000;
      if (timelineSec > 0 && clock >= timelineSec) {
        clockRef.current = timelineSec;
        setClockSec(timelineSec);
        setPlaying(false);
        return;
      }
      clockRef.current = clock;
      syncAll(clock, false, true);
      if (now - lastUiTickRef.current > 80) {
        lastUiTickRef.current = now;
        setClockSec(clock);
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      playAnchorRef.current = null;
      setLoading(false);
      for (const el of videoRefs.current.values()) if (!el.paused) el.pause();
    };
  }, [open, playing, syncAll, lacksVideo, timelineSec]);

  // Re-align immediately when offsets change while paused.
  useEffect(() => {
    if (!open || playing) return;
    syncAll(clockRef.current, true, false);
  }, [open, playing, offsetsMs, syncAll]);

  // Apply audio state to the elements.
  useEffect(() => {
    for (const p of povs) {
      const el = videoRefs.current.get(p.assetId);
      if (el) el.muted = !isAudible(p.assetId);
    }
  }, [povs, isAudible]);

  const togglePlay = useCallback(() => {
    if (!povs.length) return;
    setPlaying((prev) => {
      if (!prev && timelineSec > 0 && clockRef.current >= timelineSec - 0.05) {
        clockRef.current = 0;
        setClockSec(0);
      }
      return !prev;
    });
  }, [povs.length, timelineSec]);

  const seekTo = useCallback(
    (sec: number) => {
      const clock = clamp(sec, 0, timelineSec);
      clockRef.current = clock;
      setClockSec(clock);
      if (playAnchorRef.current) playAnchorRef.current = { perf: performance.now(), clock };
      syncAll(clock, true, playing);
    },
    [timelineSec, syncAll, playing],
  );

  const addCutPoint = useCallback(() => {
    if (!primary) return;
    const atSec = Math.round(clockRef.current * 10) / 10;
    setCutPoints((prev) => {
      const without = prev.filter((c) => Math.abs(c.atSec - atSec) >= 0.05);
      return [...without, { id: cutIdRef.current++, atSec, assetId: primary.assetId }].sort(
        (a, b) => a.atSec - b.atSec,
      );
    });
  }, [primary]);

  // Keyboard: 1–4 switch POV, Space play/pause, C add cut, Esc close.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isTypingTarget(e.target)) return;
      if (e.key === 'Escape') {
        if (!busy) onClose();
        return;
      }
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        togglePlay();
        return;
      }
      if (/^[1-4]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        if (idx < povs.length) {
          e.preventDefault();
          setPrimaryIdx(idx);
        }
        return;
      }
      if (e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        addCutPoint();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onClose, togglePlay, povs.length, addCutPoint]);

  // Director segments: each cut runs until the next cut (or timeline end), in asset-local time.
  const directorCuts = useMemo(() => {
    const out: Array<{ assetId: string; startSec: number; endSec: number; label: string }> = [];
    cutPoints.forEach((c, i) => {
      const pov = povs.find((p) => p.assetId === c.assetId);
      if (!pov) return;
      const endTimeline = i + 1 < cutPoints.length ? cutPoints[i + 1].atSec : timelineSec;
      const off = (offsetsMs[c.assetId] ?? 0) / 1000;
      const dur = pov.durationSec || Number.POSITIVE_INFINITY;
      const startSec = clamp(c.atSec + off, 0, dur);
      const endSec = clamp(endTimeline + off, 0, dur);
      if (endSec - startSec < 0.1) return;
      out.push({
        assetId: c.assetId,
        startSec: Math.round(startSec * 1000) / 1000,
        endSec: Math.round(endSec * 1000) / 1000,
        label: `${pov.memberName} @ ${formatClock(c.atSec)}`,
      });
    });
    return out;
  }, [cutPoints, povs, offsetsMs, timelineSec]);

  const effectiveMutedIds = useMemo(
    () => povs.filter((p) => !isAudible(p.assetId)).map((p) => p.assetId),
    [povs, isAudible],
  );

  const runExportQuad = async () => {
    if (!onExportQuad || busy) return;
    setBusy('quad');
    setNotice(null);
    try {
      const saved = await onExportQuad({ preset: quadPreset, offsetsMs: { ...offsetsMs }, mutedIds: effectiveMutedIds });
      setNotice({ tone: 'info', text: `Saved: ${saved}` });
    } catch (err) {
      setNotice({ tone: 'error', text: `The export did not work: ${errorText(err)}` });
    } finally {
      setBusy(null);
    }
  };

  const runExportDirector = async () => {
    if (!onExportDirector || busy || !directorCuts.length) return;
    setBusy('director');
    setNotice(null);
    try {
      const saved = await onExportDirector({ format: directorFormat, cuts: directorCuts });
      setNotice({ tone: 'info', text: `Saved: ${saved}` });
    } catch (err) {
      setNotice({ tone: 'error', text: `The export did not work: ${errorText(err)}` });
    } finally {
      setBusy(null);
    }
  };

  const toggleMute = (assetId: string) => {
    setMutedIds((prev) => {
      const next = new Set(prev);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });
  };

  const nudge = (assetId: string, value: number) => {
    const snapped = clamp(Math.round(value / NUDGE_STEP_MS) * NUDGE_STEP_MS, -NUDGE_RANGE_MS, NUDGE_RANGE_MS);
    setNudgesMs((prev) => ({ ...prev, [assetId]: snapped }));
  };

  const focusTrapRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(open, focusTrapRef);

  if (!open) return null;

  const colorFor = (p: PovClipItem, i: number) => p.colorHex || FALLBACK_COLORS[i % FALLBACK_COLORS.length];

  const tileStyle = (i: number): CSSProperties => {
    const base: CSSProperties = {
      position: 'absolute',
      overflow: 'hidden',
      background: '#000',
      transition: 'all 160ms ease',
    };
    const n = povs.length;
    if (layout === 'quad') {
      const cols = n <= 1 ? 1 : 2;
      const rows = Math.max(1, Math.ceil(n / cols));
      const col = i % cols;
      const row = Math.floor(i / cols);
      return {
        ...base,
        left: `${(col * 100) / cols}%`,
        top: `${(row * 100) / rows}%`,
        width: `${100 / cols}%`,
        height: `${100 / rows}%`,
        outline: i === primaryIdx ? `2px solid ${colorFor(povs[i], i)}` : 'none',
        outlineOffset: -2,
        zIndex: 1,
      };
    }
    if (i === primaryIdx) return { ...base, inset: 0, zIndex: 1 };
    if (layout === 'pip') {
      const others = povs.map((_, k) => k).filter((k) => k !== primaryIdx);
      const slot = others.indexOf(i);
      return {
        ...base,
        right: '1.5%',
        bottom: `${1.5 + slot * 25.5}%`,
        width: '24%',
        height: '24%',
        borderRadius: 6,
        border: `2px solid ${colorFor(povs[i], i)}`,
        boxShadow: '0 6px 18px rgba(0,0,0,0.6)',
        zIndex: 2,
      };
    }
    // solo: keep mounted (for sync) but hidden.
    return { ...base, inset: 0, opacity: 0, pointerEvents: 'none', zIndex: 0 };
  };

  return (
    <div
      className="zf-modal-backdrop"
      ref={focusTrapRef}
      role="dialog"
      aria-modal="true"
      aria-label={`All views: ${title}`}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        background: 'rgba(5, 7, 11, 0.82)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div
        style={{
          width: 'min(1180px, 96vw)',
          maxHeight: 'calc(94vh / var(--zf-zoom, 1))',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--surface-1)',
          border: '1px solid var(--border)',
          borderRadius: 16,
          overflow: 'hidden',
          accentColor: 'var(--accent)',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.65)',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '12px 16px',
            borderBottom: '1px solid var(--border)',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ flex: 1, minWidth: 180 }}>
            <div style={{ fontWeight: 700, fontSize: 15 }}>{title}</div>
            <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
              {povs.length === 1 ? '1 view' : `${povs.length} views, keys 1 to ${Math.min(4, povs.length)} change the view`}, Space plays and pauses, C cuts
            </div>
          </div>
          <div style={{ display: 'flex', gap: 6 }} role="radiogroup" aria-label="Layout">
            {LAYOUTS.map((l) => (
              <button
                key={l.value}
                type="button"
                role="radio"
                aria-checked={layout === l.value}
                className={`zf-filter-chip${layout === l.value ? ' active' : ''}`}
                onClick={() => setLayout(l.value)}
              >
                {l.label}
              </button>
            ))}
          </div>
          <button type="button" className="zf-btn zf-btn-ghost" onClick={onClose} disabled={!!busy} aria-label="Close">
            ✕
          </button>
        </div>

        <div style={{ overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>
          {povs.length === 0 ? (
            <div className="zf-bench-card" style={{ padding: 24, textAlign: 'center', color: 'var(--ink-muted)' }}>
              No clips to play yet.
            </div>
          ) : (
            <>
              {/* Stage */}
              <div
                style={{
                  position: 'relative',
                  width: '100%',
                  aspectRatio: '16 / 9',
                  background: '#000',
                  borderRadius: 8,
                  overflow: 'hidden',
                }}
                onClick={togglePlay}
              >
                {povs.map((p, i) => (
                  <div
                    key={p.assetId}
                    style={tileStyle(i)}
                    onClick={(e) => {
                      if (layout !== 'solo' && i !== primaryIdx) {
                        e.stopPropagation();
                        setPrimaryIdx(i);
                      }
                    }}
                  >
                    <video
                      ref={(el) => {
                        if (el) videoRefs.current.set(p.assetId, el);
                        else videoRefs.current.delete(p.assetId);
                      }}
                      src={p.streamUrl}
                      preload="auto"
                      playsInline
                      muted={!isAudible(p.assetId)}
                      onLoadedMetadata={() => syncAll(clockRef.current, true, playing)}
                      onError={() => setNotice({ tone: 'error', text: `The view of ${p.memberName} could not be loaded. Close this window and open it again.` })}
                      style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
                    />
                    <div
                      style={{
                        position: 'absolute',
                        left: 6,
                        top: 6,
                        padding: '2px 8px',
                        borderRadius: 999,
                        fontSize: 11,
                        fontWeight: 700,
                        background: 'rgba(0,0,0,0.65)',
                        color: '#fff',
                        borderLeft: `3px solid ${colorFor(p, i)}`,
                        pointerEvents: 'none',
                      }}
                    >
                      {i < 4 ? `${i + 1} · ` : ''}
                      {p.memberName}
                      {!isAudible(p.assetId) ? ' · 🔇' : ''}
                    </div>
                  </div>
                ))}
              </div>

              {/* Transport */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <button type="button" className="zf-cta zf-cta-sm" onClick={togglePlay} aria-label={playing ? 'Pause all' : 'Play all'}>
                  {playing ? '❚❚ Pause' : '▶ Play'}
                </button>
                <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: 12, minWidth: 92 }}>
                  {formatClock(clockSec)} / {formatClock(timelineSec)}
                </span>
                {loading ? <span role="status" style={{ fontSize: 12, color: 'var(--ink-muted)' }}>Loading…</span> : null}
                <div style={{ position: 'relative', flex: 1 }}>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0.1, timelineSec)}
                    step={0.05}
                    value={Math.min(clockSec, Math.max(0.1, timelineSec))}
                    onChange={(e) => seekTo(Number(e.target.value))}
                    aria-label="Timeline"
                    style={{ width: '100%' }}
                  />
                  {timelineSec > 0 &&
                    cutPoints.map((c) => {
                      const idx = povs.findIndex((p) => p.assetId === c.assetId);
                      return (
                        <span
                          key={c.id}
                          title={`Cut → ${povs[idx]?.memberName ?? c.assetId} @ ${formatClock(c.atSec)}`}
                          style={{
                            position: 'absolute',
                            left: `${(c.atSec / timelineSec) * 100}%`,
                            top: -4,
                            width: 3,
                            height: 10,
                            borderRadius: 2,
                            background: idx >= 0 ? colorFor(povs[idx], idx) : '#fff',
                            pointerEvents: 'none',
                          }}
                        />
                      );
                    })}
                </div>
                <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                  Main view: <strong style={{ color: primary ? colorFor(primary, primaryIdx) : undefined }}>{primary?.memberName}</strong>
                </span>
              </div>

              {/* Per-POV controls */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: 10 }}>
                {povs.map((p, i) => {
                  const off = nudgesMs[p.assetId] ?? 0;
                  const audible = isAudible(p.assetId);
                  const isSolo = soloAudioId === p.assetId;
                  return (
                    <div
                      key={p.assetId}
                      className="zf-bench-card"
                      style={{
                        padding: 10,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                        borderLeft: `3px solid ${colorFor(p, i)}`,
                        boxShadow: i === primaryIdx ? `0 0 0 1px ${colorFor(p, i)}` : undefined,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <button
                          type="button"
                          className={`zf-filter-chip${i === primaryIdx ? ' active' : ''}`}
                          onClick={() => setPrimaryIdx(i)}
                          title={i < 4 ? `Make this the main view (key ${i + 1})` : 'Focus'}
                        >
                          {i < 4 ? `${i + 1}` : '•'}
                        </button>
                        <strong style={{ flex: 1, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {p.memberName}
                        </strong>
                        <button
                          type="button"
                          className={`zf-btn${!audible && !soloAudioId ? ' zf-btn-danger' : ''}`}
                          onClick={() => toggleMute(p.assetId)}
                          disabled={!!soloAudioId}
                          aria-pressed={mutedIds.has(p.assetId)}
                          title="Mute"
                        >
                          {mutedIds.has(p.assetId) ? 'Unmute' : 'Mute'}
                        </button>
                        <button
                          type="button"
                          className={`zf-filter-chip${isSolo ? ' active' : ''}`}
                          onClick={() => setSoloAudioId(isSolo ? null : p.assetId)}
                          aria-pressed={isSolo}
                          title="Hear only this one"
                        >
                          Solo
                        </button>
                      </div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: 'var(--ink-muted)' }}>
                        Sync
                        <input
                          type="range"
                          min={-NUDGE_RANGE_MS}
                          max={NUDGE_RANGE_MS}
                          step={NUDGE_STEP_MS}
                          value={off}
                          onChange={(e) => nudge(p.assetId, Number(e.target.value))}
                          aria-label={`Shift the start of ${p.memberName}`}
                          style={{ flex: 1 }}
                        />
                        <span style={{ fontVariantNumeric: 'tabular-nums', minWidth: 58, textAlign: 'right', color: 'var(--ink)' }}>
                          {off > 0 ? '+' : ''}
                          {off} ms
                        </span>
                      </label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" className="zf-btn zf-btn-ghost" onClick={() => nudge(p.assetId, off - NUDGE_STEP_MS)}>
                          −50
                        </button>
                        <button type="button" className="zf-btn zf-btn-ghost" onClick={() => nudge(p.assetId, off + NUDGE_STEP_MS)}>
                          +50
                        </button>
                        <button type="button" className="zf-btn zf-btn-ghost" onClick={() => nudge(p.assetId, 0)} disabled={off === 0}>
                          Reset
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Director cut list */}
              {cutPoints.length > 0 && (
                <div className="zf-bench-card" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center' }}>
                    <strong style={{ flex: 1, fontSize: 13 }}>Your cuts ({cutPoints.length})</strong>
                    <button type="button" className="zf-btn zf-btn-ghost" onClick={() => setCutPoints([])}>
                      Clear all
                    </button>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {cutPoints.map((c) => {
                      const idx = povs.findIndex((p) => p.assetId === c.assetId);
                      const pov = povs[idx];
                      return (
                        <span
                          key={c.id}
                          className="zf-filter-chip"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, borderLeft: `3px solid ${pov ? colorFor(pov, idx) : '#888'}` }}
                        >
                          <button
                            type="button"
                            onClick={() => seekTo(c.atSec)}
                            style={{ background: 'none', border: 0, color: 'inherit', cursor: 'pointer', padding: 0 }}
                          >
                            {formatClock(c.atSec)} → {pov?.memberName ?? c.assetId}
                          </button>
                          <button
                            type="button"
                            aria-label="Remove cut"
                            onClick={() => setCutPoints((prev) => prev.filter((x) => x.id !== c.id))}
                            style={{ background: 'none', border: 0, color: 'inherit', cursor: 'pointer', padding: 0, opacity: 0.7 }}
                          >
                            ✕
                          </button>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              {notice && (
                <div
                  role={notice.tone === 'error' ? 'alert' : 'status'}
                  style={{ fontSize: 12, color: notice.tone === 'error' ? 'var(--danger, #ff6b6b)' : 'var(--ink-muted)' }}
                >
                  {notice.text}
                </div>
              )}
            </>
          )}
        </div>

        {/* Export bar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '12px 16px',
            borderTop: '1px solid var(--border)',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {QUAD_PRESETS.map((q) => (
              <button
                key={q.value}
                type="button"
                className={`zf-filter-chip${quadPreset === q.value ? ' active' : ''}`}
                onClick={() => setQuadPreset(q.value)}
              >
                {q.label}
              </button>
            ))}
            <button
              type="button"
              className="zf-cta zf-cta-sm"
              onClick={() => void runExportQuad()}
              disabled={!onExportQuad || !povs.length || !!busy}
            >
              {busy === 'quad' ? 'Exporting…' : 'Export all views together'}
            </button>
          </div>
          <div style={{ flex: 1 }} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="zf-btn" onClick={addCutPoint} disabled={!primary} title="Change to the main view here (C)">
              + Cut to this view here
            </button>
            {DIRECTOR_FORMATS.map((f) => (
              <button
                key={f.value}
                type="button"
                className={`zf-filter-chip${directorFormat === f.value ? ' active' : ''}`}
                onClick={() => setDirectorFormat(f.value)}
              >
                {f.label}
              </button>
            ))}
            <button
              type="button"
              className="zf-cta zf-cta-sm"
              onClick={() => void runExportDirector()}
              disabled={!onExportDirector || !directorCuts.length || !!busy}
              title={directorCuts.length ? `${directorCuts.length} parts` : 'Add at least one cut'}
            >
              {busy === 'director' ? 'Exporting…' : 'Export my cut'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
