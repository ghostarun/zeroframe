/** v9.0.0: global shortcuts. The desktop app registers them for the whole PC, so games stop receiving these keys. */
export const DEFAULT_HOTKEYS = {
  hotkeyClip: 'F8',
  // Overwatch 2 uses F9 and F10 itself after a match. The desktop app (HotkeyMessageWindow) has the same defaults.
  hotkeyRecord: 'Ctrl+F9',
  hotkeyBookmark: 'Ctrl+F10',
  hotkeyCycleMode: 'Shift+F9',
} as const;

/** The defaults up to 9.0.0. Whoever already used ZeroFrame keeps them. */
export const FORMER_HOTKEYS = { ...DEFAULT_HOTKEYS, hotkeyRecord: 'F9', hotkeyBookmark: 'F10' } as const;

export type HotkeySetting = keyof typeof DEFAULT_HOTKEYS;
export const HOTKEY_SETTINGS = Object.keys(DEFAULT_HOTKEYS) as HotkeySetting[];

/** "Press F8 to clip or Ctrl+F10 to bookmark." with the keys the player chose. A switched off key is left out. */
export function describeCaptureKeys(settings: { hotkeyClip?: string; hotkeyBookmark?: string }): string {
  const clip = settings.hotkeyClip ?? DEFAULT_HOTKEYS.hotkeyClip;
  const bookmark = settings.hotkeyBookmark ?? DEFAULT_HOTKEYS.hotkeyBookmark;
  const parts = [clip && `${clip} to clip`, bookmark && `${bookmark} to bookmark`].filter(Boolean);
  return parts.length > 0 ? `Press ${parts.join(' or ')}.` : '';
}

type HotkeyChoice = Partial<Record<HotkeySetting, string>>;

/** The key the player chose, for texts. Null = switched off. */
export function hotkeyLabel(settings: HotkeyChoice, which: HotkeySetting): string | null {
  return (settings[which] ?? DEFAULT_HOTKEYS[which]) || null;
}

/** " (F9)" behind a title, or nothing when that shortcut is off. */
export function hotkeyTag(settings: HotkeyChoice, which: HotkeySetting): string {
  const key = hotkeyLabel(settings, which);
  return key ? ` (${key})` : '';
}

const MODIFIERS = ['Ctrl', 'Alt', 'Shift'] as const;

/** "ctrl + shift+f9" -> "Ctrl+Shift+F9"; "" = switched off; null = not usable as a global shortcut. */
export function normalizeHotkey(raw: string): string | null {
  const parts = raw.split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  const key = parts.pop()!.toUpperCase();
  const mods = new Set<string>();
  for (const part of parts) {
    const mod = MODIFIERS.find((m) => m.toLowerCase() === part.toLowerCase().replace(/^control$/, 'ctrl'));
    if (!mod) return null;
    mods.add(mod);
  }
  const isFunctionKey = /^F(?:[1-9]|1\d|2[0-4])$/.test(key);
  if (!isFunctionKey && !/^[A-Z0-9]$/.test(key)) return null;
  // A bare letter would be swallowed everywhere, chat included; Shift alone only makes it a capital.
  if (!isFunctionKey && !mods.has('Ctrl') && !mods.has('Alt')) return null;
  return [...MODIFIERS.filter((m) => mods.has(m)), key].join('+');
}
