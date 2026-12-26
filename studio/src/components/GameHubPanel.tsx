import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  ExternalLink,
  Gauge,
  Monitor,
  RefreshCw,
  RotateCcw,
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
import { fpsGuardLine } from '../utils/fpsGuardText';
import { GameEmblem } from './GameEmblem';

interface GameHubPanelProps {
  activeGame: GameId;
  activeCaptureMethod?: CaptureMethod | null;
  activeProcess?: string | null;
  /** While a recording runs the scene must not change. */
  isRecording?: boolean;
  /** False when the user switched game detection off. */
  gameWatcherOn?: boolean;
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
  /** Honest capture-path badge (shared with every Studio surface via gameThemes.ts). */
  captureBadge: string;
  /** Whether the capture path injects into the game process (OBS Game Capture does: graphics hook). */
  injectsHook: boolean;
  processHint: string;
}

function metaFor(
  id: 'overwatch2' | 'valorant' | 'the_finals',
  rest: Pick<GameMeta, 'tagline' | 'injectsHook' | 'processHint'>,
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
    tagline: 'Finds kills, deaths, Play of the Game, map, hero and result',
    injectsHook: true,
    processHint: 'Overwatch.exe',
  }),
  metaFor('valorant', {
    tagline: 'Finds kills, deaths, aces, map and result',
    injectsHook: false,
    processHint: 'VALORANT-Win64-Shipping.exe',
  }),
  metaFor('the_finals', {
    tagline: 'Finds eliminations, deaths, cashouts, map and placement',
    injectsHook: false,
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

  const gameLowestFps = useMemo(() => {
    const valid = gameSessions.filter((s) => typeof s.low1PctFps === 'number' && Number.isFinite(s.low1PctFps) && s.low1PctFps > 0);
    if (valid.length === 0) return null;
    return Math.round(Math.min(...valid.map((s) => s.low1PctFps)));
  }, [gameSessions]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 14 }}>
      {/* 1. CLEAN 3-GAME HUB SELECTOR WITH CUSTOM EMBLEMS */}
      <div className="zf-bench-card" style={{ padding: 14 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Sparkles size={15} style={{ color: 'var(--accent)' }} />
            <strong style={{ fontSize: 14 }}>Your games</strong>
          </div>
          <span className="mono" style={{ fontSize: 11, color: isLiveNow ? 'var(--mint)' : 'var(--ink-muted)' }}>
            {props.activeProcess
              ? `● Running now: ${props.activeProcess}`
              : props.gameWatcherOn === false
                ? 'Game detection is off'
                : 'No game running'}
          </span>
        </div>

        {/* 3 Visual Game Cards */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
          {GAMES.map((g) => {
            const isSel = g.id === selectedHub;
            const isRunning = Boolean(props.activeProcess?.toLowerCase().includes(g.processHint.replace('.exe', '').toLowerCase()));
            const count = (props.fpsSessions ?? []).filter((s) => normalizeGameFromSession(s) === g.id).length;
            return (
              <button
                key={g.id}
                type="button"
                aria-pressed={isSel}
                // Only changes what is shown here. The OBS scene has its own button below.
                onClick={() => {
                  userPinnedHubRef.current = true;
                  setSelectedHub(g.id);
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
                    {isRunning && (
                      <span
                        style={{
                          fontSize: 11,
                          padding: '1px 6px',
                          borderRadius: 999,
                          background: `${g.accent}28`,
                          color: g.accent,
                          fontWeight: 700,
                        }}
                      >
                        Running
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                    {count > 0 ? `FPS of ${count} match${count === 1 ? '' : 'es'}` : 'Starts with the game'}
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
                <div style={{ fontWeight: 750, fontSize: 14, color: 'var(--ink)' }}>{meta.name}</div>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{meta.tagline}</div>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <span
                className="mono"
                title={
                  meta.injectsHook
                    ? 'OBS records the picture directly from the game.'
                    : 'Windows hands the picture of the game window to OBS. Nothing touches the game itself.'
                }
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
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
              <button
                type="button"
                className="zf-btn"
                disabled={Boolean(props.isRecording) || meta.id === props.activeGame}
                title={
                  props.isRecording
                    ? 'A recording is running. Stop it before you change the scene.'
                    : meta.id === props.activeGame
                      ? `OBS already uses the ${meta.name} scene.`
                      : `Switch OBS to the ${meta.name} scene now. ZeroFrame also does this by itself when the game starts.`
                }
                onClick={() => props.onSelectGame(meta.id)}
              >
                {meta.id === props.activeGame ? 'Scene in use' : 'Use this scene'}
              </button>
            </div>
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
                Your FPS{gameSessions.length > 0 ? ` in ${gameSessions.length} match${gameSessions.length === 1 ? '' : 'es'}` : ''}
              </strong>
              {gameAvgFps !== null && (
                <span className="mono" style={{ fontSize: 11.5, color: '#6ee7b7' }}>
                  Average {gameAvgFps} · lowest {gameLowestFps ?? '–'}
                </span>
              )}
            </div>

            {gameSessions.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--ink-dim)' }}>
                No numbers yet. They appear after a match when the free program RTSS is running and the widget is set to “Live FPS and history”.
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }}>
                  <thead>
                    <tr style={{ color: 'var(--ink-dim)', textAlign: 'left', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
                      <th style={{ padding: '4px 6px' }}>Match</th>
                      <th style={{ padding: '4px 6px' }}>Average while recording</th>
                      <th style={{ padding: '4px 6px' }}>Lowest FPS</th>
                      <th style={{ padding: '4px 6px' }}>Skipped by OBS</th>
                      <th style={{ padding: '4px 6px' }}>Difference · length</th>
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
                          {Math.max(1, Math.round((s.durationSec ?? 0) / 60))} min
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
              Load of OBS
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
              {props.fpsGuard ? props.fpsGuard.grade === 'N/A' ? 'Not measured yet' : `Grade ${props.fpsGuard.grade}` : 'Not measured yet'}
            </span>
          </div>

          <div style={{ fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.45 }}>
            {fpsGuardLine(props.fpsGuard)}
            {props.fpsGuard?.latest && (
              <span className="mono" style={{ marginLeft: 6, color: 'var(--ink-dim)' }}>
                ({props.fpsGuard.latest.obsSmPct?.toFixed(1) ?? '–'}% of your graphics card)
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
              {fpsBusy ? 'Measuring…' : 'Measure now'}
            </button>

            <span style={{ fontSize: 12, color: 'var(--ink-dim)' }}>
              Runs only when you press the button
            </span>
          </div>
        </div>

        {/* 2nd-Monitor Widget Self-Troubleshooter Card */}
        <div className="zf-bench-card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <strong style={{ fontSize: 13.5, display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <Monitor size={15} style={{ color: '#22d3ee' }} />
              Widget does not show?
            </strong>
            <span style={{ fontSize: 12, color: '#67e8f9' }}>It never takes you out of the game</span>
          </div>

          <div style={{ fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.45 }}>
            Show it for a moment to see where it is. Your settings do not change by that.
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <button
              type="button"
              className="zf-cta zf-cta-sm"
              onClick={() => props.onWidgetTroubleshoot('test_spawn')}
            >
              <CheckCircle2 size={12} />
              Show it for 10 seconds
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
              onClick={() => props.onWidgetTroubleshoot('snap_secondary')}
            >
              Move it to the second screen
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
              onClick={() => props.onWidgetTroubleshoot('snap_primary')}
            >
              Move it to the main screen
            </button>
            <button
              type="button"
              className="zf-btn"
              style={{ fontSize: 11.5, padding: '5px 9px' }}
              onClick={() => props.onWidgetTroubleshoot('reset_defaults')}
            >
              <RotateCcw size={11} />
              Reset the widget
            </button>
            <button
              type="button"
              className="zf-btn zf-btn-ghost"
              style={{ fontSize: 11.5, padding: '5px 8px' }}
              onClick={() => props.onOpenExternalUrl('ms-settings:display')}
            >
              <ExternalLink size={11} />
              Screen settings in Windows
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
