import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  extractHeroOrAgentFromText,
  extractMapNameFromText,
  extractMatchMetadataFromOcr,
  extractScoreSummaryFromText,
  persistExtractedMatchMetadata,
} from '../src/games/metadataExtractor.js';
import {
  getDefaultValorantLogPath,
  parseValorantLogLine,
  ValorantLogWatcher,
  type ValorantLogEvent,
} from '../src/services/valorantLogWatcher.js';
import { ocrFramesToText } from '../src/services/vodTailScanner.js';

describe('v8.1.0 parseValorantLogLine', () => {
  it('resolves Riot map codenames from asset paths', () => {
    const cases: Array<[string, string]> = [
      ['Duality', 'Bind'],
      ['Triad', 'Haven'],
      ['Bonsai', 'Split'],
      ['Port', 'Icebox'],
      ['Foxtrot', 'Breeze'],
      ['Canyon', 'Fracture'],
      ['Pitt', 'Pearl'],
      ['Jam', 'Lotus'],
      ['Juliett', 'Sunset'],
      ['Infinity', 'Abyss'],
      ['Ascent', 'Ascent'],
      ['Range', 'The Range'],
    ];
    for (const [code, display] of cases) {
      const ev = parseValorantLogLine(
        `[2026.12.18-10.00.00:000][  0]LogWorld: LoadMap: /Game/Maps/${code}/${code}?Name=Player`,
      );
      assert.ok(ev, `expected event for ${code}`);
      assert.equal(ev.mapName, display, `${code} → ${display}`);
      assert.equal(ev.mapCodename, code);
      assert.equal(ev.kind, 'map_loaded');
    }
  });

  it('resolves MapName key/value and display names in map-context lines', () => {
    assert.equal(parseValorantLogLine('LogShooter: MapName=Triad')?.mapName, 'Haven');
    assert.equal(parseValorantLogLine('LogShooter: Map: Lotus selected')?.mapName, 'Lotus');
    assert.equal(parseValorantLogLine('/Game/Maps/Poveglia/Range')?.mapName, 'The Range');
  });

  it('does not treat common words (port, split, range) as maps outside map context', () => {
    assert.equal(parseValorantLogLine('LogNet: Listening on port 7777'), null);
    assert.equal(parseValorantLogLine('LogTemp: split screen disabled, out of range'), null);
    assert.equal(parseValorantLogLine(''), null);
    assert.equal(parseValorantLogLine('LogTemp: nothing to see here'), null);
  });

  it('detects game modes', () => {
    const modes: Array<[string, string]> = [
      ['LogMatchmaking: QueueId: competitive', 'Competitive'],
      ['LogMatchmaking: QueueId: unrated', 'Unrated'],
      ['LogMatchmaking: QueueId: swiftplay', 'Swiftplay'],
      ['LogGameMode: /Game/GameModes/QuickBomb/QuickBombGameMode.QuickBombGameMode_C', 'Spike Rush'],
      ['LogMatchmaking: queue=spikerush', 'Spike Rush'],
      ['LogMatchmaking: QueueId: deathmatch', 'Deathmatch'],
      ['LogMatchmaking: QueueId: hurm', 'Team Deathmatch'],
      ['LogMatchmaking: Game mode: Team Deathmatch', 'Team Deathmatch'],
      ['LogMatchmaking: QueueId: premier', 'Premier'],
    ];
    for (const [line, mode] of modes) {
      const ev = parseValorantLogLine(line);
      assert.ok(ev, line);
      assert.equal(ev.gameMode, mode, line);
      assert.equal(ev.kind, 'mode_detected', line);
    }
  });

  it('detects match lifecycle events', () => {
    assert.equal(parseValorantLogLine('LogShooterGameState: Match Started')?.kind, 'match_started');
    assert.equal(
      parseValorantLogLine('LogGameFlow: Gameflow state changed from Pregame to InGame')?.kind,
      'match_started',
    );
    assert.equal(parseValorantLogLine('LogShooterGameState: Match Ended')?.kind, 'match_ended');
    assert.equal(
      parseValorantLogLine('LogGameFlow: Gameflow state changed from InGame to PostGame')?.kind,
      'match_ended',
    );
    const loaded = parseValorantLogLine('LogLoad: Took 4.2 seconds to LoadMap(/Game/Maps/Duality/Duality)');
    assert.equal(loaded?.kind, 'map_loaded');
    assert.equal(loaded?.mapName, 'Bind');
  });

  it('parses real Riot ShooterGame.log lines (GameFlowStateManager + MapLoadModel)', () => {
    const ts = '[2026.12.17-19.28.28:651][618]';
    assert.equal(
      parseValorantLogLine(`${ts}LogGameFlowStateManager: [PlatformTime: 24230.496447] Transitioning from TransitionToInGame to InGame`)?.kind,
      'match_started',
    );
    assert.equal(
      parseValorantLogLine(`${ts}LogGameFlowStateManager: [PlatformTime: 25791.255644] Transitioning from InGame to TransitionToMainMenu`)?.kind,
      'match_ended',
    );
    // Queue / agent-select / loading transitions and per-state chatter are ignored
    for (const line of [
      'LogGameFlowStateManager: [PlatformTime: 1.0] Transitioning from MainMenu to TransitionToPregame',
      'LogGameFlowStateManager: [PlatformTime: 1.0] Transitioning from Pregame to TransitionToInGame',
      'LogGameFlowStateManager: [PlatformTime: 1.0] Current state InGame entering from TransitionToInGame',
      'LogGameFlowStateManager: [PlatformTime: 1.0] Broadcasting state changed to InGame',
      'LogMapLoadModel: Update: [Map Name: MainMenuV2 | Changed: TRUE] [Local World: FALSE | Changed: FALSE]',
      'LogMapLoadModel: Update: [Map Name: CharacterSelectPersistentLevel | Changed: TRUE] [Local World: FALSE | Changed: FALSE]',
      // UI asset path containing "InGame" + "EndOfGame" must not end a match
      'LogHUDGlobals: Error: Duplicate FAresUMGElementAsset Reference detected: /Game/UI/InGame/HUD/Ceremonies/EndOfGame.EndOfGame_C',
      'LogCoreGameManager: Warning: RefreshPlayer invoked while loop state is not INGAME.',
    ]) {
      assert.equal(parseValorantLogLine(line), null, line);
    }
    const loaded = parseValorantLogLine(
      `${ts}LogMapLoadModel: Update: [Map Name: Juliett | Changed: TRUE] [Local World: FALSE | Changed: FALSE] [Match Setup: FALSE | Changed: FALSE]`,
    );
    assert.equal(loaded?.kind, 'map_loaded');
    assert.equal(loaded?.mapName, 'Sunset');
    const repeat = parseValorantLogLine('LogMapLoadModel: Update: [Map Name: Rook | Changed: FALSE] [Local World: TRUE | Changed: TRUE]');
    assert.equal(repeat?.kind, 'map_detected');
    assert.equal(repeat?.mapName, 'Corrode');
  });

  it('defaults to %LOCALAPPDATA%\\VALORANT\\Saved\\Logs\\ShooterGame.log', () => {
    const p = getDefaultValorantLogPath();
    assert.match(p, /VALORANT[\\/]Saved[\\/]Logs[\\/]ShooterGame\.log$/);
  });
});

describe('v8.1.0 ValorantLogWatcher (read-only byte-offset tailer)', () => {
  let tmpDir: string;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_v810_log_'));
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('is idle (no events, no error) when the log does not exist', async () => {
    const w = new ValorantLogWatcher({ logPath: path.join(tmpDir, 'missing.log') });
    let errored = false;
    w.on('error', () => {
      errored = true;
    });
    assert.deepEqual(await w.poll(), []);
    assert.equal(errored, false);
  });

  it('skips stale content, tails appended lines, buffers partial lines, and handles truncation', async () => {
    const logPath = path.join(tmpDir, 'ShooterGame.log');
    fs.writeFileSync(logPath, 'LogWorld: LoadMap: /Game/Maps/Port/Port\n');
    const w = new ValorantLogWatcher({ logPath, startAtEnd: true });
    const emitted: ValorantLogEvent[] = [];
    w.on('event', (ev: ValorantLogEvent) => emitted.push(ev));

    assert.deepEqual(await w.poll(), [], 'stale previous-session content is skipped');

    fs.appendFileSync(logPath, 'LogMatchmaking: QueueId: competitive\r\nLogWorld: LoadMap: /Game/Maps/Triad/Tri');
    const first = await w.poll();
    assert.equal(first.length, 1);
    assert.equal(first[0]!.gameMode, 'Competitive');

    fs.appendFileSync(logPath, 'ad\nLogShooterGameState: Match Started\n');
    const second = await w.poll();
    assert.deepEqual(
      second.map((e) => e.kind),
      ['map_loaded', 'match_started'],
    );
    assert.equal(second[0]!.mapName, 'Haven');
    let st = w.getState();
    assert.equal(st.mapName, 'Haven');
    assert.equal(st.gameMode, 'Competitive');
    assert.equal(st.inMatch, true);

    fs.appendFileSync(logPath, 'LogShooterGameState: Match Ended\n');
    await w.poll();
    st = w.getState();
    assert.equal(st.inMatch, false);
    assert.ok(st.lastMatchEndedAt);

    // VALORANT rewrites the log on relaunch → watcher restarts from byte 0
    fs.writeFileSync(logPath, 'LogWorld: LoadMap: /Game/Maps/Jam/Jam\n');
    const third = await w.poll();
    assert.equal(third.length, 1);
    assert.equal(third[0]!.mapName, 'Lotus');
    assert.equal(emitted.length, 5);
  });

  it('can start from byte 0 and start/stop without leaking timers', async () => {
    const logPath = path.join(tmpDir, 'fromStart.log');
    fs.writeFileSync(logPath, 'LogWorld: LoadMap: /Game/Maps/Juliett/Juliett\n');
    const w = new ValorantLogWatcher({ logPath, startAtEnd: false, pollIntervalMs: 250 });
    const evs = await w.poll();
    assert.equal(evs[0]?.mapName, 'Sunset');
    w.start();
    assert.equal(w.isRunning(), true);
    w.stop();
    assert.equal(w.isRunning(), false);
  });
});

describe('v8.1.0 ValorantLogWatcher wired into ControllerContext (0%-GPU auto match recording)', () => {
  let tmpDir: string;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_v810_ctx_'));
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('starts recording on map_loaded / match_started (tagging map) and finalizes + stops on match_ended without live OCR', async () => {
    const logPath = path.join(tmpDir, 'ShooterGame.log');
    // Stale previous-session content must be ignored (watcher starts at end of file)
    fs.writeFileSync(
      logPath,
      'LogGameFlowStateManager: [PlatformTime: 1.0] Transitioning from TransitionToInGame to InGame\n',
    );
    const clipsDir = path.join(tmpDir, 'clips');
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir, mode: 'full_match' });
    const backend = new MockCaptureBackend({ clipsDir, simulatedSaveLatencyMs: 1 });
    await backend.connect();
    let processes = ['explorer.exe'];
    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
      valorantLogWatcherOptions: { logPath, pollIntervalMs: 60_000 },
    });
    const events: string[] = [];
    const origBroadcast = ctx.sse.broadcast.bind(ctx.sse);
    ctx.sse.broadcast = (ev: string, data: unknown) => {
      events.push(ev);
      origBroadcast(ev, data);
    };

    try {
      assert.equal(ctx.matchDetector.getStatus().liveOcrEnabled, false);

      processes = ['explorer.exe', 'VALORANT-Win64-Shipping.exe'];
      await ctx.gameWatcher.pollNow();
      assert.equal(ctx.gameWatcher.getStatus().activeGame, 'valorant');
      assert.equal(ctx.valorantLogWatcher.isRunning(), true, 'log watcher armed on VALORANT launch');
      await new Promise((r) => setTimeout(r, 500)); // let start()'s initial poll seek to EOF (slow on a busy PC)
      await ctx.waitForValorantLogIdle();
      assert.equal(ctx.activeMatchId, null, 'stale log content never starts a match');
      assert.equal((await backend.getStatus()).recordingActive, false, 'menus/queues stay in 0%-GPU standby');

      // Menus, queue & agent select → still idle
      fs.appendFileSync(
        logPath,
        [
          'LogGameFlowStateManager: [PlatformTime: 2.0] Transitioning from MainMenu to TransitionToPregame',
          'LogMapLoadModel: Update: [Map Name: CharacterSelectPersistentLevel | Changed: TRUE] [Local World: FALSE | Changed: FALSE]',
          'LogGameFlowStateManager: [PlatformTime: 3.0] Transitioning from Pregame to TransitionToInGame',
          '',
        ].join('\n'),
      );
      await ctx.valorantLogWatcher.poll();
      await ctx.waitForValorantLogIdle();
      assert.equal(ctx.activeMatchId, null);
      assert.equal((await backend.getStatus()).recordingActive, false);

      // Real-format map load + match start
      fs.appendFileSync(
        logPath,
        [
          'LogMapLoadModel: Update: [Map Name: Triad | Changed: TRUE] [Local World: FALSE | Changed: FALSE]',
          'LogMapLoadModel: Update: [Map Name: Triad | Changed: FALSE] [Local World: TRUE | Changed: TRUE]',
          'LogGameFlowStateManager: [PlatformTime: 4.0] Transitioning from TransitionToInGame to InGame',
          '',
        ].join('\n'),
      );
      await ctx.valorantLogWatcher.poll();
      await ctx.waitForValorantLogIdle();
      const matchId = ctx.activeMatchId;
      assert.ok(matchId, 'match created from ShooterGame.log');
      const live = db.getMatch(matchId)!;
      assert.equal(live.game, 'valorant');
      assert.equal(live.map_name, 'Haven');
      assert.equal(live.status, 'recording');
      assert.equal((await backend.getStatus()).recordingActive, true, 'OBS full-match recording started');
      assert.ok(events.includes('match.created'));
      assert.ok(events.includes('valorant.match.started'));
      assert.equal(events.filter((e) => e === 'match.created').length, 1, 'one match per game, not per log line');

      // Match end
      fs.appendFileSync(
        logPath,
        'LogGameFlowStateManager: [PlatformTime: 5.0] Transitioning from InGame to TransitionToMainMenu\n',
      );
      await ctx.valorantLogWatcher.poll();
      await ctx.waitForValorantLogIdle();
      assert.equal(ctx.activeMatchId, null);
      const ended = db.getMatch(matchId)!;
      assert.equal(ended.status, 'finalizing');
      assert.ok(ended.ended_at);
      assert.equal(ended.map_name, 'Haven');
      assert.equal((await backend.getStatus()).recordingActive, false, 'back to 0%-GPU idle standby');
      assert.equal(ctx.matchDetector.getStatus().liveOcrEnabled, false);

      // Game exit stops the tailer
      processes = ['explorer.exe'];
      await ctx.gameWatcher.pollNow();
      assert.equal(ctx.valorantLogWatcher.isRunning(), false);
    } finally {
      ctx.dispose();
      assert.equal(ctx.valorantLogWatcher.isRunning(), false);
      await backend.disconnect();
      db.close?.();
    }
  });
});

describe('v8.1.0 metadataExtractor (registry-driven, word-boundary safe)', () => {
  it('extracts OW2 heroes, VALORANT agents and THE FINALS builds', () => {
    assert.equal(extractHeroOrAgentFromText('overwatch2', 'HERO SELECT | JUNKER QUEEN | CONFIRM'), 'Junker Queen');
    assert.equal(extractHeroOrAgentFromText('overwatch2', 'Playing as LUCIO'), 'Lúcio');
    assert.equal(extractHeroOrAgentFromText('overwatch2', 'SOLDIER 76 | ELIMS 21'), 'Soldier: 76');
    assert.equal(extractHeroOrAgentFromText('overwatch2', 'DVA | 12 ELIMS'), 'D.Va');
    assert.equal(extractHeroOrAgentFromText('valorant', 'AGENT SELECT | JETT | LOCK IN'), 'Jett');
    assert.equal(extractHeroOrAgentFromText('valorant', 'KAY/O | INITIATOR'), 'KAY/O');
    assert.equal(extractHeroOrAgentFromText('the_finals', 'LOADOUT | CLOAKING DEVICE | LH1'), 'Light — Cloaking Device');
    assert.equal(extractHeroOrAgentFromText('the_finals', 'HEAVY | GOO GUN'), 'Heavy — Goo Gun');
    assert.equal(extractHeroOrAgentFromText('val', 'Tejo'), 'Tejo');
  });

  it('never matches roster names inside other words', () => {
    assert.equal(extractHeroOrAgentFromText('overwatch2', 'BANANA MEIJI SIGMATIC'), null);
    assert.equal(extractHeroOrAgentFromText('valorant', 'SAGEBRUSH OMENS JETTISON'), null);
    assert.equal(extractHeroOrAgentFromText('universal', 'Jett'), null);
    assert.equal(extractHeroOrAgentFromText('unknown_game', 'Jett'), null);
  });

  it('extracts map names per game', () => {
    assert.equal(extractMapNameFromText('valorant', 'LOADING | ASCENT | COMPETITIVE'), 'Ascent');
    assert.equal(extractMapNameFromText('overwatch2', "KINGS ROW | ESCORT"), "King's Row");
    assert.equal(extractMapNameFromText('overwatch2', 'WATCHPOINT GIBRALTAR'), 'Watchpoint: Gibraltar');
    assert.equal(extractMapNameFromText('overwatch2', 'ESPERANCA | PUSH'), 'Esperança');
    assert.equal(extractMapNameFromText('the_finals', 'SYS$HORIZON | CASHOUT'), 'SYS$HORIZON');
    assert.equal(extractMapNameFromText('valorant', 'BINDING CONTRACT HAVENS'), null);
    assert.equal(extractMapNameFromText('universal', 'Ascent'), null);
  });

  it('extracts clean a-b scores and rejects timestamps / resolutions / dates / KDA', () => {
    assert.equal(extractScoreSummaryFromText('valorant', 'VICTORY | 13-9'), '13-9');
    assert.equal(extractScoreSummaryFromText('valorant', 'DEFEAT 11 – 13'), '11-13');
    assert.equal(extractScoreSummaryFromText('overwatch2', 'VICTORY | 2-1'), '2-1');
    assert.equal(extractScoreSummaryFromText('valorant', 'ROUND TIME 12:34'), null);
    assert.equal(extractScoreSummaryFromText('valorant', 'RESOLUTION 1920x1080'), null);
    assert.equal(extractScoreSummaryFromText('valorant', 'RECORDED 2026-12-18'), null);
    assert.equal(extractScoreSummaryFromText('valorant', 'KDA 21/14/5'), null);
    assert.equal(extractScoreSummaryFromText('valorant', '12:34 | 1920x1080 | 13-11'), '13-11');
    assert.equal(extractScoreSummaryFromText('overwatch2', '45-12'), null, 'implausible OW2 score rejected');
  });

  it('combines Intro + Tail OCR text', () => {
    const meta = extractMatchMetadataFromOcr(
      'valorant',
      'LOADING | BIND | COMPETITIVE | REYNA',
      'VICTORY | 13-7 | MATCH MVP',
    );
    assert.deepEqual(meta, { mapName: 'Bind', heroOrAgent: 'Reyna', scoreSummary: '13-7', result: 'victory' });
    const fallback = extractMatchMetadataFromOcr('overwatch2', '', 'DEFEAT | 1-2 | ANA | ILIOS');
    assert.deepEqual(fallback, { mapName: 'Ilios', heroOrAgent: 'Ana', scoreSummary: '1-2', result: 'defeat' });
  });

  it('builds OCR text from frames while skipping OW2 map-vote screens', () => {
    const txt = ocrFramesToText('overwatch2', [
      { timestampSec: 1, lines: [{ text: 'MAP VOTE', xPct: 50, yPct: 10 } as never, { text: 'DORADO', xPct: 20, yPct: 50 } as never] },
      { timestampSec: 5, lines: [{ text: 'ILIOS', xPct: 50, yPct: 10 } as never] },
    ]);
    assert.equal(extractMapNameFromText('overwatch2', txt), 'Ilios');
  });
});

describe('v8.1.0 DB metadata write-back', () => {
  let db: ZeroFrameDB;
  before(() => {
    db = new ZeroFrameDB(':memory:');
  });
  after(() => {
    db.close?.();
  });

  it('fills empty map / hero / score / result', () => {
    const m = db.createMatch({ game: 'valorant' });
    const meta = extractMatchMetadataFromOcr('valorant', 'LOADING | HAVEN | SAGE', 'VICTORY | 13-10');
    const written = persistExtractedMatchMetadata(db, m.id, meta);
    assert.deepEqual(written, { mapName: true, heroOrAgent: true, scoreSummary: true, result: true });
    const after = db.getMatch(m.id)!;
    assert.equal(after.map_name, 'Haven');
    assert.equal(after.heroOrAgent, 'Sage');
    assert.equal(after.scoreSummary, '13-10');
    assert.equal(after.result, 'victory');
    assert.equal(after.label_source, 'ocr_offline');
  });

  it('never overwrites populated or user-entered values', () => {
    const m = db.createMatch({ game: 'overwatch2', map_name: 'Dorado', result: 'defeat' });
    db.updateMatchMeta(m.id, { heroOrAgent: 'Mercy', scoreSummary: '0-2' });
    const written = persistExtractedMatchMetadata(db, m.id, {
      mapName: 'Ilios',
      heroOrAgent: 'Genji',
      scoreSummary: '2-1',
      result: 'victory',
    });
    assert.deepEqual(written, { mapName: false, heroOrAgent: false, scoreSummary: false, result: false });
    const after = db.getMatch(m.id)!;
    assert.equal(after.map_name, 'Dorado');
    assert.equal(after.heroOrAgent, 'Mercy');
    assert.equal(after.scoreSummary, '0-2');
    assert.equal(after.result, 'defeat');

    const userLocked = db.createMatch({ game: 'valorant' });
    db.updateMatch(userLocked.id, { label_source: 'user' });
    assert.equal(persistExtractedMatchMetadata(db, userLocked.id, { mapName: 'Bind' }).mapName, false);
    assert.equal(db.getMatch(userLocked.id)!.map_name, null);
  });

  it('is a no-op for unknown matches', () => {
    const written = persistExtractedMatchMetadata(db, 'match_does_not_exist', { heroOrAgent: 'Jett' });
    assert.equal(written.heroOrAgent, false);
  });
});
