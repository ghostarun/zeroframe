import { useFocusTrap } from '../useFocusTrap';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useEscapeKey } from '../useEscapeKey';
import {
  AlertTriangle,
  CheckCircle2,
  Clipboard,
  ExternalLink,
  Film,
  Play,
  Skull,
  Square,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  DeathReelCandidate,
  DeathReelPlan,
  DeathReelRecord,
  LabAsyncJob,
  MatchSummary,
} from '../types';

interface DeathReelModalProps {
  match: MatchSummary;
  onClose: () => void;
  onJumpToClip: (clipId: string, timestampSec: number) => void;
  onNotify: (msg: string, tone?: 'mint') => void;
  onRevealFile?: (filePath: string) => void;
  /** True while a game is running: render polling must never run mid-match. */
  gameActive?: boolean;
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function formatGameDisplay(g: string): string {
  if (g === 'overwatch2') return 'Overwatch 2';
  if (g === 'valorant') return 'Valorant';
  if (g === 'the_finals') return 'THE FINALS';
  if (g === 'marvel_rivals') return 'Marvel Rivals';
  return 'Match';
}

export function DeathReelModal({
  match,
  onClose,
  onJumpToClip,
  onNotify,
  onRevealFile,
  gameActive = false,
}: DeathReelModalProps) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<DeathReelCandidate[]>([]);
  const [filteredOutCount, setFilteredOutCount] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [showFiltered, setShowFiltered] = useState(false);
  const [allowLonger, setAllowLonger] = useState(false);
  const [plan, setPlan] = useState<DeathReelPlan | null>(null);
  const [activeReel, setActiveReel] = useState<DeathReelRecord | null>(null);
  const [existingReels, setExistingReels] = useState<DeathReelRecord[]>([]);
  const [showExistingPlayer, setShowExistingPlayer] = useState(false);
  const [job, setJob] = useState<LabAsyncJob | null>(null);
  const [rendering, setRendering] = useState(false);
  useEscapeKey(true, () => {
    if (!rendering) onClose();
  });
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const gameActiveRef = useRef(gameActive);
  gameActiveRef.current = gameActive;

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => stopPolling(), [stopPolling]);

  // Never poll mid-match: pause as soon as a game becomes active.
  useEffect(() => {
    if (!gameActive || pollTimerRef.current === null) return;
    stopPolling();
    setRendering(false);
    setError('Game active — Death Reel progress polling paused. Reopen after your match.');
  }, [gameActive, stopPolling]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    Promise.all([
      api.planDeathReel({ matchId: match.id, previewOnly: true }),
      api.listDeathReels(match.id).catch(() => ({ reels: [] as DeathReelRecord[] })),
    ])
      .then(([planned, listed]) => {
        if (!alive) return;
        setCandidates(planned.candidates ?? []);
        setFilteredOutCount(planned.filteredOutCount ?? 0);
        setPlan(planned.plan);
        setActiveReel(null);
        const verifiedIds = (planned.candidates ?? [])
          .filter((c) => c.verified)
          .map((c) => c.markerId);
        setSelectedIds(new Set(verifiedIds));
        const completed = (listed.reels ?? []).filter((r) => r.status === 'completed' && r.output_path);
        setExistingReels(completed);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : 'Failed to inspect match deaths');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [match.id]);

  const verifiedCandidates = useMemo(
    () => candidates.filter((c) => c.verified),
    [candidates],
  );
  const filteredCandidates = useMemo(
    () => candidates.filter((c) => !c.verified),
    [candidates],
  );

  const visibleCandidates = useMemo(
    () => (showFiltered ? candidates : verifiedCandidates),
    [showFiltered, candidates, verifiedCandidates],
  );

  const selectedCount = selectedIds.size;
  // Exact 90s budget cap: at minimum card duration (~6.4s), <=14 cards fit in 90s unless Allow >90s is checked (P1-2)
  const effectiveRenderCount = useMemo(() => {
    if (selectedCount === 0) return 0;
    if (allowLonger) return Math.min(selectedCount, 45);
    return Math.min(selectedCount, 14);
  }, [selectedCount, allowLonger]);
  const estDurationSec = useMemo(() => {
    if (effectiveRenderCount === 0) return 0;
    const raw = effectiveRenderCount * 13.5;
    return allowLonger ? Math.round(raw) : Math.min(90, Math.round(raw));
  }, [effectiveRenderCount, allowLonger]);

  const toggleId = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRender = async () => {
    if (rendering || selectedCount === 0) return;
    setRendering(true);
    setError(null);
    setCopiedId(null);
    stopPolling();
    try {
      const planned = await api.planDeathReel({
        matchId: match.id,
        selectedMarkerIds: Array.from(selectedIds),
        allowLonger,
      });
      setPlan(planned.plan);
      setActiveReel(planned.reel);

      const started = await api.renderDeathReelAsync({
        matchId: match.id,
        reelId: planned.reel.id,
      });
      setJob(started.job);

      pollTimerRef.current = window.setInterval(() => {
        if (gameActiveRef.current) return;
        void api
          .getLabJob(started.job.id)
          .then(async ({ job: latest }) => {
            setJob(latest);
            if (latest.status === 'completed' || latest.status === 'failed' || latest.status === 'cancelled') {
              stopPolling();
              setRendering(false);
              if (latest.status === 'completed') {
                const listed = await api.listDeathReels(match.id);
                const matched = listed.reels.find((r) => r.id === planned.reel.id) ?? listed.reels[0] ?? null;
                if (matched) {
                  setActiveReel(matched);
                  setShowExistingPlayer(true);
                }
                setExistingReels(listed.reels.filter((r) => r.status === 'completed' && r.output_path));
                onNotify('Death Reel rendered!', 'mint');
              } else if (latest.status === 'cancelled') {
                onNotify('Death Reel render cancelled');
              } else {
                setError(latest.error || 'Death Reel render failed');
              }
            }
          })
          .catch(() => {
            // keep polling briefly
          });
      }, 750);
    } catch (err) {
      setRendering(false);
      setError(err instanceof Error ? err.message : 'Failed to start Death Reel render');
    }
  };

  const handleCancel = async () => {
    if (!job) return;
    try {
      await api.cancelLabJob(job.id);
      stopPolling();
      setRendering(false);
      setJob((prev) => (prev ? { ...prev, status: 'cancelled' } : null));
      onNotify('Death Reel render cancelled');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not cancel job');
    }
  };

  const handleCopy = async (reelId: string) => {
    try {
      const res = await api.copyDeathReelToClipboard(reelId);
      if (res.copied) {
        setCopiedId(reelId);
        onNotify('Death Reel copied — press Ctrl+V in Discord!', 'mint');
      } else {
        onNotify(res.error || 'Could not copy file to clipboard');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Copy failed');
    }
  };

  const completedReel =
    activeReel?.status === 'completed' && activeReel.output_path
      ? activeReel
      : existingReels[0] ?? null;

  const matchTitle = match.map_name?.trim() || `${formatGameDisplay(match.game)} Match`;

  const focusTrapRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(true, focusTrapRef);

  return (
    <div
      className="zf-modal-backdrop"
      ref={focusTrapRef}
      role="dialog"
      aria-modal="true"
      aria-label="Match Death Reel"
      onClick={(e) => {
        if (e.target === e.currentTarget && !rendering) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        background: 'rgba(5, 7, 11, 0.78)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div
        style={{
          width: 'min(820px, 95vw)',
          maxHeight: '88vh',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--surface-1)',
          border: '1px solid var(--border)',
          borderRadius: 12,
          overflow: 'hidden',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.65)',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '13px 16px',
            borderBottom: '1px solid var(--border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Skull size={16} style={{ color: 'var(--accent)' }} />
            <div>
              <div style={{ fontSize: 14, fontWeight: 650 }}>Death Reel · {matchTitle}</div>
              <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                Pick which deaths to review (8s pre-death + 0.5× slow-mo impact + freeze card)
              </div>
            </div>
          </div>
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            onClick={onClose}
            title="Close"
          >
            <X size={15} />
          </button>
        </div>

        {/* Body */}
        <div style={{ padding: 16, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {loading ? (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13 }}>
              Loading match deaths…
            </div>
          ) : error ? (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                background: 'rgba(255, 70, 85, 0.12)',
                border: '1px solid rgba(255, 70, 85, 0.4)',
                color: '#ff8a94',
                fontSize: 12.5,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <AlertTriangle size={14} />
              <span>{error}</span>
            </div>
          ) : null}

          {!loading && candidates.length === 0 ? (
            <div
              style={{
                padding: 28,
                textAlign: 'center',
                borderRadius: 10,
                border: '1px dashed var(--border)',
                color: 'var(--ink-muted)',
                fontSize: 12.5,
              }}
            >
              <div style={{ fontWeight: 600, color: 'var(--ink)', marginBottom: 4 }}>
                No death markers detected for this match yet
              </div>
              Click <b>Analyze</b> on this match in Sessions first so ZeroFrame can locate your deaths offline.
            </div>
          ) : null}

          {!loading && candidates.length > 0 && (
            <>
              <div
                style={{
                  padding: '7px 10px',
                  borderRadius: 8,
                  background: 'var(--surface-2)',
                  border: '1px solid var(--border)',
                  fontSize: 11.5,
                  color: 'var(--ink-muted)',
                }}
              >
                <b style={{ color: 'var(--ink)' }}>Auto-detected candidates (unverified):</b>{' '}
                Kill-cam echoes (within 15s) and same-second kill/death OCR overlaps are filtered automatically. Check thumbnails and uncheck any menu or non-death hits before rendering.
              </div>

              {/* Selection Controls */}
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, fontWeight: 600 }}>
                    {selectedCount} selected{' '}
                    <span className="mono" style={{ color: 'var(--ink-muted)', fontWeight: 500 }}>
                      (~{estDurationSec}s)
                    </span>
                  </span>
                  <button
                    type="button"
                    className="zf-btn zf-btn-ghost"
                    style={{ fontSize: 11, padding: '2px 7px' }}
                    onClick={() => setSelectedIds(new Set(verifiedCandidates.map((c) => c.markerId)))}
                  >
                    Verified ({verifiedCandidates.length})
                  </button>
                  <button
                    type="button"
                    className="zf-btn zf-btn-ghost"
                    style={{ fontSize: 11, padding: '2px 7px' }}
                    onClick={() => setSelectedIds(new Set())}
                  >
                    None
                  </button>
                  {filteredOutCount > 0 && (
                    <button
                      type="button"
                      className={`zf-filter-chip ${showFiltered ? 'active' : ''}`}
                      style={{ fontSize: 11, padding: '2px 8px' }}
                      onClick={() => setShowFiltered((v) => !v)}
                    >
                      {showFiltered
                        ? `Hide ${filteredCandidates.length} filtered`
                        : `Show ${filteredCandidates.length} filtered (pre-match / lobby)`}
                    </button>
                  )}
                </div>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 11.5,
                    color: 'var(--ink-muted)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={allowLonger}
                    onChange={(e) => setAllowLonger(e.target.checked)}
                  />
                  Allow &gt;90s reel
                </label>
              </div>

              {plan && plan.truncated > 0 && !allowLonger && (
                <div style={{ fontSize: 11.5, color: 'var(--amber)' }}>
                  {plan.truncated} earlier death{plan.truncated === 1 ? '' : 's'} omitted to stay within 90s — check &ldquo;Allow &gt;90s reel&rdquo; or uncheck earlier deaths to include them.
                </div>
              )}

              {/* Candidate List */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))',
                  gap: 8,
                  maxHeight: 260,
                  overflowY: 'auto',
                  paddingRight: 2,
                }}
              >
                {visibleCandidates.map((c, idx) => {
                  const checked = selectedIds.has(c.markerId);
                  return (
                    <div
                      key={c.markerId}
                      onClick={() => toggleId(c.markerId)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: 7,
                        borderRadius: 8,
                        cursor: 'pointer',
                        border: `1px solid ${checked ? 'rgba(255, 70, 85, 0.55)' : 'var(--border)'}`,
                        background: checked ? 'rgba(255, 70, 85, 0.08)' : 'var(--surface-2)',
                        opacity: c.verified ? 1 : 0.78,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleId(c.markerId)}
                        onClick={(e) => e.stopPropagation()}
                      />
                      <img
                        src={`/api/clips/${encodeURIComponent(c.clipId)}/thumb?t=${Math.max(0, Math.floor(c.clipSec))}&w=160`}
                        alt=""
                        loading="lazy"
                        style={{
                          width: 64,
                          height: 36,
                          objectFit: 'cover',
                          borderRadius: 4,
                          background: '#0a0c10',
                          flex: 'none',
                        }}
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            fontSize: 12,
                            fontWeight: 600,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 5,
                          }}
                        >
                          <span className="mono">#{idx + 1} · {fmtTime(c.matchSec)}</span>
                        </div>
                        <div
                          style={{
                            fontSize: 11,
                            color: 'var(--ink-muted)',
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {c.killerName
                            ? `Eliminated by ${c.killerName}`
                            : c.filterReason
                              ? `Filtered: ${c.filterReason}`
                              : 'Auto-detected death'}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost"
                        style={{ padding: '3px 6px', fontSize: 10.5 }}
                        title="Jump to this death in player"
                        onClick={(e) => {
                          e.stopPropagation();
                          onJumpToClip(c.clipId, Math.max(0, c.clipSec - 3));
                          onClose();
                        }}
                      >
                        <Play size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {/* Inline Video Player when a completed Death Reel exists (collapsible so picker stays roomy — P3-4) */}
          {completedReel && !rendering && (
            <div
              style={{
                borderRadius: 10,
                border: '1px solid var(--border)',
                background: 'var(--surface-2)',
                padding: 10,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>
                  Rendered Death Reel ({completedReel.death_count} deaths · {Math.round(completedReel.duration_sec)}s)
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="zf-btn zf-btn-ghost"
                    style={{ fontSize: 11.5 }}
                    onClick={() => setShowExistingPlayer((v) => !v)}
                  >
                    <Play size={11} />
                    {showExistingPlayer ? 'Hide Preview' : 'Watch Preview'}
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5 }}
                    onClick={() => void handleCopy(completedReel.id)}
                  >
                    {copiedId === completedReel.id ? <CheckCircle2 size={12} /> : <Clipboard size={12} />}
                    {copiedId === completedReel.id ? 'Copied' : 'Copy file'}
                  </button>
                  {onRevealFile && completedReel.output_path && (
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      style={{ fontSize: 11.5 }}
                      onClick={() => onRevealFile(completedReel.output_path!)}
                    >
                      <ExternalLink size={12} />
                      Reveal
                    </button>
                  )}
                </div>
              </div>
              {showExistingPlayer && (
                <video
                  key={completedReel.id}
                  src={`/api/lab/death-court/${encodeURIComponent(completedReel.id)}/video`}
                  controls
                  style={{
                    width: '100%',
                    maxHeight: 200,
                    borderRadius: 6,
                    background: '#000',
                  }}
                />
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            padding: '12px 16px',
            borderTop: '1px solid var(--border)',
            background: 'var(--surface-2)',
          }}
        >
          <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
            {rendering
              ? `Rendering at idle priority (${job?.status ?? 'running'})…`
              : 'Idle-only FFmpeg · 0% FPS impact while gaming'}
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            {rendering ? (
              <button type="button" className="zf-btn zf-btn-danger" onClick={() => void handleCancel()}>
                <Square size={12} />
                Cancel Render
              </button>
            ) : (
              <>
                <button type="button" className="zf-btn" onClick={onClose}>
                  Close
                </button>
                <button
                  type="button"
                  className="zf-cta zf-cta-sm"
                  disabled={loading || selectedCount === 0}
                  onClick={() => void handleRender()}
                >
                  <Film size={13} />
                  {effectiveRenderCount < selectedCount
                    ? `Render Latest ${effectiveRenderCount} of ${selectedCount} (90s cap)`
                    : `Render Death Reel (${effectiveRenderCount})`}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
