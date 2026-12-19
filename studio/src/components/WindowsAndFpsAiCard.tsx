import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import {
  fpsAiPackDownloadUrl,
  getFpsAiDiagnosticsPack,
  getWindowsIntegration,
  updateWindowsIntegration,
  type FpsAiOpportunity,
  type FpsAiPackResponse,
  type FpsAiPcSpecs,
  type WindowsIntegrationPatch,
  type WindowsIntegrationStatus,
} from '../api';

type Tone = 'mint' | 'accent';

export interface WindowsAndFpsAiCardProps {
  /** Which half to render: Windows startup, the FPS AI Pack, or both (default). */
  section?: 'all' | 'windows' | 'fpsai';
  onToast?: (message: string, tone?: Tone) => void;
}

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
const sectionLabel: CSSProperties = {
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
const row: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 12,
  padding: '10px 12px',
  border: '1px solid var(--border)',
  borderRadius: 10,
};
const statusPill = (on: boolean): CSSProperties => ({
  fontSize: 12,
  fontWeight: 700,
  padding: '2px 8px',
  borderRadius: 999,
  border: `1px solid ${on ? 'var(--mint)' : 'var(--line-btn)'}`,
  color: on ? 'var(--mint)' : 'var(--ink-dim)',
  background: on ? 'var(--mint-bg)' : 'transparent',
  textTransform: 'uppercase',
  letterSpacing: '0.04em',
  whiteSpace: 'nowrap',
});
const mono: CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
  fontSize: 12,
  padding: '6px 8px',
  borderRadius: 6,
  background: 'var(--bg-input)',
  border: '1px solid var(--line-btn)',
  wordBreak: 'break-all',
};
const severityColor: Record<FpsAiOpportunity['severity'], string> = {
  high: 'var(--accent-rec)',
  medium: 'var(--amber)',
  low: 'var(--mint)',
};

function Toggle({
  checked,
  disabled,
  onChange,
  label,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      style={{
        width: 42,
        height: 24,
        flexShrink: 0,
        borderRadius: 999,
        border: `1px solid ${checked ? 'var(--mint)' : 'var(--line-btn)'}`,
        background: checked ? 'var(--mint-bg)' : 'var(--bg-btn)',
        position: 'relative',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.6 : 1,
        padding: 0,
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 3,
          left: checked ? 21 : 3,
          width: 16,
          height: 16,
          borderRadius: '50%',
          background: checked ? 'var(--mint)' : 'var(--ink-dim)',
          transition: 'left 120ms ease',
        }}
      />
    </button>
  );
}

function downloadBlob(content: string, filename: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to legacy path */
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

function fmt(value: unknown, suffix = '', missing = 'Unknown'): string {
  if (value === null || value === undefined || value === '') return missing;
  return `${value}${suffix}`;
}

/** Text for probe-only specs (GPU / Display) when the PowerShell probe hasn't produced them. */
function probeMissingText(specs: FpsAiPcSpecs | undefined): string {
  if (!specs) return 'Unknown';
  if (specs.probeState === 'deferred_game_active') return 'Deferred while a game runs — Refresh after you exit';
  if (specs.probeState === 'unavailable') return specs.probeError ? `Unavailable (${specs.probeError})` : 'Unavailable';
  return 'Not reported';
}

function cpuText(specs: FpsAiPcSpecs | undefined): string {
  if (!specs) return 'Unknown';
  const parts: string[] = [];
  if (specs.cpuCores) parts.push(`${specs.cpuCores} cores`);
  if (specs.cpuThreads) parts.push(`${specs.cpuThreads} threads`);
  return fmt(specs.cpuModel) + (parts.length ? ` · ${parts.join(' / ')}` : '');
}

export default function WindowsAndFpsAiCard({ onToast, section = 'all' }: WindowsAndFpsAiCardProps) {
  const showWindows = section !== 'fpsai';
  const showFpsAi = section !== 'windows';
  const toast = useCallback((m: string, t: Tone = 'mint') => onToast?.(m, t), [onToast]);

  // ── Windows integration ──
  const [win, setWin] = useState<WindowsIntegrationStatus | null>(null);
  const [winError, setWinError] = useState<string | null>(null);
  const [winBusy, setWinBusy] = useState<keyof WindowsIntegrationPatch | null>(null);

  const loadWin = useCallback(async () => {
    try {
      setWin(await getWindowsIntegration());
      setWinError(null);
    } catch (err) {
      setWinError(err instanceof Error ? err.message : 'Windows integration unavailable');
    }
  }, []);

  useEffect(() => {
    void loadWin();
  }, [loadWin]);

  const patchWin = useCallback(
    async (key: keyof WindowsIntegrationPatch, value: boolean, okMsg: string) => {
      setWinBusy(key);
      try {
        const next = await updateWindowsIntegration({ [key]: value });
        setWin(next);
        setWinError(next.lastError ?? null);
        if (next.lastError) toast(next.lastError, 'accent');
        else toast(okMsg, 'mint');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Update failed';
        setWinError(msg);
        toast(msg, 'accent');
      } finally {
        setWinBusy(null);
      }
    },
    [toast],
  );

  const unsupported = win?.supported === false;

  // ── FPS AI pack ──
  const [pack, setPack] = useState<FpsAiPackResponse | null>(null);
  const [packLoading, setPackLoading] = useState(false);
  const [packError, setPackError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadPack = useCallback(async () => {
    setPackLoading(true);
    try {
      setPack(await getFpsAiDiagnosticsPack());
      setPackError(null);
    } catch (err) {
      setPackError(err instanceof Error ? err.message : 'Could not build FPS AI pack');
    } finally {
      setPackLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 3500);
    return () => window.clearTimeout(id);
  }, [copied]);

  const ensurePack = useCallback(async (): Promise<FpsAiPackResponse | null> => {
    if (pack) return pack;
    setPackLoading(true);
    try {
      const res = await getFpsAiDiagnosticsPack();
      setPack(res);
      setPackError(null);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not build FPS AI pack';
      setPackError(msg);
      toast(msg, 'accent');
      return null;
    } finally {
      setPackLoading(false);
    }
  }, [pack, toast]);

  const onCopy = useCallback(async () => {
    const res = await ensurePack();
    if (!res) return;
    const ok = await copyText(res.markdownPrompt);
    if (ok) {
      setCopied(true);
      toast('Copied! Paste into ChatGPT / Claude / Gemini', 'mint');
    } else {
      toast('Clipboard blocked — use Download .md instead', 'accent');
    }
  }, [ensurePack, toast]);

  const onDownload = useCallback(
    async (format: 'md' | 'json') => {
      const res = pack;
      const stamp = new Date().toISOString().slice(0, 10);
      if (res) {
        if (format === 'md') downloadBlob(res.markdownPrompt, `zeroframe-fps-ai-pack-${stamp}.md`, 'text/markdown');
        else downloadBlob(JSON.stringify(res.pack, null, 2), `zeroframe-fps-ai-pack-${stamp}.json`, 'application/json');
        return;
      }
      // Not loaded yet: let the controller stream the file directly.
      const a = document.createElement('a');
      a.href = fpsAiPackDownloadUrl(format);
      a.download = `zeroframe-fps-ai-pack-${stamp}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    },
    [pack],
  );

  const shortcutRow = (
    label: string,
    hint: string,
    installed: boolean,
    key: 'startMenuShortcut' | 'desktopShortcut',
    path?: string | null,
  ) => (
    <div style={row}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
          {label}
          <span style={statusPill(installed)}>{installed ? 'Installed' : 'Not Added'}</span>
        </div>
        <div style={sub} title={path ?? undefined}>
          {installed && path ? path : hint}
        </div>
      </div>
      <button
        type="button"
        style={{ ...btn, opacity: !win || unsupported || winBusy ? 0.6 : 1 }}
        disabled={!win || unsupported || winBusy !== null}
        onClick={() =>
          void patchWin(key, !installed, installed ? `${label} removed` : `${label} added`)
        }
      >
        {winBusy === key ? 'Working…' : installed ? 'Remove' : 'Add'}
      </button>
    </div>
  );

  const specs = pack?.pack.specs;
  const opportunities = pack?.pack.opportunities ?? [];
  const missing = probeMissingText(specs);

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: 16 }}>
      {/* Card 1 — Windows Launch & Auto-Start */}
      {showWindows && (
      <section style={card} data-wayfinder="settings-windows-integration">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
          <div>
            <h3 style={title}>Windows Launch &amp; Auto-Start</h3>
            <p style={sub}>Start with Windows, arm capture on game launch, and pin ZeroFrame where you need it.</p>
          </div>
          <button type="button" style={btn} onClick={() => void loadWin()}>
            Refresh
          </button>
        </div>

        {unsupported && (
          <div style={{ ...sub, color: 'var(--amber)' }}>Windows integration is only available on Windows hosts.</div>
        )}
        {winError && <div style={{ fontSize: 12, color: 'var(--accent-rec)', wordBreak: 'break-word' }}>{winError}</div>}

        <div style={row}>
          <div>
            <div style={{ fontSize: 13, fontWeight: 600 }}>Start with Windows</div>
            <div style={sub}>Launches minimized to the tray when you sign in.</div>
          </div>
          <Toggle
            label="Start with Windows"
            checked={Boolean(win?.startWithWindows)}
            disabled={!win || unsupported || winBusy !== null}
            onChange={(v) =>
              void patchWin('startWithWindows', v, v ? 'ZeroFrame will start with Windows' : 'Start with Windows disabled')
            }
          />
        </div>

        <div style={row}>
          <div>
            <div style={{ fontSize: 13, fontWeight: 600 }}>Auto-Start with Game Detection</div>
            <div style={sub}>Arms capture automatically when supported or custom games launch.</div>
          </div>
          <Toggle
            label="Auto-Start with Game Detection"
            checked={Boolean(win?.autoStartWithGames)}
            disabled={!win || winBusy !== null}
            onChange={(v) =>
              void patchWin(
                'autoStartWithGames',
                v,
                v ? 'Capture will arm when a game launches' : 'Game-detection auto-start disabled',
              )
            }
          />
        </div>

        <div>
          <div style={sectionLabel}>Shortcuts</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {shortcutRow(
              'Start Menu Shortcut',
              'Find ZeroFrame from Windows Search and the Start menu.',
              Boolean(win?.startMenuShortcut),
              'startMenuShortcut',
              win?.startMenuShortcutPath,
            )}
            {shortcutRow(
              'Desktop Shortcut',
              'One double-click to open ZeroFrame Studio.',
              Boolean(win?.desktopShortcut),
              'desktopShortcut',
              win?.desktopShortcutPath,
            )}
          </div>
        </div>

        <div>
          <div style={sectionLabel}>Resolved Executable</div>
          <div style={mono}>{win ? win.exePath || 'Not resolved (running from source?)' : winError ? 'Unavailable' : 'Loading…'}</div>
        </div>
      </section>
      )}

      {/* Card 2 — FPS Optimization AI Pack */}
      {showFpsAi && (
      <section style={card} data-wayfinder="settings-fps-ai-pack">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
          <div>
            <h3 style={title}>FPS Optimization AI Pack</h3>
            <p style={sub}>
              Bundle this PC&apos;s specs, FPS sessions and detected bottlenecks into a prompt any LLM can act on.
            </p>
          </div>
          <button type="button" style={btn} disabled={packLoading} onClick={() => void loadPack()}>
            {packLoading ? 'Scanning…' : pack ? 'Refresh' : 'Scan PC'}
          </button>
        </div>

        {packError && <div style={{ fontSize: 12, color: 'var(--accent-rec)' }}>{packError}</div>}

        {pack ? (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
              {[
                ['CPU', cpuText(specs)],
                [
                  'GPU',
                  fmt(specs?.gpuName, '', missing) + (specs?.gpuName && specs.gpuVramGb ? ` · ${specs.gpuVramGb} GB VRAM` : ''),
                ],
                ['RAM', fmt(specs?.totalRamGb, ' GB')],
                [
                  'Display',
                  specs?.displayRefreshHz || specs?.displayResolution
                    ? [specs.displayRefreshHz ? `${specs.displayRefreshHz} Hz` : null, specs.displayResolution]
                        .filter(Boolean)
                        .join(' · ')
                    : missing,
                ],
                ['FPS Sessions Saved', String(pack.pack.metrics?.totalSessions ?? 0)],
                ['Generated', new Date(pack.pack.generatedAt).toLocaleString()],
              ].map(([k, v]) => (
                <div key={k} style={{ ...row, flexDirection: 'column', alignItems: 'flex-start', gap: 2, padding: '8px 10px' }}>
                  <div style={sectionLabel}>{k}</div>
                  <div style={{ fontSize: 13, fontWeight: 600, wordBreak: 'break-word' }}>{v}</div>
                </div>
              ))}
            </div>

            <div>
              <div style={sectionLabel}>Potential FPS Gain Opportunities ({opportunities.length})</div>
              {opportunities.length === 0 ? (
                <div style={sub}>No obvious bottlenecks detected — your PC looks well tuned.</div>
              ) : (
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {opportunities.map((o, i) => (
                    <li
                      key={`${o.area}-${i}`}
                      style={{
                        ...row,
                        alignItems: 'flex-start',
                        borderLeft: `3px solid ${severityColor[o.severity] ?? 'var(--ink-dim)'}`,
                      }}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontSize: 13, fontWeight: 600, wordBreak: 'break-word' }}>{o.area}</div>
                        {o.finding && <div style={{ ...sub, wordBreak: 'break-word' }}>{o.finding}</div>}
                        {o.exploitIdea && (
                          <div style={{ ...sub, color: 'var(--ink)', marginTop: 4, wordBreak: 'break-word' }}>
                            <strong>Try:</strong> {o.exploitIdea}
                          </div>
                        )}
                      </div>
                      <span
                        style={{
                          ...statusPill(true),
                          flexShrink: 0,
                          borderColor: severityColor[o.severity] ?? 'var(--line-btn)',
                          color: severityColor[o.severity] ?? 'var(--ink-dim)',
                          background: 'transparent',
                        }}
                      >
                        {o.severity}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        ) : (
          !packLoading && (
            <div style={sub}>
              Not scanned yet. Click <strong>Scan PC</strong>, or copy the prompt directly — it scans on demand.
            </div>
          )
        )}

        <button type="button" style={{ ...primaryBtn, opacity: packLoading ? 0.7 : 1 }} disabled={packLoading} onClick={() => void onCopy()}>
          {copied ? 'Copied! Paste into ChatGPT / Claude / Gemini' : 'Copy Pastable AI / LLM Prompt'}
        </button>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" style={btn} onClick={() => void onDownload('md')}>
            Download .md Report
          </button>
          <button type="button" style={btn} onClick={() => void onDownload('json')}>
            Download .json Data
          </button>
        </div>
      </section>
      )}
    </div>
  );
}
