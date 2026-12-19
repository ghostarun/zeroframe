import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  armDiagnosticWatch,
  cancelDiagnosticWatch,
  exportDiagnosticWatchUrl,
  getDiagnosticWatchReport,
  getDiagnosticWatchStatus,
  listDiagnosticWatchReports,
  type DiagnosticWatchGame,
  type DiagnosticWatchReport,
  type DiagnosticWatchReportSummary,
  type DiagnosticWatchScope,
  type DiagnosticWatchStatus,
} from '../api';
import { useEscapeKey } from '../useEscapeKey';
import { useFocusTrap } from '../useFocusTrap';

type Tone = 'mint' | 'accent';

export interface DiagnosticWatchCardProps {
  onToast?: (message: string, tone?: Tone) => void;
}

const GAMES: { id: DiagnosticWatchGame; label: string }[] = [
  { id: 'overwatch2', label: 'Overwatch 2' },
  { id: 'the_finals', label: 'THE FINALS' },
  { id: 'valorant', label: 'VALORANT' },
];
const SCOPES: { id: DiagnosticWatchScope; label: string }[] = [
  { id: 'next_match', label: 'Next Match' },
  { id: 'next_session', label: 'Next Session' },
];
const gameLabel = (id?: string | null) => GAMES.find((g) => g.id === id)?.label ?? id ?? 'Unknown game';
const scopeLabel = (id?: string | null) => SCOPES.find((s) => s.id === id)?.label ?? id ?? '';

const VERDICTS: Record<string, { label: string; color: string }> = {
  fixable_culprits: { label: 'Fixable Culprits', color: 'var(--mint)' },
  hardware_ceiling: { label: 'Hardware Ceiling', color: 'var(--amber)' },
  mixed: { label: 'Mixed', color: 'var(--accent)' },
  insufficient_evidence: { label: 'Insufficient Evidence', color: 'var(--ink-dim)' },
};
const verdictOf = (v?: string | null) => VERDICTS[v ?? ''] ?? VERDICTS.insufficient_evidence;
const sevColor = (s?: string) =>
  s === 'high' ? 'var(--accent-rec)' : s === 'medium' ? 'var(--amber)' : 'var(--mint)';

const card: CSSProperties = {
  background: 'var(--bg-card)',
  border: '1px solid var(--border)',
  borderRadius: 12,
  padding: 18,
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
  color: 'var(--ink)',
  fontVariantNumeric: 'tabular-nums',
};
const title: CSSProperties = { fontSize: 15, fontWeight: 700, margin: 0 };
const sub: CSSProperties = { fontSize: 12, color: 'var(--ink-muted)', margin: '2px 0 0' };
const label: CSSProperties = {
  fontSize: 12,
  letterSpacing: '0.08em',
  textTransform: 'uppercase',
  color: 'var(--ink-dim)',
  marginBottom: 6,
};
const btn: CSSProperties = {
  padding: '7px 12px',
  borderRadius: 8,
  border: '1px solid var(--line-btn)',
  background: 'var(--bg-btn)',
  color: 'var(--ink)',
  fontSize: 13,
  cursor: 'pointer',
};
const primaryBtn: CSSProperties = {
  ...btn,
  padding: '10px 16px',
  border: '1px solid var(--accent)',
  background: 'var(--accent)',
  color: '#0b0b0f',
  fontWeight: 700,
  fontSize: 14,
};
const pill = (on: boolean): CSSProperties => ({
  ...btn,
  borderRadius: 999,
  padding: '5px 12px',
  border: `1px solid ${on ? 'var(--accent)' : 'var(--line-btn)'}`,
  color: on ? 'var(--accent)' : 'var(--ink)',
  fontWeight: on ? 700 : 500,
});
const badge = (color: string): CSSProperties => ({
  fontSize: 11,
  fontWeight: 700,
  padding: '2px 8px',
  borderRadius: 999,
  border: `1px solid ${color}`,
  color,
  textTransform: 'uppercase',
  letterSpacing: '0.04em',
  whiteSpace: 'nowrap',
});
const panel: CSSProperties = {
  border: '1px solid var(--border)',
  borderRadius: 10,
  padding: '10px 12px',
};

function num(v: number | null | undefined, suffix = '', digits = 0): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(digits)}${suffix}` : '—';
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function download(url: string, filename: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function statusText(s: DiagnosticWatchStatus | null): string | null {
  if (!s) return null;
  if (s.message && s.state !== 'idle') return s.message;
  const target = `${gameLabel(s.game)} (${scopeLabel(s.scope)})`;
  if (s.state === 'armed') return `Armed for ${target}`;
  if (s.state === 'recording') return `Recording ${target}…`;
  if (s.state === 'analyzing') return 'Match captured — analysis pending idle';
  return null;
}

function ReportModal({
  report,
  onClose,
  onMonitorAgain,
  onToast,
}: {
  report: DiagnosticWatchReport;
  onClose: () => void;
  onMonitorAgain: (game: DiagnosticWatchGame, scope: DiagnosticWatchScope) => void;
  onToast: (m: string, t?: Tone) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEscapeKey(true, onClose);
  useFocusTrap(true, ref);

  const v = verdictOf(report.verdict);
  const s = report.summary ?? {};
  const culprits = report.culprits ?? [];
  const hw = report.hardwareCeiling;
  const spikes = report.spikes ?? [];
  const lagText =
    s.obsRenderLagPct != null || s.obsEncodeLagPct != null
      ? `${num(s.obsRenderLagPct, '%', 1)} / ${num(s.obsEncodeLagPct, '%', 1)}`
      : '—';

  const copyPrompt = async () => {
    let text = report.aiPrompt ?? '';
    if (!text) {
      try {
        const res = await fetch(exportDiagnosticWatchUrl(report.id, 'prompt'));
        text = await res.text();
      } catch {
        text = '';
      }
    }
    const ok = text ? await copyText(text) : false;
    onToast(ok ? 'Copied! Paste into ChatGPT / Claude / Gemini' : 'Could not copy prompt', ok ? 'mint' : 'accent');
  };

  const stats: [string, string][] = [
    ['Avg FPS', num(s.avgFps)],
    ['1% Low', num(s.onePercentLowFps)],
    ['Recording Penalty', num(s.recordingPenaltyPct, '%', 1)],
    ['OBS Render / Encode Lag', lagText],
    ['Display', num(s.displayHz, ' Hz')],
  ];

  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label="Diagnostic Watch Report"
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
          width: 'min(720px, 94vw)',
          maxHeight: '88vh',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--surface-1)',
          border: '1px solid var(--border)',
          borderRadius: 12,
          overflow: 'hidden',
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.65)',
          color: 'var(--ink)',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '14px 18px', borderBottom: '1px solid var(--border)' }}>
          <div>
            <h3 style={title}>Diagnostic Watch Report</h3>
            <p style={sub}>
              {gameLabel(report.game)} · {scopeLabel(report.scope)} · {new Date(report.createdAt).toLocaleString()}
            </p>
          </div>
          <button type="button" style={btn} onClick={onClose}>
            Close
          </button>
        </div>

        <div style={{ overflowY: 'auto', padding: 18, display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* 1. Verdict */}
          <div style={{ ...panel, borderLeft: `4px solid ${v.color}`, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={badge(v.color)}>{v.label}</span>
              {report.confidence && <span style={badge('var(--ink-dim)')}>{report.confidence} confidence</span>}
            </div>
            <div style={{ fontSize: 16, fontWeight: 700 }}>{report.headline ?? v.label}</div>
            {report.explanation && <div style={{ ...sub, color: 'var(--ink)', lineHeight: 1.5 }}>{report.explanation}</div>}
          </div>

          {/* 2. Performance summary */}
          <div>
            <div style={label}>Performance Summary</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8 }}>
              {stats.map(([k, val]) => (
                <div key={k} style={{ ...panel, padding: '8px 10px' }}>
                  <div style={{ ...label, marginBottom: 2, fontSize: 11 }}>{k}</div>
                  <div style={{ fontSize: 16, fontWeight: 700 }}>{val}</div>
                </div>
              ))}
            </div>
          </div>

          {/* 3. Culprits */}
          <div>
            <div style={label}>Culprits to Eliminate ({culprits.length})</div>
            {culprits.length === 0 ? (
              <div style={sub}>No fixable culprits found.</div>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {culprits.map((c, i) => (
                  <li key={c.id ?? i} style={{ ...panel, borderLeft: `3px solid ${sevColor(c.severity)}` }}>
                    <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
                      <input type="checkbox" style={{ marginTop: 3 }} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
                          <span style={{ fontSize: 13, fontWeight: 600 }}>{c.title}</span>
                          {c.severity && <span style={badge(sevColor(c.severity))}>{c.severity}</span>}
                        </div>
                        {c.observed && <div style={sub}>Observed: {c.observed}</div>}
                        {c.action && <div style={{ ...sub, color: 'var(--ink)' }}><strong>Fix:</strong> {c.action}</div>}
                        {c.retest && <div style={sub}><strong>Retest:</strong> {c.retest}</div>}
                      </div>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* 4. Hardware ceiling */}
          <div>
            <div style={label}>Hardware Ceiling</div>
            <div style={{ ...panel, display: 'flex', flexDirection: 'column', gap: 4 }}>
              {hw ? (
                <>
                  {hw.cpu && <div style={{ fontSize: 13 }}><strong>CPU:</strong> {hw.cpu}</div>}
                  {hw.gpu && <div style={{ fontSize: 13 }}><strong>GPU:</strong> {hw.gpu}</div>}
                  {(hw.evidence ?? []).map((e, i) => (
                    <div key={i} style={sub}>• {e}</div>
                  ))}
                  {(hw.missingSensors?.length ?? 0) > 0 && (
                    <div style={{ ...sub, color: 'var(--amber)' }}>
                      Missing sensors: {hw.missingSensors!.join(', ')} — hardware verdict may be incomplete.
                    </div>
                  )}
                  {!hw.cpu && !hw.gpu && !(hw.evidence?.length) && <div style={sub}>No hardware-limit evidence recorded.</div>}
                </>
              ) : (
                <div style={sub}>No hardware-limit evidence recorded.</div>
              )}
            </div>
          </div>

          {/* 5. Spike timeline */}
          <div>
            <div style={label}>Spike Timeline ({spikes.length})</div>
            {spikes.length === 0 ? (
              <div style={sub}>No significant frame-rate drops captured.</div>
            ) : (
              <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                {spikes.map((sp, i) => (
                  <li key={i} style={{ ...panel, display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                    <span style={{ fontWeight: 700, fontSize: 13, minWidth: 52 }}>
                      {sp.atSec != null ? `${Math.floor(sp.atSec / 60)}:${String(Math.floor(sp.atSec % 60)).padStart(2, '0')}` : '—'}
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13 }}>
                        {sp.fps != null ? `Dropped to ${num(sp.fps)} FPS` : 'Frame drop'}
                        {sp.durationMs != null ? ` for ${num(sp.durationMs, ' ms')}` : ''}
                      </div>
                      {sp.note && <div style={sub}>{sp.note}</div>}
                      {(sp.processes?.length ?? 0) > 0 && (
                        <div style={sub}>Background: {sp.processes!.join(', ')}</div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* 6. Footer */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: '12px 18px', borderTop: '1px solid var(--border)' }}>
          <button type="button" style={primaryBtn} onClick={() => void copyPrompt()}>
            Copy AI Prompt
          </button>
          <button type="button" style={btn} onClick={() => download(exportDiagnosticWatchUrl(report.id, 'json'), `zeroframe-watch-${report.id}.json`)}>
            Export JSON
          </button>
          <button type="button" style={btn} onClick={() => download(exportDiagnosticWatchUrl(report.id, 'zip'), `zeroframe-watch-${report.id}.zip`)}>
            Export ZIP
          </button>
          <button
            type="button"
            style={{ ...btn, marginLeft: 'auto' }}
            onClick={() => {
              onClose();
              onMonitorAgain((report.game as DiagnosticWatchGame) ?? 'overwatch2', (report.scope as DiagnosticWatchScope) ?? 'next_match');
            }}
          >
            Monitor Again
          </button>
        </div>
      </div>
    </div>
  );
}

export default function DiagnosticWatchCard({ onToast }: DiagnosticWatchCardProps) {
  const toast = useCallback((m: string, t: Tone = 'mint') => onToast?.(m, t), [onToast]);
  const [game, setGame] = useState<DiagnosticWatchGame>('overwatch2');
  const [scope, setScope] = useState<DiagnosticWatchScope>('next_match');
  const [status, setStatus] = useState<DiagnosticWatchStatus | null>(null);
  const [reports, setReports] = useState<DiagnosticWatchReportSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<DiagnosticWatchReport | null>(null);
  const lastState = useRef<string>('idle');

  const loadReports = useCallback(async () => {
    try {
      const res = await listDiagnosticWatchReports();
      setReports(Array.isArray(res) ? res : (res.reports ?? []));
    } catch {
      /* list is best-effort */
    }
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const s = await getDiagnosticWatchStatus();
      setStatus(s);
      setError(null);
      if (lastState.current !== 'idle' && s.state === 'idle') void loadReports();
      lastState.current = s.state;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Diagnostic Watch unavailable');
    }
  }, [loadReports]);

  useEffect(() => {
    void loadStatus();
    void loadReports();
  }, [loadStatus, loadReports]);

  const active = status != null && ['armed', 'recording', 'analyzing'].includes(status.state);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => void loadStatus(), 4000);
    return () => window.clearInterval(id);
  }, [active, loadStatus]);

  const arm = useCallback(
    async (g: DiagnosticWatchGame, sc: DiagnosticWatchScope) => {
      setBusy(true);
      try {
        const s = await armDiagnosticWatch({ game: g, scope: sc });
        setStatus(s);
        lastState.current = s.state;
        setError(null);
        toast('Diagnostic Watch armed', 'mint');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Could not arm watch';
        setError(msg);
        toast(msg, 'accent');
      } finally {
        setBusy(false);
      }
    },
    [toast],
  );

  const cancel = useCallback(async () => {
    setBusy(true);
    try {
      setStatus(await cancelDiagnosticWatch());
      lastState.current = 'idle';
      toast('Diagnostic Watch cancelled', 'mint');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not cancel watch';
      setError(msg);
      toast(msg, 'accent');
    } finally {
      setBusy(false);
    }
  }, [toast]);

  const openReport = useCallback(
    async (id: string) => {
      try {
        setOpen(await getDiagnosticWatchReport(id));
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Could not open report', 'accent');
      }
    },
    [toast],
  );

  const text = statusText(status);

  return (
    <section style={card} data-wayfinder="settings-diagnostic-watch">
      <div>
        <h3 style={title}>Monitor Next Match / Session</h3>
        <p style={sub}>
          Arm a watch, play normally, and ZeroFrame will tell you what is costing FPS — fixable culprits or a hardware ceiling.
        </p>
      </div>

      {error && <div style={{ fontSize: 12, color: 'var(--accent-rec)', wordBreak: 'break-word' }}>{error}</div>}

      {active ? (
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <span style={badge('var(--mint)')} role="status">
            {text ?? status?.state}
          </span>
          <button type="button" style={btn} disabled={busy} onClick={() => void cancel()}>
            Cancel Watch
          </button>
        </div>
      ) : (
        <>
          <div>
            <div style={label}>Game</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {GAMES.map((g) => (
                <button key={g.id} type="button" aria-pressed={game === g.id} style={pill(game === g.id)} onClick={() => setGame(g.id)}>
                  {g.label}
                </button>
              ))}
            </div>
          </div>
          <div>
            <div style={label}>Scope</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {SCOPES.map((s) => (
                <button key={s.id} type="button" aria-pressed={scope === s.id} style={pill(scope === s.id)} onClick={() => setScope(s.id)}>
                  {s.label}
                </button>
              ))}
            </div>
          </div>
          <button type="button" style={{ ...primaryBtn, opacity: busy ? 0.7 : 1 }} disabled={busy} onClick={() => void arm(game, scope)}>
            {busy ? 'Arming…' : 'Arm Diagnostic Watch'}
          </button>
        </>
      )}

      <div>
        <div style={label}>Recent Watch Reports ({reports.length})</div>
        {reports.length === 0 ? (
          <div style={sub}>No reports yet. Arm a watch and finish a match to get your first verdict.</div>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {reports.slice(0, 8).map((r) => {
              const v = verdictOf(r.verdict);
              return (
                <li key={r.id}>
                  <button
                    type="button"
                    onClick={() => void openReport(r.id)}
                    style={{
                      ...panel,
                      width: '100%',
                      textAlign: 'left',
                      background: 'transparent',
                      color: 'var(--ink)',
                      cursor: 'pointer',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                    }}
                  >
                    <span style={{ minWidth: 0 }}>
                      <span style={{ display: 'block', fontSize: 13, fontWeight: 600 }}>
                        {gameLabel(r.game)} · {scopeLabel(r.scope)}
                      </span>
                      <span style={sub}>{new Date(r.createdAt).toLocaleString()}</span>
                    </span>
                    <span style={badge(v.color)}>{v.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {open && (
        <ReportModal
          report={open}
          onClose={() => setOpen(null)}
          onMonitorAgain={(g, sc) => {
            setGame(g);
            setScope(sc);
            void arm(g, sc);
          }}
          onToast={toast}
        />
      )}
    </section>
  );
}
