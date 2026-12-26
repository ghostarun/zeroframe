import assert from 'node:assert/strict';
import net from 'node:net';
import { after, describe, it } from 'node:test';
import { defaultProcessRunningCheck } from '../src/capture/universalCapture.js';
import { GameWatcherService, isProcessListed, listWindowsTasklistEntries } from '../src/services/gameWatcher.js';
import { PROCESS_PIPE_ENV, readProcessPipe } from '../src/services/processPipe.js';
import { SseHub } from '../src/services/sse.js';

const GAME_PID = 3_999_996; // no program has this number, so only the pipe can say that it is open
const own = `"node.exe","${process.pid}","","1"\n`;
const game = `"Overwatch.exe","${GAME_PID}","","1"\n`;

describe('10.3.2 the list of programs from the ZeroFrame window program', { skip: process.platform !== 'win32' }, () => {
  let answer: (socket: net.Socket) => void = () => {};
  let asked = 0;
  const sockets = new Set<net.Socket>();
  const name = `zf-test-${process.pid}-${Date.now()}`;
  const server = net.createServer((socket) => {
    asked += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    answer(socket);
  });
  const says = (csv: string) => { answer = (s) => void s.write(`${csv}.\n`); };
  const ready = new Promise<void>((resolve) => server.listen(`\\\\.\\pipe\\${name}`, resolve));
  process.env[PROCESS_PIPE_ENV] = name;
  after(() => {
    delete process.env[PROCESS_PIPE_ENV];
    for (const s of sockets) s.destroy();
    server.close();
  });

  it('is used for the list, for one program and for its number, also when it comes in pieces', async () => {
    await ready;
    const other = '"VALORANT-Win64-Shipping.exe","77","","2"\n';
    answer = (s) => {
      s.write(own + game.slice(0, 9));
      setTimeout(() => s.write(`${game.slice(9)}${other}.`), 30);
      setTimeout(() => s.write('\n'), 60);
    };
    assert.deepEqual(await listWindowsTasklistEntries(), [
      { name: 'node.exe', pid: process.pid },
      { name: 'Overwatch.exe', pid: GAME_PID },
    ], 'the programs of another signed-in user are left out');
    says(own + game);
    assert.equal(await isProcessListed(GAME_PID), true);
    assert.equal(await isProcessListed(399_999), false, 'a part of a number is not the number');
    const check = defaultProcessRunningCheck();
    assert.equal(await check('overwatch'), true);
    says(own);
    assert.equal(await check('overwatch'), false);
  });

  it('is asked once for questions at the same time', async () => {
    says(own);
    asked = 0;
    await Promise.all([readProcessPipe(), readProcessPipe(), readProcessPipe()]);
    assert.equal(asked, 1);
  });

  it('a broken, silent or missing one is not believed: Windows is asked as before', async () => {
    for (const bad of [
      (s: net.Socket) => void s.end(own), // cut off
      (s: net.Socket) => void s.write(`${game}.\n`), // without this very program
      () => {}, // silent
    ]) {
      answer = bad;
      assert.equal(await readProcessPipe(), null);
    }
    process.env[PROCESS_PIPE_ENV] = `${name}-gone`;
    try {
      assert.equal(await readProcessPipe(), null);
      assert.ok((await listWindowsTasklistEntries())?.some((e) => e.pid === process.pid));
      assert.equal(await isProcessListed(process.pid), true);
      assert.equal(await isProcessListed(GAME_PID), false);
    } finally {
      process.env[PROCESS_PIPE_ENV] = name;
    }
  });

  it('the watcher follows a game with it from start to end', async () => {
    says(own + game);
    const seen: string[] = [];
    const watcher = new GameWatcherService({
      sse: new SseHub(), autoStartPolling: false, pollIntervalMs: 60_000, cooldownMs: 0,
      onGameStarted: async (i) => void seen.push(`start ${i.game}`),
      onGameExited: async (i) => void seen.push(`end ${i.game}`),
    });
    try {
      await watcher.pollNow();
      await watcher.pollNow();
      assert.deepEqual(seen, ['start overwatch2']);
      assert.equal(watcher.isActiveGameClosed(), false);
      says(own);
      await watcher.pollNow();
      assert.equal(watcher.isActiveGameClosed(), true);
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(seen, ['start overwatch2', 'end overwatch2']);
    } finally {
      watcher.stop();
    }
  });
});
