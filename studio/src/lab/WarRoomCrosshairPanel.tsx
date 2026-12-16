import { useCallback, useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { Crosshair, Film, Gauge, ShieldAlert, ShieldCheck, Skull, Swords, Target } from 'lucide-react';
import type { ClipRecord, GameId, MatchSummary } from '../types';
import { labJson } from './labFetch';

interface TiltResult {
  verdict: 'CALM' | 'CAUTION' | 'STOP_QUEUEING';
  lossStreak: number;
  afterLossStreakWrPct: number | null;
  afterLossStreakSamples: number;
  rageCountLast45Min: number;
  recommendation: string;
}
interface SnapshotRow {
  id: string;
  game: GameId;
  heroOrAgent: string | null;
  kills: number;
  deaths: number;
  assists: number;
  acsOrDamage: number;
  percentile: number | null;
  paceKills: number | null;
  createdAt: string;
}
interface SummaryResponse {
  tilt: TiltResult;
  latestSnapshot: SnapshotRow | null;
  paceHistory: SnapshotRow[];
  gameActive: boolean;
}
interface SnapshotResponse {
  summary: string;
  percentile: number | null;
  paceKills: number | null;
}
interface StripFrame {
  index: number;
  timestampSec: number;
  url: string;
  ready: boolean;
}
interface StripResponse {
  status: string;
  frames: StripFrame[];
}
interface Engagement {
  timestampSec: number;
  reactionMs: number | null;
  placementErrDeg: number;
  yawDeg: number;
  pitchDeg: number;
  angleLabel: string;
}
interface CrosshairResult {
  status?: string;
  message?: string;
  sampleCount: number;
  avgReactionMs: number | null;
  medianReactionMs: number | null;
  avgPlacementErrDeg: number | null;
  worstAngleLabel: string | null;
  engagements: Engagement[];
}
interface MetricsResponse {
  latest: (CrosshairResult & { createdAt: string }) | null;
}

const C = {
  bg: '#000',
  card: '#0b0b0f',
  border: '#1f1f28',
  text: '#e8e8ee',
  mute: '#8a8a99',
  gold: '#ffb800',
  good: '#34d399',
  bad: '#f43f5e',
  warn: '#fbbf24',
  accent: '#7f8cff',
};
const card: CSSProperties = { background: C.card, border: `1px solid ${C.border}`, borderRadius: 10, padding: 14, marginBottom: 14 };
const btn: CSSProperties = {
  display: 'inline-flex', alignItems: 'center', gap: 6, background: '#14141c', color: C.text,
  border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 10px', cursor: 'pointer', fontSize: 12,
};
const input: CSSProperties = {
  background: '#050508', color: C.text, border: `1px solid ${C.border}`, borderRadius: 6,
  padding: '5px 8px', fontSize: 12, width: 84,
};
const pill = (color: string): CSSProperties => ({
  display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 700, padding: '2px 8px',
  borderRadius: 999, color, border: `1px solid ${color}55`, background: `${color}14`,
});
const h3: CSSProperties = { margin: '0 0 10px', fontSize: 13, color: C.text, display: 'flex', alignItems: 'center', gap: 8 };

const FOV_PRESETS: Array<{ label: string; deg: number }> = [
  { label: 'Overwatch 2 · 103°', deg: 103 },
  { label: 'Valorant · 103°', deg: 103 },
  { label: 'THE FINALS · 100°', deg: 100 },
];

const VERDICT_COLOR: Record<TiltResult['verdict'], string> = {
  CALM: C.good,
  CAUTION: C.warn,
  STOP_QUEUEING: C.bad,
};

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div style={{ background: '#050508', border: `1px solid ${C.border}`, borderRadius: 8, padding: '10px 12px', minWidth: 120 }}>
      <div style={{ fontSize: 10, color: C.mute, textTransform: 'uppercase', letterSpacing: 0.6 }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, color: C.text, marginTop: 2 }}>{value}</div>
      {hint ? <div style={{ fontSize: 10, color: C.mute }}>{hint}</div> : null}
    </div>
  );
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function WarRoomCrosshairPanel({
  matches,
  clips,
  selectedMatchId,
  selectedClipId,
}: {
  matches: MatchSummary[];
  clips: ClipRecord[];
  selectedMatchId: string | null;
  selectedClipId: string | null;
}) {
  const match = matches.find((m) => m.id === selectedMatchId) ?? null;
  const clip = clips.find((c) => c.id === selectedClipId) ?? match?.clips?.[0] ?? null;
  const game: GameId = (clip?.game ?? match?.game ?? 'overwatch2') as GameId;

  const [summary, setSummary] = useState<SummaryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // TAB snapshot quick-entry
  const [snap, setSnap] = useState({ kills: '', deaths: '', assists: '', acs: '', elapsedMin: '' });
  const [snapResult, setSnapResult] = useState<SnapshotResponse | null>(null);

  // Death strip
  const [deathSec, setDeathSec] = useState('');
  const [strip, setStrip] = useState<StripResponse | null>(null);

  // Crosshair Truth
  const [fovDeg, setFovDeg] = useState(game === 'the_finals' ? 100 : 103);
  const [cross, setCross] = useState<CrosshairResult | null>(null);

  const loadSummary = useCallback(async () => {
    try {
      setSummary(await labJson<SummaryResponse>(`/api/lab/war-room/summary?game=${game}`));
    } catch (e) {
      setError(errText(e));
    }
  }, [game]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    setFovDeg(game === 'the_finals' ? 100 : 103);
  }, [game]);

  useEffect(() => {
    setCross(null);
    setStrip(null);
    if (!clip) return;
    labJson<MetricsResponse>(`/api/lab/crosshair-truth/metrics?clipId=${encodeURIComponent(clip.id)}`)
      .then((r) => setCross(r.latest))
      .catch(() => undefined);
  }, [clip?.id]);

  const submitSnapshot = async () => {
    setBusy('snapshot');
    setError(null);
    try {
      const r = await labJson<SnapshotResponse>('/api/lab/war-room/snapshot', {
        method: 'POST',
        body: JSON.stringify({
          game,
          matchId: match?.id,
          kills: Number(snap.kills),
          deaths: Number(snap.deaths),
          assists: Number(snap.assists),
          acsOrDamage: Number(snap.acs),
          elapsedMatchSec: Number(snap.elapsedMin) * 60,
        }),
      });
      setSnapResult(r);
      await loadSummary();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const buildStrip = async () => {
    if (!clip) return;
    setBusy('strip');
    setError(null);
    try {
      setStrip(
        await labJson<StripResponse>('/api/lab/war-room/death-strip', {
          method: 'POST',
          body: JSON.stringify({ clipId: clip.id, deathSec: Number(deathSec) }),
        }),
      );
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const analyze = async () => {
    if (!clip) return;
    setBusy('analyze');
    setError(null);
    try {
      setCross(
        await labJson<CrosshairResult>('/api/lab/crosshair-truth/analyze', {
          method: 'POST',
          body: JSON.stringify({ clipId: clip.id, fovDeg }),
        }),
      );
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const tilt = summary?.tilt;
  const gameActive = summary?.gameActive ?? false;
  const snapReady = Object.values(snap).every((v) => v !== '' && Number.isFinite(Number(v)));
  const maxErr = Math.max(1, ...(cross?.engagements ?? []).map((e) => e.placementErrDeg));

  return (
    <div style={{ background: C.bg, color: C.text, padding: 16 }}>
      {error ? (
        <div style={{ ...card, borderColor: `${C.bad}66`, color: C.bad, fontSize: 12 }}>{error}</div>
      ) : null}

      <h2 style={{ fontSize: 15, margin: '0 0 12px', display: 'flex', alignItems: 'center', gap: 8 }}>
        <Swords size={16} color={C.gold} /> War Room · Manual Pace Log
      </h2>

      <div style={card}>
        <div style={h3}>
          {tilt?.verdict === 'STOP_QUEUEING' ? <ShieldAlert size={14} color={C.bad} /> : <ShieldCheck size={14} color={C.good} />}
          Tilt Stop-Loss
          {tilt ? <span style={pill(VERDICT_COLOR[tilt.verdict])}>{tilt.verdict.replace('_', ' ')}</span> : null}
        </div>
        {tilt ? (
          <>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              <Kpi label="Loss streak" value={String(tilt.lossStreak)} />
              <Kpi
                label={`WR after ${tilt.lossStreak || 'N'} Ls`}
                value={tilt.afterLossStreakWrPct != null ? `${tilt.afterLossStreakWrPct}%` : '—'}
                hint={`${tilt.afterLossStreakSamples} samples`}
              />
              <Kpi label="Rage spikes · 45 min" value={String(tilt.rageCountLast45Min)} />
            </div>
            <div style={{ marginTop: 10, fontSize: 13, color: VERDICT_COLOR[tilt.verdict] }}>{tilt.recommendation}</div>
          </>
        ) : (
          <div style={{ fontSize: 12, color: C.mute }}>Loading…</div>
        )}
      </div>

      <div style={card}>
        <div style={h3}><Gauge size={14} color={C.accent} /> Manual Scoreboard Snapshot · self-history percentile &amp; pace</div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {(
            [
              ['kills', 'K'],
              ['deaths', 'D'],
              ['assists', 'A'],
              ['acs', game === 'valorant' ? 'ACS' : 'DMG'],
              ['elapsedMin', 'Min'],
            ] as const
          ).map(([k, label]) => (
            <label key={k} style={{ fontSize: 11, color: C.mute, display: 'flex', alignItems: 'center', gap: 4 }}>
              {label}
              <input
                style={{ ...input, width: 64 }}
                inputMode="decimal"
                value={snap[k]}
                onChange={(e) => setSnap({ ...snap, [k]: e.target.value })}
              />
            </label>
          ))}
          <button style={btn} disabled={!snapReady || busy === 'snapshot'} onClick={() => void submitSnapshot()}>
            <Target size={12} /> Rank snapshot
          </button>
        </div>
        {snapResult ? <div style={{ marginTop: 10, fontSize: 14, color: C.gold, fontWeight: 700 }}>{snapResult.summary}</div> : null}
        {summary?.paceHistory.length ? (
          <div style={{ marginTop: 8, fontSize: 11, color: C.mute }}>
            Recent: {summary.paceHistory.slice(0, 5).map((s) => `${Math.round(s.acsOrDamage)}${s.percentile != null ? ` (${s.percentile}p)` : ''}`).join(' · ')}
          </div>
        ) : null}
      </div>

      <div style={card}>
        <div style={h3}><Skull size={14} color={C.bad} /> 6-Frame Pre-Death Strip (idle-only)</div>
        {!clip ? (
          <div style={{ fontSize: 12, color: C.mute }}>Select a clip to build a death strip.</div>
        ) : (
          <>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <label style={{ fontSize: 11, color: C.mute }}>
                Death at (s){' '}
                <input style={input} inputMode="decimal" value={deathSec} onChange={(e) => setDeathSec(e.target.value)} />
              </label>
              <button
                style={btn}
                disabled={deathSec === '' || !Number.isFinite(Number(deathSec)) || busy === 'strip'}
                onClick={() => void buildStrip()}
              >
                <Film size={12} /> Build strip
              </button>
              {gameActive ? <span style={pill(C.warn)}>Game active · extraction deferred</span> : null}
            </div>
            {strip ? (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, minmax(0, 1fr))', gap: 6, marginTop: 10 }}>
                {strip.frames.map((f) => (
                  <div key={f.index} style={{ background: '#050508', border: `1px solid ${C.border}`, borderRadius: 6, overflow: 'hidden' }}>
                    {f.ready ? (
                      <img src={f.url} alt={`t=${f.timestampSec}s`} style={{ width: '100%', display: 'block', aspectRatio: '16 / 9' }} />
                    ) : (
                      <div style={{ aspectRatio: '16 / 9', display: 'grid', placeItems: 'center', fontSize: 10, color: C.mute }}>pending</div>
                    )}
                    <div style={{ fontSize: 10, color: C.mute, textAlign: 'center', padding: 2 }}>{f.timestampSec.toFixed(1)}s</div>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        )}
      </div>

      <h2 style={{ fontSize: 15, margin: '18px 0 12px', display: 'flex', alignItems: 'center', gap: 8 }}>
        <Crosshair size={16} color={C.gold} /> Crosshair Truth
        <span style={pill(C.good)}><ShieldCheck size={11} /> Offline-only · finished VODs</span>
        <span style={pill(C.warn)}>Experimental · center ROI</span>
      </h2>

      <div style={card}>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <select style={{ ...input, width: 180 }} value={fovDeg} onChange={(e) => setFovDeg(Number(e.target.value))}>
            {FOV_PRESETS.map((p) => (
              <option key={p.label} value={p.deg}>{p.label}</option>
            ))}
          </select>
          <button style={btn} disabled={!clip || gameActive || busy === 'analyze'} onClick={() => void analyze()}>
            <Crosshair size={12} /> Analyze finished VOD
          </button>
          {gameActive ? <span style={pill(C.bad)}>Refused while a game is running</span> : null}
          {!clip ? <span style={{ fontSize: 11, color: C.mute }}>Select a clip first.</span> : null}
        </div>

        {cross ? (
          cross.sampleCount === 0 ? (
            <div style={{ marginTop: 10, fontSize: 12, color: C.mute }}>
              {cross.message ?? 'No measurable engagements found in this VOD.'}
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12 }}>
                <Kpi label="Avg reaction" value={cross.avgReactionMs != null ? `${cross.avgReactionMs} ms` : '—'} />
                <Kpi label="Median" value={cross.medianReactionMs != null ? `${cross.medianReactionMs} ms` : '—'} />
                <Kpi label="Placement error" value={cross.avgPlacementErrDeg != null ? `${cross.avgPlacementErrDeg.toFixed(2)}°` : '—'} />
                <Kpi label="Worst angle" value={cross.worstAngleLabel ?? '—'} hint={`${cross.sampleCount} engagements`} />
              </div>
              <table style={{ width: '100%', marginTop: 12, fontSize: 11, borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ color: C.mute, textAlign: 'left' }}>
                    <th>Time</th><th>Reaction</th><th>Error</th><th>Angle</th><th style={{ width: '35%' }} />
                  </tr>
                </thead>
                <tbody>
                  {cross.engagements.map((e, i) => (
                    <tr key={`${e.timestampSec}-${i}`} style={{ borderTop: `1px solid ${C.border}` }}>
                      <td>{e.timestampSec.toFixed(1)}s</td>
                      <td>{e.reactionMs != null ? `${e.reactionMs} ms` : '—'}</td>
                      <td>{e.placementErrDeg.toFixed(2)}°</td>
                      <td>{e.angleLabel}</td>
                      <td>
                        <div style={{ height: 6, borderRadius: 3, background: '#14141c' }}>
                          <div
                            style={{
                              height: 6, borderRadius: 3, width: `${Math.min(100, (e.placementErrDeg / maxErr) * 100)}%`,
                              background: e.placementErrDeg > 3 ? C.bad : e.placementErrDeg > 1.5 ? C.warn : C.good,
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )
        ) : null}
      </div>
    </div>
  );
}

export default WarRoomCrosshairPanel;
