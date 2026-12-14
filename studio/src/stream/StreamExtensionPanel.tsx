import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Monitor, QrCode, RefreshCw, ShieldAlert, Smartphone, Sparkles, Zap } from 'lucide-react';

interface StreamMacro {
  id: string;
  name: string;
  shortLabel: string;
  description: string;
  accent: string;
}

interface StreamState {
  activeScene: 'starting' | 'live_gameplay' | 'brb' | 'ending';
  theme: 'astra_crimson' | 'obsidian_minimal' | 'cyber_mint' | 'ember_gold';
  gameTitle: string;
  wins: number;
  losses: number;
  clipsSaved: number;
  connectedClients: number;
  macros: StreamMacro[];
}

interface LanDeckStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  tokenActive: boolean;
  tokenHint: string | null;
  recommendedUrl: string | null;
  qrDataUrl: string | null;
}

/**
 * Lazy-loaded `ZeroFrame Stream` control console.
 * NEVER imported or bundled into initial Studio load while extension is OFF!
 */
export default function StreamExtensionPanel() {
  const [state, setState] = useState<StreamState | null>(null);
  const [lanDeck, setLanDeck] = useState<LanDeckStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [sRes, dRes] = await Promise.all([
        fetch('/api/stream/state').then((r) => r.json()),
        fetch('/api/stream/lan-deck/status').then((r) => r.json()),
      ]);
      if (sRes?.state) setState(sRes.state);
      if (dRes?.lanDeck) setLanDeck(dRes.lanDeck);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const post = async (url: string, body?: unknown) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  };

  const handleProvisionObsOverlay = async () => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await post('/api/stream/obs/browser-source', {
        width: 1920,
        height: 1080,
        fps: 60,
      });
      setStatusMsg(
        `OBS Browser Source "${res.sourceName}" ${res.action} in scene "${res.sceneName}" (1920×1080 transparent)!`,
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'OBS Browser Source setup failed');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLanDeck = async (nextEnabled: boolean) => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await post('/api/stream/lan-deck/toggle', { enabled: nextEnabled });
      setLanDeck(res.lanDeck);
      setStatusMsg(
        nextEnabled
          ? `Phone Deck LAN listener active on :${res.lanDeck.port} (scan QR to pair)`
          : 'Phone Deck LAN listener stopped (0 external ports open)',
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to toggle LAN Phone Deck');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 10 }}>
      {/* 1-Click OBS Transparent Browser Source Provisioning */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button
          type="button"
          className="zf-cta zf-cta-sm"
          disabled={busy}
          onClick={() => void handleProvisionObsOverlay()}
        >
          <Monitor size={12} />
          Add / Update OBS Browser Source (1920×1080)
        </button>
        <button
          type="button"
          className="zf-btn"
          onClick={() => window.open(`${window.location.origin}/?view=stream-overlay`, '_blank')}
        >
          <ExternalLink size={12} />
          Preview Overlay
        </button>
        <button
          type="button"
          className="zf-btn"
          onClick={async () => {
            await post('/api/stream/alerts', {
              type: 'clutch',
              title: 'ZEROFRAME OVERLAY TEST',
              subtitle: 'Transparent 1920×1080 Astra Broadcast Ready',
              sound: 'clutch',
            });
            setStatusMsg('Fired live test alert to OBS overlay!');
          }}
        >
          <Sparkles size={12} />
          Test Alert
        </button>
      </div>

      {statusMsg && (
        <div style={{ fontSize: 11.5, color: 'var(--mint)', lineHeight: 1.4 }}>{statusMsg}</div>
      )}

      {/* Scene & Theme Controls */}
      {state && (
        <>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <span style={{ fontSize: 11, color: 'var(--ink-muted)' }}>Scene:</span>
            {(['starting', 'live_gameplay', 'brb', 'ending'] as const).map((sc) => (
              <button
                key={sc}
                type="button"
                className={`zf-filter-chip ${state.activeScene === sc ? 'active' : ''}`}
                onClick={async () => {
                  const res = await post('/api/stream/scene', { scene: sc });
                  if (res.state) setState(res.state);
                }}
              >
                {sc === 'live_gameplay' ? 'Live' : sc.toUpperCase()}
              </button>
            ))}
            <span style={{ fontSize: 11, color: 'var(--ink-muted)', marginLeft: 6 }}>
              Score: <b style={{ color: 'var(--mint)' }}>{state.wins}W</b>–
              <b style={{ color: 'var(--accent)' }}>{state.losses}L</b>
            </span>
          </div>

          {/* Atomic Declarative Macro Pads */}
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {state.macros.map((m) => (
              <button
                key={m.id}
                type="button"
                className="zf-btn"
                title={m.description}
                onClick={async () => {
                  const res = await post(`/api/stream/macros/${encodeURIComponent(m.id)}/run`);
                  if (res.state) setState(res.state);
                  setStatusMsg(`Ran macro: ${m.name} (${res.run?.actionsExecuted ?? 0} actions)`);
                }}
              >
                <Zap size={11} />
                {m.shortLabel}
              </button>
            ))}
          </div>
        </>
      )}

      {/* Opt-In LAN Mobile Macro Deck (QR-Paired, Revocable Macro-Only Token) */}
      <div
        style={{
          padding: 10,
          borderRadius: 8,
          border: '1px solid var(--border)',
          background: 'var(--surface)',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div className="zf-setting-row">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
            <Smartphone size={13} />
            <b>Phone Deck LAN Access</b>
            <small style={{ color: 'var(--ink-dim)' }}>(macro-only · core :4410 stays loopback)</small>
          </span>
          <button
            type="button"
            className={`zf-switch ${lanDeck?.running ? '' : 'off'}`}
            aria-pressed={Boolean(lanDeck?.running)}
            disabled={busy}
            onClick={() => void handleToggleLanDeck(!lanDeck?.running)}
          />
        </div>

        {lanDeck?.running && (
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            {lanDeck.qrDataUrl && (
              <img
                src={lanDeck.qrDataUrl}
                alt="QR code for ZeroFrame Phone Deck"
                width={118}
                height={118}
                style={{ borderRadius: 8, background: '#fff', padding: 4 }}
              />
            )}
            <div style={{ flex: 1, minWidth: 180, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                <QrCode size={11} style={{ marginRight: 4, verticalAlign: 'middle' }} />
                Scan on your phone (same Wi-Fi / Tailscale) for zero-overflow 390×844 deck.
              </div>
              <div className="mono" style={{ fontSize: 10.5, color: 'var(--ink-dim)', wordBreak: 'break-all' }}>
                Token: {lanDeck.tokenHint || 'Revoked'} · Port :{lanDeck.port}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="zf-btn"
                  onClick={async () => {
                    const res = await post('/api/stream/lan-deck/rotate-token');
                    setLanDeck(res.lanDeck);
                    setStatusMsg('Rotated LAN Phone Deck pairing token (old QR invalidated).');
                  }}
                >
                  <RefreshCw size={11} />
                  Rotate QR Token
                </button>
                <button
                  type="button"
                  className="zf-btn zf-btn-danger"
                  onClick={async () => {
                    const res = await fetch('/api/stream/lan-deck/token', { method: 'DELETE' }).then((r) => r.json());
                    setLanDeck(res.lanDeck);
                    setStatusMsg('Revoked active phone deck token.');
                  }}
                >
                  <ShieldAlert size={11} />
                  Revoke Token
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
