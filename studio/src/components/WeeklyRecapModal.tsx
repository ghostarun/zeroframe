import { useFocusTrap } from '../useFocusTrap';
import { useEffect, useState, useRef } from 'react';
import { useEscapeKey } from '../useEscapeKey';
import { BarChart3, CheckCircle2, ExternalLink, Send, X } from 'lucide-react';
import { api } from '../api';
import type { WeeklyRecapData } from '../types';

interface WeeklyRecapModalProps {
  defaultDiscordWebhook?: string;
  onClose: () => void;
  onJumpToMatch?: (matchId: string) => void;
  onNotify: (msg: string, tone?: 'mint') => void;
}

function formatGame(g: string): string {
  if (g === 'overwatch2') return 'Overwatch 2';
  if (g === 'valorant') return 'Valorant';
  if (g === 'the_finals') return 'THE FINALS';
  if (g === 'marvel_rivals') return 'Marvel Rivals';
  return g;
}

export function WeeklyRecapModal({
  defaultDiscordWebhook,
  onClose,
  onJumpToMatch,
  onNotify,
}: WeeklyRecapModalProps) {
  useEscapeKey(true, onClose);
  const [days, setDays] = useState<7 | 30>(7);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wrapped, setWrapped] = useState<WeeklyRecapData | null>(null);

  const [discordOpen, setDiscordOpen] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState(defaultDiscordWebhook ?? '');
  const [posting, setPosting] = useState(false);
  const [postedOk, setPostedOk] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setPostedOk(false);
    api
      .getWeeklyRecap(days)
      .then((res) => {
        if (alive) setWrapped(res.wrapped);
      })
      .catch((err) => {
        if (alive) setError(err instanceof Error ? err.message : 'Failed to load recap');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [days]);

  const handlePostDiscord = async () => {
    const trimmed = webhookUrl.trim();
    if (!trimmed || posting) return;
    setPosting(true);
    try {
      await api.postWeeklyRecapDiscord({ webhookUrl: trimmed, days });
      setPostedOk(true);
      onNotify(`Posted ${days}-day recap to Discord!`, 'mint');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Discord post failed');
    } finally {
      setPosting(false);
    }
  };

  const focusTrapRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(true, focusTrapRef);

  return (
    <div
      ref={focusTrapRef}
      role="dialog"
      aria-modal="true"
      aria-label="Weekly Session Recap"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 80,
        background: 'rgba(5, 7, 11, 0.78)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div
        style={{
          width: 'min(580px, 94vw)',
          maxHeight: '86vh',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--surface-1)',
          border: '1px solid var(--border)',
          borderRadius: 12,
          overflow: 'hidden',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.65)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '13px 16px',
            borderBottom: '1px solid var(--border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <BarChart3 size={16} style={{ color: 'var(--accent)' }} />
            <div>
              <div style={{ fontSize: 14, fontWeight: 650 }}>Session Recap</div>
              <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                Computed locally from your recorded matches
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <button
              type="button"
              className={`zf-filter-chip ${days === 7 ? 'active' : ''}`}
              onClick={() => setDays(7)}
            >
              7 Days
            </button>
            <button
              type="button"
              className={`zf-filter-chip ${days === 30 ? 'active' : ''}`}
              onClick={() => setDays(30)}
            >
              30 Days
            </button>
            <button type="button" className="zf-btn zf-btn-ghost" onClick={onClose} title="Close">
              <X size={15} />
            </button>
          </div>
        </div>

        <div style={{ padding: 16, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {loading ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-muted)', fontSize: 12.5 }}>
              Building recap…
            </div>
          ) : error ? (
            <div style={{ color: '#ff8a94', fontSize: 12.5 }}>{error}</div>
          ) : wrapped && wrapped.totalMatches === 0 && wrapped.clipCount === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-muted)', fontSize: 12.5 }}>
              No matches recorded in the last {days} days.
            </div>
          ) : wrapped ? (
            <>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                  gap: 10,
                }}
              >
                <div style={{ padding: 12, borderRadius: 8, background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Record</div>
                  <div className="mono" style={{ fontSize: 20, fontWeight: 700, marginTop: 2 }}>
                    {wrapped.record}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                    {wrapped.labeledMatches !== undefined && wrapped.labeledMatches < wrapped.totalMatches
                      ? `${wrapped.labeledMatches} labeled of ${wrapped.totalMatches} matches · ${wrapped.clipCount} clips`
                      : `${wrapped.totalMatches} match${wrapped.totalMatches === 1 ? '' : 'es'} · ${wrapped.clipCount} clip${wrapped.clipCount === 1 ? '' : 's'}`}
                  </div>
                </div>

                {wrapped.topGame && (
                  <div style={{ padding: 12, borderRadius: 8, background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Most Played</div>
                    <div style={{ fontSize: 16, fontWeight: 700, marginTop: 4 }}>
                      {formatGame(wrapped.topGame.game)}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                      {wrapped.topGame.matches} match{wrapped.topGame.matches === 1 ? '' : 'es'}
                    </div>
                  </div>
                )}

                {wrapped.countsVerified === true && wrapped.mostKills && (
                  <div style={{ padding: 12, borderRadius: 8, background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Top Frag Game</div>
                    <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2, color: 'var(--mint)' }}>
                      {wrapped.mostKills.count} kills
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 2 }}>
                      <span style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                        {wrapped.mostKills.mapName || formatGame(wrapped.mostKills.game)}
                      </span>
                      {onJumpToMatch && (
                        <button
                          type="button"
                          className="zf-btn zf-btn-ghost"
                          style={{ padding: '1px 5px', fontSize: 10.5 }}
                          onClick={() => {
                            onJumpToMatch(wrapped.mostKills!.matchId);
                            onClose();
                          }}
                        >
                          <ExternalLink size={10} />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {wrapped.countsVerified === true && wrapped.mostDeaths && (
                  <div style={{ padding: 12, borderRadius: 8, background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Toughest Match</div>
                    <div className="mono" style={{ fontSize: 18, fontWeight: 700, marginTop: 2, color: '#ff8a94' }}>
                      {wrapped.mostDeaths.count} deaths
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 2 }}>
                      <span style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                        {wrapped.mostDeaths.mapName || formatGame(wrapped.mostDeaths.game)}
                      </span>
                      {onJumpToMatch && (
                        <button
                          type="button"
                          className="zf-btn zf-btn-ghost"
                          style={{ padding: '1px 5px', fontSize: 10.5 }}
                          onClick={() => {
                            onJumpToMatch(wrapped.mostDeaths!.matchId);
                            onClose();
                          }}
                        >
                          <ExternalLink size={10} />
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {wrapped.loudestPeak && (
                  <div style={{ padding: 12, borderRadius: 8, background: 'var(--surface-2)', border: '1px solid var(--border)' }}>
                    <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Loudest Mic Peak</div>
                    <div className="mono" style={{ fontSize: 16, fontWeight: 700, marginTop: 4 }}>
                      +{wrapped.loudestPeak.deltaDb.toFixed(1)} dB
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                      {wrapped.loudestPeak.label || wrapped.loudestPeak.kind}
                    </div>
                  </div>
                )}
              </div>

              {wrapped.oldestMatchAt && (
                <div style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                  Library history starts {new Date(wrapped.oldestMatchAt).toLocaleDateString()}.
                  {wrapped.countsVerified !== true
                    ? ' Per-match kill/death leaderboards are hidden until scoreboard-verified.'
                    : ''}
                </div>
              )}

              {/* Opt-in Discord Share */}
              <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
                {!discordOpen ? (
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5 }}
                    onClick={() => setDiscordOpen(true)}
                  >
                    <Send size={12} />
                    Share summary to Discord (optional)
                  </button>
                ) : (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <input
                      type="url"
                      className="zf-input"
                      style={{ flex: 1, fontSize: 11.5 }}
                      placeholder="https://discord.com/api/webhooks/..."
                      value={webhookUrl}
                      onChange={(e) => setWebhookUrl(e.target.value)}
                    />
                    <button
                      type="button"
                      className="zf-cta zf-cta-sm"
                      disabled={posting || !webhookUrl.trim()}
                      onClick={() => void handlePostDiscord()}
                    >
                      {postedOk ? <CheckCircle2 size={12} /> : <Send size={12} />}
                      {posting ? 'Posting…' : postedOk ? 'Posted' : 'Post'}
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
