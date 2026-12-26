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

/** '1' = never open by itself again, '0' = open at every start. Without a value it opens once. */
export const ALERTS_PROMPT_SUPPRESS_KEY = 'zf_alerts_prompt_suppress_v1';

/** An example nobody can guess: whoever knows the topic can read the alerts. */
function randomTopic(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `zf-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

interface SessionAlertsPromptProps {
  open: boolean;
  settings: ZeroFrameSettings;
  onSaveChannels: (patch: {
    enabled?: boolean;
    ntfyEnabled: boolean;
    discordEnabled: boolean;
  }) => Promise<void>;
  /** Silence phone and Discord until this session ends. No saved setting changes. */
  onMuteSession: () => Promise<void>;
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
  const [askEveryStart, setAskEveryStart] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(ALERTS_PROMPT_SUPPRESS_KEY) === '0';
    } catch {
      return false;
    }
  });
  const [exampleTopic] = useState(randomTopic);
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

  const saveAskEveryStart = (next: boolean) => {
    setAskEveryStart(next);
    try {
      window.localStorage.setItem(ALERTS_PROMPT_SUPPRESS_KEY, next ? '0' : '1');
    } catch {
      // ignore
    }
  };

  const runAndClose = async (action: () => Promise<void>) => {
    setSaving(true);
    try {
      await action();
      props.onDismiss();
    } catch {
      // The message is already on screen; the dialog stays open for another try.
    } finally {
      setSaving(false);
    }
  };

  const saveChannels = () =>
    props.onSaveChannels({
      enabled:
        (ntfyReady && ntfyOn) ||
        (discordReady && discordOn) ||
        Boolean(props.settings.queueAlertLocalChime),
      ntfyEnabled: ntfyReady && ntfyOn,
      discordEnabled: discordReady && discordOn,
    });

  return (
    <div
      className="zf-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Alerts"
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
              <h2>Match found alerts</h2>
              <p>ZeroFrame tells you on your phone or in Discord when a match is found.</p>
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
                <span>Phone</span>
                <span className={`zf-mini-badge ${ntfyReady ? 'ok' : ''}`}>
                  {ntfyReady ? 'Set up' : 'Not set up'}
                </span>
              </div>
              <div className="zf-session-channel-sub">
                {ntfyReady
                  ? 'Also warns you before Overwatch 2 removes you for being away'
                  : 'Free and without an account. Takes a minute.'}
              </div>
            </div>
            {ntfyReady ? (
              <button
                type="button"
                className={`zf-switch ${ntfyOn ? '' : 'off'}`}
                aria-pressed={ntfyOn}
                aria-label="Phone alerts"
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
                Set up <ArrowRight size={12} />
              </button>
            )}
          </div>

          {/* Discord channel */}
          <div className={`zf-session-channel-row ${discordReady && discordOn ? 'active' : ''}`}>
            <div className="zf-session-channel-info">
              <div className="zf-session-channel-title">
                <MessageSquare size={15} />
                <span>Discord</span>
                <span className={`zf-mini-badge ${discordReady ? 'ok' : ''}`}>
                  {discordReady ? 'Set up' : 'Not set up'}
                </span>
              </div>
              <div className="zf-session-channel-sub">
                {discordReady
                  ? props.settings.queueAlertDiscordMention
                    ? 'Pings you in your channel'
                    : 'Writes into your channel'
                  : 'Writes into a channel of your own server'}
              </div>
            </div>
            {discordReady ? (
              <button
                type="button"
                className={`zf-switch ${discordOn ? '' : 'off'}`}
                aria-pressed={discordOn}
                aria-label="Discord alerts"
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
                Set up <ArrowRight size={12} />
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
            {showGuide ? 'Hide the steps' : 'How do I set this up?'}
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
                  Phone
                </strong>
                <div>1. Install the free app <strong>ntfy</strong> on your phone.</div>
                <div>
                  2. In the app, tap <strong>+</strong> and type in a name nobody can guess, for example{' '}
                  <code style={{ whiteSpace: 'nowrap' }}>{exampleTopic}</code>. Anyone who knows it can read your alerts.
                </div>
                <div>3. In ZeroFrame, open <strong>Settings, Alerts</strong>, type in the same name and click <strong>Send a test</strong>.</div>
              </div>
              <div>
                <strong style={{ color: '#c4b5fd', display: 'block', marginBottom: 4 }}>
                  Discord
                </strong>
                <div>1. In Discord, right-click a channel of your server, then <strong>Edit Channel, Integrations, Webhooks, New Webhook</strong>.</div>
                <div>2. Click <strong>Copy Webhook URL</strong> and paste it into <strong>Settings, Alerts</strong>.</div>
                <div>3. To be pinged, also paste your Discord user ID there.</div>
              </div>
            </div>
          )}
        </div>

        <label
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            marginTop: 12,
            fontSize: 12,
            color: 'var(--ink-muted)',
            cursor: 'pointer',
          }}
        >
          <input
            type="checkbox"
            checked={askEveryStart}
            onChange={(e) => saveAskEveryStart(e.target.checked)}
          />
          <span>
            Ask me every time ZeroFrame opens. You can always open this with <strong>Alerts</strong> in the top bar.
          </span>
        </label>

        <div className="zf-session-modal-actions" style={{ paddingTop: 14, justifyContent: 'space-between' }}>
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
            Alert settings
          </button>

          <div style={{ display: 'flex', gap: 8 }}>
            {(ntfyReady || discordReady) && (
              <button
                type="button"
                className="zf-btn"
                disabled={saving}
                title="No phone or Discord alerts until ZeroFrame restarts, or for 12 hours at most. Your settings stay as they are."
                onClick={() => void runAndClose(props.onMuteSession)}
              >
                <BellOff size={13} />
                Mute for now
              </button>
            )}
            <button
              type="button"
              className="zf-cta"
              disabled={saving}
              onClick={() => void runAndClose(saveChannels)}
            >
              <CheckCircle2 size={13} />
              {ntfyReady || discordReady ? 'Save' : 'OK'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
