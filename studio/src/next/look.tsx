/** Backdrop, colours, transparency and text size. Kept on this PC, and the same for every page. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { useStudio } from '../state/studioState';
import { Btn, Icon, IconBtn, Range, Row, Seg, SwitchRow } from './ui';
import { matchThumb } from './lib';

type Bg = 'clip' | 'art' | 'photo' | 'plain';
export interface Look {
  bg: Bg; photo: string | null; theme: string; ac: string; ground: string;
  str: number; soft: number; panel: number; move: boolean;
  size: 'compact' | 'standard' | 'large'; cards: 'flat' | 'tinted' | 'elevated';
}
export const THEMES: Record<string, readonly [string, string]> = {
  Charcoal: ['#f2a474', '#151718'], Violet: ['#b9a0f0', '#17131f'], Gold: ['#e3bd63', '#19160e'], Emerald: ['#63cf9d', '#0e1814'], Sakura: ['#f0a0b8', '#1c1317'], 'Ice blue': ['#93cdec', '#10181d'],
  'Black and orange': ['#ff8d42', '#060606'], 'Black and red': ['#ff6b60', '#060606'], 'Black and amber': ['#fbb733', '#060606'], Mint: ['#a0e2c6', '#121917'], Cobalt: ['#86abff', '#0e1320'],
};
const START: Look = { bg: 'clip', photo: null, theme: 'Charcoal', ac: '', ground: '', str: 88, soft: 32, panel: 66, move: true, size: 'standard', cards: 'tinted' };
const KEY = 'zf_look_10';
const isColour = (v: unknown) => typeof v === 'string' && (v === '' || /^#[0-9a-f]{6}$/i.test(v));
const within = (v: unknown, a: number, b: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(a, Math.min(b, v)) : d);

function read(): Look {
  try {
    const s = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as Partial<Look> | null;
    if (!s) {
      // The text size of 9.1.0 goes on; its colours do not, because Charcoal is the new start.
      const size = window.localStorage.getItem('zf_font_size');
      return { ...START, size: size === 'compact' || size === 'large' ? size : 'standard' };
    }
    return {
      bg: (['clip', 'art', 'photo', 'plain'] as const).find((b) => b === s.bg) ?? START.bg,
      photo: typeof s.photo === 'string' ? s.photo : null,
      theme: s.theme && THEMES[s.theme] ? s.theme : START.theme,
      ac: isColour(s.ac) ? s.ac! : '', ground: isColour(s.ground) ? s.ground! : '',
      str: within(s.str, 10, 100, START.str), soft: within(s.soft, 0, 100, START.soft), panel: within(s.panel, 35, 100, START.panel),
      move: s.move !== false,
      size: (['compact', 'standard', 'large'] as const).find((b) => b === s.size) ?? START.size,
      cards: (['flat', 'tinted', 'elevated'] as const).find((b) => b === s.cards) ?? START.cards,
    };
  } catch {
    return START;
  }
}
let look = read();
const subs = new Set<() => void>();
const lum = (hex: string) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number]; return 0.3 * r + 0.59 * g + 0.11 * b; };
/** The own ground colour never gets so light that the text on it cannot be read. */
const darkEnough = (hex: string) => { const l = lum(hex); return l <= 0.16 ? hex : `#${[1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * (0.16 / l)).toString(16).padStart(2, '0')).join('')}`; };

export function applyLook(): void {
  const t = THEMES[look.theme] ?? THEMES.Charcoal!;
  const r = document.documentElement;
  const v = (k: string, x: string) => r.style.setProperty(k, x);
  const ac = look.ac || t[0];
  v('--ac', ac);
  v('--on-ac', lum(ac) > 0.42 ? '#1a1008' : '#ffffff');
  v('--g', darkEnough(look.ground || t[1]));
  v('--str', String(look.str / 100));
  v('--soft', `${look.soft * 0.8}px`);
  v('--softp', `${look.soft / 7}px`);
  v('--pa', `${look.panel}%`);
  const fs = { compact: 0.92, standard: 1, large: 1.12 }[look.size];
  v('--fs', String(fs));
  const base = Math.max(13, Math.min(23, Math.min(window.innerWidth / 100, window.innerHeight * 0.0178)));
  v('--old-zoom', String(Math.max(0.94, Math.min(1.6, (base * fs) / 16)).toFixed(3)));
  r.dataset.look = '10';
  r.dataset.cards = look.cards;
  r.dataset.bg = look.bg === 'photo' && !look.photo ? 'plain' : look.bg;
  r.dataset.theme = 'astra-charcoal';
  r.classList.toggle('zn-move', look.move);
}
export function setLook(p: Partial<Look>): void {
  look = { ...look, ...p };
  try { window.localStorage.setItem(KEY, JSON.stringify(look)); } catch { /* not remembered then */ }
  applyLook();
  subs.forEach((f) => f());
}
export const useLook = (): Look => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => look, () => look);
applyLook();
window.addEventListener('resize', applyLook);
const away = () => document.documentElement.classList.toggle('zn-away', !document.hasFocus() || document.hidden);
window.addEventListener('blur', away);
window.addEventListener('focus', away);
document.addEventListener('visibilitychange', away);

/* ---------- the backdrop ---------- */
let video: HTMLVideoElement | null = null;
let still: string | null = null;
const bgSubs = new Set<() => void>();
/** The page that plays a video gives it to the backdrop. Call with null when it leaves. */
export function backdropVideo(v: HTMLVideoElement | null): void {
  if (video === v) return;
  video = v;
  bgSubs.forEach((f) => f());
}
/** The picture behind everything while nothing plays. */
export function backdropStill(url: string | null): void {
  if (still === url) return;
  still = url;
  bgSubs.forEach((f) => f());
}

/** Kuwahara filter: flat, brush-like areas with kept edges. Runs once per picture, on a small copy. */
function paint(img: HTMLImageElement): string | null {
  const w = 400;
  const h = Math.round((w * img.naturalHeight) / Math.max(1, img.naturalWidth)) || 225;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true });
  if (!g) return null;
  g.filter = 'saturate(1.35) contrast(1.05)';
  g.drawImage(img, 0, 0, w, h);
  const src = g.getImageData(0, 0, w, h);
  const s = src.data;
  const out = g.createImageData(w, h);
  const o = out.data;
  const R = 4;
  // Sums over areas make every window cost the same.
  const W = w + 1;
  const sum = [0, 1, 2].map(() => new Float64Array(W * (h + 1)));
  const sq = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y += 1) {
    const row = [0, 0, 0, 0];
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      const l = s[i]! * 0.3 + s[i + 1]! * 0.59 + s[i + 2]! * 0.11;
      for (let k = 0; k < 3; k += 1) { row[k]! += s[i + k]!; sum[k]![(y + 1) * W + x + 1] = sum[k]![y * W + x + 1]! + row[k]!; }
      row[3]! += l * l;
      sq[(y + 1) * W + x + 1] = sq[y * W + x + 1]! + row[3]!;
    }
  }
  const area = (a: Float64Array, x0: number, y0: number, x1: number, y1: number) => a[(y1 + 1) * W + x1 + 1]! - a[y0 * W + x1 + 1]! - a[(y1 + 1) * W + x0]! + a[y0 * W + x0]!;
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
    let best = Infinity;
    const i = (y * w + x) * 4;
    for (const [dx, dy] of [[-R, -R], [0, -R], [-R, 0], [0, 0]] as const) {
      const x0 = Math.max(0, x + dx), y0 = Math.max(0, y + dy), x1 = Math.min(w - 1, x + dx + R), y1 = Math.min(h - 1, y + dy + R);
      const n = (x1 - x0 + 1) * (y1 - y0 + 1);
      const r = area(sum[0]!, x0, y0, x1, y1) / n, gr = area(sum[1]!, x0, y0, x1, y1) / n, b = area(sum[2]!, x0, y0, x1, y1) / n;
      const l = r * 0.3 + gr * 0.59 + b * 0.11;
      const v = area(sq, x0, y0, x1, y1) / n - l * l;
      if (v < best) { best = v; o[i] = r; o[i + 1] = gr; o[i + 2] = b; o[i + 3] = 255; }
    }
  }
  g.filter = 'none';
  g.putImageData(out, 0, 0);
  return c.toDataURL('image/jpeg', 0.9);
}
const paintings = new Map<string, string>();

export const photoUrl = (id: string) => `/api/look/backgrounds/${encodeURIComponent(id)}/image`;

export function Backdrop({ calm }: { /** A game is open: nothing moves and nothing is drawn. */ calm: boolean }) {
  const l = useLook();
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [, again] = useState(0);
  const [art, setArt] = useState<string | null>(null);
  useEffect(() => {
    const f = () => again((n) => n + 1);
    bgSubs.add(f);
    return () => { bgSubs.delete(f); };
  }, []);
  const v = video;
  const pic = still;

  useEffect(() => {
    if (l.bg !== 'clip') return;
    const g = canvas.current?.getContext('2d');
    if (!g) return;
    let gone = false;
    let handle = 0;
    let last = 0;
    if (pic) {
      const img = new Image();
      img.onload = () => { if (!gone && !(v && !v.paused && v.readyState > 1)) g.drawImage(img, 0, 0, 192, 108); };
      img.src = pic;
    }
    if (!v || calm) return () => { gone = true; };
    const draw = () => { if (v.readyState > 1) { try { g.drawImage(v, 0, 0, 192, 108); } catch { /* the video just changed */ } } };
    // 20 pictures a second are enough for something this blurred.
    const frame = () => {
      if (gone) return;
      const t = performance.now();
      if (t - last >= 50 && l.move) { last = t; draw(); }
      handle = v.requestVideoFrameCallback(frame);
    };
    handle = v.requestVideoFrameCallback(frame);
    v.addEventListener('seeked', draw);
    v.addEventListener('loadeddata', draw);
    draw();
    return () => {
      gone = true;
      v.cancelVideoFrameCallback(handle);
      v.removeEventListener('seeked', draw);
      v.removeEventListener('loadeddata', draw);
    };
  }, [l.bg, l.move, v, pic, calm]);

  useEffect(() => {
    if (l.bg !== 'art' || !pic) return;
    const known = paintings.get(pic);
    if (known) return setArt(known);
    if (calm) return;
    let gone = false;
    const img = new Image();
    img.onload = () => {
      if (gone) return;
      const url = paint(img);
      if (!url) return;
      if (paintings.size > 12) paintings.delete(paintings.keys().next().value!);
      paintings.set(pic, url);
      setArt(url);
    };
    img.src = pic;
    return () => { gone = true; };
  }, [l.bg, pic, calm]);

  const picture = l.bg === 'art' ? art : l.bg === 'photo' && l.photo ? photoUrl(l.photo) : null;
  return (
    <div className="zn-bg" aria-hidden="true">
      {l.bg === 'clip' && <canvas ref={canvas} className="clip" width={192} height={108} />}
      {picture && <div className="still"><i style={{ backgroundImage: `url("${picture}")`, ...(calm ? { animation: 'none' } : {}) } as CSSProperties} /></div>}
      <b />
    </div>
  );
}

/* ---------- the panel at the right ---------- */
interface Picture { id: string; width: number; height: number; bytes: number; createdAt: string }
interface Rules { minWidth: number; minHeight: number; maxBytes: number; types: string[]; maxItems: number }

export function LookPanel({ onClose }: { onClose: () => void }) {
  const l = useLook();
  const { matches, notify, notifyError } = useStudio();
  const [pics, setPics] = useState<Picture[]>([]);
  const [rules, setRules] = useState<Rules>({ minWidth: 1280, minHeight: 720, maxBytes: 25 * 1024 * 1024, types: ['image/jpeg', 'image/png', 'image/webp'], maxItems: 12 });
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement | null>(null);
  const load = useCallback(async () => {
    const r = await fetch('/api/look/backgrounds');
    if (!r.ok) return;
    const j = (await r.json()) as { items: Picture[]; rules: Rules };
    setPics(j.items);
    setRules(j.rules);
  }, []);
  useEffect(() => { void load().catch(() => {}); }, [load]);

  const add = async (f: File) => {
    if (f.size > rules.maxBytes) return notify(`This picture is too big. The limit is ${Math.round(rules.maxBytes / 1048576)} MB.`, 'error');
    setBusy(true);
    try {
      const r = await fetch('/api/look/backgrounds', { method: 'POST', headers: { 'Content-Type': rules.types.includes(f.type) ? f.type : 'image/jpeg' }, body: f });
      const j = (await r.json().catch(() => null)) as { item?: Picture; error?: string } | null;
      if (!r.ok || !j?.item) throw new Error(j?.error || 'The picture could not be added.');
      await load();
      setLook({ bg: 'photo', photo: j.item.id });
    } catch (err) {
      notifyError(err, 'The picture could not be added.');
    } finally {
      setBusy(false);
    }
  };
  const remove = async (id: string) => {
    try {
      const r = await fetch(`/api/look/backgrounds/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!r.ok) throw new Error('The picture could not be removed.');
      const rest = pics.filter((p) => p.id !== id);
      setPics(rest);
      if (look.photo === id) setLook(rest[0] ? { photo: rest[0].id } : { photo: null, bg: 'clip' });
    } catch (err) {
      notifyError(err, 'The picture could not be removed.');
    }
  };
  const sample = still ?? (matches[0] ? matchThumb(matches[0], 480) : null);
  const card = (bg: Bg, title: string, text: string, style: CSSProperties) => (
    <button type="button" className={l.bg === bg ? 'on' : ''} aria-pressed={l.bg === bg} onClick={() => (bg === 'photo' && !pics.length ? file.current?.click() : setLook(bg === 'photo' ? { bg, photo: l.photo ?? pics[0]!.id } : { bg }))}>
      <i style={style} />
      <b>{title}</b>
      <small>{text}</small>
    </button>
  );
  const bgUrl = (u: string | null | undefined) => (u ? { backgroundImage: `url("${u}")` } : {});
  const own = Boolean(l.ac || l.ground);
  const need = `JPG, PNG or WebP, at least ${rules.minWidth} x ${rules.minHeight}`;
  const colours = THEMES[l.theme]!;
  return (
    <aside className="look" aria-label="Look"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) void add(f); }}>
      <div className="row"><h2>Look</h2><IconBtn n="x" label="Close" className="sp" onClick={onClose} /></div>
      <h3>Backdrop</h3>
      <div className="bgs">
        {card('clip', 'Your clip', 'Moves with what plays', { ...bgUrl(sample), filter: 'blur(2px) saturate(1.2)' })}
        {card('art', 'Painting', 'From your match', bgUrl((sample && paintings.get(sample)) || sample))}
        {card('photo', 'Your picture', pics.length ? `${pics.length} added` : 'Add one from your PC', bgUrl(pics.length ? photoUrl(l.photo ?? pics[0]!.id) : null))}
        {card('plain', 'Plain', 'Just the colour', { background: 'linear-gradient(135deg,color-mix(in oklab,var(--ac) 40%,var(--g)),var(--g))' })}
      </div>
      <input ref={file} type="file" hidden accept={rules.types.join(',')} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void add(f); }} />
      {(l.bg === 'photo' || pics.length > 0) && (
        <>
          <div className="pics">
            {pics.map((p) => (
              <div key={p.id}>
                <button type="button" className={`pick ${l.bg === 'photo' && l.photo === p.id ? 'on' : ''}`} style={bgUrl(photoUrl(p.id))} aria-label={`Picture, ${p.width} by ${p.height}`} onClick={() => setLook({ bg: 'photo', photo: p.id })} />
                <button type="button" className="rm" aria-label="Remove this picture" title="Remove" onClick={() => void remove(p.id)}><Icon n="x" /></button>
              </div>
            ))}
            {pics.length < rules.maxItems && <button type="button" className="add" disabled={busy} aria-label="Add a picture" title={`Add a picture: ${need}`} onClick={() => file.current?.click()}><Icon n="plus" /></button>}
          </div>
          {(busy || !pics.length) && <p className="dim" style={{ fontSize: '.88rem', marginTop: '.5rem' }}>{busy ? 'Adding your picture…' : `${need}. You can also drop one here.`}</p>}
        </>
      )}
      {l.bg !== 'plain' && (
        <>
          <Row label="Strength"><Range value={l.str} min={10} max={100} label="Strength of the backdrop" onChange={(str) => setLook({ str })} /></Row>
          <Row label="Blur"><Range value={l.soft} min={0} max={100} label="Blur of the backdrop" onChange={(soft) => setLook({ soft })} /></Row>
          <SwitchRow label="Movement" hint="Stops while you play" on={l.move} onChange={(move) => setLook({ move })} />
        </>
      )}
      <h3>Colours <span className="dim">{own ? 'Your own' : l.theme}</span></h3>
      <div className="ths">
        {Object.entries(THEMES).map(([n, [a, g]]) => (
          <button key={n} type="button" className={l.theme === n && !own ? 'on' : ''} title={n} aria-label={n} style={{ background: g }} onClick={() => setLook({ theme: n, ac: '', ground: '' })}><i style={{ background: a }} /></button>
        ))}
      </div>
      <div className="row" style={{ gap: '1.4rem', marginTop: '.7rem' }}>
        <label className="row"><input type="color" value={l.ac || colours[0]} onChange={(e) => setLook({ ac: e.target.value })} />Accent</label>
        <label className="row"><input type="color" value={l.ground || colours[1]} onChange={(e) => setLook({ ground: e.target.value })} />Ground</label>
      </div>
      <h3>Panels and text</h3>
      <Row label="Solid"><Range value={l.panel} min={35} max={100} label="How solid the panels are" onChange={(panel) => setLook({ panel })} /></Row>
      <Row label="Panels"><Seg value={l.cards} options={[['flat', 'Flat'], ['tinted', 'Tinted'], ['elevated', 'Raised']]} onChange={(cards) => setLook({ cards })} label="Panels" /></Row>
      <Row label="Text"><Seg value={l.size} options={[['compact', 'Small'], ['standard', 'Normal'], ['large', 'Large']]} onChange={(size) => setLook({ size })} label="Text size" /></Row>
      <Btn size="sm" style={{ marginTop: '.8rem' }} onClick={() => setLook({ ...START, photo: l.photo })}>Back to the start</Btn>
    </aside>
  );
}
