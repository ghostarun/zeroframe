import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import express from 'express';
import { ZeroFrameDB, parseMatchStatsJson } from '../src/db.js';
import type { ControllerContext } from '../src/context.js';
import { GAME_REGISTRY } from '../src/games/gameRegistry.js';
import { createMediaRouter } from '../src/routes/media.js';
import { browseLibrary } from '../src/services/libraryBrowse.js';
import { THE_FINALS_MAP_CATALOG, lookupCanonicalTheFinalsMap } from '../src/services/matchLibrary.js';
import { MATCH_INDEXER_VERSION } from '../src/services/vodTailScanner.js';
import type { AnalysisJobKind, MatchStats } from '../src/types.js';

const openDbs: ZeroFrameDB[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-data-'));
  tempDirs.push(dir);
  return dir;
}

function makeDb(dbPath = ':memory:'): ZeroFrameDB {
  const db = new ZeroFrameDB(dbPath);
  openDbs.push(db);
  return db;
}

after(() => {
  for (const db of openDbs) {
    if (db.isOpen()) db.close();
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('v9.0.0 data contract & DB migrations', () => {
  it('migrates an older DB twice idempotently and round-trips MatchStats + gameplayDurationSec', () => {
    const tmpDir = makeTempDir();
    const dbPath = path.join(tmpDir, 'legacy.sqlite');

    // Create a pre-v9.0.0 database lacking gameplay_duration_sec, match_stats_json, stats_version
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE matches (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        game TEXT NOT NULL,
        map_name TEXT,
        game_mode TEXT,
        queue_type TEXT,
        result TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_sec REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'completed',
        label_source TEXT NOT NULL DEFAULT 'inferred',
        notes TEXT,
        analysis_version TEXT,
        label_confidence REAL,
        hero_or_agent TEXT,
        score_summary TEXT
      );
      INSERT INTO matches (id, game, map_name, game_mode, started_at, duration_sec, status, label_source)
      VALUES ('m_legacy', 'overwatch2', 'Hollywood', 'hybrid', '2026-12-20T12:00:00.000Z', 840, 'completed', 'ocr');
    `);
    legacy.close();

    // Opening twice runs initSchema migrations twice — must be completely idempotent
    const db1 = makeDb(dbPath);
    db1.close();
    const db2 = makeDb(dbPath);

    const sampleStats: MatchStats = {
      version: 'ms-1',
      preMatchStartSec: 12.5,
      trueMatchStartSec: 52.0,
      trueMatchEndSec: 692.0,
      matchClockSec: 640.0,
      heroesPlayed: [
        { hero: 'Hudson', role: 'Damage', durationSec: 448, pct: 70 },
        { hero: 'Tracer', role: 'Damage', durationSec: 192, pct: 30 },
      ],
      playerStats: {
        e: 24,
        a: 11,
        d: 6,
        dmg: 14820,
        h: 0,
        mit: 0,
        k: 18,
        acs: null,
      },
      perks: ['Quick Reload', 'Extended Sight'],
    };

    const updated = db2.updateMatchStats('m_legacy', sampleStats, 640, {
      mapName: 'Dorado', // existing 'Hollywood' must NOT be overwritten
      result: 'victory', // empty result SHOULD be filled
    });
    assert.ok(updated);
    assert.equal(updated.map_name, 'Hollywood');
    assert.equal(updated.result, 'victory');
    assert.equal(updated.gameplayDurationSec, 640);
    assert.equal(updated.heroOrAgent, 'Hudson');
    assert.ok(updated.matchStats);
    assert.equal(updated.matchStats.version, 'ms-1');
    assert.equal(updated.matchStats.matchClockSec, 640.0);
    assert.equal(updated.matchStats.autoHero, 'Hudson');
    assert.deepEqual(updated.matchStats.heroesPlayed, sampleStats.heroesPlayed);
    assert.deepEqual(updated.matchStats.playerStats, sampleStats.playerStats);
    assert.deepEqual(updated.matchStats.perks, sampleStats.perks);

    // Corrupt JSON parses safely to null without throwing
    db2
      .getRawDatabase()
      .prepare('UPDATE matches SET match_stats_json = ? WHERE id = ?')
      .run('{not-valid-json', 'm_legacy');
    assert.equal(parseMatchStatsJson('{not-valid-json'), null);
    const corruptRead = db2.getMatch('m_legacy');
    assert.ok(corruptRead);
    assert.equal(corruptRead.matchStats, null);

    // Keep MATCH_INDEXER_VERSION locked to 'idx-5'
    assert.equal(MATCH_INDEXER_VERSION, 'idx-5');

    // Type-level check that 'match_stats' is a valid AnalysisJobKind
    const jobKind: AnalysisJobKind = 'match_stats';
    assert.equal(jobKind, 'match_stats');
  });

  it('protects user-edited hero_or_agent while allowing empty or autoHero-owned updates', () => {
    const db = makeDb();

    // Case 1: Empty hero -> auto-written, then updated when stats change
    db.createMatch({
      id: 'm_auto',
      game: 'overwatch2',
      started_at: '2026-12-21T10:00:00.000Z',
      duration_sec: 700,
      status: 'completed',
    });
    const first = db.updateMatchStats(
      'm_auto',
      {
        version: 'ms-1',
        preMatchStartSec: 10,
        trueMatchStartSec: 40,
        trueMatchEndSec: 640,
        heroesPlayed: [{ hero: 'Doctrine', role: 'Support', durationSec: 600, pct: 100 }],
        playerStats: { e: 8, a: 22, d: 3, dmg: 3200, h: 11500, mit: 0 },
      },
      600,
    );
    assert.equal(first?.heroOrAgent, 'Doctrine');
    assert.equal(first?.matchStats?.autoHero, 'Doctrine');

    const second = db.updateMatchStats(
      'm_auto',
      {
        version: 'ms-1',
        preMatchStartSec: 10,
        trueMatchStartSec: 40,
        trueMatchEndSec: 640,
        heroesPlayed: [{ hero: 'Mizuki', role: 'Support', durationSec: 600, pct: 100 }],
        playerStats: { e: 10, a: 25, d: 2, dmg: 4100, h: 12900, mit: 0 },
      },
      600,
    );
    assert.equal(second?.heroOrAgent, 'Mizuki');
    assert.equal(second?.matchStats?.autoHero, 'Mizuki');

    // User manually overrides hero -> subsequent updateMatchStats MUST NOT overwrite it
    db.updateMatchMeta('m_auto', { heroOrAgent: 'Wuyang' });
    const third = db.updateMatchStats(
      'm_auto',
      {
        version: 'ms-1',
        preMatchStartSec: 10,
        trueMatchStartSec: 40,
        trueMatchEndSec: 640,
        heroesPlayed: [{ hero: 'Jetpack Cat', role: 'Support', durationSec: 600, pct: 100 }],
        playerStats: { e: 5, a: 19, d: 4, dmg: 2500, h: 9800, mit: 0 },
      },
      600,
    );
    assert.equal(third?.heroOrAgent, 'Wuyang');
    assert.equal(third?.matchStats?.autoHero, 'Mizuki');

    // Case 2: User sets hero before stats ever ran -> MUST NOT overwrite
    db.createMatch({
      id: 'm_user_first',
      game: 'overwatch2',
      started_at: '2026-12-21T11:00:00.000Z',
      duration_sec: 600,
      status: 'completed',
    });
    db.updateMatchMeta('m_user_first', { heroOrAgent: 'D.Mon' });
    const protectedRes = db.updateMatchStats(
      'm_user_first',
      {
        version: 'ms-1',
        preMatchStartSec: null,
        trueMatchStartSec: 0,
        trueMatchEndSec: 600,
        heroesPlayed: [{ hero: 'Domina', role: 'Tank', durationSec: 600, pct: 100 }],
        playerStats: null,
      },
      600,
    );
    assert.equal(protectedRes?.heroOrAgent, 'D.Mon');
    assert.equal(protectedRes?.matchStats?.autoHero, null);
  });

  it('listMatchesNeedingStats returns non-recording matches missing target version, skipping recording and processed', () => {
    const db = makeDb();

    db.createMatch({
      id: 'm_rec',
      game: 'overwatch2',
      started_at: '2026-12-22T15:00:00.000Z',
      status: 'recording',
    });
    db.createMatch({
      id: 'm_done_ms1',
      game: 'overwatch2',
      started_at: '2026-12-22T14:00:00.000Z',
      status: 'completed',
    });
    db.updateMatchStats(
      'm_done_ms1',
      {
        version: 'ms-1',
        preMatchStartSec: null,
        trueMatchStartSec: 0,
        trueMatchEndSec: 600,
        heroesPlayed: [],
        playerStats: null,
      },
      600,
    );
    db.createMatch({
      id: 'm_old_ver',
      game: 'valorant',
      started_at: '2026-12-22T13:00:00.000Z',
      status: 'completed',
    });
    db.getRawDatabase()
      .prepare('UPDATE matches SET stats_version = ? WHERE id = ?')
      .run('ms-0', 'm_old_ver');
    db.createMatch({
      id: 'm_missing',
      game: 'the_finals',
      started_at: '2026-12-22T12:00:00.000Z',
      status: 'completed',
    });
    db.createMatch({
      id: 'm_finalizing',
      game: 'overwatch2',
      started_at: '2026-12-22T11:00:00.000Z',
      status: 'finalizing',
    });

    const needing = db.listMatchesNeedingStats('ms-1', 10);
    assert.deepEqual(
      needing.map((m) => m.id),
      ['m_old_ver', 'm_missing', 'm_finalizing'],
    );
    assert.deepEqual(
      db.listMatchesNeedingStats('ms-1', 2).map((m) => m.id),
      ['m_old_ver', 'm_missing'],
    );
  });

  it('defaults settings.includePreMatch to true and persists false via updateSettings', () => {
    const db = makeDb();
    assert.equal(db.getSettings().includePreMatch, true);
    const updated = db.updateSettings({ includePreMatch: false });
    assert.equal(updated.includePreMatch, false);
    assert.equal(db.getSettings().includePreMatch, false);
  });
});

describe('v9.0.0 2026 Game Registry rosters, modes, and maps', () => {
  it('has exact 55 unique Overwatch 2 heroes with required roles, mode, and maps', () => {
    const ow = GAME_REGISTRY.overwatch2;
    const names = ow.roster.map((h) => h.name);
    assert.equal(names.length, 55);
    assert.equal(new Set(names).size, 55);

    const byRole = (roleName: string) => ow.roster.filter((h) => h.role === roleName).map((h) => h.name);
    assert.equal(byRole('Tank').length, 15);
    assert.equal(byRole('Damage').length, 25);
    assert.equal(byRole('Support').length, 15);

    const findRole = (name: string) => ow.roster.find((h) => h.name === name)?.role;
    assert.equal(findRole('D.Mon'), 'Tank');
    assert.equal(findRole('Domina'), 'Tank');
    for (const dmg of ['Anran', 'Emre', 'Freja', 'Vendetta', 'Sierra', 'Shion', 'Hudson']) {
      assert.equal(findRole(dmg), 'Damage', `${dmg} must be Damage`);
    }
    for (const sup of ['Jetpack Cat', 'Mizuki', 'Wuyang', 'Doctrine']) {
      assert.equal(findRole(sup), 'Support', `${sup} must be Support`);
    }

    assert.ok(ow.modes.includes('Stadium'));
    for (const map of ['Hollywood', 'Antarctic Peninsula', 'Aatlis']) {
      assert.ok(ow.maps.includes(map), `OW2 map missing: ${map}`);
    }
  });

  it('has 30 VALORANT agents including Miks (Controller) and 6 new THE FINALS arenas', () => {
    const val = GAME_REGISTRY.valorant;
    assert.equal(val.roster.length, 30);
    assert.equal(new Set(val.roster.map((a) => a.name)).size, 30);
    assert.equal(val.roster.find((a) => a.name === 'Miks')?.role, 'Controller');

    const newArenas = [
      'Las Vegas Stadium',
      'Galaxy Estates',
      'Fangwai City',
      'NOZOMI / CITADEL',
      'P.E.A.C.E. Center',
      'Starlight Hollow',
    ];
    for (const arena of newArenas) {
      assert.ok(GAME_REGISTRY.the_finals.maps.includes(arena), `THE FINALS registry missing: ${arena}`);
      assert.ok(
        THE_FINALS_MAP_CATALOG.some((m) => m.canonical === arena),
        `THE_FINALS_MAP_CATALOG missing: ${arena}`,
      );
      assert.equal(lookupCanonicalTheFinalsMap(arena)?.canonical, arena);
    }
  });
});

describe('v9.0.0 surface propagation (libraryBrowse & media routes)', () => {
  it('exposes gameplayDurationSec and matchStats on browseLibrary match items and /api/matches endpoints', async () => {
    const db = makeDb();
    db.createMatch({
      id: 'm_surf',
      game: 'overwatch2',
      map_name: 'Aatlis',
      game_mode: 'flashpoint',
      started_at: '2026-12-22T10:00:00.000Z',
      ended_at: '2026-12-22T10:15:00.000Z',
      duration_sec: 900,
      status: 'completed',
    });
    db.createClip({
      id: 'c_surf',
      match_id: 'm_surf',
      title: 'Aatlis Match',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: 'C:\\clips\\aatlis.mkv',
      duration_sec: 900,
      size_bytes: 500_000_000,
      created_at: '2026-12-22T10:00:00.000Z',
    });
    db.createClip({
      id: 'c_rep',
      title: 'Standalone Replay',
      game: 'valorant',
      source_type: 'replay',
      file_path: 'C:\\clips\\rep.mkv',
      duration_sec: 60,
      size_bytes: 50_000_000,
      created_at: '2026-12-22T11:00:00.000Z',
    });

    const stats: MatchStats = {
      version: 'ms-1',
      preMatchStartSec: 15,
      trueMatchStartSec: 55,
      trueMatchEndSec: 805,
      matchClockSec: 750,
      heroesPlayed: [{ hero: 'Freja', role: 'Damage', durationSec: 750, pct: 100 }],
      playerStats: { e: 19, a: 7, d: 4, dmg: 11200, h: 0, mit: 0 },
    };
    db.updateMatchStats('m_surf', stats, 750);

    const browse = browseLibrary(db);
    const matchItem = browse.items.find((i) => i.key === 'match:m_surf');
    assert.ok(matchItem);
    assert.equal(matchItem.gameplayDurationSec, 750);
    assert.equal(matchItem.matchStats?.version, 'ms-1');
    assert.equal(matchItem.matchStats?.heroesPlayed[0]?.hero, 'Freja');
    assert.equal(matchItem.matchStats?.autoHero, 'Freja');

    const replayItem = browse.items.find((i) => i.key === 'clip:c_rep');
    assert.ok(replayItem);
    assert.equal(replayItem.gameplayDurationSec, undefined);
    assert.equal(replayItem.matchStats, undefined);

    const app = express();
    app.use('/api', createMediaRouter({ db } as ControllerContext));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const listRes = await fetch(`http://127.0.0.1:${addr.port}/api/matches`);
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as {
        matches: Array<{ id: string; gameplayDurationSec?: number | null; matchStats?: MatchStats | null }>;
      };
      const listed = listBody.matches.find((m) => m.id === 'm_surf');
      assert.equal(listed?.gameplayDurationSec, 750);
      assert.equal(listed?.matchStats?.version, 'ms-1');

      const detailRes = await fetch(`http://127.0.0.1:${addr.port}/api/matches/m_surf`);
      assert.equal(detailRes.status, 200);
      const detailBody = (await detailRes.json()) as {
        match: { gameplayDurationSec?: number | null; matchStats?: MatchStats | null };
      };
      assert.equal(detailBody.match.gameplayDurationSec, 750);
      assert.equal(detailBody.match.matchStats?.heroesPlayed[0]?.hero, 'Freja');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
