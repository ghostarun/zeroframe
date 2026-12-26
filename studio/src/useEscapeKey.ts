import { useEffect, useRef } from 'react';

/** Everything that Escape closes right now; the last one was opened last. */
const open: object[] = [];

/** Calls `onEscape` when Escape is pressed while `active`. With several open, only the one opened last closes. */
export function useEscapeKey(active: boolean, onEscape: () => void): void {
  const ref = useRef(onEscape);
  ref.current = onEscape;
  useEffect(() => {
    if (!active) return;
    const me = {};
    open.push(me);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || open[open.length - 1] !== me) return;
      e.preventDefault();
      ref.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      open.splice(open.indexOf(me), 1);
      window.removeEventListener('keydown', onKey);
    };
  }, [active]);
}
