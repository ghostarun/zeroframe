import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { squadApi } from '../../squadApi';
import type { InviteResult } from '../../squadApi';
import type { ClipRecord } from '../../types';
import { recordingTitle } from '../../utils/gameNames';
import { bestFirst, lengthOf, nameOf, picOf, useShelf, type ShelfClip } from '../../next/shelf';
import { nightName, nightOf } from '../../next/lib';
import { Thumb } from '../../next/ui';
import { Dialog, Icon, copyText, errorText, formatBytes, formatDuration, parseTime } from './ui';
import type { Notify, RunFn } from './ui';

export function InviteDialog({ onClose, notify }: { onClose: () => void; notify: Notify }) {
  const [invite, setInvite] = useState<InviteResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    squadApi.createInvite({ maxUses: 5, expiresInHours: 48 }).then((r) => { if (!gone) setInvite(r); }).catch((e: unknown) => { if (!gone) setError(errorText(e)); });
    return () => { gone = true; };
  }, []);
  const main = useRef<HTMLButtonElement | null>(null);
  // The button is off until the invite is there, so it cannot get the focus when the dialog opens.
  useEffect(() => { if (invite) main.current?.focus(); }, [invite]);
  const copy = async () => {
    if (!invite) return;
    if (!(await copyText(invite.inviteText))) return notify('It could not be copied. Select the link and copy it yourself.', 'error');
    notify('Invite copied. Send it to your friends.');
    onClose();
  };
  return (
    <Dialog title="Invite friends" onClose={onClose}>
      <p className="sq-dim">Send this to your friends. They open Squad in ZeroFrame and paste it. It works for 5 friends and 48 hours.</p>
      <input className="sq-input" readOnly value={invite?.squadLink ?? (error ? '' : 'Making the invite…')} aria-label="Invite link" onFocus={(e) => e.currentTarget.select()} />
      {error ? <span className="sq-bad">{error}</span> : null}
      <div className="sq-dialog-end">
        <button type="button" className="sq-btn main" ref={main} disabled={!invite} onClick={() => void copy()}>Copy the invite</button>
      </div>
    </Dialog>
  );
}

const MAX_SEC = 600;

function ClipThumb({ clip }: { clip: ClipRecord }) {
  const [ok, setOk] = useState(true);
  return (
    <span className="sq-thumb">
      {ok ? <img src={`/api/clips/${encodeURIComponent(clip.id)}/thumb`} alt="" loading="lazy" onError={() => setOk(false)} /> : <Icon name="play" />}
      <span className="sq-tag">{formatDuration(clip.duration_sec)}</span>
    </span>
  );
}

interface ShareProps { clips?: ClipRecord[]; busy: string | null; run: RunFn; onClose: () => void; onShared: () => void }
/** What a friend sees above a clip: "Triple kill, Havana". */
export const squadTitle = (c: ShelfClip): string => [nameOf(c), c.name?.trim() ? null : c.mapName].filter(Boolean).join(', ').slice(0, 80);
export const shareMoment = (c: ShelfClip, includeDiscordAudio = false) =>
  squadApi.shareClip({ clipId: c.clipId, title: squadTitle(c), includeDiscordAudio, ...(c.kind === 'file' ? {} : { startSec: c.startSec, endSec: c.endSec }) });

/** The moments ZeroFrame found come first: nobody wants to look for a kill in a match of twelve minutes. */
export function ShareDialog(p: ShareProps) {
  const shelf = useShelf();
  const [whole, setWhole] = useState(false);
  const [order, setOrder] = useState<'new' | 'best' | 'kept'>('new');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [voice, setVoice] = useState(false);
  const list = useMemo(() => {
    const can = shelf.clips.filter((c) => c.mediaAvailable && (!c.death || c.state === 'kept'));
    return (order === 'best' ? bestFirst(can) : [...can].filter((c) => order === 'new' || c.state === 'kept').sort((a, b) => Date.parse(b.playedAt) - Date.parse(a.playedAt) || b.startSec - a.startSec)).slice(0, 60);
  }, [shelf.clips, order]);
  if (whole) return <ShareRecording {...p} back={() => setWhole(false)} />;
  const flip = (id: string) => setPicked((s) => { const n = new Set(s); if (!n.delete(id) && n.size < 10) n.add(id); return n; });
  const share = async () => {
    const chosen = shelf.clips.filter((c) => picked.has(c.id));
    const r = await p.run('share:clip', async () => {
      let last;
      for (const c of chosen) last = await shareMoment(c, voice);
      return last;
    }, `${chosen.length === 1 ? 'Your clip is' : `${chosen.length} clips are`} on the way. Nothing is sent while you play.`);
    if (r) p.onShared();
  };
  return (
    <Dialog title="Share clips" wide onClose={p.onClose}>
      <div className="sq-row" style={{ justifyContent: 'space-between' }}>
        <span className="sq-row" role="group" aria-label="Which clips">
          {([['new', 'Newest'], ['best', 'Best'], ['kept', 'Kept']] as const).map(([id, name]) => <button key={id} type="button" className={`sq-btn small ${order === id ? '' : 'quiet'}`} aria-pressed={order === id} onClick={() => setOrder(id)}>{name}</button>)}
        </span>
        <button type="button" className="sq-btn quiet small" onClick={() => setWhole(true)}>Choose a part of a match instead</button>
      </div>
      {!shelf.loaded ? <span className="sq-dim">Loading your clips…</span> : !list.length ? <span className="sq-dim">{order === 'kept' ? 'You have not kept any clips yet.' : 'You have no clips yet.'}</span> : (
        <div className="sq-pick">
          {list.map((c) => (
            <button key={c.id} type="button" className="sq-tile" aria-pressed={picked.has(c.id)} onClick={() => flip(c.id)}>
              <span className="sq-thumb"><Thumb src={picOf(c)} /><span className="sq-tag">{formatDuration(lengthOf(c))}</span></span>
              <b><span className="sq-cut">{nameOf(c)}</span></b>
              <small>{[c.mapName, nightName(nightOf(c.playedAt))].filter(Boolean).join(', ')}</small>
            </button>
          ))}
        </div>
      )}
      <label className="sq-check">
        <input type="checkbox" checked={voice} onChange={(e) => setVoice(e.target.checked)} />
        <span>Include Discord voices<br /><span className="sq-dim">Without them, your friends hear the game and your microphone.</span></span>
      </label>
      <div className="sq-dialog-end">
        <button type="button" className="sq-btn main" disabled={!picked.size || p.busy === 'share:clip'} onClick={() => void share()}>{p.busy === 'share:clip' ? 'Starting…' : picked.size > 1 ? `Share ${picked.size} clips` : 'Share'}</button>
      </div>
    </Dialog>
  );
}

function ShareRecording({ clips, busy, run, onClose, onShared, back }: ShareProps & { back: () => void }) {
  const [fetched, setFetched] = useState<ClipRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<ClipRecord | null>(null);
  const [title, setTitle] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [voice, setVoice] = useState(false);

  useEffect(() => {
    if (clips) return;
    let gone = false;
    api.getClips({ limit: 100 }).then((r) => { if (!gone) setFetched(r.clips); }).catch((e: unknown) => { if (!gone) setError(errorText(e)); });
    return () => { gone = true; };
  }, [clips]);

  const library = clips ?? fetched;
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (library ?? []).filter((c) => c.media_available !== false && (c.media_state ?? 'available') === 'available' && (!q || recordingTitle(c).toLowerCase().includes(q)));
  }, [library, query]);

  const pick = (c: ClipRecord) => {
    setPicked(c);
    setTitle('');
    setFrom('0:00');
    setTo(formatDuration(Math.min(MAX_SEC, c.duration_sec)));
  };

  const start = parseTime(from);
  const end = parseTime(to);
  const whole = !!picked && start === 0 && end !== null && end >= Math.floor(picked.duration_sec);
  const partError = !picked ? null
    : start === null || end === null ? 'Write times like 1:20.'
      : end <= start ? 'The end must come after the start.'
        : !whole && end - start > MAX_SEC ? 'A squad clip can be 10 minutes long.'
          : start >= picked.duration_sec ? 'The recording is shorter than that.' : null;
  const separateVoice = (picked?.audio_tracks?.length ?? 0) >= 4;

  const share = async () => {
    if (!picked || partError || start === null || end === null) return;
    const r = await run(
      'share:clip',
      () => squadApi.shareClip({
        clipId: picked.id,
        title: title.trim() || recordingTitle(picked),
        includeDiscordAudio: voice,
        ...(whole ? {} : { startSec: start, endSec: Math.min(end, picked.duration_sec) }),
      }),
      'Your clip is on its way. It waits while you play.',
    );
    if (r) onShared();
  };

  return (
    <Dialog title="Share a part of a match" wide onClose={onClose}>
      <button type="button" className="sq-btn quiet small" style={{ justifySelf: 'start', alignSelf: 'flex-start' }} onClick={back}>Back to your clips</button>
      <input className="sq-input" value={query} placeholder="Search your recordings" aria-label="Search your recordings" onChange={(e) => setQuery(e.target.value)} />
      {error ? <span className="sq-bad">Your recordings could not be loaded: {error}</span> : null}
      {!library && !error ? <span className="sq-dim">Loading your recordings…</span> : null}
      {library && !shown.length ? <span className="sq-dim">{query ? 'Nothing found.' : 'You have no recordings yet.'}</span> : null}
      {shown.length ? (
        <div className="sq-pick">
          {shown.map((c) => (
            <button key={c.id} type="button" className="sq-tile" aria-pressed={picked?.id === c.id} onClick={() => pick(c)}>
              <ClipThumb clip={c} />
              <b><span className="sq-cut">{recordingTitle(c)}</span></b>
              <small>{formatBytes(c.size_bytes)}</small>
            </button>
          ))}
        </div>
      ) : null}
      {picked ? (
        <>
          <label className="sq-field">
            <span>Title for your squad</span>
            <input className="sq-input" value={title} maxLength={80} placeholder={recordingTitle(picked)} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <div className="sq-row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
            <label className="sq-field" style={{ width: 110 }}><span>From</span><input className="sq-input" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
            <label className="sq-field" style={{ width: 110 }}><span>To</span><input className="sq-input" value={to} onChange={(e) => setTo(e.target.value)} /></label>
            <span className={partError ? 'sq-bad' : 'sq-dim'} style={{ paddingBottom: 9 }}>{partError ?? `The recording is ${formatDuration(picked.duration_sec)} long. Up to 10 minutes can be shared.`}</span>
          </div>
          {separateVoice ? (
            <label className="sq-check">
              <input type="checkbox" checked={voice} onChange={(e) => setVoice(e.target.checked)} />
              <span>Include voice chat<br /><span className="sq-dim">Without it, your friends hear the game and your microphone.</span></span>
            </label>
          ) : <span className="sq-dim">Your friends hear all the sound of this recording, voice chat included.</span>}
        </>
      ) : null}
      <div className="sq-dialog-end">
        <button type="button" className="sq-btn main" disabled={!picked || !!partError || busy === 'share:clip'} onClick={() => void share()}>{busy === 'share:clip' ? 'Starting…' : 'Share'}</button>
      </div>
    </Dialog>
  );
}
