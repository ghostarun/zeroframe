import { WhileEngineAnswers } from './WhileEngineAnswers';
import { useFocusTrap } from '../useFocusTrap';
import { useEffect, useMemo, useState, useRef } from 'react';
import { useEscapeKey } from '../useEscapeKey';
import { CAPTURE_MODE_NAMES } from '../utils/captureModes';
import { optimizerItemText, optimizerScoreText } from '../utils/optimizerText';
import { fpsGuardLine } from '../utils/fpsGuardText';
import { GAME_LANGUAGE_NOTE } from '../utils/matchStatsText';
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
  CaptureMode,
  FpsGuardReport,
  FpsOptimizerReport,
  PreflightReport,
  SetupCheckResponse,
  TestRecordingResult,
  ZeroFrameSettings,
} from '../types';

export interface SetupWayfinderModalProps {
  open: boolean;
  /** What stands in the way of recording right now, although the four steps may all be done. */
  problem?: string | null;
  /** The engine does not answer: the states below are old. */
  engineLost?: boolean;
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
  onSetCaptureMode?: (mode: CaptureMode) => Promise<void>;
  onTestRecording?: () => Promise<TestRecordingResult>;
  onFinishToPlay: () => void;
}

type StepIndex = 0 | 1 | 2 | 3;

const RED = '#ff6b6b';

export function SetupWayfinderModal(props: SetupWayfinderModalProps) {
  const pf = props.preflight;
  const opt = props.optimizer;

  const obsInstalled = Boolean(pf?.obsInstalled);
  const obsRunning = Boolean(pf?.obsProcessRunning || pf?.obsWebsocket.connected);
  const obsConnected = Boolean(pf?.obsWebsocket.connected);
  const scenesInstalled = Boolean(pf?.obsScenes.allInstalled);

  const fixableItems = useMemo(
    () => (opt?.items ?? []).filter((i) => i.status === 'needs_fix' && i.canAutoFix),
    [opt?.items],
  );
  // The Windows check gave no answer (often an antivirus): "nothing to fix" would be a guess.
  const optimizerUnknown =
    !opt || (!opt.pausedForGame && opt.items.some((i) => i.id === 'win_gamedvr' && i.status === 'skipped'));
  const optimizerOptimal = !optimizerUnknown && !opt?.pausedForGame && fixableItems.length === 0;
  const gameFileItems = fixableItems.filter((i) => i.category === 'game');

  // Pick the first incomplete step whenever the modal opens
  const [step, setStep] = useState<StepIndex>(0);
  const [obsPassDraft, setObsPassDraft] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [optResult, setOptResult] = useState<{
    applied: string[];
    failed: Array<{ id: string; message: string }>;
  } | null>(null);
  const [generatedTopic, setGeneratedTopic] = useState<string | null>(null);
  // Changing files of a game is the player's own decision, so it starts unticked.
  const [includeGameInis, setIncludeGameInis] = useState(false);
  const [modeDraft, setModeDraft] = useState<CaptureMode | null>(null);
  const [modeError, setModeError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; incomplete?: boolean; message: string } | null>(null);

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
    { idx: 1 as StepIndex, label: '2. Set up OBS', done: scenesInstalled, required: true },
    { idx: 2 as StepIndex, label: '3. Check this PC', done: optimizerOptimal, required: false },
    { idx: 3 as StepIndex, label: '4. Ready to play', done: obsConnected && scenesInstalled, required: false },
  ];

  const applyAllCount = includeGameInis ? fixableItems.length : fixableItems.length - gameFileItems.length;
  /** Something is still to do in this step, and that button is the main one. */
  const stepOpen =
    (step === 0 && !obsConnected) ||
    (step === 1 && !scenesInstalled) ||
    (step === 2 && !opt?.pausedForGame && applyAllCount > 0);

  const selectedMode = modeDraft ?? props.settings?.mode ?? null;
  const clipKey = props.settings?.hotkeyClip || 'F8';
  const modeChoices: Array<{ mode: CaptureMode; label: string; hint: string }> = [
    { mode: 'full_match', label: `${CAPTURE_MODE_NAMES.full_match} (recommended)`, hint: 'Starts and stops by itself with each match.' },
    {
      mode: 'session_continuous',
      label: CAPTURE_MODE_NAMES.session_continuous,
      hint: 'One recording from game start to game exit, menus and queue included.',
    },
    {
      mode: 'competitive_replay',
      label: CAPTURE_MODE_NAMES.competitive_replay,
      hint: `Nothing is saved until you press ${clipKey}. Each clip holds the last 2 minutes.`,
    },
  ];

  const chooseMode = (mode: CaptureMode) => {
    const save = props.onSetCaptureMode;
    if (!save) return;
    setModeDraft(mode);
    setModeError(null);
    void runBusy('setMode', async () => {
      try {
        await save(mode);
      } catch (err) {
        setModeDraft(null);
        setModeError(err instanceof Error ? err.message : 'The choice could not be saved. Try again.');
      }
    });
  };

  const runTestRecording = () => {
    const test = props.onTestRecording;
    if (!test) return;
    setTestResult(null);
    void runBusy('testRecording', async () => {
      try {
        const res = await test();
        setTestResult({ ok: res.ok, incomplete: res.incomplete, message: res.message });
      } catch (err) {
        setTestResult({
          ok: false,
          message: err instanceof Error ? err.message : 'The test recording could not be started.',
        });
      }
    });
  };

  const ocr = pf?.windowsOcr;
  const ocrMissing = Boolean(ocr?.checked && !ocr.available);
  const ocrNotEnglish = Boolean(ocr?.checked && ocr.available && !ocr.hasEnglish);

  const clipsDir = props.setup?.clipsDir || props.settings?.clipsDir || 'Videos\\ZeroFrame';
  const ntfyUrl = props.settings?.queueAlertNtfyUrl || '';
  const ntfyTopic =
    generatedTopic ||
    (ntfyUrl ? ntfyUrl.replace(/^https?:\/\/[^/]+\//i, '').replace(/\/+$/, '') : '');
  // A saved address comes back as dots. The engine still knows it.
  const ntfyTopicHidden = ntfyTopic.includes('•');



  return (
    <div
      ref={focusTrapRef}
      role="dialog"
      aria-modal="true"
      aria-label="ZeroFrame setup guide"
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
          zoom: 'var(--old-zoom, 1)',
          maxHeight: 'calc(90vh / var(--zf-zoom, 1) / var(--old-zoom, 1))',
          overflowY: 'auto',
          borderRadius: 14,
          background: 'var(--surface-1, #0b0c0e)',
          border: '1px solid var(--border, rgba(255,255,255,0.12))',
          boxShadow: '0 24px 80px rgba(0, 0, 0, 0.72)',
          padding: '20px 22px 0',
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
                ZeroFrame Setup Guide
              </div>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
                Four short steps. You can stop anytime and come back later.
              </div>
            </div>
          </div>

          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            style={{ padding: '4px 8px', fontSize: 11.5 }}
            title="Closes the guide. The button at the top opens it again."
            onClick={() => props.onClose(false)}
          >
            <X size={14} />
            Later
          </button>
        </div>

        {/* OBS not connected is step 1 itself; anything else would be missing from the four steps. */}
        {props.problem && (obsConnected || props.engineLost) && (
          <div
            role="alert"
            style={{ padding: '9px 12px', borderRadius: 8, fontSize: 12.5, background: 'rgba(255, 112, 97, 0.14)', border: '1px solid var(--accent)' }}
          >
            {props.problem}
          </div>
        )}

        <WhileEngineAnswers engineLost={Boolean(props.engineLost)} quiet>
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

        {/* Matches of Overwatch 2 and THE FINALS are found by reading the screen; without that ZeroFrame records everything. */}
        {ocr && (ocrMissing || ocrNotEnglish) && (
          <div
            role="status"
            style={{
              padding: '9px 12px',
              borderRadius: 8,
              fontSize: 12,
              lineHeight: 1.5,
              color: ocrMissing ? RED : 'var(--amber)',
              background: ocrMissing ? 'rgba(255, 107, 107, 0.1)' : 'rgba(250, 204, 21, 0.08)',
              border: `1px solid ${ocrMissing ? 'rgba(255, 107, 107, 0.45)' : 'rgba(250, 204, 21, 0.35)'}`,
            }}
          >
            {ocr.fallbackNote}
          </div>
        )}

        {/* ================================================================
            STEP 1: CONNECT OBS STUDIO
           ================================================================ */}
        {step === 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: 15 }}>Step 1 · Connect OBS Studio</h3>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>
                  ZeroFrame records your matches through OBS, a free recording program.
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
                {obsConnected ? '● Connected' : obsRunning ? '● OBS open, not connected' : obsInstalled ? '○ OBS closed' : '○ OBS not found'}
              </span>
            </div>

            {!obsInstalled ? (
              <div style={{ padding: 14, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)' }}>
                <div style={{ fontSize: 12.5, marginBottom: 10 }}>
                  Install the free <strong>OBS Studio</strong> from here, or download it yourself. This step updates by itself.
                  <div style={{ marginTop: 6, color: 'var(--ink-muted)' }}>
                    Already have OBS in an unusual folder? Start it once and ZeroFrame remembers where it is.
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="zf-cta"
                    data-autofocus
                    disabled={busy !== null}
                    onClick={() => void runBusy('installObsApp', props.onInstallObs)}
                  >
                    <Sparkles size={13} />
                    {busy === 'installObsApp' ? 'Starting the installer…' : 'Install OBS Studio'}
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
                    Check again
                  </button>
                </div>
              </div>
            ) : !obsRunning ? (
              <div style={{ padding: 14, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontSize: 12.5 }}>
                  OBS Studio is installed. Start it and ZeroFrame connects by itself.
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="zf-cta"
                    data-autofocus
                    disabled={busy !== null}
                    onClick={() => void runBusy('launchObs', props.onLaunchObs)}
                  >
                    <Play size={13} />
                    {busy === 'launchObs' ? 'Starting OBS…' : 'Start OBS Studio'}
                  </button>
                </div>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-muted)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(props.settings?.autoStartObs)}
                    disabled={busy !== null}
                    onChange={(e) => void runBusy('autoStartObs', () => props.onToggleAutoStartObs(e.target.checked))}
                  />
                  Start OBS in the background whenever ZeroFrame starts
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
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--mint)', fontSize: 13, fontWeight: 600 }}>
                  <CheckCircle2 size={17} />
                  OBS is connected. Ready for step 2.
                </div>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-muted)', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(props.settings?.autoStartObs)}
                    disabled={busy !== null}
                    onChange={(e) => void runBusy('autoStartObs', () => props.onToggleAutoStartObs(e.target.checked))}
                  />
                  Start OBS in the background whenever ZeroFrame starts
                </label>
              </div>
            ) : (
              <div style={{ padding: 14, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
                  <strong>One switch in OBS connects it with ZeroFrame:</strong>
                  <ol style={{ margin: '6px 0 0', paddingLeft: 18, color: 'var(--ink-muted)' }}>
                    <li>In the OBS menu, open <strong>Tools → WebSocket Server Settings</strong>.</li>
                    <li>Tick <strong>Enable WebSocket server</strong> and click <strong>Apply</strong>.</li>
                    <li>Come back here and click <strong>Connect OBS</strong>. ZeroFrame reads the password from OBS by itself.</li>
                  </ol>
                  {pf?.obsWebsocket.lastError && (
                    <div style={{ marginTop: 8, color: 'var(--accent)' }}>{pf.obsWebsocket.lastError}</div>
                  )}
                </div>

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  <input
                    type="password"
                    className="zf-input"
                    style={{ flex: '1 1 200px', fontSize: 12 }}
                    placeholder="Password from OBS (only if it does not connect)"
                    value={obsPassDraft}
                    onChange={(e) => setObsPassDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="zf-cta"
                    data-autofocus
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
                <div style={{ fontSize: 12, color: 'var(--ink-dim)' }}>
                  ZeroFrame keeps looking for OBS. This turns green once it is connected.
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
              <h3 style={{ margin: 0, fontSize: 15 }}>Step 2 · Set up OBS for your games</h3>
              <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>
                Matches OBS to your graphics card and screen, so recordings are sharp and cost almost no FPS.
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
                {opt?.obsEncoderPlan.known ? opt.hardware.primaryGpu.name : 'Your graphics card is checked when you press the button'}
              </span>
              <span>
                <Monitor size={12} style={{ display: 'inline', marginRight: 5, verticalAlign: '-2px', color: 'var(--mint)' }} />
                Screen: {pf?.displayCheck?.primaryResolution ?? 'checked at the same time'}
              </span>
              {opt?.obsEncoderPlan.known && (
                <span style={{ color: 'var(--mint)' }}>Records with: {opt.obsEncoderPlan.encoderLabel}</span>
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
                Adds a profile and scenes for <strong>Overwatch 2</strong>, <strong>Valorant</strong> and{' '}
                <strong>THE FINALS</strong> to OBS. Your own OBS profiles stay as they are. Game, Discord and mic get their
                own sound tracks, so you can leave one out of a clip later.
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <button
                  type="button"
                  className={scenesInstalled ? 'zf-btn' : 'zf-cta'}
                  data-autofocus={scenesInstalled ? undefined : true}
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
                    ? 'Setting up OBS…'
                    : scenesInstalled
                      ? 'Set up again'
                      : 'Set up OBS'}
                </button>
              </div>

              {scenesInstalled && (
                <div style={{ fontSize: 12, color: 'var(--mint)' }}>
                  OBS is set up. If a test recording does not work, restart OBS once and choose{' '}
                  <strong>Profile → ZeroFrame-Competitive</strong> and{' '}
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
                <h3 style={{ margin: 0, fontSize: 15 }}>Step 3 · Check this PC (optional)</h3>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 3 }}>
                  A few settings that help your FPS while you record. Undo All puts everything back.
                </div>
              </div>
              {opt && !optimizerUnknown && (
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
                  {optimizerScoreText(opt)}
                </span>
              )}
            </div>

            {opt?.pausedForGame ? (
              <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255, 146, 97, 0.08)', border: '1px solid rgba(255, 146, 97, 0.35)', fontSize: 12 }}>
                A game is running, so nothing is changed now. You can skip this step and do it later when the game is closed.
              </div>
            ) : optimizerUnknown && fixableItems.length === 0 ? (
              <div style={{ padding: 14, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontSize: 12.5 }}>Could not check this PC yet. Nothing was changed.</div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="zf-btn"
                    disabled={busy !== null}
                    onClick={() => void runBusy('checkPc', props.onRefreshLive)}
                  >
                    <RefreshCw size={12} />
                    {busy === 'checkPc' ? 'Checking…' : 'Try again'}
                  </button>
                </div>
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
                  Checked. There is nothing to fix.
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {fixableItems.map((item) => {
                  const text = optimizerItemText(item);
                  return (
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
                      <div style={{ fontSize: 12.5, fontWeight: 600 }}>{text.title}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginTop: 2 }}>
                        {text.why}
                        <br />
                        Now: {text.now}. Better: {text.better}.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="zf-btn"
                      style={{ fontSize: 11, padding: '3px 9px', flexShrink: 0 }}
                      disabled={busy !== null}
                      onClick={() =>
                        void runBusy(`fix_${item.id}`, async () => {
                          const res = await props.onApplyOptimizer({ ids: [item.id], includeGameInis });
                          if (res) setOptResult(res);
                        })
                      }
                    >
                      {busy === `fix_${item.id}` ? 'Fixing…' : 'Fix'}
                    </button>
                  </div>
                  );
                })}

                {gameFileItems.length > 0 && (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--ink-muted)', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={includeGameInis}
                      disabled={busy !== null}
                      onChange={(e) => setIncludeGameInis(e.target.checked)}
                    />
                    Also change the settings files of my games (a copy is saved first)
                  </label>
                )}

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 4 }}>
                  <button
                    type="button"
                    className={applyAllCount > 0 ? 'zf-cta' : 'zf-btn'}
                    data-autofocus={applyAllCount > 0 ? true : undefined}
                    disabled={busy !== null || applyAllCount === 0}
                    onClick={() =>
                      void runBusy('applyAllOpt', async () => {
                        const res = await props.onApplyOptimizer({ includeGameInis });
                        if (res) setOptResult(res);
                      })
                    }
                  >
                    <Sparkles size={13} />
                    {busy === 'applyAllOpt'
                      ? 'Applying…'
                      : `Apply ${applyAllCount} fix${applyAllCount === 1 ? '' : 'es'}`}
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
                  <span style={{ fontSize: 12, color: 'var(--ink-dim)' }}>
                    <ShieldCheck size={11} style={{ display: 'inline', marginRight: 3, verticalAlign: '-1px' }} />
                    Your current settings are saved first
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
                  <div style={{ color: 'var(--mint)' }}>
                    {optResult.applied.length === 1 ? '1 setting changed.' : `${optResult.applied.length} settings changed.`}
                  </div>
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
                    Load of OBS ·{' '}
                    <span className="mono" style={{ color: props.fpsGuard && props.fpsGuard.grade !== 'N/A' ? 'var(--mint)' : 'var(--ink-muted)' }}>
                      {props.fpsGuard && props.fpsGuard.grade !== 'N/A' ? `Grade ${props.fpsGuard.grade}` : 'Not measured yet'}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>
                    {fpsGuardLine(props.fpsGuard)}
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
                  {busy === 'sampleFpsGuard' ? 'Measuring…' : 'Measure now'}
                </button>
              )}
            </div>
          </div>
        )}

        {/* ================================================================
            STEP 4: WHAT TO RECORD, A TEST, OPTIONAL EXTRAS
           ================================================================ */}
        {step === 3 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h3 style={{ margin: 0, fontSize: 15 }}>Step 4 · Ready to play</h3>

            {props.onSetCaptureMode && (
              <fieldset style={{ margin: 0, padding: 0, border: 0, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 7 }}>
                <legend style={{ padding: 0, marginBottom: 7, fontSize: 13, fontWeight: 650 }}>
                  What should ZeroFrame record?
                </legend>
                {modeChoices.map((choice) => {
                  const checked = selectedMode === choice.mode;
                  return (
                    <label
                      key={choice.mode}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 9,
                        padding: '9px 11px',
                        borderRadius: 8,
                        cursor: 'pointer',
                        background: checked ? 'rgba(56, 211, 159, 0.08)' : 'rgba(255,255,255,0.03)',
                        border: `1px solid ${checked ? 'rgba(56, 211, 159, 0.45)' : 'var(--border)'}`,
                      }}
                    >
                      <input
                        type="radio"
                        name="zf-setup-capture-mode"
                        style={{ marginTop: 2 }}
                        checked={checked}
                        disabled={busy !== null}
                        onChange={() => chooseMode(choice.mode)}
                      />
                      <span>
                        <span style={{ display: 'block', fontSize: 12.5, fontWeight: 600 }}>{choice.label}</span>
                        <span style={{ display: 'block', fontSize: 11.5, color: 'var(--ink-muted)', marginTop: 2 }}>
                          {choice.hint}
                        </span>
                      </span>
                    </label>
                  );
                })}
                {modeError && <div style={{ fontSize: 12, color: RED }}>{modeError}</div>}
              </fieldset>
            )}

            <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.6, color: 'var(--ink-muted)' }}>
              <li>Overwatch 2, Valorant and THE FINALS are recorded match by match.</li>
              <li>Other games: press the recorder button at the top, then Record any app or screen. They are saved as one recording, not split into matches.</li>
              <li>{GAME_LANGUAGE_NOTE}</li>
            </ul>

            {props.onTestRecording && (
              <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                  <div style={{ fontSize: 12, color: 'var(--ink-muted)', flex: '1 1 260px' }}>
                    Check once that recording works on this PC before you play.
                  </div>
                  <button type="button" className="zf-btn" disabled={busy !== null} onClick={runTestRecording}>
                    <Play size={13} />
                    Test recording
                  </button>
                </div>
                <div role="status" aria-live="polite" style={{ fontSize: 12.5, lineHeight: 1.5 }}>
                  {busy === 'testRecording' ? (
                    <span style={{ color: 'var(--ink-muted)' }}>Recording 8 seconds…</span>
                  ) : (
                    testResult && (
                      <span style={{ color: !testResult.ok ? RED : testResult.incomplete ? 'var(--amber, #fbbf24)' : 'var(--mint)' }}>{testResult.message}</span>
                    )
                  )}
                </div>
              </div>
            )}

            <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              Optional extras. You can finish now and start your game.
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 }}>
              {/* Tile 1: Phone Match-Found Alerts */}
              <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 650, fontSize: 12.5 }}>
                  <Bell size={13} style={{ color: 'var(--accent)' }} />
                  Alerts on your phone
                </div>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.45, flex: 1 }}>
                  Your phone rings when a match is found, or when Overwatch 2 is about to remove you for being away. Free, no account.
                </div>
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11, padding: '2px 6px' }}
                    onClick={() => props.onOpenExternalUrl('https://apps.apple.com/app/ntfy/id1625396347')}
                  >
                    iPhone app
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    style={{ fontSize: 11, padding: '2px 6px' }}
                    onClick={() => props.onOpenExternalUrl('https://play.google.com/store/apps/details?id=io.heckel.ntfy')}
                  >
                    Android app
                  </button>
                </div>
                {ntfyTopic ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <div className="mono" style={{ fontSize: 11, padding: '4px 6px', borderRadius: 5, background: 'rgba(0,0,0,0.4)', wordBreak: 'break-all', color: 'var(--mint)' }}>
                      {ntfyTopicHidden ? 'Your address is saved.' : `In the app, add: ${ntfyTopic}`}
                    </div>
                    <button
                      type="button"
                      className="zf-btn"
                      style={{ fontSize: 11, padding: '4px 8px' }}
                      disabled={busy !== null}
                      onClick={() =>
                        void runBusy('testNtfy', () =>
                          props.onTestQueueAlert(
                            ntfyTopicHidden
                              ? { channel: 'ntfy' }
                              : { channel: 'ntfy', ntfyUrl: `https://ntfy.sh/${ntfyTopic}` },
                          ),
                        )
                      }
                    >
                      {busy === 'testNtfy' ? 'Sending…' : 'Send a test'}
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
                    {busy === 'genNtfy' ? 'Creating…' : 'Set up'}
                  </button>
                )}
              </div>

              {/* Tile 2: Clips Folder */}
              <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 650, fontSize: 12.5 }}>
                  <FolderOpen size={13} style={{ color: 'var(--mint)' }} />
                  Clips folder
                </div>
                <div className="mono" style={{ fontSize: 11, color: 'var(--ink-muted)', wordBreak: 'break-all', flex: 1 }}>
                  {clipsDir}
                </div>
                <button
                  type="button"
                  className="zf-btn"
                  style={{ fontSize: 11.5, padding: '5px 9px' }}
                  onClick={props.onPickClipsFolder}
                >
                  Change
                </button>
              </div>

              {/* Tile 3: FPS */}
              <div style={{ padding: 12, borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 650, fontSize: 12.5 }}>
                  <Gauge size={13} style={{ color: 'var(--mint)' }} />
                  FPS on a second screen
                </div>
                <div style={{ fontSize: 12, color: 'var(--ink-muted)', lineHeight: 1.45, flex: 1 }}>
                  The widget shows them while you play. Windows counts them, so you need no other program.
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Footer Nav */}
        <div
          style={{
            position: 'sticky',
            bottom: 0,
            zIndex: 1,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            margin: '0 -22px',
            padding: '12px 22px 16px',
            borderTop: '1px solid var(--border)',
            background: 'var(--surface-1, #0b0c0e)',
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
                // The one main button of the step: this one, unless the step has something to do first.
                className={stepOpen ? 'zf-btn' : 'zf-cta'}
                data-autofocus={stepOpen ? undefined : true}
                onClick={() => setStep((s) => Math.min(3, s + 1) as StepIndex)}
              >
                {stepOpen ? 'Skip this step' : `Next: ${stepsMeta[step + 1]!.label.slice(3)}`}
                <ArrowRight size={13} />
              </button>
            ) : (
              <button
                type="button"
                className="zf-cta"
                data-autofocus
                onClick={() => {
                  props.onClose(true);
                  props.onFinishToPlay();
                }}
              >
                <CheckCircle2 size={14} />
                Finish
              </button>
            )}
          </div>
        </div>
        </WhileEngineAnswers>
      </div>
    </div>
  );
}
