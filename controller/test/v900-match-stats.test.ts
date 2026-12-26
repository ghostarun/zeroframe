/**
 * v9.0.0 offline match stats. Fixtures are the real OCR output, HUD-portrait thumbnails and native
 * scoreboard crops of a calibrated 1080p Ilios match (other players' gamertags replaced).
 * No FFmpeg or OCR runs here, except in the last suite: it re-reads the source MKV when that file is on
 * this machine (`ZF_V900_MKV` overrides the path) and is skipped everywhere else.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ZeroFrameDB } from '../src/db.js';
import { persistExtractedMatchMetadata } from '../src/games/metadataExtractor.js';
import { AnalysisSchedulerService, type AnalysisSchedulerOptions } from '../src/services/analysisScheduler.js';
import type { AudioEmotionScannerService } from '../src/services/audioEmotionScanner.js';
import {
  agreeScoreboardReadings,
  analyzeMatchEvidence,
  detectMatchBounds,
  extractMatchStats,
  findLocalPlayerName,
  isSupportedAspect,
  parseChatSwaps,
  parseLocalSubtitleHero,
  parseMatchClockSec,
  pickHighlightedRow,
  readOw2Board,
  readValorantBoard,
  selectBoardTimestamps,
  type ExtractMatchStatsResult,
  type MatchEvidence,
  type Ow2BoardCapture,
  type StatsOcrFrame,
  type ValorantBoardCapture,
} from '../src/services/matchStatsExtractor.js';
import type { OcrHudLine } from '../src/services/matchDetector.js';
import type { ScannerBridgeService } from '../src/services/scannerBridge.js';
import { SseHub } from '../src/services/sse.js';
import { tailHeroWriteBack } from '../src/services/vodTailScanner.js';
import type { MatchStats } from '../src/types.js';

const controllerRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixtureDir = path.join(controllerRoot, 'test', 'fixtures', 'v900');
const load = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(fixtureDir, name), 'utf8')) as T;

type PackedLine = [number, number, number, string];
const unpack = (lines: PackedLine[]): OcrHudLine[] => lines.map(([xPct, yPct, hPct, text]) => ({ xPct, yPct, hPct, text }));
const frameList = (name: string): StatsOcrFrame[] =>
  load<Array<[number, PackedLine[]]>>(name).map(([timestampSec, lines]) => ({ timestampSec, lines: unpack(lines) }));

type PackedBoard = { timestampSec: number; rowBlue: number[] } & Record<
  'headerLines' | 'rowLines' | 'cardLines' | 'timeLines',
  PackedLine[]
>;

const CLIP_SEC = 834;
const triage = new Map(frameList('ilios-triage-ocr.json').map((f) => [f.timestampSec, f.lines]));
const frames: StatsOcrFrame[] = Array.from({ length: CLIP_SEC / 2 }, (_, i) => ({
  timestampSec: i * 2,
  lines: triage.get(i * 2) ?? [],
}));
const boards: Ow2BoardCapture[] = load<PackedBoard[]>('ilios-boards.json').map((b) => ({
  timestampSec: b.timestampSec,
  rowCenter: pickHighlightedRow(b.rowBlue, 20) === null ? null : 286,
  headerLines: unpack(b.headerLines),
  rowLines: unpack(b.rowLines),
  cardLines: unpack(b.cardLines),
  timeLines: unpack(b.timeLines),
}));
const evidence: MatchEvidence = {
  aspectSupported: true,
  durationSec: CLIP_SEC,
  stepSec: 2,
  frames,
  portraits: load<Array<[number, string]>>('ilios-portraits.json').map(([timestampSec, b64]) => ({
    timestampSec,
    rgb: Buffer.from(b64, 'base64'),
  })),
  chat: frameList('ilios-chat-ocr.json'),
  boards,
  valorantBoards: [],
};
const analysis = analyzeMatchEvidence('overwatch2', evidence);

describe('v9.0.0 match stats — calibrated Ilios match', () => {
  it('finds map, result and the true match bounds', () => {
    assert.equal(analysis.mapName, 'Ilios');
    assert.equal(analysis.result, 'defeat');
    const { trueMatchStartSec, trueMatchEndSec } = analysis.stats;
    assert.ok(trueMatchStartSec !== null && trueMatchStartSec >= 0 && trueMatchStartSec <= 2);
    assert.ok(Math.abs(trueMatchEndSec! - 824) <= 3);
    assert.ok(Math.abs(analysis.gameplayDurationSec! - 824) <= 4);
  });

  it("matches OW2's own hero bar using only the local player's signals", () => {
    const played = analysis.stats.heroesPlayed;
    assert.deepEqual(played.map((h) => h.hero), ['Mizuki', 'Illari', 'Juno']);
    const bar = [39.4, 36.6, 24.1];
    played.forEach((h, i) => {
      assert.ok(Math.abs(h.pct - bar[i]!) <= 4, `${h.hero} ${h.pct}% vs ${bar[i]}%`);
      assert.equal(h.role, 'Support');
    });
    assert.ok(Math.abs(played.reduce((a, h) => a + h.pct, 0) - 100) < 0.01);
    assert.ok(Math.abs(played.reduce((a, h) => a + h.durationSec, 0) - 700) <= 2);
  });

  it('identifies the local name and reads their swap lines, ignoring teammates', () => {
    assert.equal(findLocalPlayerName('overwatch2', frames), 'GOTTARUN');
    const swaps = parseChatSwaps('overwatch2', evidence.chat, 'GOTTARUN');
    assert.deepEqual(
      swaps.map((s) => [s.from, s.to]),
      [['Mizuki', 'Doctrine'], ['Doctrine', 'Illari'], ['Illari', 'Juno']],
    );
  });

  it("only reads the local player's subtitle", () => {
    const sub = (line: string) => parseLocalSubtitleHero('overwatch2', line, 'GOTTARUN');
    assert.equal(sub('"(OOTTARUN (MIZUKI)) III my own fate.'), 'Mizuki');
    assert.equal(sub('P2tCOTTARUN OLLARI)) (gasps)'), 'Illari');
    assert.equal(sub('[GOTTARUN (JUNO)] (gasps)'), 'Juno');
    assert.equal(sub('[MATEKAN (ANA)] over for healing.'), null);
    assert.equal(sub('[MATEKIT (KIRIKO)] Sup, GOTTARUN (gasps)'), null);
  });

  it('agrees the final board and rejects the single-frame 3,130 → 30 glitch', () => {
    const glitch = boards.find((b) => b.timestampSec === 354)!;
    assert.equal(readOw2Board(glitch)?.dmg, 30);
    assert.deepEqual(analysis.stats.playerStats, { e: 15, a: 8, d: 10, dmg: 8427, h: 8501, mit: 440 });

    const read = (dmg: number[]) =>
      agreeScoreboardReadings(dmg.map((v, i) => ({ timestampSec: i, values: { dmg: v } })), ['dmg'])?.dmg;
    assert.equal(read([3130, 3130, 30]), 3130);
    assert.equal(read([3130, 3130, 30, 30]), 3130, 'cumulative stats never fall');
    assert.equal(read([8427]), undefined, 'one frame is never enough');
  });

  it('re-reads boards natively at least twice, including the unlabeled final board', () => {
    const times = selectBoardTimestamps('overwatch2', frames);
    assert.ok(times.filter((t) => t >= 826).length >= 2);
    assert.ok(times.includes(354));
  });

  it('takes the match clock from MATCH TIME (with split digits) or the final board timer', () => {
    assert.equal(parseMatchClockSec('MATCH TIME: 1 1:40'), 700);
    assert.equal(parseMatchClockSec('MATCH TIME: 11:40'), 700);
    assert.equal(parseMatchClockSec('TIME TO ATTACK'), null);
    assert.equal(analysis.stats.matchClockSec, 700);
  });

  it('starts at the first live HUD when the clip began mid-match', () => {
    const late = frames.filter((f) => f.timestampSec >= 100).map((f) => ({ ...f, timestampSec: f.timestampSec - 100 }));
    const bounds = detectMatchBounds('overwatch2', late);
    assert.ok(bounds.trueStartSec! <= 6);
    assert.equal(bounds.trueEndSec, 724);
  });

  it('returns no layout-dependent stats for non-16:9 footage', () => {
    assert.equal(isSupportedAspect(1920, 1080), true);
    assert.equal(isSupportedAspect(2560, 1080), false);
    const wide = analyzeMatchEvidence('overwatch2', { ...evidence, aspectSupported: false });
    assert.equal(wide.stats.playerStats, null);
    assert.deepEqual(wide.stats.heroesPlayed, []);
    assert.equal(wide.result, 'defeat');
  });

  it('VALORANT: agent from the log watcher, K/D/A from the highlighted row, dropped digits stay empty', () => {
    const valorantBoards = load<Array<{ timestampSec: number; yellowCounts: number[]; tableLines: PackedLine[] }>>(
      'valorant-tab.json',
    ).map((b): ValorantBoardCapture => ({ ...b, tableLines: unpack(b.tableLines) }));
    assert.deepEqual(readValorantBoard(valorantBoards[0]!), { d: 11 });
    const run = (list: ValorantBoardCapture[], heroOrAgent: string | null) =>
      analyzeMatchEvidence(
        'valorant',
        { ...evidence, frames: [], portraits: [], chat: [], boards: [], valorantBoards: list },
        { heroOrAgent },
      ).stats;
    const agreed = run([valorantBoards[0]!, valorantBoards[0]!], 'Omen');
    assert.deepEqual(agreed.playerStats, { k: null, d: 11, a: null, acs: null });
    assert.equal(agreed.heroesPlayed[0]?.hero, 'Omen');
    assert.equal(run(valorantBoards, null).playerStats, null);
    assert.deepEqual(run(valorantBoards, null).heroesPlayed, []);
  });
});

describe('v9.0.0 match stats — pipeline', () => {
  const tempDirs: string[] = [];
  after(() => {
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  const stats = (): MatchStats => ({
    version: 'ms-1',
    preMatchStartSec: 0,
    trueMatchStartSec: 40,
    trueMatchEndSec: 350,
    matchClockSec: 300,
    heroesPlayed: [],
    playerStats: null,
  });
  const completed = (): ExtractMatchStatsResult => ({
    status: 'COMPLETED',
    detail: 'fake',
    stats: stats(),
    gameplayDurationSec: 310,
    mapName: 'Ilios',
    result: 'defeat',
    localName: null,
  });

  function setup(overrides: Partial<AnalysisSchedulerOptions> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-stats-'));
    tempDirs.push(dir);
    const db = new ZeroFrameDB(':memory:');
    const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
    const file = path.join(dir, 'match.mkv');
    fs.writeFileSync(file, 'x');
    const clip = db.createClip({
      match_id: match.id,
      title: 'Match',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: file,
      duration_sec: 400,
      size_bytes: 1,
    });
    db.createMarker({ clip_id: clip.id, match_id: match.id, timestamp_sec: 45, kind: 'round_start', label: 'Start', source: 'ow2_event_ocr', review_state: 'accepted' });
    db.createMarker({ clip_id: clip.id, match_id: match.id, timestamp_sec: 350, kind: 'victory', label: 'Victory', source: 'ow2_event_ocr' });
    db.createMarker({ clip_id: clip.id, match_id: match.id, timestamp_sec: 355, kind: 'potg', label: 'Play of the Game', source: 'ow2_event_ocr' });
    const order: string[] = [];
    const trims: Array<{ startSec: number; endSec: number }> = [];
    const scheduler = new AnalysisSchedulerService({
      db,
      sse: new SseHub(),
      scanner: { scanClip: async () => ({ status: 'COMPLETED', markersAdded: 0 }) } as unknown as ScannerBridgeService,
      audioScanner: { scanClipAudio: async () => ({ markers: [] }) } as unknown as AudioEmotionScannerService,
      ocrWorkerScriptPath: path.join(dir, 'missing.ps1'),
      isGameActive: () => false,
      isRecordingActive: () => false,
      isFinalizing: () => false,
      stitcher: async () => ({ stitched: false, reason: 'single' }),
      statsExtractor: async () => {
        order.push('stats');
        return completed();
      },
      statsBackfillDelayMs: 60_000,
      trimmer: async (opts) => {
        order.push('trim');
        trims.push({ startSec: opts.startSec, endSec: opts.endSec });
        return { trimmed: true, clipId: clip.id, startSec: opts.startSec, endSec: opts.endSec };
      },
      ...overrides,
    });
    return { db, match, scheduler, order, trims };
  }

  async function finish(db: ZeroFrameDB, jobId: string, statuses = ['completed', 'failed']): Promise<string> {
    for (let i = 0; i < 100; i += 1) {
      const status = db.getAnalysisJob(jobId)!.status;
      if (statuses.includes(status)) return status;
      await new Promise((r) => setTimeout(r, 10));
    }
    return db.getAnalysisJob(jobId)!.status;
  }

  it('runs stats before trim and keeps the recorded pre-match when includePreMatch is on', async () => {
    const t = setup();
    try {
      assert.equal(await finish(t.db, t.scheduler.enqueueMatchAnalysis(t.match.id, { kind: 'ow2_killfeed' }).id), 'completed');
      assert.deepEqual(t.order, ['stats', 'trim']);
      assert.deepEqual(t.trims, [{ startSec: 0, endSec: 378 }]);
      const saved = t.db.getMatch(t.match.id)!;
      assert.equal(saved.matchStats?.trueMatchStartSec, 40);
      assert.equal(saved.gameplayDurationSec, 310);
      assert.equal(saved.map_name, 'Ilios');
    } finally {
      t.scheduler.dispose();
      t.db.close();
    }
  });

  it('shifts timestamps by -trimStart when the front is trimmed, including already stored stats', async () => {
    const t = setup();
    try {
      t.db.updateSettings({ includePreMatch: false });
      await finish(t.db, t.scheduler.enqueueMatchAnalysis(t.match.id, { kind: 'ow2_killfeed' }).id);
      assert.deepEqual(t.trims[0], { startSec: 35, endSec: 378 });
      let saved = t.db.getMatch(t.match.id)!.matchStats!;
      assert.deepEqual(
        [saved.preMatchStartSec, saved.trueMatchStartSec, saved.trueMatchEndSec],
        [0, 5, 315],
      );
      // Second pass: stats are current (not re-extracted) but another trim must still re-base them.
      t.order.length = 0;
      await finish(t.db, t.scheduler.enqueueMatchAnalysis(t.match.id, { kind: 'ow2_killfeed' }).id);
      assert.deepEqual(t.order, ['trim']);
      saved = t.db.getMatch(t.match.id)!.matchStats!;
      assert.deepEqual([saved.trueMatchStartSec, saved.trueMatchEndSec], [0, 280]);
    } finally {
      t.scheduler.dispose();
      t.db.close();
    }
  });

  it('writes nothing and does not trim when a game starts mid-extraction', async () => {
    let scheduler: AnalysisSchedulerService | null = null;
    let sawAbort = false;
    const t = setup({
      statsExtractor: async (opts) => {
        scheduler!.onGameActiveChanged(true);
        sawAbort = Boolean(opts.signal?.aborted);
        return completed();
      },
    });
    scheduler = t.scheduler;
    try {
      const job = t.scheduler.enqueueMatchAnalysis(t.match.id, { kind: 'ow2_killfeed' });
      await finish(t.db, job.id, ['deferred_game_active']);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(sawAbort, true);
      assert.deepEqual(t.trims, []);
      const saved = t.db.getMatch(t.match.id)!;
      assert.equal(saved.matchStats, null);
      assert.equal(saved.gameplayDurationSec, null);
      assert.equal(saved.map_name, null);
      assert.equal(t.db.listMatchesNeedingStats('ms-1').length, 1);
    } finally {
      t.scheduler.dispose();
      t.db.close();
    }
  });

  it('a re-run that no longer sees the post-match screens keeps the stored values', async () => {
    const poorer = completed() as Extract<ExtractMatchStatsResult, { status: 'COMPLETED' }>;
    poorer.stats = { ...poorer.stats, trueMatchEndSec: null, matchClockSec: null };
    poorer.gameplayDurationSec = null;
    const t = setup({ statsExtractor: async () => poorer });
    try {
      const kept = {
        ...stats(),
        heroesPlayed: [{ hero: 'Juno', durationSec: 300, pct: 100 }],
        playerStats: { e: 15, dmg: 8427 },
      };
      t.db.updateMatchStats(t.match.id, kept, 310);
      await finish(t.db, t.scheduler.enqueueMatchAnalysis(t.match.id, { kind: 'match_stats' }).id);
      const saved = t.db.getMatch(t.match.id)!;
      assert.equal(saved.matchStats?.trueMatchEndSec, 350);
      assert.equal(saved.matchStats?.matchClockSec, 300);
      assert.deepEqual(saved.matchStats?.playerStats, kept.playerStats);
      assert.equal(saved.matchStats?.heroesPlayed[0]?.hero, 'Juno');
      assert.equal(saved.gameplayDurationSec, 310);
    } finally {
      t.scheduler.dispose();
      t.db.close();
    }
  });

  it('leaves the recording untrimmed when the stats pass fails', async () => {
    const t = setup({ statsExtractor: async () => ({ status: 'FAILED', detail: 'ocr died' }) });
    try {
      assert.equal(await finish(t.db, t.scheduler.enqueueMatchAnalysis(t.match.id, { kind: 'ow2_killfeed' }).id), 'completed');
      assert.deepEqual(t.trims, []);
      assert.equal(t.db.getMatch(t.match.id)!.matchStats, null);
    } finally {
      t.scheduler.dispose();
      t.db.close();
    }
  });

  it('backfills matches missing stats one at a time while idle, never retrying in a loop', async () => {
    const t = setup({ statsExtractor: async () => ({ status: 'SKIPPED', detail: 'unreadable' }) });
    try {
      const job = t.scheduler.enqueueStatsBackfill();
      assert.equal(job?.kind, 'match_stats');
      assert.equal(await finish(t.db, job!.id), 'completed');
      assert.equal(t.scheduler.enqueueStatsBackfill(), null);
      assert.deepEqual(t.trims, []);
    } finally {
      t.scheduler.dispose();
      t.db.close();
    }
  });

  it('never writes an OW2 hero from tail-scan text', () => {
    assert.equal(tailHeroWriteBack('overwatch2', 'Ana'), null);
    assert.equal(tailHeroWriteBack('valorant', 'Jett'), 'Jett');
    const db = new ZeroFrameDB(':memory:');
    const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
    persistExtractedMatchMetadata(db, match.id, { heroOrAgent: tailHeroWriteBack('overwatch2', 'Ana') });
    assert.equal(db.getMatch(match.id)!.heroOrAgent, null);
    db.close();
    const source = fs.readFileSync(path.join(controllerRoot, 'src', 'services', 'vodTailScanner.ts'), 'utf8');
    assert.match(source, /persistExtractedMatchMetadata\(db, clip\.match_id, \{\s*heroOrAgent: tailHero,/);
  });
});

const realMkv =
  process.env.ZF_V900_MKV ??
  'F:\\CLIPS\\Zeroframe\\Overwatch 2\\2026-12-22_05-20-07_Overwatch_2_Match_full_trimmed.mkv';
const ocrWorker = path.resolve(controllerRoot, '..', 'scripts', 'ow2-ocr-worker.ps1');
const skipReal = process.platform !== 'win32' || !fs.existsSync(realMkv) ? 'calibration MKV not present' : false;

describe('v9.0.0 match stats — real recording', { skip: skipReal }, () => {
  const run = (signal?: AbortSignal) =>
    extractMatchStats({
      game: 'overwatch2',
      filePath: realMkv,
      ocrWorkerScriptPath: ocrWorker,
      isGameActive: () => false,
      signal,
    });
  const tempDirs = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('zf_stats_')).length;

  it('aborts mid-decode with no result and no temp files left behind', { timeout: 60_000 }, async () => {
    const before = tempDirs();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      assert.equal((await run(controller.signal)).status, 'ABORTED');
    } finally {
      clearTimeout(timer);
    }
    assert.equal(tempDirs(), before);
  });

  it('extracts the calibrated values end to end', { timeout: 600_000 }, async () => {
    const res = await run();
    assert.equal(res.status, 'COMPLETED', res.detail);
    if (res.status !== 'COMPLETED') return;
    assert.equal(res.mapName, 'Ilios');
    assert.equal(res.result, 'defeat');
    assert.ok(res.stats.trueMatchStartSec !== null && res.stats.trueMatchStartSec <= 2);
    assert.ok(Math.abs(res.stats.trueMatchEndSec! - 824) <= 3);
    assert.equal(res.stats.matchClockSec, 700);
    assert.deepEqual(res.stats.heroesPlayed.map((h) => h.hero), ['Mizuki', 'Illari', 'Juno']);
    [39.4, 36.6, 24.1].forEach((pct, i) => assert.ok(Math.abs(res.stats.heroesPlayed[i]!.pct - pct) <= 4));
    assert.deepEqual(res.stats.playerStats, { e: 15, a: 8, d: 10, dmg: 8427, h: 8501, mit: 440 });
  });
});
