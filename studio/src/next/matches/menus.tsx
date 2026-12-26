import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { useStudio } from '../../state/studioState';
import type { DeletedMediaItem } from '../../types';
import { plainTitle } from '../../utils/gameNames';
import { gameName, plural, size } from '../lib';
import { Btn, IconBtn, Item, Pop, Seg } from '../ui';

/** Recordings that were deleted and can still come back. */
function DeletedList({ onBack, close }: { onBack: () => void; close: () => void }) {
  const s = useStudio();
  const [items, setItems] = useState<DeletedMediaItem[] | null | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => api.getDeletedMedia().then(setItems).catch(() => setItems(null)), []);
  useEffect(() => { void load(); }, [load]);
  const bring = async (d: DeletedMediaItem) => {
    setBusy(d.id);
    try {
      await api.restoreDeletedMedia(d.id);
      s.libraryProps.onRestored?.(d);
      await s.refreshMatches();
      await s.refreshSystem({ includeExpensive: false });
      s.notify(`${plainTitle(d.title, d.game ?? '')} is back.`, 'mint');
    } catch (err) {
      s.notifyError(err, 'The recording could not be brought back.');
    } finally {
      setBusy(null);
      await load();
    }
  };
  return (
    <>
      <div className="row ph1"><IconBtn n="left" label="Back" onClick={onBack} /><h2>Deleted recordings</h2></div>
      {items === undefined ? <p className="ph1 dim">Looking…</p>
        : items === null ? <p className="ph1 dim">The list could not be loaded. Try again in a moment.</p>
          : items.length === 0 ? <p className="ph1 dim">Nothing here. A match you delete waits here for up to 7 days.</p>
            : (
              <>
                <div className="mt-bin-rows">
                  {items.map((d) => (
                    <div key={d.id} className="mt-del">
                      <span><b>{plainTitle(d.title, d.game ?? '')}</b><small>{gameName(d.game ?? '')}, {size(d.sizeBytes)}{d.expiresAt && `, here until ${new Date(d.expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}`}</small></span>
                      <Btn size="sm" disabled={busy !== null} onClick={() => void bring(d)}>{busy === d.id ? 'Bringing it back…' : 'Bring back'}</Btn>
                    </div>
                  ))}
                </div>
                <div className="row ph1"><span className="dim">They go earlier when the drive is almost full.</span><button type="button" className="lk u sp" onClick={() => { close(); s.openSettingsSection('storage'); }}>Storage</button></div>
              </>
            )}
    </>
  );
}

export function More({ shown, missing, onAll }: { shown: number; missing: number; onAll: () => void }) {
  const p = useStudio().matchListProps;
  const [bin, setBin] = useState(false);
  return (
    <Pop label="More for your matches" width="27rem"
      button={(open, toggle) => <IconBtn n="more" label="More" aria-expanded={open} aria-haspopup="dialog" onClick={() => { setBin(false); toggle(); }} />}>
      {(close) => bin ? <DeletedList onBack={() => setBin(false)} close={close} /> : (
        <>
          <Item disabled={!shown} hint="Then pin, name or delete them together" onClick={() => { close(); onAll(); }}>Select all{shown > 1 ? ` ${shown}` : ''}</Item>
          <Item disabled={!missing || p.labelingLibrary} hint={missing ? `Missing in ${plural(missing, 'match')}. Read from the video while no game is open.` : 'Every match has a map and a result.'} onClick={() => { close(); p.onLabelLibrary?.(); }}>Find missing maps and results</Item>
          <Item disabled={p.scanningFolder} hint="Finds videos you copied in, and recordings missing from this list" onClick={() => { close(); p.onScanFolder(); }}>{p.scanningFolder ? 'Searching the clips folder…' : 'Search the clips folder'}</Item>
          <Item onClick={() => { close(); p.onOpenFolder(); }}>Open the clips folder</Item>
          <Item hint="Bring back what you deleted in the last 7 days" onClick={() => setBin(true)}>Deleted recordings</Item>
        </>
      )}
    </Pop>
  );
}

export function NameThem({ ids }: { ids: string[] }) {
  const { matchListProps } = useStudio();
  const [pattern, setPattern] = useState<'smart' | 'numbered'>('smart');
  const [prefix, setPrefix] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Pop label="Name the recordings" width="24rem" button={(open, toggle) => <Btn size="sm" onClick={toggle} aria-expanded={open} aria-haspopup="dialog">Name them</Btn>}>
      {(close) => (
        <form className="mt-form" onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          void matchListProps.onBulkAutoRename?.({ matchIds: ids, pattern, prefix: prefix.trim() || undefined }).finally(() => { setBusy(false); close(); });
        }}>
          <h2>Name the recordings</h2>
          <Seg value={pattern} label="How to name them" options={[['smart', 'By map and moment'], ['numbered', 'Numbered 01, 02']]} onChange={setPattern} />
          <input type="text" value={prefix} maxLength={64} aria-label="Text in front of the name" placeholder="Text in front, if you like" onChange={(e) => setPrefix(e.target.value)} />
          <Btn kind="primary" type="submit" disabled={busy}>{busy ? 'Naming…' : `Name ${plural(ids.length, 'match')}`}</Btn>
        </form>
      )}
    </Pop>
  );
}
