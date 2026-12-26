import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { listName, plainTitle } from '../../utils/gameNames';
import { keptReasonText, previewRow, recommendationText, smartFilterText } from '../../utils/libraryText';
import { boardTimeText, kdaText } from '../../utils/matchStatsText';
import { matchTypeLabel } from '../../utils/matchType';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { fetchFromEngine } from '../../api';
import type { DeletedMediaItem, MatchStats } from '../../types';
import { clock, gameName, nightDay, plural } from '../../next/lib';
import { Sheet } from '../../next/Sheet';
import { Btn, GameLogo, Icon, IconBtn, Pop, Row, Select, Thumb, Tick } from '../../next/ui';
import './files.css';

// ─── Public props ────────────────────────────────────────────────────────────
export interface LibraryViewProps {
  /** No pictures are made while the player is in the game; missing ones are asked for again afterwards. */
  previewsPaused?: boolean;

  onOpenMatch: (matchId: string, clipId?: string) => void;
  onToast?: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  onLibraryChanged?: () => void;
  /** Matches and clips that are deleted or in the undo time of a delete. */
  hiddenIds?: ReadonlySet<string>;
  onRestored?: (item: DeletedMediaItem) => void;
  /** Back to Settings, Storage. */
  onBack?: () => void;
  scanning?: boolean;
  /** The test version never deletes a video. */
  readOnly?: boolean;
}

// ─── Local contract (standalone: no coupling to api.ts) ─────────────────────
type Tone = 'mint' | 'amber' | 'danger' | 'accent' | 'muted';
type SortKey =
  | 'newest'
  | 'oldest'
  | 'largest'
  | 'smallest'
  | 'longest'
  | 'shortest'
  | 'highlights'
  | 'unreviewed';
type TableCol = 'title' | 'game' | 'date' | 'duration' | 'size' | 'highlights' | 'recommendation';

interface LibraryItem {
  key: string;
  matchId: string;
  heroClipId?: string;
  title: string;
  game: string;
  kind: 'match' | 'replay' | 'other';
  map: string | null;
  hero: string | null;
  matchType: string | null;
  createdAt: number;
  durationSec: number;
  gameplayDurationSec: number | null;
  matchStats: MatchStats | null;
  sizeBytes: number;
  highlightCount: number;
  favoriteCount: number;
  pinned: boolean;
  reviewed: boolean;
  thumbUrl: string | null;
  recLabel: string | null;
  recTone: Tone;
}

interface SmartChip {
  id: string;
  label: string;
  count: number;
  bytes: number;
}

/** One answer of the server; the totals cover every matching recording, not only the ones in `items`. */
interface LibraryPage {
  items: LibraryItem[];
  chips: SmartChip[];
  total: number;
  totalBytes: number;
  nextOffset: number;
  hasMore: boolean;
}

interface CleanupPreview {
  previewToken: string;
  itemCount: number;
  reclaimableBytes: number;
  skippedProtectedCount: number;
  skippedLockedCount: number;
  recentMatchCount: number;
  titles: string[];
  /** One line for every chosen recording that stays, with the reason. */
  kept: string[];
}

interface Filters {
  game: string;
  type: string;
  mode: string;
  protection: string;
  review: string;
  date: string;
  minSize: string;
}

type PendingCleanup = {
  label: string;
  action: 'clear_remux' | 'empty_recycle' | 'empty_deleted' | 'selection';
  keys?: string[];
  preview: CleanupPreview;
};

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const PAGE_SIZE = 60;
const MAX_PAGE_SIZE = 200;
const DEFAULT_FILTERS: Filters = {
  game: 'all',
  type: 'all',
  mode: 'all',
  protection: 'all',
  review: 'all',
  date: 'all',
  minSize: 'any',
};

const SORT_OPTIONS: Array<{ value: SortKey; label: string }> = [
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
  { value: 'largest', label: 'Largest' },
  { value: 'smallest', label: 'Smallest' },
  { value: 'longest', label: 'Longest' },
  { value: 'shortest', label: 'Shortest' },
  { value: 'highlights', label: 'Most highlights' },
  { value: 'unreviewed', label: 'Not scanned first' },
];

const FILTER_DEFS: Array<{ key: keyof Filters; label: string; options: Array<[string, string]> }> = [
  { key: 'game', label: 'Game', options: [['all', 'All'], ['overwatch2', 'OW2'], ['valorant', 'VALORANT'], ['the_finals', 'THE FINALS'], ['other', 'Other']] },
  { key: 'type', label: 'Type', options: [['all', 'All'], ['match', 'Full matches'], ['replay', 'Saved clips']] },
  { key: 'mode', label: 'Mode', options: [['all', 'All'], ['competitive', 'Competitive'], ['quick_play', 'Quick play / Unrated'], ['other', 'Other modes'], ['unknown', 'Not known']] },
  { key: 'protection', label: 'Protection', options: [['all', 'All'], ['protected', 'Protected'], ['reclaimable', 'Not protected']] },
  { key: 'review', label: 'Scan', options: [['all', 'All'], ['unreviewed', 'Not scanned'], ['reviewed', 'Scanned']] },
  { key: 'date', label: 'Date', options: [['all', 'All'], ['24h', 'Last 24 hours'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days']] },
  { key: 'minSize', label: 'Size', options: [['any', 'Any'], ['500mb', '> 500 MB'], ['1gb', '> 1 GB'], ['2gb', '> 2 GB']] },
];

const TABLE_COLS: Array<{ key: TableCol; label: string }> = [
  { key: 'title', label: 'Recording' },
  { key: 'date', label: 'Played' },
  { key: 'duration', label: 'Length' },
  { key: 'highlights', label: 'Moments' },
  { key: 'recommendation', label: 'What we suggest' },
  { key: 'size', label: 'Size' },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;
const pick = (o: Rec, ...keys: string[]): unknown => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};
const num = (v: unknown, d = 0): number => {
  const n = typeof v === 'string' ? Number(v) : (v as number);
  return typeof n === 'number' && Number.isFinite(n) ? n : d;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const bool = (v: unknown): boolean => v === true || v === 1 || v === 'true';

function fmtBytes(b: number): string {
  if (b >= GB) return `${(b / GB).toFixed(b >= 10 * GB ? 0 : 1)} GB`;
  if (b >= MB) return `${Math.round(b / MB)} MB`;
  if (b > 0) return `${Math.max(1, Math.round(b / 1024))} KB`;
  return '0 B';
}
function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
}
/** The real day of a file, not the night it belongs to. */
function fmtDate(ms: number): string {
  if (!ms) return 'Not known';
  const d = new Date(ms);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `${nightDay(day)}${d.getFullYear() === new Date().getFullYear() ? '' : ` ${d.getFullYear()}`}, ${clock(d.toISOString())}`;
}
function toneFromLabel(label: string): Tone {
  const l = label.toLowerCase();
  if (/frozen|broken|corrupt|fail/.test(l)) return 'danger';
  if (/trim|old|unreviewed|huge|review/.test(l)) return 'amber';
  if (/pinned|keep|protect|keepsake/.test(l)) return 'accent';
  if (/safe|delete|free|reclaim/.test(l)) return 'mint';
  return 'muted';
}
const TONE_CLASS: Record<Tone, string> = { mint: 'win', amber: 'ac', danger: 'loss', accent: 'ac', muted: 'dim' };

function parseHeroBadge(item: LibraryItem): { label: string; extra: number; title: string } | null {
  const heroes = Array.isArray(item.matchStats?.heroesPlayed)
    ? [...item.matchStats!.heroesPlayed].filter((h) => h && h.hero).sort((a, b) => (b.pct || 0) - (a.pct || 0))
    : [];
  if (item.hero) {
    // The player's own pick wins over what was detected.
    const others = heroes.filter((h) => h.hero !== item.hero);
    return {
      label: item.hero,
      extra: others.length,
      title: others.length < heroes.length
        ? heroes.map((h) => `${h.hero} ${Math.round(h.pct)}%`).join(' · ')
        : item.hero,
    };
  }
  if (heroes.length > 0) {
    return {
      label: heroes[0]!.hero,
      extra: heroes.length - 1,
      title: heroes.map((h) => `${h.hero} ${Math.round(h.pct)}%`).join(' · '),
    };
  }
  return null;
}
function parseStatChip(item: LibraryItem): { text: string; title: string } | null {
  const kda = kdaText(item.game, item.matchStats?.playerStats);
  const boardTime = boardTimeText(item.matchStats);
  return kda && boardTime ? { ...kda, title: `${kda.title}, ${boardTime}` } : kda;
}
function normalizeItem(raw: unknown, idx: number): LibraryItem | null {
  if (!isRec(raw)) return null;
  const matchId = str(pick(raw, 'matchId', 'match_id', 'id')) ?? '';
  const key = str(pick(raw, 'key', 'itemKey')) ?? (matchId || `item-${idx}`);
  const kindRaw = String(pick(raw, 'kind', 'type', 'sourceKind') ?? '').toLowerCase();
  const kind: LibraryItem['kind'] = /replay|f8/.test(kindRaw) ? 'replay' : /match|full/.test(kindRaw) ? 'match' : 'other';
  const started = pick(raw, 'startedAt', 'started_at', 'createdAt', 'created_at', 'date');
  const ts = typeof started === 'number' ? started : started ? Date.parse(String(started)) : 0;
  let recLabel: string | null = null;
  let recTone: Tone | null = null;
  const rec = pick(raw, 'recommendation', 'rec');
  if (typeof rec === 'string') recLabel = rec;
  else if (isRec(rec)) {
    recLabel = str(pick(rec, 'label', 'text', 'title', 'kind'));
    const t = str(pick(rec, 'tone', 'color'));
    if (t === 'mint' || t === 'amber' || t === 'danger' || t === 'accent' || t === 'muted') recTone = t;
  }
  const gpRaw = pick(raw, 'gameplayDurationSec', 'gameplay_duration_sec');
  const gpNum = gpRaw !== undefined && gpRaw !== null ? num(gpRaw, -1) : -1;
  const msRaw = pick(raw, 'matchStats', 'match_stats');
  const matchStats = isRec(msRaw) ? (msRaw as unknown as MatchStats) : null;
  const pinned = bool(pick(raw, 'pinned', 'protected', 'hasPinned', 'has_pinned'));
  return {
    key,
    matchId: matchId || key,
    heroClipId: str(pick(raw, 'heroClipId', 'hero_clip_id')) ?? undefined,
    title: str(pick(raw, 'title', 'label', 'name')) ?? 'Untitled capture',
    game: str(pick(raw, 'game')) ?? 'other',
    kind,
    map: str(pick(raw, 'mapName', 'map_name', 'map')),
    hero: str(pick(raw, 'heroOrAgent', 'hero', 'agent', 'heroName', 'agentName', 'character')),
    matchType: matchTypeLabel(str(pick(raw, 'matchType'))),
    createdAt: Number.isFinite(ts) ? ts : 0,
    durationSec: num(pick(raw, 'durationSec', 'duration_sec', 'duration')),
    gameplayDurationSec: gpNum > 0 ? gpNum : null,
    matchStats,
    sizeBytes: num(pick(raw, 'sizeBytes', 'size_bytes', 'totalSizeBytes', 'total_size_bytes', 'size')),
    highlightCount: num(pick(raw, 'highlightCount', 'highlight_count', 'highlights')),
    favoriteCount: num(pick(raw, 'favoriteCount', 'favorite_count', 'favorites')),
    pinned,
    reviewed: bool(pick(raw, 'reviewed', 'isReviewed')),
    thumbUrl: str(pick(raw, 'thumbUrl', 'thumb_url', 'thumbnail')),
    recLabel: recLabel && recommendationText(recLabel).replace(/^Quick review before deleting$/, 'Check, then delete'),
    recTone: recTone ?? (recLabel ? toneFromLabel(recLabel) : 'muted'),
  };
}

function normalizeSmart(raw: unknown): SmartChip[] {
  if (!Array.isArray(raw)) return [];
  const out: SmartChip[] = [];
  for (const r of raw) {
    if (!isRec(r)) continue;
    const id = str(pick(r, 'id', 'key', 'slug'));
    if (!id) continue;
    const gb = pick(r, 'gb');
    out.push({
      id,
      label: smartFilterText(id, str(pick(r, 'label', 'title', 'name')) ?? id),
      count: num(pick(r, 'count', 'total')),
      bytes: gb !== undefined ? num(gb) * GB : num(pick(r, 'bytes', 'sizeBytes', 'size_bytes')),
    });
  }
  return out;
}

const itemName = (i: LibraryItem): string => listName({ map: i.map, title: i.title, game: i.game, savedClip: i.kind === 'replay' });

/** The name as in the list, else the player's own title or the game, with the date. */
function previewName(i: Rec, shown: LibraryItem[]): string {
  const item = previewRow(i, shown);
  const name = item ? itemName(item) : plainTitle(str(i.title) ?? '', '');
  const ts = item ? item.createdAt : Date.parse(str(i.createdAt) ?? '');
  return Number.isFinite(ts) && ts > 0 ? `${name}, ${fmtDate(ts)}` : name;
}

function normalizePreview(raw: unknown, shown: LibraryItem[]): CleanupPreview | null {
  if (!isRec(raw)) return null;
  const token = str(raw.previewToken);
  if (!token) return null;
  const items = Array.isArray(raw.items) ? raw.items : [];
  const kept = (Array.isArray(raw.skippedProtected) ? raw.skippedProtected : []).filter(isRec).map((k) => {
    const [kind, id] = (str(k.key) ?? '').split(/:(.*)/);
    const name = previewName({ title: k.title, ...(kind === 'match' ? { matchId: id } : { id }) }, shown);
    return `${name} ${keptReasonText(str(k.reason) ?? '', kind)}`;
  });
  return {
    kept,
    previewToken: token,
    itemCount: num(raw.itemCount, items.length),
    reclaimableBytes: num(raw.reclaimableBytes),
    skippedProtectedCount: num(raw.skippedProtectedCount),
    skippedLockedCount: num(raw.skippedLockedCount),
    recentMatchCount: num(raw.recentMatchCount),
    titles: items.slice(0, 6).map((i) => (isRec(i) ? previewName(i, shown) : 'Recording')),
  };
}

async function jsonFetch<T = unknown>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetchFromEngine(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }
  if (!res.ok) {
    const e = isRec(parsed) ? str(parsed.error) ?? str(parsed.detail) : null;
    throw new Error(e ?? `HTTP ${res.status}`);
  }
  return parsed as T;
}

/** Table column sort. The sort menu is applied by the server, so its order also holds across pages. */
function sortByColumn(items: LibraryItem[], col: TableCol, dir: 1 | -1): LibraryItem[] {
  const get = (i: LibraryItem): number | string => {
    switch (col) {
      case 'title': return itemName(i).toLowerCase();
      case 'game': return gameName(i.game);
      case 'date': return i.createdAt;
      case 'duration': return i.durationSec;
      case 'size': return i.sizeBytes;
      case 'highlights': return i.highlightCount;
      default: return i.recLabel ?? '';
    }
  };
  return [...items].sort((a, b) => {
    const x = get(a);
    const y = get(b);
    return (x < y ? -1 : x > y ? 1 : 0) * dir;
  });
}

// ─── Component ───────────────────────────────────────────────────────────────
export default function LibraryView({ previewsPaused, onOpenMatch, onToast, onLibraryChanged, hiddenIds, onBack, scanning, readOnly }: LibraryViewProps) {
  const toast = useCallback((m: string, t: 'info' | 'success' | 'error' = 'info') => onToast?.(m, t), [onToast]);

  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortKey>('newest');
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [smart, setSmart] = useState<string>('all');
  const [tableSort, setTableSort] = useState<{ col: TableCol; dir: 1 | -1 } | null>(null);

  const [items, setItems] = useState<LibraryItem[]>([]);
  const [chips, setChips] = useState<SmartChip[]>([]);
  const [totals, setTotals] = useState({ count: 0, bytes: 0, nextOffset: 0, hasMore: false });
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const moreRef = useRef<HTMLDivElement | null>(null);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const lastClicked = useRef<number | null>(null);
  const [pending, setPending] = useState<PendingCleanup | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const reqSeq = useRef(0);
  const reloadingRef = useRef(false);


  // Debounced search (200 ms)
  useEffect(() => {
    const t = window.setTimeout(() => setSearch(searchInput.trim()), 200);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  const fetchPage = useCallback(async (offset: number, limit: number): Promise<LibraryPage> => {
    const p = new URLSearchParams();
    p.set('offset', String(offset));
    p.set('limit', String(limit));
    if (search) p.set('q', search);
    p.set('sort', sort);
    if (smart !== 'all') p.set('smart', smart);
    const minBytesMap: Record<string, string> = {
      '500mb': '524288000',
      '1gb': '1073741824',
      '2gb': '2147483648',
    };
    (Object.keys(filters) as Array<keyof Filters>).forEach((k) => {
      const v = filters[k];
      if (v === DEFAULT_FILTERS[k]) return;
      if (k === 'date') p.set('range', v);
      else if (k === 'minSize') {
        const mb = minBytesMap[v];
        if (mb) p.set('minBytes', mb);
      } else p.set(k, v);
    });
    const data = await jsonFetch<unknown>(`/api/library/browse?${p.toString()}`);
    const rec = isRec(data) ? data : {};
    const rawItems = pick(rec, 'items', 'results', 'rows', 'clips') ?? (Array.isArray(data) ? data : []);
    const rawList: unknown[] = Array.isArray(rawItems) ? rawItems : [];
    const pageItems = rawList
      .map((r, i) => normalizeItem(r, offset + i))
      .filter((x): x is LibraryItem => x !== null);
    const nextOffset = offset + rawList.length;
    const total = num(rec.total, nextOffset);
    return {
      items: pageItems,
      chips: normalizeSmart(rec.smart),
      total,
      totalBytes: num(rec.totalBytes, pageItems.reduce((s, i) => s + i.sizeBytes, 0)),
      nextOffset,
      hasMore: rawList.length > 0 && nextOffset < total,
    };
  }, [search, sort, smart, filters]);

  /** Loads the list from the start, at least `keepCount` recordings long so a refresh does not shorten it. */
  const loadLibrary = useCallback(async (keepCount = 0) => {
    const seq = ++reqSeq.current;
    reloadingRef.current = true;
    setLoading(true);
    try {
      let page = await fetchPage(0, Math.min(MAX_PAGE_SIZE, Math.max(PAGE_SIZE, keepCount)));
      if (seq !== reqSeq.current) return;
      const list = page.items;
      while (page.hasMore && list.length < keepCount) {
        page = await fetchPage(page.nextOffset, MAX_PAGE_SIZE);
        if (seq !== reqSeq.current) return;
        const known = new Set(list.map((i) => i.key));
        list.push(...page.items.filter((i) => !known.has(i.key)));
      }
      setItems(list);
      setTotals({ count: page.total, bytes: page.totalBytes, nextOffset: page.nextOffset, hasMore: page.hasMore });
      if (page.chips.length) setChips(page.chips);
      setError(null);
      setMoreError(null);
      // drop selections that no longer exist
      setSelected((prev) => {
        const keys = new Set(list.map((i) => i.key));
        const next = new Set([...prev].filter((k) => keys.has(k)));
        return next.size === prev.size ? prev : next;
      });
    } catch (e) {
      if (seq !== reqSeq.current) return;
      setError(e instanceof Error ? e.message : 'The library could not be loaded.');
    } finally {
      if (seq === reqSeq.current) {
        reloadingRef.current = false;
        setLoading(false);
      }
    }
  }, [fetchPage]);

  /** Adds the next recordings of the same list. A list that is reloaded meanwhile wins. */
  const loadMore = useCallback(async (limit = PAGE_SIZE) => {
    if (reloadingRef.current) return; // a new filter or sort is loading: the old offset does not fit it
    const seq = reqSeq.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await fetchPage(totals.nextOffset, limit);
      if (seq !== reqSeq.current) return;
      setItems((prev) => {
        const known = new Set(prev.map((i) => i.key));
        return [...prev, ...page.items.filter((i) => !known.has(i.key))];
      });
      setTotals({ count: page.total, bytes: page.totalBytes, nextOffset: page.nextOffset, hasMore: page.hasMore });
    } catch (e) {
      if (seq === reqSeq.current) setMoreError(e instanceof Error ? e.message : 'Loading failed');
    } finally {
      setLoadingMore(false);
    }
  }, [fetchPage, totals.nextOffset]);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  // Load the next recordings when the end of the list comes into view. Sorting by a table column needs all of them.
  const canLoadMore = totals.hasMore && !loading && !loadingMore && !moreError && !error;
  const needsAll = tableSort !== null;
  useEffect(() => {
    if (!canLoadMore) return;
    if (needsAll) {
      void loadMore(MAX_PAGE_SIZE);
      return;
    }
    const el = moreRef.current;
    if (!el) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMore();
    }, { rootMargin: '400px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [canLoadMore, needsAll, loadMore]);

  const refreshAll = useCallback(async () => {
    await loadLibrary(items.length);
  }, [loadLibrary, items.length]);

  const visible = useMemo(() => {
    const shown = hiddenIds?.size
      ? items.filter((i) => !hiddenIds.has(i.matchId) && !(i.kind !== 'match' && i.heroClipId && hiddenIds.has(i.heroClipId)))
      : items;
    return tableSort ? sortByColumn(shown, tableSort.col, tableSort.dir) : shown;
  }, [items, tableSort, hiddenIds]);
  const hiddenItems = useMemo(() => {
    const shown = new Set(visible.map((i) => i.key));
    return items.filter((i) => !shown.has(i.key));
  }, [items, visible]);
  const shownTotal = Math.max(0, totals.count - hiddenItems.length);
  const shownBytes = Math.max(0, totals.bytes - hiddenItems.reduce((sum, i) => sum + i.sizeBytes, 0));
  // A recording that waits for its deletion must not stay in the selection.
  useEffect(() => {
    if (!hiddenItems.length) return;
    const gone = new Set(hiddenItems.map((i) => i.key));
    setSelected((prev) => ([...prev].some((k) => gone.has(k)) ? new Set([...prev].filter((k) => !gone.has(k))) : prev));
  }, [hiddenItems]);

  // Esc clears the selection. A dialog or menu that is open closes itself first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[role=dialog],[role=alertdialog]')) return;
      setSelected((s) => (s.size ? new Set() : s));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Videos that were just found in the folder.
  const wasScanning = useRef(false);
  useEffect(() => {
    if (wasScanning.current && !scanning) void refreshAll();
    wasScanning.current = Boolean(scanning);
  }, [scanning, refreshAll]);

  const filtersActive = (Object.keys(filters) as Array<keyof Filters>).some((k) => filters[k] !== DEFAULT_FILTERS[k]) || smart !== 'all' || !!search;
  /** An empty library: no filters and counters for nothing. */
  const nothingYet = !loading && !error && shownTotal === 0 && !filtersActive;
  const clearFilters = () => {
    setFilters(DEFAULT_FILTERS);
    setSmart('all');
    setSearchInput('');
    setSearch('');
  };

  const toggleSelect = (idx: number, e: ReactMouseEvent | { shiftKey: boolean }) => {
    const item = visible[idx];
    if (!item) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (e.shiftKey && lastClicked.current !== null) {
        const [a, b] = [Math.min(lastClicked.current, idx), Math.max(lastClicked.current, idx)];
        const turnOn = !prev.has(item.key);
        for (let i = a; i <= b; i++) {
          if (turnOn) next.add(visible[i].key);
          else next.delete(visible[i].key);
        }
      } else if (next.has(item.key)) next.delete(item.key);
      else next.add(item.key);
      return next;
    });
    lastClicked.current = idx;
  };

  const selectedBytes = useMemo(
    () => items.reduce((sum, i) => (selected.has(i.key) ? sum + i.sizeBytes : sum), 0),
    [items, selected],
  );

  // ── Cleanup flow: preview → inline confirm → apply ──
  const startCleanup = async (action: PendingCleanup['action'], label: string, keys?: string[]) => {
    setBusy(action);
    try {
      const raw = await jsonFetch('/api/storage/cleanup/preview', {
        method: 'POST',
        body: JSON.stringify({ action, params: keys ? { keys } : {} }),
      });
      const preview = normalizePreview(raw, items);
      if (!preview) throw new Error('Unexpected preview response');
      if (preview.itemCount === 0) {
        toast(
          preview.kept.length > 0
            ? `Nothing was deleted. ${preview.kept.slice(0, 3).join('. ')}.${preview.kept.length > 3 ? ` And ${preview.kept.length - 3} more.` : ''}`
            : action === 'selection'
              ? 'Nothing was deleted. The videos of these recordings are not there any more.'
              : preview.skippedProtectedCount + preview.skippedLockedCount > 0
                ? `${label}: nothing was deleted, everything is protected or in use.`
                : `${label}: nothing to free.`,
          'info',
        );
        return;
      }
      setPending({ label, action, keys, preview });
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Cleanup preview failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  /** `keep`: the recordings go to Recently deleted first, like a match that is deleted in Sessions. */
  const applyCleanup = async (keep = false) => {
    if (!pending) return;
    setBusy('apply');
    try {
      const res = await jsonFetch<unknown>('/api/storage/cleanup/apply', {
        method: 'POST',
        body: JSON.stringify({ previewToken: pending.preview.previewToken, keep }),
      });
      const freed = isRec(res) ? num(res.freedBytes) : 0;
      const deleted = isRec(res) ? num(res.deletedCount) : 0;
      // Files that turned out to be in use or protected after the preview stay, and the message says so.
      const failed = isRec(res) && Array.isArray(res.failedLocked) ? res.failedLocked.length : 0;
      const kept = failed + (isRec(res) ? Math.max(num(res.skippedProtectedCount), num(res.skippedLockedCount)) : 0);
      const changed = isRec(res) ? num(res.skippedChangedCount) : 0;
      toast(
        `${
          pending.action !== 'selection'
            ? `${pending.label}: freed ${fmtBytes(freed)} (${deleted} file${deleted === 1 ? '' : 's'}).`
            : deleted === 0
              ? 'Nothing was deleted.'
              : keep
                ? `Deleted. You can bring ${deleted === 1 ? 'it' : 'them'} back from Recently deleted for up to 7 days.`
                : `Deleted for good. ${fmtBytes(freed)} are free again.`
        }${kept > 0 ? ` ${kept} kept: in use or protected.` : ''}${changed > 0 ? ` ${changed} kept: changed since the preview.` : ''}`,
        kept > 0 && deleted === 0 ? 'error' : 'success',
      );
      setPending(null);
      setSelected(new Set());
      await refreshAll();
      onLibraryChanged?.();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Cleanup failed', 'error');
      // A preview counts once: the next try starts with a fresh one.
      setPending(null);
      void refreshAll();
    } finally {
      setBusy(null);
    }
  };

  const bulkPin = async (pinned: boolean) => {
    const keys = [...selected];
    if (!keys.length) return;
    const matchIds = items.filter((i) => selected.has(i.key)).map((i) => i.matchId);
    setBusy(pinned ? 'pin' : 'unpin');
    try {
      await jsonFetch('/api/matches/bulk-pin', {
        method: 'POST',
        body: JSON.stringify({ keys, matchIds, pinned }),
      });
      toast(`${pinned ? 'Pinned' : 'Unpinned'} ${keys.length} item${keys.length === 1 ? '' : 's'}.`, 'success');
      await refreshAll();
      onLibraryChanged?.();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Pin update failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  // ─── Render pieces ─────────────────────────────────────────────────────────
  const smartNow = chips.filter((c) => c.id !== 'all' && (c.count > 0 || c.id === smart));
  const setFilter = (k: keyof Filters, v: string) => setFilters((prev) => ({ ...prev, [k]: v }));
  const filterCount = (Object.keys(filters) as Array<keyof Filters>).filter((k) => filters[k] !== DEFAULT_FILTERS[k]).length;

  /** Enter or Space opens the focused row; keys pressed on the tick inside it stay with the tick. */
  const openOnKey = (e: ReactKeyboardEvent, item: LibraryItem) => {
    if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    e.stopPropagation(); // not also a player shortcut
    onOpenMatch(item.matchId, item.heroClipId);
  };

  const renderRow = (item: LibraryItem, idx: number) => {
    const hero = parseHeroBadge(item);
    const stat = parseStatChip(item);
    const played = item.gameplayDurationSec !== null && item.gameplayDurationSec > 0 ? item.gameplayDurationSec : null;
    const kind = item.kind === 'replay' ? 'Saved clip' : item.kind === 'match' ? item.matchType ?? 'Full match' : 'Recording';
    return (
      <div key={item.key} role="button" tabIndex={0} className={`fl-r ${selected.has(item.key) ? 'on' : ''}`} aria-label={`Open ${itemName(item)}, ${fmtDate(item.createdAt)}`} onClick={() => onOpenMatch(item.matchId, item.heroClipId)} onKeyDown={(e) => openOnKey(e, item)}>
        <span className="fl-t" onClickCapture={(e) => { e.stopPropagation(); toggleSelect(idx, e); }}><Tick on={selected.has(item.key)} onChange={() => undefined} label={`Choose ${itemName(item)}, ${fmtDate(item.createdAt)}`} /></span>
        <span className="fl-p"><Thumb key={previewsPaused ? 'paused' : 'ready'} src={item.thumbUrl} /></span>
        <GameLogo game={item.game} name={gameName(item.game)} />
        <span className="fl-n">
          <b>{itemName(item)}</b>
          <small title={hero?.title}>{[hero && `${hero.label}${hero.extra > 0 ? ` and ${hero.extra} more` : ''}`, kind].filter(Boolean).join(', ')}{stat && <span title={stat.title}>, {stat.text}</span>}</small>
        </span>
        <span className="fl-i">
          {item.pinned && <span className="ac" title="Pinned: the clean-up leaves it alone"><Icon n="pin" /></span>}
          {item.favoriteCount > 0 && <span className="ac" title={`${plural(item.favoriteCount, 'kept clip')}`}><Icon n="star" />{item.favoriteCount}</span>}
        </span>
        <span>{fmtDate(item.createdAt)}</span>
        <span className="r" title={played ? `${fmtDuration(played)} match in a recording of ${fmtDuration(item.durationSec)}` : undefined}>{item.recLabel === 'Recording now' ? <span className="loss">Recording</span> : fmtDuration(played ?? item.durationSec)}</span>
        <span className="r">{item.highlightCount || <span className="dim">0</span>}</span>
        <span className={item.recLabel ? TONE_CLASS[item.recTone] : 'dim'}>{item.recLabel ?? 'Nothing'}</span>
        <span className="r"><b>{item.sizeBytes > 0 ? fmtBytes(item.sizeBytes) : 'Not known'}</b></span>
      </div>
    );
  };

  const head = (
    <div className="fl-r fl-h">
      <span className="fl-t"><Tick on={visible.length > 0 && visible.every((i) => selected.has(i.key))} onChange={(on) => setSelected(on ? new Set(visible.map((i) => i.key)) : new Set())} label="Choose all shown" /></span>
      <span /><span />
      {TABLE_COLS.map((c, n) => {
        const active = tableSort?.col === c.key;
        return (
          <span key={c.key} style={{ display: 'contents' }}>
            {n === 1 && <span />}
            <button type="button" className={`${active ? 'ac' : ''} ${/duration|size|highlights/.test(c.key) ? 'r' : ''}`} title={`Sort by ${c.label.toLowerCase()}`} onClick={() => setTableSort(active && tableSort?.dir === 1 ? null : { col: c.key, dir: active ? 1 : -1 })}>
              {c.label}{active && <Icon n={tableSort?.dir === 1 ? 'up' : 'down'} />}
            </button>
          </span>
        );
      })}
    </div>
  );

  const renderConfirm = () => {
    if (!pending) return null;
    const p = pending.preview;
    const skipped = p.skippedProtectedCount + p.skippedLockedCount;
    const chosen = pending.action === 'selection';
    const close = () => { if (!busy) setPending(null); };
    return (
      <Sheet title={pending.label} onClose={close} width="34rem">
        <div className="fl-ask">
          <p><span className="big">{fmtBytes(p.reclaimableBytes)}</span> <span className="dim">{plural(p.itemCount, chosen ? 'recording' : 'file')}</span></p>
          {p.titles.length > 0 && pending.action !== 'empty_deleted' && (
            <ul>
              {p.titles.map((x, i) => <li key={i}>{x}</li>)}
              {p.itemCount > p.titles.length && <li className="dim">and {p.itemCount - p.titles.length} more</li>}
            </ul>
          )}
          {p.kept.length > 0 ? (
            <div className="ac">
              {p.kept.length === 1 ? 'This one stays:' : 'These stay:'}
              {p.kept.slice(0, 5).map((line) => <div key={line}>{line}</div>)}
              {p.kept.length > 5 && <div>and {p.kept.length - 5} more</div>}
            </div>
          ) : skipped > 0 && (
            <p className="ac">
              {p.skippedProtectedCount > 0 && `${p.skippedProtectedCount} stay: pinned, kept or used in a reel. `}
              {p.skippedLockedCount > 0 && `${p.skippedLockedCount} stay: in use right now.`}
            </p>
          )}
          {p.recentMatchCount > 0 && <p className="loss">{p.recentMatchCount === 1 ? 'One of your newest matches is among them.' : `${p.recentMatchCount} of your newest matches are among them.`}</p>}
          <p className="dim">
            {pending.action === 'empty_recycle'
              ? 'These are the originals of joined and trimmed matches, and recordings without a match. This cannot be undone.'
              : chosen
                ? `${p.itemCount === 1 ? 'It waits' : 'They wait'} in the bin for up to 7 days, so you can still bring ${p.itemCount === 1 ? 'it' : 'them'} back. The space is free after that.`
                : 'This cannot be undone.'}
          </p>
        </div>
        <div className="sh-foot">
          {chosen && <button type="button" className="lk u" style={{ marginRight: 'auto' }} disabled={busy === 'apply'} title="Frees the space right away. This cannot be undone." onClick={() => void applyCleanup()}>Delete for good now</button>}
          <Btn data-autofocus disabled={busy === 'apply'} onClick={close}>Cancel</Btn>
          <Btn className="bad" disabled={busy === 'apply'} onClick={() => void applyCleanup(chosen)}>{busy === 'apply' ? 'Deleting…' : chosen ? 'Put in the bin' : `Delete, free ${fmtBytes(p.reclaimableBytes)}`}</Btn>
        </div>
      </Sheet>
    );
  };

  return (
    <div className="pg fl" data-testid="library-view">
      <div className="top fl-top">
        {onBack && <Btn size="sm" icon="left" onClick={onBack}>Storage</Btn>}
        <h1>Recordings by size</h1>
        <span className="sp" />
        <IconBtn n="loop" label="Read it again" disabled={loading} onClick={() => { void refreshAll(); }} />
      </div>

      <div className="fl-tools">
        {!nothingYet && (
          <>
            <input type="search" value={searchInput} onChange={(e) => setSearchInput(e.target.value)} placeholder="Map, hero or name" aria-label="Find a recording" />
            <Select label="What to look at" value={smart} onChange={setSmart} className={smart !== 'all' ? 'set' : ''} options={[['all', 'All recordings'], ...smartNow.map((c) => [c.id, `${c.label}: ${c.count}, ${fmtBytes(c.bytes)}`] as const)]} />
            <Pop label="Filters" width="24rem" button={(open, toggle) => <Btn size="sm" on={filterCount > 0} onClick={toggle} aria-expanded={open} aria-haspopup="dialog">Filters{filterCount > 0 ? ` ${filterCount}` : ''}<Icon n="down" /></Btn>}>
              {() => <div style={{ padding: '.2rem .8rem' }}>{FILTER_DEFS.map((f) => <Row key={f.key} label={f.label}><Select label={f.label} value={filters[f.key]} onChange={(v) => setFilter(f.key, v)} options={f.options} /></Row>)}</div>}
            </Pop>
            {filtersActive && <Btn size="sm" onClick={clearFilters}>Clear</Btn>}
            <span className="sp" />
            <span className="dim" role="status">{items.length === 0 && (loading || error) ? '' : `${filtersActive ? `${plural(shownTotal, 'recording')}, ` : ''}${shownTotal > 0 ? fmtBytes(shownBytes) : ''}`}</span>
            <Select label="Sort" value={sort} onChange={(v) => { setSort(v); setTableSort(null); }} options={SORT_OPTIONS.map((o) => [o.value, o.label] as const)} />
          </>
        )}
      </div>

      <>
          {visible.length > 0 && head}
          <div className="scroll fl-list">
            {error && <div className="empty" role="alert"><h2>The recordings could not be loaded</h2><p className="dim">{error} Your recordings are safe.</p><Btn kind="primary" onClick={() => void refreshAll()}>Try again</Btn></div>}
            {!error && loading && !items.length && <p className="dim">Loading your recordings…</p>}
            {!error && !loading && visible.length === 0 && (
              filtersActive
                ? <div className="empty"><h2>No recording fits</h2><p className="dim">Try fewer words or filters.</p><Btn onClick={clearFilters}>Show all recordings</Btn></div>
                : <div className="empty"><h2>Your recordings will be here</h2><p className="dim">Play a match: ZeroFrame records it by itself. Videos that are already in your clips folder are added in Settings, Storage.</p></div>
            )}
            {visible.map(renderRow)}
            {totals.hasMore && !error && (
              <div ref={moreRef} className="row pad">
                {moreError && <span className="loss">{moreError}</span>}
                <Btn size="sm" disabled={loading || loadingMore} onClick={() => void loadMore()}>{loadingMore ? 'Loading…' : `Load more, ${totals.count - items.length} left`}</Btn>
              </div>
            )}
          </div>
      </>

      {selected.size > 0 && (
        <div className="bulk" role="toolbar" aria-label="Chosen recordings">
          <span><b>{plural(selected.size, 'recording')}</b> <span className="dim">{fmtBytes(selectedBytes)}</span></span>
          <Btn onClick={() => setSelected(new Set(visible.map((i) => i.key)))}>Choose all shown</Btn>
          <Btn icon="pin" disabled={!!busy} onClick={() => void bulkPin(true)}>Pin</Btn>
          <Btn disabled={!!busy} onClick={() => void bulkPin(false)}>Take the pin off</Btn>
          <Btn icon="bin" disabled={!!busy || readOnly} title={readOnly ? 'The test version never deletes a video' : undefined} onClick={() => void startCleanup('selection', selected.size === 1 ? 'Delete this recording?' : 'Delete these recordings?', [...selected])}>Delete</Btn>
          <Btn onClick={() => setSelected(new Set())}>Cancel</Btn>
        </div>
      )}
      {renderConfirm()}
    </div>
  );
}
