// Building blocks of the Squad page: styles, icons, small helpers.
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { squadApi } from '../../squadApi';
import type { SquadPerson } from '../../squadApi';
import { useEscapeKey } from '../../useEscapeKey';
import { useFocusTrap } from '../../useFocusTrap';

export type Notify = (text: string, tone?: 'info' | 'error') => void;
export type RunFn = <T>(key: string, fn: () => Promise<T>, okMessage?: string) => Promise<T | null>;

// ---------------------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------------------
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / 1024 ** 2;
  if (mb < 1000) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

export function formatDuration(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return '';
  const total = Math.round(sec);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** "1:20" or "80" in seconds; null when it is not a time. */
export function parseTime(text: string): number | null {
  const m = /^\s*(?:(\d{1,3}):)?(\d{1,4})\s*$/.exec(text);
  if (!m) return null;
  const sec = Number(m[2]);
  if (m[1] !== undefined && sec > 59) return null;
  return Number(m[1] ?? 0) * 60 + sec;
}

export function timeAgo(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const min = Math.max(0, Date.now() - t) / 60_000;
  if (min < 1) return 'just now';
  if (min < 60) return `${Math.floor(min)} min ago`;
  if (min < 1440) return `${Math.floor(min / 60)} h ago`;
  const days = Math.floor(min / 1440);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}

export function dayAndTime(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(new Date()) - start(d)) / 86_400_000);
  if (days === 0) return `today, ${time}`;
  if (days === 1) return `yesterday, ${time}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${time}`;
}

/** "Mika", "Mika and Tove", "Mika, Tove and Pilar" */
export function nameList(names: string[]): string {
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* refused, for example without focus: the old way below */ }
  const box = document.createElement('textarea');
  box.value = text;
  box.style.cssText = 'position:fixed;opacity:0';
  // Inside an open dialog, or its focus trap takes the selection away.
  (document.querySelector('.sq-dialog') ?? document.body).appendChild(box);
  box.focus();
  box.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    box.remove();
  }
}

// ---------------------------------------------------------------------------------------
// Pictures and videos live on the host's PC behind links that run out after 15 minutes
// ---------------------------------------------------------------------------------------
interface Signed { streamUrl: string; thumbUrl: string | null; expiresAtMs: number }
const signed = new Map<string, Promise<Signed>>();

export function forgetSignedUrls(): void {
  signed.clear();
}

export function signedUrls(assetId: string, fresh = false): Promise<Signed> {
  const known = fresh ? undefined : signed.get(assetId);
  if (known) return known.then((s) => (s.expiresAtMs - Date.now() > 60_000 ? s : signedUrls(assetId, true)));
  const next = squadApi.signAsset(assetId);
  signed.set(assetId, next);
  next.catch(() => {
    if (signed.get(assetId) === next) signed.delete(assetId);
  });
  return next;
}

export function AssetThumb({ assetId, hasThumb, children }: { assetId: string; hasThumb: boolean; children?: ReactNode }) {
  const [url, setUrl] = useState<string | null>(null);
  const retried = useRef(false);
  useEffect(() => {
    if (!hasThumb) return;
    let gone = false;
    signedUrls(assetId).then((s) => { if (!gone) setUrl(s.thumbUrl); }).catch(() => undefined);
    return () => { gone = true; };
  }, [assetId, hasThumb]);
  // A picture far down is asked for when it comes into view, and its link may have run out by then.
  const again = () => {
    setUrl(null);
    if (retried.current) return;
    retried.current = true;
    signedUrls(assetId, true).then((s) => setUrl(s.thumbUrl)).catch(() => undefined);
  };
  return (
    <span className="sq-thumb">
      {url ? <img src={url} alt="" loading="lazy" onError={again} /> : <Icon name="play" />}
      {children}
    </span>
  );
}

// ---------------------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------------------
const ICONS = {
  play: 'M7 4.5v15l12-7.5z',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6 6 18',
  check: 'm5 12.500 4.500 4.500L19 7.500',
  search: 'M17.500 11a6.500 6.500 0 1 1-13 0 6.500 6.500 0 0 1 13 0M20 20l-4.400-4.400',
  link: 'M10 14a4.500 4.500 0 0 0 6.400 0l3-3A4.500 4.500 0 0 0 13 4.600l-1 1M14 10a4.500 4.500 0 0 0-6.400 0l-3 3A4.500 4.500 0 0 0 11 19.400l1-1',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  watch: 'M5 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M3 20h18M10 7.500v5l4-2.500z',
  fire: 'M8.500 14.500A2.500 2.500 0 0 0 11 12c0-1.380-.5-2-1-3-1.070-2.140-.22-4.050 2-6 .5 2.500 2 4.900 4 6.500s3 3.500 3 5.500a7 7 0 1 1-14 0c0-1.150.43-2.290 1-3a2.500 2.500 0 0 0 2.500 2.500z',
  skull: 'M15 22a1 1 0 0 0 1-1v-1a2 2 0 0 0 1.560-3.250 8 8 0 1 0-11.120 0A2 2 0 0 0 8 20v1a1 1 0 0 0 1 1zM9 11v2M15 11v2M12.500 17l-.5-1-.5 1z',
  laugh: 'M21.500 12a9.500 9.500 0 1 1-19 0 9.500 9.500 0 0 1 19 0M18 13a6 6 0 0 1-12 0zM9 9v.01M15 9v.01',
  trophy: 'M6 9H4.500a2.500 2.500 0 0 1 0-5H6M18 9h1.500a2.500 2.500 0 0 0 0-5H18M5 21.500h14M10 14.700V17c0 1-2 1.500-2.500 4.500M14 14.700V17c0 1 2 1.500 2.500 4.500M18 2.500H6V9a6 6 0 0 0 12 0z',
} as const;
export type IconName = keyof typeof ICONS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className={`sq-icon${name === 'play' ? ' solid' : ''}`} viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

export function Avatar({ person, small, state }: { person: Pick<SquadPerson, 'displayName' | 'colorHex'>; small?: boolean; state?: 'online' | 'playing' | 'offline' }) {
  return (
    <span className={`sq-av${small ? ' small' : ''}${state ? ` ${state}` : ''}`} style={{ background: person.colorHex }} title={small ? person.displayName : undefined}>
      {(Array.from(person.displayName.trim())[0] ?? '?').toUpperCase()}
    </span>
  );
}

export function Bar({ value, max, tone, label }: { value: number; max: number; tone?: 'quiet' | 'bad'; label: string }) {
  const part = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  return (
    <div className={`sq-bar${tone ? ` ${tone}` : ''}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(part * 100)}>
      <span style={{ transform: `scaleX(${part})` }} />
    </div>
  );
}

export function Empty({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="sq-empty">
      <h3>{title}</h3>
      <p>{children}</p>
      {action}
    </div>
  );
}

export function Dialog({ title, wide, onClose, children }: { title: string; wide?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useFocusTrap(true, ref);
  useEscapeKey(true, onClose);
  return (
    <div className="sq-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className={`sq-dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="sq-dialog-head">
          <h3>{title}</h3>
          <button type="button" className="sq-iconbtn" onClick={onClose} aria-label="Close"><Icon name="close" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Styles: no blur, no glow, no endless animation, so an open page costs nothing while it is idle.
// ---------------------------------------------------------------------------------------
export const SQUAD_CSS = `
.sq { height: 100%; min-height: 0; color: var(--ink); font-size: 14px; line-height: 1.45; }
.sq h2, .sq h3, .sq p, .sq ul { margin: 0; padding: 0; } .sq ul { list-style: none; }
.sq button { font-family: inherit; }
.sq :focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.sq-page { display: grid; grid-template-columns: minmax(0, 1fr) 300px; height: 100%; min-height: 0; }
.sq-page.single { grid-template-columns: minmax(0, 1fr); }
.sq-main { overflow-y: auto; padding: 30px 40px 40px; min-width: 0; scrollbar-gutter: stable; }
.sq-main > * { max-width: 1240px; }
.sq-single .sq-main > * { margin-inline: auto; max-width: 1040px; }
.sq-icon { width: 18px; height: 18px; flex: none; display: block; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
.sq-icon.solid { fill: currentColor; stroke: none; }
.sq-row { display: flex; align-items: center; gap: 8px; min-width: 0; } .sq-grow { flex: 1; min-width: 0; }
.sq-cut { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.sq-dim { color: var(--ink-muted); font-size: 13px; } .sq-bad { color: var(--danger); } .sq-num { font-variant-numeric: tabular-nums; }

.sq-btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 36px; padding: 0 14px; border: 0; border-radius: 8px; background: var(--surface-2); color: var(--ink); font-size: 14px; font-weight: 600; white-space: nowrap; }
.sq-btn:hover:not(:disabled) { background: var(--bg-btn-hover); }
.sq-btn.main { background: var(--accent); color: var(--ink-on-accent); } .sq-btn.main:hover:not(:disabled) { background: color-mix(in srgb, var(--accent) 86%, #fff); }
.sq-btn.quiet { background: none; color: var(--ink-muted); padding: 0 10px; } .sq-btn.quiet:hover:not(:disabled) { background: var(--surface-2); color: var(--ink); }
.sq-btn.small { min-height: 30px; padding: 0 11px; font-size: 13px; }
.sq-btn.big { min-height: 44px; padding: 0 20px; font-size: 15px; }
.sq-btn.bad { color: var(--danger); }
.sq-btn:disabled { background: var(--surface-1); color: var(--ink-muted); cursor: default; opacity: .75; }
.sq-iconbtn { display: grid; place-items: center; width: 32px; height: 32px; flex: none; border: 0; border-radius: 8px; background: none; color: var(--ink-muted); }
.sq-iconbtn:hover { background: var(--surface-2); color: var(--ink); }
.sq-input { width: 100%; min-height: 40px; box-sizing: border-box; padding: 0 12px; border: 1px solid color-mix(in srgb, var(--ink) 34%, var(--bg-stage)); border-radius: 8px; background: var(--bg-input); color: var(--ink); font: inherit; }
.sq-input::placeholder { color: var(--ink-muted); }
.sq-field { display: block; } .sq-field > span { display: block; margin-bottom: 6px; font-size: 13px; font-weight: 600; } .sq-field > span em { font-style: normal; font-weight: 400; color: var(--ink-muted); }
.sq-field > span.sq-row { display: flex; font-weight: 400; } .sq-check { display: flex; align-items: flex-start; gap: 10px; } .sq-check input { width: 18px; height: 18px; margin: 1px 0 0; accent-color: var(--accent); color-scheme: dark; flex: none; }
.sq-seg { display: inline-flex; flex-wrap: wrap; padding: 3px; border-radius: 8px; background: var(--surface-1); }
.sq-seg button { min-height: 28px; padding: 0 10px; border: 0; border-radius: 6px; background: none; color: var(--ink-muted); font-size: 13px; font-weight: 600; }
.sq-seg button[aria-pressed="true"] { background: var(--bg-btn-hover); color: var(--ink); }

.sq-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 24px; flex-wrap: wrap; }
.sq-head h2 { font-size: 28px; font-weight: 600; line-height: 1.2; letter-spacing: -.01em; }
.sq-head p { margin-top: 4px; color: var(--ink-muted); }
.sq-tabs { display: flex; flex-wrap: wrap; gap: 4px 26px; margin: 22px 0 18px; }
.sq-tabs button { padding: 6px 0; border: 0; border-bottom: 2px solid transparent; background: none; color: var(--ink-muted); font-size: 15px; font-weight: 600; }
.sq-tabs button:hover { color: var(--ink); } .sq-tabs button[aria-selected="true"] { color: var(--ink); border-color: var(--accent); }
.sq-tabs span { margin-left: 5px; font-weight: 500; color: var(--ink-muted); font-variant-numeric: tabular-nums; }
.sq-line { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; padding: 10px 10px 10px 16px; border-radius: 10px; background: var(--surface-1); }
.sq-line > p { flex: 1 1 260px; } .sq-line.error { background: var(--bg-muted-pill); color: var(--muted-pill-ink); }

.sq-stage { display: grid; grid-template-columns: minmax(0, 1.75fr) minmax(240px, 1fr); gap: 30px; }
.sq-player { aspect-ratio: 16 / 9; width: 100%; display: block; border-radius: 8px; background: #050506; overflow: hidden; object-fit: contain; }
div.sq-player { display: grid; place-items: center; align-content: center; gap: 12px; color: var(--ink-muted); }
.sq-info { display: flex; flex-direction: column; min-width: 0; }
.sq-info h3 { font-size: 24px; font-weight: 600; line-height: 1.2; letter-spacing: -.01em; overflow-wrap: anywhere; }
.sq-who { display: flex; align-items: center; gap: 10px; margin-top: 14px; } .sq-who b, .sq-tile b, .sq-person b { font-weight: 600; }
.sq-react { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-top: auto; padding-top: 18px; }
.sq-react button { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; min-height: 50px; border: 0; border-radius: 8px; background: var(--surface-1); color: var(--ink-muted); font-size: 12px; font-weight: 600; }
.sq-react button:hover:not(:disabled) { background: var(--surface-2); color: var(--ink); } .sq-react button[aria-pressed="true"] { background: var(--bg-quality-active); color: var(--accent); }
.sq-do { margin: 10px -12px 0; } .sq-do > button { display: grid; grid-template-columns: 20px minmax(0, 1fr); gap: 1px 14px; align-items: center; width: 100%; padding: 9px 12px; border: 0; border-radius: 8px; background: none; color: var(--ink); text-align: left; font-size: 14px; font-weight: 600; }
.sq-do > button:hover:not(:disabled) { background: var(--surface-1); } .sq-do small { grid-column: 2; font-size: 13px; font-weight: 400; color: var(--ink-muted); }
.sq-linkbox { margin: 4px 0 8px; padding: 12px; border-radius: 8px; background: var(--surface-1); display: grid; gap: 10px; justify-items: start; }
.sq-shelf { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 22px 18px; margin-top: 28px; }
.sq-tile { min-width: 0; padding: 0; border: 0; border-radius: 8px; background: none; color: var(--ink); text-align: left; font-size: 14px; }
.sq-tile > b { display: flex; align-items: center; gap: 7px; margin-top: 8px; } .sq-tile:hover > b { color: var(--accent); }
.sq-tile small { display: flex; justify-content: space-between; gap: 8px; color: var(--ink-muted); font-size: 13px; } .sq-tile small .sq-icon { width: 14px; height: 14px; }
.sq-new { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); flex: none; }
.sq-thumb { position: relative; display: grid; place-items: center; aspect-ratio: 16 / 9; border-radius: 6px; overflow: hidden; background: var(--surface-1); color: var(--ink-muted); }
.sq-thumb img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.sq-tag { position: absolute; right: 6px; bottom: 6px; padding: 0 5px; border-radius: 4px; background: rgba(0, 0, 0, .82); color: #fff; font-size: 12px; line-height: 18px; font-variant-numeric: tabular-nums; } .sq-tag.now { right: auto; left: 6px; background: var(--ink); color: #111; font-weight: 600; }

.sq-side { overflow-y: auto; display: flex; flex-direction: column; gap: 28px; padding: 32px 22px 20px; background: var(--bg-rail); }
.sq-side h3 { font-size: 16px; font-weight: 600; margin-bottom: 8px; }
.sq-person { display: flex; align-items: center; gap: 12px; padding: 7px 0; } .sq-person small { display: block; color: var(--ink-muted); font-size: 13px; line-height: 1.35; }
.sq-person .sq-iconbtn { opacity: 0; } .sq-person:hover .sq-iconbtn, .sq-person .sq-iconbtn:focus-visible { opacity: 1; }
.sq-av { position: relative; display: grid; place-items: center; width: 32px; height: 32px; flex: none; border-radius: 50%; color: #111; font-size: 13px; font-weight: 700; }
.sq-av.small { width: 22px; height: 22px; font-size: 12px; } .sq-avs { display: flex; } .sq-avs .sq-av + .sq-av { margin-left: -6px; box-shadow: 0 0 0 2px var(--bg-stage); }
.sq-av.online::after, .sq-av.playing::after { content: ""; position: absolute; right: -2px; bottom: -2px; width: 9px; height: 9px; border: 2px solid var(--bg-rail); border-radius: 50%; background: var(--mint); } .sq-av.playing::after { background: var(--accent); }
.sq-av.offline { background: var(--surface-2) !important; color: var(--ink-muted); }
.sq-job + .sq-job { margin-top: 14px; } .sq-job .sq-row { justify-content: space-between; min-height: 28px; } .sq-job b { font-weight: 600; }
.sq-bar { height: 3px; border-radius: 2px; background: var(--surface-2); overflow: hidden; margin: 5px 0; } .sq-bar > span { display: block; height: 100%; background: var(--accent); transform-origin: left; }
.sq-bar.quiet > span { background: var(--ink-muted); } .sq-bar.bad > span { background: var(--danger); }
.sq-foot { margin-top: auto; display: grid; gap: 12px; justify-items: start; } .sq-foot > div { width: 100%; } .sq-foot > .sq-btn, .sq-foot > .sq-row { margin-left: -10px; }

.sq .sq-lead { max-width: 66ch; margin-bottom: 8px; color: var(--ink-muted); }
.sq-item { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 10px 20px; padding: 16px 0; border-top: 1px solid var(--line-sep); } .sq-list > .sq-item:first-child { border-top: 0; }
.sq-item h3 { font-size: 16px; font-weight: 600; } .sq-item .wide { grid-column: 1 / -1; }
.sq-moments { display: flex; flex-wrap: wrap; gap: 8px; } .sq-moments .sq-btn { font-weight: 500; }
.sq-ask { display: grid; gap: 12px; padding: 14px; border-radius: 10px; background: var(--surface-1); } .sq-ask .sq-input { width: 110px; min-height: 36px; }
.sq-empty { max-width: 58ch; padding: 32px 0; } .sq-empty h3 { font-size: 20px; font-weight: 600; margin-bottom: 6px; } .sq-empty p { color: var(--ink-muted); } .sq-empty .sq-btn { margin-top: 16px; }

.sq-how { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 20px; margin: 24px 0 0; padding: 0; list-style: none; counter-reset: how; }
.sq-how li { counter-increment: how; line-height: 1.45; }
.sq-how li::before { content: counter(how); display: block; font-size: 22px; color: var(--accent); }
.sq-start h2 { font-size: 38px; font-weight: 600; line-height: 1.15; letter-spacing: -.02em; }
.sq-start > p { margin-top: 12px; max-width: 56ch; font-size: 16px; color: var(--ink-muted); }
.sq-two { display: grid; grid-template-columns: 1fr 1fr; gap: 32px 72px; margin-top: 34px; } .sq-two h3 { font-size: 20px; font-weight: 600; } .sq-two p { margin: 4px 0 18px; min-height: 42px; color: var(--ink-muted); }
.sq-stack { display: grid; gap: 14px; justify-items: start; } .sq-stack > .sq-field, .sq-stack > details { width: 100%; } .sq-stack details .sq-field { margin-top: 12px; } .sq-stack summary { width: fit-content; cursor: pointer; font-size: 13px; color: var(--ink-muted); }
.sq-steps { margin-top: 20px; display: grid; gap: 8px; color: var(--ink-muted); } .sq-steps li { display: flex; align-items: center; gap: 10px; } .sq-steps li.now { color: var(--ink); font-weight: 600; } .sq-steps i { width: 8px; height: 8px; margin: 0 5px; border-radius: 50%; background: var(--surface-2); flex: none; } .sq-steps .now i { background: var(--accent); }

.sq-backdrop { position: fixed; inset: 0; z-index: 90; display: grid; place-items: center; padding: 24px; background: rgba(0, 0, 0, .76); }
.sq-dialog { width: min(520px, 100%); max-height: calc(100vh - 48px); overflow-y: auto; box-sizing: border-box; padding: 22px 24px; border-radius: 14px; background: var(--surface-1); display: grid; gap: 16px; } .sq-dialog.wide { width: min(820px, 100%); }
.sq-dialog-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; } .sq-dialog h3 { font-size: 20px; font-weight: 600; }
.sq-dialog-end { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.sq-pick { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 14px; max-height: 320px; overflow-y: auto; padding: 4px; margin: 0 -4px; } .sq-pick .sq-tile[aria-pressed="true"] .sq-thumb { outline: 2px solid var(--accent); outline-offset: 2px; }

@media (max-width: 1280px) {
  .sq-page { grid-template-columns: minmax(0, 1fr) 250px; } .sq-page.single { grid-template-columns: minmax(0, 1fr); } .sq-main { padding: 24px 28px 32px; } .sq-side { padding: 26px 18px 18px; }
  .sq-stage { gap: 22px; grid-template-columns: minmax(0, 1.5fr) minmax(216px, 1fr); } .sq-info h3 { font-size: 19px; } .sq-do small { display: none; } .sq-react { padding-top: 12px; } .sq-react button { min-height: 44px; } .sq-two { gap: 32px 44px; }
}
@media (max-width: 960px) {
  .sq-page { display: block; overflow-y: auto; } .sq-main, .sq-side { overflow: visible; } .sq-stage, .sq-two { grid-template-columns: minmax(0, 1fr); }
}
`;
