import crypto from 'node:crypto';
import type { ZeroFrameDB } from '../db.js';
import type { GameId } from '../types.js';
import { ensureLabSchema } from './labDb.js';

export const TEAMFIGHT_WINDOW_SEC = 14;

export type FightOutcome = 'won' | 'lost' | 'traded';
export type FirstPick = 'ally' | 'enemy' | 'unknown';

export interface LedgerMarker {
  kind: string;
  /** Match-relative seconds. */
  timestamp_sec: number;
  label?: string;
  /** Optional kill count for multikill markers. */
  count?: number;
}

export interface LedgerSonarEvent {
  timestamp_sec: number;
  kind: string;
  label: string;
  side?: 'ally' | 'enemy';
}

export interface LedgerTranscript {
  start_sec: number;
  end_sec: number;
  text?: string;
}

export interface UltUse {
  timestamp_sec: number;
  label: string;
}

export interface TeamfightRecord {
  fight_index: number;
  start_sec: number;
  end_sec: number;
  outcome: FightOutcome;
  first_pick: FirstPick;
  ally_ults: UltUse[];
  enemy_ults: UltUse[];
  unknown_ults?: UltUse[];
  ally_kills: number;
  ally_deaths: number;
  comms_silent_sec: number | null;
  summary: string;
}

export interface SegmentInput {
  game: GameId | string;
  matchDurationSec: number;
  markers: LedgerMarker[];
  sonarEvents?: LedgerSonarEvent[];
  transcripts?: LedgerTranscript[];
}

interface Ev {
  t: number;
  type: 'kill' | 'death' | 'ult';
  count: number;
  side: 'ally' | 'enemy' | 'unknown';
  label: string;
}

export function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function ultSide(e: LedgerSonarEvent): 'ally' | 'enemy' | 'unknown' {
  if (e.side === 'ally' || e.side === 'enemy') return e.side;
  if (/enemy|foe|opponent/i.test(e.label)) return 'enemy';
  if (/ally|friendly|team/i.test(e.label)) return 'ally';
  return 'unknown';
}

function coveredSec(transcripts: LedgerTranscript[], start: number, end: number): number {
  const ranges = transcripts
    .map((t) => [Math.max(t.start_sec, start), Math.min(t.end_sec, end)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let covered = 0;
  let curEnd = -Infinity;
  let curStart = 0;
  for (const [a, b] of ranges) {
    if (a > curEnd) {
      if (curEnd > -Infinity) covered += curEnd - curStart;
      curStart = a;
      curEnd = b;
    } else if (b > curEnd) {
      curEnd = b;
    }
  }
  if (curEnd > -Infinity) covered += curEnd - curStart;
  return covered;
}

/** Pure, deterministic: same input => same fights. */
export function segmentMatchTeamfights(input: SegmentInput): TeamfightRecord[] {
  const events: Ev[] = [];
  for (const m of input.markers ?? []) {
    if (m.kind === 'kill' || m.kind === 'multikill' || m.kind === 'ace') {
      const count = m.kind === 'kill' ? 1 : Math.max(2, Math.floor(m.count ?? 2));
      events.push({ t: m.timestamp_sec, type: 'kill', count, side: 'ally', label: m.label ?? m.kind });
    } else if (m.kind === 'death') {
      events.push({ t: m.timestamp_sec, type: 'death', count: 1, side: 'enemy', label: m.label ?? 'death' });
    }
  }
  for (const s of input.sonarEvents ?? []) {
    if (/ult/i.test(s.kind)) {
      events.push({ t: s.timestamp_sec, type: 'ult', count: 1, side: ultSide(s), label: s.label });
    }
  }
  events.sort((a, b) => a.t - b.t || a.type.localeCompare(b.type));

  const clusters: Ev[][] = [];
  for (const ev of events) {
    const last = clusters[clusters.length - 1];
    if (last && ev.t - last[last.length - 1].t <= TEAMFIGHT_WINDOW_SEC) last.push(ev);
    else clusters.push([ev]);
  }

  const transcripts = input.transcripts ?? [];
  const duration = Math.max(input.matchDurationSec, 0);
  const fights: TeamfightRecord[] = [];
  for (const cluster of clusters) {
    const combat = cluster.filter((e) => e.type !== 'ult');
    if (combat.length === 0) continue;
    const kills = combat.filter((e) => e.type === 'kill').reduce((n, e) => n + e.count, 0);
    const deaths = combat.filter((e) => e.type === 'death').length;
    const outcome: FightOutcome = kills > deaths ? 'won' : kills < deaths ? 'lost' : 'traded';
    const firstPick: FirstPick = combat[0].type === 'kill' ? 'ally' : combat[0].type === 'death' ? 'enemy' : 'unknown';
    const toUse = (e: Ev): UltUse => ({ timestamp_sec: e.t, label: e.label });
    const allyUlts = cluster.filter((e) => e.type === 'ult' && e.side === 'ally').map(toUse);
    const enemyUlts = cluster.filter((e) => e.type === 'ult' && e.side === 'enemy').map(toUse);
    const unknownUlts = cluster.filter((e) => e.type === 'ult' && e.side === 'unknown').map(toUse);
    const start = Math.max(0, cluster[0].t - 1.5);
    const end = duration > 0 ? Math.min(duration, cluster[cluster.length - 1].t + 1.5) : cluster[cluster.length - 1].t + 1.5;
    const silent =
      transcripts.length > 0
        ? Math.max(0, Math.round(end - start - coveredSec(transcripts, start, end)))
        : null;
    const fpText =
      firstPick === 'ally' ? 'you got first pick' : firstPick === 'enemy' ? 'you died first' : 'first pick unknown';
    const outcomeText = outcome === 'won' ? 'Won' : outcome === 'lost' ? 'Lost' : 'Traded';
    const commsText = silent === null ? 'no comms transcript' : `comms silent ${silent}s`;
    const ultText =
      unknownUlts.length > 0
        ? `ults ${allyUlts.length} ally / ${enemyUlts.length} enemy / ${unknownUlts.length} unattributed`
        : `ally ults ${allyUlts.length} vs enemy ${enemyUlts.length}`;
    fights.push({
      fight_index: fights.length + 1,
      start_sec: Number(start.toFixed(2)),
      end_sec: Number(end.toFixed(2)),
      outcome,
      first_pick: firstPick,
      ally_ults: allyUlts,
      enemy_ults: enemyUlts,
      unknown_ults: unknownUlts,
      ally_kills: kills,
      ally_deaths: deaths,
      comms_silent_sec: silent,
      summary: `${outcomeText} at ${formatClock(start)} (personal ${kills}K/${deaths}D): ${fpText}; ${ultText}; ${commsText}`,
    });
  }
  return fights;
}

export interface GroundedFacts {
  game: string;
  fightCount: number;
  record: { won: number; lost: number; traded: number };
  fights: Array<{
    index: number;
    clock: string;
    outcome: FightOutcome;
    firstPick: FirstPick;
    allyUlts: number;
    enemyUlts: number;
    allyKills: number;
    allyDeaths: number;
    commsSilentSec: number | null;
  }>;
}

export function buildGroundedFacts(game: string, fights: TeamfightRecord[]): GroundedFacts {
  return {
    game,
    fightCount: fights.length,
    record: {
      won: fights.filter((f) => f.outcome === 'won').length,
      lost: fights.filter((f) => f.outcome === 'lost').length,
      traded: fights.filter((f) => f.outcome === 'traded').length,
    },
    fights: fights.map((f) => ({
      index: f.fight_index,
      clock: formatClock(f.start_sec),
      outcome: f.outcome,
      firstPick: f.first_pick,
      allyUlts: f.ally_ults.length,
      enemyUlts: f.enemy_ults.length,
      allyKills: f.ally_kills,
      allyDeaths: f.ally_deaths,
      commsSilentSec: f.comms_silent_sec,
    })),
  };
}

export function buildLocalLlmNarrationPrompt(fights: TeamfightRecord[], game = 'unknown'): string {
  const facts = buildGroundedFacts(game, fights);
  return [
    'You are a concise esports coach. Narrate the teamfights below.',
    'STRICT RULES: use ONLY the facts in the JSON. Do NOT invent kills, heroes, abilities, ult names, map callouts or numbers that are not present. If a field is null or "unknown", say it is unknown. No outside knowledge.',
    'Output: one short paragraph per fight (clock, outcome, first pick, ult economy, comms), then 2 bullet takeaways that cite only the given numbers.',
    '',
    'FACTS_JSON:',
    JSON.stringify(facts, null, 2),
  ].join('\n');
}

export function persistTeamfights(
  zfDb: ZeroFrameDB,
  matchId: string,
  game: string,
  fights: TeamfightRecord[],
): void {
  const raw = ensureLabSchema(zfDb);
  const now = new Date().toISOString();
  raw.exec('BEGIN');
  try {
    raw.prepare('DELETE FROM lab_teamfights WHERE match_id = ?').run(matchId);
    const ins = raw.prepare(
      `INSERT INTO lab_teamfights (id, match_id, game, fight_index, start_sec, end_sec, outcome, first_pick, ally_ults_json, enemy_ults_json, summary, metrics_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const f of fights) {
      ins.run(
        `tf_${crypto.randomUUID()}`,
        matchId,
        game,
        f.fight_index,
        f.start_sec,
        f.end_sec,
        f.outcome,
        f.first_pick,
        JSON.stringify(f.ally_ults),
        JSON.stringify(f.enemy_ults),
        f.summary,
        JSON.stringify({
          ally_kills: f.ally_kills,
          ally_deaths: f.ally_deaths,
          comms_silent_sec: f.comms_silent_sec,
        }),
        now,
      );
    }
    raw.exec('COMMIT');
  } catch (err) {
    raw.exec('ROLLBACK');
    throw err;
  }
}

export function listTeamfights(zfDb: ZeroFrameDB, matchId: string): TeamfightRecord[] {
  const raw = ensureLabSchema(zfDb);
  const rows = raw
    .prepare('SELECT * FROM lab_teamfights WHERE match_id = ? ORDER BY fight_index ASC')
    .all(matchId) as Array<Record<string, unknown>>;
  return rows.map((r) => {
    const metrics = JSON.parse(String(r.metrics_json || '{}')) as {
      ally_kills?: number;
      ally_deaths?: number;
      comms_silent_sec?: number | null;
    };
    return {
      fight_index: Number(r.fight_index),
      start_sec: Number(r.start_sec),
      end_sec: Number(r.end_sec),
      outcome: r.outcome as FightOutcome,
      first_pick: (r.first_pick as FirstPick) ?? 'unknown',
      ally_ults: JSON.parse(String(r.ally_ults_json)) as UltUse[],
      enemy_ults: JSON.parse(String(r.enemy_ults_json)) as UltUse[],
      ally_kills: metrics.ally_kills ?? 0,
      ally_deaths: metrics.ally_deaths ?? 0,
      comms_silent_sec: metrics.comms_silent_sec ?? null,
      summary: String(r.summary),
    };
  });
}
