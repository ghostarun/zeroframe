import { useMemo, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Clock,
  ExternalLink,
  Gauge,
  Monitor,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import type {
  FpsGuardReport,
  FpsSessionRecord,
  GameId,
  GameProfilePolicy,
  PerfLogSummary,
} from '../types';

interface GameHubPanelProps {
  activeGame: GameId;
  activeProcess?: string | null;
  fpsSessions: FpsSessionRecord[];
  perfLog: PerfLogSummary | null;
  fpsGuard: FpsGuardReport | null;
  policy?: GameProfilePolicy | null;
  onSelectGame: (game: GameId) => void;
  onRunFpsGuard: () => Promise<void>;
  onWidgetTroubleshoot: (action: 'test_spawn' | 'snap_secondary' | 'snap_primary' | 'reset_defaults') => void;
  onOpenExternalUrl: (url: string) => void;
}

const FPS_SCHEDULE_KEY = 'zf_fps_guard_schedule_v1';
type FpsGuardSchedule = 'manual' | 'before_ranked' | 'daily_idle' | 'weekly_idle';

interface GameMeta {
  id: GameId;
  name: string;
  tagline: string;
  accent: string;
  bgGrad: string;
  capturePolicy: string;
  antiCheat: string;
  hudProfile: string;
  processHint: string;
}

const GAMES: GameMeta[] = [
  {
    id: 'overwatch2',
    name: 'Overwatch 2',
    tagline: 'Hero Shooter · 60fps OBS Game Capture + 6-Row Killfeed & HP HUD',
    accent: '#f99e1a',
    bgGrad: 'linear-gradient(135deg, rgba(249,158,26,0.22) 0%, rgba(16,18,24,0.96) 62%)',
    capturePolicy: 'Stock OBS Game Capture (Limit Capture FPS ON)',
    antiCheat: 'Defense Matrix Safe · Zero Memory Read',
    hudProfile: 'Shorts 9:16 +HUD · Tail Victory/Defeat & Map OCR · AFK Countdown',
    processHint: 'Overwatch.exe',
  },
  {
    id: 'valorant',
    name: 'Valorant',
    tagline: 'Tactical FPS · Vanguard-Safe WGC + Ace/Clutch & Kill Emblem Detection',
    accent: '#ff4655',
    bgGrad: 'linear-gradient(135deg, rgba(255,70,85,0.24) 0%, rgba(16,18,24,0.96) 62%)',
    capturePolicy: 'Windows Graphics Capture (WGC-Only · Zero Injection)',
    antiCheat: 'Riot Vanguard Safe · Zero Hook',
    hudProfile: 'Shorts 9:16 +HUD · ACE / 5K Multikill Chaining · Map Catalog',
    processHint: 'VALORANT-Win64-Shipping.exe',
  },
  {
    id: 'the_finals',
    name: 'THE FINALS',
    tagline: 'Arena Destruction · WGC-Only + Elimination & Cashout Event Separation',
    accent: '#d21f3c',
    bgGrad: 'linear-gradient(135deg, rgba(210,31,60,0.24) 0%, rgba(250,204,21,0.10) 42%, rgba(16,18,24,0.96) 76%)',
    capturePolicy: 'Windows Graphics Capture (WGC-Only · Auto-Scale QHD/4K)',
    antiCheat: 'EAC Safe · Zero Overlay Injection',
    hudProfile: 'Shorts 9:16 +HUD · Kill/Death Co-Fire Filter · Squad HUD Crop',
    processHint: 'Discovery.exe',
  },
];

/** Bespoke stylized geometric crest SVGs for each supported game (original vector artwork, crisp at any DPI). */
function GameCrestSvg({ game, color }: { game: GameId; color: string }) {
  if (game === 'overwatch2') {
    return (
      <svg width="42" height="42" viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <circle cx="24" cy="24" r="20" stroke={color} strokeWidth="3.5" strokeDasharray="34 8 34 8" />
        <path d="M13 33 L24 14 L35 33" stroke="#f8fafc" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M18.5 29 L24 20 L29.5 29" stroke={color} strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (game === 'valorant') {
    return (
      <svg width="42" height="42" viewBox="0 0 48 48" fill="none" aria-hidden="true">
        <path d="M8 12 L22 36 H14 L6 22 Z" fill={color} />
        <path d="M40 12 L29 31 H21 L34 12 Z" fill="#f8fafc" />
        <circle cx="24" cy="24" r="21" stroke={color} strokeOpacity="0.35" strokeWidth="1.5" />
      </svg>
    );
  }
  return (
    <svg width="42" height="42" viewBox="0 0 48 48" fill="none" aria-hidden="true">
      <polygon points="24,6 41,16 37,37 11,37 7,16" stroke="#facc15" strokeWidth="2.4" fill={`${color}33`} />
      <path d="M15 31 L18 19 L24 25 L30 19 L33 31 Z" fill={color} stroke="#facc15" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  );
}

function normalizeGameFromSession(s: FpsSessionRecord): GameId {
  const raw = `${s.game ?? ''} ${s.source ?? ''}`.toLowerCase();
  if (raw.includes('valorant')) return 'valorant';
  if (raw.includes('finals') || raw.includes('discovery')) return 'the_finals';
  return 'overwatch2';
}

export function GameHubPanel(props: GameHubPanelProps) {
  const [selectedHub, setSelectedHub] = useState<GameId>(
    GAMES.some((g) => g.id === props.activeGame) ? props.activeGame : 'overwatch2',
  );
  const [fpsBusy, setFpsBusy] = useState(false);
  const [schedule, setSchedule] = useState<FpsGuardSchedule>(() => {
    try {
      const saved = window.localStorage.getItem(FPS_SCHEDULE_KEY) as FpsGuardSchedule | null;
      if (saved === 'manual' || saved === 'before_ranked' || saved === 'daily_idle' || saved === 'weekly_idle') {
        return saved;
      }
    } catch {}
    return 'before_ranked';
  });
  const [widgetNotice, setWidgetNotice] = useState<string | null>(null);

  const meta = GAMES.find((g) => g.id === selectedHub) ?? GAMES[0]!;
  const isLiveNow = Boolean(
    props.activeProcess && props.activeProcess.toLowerCase().includes(meta.processHint.replace('.exe', '').toLowerCase()),
  );

  // Per-Game Match FPS History Logs (NOT just the single last recording!)
  const gameSessions = useMemo(() => {
    return (props.fpsSessions ?? [])
      .filter((s) => normalizeGameFromSession(s) === selectedHub)
      .slice(0, 8);
  }, [props.fpsSessions, selectedHub]);

  const gameAvgFps = useMemo(() => {
    if (gameSessions.length === 0) return null;
    return Math.round(gameSessions.reduce((sum, s) => sum + (s.recOnAvgFps || 0), 0) / gameSessions.length);
  }, [gameSessions]);

  const gameAvg1Pct = useMemo(() => {
    if (gameSessions.length === 0) return null;
    return Math.round(gameSessions.reduce((sum, s) => sum + (s.low1PctFps || 0), 0) / gameSessions.length);
  }, [gameSessions]);

  const updateSchedule = (next: FpsGuardSchedule) => {
    setSchedule(next);
    try {
      window.localStorage.setItem(FPS_SCHEDULE_KEY, next);
    } catch {}
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 14 }}>
      {/* 1. CLEAN 3-GAME HUB SELECTOR WITH CUSTOM EMBLEMS */}
      <div className="zf-bench-card" style={{ padding: 14 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={15} style={{ color: 'var(--accent)' }} />
            <strong style={{ fontSize: 14 }}>Game Hubs · Auto-Detection &amp; Per-Game FPS History</strong>
          </div>
          <span className="mono" style={{ fontSize: 11, color: isLiveNow ? 'var(--mint)' : 'var(--ink-muted)' }}>
            {props.activeProcess ? `● Live Detected: ${props.activeProcess}` : '● Auto-Detection Armed (0% GPU)'}
          </span>
        </div>

        {/* 3 Visual Game Cards */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
          {GAMES.map((g) => {
            const isSel = g.id === selectedHub;
            const isProfileActive = g.id === props.activeGame;
            const count = (props.fpsSessions ?? []).filter((s) => normalizeGameFromSession(s) === g.id).length;
            return (
              <button
                key={g.id}
                type="button"
                onClick={() => {
                  setSelectedHub(g.id);
                  props.onSelectGame(g.id);
                }}
                style={{
                  textAlign: 'left',
                  padding: '12px 13px',
                  borderRadius: 11,
                  background: isSel ? g.bgGrad : 'var(--bg-card)',
                  border: `1.5px solid ${isSel ? g.accent : 'var(--border)'}`,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  cursor: 'pointer',
                  color: 'var(--ink)',
                }}
              >
                <div style={{ flex: 'none' }}>
                  <GameCrestSvg game={g.id} color={g.accent} />
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <strong style={{ fontSize: 13.5 }}>{g.name}</strong>
                    {isProfileActive && (
                      <span
                        style={{
                          fontSize: 10,
                          padding: '1px 6px',
                          borderRadius: 999,
                          background: `${g.accent}28`,
                          color: g.accent,
                          fontWeight: 700,
                        }}
                      >
                        Active
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                    {count > 0 ? `${count} FPS session log${count === 1 ? '' : 's'}` : 'Auto-detects on launch'}
                  </div>
                </div>
              </button>
            );
          })}
        </div>

        {/* Active Game Specific Detail Strip + Per-Game Match FPS History Table */}
        <div
          style={{
            marginTop: 12,
            padding: 13,
            borderRadius: 10,
            background: meta.bgGrad,
            border: `1px solid ${meta.accent}44`,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div>
              <div style={{ fontWeight: 750, fontSize: 14, color: 'var(--ink)' }}>{meta.name} Profile</div>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{meta.tagline}</div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <span className="mono" style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, background: 'rgba(0,0,0,0.45)', border: '1px solid var(--border)' }}>
                {meta.capturePolicy}
              </span>
              <span className="mono" style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, background: 'rgba(52,211,153,0.14)', border: '1px solid rgba(52,211,153,0.35)', color: '#6ee7b7' }}>
                {meta.antiCheat}
              </span>
            </div>
          </div>

          <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
            <strong>HUD &amp; Detection Pack:</strong> {meta.hudProfile}
          </div>

          {/* Per-Game Match FPS History Logs */}
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 8,
              background: 'rgba(6, 8, 12, 0.72)',
              border: '1px solid rgba(255,255,255,0.08)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <strong style={{ fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Activity size={13} style={{ color: meta.accent }} />
                {meta.name} Match FPS History ({gameSessions.length} logged)
              </strong>
              {gameAvgFps !== null && (
                <span className="mono" style={{ fontSize: 11.5, color: '#6ee7b7' }}>
                  Avg {gameAvgFps} FPS · 1% Low {gameAvg1Pct} FPS
                </span>
              )}
            </div>

            {gameSessions.length === 0 ? (
              <div style={{ fontSize: 11.5, color: 'var(--ink-dim)' }}>
                No FPS history logged for {meta.name} yet. Launch {meta.name} with RTSS running to record per-match Avg FPS, 1% lows &amp; frame stability automatically.
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
                  <thead>
                    <tr style={{ color: 'var(--ink-dim)', textAlign: 'left', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
                      <th style={{ padding: '4px 6px' }}>Session</th>
                      <th style={{ padding: '4px 6px' }}>Rec ON Avg</th>
                      <th style={{ padding: '4px 6px' }}>1% Low</th>
                      <th style={{ padding: '4px 6px' }}>OBS Render Lag</th>
                      <th style={{ padding: '4px 6px' }}>Delta / Dur</th>
                    </tr>
                  </thead>
                  <tbody>
                    {gameSessions.map((s) => (
                      <tr key={s.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.04)' }}>
                        <td className="mono" style={{ padding: '5px 6px', color: 'var(--ink-muted)' }}>
                          {new Date(s.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                        </td>
                        <td className="mono" style={{ padding: '5px 6px', fontWeight: 700, color: '#6ee7b7' }}>
                          {Math.round(s.recOnAvgFps)} fps
                        </td>
                        <td className="mono" style={{ padding: '5px 6px', color: s.low1PctFps >= 120 ? '#93c5fd' : '#facc15' }}>
                          {Math.round(s.low1PctFps)} fps
                        </td>
                        <td className="mono" style={{ padding: '5px 6px', color: (s.obsRenderLagPct ?? 0) > 1 ? '#fca5a5' : 'var(--ink-muted)' }}>
                          {(s.obsRenderLagPct ?? 0).toFixed(2)}%
                        </td>
                        <td className="mono" style={{ padding: '5px 6px', color: 'var(--ink-dim)' }}>
                          {s.deltaPct !== null ? `${s.deltaPct >= 0 ? '+' : ''}${s.deltaPct.toFixed(1)}% · ` : ''}
                          {Math.max(1, Math.round((s.durationSec ?? 0) / 60))}m
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 2. PROMOTED FPS GUARD + SCHEDULED MAINTENANCE + 2ND-MONITOR WIDGET SELF-TROUBLESHOOTER */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 12 }}>
        {/* Promoted FPS Guard Card */}
        <div className="zf-bench-card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <strong style={{ fontSize: 13.5, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <Gauge size={15} style={{ color: 'var(--accent)' }} />
              FPS Guard &amp; Scheduled Maintenance
            </strong>
            <span
              className="mono"
              style={{
                fontSize: 11,
                padding: '2px 7px',
                borderRadius: 999,
                background:
                  props.fpsGuard?.grade === 'A+' || props.fpsGuard?.grade === 'B'
                    ? 'rgba(52,211,153,0.16)'
                    : 'rgba(250,204,21,0.14)',
                color:
                  props.fpsGuard?.grade === 'A+' || props.fpsGuard?.grade === 'B'
                    ? '#6ee7b7'
                    : '#fde047',
              }}
            >
              {props.fpsGuard ? `GRADE ${props.fpsGuard.grade}` : 'IDLE READY'}
            </span>
          </div>

          <div style={{ fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.45 }}>
            {props.fpsGuard?.gradeLabel ||
              'Verifies 0% GPU encode lag, idle-only FFmpeg safety, and clean OBS frame pacing—strictly while no game is running.'}
            {props.fpsGuard?.latest && (
              <span className="mono" style={{ marginLeft: 6, color: 'var(--ink-dim)' }}>
                (OBS 3D {(props.fpsGuard.latest.obsSmPct ?? 0).toFixed(1)}% · Render Skip {(props.fpsGuard.latest.obsRenderLagPct ?? 0).toFixed(2)}%)
              </span>
            )}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="zf-cta zf-cta-sm"
              disabled={fpsBusy}
              onClick={async () => {
                setFpsBusy(true);
                try {
                  await props.onRunFpsGuard();
                } finally {
                  setFpsBusy(false);
                }
              }}
            >
              <RefreshCw size={12} />
              {fpsBusy ? 'Checking PC…' : 'Run FPS Guard Now'}
            </button>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--ink-muted)' }}>
              <Clock size={12} />
              Schedule:
              <select
                className="zf-select"
                style={{ fontSize: 11.5, padding: '3px 7px' }}
                value={schedule}
                onChange={(e) => updateSchedule(e.target.value as FpsGuardSchedule)}
              >
                <option value="before_ranked">Before Ranked (Idle)</option>
                <option value="daily_idle">Daily Auto-Check (Idle)</option>
                <option value="weekly_idle">Weekly Auto-Check (Idle)</option>
                <option value="manual">Manual Only</option>
              </select>
            </label>
          </div>
        </div>

        {/* 2nd-Monitor Widget Self-Troubleshooter Card */}
        <div className="zf-bench-card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <strong style={{ fontSize: 13.5, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <Monitor size={15} style={{ color: '#22d3ee' }} />
              2nd-Monitor Widget Troubleshooter
            </strong>
            <span className="mono" style={{ fontSize: 10.5, color: '#67e8f9' }}>
              <ShieldCheck size={11} style={{ display: 'inline', verticalAlign: '-1px', marginRight: 3 }} />
              WS_EX_NOACTIVATE
            </span>
          </div>

          <div style={{ fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.45 }}>
            Widget not showing up on your 2nd monitor? Use these instant self-fixes (uses Win32 TopMost without stealing game focus):
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button
              type="button"
              className="zf-cta zf-cta-sm"
              onClick={() => {
                props.onWidgetTroubleshoot('test_spawn');
                setWidgetNotice('Forced widget visible + TopMost! Check your 2nd monitor top-right.');
              }}
            >
              <CheckCircle2 size={12} />
              Test Spawn Now
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
              onClick={() => {
                props.onWidgetTroubleshoot('snap_secondary');
                setWidgetNotice('Snapped widget to 2nd monitor top-right.');
              }}
            >
              Snap to 2nd Monitor
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
              onClick={() => {
                props.onWidgetTroubleshoot('snap_primary');
                setWidgetNotice('Snapped widget to Primary monitor top-right.');
              }}
            >
              Snap to Primary
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
              onClick={() => {
                props.onWidgetTroubleshoot('reset_defaults');
                setWidgetNotice('Reset widget coordinates, opacity & TopMost defaults.');
              }}
            >
              <RotateCcw size={11} />
              Reset Defaults
            </button>
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              style={{ fontSize: 11.5, padding: '5px 8px' }}
              onClick={() => props.onOpenExternalUrl('ms-settings:display')}
            >
              <ExternalLink size={11} />
              Windows Displays
            </button>
          </div>

          {widgetNotice && (
            <div style={{ fontSize: 11.5, color: '#6ee7b7', display: 'flex', alignItems: 'center', gap: 5 }}>
              <Wrench size={11} /> {widgetNotice}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
