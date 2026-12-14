import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Film,
  FolderOpen,
  Pin,
  RefreshCw,
  Search,
  Wand2,
} from 'lucide-react';
import type {
  ClipRecord,
  GameId,
  MarkerKind,
  MarkerRecord,
  MatchFilterKey,
  MatchSortKey,
  MatchSummary,
  Ow2MapEntry,
  StorageQuotaStatus,
  ValorantMapEntry,
} from '../types';

interface MatchSidebarProps {
  matches: MatchSummary[];
  mapCatalog: Ow2MapEntry[];
  valorantMapCatalog?: ValorantMapEntry[];
  gameFilter?: 'all' | GameId;
  selectedMatchId: string | null;
  selectedClipId: string | null;
  sort: MatchSortKey;
  filter: MatchFilterKey;
  search: string;
  storage: StorageQuotaStatus | null;
  scanningFolder: boolean;
  analyzingMatchId?: string | null;
  onSortChange: (sort: MatchSortKey) => void;
  onFilterChange: (filter: MatchFilterKey) => void;
  onGameFilterChange?: (game: 'all' | GameId) => void;
  onSearchChange: (q: string) => void;
  onSelectMatch: (match: MatchSummary) => void;
  onSelectClip: (match: MatchSummary, clip: ClipRecord) => void;
  onSelectMarker?: (marker: MarkerRecord) => void;
  onSaveMatchMeta: (
    matchId: string,
    mapName: string | null,
    gameMode: string | null,
    result?: string | null,
  ) => Promise<void>;
  onBuildMatchReel: (match: MatchSummary) => void;
  onAnalyzeMatch?: (match: MatchSummary) => void;
  onScanFolder: () => void;
  onOpenFolder: () => void;
}

const MARKER_GLYPH: Record<MarkerKind, { glyph: string; label: string; color: string }> = {
  potg: { glyph: '★', label: 'POTG', color: 'var(--pin-potg)' },
  ace: { glyph: '♛', label: 'ACE', color: 'var(--pin-ace)' },
  clutch: { glyph: '❖', label: 'Clutch', color: 'var(--pin-clutch)' },
  victory: { glyph: '▲', label: 'Win', color: 'var(--pin-victory)' },
  defeat: { glyph: '▼', label: 'Loss', color: 'var(--pin-defeat)' },
  multikill: { glyph: '✦', label: 'Multi', color: 'var(--pin-multikill)' },
  kill: { glyph: '◆', label: 'Kill', color: 'var(--pin-kill)' },
  death: { glyph: '×', label: 'Death', color: 'var(--pin-death)' },
  spike_plant: { glyph: '◎', label: 'Spike', color: 'var(--pin-spike)' },
  round_start: { glyph: '▸', label: 'Round', color: 'var(--pin-round)' },
  hype: { glyph: '∿', label: 'Hype', color: 'var(--pin-hype)' },
  laugh: { glyph: '☺', label: 'Laugh', color: 'var(--pin-laugh)' },
  rage: { glyph: 'ϟ', label: 'Rage', color: 'var(--pin-rage)' },
  bookmark: { glyph: '⚑', label: 'F10', color: 'var(--pin-bookmark)' },
};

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

function formatGameName(game: string): string {
  if (game === 'overwatch2') return 'Overwatch 2';
  if (game === 'valorant') return 'Valorant';
  if (game === 'marvel_rivals') return 'Marvel Rivals';
  return 'PC Capture';
}

function formatGameBadge(game: string): string {
  if (game === 'overwatch2') return 'OW2';
  if (game === 'valorant') return 'VAL';
  if (game === 'marvel_rivals') return 'MR';
  return 'PC';
}

function isReplayOnlyMatch(match: MatchSummary): boolean {
  return match.clips.length > 0 && match.clips.every((c) => c.source_type === 'replay');
}

function formatUniformMatchTitle(match: MatchSummary): { text: string; unlabeled: boolean } {
  if (match.map_name && match.map_name.trim()) {
    return { text: match.map_name.trim(), unlabeled: false };
  }
  if (isReplayOnlyMatch(match)) {
    return {
      text: match.clips.length === 1 ? 'Quick Replay' : `Quick Clips (${match.clips.length})`,
      unlabeled: true,
    };
  }
  return { text: 'Unlabeled Match', unlabeled: true };
}

function formatResultBadge(match: MatchSummary): { label: string; cls: string } {
  if (match.result === 'victory') return { label: 'WIN', cls: 'win' };
  if (match.result === 'defeat') return { label: 'LOSS', cls: 'loss' };
  if (match.result === 'draw') return { label: 'DRAW', cls: 'draw' };
  if (isReplayOnlyMatch(match)) return { label: 'CLIPS', cls: 'clips' };
  return { label: '—', cls: '' };
}

function formatModeBadge(match: MatchSummary): string {
  if (match.game_mode && match.game_mode.trim()) {
    return formatModeLabel(match.game_mode);
  }
  return isReplayOnlyMatch(match) ? 'Replays' : 'Full Match';
}

function formatChildLabel(clip: ClipRecord, index: number, totalSegments: number): string {
  if (clip.source_type === 'segment') {
    return totalSegments <= 1 ? 'Full Match Recording' : `Match Segment ${index + 1}`;
  }
  if (/laugh/i.test(clip.title)) return 'Laugh Clip';
  if (/rage/i.test(clip.title)) return 'Rage Clip';
  if (/hype/i.test(clip.title)) return 'Hype Clip';
  return 'F8 Replay';
}

const OW2_MODES = ['escort', 'hybrid', 'control', 'push', 'flashpoint', 'clash'] as const;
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

function formatModeLabel(mode: string): string {
  return mode
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export function MatchSidebar(props: MatchSidebarProps) {
  const [focusedMatchId, setFocusedMatchId] = useState<string | null>(null);
  const [editingMeta, setEditingMeta] = useState(false);
  const [draftMap, setDraftMap] = useState('');
  const [draftMode, setDraftMode] = useState('');
  const [draftResult, setDraftResult] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});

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
      const key = `${formatDateBucket(m.started_at)}  /  ${formatGameName(m.game)}`;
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
      );
      setEditingMeta(false);
    } finally {
      setSavingMeta(false);
    }
  };

  const quotaPct = props.storage ? Math.min(100, Math.round(props.storage.usagePercent)) : 0;

  // ============================================================================
  // LEVEL 2: FOCUSED MATCH VIEW — Exclusively shows ONE match and its clips
  // ============================================================================
  if (focusedMatch) {
    const titleInfo = formatUniformMatchTitle(focusedMatch);
    const resBadge = formatResultBadge(focusedMatch);
    const modeLabel = formatModeBadge(focusedMatch);
    const totalSegments = focusedMatch.clips.filter((c) => c.source_type === 'segment').length;
    const activeClip =
      focusedMatch.clips.find((c) => c.id === props.selectedClipId) ?? focusedMatch.clips[0] ?? null;
    const activeMarkers = (activeClip?.markers ?? [])
      .filter((m) => !m.dismissed && m.review_state !== 'rejected')
      .sort((a, b) => a.timestamp_sec - b.timestamp_sec);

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
              }}
            >
              <ArrowLeft size={13} />
              All Sessions
            </button>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-dim)', marginRight: 4 }}>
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
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ padding: '2px 6px', fontSize: 11 }}
                title="Edit map, mode, and match result"
                onClick={() => (editingMeta ? setEditingMeta(false) : openEditor(focusedMatch))}
              >
                <Edit3 size={11} />
                Edit
              </button>
            </div>

            <div className="zf-match-badges-row" style={{ flexWrap: 'wrap' }}>
              <span className="zf-result-pill clips">{formatGameBadge(focusedMatch.game)}</span>
              <span className={`zf-result-pill ${resBadge.cls}`}>{resBadge.label}</span>
              <span className="zf-mode-tag">{modeLabel}</span>
              <span className="zf-match-time mono">
                {formatDuration(focusedMatch.duration_sec)} · {formatClockTime(focusedMatch.started_at)}
              </span>
            </div>

            {editingMeta && (
              <div className="zf-map-editor" style={{ margin: '2px 0 0' }}>
                <input
                  type="text"
                  list={focusedMatch.game === 'valorant' ? 'zf-valorant-map-list' : 'zf-ow2-map-list'}
                  className="zf-input"
                  placeholder={
                    focusedMatch.game === 'valorant'
                      ? 'Map (Ascent, Bind, Haven…)'
                      : "Map (King's Row, Suravasa…)"
                  }
                  value={draftMap}
                  onChange={(e) => {
                    const val = e.target.value;
                    setDraftMap(val);
                    if (focusedMatch.game === 'valorant') {
                      const hit = (props.valorantMapCatalog ?? []).find(
                        (m) => m.canonical.toLowerCase() === val.trim().toLowerCase(),
                      );
                      if (hit && hit.mode === 'team_deathmatch') setDraftMode('team_deathmatch');
                    } else {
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
                    value={draftMode}
                    onChange={(e) => setDraftMode(e.target.value)}
                  >
                    <option value="">Mode (auto)</option>
                    {(focusedMatch.game === 'valorant' ? VALORANT_MODES : OW2_MODES).map((mode) => (
                      <option key={mode} value={mode}>
                        {formatModeLabel(mode)}
                      </option>
                    ))}
                  </select>
                  <select
                    className="zf-select"
                    style={{ width: 82 }}
                    value={draftResult}
                    onChange={(e) => setDraftResult(e.target.value)}
                  >
                    <option value="">Result</option>
                    <option value="victory">Win</option>
                    <option value="defeat">Loss</option>
                    <option value="draw">Draw</option>
                  </select>
                </div>
                <div className="zf-map-editor-row" style={{ justifyContent: 'flex-end' }}>
                  <button
                    type="button"
                    className="zf-btn"
                    onClick={() => setEditingMeta(false)}
                  >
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

            <div className="zf-match-quick-bar" style={{ padding: 0 }}>
              {props.onAnalyzeMatch && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ flex: 1, padding: '5px 8px', fontSize: 11.5 }}
                  disabled={props.analyzingMatchId === focusedMatch.id}
                  onClick={() => props.onAnalyzeMatch?.(focusedMatch)}
                  title="Idle-gated match scan (Kills, Deaths, POTG, Win/Loss & Audio)"
                >
                  <Wand2 size={12} />
                  {props.analyzingMatchId === focusedMatch.id ? 'Analyzing…' : 'Analyze'}
                </button>
              )}
              <button
                type="button"
                className="zf-btn"
                style={{ flex: 1, padding: '5px 8px', fontSize: 11.5 }}
                onClick={() => props.onBuildMatchReel(focusedMatch)}
              >
                <Film size={12} />
                Build Reel
              </button>
            </div>
          </div>
        </div>

        <div className="zf-focus-section-label">
          Clips in this match ({focusedMatch.clips.length})
        </div>

        <div className="zf-focus-clip-list">
          {focusedMatch.clips.map((clip, ci) => {
            const childActive = clip.id === activeClip?.id;
            const visibleMarkers = (clip.markers ?? []).filter(
              (m) => !m.dismissed && m.review_state !== 'rejected',
            );
            const kills = visibleMarkers.filter(
              (m) => m.kind === 'kill' || m.kind === 'multikill' || m.kind === 'ace' || m.kind === 'clutch',
            ).length;
            const deaths = visibleMarkers.filter((m) => m.kind === 'death').length;
            const vocals = visibleMarkers.filter(
              (m) => m.kind === 'laugh' || m.kind === 'rage' || m.kind === 'hype',
            ).length;
            const hasPotg = visibleMarkers.some((m) => m.kind === 'potg');

            return (
              <div
                key={clip.id}
                className={`zf-focus-clip-card ${childActive ? 'active' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => props.onSelectClip(focusedMatch, clip)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    props.onSelectClip(focusedMatch, clip);
                  }
                }}
              >
                <span className="zf-clip-child-type">
                  {clip.source_type === 'segment' ? (totalSegments <= 1 ? 'FULL' : `S${ci + 1}`) : 'F8'}
                </span>
                <div className="zf-focus-clip-meta">
                  <div className="zf-focus-clip-title" title={clip.title}>
                    {formatChildLabel(clip, ci, totalSegments)}
                  </div>
                  <div className="zf-focus-clip-sub">
                    <span className="mono">{formatDuration(clip.duration_sec)}</span>
                    {hasPotg && <span style={{ color: 'var(--pin-potg)' }}>★ POTG</span>}
                    {kills > 0 && <span style={{ color: 'var(--pin-kill)' }}>◆ {kills}</span>}
                    {deaths > 0 && <span style={{ color: 'var(--pin-death)' }}>× {deaths}</span>}
                    {vocals > 0 && <span style={{ color: 'var(--pin-laugh)' }}>☺ {vocals}</span>}
                    {visibleMarkers.length === 0 && (
                      <span style={{ color: 'var(--ink-dim)' }}>No markers</span>
                    )}
                  </div>
                </div>
                {clip.pinned && <Pin size={11} style={{ color: 'var(--accent)', flex: 'none' }} />}
              </div>
            );
          })}

          {activeMarkers.length > 0 && (
            <div className="zf-focus-marker-list">
              <div
                className="zf-focus-section-label"
                style={{ padding: '2px 2px 4px' }}
              >
                Moments in active clip ({activeMarkers.length})
              </div>
              {activeMarkers.slice(0, 30).map((m) => {
                const meta = MARKER_GLYPH[m.kind] ?? MARKER_GLYPH.bookmark;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className="zf-focus-marker-row"
                    onClick={() => props.onSelectMarker?.(m)}
                    title={m.label}
                  >
                    <span style={{ color: meta.color, fontWeight: 650, flex: 'none' }}>
                      {meta.glyph} {meta.label}
                    </span>
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        textAlign: 'left',
                      }}
                    >
                      {m.label}
                    </span>
                    <span className="mono" style={{ fontSize: 10, color: 'var(--ink-dim)', flex: 'none' }}>
                      {formatDuration(m.timestamp_sec)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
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

        {props.storage && (
          <div className="zf-sidebar-footer">
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Storage quota</span>
              <span className="mono">
                {props.storage.usedGb.toFixed(1)} / {props.storage.maxStorageGb} GB
              </span>
            </div>
            <div className="zf-quota-bar">
              <div
                className={`zf-quota-fill ${quotaPct >= 82 ? 'warn' : ''}`}
                style={{ width: `${quotaPct}%` }}
              />
            </div>
          </div>
        )}
      </aside>
    );
  }

  // ============================================================================
  // LEVEL 1: UNIFORM MATCH LIST — Consistent 3-row cards, click to Focus
  // ============================================================================
  return (
    <aside className="zf-sidebar" aria-label="Match Sessions">
      <div className="zf-sidebar-head">
        <div className="zf-sidebar-top">
          <h2>Sessions</h2>
          <div className="zf-sidebar-actions">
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
          <div style={{ position: 'relative', minWidth: 0 }}>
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
              placeholder="Search map or clip..."
              value={props.search}
              onChange={(e) => props.onSearchChange(e.target.value)}
              style={{ width: '100%', paddingLeft: 26 }}
            />
          </div>
          <select
            className="zf-select"
            aria-label="Sort matches"
            value={props.sort}
            onChange={(e) => props.onSortChange(e.target.value as MatchSortKey)}
          >
            <option value="newest">Newest</option>
            <option value="longest">Longest</option>
            <option value="highlights">Highlights</option>
            <option value="largest">Largest</option>
          </select>
        </div>

        <div className="zf-filter-row" role="group" aria-label="Filter matches">
          {(
            [
              ['all', 'All'],
              ['kill', '◆ Kill'],
              ['laugh', '☺ Laugh'],
              ['rage', 'ϟ Rage'],
              ['pinned', '★ Pinned'],
            ] as Array<[MatchFilterKey, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`zf-filter-chip ${props.filter === key ? 'active' : ''}`}
              onClick={() => props.onFilterChange(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {props.onGameFilterChange && (
          <div className="zf-filter-row" role="group" aria-label="Filter by game">
            {(
              [
                ['all', 'All Games'],
                ['overwatch2', 'OW2'],
                ['valorant', 'Valorant'],
              ] as Array<['all' | GameId, string]>
            ).map(([gKey, label]) => (
              <button
                key={gKey}
                type="button"
                className={`zf-filter-chip ${(props.gameFilter ?? 'all') === gKey ? 'active' : ''}`}
                onClick={() => props.onGameFilterChange?.(gKey)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="zf-match-list">
        {props.matches.length === 0 ? (
          <div style={{ padding: '22px 10px', color: 'var(--ink-muted)', fontSize: 12, lineHeight: 1.5 }}>
            No matches found for this filter.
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
                    ? `/api/clips/${encodeURIComponent(match.hero_clip_id)}/thumb?t=${match.hero_thumb_sec}&w=240`
                    : null;
                const titleInfo = formatUniformMatchTitle(match);
                const resBadge = formatResultBadge(match);
                const modeLabel = formatModeBadge(match);
                const totalKills =
                  (match.marker_counts.kill ?? 0) +
                  (match.marker_counts.multikill ?? 0) +
                  (match.marker_counts.ace ?? 0);

                return (
                  <div
                    key={match.id}
                    className={`zf-match-card ${isSelected ? 'selected' : ''}`}
                  >
                    <div
                      className="zf-match-row"
                      role="button"
                      tabIndex={0}
                      title="Click to focus on this match's clips"
                      onClick={() => enterFocus(match)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          enterFocus(match);
                        }
                      }}
                    >
                      <div className="zf-match-thumb">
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
                          <span className="zf-thumb-placeholder">{formatGameBadge(match.game)}</span>
                        )}
                        <span className="zf-match-game-tag">{formatGameBadge(match.game)}</span>
                        <span className="zf-match-dur-tag">{formatDuration(match.duration_sec)}</span>
                      </div>

                      <div className="zf-match-meta">
                        {/* Row 1: Full-width Uniform Map / Match Identity */}
                        <div className="zf-match-title-line">
                          <span className={`zf-match-title ${titleInfo.unlabeled ? 'unlabeled' : ''}`}>
                            {titleInfo.text}
                          </span>
                          <ChevronRight size={13} style={{ color: 'var(--ink-dim)', flex: 'none' }} />
                        </div>

                        {/* Row 2: Uniform Result + Mode + Time Strip */}
                        <div className="zf-match-badges-row">
                          <span className={`zf-result-pill ${resBadge.cls}`}>{resBadge.label}</span>
                          <span className="zf-mode-tag">{modeLabel}</span>
                          <span className="zf-match-time">
                            {props.sort !== 'newest' ? `${formatDateBucket(match.started_at)} · ` : ''}
                            {formatClockTime(match.started_at)}
                          </span>
                        </div>

                        {/* Row 3: Uniform Clip Count + Highlight Summary */}
                        <div className="zf-match-foot">
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            {match.clip_count} {match.clip_count === 1 ? 'clip' : 'clips'}
                            {match.has_pinned && <Pin size={10} style={{ color: 'var(--accent)' }} />}
                          </span>

                          <div className="zf-match-counts">
                            {(match.marker_counts.potg ?? 0) > 0 && (
                              <span className="zf-count-dot" style={{ color: 'var(--pin-potg)' }}>
                                ★ POTG
                              </span>
                            )}
                            {(match.marker_counts.ace ?? 0) > 0 && (
                              <span className="zf-count-dot" style={{ color: 'var(--pin-ace)' }}>
                                ♛ {match.marker_counts.ace}
                              </span>
                            )}
                            {totalKills > 0 && (
                              <span className="zf-count-dot" style={{ color: 'var(--pin-kill)' }}>
                                ◆ {totalKills}
                              </span>
                            )}
                            {match.marker_counts.laugh > 0 && (
                              <span className="zf-count-dot" style={{ color: 'var(--pin-laugh)' }}>
                                ☺ {match.marker_counts.laugh}
                              </span>
                            )}
                            {match.marker_counts.rage > 0 && (
                              <span className="zf-count-dot" style={{ color: 'var(--pin-rage)' }}>
                                ϟ {match.marker_counts.rage}
                              </span>
                            )}
                            {match.marker_counts.hype > 0 && (
                              <span className="zf-count-dot" style={{ color: 'var(--pin-hype)' }}>
                                ∿ {match.marker_counts.hype}
                              </span>
                            )}
                            {match.marker_counts.total === 0 && (
                              <span style={{ color: 'var(--ink-dim)', fontSize: 10 }}>Unscanned</span>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ))
        )}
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

      {props.storage && (
        <div className="zf-sidebar-footer">
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>Storage quota</span>
            <span className="mono">
              {props.storage.usedGb.toFixed(1)} / {props.storage.maxStorageGb} GB
            </span>
          </div>
          <div className="zf-quota-bar">
            <div
              className={`zf-quota-fill ${quotaPct >= 82 ? 'warn' : ''}`}
              style={{ width: `${quotaPct}%` }}
            />
          </div>
        </div>
      )}
    </aside>
  );
}
