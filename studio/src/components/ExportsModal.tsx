import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import type { ExportRecord } from '../types';
import { presetName } from '../next/clips/actions';
import { clock, nightDay, nightName, plural } from '../next/lib';
import { Sheet } from '../next/Sheet';
import { Btn, IconBtn, Item, Pop } from '../next/ui';
import { exportName } from '../utils/gameNames';
import type { ToastTone } from './ToastStack';

const hasFile = (e: ExportRecord): boolean => e.status === 'completed' && e.file_available !== false;

function statusText(e: ExportRecord): string {
  if (e.status === 'completed') return e.file_available === false ? 'The file is missing' : '';
  if (e.status === 'running') return e.progress_pct != null ? `Running, ${e.progress_pct}%` : 'Running';
  return e.waiting || e.error || (e.status === 'queued' ? 'Not started' : 'Failed');
}
/** The real day of the file, not the night it belongs to. */
const madeAt = (iso: string): string => {
  const d = new Date(iso);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const name = nightName(day);
  return `${name === 'Last night' ? 'Yesterday' : name === nightDay(day) && d.getFullYear() !== new Date().getFullYear() ? `${name} ${d.getFullYear()}` : name}, ${clock(iso)}`;
};

/** Everything that was exported on this PC, newest first. */
export function ExportsModal(props: {
  /** The export the footer waits for right now; the list is read again when it ends. */
  exportingId: string | null;
  onClose: () => void;
  onRevealFile: (filePath: string) => void;
  onNotify: (msg: string, tone?: ToastTone) => void;
}) {
  const { exportingId, onNotify } = props;
  const [items, setItems] = useState<ExportRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems((await api.listExports()).exports);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ZeroFrame did not answer.');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load, exportingId]);

  const missing = (items ?? []).filter((e) => e.status === 'completed' && e.file_available === false);
  const files = (items ?? []).filter(hasFile);
  const mb = files.reduce((sum, e) => sum + (e.actual_mb ?? 0), 0);

  // Percent of running exports. A waiting one is asked for less often: a game is open.
  const pollMs = (items ?? []).some((e) => e.status === 'running') ? 1500 : (items ?? []).some((e) => e.waiting) ? 10_000 : 0;
  useEffect(() => {
    if (!pollMs) return;
    const timer = window.setInterval(() => void load(), pollMs);
    return () => window.clearInterval(timer);
  }, [pollMs, load]);

  const run = async (id: string, action: () => Promise<void>) => {
    setBusyId(id);
    try {
      await action();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'That did not work.', 'error');
    } finally {
      setBusyId(null);
      setConfirmId(null);
    }
  };
  const copyFile = (e: ExportRecord) => void run(e.id, async () => {
    const r = await api.copyExportToClipboard(e.id);
    onNotify(r.copied ? 'Copied. Press Ctrl+V in Discord.' : r.error || 'It could not be copied.', r.copied ? 'mint' : 'error');
  });
  const copyPath = (e: ExportRecord) => void navigator.clipboard.writeText(e.output_path).then(
    () => onNotify('The place of the file is copied.', 'mint'),
    () => onNotify(`It could not be copied: ${e.output_path}`, 'error'),
  );

  return (
    <Sheet
      className="ex"
      width="58rem"
      title="Exports and files"
      onClose={props.onClose}
      tools={
        <>
          {files.length > 0 && <span className="dim">{plural(files.length, 'file')}, {mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`}</span>}
          {missing.length > 0 && (
            <Btn
              size="sm"
              title="Takes the exports whose file is gone off this list. No file is deleted."
              disabled={busyId !== null}
              onClick={() => void run('missing', async () => {
                for (const e of missing) await api.deleteExport(e.id, true);
                await load();
              })}
            >
              Clear {missing.length} missing
            </Btn>
          )}
        </>
      }
    >
      <div className="scroll ex-list">
        {error && <div role="alert" className="row pad"><span className="loss">The list could not be loaded: {error}</span><Btn size="sm" onClick={() => void load()}>Try again</Btn></div>}
        {!error && items === null && <p className="dim pad">Loading…</p>}
        {items?.length === 0 && <div className="empty"><h2>Nothing exported yet</h2><p className="dim">Press Share on a clip. The file then waits here, ready to play, copy or delete.</p></div>}
        {(items ?? []).map((e) => {
          const there = hasFile(e);
          const active = e.status === 'running' || Boolean(e.waiting);
          const text = statusText(e);
          const bad = !there && !active && e.status !== 'queued';
          return (
            <div key={e.id} className="ex-r">
              <div className="l">
                <IconBtn n={playingId === e.id ? 'x' : 'play'} label={playingId === e.id ? 'Close the video' : 'Play'} disabled={!there} aria-expanded={playingId === e.id} onClick={() => setPlayingId((id) => (id === e.id ? null : e.id))} />
                <span className="w">
                  <b title={e.output_path}>{exportName(e)}</b>
                  <small>{presetName(e.preset)}, {madeAt(e.created_at)}{text && <>, <span className={bad ? 'loss' : 'ac'} title={text}>{text}</span></>}</small>
                </span>
                {there && <span className="mb">{e.actual_mb != null ? `${e.actual_mb.toFixed(1)} MB` : 'Size not known'}</span>}
                {active ? (
                  <Btn size="sm" disabled={busyId === e.id} onClick={() => void run(e.id, async () => { await api.cancelExport(e.id); await load(); })}>Cancel</Btn>
                ) : confirmId === e.id ? (
                  <>
                    <Btn size="sm" onClick={() => setConfirmId(null)}>Keep</Btn>
                    <Btn
                      size="sm"
                      className="bad"
                      disabled={busyId === e.id}
                      onClick={() => void run(e.id, async () => {
                        const res = await api.deleteExport(e.id);
                        if (there && !res.fileDeleted) onNotify('Taken off the list. The file is still on the disk.');
                        await load();
                      })}
                    >
                      {there ? 'Delete the file' : 'Take off the list'}
                    </Btn>
                  </>
                ) : (
                  <>
                    {there && <Btn size="sm" disabled={busyId === e.id} onClick={() => copyFile(e)} title="Copies the file, ready to paste">Copy</Btn>}
                    {there && <Btn size="sm" onClick={() => props.onRevealFile(e.output_path)}>Show in folder</Btn>}
                    {there && (
                      <Pop label="More" button={(open, toggle) => <IconBtn n="more" label="More" aria-expanded={open} aria-haspopup="dialog" onClick={toggle} />}>
                        {(close) => <Item hint={e.output_path} onClick={() => { close(); copyPath(e); }}>Copy where it is</Item>}
                      </Pop>
                    )}
                    {/* A file that plays cannot be deleted. */}
                    <IconBtn n="bin" label={there ? 'Delete this export. The recording it came from stays.' : 'Take it off the list'} onClick={() => { setPlayingId((id) => (id === e.id ? null : id)); setConfirmId(e.id); }} />
                  </>
                )}
              </div>
              {e.status === 'running' && e.progress_pct != null && <span className="lv"><i style={{ width: `${e.progress_pct}%` }} /></span>}
              {there && playingId === e.id && confirmId !== e.id && <video src={`/api/exports/${encodeURIComponent(e.id)}/stream`} controls autoPlay />}
            </div>
          );
        })}
      </div>
    </Sheet>
  );
}
