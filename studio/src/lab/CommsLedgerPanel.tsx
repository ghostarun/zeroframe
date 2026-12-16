import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { ClipboardCopy, FileText, Mic, Search, ShieldCheck, Swords, VolumeX, Wand2 } from 'lucide-react';
import type { ClipRecord, MatchSummary } from '../types';
import { labJson } from './labFetch';

interface CommsStatus {
  runtime: { available: boolean; engine: string; message: string };
  transcriptCount: number;
  privacy: { label: string };
  gameActive: boolean;
}
interface SearchHit {
  transcriptId: string;
  clipId: string;
  matchId: string | null;
  speaker: string;
  start_sec: number;
  end_sec: number;
  snippet: string;
}
interface BleepPlan {
  windowCount: number;
  windows: Array<{ start_sec: number; end_sec: number; word: string; trackKind: string }>;
  plan: { ok: boolean; error?: string; processedTracks: number[]; untouchedTracks: number[] };
}
interface Fight {
  fight_index: number;
  start_sec: number;
  end_sec: number;
  outcome: 'won' | 'lost' | 'traded';
  first_pick: 'ally' | 'enemy' | 'unknown';
  ally_ults: unknown[];
  enemy_ults: unknown[];
  summary: string;
}
interface FightsResponse {
  fights: Fight[];
  llmPrompt: string;
}

const C = {
  bg: '#000',
  card: '#0b0b0f',
  border: '#1f1f28',
  text: '#e8e8ee',
  mute: '#8a8a99',
  gold: '#ffb800',
  won: '#34d399',
  lost: '#f43f5e',
  traded: '#fbbf24',
  accent: '#7f8cff',
};
const card: CSSProperties = { background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 14, marginBottom: 14 };
const btn: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6, background: '#14141c', color: C.text,
  border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 10px', cursor: 'pointer', fontSize: 12,
};
const pill = (color: string): CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 700, padding: '2px 8px',
  borderRadius: 999, color, border: `1px solid ${color}55`, background: `${color}18`,
});

function clock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function Snippet({ text }: { text: string }) {
  const parts = text.split(/(\[\[|\]\])/);
  let on = false;
  return (
    <span>
      {parts.map((p, i) => {
        if (p === '[[') { on = true; return null; }
        if (p === ']]') { on = false; return null; }
        return on ? <mark key={i} style={{ background: C.gold, color: '#000', borderRadius: 3, padding: '0 2px' }}>{p}</mark> : <span key={i}>{p}</span>;
      })}
    </span>
  );
}

export interface CommsLedgerPanelProps {
  matches: MatchSummary[];
  clips: ClipRecord[];
  selectedMatchId: string | null;
  selectedClipId: string | null;
}

export function CommsLedgerPanel({ matches, clips, selectedMatchId, selectedClipId }: CommsLedgerPanelProps) {
  const [status, setStatus] = useState<CommsStatus | null>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [consent, setConsent] = useState(false);
  const [ass, setAss] = useState('');
  const [bleep, setBleep] = useState<BleepPlan | null>(null);
  const [fights, setFights] = useState<FightsResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const clipId = selectedClipId ?? null;
  const matchId = selectedMatchId ?? null;
  const clipTitle = useMemo(() => clips.find((c) => c.id === clipId)?.title ?? null, [clips, clipId]);
  const matchLabel = useMemo(() => {
    const m = matches.find((x) => x.id === matchId);
    return m ? `${m.map_name ?? m.game} · ${m.result ?? 'unlabeled'}` : null;
  }, [matches, matchId]);

  const run = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setMsg(null);
    try { await fn(); } catch (e) { setMsg(e instanceof Error ? e.message : String(e)); } finally { setBusy(null); }
  }, []);

  useEffect(() => {
    labJson<CommsStatus>('/api/lab/comms/status').then(setStatus).catch((e: Error) => setMsg(e.message));
  }, []);

  useEffect(() => {
    setFights(null);
    if (!matchId) return;
    labJson<FightsResponse>(`/api/lab/teamfights?matchId=${encodeURIComponent(matchId)}`).then(setFights).catch(() => undefined);
  }, [matchId]);

  useEffect(() => {
    const q = query.trim();
    if (!q) { setHits([]); return; }
    const t = setTimeout(() => {
      labJson<{ hits: SearchHit[] }>(`/api/lab/comms/search?q=${encodeURIComponent(q)}&limit=25`)
        .then((r) => setHits(r.hits))
        .catch((e: Error) => setMsg(e.message));
    }, 200);
    return () => clearTimeout(t);
  }, [query]);

  const post = <T,>(url: string, body: unknown) => labJson<T>(url, { method: 'POST', body: JSON.stringify(body) });
  const copy = (text: string, note: string) => {
    void navigator.clipboard?.writeText(text).then(() => setMsg(note), () => setMsg('Clipboard unavailable'));
  };

  return (
    <div style={{ background: C.bg, color: C.text, padding: 16, fontFamily: 'Inter, Segoe UI, sans-serif' }}>
      {msg && <div style={{ ...card, borderColor: C.gold, color: C.gold, fontSize: 12 }}>{msg}</div>}

      <section style={card}>
        <h3 style={{ margin: '0 0 10px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 15 }}>
          <Mic size={16} /> Comms Brain
          <span style={pill(consent ? C.gold : C.won)}>
            <ShieldCheck size={12} /> {consent ? 'Mic + Discord Track 3 (local only)' : 'Mic-only (Track 4)'}
          </span>
          {status && <span style={pill(status.runtime.available ? C.won : C.mute)}>Whisper: {status.runtime.available ? status.runtime.engine : 'unavailable'}</span>}
        </h3>
        {status && !status.runtime.available && <div style={{ fontSize: 12, color: C.mute, marginBottom: 8 }}>{status.runtime.message}</div>}

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, background: '#101016', border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 10px' }}>
          <Search size={14} color={C.mute} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search all VOD comms${status ? ` (${status.transcriptCount} lines)` : ''}…`}
            style={{ flex: 1, background: 'transparent', border: 0, outline: 0, color: C.text, fontSize: 13 }}
          />
        </div>
        {hits.map((h) => (
          <div key={h.transcriptId} style={{ fontSize: 12, padding: '6px 0', borderBottom: `1px solid ${C.border}`, display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ flex: 1 }}>
              <span style={{ color: h.speaker === 'You' ? C.gold : C.accent, fontWeight: 700 }}>{h.speaker}</span>{' '}
              <span style={{ color: C.mute }}>{clock(h.start_sec)}–{clock(h.end_sec)} · clip {h.clipId.slice(0, 10)}</span>
              <div><Snippet text={h.snippet} /></div>
            </div>
            <button
              type="button"
              style={btn}
              onClick={() => window.dispatchEvent(new CustomEvent('zf:seek', { detail: { clipId: h.clipId, timestampSec: h.start_sec } }))}
            >
              Jump →
            </button>
          </div>
        ))}

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginTop: 12 }}>
          <label style={{ fontSize: 12, color: C.mute, display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            Also transcribe Track 3 Discord (opt-in; stays local, excluded from Wrapped)
          </label>
          <button style={btn} disabled={busy !== null} onClick={() => run('purge-discord', async () => {
            const r = await labJson<{ deleted: number }>('/api/lab/comms/discord', { method: 'DELETE' });
            setConsent(false);
            setMsg(`Purged ${r.deleted} Discord transcript line(s) from local DB.`);
            setStatus(await labJson<CommsStatus>('/api/lab/comms/status'));
          })}>Purge Discord lines</button>
          <button style={btn} disabled={!clipId || busy !== null} onClick={() => run('tx', async () => {
            const r = await post<{ results: Array<{ trackKind: string; inserted: number }> }>('/api/lab/comms/transcribe', { clipId, includeDiscordConsent: consent });
            setMsg(`Transcribed: ${r.results.map((x) => `${x.trackKind} ${x.inserted}`).join(', ')}`);
            setStatus(await labJson<CommsStatus>('/api/lab/comms/status'));
          })}><Wand2 size={12} /> Transcribe{clipTitle ? ` “${clipTitle.slice(0, 24)}”` : ''}</button>
          <button style={btn} disabled={!clipId || busy !== null} onClick={() => run('ass', async () => {
            setAss((await post<{ ass: string }>('/api/lab/comms/karaoke-ass', { clipId })).ass);
          })}><FileText size={12} /> Karaoke .ass</button>
          <button style={btn} disabled={!clipId || busy !== null} onClick={() => run('bleep', async () => {
            setBleep(await post<BleepPlan>('/api/lab/comms/auto-bleep-plan', { clipId, includeDiscordConsent: consent }));
          })}><VolumeX size={12} /> Auto-Bleep plan (no render)</button>
        </div>
        {!clipId && <div style={{ fontSize: 11, color: C.mute, marginTop: 6 }}>Select a clip to transcribe or generate subtitles.</div>}

        {ass && (
          <div style={{ marginTop: 10 }}>
            <button style={btn} onClick={() => copy(ass, '.ass copied')}><ClipboardCopy size={12} /> Copy .ass</button>
            <pre style={{ maxHeight: 160, overflow: 'auto', fontSize: 11, color: C.mute, background: '#08080c', padding: 8, borderRadius: 6 }}>{ass}</pre>
          </div>
        )}
        {bleep && (
          <div style={{ marginTop: 10, fontSize: 12 }}>
            <div style={{ color: C.mute }}>
              Plan only (no file written) · {bleep.windowCount} window(s) · Track 2 Game Audio untouched ·{' '}
              {bleep.plan.ok ? `bleeps tracks [${bleep.plan.processedTracks.map((t) => t + 1).join(', ')}] (incl. Track 1 Mix)` : bleep.plan.error}
            </div>
            {bleep.windows.map((w, i) => (
              <div key={i}>{clock(w.start_sec)}–{clock(w.end_sec)} · <b>{w.word}</b> · {w.trackKind}</div>
            ))}
          </div>
        )}
      </section>

      <section style={card}>
        <h3 style={{ margin: '0 0 10px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 15 }}>
          <Swords size={16} /> Your Engagements Ledger {matchLabel && <span style={{ color: C.mute, fontWeight: 400, fontSize: 12 }}>{matchLabel}</span>}
        </h3>
        <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
          <button style={btn} disabled={!matchId || busy !== null} onClick={() => run('tf', async () => {
            setFights(await post<FightsResponse>('/api/lab/teamfights/analyze', { matchId }));
          })}><Swords size={12} /> Analyze fights</button>
          {fights && fights.fights.length > 0 && (
            <button style={btn} onClick={() => copy(fights.llmPrompt, 'Local-LLM coach prompt copied')}><ClipboardCopy size={12} /> Copy Local-LLM Coach Prompt</button>
          )}
        </div>
        {!matchId && <div style={{ fontSize: 11, color: C.mute }}>Select a match to analyze.</div>}
        {fights?.fights.length === 0 && <div style={{ fontSize: 12, color: C.mute }}>No fights detected from markers yet.</div>}
        {fights?.fights.map((f) => {
          const color = f.outcome === 'won' ? C.won : f.outcome === 'lost' ? C.lost : C.traded;
          return (
            <div key={f.fight_index} style={{ borderLeft: `3px solid ${color}`, background: '#0e0e14', borderRadius: 6, padding: '8px 10px', marginBottom: 8 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12 }}>
                <b>#{f.fight_index}</b>
                <span style={{ color: C.mute }}>{clock(f.start_sec)}–{clock(f.end_sec)}</span>
                <span style={pill(color)}>{f.outcome.toUpperCase()}</span>
                <span style={pill(f.first_pick === 'ally' ? C.won : f.first_pick === 'enemy' ? C.lost : C.mute)}>First pick: {f.first_pick}</span>
                <span style={{ marginLeft: 'auto', color: C.gold }}>Ults {f.ally_ults.length} vs {f.enemy_ults.length}</span>
              </div>
              <div style={{ fontSize: 12, color: C.mute, marginTop: 4 }}>{f.summary}</div>
            </div>
          );
        })}
      </section>
    </div>
  );
}

export default CommsLedgerPanel;
