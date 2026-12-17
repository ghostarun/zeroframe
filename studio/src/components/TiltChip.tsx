import { useEffect, useRef, useState } from 'react';
import { Flame, ShieldAlert } from 'lucide-react';
import { api } from '../api';
import type { GameId, WarRoomTiltResponse } from '../types';

interface TiltChipProps {
  /** Bumped whenever matches change so tilt stays fresh without polling spam. */
  refreshKey: number;
  onSelectGameFilter?: (game: GameId) => void;
}

function gameLabel(g: string | null): string {
  if (g === 'overwatch2') return 'Overwatch 2';
  if (g === 'valorant') return 'Valorant';
  if (g === 'the_finals') return 'THE FINALS';
  if (g === 'marvel_rivals') return 'Marvel Rivals';
  return 'Session';
}

export function TiltChip({ refreshKey, onSelectGameFilter }: TiltChipProps) {
  const [data, setData] = useState<WarRoomTiltResponse | null>(null);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () => {
      api
        .getTiltSummary()
        .then((res) => {
          if (alive) setData(res);
        })
        .catch(() => {
          // silent: chip stays hidden when unavailable
        });
    };
    load();
    // Re-check periodically so a streak ages out of the 4h session window / follows the detected game.
    const id = window.setInterval(load, 120_000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, [refreshKey]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onDocClick);
    return () => window.removeEventListener('mousedown', onDocClick);
  }, [open]);

  if (!data || data.tilt.verdict === 'CALM' || data.tilt.matchesConsidered === 0) {
    return null;
  }
  // Never show another game's streak while a different game is running.
  if (data.activeGame && data.game && data.activeGame !== data.game) {
    return null;
  }

  const isStop = data.tilt.verdict === 'STOP_QUEUEING';
  const streakPart = data.tilt.lossStreak > 0 ? `${data.tilt.lossStreak}L` : '';
  const pillLabel = isStop
    ? `${streakPart ? `${streakPart} · ` : ''}Stop Queueing`
    : `${streakPart ? `${streakPart} · ` : ''}Tilt Caution`;

  const byGameEntries = Object.entries(data.byGame ?? {}) as Array<[GameId, NonNullable<WarRoomTiltResponse['byGame'][GameId]>]>;

  return (
    <div ref={wrapRef} style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={`${gameLabel(data.game)}: ${data.tilt.recommendation}`}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          padding: '3px 9px',
          borderRadius: 999,
          fontSize: 11.5,
          fontWeight: 650,
          cursor: 'pointer',
          background: isStop ? 'rgba(255, 70, 85, 0.2)' : 'rgba(250, 204, 21, 0.16)',
          border: `1px solid ${isStop ? 'rgba(255, 70, 85, 0.65)' : 'rgba(250, 204, 21, 0.5)'}`,
          color: isStop ? '#ff7b86' : '#fde047',
        }}
      >
        {isStop ? <ShieldAlert size={13} /> : <Flame size={13} />}
        <span>{pillLabel}</span>
      </button>

      {open && (
        <div
          style={{
            position: 'absolute',
            top: 'calc(100% + 8px)',
            right: 0,
            width: 300,
            zIndex: 70,
            background: 'var(--surface-1)',
            border: '1px solid var(--border)',
            borderRadius: 10,
            padding: 12,
            boxShadow: '0 16px 40px rgba(0, 0, 0, 0.6)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div>
            <div style={{ fontSize: 11, color: 'var(--ink-muted)', textTransform: 'uppercase', letterSpacing: 0.4 }}>
              Tilt Stop-Loss · {gameLabel(data.game)}
            </div>
            <div style={{ fontSize: 12.5, fontWeight: 600, marginTop: 3, color: 'var(--ink)' }}>
              {data.tilt.recommendation}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 10, fontSize: 11.5, color: 'var(--ink-muted)' }}>
            <span>
              Streak: <b className="mono" style={{ color: 'var(--ink)' }}>{data.tilt.lossStreak}L</b>
            </span>
            {data.tilt.afterLossStreakWrPct !== null && (
              <span>
                Next-game WR:{' '}
                <b className="mono" style={{ color: 'var(--ink)' }}>
                  {data.tilt.afterLossStreakWrPct}%
                </b>
              </span>
            )}
            {data.tilt.rageCountLast45Min > 0 && (
              <span>
                Rage (45m): <b className="mono" style={{ color: 'var(--ink)' }}>{data.tilt.rageCountLast45Min}</b>
              </span>
            )}
          </div>

          {byGameEntries.length > 0 && (
            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 5 }}>
              <div style={{ fontSize: 10.5, color: 'var(--ink-dim)' }}>Recent streaks by game</div>
              {byGameEntries.map(([g, stats]) => (
                <button
                  key={g}
                  type="button"
                  className="zf-btn zf-btn-ghost"
                  style={{
                    justifyContent: 'space-between',
                    width: '100%',
                    fontSize: 11.5,
                    padding: '4px 6px',
                  }}
                  onClick={() => {
                    onSelectGameFilter?.(g);
                    setOpen(false);
                  }}
                >
                  <span>{gameLabel(g)}</span>
                  <span
                    className="mono"
                    style={{
                      color:
                        stats.verdict === 'STOP_QUEUEING'
                          ? '#ff7b86'
                          : stats.verdict === 'CAUTION'
                            ? '#fde047'
                            : 'var(--mint)',
                    }}
                  >
                    {stats.lossStreak > 0 ? `${stats.lossStreak}L` : 'Calm'} ({stats.matchesConsidered})
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
