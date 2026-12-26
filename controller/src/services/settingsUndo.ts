// Undo for settings ZeroFrame changed in files of other programs: only the values it changed, and only while they
// still have the value it wrote. Everything the player changed later stays.
import fs from 'node:fs';
import path from 'node:path';

/** One changed value. Without `before` (or `after`) the file did not contain it before (or afterwards). */
export interface SettingEdit {
  section?: string;
  key: string;
  /** Counts lines with the same key in one section. */
  nth?: number;
  before?: unknown;
  after?: unknown;
}

export interface SettingsFileUndo {
  path: string;
  edits: SettingEdit[];
}

const editId = (e: SettingEdit): string => `${e.section ?? ''}\n${e.key}\n${e.nth ?? 0}`.toLowerCase();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isJson = (file: string): boolean => file.toLowerCase().endsWith('.json');

/** null: empty or damaged, for example after a power cut while OBS saved it. */
export function readJsonSettings(text: string): Record<string, unknown> | null {
  try {
    const values = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    return values && typeof values === 'object' && !Array.isArray(values) ? (values as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface IniLine extends SettingEdit {
  line: number;
  value: string;
}

function readIni(text: string): Map<string, IniLine> {
  const values = new Map<string, IniLine>();
  let section = '';
  text.replace(/^\uFEFF/, '').split('\n').forEach((raw, line) => {
    const head = /^\s*\[(.*)\]\s*$/.exec(raw);
    if (head) {
      section = head[1]!;
      return;
    }
    const m = /^\s*([^=;#\s][^=]*?)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) return;
    const entry: IniLine = { section, key: m[1]!, nth: 0, value: m[2]!, line };
    while (values.has(editId(entry))) entry.nth! += 1;
    values.set(editId(entry), entry);
  });
  return values;
}

/** The single values that differ between two versions of a .json or .ini file. */
export function diffSettings(file: string, before: string, after: string): SettingEdit[] {
  if (isJson(file)) {
    const a = readJsonSettings(before) ?? {};
    const b = readJsonSettings(after) ?? {};
    return [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .filter((key) => !same(a[key], b[key]))
      .map((key) => ({ key, before: a[key], after: b[key] }));
  }
  const a = readIni(before);
  const b = readIni(after);
  return [...new Set([...a.keys(), ...b.keys()])]
    .filter((id) => a.get(id)?.value !== b.get(id)?.value)
    .map((id) => {
      const { section, key, nth } = (b.get(id) ?? a.get(id))!;
      return { section, key, nth, before: a.get(id)?.value, after: b.get(id)?.value };
    });
}

/** Two rounds of changes to one file: Undo goes back to before the first one, but never past a change of the player. */
export function mergeEdits(older: SettingEdit[], newer: SettingEdit[]): SettingEdit[] {
  const merged = new Map(older.map((e) => [editId(e), e]));
  for (const edit of newer) {
    const first = merged.get(editId(edit));
    merged.set(editId(edit), first && same(first.after, edit.before) ? { ...edit, before: first.before } : edit);
  }
  return [...merged.values()].filter((e) => !same(e.before, e.after));
}

/** `changedSince`: values that no longer are what ZeroFrame wrote. They stay as they are. */
export function undoEdits(
  file: string,
  text: string,
  edits: SettingEdit[],
): { text: string; changedSince: Array<SettingEdit & { now: unknown }> } {
  const changedSince: Array<SettingEdit & { now: unknown }> = [];
  if (isJson(file)) {
    const readable = readJsonSettings(text);
    const values = readable ?? {};
    let changed = readable === null;
    for (const edit of edits) {
      const now = values[edit.key];
      if (same(now, edit.before)) continue;
      if (readable && !same(now, edit.after)) {
        changedSince.push({ ...edit, now });
        continue;
      }
      if (edit.before === undefined) delete values[edit.key];
      else values[edit.key] = edit.before;
      changed = true;
    }
    return { text: changed ? JSON.stringify(values, null, 2) : text, changedSince };
  }
  const values = readIni(text);
  const lines: Array<string | null> = text.split('\n');
  for (const edit of edits) {
    const entry = values.get(editId(edit));
    if (same(entry?.value, edit.before)) continue;
    if (!entry || entry.value !== edit.after) {
      changedSince.push({ ...edit, now: entry?.value });
      continue;
    }
    lines[entry.line] =
      edit.before === undefined
        ? null
        : lines[entry.line]!.replace(/^([^=]*=\s*).*?(\s*)$/, (_all, head: string, tail: string) => `${head}${String(edit.before)}${tail}`);
  }
  return { text: lines.filter((line) => line !== null).join('\n'), changedSince };
}

/** Writes a file that may be locked against changes (some players do that with game settings) and locks it again. */
export function writeSettingsFile(file: string, text: string): void {
  const mode = fs.existsSync(file) ? fs.statSync(file).mode : 0o666;
  const locked = (mode & 0o200) === 0;
  if (locked) fs.chmodSync(file, 0o666);
  try {
    fs.writeFileSync(file, text, 'utf8');
  } finally {
    if (locked) fs.chmodSync(file, 0o444);
  }
}

/** The list of old values must survive a full drive: it is replaced only when the new one is complete. */
export function writeUndoList(file: string, content: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.new`, JSON.stringify(content, null, 2), 'utf8');
  fs.renameSync(`${file}.new`, file);
}
