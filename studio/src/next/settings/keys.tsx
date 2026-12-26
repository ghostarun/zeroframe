/** The global shortcuts: how they are written, recorded and checked against other programs. */
import { useEffect, useState } from 'react';
import { Btn } from '../ui';

export const SHORTCUTS: ReadonlyArray<{ key: 'hotkeyClip' | 'hotkeyRecord' | 'hotkeyBookmark' | 'hotkeyCycleMode'; label: string; fallback: string }> = [
  { key: 'hotkeyClip', label: 'Save a clip', fallback: 'F8' },
  { key: 'hotkeyRecord', label: 'Start or stop recording', fallback: 'Ctrl+F9' },
  { key: 'hotkeyBookmark', label: 'Bookmark this moment', fallback: 'Ctrl+F10' },
  { key: 'hotkeyCycleMode', label: 'Change what is recorded', fallback: 'Shift+F9' },
];

/** Shortcut as shown on screen; an empty one is switched off. */
export function shortcutLabel(value: string | undefined, fallback: string): string {
  return value === undefined ? fallback : value || 'off';
}

export function comboFromEvent(e: KeyboardEvent): string | null {
  const key = /^F([1-9]|1\d|2[0-4])$/.test(e.key)
    ? e.key
    : /^Key[A-Z]$/.test(e.code)
      ? e.code.slice(3)
      : /^Digit\d$/.test(e.code)
        ? e.code.slice(5)
        : null;
  if (!key) return null;
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean) as string[];
  return [...mods, key].join('+');
}

type NativeBridge = {
  postMessage?: (data: unknown) => void;
  addEventListener?: (ev: string, fn: (e: { data: unknown }) => void) => void;
  removeEventListener?: (ev: string, fn: (e: { data: unknown }) => void) => void;
};

/** The shortcuts Windows refused because another program has them. The desktop app answers; a browser knows nothing. */
export function useTakenShortcuts(keysInUse: string): string[] {
  const [taken, setTaken] = useState<string[]>([]);
  useEffect(() => {
    const bridge = (window as unknown as { chrome?: { webview?: NativeBridge } }).chrome?.webview;
    if (!bridge?.addEventListener) return;
    const onMessage = (e: { data: unknown }) => {
      const data = e.data as { type?: string; failed?: string[] } | null;
      if (data?.type === 'hotkeyStatus' && Array.isArray(data.failed)) setTaken(data.failed);
    };
    bridge.addEventListener('message', onMessage);
    bridge.postMessage?.({ type: 'refreshHotkeys' });
    return () => bridge.removeEventListener?.('message', onMessage);
  }, [keysInUse]);
  return taken;
}

export function ShortcutButton(props: { value: string; onChange: (combo: string) => void; label: string }) {
  const [listening, setListening] = useState(false);
  const { onChange } = props;
  useEffect(() => {
    if (!listening) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setListening(false);
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        setListening(false);
        onChange('');
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo) return; // a modifier on its own: wait for the key
      setListening(false);
      onChange(combo);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listening, onChange]);
  return (
    <Btn
      size="sm"
      on={listening}
      className="se-key"
      aria-label={`Shortcut for ${props.label}: ${props.value}. Click to change.`}
      title="Click, then press the new key"
      onClick={() => setListening((v) => !v)}
      onBlur={() => setListening(false)}
    >
      {listening ? 'Press a key…' : props.value === 'off' ? 'Off' : props.value}
    </Btn>
  );
}
