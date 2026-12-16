import { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Cpu,
  Download,
  ExternalLink,
  Gauge,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';
import type {
  FpsOptimizerReport,
  PreflightReport,
  ReleaseUpdateInfo,
  ZeroFrameSettings,
} from '../types';

interface GuidedSetupAndOptimizerProps {
  preflight: PreflightReport | null;
  optimizer: FpsOptimizerReport | null;
  updateInfo: ReleaseUpdateInfo | null;
  settings: ZeroFrameSettings | null;
  section?: 'setup' | 'optimizer' | 'all';
  onInstallObs?: () => Promise<void>;
  onLaunchObs: () => Promise<void>;
  onToggleAutoStartObs?: (enabled: boolean) => Promise<void>;
  onLaunchRtss: () => Promise<void>;
  onReconnectObs: () => Promise<void>;
  onSaveObsPassword: (password: string) => Promise<void>;
  onInstallObsProfile: () => Promise<void>;
  onRefreshAll: () => Promise<void>;
  onApplyOptimizer: (opts: {
    ids?: string[];
    includeGameInis: boolean;
  }) => Promise<{ applied: string[]; failed: Array<{ id: string; message: string }> } | void>;
  onRollbackOptimizer: () => Promise<void>;
  onCheckUpdates: () => Promise<void>;
  onDownloadUpdate: () => Promise<void>;
  onOpenExternalUrl: (url: string) => void;
}

export function GuidedSetupAndOptimizer(props: GuidedSetupAndOptimizerProps) {
  const [obsPassDraft, setObsPassDraft] = useState('');
  const [includeGameInis, setIncludeGameInis] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<{
    applied: string[];
    failed: Array<{ id: string; message: string }>;
  } | null>(null);

  const pf = props.preflight;
  const opt = props.optimizer;

  const obsInstalled = Boolean(pf?.obsInstalled);
  const obsRunning = Boolean(pf?.obsProcessRunning || pf?.obsWebsocket.connected);
  const obsConnected = Boolean(pf?.obsWebsocket.connected);
  const scenesInstalled = Boolean(pf?.obsScenes.allInstalled);
  const rtssInstalled = Boolean(pf?.rtss?.installed);
  const rtssRunning = Boolean(pf?.rtss?.running);

  const fixableSafeCount = (opt?.items ?? []).filter(
    (i) => i.status === 'needs_fix' && i.canAutoFix && (includeGameInis || i.category !== 'game'),
  ).length;

  const runBusy = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };

  const showSetup = (props.section ?? 'all') !== 'optimizer';
  const showOptimizer = (props.section ?? 'all') !== 'setup';
  const autoStartObs = Boolean(props.settings?.autoStartObs);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 14 }}>
      {/* CARD 1: STEP-BY-STEP GUIDED OBS & RTSS SETUP WIZARD */}
      {showSetup && (
      <details
        className="zf-bench-card"
        open={props.section === 'setup' || !obsConnected || !scenesInstalled}
        style={{
          borderColor:
            obsConnected && scenesInstalled
              ? 'rgba(56, 211, 159, 0.25)'
              : 'rgba(255, 146, 97, 0.45)',
        }}
      >
        <summary
          style={{
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
            listStyle: 'none',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Wrench size={14} style={{ color: obsConnected && scenesInstalled ? 'var(--mint)' : 'var(--accent)' }} />
            <strong style={{ fontSize: 13.5 }}>
              Guided OBS &amp; RTSS Setup Wizard
            </strong>
            <span className="mono" style={{ fontSize: 11, color: obsConnected ? 'var(--mint)' : 'var(--accent)' }}>
              {obsConnected ? '● OBS Connected' : '▲ OBS Setup Needed'}
            </span>
            <span className="mono" style={{ fontSize: 11, color: rtssRunning ? 'var(--mint)' : 'var(--ink-muted)' }}>
              · {rtssRunning ? 'RTSS Live' : rtssInstalled ? 'RTSS Installed (Optional)' : 'RTSS Optional'}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {props.updateInfo?.updateAvailable ? (
              <button
                type="button"
                className="zf-cta"
                style={{ fontSize: 11, padding: '3px 9px' }}
                disabled={busy !== null}
                onClick={(e) => {
                  e.preventDefault();
                  void runBusy('update', props.onDownloadUpdate);
                }}
              >
                <Download size={11} />
                {busy === 'update'
                  ? 'Downloading & Verifying…'
                  : `Install Update v${props.updateInfo.latestVersion}`}
              </button>
            ) : (
              <button
                type="button"
                className="zf-btn"
                style={{ fontSize: 11, padding: '3px 8px' }}
                disabled={busy !== null}
                onClick={(e) => {
                  e.preventDefault();
                  void runBusy('checkUpdate', props.onCheckUpdates);
                }}
              >
                <RefreshCw size={10} />
                {busy === 'checkUpdate' ? 'Checking…' : 'Check Updates'}
              </button>
            )}
          </div>
        </summary>

        {/* Sequential Visual Progress Rail (1 -> 2 -> 3 -> 4) */}
        {(() => {
          const steps = [
            { num: 1, title: 'OBS Installed', done: obsRunning || obsInstalled, active: !obsRunning },
            { num: 2, title: 'Connect WebSocket', done: obsConnected, active: (obsRunning || obsInstalled) && !obsConnected },
            { num: 3, title: 'GPU Profile & Scenes', done: scenesInstalled, active: obsConnected && !scenesInstalled },
            { num: 4, title: 'RTSS FPS (Optional)', done: rtssRunning || rtssInstalled, active: false },
          ];
          return (
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
                marginTop: 12,
                padding: '8px 10px',
                borderRadius: 9,
                background: 'rgba(255,255,255,0.03)',
                border: '1px solid var(--border)',
              }}
            >
              {steps.map((st, idx) => (
                <div key={st.num} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span
                    style={{
                      width: 20,
                      height: 20,
                      borderRadius: 999,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      fontSize: 11,
                      fontWeight: 800,
                      background: st.done
                        ? 'rgba(52,211,153,0.22)'
                        : st.active
                          ? 'var(--accent)'
                          : 'rgba(255,255,255,0.08)',
                      color: st.done ? '#34d399' : st.active ? '#0b0c10' : 'var(--ink-muted)',
                    }}
                  >
                    {st.done ? '✓' : st.num}
                  </span>
                  <span
                    style={{
                      fontSize: 12,
                      fontWeight: st.active ? 750 : 600,
                      color: st.done ? '#6ee7b7' : st.active ? 'var(--ink)' : 'var(--ink-muted)',
                    }}
                  >
                    {st.title}
                  </span>
                  {idx < steps.length - 1 && <ArrowRight size={13} style={{ color: 'var(--ink-dim)', marginLeft: 2 }} />}
                </div>
              ))}
            </div>
          );
        })()}

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
            gap: 10,
            marginTop: 10,
            fontSize: 12,
          }}
        >
          {/* Step 1: OBS Studio */}
          <div
            style={{
              padding: '11px 12px',
              borderRadius: 10,
              background: !obsRunning ? 'rgba(255,140,90,0.07)' : 'rgba(52,211,153,0.05)',
              border: `1.5px solid ${obsRunning ? 'rgba(52,211,153,0.35)' : !obsInstalled || !obsRunning ? 'rgba(255,140,90,0.55)' : 'var(--border)'}`,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span style={{ padding: '1px 6px', borderRadius: 999, fontSize: 10.5, fontWeight: 800, background: obsRunning ? 'rgba(52,211,153,0.2)' : 'var(--accent)', color: obsRunning ? '#34d399' : '#0b0c10' }}>
                  {obsRunning ? '✓ 1' : '1'}
                </span>
                OBS Studio
              </strong>
              <span className="mono" style={{ fontSize: 10.5, color: obsRunning ? 'var(--mint)' : 'var(--accent)' }}>
                {obsRunning ? '● Running' : obsInstalled ? '● Installed' : '▲ Not Found'}
              </span>
            </div>
            <p style={{ margin: '0 0 8px', fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45 }}>
              ZeroFrame records through stock OBS Studio (NVENC / AMD AMF / Intel QSV) for 0% anti-cheat risk.
            </p>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              {obsInstalled && !obsRunning && (
                <button
                  type="button"
                  className="zf-cta"
                  style={{ fontSize: 11.5, padding: '4px 10px' }}
                  disabled={busy !== null}
                  onClick={() => void runBusy('launchObs', props.onLaunchObs)}
                >
                  <Play size={11} />
                  {busy === 'launchObs' ? 'Launching…' : 'Launch OBS Studio'}
                </button>
              )}
              {!obsInstalled && props.onInstallObs && (
                <button
                  type="button"
                  className="zf-cta"
                  style={{ fontSize: 11.5, padding: '4px 10px' }}
                  disabled={busy !== null}
                  onClick={() => void runBusy('installObsApp', props.onInstallObs!)}
                >
                  <Download size={11} />
                  {busy === 'installObsApp' ? 'Installing OBS…' : '1-Click Install OBS'}
                </button>
              )}
              {!obsInstalled && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 11.5, padding: '4px 10px' }}
                  onClick={() => props.onOpenExternalUrl('https://obsproject.com/download')}
                >
                  <ExternalLink size={11} />
                  obsproject.com
                </button>
              )}
              {obsInstalled && props.onToggleAutoStartObs && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, color: 'var(--ink-muted)', cursor: 'pointer', marginTop: 4, width: '100%' }}>
                  <input
                    type="checkbox"
                    checked={autoStartObs}
                    disabled={busy !== null}
                    onChange={(e) =>
                      void runBusy('autoStartObs', () => props.onToggleAutoStartObs!(e.target.checked))
                    }
                  />
                  Auto-start OBS minimized in tray when ZeroFrame opens
                </label>
              )}
            </div>
          </div>

          {/* Step 2: OBS WebSocket v5 */}
          <div
            style={{
              padding: '11px 12px',
              borderRadius: 10,
              background: obsConnected ? 'rgba(52,211,153,0.05)' : obsRunning ? 'rgba(255,140,90,0.07)' : 'rgba(255,255,255,0.025)',
              border: `1.5px solid ${obsConnected ? 'rgba(52,211,153,0.35)' : obsRunning ? 'rgba(255,140,90,0.55)' : 'var(--border)'}`,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span style={{ padding: '1px 6px', borderRadius: 999, fontSize: 10.5, fontWeight: 800, background: obsConnected ? 'rgba(52,211,153,0.2)' : obsRunning ? 'var(--accent)' : 'rgba(255,255,255,0.1)', color: obsConnected ? '#34d399' : obsRunning ? '#0b0c10' : 'var(--ink-muted)' }}>
                  {obsConnected ? '✓ 2' : '2'}
                </span>
                Connect WebSocket
              </strong>
              <span className="mono" style={{ fontSize: 10.5, color: obsConnected ? 'var(--mint)' : 'var(--accent)' }}>
                {obsConnected ? '● Connected' : '▲ Next Step'}
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45, marginBottom: 8 }}>
              In OBS: <strong>Tools → WebSocket Server Settings →</strong> check{' '}
              <strong>Enable WebSocket server</strong> (Port <code className="mono">4455</code>) → <strong>OK</strong>.
            </div>
            {!obsConnected && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  type="password"
                  className="zf-input"
                  style={{ flex: '1 1 120px', fontSize: 11.5, padding: '4px 7px' }}
                  placeholder={props.settings?.obsWsPasswordSet ? 'Password saved (optional)' : 'OBS WS password (if enabled)'}
                  value={obsPassDraft}
                  onChange={(e) => setObsPassDraft(e.target.value)}
                />
                <button
                  type="button"
                  className={obsRunning ? 'zf-cta' : 'zf-btn'}
                  style={{ fontSize: 11.5, padding: '5px 11px' }}
                  disabled={busy !== null}
                  onClick={() =>
                    void runBusy('connectObs', async () => {
                      if (obsPassDraft.trim()) {
                        await props.onSaveObsPassword(obsPassDraft.trim());
                        setObsPassDraft('');
                      }
                      await props.onReconnectObs();
                    })
                  }
                >
                  {busy === 'connectObs' ? 'Connecting…' : 'Connect OBS'}
                </button>
              </div>
            )}
          </div>

          {/* Step 3: Multi-GPU OBS Profile & Vanguard-Safe Scenes */}
          <div
            style={{
              padding: '11px 12px',
              borderRadius: 10,
              background: scenesInstalled ? 'rgba(52,211,153,0.05)' : obsConnected ? 'rgba(255,140,90,0.07)' : 'rgba(255,255,255,0.025)',
              border: `1.5px solid ${scenesInstalled ? 'rgba(52,211,153,0.35)' : obsConnected ? 'rgba(255,140,90,0.55)' : 'var(--border)'}`,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span style={{ padding: '1px 6px', borderRadius: 999, fontSize: 10.5, fontWeight: 800, background: scenesInstalled ? 'rgba(52,211,153,0.2)' : obsConnected ? 'var(--accent)' : 'rgba(255,255,255,0.1)', color: scenesInstalled ? '#34d399' : obsConnected ? '#0b0c10' : 'var(--ink-muted)' }}>
                  {scenesInstalled ? '✓ 3' : '3'}
                </span>
                GPU Profile &amp; Scenes
              </strong>
              <span className="mono" style={{ fontSize: 10.5, color: scenesInstalled ? 'var(--mint)' : 'var(--accent)' }}>
                {scenesInstalled ? '● Installed' : '▲ 1-Click'}
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45, marginBottom: 8 }}>
              Detected: <strong style={{ color: 'var(--ink)' }}>{opt?.obsEncoderPlan.gpuName || 'GPU'}</strong> →{' '}
              <span className="mono">{opt?.obsEncoderPlan.recEncoder || 'NVENC / AMF / QSV'}</span>. Installs OW2 + Vanguard-Safe Valorant WGC + Master scenes.
            </div>
            <button
              type="button"
              className={scenesInstalled ? 'zf-btn' : 'zf-cta'}
              style={{ fontSize: 11.5, padding: '4px 10px' }}
              disabled={busy !== null}
              onClick={() => void runBusy('installObs', props.onInstallObsProfile)}
            >
              {busy === 'installObs'
                ? 'Installing…'
                : scenesInstalled
                  ? 'Re-apply GPU OBS Profile'
                  : '1-Click Install OBS Profile & Scenes'}
            </button>
          </div>

          {/* Step 4: Optional RTSS Setup */}
          <div style={{ padding: '11px 12px', borderRadius: 10, background: 'rgba(255,255,255,0.025)', border: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span style={{ padding: '1px 6px', borderRadius: 999, fontSize: 10.5, fontWeight: 800, background: rtssRunning ? 'rgba(52,211,153,0.2)' : 'rgba(255,255,255,0.1)', color: rtssRunning ? '#34d399' : 'var(--ink-muted)' }}>
                  {rtssRunning ? '✓ 4' : '4'}
                </span>
                RTSS FPS (Optional)
              </strong>
              <span className="mono" style={{ fontSize: 10.5, color: rtssRunning ? 'var(--mint)' : 'var(--ink-muted)' }}>
                {rtssRunning ? '● Running' : rtssInstalled ? '● Installed' : 'Optional'}
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45, marginBottom: 8 }}>
              Not needed for clipping! Only needed if you want live 1% lows &amp; FPS-drop autopsy on the 2nd-monitor widget.
              Set <strong>Start with Windows: ON</strong>, <strong>Detection: Low</strong>, <strong>Show Own Stats: OFF</strong>.
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {rtssInstalled && !rtssRunning && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 11.5, padding: '4px 10px' }}
                  disabled={busy !== null}
                  onClick={() => void runBusy('launchRtss', props.onLaunchRtss)}
                >
                  <Play size={11} />
                  {busy === 'launchRtss' ? 'Launching…' : 'Launch RTSS'}
                </button>
              )}
              {!rtssInstalled && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 11.5, padding: '4px 10px' }}
                  onClick={() => props.onOpenExternalUrl('https://www.guru3d.com/download/rtss-rivatuner-statistics-server-download/')}
                >
                  <ExternalLink size={11} />
                  Get RTSS (Optional)
                </button>
              )}
            </div>
          </div>
        </div>
      </details>
      )}

      {/* CARD 2: DETERMINISTIC AUTO-FPS OPTIMIZER (ZERO LLM · SAFE BACKUP & ROLLBACK) */}
      {showOptimizer && opt && (
        <div className="zf-bench-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Gauge size={15} style={{ color: opt.score >= 85 ? 'var(--mint)' : 'var(--accent)' }} />
              <h2 style={{ margin: 0, fontSize: 14 }}>
                Auto PC FPS Optimizer
              </h2>
              <span
                className="mono"
                style={{
                  fontSize: 11,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: opt.score >= 85 ? 'rgba(56, 211, 159, 0.14)' : 'rgba(255, 146, 97, 0.14)',
                  border: `1px solid ${opt.score >= 85 ? 'rgba(56, 211, 159, 0.4)' : 'rgba(255, 146, 97, 0.45)'}`,
                  color: opt.score >= 85 ? 'var(--mint)' : 'var(--accent)',
                }}
              >
                {opt.score}% Ready
              </span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)' }}>
                <ShieldCheck size={10} style={{ display: 'inline', marginRight: 3, verticalAlign: '-1px' }} />
                {/Windows NT 10/.test(navigator.userAgent) ? 'Windows 10/11 Detected' : 'Windows PC'} · 100% Reversible
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="zf-btn"
                style={{ fontSize: 11.5, padding: '4px 9px' }}
                disabled={busy !== null}
                onClick={() => void runBusy('refreshOpt', props.onRefreshAll)}
              >
                <RefreshCw size={11} />
                Re-Scan PC
              </button>
              {opt.hasBackup && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 11.5, padding: '4px 9px' }}
                  disabled={busy !== null || opt.pausedForGame}
                  title="Restore all backed-up Windows, OBS & game settings to original state"
                  onClick={() => void runBusy('rollback', props.onRollbackOptimizer)}
                >
                  <RotateCcw size={11} />
                  {busy === 'rollback' ? 'Restoring…' : 'Undo All'}
                </button>
              )}
              <button
                type="button"
                className={fixableSafeCount > 0 ? 'zf-cta' : 'zf-btn'}
                style={{ fontSize: 11.5, padding: '4px 10px' }}
                disabled={busy !== null || opt.pausedForGame || fixableSafeCount === 0}
                onClick={() =>
                  void runBusy('applyOpt', async () => {
                    const res = await props.onApplyOptimizer({ includeGameInis });
                    if (res) setLastResult(res);
                  })
                }
              >
                <Sparkles size={11} />
                {busy === 'applyOpt'
                  ? 'Applying…'
                  : fixableSafeCount > 0
                    ? `1-Click Apply ${fixableSafeCount} Safe Fix${fixableSafeCount === 1 ? '' : 'es'}`
                    : 'All Safe Checks Optimal'}
              </button>
            </div>
          </div>

          {/* Direct Windows Settings Deep Links (works on any Windows 10/11 PC!) */}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 6,
              marginTop: 10,
              padding: '8px 10px',
              borderRadius: 8,
              background: 'rgba(255,255,255,0.025)',
              border: '1px solid var(--border)',
              fontSize: 11.5,
            }}
          >
            <span style={{ color: 'var(--ink-muted)', fontWeight: 650, marginRight: 2 }}>Open Windows Settings:</span>
            {[
              { label: 'Game Mode', uri: 'ms-settings:gaming-gamemode' },
              { label: 'GPU Scheduling (HAGS)', uri: 'ms-settings:display-advancedgraphics' },
              { label: 'Sound & Mic', uri: 'ms-settings:sound' },
              { label: 'Power Plan', uri: 'ms-settings:powersleep' },
              { label: 'Startup Apps', uri: 'ms-settings:startupapps' },
            ].map((lnk) => (
              <button
                key={lnk.uri}
                type="button"
                className="zf-btn"
                style={{ fontSize: 11, padding: '3px 8px' }}
                onClick={() => props.onOpenExternalUrl(lnk.uri)}
              >
                <ExternalLink size={10} />
                {lnk.label}
              </button>
            ))}
          </div>

          {lastResult && (lastResult.applied.length > 0 || lastResult.failed.length > 0) && (
            <div
              style={{
                marginTop: 8,
                padding: '7px 10px',
                borderRadius: 6,
                fontSize: 11.5,
                background:
                  lastResult.failed.length > 0
                    ? 'rgba(255, 146, 97, 0.09)'
                    : 'rgba(56, 211, 159, 0.09)',
                border: `1px solid ${
                  lastResult.failed.length > 0
                    ? 'rgba(255, 146, 97, 0.4)'
                    : 'rgba(56, 211, 159, 0.35)'
                }`,
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
              }}
            >
              {lastResult.applied.length > 0 && (
                <div style={{ color: 'var(--mint)' }}>
                  ✓ Applied ({lastResult.applied.length}): {lastResult.applied.join(' · ')}
                </div>
              )}
              {lastResult.failed.map((f) => (
                <div key={f.id} style={{ color: '#ff8f70' }}>
                  ▲ {f.message}
                </div>
              ))}
            </div>
          )}

          {/* Hardware Summary Strip */}
          <div
            className="mono"
            style={{
              marginTop: 8,
              padding: '6px 9px',
              borderRadius: 6,
              background: 'rgba(255,255,255,0.025)',
              border: '1px solid var(--border)',
              fontSize: 11,
              color: 'var(--ink-muted)',
              display: 'flex',
              gap: 12,
              flexWrap: 'wrap',
              alignItems: 'center',
            }}
          >
            <span>
              <Cpu size={11} style={{ display: 'inline', marginRight: 4, verticalAlign: '-1px' }} />
              {opt.hardware.primaryGpu.name}
              {opt.hardware.primaryGpu.vramGb ? ` (${opt.hardware.primaryGpu.vramGb} GB)` : ''}
            </span>
            <span>{opt.hardware.cpuCores}T CPU · {opt.hardware.ramGb} GB RAM</span>
            {opt.hardware.primaryRefreshHz && <span>{opt.hardware.primaryRefreshHz} Hz Display</span>}
            <span>{opt.hardware.isLaptop ? 'Laptop (battery-safe)' : 'Desktop'}</span>
            <span style={{ color: 'var(--mint)' }}>Auto OBS: {opt.obsEncoderPlan.encoderLabel}</span>
          </div>

          {/* Check Matrix */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
              gap: 7,
              marginTop: 10,
              fontSize: 11.5,
            }}
          >
            {opt.items.map((item) => (
              <div
                key={item.id}
                style={{
                  padding: '7px 9px',
                  borderRadius: 6,
                  background: 'rgba(255,255,255,0.02)',
                  border: `1px solid ${item.status === 'needs_fix' ? 'rgba(255, 146, 97, 0.35)' : 'var(--border)'}`,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontWeight: 600 }}>{item.title}</span>
                  <span
                    className="mono"
                    style={{
                      fontSize: 10.5,
                      color:
                        item.status === 'optimal'
                          ? 'var(--mint)'
                          : item.status === 'needs_fix'
                            ? 'var(--accent)'
                            : 'var(--ink-muted)',
                    }}
                  >
                    {item.status === 'optimal' ? (
                      <>
                        <CheckCircle2 size={10} style={{ display: 'inline', marginRight: 3, verticalAlign: '-1px' }} />
                        Optimal
                      </>
                    ) : item.status === 'needs_fix' ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <span>▲ Fixable</span>
                        {item.canAutoFix && (
                          <button
                            type="button"
                            className="zf-btn"
                            style={{ fontSize: 10, padding: '1px 6px', lineHeight: 1.4 }}
                            disabled={busy !== null || opt.pausedForGame}
                            onClick={() =>
                              void runBusy(`fix_${item.id}`, async () => {
                                const res = await props.onApplyOptimizer({
                                  ids: [item.id],
                                  includeGameInis: true,
                                });
                                if (res) setLastResult(res);
                              })
                            }
                          >
                            {busy === `fix_${item.id}` ? '…' : 'Fix'}
                          </button>
                        )}
                      </span>
                    ) : (
                      'Skipped'
                    )}
                  </span>
                </div>
                <div style={{ color: 'var(--ink-muted)', fontSize: 11, marginTop: 3 }}>
                  Now: <span className="mono">{item.currentValue}</span> → Target: <span className="mono">{item.recommendedValue}</span>
                </div>
              </div>
            ))}
          </div>

          <div style={{ marginTop: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 11.5 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', color: 'var(--ink-muted)' }}>
              <input
                type="checkbox"
                checked={includeGameInis}
                onChange={(e) => setIncludeGameInis(e.target.checked)}
              />
              Also apply safe OW2 / Valorant INI tweaks when games are closed (auto-saves <code className="mono">.bak</code> copy)
            </label>
            {opt.hasBackup && opt.backupCreatedAt && (
              <span style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                Backup saved ({new Date(opt.backupCreatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})
              </span>
            )}
          </div>

          {/* Competing Overlays & Recorders */}
          {opt.conflicts.length > 0 && (
            <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 6 }}>
                Background Overlays &amp; Competing Recorders Detected ({opt.conflicts.length})
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {opt.conflicts.map((c) => (
                  <div
                    key={c.id}
                    style={{
                      fontSize: 11.5,
                      padding: '6px 9px',
                      borderRadius: 6,
                      background: 'rgba(255,255,255,0.02)',
                      border: `1px solid ${c.severity === 'high' ? 'rgba(255, 70, 85, 0.4)' : 'var(--border)'}`,
                    }}
                  >
                    <strong style={{ color: c.severity === 'high' ? '#ff6b78' : 'var(--ink)' }}>
                      {c.title}
                    </strong>
                    <div style={{ color: 'var(--ink-muted)', marginTop: 2 }}>{c.actionHint}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
