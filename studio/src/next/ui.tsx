import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/* ---------- icons: one set, drawn for this app ---------- */
const P: Record<string, ReactNode> = {
  play: <path fill="currentColor" stroke="none" d="M7 4v16l13-8z" />,
  pause: <path fill="currentColor" stroke="none" d="M6 4h4v16H6zM14 4h4v16h-4z" />,
  prev: <path d="M18 5 9 12l9 7zM5 5v14" />,
  next: <path d="m6 5 9 7-9 7zM19 5v14" />,
  sound: <path d="M4 9v6h4l5 4V5L8 9zM16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11" />,
  mute: <path d="M4 9v6h4l5 4V5L8 9zM17 9.500l5 5M22 9.500l-5 5" />,
  full: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  ok: <path d="m5 12.500 4.500 4.500L19 7.500" strokeWidth="3" />,
  star: <path d="m12 3.500 2.600 5.400 5.900.8-4.300 4.100 1 5.900L12 16.900l-5.200 2.800 1-5.900L3.500 9.700l5.900-.8z" />,
  bin: <path d="M4 7h16M9 7V4h6v3M6.500 7l1 13h9l1-13" />,
  up: <path d="m6 14 6-6 6 6" />,
  down: <path d="m6 10 6 6 6-6" />,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  left: <path d="M20 12H5M11 6l-6 6 6 6" />,
  right: <path d="M4 12h15M13 6l6 6-6 6" />,
  loop: <path d="M17 3l3 3-3 3M20 6H8a4 4 0 0 0-4 4v1M7 21l-3-3 3-3M4 18h12a4 4 0 0 0 4-4v-1" />,
  share: <path d="M12 15V4M7.500 8 12 3.500 16.500 8M5 13v7h14v-7" />,
  find: <><circle cx="11" cy="11" r="6.500" /><path d="m16 16 5 5" /></>,
  look: <><path d="M12 3a9 9 0 1 0 0 18c1.700 0 2-1.200 1.400-2.300-.7-1.300.1-2.700 1.600-2.700H18a3 3 0 0 0 3-3c0-5.500-4-10-9-10z" /><circle cx="8" cy="10.500" r=".8" /><circle cx="12" cy="7.500" r=".8" /><circle cx="16" cy="10" r=".8" /></>,
  gear: <><path d="M4 7h9M17 7h3M4 17h3M11 17h9" /><circle cx="15" cy="7" r="2" /><circle cx="9" cy="17" r="2" /></>,
  pen: <path d="M4 20l1-4L16.500 4.500l3 3L8 19z" />,
  pin: <path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7" />,
  more: <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3.500" />,
  file: <path d="M6 3h8l4 4v14H6zM14 3v4h4" />,
  cam: <><circle cx="12" cy="10" r="6" /><circle cx="12" cy="10" r="2" /><path d="M7 20h10" /></>,
  out: <path d="M14 5h5v5M19 5l-8 8M10 6H5v13h13v-5" />,
  arrow: <path d="M5 19 19 5M10 5h9v9" />,
  circle: <circle cx="12" cy="12" r="8" />,
  undo: <path d="M8 5 4 9l4 4M4 9h10a6 6 0 0 1 0 11h-3" />,
  bolt: <path d="M13 3 5 14h6l-1 7 8-11h-6z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  bell: <path d="M6 16V11a6 6 0 0 1 12 0v5l1.500 2h-15zM10 21h4" />,
  mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></>,
  cut: <><circle cx="6" cy="7" r="2.500" /><circle cx="6" cy="17" r="2.500" /><path d="M8 8.500 20 17M8 15.500 20 7" /></>,
};
export type IconName = keyof typeof P;
export const Icon = ({ n, style }: { n: string; style?: CSSProperties }) => (
  <svg className="i" viewBox="0 0 24 24" aria-hidden="true" style={style}>{P[n]}</svg>
);

/* ---------- buttons ---------- */
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'plain'; size?: 'sm' | 'big'; on?: boolean; icon?: string };
export function Btn({ kind, size, on, icon, className = '', children, ...rest }: BtnProps) {
  return (
    <button type="button" className={`btn ${kind === 'primary' ? 'p' : ''} ${size ?? ''} ${on ? 'on' : ''} ${className}`} {...rest}>
      {icon && <Icon n={icon} />}
      {children}
    </button>
  );
}
/** A button that is only a picture. `label` is read aloud and shown on hover. */
export function IconBtn({ n, label, on, size = 'sm', className = '', ...rest }: Omit<BtnProps, 'icon'> & { n: string; label: string }) {
  return (
    <button type="button" className={`btn ic ${size} ${on ? 'on' : ''} ${className}`} title={label} aria-label={label} aria-pressed={on} {...rest}>
      <Icon n={n} />
    </button>
  );
}
export function Seg<T extends string | number>(p: { value: T; options: ReadonlyArray<T | readonly [T, ReactNode]>; onChange: (v: T) => void; label?: string; disabled?: boolean }) {
  return (
    <div className="chips" role="group" aria-label={p.label}>
      {p.options.map((o) => {
        const [v, t] = Array.isArray(o) ? (o as readonly [T, ReactNode]) : [o as T, String(o)];
        return (
          <button key={String(v)} type="button" disabled={p.disabled} className={v === p.value ? 'on' : ''} aria-pressed={v === p.value} onClick={() => p.onChange(v)}>
            {t}
          </button>
        );
      })}
    </div>
  );
}
export const Tick = (p: { on: boolean; onChange: (on: boolean) => void; label: string }) => (
  <button type="button" className="tick" role="checkbox" aria-checked={p.on} aria-label={p.label} onClick={(e) => { e.stopPropagation(); p.onChange(!p.on); }}>
    <Icon n="ok" />
  </button>
);
/** A tick with words next to it. */
export const Check = (p: { on: boolean; onChange: (on: boolean) => void; children: ReactNode; title?: string; disabled?: boolean }) => (
  <button type="button" className="ck" role="checkbox" aria-checked={p.on} title={p.title} disabled={p.disabled} onClick={() => p.onChange(!p.on)}>
    <span className="tick"><Icon n="ok" /></span>
    {p.children}
  </button>
);

/* ---------- one setting per line: words left, control right ---------- */
export const SwitchRow = (p: { on: boolean; onChange: (on: boolean) => void; label: ReactNode; hint?: ReactNode; disabled?: boolean }) => (
  <button type="button" className="sw" role="switch" aria-checked={p.on} disabled={p.disabled} onClick={() => p.onChange(!p.on)}>
    <span>{p.label}{p.hint && <small>{p.hint}</small>}</span>
    <i />
  </button>
);
export const Row = (p: { label: ReactNode; hint?: ReactNode; children: ReactNode; tall?: boolean }) => (
  <div className={`st ${p.tall ? 'tall' : ''}`}>
    <span>{p.label}{p.hint && <small>{p.hint}</small>}</span>
    <span className="row">{p.children}</span>
  </div>
);
/** `onDone` runs when the player lets go: use it for what is saved. */
export function Range(p: { value: number; min: number; max: number; step?: number; unit?: string; label: string; onChange: (v: number) => void; onDone?: (v: number) => void; disabled?: boolean }) {
  return (
    <span className="row">
      <input type="range" min={p.min} max={p.max} step={p.step ?? 1} value={p.value} aria-label={p.label} disabled={p.disabled}
        onChange={(e) => p.onChange(Number(e.target.value))}
        onPointerUp={(e) => p.onDone?.(Number(e.currentTarget.value))}
        onKeyUp={(e) => p.onDone?.(Number(e.currentTarget.value))} />
      {p.unit !== undefined && <output className="dim rv">{p.value}{p.unit && ` ${p.unit}`}</output>}
    </span>
  );
}
export const Select = <T extends string>(p: { value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void; label: string; disabled?: boolean; className?: string }) => (
  <select value={p.value} aria-label={p.label} disabled={p.disabled} className={p.className} onChange={(e) => p.onChange(e.target.value as T)}>
    {p.options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
  </select>
);

/* ---------- a panel that opens from a button ---------- */
/**
 * `<Pop button={(open, toggle) => <Btn onClick={toggle} aria-expanded={open}>…</Btn>}>{(close) => …}</Pop>`
 * Opens under or over the button, stays inside the window, closes on Escape, a click outside, or `close()`.
 * Arrow keys walk through its buttons.
 */
export function Pop(p: { button: (open: boolean, toggle: () => void) => ReactNode; children: (close: () => void) => ReactNode; width?: string; className?: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLSpanElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const [at, setAt] = useState<CSSProperties>({ visibility: 'hidden' });
  const close = () => {
    setOpen(false);
    (anchor.current?.firstElementChild as HTMLElement | null)?.focus({ preventScroll: true });
  };
  const place = () => {
    const a = anchor.current?.firstElementChild?.getBoundingClientRect();
    const b = box.current;
    if (!a || !b) return;
    const h = b.offsetHeight;
    const under = a.bottom + 8 + h <= window.innerHeight - 8;
    const top = under ? a.bottom + 8 : a.top - 8 - h >= 8 ? a.top - 8 - h : Math.max(8, window.innerHeight - 8 - h);
    setAt({ left: Math.max(8, Math.min(a.left, window.innerWidth - b.offsetWidth - 8)), top });
  };
  useLayoutEffect(() => {
    if (!open) return setAt({ visibility: 'hidden' });
    place();
    const ro = new ResizeObserver(place);
    if (box.current) ro.observe(box.current);
    return () => ro.disconnect();
  }, [open]);
  const shown = open && at.visibility !== 'hidden';
  useEffect(() => {
    if (shown) box.current?.querySelector<HTMLElement>('[data-focus],button:not(:disabled),input,select')?.focus({ preventScroll: true });
  }, [shown]);
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !anchor.current?.contains(t)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !(e.target as HTMLElement).matches('input,textarea,select')) {
        const l = [...(box.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])];
        if (!l.length) return;
        e.preventDefault();
        l[(l.indexOf(document.activeElement as HTMLElement) + (e.key === 'ArrowDown' ? 1 : -1) + l.length) % l.length]?.focus();
      }
      e.stopPropagation();
    };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);
  return (
    <>
      <span ref={anchor} style={{ display: 'contents' }}>{p.button(open, () => setOpen((v) => !v))}</span>
      {open && createPortal(
        <div className="zn-layer zn" style={{ position: 'static', display: 'contents' }}>
          <div ref={box} role="dialog" aria-label={p.label} className={`pop ${p.className ?? ''}`} style={{ ...at, width: p.width }}>{p.children(close)}</div>
        </div>,
        document.body,
      )}
    </>
  );
}
/** One line of a menu inside Pop. */
export const Item = (p: { onClick: () => void; children: ReactNode; hint?: ReactNode; right?: ReactNode; disabled?: boolean; danger?: boolean }) => (
  <button type="button" className={`mi ${p.danger ? 'loss' : ''}`} disabled={p.disabled} onClick={p.onClick}>
    <span>{p.children}{p.hint && <small>{p.hint}</small>}</span>
    {p.right}
  </button>
);

export const GAME_LOGO: Record<string, string> = { overwatch2: 'overwatch2', valorant: 'valorant', the_finals: 'the_finals' };
export function GameLogo({ game, name, big }: { game: string; name: string; big?: boolean }) {
  return GAME_LOGO[game]
    ? <img className={`gl ${big ? 'lg' : ''}`} src={`/images/games/${GAME_LOGO[game]}.png`} alt={name} title={name} />
    : <span className={`gl ${big ? 'lg' : ''}`} title={name} style={{ background: 'var(--h2)', display: 'grid', placeItems: 'center' }}><Icon n="play" style={{ width: '.7em' }} /></span>;
}

const AGAIN_MS = [1500, 4000, 10_000, 25_000, 60_000];
/** True when every point is black: OBS had no picture of the game. A dark scene still has the game's own signs in it. */
function allBlack(img: HTMLImageElement): boolean {
  try {
    const c = document.createElement('canvas');
    [c.width, c.height] = [32, 18];
    const x = c.getContext('2d', { willReadFrequently: true })!;
    x.drawImage(img, 0, 0, 32, 18);
    return x.getImageData(0, 0, 32, 18).data.every((v, i) => i % 4 === 3 || v < 10);
  } catch { return false; }
}
/** A picture out of a recording. Until it is there a calm, moving tone holds its place, and it is asked for again. */
export function Thumb({ src, className, alt = '' }: { src: string | null; className?: string; alt?: string }) {
  const [st, setSt] = useState({ src, tries: 0, bad: false, there: false });
  const [black, setBlack] = useState<string | null>(null);
  const now = st.src === src ? st : { src, tries: 0, bad: false, there: false };
  useEffect(() => {
    const wait = now.bad ? AGAIN_MS[now.tries] : undefined;
    if (wait === undefined) return;
    const t = window.setTimeout(() => setSt({ src, tries: now.tries + 1, bad: false, there: false }), wait);
    return () => window.clearTimeout(t);
  }, [src, now.bad, now.tries]);
  const cls = `${className ?? ''} ${now.there ? '' : src && !(now.bad && now.tries >= AGAIN_MS.length) ? 'pic-wait' : 'pic-none'}`.trim();
  if (src && black === src) return <span className={`${className ?? ''} pic-black`} role="img" aria-label="This recording is black">Recorded black</span>;
  return src && !now.bad
    ? <img className={cls} src={src} alt={alt} decoding="async" draggable={false} onLoad={(e) => { if (allBlack(e.currentTarget)) setBlack(src); setSt({ ...now, there: true }); }} onError={() => setSt({ ...now, bad: true })} />
    : <span className={cls} style={{ display: 'block', width: '100%', height: '100%' }} role="img" aria-label={alt || 'No picture yet'} />;
}
