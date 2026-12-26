/** The menus that one clip and many clips share: export, reel, tags. */
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import type { ReelDraftRecord } from '../../types';
import { useStudio } from '../../state/studioState';
import { exportSound } from '../../utils/exportSound';
import { plural } from '../lib';
import { useShelf, type ShelfClip } from '../shelf';
import { Btn, Icon, Item, Pop } from '../ui';
import { squadApi } from '../../squadApi';
import { MAX_TAGS, PRESETS, type ClipActions } from './actions';

/** Only there while you are in a squad. */
function ToSquad({ clips, close }: { clips: ShelfClip[]; close: () => void }) {
  const { notify, notifyError } = useStudio();
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let gone = false;
    squadApi.getStatus().then((s) => { if (!gone && s.client.state === 'online') setName(s.client.hubName ?? 'Your squad'); }).catch(() => {});
    return () => { gone = true; };
  }, []);
  if (!name) return null;
  const send = async () => {
    close();
    try {
      const { shareMoment } = await import('../../components/squad/dialogs');
      for (const c of clips) await shareMoment(c);
      notify(`${clips.length === 1 ? 'Clip' : plural(clips.length, 'clip')} on the way to ${name}. Nothing is sent while you play.`, 'mint');
    } catch (err) { notifyError(err, 'The clip could not be shared with your squad.'); }
  };
  return <Item hint="Everyone in the squad can watch it" onClick={() => void send()}>{name}</Item>;
}

export function ShareMenu({ clips, act, size }: { clips: ShelfClip[]; act: ClipActions; size?: 'sm' }) {
  const { audioMix, micCleanup, exporting } = useStudio();
  const sound = exportSound({ preset: 'exact_trim', trackCount: undefined, audioMix, micCleanup: Object.values(micCleanup).some(Boolean) });
  const gone = clips.every((c) => !c.mediaAvailable);
  return (
    <Pop
      label="Share"
      width="22rem"
      button={(open, toggle) => (
        <Btn kind="primary" size={size} icon="share" onClick={toggle} aria-expanded={open} aria-haspopup="dialog" disabled={gone || exporting} title={gone ? 'The video file is missing' : exporting ? 'An export is running' : undefined}>
          {exporting ? 'Exporting…' : 'Share'}
        </Btn>
      )}
    >
      {(close) => (
        <>
          <p className="ph1 dim">{clips.length > 1 ? `Makes ${plural(clips.length, 'file')}. ` : ''}Sound: {sound.short}.</p>
          <ToSquad clips={clips.filter((c) => c.mediaAvailable)} close={close} />
          {PRESETS.map(([id, name, hint]) => (
            <Item key={id} hint={id === 'fast_trim' ? `${hint}. Keeps every sound track.` : hint} onClick={() => { close(); void act.share(clips.filter((c) => c.mediaAvailable), id); }}>{name}</Item>
          ))}
        </>
      )}
    </Pop>
  );
}

function ReelChoices({ clips, act, close }: { clips: ShelfClip[]; act: ClipActions; close: () => void }) {
  const [drafts, setDrafts] = useState<ReelDraftRecord[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let gone = false;
    api.listReelDrafts().then((r) => { if (!gone) setDrafts(r.drafts); }).catch(() => { if (!gone) setFailed(true); });
    return () => { gone = true; };
  }, []);
  return (
    <>
      <Item hint={clips.length > 1 ? 'In the order they were played' : undefined} onClick={() => { close(); void act.toReel(clips); }}>Start a new reel</Item>
      {failed ? <p className="ph1 dim">Your saved reels could not be loaded.</p> : drafts === null ? <p className="ph1 dim">Loading your saved reels…</p> : drafts.length > 0 && <p className="ph1 dim">Or add to a saved one</p>}
      {(drafts ?? []).slice(0, 8).map((d) => <Item key={d.id} right={<span className="dim">{plural(d.items.length, 'clip')}</span>} onClick={() => { close(); void act.toReel(clips, d); }}>{d.title}</Item>)}
    </>
  );
}
export const ReelMenu = ({ clips, act, size }: { clips: ShelfClip[]; act: ClipActions; size?: 'sm' }) => (
  <Pop label="Add to a reel" width="20rem" button={(open, toggle) => <Btn size={size} onClick={toggle} aria-expanded={open} aria-haspopup="dialog">Add to a reel</Btn>}>
    {(close) => <ReelChoices clips={clips} act={act} close={close} />}
  </Pop>
);

/** Every tag in use, most used first. */
export function useTags(): Array<readonly [string, number]> {
  const { kept } = useShelf();
  return useMemo(() => {
    const n = new Map<string, number>();
    for (const c of kept) for (const t of c.tags) n.set(t, (n.get(t) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [kept]);
}
/** The same as the engine makes of it. */
export const cleanTag = (t: string): string => t.trim().toLowerCase().replace(/^#+/, '').replace(/\s+/g, '-').slice(0, 32);
const has = (c: ShelfClip, tag: string): boolean => c.tags.some((t) => t === tag);

function TagChoices({ clips, act, close }: { clips: ShelfClip[]; act: ClipActions; close: () => void }) {
  const tags = useTags();
  const [text, setText] = useState('');
  const all = (t: string) => clips.every((c) => has(c, t));
  const toggle = (t: string) => {
    if (!t) return;
    close();
    if (all(t)) void act.editMany(clips.map((c) => [c, { tags: c.tags.filter((x) => x !== t) }] as const), `Tag “${t}” taken off ${plural(clips.length, 'clip')}.`);
    else void act.editMany(clips.filter((c) => !has(c, t) && c.tags.length < MAX_TAGS).map((c) => [c, { tags: [...c.tags, t] }] as const), `Tag “${t}” added.`);
  };
  const want = cleanTag(text);
  const shown = tags.filter(([t]) => t.includes(want)).slice(0, 8);
  return (
    <>
      <form className="ph1" onSubmit={(e) => { e.preventDefault(); toggle(want); }}>
        <input type="text" data-focus value={text} maxLength={32} onChange={(e) => setText(e.target.value)} placeholder={`Tag for ${plural(clips.length, 'clip')}, then Enter`} aria-label="Tag" style={{ width: '100%' }} />
      </form>
      {shown.map(([t]) => <Item key={t} onClick={() => toggle(t)} right={all(t) ? <Icon n="ok" /> : undefined}>{t}</Item>)}
    </>
  );
}
export const TagMenu = ({ clips, act, size }: { clips: ShelfClip[]; act: ClipActions; size?: 'sm' }) => (
  <Pop label="Tag" width="18rem" button={(open, toggle) => <Btn size={size} onClick={toggle} aria-expanded={open} aria-haspopup="dialog">Tag</Btn>}>
    {(close) => <TagChoices clips={clips} act={act} close={close} />}
  </Pop>
);
