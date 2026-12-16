// ZeroFrame Studio — Squad Hub workspace (lazy-loaded tab; default export for React.lazy).
// Host a hub over a Cloudflare tunnel, or join a friend's hub, then share clips to the
// Squad Locker Room and hand out browser share links (/s/clip/...).
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../api';
import { wayfinderApi } from '../wayfinderApi';
import type { ClipRecord } from '../types';
import {
  DEFAULT_VAULT_MAX_BYTES,
  INVITE_CODE_PATTERN,
  buildRebindLink,
  normalizeInviteCode,
  parseHubUrl,
  squadApi,
  subscribeSquadEvents,
} from '../squadApi';
import type {
  FeedItem,
  HubMember,
  InviteResult,
  ShareExpiry,
  ShareLink,
  SquadReviewRoom,
  SquadReviewSession,
  SquadStack,
  SquadStatusDto,
  UploadJobStatus,
} from '../squadApi';
import type { PovClipItem } from './SquadPovStudioModal';

// Multi-POV Studio is heavy (synced players + director tools): keep it out of the Squad chunk.
const SquadPovStudioModal = lazy(() => import('./SquadPovStudioModal'));
// VOD Review Room (synced player + telestrator + WebSocket): its own lazy chunk too.
const SquadReviewRoomModal = lazy(() => import('./SquadReviewRoomModal'));

type OpenReview = SquadReviewSession & { shareUrl?: string };
/**
 * Browser review links (`/s/review/:roomToken`) are only revealed when a room is created (the hub stores a hash),
 * so keep them for this Studio session only — never persisted.
 */
const reviewShareUrls = new Map<string, string>();

export interface SquadHubViewProps {
  /** Library clips for the "Share a Clip" picker. Fetched lazily from /api/clips when omitted. */
  clips?: ClipRecord[];
  /** Prefills the display name for hosting / joining (e.g. from settings). */
  defaultDisplayName?: string;
  /** Optional app-level toast sink; the view shows its own inline notice otherwise. */
  onToast?: (message: string, tone?: 'info' | 'error') => void;
}

type Mode = 'host' | 'join';
type Notice = { tone: 'info' | 'error'; text: string } | null;
interface CreatedLink {
  url: string;
  share?: ShareLink;
}

const POLL_MS = 5000;
const EXPIRY_OPTIONS: { value: ShareExpiry; label: string }[] = [
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: 'never', label: 'No expiry' },
];

// ---------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const v = bytes / 1024 ** i;
  return `${v >= 10 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function formatDuration(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function timeAgo(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const diff = Math.max(0, Date.now() - t) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

const HUB_STATE_LABEL: Record<SquadStatusDto['host']['hubState'], string> = {
  off: 'Off',
  starting: 'Starting…',
  ready: 'Running',
  backoff: 'Restarting…',
  failed: 'Failed',
  stopping: 'Stopping…',
};

const TUNNEL_STATE_LABEL: Record<SquadStatusDto['host']['tunnel']['state'], string> = {
  stopped: 'Tunnel off',
  installing: 'Installing cloudflared…',
  starting: 'Opening tunnel…',
  probing: 'Checking public URL…',
  online: 'Online',
  restarting: 'Reconnecting…',
  error: 'Tunnel error',
};

const CLIENT_STATE_LABEL: Record<SquadStatusDto['client']['state'], string> = {
  disconnected: 'Not connected',
  connecting: 'Connecting…',
  online: 'Connected',
  offline_retrying: 'Hub offline — retrying',
  revoked: 'Removed by host',
};

const JOB_STATE_LABEL: Record<UploadJobStatus['state'], string> = {
  queued: 'Queued',
  deferred_game_active: 'Paused while game active',
  preparing: 'Preparing…',
  uploading: 'Uploading…',
  finalizing: 'Finalizing…',
  done: 'Shared',
  failed: 'Failed',
};

// ---------------------------------------------------------------------------------------
// Scoped layout styles (component-local; reuses studio tokens + zf-* controls)
// ---------------------------------------------------------------------------------------
const SCOPED_CSS = `
.zf-squad { height: 100%; overflow-y: auto; padding: 18px 22px 32px; color: var(--ink); }
.zf-squad-inner { max-width: 980px; margin: 0 auto; }
.zf-squad-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.zf-squad-title { font-size: 18px; font-weight: 650; margin: 0; }
.zf-squad-sub { color: var(--ink-muted); font-size: 12px; margin: 4px 0 0; }
.zf-squad-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; }
@media (max-width: 900px) { .zf-squad-grid { grid-template-columns: minmax(0, 1fr); } }
.zf-squad .zf-bench-card h3 { font-size: 13px; font-weight: 650; margin: 0 0 10px; display: flex; align-items: center; gap: 8px; }
.zf-squad-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.zf-squad-col { display: flex; flex-direction: column; gap: 8px; }
.zf-squad-field { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--ink-muted); }
.zf-squad-field .zf-input { width: 100%; box-sizing: border-box; }
.zf-squad-muted { color: var(--ink-muted); font-size: 12px; }
.zf-squad-dim { color: var(--ink-dim); font-size: 11px; }
.zf-squad-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; flex: none; }
.zf-squad-url { font-family: ui-monospace, Consolas, monospace; font-size: 12px; background: var(--bg-input); border: 1px solid var(--line); border-radius: 4px; padding: 6px 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.zf-squad-code { font-family: ui-monospace, Consolas, monospace; font-size: 15px; letter-spacing: 1px; color: var(--accent); }
.zf-squad-bar { height: 6px; background: var(--surface-2); border-radius: 4px; overflow: hidden; }
.zf-squad-bar > span { display: block; height: 100%; background: var(--accent); transition: width .3s ease; }
.zf-squad-bar.paused > span { background: var(--amber); }
.zf-squad-bar.warn > span { background: var(--accent-rec); }
.zf-squad-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.zf-squad-list li { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: 1px solid var(--line); border-radius: 6px; background: var(--bg-card); }
.zf-squad-feed-item { padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg-card); display: flex; flex-direction: column; gap: 8px; }
.zf-squad-notice { margin-top: 12px; padding: 8px 10px; border-radius: 6px; font-size: 12px; border: 1px solid var(--line); background: var(--bg-card); display: flex; justify-content: space-between; gap: 8px; }
.zf-squad-notice.error { border-color: var(--line-muted-pill); color: var(--muted-pill-ink); background: var(--bg-muted-pill); }
.zf-squad-details summary { cursor: pointer; font-size: 12px; color: var(--ink-muted); user-select: none; }
.zf-squad-details[open] summary { color: var(--ink); margin-bottom: 8px; }
.zf-squad-empty { padding: 18px; text-align: center; color: var(--ink-dim); font-size: 12px; border: 1px dashed var(--line); border-radius: 8px; }
.zf-squad select.zf-input { min-width: 0; }
`;

function Dot({ color }: { color: string }) {
  return <span className="zf-squad-dot" style={{ background: color }} />;
}

function ProgressBar({ value, max, variant }: { value: number; max: number; variant?: 'paused' | 'warn' }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <div
      className={`zf-squad-bar${variant ? ` ${variant}` : ''}`}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
    >
      <span style={{ width: `${pct}%` }} />
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="zf-squad-field">
      <span>{label}</span>
      {children}
    </label>
  );
}

// ---------------------------------------------------------------------------------------
// Main view
// ---------------------------------------------------------------------------------------
export default function SquadHubView({ clips, defaultDisplayName = '', onToast }: SquadHubViewProps) {
  const [status, setStatus] = useState<SquadStatusDto | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  const notify = useCallback(
    (text: string, tone: 'info' | 'error' = 'info') => {
      if (onToast) onToast(text, tone);
      else setNotice({ tone, text });
    },
    [onToast],
  );

  const refreshStatus = useCallback(async () => {
    try {
      const s = await squadApi.getStatus();
      setStatus(s);
      setStatusError(null);
      return s;
    } catch (err) {
      setStatusError(errorText(err));
      return null;
    }
  }, []);

  /** Runs an action with a busy key; applies a returned status DTO; surfaces errors. */
  const run = useCallback(
    async <T,>(key: string, fn: () => Promise<T>, okMessage?: string): Promise<T | null> => {
      setBusy(key);
      try {
        const result = await fn();
        if (result && typeof result === 'object' && 'host' in result && 'client' in result) {
          setStatus(result as unknown as SquadStatusDto);
        }
        if (okMessage) notify(okMessage);
        return result;
      } catch (err) {
        notify(errorText(err), 'error');
        return null;
      } finally {
        setBusy(null);
      }
    },
    [notify],
  );

  // Initial load + pick a sensible default mode.
  useEffect(() => {
    void refreshStatus().then((s) => {
      if (!s) return;
      setMode((m) => m ?? (s.client.state !== 'disconnected' && !s.host.enabled ? 'join' : 'host'));
    });
  }, [refreshStatus]);

  // Live updates via SSE, plus a light poll as a fallback.
  const [feedNonce, setFeedNonce] = useState(0);
  useEffect(() => {
    const unsub = subscribeSquadEvents((name, payload) => {
      if (name === 'squad.status' && payload && typeof payload === 'object' && 'host' in payload) {
        setStatus(payload as SquadStatusDto);
      } else if (name === 'squad.feed') {
        setFeedNonce((n) => n + 1);
      } else {
        void refreshStatus();
      }
    });
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshStatus();
    }, POLL_MS);
    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, [refreshStatus]);

  const activeMode: Mode = mode ?? 'host';
  const clientOnline = status?.client.state === 'online';
  const hubOnline = clientOnline || status?.host.hubState === 'ready';

  // ---------- Phase 3: VOD review rooms ----------
  const [review, setReview] = useState<OpenReview | null>(null);
  const [reviewNonce, setReviewNonce] = useState(0);

  const startReview = useCallback(
    async (assetId: string, title?: string) => {
      const r = await run(
        `review:${assetId}`,
        () => squadApi.createSquadReview({ assetId, title }),
        'VOD review room is live — copy the browser link for your coach or squad.',
      );
      if (!r) return;
      reviewShareUrls.set(r.room.id, r.shareUrl);
      setReview(r);
      setReviewNonce((n) => n + 1);
    },
    [run],
  );

  const openReview = useCallback(
    async (roomId: string) => {
      const r = await run(`review:${roomId}`, () => squadApi.openSquadReview(roomId));
      if (r) setReview({ ...r, shareUrl: reviewShareUrls.get(roomId) });
    },
    [run],
  );

  const revokeReview = useCallback(
    async (roomId: string) => {
      const r = await run(
        `review-revoke:${roomId}`,
        () => squadApi.revokeSquadReview(roomId),
        'Review room revoked — browser guests were disconnected.',
      );
      if (!r) return;
      reviewShareUrls.delete(roomId);
      setReview((cur) => (cur?.room.id === roomId ? null : cur));
      setReviewNonce((n) => n + 1);
    },
    [run],
  );

  /** Modal's own Revoke Room button: let errors propagate so the modal shows them. */
  const revokeFromModal = useCallback(async (roomId: string) => {
    await squadApi.revokeSquadReview(roomId);
    reviewShareUrls.delete(roomId);
    setReviewNonce((n) => n + 1);
  }, []);

  return (
    <div className="zf-squad">
      <style>{SCOPED_CSS}</style>
      <div className="zf-squad-inner">
        <div className="zf-squad-head">
          <div>
            <div className="zf-squad-row" style={{ gap: 10 }}>
              <h2 className="zf-squad-title">Squad Hub</h2>
              <button
                type="button"
                className="zf-btn zf-btn-ghost"
                style={{ fontSize: 11.5, padding: '3px 10px' }}
                disabled={busy === 'wayfinder:tour'}
                title="Step-by-step spotlight tour of Squad Hub"
                onClick={() => void run('wayfinder:tour', () => wayfinderApi.startTour('squad-hub-v8'))}
              >
                {busy === 'wayfinder:tour' ? 'Starting…' : 'Guided Tour'}
              </button>
            </div>
            <p className="zf-squad-sub">Share clips with your squad over a private link — no accounts, no cloud storage.</p>
          </div>
          <div className="zf-squad-row" role="tablist" aria-label="Squad Hub mode" data-wayfinder="squad-mode-switch">
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'host'}
              className={`zf-filter-chip${activeMode === 'host' ? ' active' : ''}`}
              onClick={() => setMode('host')}
            >
              Host a Squad Hub
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'join'}
              className={`zf-filter-chip${activeMode === 'join' ? ' active' : ''}`}
              onClick={() => setMode('join')}
            >
              Join a Friend's Hub
            </button>
          </div>
        </div>

        {statusError && !status ? (
          <div className="zf-squad-notice error">
            <span>Couldn't reach the ZeroFrame controller: {statusError}</span>
            <button type="button" className="zf-btn" onClick={() => void refreshStatus()}>
              Retry
            </button>
          </div>
        ) : null}

        {notice ? (
          <div className={`zf-squad-notice${notice.tone === 'error' ? ' error' : ''}`} role="status">
            <span>{notice.text}</span>
            <button type="button" className="zf-btn-ghost zf-btn" onClick={() => setNotice(null)} aria-label="Dismiss">
              ✕
            </button>
          </div>
        ) : null}

        {!status ? (
          !statusError ? <div className="zf-bench-card zf-squad-muted">Loading Squad Hub…</div> : null
        ) : (
          <div className="zf-squad-grid">
            {activeMode === 'host' ? (
              <HostCard
                status={status}
                busy={busy}
                run={run}
                notify={notify}
                defaultDisplayName={defaultDisplayName}
              />
            ) : (
              <FriendCard
                status={status}
                busy={busy}
                run={run}
                defaultDisplayName={defaultDisplayName}
              />
            )}
            <LockerRoomFeed
              status={status}
              online={hubOnline}
              clips={clips}
              run={run}
              busy={busy}
              notify={notify}
              feedNonce={feedNonce}
              onStartReview={startReview}
            />
          </div>
        )}

        {status ? (
          <SquadStacksCard
            status={status}
            online={hubOnline}
            run={run}
            busy={busy}
            notify={notify}
            refreshNonce={feedNonce}
          />
        ) : null}

        {status ? (
          <ReviewRoomsCard
            online={hubOnline}
            busy={busy}
            notify={notify}
            refreshNonce={reviewNonce + feedNonce}
            activeRoomId={review?.room.id ?? null}
            onOpen={openReview}
            onRevoke={revokeReview}
          />
        ) : null}

        {review ? (
          <Suspense fallback={<div className="zf-squad-dim">Loading Review Room…</div>}>
            <SquadReviewRoomModal
              open
              roomId={review.room.id}
              title={review.room.title}
              mediaUrl={review.mediaUrl}
              wsUrl={review.wsUrl}
              authToken={review.authToken}
              displayName={review.displayName || status?.client.displayName || 'Host'}
              isHost={review.isHost}
              shareUrl={review.shareUrl}
              initialControlMode={review.room.controlMode}
              onRevokeRoom={revokeFromModal}
              onClose={() => {
                setReview(null);
                setReviewNonce((n) => n + 1);
              }}
            />
          </Suspense>
        ) : null}
      </div>
    </div>
  );
}

type RunFn = <T>(key: string, fn: () => Promise<T>, okMessage?: string) => Promise<T | null>;

// ---------------------------------------------------------------------------------------
// Host card
// ---------------------------------------------------------------------------------------
function HostCard({
  status,
  busy,
  run,
  notify,
  defaultDisplayName,
}: {
  status: SquadStatusDto;
  busy: string | null;
  run: RunFn;
  notify: (text: string, tone?: 'info' | 'error') => void;
  defaultDisplayName: string;
}) {
  const host = status.host;
  const tunnel = host.tunnel;
  const running = host.enabled && host.hubState !== 'off';
  const publicUrl = tunnel.state === 'online' ? tunnel.publicUrl : null;

  const [displayName, setDisplayName] = useState(defaultDisplayName);
  const [hubName, setHubName] = useState('');
  const [useNamed, setUseNamed] = useState(false);
  const [namedToken, setNamedToken] = useState('');
  const [namedPublicUrl, setNamedPublicUrl] = useState('');
  const [invite, setInvite] = useState<InviteResult | null>(null);
  const [members, setMembers] = useState<HubMember[]>([]);

  const loadMembers = useCallback(async () => {
    try {
      setMembers(await squadApi.listMembers());
    } catch {
      // hub may still be booting; the next status tick retries
    }
  }, []);

  useEffect(() => {
    if (host.hubState === 'ready') void loadMembers();
    else setMembers([]);
  }, [host.hubState, host.memberCount, loadMembers]);

  // A new tunnel URL invalidates a previously shown invite.
  const lastUrl = useRef<string | null>(publicUrl);
  useEffect(() => {
    if (lastUrl.current && publicUrl && lastUrl.current !== publicUrl) setInvite(null);
    lastUrl.current = publicUrl;
  }, [publicUrl]);

  const namedValid = !useNamed || (namedToken.trim().length > 0 && parseHubUrl(namedPublicUrl) !== null);
  const canStart = displayName.trim().length > 0 && namedValid;

  const start = () =>
    run('host:start', () =>
      squadApi.startHost({
        tunnelMode: useNamed ? 'named' : 'quick',
        displayName: displayName.trim(),
        hubName: hubName.trim() || undefined,
        namedToken: useNamed ? namedToken.trim() : undefined,
        namedPublicUrl: useNamed ? (parseHubUrl(namedPublicUrl) ?? undefined) : undefined,
      }),
    ).then((r) => {
      if (r) setNamedToken('');
    });

  const stop = () =>
    run('host:stop', () => squadApi.stopHost(), 'Squad Hub stopped.').then((r) => {
      if (r) setInvite(null);
    });

  const copyInvite = async () => {
    let current = invite;
    if (!current) {
      current = await run('host:invite', () => squadApi.createInvite({ maxUses: 5, expiresInHours: 48 }));
      if (!current) return;
      setInvite(current);
    }
    const ok = await copyText(current.code);
    notify(ok ? `Invite code ${current.code} copied — send it with your hub URL.` : 'Copy failed — select the code manually.', ok ? 'info' : 'error');
  };

  const newInvite = async () => {
    const r = await run('host:invite', () => squadApi.createInvite({ maxUses: 5, expiresInHours: 48 }));
    if (r) setInvite(r);
  };

  const copyRebind = async () => {
    if (!publicUrl) return;
    const ok = await copyText(buildRebindLink(publicUrl));
    notify(ok ? 'Rebind link copied — friends paste it to reconnect after a restart.' : 'Copy failed.', ok ? 'info' : 'error');
  };

  const copyUrl = async () => {
    if (!publicUrl) return;
    const ok = await copyText(publicUrl);
    notify(ok ? 'Hub URL copied.' : 'Copy failed.', ok ? 'info' : 'error');
  };

  const revoke = async (m: HubMember) => {
    if (!window.confirm(`Remove ${m.displayName} from your Squad Hub? Their access ends immediately.`)) return;
    const r = await run(`host:revoke:${m.id}`, () => squadApi.revokeMember(m.id), `${m.displayName} was removed.`);
    if (r) void loadMembers();
  };

  const vaultMax = host.vaultMaxBytes || DEFAULT_VAULT_MAX_BYTES;
  const vaultPct = vaultMax > 0 ? host.vaultUsedBytes / vaultMax : 0;
  const activeMembers = members.filter((m) => m.status === 'active');

  const stateColor =
    host.hubState === 'failed' || tunnel.state === 'error'
      ? 'var(--accent-rec)'
      : publicUrl
        ? 'var(--mint)'
        : running
          ? 'var(--amber)'
          : 'var(--ink-dim)';

  return (
    <section className="zf-bench-card" style={{ marginTop: 16 }} aria-label="Host a Squad Hub">
      <h3>
        <Dot color={stateColor} />
        Host a Squad Hub
        <span className="zf-squad-dim" style={{ marginLeft: 'auto', fontWeight: 500 }}>
          {running ? `${HUB_STATE_LABEL[host.hubState]} · ${TUNNEL_STATE_LABEL[tunnel.state]}` : 'Off'}
        </span>
      </h3>

      {!running ? (
        <div className="zf-squad-col">
          <p className="zf-squad-muted" style={{ margin: 0 }}>
            Your PC hosts a private hub. Friends join with a link + invite code. Clips stay on your machine.
          </p>
          <Field label="Your display name">
            <input
              className="zf-input"
              value={displayName}
              maxLength={32}
              placeholder="e.g. Tarun"
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </Field>
          <Field label="Hub name (optional)">
            <input
              className="zf-input"
              value={hubName}
              maxLength={48}
              placeholder="Friday Night Squad"
              onChange={(e) => setHubName(e.target.value)}
            />
          </Field>

          <details className="zf-squad-details" open={useNamed} onToggle={(e) => setUseNamed((e.target as HTMLDetailsElement).open)}>
            <summary>Named Tunnel (Pro) — keep the same URL across restarts</summary>
            <div className="zf-squad-col">
              <Field label="Cloudflare tunnel token">
                <input
                  className="zf-input"
                  type="password"
                  autoComplete="off"
                  value={namedToken}
                  placeholder="eyJhIjoi…"
                  onChange={(e) => setNamedToken(e.target.value)}
                />
              </Field>
              <Field label="Public hostname">
                <input
                  className="zf-input"
                  value={namedPublicUrl}
                  placeholder="https://squad.example.com"
                  onChange={(e) => setNamedPublicUrl(e.target.value)}
                />
              </Field>
              <span className="zf-squad-dim">
                Uses your own Cloudflare account and domain. You're responsible for following Cloudflare's Terms of
                Service; sharing large video over tunnels may be limited on free plans. The token is sent only to the
                local controller and is never shown again.
              </span>
            </div>
          </details>
          {!useNamed ? (
            <span className="zf-squad-dim">
              Default: Quick Tunnel — free, no account. The URL changes each time you start the hub (send friends a
              rebind link).
            </span>
          ) : null}

          <div className="zf-squad-row">
            <button type="button" className="zf-cta" data-wayfinder="squad-host-start" disabled={!canStart || busy === 'host:start'} onClick={() => void start()}>
              {busy === 'host:start' ? 'Starting…' : 'Start Squad Hub'}
            </button>
          </div>
        </div>
      ) : (
        <div className="zf-squad-col">
          <Field label="Hub URL">
            <div className="zf-squad-row" style={{ flexWrap: 'nowrap' }}>
              <span className="zf-squad-url" title={publicUrl ?? ''}>
                {publicUrl ?? (tunnel.lastError ? `Error: ${tunnel.lastError}` : TUNNEL_STATE_LABEL[tunnel.state])}
              </span>
              <button type="button" className="zf-btn" disabled={!publicUrl} onClick={() => void copyUrl()}>
                Copy
              </button>
            </div>
          </Field>

          {invite ? (
            <div className="zf-squad-row">
              <span className="zf-squad-dim">Invite code</span>
              <span className="zf-squad-code">{invite.code}</span>
              <button type="button" className="zf-btn-ghost zf-btn" disabled={busy === 'host:invite'} onClick={() => void newInvite()}>
                New code
              </button>
            </div>
          ) : null}

          <div className="zf-squad-row">
            <button
              type="button"
              className="zf-cta zf-cta-sm"
              data-wayfinder="squad-invite-copy"
              disabled={!publicUrl || busy === 'host:invite'}
              onClick={() => void copyInvite()}
            >
              {busy === 'host:invite' ? 'Creating…' : 'Copy Invite Code'}
            </button>
            <button type="button" className="zf-btn" disabled={!publicUrl} onClick={() => void copyRebind()}>
              Copy Rebind Link
            </button>
            <button
              type="button"
              className="zf-btn zf-btn-danger"
              style={{ marginLeft: 'auto' }}
              disabled={busy === 'host:stop'}
              onClick={() => void stop()}
            >
              {busy === 'host:stop' ? 'Stopping…' : 'Stop Hub'}
            </button>
          </div>

          <div>
            <div className="zf-squad-row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <span className="zf-squad-muted">Members ({activeMembers.length})</span>
            </div>
            {activeMembers.length === 0 ? (
              <div className="zf-squad-empty">No one has joined yet. Copy an invite code and send it with the hub URL.</div>
            ) : (
              <ul className="zf-squad-list">
                {activeMembers.map((m) => (
                  <li key={m.id}>
                    <Dot color={m.colorHex} />
                    <span style={{ fontSize: 12, fontWeight: 600 }}>{m.displayName}</span>
                    <span className="zf-squad-dim">
                      {m.role === 'host' ? 'Host (you)' : m.lastSeenAt ? `seen ${timeAgo(m.lastSeenAt)}` : 'joined'}
                    </span>
                    {m.role !== 'host' ? (
                      <button
                        type="button"
                        className="zf-btn zf-btn-danger zf-cta-sm"
                        style={{ marginLeft: 'auto' }}
                        disabled={busy === `host:revoke:${m.id}`}
                        onClick={() => void revoke(m)}
                      >
                        Revoke
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <div className="zf-squad-row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <span className="zf-squad-muted">Squad Vault</span>
              <span className="zf-squad-dim">
                {formatBytes(host.vaultUsedBytes)} of {formatBytes(vaultMax)}
              </span>
            </div>
            <ProgressBar value={host.vaultUsedBytes} max={vaultMax} variant={vaultPct >= 0.9 ? 'warn' : undefined} />
            {vaultPct >= 0.9 ? (
              <span className="zf-squad-dim">Almost full: the oldest unpinned clips are removed first.</span>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------------------
// Friend card
// ---------------------------------------------------------------------------------------
function FriendCard({
  status,
  busy,
  run,
  defaultDisplayName,
}: {
  status: SquadStatusDto;
  busy: string | null;
  run: RunFn;
  defaultDisplayName: string;
}) {
  const client = status.client;
  const connected = client.state !== 'disconnected';

  const [hubUrl, setHubUrl] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [displayName, setDisplayName] = useState(client.displayName ?? defaultDisplayName);
  const [rebindLink, setRebindLink] = useState('');

  const parsedHub = parseHubUrl(hubUrl);
  const code = normalizeInviteCode(inviteCode);
  const codeValid = INVITE_CODE_PATTERN.test(code);
  const canJoin = parsedHub !== null && codeValid && displayName.trim().length > 0;
  const parsedRebind = parseHubUrl(rebindLink);

  const join = () =>
    run(
      'client:join',
      () => squadApi.joinHub({ hubUrl: parsedHub ?? '', inviteCode: code, displayName: displayName.trim() }),
      'Joined the Squad Hub.',
    ).then((r) => {
      if (r) setInviteCode('');
    });

  const rebind = () =>
    run('client:rebind', () => squadApi.rebindHub(parsedRebind ?? ''), 'Reconnected to the new hub address.').then((r) => {
      if (r) setRebindLink('');
    });

  const disconnect = (forget: boolean) => {
    if (forget && !window.confirm('Leave this Squad Hub? You will need a new invite code to rejoin.')) return;
    void run('client:disconnect', () => squadApi.disconnectHub({ forget }), forget ? 'Left the Squad Hub.' : 'Disconnected.');
  };

  const stateColor =
    client.state === 'online'
      ? 'var(--mint)'
      : client.state === 'revoked'
        ? 'var(--accent-rec)'
        : client.state === 'disconnected'
          ? 'var(--ink-dim)'
          : 'var(--amber)';

  const activeJobs = client.jobs.filter((j) => j.state !== 'done');

  const rebindForm = (
    <div className="zf-squad-col">
      <Field label="Host restarted? Paste their Rebind Link">
        <div className="zf-squad-row" style={{ flexWrap: 'nowrap' }}>
          <input
            className="zf-input"
            value={rebindLink}
            placeholder="https://new-address.trycloudflare.com/?zf=rebind"
            onChange={(e) => setRebindLink(e.target.value)}
          />
          <button
            type="button"
            className="zf-btn"
            disabled={!parsedRebind || busy === 'client:rebind'}
            onClick={() => void rebind()}
          >
            {busy === 'client:rebind' ? 'Verifying…' : 'Rebind'}
          </button>
        </div>
      </Field>
      <span className="zf-squad-dim">The new address is verified against the host's identity before anything is sent.</span>
    </div>
  );

  return (
    <section className="zf-bench-card" style={{ marginTop: 16 }} aria-label="Join a Friend's Hub">
      <h3>
        <Dot color={stateColor} />
        Join a Friend's Hub
        <span className="zf-squad-dim" style={{ marginLeft: 'auto', fontWeight: 500 }}>
          {CLIENT_STATE_LABEL[client.state]}
        </span>
      </h3>

      {!connected ? (
        <div className="zf-squad-col">
          <Field label="Friend's Hub URL">
            <input
              className="zf-input"
              value={hubUrl}
              placeholder="https://something.trycloudflare.com"
              onChange={(e) => setHubUrl(e.target.value)}
            />
          </Field>
          <Field label="Invite code">
            <input
              className="zf-input"
              value={inviteCode}
              placeholder="ZF-XXXX-XXXX"
              maxLength={16}
              style={{ fontFamily: 'ui-monospace, Consolas, monospace', letterSpacing: 1 }}
              onChange={(e) => setInviteCode(e.target.value)}
            />
          </Field>
          {inviteCode && !codeValid ? <span className="zf-squad-dim">Codes look like ZF-AB12-CD34.</span> : null}
          <Field label="Your display name">
            <input
              className="zf-input"
              value={displayName}
              maxLength={32}
              placeholder="What your squad sees"
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </Field>
          <div className="zf-squad-row">
            <button type="button" className="zf-cta" disabled={!canJoin || busy === 'client:join'} onClick={() => void join()}>
              {busy === 'client:join' ? 'Joining…' : 'Join Hub'}
            </button>
          </div>
        </div>
      ) : (
        <div className="zf-squad-col">
          <div className="zf-squad-row">
            <span style={{ fontSize: 13, fontWeight: 600 }}>{client.hubName ?? 'Squad Hub'}</span>
            {client.displayName ? <span className="zf-squad-dim">as {client.displayName}</span> : null}
          </div>
          {client.hubUrl ? (
            <span className="zf-squad-url" title={client.hubUrl}>
              {client.hubUrl}
            </span>
          ) : null}

          {client.state === 'revoked' ? (
            <span className="zf-squad-muted">The host removed you from this hub. Ask for a new invite code to rejoin.</span>
          ) : null}
          {client.state === 'offline_retrying' ? rebindForm : null}

          {activeJobs.length > 0 ? (
            <div className="zf-squad-col">
              <span className="zf-squad-muted">Uploads</span>
              {activeJobs.map((j) => (
                <UploadJobRow key={j.jobId} job={j} />
              ))}
            </div>
          ) : null}

          <div className="zf-squad-row">
            {client.state === 'revoked' ? (
              <button type="button" className="zf-btn" disabled={busy === 'client:disconnect'} onClick={() => disconnect(true)}>
                Forget this hub
              </button>
            ) : (
              <>
                <button type="button" className="zf-btn" disabled={busy === 'client:disconnect'} onClick={() => disconnect(false)}>
                  Disconnect
                </button>
                <button
                  type="button"
                  className="zf-btn zf-btn-danger"
                  disabled={busy === 'client:disconnect'}
                  onClick={() => disconnect(true)}
                >
                  Leave hub
                </button>
              </>
            )}
          </div>
          {client.state === 'online' ? (
            <details className="zf-squad-details">
              <summary>Host changed address?</summary>
              {rebindForm}
            </details>
          ) : null}
        </div>
      )}
    </section>
  );
}

function UploadJobRow({ job }: { job: UploadJobStatus }) {
  const paused = job.state === 'deferred_game_active';
  const failed = job.state === 'failed';
  return (
    <div className="zf-squad-col" style={{ gap: 4 }}>
      <div className="zf-squad-row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
        <span style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{job.title}</span>
        <span className="zf-squad-dim" style={failed ? { color: 'var(--accent-rec)' } : undefined}>
          {failed && job.error ? job.error : JOB_STATE_LABEL[job.state]}
          {job.state === 'uploading' && job.totalBytes > 0
            ? ` ${formatBytes(job.sentBytes)} / ${formatBytes(job.totalBytes)}`
            : ''}
        </span>
      </div>
      <ProgressBar
        value={job.sentBytes}
        max={job.totalBytes}
        variant={paused ? 'paused' : failed ? 'warn' : undefined}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Squad Locker Room feed
// ---------------------------------------------------------------------------------------
function LockerRoomFeed({
  status,
  online,
  clips,
  run,
  busy,
  notify,
  feedNonce,
  onStartReview,
}: {
  status: SquadStatusDto;
  online: boolean;
  clips?: ClipRecord[];
  run: RunFn;
  busy: string | null;
  notify: (text: string, tone?: 'info' | 'error') => void;
  feedNonce: number;
  /** Phase 3: create a frame-synced VOD review room for this hub asset and open it. */
  onStartReview?: (assetId: string, title?: string) => void | Promise<void>;
}) {
  const [items, setItems] = useState<FeedItem[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [links, setLinks] = useState<Record<string, CreatedLink>>({});
  const [expiry, setExpiry] = useState<ShareExpiry>('7d');
  const [pickerOpen, setPickerOpen] = useState(false);

  const loadFeed = useCallback(
    async (before?: string | null) => {
      setLoading(true);
      try {
        const res = await squadApi.getFeed(before);
        setItems((prev) => (before ? [...prev, ...res.items.filter((i) => !prev.some((p) => p.id === i.id))] : res.items));
        setNextBefore(res.nextBefore);
        setFeedError(null);
      } catch (err) {
        setFeedError(errorText(err));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (online) void loadFeed();
    else setItems([]);
  }, [online, feedNonce, loadFeed]);

  // Refresh once an upload finishes.
  const doneCount = status.client.jobs.filter((j) => j.state === 'done').length;
  useEffect(() => {
    if (online && doneCount > 0) void loadFeed();
  }, [doneCount, online, loadFeed]);

  const ensureLink = async (assetId: string): Promise<CreatedLink | null> => {
    const existing = links[assetId];
    if (existing) return existing;
    const r = await run(`share:${assetId}`, () => squadApi.createShareLink(assetId, expiry));
    if (!r) return null;
    const created: CreatedLink = { url: r.url, share: r.share };
    setLinks((prev) => ({ ...prev, [assetId]: created }));
    return created;
  };

  const copyLink = async (assetId: string) => {
    const l = await ensureLink(assetId);
    if (!l) return;
    const ok = await copyText(l.url);
    notify(ok ? 'Browser share link copied — anyone with it can watch this clip.' : 'Copy failed.', ok ? 'info' : 'error');
  };

  const openLink = async (assetId: string) => {
    const l = await ensureLink(assetId);
    if (l) openExternal(l.url);
  };

  const revokeLink = async (assetId: string) => {
    const l = links[assetId];
    if (!l?.share) return;
    const shareId = l.share.id;
    const r = await run(`share:${assetId}`, () => squadApi.revokeShareLink(shareId), 'Share link revoked.');
    if (r) {
      setLinks((prev) => {
        const next = { ...prev };
        delete next[assetId];
        return next;
      });
    }
  };

  const clipItems = items.filter((i) => i.asset);

  return (
    <section className="zf-bench-card" style={{ marginTop: 16 }} aria-label="Squad Locker Room">
      <h3>
        Squad Locker Room
        <span className="zf-squad-row" style={{ marginLeft: 'auto', gap: 6 }}>
          <button
            type="button"
            className="zf-cta zf-cta-sm"
            data-wayfinder="squad-locker-upload"
            disabled={!online}
            onClick={() => setPickerOpen((o) => !o)}
            aria-expanded={pickerOpen}
          >
            {pickerOpen ? 'Close' : 'Share a Clip'}
          </button>
        </span>
      </h3>

      {!online ? (
        <div className="zf-squad-empty">Start or join a Squad Hub to see clips your squad shares.</div>
      ) : (
        <div className="zf-squad-col">
          {pickerOpen ? (
            <ClipPicker
              clips={clips}
              busy={busy}
              run={run}
              onShared={() => setPickerOpen(false)}
            />
          ) : null}

          <div className="zf-squad-row">
            <span className="zf-squad-dim">Browser links expire:</span>
            {EXPIRY_OPTIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                className={`zf-filter-chip${expiry === o.value ? ' active' : ''}`}
                onClick={() => setExpiry(o.value)}
              >
                {o.label}
              </button>
            ))}
          </div>

          {feedError ? (
            <div className="zf-squad-notice error" style={{ marginTop: 0 }}>
              <span>{feedError}</span>
              <button type="button" className="zf-btn" onClick={() => void loadFeed()}>
                Retry
              </button>
            </div>
          ) : null}

          {clipItems.length === 0 && !loading && !feedError ? (
            <div className="zf-squad-empty">No clips yet. Hit "Share a Clip" to post your best play.</div>
          ) : null}

          {clipItems.map((item) => {
            const asset = item.asset!;
            const link = links[asset.id];
            const linkBusy = busy === `share:${asset.id}`;
            return (
              <article key={item.id} className="zf-squad-feed-item">
                <div className="zf-squad-row" style={{ flexWrap: 'nowrap' }}>
                  <Dot color={item.actor.colorHex} />
                  <span style={{ fontSize: 12, fontWeight: 600 }}>{item.actor.displayName}</span>
                  <span className="zf-squad-dim">{timeAgo(item.createdAt)}</span>
                  <span className="zf-squad-dim" style={{ marginLeft: 'auto' }}>
                    {[formatDuration(asset.durationSec), formatBytes(asset.sizeBytes)].filter(Boolean).join(' · ')}
                  </span>
                </div>
                <div style={{ fontSize: 13, fontWeight: 550 }}>{asset.title || 'Untitled clip'}</div>
                {link ? (
                  <span className="zf-squad-url" title={link.url}>
                    {link.url}
                  </span>
                ) : null}
                <div className="zf-squad-row">
                  <button type="button" className="zf-btn" disabled={linkBusy} onClick={() => void copyLink(asset.id)}>
                    {linkBusy && !link ? 'Creating…' : 'Copy Browser Share Link'}
                  </button>
                  <button type="button" className="zf-btn" disabled={linkBusy} onClick={() => void openLink(asset.id)}>
                    Open in Browser
                  </button>
                  {onStartReview ? (
                    <button
                      type="button"
                      className="zf-btn"
                      disabled={busy === `review:${asset.id}`}
                      onClick={() => void onStartReview(asset.id, asset.title || undefined)}
                      title="Frame-synced review with a shared telestrator — guests join from a browser link"
                    >
                      {busy === `review:${asset.id}` ? 'Starting…' : 'Start VOD Review'}
                    </button>
                  ) : null}
                  {link?.share ? (
                    <button
                      type="button"
                      className="zf-btn-ghost zf-btn"
                      disabled={linkBusy}
                      onClick={() => void revokeLink(asset.id)}
                    >
                      Revoke link
                    </button>
                  ) : null}
                </div>
              </article>
            );
          })}

          {nextBefore ? (
            <button type="button" className="zf-btn" disabled={loading} onClick={() => void loadFeed(nextBefore)}>
              {loading ? 'Loading…' : 'Load older clips'}
            </button>
          ) : loading && clipItems.length === 0 ? (
            <span className="zf-squad-dim">Loading feed…</span>
          ) : null}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------------------
// Phase 3: VOD Review Rooms
// ---------------------------------------------------------------------------------------
function ReviewRoomsCard({
  online,
  busy,
  notify,
  refreshNonce,
  activeRoomId,
  onOpen,
  onRevoke,
}: {
  online: boolean;
  busy: string | null;
  notify: (text: string, tone?: 'info' | 'error') => void;
  refreshNonce: number;
  activeRoomId: string | null;
  onOpen: (roomId: string) => void | Promise<void>;
  onRevoke: (roomId: string) => void | Promise<void>;
}) {
  const [rooms, setRooms] = useState<SquadReviewRoom[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [armed, setArmed] = useState<string | null>(null);

  const load = useCallback(async (allowRetry = true) => {
    setLoading(true);
    try {
      const res = await squadApi.listSquadReviews();
      setRooms(res.rooms.filter((r) => !r.revokedAt));
      setLoadError(null);
    } catch (err) {
      const msg = errorText(err);
      if (allowRetry && /not connected/i.test(msg)) {
        window.setTimeout(() => { void load(false); }, 1200);
        return;
      }
      setLoadError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (online) void load(true);
    else {
      setRooms([]);
      setLoadError(null);
    }
  }, [online, refreshNonce, load]);

  const copyLink = async (roomId: string) => {
    const url = reviewShareUrls.get(roomId);
    if (!url) return;
    const ok = await copyText(url);
    notify(ok ? 'Browser review link copied — anyone with it can join this room.' : 'Copy failed.', ok ? 'info' : 'error');
  };

  return (
    <section className="zf-bench-card" style={{ marginTop: 16 }} aria-label="VOD Review Rooms" data-wayfinder="squad-reviews-card">
      <h3>
        VOD Review Rooms
        <span className="zf-squad-row" style={{ marginLeft: 'auto', gap: 6 }}>
          <button type="button" className="zf-btn" disabled={!online || loading} onClick={() => void load()}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </span>
      </h3>
      {!online ? (
        <div className="zf-squad-empty">Start or join a Squad Hub to review VODs together.</div>
      ) : (
        <div className="zf-squad-col">
          <span className="zf-squad-dim">
            Frame-synced playback, a shared telestrator and coach tags. Use "Start VOD Review" on any Locker Room clip.
          </span>
          {loadError ? (
            <div className="zf-squad-notice error" style={{ marginTop: 0 }}>
              <span>{loadError}</span>
              <button type="button" className="zf-btn" onClick={() => void load()}>
                Retry
              </button>
            </div>
          ) : null}
          {rooms.length === 0 && !loading && !loadError ? (
            <div className="zf-squad-empty">No active review rooms.</div>
          ) : null}
          {rooms.map((room) => {
            const link = reviewShareUrls.get(room.id);
            const openBusy = busy === `review:${room.id}`;
            const revokeBusy = busy === `review-revoke:${room.id}`;
            return (
              <article key={room.id} className="zf-squad-feed-item">
                <div className="zf-squad-row" style={{ flexWrap: 'nowrap' }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>{room.title || 'Untitled review'}</span>
                  {activeRoomId === room.id ? <span className="zf-squad-dim">· open</span> : null}
                  <span className="zf-squad-dim" style={{ marginLeft: 'auto' }}>
                    {room.controlMode === 'host_leads' ? 'Host leads' : 'Shared control'} · {timeAgo(room.createdAt)}
                  </span>
                </div>
                {link ? (
                  <span className="zf-squad-url" title={link}>
                    {link}
                  </span>
                ) : null}
                <div className="zf-squad-row">
                  <button type="button" className="zf-cta zf-cta-sm" disabled={openBusy} onClick={() => void onOpen(room.id)}>
                    {openBusy ? 'Opening…' : 'Open Review Room'}
                  </button>
                  <button
                    type="button"
                    className="zf-btn"
                    disabled={!link}
                    onClick={() => void copyLink(room.id)}
                    title={link ? link : 'The browser link is only shown to the session that created the room'}
                  >
                    Copy Browser Link
                  </button>
                  <button
                    type="button"
                    className="zf-btn-ghost zf-btn"
                    disabled={revokeBusy}
                    onClick={() => {
                      if (armed !== room.id) {
                        setArmed(room.id);
                        return;
                      }
                      setArmed(null);
                      void onRevoke(room.id);
                    }}
                    onBlur={() => setArmed((a) => (a === room.id ? null : a))}
                  >
                    {revokeBusy ? 'Revoking…' : armed === room.id ? 'Confirm Revoke' : 'Revoke Room'}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function ClipPicker({
  clips,
  busy,
  run,
  onShared,
}: {
  clips?: ClipRecord[];
  busy: string | null;
  run: RunFn;
  onShared: () => void;
}) {
  const [fetched, setFetched] = useState<ClipRecord[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [clipId, setClipId] = useState('');
  const [title, setTitle] = useState('');
  const [includeDiscordAudio, setIncludeDiscordAudio] = useState(false);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (clips) return;
    let cancelled = false;
    api
      .getClips({ limit: 100 })
      .then((r) => {
        if (!cancelled) setFetched(r.clips);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, [clips]);

  const library = clips ?? fetched;
  const filtered = useMemo(() => {
    const list = (library ?? []).filter((c) => c.media_available !== false && c.media_state !== 'missing');
    const q = query.trim().toLowerCase();
    return (q ? list.filter((c) => c.title.toLowerCase().includes(q)) : list).slice(0, 100);
  }, [library, query]);

  const selected = filtered.find((c) => c.id === clipId) ?? (library ?? []).find((c) => c.id === clipId) ?? null;

  const share = async () => {
    if (!selected) return;
    const r = await run(
      'share:clip',
      () =>
        squadApi.shareClip({
          clipId: selected.id,
          title: title.trim() || selected.title,
          includeDiscordAudio,
        }),
      'Clip queued — it uploads in the background and pauses while you are in game.',
    );
    if (r) onShared();
  };

  return (
    <div className="zf-squad-col" style={{ padding: 10, border: '1px solid var(--line)', borderRadius: 8, background: 'var(--bg-card)' }}>
      {loadError ? <span className="zf-squad-dim">Couldn't load your library: {loadError}</span> : null}
      {!library && !loadError ? <span className="zf-squad-dim">Loading your clips…</span> : null}
      {library ? (
        <>
          <input
            className="zf-input"
            value={query}
            placeholder="Search your clips"
            onChange={(e) => setQuery(e.target.value)}
          />
          <select
            className="zf-input"
            size={Math.min(6, Math.max(2, filtered.length))}
            value={clipId}
            onChange={(e) => {
              setClipId(e.target.value);
              setTitle('');
            }}
            aria-label="Choose a clip"
          >
            {filtered.length === 0 ? <option disabled>No clips found</option> : null}
            {filtered.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title || 'Untitled'} — {formatDuration(c.duration_sec) || '?'} · {formatBytes(c.size_bytes)}
              </option>
            ))}
          </select>
          {selected ? (
            <>
              <Field label="Title for your squad">
                <input
                  className="zf-input"
                  value={title}
                  maxLength={80}
                  placeholder={selected.title}
                  onChange={(e) => setTitle(e.target.value)}
                />
              </Field>
              <div className="zf-squad-row">
                <button
                  type="button"
                  className={`zf-switch${includeDiscordAudio ? '' : ' off'}`}
                  role="switch"
                  aria-checked={includeDiscordAudio}
                  aria-label="Include Discord voice audio"
                  onClick={() => setIncludeDiscordAudio((v) => !v)}
                />
                <span className="zf-squad-muted">Include Discord voice audio</span>
              </div>
            </>
          ) : null}
          <div className="zf-squad-row">
            <button
              type="button"
              className="zf-cta zf-cta-sm"
              disabled={!selected || busy === 'share:clip'}
              onClick={() => void share()}
            >
              {busy === 'share:clip' ? 'Queuing…' : 'Share to Squad'}
            </button>
            <span className="zf-squad-dim">MP4 clips up to 1 GB and 10 minutes.</span>
          </div>
        </>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Squad Stacks (Phase 2): confirm party → pull squad POVs → Multi-POV Studio
// ---------------------------------------------------------------------------------------
interface StudioState {
  title: string;
  momentId: string;
  povs: PovClipItem[];
}

function SquadStacksCard({
  status,
  online,
  run,
  busy,
  notify,
  refreshNonce,
}: {
  status: SquadStatusDto;
  online: boolean;
  run: RunFn;
  busy: string | null;
  notify: (text: string, tone?: 'info' | 'error') => void;
  refreshNonce: number;
}) {
  const [stacks, setStacks] = useState<SquadStack[]>([]);
  const [stacksError, setStacksError] = useState<string | null>(null);
  /** Most recent moment pulled per stack (squadMatchId → momentId). */
  const [moments, setMoments] = useState<Record<string, string>>({});
  const [studio, setStudio] = useState<StudioState | null>(null);
  const myId = status.client.memberId;

  const loadStacks = useCallback(async () => {
    try {
      const res = await squadApi.getStacks();
      setStacks(res.stacks.filter((s) => !s.endedAt));
      setStacksError(null);
    } catch (err) {
      setStacksError(errorText(err));
    }
  }, []);

  useEffect(() => {
    if (!online) {
      setStacks([]);
      return;
    }
    void loadStacks();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadStacks();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [online, refreshNonce, loadStacks]);

  const confirm = async (s: SquadStack) => {
    const r = await run(`stack:confirm:${s.id}`, () => squadApi.confirmStack(s.id), 'Party confirmed.');
    if (r) setStacks((prev) => prev.map((x) => (x.id === r.id ? r : x)));
  };

  const pull = async (s: SquadStack) => {
    const r = await run(
      `stack:pull:${s.id}`,
      () => squadApi.createMoment({ squadMatchId: s.id, label: `${s.game}${s.mapName ? ` · ${s.mapName}` : ''}` }),
      'Squad POVs requested — friends upload their clips when they are idle.',
    );
    if (r) setMoments((prev) => ({ ...prev, [s.id]: r.id }));
  };

  const openStudio = async (s: SquadStack) => {
    const momentId = moments[s.id];
    if (!momentId) return;
    const r = await run(`stack:studio:${s.id}`, async () => {
      const detail = await squadApi.getMoment(momentId);
      const povs: PovClipItem[] = [];
      for (const [i, a] of detail.assets.slice(0, 4).entries()) {
        const signed = await squadApi.signAsset(a.id);
        povs.push({
          assetId: a.id,
          memberName: a.uploaderId === myId ? 'You' : a.title || `POV ${i + 1}`,
          streamUrl: signed.streamUrl,
          durationSec: a.durationSec ?? 0,
          syncOffsetMs: a.syncOffsetMs,
        });
      }
      return { detail, povs };
    });
    if (!r) return;
    if (r.povs.length === 0) {
      notify('No POVs have arrived for this moment yet — try again in a minute.', 'info');
      return;
    }
    setStudio({ title: r.detail.moment.label || `${s.game} squad moment`, momentId, povs: r.povs });
  };

  const exportQuad = async (opts: { preset: '1080p' | 'discord_10mb'; offsetsMs: Record<string, number>; mutedIds: string[] }) => {
    if (!studio) return;
    const out = await squadApi.exportQuadGrid({
      preset: opts.preset,
      title: studio.title,
      povs: studio.povs.map((p) => ({
        assetId: p.assetId,
        label: p.memberName,
        syncOffsetMs: opts.offsetsMs[p.assetId] ?? 0,
        muted: opts.mutedIds.includes(p.assetId),
      })),
    });
    notify(`Quad grid saved: ${out.outputPath}`);
  };

  const exportDirector = async (opts: {
    format: '16x9' | '9x16' | 'discord_10mb';
    cuts: Array<{ assetId: string; startSec: number; endSec: number; label: string }>;
  }) => {
    if (!studio) return;
    const out = await squadApi.exportDirectorCut({ format: opts.format, cuts: opts.cuts, title: studio.title });
    notify(`Director reel saved: ${out.outputPath}`);
  };

  if (!online) return null;

  return (
    <section className="zf-bench-card" style={{ marginTop: 16 }} aria-label="Squad Stacks" data-wayfinder="squad-stacks-card">
      <h3>
        Squad Stacks
        <span className="zf-squad-dim" style={{ marginLeft: 'auto', fontWeight: 500 }}>
          {stacks.length ? `${stacks.length} active` : 'None active'}
        </span>
      </h3>
      {stacksError ? <span className="zf-squad-dim">Couldn't load stacks: {stacksError}</span> : null}
      {stacks.length === 0 && !stacksError ? (
        <div className="zf-squad-empty">
          When you and your friends queue into the same match, your stack shows up here.
        </div>
      ) : (
        <ul className="zf-squad-list">
          {stacks.map((s) => {
            const iConfirmed = !!myId && s.confirmedMemberIds.includes(myId);
            const momentId = moments[s.id];
            return (
              <li key={s.id} style={{ flexWrap: 'wrap' }}>
                <Dot color={s.verified ? 'var(--mint)' : 'var(--amber)'} />
                <span style={{ fontSize: 12, fontWeight: 600 }}>
                  {s.game}
                  {s.mapName ? ` · ${s.mapName}` : ''}
                </span>
                <span className="zf-squad-dim">
                  {s.participants.length} players · {s.label} · started {timeAgo(s.startedAt)}
                </span>
                <span className="zf-squad-row" style={{ marginLeft: 'auto', gap: 6 }}>
                  {!s.verified ? (
                    <button
                      type="button"
                      className="zf-cta zf-cta-sm"
                      disabled={iConfirmed || busy === `stack:confirm:${s.id}`}
                      onClick={() => void confirm(s)}
                    >
                      {iConfirmed ? 'Waiting for squad…' : busy === `stack:confirm:${s.id}` ? 'Confirming…' : 'Confirm Party'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="zf-cta zf-cta-sm"
                      disabled={busy === `stack:pull:${s.id}`}
                      onClick={() => void pull(s)}
                    >
                      {busy === `stack:pull:${s.id}` ? 'Requesting…' : 'Pull Squad POVs'}
                    </button>
                  )}
                  {s.verified && momentId ? (
                    <button
                      type="button"
                      className="zf-btn"
                      disabled={busy === `stack:studio:${s.id}`}
                      onClick={() => void openStudio(s)}
                    >
                      {busy === `stack:studio:${s.id}` ? 'Loading POVs…' : 'Open Multi-POV Studio'}
                    </button>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {studio ? (
        <Suspense fallback={<div className="zf-squad-dim">Loading Multi-POV Studio…</div>}>
          <SquadPovStudioModal
            open
            title={studio.title}
            povs={studio.povs}
            onClose={() => setStudio(null)}
            onExportQuad={exportQuad}
            onExportDirector={exportDirector}
          />
        </Suspense>
      ) : null}
    </section>
  );
}