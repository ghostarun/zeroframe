import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  parseValorantLogLine,
  VALORANT_MAP_CODENAMES,
  ValorantLogWatcher,
  type ValorantLogEvent,
} from '../src/services/valorantLogWatcher.js';

const TS = '[2026.12.21-19.28.28:651][618]';
const flow = (from: string, to: string): string =>
  `${TS}LogGameFlowStateManager: [PlatformTime: 1.0] Transitioning from ${from} to ${to}`;
const mapLoad = (name: string, changed = 'TRUE'): string =>
  `${TS}LogMapLoadModel: Update: [Map Name: ${name} | Changed: ${changed}] [Local World: FALSE | Changed: FALSE]`;
const agentLine = (codename: string): string =>
  `${TS}LogShooterPlayerController: Current character: Default__${codename}_PC_C`;

describe('v8.7.0 VALORANT reconnect (InGame → TransitionToInGame) never ends the match', () => {
  let tmpDir: string;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_v870_reconnect_'));
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parser: InGame→TransitionToInGame is match_reconnecting; real exits still match_ended', () => {
    assert.equal(parseValorantLogLine(flow('InGame', 'TransitionToInGame'))?.kind, 'match_reconnecting');
    for (const to of ['TransitionToMainMenu', 'MainMenu', 'PostGame', 'EndOfMatch', 'Pregame', 'CharacterSelect']) {
      assert.equal(parseValorantLogLine(flow('InGame', to))?.kind, 'match_ended', to);
    }
  });

  it('InGame → TransitionToInGame → InGame emits match_reconnecting + match_resumed, never match_ended', async () => {
    const logPath = path.join(tmpDir, 'reconnect.log');
    fs.writeFileSync(logPath, '');
    const w = new ValorantLogWatcher({ logPath, startAtEnd: false });
    const onEvent: ValorantLogEvent[] = [];
    const onFlow: ValorantLogEvent[] = [];
    w.on('event', (e: ValorantLogEvent) => onEvent.push(e));
    w.on('flow', (e: ValorantLogEvent) => onFlow.push(e));

    fs.appendFileSync(
      logPath,
      [mapLoad('Duality'), agentLine('Terra'), flow('TransitionToInGame', 'InGame'), ''].join('\n'),
    );
    await w.poll();
    assert.equal(w.getState().inMatch, true);

    fs.appendFileSync(
      logPath,
      [
        flow('InGame', 'TransitionToInGame'),
        // map reload during reconnect belongs to the SAME match: must not wipe map / agent
        mapLoad('Duality'),
        '',
      ].join('\n'),
    );
    const mid = await w.poll();
    assert.deepEqual(
      mid.map((e) => e.kind),
      ['match_reconnecting', 'map_loaded'],
    );
    let st = w.getState();
    assert.equal(st.inMatch, true, 'match stays open while reconnecting');
    assert.equal(st.reconnecting, true);
    assert.equal(st.mapName, 'Bind');
    assert.equal(st.agentName, 'Waylay');

    fs.appendFileSync(logPath, flow('TransitionToInGame', 'InGame') + '\n');
    const resumed = await w.poll();
    assert.deepEqual(
      resumed.map((e) => e.kind),
      ['match_resumed'],
    );
    st = w.getState();
    assert.equal(st.inMatch, true);
    assert.equal(st.reconnecting, false);
    assert.equal(st.mapName, 'Bind');
    assert.equal(st.agentName, 'Waylay');

    const all = [...onEvent, ...onFlow].map((e) => e.kind);
    assert.ok(all.includes('match_reconnecting'));
    assert.ok(!all.includes('match_ended'), 'reconnect must never emit match_ended');
    // Legacy consumers (ControllerContext treats unknown `event` kinds as match_ended) only see lifecycle-safe kinds
    assert.deepEqual(
      onEvent.map((e) => e.kind),
      ['map_loaded', 'agent_detected', 'match_started', 'map_loaded'],
    );
    assert.deepEqual(
      onFlow.map((e) => e.kind),
      ['match_reconnecting', 'match_resumed'],
    );
  });

  it('reconnectOnEventChannel routes reconnect kinds to the event channel', async () => {
    const logPath = path.join(tmpDir, 'reconnect-event-channel.log');
    fs.writeFileSync(logPath, '');
    const w = new ValorantLogWatcher({ logPath, startAtEnd: false, reconnectOnEventChannel: true });
    const kinds: string[] = [];
    w.on('event', (e: ValorantLogEvent) => kinds.push(e.kind));
    fs.appendFileSync(
      logPath,
      [flow('TransitionToInGame', 'InGame'), flow('InGame', 'TransitionToInGame'), flow('TransitionToInGame', 'InGame'), ''].join('\n'),
    );
    await w.poll();
    assert.deepEqual(kinds, ['match_started', 'match_reconnecting', 'match_resumed']);
  });

  it('InGame → TransitionToMainMenu emits match_ended and clears map/mode/agent', async () => {
    const logPath = path.join(tmpDir, 'end.log');
    fs.writeFileSync(logPath, '');
    const w = new ValorantLogWatcher({ logPath, startAtEnd: false });
    fs.appendFileSync(
      logPath,
      [mapLoad('Duality'), 'LogMatchmaking: QueueId: competitive', agentLine('Terra'), flow('TransitionToInGame', 'InGame'), ''].join('\n'),
    );
    await w.poll();
    assert.equal(w.getState().gameMode, 'Competitive');

    fs.appendFileSync(logPath, flow('InGame', 'TransitionToMainMenu') + '\n');
    const evs = await w.poll();
    assert.deepEqual(
      evs.map((e) => e.kind),
      ['match_ended'],
    );
    // the event carries the finished match's metadata (state is cleared right after)
    assert.equal(evs[0]!.mapName, 'Bind');
    assert.equal(evs[0]!.gameMode, 'Competitive');
    assert.equal(evs[0]!.agentName, 'Waylay');
    const st = w.getState();
    assert.equal(st.inMatch, false);
    assert.equal(st.reconnecting, false);
    assert.equal(st.mapName, null);
    assert.equal(st.mapCodename, null);
    assert.equal(st.gameMode, null);
    assert.equal(st.agentName, null);
  });

  it('a reconnect that falls through to a menu state still ends the match', async () => {
    const logPath = path.join(tmpDir, 'reconnect-fail.log');
    fs.writeFileSync(logPath, '');
    const w = new ValorantLogWatcher({ logPath, startAtEnd: false });
    fs.appendFileSync(
      logPath,
      [flow('TransitionToInGame', 'InGame'), flow('InGame', 'TransitionToInGame'), flow('TransitionToInGame', 'TransitionToMainMenu'), ''].join('\n'),
    );
    const evs = await w.poll();
    assert.deepEqual(
      evs.map((e) => e.kind),
      ['match_started', 'match_reconnecting', 'match_ended'],
    );
    assert.equal(w.getState().inMatch, false);
  });
});

describe('v8.7.0 VALORANT unknown maps are never dropped or inherited', () => {
  let tmpDir: string;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_v870_maps_'));
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Plummet is a known codename and unknown future codenames pass through raw', () => {
    assert.equal(VALORANT_MAP_CODENAMES.plummet, 'Plummet');
    const plummet = parseValorantLogLine(mapLoad('Plummet'));
    assert.equal(plummet?.kind, 'map_loaded');
    assert.equal(plummet?.mapName, 'Plummet');

    const future = parseValorantLogLine(mapLoad('NewSeasonMap'));
    assert.equal(future?.kind, 'map_loaded');
    assert.equal(future?.mapName, 'NewSeasonMap');
    assert.equal(future?.mapCodename, 'NewSeasonMap');

    const repeat = parseValorantLogLine(mapLoad('NewSeasonMap', 'FALSE'));
    assert.equal(repeat?.kind, 'map_detected');
    assert.equal(repeat?.mapName, 'NewSeasonMap');

    const viaPath = parseValorantLogLine(
      `${TS}LogWorld: LoadMap: /Game/Maps/NewSeasonMap/NewSeasonMap?Name=Player`,
    );
    assert.equal(viaPath?.kind, 'map_loaded');
    assert.equal(viaPath?.mapName, 'NewSeasonMap');
  });

  it('menu / boot tokens and plain asset-streaming lines never become a map', () => {
    for (const token of ['Menu', 'MainMenuV2', 'Init', 'CharacterSelect', 'CharacterSelectPersistentLevel', 'Boot', 'Startup']) {
      assert.equal(parseValorantLogLine(mapLoad(token)), null, token);
    }
    assert.equal(
      parseValorantLogLine('LogStreaming: Display: Loading /Game/Maps/SharedProps/Rocks/Rock_01'),
      null,
    );
  });

  it('unknown future map after The Range clears the Range state (no stale map/agent/mode leak)', async () => {
    const logPath = path.join(tmpDir, 'range-then-new.log');
    fs.writeFileSync(logPath, '');
    const w = new ValorantLogWatcher({ logPath, startAtEnd: false });

    fs.appendFileSync(
      logPath,
      [mapLoad('Poveglia'), 'LogMatchmaking: QueueId: unrated', agentLine('Pine'), ''].join('\n'),
    );
    await w.poll();
    let st = w.getState();
    assert.equal(st.mapName, 'The Range');
    assert.equal(st.agentName, 'Veto');
    assert.equal(st.gameMode, 'Unrated');

    fs.appendFileSync(logPath, mapLoad('NewSeasonMap') + '\n');
    const evs = await w.poll();
    assert.equal(evs[0]!.kind, 'map_loaded');
    assert.equal(evs[0]!.mapName, 'NewSeasonMap');
    st = w.getState();
    assert.equal(st.mapName, 'NewSeasonMap');
    assert.equal(st.mapCodename, 'NewSeasonMap');
    assert.equal(st.gameMode, null, 'previous mode cleared on fresh map load');
    assert.equal(st.agentName, null, 'previous agent cleared on fresh map load');
    assert.equal(st.agentCodename, null);

    // Menu loads clear everything too
    fs.appendFileSync(logPath, mapLoad('MainMenuV2') + '\n');
    await w.poll();
    st = w.getState();
    assert.equal(st.mapName, null);
    assert.equal(st.mapCodename, null);
  });

  it('Plummet is recorded as its own map after The Range (3-of-9 regression)', async () => {
    const logPath = path.join(tmpDir, 'range-then-plummet.log');
    fs.writeFileSync(logPath, '');
    const w = new ValorantLogWatcher({ logPath, startAtEnd: false });
    fs.appendFileSync(logPath, [mapLoad('Poveglia'), mapLoad('Plummet'), flow('TransitionToInGame', 'InGame'), ''].join('\n'));
    const evs = await w.poll();
    assert.equal(evs.at(-1)!.kind, 'match_started');
    assert.equal(w.getState().mapName, 'Plummet');
  });
});

describe('v8.7.0 VALORANT late start() reconstructs an in-progress match from the log tail', () => {
  let tmpDir: string;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_v870_late_'));
  });
  const running: ValorantLogWatcher[] = [];
  after(() => {
    for (const w of running) w.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const filler = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => `${TS}LogNet: Verbose: filler line ${i} ${'x'.repeat(80)}`);

  async function startAndCollect(w: ValorantLogWatcher): Promise<ValorantLogEvent[]> {
    const seen: ValorantLogEvent[] = [];
    w.on('event', (e: ValorantLogEvent) => seen.push(e));
    // Left running: stop() forgets the match (v9.0.0). The long interval keeps the tests' own poll() in charge.
    running.push(w);
    w.start();
    await w.waitForInitialPoll();
    return seen;
  }

  it('InGame tail → state populated and catch-up match_started emitted', async () => {
    const logPath = path.join(tmpDir, 'mid-match.log');
    fs.writeFileSync(
      logPath,
      [
        flow('MainMenu', 'TransitionToPregame'),
        mapLoad('Juliett'),
        'LogMatchmaking: QueueId: competitive',
        agentLine('Terra'),
        flow('TransitionToInGame', 'InGame'),
        ...filler(200),
        '',
      ].join('\n'),
    );
    const w = new ValorantLogWatcher({ logPath, pollIntervalMs: 60_000 });
    const seen = await startAndCollect(w);
    assert.equal(seen.length, 1);
    const ev = seen[0]!;
    assert.equal(ev.kind, 'match_started');
    assert.equal(ev.catchUp, true);
    assert.equal(ev.mapName, 'Sunset');
    assert.equal(ev.agentName, 'Waylay');
    assert.equal(ev.gameMode, 'Competitive');
    const st = w.getState();
    assert.equal(st.inMatch, true);
    assert.equal(st.mapName, 'Sunset');
    assert.equal(st.mapCodename, 'Juliett');
    assert.equal(st.agentName, 'Waylay');
    assert.equal(st.gameMode, 'Competitive');
  });

  it('widens beyond the first 256 KB window when the InGame transition is older than the tail', async () => {
    const logPath = path.join(tmpDir, 'long-match.log');
    fs.writeFileSync(
      logPath,
      [mapLoad('Duality'), agentLine('Pine'), flow('TransitionToInGame', 'InGame'), ...filler(5000), ''].join('\n'),
    );
    assert.ok(fs.statSync(logPath).size > 256 * 1024, 'fixture must exceed the first tail window');
    const w = new ValorantLogWatcher({ logPath, pollIntervalMs: 60_000 });
    const seen = await startAndCollect(w);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.kind, 'match_started');
    assert.equal(seen[0]!.mapName, 'Bind');
    assert.equal(seen[0]!.agentName, 'Veto');
  });

  it('does not emit for a finished match, a lobby tail, The Range, or when emitCatchUpOnStart=false', async () => {
    const ended = path.join(tmpDir, 'ended.log');
    fs.writeFileSync(
      ended,
      [mapLoad('Duality'), flow('TransitionToInGame', 'InGame'), flow('InGame', 'TransitionToMainMenu'), ''].join('\n'),
    );
    const wEnded = new ValorantLogWatcher({ logPath: ended, pollIntervalMs: 60_000 });
    assert.equal((await startAndCollect(wEnded)).length, 0);
    assert.equal(wEnded.getState().inMatch, false);

    const range = path.join(tmpDir, 'range.log');
    fs.writeFileSync(range, [mapLoad('Poveglia'), flow('TransitionToInGame', 'InGame'), ''].join('\n'));
    const wRange = new ValorantLogWatcher({ logPath: range, pollIntervalMs: 60_000 });
    assert.equal((await startAndCollect(wRange)).length, 0);
    assert.equal(wRange.getState().mapName, 'The Range');

    const optOut = path.join(tmpDir, 'optout.log');
    fs.writeFileSync(optOut, [mapLoad('Duality'), flow('TransitionToInGame', 'InGame'), ''].join('\n'));
    const wOpt = new ValorantLogWatcher({ logPath: optOut, pollIntervalMs: 60_000, emitCatchUpOnStart: false });
    assert.equal((await startAndCollect(wOpt)).length, 0);
    assert.equal(wOpt.getState().inMatch, false);
  });

  it('ignores a stale log (old mtime) and an InGame tail with no map load', async () => {
    const stale = path.join(tmpDir, 'stale.log');
    fs.writeFileSync(stale, [mapLoad('Duality'), flow('TransitionToInGame', 'InGame'), ''].join('\n'));
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(stale, old, old);
    const wStale = new ValorantLogWatcher({ logPath: stale, pollIntervalMs: 60_000 });
    assert.equal((await startAndCollect(wStale)).length, 0);
    assert.equal(wStale.getState().inMatch, false);

    const noMap = path.join(tmpDir, 'nomap.log');
    fs.writeFileSync(noMap, flow('TransitionToInGame', 'InGame') + '\n');
    const wNoMap = new ValorantLogWatcher({ logPath: noMap, pollIntervalMs: 60_000 });
    assert.equal((await startAndCollect(wNoMap)).length, 0);
  });

  it('catch-up during a reconnect keeps the match open; later resume is not a second match_started', async () => {
    const logPath = path.join(tmpDir, 'mid-reconnect.log');
    fs.writeFileSync(
      logPath,
      [mapLoad('Duality'), flow('TransitionToInGame', 'InGame'), flow('InGame', 'TransitionToInGame'), ''].join('\n'),
    );
    const w = new ValorantLogWatcher({ logPath, pollIntervalMs: 60_000 });
    const seen = await startAndCollect(w);
    assert.deepEqual(
      seen.map((e) => e.kind),
      ['match_started'],
    );
    assert.equal(w.getState().reconnecting, true);

    fs.appendFileSync(logPath, flow('TransitionToInGame', 'InGame') + '\n');
    const later = await w.poll();
    assert.deepEqual(
      later.map((e) => e.kind),
      ['match_resumed'],
    );
    assert.equal(w.getState().inMatch, true);
  });

  it('after catch-up, only newly appended lines are tailed (no replay)', async () => {
    const logPath = path.join(tmpDir, 'no-replay.log');
    fs.writeFileSync(logPath, [mapLoad('Duality'), flow('TransitionToInGame', 'InGame'), ''].join('\n'));
    const w = new ValorantLogWatcher({ logPath, pollIntervalMs: 60_000 });
    await startAndCollect(w);
    assert.deepEqual(await w.poll(), []);
    fs.appendFileSync(logPath, flow('InGame', 'TransitionToMainMenu') + '\n');
    assert.deepEqual(
      (await w.poll()).map((e) => e.kind),
      ['match_ended'],
    );
  });
});