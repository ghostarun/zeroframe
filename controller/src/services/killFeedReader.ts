/**
 * Kills and deaths, read from the text the game itself shows:
 *  - the kill feed (top right): the player's name on the left of a row is a kill, on the right a death;
 *  - "YOU WERE ELIMINATED BY …", "RESPAWN IN …", the kill cam's nameplate (Overwatch 2);
 *  - the "KILLED BY …" combat report (VALORANT).
 *
 * Nothing is guessed from colours: when the text cannot be read, no event is reported.
 *
 * This file is pure (words in, events out). `nodeEventScanner.ts` cuts the frames and runs the OCR.
 */
import type { GameId } from '../types.js';
import { confusionKey, editDistance, findLocalPlayerName, matchHeroName } from './matchStatsExtractor.js';

/** One OCR word. `x`, `r` (left, right) and `y` (top) are percentages of a 16:9 frame. */
export interface FeedWord {
  t: string;
  x: number;
  r: number;
  y: number;
}

export interface FeedFrame {
  timestampSec: number;
  words: FeedWord[];
}

export interface FeedKill {
  timestampSec: number;
  victim: string | null;
  sightings: number;
}

export interface FeedDeath {
  timestampSec: number;
  killer: string | null;
  sightings: number;
}

export interface FeedReading {
  playerName: string | null;
  kills: FeedKill[];
  deaths: FeedDeath[];
  /** Multi-kills the game announced itself ("TRIPLE KILL"). */
  announced: Array<{ timestampSec: number; count: number }>;
  /** Kills grouped into full-team kills by one player inside one round (VALORANT). */
  aces: Array<{ startSec: number; endSec: number; killTimestamps: number[] }>;
}

// ---------------------------------------------------------------------------------------------
// Where to look. Sizes are fractions of the frame HEIGHT, measured from the edge the HUD is pinned to,
// so 16:9, 16:10, 21:9 and 4:3 recordings all crop the same part of the HUD.
// ---------------------------------------------------------------------------------------------

export interface FeedStrip {
  anchor: 'left' | 'center' | 'right';
  width: number;
  top: number;
  bottom: number;
}

const FEED_STRIP_WIDTH = 0.72;

const STRIPS: Partial<Record<GameId, FeedStrip[]>> = {
  overwatch2: [
    { anchor: 'right', width: FEED_STRIP_WIDTH, top: 0.025, bottom: 0.34 }, // kill feed, RESPAWN IN
    { anchor: 'center', width: FEED_STRIP_WIDTH, top: 0.66, bottom: 0.84 }, // YOU WERE ELIMINATED BY, DOUBLE KILL
    { anchor: 'left', width: FEED_STRIP_WIDTH, top: 0.81, bottom: 0.95 }, // nameplate
    { anchor: 'left', width: FEED_STRIP_WIDTH, top: 0.02, bottom: 0.145 }, // party tag, DEATH SPECTATING
    { anchor: 'left', width: FEED_STRIP_WIDTH, top: 0.232, bottom: 0.272 }, // ASSEMBLE YOUR TEAM (hero selection)
  ],
  valorant: [
    { anchor: 'right', width: FEED_STRIP_WIDTH, top: 0.05, bottom: 0.42 }, // kill feed, KILLED BY
    { anchor: 'center', width: FEED_STRIP_WIDTH, top: 0.1, bottom: 0.27 }, // BUY PHASE, WON, SPIKE DEFUSED
  ],
  the_finals: [
    { anchor: 'right', width: FEED_STRIP_WIDTH, top: 0.03, bottom: 0.36 },
    { anchor: 'center', width: FEED_STRIP_WIDTH, top: 0.05, bottom: 0.25 }, // cashout, team wipe
    { anchor: 'center', width: FEED_STRIP_WIDTH, top: 0.58, bottom: 0.84 }, // ELIMINATED …
  ],
};

export function feedStripsForGame(game: GameId): FeedStrip[] | null {
  return STRIPS[game] ?? null;
}

/** Pixel height one full frame height is scaled to: feed text is 14 px high at 1080p, OCR wants about 30. */
export const FEED_SCALE_HEIGHT = 2160;
const STRIP_GAP_PX = 24;

/** FFmpeg filter that stacks the strips of one frame into a single picture. */
export function buildFeedFilter(game: GameId, stepSec: number): string {
  const strips = feedStripsForGame(game) ?? [];
  const sample = `fps=fps=1/${stepSec}:start_time=0:round=up`;
  const split = strips.map((_, i) => `[s${i}]`).join('');
  const cut = strips.map((s, i) => {
    const h = s.bottom - s.top;
    const x = s.anchor === 'left' ? '0' : s.anchor === 'right' ? `iw-${s.width}*ih` : `(iw-${s.width}*ih)/2`;
    const outW = Math.round(s.width * FEED_SCALE_HEIGHT);
    const outH = Math.round(h * FEED_SCALE_HEIGHT);
    return (
      `[s${i}]crop=${s.width}*ih:${Number(h.toFixed(4))}*ih:${x}:${s.top}*ih,` +
      `scale=${outW}:${outH}:flags=lanczos,setsar=1,pad=${outW}:${outH + STRIP_GAP_PX}:0:0:black[o${i}]`
    );
  });
  const stack = `${strips.map((_, i) => `[o${i}]`).join('')}vstack=inputs=${strips.length}[out]`;
  return `[0:v]${sample},format=gray,split=${strips.length}${split};${cut.join(';')};${stack}`;
}

/** Turns word boxes in the stacked picture (percentages of it) back into places on a 16:9 screen. */
export function mapFeedWords(game: GameId, words: FeedWord[]): FeedWord[] {
  const strips = feedStripsForGame(game) ?? [];
  const heights = strips.map((s) => Math.round((s.bottom - s.top) * FEED_SCALE_HEIGHT) + STRIP_GAP_PX);
  const totalH = heights.reduce((a, b) => a + b, 0);
  const out: FeedWord[] = [];
  for (const w of words) {
    const py = (w.y / 100) * totalH;
    let top = 0;
    const i = heights.findIndex((h) => {
      if (py < top + h) return true;
      top += h;
      return false;
    });
    const strip = strips[i];
    if (!strip) continue;
    const frameW = 16 / 9;
    const left = strip.anchor === 'left' ? 0 : strip.anchor === 'right' ? frameW - strip.width : (frameW - strip.width) / 2;
    const toPct = (pct: number) => ((left + (pct / 100) * strip.width) / frameW) * 100;
    out.push({
      t: w.t,
      x: Number(toPct(w.x).toFixed(2)),
      r: Number(toPct(w.r).toFixed(2)),
      y: Number(((strip.top + (py - top) / FEED_SCALE_HEIGHT) * 100).toFixed(2)),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------

/** Names typed into Settings ("PlayerOne, PlayerTwo#EU"), without the #tag. */
export function parsePlayerNames(value: string | null | undefined): string[] {
  const seen = new Set<string>();
  return String(value ?? '')
    .split(/[,;\n]/)
    .map((n) => n.split('#')[0]!.trim())
    .filter((n) => {
      const key = confusionKey(n);
      if (key.length < 2 || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

function allowedNameDistance(keyLength: number): number {
  return keyLength >= 8 ? 2 : keyLength >= 5 ? 1 : 0;
}

/** True when `text` is a (slightly misread) `name`, with at most a few stray characters from an icon around it. */
export function isSameName(text: string, name: string): boolean {
  const key = confusionKey(text);
  const want = confusionKey(name);
  if (want.length < 2 || !key) return false;
  const max = allowedNameDistance(want.length);
  if (Math.abs(key.length - want.length) <= max && editDistance(key, want) <= max) return true;
  // An icon next to the name is sometimes read as one or two letters glued to it.
  if (want.length < 5 || key.length <= want.length || key.length > want.length + 3) return false;
  return key.startsWith(want) || key.endsWith(want);
}

const lettersIn = (t: string): number => (t.match(/[\p{L}\p{N}]/gu) ?? []).length;

interface FeedRow {
  y: number;
  words: FeedWord[];
}

function groupRows(words: FeedWord[]): FeedRow[] {
  const rows: FeedRow[] = [];
  for (const w of [...words].sort((a, b) => a.y - b.y)) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row.y - w.y) <= 1.3) row.words.push(w);
    else rows.push({ y: w.y, words: [w] });
  }
  for (const r of rows) r.words.sort((a, b) => a.x - b.x);
  return rows;
}

/** Joins words that belong to one name (names may contain spaces); an icon gap is much wider than a space. */
function nameRuns(words: FeedWord[]): FeedWord[] {
  const runs: FeedWord[] = [];
  for (const w of words) {
    const last = runs[runs.length - 1];
    if (last && w.x - last.r <= 0.9) {
      last.t = `${last.t} ${w.t}`;
      last.r = Math.max(last.r, w.r);
    } else runs.push({ ...w });
  }
  return runs;
}

/** Things that can be destroyed and show up in the feed like a kill, and practice targets. */
const NOT_A_PLAYER_RE =
  /TURRET|TELEPORTER|IMMORTALITY|FIELD GENERATOR|TREE OF LIFE|PYLON|SHIELD GEN|TRAINING\s*BOT|STANDARD\s*BOT|TANK\s*BOT/i;

interface RowEvent {
  kind: 'kill' | 'death';
  other: string | null;
}

interface FeedZone {
  minX: number;
  top: number;
  bottom: number;
  /** The victim's name ends here or further right; the killer's never does. */
  victimEdge: number;
}

const FEED_ZONES: Partial<Record<GameId, FeedZone>> = {
  overwatch2: { minX: 60, top: 6.5, bottom: 33, victimEdge: 95 },
  valorant: { minX: 60, top: 6, bottom: 27, victimEdge: 90 },
  the_finals: { minX: 60, top: 4, bottom: 35, victimEdge: 90 },
};

function readRow(row: FeedRow, names: string[], zone: FeedZone): RowEvent | null {
  const runs = nameRuns(row.words);
  let at = runs.findIndex((r) => names.some((n) => isSameName(r.t, n)));
  if (at < 0) {
    // The gap to a neighbouring icon was read as a letter: try the single words too.
    const w = row.words.find((word) => names.some((n) => isSameName(word.t, n)));
    if (!w) return null;
    at = runs.findIndex((r) => w.x >= r.x - 0.01 && w.r <= r.r + 0.01);
    if (at < 0) return null;
    runs.splice(at, 1, { ...w });
  }
  const me = runs[at]!;
  const isName = (r: FeedWord) => lettersIn(r.t) >= 2;
  const right = runs.slice(at + 1).filter(isName);
  const left = runs.slice(0, at).filter(isName);
  if (me.r >= zone.victimEdge) return { kind: 'death', other: left[0]?.t ?? null };
  if (right.length > 0) {
    const victim = right[right.length - 1]!.t;
    if (names.some((n) => isSameName(victim, n))) return { kind: 'death', other: null };
    return NOT_A_PLAYER_RE.test(victim) ? null : { kind: 'kill', other: victim };
  }
  // Nothing readable on the right: a name in another script. The row still continues past the player's name.
  return { kind: 'kill', other: null };
}

// ---------------------------------------------------------------------------------------------
// Frames to events
// ---------------------------------------------------------------------------------------------

const ELIMINATED_BY_RE = /\bEL[I1L]M[I1L]NATE[DO0]\s+BY\b\s*(.*)$/i;
const SPECTATING_RE = /\bSPECTATING\b|\bRESPAWN(?:ING)?\s+IN\b/i;
/** Next to the respawn countdown of the kill cam. The headline above it is in a font that is rarely read. */
const KILL_CAM_RE = /\bMATCH\s+TIME\b/i;
const YOU_WERE_ELIMINATED_RE = /\bYOU\s+WERE\s+EL[I1L]M/i;
/** "ELIMINATED RIVALF'S IMMORTALITY FIELD": a device or a mech was destroyed, nobody died. */
const DEVICE_DESTROYED_RE =
  /\bEL[I1L]M[I1L]NATED\s+(\S.*?)\s+(?:IMMORTALITY|FIELD|MECH\b|TURRET|TELEPORTER|TREE\s+OF|PYLON|SHIELD|RALLY|TOTEM)/i;
/** The scoreboard or the settings menu lies over the HUD. */
const COVERED_RE = /\bSCOREBOARD\b|\bMATCH\s+RANK\b|\bRANK\s+RANGE\b|\bCONTROLS\b.*\bGAMEPLAY\b/i;
const PLAY_OF_THE_GAME_RE = /\bPLAY\s+OF\s+THE\s+(?:GAME|MATCH)\b/i;
/** Queue times and loot boxes are never on screen while a match is played. */
const IN_MENU_RE = /\b(?:ROLE|OPEN)\s+QUEUE\b|\bLOOT\s+BOX\b/i;
/** Hero selection at the start of a match (later rounds say PREPARE TO ATTACK). */
const ASSEMBLE_RE = /\bASSEMBLE\s+YOUR\b/i;
const KILLED_BY_RE = /\bKILLED\s+BY\b/i;
const BUY_PHASE_RE = /\bBUY\s+PHASE\b/i;
const ANNOUNCED: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bDOUBLE\s+KILL\b/i, 2],
  [/\bTRIPLE\s+KILL\b/i, 3],
  [/\bQUADRUPLE\s+KILL\b/i, 4],
  [/\bQUINTUPLE\s+KILL\b/i, 5],
  [/\bSEXTUPLE\s+KILL\b/i, 6],
];

const rowText = (row: FeedRow): string => row.words.map((w) => w.t).join(' ');

/** Words of the bottom-left nameplate. */
function nameplate(frame: FeedFrame): FeedWord[] {
  return frame.words.filter((w) => w.y >= 87 && w.y <= 94 && w.x >= 7.5 && w.x <= 22 && lettersIn(w.t) >= 3);
}

const PLATE_NOISE_RE = /SELECT|PERK|READY|ULTIMATE|LALT|RALT|PRESS|SHIFT|SPACE/i;

/** The player's own Overwatch name: it is under the health bar for most of the match. */
function discoverOverwatchName(frames: FeedFrame[], preferred: string | null): string | null {
  return findLocalPlayerName(
    'overwatch2',
    frames.map((f) => ({
      timestampSec: f.timestampSec,
      lines: f.words.map((w) => ({ text: w.t, xPct: w.x, yPct: w.y })),
    })),
    preferred,
  );
}

interface DeathSighting {
  t: number;
  killer: string | null;
  /** Only the feed row says so, and this is when it appeared. The player's own destroyed device writes the same row. */
  rowSince?: number;
}

/** Hero selection is this early when a recording begins before its match. Later it belongs to another match. */
const HERO_SELECT_MAX_SEC = 180;
/** Rows of the kill feed fade after about 7 s. */
const PLAY_MARGIN_SEC = 10;

/** End of the hero selection the recording begins with (null: it begins later). Nobody is killed before that. */
function heroSelectEnd(frames: FeedFrame[]): number | null {
  let end: number | null = null;
  for (const f of frames) {
    if (f.timestampSec > (end === null ? HERO_SELECT_MAX_SEC : end + 60)) break;
    if (groupRows(f.words).some((r) => ASSEMBLE_RE.test(rowText(r)))) end = f.timestampSec;
  }
  return end;
}

/** How different two readings of a name are: 0 is the same, 1 has nothing in common. */
function nameDifference(a: string, b: string): number {
  const x = confusionKey(a);
  const y = confusionKey(b);
  return editDistance(x, y) / Math.max(1, x.length, y.length);
}

/** The buttons for watching other players (top right) are only there while the player is dead. */
const hasSpectatorButtons = (frame: FeedFrame): boolean =>
  ['NEXT', 'PREV'].every((label) => frame.words.some((w) => w.y < 9 && w.x >= 70 && w.t.toUpperCase() === label));

export function readKillFeed(opts: {
  game: GameId;
  frames: FeedFrame[];
  stepSec: number;
  /** Names from Settings and from earlier matches. */
  playerNames?: string[];
  /** The match was over here (result banner): replays after it repeat old kills. */
  matchEndSec?: number | null;
}): FeedReading {
  const { game, stepSec } = opts;
  const zone = FEED_ZONES[game];
  const all = [...opts.frames].sort((a, b) => a.timestampSec - b.timestampSec);
  const names = [...(opts.playerNames ?? [])];
  if (game === 'overwatch2') {
    const found = discoverOverwatchName(all, null);
    if (found && !names.some((n) => isSameName(found, n))) names.unshift(found);
  }
  const reading: FeedReading = { playerName: null, kills: [], deaths: [], announced: [], aces: [] };
  if (!zone) return reading;

  const matchEnd = opts.matchEndSec ?? null;
  const potg = all.find((f) => groupRows(f.words).some((r) => PLAY_OF_THE_GAME_RE.test(rowText(r))));
  const endSec = Math.min(matchEnd !== null ? matchEnd + stepSec : Infinity, potg?.timestampSec ?? Infinity);
  const frames = all.filter((f) => f.timestampSec < endSec);

  /** Events happen between two sampled frames; the middle is off by at most one second. */
  const before = (t: number) => Number(Math.max(0, t - stepSec / 2).toFixed(2));

  const nameHits = new Map<string, number>();
  interface OpenKill extends FeedKill {
    first: number;
    lastSeen: number;
    lastY: number;
    /** A destroyed device, not a kill. */
    device: boolean;
  }
  const destroyed: Array<{ t: number; owner: string }> = [];
  const deathRows: Array<{ first: number; lastSeen: number; lastY: number; killer: string | null }> = [];
  /** Own nameplate on screen, and proof of being dead: they tell a death from a destroyed device. */
  const ownPlates: number[] = [];
  const deadAt: number[] = [];
  const open: OpenKill[] = [];
  /** Who other players killed, as the last samples showed it. */
  let othersKilled: Array<{ t: number; victim: string }> = [];
  const deathSightings: DeathSighting[] = [];
  const aliveAt: number[] = [];
  const buyPhases: number[] = [];
  let killedByLastSeen = -Infinity;
  let foreignPlates: number[] = [];

  for (const frame of frames) {
    const t = frame.timestampSec;
    const rows = groupRows(frame.words);
    const inFeed = rows
      .map((r) => ({ y: r.y, words: r.words.filter((w) => w.x >= zone.minX && w.y >= zone.top && w.y <= zone.bottom) }))
      .filter((r) => r.words.length > 0);

    const texts = rows.map(rowText);
    const joined = texts.join(' | ');
    if (game === 'overwatch2') {
      for (const text of texts) {
        const owner = DEVICE_DESTROYED_RE.exec(text)?.[1];
        if (owner) destroyed.push({ t, owner: owner.replace(/['’]?S$/i, '') });
      }
    }

    let diedHere = false;
    const matched = new Set<OpenKill>();
    const killRows: Array<{ y: number; other: string | null }> = [];
    othersKilled = othersKilled.filter((o) => t - o.t <= stepSec * 2 + 0.6);
    for (const row of inFeed) {
      const ev = names.length ? readRow(row, names, zone) : null;
      if (!ev) {
        const run = nameRuns(row.words).filter((r) => confusionKey(r.t).length >= 3);
        const [killer, last] = [run[0]?.t, run[run.length - 1]?.t];
        // A row whose killer could be the player, badly read, says nothing about others.
        if (run.length >= 2 && names.every((n) => nameDifference(killer!, n) > 0.5)) othersKilled.push({ t, victim: last! });
        continue;
      }
      const hit = names.find((n) => row.words.some((w) => isSameName(w.t, n)) || nameRuns(row.words).some((w) => isSameName(w.t, n)));
      if (hit) nameHits.set(hit, (nameHits.get(hit) ?? 0) + 1);
      if (ev.kind === 'death') {
        diedHere = true;
        let up = deathRows.find(
          (r) =>
            r.lastSeen < t &&
            t - r.lastSeen <= stepSec * 2 + 0.6 &&
            row.y >= r.lastY - 2 &&
            (!r.killer || !ev.other || nameDifference(r.killer, ev.other) <= 0.55),
        );
        if (up) Object.assign(up, { lastSeen: t, lastY: row.y, killer: up.killer ?? ev.other });
        else deathRows.push((up = { first: t, lastSeen: t, lastY: row.y, killer: ev.other }));
        deathSightings.push({ t, killer: ev.other, rowSince: up.first });
        continue;
      }
      // Fewer than three letters is an icon or half a word, not a name.
      let victim = ev.other && confusionKey(ev.other).length >= 3 ? ev.other : null;
      // The feed is tilted while the view shakes: the player's name can stand next to the victim of the row below, which
      // somebody else killed a moment ago. The kill counts, the name does not.
      const isVictim = (name: string): boolean => victim !== null && nameDifference(name, victim) <= 0.34;
      if (othersKilled.some((o) => o.t < t && isVictim(o.victim)) && !inFeed.some((r) => r !== row && r.words.some((w) => isVictim(w.t)))) {
        victim = null;
      }
      killRows.push({ y: row.y, other: victim });
    }

    // A row stays on screen for several samples: match it to the kill already counted. New rows appear at the top
    // and push the others down, so a row never moves up.
    const free = (maxGapSec: number) => open.filter((k) => !matched.has(k) && t - k.lastSeen <= maxGapSec);
    const longGap = stepSec * 2 + 0.6;
    const oneStep = stepSec + 0.6;
    const see = (kill: OpenKill, row: (typeof killRows)[number]) => {
      kill.lastSeen = t;
      kill.lastY = row.y;
      kill.sightings += 1;
      kill.victim ??= row.other;
      matched.add(kill);
    };
    const passes: Array<(row: (typeof killRows)[number]) => OpenKill | undefined> = [
      (row) =>
        free(longGap)
          .filter((k) => k.victim && row.other && isSameName(row.other, k.victim))
          // The same player can only be killed again after a destroyed device; that row is above the old one.
          .filter((k) => !k.device || row.y >= k.lastY - 2)
          .sort((a, b) => Math.abs(a.lastY - row.y) - Math.abs(b.lastY - row.y))[0],
      // Read differently this time: the old row must still be up, so this is it.
      (row) =>
        free(oneStep).find(
          (k) =>
            k.victim &&
            row.other &&
            t - k.first < 7 &&
            row.y >= k.lastY - 1.2 &&
            (nameDifference(row.other, k.victim) <= 0.55 || k.lastY >= zone.top + 4),
        ),
      (row) =>
        free(longGap)
          .filter((k) => (!k.victim || !row.other) && row.y >= k.lastY - 2)
          .sort((a, b) => Math.abs(a.lastY - row.y) - Math.abs(b.lastY - row.y))[0],
    ];
    let rest = killRows;
    for (const find of passes) {
      rest = rest.filter((row) => {
        const kill = find(row);
        if (kill) see(kill, row);
        return !kill;
      });
    }
    // Watching the kill cam: the player's name in it is not a new kill.
    const watching =
      game === 'overwatch2' &&
      (SPECTATING_RE.test(joined) ||
        hasSpectatorButtons(frame) ||
        (KILL_CAM_RE.test(joined) && !COVERED_RE.test(joined)));
    for (const row of rest) {
      if (watching && !row.other) continue;
      const kill: OpenKill = {
        timestampSec: before(t), victim: row.other, sightings: 1, first: t, lastSeen: t, lastY: row.y, device: false,
      };
      open.push(kill);
      matched.add(kill);
    }
    // Rows that were up when the scoreboard opened are still the same rows afterwards.
    if (COVERED_RE.test(joined)) for (const k of open) if (t - k.lastSeen <= oneStep) k.lastSeen = t;
    // One destroyed device is one row: the oldest one (furthest down) with that name.
    for (const d of destroyed) {
      if (d.t !== t && t - d.t > oneStep) continue;
      const about = open.filter(
        (k) => k.victim && Math.abs(k.first - d.t) <= oneStep && nameDifference(k.victim, d.owner) <= 0.4,
      );
      if (about.length === 0 || about.some((k) => k.device)) continue;
      about.sort((a, b) => a.first - b.first || b.lastY - a.lastY)[0]!.device = true;
    }

    if (BUY_PHASE_RE.test(joined)) buyPhases.push(t);

    if (game === 'overwatch2' || game === 'the_finals') {
      const by = texts.map((x) => ELIMINATED_BY_RE.exec(x)).find(Boolean);
      if (by) {
        diedHere = true;
        deathSightings.push({ t, killer: by[1]!.trim() || null });
      }
      if (by || YOU_WERE_ELIMINATED_RE.test(joined)) deadAt.push(t);
      for (const [re, count] of ANNOUNCED) {
        if (!re.test(joined)) continue;
        const last = reading.announced[reading.announced.length - 1];
        if (last && t - last.timestampSec <= 8) last.count = Math.max(last.count, count);
        else reading.announced.push({ timestampSec: before(t), count });
      }
    }

    if (game === 'overwatch2') {
      const spectating = SPECTATING_RE.test(joined);
      if (spectating) {
        diedHere = true;
        deathSightings.push({ t, killer: null });
      }
      if (watching) {
        diedHere = true;
        deadAt.push(t);
      }
      // The scoreboard covers the nameplate, and the chat is written in its place.
      const chatting = frame.words.some((w) => w.y >= 86 && w.y <= 95 && w.x < 20 && /[:()[\]]/.test(w.t));
      const plate = COVERED_RE.test(joined) || chatting ? [] : nameplate(frame);
      // The recognizer sometimes splits the name in two.
      const plateText = [...plate].sort((a, b) => a.x - b.x).map((w) => w.t).join('');
      const own = [...plate.map((w) => w.t), plateText].some((text) => names.some((n) => isSameName(text, n)));
      if (own) ownPlates.push(t);
      if (own && !diedHere) aliveAt.push(t);
      const foreign =
        !own &&
        !IN_MENU_RE.test(joined) &&
        names.length > 0 &&
        plate.some(
          (w) =>
            !PLATE_NOISE_RE.test(w.t) &&
            lettersIn(w.t) >= 4 &&
            !matchHeroName(game, w.t) &&
            names.every((n) => editDistance(confusionKey(w.t), confusionKey(n)) > confusionKey(n).length / 2),
        );
      if (foreign) {
        if (t - (foreignPlates[foreignPlates.length - 1] ?? t) > longGap) foreignPlates = [];
        foreignPlates.push(t);
        // The kill cam shows the killer's nameplate: two samples in a row, not one misread word.
        if (foreignPlates.length === 2) deathSightings.push({ t: foreignPlates[0]!, killer: null });
        if (foreignPlates.length >= 2) deathSightings.push({ t, killer: null });
      } else if (own) foreignPlates = [];
    }

    if (game === 'valorant' && KILLED_BY_RE.test(joined)) {
      // The combat report stays up until the next round and can be toggled: only its first showing is a death.
      const lastBuy = buyPhases[buyPhases.length - 1] ?? -Infinity;
      if (t - killedByLastSeen > 37 && t - lastBuy > 3) {
        deathSightings.push({ t, killer: null });
      }
      killedByLastSeen = t;
    }
  }

  // Menus and hero selection also show names. Without a second name an event has to be close to a sign of play: the
  // player's nameplate, or a death screen. A recording in which the nameplate can never be read tells nothing about it.
  const selectEnd = game === 'overwatch2' ? heroSelectEnd(all) : null;
  const firstPlay = game === 'overwatch2' ? Math.min(ownPlates[0] ?? Infinity, deadAt[0] ?? Infinity) : 0;
  const lastPlay = Math.max(ownPlates[ownPlates.length - 1] ?? 0, deadAt[deadAt.length - 1] ?? 0);
  const outsideMatch = (t: number, other: string | null): boolean =>
    (selectEnd !== null && t <= selectEnd) ||
    (!other && game === 'overwatch2' && ownPlates.length > 0 && (t < firstPlay - PLAY_MARGIN_SEC || t > lastPlay + PLAY_MARGIN_SEC));
  if (selectEnd !== null) reading.announced = reading.announced.filter((a) => a.timestampSec > selectEnd);
  reading.kills = open
    .filter((k) => !k.device && !outsideMatch(k.timestampSec, k.victim))
    .map(({ timestampSec, victim, sightings }) => ({ timestampSec, victim, sightings }));

  // One death per life. Overwatch shows the own nameplate again once the player is back;
  // elsewhere two deaths are never closer than a respawn.
  const minLifeSec = game === 'overwatch2' ? 5 : 12;
  const oneStepSec = stepSec + 0.6;
  interface OpenDeath extends FeedDeath {
    first: number;
    last: number;
  }
  const deaths: OpenDeath[] = [];
  // The player's name on the right of a row, but the player plays on: a device of theirs was destroyed.
  // A real death says so in the middle of the screen in the same moment.
  const livesOn = (rowSince: number): boolean =>
    game === 'overwatch2' &&
    !deadAt.some((d) => d >= rowSince - oneStepSec && d <= rowSince + oneStepSec) &&
    ownPlates.some((p) => p >= rowSince && p <= rowSince + 8);
  for (const s of deathSightings.sort((a, b) => a.t - b.t)) {
    if (outsideMatch(s.t, s.killer)) continue;
    if (s.rowSince !== undefined && livesOn(s.rowSince)) continue;
    const cur = deaths[deaths.length - 1];
    const sameLife =
      cur !== undefined &&
      (s.t - cur.last <= stepSec * 2 + 0.6 ||
        s.t - cur.first < minLifeSec ||
        (game === 'overwatch2' && s.t - cur.first <= 25 && !aliveAt.some((a) => a > cur.first && a < s.t)));
    if (cur && sameLife) {
      cur.last = s.t;
      cur.sightings += 1;
      cur.killer ??= s.killer;
      continue;
    }
    deaths.push({ timestampSec: before(s.t), killer: s.killer, sightings: 1, first: s.t, last: s.t });
  }
  reading.deaths = deaths.map(({ timestampSec, killer, sightings }) => ({ timestampSec, killer, sightings }));

  if (game === 'valorant') reading.aces = findAces(reading.kills, reading.deaths, buyPhases);
  reading.playerName =
    [...nameHits.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (game === 'overwatch2' ? (names[0] ?? null) : null);
  return reading;
}

/** Five different enemies in one round. A buy phase or a long pause between two kills is another round. */
function findAces(kills: FeedKill[], deaths: FeedDeath[], buyPhases: number[]): FeedReading['aces'] {
  const out: FeedReading['aces'] = [];
  let round: FeedKill[] = [];
  const flush = () => {
    if (round.length >= 5) {
      const killTimestamps = round.map((k) => k.timestampSec);
      out.push({ startSec: killTimestamps[0]!, endSec: killTimestamps[killTimestamps.length - 1]! + 2.5, killTimestamps });
    }
    round = [];
  };
  for (const kill of kills) {
    const prev = round[round.length - 1];
    if (prev) {
      const newRound =
        kill.timestampSec - prev.timestampSec > 100 ||
        buyPhases.some((b) => b > prev.timestampSec && b < kill.timestampSec) ||
        // Without a readable buy phase in between, a pause this long is not proof of the same round.
        (buyPhases.length === 0 && kill.timestampSec - prev.timestampSec > 35) ||
        deaths.some((d) => d.timestampSec > prev.timestampSec + 4 && d.timestampSec < kill.timestampSec - 4) ||
        round.some((k) => k.victim && kill.victim && isSameName(kill.victim, k.victim));
      if (newRound) flush();
    }
    round.push(kill);
  }
  flush();
  return out;
}
