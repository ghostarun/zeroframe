import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  Clapperboard,
  Clock,
  Copy,
  Film,
  KeyRound,
  Laugh,
  Music,
  RefreshCw,
  Send,
  Smartphone,
  Users,
  Video,
} from 'lucide-react';
import type { ClipRecord, MatchSummary } from '../types';
import { labJson } from './labFetch';

interface Props {
  matches: MatchSummary[];
  clips: ClipRecord[];
  selectedMatchId: string | null;
  selectedClipId: string | null;
}

interface FactoryJob {
  id: string;
  kind: string;
  status: string;
  output_path: string | null;
  created_at: string;
  clip_ids: string[];
}
interface FactoryResult {
  job: FactoryJob;
  filtergraph?: string;
  ffmpegArgs?: string[];
  plan?: unknown;
}
interface AlignResult {
  clockOffsetMs: number;
  discordLatencyMs: number;
  drift: { driftPpm: number; interceptMs: number; sampleCount: number } | null;
}
interface EdlEntry {
  camera: number;
  name: string;
  startSec: number;
  endSec: number;
  reason: string;
}
interface FeedEntry {
  id: string;
  sender: string;
  game: string;
  title: string;
  encrypted: boolean;
  payload: unknown;
  created_at: string;
}
interface Wrapped {
  record: string;
  totalMatches: number;
  clipCount: number;
  days: number;
  topGame: { game: string; matches: number } | null;
  mostKills: { game: string; mapName: string | null; count: number } | null;
  mostDeaths: { game: string; mapName: string | null; count: number } | null;
  loudestPeak: { kind: string; deltaDb: number } | null;
  topCatchphrase: { phrase: string; count: number } | null;
  topPoster: { sender: string; posts: number } | null;
}
interface WrappedResponse {
  wrapped: Wrapped;
  discord: { embeds: Array<{ title: string; description: string; fields: Array<{ name: string; value: string }> }> };
}

const C = {
  bg: '#000',
  card: '#0b0b0f',
  border: '#1f1f28',
  text: '#e8e8ee',
  mute: '#8a8a99',
  accent: '#7f8cff',
  good: '#34d399',
  bad: '#f43f5e',
  gold: '#ffb800',
};
const card: CSSProperties = { background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 14, marginBottom: 14 };
const btn: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6, background: '#14141c', color: C.text,
  border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 10px', cursor: 'pointer', fontSize: 12,
};
const input: CSSProperties = {
  background: '#050508', color: C.text, border: `1px solid ${C.border}`, borderRadius: 6,
  padding: '5px 8px', fontSize: 12, width: '100%', boxSizing: 'border-box',
};
const h3: CSSProperties = { margin: '0 0 8px', fontSize: 13, color: C.text, display: 'flex', alignItems: 'center', gap: 6 };
const mono: CSSProperties = { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 11, color: C.mute, wordBreak: 'break-all' };

type Tab = 'factory' | 'sync' | 'bus';

export function FactorySquadPanel({ matches, clips, selectedMatchId, selectedClipId }: Props) {
  const [tab, setTab] = useState<Tab>('factory');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const matchClips = useMemo(
    () => (selectedMatchId ? clips.filter((c) => c.match_id === selectedMatchId) : clips),
    [clips, selectedMatchId],
  );
  const activeClip = useMemo(
    () => clips.find((c) => c.id === selectedClipId) ?? matchClips[0] ?? null,
    [clips, selectedClipId, matchClips],
  );

  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T | null> => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  const tabBtn = (id: Tab, label: string, icon: JSX.Element): JSX.Element => (
    <button
      type="button"
      onClick={() => setTab(id)}
      style={{ ...btn, borderColor: tab === id ? C.accent : C.border, color: tab === id ? C.accent : C.text }}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <div style={{ background: C.bg, color: C.text, padding: 14, minHeight: 300 }}>
      <div style={{ display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' }}>
        {tabBtn('factory', 'Clip Factory', <Clapperboard size={14} />)}
        {tabBtn('sync', 'Squad Sync', <Users size={14} />)}
        {tabBtn('bus', 'Squad Bus & Sunday Wrapped', <Send size={14} />)}
      </div>
      {error && <div style={{ ...card, borderColor: C.bad, color: C.bad, fontSize: 12 }}>{error}</div>}
      <div style={{ fontSize: 11, color: C.mute, marginBottom: 10 }}>
        {matches.length} matches · {activeClip ? `Clip: ${activeClip.title}` : 'No clip selected'} · plan-only FFmpeg commands &amp; local previews (no automatic render)
      </div>
      {tab === 'factory' && <FactoryTab clip={activeClip} matchClips={matchClips} run={run} busy={busy} />}
      {tab === 'sync' && <SyncTab run={run} busy={busy} />}
      {tab === 'bus' && <BusTab run={run} busy={busy} />}
    </div>
  );
}

type Runner = <T>(fn: () => Promise<T>) => Promise<T | null>;

function FactoryTab({ clip, matchClips, run, busy }: { clip: ClipRecord | null; matchClips: ClipRecord[]; run: Runner; busy: boolean }) {
  const [jobs, setJobs] = useState<FactoryJob[]>([]);
  const [last, setLast] = useState<FactoryResult | null>(null);
  const [bpm, setBpm] = useState('120');
  const [musicPath, setMusicPath] = useState('');

  const refresh = useCallback(async () => {
    const r = await run(() => labJson<{ jobs: FactoryJob[] }>('/api/lab/factory/jobs'));
    if (r) setJobs(r.jobs);
  }, [run]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const post = async (path: string, body: Record<string, unknown>) => {
    const r = await run(() => labJson<FactoryResult>(`/api/lab/factory/${path}`, { method: 'POST', body: JSON.stringify(body) }));
    if (r) {
      setLast(r);
      void refresh();
    }
  };

  return (
    <div>
      <div style={card}>
        <div style={h3}><Smartphone size={14} /> 9:16 HUD Remix</div>
        <div style={{ fontSize: 12, color: C.mute, marginBottom: 8 }}>
          Center crosshair crop (608×1080 → 1080×1920) + killfeed pinned top + ammo/HUD pinned bottom.
        </div>
        <button type="button" style={btn} disabled={!clip || busy} onClick={() => clip && void post('hud-remix', { clipId: clip.id })}>
          <Video size={14} /> Plan HUD Remix
        </button>
      </div>
      <div style={card}>
        <div style={h3}><Music size={14} /> Beat-Synced Slow-Mo Montage</div>
        <div style={{ display: 'grid', gridTemplateColumns: '90px 1fr', gap: 8, marginBottom: 8 }}>
          <input style={input} value={bpm} onChange={(e) => setBpm(e.target.value)} placeholder="BPM" />
          <input style={input} value={musicPath} onChange={(e) => setMusicPath(e.target.value)} placeholder="Music file path (optional)" />
        </div>
        <button
          type="button"
          style={btn}
          disabled={!clip || busy}
          onClick={() =>
            void post('beat-montage', {
              clipIds: (matchClips.length ? matchClips : clip ? [clip] : []).slice(0, 8).map((c) => c.id),
              bpm: Number(bpm) || 120,
              musicPath: musicPath || undefined,
            })
          }
        >
          <Film size={14} /> Plan Montage
        </button>
      </div>
      <div style={card}>
        <div style={h3}><Laugh size={14} /> Discord Comedy Clip (&lt;10 MB, karaoke subs)</div>
        <button type="button" style={btn} disabled={!clip || busy} onClick={() => clip && void post('comedy-clip', { clipId: clip.id })}>
          <Laugh size={14} /> Plan Comedy Clip
        </button>
      </div>
      {last && (
        <div style={card}>
          <div style={h3}>Last job: {last.job.kind} ({last.job.status})</div>
          {last.filtergraph && <div style={mono}>{last.filtergraph}</div>}
        </div>
      )}
      <div style={card}>
        <div style={{ ...h3, justifyContent: 'space-between' }}>
          <span>Factory Jobs</span>
          <button type="button" style={btn} onClick={() => void refresh()}><RefreshCw size={12} /></button>
        </div>
        {jobs.length === 0 && <div style={{ fontSize: 12, color: C.mute }}>No jobs yet.</div>}
        {jobs.map((j) => (
          <div key={j.id} style={{ fontSize: 12, padding: '4px 0', borderTop: `1px solid ${C.border}` }}>
            <b>{j.kind}</b> · {j.status} · <span style={mono}>{j.output_path ?? '—'}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function SyncTab({ run, busy }: { run: Runner; busy: boolean }) {
  const [names, setNames] = useState<string[]>(['You', 'Friend 2', 'Friend 3', 'Friend 4', 'Friend 5']);
  const [d1, setD1] = useState('140');
  const [d2, setD2] = useState('60');
  const [windows, setWindows] = useState('0:40, 600:52, 1200:64, 1800:76');
  const [align, setAlign] = useState<AlignResult | null>(null);
  const [killTimes, setKillTimes] = useState<string[]>(['10,45', '12,80', '', '', '']);
  const [edl, setEdl] = useState<EdlEntry[]>([]);

  const solve = async () => {
    const wins = windows
      .split(',')
      .map((s) => s.trim().split(':').map(Number))
      .filter((p) => p.length === 2 && p.every(Number.isFinite))
      .map(([timeSec, offsetMs]) => ({ timeSec, offsetMs }));
    const r = await run(() =>
      labJson<AlignResult>('/api/lab/squad-sync/align', {
        method: 'POST',
        body: JSON.stringify({ d1Ms: Number(d1), d2Ms: Number(d2), windows: wins }),
      }),
    );
    if (r) setAlign(r);
  };

  const direct = async () => {
    const povs = names.map((name, i) => ({
      slot: i + 1,
      name,
      markers: killTimes[i]
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && killTimes[i].trim() !== '')
        .map((timestampSec) => ({ timestampSec, kind: 'kill' })),
    }));
    const r = await run(() =>
      labJson<{ edl: EdlEntry[] }>('/api/lab/squad-sync/auto-director', { method: 'POST', body: JSON.stringify({ povs }) }),
    );
    if (r) setEdl(r.edl);
  };

  return (
    <div>
      <div style={card}>
        <div style={h3}><Users size={14} /> 5-POV Slots (kill timestamps in seconds, comma separated)</div>
        {names.map((n, i) => (
          <div key={i} style={{ display: 'grid', gridTemplateColumns: '28px 1fr 1fr', gap: 6, marginBottom: 6, alignItems: 'center' }}>
            <span style={{ color: C.mute, fontSize: 12 }}>#{i + 1}</span>
            <input style={input} value={n} onChange={(e) => setNames(names.map((x, j) => (j === i ? e.target.value : x)))} />
            <input
              style={input}
              value={killTimes[i]}
              placeholder="e.g. 10, 45"
              onChange={(e) => setKillTimes(killTimes.map((x, j) => (j === i ? e.target.value : x)))}
            />
          </div>
        ))}
        <button type="button" style={btn} disabled={busy} onClick={() => void direct()}>
          <Video size={14} /> Build Auto-Director EDL
        </button>
        {edl.map((e, i) => (
          <div key={i} style={{ fontSize: 12, padding: '4px 0', borderTop: `1px solid ${C.border}`, marginTop: i === 0 ? 8 : 0 }}>
            CAM {e.camera} · {e.name} · {e.startSec.toFixed(1)}s → {e.endSec.toFixed(1)}s · <span style={{ color: C.gold }}>{e.reason}</span>
          </div>
        ))}
      </div>
      <div style={card}>
        <div style={h3}><Clock size={14} /> Bidirectional Audio Offset &amp; Drift</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 8 }}>
          <label style={{ fontSize: 11, color: C.mute }}>d1 = Δ+L (A mic in B's Discord) ms
            <input style={input} value={d1} onChange={(e) => setD1(e.target.value)} />
          </label>
          <label style={{ fontSize: 11, color: C.mute }}>d2 = −Δ+L (B mic in A's Discord) ms
            <input style={input} value={d2} onChange={(e) => setD2(e.target.value)} />
          </label>
        </div>
        <label style={{ fontSize: 11, color: C.mute }}>Drift windows (timeSec:offsetMs, …)
          <input style={input} value={windows} onChange={(e) => setWindows(e.target.value)} />
        </label>
        <div style={{ marginTop: 8 }}>
          <button type="button" style={btn} disabled={busy} onClick={() => void solve()}>
            <RefreshCw size={14} /> Solve
          </button>
        </div>
        {align && (
          <div style={{ fontSize: 13, marginTop: 10 }}>
            Clock offset <b style={{ color: C.good }}>{align.clockOffsetMs} ms</b> · Discord latency{' '}
            <b style={{ color: C.gold }}>{align.discordLatencyMs} ms</b>
            {align.drift && <> · Drift <b style={{ color: C.accent }}>{align.drift.driftPpm} ppm</b></>}
          </div>
        )}
      </div>
    </div>
  );
}

function BusTab({ run, busy }: { run: Runner; busy: boolean }) {
  const [squadId, setSquadId] = useState('default');
  const [key, setKey] = useState('');
  const [invite, setInvite] = useState('');
  const [feed, setFeed] = useState<FeedEntry[]>([]);
  const [wrapped, setWrapped] = useState<WrappedResponse | null>(null);
  const [webhook, setWebhook] = useState('');
  const [sender, setSender] = useState('You');
  const [title, setTitle] = useState('');
  const [posted, setPosted] = useState(false);

  const loadFeed = useCallback(async () => {
    const r = await run(() =>
      labJson<{ feed: FeedEntry[] }>(`/api/lab/squad-bus/feed?squadId=${encodeURIComponent(squadId)}`, {
        headers: key ? { 'x-squad-key': key } : {},
      }),
    );
    if (r) setFeed(r.feed);
  }, [run, squadId, key]);

  const loadWrapped = useCallback(async () => {
    const r = await run(() => labJson<WrappedResponse>(`/api/lab/squad-wrapped/weekly?squadId=${encodeURIComponent(squadId)}`));
    if (r) setWrapped(r);
  }, [run, squadId]);

  useEffect(() => {
    void loadFeed();
    void loadWrapped();
  }, [loadFeed, loadWrapped]);

  const keygen = async () => {
    const r = await run(() =>
      labJson<{ squadId: string; key: string; invite: string }>('/api/lab/squad-bus/keygen', {
        method: 'POST',
        body: JSON.stringify({ squadId }),
      }),
    );
    if (r) {
      setKey(r.key);
      setInvite(r.invite);
      setSquadId(r.squadId);
    }
  };

  const share = async () => {
    if (!title.trim()) return;
    const isEncrypted = Boolean(key.trim());
    const r = await run(() =>
      labJson('/api/lab/squad-bus/feed', {
        method: 'POST',
        body: JSON.stringify({
          squadId,
          sender,
          game: 'aaa_generic',
          title: isEncrypted ? 'Encrypted squad clip' : title,
          secret: key || undefined,
          payload: { title },
        }),
      }),
    );
    if (r) {
      setTitle('');
      void loadFeed();
    }
  };

  const postDiscord = async () => {
    setPosted(false);
    const r = await run(() =>
      labJson('/api/lab/squad-wrapped/post-discord', { method: 'POST', body: JSON.stringify({ webhookUrl: webhook, squadId }) }),
    );
    if (r) setPosted(true);
  };

  const w = wrapped?.wrapped;
  const awards: Array<[string, string]> = w
    ? [
        ['Record', `${w.record} · ${w.totalMatches} matches`],
        ['Top Game', w.topGame ? `${w.topGame.game} (${w.topGame.matches})` : '—'],
        ['Most Kills', w.mostKills ? `${w.mostKills.count} · ${w.mostKills.game}` : '—'],
        ['Most Deaths in a Match', w.mostDeaths ? `${w.mostDeaths.count} deaths · ${w.mostDeaths.game}` : '—'],
        ['Loudest Moment', w.loudestPeak ? `${w.loudestPeak.kind} +${w.loudestPeak.deltaDb.toFixed(1)} dB` : '—'],
        ['Top Catchphrase', w.topCatchphrase ? `“${w.topCatchphrase.phrase}” ×${w.topCatchphrase.count}` : '—'],
      ]
    : [];

  return (
    <div>
      <div style={card}>
        <div style={h3}><KeyRound size={14} /> Encrypted Squad Key (AES-256-GCM, zero-server)</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8 }}>
          <input style={input} value={squadId} onChange={(e) => setSquadId(e.target.value)} placeholder="Squad id" />
          <button type="button" style={btn} disabled={busy} onClick={() => void keygen()}><KeyRound size={14} /> Generate</button>
        </div>
        {invite && (
          <div style={{ marginTop: 8 }}>
            <div style={mono}>{invite}</div>
            <button type="button" style={{ ...btn, marginTop: 6 }} onClick={() => void navigator.clipboard?.writeText(invite)}>
              <Copy size={12} /> Copy invite
            </button>
          </div>
        )}
      </div>
      <div style={card}>
        <div style={{ ...h3, justifyContent: 'space-between' }}>
          <span>Squad Feed</span>
          <button type="button" style={btn} onClick={() => void loadFeed()}><RefreshCw size={12} /></button>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '90px 1fr auto', gap: 6, marginBottom: 8 }}>
          <input style={input} value={sender} onChange={(e) => setSender(e.target.value)} />
          <input style={input} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Share a moment…" />
          <button type="button" style={btn} disabled={busy} onClick={() => void share()}><Send size={12} /></button>
        </div>
        {feed.length === 0 && <div style={{ fontSize: 12, color: C.mute }}>Feed is empty.</div>}
        {feed.map((f) => (
          <div key={f.id} style={{ fontSize: 12, padding: '6px 0', borderTop: `1px solid ${C.border}` }}>
            <b>{f.sender}</b> · {f.title} {f.encrypted && <span style={{ color: f.payload ? C.good : C.mute }}>{f.payload ? '🔓' : '🔒'}</span>}
          </div>
        ))}
      </div>
      <div style={card}>
        <div style={{ ...h3, justifyContent: 'space-between' }}>
          <span>Sunday Squad Wrapped</span>
          <button type="button" style={btn} onClick={() => void loadWrapped()}><RefreshCw size={12} /></button>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 8 }}>
          {awards.map(([k, v]) => (
            <div key={k} style={{ background: '#050508', border: `1px solid ${C.border}`, borderRadius: 8, padding: 10 }}>
              <div style={{ fontSize: 10, color: C.mute, textTransform: 'uppercase' }}>{k}</div>
              <div style={{ fontSize: 13, marginTop: 4 }}>{v}</div>
            </div>
          ))}
        </div>
        {wrapped && (
          <div style={{ marginTop: 12, borderLeft: `4px solid #ff4655`, background: '#050508', padding: 10, borderRadius: 6 }}>
            <div style={{ fontSize: 11, color: C.mute }}>Discord preview</div>
            <div style={{ fontWeight: 700, fontSize: 13 }}>{wrapped.discord.embeds[0].title}</div>
            <div style={{ fontSize: 12, color: C.mute }}>{wrapped.discord.embeds[0].description}</div>
          </div>
        )}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, marginTop: 10 }}>
          <input style={input} value={webhook} onChange={(e) => setWebhook(e.target.value)} placeholder="https://discord.com/api/webhooks/…" />
          <button type="button" style={btn} disabled={busy || !webhook} onClick={() => void postDiscord()}><Send size={14} /> Post</button>
        </div>
        {posted && <div style={{ fontSize: 12, color: C.good, marginTop: 6 }}>Posted to Discord.</div>}
      </div>
    </div>
  );
}
