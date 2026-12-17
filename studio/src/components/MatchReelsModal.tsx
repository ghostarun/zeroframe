import { useFocusTrap } from '../useFocusTrap';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useEscapeKey } from '../useEscapeKey';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clipboard,
  Crosshair,
  ExternalLink,
  Film,
  Flame,
  Laugh,
  Play,
  ShieldAlert,
  Skull,
  Sparkles,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  LabAsyncJob,
  MatchReelAudioMode,
  MatchReelCandidate,
  MatchReelFormat,
  MatchReelMode,
  MatchReelPlan,
  MatchReelRecord,
  MatchReelsOverview,
  MatchSummary,
} from '../types';
import { DeathReelModal } from './DeathReelModal';

interface MatchReelsModalProps {
  match: MatchSummary;
  initialMode?: MatchReelMode;
  onClose: () => void;
  onJumpToClip: (clipId: string, timestampSec: number) => void;
  onNotify: (msg: string, tone?: 'mint') => void;
  onRevealFile?: (filePath: string) => void;
  gameActive?: boolean;
  onMarkersChanged?: () => void;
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

const MODE_META: Record<
  MatchReelMode,
  { label: string; subtitle: string; accent: string }
> = {
  kills: {
    label: 'Kills',
    subtitle: 'Verified eliminations & multikill chains (3.5s lead-in + reaction tail)',
    accent: '#22d3ee',
  },
  hype: {
    label: 'Hype',
    subtitle: 'Top match moments ranked by gameplay plays + squad comms energy',
    accent: '#f97316',
  },
  laughs: {
    label: 'Laughs',
    subtitle: 'Comms comedy bursts with 10s setup pre-roll + 3s reaction tail',
    accent: '#facc15',
  },
  rage: {
    label: 'Rage',
    subtitle: 'Salt moments with 7s build-up, sharp 2s punch-cut & ear-saver limiter',
    accent: '#ef4444',
  },
  deaths: {
    label: 'Deaths',
    subtitle: '8s pre-death + 0.5x slow-mo impact + 2.5s freeze diagnosis card',
    accent: '#fb7185',
  },
  custom: {
    label: 'All / Mix',
    subtitle: 'Mix any moments from this match into one curated edit',
    accent: '#a78bfa',
  },
};

function ModeIcon({ mode }: { mode: MatchReelMode }) {
  switch (mode) {
    case 'kills':
      return <Crosshair size={13} />;
    case 'hype':
      return <Flame size={13} />;
    case 'laughs':
      return <Laugh size={13} />;
    case 'rage':
      return <ShieldAlert size={13} />;
    case 'deaths':
      return <Skull size={13} />;
    default:
      return <Sparkles size={13} />;
  }
}

/**
 * Unified Match Reels Studio:
 * - Shows ONLY non-empty mode tabs with real counts (no empty dead tabs!).
 * - Delegates `deaths` seamlessly to the proven slow-mo DeathReelModal flow.
 * - Uses ONE shared compact <video> snippet player (/api/clips/:id/stream#t=...) labeled "Mix preview".
 * - Enforces strict markerTrust: unverified audio hits show an amber badge + 1-click Accept before rendering.
 * - Defaults strictly to Game + Mic (opt-in toggle with badge to include friends' Track 3 Discord voices).
 * - Supports 16:9 Standard, source-res Shorts 9:16 +HUD, and 60s-capped Discord <10 MB.
 */
export function MatchReelsModal({
  match,
  initialMode,
  onClose,
  onJumpToClip,
  onNotify,
  onRevealFile,
  onMarkersChanged,
  gameActive = false,
}: MatchReelsModalProps) {
  const [overview, setOverview] = useState<MatchReelsOverview | null>(null);
  const [activeMode, setActiveMode] = useState<MatchReelMode>(initialMode ?? 'kills');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<MatchReelCandidate[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [format, setFormat] = useState<MatchReelFormat>('landscape_16x9');
  const [audioMode, setAudioMode] = useState<MatchReelAudioMode>('game_mic');
  const [allowLonger, setAllowLonger] = useState(false);
  const [, setPlan] = useState<MatchReelPlan | null>(null);
  const [existingReels, setExistingReels] = useState<MatchReelRecord[]>([]);
  const [activeReel, setActiveReel] = useState<MatchReelRecord | null>(null);
  const [previewCard, setPreviewCard] = useState<MatchReelCandidate | null>(null);
  const [showRenderedPlayer, setShowRenderedPlayer] = useState(false);
  const [rendering, setRendering] = useState(false);
  useEscapeKey(true, () => {
    if (!rendering) onClose();
  });
  const [job, setJob] = useState<LabAsyncJob | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [acceptingId, setAcceptingId] = useState<string | null>(null);

  const pollTimerRef = useRef<number | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => stopPolling(), [stopPolling]);

  // 1. Fetch non-empty tab overview for this match
  const refreshOverview = useCallback(async () => {
    const ov = await api.getMatchReelsOverview(match.id);
    setOverview(ov);
    return ov;
  }, [match.id]);

  useEffect(() => {
    let alive = true;
    refreshOverview()
      .then((ov) => {
        if (!alive) return;
        if (initialMode && (ov.availableModes.includes(initialMode) || initialMode === 'deaths')) {
          setActiveMode(initialMode);
        } else if (ov.availableModes.length > 0) {
          setActiveMode(ov.availableModes[0]!);
        } else {
          setActiveMode('deaths');
        }
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof Error ? err.message : 'Failed to inspect match moments');
      });
    return () => {
      alive = false;
    };
  }, [match.id, initialMode, refreshOverview]);

  // 2. Load candidates + existing reels whenever non-death mode changes
  const loadModeData = useCallback(
    async (mode: MatchReelMode) => {
      if (mode === 'deaths') {
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      setPreviewCard(null);
      setShowRenderedPlayer(false);
      try {
        const [planned, listed] = await Promise.all([
          api.planMatchReel({
            matchId: match.id,
            mode,
            format,
            audioMode,
            includeDiscordAudio: audioMode === 'game_mic_discord',
            allowLonger,
            previewOnly: true,
          }),
          api.listMatchReels(match.id, mode).catch(() => ({ reels: [] as MatchReelRecord[] })),
        ]);
        setCandidates(planned.candidates ?? []);
        setPlan(planned.plan);
        setActiveReel(null);
        // Auto-select trusted markers only (strict markerTrust policy!)
        const trustedIds = (planned.candidates ?? []).filter((c) => c.trusted).map((c) => c.markerId);
        setSelectedIds(new Set(trustedIds));
        setExistingReels((listed.reels ?? []).filter((r) => r.status === 'completed' && r.output_path));
      } catch (err) {
        setError(err instanceof Error ? err.message : `Failed to plan ${mode} reel`);
      } finally {
        setLoading(false);
      }
    },
    [match.id, format, audioMode, allowLonger],
  );

  useEffect(() => {
    if (overview) {
      void loadModeData(activeMode);
    }
  }, [overview, activeMode]);

  // Shared preview player: seek cleanly to previewCard.startSec and auto-stop at previewCard.endSec
  useEffect(() => {
    const vid = previewVideoRef.current;
    if (!vid || !previewCard) return;
    const onLoaded = () => {
      try {
        vid.currentTime = previewCard.startSec;
        void vid.play().catch(() => {});
      } catch {}
    };
    const onTimeUpdate = () => {
      if (vid.currentTime >= previewCard.endSec) {
        vid.pause();
      }
    };
    vid.addEventListener('loadedmetadata', onLoaded);
    vid.addEventListener('timeupdate', onTimeUpdate);
    if (vid.readyState >= 1) {
      onLoaded();
    }
    return () => {
      vid.removeEventListener('loadedmetadata', onLoaded);
      vid.removeEventListener('timeupdate', onTimeUpdate);
    };
  }, [previewCard]);

  const toggleId = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleAcceptCandidate = async (c: MatchReelCandidate) => {
    if (acceptingId) return;
    setAcceptingId(c.markerId);
    try {
      await api.acceptMatchMoments(match.id, [c.markerId]);
      setCandidates((prev) =>
        prev.map((item) =>
          item.markerId === c.markerId
            ? {
                ...item,
                trusted: true,
                reviewState: 'accepted',
                provenance: { ...item.provenance, tier: 'accepted', label: 'Accepted', trusted: true },
              }
            : item,
        ),
      );
      setSelectedIds((prev) => new Set(prev).add(c.markerId));
      onMarkersChanged?.();
      onNotify(`Accepted "${c.label}"`, 'mint');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to accept moment');
    } finally {
      setAcceptingId(null);
    }
  };

  const selectedCandidates = useMemo(
    () => candidates.filter((c) => selectedIds.has(c.markerId)),
    [candidates, selectedIds],
  );
  const capSec = format === 'discord_10mb' ? 60 : allowLonger ? 300 : 90;
  const estDurationSec = useMemo(
    () => Math.min(capSec, Math.round(selectedCandidates.reduce((s, c) => s + c.durationSec, 0))),
    [selectedCandidates, capSec],
  );
  const rawDurationSec = useMemo(
    () => Math.round(selectedCandidates.reduce((s, c) => s + c.durationSec, 0)),
    [selectedCandidates],
  );

  const handleRender = async () => {
    if (rendering || selectedIds.size === 0) return;
    setRendering(true);
    setError(null);
    setCopiedId(null);
    stopPolling();
    try {
      const planned = await api.planMatchReel({
        matchId: match.id,
        mode: activeMode,
        selectedMarkerIds: Array.from(selectedIds),
        format,
        audioMode,
        includeDiscordAudio: audioMode === 'game_mic_discord',
        allowLonger,
        previewOnly: false,
      });
      setPlan(planned.plan);
      if (!planned.reel) throw new Error('Failed to create match reel record');
      setActiveReel(planned.reel);
      const started = await api.renderMatchReelAsync(planned.reel.id);
      setJob(started.job);

      pollTimerRef.current = window.setInterval(async () => {
        try {
          const jRes = await api.getLabJob(started.job.id);
          setJob(jRes.job);
          if (jRes.job.status !== 'running') {
            stopPolling();
            setRendering(false);
            const listed = await api.listMatchReels(match.id, activeMode);
            const completed = (listed.reels ?? []).filter((r) => r.status === 'completed' && r.output_path);
            setExistingReels(completed);
            const updated = listed.reels.find((r) => r.id === planned.reel!.id) ?? null;
            if (updated) setActiveReel(updated);
            if (jRes.job.status === 'completed') {
              onNotify(`${MODE_META[activeMode].label} Reel rendered!`, 'mint');
              setShowRenderedPlayer(true);
            } else if (String(jRes.job.status) === 'aborted_game_active') {
              setError('Render paused automatically because a game launched (0% FPS impact).');
            } else if (jRes.job.status === 'failed') {
              setError(jRes.job.error || 'Match Reel render failed.');
            }
          }
        } catch {
          stopPolling();
          setRendering(false);
        }
      }, 900);
    } catch (err) {
      setRendering(false);
      setError(err instanceof Error ? err.message : 'Failed to start render');
    }
  };

  const handleCancelRender = async () => {
    if (!job || job.status !== 'running') return;
    try {
      await api.cancelLabJob(job.id);
      stopPolling();
      setRendering(false);
      onNotify('Reel render cancelled');
    } catch {}
  };

  const handleCopyFile = async (reelId: string) => {
    try {
      const res = await api.copyMatchReelToClipboard(reelId);
      if (res.copied) {
        setCopiedId(reelId);
        onNotify('Reel MP4 copied to clipboard — Ctrl+V in Discord!', 'mint');
      } else {
        setError(res.error || 'Clipboard copy failed');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Clipboard copy failed');
    }
  };

  const availableTabs: MatchReelMode[] = useMemo(() => {
    const base = overview?.availableModes ?? [];
    if (base.length === 0) return ['deaths'];
    return base;
  }, [overview]);

  // When user picks Deaths tab, render our proven DeathReelModal with a subtle mode switcher bar at top!
  if (activeMode === 'deaths') {
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 90 }}>
        {availableTabs.length > 1 && (
          <div
            style={{
              position: 'fixed',
              top: 14,
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 105,
              display: 'flex',
              gap: 6,
              padding: '6px 10px',
              borderRadius: 999,
              background: '#0d1016',
              border: '1px solid rgba(255,255,255,0.16)',
              boxShadow: '0 10px 30px rgba(0,0,0,0.65)',
            }}
          >
            {availableTabs.map((m) => {
              const cnt = overview?.countsByMode[m]?.total ?? 0;
              const isAct = m === activeMode;
              return (
                <button
                  key={m}
                  type="button"
                  onClick={() => setActiveMode(m)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '4px 10px',
                    borderRadius: 999,
                    border: `1px solid ${isAct ? MODE_META[m].accent : 'rgba(255,255,255,0.12)'}`,
                    background: isAct ? 'rgba(255,255,255,0.12)' : 'transparent',
                    color: isAct ? '#fff' : '#9ca3af',
                    fontSize: 11.5,
                    fontWeight: 650,
                    cursor: 'pointer',
                  }}
                >
                  <ModeIcon mode={m} />
                  {MODE_META[m].label}
                  {cnt > 0 && <span style={{ opacity: 0.75 }}>({cnt})</span>}
                </button>
              );
            })}
          </div>
        )}
        <DeathReelModal
          match={match}
          onClose={onClose}
          onJumpToClip={onJumpToClip}
          onNotify={onNotify}
          onRevealFile={onRevealFile}
          gameActive={gameActive}
        />
      </div>
    );
  }

  const latestCompleted = activeReel?.status === 'completed' ? activeReel : existingReels[0] ?? null;
  const meta = MODE_META[activeMode];

  const focusTrapRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(true, focusTrapRef);

  return (
    <div
      ref={focusTrapRef}
      role="dialog"
      aria-modal="true"
      aria-label="Match Reels Studio"
      onClick={(e) => {
        if (e.target === e.currentTarget && !rendering) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 95,
        background: 'rgba(4, 6, 10, 0.84)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 18,
      }}
    >
      <div
        style={{
          width: 'min(920px, 95vw)',
          maxHeight: '90vh',
          display: 'flex',
          flexDirection: 'column',
          background: '#0d1016',
          border: '1px solid rgba(255,255,255,0.14)',
          borderRadius: 14,
          boxShadow: '0 24px 64px rgba(0,0,0,0.75)',
          overflow: 'hidden',
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: '14px 18px',
            borderBottom: '1px solid rgba(255,255,255,0.08)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <span style={{ color: meta.accent, display: 'inline-flex' }}>
              <Film size={18} />
            </span>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: '#f4f6fb' }}>
                Match Reels · {formatGameDisplay(match.game)}
              </div>
              <div style={{ fontSize: 12, color: '#9ca3af' }}>{meta.subtitle}</div>
            </div>
          </div>
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            onClick={onClose}
            disabled={rendering}
            title="Close"
            style={{ padding: 6 }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Dynamic Non-Empty Mode Tabs */}
        <div
          style={{
            padding: '10px 18px',
            borderBottom: '1px solid rgba(255,255,255,0.07)',
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            background: 'rgba(255,255,255,0.02)',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {availableTabs.map((m) => {
              const cnt = overview?.countsByMode[m]?.total ?? 0;
              const isAct = m === activeMode;
              return (
                <button
                  key={m}
                  type="button"
                  disabled={rendering}
                  onClick={() => setActiveMode(m)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '5px 11px',
                    borderRadius: 999,
                    border: `1px solid ${isAct ? MODE_META[m].accent : 'rgba(255,255,255,0.12)'}`,
                    background: isAct ? 'rgba(255,255,255,0.10)' : '#121620',
                    color: isAct ? '#fff' : '#9ca3af',
                    fontSize: 12,
                    fontWeight: 650,
                    cursor: rendering ? 'not-allowed' : 'pointer',
                  }}
                >
                  <ModeIcon mode={m} />
                  {MODE_META[m].label}
                  <span style={{ opacity: 0.75, fontSize: 11 }}>({cnt})</span>
                </button>
              );
            })}
          </div>

          {/* Output Format + Privacy-First Audio Controls */}
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <select
              aria-label="Reel output format"
              className="zf-select"
              style={{ fontSize: 11.5, padding: '4px 8px' }}
              value={format}
              disabled={rendering}
              onChange={(e) => setFormat(e.target.value as MatchReelFormat)}
            >
              <option value="landscape_16x9">16:9 HD Standard</option>
              <option value="shorts_9x16_hud">Shorts 9:16 +HUD (Source Res)</option>
              <option value="discord_10mb">Discord &lt;10 MB (60s cap)</option>
            </select>

            <select
              aria-label="Reel audio mix"
              className="zf-select"
              style={{ fontSize: 11.5, padding: '4px 8px' }}
              value={audioMode}
              disabled={rendering}
              onChange={(e) => setAudioMode(e.target.value as MatchReelAudioMode)}
            >
              <option value="game_mic">Audio: Game + Mic (Private Default)</option>
              <option value="game_mic_discord">Audio: Game + Mic + Discord (Opt-In)</option>
              <option value="game_only">Audio: Game Only</option>
            </select>
          </div>
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {audioMode === 'game_mic_discord' && (
            <div
              style={{
                padding: '7px 11px',
                borderRadius: 8,
                background: 'rgba(245, 158, 11, 0.12)',
                border: '1px solid rgba(245, 158, 11, 0.38)',
                color: '#fcd34d',
                fontSize: 12,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <Volume2 size={14} />
              <span>
                <strong>Includes friends&apos; voices (Track 3 Discord):</strong> Make sure your squad is cool with sharing before posting publicly.
              </span>
            </div>
          )}

          {error && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                background: 'rgba(239,68,68,0.14)',
                border: '1px solid rgba(239,68,68,0.4)',
                color: '#fca5a5',
                fontSize: 12.5,
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <AlertTriangle size={15} />
              <span>{error}</span>
            </div>
          )}

          {/* Shared Single Snippet Preview Player (Mix track, zero extra FFmpeg work on MP4!) */}
          {previewCard && (
            <div
              style={{
                borderRadius: 10,
                border: '1px solid rgba(34, 211, 238, 0.35)',
                background: '#07090d',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  padding: '6px 12px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  background: 'rgba(34, 211, 238, 0.08)',
                  fontSize: 12,
                }}
              >
                <span>
                  <strong style={{ color: '#22d3ee' }}>Mix Preview:</strong> {previewCard.badge} · {fmtTime(previewCard.matchSec)} ({previewCard.durationSec.toFixed(1)}s)
                </span>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ padding: '2px 6px', fontSize: 11 }}
                  onClick={() => setPreviewCard(null)}
                >
                  Close Preview
                </button>
              </div>
              <video
                ref={previewVideoRef}
                src={`/api/clips/${encodeURIComponent(previewCard.clipId)}/stream`}
                controls
                style={{ width: '100%', maxHeight: 240, display: 'block', background: '#000' }}
              />
            </div>
          )}

          {/* Rendered Output Inline Preview */}
          {showRenderedPlayer && latestCompleted && (
            <div
              style={{
                borderRadius: 10,
                border: '1px solid rgba(52, 211, 153, 0.45)',
                background: '#05070a',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  padding: '6px 12px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  background: 'rgba(52, 211, 153, 0.1)',
                  fontSize: 12,
                }}
              >
                <span style={{ color: '#6ee7b7', fontWeight: 650 }}>
                  Rendered {MODE_META[latestCompleted.mode].label} Reel ({latestCompleted.card_count} moments · {Math.round(latestCompleted.duration_sec)}s)
                </span>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ padding: '2px 6px', fontSize: 11 }}
                  onClick={() => setShowRenderedPlayer(false)}
                >
                  Hide
                </button>
              </div>
              <video
                src={`/api/lab/match-reels/${encodeURIComponent(latestCompleted.id)}/video`}
                controls
                autoPlay={typeof document === 'undefined' || document.visibilityState === 'visible'}
                style={{ width: '100%', maxHeight: 300, display: 'block', background: '#000' }}
              />
            </div>
          )}

          {/* Selection Toolbar */}
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
              <strong style={{ color: '#f4f6fb' }}>
                {selectedIds.size} selected (~{estDurationSec}s)
              </strong>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ fontSize: 11.5, padding: '2px 8px' }}
                onClick={() => setSelectedIds(new Set(candidates.filter((c) => c.trusted).map((c) => c.markerId)))}
              >
                Trusted ({candidates.filter((c) => c.trusted).length})
              </button>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ fontSize: 11.5, padding: '2px 8px' }}
                onClick={() => setSelectedIds(new Set(candidates.map((c) => c.markerId)))}
              >
                Select All ({candidates.length})
              </button>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ fontSize: 11.5, padding: '2px 8px' }}
                onClick={() => setSelectedIds(new Set())}
              >
                None
              </button>
            </div>
            {format !== 'discord_10mb' && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#cbd5e1', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={allowLonger}
                  onChange={(e) => setAllowLonger(e.target.checked)}
                />
                Allow &gt;90s reel
              </label>
            )}
          </div>

          {rawDurationSec > capSec && (
            <div style={{ fontSize: 12, color: '#facc15' }}>
              Selected moments total {rawDurationSec}s — top-ranked moments will be kept to fit the {capSec}s cap.
            </div>
          )}

          {/* Candidate Grid */}
          {loading ? (
            <div style={{ padding: 28, textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>
              Scanning match moments…
            </div>
          ) : candidates.length === 0 ? (
            <div style={{ padding: 28, textAlign: 'center', color: '#9ca3af', fontSize: 13 }}>
              No {MODE_META[activeMode].label.toLowerCase()} moments found on this match yet. Run <strong>Audio Scan</strong> or <strong>Scan Kills</strong> in Sessions first.
            </div>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
                gap: 10,
              }}
            >
              {candidates.map((c, idx) => {
                const checked = selectedIds.has(c.markerId);
                return (
                  <div
                    key={c.markerId}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 9,
                      padding: '8px 10px',
                      borderRadius: 10,
                      background: checked ? 'rgba(255, 90, 60, 0.08)' : '#121620',
                      border: `1px solid ${checked ? 'rgba(255, 90, 60, 0.45)' : 'rgba(255,255,255,0.08)'}`,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleId(c.markerId)}
                      style={{ cursor: 'pointer', flex: 'none' }}
                    />
                    <img
                      src={`/api/clips/${encodeURIComponent(c.clipId)}/thumb?t=${c.thumbSec}&w=160`}
                      alt={c.label}
                      loading="lazy"
                      style={{
                        width: 68,
                        height: 40,
                        objectFit: 'cover',
                        borderRadius: 6,
                        background: '#000',
                        flex: 'none',
                      }}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: '#f4f6fb' }}>
                        <span>#{idx + 1} · {fmtTime(c.matchSec)}</span>
                        <span
                          style={{
                            fontSize: 10,
                            padding: '1px 5px',
                            borderRadius: 4,
                            background: 'rgba(255,255,255,0.08)',
                            color: meta.accent,
                          }}
                        >
                          {c.badge}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 11,
                          color: '#9ca3af',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={c.label}
                      >
                        {c.label}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3 }}>
                        <span
                          style={{
                            fontSize: 10,
                            padding: '1px 5px',
                            borderRadius: 4,
                            background: c.trusted ? 'rgba(52, 211, 153, 0.14)' : 'rgba(250, 204, 21, 0.14)',
                            color: c.trusted ? '#6ee7b7' : '#fde047',
                          }}
                        >
                          {c.provenance.label}
                        </span>
                        {!c.trusted && (
                          <button
                            type="button"
                            className="zf-btn zf-btn-ghost"
                            disabled={acceptingId === c.markerId}
                            onClick={() => void handleAcceptCandidate(c)}
                            style={{ padding: '1px 5px', fontSize: 10, color: '#6ee7b7' }}
                            title="Mark this moment as verified/accepted"
                          >
                            <Check size={10} /> Accept
                          </button>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      style={{ padding: 5, flex: 'none' }}
                      title="Preview moment audio & video (Mix)"
                      onClick={() => setPreviewCard(c)}
                    >
                      <Play size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Completed Reel Bar */}
          {latestCompleted && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 10,
                background: '#121620',
                border: '1px solid rgba(255,255,255,0.1)',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, color: '#f4f6fb' }}>
                Rendered {MODE_META[latestCompleted.mode].label} Reel ({latestCompleted.card_count} clips · {Math.round(latestCompleted.duration_sec)}s)
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ fontSize: 12 }}
                  onClick={() => setShowRenderedPlayer((v) => !v)}
                >
                  <Play size={12} /> Watch Preview
                </button>
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 12 }}
                  onClick={() => void handleCopyFile(latestCompleted.id)}
                >
                  {copiedId === latestCompleted.id ? <CheckCircle2 size={12} /> : <Clipboard size={12} />}
                  {copiedId === latestCompleted.id ? 'Copied!' : 'Copy file'}
                </button>
                {onRevealFile && latestCompleted.output_path && (
                  <button
                    type="button"
                    className="zf-btn zf-btn-ghost"
                    style={{ fontSize: 12 }}
                    onClick={() => onRevealFile(latestCompleted.output_path!)}
                  >
                    <ExternalLink size={12} /> Reveal
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: '12px 18px',
            borderTop: '1px solid rgba(255,255,255,0.08)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            background: 'rgba(255,255,255,0.015)',
          }}
        >
          <div style={{ fontSize: 11.5, color: '#9ca3af' }}>
            Idle-only FFmpeg · 2-pass -14 LUFS + ear-saver limiter · 0% FPS impact while gaming
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {rendering ? (
              <button type="button" className="zf-btn zf-btn-danger" onClick={() => void handleCancelRender()}>
                <Square size={12} /> Cancel Render
              </button>
            ) : (
              <>
                <button type="button" className="zf-btn zf-btn-ghost" onClick={onClose}>
                  Close
                </button>
                <button
                  type="button"
                  className="zf-cta"
                  disabled={selectedIds.size === 0 || rendering}
                  onClick={() => void handleRender()}
                >
                  <Film size={13} />
                  Render {MODE_META[activeMode].label} Reel ({selectedIds.size} · {capSec}s cap)
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
