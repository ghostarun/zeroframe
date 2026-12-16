// Game authenticity: shared Game Registry, honest capture labels, unified THE FINALS taxonomy parity
// between nodeEventScanner and vodTailScanner, OW2/Valorant game-specific markers, and GET /api/games/registry.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { GAME_REGISTRY, getGameSpec, listGameSpecs } from '../src/games/gameRegistry.js';
import { GAME_EVENT_WEIGHTS, classifyGameEventText } from '../src/games/gameEventTaxonomy.js';
import {
  deduplicateEventCandidates,
  eventCandidatesFromOcrText,
  type RawEventCandidate,
} from '../src/services/nodeEventScanner.js';
import { extractTailEventsFromFrames } from '../src/services/vodTailScanner.js';
import type { GameId, MarkerKind } from '../src/types.js';

function nodeKinds(game: GameId, frames: Array<{ ts: number; text: string }>) {
  const raw: RawEventCandidate[] = frames.flatMap((f) => eventCandidatesFromOcrText(game, f.ts, f.text));
  return deduplicateEventCandidates(raw, { game });
}

function tailKinds(game: GameId, frames: Array<{ ts: number; text: string }>) {
  return extractTailEventsFromFrames(
    game,
    frames.map((f) => ({ timestampSec: f.ts, lines: [{ text: f.text, xPct: 45, yPct: 30 }] })),
    600,
  );
}

const GAME_SPECIFIC: MarkerKind[] = ['ultimate', 'spike_defuse', 'cashout_steal', 'cashout_complete', 'team_wipe'];

describe('Game Registry', () => {
  it('contains exactly the four game specs with required fields', () => {
    const specs = listGameSpecs();
    assert.deepEqual(
      specs.map((s) => s.id),
      ['overwatch2', 'valorant', 'the_finals', 'universal'],
    );
    for (const s of specs) {
      assert.ok(s.name && s.shortCode && s.captureMethodLabel, `${s.id} has identity fields`);
      assert.match(s.accentColor, /^#[0-9A-F]{6}$/i);
      assert.match(s.secondaryColor, /^#[0-9A-F]{6}$/i);
      assert.ok(Array.isArray(s.modes) && s.modes.length > 0);
      assert.ok(Array.isArray(s.maps));
      assert.ok(Array.isArray(s.roster));
      assert.ok(s.coachTagPresets.length > 0);
    }
    assert.equal(GAME_REGISTRY.overwatch2.rosterLabel, 'Hero');
    assert.equal(GAME_REGISTRY.valorant.rosterLabel, 'Agent');
    assert.equal(GAME_REGISTRY.the_finals.rosterLabel, 'Build');
    assert.ok(GAME_REGISTRY.overwatch2.roster.some((r) => r.name === 'Reinhardt' && r.role === 'Tank'));
    assert.ok(GAME_REGISTRY.valorant.roster.some((r) => r.name === 'Jett' && r.role === 'Duelist'));
    for (const cls of ['Light', 'Medium', 'Heavy']) {
      assert.ok(GAME_REGISTRY.the_finals.roster.some((r) => r.role === cls), `THE FINALS has ${cls} builds`);
    }
  });

  it('looks up specs by id, alias, short code and display name', () => {
    assert.equal(getGameSpec('overwatch2')?.id, 'overwatch2');
    assert.equal(getGameSpec('OW2')?.id, 'overwatch2');
    assert.equal(getGameSpec('Overwatch 2')?.id, 'overwatch2');
    assert.equal(getGameSpec('VALORANT')?.id, 'valorant');
    assert.equal(getGameSpec('THE FINALS')?.id, 'the_finals');
    assert.equal(getGameSpec('the-finals')?.id, 'the_finals');
    assert.equal(getGameSpec('aaa_generic')?.id, 'universal');
    assert.equal(getGameSpec('Universal')?.id, 'universal');
    assert.equal(getGameSpec('minecraft'), null);
    assert.equal(getGameSpec(''), null);
    assert.equal(getGameSpec(null), null);
  });

  it('uses honest capture labels (OW2 is a Game Capture hook, never "No Custom Hook")', () => {
    assert.equal(GAME_REGISTRY.overwatch2.captureMethodLabel, 'OBS Game Capture Hook');
    assert.equal(GAME_REGISTRY.valorant.captureMethodLabel, 'WGC Window Capture (Vanguard-Safe)');
    assert.equal(GAME_REGISTRY.the_finals.captureMethodLabel, 'WGC / Display Capture');
    assert.equal(GAME_REGISTRY.universal.captureMethodLabel, 'WGC Window / Display Capture');
    for (const s of listGameSpecs()) {
      assert.doesNotMatch(s.captureMethodLabel, /no\s+custom\s+hook/i, `${s.id} must not claim "No Custom Hook"`);
    }
    assert.doesNotMatch(GAME_REGISTRY.valorant.captureMethodLabel, /hook/i, 'Valorant must not use a hook');
  });
});

describe('Unified THE FINALS taxonomy (nodeEventScanner <-> vodTailScanner parity)', () => {
  const cases: Array<{ text: string; kind: MarkerKind; actor?: 'self' | 'team' }> = [
    { text: 'CASHOUT STOLEN', kind: 'cashout_steal', actor: 'team' },
    { text: 'YOUR TEAM STOLE THE CASHOUT', kind: 'cashout_steal', actor: 'team' },
    { text: 'YOU STOLE THE CASHOUT', kind: 'cashout_steal', actor: 'self' },
    { text: 'CASHOUT COMPLETE', kind: 'cashout_complete' },
    { text: 'TEAM WIPED', kind: 'team_wipe' },
  ];

  for (const c of cases) {
    it(`"${c.text}" -> ${c.kind} in both scanners`, () => {
      const node = nodeKinds('the_finals', [{ ts: 100, text: c.text }]);
      const tail = tailKinds('the_finals', [{ ts: 100, text: c.text }]);
      const n = node.find((e) => e.kind === c.kind);
      const t = tail.find((e) => e.kind === c.kind);
      assert.ok(n, `nodeEventScanner emits ${c.kind}`);
      assert.ok(t, `vodTailScanner emits ${c.kind}`);
      assert.equal(n.label, t.label, 'labels agree');
      // No generic clutch / multikill spam for these banners
      assert.ok(!node.some((e) => e.kind === 'clutch' || e.kind === 'multikill' || e.kind === 'objective_banner'));
      assert.ok(!tail.some((e) => e.kind === 'clutch' || e.kind === 'multikill'));
      if (c.actor) {
        assert.equal(n.metadata?.stealActor, c.actor);
        assert.equal(t.metadata?.stealActor, c.actor);
      }
    });
  }

  it('team cashout steal is a real, weighted highlight (not zero, not clutch)', () => {
    assert.ok(GAME_EVENT_WEIGHTS.cashout_steal > 0);
    const [ev] = classifyGameEventText('the_finals', 'YOUR TEAM STOLE THE CASHOUT');
    assert.equal(ev?.kind, 'cashout_steal');
    assert.equal(ev?.metadata.stealActor, 'team');
    assert.ok((ev?.weight ?? 0) >= 2.5);
    const node = nodeKinds('the_finals', [{ ts: 50, text: 'CASHOUT STOLEN' }]);
    assert.ok(Number(node[0]?.metadata?.highlightWeight) > 0);
    const tail = tailKinds('the_finals', [{ ts: 50, text: 'CASHOUT STOLEN' }]);
    assert.ok(Number(tail.find((e) => e.kind === 'cashout_steal')?.metadata?.highlightWeight) > 0);
  });

  it('team_wipe is a distinct type, never conflated with multikill', () => {
    const node = nodeKinds('the_finals', [{ ts: 10, text: 'TEAM WIPED' }]);
    const tail = tailKinds('the_finals', [{ ts: 10, text: 'TEAM WIPED' }]);
    assert.deepEqual(node.map((e) => e.kind), ['team_wipe']);
    assert.deepEqual(tail.map((e) => e.kind), ['team_wipe']);
  });

  it('enemy steals of your cashout are NOT highlights in either scanner', () => {
    const text = 'YOUR CASHOUT WAS STOLEN';
    assert.equal(nodeKinds('the_finals', [{ ts: 10, text }]).length, 0);
    assert.ok(!tailKinds('the_finals', [{ ts: 10, text }]).some((e) => e.kind === 'cashout_steal'));
  });

  it('every game-specific kind has a positive highlight weight', () => {
    for (const k of GAME_SPECIFIC) {
      assert.ok((GAME_EVENT_WEIGHTS as Record<string, number>)[k]! > 0, `${k} weight > 0`);
    }
  });
});

describe('OW2 / Valorant game-specific markers', () => {
  it('OW2 ultimate ready / used emits ultimate in both scanners', () => {
    for (const text of ['ULTIMATE READY', 'ULTIMATE ACTIVATED']) {
      assert.ok(nodeKinds('overwatch2', [{ ts: 30, text }]).some((e) => e.kind === 'ultimate'), `node: ${text}`);
      assert.ok(tailKinds('overwatch2', [{ ts: 30, text }]).some((e) => e.kind === 'ultimate'), `tail: ${text}`);
    }
    // Not emitted for other games
    assert.equal(classifyGameEventText('valorant', 'ULTIMATE READY').length, 0);
  });

  it('Valorant spike defused emits spike_defuse in both scanners (but not Range practice)', () => {
    assert.ok(nodeKinds('valorant', [{ ts: 40, text: 'SPIKE DEFUSED' }]).some((e) => e.kind === 'spike_defuse'));
    assert.ok(tailKinds('valorant', [{ ts: 40, text: 'SPIKE DEFUSED' }]).some((e) => e.kind === 'spike_defuse'));
    assert.equal(classifyGameEventText('valorant', 'SPIKE DEFUSE PRACTICE').length, 0);
  });

  it('nodeEventScanner NMS keeps one ultimate per 20s window', () => {
    const out = nodeKinds('overwatch2', [
      { ts: 10, text: 'ULTIMATE READY' },
      { ts: 12, text: 'ULTIMATE READY' },
      { ts: 45, text: 'ULTIMATE READY' },
    ]);
    assert.equal(out.filter((e) => e.kind === 'ultimate').length, 2);
  });
});

describe('GET /api/games/registry', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let port: number;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-game-registry-'));
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });
    backend = new MockCaptureBackend({ clipsDir: path.join(tmpDir, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(tmpDir, 'bench') });
    server = createApp(ctx).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    port = addr.port;
  });

  after(async () => {
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns all 4 game specs', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/games/registry`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { games: Array<{ id: string; captureMethodLabel: string }> };
    assert.equal(body.games.length, 4);
    assert.deepEqual(
      body.games.map((g) => g.id).sort(),
      ['overwatch2', 'the_finals', 'universal', 'valorant'],
    );
    assert.equal(body.games.find((g) => g.id === 'overwatch2')?.captureMethodLabel, 'OBS Game Capture Hook');
  });

  it('is loopback-only (rejects a non-loopback Host header)', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/games/registry', method: 'GET', headers: { Host: 'evil.example.com' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
  });
});
