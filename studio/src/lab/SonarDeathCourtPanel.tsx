import { AudioWaveform, Clapperboard, Film, Loader2, Radar, Skull, Snowflake, Timer } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import type { ClipRecord, MatchRecord } from '../types';
import { labJson } from './labFetch';

type SonarKind =
  | 'kill_chime'
  | 'headshot_ping'
  | 'spike_pulse'
  | 'elim_ping'
  | 'ult_voice'
  | 'elim_chime'
  | 'cashout_siren';

interface SonarEvent {
  id: string;
  clip_id: string;
  timestamp_sec: number;
  kind: SonarKind;
  label: string;
  confidence: number;
  spectral_peak_hz: number | null;
  rms_db: number | null;
  track_index: number;
}

interface DeathCard {
  index: number;
  markerId: string;
  clipId: string;
  clipSec: number;
  matchSec: number;
  preSec: number;
  slowSrcSec: number;
  slowOutSec: number;
  freezeSec: number;
  totalSec: number;
  sinceLastDeathSec: number | null;
  enemyHint: string | null;
  commsSilent: boolean;
  headline: string;
  diagnosis: string[];
}

interface DeathReel {
  id: string;
  status: string;
  death_count: number;
  duration_sec: number;
  output_path: string | null;
  error: string | null;
  cards: DeathCard[];
  created_at: string;
}

export interface SonarDeathCourtPanelProps {
  matches: MatchRecord[];
  clips: ClipRecord[];
  selectedMatchId?: string | null;
  selectedClipId?: string | null;
}

const KIND_COLOR: Record<SonarKind, string> = {
  kill_chime: 'var(--mint)',
  headshot_ping: '#ffd166',
  spike_pulse: '#ff8a5c',
  elim_ping: 'var(--mint)',
  ult_voice: 'var(--accent)',
  elim_chime: 'var(--mint)',
  cashout_siren: '#ff4655',
};

const card: CSSProperties = {
  background: 'var(--surface-1)',
  border: '1px solid var(--border)',
  borderRadius: 12,
  padding: 16,
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
  minWidth: 0,
};

const badge = (color: string): CSSProperties => ({
  fontSize: 11,
  padding: '2px 8px',
  borderRadius: 999,
  border: `1px solid ${color}`,
  color,
  whiteSpace: 'nowrap',
});

const clock = (sec: number): string => {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function SonarDeathCourtPanel({
  matches,
  clips,
  selectedMatchId,
  selectedClipId,
}: SonarDeathCourtPanelProps) {
  const [clipId, setClipId] = useState<string>(selectedClipId ?? clips[0]?.id ?? '');
  const [matchId, setMatchId] = useState<string>(selectedMatchId ?? matches[0]?.id ?? '');
  const [events, setEvents] = useState<SonarEvent[]>([]);
  const [reels, setReels] = useState<DeathReel[]>([]);
  const [syncMarkers, setSyncMarkers] = useState(false);
  const [busy, setBusy] = useState<'scan' | 'plan' | 'render' | null>(null);
  const [sonarMsg, setSonarMsg] = useState<string | null>(null);
  const [courtMsg, setCourtMsg] = useState<string | null>(null);

  useEffect(() => {
    if (selectedClipId) setClipId(selectedClipId);
  }, [selectedClipId]);
  useEffect(() => {
    if (selectedMatchId) setMatchId(selectedMatchId);
  }, [selectedMatchId]);

  const loadEvents = useCallback(async (id: string) => {
    if (!id) return setEvents([]);
    try {
      const r = await labJson<{ events: SonarEvent[] }>(`/api/lab/sonar/events?clipId=${encodeURIComponent(id)}`);
      setEvents(r.events);
    } catch {
      setEvents([]);
    }
  }, []);

  const loadReels = useCallback(async (id: string) => {
    if (!id) return setReels([]);
    try {
      const r = await labJson<{ reels: DeathReel[] }>(`/api/lab/death-court/reels?matchId=${encodeURIComponent(id)}`);
      setReels(r.reels);
    } catch {
      setReels([]);
    }
  }, []);

  useEffect(() => void loadEvents(clipId), [clipId, loadEvents]);
  useEffect(() => void loadReels(matchId), [matchId, loadReels]);

  const scan = async () => {
    if (!clipId) return;
    setBusy('scan');
    setSonarMsg(null);
    try {
      const r = await labJson<{ events: SonarEvent[]; trackIndex: number; markersCreated: number }>(
        '/api/lab/sonar/scan',
        { method: 'POST', body: JSON.stringify({ clipId, syncMarkers }) },
      );
      setEvents(r.events);
      setSonarMsg(
        `${r.events.length} sound event${r.events.length === 1 ? '' : 's'} from Track ${r.trackIndex}` +
          (syncMarkers ? ` · ${r.markersCreated} markers synced` : ''),
      );
    } catch (e) {
      setSonarMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const plan = async () => {
    if (!matchId) return;
    setBusy('plan');
    setCourtMsg(null);
    try {
      await labJson('/api/lab/death-court/plan', {
        method: 'POST',
        body: JSON.stringify({ matchId, maxDurationSec: 90 }),
      });
      await loadReels(matchId);
    } catch (e) {
      setCourtMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const render = async () => {
    if (!matchId) return;
    setBusy('render');
    setCourtMsg(null);
    try {
      await labJson('/api/lab/death-court/render', {
        method: 'POST',
        body: JSON.stringify({ matchId, reelId: reels[0]?.id }),
      });
    } catch (e) {
      setCourtMsg(e instanceof Error ? e.message : String(e));
    } finally {
      await loadReels(matchId);
      setBusy(null);
    }
  };

  const reel = reels[0];
  const maxSec = 90;
  const cards = reel?.cards ?? [];
  const matchLabel = useMemo(
    () => (m: MatchRecord) => `${m.game} · ${m.map_name ?? 'Unknown map'} · ${m.started_at.slice(0, 16).replace('T', ' ')}`,
    [],
  );

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 16 }}>
      {/* Sonar */}
      <section style={card} aria-label="Sonar Audio Scanner">
        <header style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Radar size={18} color="var(--accent)" />
          <h3 style={{ margin: 0, fontSize: 15 }}>Sonar Audio Scanner</h3>
          <span className="mono" style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text-dim, #8a8f98)' }}>
            Track 2 · 16 kHz · idle-only
          </span>
        </header>
        <select className="zf-select" value={clipId} onChange={(e) => setClipId(e.target.value)} aria-label="Clip">
          {clips.length === 0 && <option value="">No clips</option>}
          {clips.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title} ({c.game})
            </option>
          ))}
        </select>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <button className="zf-btn zf-cta" onClick={scan} disabled={!clipId || busy !== null}>
            {busy === 'scan' ? <Loader2 size={14} className="spin" /> : <AudioWaveform size={14} />} Scan Track 2 Game Audio
          </button>
          <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
            <input type="checkbox" checked={syncMarkers} onChange={(e) => setSyncMarkers(e.target.checked)} />
            Mirror high-confidence hits as markers
          </label>
        </div>
        {sonarMsg && <div style={{ fontSize: 12, color: 'var(--mint)' }}>{sonarMsg}</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 360, overflowY: 'auto' }}>
          {events.length === 0 && (
            <div style={{ fontSize: 12, opacity: 0.6 }}>No sound events yet — scan a clip when the game is closed.</div>
          )}
          {events.map((ev) => (
            <div
              key={ev.id}
              style={{
                display: 'grid',
                gridTemplateColumns: 'auto 1fr auto',
                gap: 10,
                alignItems: 'center',
                padding: '8px 10px',
                border: '1px solid var(--border)',
                borderRadius: 8,
              }}
            >
              <button className="zf-btn" title="Jump to timestamp" onClick={() => window.dispatchEvent(new CustomEvent('zf:seek', { detail: { clipId: ev.clip_id, timestampSec: ev.timestamp_sec } }))}>
                <span className="mono">{clock(ev.timestamp_sec)}</span>
              </button>
              <div style={{ minWidth: 0 }}>
                <span style={badge(KIND_COLOR[ev.kind] ?? 'var(--accent)')}>{ev.kind.replace(/_/g, ' ')}</span>
                <div style={{ fontSize: 12, marginTop: 4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ev.label}</div>
              </div>
              <div className="mono" style={{ fontSize: 11, textAlign: 'right', lineHeight: 1.5 }}>
                {ev.spectral_peak_hz !== null && <div>{Math.round(ev.spectral_peak_hz)} Hz</div>}
                {ev.rms_db !== null && <div>{ev.rms_db.toFixed(1)} dB</div>}
                <div style={{ color: 'var(--mint)' }}>{Math.round(ev.confidence * 100)}%</div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Death Court */}
      <section style={card} aria-label="Death Court 90s Reel Builder">
        <header style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Skull size={18} color="var(--accent)" />
          <h3 style={{ margin: 0, fontSize: 15 }}>Death Court 90s Reel Builder</h3>
          <span className="mono" style={{ marginLeft: 'auto', fontSize: 11 }}>8s pre · 0.5x slow-mo · freeze card</span>
        </header>
        <select className="zf-select" value={matchId} onChange={(e) => setMatchId(e.target.value)} aria-label="Match">
          {matches.length === 0 && <option value="">No matches</option>}
          {matches.map((m) => (
            <option key={m.id} value={m.id}>
              {matchLabel(m)}
            </option>
          ))}
        </select>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="zf-btn zf-cta" onClick={plan} disabled={!matchId || busy !== null}>
            {busy === 'plan' ? <Loader2 size={14} className="spin" /> : <Clapperboard size={14} />} Build 90s Death Court Plan
          </button>
          <button className="zf-btn" onClick={render} disabled={!matchId || !reel || busy !== null}>
            {busy === 'render' ? <Loader2 size={14} className="spin" /> : <Film size={14} />} Render MP4
          </button>
        </div>
        {courtMsg && <div style={{ fontSize: 12, color: '#ff4655' }}>{courtMsg}</div>}
        {reel && (
          <>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                <span>
                  <Timer size={12} /> <span className="mono">{reel.duration_sec.toFixed(1)}s</span> / {maxSec}s ·{' '}
                  {reel.death_count} death{reel.death_count === 1 ? '' : 's'}
                </span>
                <span style={badge(reel.status === 'completed' ? 'var(--mint)' : reel.status === 'failed' ? '#ff4655' : 'var(--accent)')}>
                  {reel.status}
                </span>
              </div>
              <div style={{ height: 8, background: 'var(--border)', borderRadius: 4, overflow: 'hidden' }}>
                <div style={{ height: '100%', width: `${Math.min(100, (reel.duration_sec / maxSec) * 100)}%`, background: 'var(--accent)' }} />
              </div>
              {reel.status === 'completed' && reel.output_path && (
                <video
                  controls
                  playsInline
                  src={`/api/lab/death-court/${encodeURIComponent(reel.id)}/video`}
                  style={{ width: '100%', maxHeight: 280, marginTop: 8, borderRadius: 8, background: '#000' }}
                />
              )}
              {reel.output_path && <div className="mono" style={{ fontSize: 11, marginTop: 6, wordBreak: 'break-all' }}>{reel.output_path}</div>}
              {reel.error && <div style={{ fontSize: 11, marginTop: 6, color: '#ff4655' }}>{reel.error}</div>}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 360, overflowY: 'auto' }}>
              {cards.map((c) => (
                <div key={c.markerId} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 }}>
                    <Skull size={14} color="var(--accent)" /> {c.headline}
                    <button
                      type="button"
                      className="zf-btn"
                      style={{ marginLeft: 'auto', fontSize: 11, padding: '2px 8px' }}
                      onClick={() => window.dispatchEvent(new CustomEvent('zf:seek', { detail: { clipId: c.clipId, timestampSec: c.clipSec } }))}
                    >
                      Jump →
                    </button>
                    <span className="mono" style={{ fontSize: 11 }}>{c.totalSec.toFixed(1)}s</span>
                  </div>
                  <div className="mono" style={{ fontSize: 11, margin: '6px 0', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    <span>pre {c.preSec.toFixed(1)}s</span>
                    <span>slow-mo {c.slowSrcSec.toFixed(1)}s → {c.slowOutSec.toFixed(1)}s @0.5x</span>
                    <span><Snowflake size={10} /> freeze {c.freezeSec.toFixed(1)}s</span>
                  </div>
                  <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12, lineHeight: 1.5 }}>
                    {c.diagnosis.map((d, i) => (
                      <li key={i} style={{ color: i === 2 && c.commsSilent ? '#ffd166' : undefined }}>{d}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </>
        )}
        {!reel && <div style={{ fontSize: 12, opacity: 0.6 }}>No plan yet — build one for the selected match.</div>}
      </section>
    </div>
  );
}

export default SonarDeathCourtPanel;
