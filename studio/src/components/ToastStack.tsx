import { X } from 'lucide-react';

export type ToastTone = 'accent' | 'mint' | 'error';

export interface ToastItem {
  id: number;
  msg: string;
  tone: ToastTone;
  at: number;
  action?: { label: string; run: () => void };
}

/** Messages at the top, newest at the bottom. */
export function ToastStack(props: { toasts: ToastItem[]; onClose: (id: number) => void }) {
  if (props.toasts.length === 0) return null;
  return (
    <div className="zn-toasts">
      {props.toasts.map((t) => (
        <div key={t.id} className={t.tone} role={t.tone === 'error' ? 'alert' : 'status'}>
          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{t.msg}</span>
          {t.action && (
            <button
              type="button"
              className="do"
              onClick={() => {
                t.action?.run();
                props.onClose(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          <button type="button" aria-label="Close message" title="Close" onClick={() => props.onClose(t.id)}>
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}