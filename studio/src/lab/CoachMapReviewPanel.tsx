import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Crosshair, Eraser, ExternalLink, Flame, Link2, Map as MapIcon, PenLine, Play, Pause, Radio, Tags, Trash2, Users } from 'lucide-react';
import type { ClipRecord, MatchSummary } from '../types';
import { labJson } from './labFetch';

type SubTab = 'coach' | 'map' | 'review';
type Pt = { x: number; y: number };

interface Annotation {
  id: string;
  timestamp_sec: number;
  duration_sec: number;
  kind: string;
  color: string;
  label: string;
  points: Pt[];
}
interface CoachTag {
  id: string;
  clip_id: string;
  game: string;
  map_name: string | null;
  tag: string;
  timestamp_sec: number;
  note: string;
}
interface MapZone {
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
interface MapLayout {
  game: string;
  map_name: string;
  zones: MapZone[];
}
interface Heatmap {
  grid: number;
  total: number;
  cells: Array<{ col: number; row: number; count: number; density: number }>;
  hotspot: { label: string; pct: number } | null;
  summary: string;
}
interface MapPoint {
  id: string;
  x_norm: number;
  y_norm: number;
  side: string;
}
interface StratSummary {
  frame_count: number;
  duration_sec: number;
  phases: string[];
}
interface Stratboard {
  id: string;
  title: string;
  summary: StratSummary;
}
interface Room {
  id: string;
  title: string;
  has_token?: boolean;
  playback_sec: number;
  playing: boolean;
  playback_rate: number;
  updated_at?: string;
}

export interface CoachMapReviewPanelProps {
  matches: MatchSummary[];
  clips: ClipRecord[];
  selectedMatchId: string | null;
  selectedClipId: string | null;
}

const PRESET_TAGS = ['Bad rotation', 'First pick lost', 'Ult combo', 'Overpeek', 'Comms miss', 'Clean clutch'];
const COLORS = ['#ff4655', '#ffd23f', '#3ddc84', '#4cc9f0', '#ffffff'];

const S = {
  card: { background: '#050507', border: '1px solid #1d1d22', borderRadius: 10, padding: 14 } as const,
  btn: { background: '#101014', color: '#e8e8ea', border: '1px solid #26262d', borderRadius: 6, padding: '6px 10px', cursor: 'pointer', display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 } as const,
  muted: { color: '#8a8a94', fontSize: 12 } as const,
};

function tabBtn(active: boolean) {
  return { ...S.btn, background: active ? '#ff465522' : '#101014', borderColor: active ? '#ff4655' : '#26262d' };
}

export function CoachMapReviewPanel({ matches, clips, selectedMatchId, selectedClipId }: CoachMapReviewPanelProps) {
  const [tab, setTab] = useState<SubTab>('coach');
  const [error, setError] = useState<string | null>(null);
  const clip = useMemo(() => clips.find((c) => c.id === selectedClipId) ?? null, [clips, selectedClipId]);
  const match = useMemo(() => matches.find((m) => m.id === (selectedMatchId ?? clip?.match_id)) ?? null, [matches, selectedMatchId, clip]);

  return (
    <section style={{ background: '#000', color: '#e8e8ea', padding: 16, borderRadius: 12, border: '1px solid #16161a' }}>
      <header style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 12 }}>
        <strong style={{ fontSize: 15 }}>Coach · Map · Review</strong>
        <span style={S.muted}>{clip ? clip.title : 'Select a clip'}</span>
        <span style={{ flex: 1 }} />
        <button style={tabBtn(tab === 'coach')} onClick={() => setTab('coach')}><PenLine size={14} /> Coach Desk</button>
        <button style={tabBtn(tab === 'map')} onClick={() => setTab('map')}><MapIcon size={14} /> Map Room</button>
        <button style={tabBtn(tab === 'review')} onClick={() => setTab('review')}><Users size={14} /> Review Room</button>
      </header>
      {error && <div style={{ ...S.card, borderColor: '#ff4655', marginBottom: 10 }} role="alert">{error}</div>}
      {tab === 'coach' && <CoachDesk clip={clip} match={match} onError={setError} />}
      {tab === 'map' && <MapRoom clip={clip} match={match} onError={setError} />}
      {tab === 'review' && <ReviewRoom clip={clip} match={match} onError={setError} />}
    </section>
  );
}

interface SubProps {
  clip: ClipRecord | null;
  match: MatchSummary | null;
  onError: (msg: string | null) => void;
}

function CoachDesk({ clip, match, onError }: SubProps) {
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [tags, setTags] = useState<CoachTag[]>([]);
  const [playlist, setPlaylist] = useState<CoachTag[]>([]);
  const [playlistTag, setPlaylistTag] = useState<string>(PRESET_TAGS[0]);
  const [color, setColor] = useState(COLORS[0]);
  const [timeSec, setTimeSec] = useState(0);
  const [draft, setDraft] = useState<Pt[]>([]);
  const drawing = useRef(false);
  const clipId = clip?.id ?? null;

  const load = useCallback(async () => {
    if (!clipId) return;
    try {
      const [a, t] = await Promise.all([
        labJson<{ annotations: Annotation[] }>(`/api/lab/coach/annotations?clip_id=${encodeURIComponent(clipId)}`),
        labJson<{ tags: CoachTag[] }>(`/api/lab/coach/tags?clip_id=${encodeURIComponent(clipId)}`),
      ]);
      setAnnotations(a.annotations);
      setTags(t.tags);
      onError(null);
    } catch (e) {
      onError((e as Error).message);
    }
  }, [clipId, onError]);

  const loadPlaylist = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ tag: playlistTag });
      if (clip?.game) qs.set('game', clip.game);
      const r = await labJson<{ playlist: CoachTag[] }>(`/api/lab/coach/playlists?${qs}`);
      setPlaylist(r.playlist);
    } catch (e) {
      onError((e as Error).message);
    }
  }, [playlistTag, clip?.game, onError]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadPlaylist(); }, [loadPlaylist, tags.length]);

  const norm = (e: ReactPointerEvent<SVGSVGElement>): Pt => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };

  const commit = async () => {
    if (!clipId || draft.length === 0) return;
    const points = draft;
    setDraft([]);
    try {
      await labJson('/api/lab/coach/annotations', {
        method: 'POST',
        body: JSON.stringify({ clip_id: clipId, match_id: match?.id ?? clip?.match_id ?? null, timestamp_sec: timeSec, duration_sec: 4, kind: 'stroke', color, points }),
      });
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const addTag = async (tag: string) => {
    if (!clipId || !clip) return;
    try {
      await labJson('/api/lab/coach/tags', {
        method: 'POST',
        body: JSON.stringify({ clip_id: clipId, match_id: match?.id ?? null, game: clip.game, map_name: match?.map_name ?? null, timestamp_sec: timeSec, tag }),
      });
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const remove = async (id: string) => {
    try {
      await labJson(`/api/lab/coach/annotations/${id}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const path = (pts: Pt[]) => pts.map((p, i) => `${i ? 'L' : 'M'}${p.x * 100},${p.y * 100}`).join(' ');

  if (!clip) return <p style={S.muted}>Select a clip to start annotating.</p>;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)', gap: 12 }}>
      <div style={S.card}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
          {COLORS.map((c) => (
            <button key={c} aria-label={`color ${c}`} onClick={() => setColor(c)} style={{ width: 20, height: 20, borderRadius: '50%', background: c, border: c === color ? '2px solid #fff' : '1px solid #333', cursor: 'pointer' }} />
          ))}
          <label style={S.muted}>t=
            <input type="number" min={0} step={0.5} value={timeSec} onChange={(e) => setTimeSec(Math.max(0, Number(e.target.value) || 0))} style={{ width: 70, marginLeft: 4, background: '#101014', color: '#e8e8ea', border: '1px solid #26262d', borderRadius: 4 }} />s
          </label>
        </div>
        <svg
          viewBox="0 0 100 56.25"
          preserveAspectRatio="none"
          style={{ width: '100%', aspectRatio: '16/9', background: '#0a0a0e', border: '1px solid #1d1d22', borderRadius: 8, touchAction: 'none', cursor: 'crosshair' }}
          onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); drawing.current = true; setDraft([norm(e)]); }}
          onPointerMove={(e) => { if (drawing.current) setDraft((d) => [...d, norm(e)]); }}
          onPointerUp={() => { drawing.current = false; void commit(); }}
        >
          <g transform="scale(1,0.5625)">
            {annotations.map((a) => (
              <path key={a.id} d={path(a.points)} stroke={a.color} fill="none" strokeWidth={0.6} strokeLinecap="round" strokeLinejoin="round" opacity={0.9} />
            ))}
            {draft.length > 0 && <path d={path(draft)} stroke={color} fill="none" strokeWidth={0.6} strokeLinecap="round" />}
          </g>
        </svg>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
          {PRESET_TAGS.map((t) => (
            <button key={t} style={S.btn} onClick={() => void addTag(t)}><Tags size={13} /> {t}</button>
          ))}
        </div>
      </div>
      <div style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
        <div style={S.card}>
          <strong style={{ fontSize: 13 }}><Eraser size={13} /> Annotations ({annotations.length})</strong>
          {annotations.map((a) => (
            <div key={a.id} style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6, fontSize: 12 }}>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: a.color }} />
              <span>{a.kind} @ {a.timestamp_sec.toFixed(1)}s</span>
              <span style={{ flex: 1 }} />
              <button aria-label="delete annotation" style={S.btn} onClick={() => void remove(a.id)}><Trash2 size={12} /></button>
            </div>
          ))}
          <div style={{ ...S.muted, marginTop: 8 }}>Tags on this clip: {tags.length}</div>
        </div>
        <div style={S.card}>
          <strong style={{ fontSize: 13 }}>Tag Playlist</strong>
          <select value={playlistTag} onChange={(e) => setPlaylistTag(e.target.value)} style={{ display: 'block', width: '100%', margin: '8px 0', background: '#101014', color: '#e8e8ea', border: '1px solid #26262d', borderRadius: 6, padding: 6 }}>
            {PRESET_TAGS.map((t) => <option key={t}>{t}</option>)}
          </select>
          {playlist.length === 0 && <div style={S.muted}>No tagged moments yet.</div>}
          {playlist.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent('zf:seek', { detail: { clipId: t.clip_id, timestampSec: t.timestamp_sec } }))}
              style={{ ...S.btn, width: '100%', justifyContent: 'space-between', marginTop: 4, fontSize: 12 }}
            >
              <span>{t.map_name ?? t.game}</span>
              <span>{t.timestamp_sec.toFixed(0)}s →</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function MapRoom({ clip, match, onError }: SubProps) {
  const [catalog, setCatalog] = useState<MapLayout[]>([]);
  const [mapName, setMapName] = useState<string>('');
  const [side, setSide] = useState('attack');
  const [heatmap, setHeatmap] = useState<Heatmap | null>(null);
  const [points, setPoints] = useState<MapPoint[]>([]);
  const [boards, setBoards] = useState<Stratboard[]>([]);
  const game = clip?.game ?? match?.game ?? 'valorant';

  useEffect(() => {
    labJson<{ maps: MapLayout[] }>('/api/lab/map-room/catalog').then((r) => setCatalog(r.maps)).catch((e: Error) => onError(e.message));
  }, [onError]);

  const gameMaps = useMemo(() => catalog.filter((m) => m.game === game), [catalog, game]);
  useEffect(() => {
    if (gameMaps.length === 0) return;
    const preferred = gameMaps.find((m) => m.map_name === match?.map_name) ?? gameMaps[0];
    setMapName((cur) => (gameMaps.some((m) => m.map_name === cur) ? cur : preferred.map_name));
  }, [gameMaps, match?.map_name]);

  const layout = gameMaps.find((m) => m.map_name === mapName) ?? null;

  const refresh = useCallback(async () => {
    if (!mapName) return;
    const qs = new URLSearchParams({ game, map_name: mapName });
    try {
      const [h, p, b] = await Promise.all([
        labJson<{ heatmap: Heatmap }>(`/api/lab/map-room/heatmap?${qs}&side=${side}&kind=death`),
        labJson<{ points: MapPoint[] }>(`/api/lab/map-room/points?${qs}&side=${side}&kind=death`),
        labJson<{ stratboards: Stratboard[] }>(`/api/lab/map-room/stratboards?${qs}`),
      ]);
      setHeatmap(h.heatmap);
      setPoints(p.points);
      setBoards(b.stratboards);
      onError(null);
    } catch (e) {
      onError((e as Error).message);
    }
  }, [game, mapName, side, onError]);

  useEffect(() => { void refresh(); }, [refresh]);

  const plot = async (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    try {
      await labJson('/api/lab/map-room/points', {
        method: 'POST',
        body: JSON.stringify({ game, map_name: mapName, side, kind: 'death', clip_id: clip?.id ?? null, match_id: match?.id ?? null, x_norm: (e.clientX - r.left) / r.width, y_norm: (e.clientY - r.top) / r.height }),
      });
      await refresh();
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const saveBoard = async () => {
    try {
      await labJson('/api/lab/map-room/stratboards', {
        method: 'POST',
        body: JSON.stringify({
          title: `${mapName} strat ${boards.length + 1}`,
          game,
          map_name: mapName,
          frames: [
            { t_sec: 0, phase: 'Default', actors: [{ id: 'p1', label: 'P1', x: 0.5, y: 0.9 }], arrows: [] },
            { t_sec: 5, phase: 'Execute', actors: [{ id: 'p1', label: 'P1', x: 0.2, y: 0.3 }], arrows: [{ from: { x: 0.5, y: 0.9 }, to: { x: 0.2, y: 0.3 } }] },
          ],
        }),
      });
      await refresh();
    } catch (err) {
      onError((err as Error).message);
    }
  };

  const gridN = heatmap?.grid ?? 16;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,2fr) minmax(0,1fr)', gap: 12 }}>
      <div style={S.card}>
        <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
          <select value={mapName} onChange={(e) => setMapName(e.target.value)} style={{ ...S.btn }}>
            {gameMaps.map((m) => <option key={m.map_name}>{m.map_name}</option>)}
          </select>
          <select value={side} onChange={(e) => setSide(e.target.value)} style={{ ...S.btn }}>
            <option value="attack">Attack</option>
            <option value="defense">Defense</option>
            <option value="unknown">Unknown</option>
          </select>
          <span style={S.muted}><Crosshair size={12} /> Manual schematic plot (schematic zones, not in-game minimap)</span>
        </div>
        <svg viewBox="0 0 100 100" onClick={(e) => void plot(e)} style={{ width: '100%', aspectRatio: '1/1', background: '#0a0a0e', border: '1px solid #1d1d22', borderRadius: 8, cursor: 'crosshair' }}>
          {layout?.zones.map((z) => (
            <g key={z.label}>
              <rect x={z.x * 100} y={z.y * 100} width={z.w * 100} height={z.h * 100} fill="#ffffff08" stroke="#ffffff22" strokeWidth={0.3} />
              <text x={(z.x + z.w / 2) * 100} y={(z.y + z.h / 2) * 100} fill="#8a8a94" fontSize={2.6} textAnchor="middle">{z.label}</text>
            </g>
          ))}
          {heatmap?.cells.map((c) => (
            <rect key={`${c.col}-${c.row}`} x={(c.col / gridN) * 100} y={(c.row / gridN) * 100} width={100 / gridN} height={100 / gridN} fill="#ff4655" opacity={0.15 + c.density * 0.6} />
          ))}
          {points.map((p) => <circle key={p.id} cx={p.x_norm * 100} cy={p.y_norm * 100} r={0.9} fill="#fff" />)}
        </svg>
      </div>
      <div style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
        <div style={S.card}>
          <strong style={{ fontSize: 13 }}><Flame size={13} /> Hotspot</strong>
          <p style={{ margin: '8px 0 0', fontSize: 13 }}>{heatmap?.summary ?? '…'}</p>
          <div style={S.muted}>{heatmap?.total ?? 0} deaths plotted</div>
        </div>
        <div style={S.card}>
          <strong style={{ fontSize: 13 }}>Stratboards ({boards.length})</strong>
          {boards.map((b) => (
            <div key={b.id} style={{ fontSize: 12, marginTop: 6 }}>{b.title} · {b.summary.frame_count} keyframes · {b.summary.duration_sec.toFixed(0)}s</div>
          ))}
          <button style={{ ...S.btn, marginTop: 8 }} onClick={() => void saveBoard()}><Play size={13} /> New sample strat</button>
        </div>
      </div>
    </div>
  );
}

function ReviewRoom({ clip, match, onError }: SubProps) {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [hostTokens, setHostTokens] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const clipId = clip?.id ?? null;

  const load = useCallback(async () => {
    if (!clipId) return;
    try {
      const r = await labJson<{ rooms: Room[]; tunnel?: { note?: string } }>(`/api/lab/review-room/rooms?clip_id=${encodeURIComponent(clipId)}`);
      setRooms(r.rooms);
      setNotice(r.tunnel?.note ?? null);
      onError(null);
    } catch (e) {
      onError((e as Error).message);
    }
  }, [clipId, onError]);

  useEffect(() => { void load(); }, [load]);

  const create = async () => {
    if (!clipId) return;
    try {
      const created = await labJson<{ room: Room; access_token: string }>('/api/lab/review-room/rooms', {
        method: 'POST',
        body: JSON.stringify({ clip_id: clipId, match_id: match?.id ?? null, title: `Review: ${clip?.title ?? 'clip'}` }),
      });
      if (created.room?.id && created.access_token) {
        setHostTokens((prev) => ({ ...prev, [created.room.id]: created.access_token }));
      }
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  /** Computes the live playback position based on elapsed time since last sync when playing. */
  const livePlaybackSec = (r: Room): number => {
    if (!r.playing || !r.updated_at) return r.playback_sec;
    const elapsedSec = Math.max(0, (Date.now() - Date.parse(r.updated_at)) / 1000);
    return Number((r.playback_sec + elapsedSec * (r.playback_rate || 1)).toFixed(2));
  };

  const sync = async (r: Room, patch: Partial<{ playbackSec: number; playing: boolean }>) => {
    const token = hostTokens[r.id];
    if (!token) {
      onError('Host token is only held for rooms created in this session. Create a new room to control playback.');
      return;
    }
    try {
      const currentPos = livePlaybackSec(r);
      await labJson(`/api/lab/review-room/${r.id}/sync`, {
        method: 'POST',
        headers: { 'x-review-token': token },
        body: JSON.stringify({ playbackSec: currentPos, playing: r.playing, playbackRate: r.playback_rate, ...patch }),
      });
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const revoke = async (r: Room) => {
    const token = hostTokens[r.id];
    if (!token) {
      onError('Host token required to revoke this room.');
      return;
    }
    try {
      const res = await labJson<{ access_token: string }>(`/api/lab/review-room/${r.id}/revoke`, {
        method: 'POST',
        headers: { 'x-review-token': token },
      });
      if (res.access_token) {
        setHostTokens((prev) => ({ ...prev, [r.id]: res.access_token }));
      }
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  if (!clip) return <p style={S.muted}>Select a clip to host a local watch-party preview.</p>;
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <div style={S.card}>
        <button style={S.btn} onClick={() => void create()}><Radio size={14} /> Create local preview room</button>
        <span style={{ ...S.muted, marginLeft: 10 }}>Local preview only (127.0.0.1) — remote sharing disabled until dedicated viewer listener ships.</span>
      </div>
      {rooms.map((r) => {
        const token = hostTokens[r.id];
        const currentPos = livePlaybackSec(r);
        return (
          <div key={r.id} style={S.card}>
            <strong style={{ fontSize: 13 }}>{r.title}</strong>
            <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
              {token && (
                <a
                  href={`/api/lab/review-room/${r.id}/watch?token=${encodeURIComponent(token)}`}
                  target="_blank"
                  rel="noreferrer"
                  style={{ ...S.btn, textDecoration: 'none' }}
                >
                  <ExternalLink size={13} /> Open local preview
                </a>
              )}
              <button style={S.btn} disabled={!token} onClick={() => void sync(r, { playing: !r.playing, playbackSec: currentPos })}>
                {r.playing ? <Pause size={13} /> : <Play size={13} />} {r.playing ? 'Pause all' : 'Play all'}
              </button>
              <button style={S.btn} disabled={!token} onClick={() => void sync(r, { playbackSec: Math.max(0, currentPos + 10) })}>+10s</button>
              <button style={S.btn} disabled={!token} onClick={() => void sync(r, { playbackSec: Math.max(0, currentPos - 10) })}>−10s</button>
              <button style={S.btn} disabled={!token} onClick={() => void revoke(r)}><Link2 size={13} /> Rotate token</button>
            </div>
            <div style={{ ...S.muted, marginTop: 6 }}>
              Synced at {r.playback_sec.toFixed(1)}s · {r.playing ? 'playing' : 'paused'} · {r.playback_rate}x
              {!token ? ' · read-only (created in earlier session)' : ''}
            </div>
          </div>
        );
      })}
      {notice && (
        <div style={{ ...S.card, borderColor: '#2a2a33' }}>
          <strong style={{ fontSize: 13 }}>Security notice</strong>
          <div style={{ ...S.muted, marginTop: 4 }}>{notice}</div>
        </div>
      )}
    </div>
  );
}

export default CoachMapReviewPanel;
