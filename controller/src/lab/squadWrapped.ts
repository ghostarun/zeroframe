import crypto from 'node:crypto';
import type { ZeroFrameDB } from '../db.js';
import { isTrustedMarker } from '../services/markerTrust.js';
import { ensureLabSchema } from './labDb.js';

/**
 * Feature #11 — Squad Bus (zero-server AES-256-GCM feed) & Sunday Squad Wrapped.
 */

// ───────────────────────── Encryption ─────────────────────────

const ENVELOPE_PREFIX = 'zfsq1';

export function generateSquadKey(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function buildSquadInvite(squadId: string, key: string): string {
  return `zeroframe://squad/join?s=${encodeURIComponent(squadId)}&k=${key}`;
}

export function parseSquadInvite(invite: string): { squadId: string; key: string } | null {
  try {
    const u = new URL(invite);
    const s = u.searchParams.get('s');
    const k = u.searchParams.get('k');
    if (!s || !k) return null;
    return { squadId: s, key: k };
  } catch {
    return null;
  }
}

function keyBuffer(secret: string): Buffer {
  const buf = Buffer.from(secret, 'base64url');
  if (buf.length !== 32) {
    throw new Error('Squad key must be 32 bytes (base64url).');
  }
  return buf;
}

/** Returns `zfsq1.<iv>.<tag>.<ciphertext>` (all base64url). */
export function encryptSquadManifest(manifest: unknown, secret: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer(secret), iv);
  cipher.setAAD(Buffer.from(ENVELOPE_PREFIX));
  const ct = Buffer.concat([cipher.update(JSON.stringify(manifest), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [ENVELOPE_PREFIX, iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
}

/** Throws if the key is wrong or the envelope was tampered with. */
export function decryptSquadManifest<T = unknown>(envelope: string, secret: string): T {
  const parts = String(envelope).split('.');
  if (parts.length !== 4 || parts[0] !== ENVELOPE_PREFIX) {
    throw new Error('Invalid squad envelope.');
  }
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ct = Buffer.from(parts[3], 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('Invalid squad envelope.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer(secret), iv);
  decipher.setAAD(Buffer.from(ENVELOPE_PREFIX));
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(pt.toString('utf8')) as T;
}

// ───────────────────────── Feed persistence ─────────────────────────

export interface SquadFeedRow {
  id: string;
  squad_id: string;
  sender: string;
  game: string;
  title: string;
  clip_id: string | null;
  encrypted: boolean;
  payload: unknown;
  created_at: string;
}

export function appendSquadFeed(
  db: ZeroFrameDB,
  input: {
    squadId?: string;
    sender: string;
    game: string;
    title: string;
    clipId?: string | null;
    payload?: unknown;
    secret?: string | null;
  },
): SquadFeedRow {
  const raw = ensureLabSchema(db);
  const id = `sqf_${crypto.randomUUID().slice(0, 12)}`;
  const encrypted = Boolean(input.secret);
  const body = encrypted
    ? { envelope: encryptSquadManifest(input.payload ?? {}, input.secret!) }
    : (input.payload ?? {});
  raw
    .prepare(
      `INSERT INTO lab_squad_feed (id, squad_id, sender, game, title, clip_id, payload_json, encrypted, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.squadId || 'default',
      input.sender,
      input.game,
      input.title,
      input.clipId ?? null,
      JSON.stringify(body),
      encrypted ? 1 : 0,
      new Date().toISOString(),
    );
  return listSquadFeed(db, { id })[0];
}

export function listSquadFeed(
  db: ZeroFrameDB,
  opts: { squadId?: string; secret?: string | null; limit?: number; id?: string } = {},
): SquadFeedRow[] {
  const raw = ensureLabSchema(db);
  const rows = (
    opts.id
      ? raw.prepare('SELECT * FROM lab_squad_feed WHERE id = ?').all(opts.id)
      : raw
          .prepare(
            'SELECT * FROM lab_squad_feed WHERE squad_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
          )
          .all(opts.squadId || 'default', opts.limit ?? 50)
  ) as Array<Record<string, unknown>>;
  return rows.map((r) => {
    const stored = JSON.parse(String(r.payload_json ?? '{}')) as { envelope?: string };
    const encrypted = Number(r.encrypted) === 1;
    let payload: unknown = stored;
    if (encrypted) {
      payload = null;
      if (opts.secret && stored.envelope) {
        try {
          payload = decryptSquadManifest(stored.envelope, opts.secret);
        } catch {
          payload = null;
        }
      }
    }
    return {
      id: String(r.id),
      squad_id: String(r.squad_id),
      sender: String(r.sender),
      game: String(r.game),
      title: String(r.title),
      clip_id: (r.clip_id as string | null) ?? null,
      encrypted,
      payload,
      created_at: String(r.created_at),
    };
  });
}

// ───────────────────────── Sunday Wrapped ─────────────────────────

export interface WrappedMatchAward {
  matchId: string;
  game: string;
  mapName: string | null;
  count: number;
}

export interface SundaySquadWrapped {
  periodStart: string;
  periodEnd: string;
  days: number;
  squadId: string;
  totalMatches: number;
  labeledMatches: number;
  unlabeledMatches: number;
  wins: number;
  losses: number;
  record: string;
  clipCount: number;
  oldestMatchAt: string | null;
  /** False when kill/death totals come from marks in the video rather than from a scoreboard. */
  countsVerified: boolean;
  topGame: { game: string; matches: number } | null;
  mostKills: WrappedMatchAward | null;
  mostDeaths: WrappedMatchAward | null;
  loudestPeak: { kind: string; label: string; deltaDb: number; clipId: string | null } | null;
  topCatchphrase: { phrase: string; count: number } | null;
  feedPosts: number;
  topPoster: { sender: string; posts: number } | null;
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'is', 'it', 'i', 'you', 'we', 'he', 'she', 'they', 'that', 'this', 'was', 'for']);

function topPhrase(texts: string[]): { phrase: string; count: number } | null {
  const counts = new Map<string, number>();
  for (const t of texts) {
    const words = t
      .toLowerCase()
      .replace(/[^a-z0-9'\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    const seen = new Set<string>();
    for (let n = 2; n <= 4; n++) {
      for (let i = 0; i + n <= words.length; i++) {
        const gram = words.slice(i, i + n);
        if (gram.every((w) => STOP.has(w))) continue;
        seen.add(gram.join(' '));
      }
    }
    for (const g of seen) counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  let best: { phrase: string; count: number } | null = null;
  for (const [phrase, count] of counts) {
    if (count < 2) continue;
    if (
      !best ||
      count > best.count ||
      (count === best.count && phrase.split(' ').length > best.phrase.split(' ').length)
    ) {
      best = { phrase, count };
    }
  }
  return best;
}

export function computeSundaySquadWrapped(
  db: ZeroFrameDB,
  opts: { days?: number; squadId?: string; now?: Date } = {},
): SundaySquadWrapped {
  const raw = ensureLabSchema(db);
  const days = Math.max(1, Math.min(60, Math.round(opts.days ?? 7)));
  const end = opts.now ?? new Date();
  const start = new Date(end.getTime() - days * 86_400_000);
  const startIso = start.toISOString();
  const endIso = end.toISOString();
  const squadId = opts.squadId || 'default';

  const rawMatches = raw
    .prepare(
      `SELECT m.id, m.game, m.map_name, m.result, m.started_at, m.duration_sec,
              EXISTS(SELECT 1 FROM clips c WHERE c.match_id = m.id AND c.source_type = 'segment') AS has_segment,
              (SELECT COUNT(*) FROM clips c WHERE c.match_id = m.id) AS clip_cnt
         FROM matches m
        WHERE m.started_at >= ? AND m.started_at <= ?`,
    )
    .all(startIso, endIso) as Array<{
    id: string;
    game: string;
    map_name: string | null;
    result: string | null;
    started_at: string;
    duration_sec: number;
    has_segment: number;
    clip_cnt: number;
  }>;

  // Exclude short replay-only fragments (<90s without a full-match segment) from match counts (P2-6)
  const matches = rawMatches.filter(
    (m) => m.has_segment === 1 || m.clip_cnt === 0 || (m.duration_sec ?? 0) >= 90 || Boolean(m.result),
  );

  let wins = 0;
  let losses = 0;
  let oldestMatchAt: string | null = null;
  const gameCounts = new Map<string, number>();
  for (const m of matches) {
    gameCounts.set(m.game, (gameCounts.get(m.game) ?? 0) + 1);
    const r = (m.result ?? '').toLowerCase();
    if (/(victory|win)/.test(r)) wins++;
    else if (/(defeat|loss|lose|lost)/.test(r)) losses++;
    if (!oldestMatchAt || m.started_at < oldestMatchAt) oldestMatchAt = m.started_at;
  }
  const labeledMatches = wins + losses;
  const unlabeledMatches = Math.max(0, matches.length - labeledMatches);
  let topGame: SundaySquadWrapped['topGame'] = null;
  for (const [game, n] of gameCounts) {
    if (!topGame || n > topGame.matches) topGame = { game, matches: n };
  }

  const matchIds = new Set(matches.map((m) => m.id));
  const matchInfo = new Map(matches.map((m) => [m.id, m]));

  const clipCount = (
    raw.prepare('SELECT COUNT(*) AS n FROM clips WHERE created_at >= ? AND created_at <= ?').get(startIso, endIso) as {
      n: number;
    }
  ).n;

  const markers = raw
    .prepare(
      `SELECT m.id, m.clip_id, m.kind, m.label, m.confidence, m.source, m.review_state, m.detector_version,
              COALESCE(m.dismissed, 0) AS dismissed,
              COALESCE(m.timestamp_sec, 0) AS timestamp_sec,
              COALESCE(m.match_id, c.match_id) AS match_id
         FROM markers m LEFT JOIN clips c ON c.id = m.clip_id
        WHERE COALESCE(m.dismissed, 0) = 0
          AND COALESCE(m.review_state, 'accepted') != 'rejected'
          AND (COALESCE(m.source, 'manual') NOT IN ('hype_audio', 'lab_sonar') OR m.review_state = 'accepted')
          AND COALESCE(m.occurred_at, m.created_at) >= ?
          AND COALESCE(m.occurred_at, m.created_at) <= ?
        ORDER BY m.clip_id ASC, COALESCE(m.timestamp_sec, 0) ASC`,
    )
    .all(startIso, endIso) as Array<{
    id: string;
    clip_id: string | null;
    kind: string;
    label: string;
    confidence: number;
    source: string | null;
    review_state: string | null;
    detector_version: string | null;
    dismissed: number;
    timestamp_sec: number;
    match_id: string | null;
  }>;

  const kills = new Map<string, number>();
  const deaths = new Map<string, number>();
  let loudest: SundaySquadWrapped['loudestPeak'] = null;
  // Deduplicate kill clusters within 4s and NEVER sum inflated scanner multikill N (P0-2)
  const lastKillByClip = new Map<string, number>();
  const lastDeathByClip = new Map<string, number>();
  for (const mk of markers) {
    if (!isTrustedMarker(mk)) continue;
    const mid = mk.match_id ?? '';
    const ck = mk.clip_id ?? mid;
    if (mk.kind === 'kill' || mk.kind === 'multikill' || mk.kind === 'ace') {
      const prevT = lastKillByClip.get(ck);
      if (prevT === undefined || Math.abs(mk.timestamp_sec - prevT) > 4) {
        kills.set(mid, (kills.get(mid) ?? 0) + 1);
        lastKillByClip.set(ck, mk.timestamp_sec);
      }
    }
    if (mk.kind === 'death') {
      const prevD = lastDeathByClip.get(ck);
      const deathGap = mk.source === 'manual' ? 0 : 15;
      if (prevD === undefined || deathGap === 0 || Math.abs(mk.timestamp_sec - prevD) >= deathGap) {
        deaths.set(mid, (deaths.get(mid) ?? 0) + 1);
        lastDeathByClip.set(ck, mk.timestamp_sec);
      }
    }
    if (mk.kind === 'hype' || mk.kind === 'laugh' || mk.kind === 'rage') {
      // Only use real measured +dB deltas from the label; never fabricate dB from confidence (P2-9)
      const m = /([+-]?\d+(?:\.\d+)?)\s*dB(?!FS)/i.exec(mk.label);
      if (m) {
        const delta = Number(m[1]);
        if (!loudest || delta > loudest.deltaDb) {
          loudest = { kind: mk.kind, label: mk.label, deltaDb: delta, clipId: mk.clip_id };
        }
      }
    }
  }
  // The scoreboard is the only exact source: as soon as one match has it, only such matches compete.
  const boardKills = new Map<string, number>();
  const boardDeaths = new Map<string, number>();
  for (const id of matchIds) {
    const stats = db.getMatch(id)?.matchStats?.playerStats;
    const k = stats?.k ?? stats?.e;
    if (typeof k === 'number') boardKills.set(id, k);
    if (typeof stats?.d === 'number') boardDeaths.set(id, stats.d);
  }
  const countsVerified = boardKills.size > 0;
  const award = (map: Map<string, number>): WrappedMatchAward | null => {
    let best: WrappedMatchAward | null = null;
    for (const [mid, count] of map) {
      if (!mid) continue;
      if (!matchIds.has(mid)) continue;
      if (!best || count > best.count) {
        const info = matchInfo.get(mid)!;
        best = { matchId: mid, game: info.game, mapName: info.map_name, count };
      }
    }
    return best;
  };

  // Ungraduated transcript / squad-feed tables are stripped from stable v7.6
  const transcripts: Array<{ text: string }> = [];
  const topPoster: SundaySquadWrapped['topPoster'] = null;

  return {
    periodStart: startIso,
    periodEnd: endIso,
    days,
    squadId,
    totalMatches: matches.length,
    labeledMatches,
    unlabeledMatches,
    wins,
    losses,
    record: `${wins}W-${losses}L`,
    clipCount,
    oldestMatchAt,
    countsVerified,
    topGame,
    mostKills: award(countsVerified ? boardKills : kills),
    mostDeaths: award(countsVerified ? boardDeaths : deaths),
    loudestPeak: loudest,
    topCatchphrase: topPhrase(transcripts.map((t) => t.text)),
    feedPosts: 0,
    topPoster,
  };
}

export interface WrappedDiscordPayload {
  username: string;
  embeds: Array<{
    title: string;
    description: string;
    color: number;
    fields: Array<{ name: string; value: string; inline: boolean }>;
    footer: { text: string };
    timestamp: string;
  }>;
}

export function buildWrappedDiscordPayload(w: SundaySquadWrapped): WrappedDiscordPayload {
  const f = (name: string, value: string, inline = true) => ({ name, value, inline });
  const fmt = (a: WrappedMatchAward | null, unit: string) =>
    a ? `${a.count} ${unit} — ${a.game}${a.mapName ? ` · ${a.mapName}` : ''}` : '—';
  return {
    username: 'ZeroFrame Squad Wrapped',
    embeds: [
      {
        title: `🎬 Weekly Wrapped — ${w.record}`,
        description: `${w.totalMatches} matches · ${w.clipCount} clips in the last ${w.days} days (local PC stats)`,
        color: 0xff4655,
        fields: [
          f('🎮 Top Game', w.topGame ? `${w.topGame.game} (${w.topGame.matches})` : '—'),
          // Counted from marks in the video, not from a scoreboard: too uncertain to post.
          ...(w.countsVerified
            ? [
                f('🔫 Most Kills', fmt(w.mostKills, 'kills')),
                f('💀 Most Deaths in a Match', fmt(w.mostDeaths, 'deaths')),
              ]
            : []),
          f(
            '📣 Loudest Moment',
            w.loudestPeak ? `${w.loudestPeak.kind.toUpperCase()} +${w.loudestPeak.deltaDb.toFixed(1)} dB` : '—',
          ),
          f('💬 Top Catchphrase', w.topCatchphrase ? `“${w.topCatchphrase.phrase}” ×${w.topCatchphrase.count}` : '—'),
          f('📮 Top Poster', w.topPoster ? `${w.topPoster.sender} (${w.topPoster.posts})` : '—'),
        ],
        footer: { text: 'ZeroFrame · local-first, zero-server' },
        timestamp: w.periodEnd,
      },
    ],
  };
}
