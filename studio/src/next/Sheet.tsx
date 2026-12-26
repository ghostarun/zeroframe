/** A dialog over the page, in the look of the new screens. Works from any place, also out of a 9.1.0 page. */
import { useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useEscapeKey } from '../useEscapeKey';
import { useFocusTrap } from '../useFocusTrap';
import { IconBtn } from './ui';
import './sheet.css';

export function Sheet(p: {
  /** Shown as the heading. Leave it out and give `label` when the dialog has its own top. */
  title?: ReactNode;
  label?: string;
  /** Buttons next to the close button. */
  tools?: ReactNode;
  onClose: () => void;
  width?: string;
  className?: string;
  /** A question: it is read out at once and lies over everything. */
  alert?: boolean;
  /** At the top of the window instead of in the middle. */
  high?: boolean;
  describedBy?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useFocusTrap(true, ref);
  useEscapeKey(true, p.onClose);
  const id = useRef(`sh-${Math.random().toString(36).slice(2, 8)}`).current;
  const body = (
    <div className="zn" style={{ display: 'contents', position: 'static' }}>
      <div className={`sh-bg ${p.high ? 'high' : ''}`} style={p.alert ? { zIndex: 10010 } : undefined} onMouseDown={(e) => { if (e.target === e.currentTarget) p.onClose(); }} onClick={(e) => e.stopPropagation()}>
        <div ref={ref} className={`sh ${p.className ?? ''}`} style={{ width: p.width }} role={p.alert ? 'alertdialog' : 'dialog'} aria-modal="true" aria-label={p.label} aria-labelledby={p.label ? undefined : id} aria-describedby={p.describedBy}>
          {p.title !== undefined && (
            <div className="sh-top">
              <h2 id={id}>{p.title}</h2>
              <span className="sp" />
              {p.tools}
              {!p.alert && <IconBtn n="x" label="Close (Esc)" onClick={p.onClose} />}
            </div>
          )}
          {p.children}
        </div>
      </div>
    </div>
  );
  return typeof document === 'undefined' ? body : createPortal(body, document.body);
}
