/** Settings, Storage: the folder, what fills it, the limit, cleaning up, deleted recordings, copies of the library list. */
import { useCallback, useEffect, useState } from 'react';
import { api, applyStorageCleanup, getStorageBreakdown, previewStorageCleanup, type StorageBreakdown, type StorageCleanupAction, type StorageCleanupPreview } from '../../api';
import type { DeletedMediaItem, StorageBackupRecord, StorageQuotaPlan } from '../../types';
import { plainTitle } from '../../utils/gameNames';
import { storageParts, type StoragePart } from '../../utils/storageParts';
import { Btn, Row, Select } from '../ui';
import { Cols, Dialog, errorText, Panel, S, Sw } from './parts';
import type { GroupProps, Patch } from './types';

const GB = 1024 ** 3;
const gb = (bytes: number, digits = 1): string => `${(Math.max(0, bytes) / GB).toFixed(digits)} GB`;
const size = (bytes: number): string => (bytes < 0.1 * GB ? `${Math.ceil(bytes / 1024 ** 2)} MB` : gb(bytes));
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const when = (iso: string | null | undefined): string => {
  const d = new Date(iso ?? '');
  return Number.isFinite(d.getTime()) ? d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
};

const COLOR: Record<StoragePart['key'], string> = { full: 'var(--ac)', replays: '#58c9a3', cache: '#d9b45a', originals: '#a48be0', deleted: '#e07a72', other: '#8c929c' };

interface Group { key: string; title: string; createdAt: string; sizeBytes: number; files: number; notWatched: boolean }
/** One line per match: a match can have several recording files, which are deleted together. */
function byMatch(items: Array<{ key: string; matchId?: string | null; title: string; sizeBytes: number; createdAt: string; watched?: boolean | null }>): Group[] {
  const groups = new Map<string, Group>();
  for (const c of items) {
    const key = c.matchId ?? c.key;
    const group = groups.get(key);
    if (group) {
      group.sizeBytes += c.sizeBytes;
      group.files += 1;
    } else groups.set(key, { key, title: c.title, createdAt: c.createdAt, sizeBytes: c.sizeBytes, files: 1, notWatched: c.watched === false });
  }
  return [...groups.values()];
}

/** What would be deleted, by name and date. */
const GoneList = ({ groups }: { groups: Group[] }) => (
  <ul className="se-list se-fold">
    {groups.map((g) => (
      <li key={g.key}>
        <span>{g.title} <small className="inl">{[when(g.createdAt), g.files > 1 && `${g.files} files`].filter(Boolean).join(', ')}</small></span>
        <span>{g.notWatched && <b className="ac">not watched </b>}{size(g.sizeBytes)}</span>
      </li>
    ))}
  </ul>
);

const CLEANUPS: ReadonlyArray<{ id: string; action: StorageCleanupAction; label: string; hint: string; title: string }> = [
  { id: 'clearpreview', action: 'clear_remux', label: 'Preview files', hint: 'ZeroFrame makes them again when they are needed', title: 'Delete the preview files' },
  { id: 'clearorig', action: 'empty_recycle', label: 'Kept originals', hint: 'Videos from before you trimmed, joined or converted them, and recordings without a match. The new versions stay.', title: 'Delete the kept originals' },
  { id: 'clearold', action: 'old_unpinned_matches', label: 'Old matches', hint: 'Keeps your 3 newest, pinned and starred matches, matches in a reel and saved clips', title: 'Delete old matches' },
  { id: 'clearbig', action: 'largest_unpinned', label: 'The largest matches', hint: 'Only when the limit is passed. Matches from the last 48 hours and your 3 newest are kept.', title: 'Free space from the largest matches' },
];
const DELETED = { action: 'empty_deleted' as const, title: 'Delete the recently deleted recordings for good' };

type Days = 7 | 14 | 30;

/** The list of what goes comes first; only then the button that deletes. A list counts once. */
function CleanupDialog(p: { action: StorageCleanupAction; title: string; days: Days; disk: StorageBreakdown | null; onClose: () => void; onDone: (disk: StorageBreakdown | undefined, message: string) => void }) {
  const { action, days } = p;
  const [plan, setPlan] = useState<StorageCleanupPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setPlan(null);
    setError(null);
    try {
      setPlan(await previewStorageCleanup(action, action === 'old_unpinned_matches' ? { days } : undefined));
    } catch (err) {
      setError(errorText(err, 'The list could not be loaded.'));
    }
  }, [action, days]);
  useEffect(() => void load(), [load]);
  const apply = async () => {
    if (!plan) return;
    setBusy(true);
    try {
      const res = await applyStorageCleanup(plan.previewToken);
      const kept = res.skippedChangedCount ?? 0;
      p.onDone(res.storage, `Freed ${gb(res.freedBytes)} (${count(res.deletedCount, 'item')})${kept > 0 ? `. ${kept} kept: changed since the preview` : ''}`);
    } catch (err) {
      // The list is used up: the next try starts with a fresh one.
      setPlan(null);
      setError(errorText(err, 'Nothing could be deleted.'));
    } finally {
      setBusy(false);
    }
  };
  const groups = byMatch(
    (plan?.items ?? [])
      .filter((i) => i.kind !== 'remux_file')
      // An original has no name but the one of its file.
      .map((i) => ({ ...i, key: i.id ?? i.filePath, title: i.kind === 'recycle_file' ? i.title.replace(/\.\w+$/, '') : plainTitle(i.title, ''), createdAt: i.createdAt ?? '' })),
  );
  const under = action === 'largest_unpinned' && p.disk && p.disk.overByBytes <= 0;
  return (
    <Dialog title={p.title} onClose={p.onClose} busy={busy}>
      {error ? <p className="se-err" role="alert">{error}</p> : !plan ? <p className="se-note">Looking…</p> : plan.itemCount === 0 ? (
        <p className="se-note">{under && p.disk ? `Nothing to free: ${gb(p.disk.usedBytes)} of ${p.disk.maxStorageGb} GB used.` : 'Nothing to delete right now.'}</p>
      ) : (
        <>
          <p className="se-note"><b>{count(plan.itemCount, 'file')}, {gb(plan.reclaimableBytes)}</b>{plan.skippedProtectedCount ? `. ${plan.skippedProtectedCount} pinned or starred stay.` : ''}</p>
          {groups.length > 0 && <GoneList groups={groups} />}
        </>
      )}
      <div className="se-end">
        <Btn disabled={busy} onClick={p.onClose}>{plan?.itemCount ? 'Cancel' : 'Close'}</Btn>
        {error && <Btn onClick={() => void load()}>Show the list again</Btn>}
        {plan && plan.itemCount > 0 && <Btn className="se-danger" disabled={busy} onClick={() => void apply()}>{busy ? 'Deleting…' : `Delete ${gb(plan.reclaimableBytes)}${action === 'clear_remux' ? '' : ' for good'}`}</Btn>}
      </div>
    </Dialog>
  );
}

/** Automatic deletion is only switched on after the recordings it would delete were shown. */
function AutoDeleteDialog(p: { plan: StorageQuotaPlan; limit: number | null; busy: boolean; error: string | null; onClose: () => void; onYes: () => void }) {
  const groups = byMatch(p.plan.candidates.map((c) => ({ ...c, key: c.id })));
  const first = p.plan.cacheBytes + p.plan.recycleBytes;
  return (
    <Dialog title="Delete old matches automatically?" onClose={p.onClose} busy={p.busy}>
      <p className="se-note" style={{ color: 'var(--ink)' }}>
        <b>{groups.length ? `${count(groups.length, 'recording')} (${gb(p.plan.reclaimableBytes)}) would be deleted for good after the next recording is saved${groups.some((g) => g.notWatched) ? ', including matches you have not watched' : ''}:` : 'No recording would be deleted right now.'}</b>
      </p>
      {groups.length > 0 && <GoneList groups={groups} />}
      {first > 0 && <p className="se-note">{gb(first)} of preview files, old originals and deleted recordings would be removed first.</p>}
      <p className="se-note">From then on, matches are deleted whenever the limit of {p.limit ?? '–'} GB is passed: first the ones you have watched, then the oldest. Matches from the last 48 hours and your 3 newest matches are kept. Automatic deletion stays off until you confirm.</p>
      {p.error && <p className="se-err" role="alert">{p.error}</p>}
      <div className="se-end">
        <Btn disabled={p.busy} onClick={p.onClose}>Cancel</Btn>
        <Btn className="se-danger" disabled={p.busy} onClick={p.onYes}>Switch automatic deletion on</Btn>
      </div>
    </Dialog>
  );
}

function BinDialog(p: { onClose: () => void; onEmpty: () => void; onBack: () => void; onToast: GroupProps['onToast'] }) {
  const [items, setItems] = useState<DeletedMediaItem[] | null | undefined>(undefined);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => setItems(await api.getDeletedMedia().catch(() => null)), []);
  useEffect(() => void load(), [load]);
  const back = async (item: DeletedMediaItem) => {
    setBusy(item.id);
    try {
      await api.restoreDeletedMedia(item.id);
      p.onToast?.('The recording is back in your library.', 'mint');
      p.onBack();
    } catch (err) {
      p.onToast?.(errorText(err, 'The recording could not be brought back.'), 'accent');
    } finally {
      setBusy(null);
      await load();
    }
  };
  return (
    <Dialog title="Recently deleted" hint="Kept for up to 7 days, then gone for good." onClose={p.onClose}>
      {items === undefined ? <p className="se-note">Loading…</p> : items === null ? <p className="se-err" role="alert">The deleted recordings could not be loaded.</p> : items.length === 0 ? <p className="se-note">Nothing here. What you delete can be brought back from this list.</p> : (
        <ul className="se-list se-fold">
          {items.map((i) => (
            <li key={i.id}>
              <span>{plainTitle(i.title, i.game ?? '')} <small className="inl">deleted {when(i.deletedAt)}{i.expiresAt ? `, kept until ${when(i.expiresAt)}` : ''}</small></span>
              <span className="row">{size(i.sizeBytes)} <Btn size="sm" disabled={busy !== null} onClick={() => void back(i)}>{busy === i.id ? 'Working…' : 'Bring back'}</Btn></span>
            </li>
          ))}
        </ul>
      )}
      <div className="se-end">
        {items === null && <Btn onClick={() => void load()}>Try again</Btn>}
        {Boolean(items?.length) && <Btn disabled={busy !== null} onClick={p.onEmpty}>Delete all for good…</Btn>}
        <Btn onClick={p.onClose}>Close</Btn>
      </div>
    </Dialog>
  );
}

function BackupsDialog(p: { onClose: () => void; onReveal: GroupProps['onReveal'] }) {
  const [list, setList] = useState<StorageBackupRecord[] | null | undefined>(undefined);
  useEffect(() => {
    void api.listStorageBackups().then((r) => setList(r.backups), () => setList(null));
  }, []);
  return (
    <Dialog title="Copies of the library list" hint="Names, stars, notes and results. The videos are not in it. When the list is damaged, ZeroFrame takes the newest good copy by itself at the next start." onClose={p.onClose}>
      {list === undefined ? <p className="se-note">Loading…</p> : list === null ? <p className="se-err" role="alert">The copies could not be loaded.</p> : list.length === 0 ? <p className="se-note">No copy yet.</p> : (
        <ul className="se-list se-fold">
          {list.map((b) => (
            <li key={b.id}>
              <span>{when(b.created_at)} <small className="inl">ZeroFrame {b.app_version}{b.verified_at ? ', checked' : ''}</small></span>
              <Btn size="sm" title={b.path} onClick={() => p.onReveal?.(b.path)}>Show the file</Btn>
            </li>
          ))}
        </ul>
      )}
      <div className="se-end"><Btn onClick={p.onClose}>Close</Btn></div>
    </Dialog>
  );
}

export function StorageGroup(p: GroupProps) {
  const { settings } = p;
  const [disk, setDisk] = useState<StorageBreakdown | null>(null);
  const [state, setState] = useState<'load' | 'ok' | 'bad'>('load');
  const [days, setDays] = useState<Days>(14);
  const [clean, setClean] = useState<{ action: StorageCleanupAction; title: string } | null>(null);
  const [bin, setBin] = useState(false);
  const [copies, setCopies] = useState(false);
  const [copying, setCopying] = useState(false);
  const [saved, setSaved] = useState<{ ok: boolean; text: string } | null>(null);
  const [plan, setPlan] = useState<StorageQuotaPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const limit = settings?.maxStorageGb ?? null;
  const auto = Boolean(settings?.autoQuotaDeleteEnabled);

  const load = useCallback(async () => {
    setState('load');
    try {
      setDisk(await getStorageBreakdown());
      setState('ok');
    } catch {
      setDisk(null);
      setState('bad');
    }
  }, []);
  useEffect(() => void load(), [load]);

  const save = async (patch: Patch): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      p.onSettings((await api.updateSettings(patch)).settings);
      return true;
    } catch (err) {
      setError(`Not saved: ${errorText(err, 'ZeroFrame did not answer.')}`);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const showPlan = async () => {
    setBusy(true);
    setError(null);
    try {
      setPlan((await api.getStorageQuotaPlan()).plan);
    } catch (err) {
      setError(`The list could not be loaded, so automatic deletion stays off: ${errorText(err, 'ZeroFrame did not answer.')}`);
    } finally {
      setBusy(false);
    }
  };
  const saveLimit = async () => {
    if (draft === null || draft === String(limit)) return setDraft(null);
    const next = Number(draft);
    if (!Number.isInteger(next) || next < 5 || next > 20000) return setError('Enter a whole number of GB between 5 and 20000.');
    // A lower limit can mean that more recordings get deleted, so that has to be confirmed again.
    const ask = auto && limit !== null && next < limit;
    const ok = await save(ask ? { maxStorageGb: next, autoQuotaDeleteEnabled: false } : { maxStorageGb: next });
    setDraft(null);
    if (!ok) return;
    if (ask) await showPlan();
    await load();
  };
  const copy = async () => {
    setCopying(true);
    setSaved(null);
    try {
      setSaved({ ok: true, text: `Saved a copy: ${(await api.createStorageBackup()).backup.path}` });
    } catch (err) {
      setSaved({ ok: false, text: `The copy failed: ${errorText(err, 'ZeroFrame did not answer.')}` });
    } finally {
      setCopying(false);
    }
  };
  const folder = p.setup?.clipsDir || settings?.clipsDir || '';
  const parts = disk ? storageParts(disk).filter((x) => x.bytes > 0) : [];
  const over = disk ? disk.overByBytes > 0 : false;
  const binDays = settings?.recycleBinDays ?? 0;
  const freeOf: Partial<Record<StorageCleanupAction, number>> = disk ? { clear_remux: disk.cache.remuxBytes, empty_recycle: disk.recycle.bytes } : {};

  return (
    <>
      <Cols
        panels={[
          [1, 1, (
            <Panel key="disk" title="What fills your storage" right={<Btn size="sm" disabled={state === 'load'} onClick={() => void load()}>{state === 'load' ? 'Counting…' : 'Count again'}</Btn>}>
              <S id="disk">
                {state === 'bad' ? <p className="se-err" role="alert">The storage could not be checked. Press Count again to try once more.</p> : !disk ? <p className="se-note">Loading…</p> : (
                  <div className="se-disk">
                    <p><b className={over ? 'ac' : ''}>{gb(disk.usedBytes)} of {disk.maxStorageGb} GB used</b>{over && `, ${gb(disk.overByBytes)} over the limit`}</p>
                    <div className="se-bar" role="img" aria-label={`What fills your storage: ${parts.map((x) => `${x.label} ${gb(x.bytes)}`).join(', ')}`}>
                      {parts.map((x) => <i key={x.key} title={`${x.label}: ${gb(x.bytes, 2)}. ${x.hint}`} style={{ width: `${(x.bytes / Math.max(disk.usedBytes, disk.maxStorageGb * GB, 1)) * 100}%`, background: COLOR[x.key] }} />)}
                    </div>
                    <div className="se-legend">
                      {parts.map((x) => <div key={x.key} title={x.hint}><i className="se-sq" style={{ background: COLOR[x.key] }} />{x.label}<b>{size(x.bytes)}</b></div>)}
                    </div>
                    <p className="se-sum">
                      <span title="Your 3 newest matches, matches from the last 48 hours, pinned and starred matches, matches in a reel and saved clips">Kept safe <b>{gb(disk.protectedBytes)}</b></span>
                      <span title="Matches that are not protected, preview files, kept originals and matches you deleted">Could be deleted <b>{gb(disk.reclaimable.totalBytes)}</b></span>
                      <span>Free on the drive <b>{typeof disk.diskFreeBytes === 'number' ? gb(disk.diskFreeBytes) : 'Not known'}</b></span>
                    </p>
                  </div>
                )}
              </S>
              <S id="files">
                <Row label="Every recording, by size" hint="Sort, filter and delete many at once">
                  <Btn size="sm" onClick={() => p.onFiles?.()}>Open</Btn>
                </Row>
              </S>
              <S id="archive">
                <Row label="Archive" hint="Old matches at less than half the size, with their clips still visible. Not counted above.">
                  <Btn size="sm" onClick={() => p.onArchive?.()}>Open</Btn>
                </Row>
              </S>
            </Panel>
          )],
          [1, 1, (
            <Panel key="folder" title="Clips folder">
              <S id="folder">
                <Row label="New recordings go to" hint={folder ? <span style={{ userSelect: 'text', overflowWrap: 'anywhere' }}>{folder}</span> : 'Not known'}>
                  <Btn size="sm" disabled={!folder} onClick={() => p.onReveal?.(folder)}>Open</Btn>
                  <Btn size="sm" onClick={p.onPickClipsFolder}>Change</Btn>
                </Row>
              </S>
              <S id="scan">
                <Row label="Look for new and missing videos" hint="When you moved or copied files into the folder yourself">
                  <Btn size="sm" disabled={p.scanningFolder} onClick={() => p.onScanFolder?.()}>{p.scanningFolder ? 'Looking…' : 'Look now'}</Btn>
                </Row>
              </S>
            </Panel>
          )],
          [1, 1, (
            <Panel key="limit" title="Limit">
              <S id="limit">
                <Row label="Storage limit for recordings" hint={auto ? undefined : 'Nothing is deleted at the limit while automatic deletion is off'}>
                  <input type="number" aria-label="Storage limit in GB" min={5} max={20000} step={1} style={{ width: '6.5rem' }} disabled={busy || limit === null} value={draft ?? (limit === null ? '' : String(limit))} onChange={(e) => setDraft(e.target.value)} onBlur={() => void saveLimit()} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
                  GB
                </Row>
              </S>
              <S id="autodelete">
                <Row label="Delete old matches when the limit is reached" hint="Starred, pinned and saved clips are kept">
                  <Sw label="Delete old matches when the limit is reached" on={auto} disabled={busy || !settings} onChange={(on) => (on ? void showPlan() : void save({ autoQuotaDeleteEnabled: false }))} />
                </Row>
              </S>
              {error && !plan && <p className="se-err" role="alert">{error}</p>}
            </Panel>
          )],
          [2, 2, (
            <Panel key="clean" title="Make space" right={<span className="dim">You see the list before anything goes</span>}>
              {CLEANUPS.map((c) => (
                <S id={c.id} key={c.id}>
                  <Row label={c.label} hint={c.hint}>
                    {freeOf[c.action] !== undefined && <span className="dim">{size(freeOf[c.action]!)}</span>}
                    {c.action === 'old_unpinned_matches' && <Select label="Older than" value={String(days)} options={[['7', 'Over 7 days'], ['14', 'Over 14 days'], ['30', 'Over 30 days']]} onChange={(v) => setDays(Number(v) as Days)} />}
                    <Btn size="sm" disabled={state === 'bad'} onClick={() => setClean(c)}>Show</Btn>
                  </Row>
                </S>
              ))}
            </Panel>
          )],
          [2, 3, (
            <Panel key="bin" title="Bring back">
              <S id="bin">
                <Row label="Recently deleted" hint="Matches and clips you deleted, for up to 7 days">
                  {disk && <span className="dim">{disk.deleted.count ? `${disk.deleted.count}, ${size(disk.deleted.bytes)}` : 'Empty'}</span>}
                  <Btn size="sm" onClick={() => setBin(true)}>Open</Btn>
                </Row>
              </S>
              <S id="originals">
                <Row label="Keep the originals after trimming or joining">
                  <Select label="Keep the originals after trimming or joining" value={String(binDays)} disabled={!settings} options={[...[...new Set([1, 3, 7, 14, 30, binDays])].filter((d) => d > 0).sort((a, b) => a - b).map((d) => [String(d), count(d, 'day')] as const), ['0', 'For ever'] as const]} onChange={(v) => void p.onUpdateCaptureRules?.({ recycleBinDays: Number(v) }, v === '0' ? 'Originals are kept for ever' : `Originals are kept ${count(Number(v), 'day')}`)} />
                </Row>
              </S>
              <S id="backup">
                <Row label="Copy of the library list" hint="Names, stars, notes and results, without the videos">
                  <Btn size="sm" onClick={() => setCopies(true)}>All copies</Btn>
                  <Btn size="sm" disabled={copying} onClick={() => void copy()}>{copying ? 'Saving…' : 'Make a copy'}</Btn>
                </Row>
              </S>
              {saved && <p className={saved.ok ? 'se-note' : 'se-err'} role={saved.ok ? 'status' : 'alert'} style={{ overflowWrap: 'anywhere' }}>{saved.text}</p>}
            </Panel>
          )],
        ]}
      />
      {clean && (
        <CleanupDialog
          action={clean.action}
          title={clean.title}
          days={days}
          disk={disk}
          onClose={() => setClean(null)}
          onDone={(next, message) => {
            setClean(null);
            if (next) setDisk(next);
            else void load();
            p.onToast?.(message, 'mint');
            p.onLibraryChanged?.();
          }}
        />
      )}
      {plan && !auto && <AutoDeleteDialog plan={plan} limit={limit} busy={busy} error={error} onClose={() => setPlan(null)} onYes={() => void save({ autoQuotaDeleteEnabled: true }).then((ok) => ok && setPlan(null))} />}
      {bin && <BinDialog onToast={p.onToast} onClose={() => setBin(false)} onBack={() => { p.onLibraryChanged?.(); void load(); }} onEmpty={() => { setBin(false); setClean(DELETED); }} />}
      {copies && <BackupsDialog onReveal={p.onReveal} onClose={() => setCopies(false)} />}
    </>
  );
}
