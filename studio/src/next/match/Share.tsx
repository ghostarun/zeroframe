/** Everything that turns the selected part into a file: format, plan, sound, preview, progress. */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { api } from '../../api';
import type { ExportPreset } from '../../types';
import { mmss, size } from '../lib';
import { nameOf } from '../shelf';
import { Btn, Icon, Pop, SwitchRow } from '../ui';
import { useMx } from './useMatchScreen';

const FORMATS: ReadonlyArray<readonly [ExportPreset, string, string]> = [
  ['discord_10mb', 'Discord, up to 10 MB', 'Works for everyone'],
  ['discord_25mb', 'Discord, up to 25 MB', 'Better picture, for servers that allow it'],
  ['shorts_9x16', 'Upright video', 'For Shorts, Reels and TikTok'],
  ['exact_trim', 'Full quality', 'Same picture size as the recording'],
  ['fast_trim', 'Exact copy', 'Not converted at all, done in a moment'],
];

/** The same boxes the exporter cuts out (services/exporter.ts, shorts_9x16): [x, y, w, h] of the picture, then width and place on 1080 x 1920. */
type Box = readonly [readonly [number, number, number, number], number, 'tr' | 'bl' | 'bc', number];
const FEED: Record<string, readonly [Box, Box]> = {
  overwatch2: [[[0.72, 0.068, 0.27, 0.24], 540, 'tr', 190], [[0.015, 0.785, 0.22, 0.165], 480, 'bl', 40]],
  the_finals: [[[0.74, 0.038, 0.245, 0.12], 520, 'tr', 150], [[0.02, 0.75, 0.225, 0.215], 460, 'bl', 30]],
  other: [[[0.73, 0.055, 0.26, 0.21], 520, 'tr', 160], [[0.3, 0.85, 0.4, 0.14], 680, 'bc', 36]],
};

/** Live picture of the export, painted from the video on the page. While a game is open it stands still. */
function Preview({ upright, feed, game, still }: { upright: boolean; feed: boolean; game: string; still: boolean }) {
  const { s } = useMx();
  const box = useRef<HTMLCanvasElement | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const c = box.current;
    const x = c?.getContext('2d');
    if (!c || !x) return;
    let raf = 0;
    let last = 0;
    const paint = (t: number) => {
      const v = s.videoRef.current;
      const can = Boolean(v && v.readyState >= 2 && v.videoWidth);
      if (!still || !can) raf = requestAnimationFrame(paint);
      if (t - last < 60) return;
      last = t;
      if (!v || !can) return;
      setReady(true);
      const [vw, vh] = [v.videoWidth, v.videoHeight];
      if (!upright) return void x.drawImage(v, 0, 0, c.width, c.height);
      const k = c.width / 1080;
      const w = vh * (9 / 16);
      if (!feed) {
        x.filter = `blur(${24 * k}px)`;
        x.drawImage(v, (vw - w) / 2, 0, w, vh, -20 * k, -20 * k, c.width + 40 * k, c.height + 40 * k);
        x.filter = 'none';
        const h = c.width * (vh / vw);
        return void x.drawImage(v, 0, (c.height - h) / 2, c.width, h);
      }
      x.drawImage(v, (vw - w) / 2, 0, w, vh, 0, 0, c.width, c.height);
      for (const [[bx, by, bw, bh], width, at, edge] of FEED[game] ?? FEED.other!) {
        const dw = width * k;
        const dh = dw * ((bh * vh) / (bw * vw));
        const dx = at === 'tr' ? c.width - dw - 18 * k : at === 'bl' ? 24 * k : (c.width - dw) / 2;
        const dy = at === 'tr' ? edge * k : c.height - dh - edge * k;
        x.fillStyle = '#0a0c10';
        x.fillRect(dx - 3 * k, dy - 3 * k, dw + 6 * k, dh + 6 * k);
        x.drawImage(v, bx * vw, by * vh, bw * vw, bh * vh, dx, dy, dw, dh);
      }
    };
    raf = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(raf);
  }, [upright, feed, game, still]);
  return <>{!ready && <p className="dim">The preview shows up when the video is ready.</p>}<canvas ref={box} hidden={!ready} role="img" className={upright ? 'up' : ''} width={upright ? 540 : 640} height={upright ? 960 : 360} aria-label="How the export looks" /></>;
}

export function Share({ anchor }: { anchor: RefObject<HTMLSpanElement> }) {
  const { s, open, cam } = useMx();
  return (
    <span ref={anchor} style={{ display: 'contents' }}>
      <Pop label="Share" className="mx-share" button={(o, t) => (
        <Btn size="sm" kind="primary" disabled={!s.selectedClip || s.clipFileMissing} aria-expanded={o} title="Make a file of the selected part (E)" onClick={t}>
          <Icon n="share" />{s.exporting ? (s.exportProgress?.percent != null ? `${s.exportProgress.percent} %` : 'Exporting…') : 'Share'}
        </Btn>
      )}>
        {(close) => <Body close={close} name={open ? nameOf(open) : 'The selected part'} hasCam={Boolean(cam.part)} />}
      </Pop>
    </span>
  );
}

function Body({ close, name, hasCam }: { close: () => void; name: string; hasCam: boolean }) {
  const { s, cam } = useMx();
  const rec = s.selectedClip;
  if (!rec) return null;
  const { exportPreset: preset, exportPlan: plan, hudRemix, sound, soundWithMix, exporting, exportProgress } = s;
  const len = Math.max(0, s.trimEnd - s.trimStart);
  const webcam = cam.state.enabled && hasCam;
  // The upright video is made with 10 Mbit/s plus sound; a copy weighs its share of the recording.
  const about = (p: ExportPreset): string | null =>
    p === 'shorts_9x16' ? `about ${size(len * 1.27e6)}` : p === 'fast_trim' && rec.duration_sec > 0 && !webcam ? `about ${size((rec.size_bytes * len) / rec.duration_sec)}` : null;
  const facts = preset === 'shorts_9x16' ? '1080 x 1920' : plan ? `${plan.recommendedHeight}p, ${plan.recommendedFps} pictures per second` : `${rec.height}p, ${Math.round(rec.fps)} pictures per second`;
  const weight = plan ? `about ${plan.estimatedFinalMb.toFixed(1)} MB` : about(preset) ?? 'size known when it is done';
  const done = s.lastCompletedExport?.clip_id === rec.id ? s.lastCompletedExport : null;
  const pick = (p: ExportPreset) => { s.setExportPreset(p); s.setExportDoneCopied(false); };
  const copy = (id: string) => api.copyExportToClipboard(id).then(
    (r) => { s.setExportDoneCopied(r.copied); if (!r.copied) s.notify('It could not be copied. Show the file instead.'); },
    (e) => s.notifyError(e, 'It could not be copied.'),
  );
  return (
    <>
      <div className="mx-sh">
        <div>
          <div className="mx-shh"><h2>{name}</h2><span className="dim">{mmss(s.trimStart, true)} to {mmss(s.trimEnd, true)}, {len.toFixed(1)} s</span></div>
          <div role="radiogroup" aria-label="Format">
            {FORMATS.map(([id, title, hint]) => (
              <button key={id} type="button" role="radio" aria-checked={preset === id} className={`mx-fmt ${preset === id ? 'on' : ''}`} data-focus={preset === id ? '' : undefined} disabled={exporting} onClick={() => pick(id)}>
                <i /><span>{title}<small>{hint}</small></span>{about(id) && <em className="dim">{about(id)}</em>}
              </button>
            ))}
          </div>
          <p className="mx-say">{facts}, {weight}.{plan?.qualityRating === 'tight' ? ' A shorter part would look better.' : ''}{webcam ? ' With your webcam, which takes a little longer.' : ''}</p>
          <p className="mx-say dim">{sound.text}{sound.kind === 'all' && soundWithMix.kind === 'mix' && <> <button type="button" className="lk u" onClick={() => pick('exact_trim')}>Use full quality to choose the sound</button></>}</p>
        </div>
        <div className="mx-pv">
          <Preview upright={preset === 'shorts_9x16'} feed={hudRemix} game={rec.game} still={s.previewsPaused} />
          {preset === 'shorts_9x16' && <SwitchRow on={hudRemix} onChange={s.setHudRemix} label="Kill feed and health" />}
          {hasCam && <SwitchRow on={cam.state.enabled} onChange={(v) => cam.set({ enabled: v })} label="Webcam" />}
        </div>
      </div>
      {exporting && (
        <div className="mx-prog" role="status">
          <span className="lv"><i style={{ width: `${exportProgress?.percent ?? 3}%` }} /></span>
          <span>{exportProgress?.percent != null ? `${exportProgress.percent} %` : 'Starting…'}</span>
          <Btn size="sm" onClick={() => void s.handleCancelExport()}>Cancel</Btn>
        </div>
      )}
      {done && !exporting && (
        <div className="mx-prog" role="status">
          <span><b>{s.exportDoneCopied ? 'Done and copied. Paste it with Ctrl+V.' : 'Done.'}</b> {done.actual_mb != null && <span className="dim">{done.actual_mb.toFixed(1)} MB</span>}</span>
          <span className="sp" />
          <Btn size="sm" onClick={() => { close(); s.setPreviewExportOpen(true); }}>Watch it</Btn>
          <Btn size="sm" onClick={() => void copy(done.id)}>Copy</Btn>
          <Btn size="sm" onClick={() => s.handleRevealFile(done.output_path)}>Show file</Btn>
        </div>
      )}
      <div className="row mx-shf">
        <Btn kind="primary" disabled={exporting || len < 0.5} onClick={() => void s.handleExportAndCopy()}>{exporting ? 'Exporting…' : preset.startsWith('discord') ? 'Export and copy for Discord' : 'Export and copy'}</Btn>
        <span className="sp" />
        <Btn onClick={() => { close(); s.setExportsOpen(true); }}>All exports</Btn>
        <Btn title="Changes the recording itself to MP4 or another format" onClick={() => { close(); s.setConvertOpen(true); }}>Convert the recording</Btn>
      </div>
    </>
  );
}
