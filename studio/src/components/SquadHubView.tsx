// ZeroFrame Studio: the Squad page (lazy-loaded tab; default export for React.lazy).
// Start a squad on this PC or join a friend's, share clips, and watch matches from every side.
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { ClipRecord } from '../types';
import { buildRebindLink, squadApi, subscribeSquadEvents } from '../squadApi';
import type {
  FeedItem,
  HubMember,
  MomentRequest,
  ReactionEmoji,
  ShareExpiry,
  ShareLink,
  SquadAsset,
  SquadPerson,
  SquadReviewRoom,
  SquadReviewSession,
  SquadStack,
  SquadStatusDto,
  StacksResponse,
  UploadJobStatus,
} from '../squadApi';
import { api } from '../api';
import { gameName } from '../utils/gameNames';
import { lazyPage } from '../utils/lazyPage';
import { wayfinderApi } from '../wayfinderApi';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog';
import { ClipsTab, type ClipItem } from './squad/ClipsTab';
import { InviteDialog, ShareDialog } from './squad/dialogs';
import { Away, StartOrJoin, Starting } from './squad/StartView';
import { TogetherTab, matchTitle, othersIn } from './squad/TogetherTab';
import { Avatar, Bar, Empty, Icon, SQUAD_CSS, copyText, dayAndTime, errorText, forgetSignedUrls, formatBytes, nameList, timeAgo } from './squad/ui';
import type { RunFn } from './squad/ui';

const SquadReviewRoomModal = lazyPage(() => import('./SquadReviewRoomModal'));

export interface SquadHubViewProps {
  /** Library clips for "Share a clip". Fetched from /api/clips when omitted. */
  clips?: ClipRecord[];
  defaultDisplayName?: string;
  /** App-level message line; the page shows its own otherwise. */
  onToast?: (message: string, tone?: 'info' | 'error') => void;
}

type Tab = 'clips' | 'together' | 'rooms' | 'links';
interface MadeLink { url: string; share: ShareLink }
type OpenRoom = SquadReviewSession & { shareUrl?: string };
type Ask = ConfirmRequest & { onYes: () => void };

/** Everything arrives as events; this only repairs what was missed, for example after sleep. */
const REPAIR_MS = 60_000;
/** While the squad starts, its steps are followed more closely. */
const STARTING_MS = 3000;
const LATER_KEY = 'zf.squad.later';
/** The hub reveals a room's guest link only once, so it is kept until ZeroFrame Studio closes. */
const roomLinks = new Map<string, string>();

function readLater(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(LATER_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const SENDING: MomentRequest['state'][] = ['deferred_game_active', 'queued', 'extracting', 'uploading', 'attaching'];

function jobText(j: UploadJobStatus): string {
  switch (j.state) {
    case 'queued': return 'Next in line';
    case 'deferred_game_active': return j.waitReason === 'host_game' ? 'Waits until your friend’s game is closed' : 'Waits until your game is closed';
    case 'preparing': return 'Getting the file ready';
    case 'uploading': return `Sending, ${formatBytes(j.sentBytes)} of ${formatBytes(j.totalBytes)}`;
    case 'finalizing': return 'Almost done';
    case 'done': return 'Shared';
    case 'failed': return j.error ?? 'Stopped';
  }
}

export default function SquadHubView({ clips, defaultDisplayName = '', onToast }: SquadHubViewProps) {
  const [status, setStatus] = useState<SquadStatusDto | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [tab, setTab] = useState<Tab>('clips');
  const [dialog, setDialog] = useState<'invite' | 'share' | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [another, setAnother] = useState(false);

  const [items, setItems] = useState<ClipItem[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [feedLoaded, setFeedLoaded] = useState(false);
  const [feedLoading, setFeedLoading] = useState(false);
  const [together, setTogether] = useState<StacksResponse | null>(null);
  const [rooms, setRooms] = useState<SquadReviewRoom[]>([]);
  const [links, setLinks] = useState<MadeLink[]>([]);
  const [lastSeen, setLastSeen] = useState<HubMember[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [later, setLater] = useState(readLater);
  const [room, setRoom] = useState<OpenRoom | null>(null);

  const notify = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    if (onToast) onToast(text, tone);
    else setNotice({ text, tone });
  }, [onToast]);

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

  /** Runs one action: marks it busy, takes over a returned status, shows what went wrong. */
  const run: RunFn = useCallback(async (key, fn, okMessage) => {
    const from = document.activeElement;
    setBusy(key);
    try {
      const result = await fn();
      if (result && typeof result === 'object' && 'host' in result && 'client' in result) setStatus(result as unknown as SquadStatusDto);
      if (okMessage) notify(okMessage);
      return result;
    } catch (err) {
      notify(errorText(err), 'error');
      return null;
    } finally {
      // The pressed button was switched off meanwhile and lost the focus; a dialog that opens next gives it back on closing.
      flushSync(() => setBusy(null));
      if (document.activeElement === document.body && from instanceof HTMLElement && from.isConnected) from.focus({ preventScroll: true });
    }
  }, [notify]);

  // ---------- which page ----------
  const host = status?.host;
  const client = status?.client;
  const hosting = !!host?.enabled;
  const online = client?.state === 'online' && (!hosting || host?.hubState === 'ready');
  const publicUrl = host?.tunnel.publicUrl ?? null;
  const canInvite = !!publicUrl || host?.tunnel.mode === 'off';
  // Once it ran, a short loss of the link does not throw the player out of the page.
  const wasLive = useRef(false);
  if (!hosting) wasLive.current = false;
  else if (online && (publicUrl || host?.tunnel.mode === 'off')) wasLive.current = true;
  const page = !status ? 'loading'
    : hosting ? (online && wasLive.current ? 'squad' : 'starting')
      : online ? 'squad'
        : (client?.state !== 'disconnected' || client?.hubUrl) && !another ? 'away' : 'start';
  const live = page === 'squad';
  const me = client?.memberId ?? null;
  const squadKey = live ? `${client?.hubUrl}|${me}` : null;
  const lastSquad = useRef<string | null>(null);

  // ---------- data ----------
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const loadFeed = useCallback(async (before?: string) => {
    setFeedLoading(true);
    try {
      const res = await squadApi.getFeed(before);
      const page1 = res.items.filter((i): i is ClipItem => !!i.asset);
      const oldest = res.items[res.items.length - 1]?.createdAt ?? '';
      if (before) {
        setItems((prev) => [...prev, ...page1.filter((i) => !prev.some((p) => p.id === i.id))]);
        setNextBefore(res.nextBefore);
      } else {
        // Older pages the player opened stay in place.
        const older = res.nextBefore ? itemsRef.current.filter((p) => p.createdAt < oldest) : [];
        setItems([...page1, ...older]);
        if (!older.length) setNextBefore(res.nextBefore);
        setFeedLoaded(true);
      }
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err));
    } finally {
      setFeedLoading(false);
    }
  }, []);
  const loadTogether = useCallback(async () => {
    try {
      setTogether(await squadApi.getStacks());
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, []);
  const loadRooms = useCallback(async () => {
    try {
      setRooms((await squadApi.listSquadReviews()).rooms.filter((r) => !r.revokedAt));
    } catch { /* shown empty; the next repair tries again */ }
  }, []);
  const loadLinks = useCallback(async () => {
    try {
      setLinks((await api.listSquadShareLinks()).shares);
    } catch { /* same */ }
  }, []);
  const loadMembers = useCallback(async () => {
    try {
      setLastSeen(await squadApi.listMembers());
    } catch { /* only the "last seen" text is missing */ }
  }, []);
  const loadAll = useCallback(() => {
    void loadFeed();
    void loadTogether();
    void loadRooms();
    void loadLinks();
    if (hosting) void loadMembers();
  }, [hosting, loadFeed, loadTogether, loadRooms, loadLinks, loadMembers]);

  useEffect(() => {
    setItems([]);
    setNextBefore(null);
    setFeedLoaded(false);
    setTogether(null);
    setRooms([]);
    setLinks([]);
    setLoadError(null);
    forgetSignedUrls();
    if (squadKey) {
      setAnother(false);
      // A room or dialog of the squad before does not work in this one.
      if (lastSquad.current && lastSquad.current !== squadKey) {
        setRoom(null);
        setDialog(null);
      }
      lastSquad.current = squadKey;
      loadAll();
    }
  }, [squadKey, loadAll]);

  // The first page can hold nothing but "joined" entries.
  useEffect(() => {
    if (live && !items.length && nextBefore && !feedLoading && !loadError) void loadFeed(nextBefore);
  }, [live, items.length, nextBefore, feedLoading, loadError, loadFeed]);

  // ---------- events ----------
  const liveRef = useRef(live);
  liveRef.current = live;
  const repair = useRef(loadAll);
  repair.current = loadAll;
  useEffect(() => {
    void refreshStatus();
    const waiting = new Map<() => Promise<void>, number>();
    const soon = (fn: () => Promise<void>) => {
      if (!liveRef.current || waiting.has(fn)) return;
      waiting.set(fn, window.setTimeout(() => { waiting.delete(fn); void fn(); }, 250));
    };
    const refreshSpace = async () => void (await refreshStatus());
    const off = subscribeSquadEvents((name, payload) => {
      if (name === 'squad.status') {
        if (payload && typeof payload === 'object' && 'host' in payload) setStatus(payload as SquadStatusDto);
        return;
      }
      if (name === 'squad.job') {
        const job = payload as UploadJobStatus & { removed?: boolean };
        if (!job?.jobId) return;
        if (job.removed) {
          setStatus((s) => s && { ...s, client: { ...s.client, jobs: s.client.jobs.filter((j) => j.jobId !== job.jobId) } });
          return;
        }
        setStatus((s) => s && {
          ...s,
          client: { ...s.client, jobs: s.client.jobs.some((j) => j.jobId === job.jobId) ? s.client.jobs.map((j) => (j.jobId === job.jobId ? job : j)) : [...s.client.jobs, job] },
        });
        return;
      }
      const e = payload as { t?: string; event?: string; data?: { assetId?: string; reactions?: Record<ReactionEmoji, number> } } | null;
      if (e?.t === 'requests') return soon(loadTogether);
      if (e?.event === 'feed.reaction' && e.data?.reactions) {
        const { assetId, reactions } = e.data;
        setItems((prev) => prev.map((i) => (i.asset.id === assetId ? { ...i, reactions } : i)));
        return;
      }
      if (e?.event === 'asset.ready' || e?.event === 'asset.deleted') soon(refreshSpace);
      if (e?.event === 'asset.deleted') {
        setItems((prev) => prev.filter((i) => i.asset.id !== e.data?.assetId));
        // Its rooms and browser links are gone too, and a match may have lost a view.
        soon(loadTogether);
        soon(loadRooms);
        soon(loadLinks);
        return;
      }
      if (e?.event === 'presence.updated' || e?.event === 'stack.updated' || e?.event === 'moment.requested' || e?.event === 'moment.asset_attached') return soon(loadTogether);
      if (e?.event === 'member.joined' || e?.event === 'member.revoked') {
        soon(loadTogether);
        soon(loadMembers);
        return;
      }
      if (e?.event === 'upload.status') return;
      soon(loadFeed as () => Promise<void>);
      if (e?.t === 'snapshot') soon(loadTogether);
    });
    const refresh = () => {
      if (document.visibilityState !== 'visible') return;
      void refreshStatus();
      if (liveRef.current) repair.current();
    };
    const timer = window.setInterval(refresh, REPAIR_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      off();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      for (const t of waiting.values()) window.clearTimeout(t);
    };
  }, [refreshStatus, loadFeed, loadTogether, loadRooms, loadLinks, loadMembers]);

  const following = page === 'starting' || (page === 'away' && client?.state === 'connecting');
  useEffect(() => {
    if (!following) return;
    const timer = window.setInterval(() => void refreshStatus(), STARTING_MS);
    return () => window.clearInterval(timer);
  }, [following, refreshStatus]);

  // ---------- people ----------
  const people = useMemo<SquadPerson[]>(() => {
    const list = together?.members ?? lastSeen.filter((m) => m.status === 'active').map((m) => ({ ...m, online: m.id === me }));
    return [...list].sort((a, b) => Number(b.id === me) - Number(a.id === me) || Number(b.online) - Number(a.online) || a.displayName.localeCompare(b.displayName));
  }, [together, lastSeen, me]);
  const friends = people.filter((p) => p.id !== me);
  const friendsHere = friends.filter((p) => p.online).length;
  const presenceOf = (id: string) => together?.presence.find((p) => p.memberId === id);
  const personText = (p: SquadPerson): string => {
    const now = presenceOf(p.id);
    if (p.online && (now?.state === 'in_match' || now?.state === 'in_game')) {
      return `${now.state === 'in_match' ? 'In a match' : 'Playing'}${now.game ? `, ${gameName(now.game)}` : ''}`;
    }
    if (p.id === me) return p.role === 'host' ? 'Host' : 'Online';
    if (p.online) return p.role === 'host' ? 'Host' : 'Online';
    const seen = lastSeen.find((m) => m.id === p.id)?.lastSeenAt;
    return seen ? `Last here ${timeAgo(seen)}` : 'Offline';
  };

  // ---------- actions ----------
  const later1 = (id: string) => setLater((prev) => {
    const next = [...prev, id].slice(-100);
    try {
      localStorage.setItem(LATER_KEY, JSON.stringify(next));
    } catch { /* asked again next time */ }
    return next;
  });
  const confirmStack = (s: SquadStack) =>
    void run(`confirm:${s.id}`, () => squadApi.confirmStack(s.id)).then((r) => { if (r) void loadTogether(); });
  const answer = (r: MomentRequest, a: 'send' | 'reject') =>
    void run(`answer:${r.momentId}`, () => squadApi.answerMoment(r.momentId, a), a === 'send' ? 'Your view is on its way. It waits while you play.' : undefined)
      .then((x) => { if (x) setTogether((t) => t && { ...t, requests: x.requests }); });
  const setAutoSend = (on: boolean) =>
    void run('auto-send', () => squadApi.setAutoSend(on)).then((r) => { if (r) setTogether((t) => t && { ...t, autoSend: r.autoSend }); });

  const stop = async () => {
    const fresh = await squadApi.getStatus().catch(() => null);
    const n = (fresh ?? status)?.host.friendsOnline ?? null;
    const who = n === null ? 'Friends who are here lose the connection.'
      : n === 0 ? 'No friends are here right now.'
        : n === 1 ? '1 friend is here and loses the connection.' : `${n} friends are here and lose the connection.`;
    setAsk({
      title: 'Stop your squad?',
      message: `${who} Browser links to your clips stop working until you start it again.`,
      confirmLabel: 'Stop the squad',
      danger: true,
      onYes: () => void run('host:stop', () => squadApi.stopHost(), 'The squad is stopped.'),
    });
  };
  const forget = () => void run('client:disconnect', () => squadApi.disconnectHub({ forget: true }), 'You left the squad.');
  // Somebody who was removed has nothing left to lose, so there is nothing to ask.
  const leave = () => client?.state === 'revoked' ? forget() : setAsk({
    title: 'Leave this squad?',
    message: 'You need a new invite to come back. Browser links you made keep working until they run out, and you can no longer switch them off. Switch them off first if you do not want that.',
    confirmLabel: 'Leave the squad',
    danger: true,
    onYes: forget,
  });
  const removeFriend = (p: SquadPerson) => setAsk({
    title: `Remove ${p.displayName}?`,
    message: 'They lose access to your squad at once, and the browser links they made stop working. Open invites end too, so send a new one to anyone who has not joined yet. The clips they shared stay.',
    confirmLabel: 'Remove',
    danger: true,
    onYes: () => void run(`remove:${p.id}`, () => squadApi.revokeMember(p.id), `${p.displayName} was removed.`).then((r) => {
      if (r) {
        void loadTogether();
        void loadMembers();
      }
    }),
  });
  const removeClip = (asset: SquadAsset) => setAsk({
    title: 'Remove this clip for everyone?',
    message: 'Its browser links and rooms go too. The recording in your library stays.',
    confirmLabel: 'Remove',
    danger: true,
    onYes: () => void run(`delete:${asset.id}`, () => squadApi.deletePost(asset.id), 'Removed from the squad.').then((r) => {
      if (!r) return;
      setItems((prev) => prev.filter((i) => i.asset.id !== asset.id));
      setLinks((prev) => prev.filter((l) => l.share.assetId !== asset.id));
      void loadRooms();
    }),
  });

  const copy = async (text: string, done: string) => {
    const ok = await copyText(text);
    notify(ok ? done : 'It could not be copied.', ok ? 'info' : 'error');
    return ok;
  };
  const copyNewAddress = async () => {
    if (publicUrl && (await copy(buildRebindLink(publicUrl), 'New link copied. Your friends paste it into Squad.'))) {
      void run('host:address', () => squadApi.addressCopied(publicUrl));
    }
  };
  const activeLinks = links.filter((l) => !l.share.expiresAt || Date.parse(l.share.expiresAt) > Date.now());
  const makeLink = async (assetId: string, expiry: ShareExpiry) => {
    const r = await run(`share:${assetId}`, () => squadApi.createShareLink(assetId, expiry));
    if (!r) return;
    if (r.share) setLinks((prev) => [{ url: r.url, share: r.share! }, ...prev]);
    await copy(r.url, 'Link copied. Anyone who has it can watch this clip.');
  };
  const switchOff = (l: MadeLink) =>
    void run(`link:${l.share.id}`, () => squadApi.revokeShareLink(l.share.id), 'The link no longer works.').then((r) => {
      if (r) setLinks((prev) => prev.filter((x) => x.share.id !== l.share.id));
    });

  const startRoom = async (asset: SquadAsset) => {
    const r = await run(`review:${asset.id}`, () => squadApi.createSquadReview({ assetId: asset.id, title: asset.title || undefined }));
    if (!r) return;
    roomLinks.set(r.room.id, r.shareUrl);
    setRoom(r);
    void loadRooms();
  };
  const openRoom = async (id: string) => {
    const r = await run(`review:${id}`, () => squadApi.openSquadReview(id));
    if (r) setRoom({ ...r, shareUrl: roomLinks.get(id) });
  };
  const closeRoom = async (id: string) => {
    await squadApi.revokeSquadReview(id);
    roomLinks.delete(id);
    void loadRooms();
  };

  // ---------- pieces ----------
  const tour = (
    <button
      type="button"
      className="sq-btn quiet"
      disabled={busy === 'tour'}
      title="Shows this page step by step"
      onClick={() => void run('tour', () => wayfinderApi.startTour('squad-hub-v8'))}
    >
      Tour
    </button>
  );
  const noticeLine = notice ? (
    <div className={`sq-line${notice.tone === 'error' ? ' error' : ''}`} role="status">
      <p>{notice.text}</p>
      <button type="button" className="sq-iconbtn" aria-label="Close this message" onClick={() => setNotice(null)}><Icon name="close" /></button>
    </div>
  ) : null;

  const shell = (body: ReactNode) => (
    <div className="sq">
      <style>{SQUAD_CSS}</style>
      {ask ? (
        <ConfirmDialog
          request={ask}
          onAnswer={(yes) => {
            setAsk(null);
            if (yes) ask.onYes();
          }}
        />
      ) : null}
      {body}
    </div>
  );

  if (!live || !status || !client || !host) {
    return shell(
      <div className="sq-page single sq-single">
        <div className="sq-main">
          <div className="sq-row" style={{ justifyContent: 'flex-end', marginBottom: 'clamp(0px, 5vh, 56px)' }}>{tour}</div>
          {noticeLine}
          <div data-wayfinder="squad-mode-switch">
            {!status ? (
              statusError ? (
                <Empty title="ZeroFrame does not answer" action={<button type="button" className="sq-btn" onClick={() => void refreshStatus()}>Try again</button>}>{statusError}</Empty>
              ) : <p className="sq-dim">Loading…</p>
            ) : page === 'starting' ? (
              <Starting status={status} stopping={busy === 'host:stop'} stop={() => void run('host:stop', () => squadApi.stopHost())} />
            ) : page === 'away' ? (
              <Away status={status} busy={busy} run={run} leave={leave} startOwn={() => setAnother(true)} />
            ) : (
              <>
                <StartOrJoin status={status} busy={busy} run={run} defaultName={defaultDisplayName} />
                {another ? <button type="button" className="sq-btn quiet" style={{ marginTop: 28 }} onClick={() => setAnother(false)}>Back to {client?.hubName ?? 'your squad'}</button> : null}
              </>
            )}
          </div>
        </div>
      </div>,
    );
  }

  const stacks = together?.stacks ?? [];
  const requests = together?.requests ?? [];
  const questions = requests.filter((r) => r.state === 'pending_approval' && r.requestedBy !== me);
  const ownViews = requests.filter((r) => SENDING.includes(r.state) || ((r.state === 'failed' || r.state === 'no_local_clip') && !later.includes(r.momentId)));
  const jobs = client.jobs.filter((j) => j.state !== 'done');
  const unconfirmed = stacks.find((s) => me && !s.confirmedMemberIds.includes(me) && !later.includes(s.id));
  const alone = !friends.length;
  const vaultMax = host.vaultMaxBytes || 1;
  const vaultFull = host.vaultUsedBytes / vaultMax >= 0.9;

  const TABS: Array<{ id: Tab; label: string; count: number | string; anchor?: string }> = [
    { id: 'clips', label: 'Clips', count: items.length && nextBefore ? `${items.length}+` : items.length },
    { id: 'together', label: 'Played together', count: stacks.length, anchor: 'squad-stacks-card' },
    { id: 'rooms', label: 'Watch together', count: rooms.length, anchor: 'squad-reviews-card' },
    { id: 'links', label: 'Browser links', count: activeLinks.length },
  ];

  return shell(
    <div className="sq-page">
      <div className="sq-main">
        <header className="sq-head" data-wayfinder="squad-mode-switch">
          <div className="sq-grow">
            <h2 className="sq-cut">{client.hubName ?? host.hubName ?? 'Squad'}</h2>
            <p>
              {hosting ? 'Running on your PC. ' : `You are in as ${client.displayName}. `}
              {alone ? 'Nobody has joined yet.' : friendsHere === friends.length ? (friends.length === 1 ? 'Your friend is here.' : 'All friends are here.') : `${friendsHere} of ${friends.length} friends ${friendsHere === 1 ? 'is' : 'are'} here.`}
            </p>
          </div>
          <div className="sq-row">
            {tour}
            {hosting ? (
              <button type="button" className={`sq-btn${alone ? ' main' : ''}`} data-wayfinder="squad-invite-copy" disabled={!canInvite} onClick={() => setDialog('invite')}><Icon name="plus" />Invite</button>
            ) : null}
            <button type="button" className={`sq-btn${alone && hosting ? '' : ' main'}`} data-wayfinder="squad-locker-upload" onClick={() => setDialog('share')}>Share a clip</button>
          </div>
        </header>
        <div className="sq-tabs" role="tablist" aria-label="Squad">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} data-wayfinder={t.anchor} onClick={() => { setTab(t.id); if (t.id === 'rooms') void loadRooms(); }}>
              {t.label}{t.count ? <span>{t.count}</span> : null}
            </button>
          ))}
        </div>

        {noticeLine}
        {hosting && host.addressChanged && publicUrl ? (
          <div className="sq-line">
            <p>Your squad has a new link since the restart. Send it to your friends so they can come back.</p>
            <button type="button" className="sq-btn small" onClick={() => void copyNewAddress()}>Copy the new link</button>
          </div>
        ) : null}
        {hosting && host.tunnel.mode !== 'off' && host.tunnel.state !== 'online' ? (
          <div className="sq-line">
            <p>{host.tunnel.state === 'error' ? `Friends cannot reach your squad: ${host.tunnel.lastError ?? 'the private link is down'}` : 'The link for your friends is being restored.'}</p>
          </div>
        ) : null}
        {!hosting && client.hostPlaying ? <div className="sq-line"><p>Your friend who runs this squad is playing. Uploads wait, and clips can be slow until their game is closed.</p></div> : null}
        {loadError ? (
          <div className="sq-line error" role="alert">
            <p>Some of this page could not be loaded: {loadError}</p>
            <button type="button" className="sq-btn small" onClick={loadAll}>Try again</button>
          </div>
        ) : null}
        {questions.map((q) => (
          <div key={q.momentId} className="sq-line">
            <p><b>{q.requestedByName ?? 'A friend'} would like your view{q.label ? ` of “${q.label}”` : ''}.</b> <span className="sq-dim">A short cut from your recording, without voice chat.</span></p>
            <button type="button" className="sq-btn quiet small" disabled={busy === `answer:${q.momentId}`} onClick={() => answer(q, 'reject')}>No</button>
            <button type="button" className="sq-btn small" disabled={busy === `answer:${q.momentId}`} onClick={() => answer(q, 'send')}>Send it</button>
          </div>
        ))}
        {tab === 'clips' && unconfirmed ? (
          <div className="sq-line">
            <p><b>Was that you together?</b> {[matchTitle(unconfirmed), dayAndTime(unconfirmed.startedAt)].join(', ')}, with {nameList(othersIn(unconfirmed, people, me).map((p) => p.displayName)) || 'a friend'}.</p>
            <button type="button" className="sq-btn quiet small" onClick={() => later1(unconfirmed.id)}>Not now</button>
            <button type="button" className="sq-btn small" disabled={busy === `confirm:${unconfirmed.id}`} onClick={() => confirmStack(unconfirmed)}>That was us</button>
          </div>
        ) : null}

        {tab === 'clips' ? (
          items.length ? (
            <ClipsTab
              items={items}
              nextBefore={nextBefore}
              loading={feedLoading}
              loadOlder={() => { if (nextBefore) void loadFeed(nextBefore); }}
              me={me}
              isHost={hosting}
              busy={busy}
              run={run}
              onReaction={(r: FeedItem) => setItems((prev) => prev.map((i) => (i.id === r.id ? { ...i, reactions: r.reactions, myReactions: r.myReactions } : i)))}
              onWatchTogether={(a) => void startRoom(a)}
              onLink={makeLink}
              onRemove={removeClip}
              hostPlaying={!!client.hostPlaying}
            />
          ) : !feedLoaded ? <p className="sq-dim">Loading…</p>
            : alone && hosting ? <Empty title="Your squad is running" action={<button type="button" className="sq-btn main" disabled={!canInvite} onClick={() => setDialog('invite')}>Invite friends</button>}>Send your friends an invite. They paste it into Squad in their own ZeroFrame.</Empty>
              : <Empty title="No clips yet" action={<button type="button" className="sq-btn" onClick={() => setDialog('share')}>Share a clip</button>}>Everyone in the squad can watch what you share.</Empty>
        ) : null}

        {tab === 'together' ? (
          together ? <TogetherTab data={together} me={me} busy={busy} run={run} notify={notify} confirm={confirmStack} reload={() => void loadTogether()} setAutoSend={setAutoSend} /> : <p className="sq-dim">Loading…</p>
        ) : null}

        {tab === 'rooms' ? (
          <>
            <p className="sq-lead">Everyone sees the same picture and can draw on it. Friends without ZeroFrame join with a link in their browser.</p>
            {rooms.length ? (
              <div className="sq-list">
                {rooms.map((r) => {
                  const link = roomLinks.get(r.id);
                  return (
                    <article key={r.id} className="sq-item">
                      <div><h3>{r.title || 'Room'}</h3><span className="sq-dim">Opened {timeAgo(r.createdAt)}</span></div>
                      <div className="sq-row">
                        <button
                          type="button"
                          className="sq-btn quiet small bad"
                          disabled={busy === `close:${r.id}`}
                          onClick={() => setAsk({ title: 'Close this room?', message: 'Everyone in it is out, and its link no longer works.', confirmLabel: 'Close the room', danger: true, onYes: () => void run(`close:${r.id}`, () => closeRoom(r.id)) })}
                        >
                          Close
                        </button>
                        {link ? <button type="button" className="sq-btn small" onClick={() => void copy(link, 'Link copied. Anyone who has it can join.')}>Copy the link</button> : null}
                        <button type="button" className="sq-btn small" disabled={busy === `review:${r.id}`} onClick={() => void openRoom(r.id)}>Open</button>
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : <Empty title="No room is open">Choose a clip and press Watch together.</Empty>}
          </>
        ) : null}

        {tab === 'links' ? (
          <>
            <p className="sq-lead">Links you made for people outside the squad. Anyone who has one can watch that clip, as long as {hosting ? 'your PC is on' : 'the PC of the friend who runs this squad is on'}.</p>
            {activeLinks.length ? (
              <div className="sq-list">
                {activeLinks.map((l) => (
                  <article key={l.share.id} className="sq-item">
                    <div className="sq-grow">
                      <h3 className="sq-cut">{l.share.title || 'Clip'}</h3>
                      <span className="sq-dim">{l.share.expiresAt ? `Works until ${new Date(l.share.expiresAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : 'Works until you switch it off'}</span>
                    </div>
                    <div className="sq-row">
                      <button type="button" className="sq-btn quiet small bad" disabled={busy === `link:${l.share.id}`} onClick={() => switchOff(l)}>Switch off</button>
                      <button type="button" className="sq-btn small" onClick={() => void copy(l.url, 'Link copied. Anyone who has it can watch this clip.')}>Copy</button>
                    </div>
                  </article>
                ))}
              </div>
            ) : <Empty title="No links">Choose a clip and press Get a browser link.</Empty>}
          </>
        ) : null}
      </div>

      <aside className="sq-side" aria-label="People and uploads">
        <section>
          <h3>People</h3>
          <ul>
            {people.map((p) => {
              const playing = ['in_match', 'in_game'].includes(presenceOf(p.id)?.state ?? '');
              return (
                <li key={p.id} className="sq-person">
                  <Avatar person={p} state={!p.online ? 'offline' : playing ? 'playing' : 'online'} />
                  <div className="sq-grow"><b className="sq-cut" style={{ display: 'block' }}>{p.id === me ? 'You' : p.displayName}</b><small>{personText(p)}</small></div>
                  {hosting && p.id !== me ? (
                    <button type="button" className="sq-iconbtn" title={`Remove ${p.displayName}`} aria-label={`Remove ${p.displayName}`} disabled={busy === `remove:${p.id}`} onClick={() => removeFriend(p)}><Icon name="close" /></button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
        {jobs.length || ownViews.length ? (
          <section>
            <h3>Your uploads</h3>
            {jobs.map((j) => {
              const failed = j.state === 'failed';
              return (
                <div key={j.jobId} className="sq-job">
                  <div className="sq-row">
                    <b className="sq-cut" title={j.title}>{j.title}</b>
                    <span className="sq-row" style={{ gap: 2, flex: 'none' }}>
                      {failed ? <button type="button" className="sq-btn quiet small" disabled={busy === `job:${j.jobId}`} onClick={() => void run(`job:${j.jobId}`, () => squadApi.retryJob(j.jobId)).then(() => refreshStatus())}>Try again</button> : null}
                      <button type="button" className="sq-iconbtn" title={failed ? 'Remove from the list' : 'Cancel'} aria-label={failed ? `Remove ${j.title} from the list` : `Cancel ${j.title}`} disabled={busy === `job:${j.jobId}`} onClick={() => void run(`job:${j.jobId}`, () => squadApi.removeJob(j.jobId)).then(() => refreshStatus())}><Icon name="close" /></button>
                    </span>
                  </div>
                  <Bar label={j.title} value={j.sentBytes} max={j.totalBytes} tone={failed ? 'bad' : j.state === 'uploading' ? undefined : 'quiet'} />
                  <div className={failed ? 'sq-bad' : 'sq-dim'} style={{ fontSize: 13 }}>{jobText(j)}</div>
                </div>
              );
            })}
            {ownViews.map((r) => (
              <div key={r.momentId} className="sq-job">
                <div className="sq-row">
                  <b className="sq-cut">Your view{r.label ? ` of “${r.label}”` : ''}</b>
                  {r.state === 'failed' || r.state === 'no_local_clip' ? <button type="button" className="sq-btn quiet small" disabled={busy === `answer:${r.momentId}`} onClick={() => answer(r, 'send')}>Try again</button> : null}
                  {r.state === 'failed' || r.state === 'no_local_clip' ? <button type="button" className="sq-iconbtn" title="Remove from the list" aria-label="Remove from the list" onClick={() => later1(r.momentId)}><Icon name="close" /></button> : null}
                </div>
                <div className={r.state === 'failed' ? 'sq-bad' : 'sq-dim'} style={{ fontSize: 13 }}>
                  {r.state === 'failed' ? r.error ?? 'Stopped' : r.state === 'no_local_clip' ? 'You have no recording of this moment.' : r.state === 'deferred_game_active' ? 'Waits until your game is closed' : r.state === 'uploading' || r.state === 'attaching' ? 'Sending' : 'Getting it ready'}
                </div>
              </div>
            ))}
          </section>
        ) : null}
        <div className="sq-foot">
          {hosting ? (
            <>
              <div>
                <div className="sq-row" style={{ justifyContent: 'space-between' }}><span className="sq-dim">Space for clips</span><span className="sq-dim sq-num">{formatBytes(host.vaultUsedBytes)} of {formatBytes(vaultMax)}</span></div>
                <Bar label="Space for clips" value={host.vaultUsedBytes} max={vaultMax} tone={vaultFull ? 'bad' : 'quiet'} />
                {vaultFull ? <span className="sq-dim">Almost full. The oldest clips make room for new ones.</span> : null}
              </div>
              <button type="button" className="sq-btn quiet small bad" disabled={busy === 'host:stop'} onClick={() => void stop()}>{busy === 'host:stop' ? 'Stopping…' : 'Stop the squad'}</button>
            </>
          ) : (
            <span className="sq-row">
              <button type="button" className="sq-btn quiet small" disabled={busy === 'client:disconnect'} onClick={() => void run('client:disconnect', () => squadApi.disconnectHub({ forget: false }))}>Disconnect</button>
              <button type="button" className="sq-btn quiet small bad" disabled={busy === 'client:disconnect'} onClick={leave}>Leave</button>
            </span>
          )}
        </div>
      </aside>

      {dialog === 'invite' ? <InviteDialog notify={notify} onClose={() => setDialog(null)} /> : null}
      {dialog === 'share' ? <ShareDialog clips={clips} busy={busy} run={run} onClose={() => setDialog(null)} onShared={() => { setDialog(null); void refreshStatus(); }} /> : null}
      {room ? (
        <Suspense fallback={null}>
          <SquadReviewRoomModal
            open
            roomId={room.room.id}
            title={room.room.title}
            mediaUrl={room.mediaUrl}
            wsUrl={room.wsUrl}
            authToken={room.authToken}
            displayName={room.displayName || client.displayName || 'Host'}
            isHost={room.isHost}
            shareUrl={room.shareUrl}
            initialControlMode={room.room.controlMode}
            onRevokeRoom={closeRoom}
            onClose={() => {
              setRoom(null);
              void loadRooms();
            }}
          />
        </Suspense>
      ) : null}
    </div>,
  );
}
