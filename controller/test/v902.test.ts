import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { ZeroFrameDB } from '../src/db.js';
import { createAudioWebcamRouter, type AudioWebcamServices } from '../src/routes/audioWebcam.js';
import { normalizeWebcamConfig } from '../src/services/webcamOverlay.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';
import { browseLibrary } from '../src/services/libraryBrowse.js';
import { extractOw2MatchMeta } from '../src/services/matchLibrary.js';
import { matchTypeGroup, matchTypeOf, voteMatchType } from '../src/services/matchType.js';
import { scanClipTailForEvents } from '../src/services/vodTailScanner.js';

const line = (text: string, xPct = 76, yPct = 10) => ({ text, xPct, yPct, hPct: 2 });

describe('v9.0.2 match type (competitive, quick play...)', () => {
  it('reads the type from the scoreboard, not from chat or the Play menu', () => {
    assert.equal(extractOw2MatchMeta([line('ESCORT - COMPETITIVE | DORADO')]).queueType, 'competitive');
    assert.equal(extractOw2MatchMeta([line('PUSH - COMPETff1VE I COLOSSEO', 78, 3)]).queueType, 'competitive');
    assert.equal(extractOw2MatchMeta([line('JOINING UNRANKED QUEUE IN', 80, 3)]).queueType, 'quick_play');
    assert.equal(extractOw2MatchMeta([line('ESCORT - QUICK PLAY | HAVANA')]).queueType, 'quick_play');
    assert.equal(extractOw2MatchMeta([line('[Ana]: competitive after this?', 5, 70)]).queueType, undefined);
    assert.equal(extractOw2MatchMeta([line('QUICK PLAY', 20, 20), line('COMPETITIVE', 20, 30)]).queueType, undefined);
  });

  it('takes VALORANT from its mode and the others from the queue', () => {
    assert.equal(matchTypeOf({ game: 'valorant', game_mode: 'Spike Rush', queue_type: null }), 'spike_rush');
    assert.equal(matchTypeOf({ game: 'valorant', game_mode: null, queue_type: 'unrated' }), 'unrated');
    assert.equal(matchTypeOf({ game: 'overwatch2', game_mode: 'escort', queue_type: null }), null);
    assert.equal(matchTypeOf({ game: 'overwatch2', game_mode: 'escort', queue_type: 'quick_play' }), 'quick_play');
    assert.deepEqual(['premier', 'unrated', 'arcade', null].map(matchTypeGroup), ['competitive', 'quick_play', 'other', 'unknown']);
  });

  it('says nothing when the pictures contradict each other', () => {
    assert.equal(voteMatchType([]), null);
    assert.equal(voteMatchType([undefined, 'competitive']), 'competitive');
    assert.equal(voteMatchType(['competitive', 'competitive', 'competitive', 'quick_play']), 'competitive');
    assert.equal(voteMatchType(['competitive', 'quick_play']), null);
  });

  it('filters and searches the library, saved clips included', () => {
    const db = new ZeroFrameDB(':memory:');
    try {
      const add = (id: string, game: 'overwatch2' | 'valorant', game_mode: string | null, queue_type: string | null) => {
        db.createMatch({ id, game, game_mode, queue_type, status: 'completed' });
        for (const source_type of ['segment', 'replay'] as const) {
          db.createClip({ id: `${id}-${source_type}`, match_id: id, title: 'Clip', game, source_type, file_path: `C:\\x\\${id}-${source_type}.mkv`, duration_sec: 60, size_bytes: 10 });
        }
      };
      add('comp', 'overwatch2', 'escort', 'competitive');
      add('quick', 'overwatch2', 'escort', 'quick_play');
      add('val', 'valorant', 'competitive', null);
      add('spike', 'valorant', 'spike_rush', null);
      add('none', 'overwatch2', 'push', null);
      const ids = (query: object) => [...new Set(browseLibrary(db, query).items.map((i) => i.matchId))].sort();
      assert.deepEqual(ids({ mode: 'competitive' }), ['comp', 'val']);
      assert.deepEqual(ids({ mode: 'quick_play' }), ['quick']);
      assert.deepEqual(ids({ mode: 'other' }), ['spike']);
      assert.deepEqual(ids({ mode: 'unknown' }), ['none']);
      assert.equal(ids({}).length, 5);
      assert.equal(browseLibrary(db, { mode: 'competitive' }).total, 4);
      assert.deepEqual(ids({ q: 'quick play' }), ['quick']);
      assert.equal(browseLibrary(db, { mode: 'quick_play' }).items[0]!.matchType, 'quick_play');
    } finally {
      db.close();
    }
  });

  it('fills an empty type from the video and leaves a known or corrected one alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v902-'));
    const db = new ZeroFrameDB(path.join(dir, 'test.db'));
    try {
      const reader = path.join(dir, 'reader.ps1');
      fs.writeFileSync(reader, [
        `[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()`,
        `while ($true) {`,
        `  $l = [Console]::In.ReadLine(); if ($null -eq $l -or $l -eq 'EXIT') { exit 0 }`,
        `  [Console]::Out.WriteLine('{"id":1,"lines":[{"text":"ESCORT - COMPETITIVE | DORADO","xPct":76,"yPct":10,"hPct":2}]}'); [Console]::Out.Flush()`,
        `}`,
      ].join('\r\n'));
      const file = path.join(dir, 'match.mkv');
      execFileSync(resolveFfmpegBinary(), [
        '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=5:duration=20',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', file,
      ]);
      const read = async (queue_type: string | null, corrected = false) => {
        const match = db.createMatch({ game: 'overwatch2', queue_type, status: 'completed' });
        if (corrected) db.updateMatch(match.id, { label_source: 'user' });
        const clip = db.createClip({
          match_id: match.id, title: 'Match', game: 'overwatch2', source_type: 'segment', file_path: file, duration_sec: 20,
          size_bytes: fs.statSync(file).size,
        });
        await scanClipTailForEvents({ db, clip, ocrWorkerScriptPath: reader, isGameActive: () => false });
        return db.getMatch(match.id)!.queue_type;
      };
      assert.equal(await read(null), 'competitive');
      assert.equal(await read('quick_play'), 'quick_play');
      assert.equal(await read(null, true), null);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('v9.0.2: the webcam switch on the widget', () => {
  it('goes back to the way the webcam was recorded before, also after a restart', () => {
    const own = normalizeWebcamConfig({ deviceName: 'Cam', captureMode: 'sidecar' });
    const off = normalizeWebcamConfig({ enabled: false }, own);
    assert.deepEqual([off.enabled, off.captureMode], [false, 'off']);
    const stored = normalizeWebcamConfig(JSON.parse(JSON.stringify(off)));
    assert.equal(normalizeWebcamConfig({ enabled: true }, stored).captureMode, 'sidecar');
    const baked = normalizeWebcamConfig({ enabled: false }, normalizeWebcamConfig({ captureMode: 'baked_in' }, off));
    assert.equal(normalizeWebcamConfig({ enabled: true }, baked).captureMode, 'baked_in');
  });

  it('off ends the recording of the webcam at once; other changes leave it running', async () => {
    let stops = 0;
    let config = normalizeWebcamConfig({ deviceName: 'Cam', captureMode: 'sidecar' });
    const app = express();
    app.use(express.json());
    app.use(createAudioWebcamRouter({
      webcam: { get: () => config, update: async (patch: unknown) => ({ config: (config = normalizeWebcamConfig(patch, config)), obs: { applied: true } }) },
      stopSidecar: async () => { stops += 1; },
    } as unknown as AudioWebcamServices));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const post = (body: object) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webcam`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal((await post({ opacity: 50 })).status, 200);
      assert.equal(stops, 0);
      assert.equal((await post({ enabled: false })).status, 200);
      assert.equal(stops, 1);
    } finally {
      server.close();
    }
  });
});