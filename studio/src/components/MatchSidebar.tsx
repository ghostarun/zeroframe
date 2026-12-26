import { useEffect, useMemo, useState } from 'react';
import { GAME_NAMES, gameName, gameShortName, matchName } from '../utils/gameNames';
import { boardTimeText, kdaText } from '../utils/matchStatsText';
import { MATCH_TYPE_CHOICES, matchTypeLabel, modeAndTypeLabel } from '../utils/matchType';
import {
  ArrowLeft,
  BarChart3,
  Check,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Film,
  FolderOpen,
  Pin,
  RefreshCw,
  Search,
  Skull,
  Sparkles,
  Star,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import type {
  ClipRecord,
  GameId,
  HeroPlayed,
  MatchStats,
  MatchFilterKey,
  MatchSortKey,
  MatchSummary,
  Ow2MapEntry,
  SessionsViewMode,
  StorageQuotaStatus,
  TheFinalsMapEntry,
  ValorantMapEntry,
} from '../types';
import { resolveGameTheme, type GameTheme } from '../games/gameThemes';
import { updateMatchMeta } from '../api';
import { GameEmblem } from './GameEmblem';

/** Optional enrichment fields a match row may carry (camelCase or controller snake_case). */
type MatchEnrichment = {
  heroOrAgent?: string | null;
  hero_or_agent?: string | null;
  scoreSummary?: string | null;
  score_summary?: string | null;
};

function readMatchPills(match: MatchSummary): { heroOrAgent: string | null; scoreSummary: string | null } {
  const m = match as MatchSummary & MatchEnrichment;
  const hero = (m.heroOrAgent ?? m.hero_or_agent ?? '').toString().trim();
  const score = (m.scoreSummary ?? m.score_summary ?? '').toString().trim();
  return { heroOrAgent: hero || null, scoreSummary: score || null };
}

type MatchPills = { heroOrAgent: string | null; scoreSummary: string | null };

/**
 * Normalise a typed score (`13-11`, `13 : 11`, `2–1`) to `a-b`. Empty → null (clear).
 * Returns `undefined` when the input isn't a recognisable score.
 */
function normalizeScoreSummary(raw: string): string | null | undefined {
  const s = raw.trim();
  if (!s) return null;
  const m = /^(\d{1,3})\s*[-–—:/]\s*(\d{1,3})$/.exec(s);
  if (!m) return undefined;
  return `${Number(m[1])}-${Number(m[2])}`;
}

const HERO_SEG_COLORS = ['var(--accent)', 'var(--mint)', '#38bdf8', 'var(--amber)', '#c4a8ed', '#f472b6'] as const;

function fmtCompactStat(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 1000) {
    const k = n / 1000;
    return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(n));
}

function getSortedHeroes(heroes?: HeroPlayed[] | null): HeroPlayed[] {
  if (!Array.isArray(heroes) || heroes.length === 0) return [];
  return [...heroes].filter((h) => h && h.hero).sort((a, b) => (b.pct || 0) - (a.pct || 0));
}

function formatHeroesTooltip(heroes: HeroPlayed[]): string {
  return heroes.map((h) => `${h.hero} ${Math.round(h.pct)}%`).join(' · ');
}

function buildStatPills(
  game: GameId,
  stats?: MatchStats | null,
): Array<{ text: string; title: string; strong?: boolean }> {
  const s = stats?.playerStats;
  if (!s) return [];
  const pills: Array<{ text: string; title: string; strong?: boolean }> = [];
  const kda = kdaText(game, s, ' / ');
  if (kda) pills.push({ ...kda, strong: true });
  if (s.dmg != null && s.dmg > 0) pills.push({ text: `${fmtCompactStat(s.dmg)} DMG`, title: 'Damage' });
  if (s.h != null && s.h > 0) pills.push({ text: `${fmtCompactStat(s.h)} H`, title: 'Healing' });
  if (s.mit != null && s.mit > 0) pills.push({ text: `${fmtCompactStat(s.mit)} MIT`, title: 'Mitigated' });
  if (s.acs != null && s.acs > 0) pills.push({ text: `${Math.round(s.acs)} ACS`, title: 'Average Combat Score' });
  const boardTime = pills.length > 0 ? boardTimeText(stats) : null;
  if (boardTime) pills.push({ text: boardTime, title: 'These are the numbers of the last scoreboard you opened' });
  return pills;
}

function HeroPill({ theme, value, extraCount = 0, title }: { theme: GameTheme; value: string; extraCount?: number; title?: string }) {
  return (
    <span
      title={title ?? `${theme.rosterLabel}: ${value}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 3,
        minWidth: 0,
        maxWidth: '100%',
      }}
    >
      <span
        style={{
          fontSize: 11,
          fontWeight: 650,
          padding: '1px 6px',
          borderRadius: 999,
          background: theme.accentSoft,
          border: `1px solid ${theme.accent}55`,
          color: theme.accent,
          whiteSpace: 'nowrap',
          maxWidth: 104,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {value}
      </span>
      {extraCount > 0 && (
        <span
          className="mono"
          style={{
            flex: 'none',
            fontSize: 11,
            fontWeight: 700,
            padding: '1px 4px',
            borderRadius: 999,
            background: 'var(--surface-2)',
            border: '1px solid var(--border)',
            color: 'var(--ink-muted)',
            whiteSpace: 'nowrap',
          }}
        >
          +{extraCount}
        </span>
      )}
    </span>
  );
}

function ScorePill({ value }: { value: string }) {
  return (
    <span
      className="mono"
      title="Score summary"
      style={{
        fontSize: 11,
        padding: '1px 6px',
        borderRadius: 999,
        background: 'rgba(255,255,255,0.05)',
        border: '1px solid var(--border)',
        color: 'var(--ink-muted)',
        whiteSpace: 'nowrap',
      }}
    >
      {value}
    </span>
  );
}

interface MatchSidebarProps {
  /** No pictures are made while the player is in the game; missing ones are asked for again afterwards. */
  previewsPaused: boolean;
  mode?: SessionsViewMode;
  onModeChange?: (mode: SessionsViewMode) => void;
  matches: MatchSummary[];
  mapCatalog: Ow2MapEntry[];
  valorantMapCatalog?: ValorantMapEntry[];
  theFinalsMapCatalog?: TheFinalsMapEntry[];
  gameFilter?: 'all' | GameId;
  selectedMatchId: string | null;
  selectedClipId: string | null;
  sort: MatchSortKey;
  filter: MatchFilterKey;
  search: string;
  storage: StorageQuotaStatus | null;
  scanningFolder: boolean;
  libraryReadOnly?: boolean;
  analyzingMatchId?: string | null;
  onSortChange: (sort: MatchSortKey) => void;
  onFilterChange: (filter: MatchFilterKey) => void;
  onGameFilterChange?: (game: 'all' | GameId) => void;
  onSearchChange: (q: string) => void;
  onSelectMatch: (match: MatchSummary) => void;
  onSelectClip: (match: MatchSummary, clip: ClipRecord) => void;
  onToggleFavoriteClip?: (clip: ClipRecord) => Promise<void>;
  onRenameClip?: (clip: ClipRecord, newTitle: string) => Promise<void>;
  onDeleteClip?: (clip: ClipRecord) => Promise<void>;
  /** True when the match was deleted, false when the player cancelled or the server refused. */
  onDeleteMatch?: (match: MatchSummary) => Promise<boolean>;
  onBulkDeleteMatches?: (matchIds: string[]) => Promise<boolean>;
  onBulkDeleteClips?: (clipIds: string[]) => Promise<boolean>;
  /** False until the first answer about the list arrived. */
  loaded?: boolean;
  loadError?: string | null;
  onRetryLoad?: () => void;
  /** Null when the server does not say how many there are. */
  totalMatches?: number | null;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onBulkAutoRename?: (opts: {
    clipIds?: string[];
    matchIds?: string[];
    pattern: 'smart' | 'numbered';
    prefix?: string;
  }) => Promise<void>;
  onSaveMatchMeta: (
    matchId: string,
    mapName: string | null,
    gameMode: string | null,
    result?: string | null,
    matchType?: string | null,
  ) => Promise<void>;
  onSaveMatchNotes?: (matchId: string, notes: string) => Promise<void>;
  /**
   * Persist Hero/Agent/Build + score. Defaults to `updateMatchMeta` (PATCH /api/matches/:id/meta).
   * The sidebar applies the change optimistically and reverts on failure.
   */
  onUpdateMatchMeta?: (
    matchId: string,
    meta: { heroOrAgent?: string | null; scoreSummary?: string | null },
  ) => Promise<unknown>;
  onBuildMatchReel: (match: MatchSummary) => void;
  onOpenDeathReel?: (match: MatchSummary) => void;
  onOpenWeeklyRecap?: () => void;
  onAnalyzeMatch?: (match: MatchSummary) => void;
  onLabelLibrary?: () => void;
  labelingLibrary?: boolean;
  onScanFolder: () => void;
  onOpenFolder: () => void;
  onOpenStorage?: () => void;
}

function formatClockTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).toLowerCase();
}

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatDateBucket(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return 'Recent';
  const now = new Date();
  const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const dKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  if (dKey === todayKey) return 'Today';
  const yest = new Date(now.getTime() - 86_400_000);
  const yKey = `${yest.getFullYear()}-${yest.getMonth()}-${yest.getDate()}`;
  if (dKey === yKey) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

function isReplayOnlyMatch(match: MatchSummary): boolean {
  return match.clips.length > 0 && match.clips.every((c) => c.source_type === 'replay');
}

function formatUniformMatchTitle(match: MatchSummary): { text: string; unlabeled: boolean } {
  if (match.map_name && match.map_name.trim()) {
    return { text: match.map_name.trim(), unlabeled: false };
  }
  if (isReplayOnlyMatch(match) && match.clips.length > 1) {
    return { text: `Saved clips (${match.clips.length})`, unlabeled: true };
  }
  return { text: matchName(match), unlabeled: true };
}

function formatResultBadge(match: MatchSummary): { label: string; cls: string } | null {
  if (match.result === 'victory') return { label: 'WIN', cls: 'win' };
  if (match.result === 'defeat') return { label: 'LOSS', cls: 'loss' };
  if (match.result === 'draw') return { label: 'DRAW', cls: 'draw' };
  return null;
}

function formatModeLabel(mode: string): string {
  return mode
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function formatChildLabel(clip: ClipRecord, index: number, totalSegments: number): string {
  // Show user's custom title directly if it isn't a raw timestamp filename
  const t = clip.title?.trim() || '';
  if (t && !/^OVERWATCH2 Match|^VALORANT Match|^THE_FINALS Match|^\d{4}-\d{2}-\d{2}|^Replay \d{4}/i.test(t)) {
    return t;
  }
  if (clip.source_type === 'segment') {
    return totalSegments <= 1 ? 'Whole match' : `Part ${index + 1} of the match`;
  }
  if (/laugh/i.test(t)) return 'Laugh';
  if (/rage/i.test(t)) return 'Rage';
  if (/hype/i.test(t)) return 'Hype';
  return 'Saved clip';
}

const OW2_MODES = ['escort', 'hybrid', 'control', 'push', 'flashpoint', 'clash', 'stadium'] as const;
const VALORANT_MODES = [
  'competitive',
  'unrated',
  'swiftplay',
  'spike_rush',
  'team_deathmatch',
  'deathmatch',
  'premier',
  'custom',
] as const;
const THE_FINALS_MODES = [
  'quick_cash',
  'world_tour',
  'ranked_tournament',
  'cashout',
  'power_shift',
  'team_deathmatch',
  'terminal_attack',
  'bank_it',
  'custom',
] as const;

/** Always in the game filter. Other games are only there when they have recordings. */
const SUPPORTED_GAMES: readonly GameId[] = ['overwatch2', 'valorant', 'the_finals'];

export function MatchSidebar(props: MatchSidebarProps) {
  const [focusedMatchId, setFocusedMatchId] = useState<string | null>(null);
  const [editingMeta, setEditingMeta] = useState(false);
  const [draftMap, setDraftMap] = useState('');
  const [draftMode, setDraftMode] = useState('');
  const [draftType, setDraftType] = useState('');
  const [draftResult, setDraftResult] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);
  const [draftNotes, setDraftNotes] = useState('');
  const [notesMatchId, setNotesMatchId] = useState<string | null>(null);
  const [savingNotes, setSavingNotes] = useState(false);

  // Inline clip rename inside Focused Match View
  const [renamingClipId, setRenamingClipId] = useState<string | null>(null);
  const [draftClipTitle, setDraftClipTitle] = useState('');
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!props.previewsPaused) setFailedThumbs({});
  }, [props.previewsPaused]);

  // 1-click Hero/Agent/Build + Score picker (optimistic overrides until props catch up)
  const [metaOverrides, setMetaOverrides] = useState<Record<string, MatchPills>>({});
  const [scoreDraft, setScoreDraft] = useState<{ matchId: string; value: string } | null>(null);
  const [metaError, setMetaError] = useState<{ matchId: string; message: string } | null>(null);

  const pillsFor = (match: MatchSummary): MatchPills => metaOverrides[match.id] ?? readMatchPills(match);

  const commitMatchMeta = async (
    match: MatchSummary,
    patch: { heroOrAgent?: string | null; scoreSummary?: string | null },
  ) => {
    const before = pillsFor(match);
    const priorOverride = metaOverrides[match.id];
    const next: MatchPills = {
      heroOrAgent: patch.heroOrAgent !== undefined ? patch.heroOrAgent : before.heroOrAgent,
      scoreSummary: patch.scoreSummary !== undefined ? patch.scoreSummary : before.scoreSummary,
    };
    if (next.heroOrAgent === before.heroOrAgent && next.scoreSummary === before.scoreSummary) return;
    setMetaError(null);
    setMetaOverrides((prev) => ({ ...prev, [match.id]: next }));
    try {
      await (props.onUpdateMatchMeta ?? updateMatchMeta)(match.id, patch);
    } catch (err) {
      setMetaOverrides((prev) => {
        const copy = { ...prev };
        if (priorOverride) copy[match.id] = priorOverride;
        else delete copy[match.id];
        return copy;
      });
      setMetaError({
        matchId: match.id,
        message: err instanceof Error ? err.message : 'The match details could not be saved.',
      });
    }
  };

  // Multi-select state for BOTH Layer 1 (matches) and Layer 2 (clips)
  const [matchSelectMode, setMatchSelectMode] = useState(false);
  const [selectedMatchIds, setSelectedMatchIds] = useState<Set<string>>(() => new Set());
  const [clipSelectMode, setClipSelectMode] = useState(false);
  const [selectedClipIds, setSelectedClipIds] = useState<Set<string>>(() => new Set());

  // Bulk Auto-Rename popover state
  const [bulkRenameOpen, setBulkRenameOpen] = useState(false);
  const [bulkRenamePattern, setBulkRenamePattern] = useState<'smart' | 'numbered'>('smart');
  const [bulkRenamePrefix, setBulkRenamePrefix] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);

  const toggleMatchSelection = (matchId: string) => {
    setSelectedMatchIds((prev) => {
      const next = new Set(prev);
      if (next.has(matchId)) next.delete(matchId);
      else next.add(matchId);
      return next;
    });
  };

  const toggleClipSelection = (clipId: string) => {
    setSelectedClipIds((prev) => {
      const next = new Set(prev);
      if (next.has(clipId)) next.delete(clipId);
      else next.add(clipId);
      return next;
    });
  };

  const focusedIndex = useMemo(
    () => (focusedMatchId ? props.matches.findIndex((m) => m.id === focusedMatchId) : -1),
    [props.matches, focusedMatchId],
  );
  const focusedMatch = focusedIndex >= 0 ? props.matches[focusedIndex]! : null;

  const grouped = useMemo(() => {
    if (props.sort !== 'newest') {
      return [{ label: null as string | null, items: props.matches }];
    }
    const out: Array<{ label: string | null; items: MatchSummary[] }> = [];
    const byKey = new Map<string, MatchSummary[]>();
    for (const m of props.matches) {
      const key = `${formatDateBucket(m.started_at)}  ·  ${gameName(m.game)}`;
      let list = byKey.get(key);
      if (!list) {
        list = [];
        byKey.set(key, list);
        out.push({ label: key, items: list });
      }
      list.push(m);
    }
    return out;
  }, [props.matches, props.sort]);

  const enterFocus = (match: MatchSummary) => {
    setFocusedMatchId(match.id);
    setEditingMeta(false);
    setRenamingClipId(null);
    setClipSelectMode(false);
    setSelectedClipIds(new Set());
    setBulkRenameOpen(false);
    props.onSelectMatch(match);
  };

  const stepFocusedMatch = (delta: number) => {
    if (focusedIndex < 0 || props.matches.length === 0) return;
    const nextIdx = (focusedIndex + delta + props.matches.length) % props.matches.length;
    const next = props.matches[nextIdx];
    if (next) enterFocus(next);
  };

  const openEditor = (match: MatchSummary) => {
    setDraftMap(match.map_name ?? '');
    setDraftMode(match.game_mode ?? '');
    setDraftType(match.queue_type ?? '');
    setDraftResult(match.result ?? '');
    setEditingMeta(true);
  };

  const handleSaveEditor = async (matchId: string) => {
    setSavingMeta(true);
    try {
      await props.onSaveMatchMeta(
        matchId,
        draftMap.trim() || null,
        draftMode.trim() || null,
        draftResult.trim() || null,
        draftType || null,
      );
      setEditingMeta(false);
    } finally {
      setSavingMeta(false);
    }
  };

  const handleCommitClipRename = async (clip: ClipRecord) => {
    const cleaned = draftClipTitle.trim();
    if (!cleaned || cleaned === clip.title) {
      setRenamingClipId(null);
      return;
    }
    if (props.onRenameClip) {
      await props.onRenameClip(clip, cleaned);
    }
    setRenamingClipId(null);
  };

  const storage = props.storage;
  const quotaPct = storage ? Math.min(100, Math.round(storage.usagePercent)) : 0;
  const isOverQuota = storage ? storage.usedGb > storage.maxStorageGb : false;
  const overQuotaGb = storage ? Math.max(0, storage.usedGb - storage.maxStorageGb) : 0;

  const renderStorageFooter = () => {
    if (!storage) return null;
    return (
      <button
        type="button"
        className="zf-sidebar-footer"
        onClick={() => props.onOpenStorage?.()}
        aria-label={
          isOverQuota
            ? `Storage ${storage.usedGb.toFixed(1)} of ${storage.maxStorageGb} GB, ${overQuotaGb.toFixed(1)} GB over the limit. Click to free space.`
            : `Storage ${storage.usedGb.toFixed(1)} of ${storage.maxStorageGb} GB. Click to see what fills it.`
        }
        title={
          isOverQuota
            ? `+${overQuotaGb.toFixed(1)} GB over the limit. Click to free space.`
            : 'Click to see what fills it'
        }
        style={{
          width: '100%',
          display: 'block',
          textAlign: 'left',
          borderLeft: 0,
          borderRight: 0,
          borderBottom: 0,
          fontFamily: 'inherit',
          fontSize: 11,
          color: 'var(--ink-muted)',
          cursor: 'pointer',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
          <span>Storage</span>
          <span
            className="mono"
            style={isOverQuota ? { color: 'var(--amber, #f59e0b)', fontWeight: 600 } : undefined}
          >
            {storage.usedGb.toFixed(1)} / {storage.maxStorageGb} GB
          </span>
        </div>
        <div className="zf-quota-bar">
          <div
            className={`zf-quota-fill ${quotaPct >= 82 && !isOverQuota ? 'warn' : ''}`}
            style={{
              width: `${isOverQuota ? 100 : quotaPct}%`,
              ...(isOverQuota ? { background: 'var(--amber, #f59e0b)' } : {}),
            }}
          />
        </div>
        {isOverQuota && (
          <div
            className="mono"
            style={{
              marginTop: 5,
              fontSize: 11,
              fontWeight: 600,
              color: 'var(--amber, #f59e0b)',
            }}
          >
            +{overQuotaGb.toFixed(1)} GB over · Manage
          </div>
        )}
      </button>
    );
  };

  // ============================================================================
  // LEVEL 2: FOCUSED MATCH VIEW — Exclusively shows ONE match + its clips
  // ============================================================================
  if (focusedMatch) {
    const titleInfo = formatUniformMatchTitle(focusedMatch);
    const resBadge = formatResultBadge(focusedMatch);
    const modeLabel =
      modeAndTypeLabel(focusedMatch) ?? (isReplayOnlyMatch(focusedMatch) ? 'Replays' : 'Full Match');
    const totalSegments = focusedMatch.clips.filter((c) => c.source_type === 'segment').length;
    const activeClip =
      focusedMatch.clips.find((c) => c.id === props.selectedClipId) ?? focusedMatch.clips[0] ?? null;
    const focusTheme = resolveGameTheme(focusedMatch.game);
    const focusPills = pillsFor(focusedMatch);
    const scoreValue =
      scoreDraft?.matchId === focusedMatch.id ? scoreDraft.value : (focusPills.scoreSummary ?? '');
    const scoreInvalid = scoreDraft?.matchId === focusedMatch.id && normalizeScoreSummary(scoreDraft.value) === undefined;
    const commitScore = () => {
      if (scoreDraft?.matchId !== focusedMatch.id) return;
      const normalized = normalizeScoreSummary(scoreDraft.value);
      if (normalized === undefined) return; // keep the draft visible + flagged until fixed
      setScoreDraft(null);
      void commitMatchMeta(focusedMatch, { scoreSummary: normalized });
    };
    // Keep a hero/agent that isn't in the static roster (e.g. OCR-detected new hero) selectable.
    const rosterOptions =
      focusPills.heroOrAgent && !focusTheme.roster.includes(focusPills.heroOrAgent)
        ? [focusPills.heroOrAgent, ...focusTheme.roster]
        : focusTheme.roster;

    return (
      <aside className="zf-sidebar" aria-label="Focused Match">
        <div className="zf-focus-head">
          <div className="zf-focus-nav">
            <button
              type="button"
              className="zf-focus-back"
              onClick={() => {
                setFocusedMatchId(null);
                setEditingMeta(false);
                setRenamingClipId(null);
              }}
            >
              <ArrowLeft size={13} />
              All Sessions
            </button>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              <span className="mono" style={{ fontSize: 11, color: 'var(--ink-dim)', marginRight: 4 }}>
                {focusedIndex + 1}/{props.matches.length}
              </span>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ padding: '2px 5px' }}
                title="Previous match"
                onClick={() => stepFocusedMatch(-1)}
              >
                <ChevronLeft size={13} />
              </button>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ padding: '2px 5px' }}
                title="Next match"
                onClick={() => stepFocusedMatch(1)}
              >
                <ChevronRight size={13} />
              </button>
            </div>
          </div>

          <div className="zf-focus-summary">
            <div className="zf-focus-title-row">
              <span className="zf-focus-title" title={titleInfo.text}>
                {titleInfo.text}
              </span>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flex: 'none' }}>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ padding: '2px 6px', fontSize: 11 }}
                  title="Rename map, mode, or result"
                  onClick={() => (editingMeta ? setEditingMeta(false) : openEditor(focusedMatch))}
                >
                  <Edit3 size={11} />
                  Edit
                </button>
                {props.onDeleteMatch && (
                  <button
                    type="button"
                    className="zf-clip-icon-btn danger"
                    title={
                      props.libraryReadOnly
                        ? 'Remove from this library (the video file stays on the disk)'
                        : focusedMatch.clip_count <= 1
                          ? 'Delete this clip'
                          : `Delete this match with ${focusedMatch.clip_count === 1 ? 'its recording' : `all ${focusedMatch.clip_count} recordings`}`
                    }
                    onClick={() =>
                      void props.onDeleteMatch?.(focusedMatch).then((deleted) => {
                        if (deleted) setFocusedMatchId(null);
                      })
                    }
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>

            {(() => {
            const focusStats = focusedMatch.matchStats ?? null;
            const focusHeroes = getSortedHeroes(focusStats?.heroesPlayed);
            const focusStatPills = buildStatPills(focusedMatch.game, focusStats);
            const focusGameplaySec =
              focusedMatch.gameplayDurationSec != null && focusedMatch.gameplayDurationSec > 0
                ? focusedMatch.gameplayDurationSec
                : null;
            const hasFocusSummary =
              focusHeroes.length > 0 || focusStatPills.length > 0 || (focusStats?.perks?.length ?? 0) > 0;
            const lengths = [
              focusGameplaySec != null ? `Match ${formatDuration(focusGameplaySec)}` : '',
              `Whole recording ${formatDuration(focusedMatch.duration_sec)}`,
              (focusStats?.matchClockSec ?? 0) > 0 ? `Match clock in the game ${formatDuration(focusStats!.matchClockSec!)}` : '',
            ]
              .filter(Boolean)
              .join(' · ');
            const focusTooltip = focusHeroes.length > 0 ? formatHeroesTooltip(focusHeroes) : undefined;
            return (
              <>
            <div className="zf-match-badges-row" style={{ flexWrap: 'wrap' }}>
              <span
                className="zf-result-pill clips"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
              >
                <GameEmblem game={focusedMatch.game} size={14} />
                {gameShortName(focusedMatch.game)}
              </span>
              {resBadge && <span className={`zf-result-pill ${resBadge.cls}`}>{resBadge.label}</span>}
              {focusPills.heroOrAgent && (
                <HeroPill
                  theme={focusTheme}
                  value={focusPills.heroOrAgent}
                  extraCount={focusHeroes.filter((h) => h.hero !== focusPills.heroOrAgent).length}
                  title={focusTooltip}
                />
              )}
              {!focusPills.heroOrAgent && focusHeroes.length > 0 && (
                <HeroPill
                  theme={focusTheme}
                  value={focusHeroes[0]!.hero}
                  extraCount={focusHeroes.length > 1 ? focusHeroes.length - 1 : 0}
                  title={focusTooltip}
                />
              )}
              {focusPills.scoreSummary && <ScorePill value={focusPills.scoreSummary} />}
              <span className="zf-mode-tag">{modeLabel}</span>
              <span className="zf-match-time mono" title={lengths}>
                {formatClockTime(focusedMatch.started_at)} · {formatDuration(focusGameplaySec ?? focusedMatch.duration_sec)}
              </span>
            </div>

            {hasFocusSummary && (
              <div
                style={{
                  marginTop: 6,
                  padding: '6px 8px',
                  borderRadius: 8,
                  background: 'var(--surface-2)',
                  border: '1px solid var(--border)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                {focusHeroes.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div
                      title={focusTooltip}
                      style={{
                        display: 'flex',
                        height: 6,
                        borderRadius: 999,
                        overflow: 'hidden',
                        background: 'rgba(255,255,255,0.06)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      {focusHeroes.map((h, i) => (
                        <div
                          key={`${h.hero}_${i}`}
                          title={`${h.hero} ${Math.round(h.pct)}% · ${formatDuration(h.durationSec)}`}
                          style={{
                            flex: Math.max(h.pct || 0, 1),
                            background: i === 0 ? focusTheme.accent : HERO_SEG_COLORS[i % HERO_SEG_COLORS.length],
                            borderLeft: i > 0 ? '1px solid rgba(0,0,0,0.45)' : undefined,
                            minWidth: 4,
                          }}
                        />
                      ))}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px 8px', fontSize: 11, color: 'var(--ink-muted)' }}>
                      {focusHeroes.map((h, i) => (
                        <span key={`${h.hero}_lbl_${i}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' }}>
                          <span
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: 999,
                              background: i === 0 ? focusTheme.accent : HERO_SEG_COLORS[i % HERO_SEG_COLORS.length],
                            }}
                          />
                          <span style={{ color: 'var(--ink)' }}>{h.hero}</span>
                          <span className="mono">{Math.round(h.pct)}%</span>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
                  {focusStatPills.map((p) => (
                    <span
                      key={p.title}
                      className="mono"
                      title={p.title}
                      style={{
                        fontSize: 11,
                        fontWeight: p.strong ? 700 : 500,
                        padding: '1px 6px',
                        borderRadius: 999,
                        background: p.strong ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.03)',
                        border: '1px solid var(--border)',
                        color: p.strong ? 'var(--ink)' : 'var(--ink-muted)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {p.text}
                    </span>
                  ))}

                  {focusStats?.perks && focusStats.perks.length > 0 && (
                    <span
                      title={`Perks: ${focusStats.perks.join(' · ')}`}
                      style={{
                        fontSize: 11,
                        padding: '1px 6px',
                        borderRadius: 999,
                        border: '1px solid var(--border)',
                        color: 'var(--amber)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {focusStats.perks.length} perk{focusStats.perks.length === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
              </div>
            )}
              </>
            );
            })()}

            <div
              className="zf-match-meta-picker"
              style={{ display: 'flex', alignItems: 'center', gap: 5, marginTop: 6 }}
            >
              {rosterOptions.length > 0 && (
                <select
                  className="zf-select"
                  aria-label={focusTheme.rosterLabel}
                  title={`${focusTheme.rosterLabel} played this match`}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 11,
                    padding: '2px 5px',
                    borderColor: focusPills.heroOrAgent ? `${focusTheme.accent}77` : undefined,
                  }}
                  value={focusPills.heroOrAgent ?? ''}
                  onChange={(e) =>
                    void commitMatchMeta(focusedMatch, { heroOrAgent: e.target.value || null })
                  }
                >
                  <option value="">{focusTheme.rosterLabel}…</option>
                  {rosterOptions.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="text"
                inputMode="numeric"
                className="zf-input mono"
                aria-label="Score"
                aria-invalid={scoreInvalid || undefined}
                placeholder={focusTheme.id === 'valorant' ? '13-11' : '2-1'}
                title={scoreInvalid ? 'Use a score like 13-11 or 2-1' : 'Score (Enter saves it)'}
                maxLength={9}
                style={{
                  width: 62,
                  fontSize: 11,
                  padding: '2px 6px',
                  borderColor: scoreInvalid ? 'var(--danger, #ef4444)' : undefined,
                }}
                value={scoreValue}
                onChange={(e) => setScoreDraft({ matchId: focusedMatch.id, value: e.target.value })}
                onBlur={commitScore}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitScore();
                  } else if (e.key === 'Escape') {
                    setScoreDraft(null);
                  }
                }}
              />
            </div>
            {metaError?.matchId === focusedMatch.id && (
              <span role="alert" style={{ fontSize: 11, color: 'var(--danger, #ef4444)' }}>
                {metaError.message}
              </span>
            )}

            {editingMeta && (
              <div className="zf-map-editor">
                <input
                  type="text"
                  list={
                    focusedMatch.game === 'valorant'
                      ? 'zf-valorant-map-list'
                      : focusedMatch.game === 'the_finals'
                        ? 'zf-the-finals-map-list'
                        : 'zf-ow2-map-list'
                  }
                  className="zf-input"
                  placeholder={
                    focusedMatch.game === 'valorant'
                      ? 'Map (Ascent, Bind, Haven…)'
                      : focusedMatch.game === 'the_finals'
                        ? 'Arena (Monaco, Seoul, Kyoto…)'
                        : "Map (King's Row, Suravasa…)"
                  }
                  aria-label="Map"
                  value={draftMap}
                  onChange={(e) => {
                    const val = e.target.value;
                    setDraftMap(val);
                    if (focusedMatch.game === 'valorant') {
                      const hit = (props.valorantMapCatalog ?? []).find(
                        (m) => m.canonical.toLowerCase() === val.trim().toLowerCase(),
                      );
                      if (hit && hit.mode === 'team_deathmatch') setDraftMode('team_deathmatch');
                    } else if (focusedMatch.game === 'overwatch2') {
                      const hit = props.mapCatalog.find(
                        (m) => m.canonical.toLowerCase() === val.trim().toLowerCase(),
                      );
                      if (hit) setDraftMode(hit.mode);
                    }
                  }}
                />
                <div className="zf-map-editor-row">
                  <select
                    className="zf-select"
                    style={{ flex: 1 }}
                    aria-label="Mode"
                    value={draftMode}
                    onChange={(e) => setDraftMode(e.target.value)}
                  >
                    <option value="">Mode (auto)</option>
                    {(focusedMatch.game === 'valorant'
                      ? VALORANT_MODES
                      : focusedMatch.game === 'the_finals'
                        ? THE_FINALS_MODES
                        : OW2_MODES
                    ).map((mode) => (
                      <option key={mode} value={mode}>
                        {formatModeLabel(mode)}
                      </option>
                    ))}
                  </select>
                  <select
                    className="zf-select"
                    style={{ width: 82 }}
                    aria-label="Result"
                    value={draftResult}
                    onChange={(e) => setDraftResult(e.target.value)}
                  >
                    <option value="">Result</option>
                    <option value="victory">Win</option>
                    <option value="defeat">Loss</option>
                    <option value="draw">Draw</option>
                  </select>
                </div>
                {focusedMatch.game !== 'valorant' && (
                  <div className="zf-map-editor-row">
                    <select
                      className="zf-select"
                      style={{ flex: 1 }}
                      aria-label="Match type"
                      value={draftType}
                      onChange={(e) => setDraftType(e.target.value)}
                    >
                      <option value="">Competitive or quick play? (not known)</option>
                      {[...new Set([...MATCH_TYPE_CHOICES, ...(draftType ? [draftType] : [])])].map((type) => (
                        <option key={type} value={type}>
                          {matchTypeLabel(type)}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="zf-map-editor-row" style={{ justifyContent: 'flex-end' }}>
                  <button type="button" className="zf-btn" onClick={() => setEditingMeta(false)}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="zf-cta zf-cta-sm"
                    disabled={savingMeta}
                    onClick={() => void handleSaveEditor(focusedMatch.id)}
                  >
                    Save
                  </button>
                </div>
              </div>
            )}

            <div className="zf-match-quick-bar" style={{ padding: 0, flexWrap: 'wrap' }}>
              {props.onAnalyzeMatch && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ flex: 1, padding: '5px 8px', fontSize: 11.5 }}
                  disabled={props.analyzingMatchId === focusedMatch.id}
                  onClick={() => props.onAnalyzeMatch?.(focusedMatch)}
                  title="Looks for map, result, kills and deaths in the video. Works while no game is open, or in the game's menu."
                >
                  <Wand2 size={12} />
                  {props.analyzingMatchId === focusedMatch.id ? 'Looking…' : 'Find highlights'}
                </button>
              )}
              <button
                type="button"
                className="zf-btn"
                style={{ flex: 1, padding: '5px 8px', fontSize: 11.5 }}
                onClick={() => props.onBuildMatchReel(focusedMatch)}
                title="Choose, order and mix the moments of this match in Clip Studio"
              >
                <Film size={12} />
                Clip Studio
              </button>
              {props.onOpenDeathReel && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ flex: 1, padding: '5px 8px', fontSize: 11.5 }}
                  onClick={() => props.onOpenDeathReel?.(focusedMatch)}
                  title="A ready reel of the kills, deaths, laughs or hype moments of this match"
                >
                  <Skull size={12} />
                  Quick Reels
                </button>
              )}
            </div>

            {props.onSaveMatchNotes && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <textarea
                  className="zf-input"
                  rows={2}
                  aria-label="Your notes on this match"
                  placeholder="Your notes: what went well, what to do better…"
                  style={{ width: '100%', fontSize: 11.5, resize: 'vertical', padding: '5px 7px' }}
                  value={notesMatchId === focusedMatch.id ? draftNotes : (focusedMatch.notes ?? '')}
                  onFocus={() => {
                    if (notesMatchId !== focusedMatch.id) {
                      setNotesMatchId(focusedMatch.id);
                      setDraftNotes(focusedMatch.notes ?? '');
                    }
                  }}
                  onChange={(e) => {
                    setNotesMatchId(focusedMatch.id);
                    setDraftNotes(e.target.value);
                  }}
                  onBlur={() => {
                    if (notesMatchId === focusedMatch.id && draftNotes !== (focusedMatch.notes ?? '')) {
                      setSavingNotes(true);
                      void props.onSaveMatchNotes?.(focusedMatch.id, draftNotes).finally(() => setSavingNotes(false));
                    }
                  }}
                />
                {savingNotes && (
                  <span style={{ fontSize: 11, color: 'var(--ink-dim)' }}>Saving note…</span>
                )}
              </div>
            )}
          </div>
        </div>

        <div
          className="zf-focus-section-label"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
        >
          <span>Clips ({focusedMatch.clips.length})</span>
          <button
            type="button"
            className={`zf-filter-chip ${clipSelectMode ? 'active' : ''}`}
            style={{ padding: '1px 6px', fontSize: 11 }}
            onClick={() => {
              setClipSelectMode((v) => !v);
              setSelectedClipIds(new Set());
              setBulkRenameOpen(false);
            }}
          >
            {clipSelectMode ? 'Done' : 'Select'}
          </button>
        </div>

        {clipSelectMode && (
          <div className="zf-bulk-bar">
            <div className="zf-bulk-bar-top">
              <span>
                <b style={{ color: 'var(--ink)' }}>{selectedClipIds.size}</b> selected
              </span>
              <span style={{ display: 'inline-flex', gap: 6 }}>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ padding: '1px 4px', fontSize: 11 }}
                  onClick={() => setSelectedClipIds(new Set(focusedMatch.clips.map((c) => c.id)))}
                >
                  All
                </button>
                <button
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{ padding: '1px 4px', fontSize: 11 }}
                  onClick={() => setSelectedClipIds(new Set())}
                >
                  None
                </button>
              </span>
            </div>
            <div className="zf-bulk-actions">
              {props.onBulkAutoRename && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ flex: 1, padding: '4px 7px', fontSize: 11 }}
                  disabled={selectedClipIds.size === 0 || bulkBusy}
                  onClick={() => setBulkRenameOpen((v) => !v)}
                >
                  <Sparkles size={11} />
                  Auto-Name
                </button>
              )}
              {props.onBulkDeleteClips && (
                <button
                  type="button"
                  className="zf-btn zf-btn-danger"
                  style={{ flex: 1, padding: '4px 7px', fontSize: 11 }}
                  disabled={selectedClipIds.size === 0 || bulkBusy}
                  onClick={async () => {
                    setBulkBusy(true);
                    try {
                      const ids = Array.from(selectedClipIds);
                      const done = await props.onBulkDeleteClips?.(ids);
                      if (done) {
                        setSelectedClipIds(new Set());
                        if (ids.length >= focusedMatch.clips.length) setFocusedMatchId(null);
                      }
                    } finally {
                      setBulkBusy(false);
                    }
                  }}
                >
                  <Trash2 size={11} />
                  Delete ({selectedClipIds.size})
                </button>
              )}
            </div>
            {bulkRenameOpen && (
              <div className="zf-bulk-rename-box">
                <div className="zf-filter-row">
                  <button
                    type="button"
                    className={`zf-filter-chip ${bulkRenamePattern === 'smart' ? 'active' : ''}`}
                    onClick={() => setBulkRenamePattern('smart')}
                  >
                    By map and moment
                  </button>
                  <button
                    type="button"
                    className={`zf-filter-chip ${bulkRenamePattern === 'numbered' ? 'active' : ''}`}
                    onClick={() => setBulkRenamePattern('numbered')}
                  >
                    Numbered (01, 02, …)
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 5 }}>
                  <input
                    type="text"
                    className="zf-input"
                    style={{ flex: 1, fontSize: 11, padding: '3px 6px' }}
                    placeholder={
                      bulkRenamePattern === 'numbered'
                        ? 'Text in front (optional)'
                        : 'Text in front (optional)'
                    }
                    aria-label="Text in front of the name"
                    value={bulkRenamePrefix}
                    onChange={(e) => setBulkRenamePrefix(e.target.value)}
                  />
                  <button
                    type="button"
                    className="zf-cta zf-cta-sm"
                    style={{ padding: '3px 9px', fontSize: 11 }}
                    disabled={bulkBusy || selectedClipIds.size === 0}
                    onClick={async () => {
                      setBulkBusy(true);
                      try {
                        await props.onBulkAutoRename?.({
                          clipIds: Array.from(selectedClipIds),
                          pattern: bulkRenamePattern,
                          prefix: bulkRenamePrefix.trim() || undefined,
                        });
                        setBulkRenameOpen(false);
                        setClipSelectMode(false);
                        setSelectedClipIds(new Set());
                      } finally {
                        setBulkBusy(false);
                      }
                    }}
                  >
                    Apply
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        <div className="zf-focus-clip-list">
          {focusedMatch.clips.map((clip, ci) => {
            const childActive = clip.id === activeClip?.id;
            const visibleMarkers = (clip.markers ?? []).filter(
              (m) =>
                !m.dismissed &&
                m.review_state !== 'rejected' &&
                !(m.source === 'hype_audio' && m.review_state !== 'accepted'),
            );
            const favCount = (clip.favorited ? 1 : 0) + (clip.favorites?.length ?? 0);
            const displayLabel = formatChildLabel(clip, ci, totalSegments);
            const isRenaming = renamingClipId === clip.id;
            const isChecked = selectedClipIds.has(clip.id);

            return (
              <div
                key={clip.id}
                className={`zf-focus-clip-card ${childActive ? 'active' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (clipSelectMode) {
                    toggleClipSelection(clip.id);
                    return;
                  }
                  if (!isRenaming) props.onSelectClip(focusedMatch, clip);
                }}
                onKeyDown={(e) => {
                  if (!isRenaming && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    if (clipSelectMode) toggleClipSelection(clip.id);
                    else props.onSelectClip(focusedMatch, clip);
                  }
                }}
              >
                {clipSelectMode && (
                  <input
                    type="checkbox"
                    className="zf-bulk-check"
                    checked={isChecked}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => toggleClipSelection(clip.id)}
                    aria-label={`Select ${displayLabel}`}
                  />
                )}
                <span className="zf-clip-child-type">
                  {clip.source_type === 'segment' ? (totalSegments <= 1 ? 'FULL' : `S${ci + 1}`) : 'CLIP'}
                </span>

                <div className="zf-focus-clip-meta">
                  {isRenaming ? (
                    <div
                      style={{ display: 'flex', alignItems: 'center', gap: 4 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="text"
                        className="zf-input"
                        style={{ flex: 1, padding: '2px 6px', fontSize: 11.5 }}
                        aria-label="Clip title"
                        value={draftClipTitle}
                        autoFocus
                        onChange={(e) => setDraftClipTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleCommitClipRename(clip);
                          if (e.key === 'Escape') setRenamingClipId(null);
                        }}
                      />
                      <button
                        type="button"
                        className="zf-clip-icon-btn"
                        title="Save name"
                        onClick={() => void handleCommitClipRename(clip)}
                      >
                        <Check size={12} />
                      </button>
                      <button
                        type="button"
                        className="zf-clip-icon-btn"
                        title="Cancel"
                        onClick={() => setRenamingClipId(null)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="zf-focus-clip-title" title={clip.title}>
                        {displayLabel}
                      </div>
                      <div className="zf-focus-clip-sub">
                        <span className="mono">{formatDuration(clip.duration_sec)}</span>
                        {favCount > 0 && (
                          <>
                            <span>·</span>
                            <span style={{ color: '#facc15', fontWeight: 600 }}>★ {favCount}</span>
                          </>
                        )}
                        {visibleMarkers.length > 0 && (
                          <>
                            <span>·</span>
                            <span style={{ color: '#22d3ee' }}>
                              ✦ {visibleMarkers.length}
                            </span>
                          </>
                        )}
                        {clip.pinned && <Pin size={10} style={{ color: 'var(--accent)' }} />}
                      </div>
                    </>
                  )}
                </div>

                {!isRenaming && (
                  <div className="zf-clip-actions" onClick={(e) => e.stopPropagation()}>
                    {props.onToggleFavoriteClip && (
                      <button
                        type="button"
                        className="zf-clip-icon-btn"
                        style={clip.favorited ? { color: '#facc15' } : undefined}
                        title={clip.favorited ? 'Remove from favorites' : 'Add to favorites'}
                        onClick={() => void props.onToggleFavoriteClip?.(clip)}
                      >
                        <Star size={11} fill={clip.favorited ? 'currentColor' : 'none'} />
                      </button>
                    )}
                    {props.onRenameClip && (
                      <button
                        type="button"
                        className="zf-clip-icon-btn"
                        title="Rename clip"
                        onClick={() => {
                          setRenamingClipId(clip.id);
                          setDraftClipTitle(displayLabel);
                        }}
                      >
                        <Edit3 size={11} />
                      </button>
                    )}
                    {props.onDeleteClip && (
                      <button
                        type="button"
                        className="zf-clip-icon-btn danger"
                        title={
                          props.libraryReadOnly
                            ? 'Remove from this library (the video file stays on the disk)'
                            : 'Delete this clip'
                        }
                        onClick={() => void props.onDeleteClip?.(clip)}
                      >
                        <Trash2 size={11} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <datalist id="zf-ow2-map-list">
          {props.mapCatalog.map((m) => (
            <option key={m.canonical} value={m.canonical} />
          ))}
        </datalist>
        <datalist id="zf-valorant-map-list">
          {(props.valorantMapCatalog ?? []).map((m) => (
            <option key={m.canonical} value={m.canonical} />
          ))}
        </datalist>
        <datalist id="zf-the-finals-map-list">
          {(props.theFinalsMapCatalog ?? []).map((m) => (
            <option key={m.canonical} value={m.canonical} />
          ))}
        </datalist>

        {renderStorageFooter()}
      </aside>
    );
  }

  // ============================================================================
  // LEVEL 1: CLEAN 2-LINE MATCH LIST — Simple (Default) vs Detailed Modes
  // ============================================================================
  const viewMode: SessionsViewMode = props.mode ?? 'simple';

  return (
    <aside className="zf-sidebar" aria-label="Match Sessions">
      <div className="zf-sidebar-head">
        <div className="zf-sidebar-top" style={{ flexWrap: 'wrap', gap: 6 }}>
          <h2>Sessions</h2>
          <div className="zf-sidebar-actions" style={{ flexWrap: 'wrap', minWidth: 0 }}>
            {props.onModeChange && (
              <div
                role="group"
                aria-label="Sessions detail level"
                style={{
                  display: 'inline-flex',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                  overflow: 'hidden',
                  background: 'var(--surface-2)',
                }}
              >
                <button
                  type="button"
                  onClick={() => props.onModeChange?.('simple')}
                  style={{
                    border: 'none',
                    padding: '2px 7px',
                    fontSize: 11,
                    cursor: 'pointer',
                    fontWeight: viewMode === 'simple' ? 650 : 500,
                    background: viewMode === 'simple' ? 'var(--accent)' : 'transparent',
                    color: viewMode === 'simple' ? 'var(--ink-on-accent)' : 'var(--ink-muted)',
                  }}
                >
                  Simple
                </button>
                <button
                  type="button"
                  onClick={() => props.onModeChange?.('detailed')}
                  style={{
                    border: 'none',
                    padding: '2px 7px',
                    fontSize: 11,
                    cursor: 'pointer',
                    fontWeight: viewMode === 'detailed' ? 650 : 500,
                    background: viewMode === 'detailed' ? 'var(--accent)' : 'transparent',
                    color: viewMode === 'detailed' ? 'var(--ink-on-accent)' : 'var(--ink-muted)',
                  }}
                >
                  Detailed
                </button>
              </div>
            )}
            {viewMode === 'detailed' && (
              <button
                type="button"
                className={`zf-btn zf-btn-ghost ${matchSelectMode ? 'active' : ''}`}
                style={matchSelectMode ? { color: 'var(--accent)' } : undefined}
                title={matchSelectMode ? 'Stop selecting' : 'Select several matches or clips to delete or rename them'}
                onClick={() => {
                  setMatchSelectMode((v) => !v);
                  setSelectedMatchIds(new Set());
                  setBulkRenameOpen(false);
                }}
              >
                <CheckSquare size={13} />
              </button>
            )}
            {props.onLabelLibrary && props.matches.some((m) => !m.map_name || !m.result) && (
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                title="Find map and result for matches without a label. Runs only while no game is open."
                onClick={props.onLabelLibrary}
                disabled={props.labelingLibrary}
                style={{ color: '#22d3ee' }}
              >
                <Sparkles size={13} />
              </button>
            )}
            {props.onOpenWeeklyRecap && (
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                title="Recap of the last 7 or 30 days"
                aria-label="Recap"
                onClick={props.onOpenWeeklyRecap}
                style={{ fontSize: 11, padding: '2px 6px' }}
              >
                <BarChart3 size={12} />
                {/* The other icons of Detailed need the room, else the last one drops to a line of its own. */}
                {viewMode === 'simple' && 'Recap'}
              </button>
            )}
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              title="Scan clips folder"
              onClick={props.onScanFolder}
              disabled={props.scanningFolder}
            >
              <RefreshCw size={13} />
            </button>
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              title="Open clips folder"
              onClick={props.onOpenFolder}
            >
              <FolderOpen size={13} />
            </button>
          </div>
        </div>

        <div className="zf-sidebar-controls">
          {props.onGameFilterChange && (
            <select
              className="zf-select"
              aria-label="Filter by game"
              style={{ gridColumn: viewMode === 'simple' ? '1 / -1' : undefined, fontSize: 11.5 }}
              value={props.gameFilter ?? 'all'}
              onChange={(e) => props.onGameFilterChange?.(e.target.value as 'all' | GameId)}
            >
              <option value="all">All games</option>
              {GAME_NAMES.filter(
                (g) => SUPPORTED_GAMES.includes(g.id) || g.id === props.gameFilter || props.matches.some((m) => m.game === g.id),
              ).map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          )}
          <div style={{ position: 'relative', minWidth: 0, gridColumn: '1 / -1', order: 1 }}>
            <Search
              size={12}
              style={{
                position: 'absolute',
                left: 8,
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--ink-dim)',
                pointerEvents: 'none',
              }}
            />
            <input
              type="search"
              className="zf-input"
              aria-label="Search recordings"
              placeholder="Search map or clip…"
              value={props.search}
              onChange={(e) => props.onSearchChange(e.target.value)}
              style={{ width: '100%', paddingLeft: 26 }}
            />
          </div>
          {viewMode === 'detailed' && (
            <select
              className="zf-select"
              aria-label="Sort matches"
              value={props.sort}
              onChange={(e) => props.onSortChange(e.target.value as MatchSortKey)}
            >
              <option value="newest">Newest</option>
              <option value="favorites">★ Favorites</option>
              <option value="longest">Longest</option>
              <option value="highlights">Suggested</option>
              <option value="largest">Largest</option>
            </select>
          )}
        </div>

        <div className="zf-filter-row" role="group" aria-label="Filter matches">
          {(
            viewMode === 'simple'
              ? ([
                  ['all', 'All'],
                  ['favorites', '★ Favorites'],
                  ['suggested', '✦ Suggested'],
                ] as Array<[MatchFilterKey, string]>)
              : ([
                  ['all', 'All'],
                  ['favorites', '★ Favorites'],
                  ['suggested', '✦ Suggested'],
                  ['unlabeled', 'Needs label'],
                  ['kill', 'Kills'],
                  ['pinned', 'Pinned'],
                ] as Array<[MatchFilterKey, string]>)
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`zf-filter-chip ${props.filter === key ? 'active' : ''}`}
              style={
                key === 'favorites' && props.filter === key
                  ? { borderColor: 'rgba(250, 204, 21, 0.55)', color: '#facc15' }
                  : undefined
              }
              onClick={() => props.onFilterChange(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {matchSelectMode && (
        <div className="zf-bulk-bar">
          <div className="zf-bulk-bar-top">
            <span>
              <b style={{ color: 'var(--ink)' }}>{selectedMatchIds.size}</b> selected
            </span>
            <span style={{ display: 'inline-flex', gap: 6 }}>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ padding: '1px 4px', fontSize: 11 }}
                onClick={() => setSelectedMatchIds(new Set(props.matches.map((m) => m.id)))}
              >
                All ({props.matches.length})
              </button>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ padding: '1px 4px', fontSize: 11 }}
                onClick={() => setSelectedMatchIds(new Set())}
              >
                None
              </button>
            </span>
          </div>
          <div className="zf-bulk-actions">
            {props.onBulkAutoRename && (
              <button
                type="button"
                className="zf-btn"
                style={{ flex: 1, padding: '4px 7px', fontSize: 11 }}
                disabled={selectedMatchIds.size === 0 || bulkBusy}
                onClick={() => setBulkRenameOpen((v) => !v)}
              >
                <Sparkles size={11} />
                Auto-Name
              </button>
            )}
            {props.onBulkDeleteMatches && (
              <button
                type="button"
                className="zf-btn zf-btn-danger"
                style={{ flex: 1, padding: '4px 7px', fontSize: 11 }}
                disabled={selectedMatchIds.size === 0 || bulkBusy}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    const done = await props.onBulkDeleteMatches?.(Array.from(selectedMatchIds));
                    if (done) {
                      setSelectedMatchIds(new Set());
                      setMatchSelectMode(false);
                    }
                  } finally {
                    setBulkBusy(false);
                  }
                }}
              >
                <Trash2 size={11} />
                Delete ({selectedMatchIds.size})
              </button>
            )}
          </div>
          {bulkRenameOpen && (
            <div className="zf-bulk-rename-box">
              <div className="zf-filter-row">
                <button
                  type="button"
                  className={`zf-filter-chip ${bulkRenamePattern === 'smart' ? 'active' : ''}`}
                  onClick={() => setBulkRenamePattern('smart')}
                >
                  By map and moment
                </button>
                <button
                  type="button"
                  className={`zf-filter-chip ${bulkRenamePattern === 'numbered' ? 'active' : ''}`}
                  onClick={() => setBulkRenamePattern('numbered')}
                >
                  Numbered (01, 02, …)
                </button>
              </div>
              <div style={{ display: 'flex', gap: 5 }}>
                <input
                  type="text"
                  className="zf-input"
                  style={{ flex: 1, fontSize: 11, padding: '3px 6px' }}
                  placeholder={
                    bulkRenamePattern === 'numbered'
                      ? 'Text in front (optional)'
                      : 'Text in front (optional)'
                  }
                  aria-label="Text in front of the name"
                  value={bulkRenamePrefix}
                  onChange={(e) => setBulkRenamePrefix(e.target.value)}
                />
                <button
                  type="button"
                  className="zf-cta zf-cta-sm"
                  style={{ padding: '3px 9px', fontSize: 11 }}
                  disabled={bulkBusy || selectedMatchIds.size === 0}
                  onClick={async () => {
                    setBulkBusy(true);
                    try {
                      await props.onBulkAutoRename?.({
                        matchIds: Array.from(selectedMatchIds),
                        pattern: bulkRenamePattern,
                        prefix: bulkRenamePrefix.trim() || undefined,
                      });
                      setBulkRenameOpen(false);
                      setMatchSelectMode(false);
                      setSelectedMatchIds(new Set());
                    } finally {
                      setBulkBusy(false);
                    }
                  }}
                >
                  Apply
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="zf-match-list">
        {props.loadError && (
          <div
            role="alert"
            style={{ padding: '10px', color: 'var(--ink-muted)', fontSize: 12, lineHeight: 1.5 }}
          >
            {props.matches.length > 0
              ? 'The list could not be refreshed. It may be out of date.'
              : 'Your recordings could not be loaded.'}{' '}
            {props.loadError}
            {props.onRetryLoad && (
              <div style={{ marginTop: 8 }}>
                <button type="button" className="zf-btn" onClick={props.onRetryLoad}>
                  Try again
                </button>
              </div>
            )}
          </div>
        )}
        {props.matches.length === 0 && props.loadError ? null : props.matches.length === 0 && props.loaded === false ? (
          <div style={{ padding: '22px 10px', color: 'var(--ink-muted)', fontSize: 12 }}>Loading…</div>
        ) : props.matches.length === 0 ? (
          <div style={{ padding: '22px 10px', color: 'var(--ink-muted)', fontSize: 12, lineHeight: 1.5 }}>
            {props.filter === 'all' && !props.search.trim() && (props.gameFilter ?? 'all') === 'all'
              ? 'No recordings yet.'
              : 'No matches found for this filter.'}
            <div style={{ marginTop: 10 }}>
              <button type="button" className="zf-btn" onClick={props.onScanFolder}>
                Scan clips folder
              </button>
            </div>
          </div>
        ) : (
          grouped.map((group, gi) => (
            <div key={group.label ?? `flat_${gi}`}>
              {group.label && <div className="zf-group-label">{group.label}</div>}
              {group.items.map((match) => {
                const isSelected = match.id === props.selectedMatchId;
                const thumbKey = `${match.hero_clip_id ?? ''}_${match.hero_thumb_sec}`;
                const thumbUrl =
                  match.hero_clip_id && !failedThumbs[thumbKey]
                    ? `/api/clips/${encodeURIComponent(match.hero_clip_id)}/thumb?t=${match.hero_thumb_sec}&w=240&pick=1`
                    : null;
                const titleInfo = formatUniformMatchTitle(match);
                const resBadge = formatResultBadge(match);
                const gameplaySec =
                  match.gameplayDurationSec != null && match.gameplayDurationSec > 0
                    ? match.gameplayDurationSec
                    : null;
                // The length is already on the picture. The line is cut at the end, so the time comes first.
                const live = match.status === 'recording';
                const finishing = match.status === 'finalizing' && match.clip_count === 0;
                const subParts: string[] = [
                  formatClockTime(match.started_at),
                  live
                    ? 'Recording now'
                    : finishing
                      ? 'Finishing…'
                      : `${match.clip_count} ${match.clip_count === 1 ? 'clip' : 'clips'}`,
                ];
                const modeText = modeAndTypeLabel(match);
                if (modeText) subParts.push(modeText);
                const theme = resolveGameTheme(match.game);
                const pills = pillsFor(match);
                const heroes = getSortedHeroes(match.matchStats?.heroesPlayed);
                const primaryHero = pills.heroOrAgent ?? heroes[0]?.hero; // the player's own pick wins
                const extraHeroCount = heroes.filter((h) => h.hero !== primaryHero).length;
                const heroTitle = heroes.length > 0 ? formatHeroesTooltip(heroes) : undefined;

                return (
                  <div
                    key={match.id}
                    className={`zf-match-card ${isSelected ? 'selected' : ''}`}
                    data-game={theme.id}
                    style={{
                      borderLeft: `2px solid ${isSelected ? theme.accent : `${theme.accent}66`}`,
                      boxShadow: isSelected ? `inset 2px 0 ${theme.accent}, 0 0 14px ${theme.accent}1f` : undefined,
                    }}
                  >
                    <div
                      className="zf-match-row"
                      role="button"
                      tabIndex={0}
                      title={
                        matchSelectMode
                          ? 'Click to select'
                          : "Open this match"
                      }
                      onClick={() => {
                        if (matchSelectMode) toggleMatchSelection(match.id);
                        else enterFocus(match);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          if (matchSelectMode) toggleMatchSelection(match.id);
                          else enterFocus(match);
                        }
                      }}
                    >
                      {matchSelectMode && (
                        <input
                          type="checkbox"
                          className="zf-bulk-check"
                          checked={selectedMatchIds.has(match.id)}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => toggleMatchSelection(match.id)}
                          aria-label={`Select ${titleInfo.text}`}
                        />
                      )}
                      <div className="zf-match-thumb" style={{ width: 68, height: 40 }}>
                        {thumbUrl ? (
                          <img
                            src={thumbUrl}
                            alt={titleInfo.text}
                            loading="lazy"
                            onError={() =>
                              setFailedThumbs((prev) => ({ ...prev, [thumbKey]: true }))
                            }
                          />
                        ) : (
                          <span
                            className="zf-thumb-placeholder"
                            aria-label={`${gameName(match.game)} match`}
                            style={{
                              position: 'absolute',
                              inset: 0,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 4,
                              background: theme.gradient,
                              boxShadow: `inset 0 0 0 1px ${theme.accent}40`,
                              color: theme.accent,
                              fontWeight: 750,
                              fontSize: 11,
                              letterSpacing: '0.4px',
                            }}
                          >
                            <GameEmblem game={match.game} size={28} />
                            {theme.id === 'universal' ? gameShortName(match.game) : theme.shortCode}
                          </span>
                        )}
                        <span
                          className="zf-match-dur-tag"
                          title={
                            gameplaySec != null
                              ? `Match ${formatDuration(gameplaySec)} · whole recording ${formatDuration(match.duration_sec)}`
                              : undefined
                          }
                        >
                          {live ? <span style={{ color: 'var(--rec, #ff4d4f)' }}>● REC</span> : finishing ? '…' : formatDuration(gameplaySec ?? match.duration_sec)}
                        </span>
                      </div>

                      <div className="zf-match-meta" style={{ gap: 4 }}>
                        {/* Line 1: Clean Map / Match Title + optional crisp WIN/LOSS badge */}
                        <div className="zf-match-title-line">
                          <GameEmblem game={match.game} size={18} label={gameName(match.game)} />
                          <span className={`zf-match-title ${titleInfo.unlabeled ? 'unlabeled' : ''}`}>
                            {titleInfo.text}
                          </span>
                          {resBadge && (
                            <span className={`zf-result-pill ${resBadge.cls}`}>{resBadge.label}</span>
                          )}
                        </div>

                        {(primaryHero || pills.scoreSummary) && (
                          <div style={{ display: 'flex', gap: 4, alignItems: 'center', flexWrap: 'nowrap', minWidth: 0, overflow: 'hidden' }}>
                            {primaryHero && (
                              <HeroPill
                                theme={theme}
                                value={primaryHero}
                                extraCount={extraHeroCount}
                                title={heroTitle}
                              />
                            )}
                            {pills.scoreSummary && <ScorePill value={pills.scoreSummary} />}
                          </div>
                        )}

                        {/* Line 2: Clean unified meta line */}
                        <div className="zf-match-foot">
                          <span
                            title={subParts.join(' · ')}
                            style={{
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              minWidth: 0,
                            }}
                          >
                            {subParts.join(' · ')}
                          </span>
                          <span
                            className="mono"
                            style={{
                              flex: 'none',
                              fontSize: 11,
                              color: 'var(--ink-dim)',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                            }}
                          >
                            {match.has_pinned && (
                              <span title="Pinned">
                                <Pin size={10} style={{ color: 'var(--accent)' }} />
                              </span>
                            )}
                            {match.favorite_count > 0 && (
                              <span
                                style={{ color: '#facc15', fontWeight: 650 }}
                                title={`${match.favorite_count} ${match.favorite_count === 1 ? 'favorite' : 'favorites'}`}
                              >
                                ★ {match.favorite_count}
                              </span>
                            )}
                            {match.suggested_count > 0 && (
                              <span
                                style={{ color: '#22d3ee' }}
                                title={`${match.suggested_count} suggested ${match.suggested_count === 1 ? 'highlight' : 'highlights'}`}
                              >
                                ✦ {match.suggested_count}
                              </span>
                            )}
                          </span>
                        </div>
                      </div>

                      {props.onDeleteMatch && !live && (
                        <button
                          type="button"
                          className="zf-match-del-btn"
                          title={
                            match.clip_count <= 1
                              ? `Delete "${titleInfo.text}"`
                              : `Delete "${titleInfo.text}" and all ${match.clip_count} recordings`
                          }
                          aria-label={`Delete ${titleInfo.text}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void props.onDeleteMatch?.(match);
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          ))
        )}
        {props.matches.length > 0 && props.hasMore && props.onLoadMore && (
          <div style={{ padding: '10px 6px 2px', textAlign: 'center' }}>
            <button type="button" className="zf-btn" disabled={props.loadingMore} onClick={props.onLoadMore}>
              {props.loadingMore ? 'Loading…' : 'Load more'}
            </button>
            <div style={{ marginTop: 6, fontSize: 11, color: 'var(--ink-muted)' }}>
              {props.totalMatches != null
                ? `${props.matches.length} of ${props.totalMatches} shown`
                : `${props.matches.length} shown, older ones are not loaded yet`}
            </div>
          </div>
        )}
      </div>

      {renderStorageFooter()}
    </aside>
  );
}
