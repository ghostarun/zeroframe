/** Archive: matches made small. What was in them stays visible as pictures and names, even while their drive is away. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import type { ZeroFrameSettings } from '../../types';
import { useStudio } from '../../state/studioState';
import { clock, gameName, mmss, nightDay, nightOf, plural, resultClass, resultOf, resultText, size } from '../lib';
import { Btn, GameLogo, Icon, IconBtn, Pop, Row, Seg, Select, Thumb } from '../ui';
import { archiveApi, archiveName, jobText, pictureUrl, useArchive, videoUrl, type ArchiveItem, type ArchiveJob } from './archive';
import './archive.css';

let lastId: string | null = null;

const day = (iso: string): string => {
  const d = new Date(iso);
  return `${nightDay(nightOf(iso))}${d.getFullYear() === new Date().getFullYear() ? '' : ` ${d.getFullYear()}`}`;
};
const cover = (i: ArchiveItem): string | null => {
  const name = (i.clips.find((c) => c.kept && c.picture) ?? i.clips.find((c) => !c.death && c.picture))?.picture ?? i.overview[2]?.picture ?? i.overview[0]?.picture;
  return name ? pictureUrl(i, name) : null;
};

function Jobs({ jobs, onChanged }: { jobs: ArchiveJob[]; onChanged: () => void }) {
  const { notifyError } = useStudio();
  const now = [...jobs].sort((a, b) => Number(a.state === 'queued') - Number(b.state === 'queued'));
  const act = (work: Promise<unknown>) => void work.catch((err) => notifyError(err, 'This did not work.')).finally(onChanged);
  return (
    <div className="panel ar-jobs" role="status">
      {now.slice(0, 3).map((j) => (
        <div key={j.matchId}>
          <b>{j.title}</b>
          <span className={j.state === 'failed' ? 'loss' : 'dim'}>{jobText(j)}</span>
          {j.state === 'shrinking' || j.state === 'checking' ? <span className="lv"><i style={{ width: `${j.progress * 100}%` }} /></span> : <span className="sp" />}
          {j.state === 'failed' && <Btn size="sm" onClick={() => act(archiveApi.add([j.matchId]))}>Try again</Btn>}
          <Btn size="sm" onClick={() => act(archiveApi.cancel(j.matchId))}>{j.state === 'failed' ? 'Close' : 'Cancel'}</Btn>
        </div>
      ))}
      {now.length > 3 && <span className="dim">and {now.length - 3} more after that</span>}
    </div>
  );
}

function Options({ folder, onChanged }: { folder: string; onChanged: () => void }) {
  const s = useStudio();
  const { settings } = s;
  const save = async (patch: Partial<ZeroFrameSettings>) => {
    try {
      s.setSettings((await api.updateSettings(patch)).settings);
      onChanged();
    } catch (err) {
      s.notifyError(err, 'The setting could not be saved.');
    }
  };
  const days = settings?.autoArchiveDays ?? 0;
  return (
    <Pop label="Archive settings" width="32rem" button={(open, toggle) => <IconBtn n="gear" label="Archive settings" aria-expanded={open} aria-haspopup="dialog" onClick={toggle} />}>
      {(close) => (
        <div className="ar-set">
          <Row label="Folder for new archives" hint={<span className="ar-path">{folder}</span>}>
            <Btn size="sm" onClick={() => { close(); s.pickArchiveFolder(); }}>Change</Btn>
          </Row>
          {settings?.archiveDir && <button type="button" className="lk u" onClick={() => void save({ archiveDir: '' })}>Use the clips folder again</button>}
          <Row label="Picture" hint="Smaller files get visibly softer in hectic fights">
            <Select label="Picture" value={settings?.archiveQuality ?? 'sharp'} options={[['sharp', 'Sharper'], ['small', 'Smaller file']]} onChange={(v) => void save({ archiveQuality: v })} />
          </Row>
          <Row label="Archive old matches by itself" hint="Not your 3 newest, and none with a pin, a star or a kept clip">
            <Select label="Archive old matches by itself" value={String(days)} options={[['0', 'Off'], ...[...new Set([7, 14, 30, 60, 90, days])].filter((d) => d > 0).sort((a, b) => a - b).map((d) => [String(d), `After ${plural(d, 'day')}`] as const)]} onChange={(v) => void save({ autoArchiveDays: Number(v) })} />
          </Row>
        </div>
      )}
    </Pop>
  );
}

function Detail({ item, onChanged }: { item: ArchiveItem; onChanged: () => void }) {
  const s = useStudio();
  const [tab, setTab] = useState<'clips' | 'all'>(item.clips.length ? 'clips' : 'all');
  const [at, setAt] = useState<{ video: number; sec: number; key: string; picture: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [bad, setBad] = useState(false);
  const video = useRef<HTMLVideoElement | null>(null);
  const name = archiveName(item);
  const res = resultOf(item);
  const tiles = tab === 'clips'
    ? item.clips.map((c, i) => ({ key: `c${i}`, picture: c.picture, video: c.video, sec: c.startSec, title: c.name, under: `${mmss(c.startSec)}${c.kept ? ', kept' : ''}`, note: c.note }))
    : item.overview.map((o, i) => ({ key: `o${i}`, picture: o.picture, video: o.video, sec: o.sec, title: mmss(o.sec), under: '', note: '' }));

  useEffect(() => {
    const v = video.current;
    if (!v || !at) return;
    const go = () => { v.currentTime = at.sec; void v.play().catch(() => {}); };
    if (v.readyState >= 1) return go();
    v.addEventListener('loadedmetadata', go, { once: true });
    return () => v.removeEventListener('loadedmetadata', go);
  }, [at]);

  const back = async () => {
    setBusy(true);
    try {
      // The file is moved, so nothing may read it.
      video.current?.removeAttribute('src');
      video.current?.load();
      await archiveApi.restore(item.id);
      await s.refreshMatches();
      s.notify(`${name} is back in your library.`, 'mint');
    } catch (err) {
      s.notifyError(err, 'The match could not be brought back.');
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const remove = async () => {
    const yes = await s.askConfirm({ title: `Delete ${name} for good?`, message: `The video, the names and the pictures of this archived match go, ${size(item.archivedBytes)}. It cannot be brought back.`, confirmLabel: 'Delete for good', danger: true });
    if (!yes) return;
    setBusy(true);
    try {
      video.current?.removeAttribute('src');
      video.current?.load();
      await archiveApi.remove(item.id);
      s.notify(`${name} is deleted.`, 'mint');
    } catch (err) {
      s.notifyError(err, 'The match could not be deleted.');
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const poster = at?.picture ? pictureUrl(item, at.picture) : cover(item);
  const stats = [['k', 'kills'], ['e', 'elims'], ['d', 'deaths'], ['a', 'assists']].flatMap(([k, w]) => (item.stats?.[k!] != null ? [`${item.stats[k!]} ${w}`] : []));
  return (
    <section className="panel ar-look" aria-label={name}>
      <header>
        <div>
          <h2>{name} <b className={resultClass(res)}>{res ? resultText(res) : ''}{item.score ? ` ${item.score}` : ''}</b></h2>
          <span className="dim">{[gameName(item.game), item.hero, `${day(item.startedAt)}, ${clock(item.startedAt)}`, mmss(item.durationSec), ...stats].filter(Boolean).join(', ')}</span>
        </div>
        <Btn kind="primary" disabled={busy || !item.reachable} title="Puts the match back into your library, with the small video" onClick={() => void back()}>{busy ? 'Working…' : 'Bring back'}</Btn>
        <Btn disabled={!item.reachable} title={item.folder} onClick={() => s.handleRevealFile(item.folder)}>Show folder</Btn>
        <IconBtn n="bin" label="Delete for good" size={undefined} disabled={busy} onClick={() => void remove()} />
      </header>
      <div className="ar-stage">
        {item.reachable && !bad
          ? <video ref={video} key={`${item.id}-${at?.video ?? 0}`} controls preload="metadata" poster={poster ?? undefined} src={videoUrl(item, at?.video ?? 0)} onError={() => { if (video.current?.getAttribute('src')) setBad(true); }} />
          : <><Thumb src={poster} /><p>{item.reachable ? 'This video cannot be played here. Show the folder and open it with your video player.' : 'The drive with this video is not connected, or its folder was moved. You still see what is in it.'}</p></>}
      </div>
      <div className="row ar-tabs">
        <Seg label="Pictures" value={tab} onChange={setTab} options={[['clips', `Clips ${item.clips.length}`], ['all', 'Whole match']]} />
        {item.notes && <span className="dim ar-note" title={item.notes}>{item.notes}</span>}
        <span className="dim sp">{item.shrunk ? `${size(item.originalBytes)} made ${size(item.archivedBytes)}` : `${size(item.archivedBytes)}, was small already`}</span>
      </div>
      <div className="scroll ar-tiles">
        {tiles.map((t) => (
          <button key={t.key} type="button" className={at?.key === t.key ? 'on' : ''} title={t.note || undefined} disabled={!item.reachable || bad} onClick={() => setAt({ video: t.video, sec: t.sec, key: t.key, picture: t.picture })}>
            <span className="ar-pic"><Thumb src={t.picture ? pictureUrl(item, t.picture) : null} /></span>
            <b>{t.title}</b>{t.under && <span className="dim">{t.under}</span>}
          </button>
        ))}
        {!tiles.length && <p className="dim">No clips were found in this match.</p>}
      </div>
    </section>
  );
}

export function ArchivePage({ tabs }: { tabs: JSX.Element }) {
  const { state, error, load } = useArchive();
  const [q, setQ] = useState('');
  const [openId, setOpenId] = useState(lastId);
  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return (state?.items ?? []).filter((i) => {
      const text = [archiveName(i), gameName(i.game), i.hero, i.notes, resultText(resultOf(i)), day(i.startedAt), ...i.clips.flatMap((c) => [c.name, c.note])].join(' ').toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }, [state, q]);
  const open = shown.find((i) => i.id === openId) ?? shown[0] ?? null;
  lastId = open?.id ?? lastId;
  const t = state?.totals;
  return (
    <div className="pg mt ar">
      <div className="mt-top">
        <div className="mt-title">
          <h1>Matches</h1>
          {tabs}
          {Boolean(t?.count) && <label className="mt-find"><Icon n="find" /><input type="search" value={q} placeholder="Map, hero or clip" aria-label="Find in the archive" onChange={(e) => setQ(e.target.value)} /></label>}
          <span className="sp" />
          {t && t.count > 0 && <span className="dim mt-sum">{plural(t.count, 'match')}, {size(t.archivedBytes)}{t.savedBytes > 1e7 && <>. <span className="win">{size(t.savedBytes)} saved</span></>}</span>}
          {state && <Options folder={state.folder} onChanged={() => void load()} />}
        </div>
      </div>
      {Boolean(state?.jobs.length) && <Jobs jobs={state!.jobs} onChanged={() => void load()} />}
      {!state ? <p className="dim ar-pad">{error ?? 'Loading the archive…'} {error && <button type="button" className="lk u" onClick={() => void load()}>Try again</button>}</p>
        : !t?.count ? (
          <div className="empty ar-pad">
            <h2>Nothing archived yet</h2>
            <p className="dim">An archived match takes less than half the space. Its clip names, notes, stats and pictures stay here, you can watch it, and you can bring it back. Tick matches in your library and press Archive, or let ZeroFrame do it for old matches in the settings on the right.</p>
          </div>
        ) : !open ? <p className="dim ar-pad">Nothing fits. <button type="button" className="lk u" onClick={() => setQ('')}>Clear the search</button></p> : (
          <div className="ar-w">
            <div className="scroll ar-list" role="list">
              {shown.map((i) => {
                const r = resultOf(i);
                return (
                  <button key={i.id} type="button" role="listitem" className={i.id === open.id ? 'on' : ''} aria-current={i.id === open.id} onClick={() => setOpenId(i.id)}>
                    <span className="ar-pic"><Thumb src={cover(i)} /></span>
                    <span className="ar-t">
                      <b><GameLogo game={i.game} name={gameName(i.game)} />{archiveName(i)}</b>
                      <span className="dim">{r && <span className={resultClass(r)}>{resultText(r)}, </span>}{day(i.startedAt)}</span>
                      <span className="dim">{plural(i.clips.length, 'clip')}, {size(i.archivedBytes)}{!i.reachable && <span className="ac"> Not connected</span>}</span>
                    </span>
                  </button>
                );
              })}
            </div>
            <Detail key={open.id} item={open} onChanged={() => void load()} />
          </div>
        )}
    </div>
  );
}
