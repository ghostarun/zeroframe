import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  Clipboard,
  Film,
  FolderOpen,
  Play,
  RefreshCw,
  X,
} from 'lucide-react';
import { api } from '../api';
import { applyMediaVolumeBoost } from '../utils/audioBoost';
import type {
  AudioMixConfig,
  ExportRecord,
  MarkerKind,
  MatchSummary,
  MontagePlan,
  MontagePreset,
  ReelMomentCandidate,
} from '../types';

interface ReelBuilderViewProps {
  active?: boolean;
  matches: MatchSummary[];
  initialMatchId: string | null;
  explicitScopeNonce?: number;
  audioMix: AudioMixConfig;
  volumePct?: number;
  muted?: boolean;
  onNotify: (msg: string, tone?: 'accent' | 'mint') => void;
  onRevealFile: (filePath: string) => void;
}

interface EditableMoment extends ReelMomentCandidate {
  included: boolean;
}

const KIND_BADGE: Record<MarkerKind, { glyph: string; label: string; color: string }> = {
  potg: { glyph: '★', label: 'POTG', color: 'var(--pin-potg)' },
  ace: { glyph: '♛', label: 'Ace', color: 'var(--pin-ace)' },
  clutch: { glyph: '❖', label: 'Clutch', color: 'var(--pin-clutch)' },
  victory: { glyph: '▲', label: 'Win', color: 'var(--pin-victory)' },
  defeat: { glyph: '▼', label: 'Loss', color: 'var(--pin-defeat)' },
  laugh: { glyph: '☺', label: 'Laugh', color: 'var(--pin-laugh)' },
  rage: { glyph: 'ϟ', label: 'Rage', color: 'var(--pin-rage)' },
  hype: { glyph: '∿', label: 'Hype', color: 'var(--pin-hype)' },
  multikill: { glyph: '✦', label: 'Multi', color: 'var(--pin-multikill)' },
  kill: { glyph: '◆', label: 'Kill', color: 'var(--pin-kill)' },
  spike_plant: { glyph: '◎', label: 'Spike', color: 'var(--pin-spike)' },
  round_start: { glyph: '▸', label: 'Round', color: 'var(--pin-round)' },
  bookmark: { glyph: '⚑', label: 'F10', color: 'var(--pin-bookmark)' },
  death: { glyph: '×', label: 'Death', color: 'var(--pin-death)' },
};

function fmtMmSs(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function ReelBuilderView({
  active = true,
  matches,
  initialMatchId,
  explicitScopeNonce = 0,
  audioMix,
  volumePct = 150,
  muted = false,
  onNotify,
  onRevealFile,
}: ReelBuilderViewProps) {
  const resolveSmartInitialScope = useCallback(
    (targetId: string | null) => {
      if (!targetId) return 'all';
      const found = matches.find((m) => m.id === targetId);
      // Auto-default scope to 'all' when the selected match has 0 highlights so user never lands on an empty screen
      if (found && found.highlight_count === 0) return 'all';
      return targetId;
    },
    [matches],
  );

  const [scopeMatchId, setScopeMatchId] = useState<string>(() => resolveSmartInitialScope(initialMatchId));
  const [selectedKinds, setSelectedKinds] = useState<MarkerKind[]>([]);
  const [includeDeaths, setIncludeDeaths] = useState(false);
  const [moments, setMoments] = useState<EditableMoment[]>([]);
  const [loading, setLoading] = useState(false);
  const [preset, setPreset] = useState<MontagePreset>('discord_10mb');
  const [crossfade, setCrossfade] = useState(true);
  const [plan, setPlan] = useState<MontagePlan | null>(null);
  const [previewMoment, setPreviewMoment] = useState<EditableMoment | null>(null);
  const [proxyFallbackClipIds, setProxyFallbackClipIds] = useState<Record<string, boolean>>({});

  const [compiling, setCompiling] = useState(false);
  const [activeExport, setActiveExport] = useState<ExportRecord | null>(null);
  const [viewMode, setViewMode] = useState<'moment' | 'reel'>('moment');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const reqSeqRef = useRef(0);
  const lastExplicitNonceRef = useRef(explicitScopeNonce);
  const initializedFromMatchesRef = useRef(false);

  // Pause preview playback cleanly when switching away from the Reel Builder tab (while preserving all state!)
  useEffect(() => {
    if (!active && previewVideoRef.current && !previewVideoRef.current.paused) {
      previewVideoRef.current.pause();
    }
  }, [active]);

  // Only override scopeMatchId when the user explicitly clicks "Build match reel" on a match card
  useEffect(() => {
    if (explicitScopeNonce !== lastExplicitNonceRef.current) {
      lastExplicitNonceRef.current = explicitScopeNonce;
      if (initialMatchId) {
        setScopeMatchId(initialMatchId);
      }
    }
  }, [explicitScopeNonce, initialMatchId]);

  // On first match list hydration, auto-default to 'all' if initial scope has 0 highlights
  useEffect(() => {
    if (initializedFromMatchesRef.current || matches.length === 0) return;
    initializedFromMatchesRef.current = true;
    if (scopeMatchId !== 'all') {
      const m = matches.find((x) => x.id === scopeMatchId);
      if (m && m.highlight_count === 0) {
        setScopeMatchId('all');
      }
    }
  }, [matches, scopeMatchId]);

  const loadCandidates = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    try {
      const res = await api.getReelCandidates({
        matchId: scopeMatchId === 'all' ? undefined : scopeMatchId,
        kinds: selectedKinds.length > 0 ? selectedKinds : undefined,
        includeDeaths: includeDeaths || selectedKinds.includes('death'),
      });
      if (seq !== reqSeqRef.current) return;
      const list: EditableMoment[] = res.candidates.map((c, idx) => ({
        ...c,
        included: idx < 8,
      }));
      setMoments(list);
      setPreviewMoment(list[0] ?? null);
    } catch (err) {
      if (seq === reqSeqRef.current) {
        onNotify(err instanceof Error ? err.message : 'Failed to load reel moments');
      }
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [scopeMatchId, selectedKinds, includeDeaths, onNotify]);

  useEffect(() => {
    void loadCandidates();
  }, [loadCandidates]);

  const includedMoments = useMemo(() => moments.filter((m) => m.included), [moments]);

  // Live plan estimation whenever included segments / preset / crossfade change
  useEffect(() => {
    if (includedMoments.length === 0) {
      setPlan(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api
        .planMontage({
          preset,
          crossfade: crossfade && includedMoments.length >= 2,
          audioMix,
          segments: includedMoments.map((m) => ({
            clipId: m.clipId,
            startSec: m.startSec,
            endSec: m.endSec,
            label: m.label,
          })),
        })
        .then((res) => {
          if (!cancelled) setPlan(res.plan);
        })
        .catch(() => {
          if (!cancelled) setPlan(null);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [includedMoments, preset, crossfade, audioMix]);

  // Poll active export until completed, failed, or queued-with-error (P1-4 fix!)
  useEffect(() => {
    if (
      !activeExport ||
      (activeExport.status !== 'running' && !(activeExport.status === 'queued' && !activeExport.error))
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void api
        .getExport(activeExport.id)
        .then((res) => {
          setActiveExport(res.export);
          if (res.export.status === 'completed') {
            setCompiling(false);
            setViewMode('reel');
            onNotify(
              `Reel ready (${res.export.actual_mb?.toFixed(1) ?? '?'} MB) — play below or Copy for Discord`,
              'mint',
            );
          } else if (
            res.export.status === 'failed' ||
            res.export.status === 'ffmpeg_missing' ||
            (res.export.status === 'queued' && Boolean(res.export.error))
          ) {
            setCompiling(false);
            onNotify(res.export.error || 'Reel compile could not run');
          }
        })
        .catch(() => {});
    }, 900);
    return () => window.clearInterval(timer);
  }, [activeExport, onNotify]);

  const toggleKindFilter = (kind: MarkerKind) => {
    setSelectedKinds((prev) =>
      prev.includes(kind) ? prev.filter((k) => k !== kind) : [...prev, kind],
    );
  };

  const toggleInclude = (momentId: string) => {
    setMoments((prev) =>
      prev.map((m) => (m.momentId === momentId ? { ...m, included: !m.included } : m)),
    );
  };

  const handleAcceptMoment = async (m: EditableMoment) => {
    try {
      if (m.matchId && m.markerIds.length > 0) {
        await api.acceptMatchMoments(m.matchId, m.markerIds);
      } else {
        await Promise.all(
          m.markerIds.map((id) => api.updateMarker(id, { review_state: 'accepted', dismissed: false })),
        );
      }
      setMoments((prev) =>
        prev.map((x) =>
          x.momentId === m.momentId ? { ...x, reviewState: 'accepted', included: true } : x,
        ),
      );
      onNotify(`Accepted "${m.label}"`, 'mint');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not accept moment');
    }
  };

  const handleRejectMoment = async (m: EditableMoment) => {
    try {
      await Promise.all(
        m.markerIds.map((id) => api.updateMarker(id, { review_state: 'rejected', dismissed: true })),
      );
      setMoments((prev) => prev.filter((x) => x.momentId !== m.momentId));
      onNotify(`Dismissed "${m.label}"`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not dismiss moment');
    }
  };

  const moveMoment = (index: number, delta: number) => {
    setMoments((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const nudgeWindow = (momentId: string, edge: 'start' | 'end', deltaSec: number) => {
    setMoments((prev) =>
      prev.map((m) => {
        if (m.momentId !== momentId) return m;
        const nextStart =
          edge === 'start' ? Math.max(0, Math.min(m.endSec - 1.5, Number((m.startSec + deltaSec).toFixed(1)))) : m.startSec;
        const nextEnd =
          edge === 'end' ? Math.max(m.startSec + 1.5, Number((m.endSec + deltaSec).toFixed(1))) : m.endSec;
        return {
          ...m,
          startSec: nextStart,
          endSec: nextEnd,
          durationSec: Number((nextEnd - nextStart).toFixed(1)),
        };
      }),
    );
  };

  const handlePreviewMoment = (m: EditableMoment) => {
    setViewMode('moment');
    setPreviewMoment(m);
    window.setTimeout(() => {
      const v = previewVideoRef.current;
      if (v) {
        v.currentTime = m.startSec;
        void v.play().catch(() => {});
      }
    }, 100);
  };

  const handleCompile = async () => {
    if (includedMoments.length === 0) return;
    setCompiling(true);
    setCopiedId(null);
    try {
      const scopeMatch = matches.find((m) => m.id === scopeMatchId);
      const title = scopeMatch?.map_name
        ? `${scopeMatch.map_name}_Reel`
        : scopeMatchId === 'all'
          ? 'Session_Highlights_Reel'
          : 'Match_Reel';

      const res = await api.createMontage({
        title,
        preset,
        crossfade: crossfade && includedMoments.length >= 2,
        audioMix,
        segments: includedMoments.map((m) => ({
          clipId: m.clipId,
          startSec: m.startSec,
          endSec: m.endSec,
          label: m.label,
        })),
      });
      setActiveExport(res.export);
      if (res.export.status === 'completed') {
        setCompiling(false);
        setViewMode('reel');
        onNotify('Reel compiled cleanly!', 'mint');
      } else if (
        res.export.status === 'ffmpeg_missing' ||
        res.export.status === 'failed' ||
        (res.export.status === 'queued' && Boolean(res.export.error))
      ) {
        setCompiling(false);
        onNotify(res.export.error || 'Reel compile failed');
      } else {
        onNotify(`Encoding ${includedMoments.length}-moment reel with NVENC…`);
      }
    } catch (err) {
      setCompiling(false);
      onNotify(err instanceof Error ? err.message : 'Could not start reel compile');
    }
  };

  const handleCopyReel = async () => {
    if (!activeExport) return;
    try {
      const res = await api.copyExportToClipboard(activeExport.id);
      if (res.copied) {
        setCopiedId(activeExport.id);
        onNotify('Copied reel to clipboard — press Ctrl+V in Discord!', 'mint');
      } else {
        onNotify(res.error || 'Could not copy reel to clipboard');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Clipboard copy failed');
    }
  };

  const audioSummary = useMemo(() => {
    if (audioMix.mode === 'passthrough_track1' || !audioMix.tracks) return 'Track 01 · Full mix';
    const on = (['game', 'discord', 'mic'] as const)
      .filter((k) => audioMix.tracks?.[k]?.enabled && (audioMix.tracks?.[k]?.gain ?? 0) > 0.01)
      .map((k) => k.charAt(0).toUpperCase() + k.slice(1));
    return on.length > 0 ? `Isolated · ${on.join(' + ')}` : 'Silent';
  }, [audioMix]);

  const singleTrackMomentsCount = useMemo(
    () => includedMoments.filter((m) => (m.audioTrackCount ?? 4) < 4).length,
    [includedMoments],
  );

  const finishedStreamUrl =
    viewMode === 'reel' && activeExport?.status === 'completed'
      ? `/api/exports/${encodeURIComponent(activeExport.id)}/stream`
      : null;

  return (
    <div className="zf-reel-view">
      {/* Left: Scope, Filter Chips, and Ordered Moment List */}
      <div className="zf-reel-left">
        <div className="zf-reel-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h2 style={{ fontSize: 17, letterSpacing: '-0.35px' }}>Reel Builder</h2>
            <select
              className="zf-select"
              style={{ flex: 1, minWidth: 180 }}
              value={scopeMatchId}
              onChange={(e) => setScopeMatchId(e.target.value)}
            >
              <option value="all">All recent matches ({matches.length})</option>
              {matches.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.map_name ||
                    (m.game === 'valorant'
                      ? 'Valorant Match'
                      : m.game === 'the_finals'
                        ? 'THE FINALS Match'
                        : 'Overwatch 2 Match')}{' '}
                  ·{' '}
                  {fmtMmSs(m.duration_sec)} ({m.highlight_count} highlights)
                </option>
              ))}
            </select>
            <button type="button" className="zf-btn" onClick={() => void loadCandidates()} disabled={loading}>
              <RefreshCw size={12} />
              Refresh
            </button>
          </div>

          <div className="zf-filter-row">
            <button
              type="button"
              className={`zf-filter-chip ${selectedKinds.length === 0 ? 'active' : ''}`}
              onClick={() => setSelectedKinds([])}
            >
              All Moments
            </button>
            {(
              [
                'potg',
                'ace',
                'clutch',
                'multikill',
                'kill',
                'victory',
                'defeat',
                'laugh',
                'rage',
                'hype',
                'bookmark',
              ] as MarkerKind[]
            ).map((k) => (
              <button
                key={k}
                type="button"
                className={`zf-filter-chip ${selectedKinds.includes(k) ? 'active' : ''}`}
                onClick={() => toggleKindFilter(k)}
              >
                {KIND_BADGE[k].glyph} {KIND_BADGE[k].label}
              </button>
            ))}
            <button
              type="button"
              className={`zf-filter-chip ${includeDeaths ? 'active' : ''}`}
              onClick={() => setIncludeDeaths((v) => !v)}
              title="Include Death moments for post-match Death Review reels"
            >
              × Deaths
            </button>
          </div>
        </div>

        <div className="zf-reel-list">
          {loading ? (
            <div style={{ padding: 20, color: 'var(--ink-muted)' }}>Finding merged highlight moments…</div>
          ) : moments.length === 0 ? (
            <div style={{ padding: 24, color: 'var(--ink-muted)', lineHeight: 1.6 }}>
              <b>No highlight moments found in this scope yet.</b>
              <p style={{ marginTop: 6 }}>
                Go to <b>Sessions</b>, select a match, and click <b>Scan Laugh / Rage</b> or <b>Scan Kills</b> —
                ZeroFrame will automatically merge overlapping laughs, rages, kills, and F10 bookmarks into
                ready-to-compile moments here.
              </p>
            </div>
          ) : (
            moments.map((m, idx) => {
              const primary = KIND_BADGE[m.primaryKind] ?? KIND_BADGE.bookmark;
              const isPreview = previewMoment?.momentId === m.momentId && !finishedStreamUrl;
              return (
                <div
                  key={m.momentId}
                  className={`zf-moment-row ${m.included ? 'included' : ''} ${isPreview ? 'previewing' : ''}`}
                >
                  <input
                    type="checkbox"
                    className="zf-moment-check"
                    checked={m.included}
                    onChange={() => toggleInclude(m.momentId)}
                    aria-label={`Include ${m.label}`}
                  />
                  <div
                    className="zf-moment-thumb"
                    onClick={() => handlePreviewMoment(m)}
                    title="Preview this moment"
                  >
                    <img
                      src={`/api/clips/${encodeURIComponent(m.clipId)}/thumb?t=${m.peakSec}&w=240`}
                      alt={m.label}
                      loading="lazy"
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                    />
                  </div>
                  <div className="zf-moment-info">
                    <div className="zf-moment-title">
                      <span style={{ color: primary.color, marginRight: 6 }}>
                        {m.kinds.map((k) => KIND_BADGE[k]?.glyph ?? '').join(' ')}
                      </span>
                      {m.label}
                    </div>
                    <div className="zf-moment-sub">
                      <span>{m.matchLabel}</span>
                      <span>·</span>
                      <span className="mono">
                        {fmtMmSs(m.startSec)} – {fmtMmSs(m.endSec)} ({m.durationSec.toFixed(1)}s)
                      </span>
                      {typeof m.confidence === 'number' && (
                        <>
                          <span>·</span>
                          <span className="mono" style={{ color: m.reviewState === 'accepted' ? 'var(--mint)' : 'var(--ink-dim)' }}>
                            {m.reviewState === 'accepted' ? '✓ ' : ''}
                            {Math.round(m.confidence * 100)}%
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="zf-moment-controls">
                    {m.reviewState !== 'accepted' && (
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost"
                        title="Accept suggested moment"
                        style={{ color: 'var(--mint)' }}
                        onClick={() => void handleAcceptMoment(m)}
                      >
                        <Check size={12} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      title="Dismiss moment"
                      onClick={() => void handleRejectMoment(m)}
                    >
                      <X size={12} />
                    </button>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      title="Expand start by 1s earlier"
                      onClick={() => nudgeWindow(m.momentId, 'start', -1)}
                    >
                      −1s
                    </button>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      title="Extend end by 1s later"
                      onClick={() => nudgeWindow(m.momentId, 'end', 1)}
                    >
                      +1s
                    </button>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      title="Preview moment"
                      onClick={() => handlePreviewMoment(m)}
                    >
                      <Play size={12} />
                    </button>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      disabled={idx === 0}
                      onClick={() => moveMoment(idx, -1)}
                      title="Move up"
                    >
                      <ArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      disabled={idx === moments.length - 1}
                      onClick={() => moveMoment(idx, 1)}
                      title="Move down"
                    >
                      <ArrowDown size={12} />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right: Inline Moment / Finished Reel Preview + Compile Controls */}
      <div className="zf-reel-right">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h3 style={{ fontSize: 13, color: 'var(--ink-muted)', fontWeight: 550 }}>
            {finishedStreamUrl
              ? 'Finished Reel Preview'
              : previewMoment
                ? `Preview · ${previewMoment.matchLabel} (${fmtMmSs(previewMoment.startSec)}–${fmtMmSs(previewMoment.endSec)})`
                : 'Moment Preview'}
          </h3>
          {activeExport?.status === 'completed' && (
            <button
              type="button"
              className="zf-auto-tag"
              style={{ border: 'none' }}
              onClick={() => setViewMode((v) => (v === 'reel' ? 'moment' : 'reel'))}
              title="Toggle finished reel / moment preview"
            >
              <CheckCircle2 size={12} />
              {viewMode === 'reel' ? `Ready · ${activeExport.actual_mb?.toFixed(1) ?? '?'} MB` : 'View Finished Reel'}
            </button>
          )}
        </div>

        <div className="zf-reel-preview-box">
          {finishedStreamUrl ? (
            <video
              key={finishedStreamUrl}
              src={finishedStreamUrl}
              className="zf-video"
              controls
              autoPlay
            />
          ) : previewMoment ? (
            <video
              ref={previewVideoRef}
              key={`${previewMoment.clipId}_${proxyFallbackClipIds[previewMoment.clipId] ? 'proxy' : 'raw'}`}
              src={
                proxyFallbackClipIds[previewMoment.clipId]
                  ? `/api/clips/${encodeURIComponent(previewMoment.clipId)}/proxy`
                  : `/api/clips/${encodeURIComponent(previewMoment.clipId)}/stream`
              }
              className="zf-video"
              controls
              onError={() => {
                if (proxyFallbackClipIds[previewMoment.clipId]) return;
                void api
                  .getProxyMeta(previewMoment.clipId)
                  .then((meta) => {
                    if (meta.status === 'READY') {
                      setProxyFallbackClipIds((prev) => ({ ...prev, [previewMoment.clipId]: true }));
                    }
                  })
                  .catch(() => {});
              }}
              onLoadedMetadata={(e) => {
                e.currentTarget.currentTime = previewMoment.startSec;
              }}
              onPlay={(e) => {
                applyMediaVolumeBoost(e.currentTarget, volumePct, muted);
                if (e.currentTarget.currentTime >= previewMoment.endSec - 0.1) {
                  e.currentTarget.currentTime = previewMoment.startSec;
                }
              }}
              onTimeUpdate={(e) => {
                if (e.currentTarget.currentTime >= previewMoment.endSec) {
                  e.currentTarget.pause();
                }
              }}
            />
          ) : (
            <div style={{ color: 'var(--ink-muted)', fontSize: 12 }}>
              Select a moment on the left to preview
            </div>
          )}
        </div>

        <div className="zf-reel-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <b>Export Settings</b>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
              {includedMoments.length} {includedMoments.length === 1 ? 'moment' : 'moments'} selected
            </span>
          </div>

          <div className="zf-setting-row" style={{ minHeight: 40 }}>
            <span>Target preset</span>
            <select
              className="zf-select"
              value={preset}
              onChange={(e) => setPreset(e.target.value as MontagePreset)}
            >
              <option value="discord_10mb">Discord &lt;10 MB</option>
              <option value="discord_25mb">Discord &lt;25 MB</option>
              <option value="shorts_9x16">Shorts 9:16 (1080×1920)</option>
              <option value="youtube_1080p60">YouTube 1080p60 Master</option>
            </select>
          </div>

          <div className="zf-setting-row" style={{ minHeight: 40 }}>
            <span>0.4s smooth crossfade</span>
            <button
              type="button"
              className={`zf-switch ${crossfade ? '' : 'off'}`}
              aria-pressed={crossfade}
              onClick={() => setCrossfade((v) => !v)}
            />
          </div>

          <div className="zf-setting-row" style={{ minHeight: 38, borderBottom: 'none' }}>
            <span>Audio mix (from Audio Rack)</span>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--ink)' }}>
              {audioSummary}
            </span>
          </div>
          {audioMix.mode === 'custom' && singleTrackMomentsCount > 0 && (
            <div style={{ fontSize: 11.5, color: 'var(--accent)', lineHeight: 1.4 }}>
              Note: {singleTrackMomentsCount} selected moment{singleTrackMomentsCount === 1 ? '' : 's'} come from single-track files and will export with Full mix audio.
            </div>
          )}

          {plan && (
            <div
              style={{
                padding: '8px 10px',
                background: '#141518',
                border: '1px solid var(--line)',
                borderRadius: 4,
                fontSize: 11.5,
                color: 'var(--ink-muted)',
              }}
            >
              <span className="mono" style={{ color: 'var(--ink)' }}>
                {plan.totalDurationSec.toFixed(1)}s · {plan.width}×{plan.height}@{plan.fps} · est.{' '}
                {plan.estimatedFinalMb.toFixed(1)} MB
              </span>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="zf-cta"
              style={{ flex: 1 }}
              disabled={includedMoments.length === 0 || compiling}
              onClick={() => void handleCompile()}
            >
              <Film size={14} />
              {compiling
                ? 'Encoding Reel…'
                : `Compile ${includedMoments.length}-Moment Reel`}
            </button>

            {activeExport?.status === 'completed' && (
              <>
                <button type="button" className="zf-btn" onClick={() => void handleCopyReel()}>
                  <Clipboard size={13} />
                  {copiedId === activeExport.id ? 'Copied · Ctrl+V' : 'Copy for Discord'}
                </button>
                <button
                  type="button"
                  className="zf-btn"
                  onClick={() => onRevealFile(activeExport.output_path)}
                >
                  <FolderOpen size={13} />
                  Explorer
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
