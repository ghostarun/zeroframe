import { useFocusTrap } from '../useFocusTrap';
import { useEffect, useMemo, useState, useRef } from 'react';
import { useEscapeKey } from '../useEscapeKey';
import {
  ArrowRight,
  Bell,
  CheckCircle2,
  Compass,
  Cpu,
  ExternalLink,
  FolderOpen,
  Gauge,
  Monitor,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  FpsGuardReport,
  FpsOptimizerReport,
  PreflightReport,
  SetupCheckResponse,
  ZeroFrameSettings,
} from '../types';

export interface SetupWayfinderModalProps {
  open: boolean;
  preflight: PreflightReport | null;
  optimizer: FpsOptimizerReport | null;
  fpsGuard?: FpsGuardReport | null;
  settings: ZeroFrameSettings | null;
  setup: SetupCheckResponse | null;
  onClose: (markCompleted?: boolean) => void;
  onRefreshLive: () => Promise<void>;
  onSampleFpsGuard?: () => Promise<void>;
  onInstallObs: () => Promise<void>;
  onLaunchObs: () => Promise<void>;
  onToggleAutoStartObs: (enabled: boolean) => Promise<void>;
  onLaunchRtss: () => Promise<void>;
  onReconnectObs: () => Promise<void>;
  onSaveObsPassword: (password: string) => Promise<void>;
  onInstallObsProfile: () => Promise<void>;
  onApplyOptimizer: (opts: {
    ids?: string[];
    includeGameInis: boolean;
  }) => Promise<{ applied: string[]; failed: Array<{ id: string; message: string }> } | void>;
  onRollbackOptimizer: () => Promise<void>;
  onPickClipsFolder: () => void;
  onGenerateNtfyTopic: () => Promise<{ topic: string; url: string } | null>;
  onTestQueueAlert: (opts: { channel: 'local' | 'ntfy' | 'discord' | 'all'; ntfyUrl?: string }) => Promise<void>;
  onOpenExternalUrl: (url: string) => void;
  onFinishToPlay: () => void;
}

type StepIndex = 0 | 1 | 2 | 3;

export function SetupWayfinderModal(props: SetupWayfinderModalProps) {
  const pf = props.preflight;
  const opt = props.optimizer;

  const obsInstalled = Boolean(pf?.obsInstalled);
  const obsRunning = Boolean(pf?.obsProcessRunning || pf?.obsWebsocket.connected);
  const obsConnected = Boolean(pf?.obsWebsocket.connected);
  const scenesInstalled = Boolean(pf?.obsScenes.allInstalled);
  const rtssInstalled = Boolean(pf?.rtss?.installed);
  const rtssRunning = Boolean(pf?.rtss?.running);

  const fixableItems = useMemo(
    () => (opt?.items ?? []).filter((i) => i.status === 'needs_fix' && i.canAutoFix),
    [opt?.items],
  );
  const optimizerOptimal = Boolean(opt) && fixableItems.length === 0;

  // Pick the first incomplete step whenever the modal opens
  const [step, setStep] = useState<StepIndex>(0);
  const [obsPassDraft, setObsPassDraft] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [optResult, setOptResult] = useState<{
    applied: string[];
    failed: Array<{ id: string; message: string }>;
  } | null>(null);
  const [generatedTopic, setGeneratedTopic] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open) return;
    if (!obsConnected) setStep(0);
    else if (!scenesInstalled) setStep(1);
    else if (fixableItems.length > 0) setStep(2);
    else setStep(3);
  }, [props.open]);

  // Live auto-detect every 2.5s ONLY while Wayfinder is open on Step 1/2 (zero overhead when closed)
  useEffect(() => {
    if (!props.open || opt?.pausedForGame) return;
    if (step !== 0 && step !== 1) return;
    const id = window.setInterval(() => {
      void props.onRefreshLive();
    }, 2500);
    return () => window.clearInterval(id);
  }, [props.open, step, opt?.pausedForGame, props.onRefreshLive]);

  useEscapeKey(props.open, () => props.onClose(false));

  const focusTrapRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(props.open, focusTrapRef);

  if (!props.open) return null;

  const runBusy = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };

  const stepsMeta = [
    { idx: 0 as StepIndex, label: '1. Connect OBS', done: obsConnected, required: true },
    { idx: 1 as StepIndex, label: '2. Game Profile', done: scenesInstalled, required: true },
    { idx: 2 as StepIndex, label: '3. PC FPS Fix', done: optimizerOptimal, required: false },
    { idx: 3 as StepIndex, label: '4. Extras & Go', done: obsConnected && scenesInstalled, required: false },
  ];

  const clipsDir = props.setup?.clipsDir || props.settings?.clipsDir || 'Videos\\ZeroFrame';
  const ntfyUrl = props.settings?.queueAlertNtfyUrl || '';
  const ntfyTopic =
    generatedTopic ||
    (ntfyUrl ? ntfyUrl.replace(/^https?:\/\/[^/]+\//i, '').replace(/\/+$/, '') : '');

  const primaryRes = pf?.displayCheck?.primaryResolution || '1920x1080';

  return (
    <div
      ref={focusTrapRef}
      role="dialog"
      aria-modal="true"
      aria-label="ZeroFrame Setup Wayfinder"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: 'rgba(0, 0, 0, 0.82)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 18,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose(false);
      }}
    >
      <div
        style={{
          width: 'min(680px, 100%)',
          maxHeight: '90vh',
          overflowY: 'auto',
          borderRadius: 14,
          background: 'var(--surface-1, #0b0c0e)',
          border: '1px solid var(--border, rgba(255,255,255,0.12))',
          boxShadow: '0 24px 80px rgba(0, 0, 0, 0.72)',
          padding: '20px 22px',
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        }}
      >
        {/* Top Bar */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 8,
                background: 'rgba(255, 146, 97, 0.14)',
                border: '1px solid rgba(255, 146, 97, 0.4)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--accent)',
              }}
            >
              <Compass size={17} />
            </div>
            <div>
              <div style={{ fontSize: 15, fontWeight: 700 }}>
                ZeroFrame Quick Setup Wayfinder
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                Under 90 seconds · Zero terminal commands · Vanguard &amp; EAC safe (WGC only)
              </div>
            </div>
          </div>

          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            style={{ padding: '4px 8px', fontSize: 11.5 }}
            title="Dismiss for now (you can re-open from Setup Guide in the top bar)"
            onClick={() => props.onClose(false)}
          >
            <X size={14} />
            Later
          </button>
        </div>

        {/* 4-Step Linear Progress Stepper */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(4, 1fr)',
            gap: 6,
          }}
        >
          {stepsMeta.map((s) => {
            const active = step === s.idx;
            return (
              <button
                key={s.idx}
                type="button"
                onClick={() => setStep(s.idx)}
                style={{
                  padding: '8px 9px',
                  borderRadius: 8,
                  cursor: 'pointer',
                  textAlign: 'left',
                  background: active
                    ? 'rgba(255, 146, 97, 0.14)'
                    : s.done
                      ? 'rgba(56, 211, 159, 0.08)'
                      : 'rgba(255,255,255,0.025)',
                  border: `1px solid ${
                    active
                      ? 'rgba(255, 146, 97, 0.55)'
                      : s.done
                        ? 'rgba(56, 211, 159, 0.35)'
                        : 'var(--border)'
                  }`,
                  color: active ? 'var(--ink)' : s.done ? 'var(--mint)' : 'var(--ink-muted)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 5,
                  fontSize: 11.5,
                  fontWeight: active ? 700 : 550,
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {s.label}
                </span>
                {s.done && <CheckCircle2 size={13} style={{ flexShrink: 0, color: 'var(--mint)' }} />}
              </button>
            );
          })}
        </div>

        {/* ================================================================
            STEP 1: CONNECT OBS STUDIO
           ================================================================ */}
        {step === 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15 }}>Step 1 · Connect OBS Studio</h3>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>
                  ZeroFrame uses OBS for zero-FPS-loss hardware recording so your game never stutters.
                </div>
              </div>
              <span
                className="mono"
                style={{
                  fontSize: 11,
                  padding: '3px 9px',
                  borderRadius: 999,
                  background: obsConnected ? 'rgba(56, 211, 159, 0.15)' : 'rgba(255, 146, 97, 0.14)',
                  border: `1px solid ${obsConnected ? 'rgba(56, 211, 159, 0.45)' : 'rgba(255, 146, 97, 0.45)'}`,
                  color: obsConnected ? 'var(--mint)' : 'var(--accent)',
                }}
              >
                {obsConnected ? '● Connected' : obsRunning ? '● OBS Open · Waiting for WebSocket' : obsInstalled ? '○ OBS Closed' : '○ OBS Not Installed'}
              </span>
            </div>

            {!obsInstalled ? (
              <div style={{ padding: 14, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)' }}>
                <div style={{ fontSize: 12.5, marginBottom: 10 }}>
                  Install free <strong>OBS Studio 30+</strong> right from ZeroFrame (via Windows Package Manager) or download manually — this step updates automatically.
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="zf-cta"
                    disabled={busy !== null}
                    onClick={() => void runBusy('installObsApp', props.onInstallObs)}
                  >
                    <Sparkles size={13} />
                    {busy === 'installObsApp' ? 'Starting OBS Installer…' : '1-Click Install OBS Studio'}
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    onClick={() => props.onOpenExternalUrl('https://obsproject.com/download')}
                  >
                    <ExternalLink size={12} />
                    obsproject.com
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    disabled={busy !== null}
                    onClick={() => void runBusy('refresh', props.onRefreshLive)}
                  >
                    <RefreshCw size={12} />
                    Re-Check
                  </button>
                </div>
              </div>
            ) : !obsRunning ? (
              <div style={{ padding: 14, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontSize: 12.5 }}>
                  OBS Studio is installed! Launch it now so ZeroFrame can connect automatically.
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="zf-cta"
                    disabled={busy !== null}
                    onClick={() => void runBusy('launchObs', props.onLaunchObs)}
                  >
                    <Play size={13} />
                    {busy === 'launchObs' ? 'Launching OBS…' : '1-Click Launch OBS Studio'}
                  </button>
                </div>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--ink-muted)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(props.settings?.autoStartObs)}
                    disabled={busy !== null}
                    onChange={(e) => void runBusy('autoStartObs', () => props.onToggleAutoStartObs(e.target.checked))}
                  />
                  Auto-start OBS minimized in tray whenever ZeroFrame opens
                </label>
              </div>
            ) : obsConnected ? (
              <div
                style={{
                  padding: 14,
                  borderRadius: 10,
                  background: 'rgba(56, 211, 159, 0.08)',
                  border: '1px solid rgba(56, 211, 159, 0.35)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--mint)', fontSize: 13, fontWeight: 600 }}>
                    <CheckCircle2 size={17} />
                    OBS WebSocket v5 is connected! Ready for Step 2.
                  </div>
                  <button type="button" className="zf-cta" onClick={() => setStep(1)}>
                    Next: Install Game Profile
                    <ArrowRight size={13} />
                  </button>
                </div>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--ink-muted)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(props.settings?.autoStartObs)}
                    disabled={busy !== null}
                    onChange={(e) => void runBusy('autoStartObs', () => props.onToggleAutoStartObs(e.target.checked))}
                  />
                  Auto-start OBS minimized in tray whenever ZeroFrame opens (hands-free!)
                </label>
              </div>
            ) : (
              <div style={{ padding: 14, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
                  <strong>Quick 10-second toggle inside OBS Studio:</strong>
                  <ol style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--ink-muted)' }}>
                    <li>In OBS top menu, click <strong>Tools → WebSocket Server Settings</strong>.</li>
                    <li>Check <strong>Enable WebSocket server</strong> (keep Port <code className="mono">4455</code>).</li>
                    <li>
                      Either <strong>uncheck Enable Authentication</strong> (easiest on your own PC), or paste the password below and click <strong>Connect</strong>.
                    </li>
                  </ol>
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    type="password"
                    className="zf-input"
                    style={{ flex: '1 1 200px', fontSize: 12 }}
                    placeholder="OBS WebSocket password (leave blank if auth is OFF)"
                    value={obsPassDraft}
                    onChange={(e) => setObsPassDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="zf-cta"
                    disabled={busy !== null}
                    onClick={() =>
                      void runBusy('connectObs', async () => {
                        if (obsPassDraft.trim()) {
                          await props.onSaveObsPassword(obsPassDraft.trim());
                          setObsPassDraft('');
                        }
                        await props.onReconnectObs();
                        await props.onRefreshLive();
                      })
                    }
                  >
                    <RefreshCw size={12} />
                    {busy === 'connectObs' ? 'Connecting…' : 'Connect OBS'}
                  </button>
                </div>
                <div style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                  Auto-detecting OBS WebSocket every 2.5s — this will flip green as soon as you click Apply in OBS.
                </div>
              </div>
            )}
          </div>
        )}

        {/* ================================================================
            STEP 2: INSTALL ZERO-LAG GPU + NATIVE RESOLUTION OBS PROFILE
           ================================================================ */}
        {step === 1 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <h3 style={{ margin: 0, fontSize: 15 }}>Step 2 · Install Low-Overhead Game Profile &amp; Scenes</h3>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>
                Auto-tunes OBS for your GPU and native monitor resolution so QHD / 4K / 1080p games fit cleanly with zero zoom-crop.
              </div>
            </div>

            <div
              className="mono"
              style={{
                padding: '9px 12px',
                borderRadius: 8,
                background: 'rgba(255,255,255,0.03)',
                border: '1px solid var(--border)',
                fontSize: 11.5,
                display: 'flex',
                gap: 14,
                flexWrap: 'wrap',
                alignItems: 'center',
              }}
            >
              <span>
                <Cpu size={12} style={{ display: 'inline', marginRight: 5, verticalAlign: '-2px', color: 'var(--mint)' }} />
                {opt?.hardware.primaryGpu.name || 'Auto-Detect GPU'}
              </span>
              <span>
                <Monitor size={12} style={{ display: 'inline', marginRight: 5, verticalAlign: '-2px', color: 'var(--mint)' }} />
                Canvas: {primaryRes} (Auto-Scale)
              </span>
              {opt?.obsEncoderPlan.encoderLabel && (
                <span style={{ color: 'var(--mint)' }}>{opt.obsEncoderPlan.encoderLabel}</span>
              )}
            </div>

            <div
              style={{
                padding: 14,
                borderRadius: 10,
                background: scenesInstalled ? 'rgba(56, 211, 159, 0.08)' : 'rgba(255,255,255,0.03)',
                border: `1px solid ${scenesInstalled ? 'rgba(56, 211, 159, 0.35)' : 'var(--border)'}`,
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.5 }}>
                Installs <strong>ZeroFrame-Competitive</strong> profile + unlocked auto-scaling scenes for{' '}
                <strong>Overwatch 2</strong> (OBS Game Capture), <strong>Valorant</strong> (Vanguard-safe WGC), and{' '}
                <strong>THE FINALS</strong> (EAC-safe WGC) with 4-track audio separation.
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <button
                  type="button"
                  className={scenesInstalled ? 'zf-btn' : 'zf-cta'}
                  disabled={busy !== null}
                  onClick={() =>
                    void runBusy('installObs', async () => {
                      await props.onInstallObsProfile();
                      await props.onRefreshLive();
                    })
                  }
                >
                  <Sparkles size={13} />
                  {busy === 'installObs'
                    ? 'Installing Profile & Scenes…'
                    : scenesInstalled
                      ? 'Re-Apply Profile & Auto-Fit Canvas'
                      : '1-Click Install OBS Profile & Scenes'}
                </button>
                {scenesInstalled && (
                  <button type="button" className="zf-cta" onClick={() => setStep(2)}>
                    Next: PC FPS Check
                    <ArrowRight size={13} />
                  </button>
                )}
              </div>

              {scenesInstalled && (
                <div style={{ fontSize: 11.5, color: 'var(--mint)' }}>
                  ✓ Installed! Tip: If this is your first time, restart OBS once and select{' '}
                  <strong>Profile → ZeroFrame-Competitive</strong> &amp;{' '}
                  <strong>Scene Collection → ZeroFrame-Master</strong>.
                </div>
              )}
            </div>
          </div>
        )}

        {/* ================================================================
            STEP 3: 1-CLICK PC FPS OPTIMIZER (REVERSIBLE, OPTIONAL)
           ================================================================ */}
        {step === 2 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15 }}>Step 3 · 1-Click PC FPS Optimizer (Optional)</h3>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>
                  Disables competing Windows GameDVR recording and aligns OW2 / Valorant capture settings. 100% reversible with Undo All.
                </div>
              </div>
              {opt && (
                <span
                  className="mono"
                  style={{
                    fontSize: 11,
                    padding: '3px 9px',
                    borderRadius: 999,
                    background: opt.score >= 85 ? 'rgba(56, 211, 159, 0.14)' : 'rgba(255, 146, 97, 0.14)',
                    border: `1px solid ${opt.score >= 85 ? 'rgba(56, 211, 159, 0.4)' : 'rgba(255, 146, 97, 0.45)'}`,
                    color: opt.score >= 85 ? 'var(--mint)' : 'var(--accent)',
                  }}
                >
                  <Gauge size={11} style={{ display: 'inline', marginRight: 4, verticalAlign: '-1px' }} />
                  {opt.score}% Ready
                </span>
              )}
            </div>

            {opt?.pausedForGame ? (
              <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255, 146, 97, 0.08)', border: '1px solid rgba(255, 146, 97, 0.35)', fontSize: 12 }}>
                A game is currently running — PC tweaks pause while gaming to protect your FPS. You can skip this step and run it later when your game is closed.
              </div>
            ) : fixableItems.length === 0 ? (
              <div
                style={{
                  padding: 14,
                  borderRadius: 10,
                  background: 'rgba(56, 211, 159, 0.08)',
                  border: '1px solid rgba(56, 211, 159, 0.35)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--mint)', fontSize: 13, fontWeight: 600 }}>
                  <CheckCircle2 size={17} />
                  Your PC &amp; game settings are already optimal!
                </div>
                <button type="button" className="zf-cta" onClick={() => setStep(3)}>
                  Next: Final Extras
                  <ArrowRight size={13} />
                </button>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {fixableItems.map((item) => (
                  <div
                    key={item.id}
                    style={{
                      padding: '9px 11px',
                      borderRadius: 8,
                      background: 'rgba(255,255,255,0.03)',
                      border: '1px solid rgba(255, 146, 97, 0.35)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 600 }}>{item.title}</div>
                      <div style={{ fontSize: 11, color: 'var(--ink-muted)', marginTop: 2 }}>
                        Now: <span className="mono">{item.currentValue}</span> → Target:{' '}
                        <span className="mono">{item.recommendedValue}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="zf-btn"
                      style={{ fontSize: 11, padding: '3px 9px', flexShrink: 0 }}
                      disabled={busy !== null}
                      onClick={() =>
                        void runBusy(`fix_${item.id}`, async () => {
                          const res = await props.onApplyOptimizer({ ids: [item.id], includeGameInis: true });
                          if (res) setOptResult(res);
                        })
                      }
                    >
                      {busy === `fix_${item.id}` ? 'Fixing…' : 'Fix'}
                    </button>
                  </div>
                ))}

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 4 }}>
                  <button
                    type="button"
                    className="zf-cta"
                    disabled={busy !== null}
                    onClick={() =>
                      void runBusy('applyAllOpt', async () => {
                        const res = await props.onApplyOptimizer({ includeGameInis: true });
                        if (res) setOptResult(res);
                      })
                    }
                  >
                    <Sparkles size={13} />
                    {busy === 'applyAllOpt'
                      ? 'Applying Safe Fixes…'
                      : `1-Click Apply All ${fixableItems.length} Safe Fix${fixableItems.length === 1 ? '' : 'es'}`}
                  </button>
                  {opt?.hasBackup && (
                    <button
                      type="button"
                      className="zf-btn"
                      disabled={busy !== null}
                      onClick={() => void runBusy('rollback', props.onRollbackOptimizer)}
                    >
                      <RotateCcw size={12} />
                      Undo All
                    </button>
                  )}
                  <span style={{ fontSize: 11, color: 'var(--ink-dim)' }}>
                    <ShieldCheck size={11} style={{ display: 'inline', marginRight: 3, verticalAlign: '-1px' }} />
                    Auto-saves backup before touching any setting
                  </span>
                </div>
              </div>
            )}

            {optResult && (optResult.applied.length > 0 || optResult.failed.length > 0) && (
              <div
                style={{
                  padding: '8px 11px',
                  borderRadius: 8,
                  fontSize: 11.5,
                  background: optResult.failed.length > 0 ? 'rgba(255, 146, 97, 0.09)' : 'rgba(56, 211, 159, 0.09)',
                  border: `1px solid ${optResult.failed.length > 0 ? 'rgba(255, 146, 97, 0.4)' : 'rgba(56, 211, 159, 0.35)'}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 3,
                }}
              >
                {optResult.applied.length > 0 && (
                  <div style={{ color: 'var(--mint)' }}>✓ Applied: {optResult.applied.join(' · ')}</div>
                )}
                {optResult.failed.map((f) => (
                  <div key={f.id} style={{ color: '#ff8f70' }}>▲ {f.message}</div>
                ))}
              </div>
            )}

            {/* Integrated FPS Guard First-Run Check */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 9,
                background: 'rgba(255,255,255,0.03)',
                border: '1px solid var(--border)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Gauge size={15} style={{ color: 'var(--mint)' }} />
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 650 }}>
                    FPS Guard Check ·{' '}
                    <span className="mono" style={{ color: 'var(--mint)' }}>
                      {props.fpsGuard ? `Grade ${props.fpsGuard.grade}` : 'Ready'}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                    {props.fpsGuard?.gradeLabel || 'Run a quick 1-second check to confirm 0% OBS GPU contention before playing.'}
                  </div>
                </div>
              </div>
              {props.onSampleFpsGuard && (
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 11.5, padding: '4px 10px' }}
                  disabled={busy !== null}
                  onClick={() => void runBusy('sampleFpsGuard', props.onSampleFpsGuard!)}
                >
                  <RefreshCw size={12} />
                  {busy === 'sampleFpsGuard' ? 'Sampling…' : 'Run FPS Guard Check'}
                </button>
              )}
            </div>
          </div>
        )}

        {/* ================================================================
            STEP 4: OPTIONAL EXTRAS & READY TO PLAY
           ================================================================ */}
        {step === 3 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div>
              <h3 style={{ margin: 0, fontSize: 15 }}>Step 4 · Optional Extras &amp; Ready to Play</h3>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>
                Everything here is optional — you can finish right now and just launch your game!
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 }}>
              {/* Tile 1: Phone Match-Found Alerts */}
              <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 650, fontSize: 12.5 }}>
                  <Bell size={13} style={{ color: 'var(--accent)' }} />
                  Phone Queue Alerts
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45, flex: 1 }}>
                  Get pinged on your phone when a match pops or OW2 warns about AFK kickout (free, no account needed).
                </div>
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 10, padding: '2px 6px' }}
                    onClick={() => props.onOpenExternalUrl('https://apps.apple.com/app/ntfy/id1625396347')}
                  >
                    iOS App ↗
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 10, padding: '2px 6px' }}
                    onClick={() => props.onOpenExternalUrl('https://play.google.com/store/apps/details?id=io.heckel.ntfy')}
                  >
                    Android ↗
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 10, padding: '2px 6px' }}
                    onClick={() => props.onOpenExternalUrl('https://support.discord.com/hc/en-us/articles/228383668-Intro-to-Webhooks')}
                  >
                    Discord Guide ↗
                  </button>
                </div>
                {ntfyTopic ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <div className="mono" style={{ fontSize: 10.5, padding: '4px 6px', borderRadius: 5, background: 'rgba(0,0,0,0.4)', wordBreak: 'break-all', color: 'var(--mint)' }}>
                      Topic: {ntfyTopic}
                    </div>
                    <button
                      type="button"
                      className="zf-btn"
                      style={{ fontSize: 11, padding: '4px 8px' }}
                      disabled={busy !== null}
                      onClick={() =>
                        void runBusy('testNtfy', () =>
                          props.onTestQueueAlert({ channel: 'ntfy', ntfyUrl: `https://ntfy.sh/${ntfyTopic}` }),
                        )
                      }
                    >
                      {busy === 'testNtfy' ? 'Sending…' : 'Send Test Push'}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5, padding: '5px 9px' }}
                    disabled={busy !== null}
                    onClick={() =>
                      void runBusy('genNtfy', async () => {
                        const res = await props.onGenerateNtfyTopic();
                        if (res?.topic) setGeneratedTopic(res.topic);
                      })
                    }
                  >
                    {busy === 'genNtfy' ? 'Creating…' : '1-Click Setup ntfy'}
                  </button>
                )}
              </div>

              {/* Tile 2: Clips Folder */}
              <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 650, fontSize: 12.5 }}>
                  <FolderOpen size={13} style={{ color: 'var(--mint)' }} />
                  Clips Folder
                </div>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-muted)', wordBreak: 'break-all', flex: 1 }}>
                  {clipsDir}
                </div>
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 11.5, padding: '5px 9px' }}
                  onClick={props.onPickClipsFolder}
                >
                  Change Folder
                </button>
              </div>

              {/* Tile 3: Optional RTSS FPS Telemetry */}
              <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 650, fontSize: 12.5 }}>
                  <Gauge size={13} style={{ color: rtssRunning ? 'var(--mint)' : 'var(--ink-muted)' }} />
                  Live FPS Telemetry
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', lineHeight: 1.45, flex: 1 }}>
                  {rtssRunning
                    ? 'RTSS is running — live 1% lows & FPS telemetry active.'
                    : 'Optional! Not needed for clipping — only for live FPS & 1% lows on 2nd monitor.'}
                </div>
                {rtssInstalled && !rtssRunning ? (
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5, padding: '5px 9px' }}
                    disabled={busy !== null}
                    onClick={() => void runBusy('launchRtss', props.onLaunchRtss)}
                  >
                    Launch RTSS
                  </button>
                ) : !rtssInstalled ? (
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11.5, padding: '5px 9px' }}
                    onClick={() =>
                      props.onOpenExternalUrl('https://www.guru3d.com/download/rtss-rivatuner-statistics-server-download/')
                    }
                  >
                    <ExternalLink size={11} />
                    Optional Download
                  </button>
                ) : (
                  <span className="mono" style={{ fontSize: 11, color: 'var(--mint)' }}>
                    ✓ RTSS Connected
                  </span>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Footer Nav */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            paddingTop: 12,
            borderTop: '1px solid var(--border)',
          }}
        >
          <div style={{ display: 'flex', gap: 6 }}>
            {step > 0 && (
              <button
                type="button"
                className="zf-btn"
                onClick={() => setStep((s) => Math.max(0, s - 1) as StepIndex)}
              >
                ← Back
              </button>
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {step < 3 ? (
              <button
                type="button"
                className={
                  (step === 0 && obsConnected) || (step === 1 && scenesInstalled) || step === 2
                    ? 'zf-cta'
                    : 'zf-btn'
                }
                onClick={() => setStep((s) => Math.min(3, s + 1) as StepIndex)}
              >
                {(step === 0 && !obsConnected) || (step === 1 && !scenesInstalled)
                  ? 'Skip Step →'
                  : 'Continue →'}
              </button>
            ) : (
              <button
                type="button"
                className="zf-cta"
                onClick={() => {
                  props.onClose(true);
                  props.onFinishToPlay();
                }}
              >
                <CheckCircle2 size={14} />
                Finish &amp; Ready to Play
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
