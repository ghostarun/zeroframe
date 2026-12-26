import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import type { RecordHealth } from '../src/capture/backend.js';
import { ObsWebsocketBackend } from '../src/capture/obsBackend.js';
import { ResilientBackendProxy } from '../src/capture/resilientBackend.js';
import { readMatchOutcome } from '../src/services/endScreen.js';
import {
  classifyOw2HudLines,
  MatchDetectorService,
  type MatchDetectorOptions,
  type OcrHudLine,
} from '../src/services/matchDetector.js';
import { ObsLauncherService, type ObsLauncherDeps } from '../src/services/obsLauncher.js';
import {
  RecordingSupervisor,
  type RecordingExpectation,
  type RecordingSupervisorDeps,
} from '../src/services/recordingSupervisor.js';
import { SseHub } from '../src/services/sse.js';

const line = (text: string, xPct = 50, yPct = 12, hPct = 3): OcrHudLine => ({ text, xPct, yPct, hPct });

// Texts and positions below are from the owner's own screen, recorded 24-12-2026 between 00:34 and 01:12.
const OVERLAY = [
  line('FPS: 121', 75, 0.7, 1.5),
  line('TMP: 52 C', 78.5, 0.7, 1.5),
  line('VRM: 3118 MB', 82, 0.7, 1.5),
  line('LATENCY: 49 MS', 87, 0.7, 1.5),
  line('1:09 AM', 97, 0.7, 1.5),
];
const ENTERING = [line('ENTERING GAME', 42, 48), ...OVERLAY];
const RANGE_SELECT = [
  line('SELECT A HERO', 41, 8),
  line('PRACTICE RANGE', 3, 4),
  line('IN MATCH', 3, 7),
  line('COMPETITIVE: ROLE QUEUE', 42, 2),
  line('0:37', 49, 4),
  ...OVERLAY,
];
const RANGE_HUD = [line('200 200', 12.8, 83.5), line('GOTTARUN', 12, 90.5), ...OVERLAY];
const RANGE_BOT = [...RANGE_HUD, line('TRAINING BOT', 50, 40)];
const RANGE_HUD_IN_QUEUE = [...RANGE_HUD, line('COMPETITIVE: ROLE QUEUE', 42, 2), line('1:12', 49, 4)];
const VERSUS = [
  line('TEAM 1', 20, 20),
  line('TEAM 2', 76, 20),
  line('MATCH RANK RANGE', 43, 12),
  line('BANNED HEROES', 44, 80),
  line('CIRCUIT ROYAL', 80, 91),
  ...OVERLAY,
];
const MATCH_HUD_READABLE = [
  line('STOP THE PAYLOAD', 46, 5),
  line('2:35', 58, 3.8),
  line('200 200', 12.8, 83.5),
  line('RivalHammer (Roadhog): Hello!', 4.5, 57.5),
  ...OVERLAY,
];
/** What the live app really read at 01:09:36: the objective line is too small, only the HP bar comes through. */
const MATCH_HUD_ONLY_HP = [line('200 200', 12.8, 83.5), line('GOTTARUN', 12, 90.5), ...OVERLAY];
const MENU = [line('PLAY', 8, 8), line('HEROES', 18, 8), line('SHOP', 28, 8)];
const VOTE_ROW = [line('ILIOS', 22, 62), line("KING'S ROW", 48, 62), line('LIJIANG TOWER', 74, 62)];

let frameSeq = 50_000;
interface Harness {
  detector: MatchDetectorService;
  starts: Array<{ reason: string; phase?: string; mapName?: string }>;
  ends: string[];
  see: (lines: OcrHudLine[], times?: number) => Promise<void>;
}

/** Same, with a clock that moves on three seconds per frame. */
async function withClock(
  run: (h: Harness, watch: (frame: OcrHudLine[], times: number) => Promise<void>) => Promise<void>,
  extra?: Partial<MatchDetectorOptions>,
): Promise<void> {
  mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  try {
    await withHarness(
      (h) =>
        run(h, async (frame, times) => {
          for (let i = 0; i < times; i += 1) {
            mock.timers.tick(3_000);
            await h.see(frame);
          }
        }),
      extra,
    );
  } finally {
    mock.timers.reset();
  }
}

/** Real detector and classifier; only the screenshot and the OCR process are faked. */
function harness(extra: Partial<MatchDetectorOptions> = {}): Harness {
  const starts: Harness['starts'] = [];
  const ends: string[] = [];
  const detector = new MatchDetectorService({
    sse: new SseHub(),
    workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
    liveOcrEnabled: true,
    captureScreenshot: async () => {
      const frame = Buffer.alloc(4096);
      frame.writeUInt32LE((frameSeq += 1), 0);
      return frame;
    },
    isEligibleToPoll: () => true,
    getActiveGame: () => 'overwatch2',
    onMatchStarted: async (reason, meta, phase) => {
      starts.push({ reason, phase, mapName: meta?.mapName });
    },
    onMatchEnded: async (reason) => {
      ends.push(reason);
    },
    ...extra,
  });
  let current: OcrHudLine[] = [];
  const internal = detector as unknown as {
    ensureWorker: () => boolean;
    runOcrOnFile: () => Promise<{ lines: OcrHudLine[]; ocrMs: number }>;
    tick: () => Promise<void>;
  };
  internal.ensureWorker = () => true;
  internal.runOcrOnFile = async () => ({ lines: current, ocrMs: 1 });
  return {
    detector,
    starts,
    ends,
    see: async (lines, times = 1) => {
      current = lines;
      for (let i = 0; i < times; i += 1) await internal.tick();
    },
  };
}

async function withHarness(run: (h: Harness) => Promise<void>, extra?: Partial<MatchDetectorOptions>): Promise<void> {
  const h = harness(extra);
  try {
    await run(h);
  } finally {
    h.detector.dispose();
  }
}

describe('v9.0.0 match detection: Practice Range while queueing (live bug 24-12-2026)', () => {
  it('loading and playing the range never starts a recording', () =>
    withHarness(async (h) => {
      await h.see(MENU, 2);
      await h.see(ENTERING, 3);
      await h.see(RANGE_SELECT, 3);
      await h.see(RANGE_HUD_IN_QUEUE, 10);
      await h.see(RANGE_HUD, 20);
      assert.deepEqual(h.starts, []);
      assert.equal(h.detector.getStatus().state, 'practice_range');
    }));

  it('the queue clock over the range is not a match clock', () => {
    const verdict = classifyOw2HudLines(RANGE_HUD_IN_QUEUE, { state: 'practice_range', practiceCueAgeMs: 10 * 60_000 });
    assert.equal(verdict.classification, 'practice_range');
  });

  for (const [name, frame] of [
    ['GAME FOUND', [line('GAME FOUND', 45, 40), ...RANGE_HUD_IN_QUEUE]],
    ['a map vote whose title was not read', VOTE_ROW],
    ['a hero ban screen', [line('HERO BANS', 45, 8)]],
    ['the line-up screen', VERSUS],
    ['the hero select', [line('ASSEMBLE YOUR TEAM', 40, 8)]],
  ] as Array<[string, OcrHudLine[]]>) {
    it(`leaves the range on ${name}`, () =>
      withHarness(async (h) => {
        await h.see(RANGE_SELECT, 2);
        await h.see(RANGE_HUD_IN_QUEUE, 3);
        await h.see(frame);
        assert.equal(h.starts.length, 1);
      }));
  }

  it('every lobby screen missed: the match objective gets it out of the range', () =>
    withHarness(async (h) => {
      await h.see(RANGE_SELECT, 2);
      await h.see(RANGE_HUD, 2);
      await h.see(MATCH_HUD_READABLE, 2);
      assert.equal(h.starts.length, 1);
    }));

  it('the objective is only readable on every other frame: still leaves the range', () =>
    withClock(async (h, watch) => {
      await watch(RANGE_SELECT, 2);
      await watch(RANGE_HUD, 2);
      await watch(MATCH_HUD_READABLE, 1);
      await watch(MATCH_HUD_ONLY_HP, 1);
      await watch(MATCH_HUD_READABLE, 1);
      assert.equal(h.starts.length, 1);
    }));

  it('every lobby screen missed and only the HP bar readable: "ENTERING GAME" proves another server was loaded', () =>
    withHarness(async (h) => {
      await h.see(RANGE_SELECT, 2);
      await h.see(RANGE_HUD, 5);
      await h.see(ENTERING);
      await h.see(MATCH_HUD_ONLY_HP, 4);
      assert.equal(h.starts.length, 1);
    }));

  // 24-12-2026, 02:40: queued from the range, every lobby screen missed, recording began in round two.
  it('every lobby screen missed, "ENTERING GAME" included: the queue banner that is gone proves it', () =>
    withClock(async (h, watch) => {
      await watch(RANGE_SELECT, 2);
      await watch(RANGE_HUD_IN_QUEUE, 20);
      await watch(MATCH_HUD_ONLY_HP, 10);
      assert.equal(h.starts.length, 1);
    }));

  it('the banner is not read on some frames, or the search is cancelled inside the range: no recording', () =>
    withClock(async (h, watch) => {
      await watch(RANGE_SELECT, 2);
      for (let i = 0; i < 12; i += 1) {
        await watch(RANGE_HUD_IN_QUEUE, 1);
        await watch(RANGE_HUD, 2);
      }
      assert.deepEqual(h.starts, []);
      await watch(RANGE_BOT, 1);
      await watch(RANGE_HUD, 25);
      assert.deepEqual(h.starts, []);
    }));

  it('the words of the queue banner are missed but its clock is read: not a match clock', () =>
    withClock(async (h, watch) => {
      await watch(RANGE_SELECT, 2);
      for (let i = 0; i < 30; i += 1) {
        await watch(RANGE_HUD_IN_QUEUE, 1);
        await watch([...RANGE_HUD, line('1:12', 49, 4)], 2);
      }
      assert.deepEqual(h.starts, []);
    }));

  it('no banner was ever read: the bot names that stay away end the range, a short look at a wall does not', () =>
    withClock(async (h, watch) => {
      await watch(RANGE_SELECT, 2);
      for (let i = 0; i < 6; i += 1) {
        await watch(RANGE_BOT, 1);
        await watch(RANGE_HUD, 1);
      }
      await watch(RANGE_HUD, 25);
      assert.deepEqual(h.starts, [], 'about a minute without bot names');
      await watch(MATCH_HUD_ONLY_HP, 15);
      assert.equal(h.starts.length, 1);
    }));

  it('that guess was wrong, the player is still in the range: stops and is not kept as a match', () => {
    const metas: Array<{ falseStart?: boolean } | undefined> = [];
    return withClock(
      async (h, watch) => {
        await watch(RANGE_SELECT, 2);
        for (let i = 0; i < 6; i += 1) await watch(RANGE_BOT, 1);
        await watch(RANGE_HUD, 60);
        assert.equal(h.starts.length, 1);
        await watch(RANGE_BOT, 3);
        assert.equal(metas.length, 1);
        assert.equal(metas[0]?.falseStart, true);
      },
      { onMatchEnded: async (_reason, meta) => void metas.push(meta) },
    );
  });

  it('the hero-swap hint of a spawn room alone never locks a match out as Practice Range', () =>
    withClock(async (h, watch) => {
      await watch(MENU, 2);
      await watch([line('PRESS H TO CHANGE HERO', 40, 75), line('200 200', 12.8, 83.5)], 3);
      await watch(MATCH_HUD_ONLY_HP, 4);
      assert.equal(h.starts.length, 1);
    }));

  it('range text in the team chat does not end a live match', () =>
    withHarness(async (h) => {
      await h.see([line('ASSEMBLE YOUR TEAM', 40, 8)]);
      await h.see([...MATCH_HUD_READABLE, line('meet me in practice range', 5, 62)], 5);
      assert.deepEqual(h.ends, []);
    }));
});

describe('v9.0.0 match detection: starts', () => {
  it('an FPS overlay at the top does not hide the progress of a Control map', () => {
    const control = [line('0', 41, 9), line('38%', 45, 9), line('0%', 55, 9), line('200 200', 12.8, 83.5), ...OVERLAY];
    const verdict = classifyOw2HudLines(control, { state: 'practice_range', practiceCueAgeMs: 60_000 });
    assert.equal(verdict.classification, 'in_match');
    assert.equal(verdict.strong, true);
  });

  it('a match that only shows its HP bar is recorded after four sightings, not after one', () =>
    withHarness(async (h) => {
      await h.see(MENU, 2);
      await h.see(MATCH_HUD_ONLY_HP, 3);
      assert.equal(h.starts.length, 0);
      await h.see([line('blurred', 50, 50)]); // kill cam in between
      await h.see(MATCH_HUD_ONLY_HP);
      assert.equal(h.starts.length, 1);
    }));

  it('a readable objective starts it on the second frame', () =>
    withHarness(async (h) => {
      await h.see(MATCH_HUD_READABLE);
      assert.equal(h.starts.length, 0);
      await h.see(MATCH_HUD_READABLE);
      assert.equal(h.starts.length, 1);
    }));

  it('the line-up screen starts it with the right map', () =>
    withHarness(async (h) => {
      await h.see(ENTERING);
      await h.see(VERSUS);
      assert.equal(h.starts.length, 1);
      assert.equal(h.starts[0]!.phase, 'pre_match');
      assert.equal(h.starts[0]!.mapName, 'Circuit Royal');
    }));

  it('modes without line-ups start on the map name shown while loading, and only while loading', () =>
    withHarness(async (h) => {
      const mapOnly = [line('NEPAL', 82, 91)];
      await h.see(mapOnly);
      assert.equal(h.starts.length, 0);
      await h.see(ENTERING);
      await h.see(mapOnly);
      assert.equal(h.starts.length, 1);
      assert.equal(h.starts[0]!.mapName, 'Nepal');
    }));

  it('a list of maps in a menu is not a map vote', () => {
    const replays = [
      line('CAREER PROFILE', 10, 5),
      line('ILIOS', 20, 30),
      line("KING'S ROW", 60, 30),
      line('NEPAL', 20, 40),
    ];
    assert.equal(classifyOw2HudLines(replays).classification, 'menu_or_queue');
    const column = [line('ILIOS', 20, 30), line("KING'S ROW", 20, 40), line('NEPAL', 20, 50)];
    assert.notEqual(classifyOw2HudLines(column).classification, 'match_start');
  });

  it('the FPS overlay is neither a match clock nor an objective percentage', () => {
    const overlayTop = [line('GPU 45%', 40, 1), line('45%', 45, 1), line('1:09 AM', 52, 1), line('200 200', 12.8, 83.5)];
    const verdict = classifyOw2HudLines(overlayTop);
    assert.equal(verdict.strong, undefined);
    assert.equal(verdict.weak, true);
    for (const clock of ['23:45', '14:05', '1:09 PM', '01:09:36']) {
      assert.equal(classifyOw2HudLines([line(clock, 50, 2), line('200 200', 12.8, 83.5)]).strong, undefined, clock);
    }
    assert.equal(classifyOw2HudLines([line('4:32', 50, 4), line('200 200', 12.8, 83.5)]).strong, true);
  });

  it('players alive and round banners count as a match', () => {
    assert.equal(classifyOw2HudLines([line('6 VS 6', 91, 4)]).strong, true);
    assert.equal(classifyOw2HudLines([line('ROUND 1 COMPLETE', 22, 50, 14)]).classification, 'in_match');
  });
});

describe('v9.0.0 match detection: ends', () => {
  it('the pause menu does not stop a live match', () =>
    withHarness(async (h) => {
      await h.see([line('ASSEMBLE YOUR TEAM', 40, 8)]);
      await h.see(MATCH_HUD_READABLE, 2);
      const pause = [
        line('RETURN TO GAME', 45, 30),
        line('CAREER PROFILE', 45, 40),
        line('CHALLENGES', 45, 45),
        line('LEAVE GAME', 45, 60),
      ];
      await h.see(pause, 6);
      assert.deepEqual(h.ends, []);
      await h.see(MENU, 2);
      assert.equal(h.ends.length, 1);
    }));

  it('the spawn room ("PRESS H TO CHANGE HERO", clock unreadable) does not stop a live match', () =>
    withHarness(async (h) => {
      await h.see([line('ASSEMBLE YOUR TEAM', 40, 8)]);
      await h.see(MATCH_HUD_READABLE, 2);
      await h.see([line('PRESS H TO CHANGE HERO', 40, 75), line('200 200', 12.8, 83.5)], 6);
      assert.deepEqual(h.ends, []);
    }));
});

// ---- Games that are not set to English ----

describe('v9.0.0 end screen in other languages', () => {
  const words = {
    victory: ['VICTORY!', 'VICTOIRE !', 'SIEG!', '¡VICTORIA!', 'VITÓRIA', 'VITTORIA', 'ZWYCIĘSTWO', 'ПОБЕДА', '勝 利', '승리'],
    defeat: ['DEFEAT', 'DÉFAITE', 'NIEDERLAGE', 'DERROTA', 'SCONFITTA', 'PORAŻKA', 'YENİLGİ', 'ПОРАЖЕНИЕ', '敗北', '패배'],
    draw: ['DRAW', 'ÉGALITÉ', 'UNENTSCHIEDEN', 'EMPATE', 'PAREGGIO', 'REMIS', 'НИЧЬЯ', '무승부'],
  } as const;

  it('reads the result and ends the match', () => {
    for (const [outcome, list] of Object.entries(words)) {
      for (const word of list) {
        const banner = [line(word, 50, 40, 12)];
        assert.equal(readMatchOutcome('overwatch2', banner), outcome, word);
        assert.equal(readMatchOutcome('valorant', banner), outcome, word);
        assert.equal(classifyOw2HudLines(banner).classification, 'match_end', word);
      }
    }
    assert.equal(readMatchOutcome('valorant', [line('SIEG 13-9', 50, 40, 12)]), 'victory');
  });

  it('needs the word alone on a large line', () => {
    for (const text of ['SIEGE', 'SIEGFRIED', 'VICTORIANO', 'не ПОБЕДА', 'REMISE']) {
      assert.equal(readMatchOutcome('overwatch2', [line(text, 50, 40, 12)]), null, text);
    }
    assert.equal(readMatchOutcome('overwatch2', [line('Sieg', 20, 70, 2)]), null);
    assert.notEqual(classifyOw2HudLines([line('SIEGFRIED', 50, 40, 12)]).classification, 'match_end');
  });
});

// ---- OBS launcher ----

function obsFolder(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-obs-'));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function launcher(dir: string, extra: Partial<ObsLauncherDeps> = {}): { svc: ObsLauncherService; launches: string[][] } {
  const launches: string[][] = [];
  const svc = new ObsLauncherService({
    isAutoStartEnabled: () => true,
    isRunning: async () => false,
    findObs: () => 'C:\\obs\\obs64.exe',
    launch: async (_exe, args) => {
      launches.push(args);
      return 'wmi';
    },
    configDir: () => dir,
    ...extra,
  });
  return { svc, launches };
}

describe('v9.0.0 OBS launcher', () => {
  it('clears leftover crash markers and switches the WebSocket on before starting OBS, keeping port and password', async () => {
    const dir = obsFolder({
      '.sentinel/run_16ef8ef1': '',
      '.sentinel/run_5ee64917': '',
      '.sentinel/keep.txt': '',
      'plugin_config/obs-websocket/config.json': JSON.stringify({
        server_enabled: false,
        server_port: 4466,
        auth_required: true,
        server_password: 'pw',
      }),
    });
    try {
      const { svc, launches } = launcher(dir);
      const res = await svc.launchNow();
      assert.equal(res.ok, true);
      assert.deepEqual(launches, [['--minimize-to-tray', '--disable-missing-files-check']]);
      assert.deepEqual(fs.readdirSync(path.join(dir, '.sentinel')), ['keep.txt']);
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'plugin_config/obs-websocket/config.json'), 'utf8'));
      assert.equal(cfg.server_enabled, true);
      assert.equal(cfg.server_port, 4466);
      assert.equal(cfg.auth_required, true);
      assert.equal(cfg.server_password, 'pw');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tries the password of the OBS on this PC when the saved one is out of date', async () => {
    const appData = obsFolder({
      'obs-studio/plugin_config/obs-websocket/config.json': JSON.stringify({ auth_required: true, server_password: 'new' }),
    });
    const before = process.env.APPDATA;
    process.env.APPDATA = appData;
    try {
      const backend = new ObsWebsocketBackend({ wsUrl: 'ws://127.0.0.1:4455', wsPassword: 'old', replaySeconds: 30 });
      const tried: Array<string | undefined> = [];
      (backend as unknown as { connectSocket: (url: string, pw?: string) => Promise<void> }).connectSocket = async (_url, pw) => {
        tried.push(pw);
        throw new Error(pw === 'old' ? 'Authentication failed.' : 'enough for this test');
      };
      await assert.rejects(backend.connect(), /enough/);
      assert.deepEqual(tried, ['old', 'new']);
    } finally {
      process.env.APPDATA = before;
      fs.rmSync(appData, { recursive: true, force: true });
    }
  });

  it('says that the password is wrong instead of "OBS is not running"', async () => {
    const dir = obsFolder({});
    let reason = 'Authentication failed.';
    const primary = {
      onEvent: () => () => undefined,
      connect: async () => {
        throw new Error(reason);
      },
    } as unknown as ConstructorParameters<typeof ResilientBackendProxy>[0]['primary'];
    const proxy = new ResilientBackendProxy({ primary, initialRetryDelayMs: 60_000, maxRetryDelayMs: 60_000 });
    try {
      const { svc } = launcher(dir, { passwordRefused: () => proxy.isPasswordRefused() });
      assert.equal(svc.getStatus().problem, null);
      await proxy.tryReconnectOnce();
      assert.equal(svc.getStatus().problem, 'wrong_password');
      assert.match(svc.getStatus().message ?? '', /password/);
      reason = 'connect ECONNREFUSED 127.0.0.1:4455';
      await proxy.tryReconnectOnce();
      assert.equal(svc.getStatus().problem, null);
    } finally {
      (proxy as unknown as { stopped: boolean; clearReconnectTimer: () => void }).stopped = true;
      (proxy as unknown as { clearReconnectTimer: () => void }).clearReconnectTimer();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears the crash marker of OBS 30 and 31 as well', async () => {
    const dir = obsFolder({ safe_mode: '' });
    try {
      const { svc, launches } = launcher(dir);
      assert.equal((await svc.launchNow()).ok, true);
      assert.equal(launches.length, 1);
      assert.equal(fs.existsSync(path.join(dir, 'safe_mode')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('touches nothing while OBS runs', async () => {
    const dir = obsFolder({ '.sentinel/run_live': '' });
    try {
      const { svc, launches } = launcher(dir, { isRunning: async () => true });
      const res = await svc.launchNow();
      assert.equal(res.ok && res.launched, false);
      assert.equal(launches.length, 0);
      assert.deepEqual(fs.readdirSync(path.join(dir, '.sentinel')), ['run_live']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the crash prompt, Safe Mode and a disabled WebSocket', async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ 'logs/2026-12-23 14-40-00.txt': '14:40:00.1: Crash or unclean shutdown detected\r\n' }, 'crash_prompt'],
      [
        {
          'logs/2026-12-23 14-40-00.txt':
            '14:40:00.1: Crash or unclean shutdown detected\r\n15:05:00.0: [Safe Mode] Safe mode launch selected, loading\r\n',
        },
        'safe_mode',
      ],
      [{ 'logs/2026-12-23 14-40-00.txt': '14:40:00.1: [Safe Mode] Unclean shutdown detected!\r\n' }, 'crash_prompt'],
      [
        {
          'logs/2026-12-23 14-40-00.txt':
            '14:40:00.1: [Safe Mode] Unclean shutdown detected!\r\n14:41:00.0: [Safe Mode] User has launched in Safe Mode.\r\n',
        },
        'safe_mode',
      ],
      [
        {
          'logs/2026-12-23 14-40-00.txt': '14:40:00.1: Command Line Arguments:\r\n14:40:01.0: loaded\r\n',
          'plugin_config/obs-websocket/config.json': JSON.stringify({ server_enabled: false }),
        },
        'ws_disabled',
      ],
    ];
    for (const [files, expected] of cases) {
      const dir = obsFolder(files);
      try {
        const { svc } = launcher(dir, { isRunning: async () => true });
        assert.equal(await svc.diagnose(), expected);
        assert.ok(svc.getStatus().message);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('relaunches with back-off, respects an OBS the player closed, but not when a match is live', async () => {
    let now = 1_000_000;
    const dir = obsFolder({});
    try {
      const { svc, launches } = launcher(dir, { now: () => now });
      const down = { sinceMs: 0, game: 'overwatch2' as const, matchLive: false };
      await svc.ensureRunning(down);
      assert.equal(launches.length, 1);
      now += 6_000;
      await svc.ensureRunning(down);
      assert.equal(launches.length, 1, 'still inside the back-off');
      now += 20_000;
      await svc.ensureRunning(down);
      assert.equal(launches.length, 2);
      svc.noteConnected();
      svc.noteObsExiting();
      now += 60_000;
      await svc.ensureRunning(down);
      assert.equal(launches.length, 2, 'closed on purpose');
      now += 6_000;
      await svc.ensureRunning({ ...down, matchLive: true });
      assert.equal(launches.length, 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- Supervisor ----

interface Sim {
  now: number;
  exp: RecordingExpectation;
  health: RecordHealth | null;
  starts: number;
  stops: string[];
  alerts: string[];
 startOk: boolean;
}

function supervise(extra: Partial<RecordingSupervisorDeps> = {}): { sim: Sim; sup: RecordingSupervisor; step: (ms: number) => Promise<void> } {
  const sim: Sim = {
    now: 1_000_000,
    exp: { kind: 'idle' },
    health: { active: false, paused: false, bytes: null, owned: true },
    starts: 0,
    stops: [],
    alerts: [],
    startOk: true,
  };
  let bytes = 0;
  const start = async (): Promise<{ ok: boolean; error: string | null }> => {
    sim.starts += 1;
    if (!sim.startOk) return { ok: false, error: 'refused' };
    sim.health = { active: true, paused: false, bytes: (bytes += 1), owned: true };
    return { ok: true, error: null };
  };
  const sup = new RecordingSupervisor({
    getExpectation: () => sim.exp,
    getRecordHealth: async () => {
      if (sim.health?.active) sim.health = { ...sim.health, bytes: sim.health.paused ? sim.health.bytes : (bytes += 1) };
      return sim.health;
    },
    startRecording: start,
    startPending: start,
    stopRecording: async (why) => {
      sim.stops.push(why);
      sim.health = { active: false, paused: false, bytes: null, owned: true };
      return true;
    },
    alert: (a) => sim.alerts.push(a.kind),
    now: () => sim.now,
    ...extra,
  });
  return {
    sim,
    sup,
    step: async (ms) => {
      sim.now += ms;
      await sup.check();
    },
  };
}

const LIVE: RecordingExpectation = { kind: 'match', key: 'm1', game: 'overwatch2' };

describe('v9.0.0 recording supervisor', () => {
  it('puts a recording that died during a match back', async () => {
    const { sim, step } = supervise();
    sim.exp = LIVE;
    sim.health = { active: true, paused: false, bytes: 1, owned: true };
    await step(3000);
    sim.health = { active: false, paused: false, bytes: null, owned: true };
    await step(3000);
    assert.equal(sim.starts, 1);
    assert.deepEqual(sim.alerts, ['resumed']);
  });

  it('keeps retrying a refused start and warns the player once at first', async () => {
    const { sim, step } = supervise();
    sim.exp = { kind: 'pending', key: 'p1', game: 'overwatch2' };
    sim.startOk = false;
    for (let i = 0; i < 10; i += 1) await step(3000);
    assert.ok(sim.starts >= 3 && sim.starts < 10, `backs off (${sim.starts})`);
    assert.deepEqual(sim.alerts, ['start_failed']);
    sim.startOk = true;
    await step(30_000);
    assert.equal(sim.health?.active, true);
  });

  it('stops an owned recording without a match, never a foreign one', async () => {
    const a = supervise();
    a.sim.health = { active: true, paused: false, bytes: 1, owned: true };
    await a.step(3000);
    assert.deepEqual(a.sim.stops, [], 'one check may be a hand-over');
    await a.step(3000);
    assert.deepEqual(a.sim.stops, ['stray']);

    const b = supervise();
    b.sim.health = { active: true, paused: false, bytes: 1, owned: false };
    for (let i = 0; i < 5; i += 1) await b.step(3000);
    assert.deepEqual(b.sim.stops, []);
  });

  it('goes on recording however often OBS stops it, with growing pauses', async () => {
    const { sim, sup, step } = supervise();
    sim.exp = LIVE;
    sim.health = { active: true, paused: false, bytes: 1, owned: true };
    await step(3000);
    const off = { active: false, paused: false, bytes: null, owned: true };
    sim.health = off;
    sup.noteUnexpectedStop();
    await step(100);
    assert.equal(sim.starts, 1);
    await step(12_000);
    sim.health = off;
    sup.noteUnexpectedStop();
    await step(100);
    assert.equal(sim.starts, 1, 'not at once');
    await step(3000);
    assert.equal(sim.starts, 2, 'the match is still live');
    assert.deepEqual(sim.alerts, ['resumed', 'keeps_stopping']);
  });

  it('asks for OBS while a game is open, before any match', async () => {
    const asked: boolean[] = [];
    const { sim, step } = supervise({ onObsUnreachable: (i) => asked.push(i.matchLive) });
    sim.exp = { kind: 'idle', needsObsFor: 'overwatch2' };
    sim.health = null;
    await step(3000);
    assert.deepEqual(asked, [false]);
    await step(50_000);
    assert.deepEqual(sim.alerts, ['obs_offline']);
  });
});
