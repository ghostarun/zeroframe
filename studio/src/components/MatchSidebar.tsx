import { useMemo, useState } from 'react';
import {
  ChevronDown,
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
  onSaveMatchMeta: (matchId: string, mapName: string | null, gameMode: string | null) => Promise<void>;
  onBuildMatchReel: (match: MatchSummary) => void;
  onAnalyzeMatch?: (match: MatchSummary) => void;
  onScanFolder: () => void;
  onOpenFolder: () => void;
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

function formatGameName(game: string): string {
  if (game === 'overwatch2') return 'Overwatch 2';
  if (game === 'valorant') return 'Valorant';
  if (game === 'marvel_rivals') return 'Marvel Rivals';
  return 'PC Capture';
}

function formatChildLabel(clip: ClipRecord, index: number): string {
  if (clip.source_type === 'segment') {
    return `Segment ${index + 1}`;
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
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [editingMatchId, setEditingMatchId] = useState<string | null>(null);
  const [draftMap, setDraftMap] = useState('');
  const [draftMode, setDraftMode] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});

  const hasMultipleGames = useMemo(() => {
    const games = new Set(props.matches.map((m) => m.game));
    return games.size > 1 || (props.gameFilter && props.gameFilter !== 'all');
  }, [props.matches, props.gameFilter]);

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

  const toggleExpand = (matchId: string) => {
    setExpandedIds((prev) => ({ ...prev, [matchId]: !prev[matchId] }));
  };

  const openEditor = (match: MatchSummary) => {
    setEditingMatchId(match.id);
    setDraftMap(match.map_name ?? '');
    setDraftMode(match.game_mode ?? '');
  };

  const handleSaveEditor = async (matchId: string) => {
    setSavingMeta(true);
    try {
      await props.onSaveMatchMeta(matchId, draftMap.trim() || null, draftMode.trim() || null);
      setEditingMatchId(null);
    } finally {
      setSavingMeta(false);
    }
  };

  const quotaPct = props.storage ? Math.min(100, Math.round(props.storage.usagePercent)) : 0;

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
              ['laugh', '☺ Laugh'],
              ['rage', 'ϟ Rage'],
              ['kill', '◆ Kill'],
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

        {hasMultipleGames && props.onGameFilterChange && (
          <div className="zf-filter-row" role="group" aria-label="Filter by game" style={{ marginTop: 4 }}>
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
                const isExpanded =
                  expandedIds[match.id] !== undefined
                    ? expandedIds[match.id]
                    : isSelected && match.clips.length > 1;
                const thumbKey = `${match.hero_clip_id ?? ''}_${match.hero_thumb_sec}`;
                const thumbUrl =
                  match.hero_clip_id && !failedThumbs[thumbKey]
                    ? `/api/clips/${encodeURIComponent(match.hero_clip_id)}/thumb?t=${match.hero_thumb_sec}&w=240`
                    : null;
                const displayTitle =
                  match.map_name ||
                  `${formatGameName(match.game)} Match`;
                const isEditing = editingMatchId === match.id;

                return (
                  <div
                    key={match.id}
                    className={`zf-match-card ${isSelected ? 'selected' : ''}`}
                  >
                    <div
                      className="zf-match-row"
                      role="button"
                      tabIndex={0}
                      onClick={() => props.onSelectMatch(match)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          props.onSelectMatch(match);
                        }
                      }}
                    >
                      <div className="zf-match-thumb">
                        {thumbUrl ? (
                          <img
                            src={thumbUrl}
                            alt={displayTitle}
                            loading="lazy"
                            onError={() =>
                              setFailedThumbs((prev) => ({ ...prev, [thumbKey]: true }))
                            }
                          />
                        ) : (
                          <span className="zf-thumb-placeholder">
                            {match.game === 'overwatch2' ? 'OW2' : match.game === 'valorant' ? 'VAL' : 'CLIP'}
                          </span>
                        )}
                        <span className="zf-match-dur-tag">{formatDuration(match.duration_sec)}</span>
                      </div>

                      <div className="zf-match-meta">
                        <div className="zf-match-title-line">
                          <span className={`zf-match-title ${match.map_name ? '' : 'unlabeled'}`}>
                            {displayTitle}
                          </span>
                          {match.game_mode && (
                            <span className="zf-mode-tag">{match.game_mode}</span>
                          )}
                          {match.result && (
                            <span
                              className="zf-mode-tag"
                              style={{
                                color:
                                  match.result === 'victory'
                                    ? 'var(--pin-victory)'
                                    : match.result === 'defeat'
                                      ? 'var(--pin-defeat)'
                                      : 'var(--ink-muted)',
                              }}
                            >
                              {match.result === 'victory' ? 'WIN' : match.result === 'defeat' ? 'LOSS' : 'DRAW'}
                            </span>
                          )}
                          <button
                            type="button"
                            className="zf-match-expand-btn"
                            title="Set map & mode"
                            style={{ marginLeft: 'auto', width: 18, height: 18 }}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isEditing) setEditingMatchId(null);
                              else openEditor(match);
                            }}
                          >
                            <Edit3 size={11} />
                          </button>
                        </div>

                        <div className="zf-match-sub">
                          <span>
                            {props.sort !== 'newest' ? `${formatDateBucket(match.started_at)} · ` : ''}
                            {formatClockTime(match.started_at)}
                          </span>
                          <span>·</span>
                          <span>
                            {match.clip_count} {match.clip_count === 1 ? 'clip' : 'clips'}
                          </span>
                          {match.has_pinned && <Pin size={10} style={{ color: 'var(--accent)' }} />}
                        </div>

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
                          {(match.marker_counts.clutch ?? 0) > 0 && (
                            <span className="zf-count-dot" style={{ color: 'var(--pin-clutch)' }}>
                              ❖ {match.marker_counts.clutch}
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
                          {match.marker_counts.kill + match.marker_counts.multikill > 0 && (
                            <span className="zf-count-dot" style={{ color: 'var(--pin-kill)' }}>
                              ◆ {match.marker_counts.kill + match.marker_counts.multikill}
                            </span>
                          )}
                          {match.marker_counts.hype > 0 && (
                            <span className="zf-count-dot" style={{ color: 'var(--pin-hype)' }}>
                              ∿ {match.marker_counts.hype}
                            </span>
                          )}
                          {match.marker_counts.bookmark > 0 && (
                            <span className="zf-count-dot" style={{ color: 'var(--pin-bookmark)' }}>
                              ⚑ {match.marker_counts.bookmark}
                            </span>
                          )}
                          {match.marker_counts.total === 0 && (
                            <span style={{ color: 'var(--ink-dim)', fontSize: 10.5 }}>
                              Unscanned
                            </span>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        className="zf-match-expand-btn"
                        aria-label={isExpanded ? 'Collapse match clips' : 'Expand match clips'}
                        aria-expanded={isExpanded}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleExpand(match.id);
                        }}
                      >
                        {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      </button>
                    </div>

                    {isEditing && (
                      <div className="zf-map-editor" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="text"
                          list={match.game === 'valorant' ? 'zf-valorant-map-list' : 'zf-ow2-map-list'}
                          className="zf-input"
                          placeholder={
                            match.game === 'valorant'
                              ? 'Map name (e.g. Ascent, Bind, Haven)'
                              : "Map name (e.g. King's Row, Dorado)"
                          }
                          value={draftMap}
                          onChange={(e) => {
                            const val = e.target.value;
                            setDraftMap(val);
                            if (match.game === 'valorant') {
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
                            {(match.game === 'valorant' ? VALORANT_MODES : OW2_MODES).map((mode) => (
                              <option key={mode} value={mode}>
                                {formatModeLabel(mode)}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="zf-cta zf-cta-sm"
                            disabled={savingMeta}
                            onClick={() => void handleSaveEditor(match.id)}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            className="zf-btn"
                            onClick={() => setEditingMatchId(null)}
                          >
                            ×
                          </button>
                        </div>
                      </div>
                    )}

                    {isExpanded && (
                      <div className="zf-clip-children">
                        {match.clips.map((clip, ci) => {
                          const childActive = clip.id === props.selectedClipId;
                          const markerCnt = (clip.markers ?? []).filter(
                            (m) => !m.dismissed && m.kind !== 'death',
                          ).length;
                          return (
                            <div
                              key={clip.id}
                              className={`zf-clip-child ${childActive ? 'active' : ''}`}
                              role="button"
                              tabIndex={0}
                              onClick={() => props.onSelectClip(match, clip)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  props.onSelectClip(match, clip);
                                }
                              }}
                            >
                              <span className="zf-clip-child-type">
                                {clip.source_type === 'segment' ? `S${ci + 1}` : 'F8'}
                              </span>
                              <span className="zf-clip-child-title" title={clip.title}>
                                {formatChildLabel(clip, ci)}
                                {markerCnt > 0 ? ` · ${markerCnt}★` : ''}
                              </span>
                              <span className="zf-clip-child-dur">
                                {formatDuration(clip.duration_sec)}
                              </span>
                            </div>
                          );
                        })}
                        <div className="zf-match-quick-bar" style={{ display: 'flex', gap: 6 }}>
                          {props.onAnalyzeMatch && (
                            <button
                              type="button"
                              className="zf-btn"
                              style={{ flex: 1, padding: '4px 8px', fontSize: 11 }}
                              disabled={props.analyzingMatchId === match.id}
                              onClick={() => props.onAnalyzeMatch?.(match)}
                              title="Queue idle-gated match analysis (Kills, Deaths, POTG, Win/Loss)"
                            >
                              <Wand2 size={11} />
                              {props.analyzingMatchId === match.id ? 'Analyzing…' : 'Analyze'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="zf-btn"
                            style={{ flex: 1, padding: '4px 8px', fontSize: 11 }}
                            onClick={() => props.onBuildMatchReel(match)}
                          >
                            <Film size={11} />
                            Build reel
                          </button>
                        </div>
                      </div>
                    )}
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
