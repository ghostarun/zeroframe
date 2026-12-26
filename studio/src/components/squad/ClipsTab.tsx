// Squad clips: one player, reactions and actions beside it, everything else on a shelf below.
import { useEffect, useRef, useState } from 'react';
import { squadApi } from '../../squadApi';
import type { FeedItem, ReactionEmoji, ShareExpiry, SquadAsset } from '../../squadApi';
import { AssetThumb, Avatar, Icon, formatBytes, formatDuration, signedUrls, timeAgo } from './ui';
import type { RunFn } from './ui';

export type ClipItem = FeedItem & { asset: SquadAsset };

const REACTIONS: Array<{ id: ReactionEmoji; label: string }> = [
  { id: 'fire', label: 'Fire' },
  { id: 'skull', label: 'Skull' },
  { id: 'laugh', label: 'Laugh' },
  { id: 'trophy', label: 'Trophy' },
];
const EXPIRY: Array<{ value: ShareExpiry; label: string }> = [
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: 'never', label: 'No end' },
];
const SEEN_KEY = 'zf.squad.seen';

function readSeen(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** One video at a time. Nothing is loaded before Play: every byte comes over the host's home line. */
function Player({ asset, hostPlaying }: { asset: SquadAsset; hostPlaying: boolean }) {
  const [src, setSrc] = useState<{ stream: string; thumb: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const video = useRef<HTMLVideoElement | null>(null);
  const retried = useRef(false);
  const resumeAt = useRef(0);

  const load = (fresh: boolean) => {
    setFailed(false);
    return signedUrls(asset.id, fresh).then((s) => setSrc({ stream: s.streamUrl, thumb: s.thumbUrl })).catch(() => setFailed(true));
  };
  useEffect(() => {
    void load(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the player is remounted for every clip
  }, []);

  if (failed) {
    return (
      <div className="sq-player">
        <span>{hostPlaying ? 'Your friend is playing right now. Clips from their PC work again when the game is closed.' : 'This clip could not be loaded.'}</span>
        <button type="button" className="sq-btn small" onClick={() => { retried.current = false; void load(true); }}>Try again</button>
      </div>
    );
  }
  if (!src) return <div className="sq-player" />;
  return (
    <video
      ref={video}
      className="sq-player"
      controls
      playsInline
      preload="none"
      autoPlay={retried.current}
      src={src.stream}
      poster={src.thumb ?? undefined}
      aria-label={asset.title || 'Clip'}
      onLoadedMetadata={(e) => {
        if (resumeAt.current > 0) {
          e.currentTarget.currentTime = resumeAt.current;
          resumeAt.current = 0;
          void e.currentTarget.play().catch(() => undefined);
        }
      }}
      onPlaying={() => { retried.current = false; }}
      onError={(e) => {
        // The link runs out after 15 minutes: get a new one and go on at the same place, once.
        if (retried.current) return setFailed(true);
        retried.current = true;
        resumeAt.current = e.currentTarget.currentTime;
        void load(true);
      }}
    />
  );
}

export function ClipsTab({
  items, nextBefore, loading, loadOlder, me, isHost, busy, run, onReaction, onWatchTogether, onLink, onRemove, hostPlaying,
}: {
  items: ClipItem[];
  nextBefore: string | null;
  loading: boolean;
  loadOlder: () => void;
  me: string | null;
  isHost: boolean;
  busy: string | null;
  run: RunFn;
  onReaction: (item: FeedItem) => void;
  onWatchTogether: (asset: SquadAsset) => void;
  onLink: (assetId: string, expiry: ShareExpiry) => Promise<void>;
  onRemove: (asset: SquadAsset) => void;
  hostPlaying: boolean;
}) {
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const stage = useRef<HTMLDivElement | null>(null);
  const [expiry, setExpiry] = useState<ShareExpiry>('7d');
  const [seen, setSeen] = useState(readSeen);
  // Views of a moment belong to Played together; here they only fill the shelf when asked for.
  const shared = items.filter((i) => !i.asset.momentId);
  const views = items.filter((i) => i.asset.momentId);
  const [showViews, setShowViews] = useState(false);
  const onlyViews = !shared.length;
  const shelf = showViews || onlyViews ? views : shared;
  const current = items.find((i) => i.asset.id === pickedId) ?? shelf[0] ?? items[0]!;
  const { asset } = current;

  useEffect(() => {
    // A clip that arrives must not take the place of the one being watched.
    setPickedId(asset.id);
    setSeen((prev) => {
      if (prev.includes(asset.id)) return prev;
      const next = [...prev, asset.id].slice(-300);
      try {
        localStorage.setItem(SEEN_KEY, JSON.stringify(next));
      } catch { /* the dot just stays */ }
      return next;
    });
  }, [asset.id]);

  const react = (emoji: ReactionEmoji) =>
    void run(`react:${asset.id}`, () => squadApi.react(asset.id, emoji, !current.myReactions.includes(emoji))).then((r) => { if (r) onReaction(r); });

  const linkBusy = busy === `share:${asset.id}`;
  return (
    <>
      <div className="sq-stage" ref={stage}>
        <Player key={asset.id} asset={asset} hostPlaying={hostPlaying} />
        <div className="sq-info">
          <h3>{asset.title || 'Clip'}</h3>
          <div className="sq-who">
            <Avatar person={current.actor} />
            <div className="sq-grow">
              <b>{asset.uploaderId === me ? 'You' : current.actor.displayName}</b>
              <div className="sq-dim">{[timeAgo(current.createdAt), formatDuration(asset.durationSec), formatBytes(asset.sizeBytes)].filter(Boolean).join(', ')}</div>
            </div>
            {isHost || asset.uploaderId === me ? (
              <button type="button" className="sq-iconbtn" title="Remove for everyone" aria-label="Remove this clip for everyone" disabled={busy === `delete:${asset.id}`} onClick={() => onRemove(asset)}>
                <Icon name="trash" />
              </button>
            ) : null}
          </div>
          <div className="sq-react" role="group" aria-label="Reactions">
            {REACTIONS.map((r) => {
              const n = current.reactions[r.id] ?? 0;
              return (
                <button key={r.id} type="button" aria-pressed={current.myReactions.includes(r.id)} aria-label={`${r.label}, ${n}`} onClick={() => react(r.id)}>
                  <Icon name={r.id} />
                  <span className="sq-num">{n || '\u00a0'}</span>
                </button>
              );
            })}
          </div>
          <div className="sq-do">
            <button type="button" disabled={busy === `review:${asset.id}`} onClick={() => onWatchTogether(asset)}>
              <Icon name="watch" />Watch together<small>Same picture for everyone, and you can draw on it</small>
            </button>
            <button type="button" aria-expanded={linkOpen} onClick={() => setLinkOpen((o) => !o)}>
              <Icon name="link" />Get a browser link<small>For someone outside the squad</small>
            </button>
          </div>
          {linkOpen ? (
            <div className="sq-linkbox">
              <span className="sq-dim">Anyone who has the link can watch this clip.</span>
              <div className="sq-seg" role="group" aria-label="How long the link works">
                {EXPIRY.map((o) => (
                  <button key={o.value} type="button" aria-pressed={expiry === o.value} onClick={() => setExpiry(o.value)}>{o.label}</button>
                ))}
              </div>
              <button type="button" className="sq-btn small" disabled={linkBusy} onClick={() => void onLink(asset.id, expiry)}>{linkBusy ? 'Making the link…' : 'Copy the link'}</button>
            </div>
          ) : null}
        </div>
      </div>
      {shared.length && views.length ? (
        <div className="sq-seg" role="group" aria-label="Which clips" style={{ marginTop: 26 }}>
          <button type="button" aria-pressed={!showViews} onClick={() => setShowViews(false)}>Shared clips</button>
          <button type="button" aria-pressed={showViews} onClick={() => setShowViews(true)}>Views from matches</button>
        </div>
      ) : null}
      {items.length > 1 || nextBefore ? (
        <div className="sq-shelf" style={shared.length && views.length ? { marginTop: 16 } : undefined}>
          {shelf.map((i) => {
            const top = REACTIONS.reduce((a, b) => ((i.reactions[b.id] ?? 0) > (i.reactions[a.id] ?? 0) ? b : a));
            const showing = i.asset.id === asset.id;
            return (
              <button key={i.id} type="button" className="sq-tile" aria-current={showing || undefined} onClick={() => { setPickedId(i.asset.id); setLinkOpen(false); stage.current?.scrollIntoView({ block: 'nearest' }); }}>
                <AssetThumb assetId={i.asset.id} hasThumb={!!i.asset.thumbRelPath}>
                  {showing ? <span className="sq-tag now">Showing</span> : null}
                  {i.asset.durationSec ? <span className="sq-tag">{formatDuration(i.asset.durationSec)}</span> : null}
                </AssetThumb>
                <b>{!seen.includes(i.asset.id) && i.asset.uploaderId !== me ? <i className="sq-new" title="New" /> : null}<span className="sq-cut">{i.asset.title || 'Clip'}</span></b>
                <small>
                  <span className="sq-cut">{i.asset.uploaderId === me ? 'You' : i.actor.displayName}, {timeAgo(i.createdAt)}</span>
                  {i.reactions[top.id] ? <span className="sq-row sq-num" style={{ gap: 4 }}><Icon name={top.id} />{i.reactions[top.id]}</span> : null}
                </small>
              </button>
            );
          })}
        </div>
      ) : null}
      {nextBefore ? (
        <button type="button" className="sq-btn" style={{ marginTop: 22 }} disabled={loading} onClick={loadOlder}>{loading ? 'Loading…' : 'Show older clips'}</button>
      ) : null}
    </>
  );
}
