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
import { momentName, trustText } from '../utils/libraryText';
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
  /** Closes the window and looks for the highlights of this match. */
  onFindHighlights?: () => void;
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
    subtitle: 'Your kills and multikills, with a little before and after',
    accent: 'var(--accent)',
  },
  hype: {
    label: 'Hype',
    subtitle: 'The best plays and the loudest cheers',
    accent: '#f97316',
  },
  laughs: {
    label: 'Laughs',
    subtitle: 'Laughs, with the 10 seconds that led to them',
    accent: '#facc15',
  },
  rage: {
    label: 'Rage',
    subtitle: 'Angry moments. Very loud parts are turned down.',
    accent: '#ef4444',
  },
  deaths: {
    label: 'Deaths',
    subtitle: 'The last 8 seconds before each death, then the hit in slow motion',
    accent: '#fb7185',
  },
  custom: {
    label: 'Mix',
    subtitle: 'Choose freely from all moments of this match',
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
  onFindHighlights,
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
  const [job, setJob] = useState<LabAsyncJob | null>(null);
  // It waits on its own, so this window need not stay open for it.
  const waiting = rendering && (gameActive || job?.status === 'queued');
  // The death review closes itself with Escape.
  useEscapeKey(activeMode !== 'deaths', () => {
    if (!rendering || waiting) onClose();
  });
  const gameActiveRef = useRef(gameActive);
  gameActiveRef.current = gameActive;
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
          setActiveMode('custom');
        }
      })
      .catch((err) => {
        if (!alive) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : 'The moments could not be loaded.');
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
        setError(err instanceof Error ? err.message : 'The reel could not be prepared.');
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
      onNotify(`Kept "${momentName(c.label)}"`, 'mint');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The moment could not be saved.');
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
      if (!planned.reel) throw new Error('The reel could not be started.');
      setActiveReel(planned.reel);
      const started = await api.renderMatchReelAsync(planned.reel.id);
      setJob(started.job);

      // One missed status check is normal: only give up after about 10 seconds without an answer.
      let missedChecks = 0;
      pollTimerRef.current = window.setInterval(async () => {
        if (gameActiveRef.current) return; // it waits until the game is closed
        try {
          const jRes = await api.getLabJob(started.job.id);
          missedChecks = 0;
          setJob(jRes.job);
          if (jRes.job.status !== 'running' && jRes.job.status !== 'queued') {
            stopPolling();
            setRendering(false);
            const listed = await api.listMatchReels(match.id, activeMode).catch(() => null);
            if (listed) {
              const completed = (listed.reels ?? []).filter((r) => r.status === 'completed' && r.output_path);
              setExistingReels(completed);
              const updated = (listed.reels ?? []).find((r) => r.id === planned.reel!.id) ?? null;
              if (updated) setActiveReel(updated);
            }
            if (jRes.job.status === 'completed') {
              onNotify(`${MODE_META[activeMode].label} reel is ready`, 'mint');
              setShowRenderedPlayer(true);
            } else if (jRes.job.status === 'failed') {
              setError(jRes.job.error || 'The reel could not be made.');
            }
          }
        } catch {
          missedChecks += 1;
          if (missedChecks < 11 || pollTimerRef.current === null) return;
          stopPolling();
          setRendering(false);
          setError('ZeroFrame does not answer. It may still finish: close this window and open it again to check.');
        }
      }, 900);
    } catch (err) {
      setRendering(false);
      setError(err instanceof Error ? err.message : 'The reel could not be started.');
    }
  };

  const handleCancelRender = async () => {
    if (!job || (job.status !== 'running' && job.status !== 'queued')) return;
    try {
      await api.cancelLabJob(job.id);
      stopPolling();
      setRendering(false);
      onNotify('Cancelled');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'It could not be cancelled.');
    }
  };

  const handleCopyFile = async (reelId: string) => {
    try {
      const res = await api.copyMatchReelToClipboard(reelId);
      if (res.copied) {
        setCopiedId(reelId);
        onNotify('Copied. Press Ctrl+V in Discord.', 'mint');
      } else {
        setError(res.error || 'It could not be copied.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'It could not be copied.');
    }
  };

  const availableTabs: MatchReelMode[] = useMemo(() => {
    const base = overview?.availableModes ?? [];
    if (base.length === 0) return ['custom'];
    return base;
  }, [overview]);

  // The Deaths dialog leaves out the guesses of older versions, so its tab must not count them either.
  const shownCount = (m: MatchReelMode): number =>
    overview?.countsByMode[m]?.[m === 'deaths' ? 'trusted' : 'total'] ?? 0;

  // Hooks stay above the early return below: the Deaths dialog brings its own focus trap.
  const focusTrapRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(activeMode !== 'deaths', focusTrapRef);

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
              background: 'var(--surface-1)',
              border: '1px solid rgba(255,255,255,0.16)',
              boxShadow: '0 10px 30px rgba(0,0,0,0.65)',
            }}
          >
            {availableTabs.map((m) => {
              const cnt = shownCount(m);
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
                    color: isAct ? '#fff' : 'var(--ink-muted)',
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
          onFindHighlights={onFindHighlights}
          gameActive={gameActive}
        />
      </div>
    );
  }

  const latestCompleted = activeReel?.status === 'completed' ? activeReel : existingReels[0] ?? null;
  const meta = MODE_META[activeMode];
  const sure = candidates.filter((c) => c.trusted);
  /** Kills can be looked for again. Laughs and cheers can only be checked by hand. */
  const lookAgain =
    onFindHighlights && !loading && !error && sure.length === 0 && (candidates.length === 0 || activeMode === 'kills' || activeMode === 'custom');
  const findButton = onFindHighlights && (
    <button type="button" className="zf-cta zf-cta-sm" disabled={rendering || gameActive} onClick={onFindHighlights}>
      <Sparkles size={13} />
      Find highlights
    </button>
  );

  return (
    <div
      ref={focusTrapRef}
      role="dialog"
      aria-modal="true"
      aria-label="Quick Reels"
      onClick={(e) => {
        if (e.target === e.currentTarget && (!rendering || waiting)) onClose();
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
          width: 'min(920px, calc(95vw / var(--old-zoom, 1)))',
          zoom: 'var(--old-zoom, 1)',
          maxHeight: 'calc(90vh / var(--zf-zoom, 1) / var(--old-zoom, 1))',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--surface-1)',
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
              <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--ink)' }}>
                Quick Reels · {formatGameDisplay(match.game)}
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{meta.subtitle}</div>
            </div>
          </div>
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            onClick={onClose}
            disabled={rendering && !waiting}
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
              const cnt = shownCount(m);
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
                    background: isAct ? 'rgba(255,255,255,0.10)' : 'var(--surface-2)',
                    color: isAct ? '#fff' : 'var(--ink-muted)',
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
              <option value="landscape_16x9">Normal video (16:9)</option>
              <option value="shorts_9x16_hud">Upright for phones, with kill feed</option>
              <option value="discord_10mb">Discord, under 10 MB (60 s at most)</option>
            </select>

            <select
              aria-label="Reel audio mix"
              className="zf-select"
              style={{ fontSize: 11.5, padding: '4px 8px' }}
              value={audioMode}
              disabled={rendering}
              onChange={(e) => setAudioMode(e.target.value as MatchReelAudioMode)}
            >
              <option value="game_mic">Sound: game + your mic</option>
              <option value="game_mic_discord">Sound: game + your mic + Discord</option>
              <option value="game_only">Sound: game only</option>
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
                <strong>Your friends can be heard.</strong> Ask them before you post it.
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
                border: '1px solid color-mix(in srgb, var(--accent) 35%, transparent)',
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
                  background: 'color-mix(in srgb, var(--accent) 8%, transparent)',
                  fontSize: 12,
                }}
              >
                <span>
                  <strong style={{ color: 'var(--accent)' }}>Preview:</strong> {previewCard.badge} · {fmtTime(previewCard.matchSec)} ({previewCard.durationSec.toFixed(1)}s)
                </span>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ padding: '2px 6px', fontSize: 11 }}
                  onClick={() => setPreviewCard(null)}
                >
                  Close the preview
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
                  {MODE_META[latestCompleted.mode].label} reel ({latestCompleted.card_count} moments · {Math.round(latestCompleted.duration_sec)}s)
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
              <strong style={{ color: 'var(--ink)' }}>
                {selectedIds.size} selected (~{estDurationSec}s)
              </strong>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ fontSize: 11.5, padding: '2px 8px' }}
                title="Your own marks, and those ZeroFrame is sure about"
                onClick={() => setSelectedIds(new Set(sure.map((c) => c.markerId)))}
              >
                Sure ({sure.length})
              </button>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ fontSize: 11.5, padding: '2px 8px' }}
                onClick={() => setSelectedIds(new Set(candidates.map((c) => c.markerId)))}
              >
                All ({candidates.length})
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
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-muted)', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={allowLonger}
                  onChange={(e) => setAllowLonger(e.target.checked)}
                />
                Longer than 90 s
              </label>
            )}
          </div>

          {rawDurationSec > capSec && (
            <div style={{ fontSize: 12, color: '#facc15' }}>
              Selected moments total {rawDurationSec}s. Only the best ones are used, so the reel stays under {capSec}s.
            </div>
          )}

          {lookAgain && candidates.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, fontSize: 12.5, color: 'var(--ink-muted)' }}>
              <span style={{ flex: '1 1 260px' }}>
                ZeroFrame is not sure about any of these. Let it look at the match again, or choose the right ones yourself.
              </span>
              {findButton}
            </div>
          )}

          {/* Candidate Grid */}
          {loading ? (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13 }}>
              Looking for moments…
            </div>
          ) : candidates.length === 0 && error ? null : candidates.length === 0 ? (
            <div style={{ padding: 28, textAlign: 'center', color: 'var(--ink-muted)', fontSize: 13, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}>
              {overview?.availableModes.length === 0
                ? 'Nothing was found in this match yet. ZeroFrame can look for your kills and deaths now.'
                : 'Nothing of this kind was found in this match yet.'}
              {findButton}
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
                      background: checked ? 'rgba(255, 90, 60, 0.08)' : 'var(--surface-2)',
                      border: `1px solid ${checked ? 'rgba(255, 90, 60, 0.45)' : 'rgba(255,255,255,0.08)'}`,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleId(c.markerId)}
                      aria-label={`Include ${momentName(c.label)}`}
                      style={{ cursor: 'pointer', flex: 'none' }}
                    />
                    <img
                      src={`/api/clips/${encodeURIComponent(c.clipId)}/thumb?t=${c.thumbSec}&w=160`}
                      alt=""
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
                      <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: 'var(--ink)' }}>
                        <span>#{idx + 1} · {fmtTime(c.matchSec)}</span>
                        <span
                          style={{
                            fontSize: 11,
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
                          color: 'var(--ink-muted)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={momentName(c.label)}
                      >
                        {momentName(c.label)}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3 }}>
                        <span
                          style={{
                            fontSize: 11,
                            whiteSpace: 'nowrap',
                            padding: '1px 5px',
                            borderRadius: 4,
                            background: c.trusted ? 'rgba(52, 211, 153, 0.14)' : 'rgba(250, 204, 21, 0.14)',
                            color: c.trusted ? '#6ee7b7' : '#fde047',
                          }}
                        >
                          {trustText(c.provenance.tier, c.trusted)}
                        </span>
                        {!c.trusted && (
                          <button
                            type="button"
                            className="zf-btn zf-btn-ghost"
                            disabled={acceptingId === c.markerId}
                            onClick={() => void handleAcceptCandidate(c)}
                            style={{ padding: '1px 5px', fontSize: 11, color: '#6ee7b7' }}
                            title="This moment is right. Keep it."
                          >
                            <Check size={10} /> Correct
                          </button>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="zf-btn zf-btn-ghost"
                      style={{ padding: 5, flex: 'none' }}
                      title="Watch this moment"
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
                background: 'var(--surface-2)',
                border: '1px solid rgba(255,255,255,0.1)',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ fontSize: 12.5, fontWeight: 650, color: 'var(--ink)' }}>
                {MODE_META[latestCompleted.mode].label} reel ({latestCompleted.card_count} moments · {Math.round(latestCompleted.duration_sec)}s)
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ fontSize: 12 }}
                  onClick={() => setShowRenderedPlayer((v) => !v)}
                >
                  <Play size={12} /> Watch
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
          <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
            {waiting ? 'Waits until your game is closed' : rendering ? 'Making the reel…' : 'Is made while no game is open'}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {rendering ? (
              <button type="button" className="zf-btn zf-btn-danger" onClick={() => void handleCancelRender()}>
                <Square size={12} /> Cancel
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
                  Make the {MODE_META[activeMode].label.toLowerCase()} reel · {selectedIds.size} {selectedIds.size === 1 ? 'moment' : 'moments'}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
