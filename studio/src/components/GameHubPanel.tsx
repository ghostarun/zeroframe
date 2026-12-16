import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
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
  CaptureMethod,
  FpsGuardReport,
  FpsSessionRecord,
  GameId,
  GameProfilePolicy,
  PerfLogSummary,
} from '../types';
import { GAME_THEMES } from '../games/gameThemes';
import { GameEmblem } from './GameEmblem';

interface GameHubPanelProps {
  activeGame: GameId;
  activeCaptureMethod?: CaptureMethod | null;
  activeProcess?: string | null;
  fpsSessions: FpsSessionRecord[];
  perfLog: PerfLogSummary | null;
  fpsGuard: FpsGuardReport | null;
  policy?: GameProfilePolicy | null;
  widgetTroubleshootFeedback?: { ok: boolean; message: string; ts: number } | null;
  onSelectGame: (game: GameId) => void;
  onRunFpsGuard: () => Promise<void>;
  onWidgetTroubleshoot: (action: 'test_spawn' | 'snap_secondary' | 'snap_primary' | 'reset_defaults') => void;
  onOpenExternalUrl: (url: string) => void;
}

interface GameMeta {
  id: GameId;
  name: string;
  tagline: string;
  accent: string;
  accentSoft: string;
  bgGrad: string;
  capturePolicy: string;
  /** Honest capture-path badge (shared with every Studio surface via gameThemes.ts). */
  captureBadge: string;
  /** Whether the capture path injects into the game process (OBS Game Capture does: graphics hook). */
  injectsHook: boolean;
  hudProfile: string;
  processHint: string;
}

function metaFor(
  id: 'overwatch2' | 'valorant' | 'the_finals',
  rest: Pick<GameMeta, 'tagline' | 'capturePolicy' | 'injectsHook' | 'hudProfile' | 'processHint'>,
): GameMeta {
  const t = GAME_THEMES[id];
  return {
    id,
    name: t.name,
    accent: t.accent,
    accentSoft: t.accentSoft,
    bgGrad: t.gradient,
    captureBadge: t.captureBadge,
    ...rest,
  };
}

const GAMES: GameMeta[] = [
  metaFor('overwatch2', {
    tagline: 'Hero Shooter · Stock OBS Game Capture + 6-Row Killfeed & HP HUD',
    capturePolicy: 'OBS Game Capture (Limit Capture FPS ON)',
    injectsHook: true,
    hudProfile: 'Shorts 9:16 +HUD · Tail Victory/Defeat & Map OCR · AFK Countdown',
    processHint: 'Overwatch.exe',
  }),
  metaFor('valorant', {
    tagline: 'Tactical FPS · Windows Graphics Capture (WGC) + Ace/Clutch Detection',
    capturePolicy: 'Windows Graphics Capture (WGC-Only)',
    injectsHook: false,
    hudProfile: 'Shorts 9:16 +HUD · ACE / 5K Multikill Chaining · Map Catalog',
    processHint: 'VALORANT-Win64-Shipping.exe',
  }),
  metaFor('the_finals', {
    tagline: 'Arena Destruction · WGC-Only + Elimination & Cashout Event Separation',
    capturePolicy: 'Windows Graphics Capture (WGC-Only · Auto-Scale QHD/4K)',
    injectsHook: false,
    hudProfile: 'Shorts 9:16 +HUD · Kill/Death Co-Fire Filter · Squad HUD Crop',
    processHint: 'Discovery.exe',
  }),
];

function normalizeGameFromSession(s: FpsSessionRecord): GameId | 'other' {
  const raw = `${s.game ?? ''} ${s.source ?? ''}`.toLowerCase();
  if (raw.includes('overwatch') || raw.includes('ow2')) return 'overwatch2';
  if (raw.includes('valorant')) return 'valorant';
  if (raw.includes('finals') || raw.includes('discovery')) return 'the_finals';
  return 'other';
}

export function GameHubPanel(props: GameHubPanelProps) {
  const [selectedHub, setSelectedHub] = useState<GameId>(
    GAMES.some((g) => g.id === props.activeGame) ? props.activeGame : 'overwatch2',
  );
  const userPinnedHubRef = useRef(false);
  useEffect(() => {
    if (!userPinnedHubRef.current && GAMES.some((g) => g.id === props.activeGame)) {
      setSelectedHub(props.activeGame);
    }
  }, [props.activeGame]);
  const [fpsBusy, setFpsBusy] = useState(false);

  const meta = GAMES.find((g) => g.id === selectedHub) ?? GAMES[0]!;
  const isLiveNow = Boolean(
    props.activeProcess && props.activeProcess.toLowerCase().includes(meta.processHint.replace('.exe', '').toLowerCase()),
  );

  // Per-Game Match FPS History Logs (strict per-game match — unknown games never pollute OW2!)
  const gameSessions = useMemo(() => {
    return (props.fpsSessions ?? [])
      .filter((s) => normalizeGameFromSession(s) === selectedHub)
      .slice(0, 12);
  }, [props.fpsSessions, selectedHub]);

  const gameAvgFps = useMemo(() => {
    const valid = gameSessions.filter((s) => typeof s.recOnAvgFps === 'number' && Number.isFinite(s.recOnAvgFps) && s.recOnAvgFps > 0);
    if (valid.length === 0) return null;
    return Math.round(valid.reduce((sum, s) => sum + s.recOnAvgFps, 0) / valid.length);
  }, [gameSessions]);

  const gameAvg1Pct = useMemo(() => {
    const valid = gameSessions.filter((s) => typeof s.low1PctFps === 'number' && Number.isFinite(s.low1PctFps) && s.low1PctFps > 0);
    if (valid.length === 0) return null;
    return Math.round(valid.reduce((sum, s) => sum + s.low1PctFps, 0) / valid.length);
  }, [gameSessions]);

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
            {props.activeProcess ? `● Live Detected: ${props.activeProcess}` : '● Auto-Detection Armed (Process Watcher)'}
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
                  userPinnedHubRef.current = true;
                  setSelectedHub(g.id);
                  props.onSelectGame(g.id);
                }}
                style={{
                  textAlign: 'left',
                  padding: '12px 13px',
                  borderRadius: 11,
                  background: isSel ? g.bgGrad : 'var(--bg-card)',
                  border: `1.5px solid ${isSel ? g.accent : 'var(--border)'}`,
                  borderLeft: `3px solid ${isSel ? g.accent : `${g.accent}55`}`,
                  boxShadow: isSel ? `0 0 0 1px ${g.accent}33, 0 6px 22px ${g.accent}2e` : 'none',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  cursor: 'pointer',
                  color: 'var(--ink)',
                  transition: 'box-shadow 160ms ease, border-color 160ms ease',
                }}
              >
                <div style={{ flex: 'none', display: 'flex' }}>
                  <GameEmblem game={g.id} size={42} glow={isSel} label={`${g.name} emblem`} />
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
            boxShadow: `inset 0 1px 0 ${meta.accent}22, 0 0 28px ${meta.accent}14`,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <GameEmblem game={meta.id} size={36} glow />
              <div>
                <div style={{ fontWeight: 750, fontSize: 14, color: 'var(--ink)' }}>{meta.name} Profile</div>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{meta.tagline}</div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <span className="mono" style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, background: 'rgba(0,0,0,0.45)', border: '1px solid var(--border)' }}>
                {meta.capturePolicy}
              </span>
              <span
                className="mono"
                title={
                  meta.injectsHook
                    ? 'Stock OBS Game Capture loads the OBS graphics hook into the game process.'
                    : 'Windows Graphics Capture reads the composited window — nothing is injected into the game.'
                }
                style={{
                  fontSize: 11,
                  padding: '3px 8px',
                  borderRadius: 6,
                  background: meta.accentSoft,
                  border: `1px solid ${meta.accent}66`,
                  color: meta.accent,
                  fontWeight: 650,
                }}
              >
                {meta.captureBadge}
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
              FPS Guard (On-Demand Idle Check)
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

            <span style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
              On-demand only · zero background polling during gameplay
            </span>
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
            Widget not showing up on your 2nd monitor? Test Spawn shows a 10-second preview without changing your Auto-Hide setting:
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button
              type="button"
              className="zf-cta zf-cta-sm"
              onClick={() => props.onWidgetTroubleshoot('test_spawn')}
            >
              <CheckCircle2 size={12} />
              Test Spawn (10s)
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
              onClick={() => props.onWidgetTroubleshoot('snap_secondary')}
            >
              Snap to 2nd Monitor
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
              onClick={() => props.onWidgetTroubleshoot('snap_primary')}
            >
              Pin to Primary
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
              onClick={() => props.onWidgetTroubleshoot('reset_defaults')}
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

          {props.widgetTroubleshootFeedback && (
            <div
              style={{
                fontSize: 11.5,
                color: props.widgetTroubleshootFeedback.ok ? '#6ee7b7' : '#fca5a5',
                display: 'flex',
                alignItems: 'center',
                gap: 5,
              }}
            >
              <Wrench size={11} /> {props.widgetTroubleshootFeedback.message}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
