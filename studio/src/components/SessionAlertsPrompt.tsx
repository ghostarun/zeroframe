import { useEffect, useState } from 'react';
import {
  ArrowRight,
  Bell,
  BellOff,
  CheckCircle2,
  HelpCircle,
  MessageSquare,
  Settings2,
  Smartphone,
  X,
} from 'lucide-react';
import type { ZeroFrameSettings } from '../types';

export const ALERTS_PROMPT_SUPPRESS_KEY = 'zf_alerts_prompt_suppress_v1';

interface SessionAlertsPromptProps {
  open: boolean;
  settings: ZeroFrameSettings;
  onSaveChannels: (patch: {
    enabled?: boolean;
    ntfyEnabled: boolean;
    discordEnabled: boolean;
  }) => Promise<void>;
  onOpenSetup: () => void;
  onDismiss: () => void;
}

export function SessionAlertsPrompt(props: SessionAlertsPromptProps) {
  const ntfyReady = Boolean(props.settings.queueAlertNtfyUrlSet);
  const discordReady = Boolean(props.settings.queueAlertDiscordWebhookSet);

  // Honest state: NEVER show a channel switch as active if it isn't configured!
  const [ntfyOn, setNtfyOn] = useState(
    Boolean(ntfyReady && props.settings.queueAlertsEnabled && (props.settings.queueAlertNtfyEnabled ?? true)),
  );
  const [discordOn, setDiscordOn] = useState(
    Boolean(discordReady && props.settings.queueAlertsEnabled && (props.settings.queueAlertDiscordEnabled ?? true)),
  );
  const [dontAskAgain, setDontAskAgain] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(ALERTS_PROMPT_SUPPRESS_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [showGuide, setShowGuide] = useState(!ntfyReady && !discordReady);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (props.open) {
      setNtfyOn(
        Boolean(ntfyReady && props.settings.queueAlertsEnabled && (props.settings.queueAlertNtfyEnabled ?? true)),
      );
      setDiscordOn(
        Boolean(discordReady && props.settings.queueAlertsEnabled && (props.settings.queueAlertDiscordEnabled ?? true)),
      );
      setShowGuide(!ntfyReady && !discordReady);
    }
  }, [
    props.open,
    ntfyReady,
    discordReady,
    props.settings.queueAlertsEnabled,
    props.settings.queueAlertNtfyEnabled,
    props.settings.queueAlertDiscordEnabled,
  ]);

  useEffect(() => {
    if (!props.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') props.onDismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.open, props.onDismiss]);

  if (!props.open) return null;

  const persistSuppressPref = (next: boolean) => {
    setDontAskAgain(next);
    try {
      if (next) window.localStorage.setItem(ALERTS_PROMPT_SUPPRESS_KEY, '1');
      else window.localStorage.removeItem(ALERTS_PROMPT_SUPPRESS_KEY);
    } catch {
      // ignore
    }
  };

  const applyAndClose = async (nextNtfy: boolean, nextDiscord: boolean) => {
    setSaving(true);
    try {
      await props.onSaveChannels({
        enabled:
          (ntfyReady && nextNtfy) ||
          (discordReady && nextDiscord) ||
          Boolean(props.settings.queueAlertLocalChime),
        ntfyEnabled: ntfyReady && nextNtfy,
        discordEnabled: discordReady && nextDiscord,
      });
      props.onDismiss();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="zf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Session notification preferences"
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onDismiss();
      }}
    >
      <div className="zf-session-modal" style={{ maxWidth: 560 }}>
        <div className="zf-session-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="zf-session-modal-icon">
              <Bell size={18} />
            </div>
            <div>
              <h2>Match Found &amp; AFK Alerts</h2>
              <p>Get pinged on your phone or Discord when a match pops while tabbed out.</p>
            </div>
          </div>
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            aria-label="Close"
            onClick={props.onDismiss}
          >
            <X size={15} />
          </button>
        </div>

        <div className="zf-session-channel-list">
          {/* ntfy.sh channel */}
          <div className={`zf-session-channel-row ${ntfyReady && ntfyOn ? 'active' : ''}`}>
            <div className="zf-session-channel-info">
              <div className="zf-session-channel-title">
                <Smartphone size={15} />
                <span>Phone Push (ntfy.sh)</span>
                <span className={`zf-mini-badge ${ntfyReady ? 'ok' : ''}`}>
                  {ntfyReady ? 'Configured' : 'Not Configured'}
                </span>
              </div>
              <div className="zf-session-channel-sub">
                {ntfyReady
                  ? 'Sends instant Match Found & AFK kickout alerts to your phone'
                  : 'Free 60-second setup — no account or login needed'}
              </div>
            </div>
            {ntfyReady ? (
              <button
                type="button"
                className={`zf-switch ${ntfyOn ? '' : 'off'}`}
                aria-pressed={ntfyOn}
                aria-label="Toggle ntfy phone push for this session"
                onClick={() => setNtfyOn((v) => !v)}
              />
            ) : (
              <button
                type="button"
                className="zf-btn"
                style={{ fontSize: 12, padding: '5px 10px', flex: 'none' }}
                onClick={() => {
                  props.onDismiss();
                  props.onOpenSetup();
                }}
              >
                Set Up <ArrowRight size={12} />
              </button>
            )}
          </div>

          {/* Discord channel */}
          <div className={`zf-session-channel-row ${discordReady && discordOn ? 'active' : ''}`}>
            <div className="zf-session-channel-info">
              <div className="zf-session-channel-title">
                <MessageSquare size={15} />
                <span>Discord Channel Ping</span>
                <span className={`zf-mini-badge ${discordReady ? 'ok' : ''}`}>
                  {discordReady ? 'Configured' : 'Not Configured'}
                </span>
              </div>
              <div className="zf-session-channel-sub">
                {discordReady
                  ? props.settings.queueAlertDiscordMention
                    ? `Pings ${props.settings.queueAlertDiscordMention} with Match Found & live AFK timer`
                    : 'Posts Match Found & optional session summaries to your Discord channel'
                  : 'Paste a private Discord channel webhook to enable'}
              </div>
            </div>
            {discordReady ? (
              <button
                type="button"
                className={`zf-switch ${discordOn ? '' : 'off'}`}
                aria-pressed={discordOn}
                aria-label="Toggle Discord notifications for this session"
                onClick={() => setDiscordOn((v) => !v)}
              />
            ) : (
              <button
                type="button"
                className="zf-btn"
                style={{ fontSize: 12, padding: '5px 10px', flex: 'none' }}
                onClick={() => {
                  props.onDismiss();
                  props.onOpenSetup();
                }}
              >
                Set Up <ArrowRight size={12} />
              </button>
            )}
          </div>
        </div>

        {/* Step-by-Step Illustrated Setup Guide Toggle */}
        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            style={{ fontSize: 12, padding: '3px 6px', color: '#38bdf8' }}
            onClick={() => setShowGuide((v) => !v)}
          >
            <HelpCircle size={13} />
            {showGuide ? 'Hide 60-Second Setup Guide' : 'How to set up Phone Push & Discord (60 sec)'}
          </button>

          {showGuide && (
            <div
              style={{
                marginTop: 8,
                padding: '10px 12px',
                borderRadius: 10,
                background: 'rgba(56, 189, 248, 0.07)',
                border: '1px solid rgba(56, 189, 248, 0.28)',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                gap: 10,
                fontSize: 12,
                lineHeight: 1.5,
              }}
            >
              <div>
                <strong style={{ color: '#7dd3fc', display: 'block', marginBottom: 4 }}>
                  1. Phone Push (ntfy.sh — Free)
                </strong>
                <div>① Install the free <strong>ntfy</strong> app on iOS/Android.</div>
                <div>② Tap <strong>+</strong> and pick a secret topic name (e.g. <code>zf-alex-9281</code>).</div>
                <div>③ Open <strong>Settings → Alerts</strong> in ZeroFrame, paste the topic &amp; click <strong>Test Ping</strong>!</div>
              </div>
              <div>
                <strong style={{ color: '#c4b5fd', display: 'block', marginBottom: 4 }}>
                  2. Discord Webhook + Mention
                </strong>
                <div>① In Discord: Channel ⚙ → <strong>Integrations → Webhooks → New Webhook</strong>.</div>
                <div>② Click <strong>Copy Webhook URL</strong> and paste it into <strong>Settings → Alerts</strong>.</div>
                <div>③ Optional: paste your Discord User ID so it tags <code>&lt;@ID&gt;</code> on your phone!</div>
              </div>
            </div>
          )}
        </div>

        {/* Persistent "Don't show on startup" option */}
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginTop: 12,
            fontSize: 12,
            color: 'var(--ink-muted)',
            cursor: 'pointer',
          }}
        >
          <input
            type="checkbox"
            checked={dontAskAgain}
            onChange={(e) => persistSuppressPref(e.target.checked)}
          />
          Don&apos;t show this dialog automatically when ZeroFrame opens (you can always click <strong>Alerts</strong> in the top bar)
        </label>

        <div className="zf-session-modal-actions" style={{ marginTop: 12 }}>
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            disabled={saving}
            onClick={() => {
              props.onDismiss();
              props.onOpenSetup();
            }}
          >
            <Settings2 size={13} />
            Configure Alerts
          </button>

          <div style={{ display: 'flex', gap: 8 }}>
            {(ntfyReady || discordReady) && (
              <button
                type="button"
                className="zf-btn"
                disabled={saving}
                onClick={() => void applyAndClose(false, false)}
              >
                <BellOff size={13} />
                Mute This Session
              </button>
            )}
            <button
              type="button"
              className="zf-cta"
              disabled={saving}
              onClick={() => void applyAndClose(ntfyOn, discordOn)}
            >
              <CheckCircle2 size={13} />
              {ntfyReady || discordReady ? 'Save & Play' : 'Got It'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
