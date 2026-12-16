import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  BarChart3,
  Bell,
  Compass,
  Cpu,
  Film,
  Pencil,
  Radio,
  Scissors,
  Search,
  Settings,
  Skull,
  Smartphone,
  Video,
  X,
} from 'lucide-react';

export interface WayfinderAction {
  id: string;
  group: 'Review & Clip' | 'Export & Share' | 'Record & OBS' | 'Alerts & Stream' | 'Performance';
  title: string;
  description: string;
  location: string;
  shortcut?: string;
  keywords: string;
  disabled?: boolean;
  icon: 'draw' | 'death' | 'recap' | 'trim' | 'shorts' | 'discord' | 'reel' | 'capture' | 'wayfinder' | 'alerts' | 'stream' | 'fps' | 'settings';
  onSelect: () => void;
}

interface WayfinderPaletteProps {
  open: boolean;
  actions: WayfinderAction[];
  onClose: () => void;
}

function ActionIcon({ kind }: { kind: WayfinderAction['icon'] }) {
  switch (kind) {
    case 'draw':
      return <Pencil size={14} />;
    case 'death':
      return <Skull size={14} />;
    case 'recap':
      return <BarChart3 size={14} />;
    case 'trim':
      return <Scissors size={14} />;
    case 'shorts':
      return <Smartphone size={14} />;
    case 'discord':
      return <Film size={14} />;
    case 'reel':
      return <Film size={14} />;
    case 'capture':
      return <Video size={14} />;
    case 'wayfinder':
      return <Compass size={14} />;
    case 'alerts':
      return <Bell size={14} />;
    case 'stream':
      return <Radio size={14} />;
    case 'fps':
      return <Cpu size={14} />;
    default:
      return <Settings size={14} />;
  }
}

/**
 * Implicit Wayfinder Directory (Ctrl+K or header "Find feature…"):
 * Gives users a zero-hunt, plain-English map of every capability and shows
 * the exact spatial location where each tool lives so nothing is ever hidden.
 */
export function WayfinderPalette({ open, actions, onClose }: WayfinderPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeGroup, setActiveGroup] = useState<'All' | WayfinderAction['group']>('All');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveGroup('All');
      setActiveIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const groupTabs: Array<'All' | WayfinderAction['group']> = [
    'All',
    'Review & Clip',
    'Export & Share',
    'Record & OBS',
    'Alerts & Stream',
    'Performance',
  ];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return actions.filter((a) => {
      if (activeGroup !== 'All' && a.group !== activeGroup) return false;
      if (!q) return true;
      return (
        a.title.toLowerCase().includes(q) ||
        a.description.toLowerCase().includes(q) ||
        a.location.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q) ||
        a.keywords.toLowerCase().includes(q)
      );
    });
  }, [actions, query, activeGroup]);

  useEffect(() => {
    if (activeIdx >= filtered.length) setActiveIdx(0);
  }, [filtered.length, activeIdx]);

  if (!open) return null;

  const grouped = new Map<WayfinderAction['group'], WayfinderAction[]>();
  for (const item of filtered) {
    const list = grouped.get(item.group) ?? [];
    list.push(item);
    grouped.set(item.group, list);
  }

  const runAction = (item: WayfinderAction) => {
    if (item.disabled) return;
    onClose();
    item.onSelect();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Feature Wayfinder"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          setActiveIdx((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          setActiveIdx((i) => (filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0));
        } else if (e.key === 'Enter' && filtered[activeIdx]) {
          e.preventDefault();
          runAction(filtered[activeIdx]!);
        }
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 95,
        background: 'rgba(4, 6, 10, 0.78)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: '9vh',
        paddingLeft: 16,
        paddingRight: 16,
      }}
    >
      <div
        style={{
          width: 'min(640px, 94vw)',
          maxHeight: '76vh',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--surface-1)',
          border: '1px solid var(--border)',
          borderRadius: 12,
          overflow: 'hidden',
          boxShadow: '0 24px 72px rgba(0, 0, 0, 0.75)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '12px 14px',
            borderBottom: '1px solid var(--border)',
            background: 'var(--surface-2)',
          }}
        >
          <Search size={15} style={{ color: 'var(--accent)', flex: 'none' }} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="Where do I… (e.g. draw, shorts, death reel, OBS, phone alerts, FPS)"
            style={{
              flex: 1,
              background: 'transparent',
              border: 'none',
              outline: 'none',
              color: 'var(--ink)',
              fontSize: 13.5,
            }}
          />
          <span className="mono" style={{ fontSize: 10.5, color: 'var(--ink-dim)' }}>
            ESC
          </span>
          <button
            type="button"
            className="zf-btn zf-btn-ghost"
            onClick={onClose}
            aria-label="Close Wayfinder"
            style={{ padding: 4 }}
          >
            <X size={14} />
          </button>
        </div>

        {/* Browseable Master Directory Category Tabs (zero guessing what to type!) */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 5,
            padding: '8px 12px',
            borderBottom: '1px solid var(--border)',
            background: 'rgba(255,255,255,0.02)',
          }}
        >
          {groupTabs.map((g) => {
            const cnt = g === 'All' ? actions.length : actions.filter((a) => a.group === g).length;
            const isSel = activeGroup === g;
            return (
              <button
                key={g}
                type="button"
                onClick={() => {
                  setActiveGroup(g);
                  setActiveIdx(0);
                }}
                style={{
                  padding: '3px 9px',
                  borderRadius: 999,
                  fontSize: 11.5,
                  fontWeight: isSel ? 700 : 550,
                  border: `1px solid ${isSel ? 'var(--accent)' : 'var(--border)'}`,
                  background: isSel ? 'color-mix(in srgb, var(--accent) 18%, transparent)' : 'var(--bg-card)',
                  color: isSel ? 'var(--ink)' : 'var(--ink-muted)',
                  cursor: 'pointer',
                }}
              >
                {g} <span style={{ opacity: 0.7 }}>({cnt})</span>
              </button>
            );
          })}
        </div>

        <div style={{ padding: '10px 12px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {filtered.length === 0 ? (
            <div style={{ padding: 24, textAlign: 'center', color: 'var(--ink-muted)', fontSize: 12.5 }}>
              No matching feature for &ldquo;{query}&rdquo;. Try &ldquo;shorts&rdquo;, &ldquo;draw&rdquo;, &ldquo;OBS&rdquo;, or &ldquo;alerts&rdquo;.
            </div>
          ) : (
            Array.from(grouped.entries()).map(([groupName, items]) => (
              <div key={groupName} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div
                  style={{
                    fontSize: 10.5,
                    fontWeight: 650,
                    letterSpacing: 0.5,
                    textTransform: 'uppercase',
                    color: 'var(--ink-dim)',
                    padding: '0 6px',
                  }}
                >
                  {groupName}
                </div>
                {items.map((item) => {
                  const flatIdx = filtered.indexOf(item);
                  const isActive = flatIdx === activeIdx;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      disabled={item.disabled}
                      onMouseEnter={() => setActiveIdx(flatIdx)}
                      onClick={() => runAction(item)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        padding: '8px 10px',
                        borderRadius: 8,
                        textAlign: 'left',
                        border: `1px solid ${isActive ? 'var(--accent)' : 'transparent'}`,
                        background: isActive ? 'var(--surface-2)' : 'transparent',
                        opacity: item.disabled ? 0.45 : 1,
                        cursor: item.disabled ? 'not-allowed' : 'pointer',
                      }}
                    >
                      <span
                        style={{
                          width: 28,
                          height: 28,
                          borderRadius: 7,
                          background: 'var(--bg-btn)',
                          border: '1px solid var(--border)',
                          display: 'grid',
                          placeItems: 'center',
                          color: isActive ? 'var(--accent)' : 'var(--ink-muted)',
                          flex: 'none',
                        }}
                      >
                        <ActionIcon kind={item.icon} />
                      </span>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 12.5, fontWeight: 650, color: 'var(--ink)' }}>
                            {item.title}
                          </span>
                          <span
                            style={{
                              fontSize: 10,
                              padding: '1px 6px',
                              borderRadius: 999,
                              background: 'var(--bg-btn)',
                              border: '1px solid var(--border)',
                              color: 'var(--ink-muted)',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {item.location}
                          </span>
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--ink-muted)', marginTop: 1 }}>
                          {item.description}
                        </div>
                      </div>
                      {item.shortcut && (
                        <kbd
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            padding: '2px 6px',
                            borderRadius: 5,
                            background: 'var(--bg-input)',
                            border: '1px solid var(--border)',
                            color: 'var(--ink-muted)',
                          }}
                        >
                          {item.shortcut}
                        </kbd>
                      )}
                      <ArrowRight size={13} style={{ color: isActive ? 'var(--accent)' : 'var(--ink-dim)', flex: 'none' }} />
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '8px 14px',
            borderTop: '1px solid var(--border)',
            background: 'var(--surface-2)',
            fontSize: 11,
            color: 'var(--ink-dim)',
          }}
        >
          <span>Every feature shows its home location so you never have to hunt twice.</span>
          <span className="mono">↑↓ Navigate · Enter Open</span>
        </div>
      </div>
    </div>
  );
}
