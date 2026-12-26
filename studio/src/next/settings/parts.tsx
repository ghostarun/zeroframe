/** Building blocks that only Settings and its dialogs use. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useEscapeKey } from '../../useEscapeKey';
import { useFocusTrap } from '../../useFocusTrap';
import { IconBtn } from '../ui';
import './settings.css';

/** One setting. `id` is what the search jumps to, see find.ts. */
export const S = ({ id, children }: { id: string; children: ReactNode }) => <div className="se-s" data-set={id}>{children}</div>;

export const Panel = (p: { title: string; right?: ReactNode; children: ReactNode; className?: string }) => (
  <section className={`panel sec se-panel ${p.className ?? ''}`}>
    <div className="se-h"><h2>{p.title}</h2>{p.right && <span className="row">{p.right}</span>}</div>
    {p.children}
  </section>
);

/** A switch without words, for a line that also has a button. */
export const Sw = (p: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }) => (
  <button type="button" className="sw se-sw" role="switch" aria-checked={p.on} aria-label={p.label} disabled={p.disabled} onClick={() => p.onChange(!p.on)}><i /></button>
);

const threeFit = (): boolean => {
  if (typeof window === 'undefined') return false;
  return window.innerWidth / parseFloat(getComputedStyle(document.documentElement).fontSize) > 140;
};
/** Two columns of panels, three on a very wide window. Each panel says in which one it stands: `[of two, of three, panel]`. */
export function Cols({ panels }: { panels: ReadonlyArray<readonly [1 | 2, 1 | 2 | 3, ReactNode] | null | false | undefined> }) {
  const [three, setThree] = useState(threeFit);
  useEffect(() => {
    const on = () => setThree(threeFit());
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return (
    <div className={`se-cols ${three ? 'three' : ''}`}>
      {(three ? [1, 2, 3] : [1, 2]).map((c) => (
        <div key={c}>
          {panels.map((p, i) => p && (three ? p[1] : p[0]) === c && <div className="se-slot" key={i}>{p[2]}</div>)}
        </div>
      ))}
    </div>
  );
}

/** A window over the page. Escape, the cross and a click beside it close it. */
export function Dialog(p: { title: string; hint?: ReactNode; onClose: () => void; children: ReactNode; width?: string; busy?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useFocusTrap(true, ref);
  useEscapeKey(!p.busy, p.onClose);
  return createPortal(
    <div className="zn-layer zn" style={{ position: 'static', display: 'contents' }}>
      <div className="se-back" onPointerDown={(e) => e.target === e.currentTarget && !p.busy && p.onClose()}>
        <div ref={ref} className="se-dlg" role="dialog" aria-modal="true" aria-label={p.title} style={{ width: p.width }}>
          <div className="se-dh">
            <div><h2>{p.title}</h2>{p.hint && <small>{p.hint}</small>}</div>
            <IconBtn n="x" label="Close" disabled={p.busy} onClick={p.onClose} />
          </div>
          <div className="se-db scroll">{p.children}</div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A state in words with its dot. */
export const State = (p: { tone: 'ok' | 'bad' | 'on' | 'rec' | ''; children: ReactNode; title?: string }) => (
  <span className="se-state" title={p.title}><i className={`led ${p.tone}`} />{p.children}</span>
);

export const errorText = (err: unknown, fallback: string): string => (err instanceof Error && err.message ? err.message : fallback);
