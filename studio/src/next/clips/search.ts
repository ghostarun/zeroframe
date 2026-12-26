/** Finding a clip or a match by what a player remembers: name, note, tag, map, hero, game, result, or when it was. */
import type { MatchSummary } from '../../types';
import { clock, gameName, heroOf, mapOf, modeOf, nightDay, nightName, nightOf, resultOf } from '../lib';
import type { ShelfClip } from '../shelf';

const plain = (s: string): string => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const PHRASES = /\b(last night|this week|last week|this month|last month|this year|last year)\b/g;

/** Words that say nothing: 'on ilios', 'in november', 'last tuesday'. */
const SMALL = new Set(['a', 'an', 'the', 'on', 'in', 'at', 'as', 'of', 'from', 'with', 'and', 'my', 'last']);

/** 'last night ana' -> ['last night', 'ana'] */
export function askedFor(query: string): string[] {
  const phrases: string[] = [];
  const rest = plain(query).replace(PHRASES, (p) => { phrases.push(p); return ' '; });
  const words = rest.split(/[\s,]+/).filter(Boolean);
  const real = words.filter((w) => !SMALL.has(w));
  return phrases.length || real.length ? [...phrases, ...real] : words;
}
/** Every word has to be there. Short words and numbers only at the start of a word: "2" is not "12". */
export const fits = (text: string, words: string[]): boolean =>
  words.every((w) => text.includes(w.length < 3 || /^\d/.test(w) ? ` ${w}` : w));

const DAY = 864e5;
const noon = (night: string): number => new Date(`${night}T12:00:00`).getTime();
const today = (): string => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const monday = (ms: number): number => { const d = new Date(ms); return Math.round((ms - ((d.getDay() + 6) % 7) * DAY) / DAY); };
/** Nights since then: 0 is the night of today. */
export const nightsAgo = (night: string): number => Math.round((noon(today()) - noon(night)) / DAY);

let whenDay = '';
const whenCache = new Map<string, string>();
/** All the words for one night: "last night yesterday thursday 24 december 2026 24.12 this week ...". */
export function whenWords(night: string): string {
  const now = today();
  if (now !== whenDay) { whenCache.clear(); whenDay = now; }
  const known = whenCache.get(night);
  if (known) return known;
  const d = new Date(noon(night));
  const t = new Date(noon(now));
  const ago = nightsAgo(night);
  const weeks = Math.round((monday(t.getTime()) - monday(d.getTime())) / 7);
  const months = (t.getFullYear() - d.getFullYear()) * 12 + t.getMonth() - d.getMonth();
  const years = t.getFullYear() - d.getFullYear();
  const words = [
    nightName(night), nightDay(night), d.toLocaleDateString('en-GB', { weekday: 'long' }), d.toLocaleDateString('en-GB', { month: 'long', day: 'numeric' }), d.getFullYear(),
    `${d.getDate()}.${d.getMonth() + 1}`, `${d.getDate()}/${d.getMonth() + 1}`,
    ago <= 0 && 'today tonight', ago === 1 && 'yesterday last night',
    weeks === 0 && 'this week', weeks === 1 && 'last week', months === 0 && 'this month', months === 1 && 'last month', years === 0 && 'this year', years === 1 && 'last year',
  ];
  const text = plain(words.filter(Boolean).join(' '));
  whenCache.set(night, text);
  return text;
}
const RESULT_WORDS = { won: 'won win victory', lost: 'lost loss defeat', draw: 'draw' };
const resultWords = (r: string | null | undefined): string => { const x = resultOf({ result: r }); return x ? RESULT_WORDS[x] : ''; };

/** The hero of the clip; when the match has none chosen, the one with the most time. */
export const heroOfClip = (c: ShelfClip, m?: MatchSummary | null): string | null => c.hero ?? (m ? heroOf(m) : null);
export const whereOf = (c: ShelfClip, hero: string | null): string => [c.mapName, hero].filter(Boolean).join(', ') || (c.kind === 'file' ? 'Own file' : gameName(c.game));

const clipCache = new WeakMap<ShelfClip, { hero: string | null; text: string }>();
export function clipText(c: ShelfClip, hero: string | null): string {
  const known = clipCache.get(c);
  const own = known && known.hero === hero ? known.text : plain([
    c.name, c.autoLabel, c.note, ...c.tags, ...c.tags.filter((t) => t.includes('-')).map((t) => t.replace(/-/g, ' ')), c.mapName, hero, gameName(c.game), c.game.replace(/_/g, ' '), resultWords(c.result),
    c.kind === 'file' && 'own file replay', c.death && 'death', clock(c.playedAt),
  ].filter(Boolean).join(' '));
  if (own !== known?.text) clipCache.set(c, { hero, text: own });
  return ` ${own} ${whenWords(nightOf(c.playedAt))}`.replace(/\n/g, ' ');
}
const matchCache = new WeakMap<MatchSummary, string>();
export function matchText(m: MatchSummary): string {
  let own = matchCache.get(m);
  if (own === undefined) {
    own = plain([mapOf(m), heroOf(m), modeOf(m), gameName(m.game), m.game.replace(/_/g, ' '), resultWords(m.result), m.notes, clock(m.started_at), ...m.clips.flatMap((c) => c.tags ?? [])].filter(Boolean).join(' '));
    matchCache.set(m, own);
  }
  return ` ${own} ${whenWords(nightOf(m.started_at))}`;
}
