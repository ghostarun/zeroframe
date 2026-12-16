import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  buildAutoBleepFfmpegArgs,
  buildKaraokeAssSubtitle,
  CommsPrivacyError,
  detectProfanityWindows,
  detectWhisperRuntime,
  ingestTranscriptSegments,
  searchComms,
  type TranscriptSegment,
} from '../src/lab/commsBrain.js';
import { ensureLabSchema } from '../src/lab/labDb.js';
import { createCommsLedgerLabRouter } from '../src/lab/routesCommsLedger.js';
import {
  buildLocalLlmNarrationPrompt,
  segmentMatchTeamfights,
} from '../src/lab/teamfightLedger.js';

describe('Comms Brain + Teamfight Ledger lab', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let base: string;
  let clipId: string;
  let matchId: string;

  async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
    const res = await fetch(`${base}/api/lab${url}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-comms-test-'));
    db = new ZeroFrameDB(':memory:');
    backend = new MockCaptureBackend({ clipsDir: tmpDir, replaySeconds: 60, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend });

    const session = db.createSession({ game: 'overwatch2', mode: 'full_match', obsProfile: 'test' });
    const match = db.createMatch({ session_id: session.id, game: 'overwatch2', map_name: "King's Row" });
    matchId = match.id;
    const clip = db.createClip({
      session_id: session.id,
      match_id: matchId,
      match_offset_sec: 0,
      title: 'Test clip',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(tmpDir, 'clip.mp4'),
      duration_sec: 600,
      size_bytes: 1000,
    });
    clipId = clip.id;
    // Fight at ~100s: first pick ally, 2 kills vs 1 death
    for (const [t, kind] of [[100, 'kill'], [104, 'death'], [108, 'kill']] as const) {
      db.createMarker({ clip_id: clipId, session_id: session.id, match_id: matchId, timestamp_sec: t, kind, label: kind, source: 'manual' });
    }
    // Fight at ~300s: enemy first pick, 1 death only
    db.createMarker({ clip_id: clipId, session_id: session.id, match_id: matchId, timestamp_sec: 300, kind: 'death', label: 'death', source: 'manual' });

    const app = express();
    app.use(express.json());
    app.use('/api/lab', createCommsLedgerLabRouter(ctx));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(async () => {
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('whisper detection is honest when nothing is installed', async () => {
    const st = await detectWhisperRuntime({
      env: { PATH: '' },
      ffmpegPathOverride: null,
      ffmpegFiltersProbe: async () => null,
    });
    assert.equal(st.available, false);
    assert.equal(st.engine, 'none');
    assert.match(st.message, /No local Whisper runtime/);
  });

  it('whisper detection recognizes the ffmpeg whisper filter but needs a model', async () => {
    const st = await detectWhisperRuntime({
      env: { PATH: '' },
      ffmpegPathOverride: 'ffmpeg',
      ffmpegFiltersProbe: async () => ' ... whisper           A->A       Transcribe audio using whisper.cpp.',
    });
    assert.equal(st.ffmpegWhisperFilter, true);
    assert.equal(st.engine, 'ffmpeg-whisper-filter');
    assert.equal(st.available, false);
  });

  it('mic is the default track; Discord requires explicit consent', () => {
    const segs = [{ start_sec: 1, end_sec: 2, text: 'push the payload now', speaker: 'Someone' }];
    const r = ingestTranscriptSegments(db, { clipId, matchId, segments: segs });
    assert.equal(r.trackKind, 'mic');
    const raw = ensureLabSchema(db);
    const row = raw.prepare('SELECT speaker, track_kind FROM lab_transcripts WHERE clip_id = ?').get(clipId) as { speaker: string; track_kind: string };
    assert.deepEqual({ ...row }, { speaker: 'You', track_kind: 'mic' });

    assert.throws(
      () => ingestTranscriptSegments(db, { clipId, trackKind: 'discord', segments: segs }),
      CommsPrivacyError,
    );
    assert.throws(
      () => ingestTranscriptSegments(db, { clipId, trackKind: 'discord', includeDiscordConsent: false, segments: segs }),
      CommsPrivacyError,
    );
    const ok = ingestTranscriptSegments(db, { clipId, trackKind: 'discord', includeDiscordConsent: true, segments: [{ ...segs[0], speaker: 'Mercy' }] });
    assert.equal(ok.inserted, 1);
  });

  it('FTS5 search returns highlighted snippets with ids and speaker filter', () => {
    ingestTranscriptSegments(db, {
      clipId,
      matchId,
      segments: [
        { start_sec: 10, end_sec: 12, text: 'Ult is up, ready to dive' },
        { start_sec: 20, end_sec: 22, text: 'Healer is dead, push now' },
      ],
    });
    ingestTranscriptSegments(db, {
      clipId,
      matchId,
      trackKind: 'discord',
      includeDiscordConsent: true,
      segments: [{ start_sec: 30, end_sec: 32, text: 'Need healing on the dive', speaker: 'Mercy' }],
    });
    const hits = searchComms(db, 'dive');
    assert.equal(hits.length, 2);
    assert.ok(hits.every((h) => h.snippet.includes('[[')));
    const you = searchComms(db, 'dive', { speaker: 'You' });
    assert.equal(you.length, 1);
    assert.equal(you[0].clipId, clipId);
    assert.equal(you[0].matchId, matchId);
    assert.equal(you[0].start_sec, 10);
    assert.equal(you[0].end_sec, 12);
    assert.equal(searchComms(db, 'pus').length, 1); // prefix
    assert.deepEqual(searchComms(db, '"; DROP TABLE x --').length, 0);
    assert.deepEqual(searchComms(db, '   '), []);
  });

  const segments: TranscriptSegment[] = [
    {
      trackKind: 'mic', speaker: 'You', start_sec: 1, end_sec: 3, text: 'what the fuck',
      words: [{ word: 'what', start: 1, end: 1.5 }, { word: 'the', start: 1.5, end: 2 }, { word: 'fuck', start: 2, end: 3 }],
    },
    { trackKind: 'discord', speaker: 'Mercy', start_sec: 5, end_sec: 7, text: 'nice shit play', words: [] },
  ];

  it('builds speaker-colored karaoke ASS with \\kf timing', () => {
    const ass = buildKaraokeAssSubtitle(segments);
    assert.match(ass, /\[Script Info\]/);
    assert.match(ass, /\[V4\+ Styles\]/);
    assert.match(ass, /Style: You,.*&H0000E5FF/);
    assert.match(ass, /Style: Team,.*&H00FFD27F/);
    assert.match(ass, /Dialogue: 0,0:00:01\.00,0:00:03\.00,You,You,.*\{\\kf50\}what \{\\kf50\}the \{\\kf100\}fuck/);
    assert.match(ass, /,Team,Mercy,.*\\kf/);
  });

  it('detects profanity windows incl. custom words', () => {
    const w = detectProfanityWindows(segments);
    assert.deepEqual(w.map((x) => [x.word, x.trackKind]), [['fuck', 'mic'], ['shit', 'discord']]);
    const c = detectProfanityWindows(segments, ['payload']);
    assert.equal(c.length, 2);
    assert.ok(detectProfanityWindows([{ ...segments[0], text: 'noob', words: [{ word: 'Noob!', start: 0, end: 1 }] }], ['noob']).length === 1);
  });

  it('auto-bleep processes Track 1 Mix + Track 4 Mic and keeps Track 2 Game Audio as stream copy', () => {
    const windows = detectProfanityWindows(segments);
    const plan = buildAutoBleepFfmpegArgs({ inputPath: 'in.mp4', outputPath: 'out.mp4', bleepWindows: windows, audioTrackCount: 4 });
    assert.equal(plan.ok, true);
    assert.deepEqual(plan.processedTracks, [0, 3]);
    assert.deepEqual(plan.untouchedTracks, [1, 2]);
    assert.ok(!plan.filterComplex.includes('[0:a:1]'));
    assert.ok(!plan.filterComplex.includes('[0:a:2]'));
    const a = plan.args;
    const i = a.indexOf('0:a:1');
    assert.equal(a[i - 1], '-map');
    assert.deepEqual(a.slice(i + 1, i + 3), ['-c:a:1', 'copy']);
    assert.ok(a.includes('[bleeped0]'));
    assert.ok(a.includes('[bleeped3]'));

    const withDiscord = buildAutoBleepFfmpegArgs({ inputPath: 'in.mp4', outputPath: 'out.mp4', bleepWindows: windows, audioTrackCount: 4, includeDiscordConsent: true });
    assert.deepEqual(withDiscord.processedTracks, [0, 2, 3]);
    assert.ok(withDiscord.untouchedTracks.includes(1));
    assert.ok(!withDiscord.filterComplex.includes('[0:a:1]'));

    assert.equal(buildAutoBleepFfmpegArgs({ inputPath: 'a', outputPath: 'b', bleepWindows: windows, audioTrackCount: 2 }).ok, false);
    assert.equal(buildAutoBleepFfmpegArgs({ inputPath: 'a', outputPath: 'b', bleepWindows: [], audioTrackCount: 4 }).ok, false);
  });

  it('segments teamfights deterministically with 14s window', () => {
    const input = {
      game: 'overwatch2',
      matchDurationSec: 600,
      markers: [
        { kind: 'kill', timestamp_sec: 460 },
        { kind: 'death', timestamp_sec: 465 },
        { kind: 'death', timestamp_sec: 470 },
        { kind: 'kill', timestamp_sec: 500 },
        { kind: 'kill', timestamp_sec: 520 },
        { kind: 'multikill', timestamp_sec: 524, count: 3 },
        { kind: 'bookmark', timestamp_sec: 10 },
      ],
      sonarEvents: [
        { timestamp_sec: 458, kind: 'ultimate', label: 'Ally Ult' },
        { timestamp_sec: 459, kind: 'ultimate', label: 'Ally Ult 2' },
        { timestamp_sec: 466, kind: 'ultimate', label: 'Enemy ult', side: 'enemy' as const },
      ],
      transcripts: [{ start_sec: 458, end_sec: 461 }],
    };
    const a = segmentMatchTeamfights(input);
    const b = segmentMatchTeamfights(input);
    assert.deepEqual(a, b);
    assert.equal(a.length, 3);
    assert.equal(a[0].outcome, 'lost');
    assert.equal(a[0].first_pick, 'ally');
    assert.equal(a[0].ally_ults.length, 2);
    assert.equal(a[0].enemy_ults.length, 1);
    assert.match(a[0].summary, /^Lost at 7:36 \(personal 1K\/2D\): you got first pick; ally ults 2 vs enemy 1; comms silent 12s$/);
    assert.equal(a[1].outcome, 'won'); // single kill at 500
    assert.equal(a[2].outcome, 'won'); // 1 + 3 kills
    assert.equal(a[2].ally_kills, 4);
    assert.deepEqual(segmentMatchTeamfights({ ...input, markers: [{ kind: 'death', timestamp_sec: 5 }, { kind: 'kill', timestamp_sec: 6 }], sonarEvents: [], transcripts: [] }).map((f) => [f.outcome, f.first_pick]), [['traded', 'enemy']]);
  });

  it('LLM prompt is grounded in computed facts only', () => {
    const fights = segmentMatchTeamfights({ game: 'overwatch2', matchDurationSec: 100, markers: [{ kind: 'kill', timestamp_sec: 10 }] });
    const p = buildLocalLlmNarrationPrompt(fights, 'overwatch2');
    assert.match(p, /ONLY the facts/);
    assert.match(p, /FACTS_JSON/);
    assert.match(p, /"allyKills": 1/);
  });

  it('HTTP: status, ingest, search, karaoke, bleep, teamfights', async () => {
    const status = await call('GET', '/comms/status');
    assert.equal(status.status, 200);
    assert.equal(status.json.privacy.discordRequiresConsent, true);
    assert.equal(status.json.privacy.autoPostsExternally, false);
    assert.equal(typeof status.json.runtime.available, 'boolean');

    const bad = await call('POST', '/comms/ingest', { clipId, trackKind: 'discord', segments: [{ start_sec: 0, end_sec: 1, text: 'x' }] });
    assert.equal(bad.status, 403);
    assert.equal(bad.json.code, 'discord_consent_required');
    assert.equal((await call('POST', '/comms/ingest', { clipId: 'nope', segments: [] })).status, 404);
    assert.equal((await call('POST', '/comms/ingest', { segments: [] })).status, 400);

    const ing = await call('POST', '/comms/ingest', {
      clipId,
      segments: [
        { start_sec: 40, end_sec: 42, text: 'holy shit that flank', words: [{ word: 'holy', start: 40, end: 40.5 }, { word: 'shit', start: 40.5, end: 41 }, { word: 'that', start: 41, end: 41.5 }, { word: 'flank', start: 41.5, end: 42 }] },
      ],
    });
    assert.equal(ing.status, 200);
    assert.equal(ing.json.trackKind, 'mic');

    const search = await call('GET', '/comms/search?q=flank&speaker=You');
    assert.equal(search.json.count, 1);
    assert.equal(search.json.hits[0].clipId, clipId);
    assert.equal((await call('GET', '/comms/search')).status, 400);

    const ass = await call('POST', '/comms/karaoke-ass', { clipId });
    assert.match(ass.json.ass, /\[V4\+ Styles\]/);
    assert.equal((await call('POST', '/comms/karaoke-ass', { clipId, startSec: 5000 })).status, 404);

    const plan = await call('POST', '/comms/auto-bleep-plan', { clipId });
    assert.equal(plan.status, 200);
    assert.equal(plan.json.executed, false);
    assert.ok(plan.json.windowCount >= 1);
    assert.ok(plan.json.windows.every((w: { trackKind: string }) => w.trackKind === 'mic'));
    assert.equal(plan.json.plan.ok, true);
    assert.deepEqual(plan.json.plan.processedTracks, [0, 3]);
    assert.equal((await call('POST', '/comms/auto-bleep-plan', { clipId: 'nope' })).status, 404);

    const empty = await call('GET', `/teamfights?matchId=${matchId}`);
    assert.equal(empty.json.fights.length, 0);
    assert.equal((await call('GET', '/teamfights')).status, 400);
    assert.equal((await call('POST', '/teamfights/analyze', { matchId: 'nope' })).status, 404);

    const an = await call('POST', '/teamfights/analyze', { matchId });
    assert.equal(an.status, 200);
    assert.equal(an.json.fights.length, 2);
    assert.equal(an.json.fights[0].outcome, 'won');
    assert.equal(an.json.fights[0].first_pick, 'ally');
    assert.equal(an.json.fights[1].outcome, 'lost');
    assert.equal(an.json.fights[1].first_pick, 'enemy');
    assert.match(an.json.llmPrompt, /FACTS_JSON/);

    const persisted = await call('GET', `/teamfights?matchId=${matchId}`);
    assert.equal(persisted.json.fights.length, 2);
    // re-analysis is idempotent
    await call('POST', '/teamfights/analyze', { matchId });
    assert.equal((await call('GET', `/teamfights?matchId=${matchId}`)).json.fights.length, 2);
  });

  it('HTTP: transcribe is idle-gated, validated, and honest when Whisper is missing', async () => {
    assert.equal((await call('POST', '/comms/transcribe', {})).status, 400);
    const original = ctx.gameWatcher.isGameActive;
    ctx.gameWatcher.isGameActive = () => true;
    try {
      const busy = await call('POST', '/comms/transcribe', { clipId });
      assert.equal(busy.status, 409);
    } finally {
      ctx.gameWatcher.isGameActive = original;
    }
    assert.equal((await call('POST', '/comms/transcribe', { clipId: 'nope' })).status, 404);
    const r = await call('POST', '/comms/transcribe', { clipId });
    // Either a real runtime exists on this machine (then the fake clip file fails -> 500) or we get honest 503.
    assert.ok([503, 500].includes(r.status));
    assert.ok(typeof r.json.error === 'string');
  });
});
