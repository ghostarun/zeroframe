import { useEffect, useState } from 'react';
import { Bell, BellOff, MessageSquare, Settings2, Smartphone, X } from 'lucide-react';
import type { ZeroFrameSettings } from '../types';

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
  const [ntfyOn, setNtfyOn] = useState(
    Boolean(props.settings.queueAlertsEnabled && (props.settings.queueAlertNtfyEnabled ?? true)),
  );
  const [discordOn, setDiscordOn] = useState(
    Boolean(props.settings.queueAlertsEnabled && (props.settings.queueAlertDiscordEnabled ?? true)),
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (props.open) {
      setNtfyOn(
        Boolean(props.settings.queueAlertsEnabled && (props.settings.queueAlertNtfyEnabled ?? true)),
      );
      setDiscordOn(
        Boolean(props.settings.queueAlertsEnabled && (props.settings.queueAlertDiscordEnabled ?? true)),
      );
    }
  }, [
    props.open,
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

  const ntfyReady = Boolean(props.settings.queueAlertNtfyUrlSet);
  const discordReady = Boolean(props.settings.queueAlertDiscordWebhookSet);

  const applyAndClose = async (nextNtfy: boolean, nextDiscord: boolean) => {
    setSaving(true);
    try {
      await props.onSaveChannels({
        enabled: nextNtfy || nextDiscord || Boolean(props.settings.queueAlertLocalChime),
        ntfyEnabled: nextNtfy,
        discordEnabled: nextDiscord,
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
      <div className="zf-session-modal">
        <div className="zf-session-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div className="zf-session-modal-icon">
              <Bell size={18} />
            </div>
            <div>
              <h2>Notifications for this session</h2>
              <p>Optional — toggle phone push or Discord anytime from the header or widget.</p>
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
          <div className={`zf-session-channel-row ${ntfyOn ? 'active' : ''}`}>
            <div className="zf-session-channel-info">
              <div className="zf-session-channel-title">
                <Smartphone size={15} />
                <span>Phone Push (ntfy.sh)</span>
                <span className={`zf-mini-badge ${ntfyReady ? 'ok' : ''}`}>
                  {ntfyReady ? 'Ready' : 'Not set'}
                </span>
              </div>
              <div className="zf-session-channel-sub">
                {ntfyReady
                  ? 'Sends Match Found & inactivity alerts to your phone'
                  : 'Set up a free private topic in Setup & Alerts'}
              </div>
            </div>
            <button
              type="button"
              className={`zf-switch ${ntfyOn ? '' : 'off'}`}
              aria-pressed={ntfyOn}
              aria-label="Toggle ntfy phone push for this session"
              onClick={() => setNtfyOn((v) => !v)}
            />
          </div>

          <div className={`zf-session-channel-row ${discordOn ? 'active' : ''}`}>
            <div className="zf-session-channel-info">
              <div className="zf-session-channel-title">
                <MessageSquare size={15} />
                <span>Discord Channel Alerts</span>
                <span className={`zf-mini-badge ${discordReady ? 'ok' : ''}`}>
                  {discordReady ? 'Ready' : 'Not set'}
                </span>
              </div>
              <div className="zf-session-channel-sub">
                {discordReady
                  ? props.settings.queueAlertDiscordMention
                    ? `Posts Match Found & summaries with ping (${props.settings.queueAlertDiscordMention})`
                    : 'Posts Match Found & optional summaries to your Discord channel'
                  : 'Paste a channel webhook in Setup & Alerts to enable'}
              </div>
            </div>
            <button
              type="button"
              className={`zf-switch ${discordOn ? '' : 'off'}`}
              aria-pressed={discordOn}
              aria-label="Toggle Discord notifications for this session"
              onClick={() => setDiscordOn((v) => !v)}
            />
          </div>
        </div>

        <div className="zf-session-modal-actions">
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
            Configure
          </button>

          <div style={{ display: 'flex', gap: 8, marginLeft: 'auto', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="zf-btn"
              disabled={saving}
              onClick={() => void applyAndClose(false, false)}
            >
              <BellOff size={13} />
              Silent Session
            </button>
            <button
              type="button"
              className="zf-btn"
              disabled={saving}
              onClick={() => void applyAndClose(true, true)}
            >
              Both On
            </button>
            <button
              type="button"
              className="zf-cta"
              disabled={saving}
              onClick={() => void applyAndClose(ntfyOn, discordOn)}
            >
              {saving ? 'Saving…' : 'Save for Session'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
