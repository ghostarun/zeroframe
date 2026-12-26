import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Sheet } from '../next/Sheet';
import { Icon, Thumb } from '../next/ui';

export interface WayfinderAction {
  id: string;
  group: 'Watch and clip' | 'Export and share' | 'Recording' | 'Alerts and stream' | 'Performance';
  title: string;
  description: string;
  location: string;
  shortcut?: string;
  keywords: string;
  disabled?: boolean;
  icon: 'draw' | 'death' | 'recap' | 'trim' | 'shorts' | 'discord' | 'reel' | 'capture' | 'wayfinder' | 'alerts' | 'stream' | 'fps' | 'settings';
  onSelect: () => void;
}

/** A match or a clip. */
export interface FoundThing {
  id: string;
  title: string;
  text: string;
  /** Its note or tags. */
  extra?: string;
  /** Small words at the right: when it was. */
  when: string;
  picture: string | null;
  onSelect: () => void;
}
export interface FoundThings { clips: FoundThing[]; clipTotal: number; matches: FoundThing[]; matchTotal: number }

interface WayfinderPaletteProps {
  open: boolean;
  actions: WayfinderAction[];
  /** Looks through matches and clips. Without words it gives the newest. `max` is how many of each. */
  find?: (query: string, max: number) => FoundThings;
  onClose: () => void;
}

const ICONS: Record<WayfinderAction['icon'], string> = {
  draw: 'pen', death: 'x', recap: 'star', trim: 'cut', shorts: 'share', discord: 'share', reel: 'play', capture: 'cam', wayfinder: 'look', alerts: 'bell', stream: 'out', fps: 'bolt', settings: 'gear',
};
const GROUPS: ReadonlyArray<WayfinderAction['group']> = ['Watch and clip', 'Export and share', 'Recording', 'Alerts and stream', 'Performance'];
type Tab = 'All' | 'Clips' | 'Matches' | WayfinderAction['group'];
interface Line { id: string; group: string; title: string; text: string; extra?: string; right: string; picture?: string | null; icon?: string; kbd?: string; disabled?: boolean; run: () => void }

const NONE: FoundThings = { clips: [], clipTotal: 0, matches: [], matchTotal: 0 };

/** Find (Ctrl+K): matches, clips and everything ZeroFrame can do, with the place where it lives. */
export function WayfinderPalette(props: WayfinderPaletteProps) {
  // Closed it costs nothing; opened it starts fresh.
  return props.open ? <Palette {...props} /> : null;
}

function Palette({ actions, find, onClose }: WayfinderPaletteProps) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<Tab>('All');
  const [at, setAt] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const byKey = useRef(false);

  const words = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const features = useMemo(() => actions.filter((a) => {
    const text = `${a.title} ${a.description} ${a.location} ${a.group} ${a.keywords}`.toLowerCase();
    return words.every((w) => text.includes(w));
  }), [actions, words]);
  const single = tab === 'Clips' || tab === 'Matches';
  const found = useMemo(() => find?.(query, single ? 60 : words.length ? 5 : 3) ?? NONE, [find, query, single, words.length]);

  const lines = useMemo(() => {
    const thing = (group: string) => (x: FoundThing): Line => ({ id: `${group}-${x.id}`, group, title: x.title, text: x.text, extra: x.extra, right: x.when, picture: x.picture, run: x.onSelect });
    const clips = found.clips.map(thing('Clips'));
    const matches = found.matches.map(thing('Matches'));
    const todo = GROUPS.flatMap((g) => features.filter((a) => a.group === g)).map((a): Line => ({ id: a.id, group: a.group, title: a.title, text: a.description, right: a.location, icon: ICONS[a.icon], kbd: a.shortcut, disabled: a.disabled, run: a.onSelect }));
    if (tab === 'Clips') return clips;
    if (tab === 'Matches') return matches;
    if (tab !== 'All') return todo.filter((l) => l.group === tab);
    // Someone who types the name of a feature means the feature, not a clip with that word in its note.
    const named = words.length > 0 && features.some((a) => words.every((w) => a.title.toLowerCase().includes(w)));
    return named ? [...todo, ...clips, ...matches] : [...clips, ...matches, ...todo];
  }, [found, features, tab, words]);

  const now = Math.min(at, Math.max(0, lines.length - 1));
  // Keep the marked row in view when it was reached with the arrow keys
  useEffect(() => {
    if (!byKey.current) return;
    byKey.current = false;
    const row = listRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    if (now === 0) listRef.current?.scrollTo({ top: 0 });
    else row?.scrollIntoView({ block: 'nearest' });
  }, [now]);

  const run = (l: Line | undefined) => {
    if (!l || l.disabled) return;
    onClose();
    l.run();
  };
  const tabs: Array<readonly [Tab, number]> = [
    ['All', features.length + found.clipTotal + found.matchTotal],
    ...(find ? [['Clips', found.clipTotal] as const, ['Matches', found.matchTotal] as const] : []),
    ...GROUPS.map((g) => [g, features.filter((a) => a.group === g).length] as const).filter(([g]) => actions.some((a) => a.group === g)),
  ];
  // While you search, groups without a hit only take room.
  const shown = words.length ? tabs.filter(([t, n]) => n > 0 || t === tab || t === 'All') : tabs;
  const pickTab = (t: Tab) => { setTab(t); setAt(0); listRef.current?.scrollTo({ top: 0 }); };
  const move = (by: number) => {
    byKey.current = true;
    if (lines.length) setAt((now + by + lines.length) % lines.length);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') move(1);
    else if (e.key === 'ArrowUp') move(-1);
    else if (e.key === 'PageDown') { byKey.current = true; setAt(Math.min(lines.length - 1, now + 8)); }
    else if (e.key === 'PageUp') { byKey.current = true; setAt(Math.max(0, now - 8)); }
    else if (e.key === 'Tab') pickTab(shown[(shown.findIndex(([t]) => t === tab) + (e.shiftKey ? -1 : 1) + shown.length) % shown.length]![0]);
    else if (e.key === 'Enter' && !(e.target as HTMLElement).closest('.fn-tabs')) run(lines[now]);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <Sheet className="fn" width="50rem" label="Find anything" high onClose={onClose}>
      <div style={{ display: 'contents' }} onKeyDown={onKeyDown}>
        <div className="fn-q">
          <Icon n="find" />
          <input
            type="text"
            data-autofocus
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls="fn-list"
            aria-activedescendant={lines[now] ? `fn-${now}` : undefined}
            aria-label="Find anything"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setAt(0); listRef.current?.scrollTo({ top: 0 }); }}
            placeholder={find ? 'A clip, a match, or anything ZeroFrame can do' : 'Anything ZeroFrame can do'}
            spellCheck={false}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="fn-tabs" role="group" aria-label="Show only">
          {shown.map(([t, n]) => <button key={t} type="button" tabIndex={-1} className={t === tab ? 'on' : ''} aria-pressed={t === tab} onClick={() => pickTab(t)}>{t}<span>{n.toLocaleString('en-US')}</span></button>)}
        </div>
        <div ref={listRef} id="fn-list" role="listbox" aria-label="Found" className="scroll fn-list">
          {!lines.length && (
            <div className="fn-none">
              <h2>Nothing found{query.trim() ? ` for “${query.trim()}”` : ''}</h2>
              <p>{find ? 'Try a map, a hero, a word of your note, “last night”, or what you want to do, like “record” or “phone”.' : 'Try “draw”, “OBS” or “alerts”.'}{tab !== 'All' && <> You only look at {tab}. <button type="button" className="lk u" onClick={() => pickTab('All')}>Look everywhere</button></>}</p>
            </div>
          )}
          {lines.map((l, i) => (
            <div key={l.id} role="presentation">
              {l.group !== lines[i - 1]?.group && <h3>{!words.length && tab === 'All' && l.picture !== undefined ? `Newest ${l.group.toLowerCase()}` : l.group}</h3>}
              <button
                type="button"
                id={`fn-${i}`}
                role="option"
                aria-selected={i === now}
                tabIndex={-1}
                disabled={l.disabled}
                title={l.disabled ? 'Open a match first' : undefined}
                className={`fn-r ${i === now ? 'on' : ''}`}
                data-active={i === now ? 'true' : undefined}
                // Only a real mouse movement marks a row: scrolling under a resting mouse must not
                onMouseMove={(e) => { if ((e.movementX !== 0 || e.movementY !== 0) && i !== now) setAt(i); }}
                onClick={() => run(l)}
              >
                {l.picture !== undefined ? <span className="p"><Thumb src={l.picture} /></span> : <span className="p a"><Icon n={l.icon ?? 'right'} /></span>}
                <span className="t"><b>{l.title}</b><small>{l.text}{l.extra && <i>{l.extra}</i>}</small></span>
                <small>{l.right}</small>
                {l.kbd && <kbd>{l.kbd}</kbd>}
              </button>
            </div>
          ))}
        </div>
        <div className="fn-foot"><span><kbd>↑</kbd> <kbd>↓</kbd> choose</span><span><kbd>Enter</kbd> open</span><span><kbd>Tab</kbd> next group</span></div>
      </div>
    </Sheet>
  );
}
