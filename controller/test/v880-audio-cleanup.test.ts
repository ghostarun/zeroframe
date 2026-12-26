import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildCleanedMicStemFfmpegArgs,
  buildMicCleanupFilterChain,
  computeAudioCleanupCacheKey,
  resolveAudioMixPreset,
  type MicCleanupOptions,
} from '../src/services/audioCleanup.js';
import { buildCleanedMicCacheFileName } from '../src/routes/media.js';
import { buildFfmpegExportArgs } from '../src/services/exporter.js';

const ALL_ON: MicCleanupOptions = { windCut90Hz: true, fanDenoise: true, noiseGate: true, normalize: true };
const EXPECTED_CHAIN = [
  'highpass=f=90',
  'afftdn=nf=-25',
  'agate=threshold=-36dB:ratio=3:attack=8:release=180',
  'loudnorm=I=-16:TP=-1.5:LRA=11',
  'aresample=48000',
];

describe('v8.8.0 Non-Destructive Audio Cleanup Engine', () => {
  it('builds the exact deterministic filter order and an empty chain when everything is off', () => {
    assert.deepEqual(buildMicCleanupFilterChain(ALL_ON), EXPECTED_CHAIN);
    assert.deepEqual(buildMicCleanupFilterChain({}), []);
    assert.deepEqual(
      buildMicCleanupFilterChain({ windCut90Hz: false, fanDenoise: false, noiseGate: false, normalize: false }),
      [],
    );
    assert.deepEqual(buildMicCleanupFilterChain(undefined), []);
    // Order is fixed regardless of object key order; aresample appended once when any filter is active
    assert.deepEqual(buildMicCleanupFilterChain({ normalize: true, windCut90Hz: true }), [
      'highpass=f=90',
      'loudnorm=I=-16:TP=-1.5:LRA=11',
      'aresample=48000',
    ]);
    assert.deepEqual(buildMicCleanupFilterChain({ noiseGate: true }), [
      'agate=threshold=-36dB:ratio=3:attack=8:release=180',
      'aresample=48000',
    ]);
  });

  it('maps all three mix presets', () => {
    const off = { enabled: false, gainDb: 0 };
    const on = { enabled: true, gainDb: 0 };
    assert.deepEqual(resolveAudioMixPreset('gameplay_only'), { id: 'gameplay_only', game: on, discord: off, mic: off });
    assert.deepEqual(resolveAudioMixPreset('game_and_mic'), { id: 'game_and_mic', game: on, discord: off, mic: on });
    assert.deepEqual(resolveAudioMixPreset('full_squad'), { id: 'full_squad', game: on, discord: on, mic: on });
  });

  it('changes the cache key whenever any toggle flips', () => {
    const keys = new Set<string>();
    keys.add(computeAudioCleanupCacheKey({}));
    for (const k of ['windCut90Hz', 'fanDenoise', 'noiseGate', 'normalize'] as const) {
      keys.add(computeAudioCleanupCacheKey({ [k]: true }));
      const allButOne = { ...ALL_ON, [k]: false };
      assert.notEqual(computeAudioCleanupCacheKey(allButOne), computeAudioCleanupCacheKey(ALL_ON));
      keys.add(computeAudioCleanupCacheKey(allButOne));
    }
    keys.add(computeAudioCleanupCacheKey(ALL_ON));
    assert.equal(keys.size, 10);
    assert.equal(computeAudioCleanupCacheKey({ windCut90Hz: true }), computeAudioCleanupCacheKey({ windCut90Hz: true, fanDenoise: false }));
  });

  it('keys cleaned audition cache files by clip id + media revision + cleanup key', () => {
    const a = buildCleanedMicCacheFileName({ id: 'clip1', media_revision: 1 }, ALL_ON);
    const b = buildCleanedMicCacheFileName({ id: 'clip1', media_revision: 2 }, ALL_ON);
    const c = buildCleanedMicCacheFileName({ id: 'clip1', media_revision: 1 }, { windCut90Hz: true });
    assert.equal(new Set([a, b, c]).size, 3);
    assert.ok(a.includes('clip1') && a.includes('_r1_') && a.includes(computeAudioCleanupCacheKey(ALL_ON)));
  });

  it('audition stem args apply the identical chain to Track 4 and only read the source', () => {
    const args = buildCleanedMicStemFfmpegArgs('in.mkv', 'out.m4a', ALL_ON);
    assert.equal(args[args.indexOf('-map') + 1], '0:a:3');
    assert.equal(args[args.indexOf('-af') + 1], EXPECTED_CHAIN.join(','));
    assert.equal(args[args.indexOf('-i') + 1], 'in.mkv');
    assert.equal(args[args.length - 1], 'out.m4a');
  });

  describe('exporter integration', () => {
    const customMix = {
      mode: 'custom' as const,
      tracks: {
        game: { enabled: true, gain: 1 },
        discord: { enabled: true, gain: 1 },
        mic: { enabled: true, gain: 1 },
      },
    };

    it('injects the exact cleanup chain on 0:a:3 before volume + amix, without modifying the source', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v880-'));
      const src = path.join(dir, 'clip.mkv');
      fs.writeFileSync(src, Buffer.from('fake-media-bytes'));
      const before = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
      try {
        const args = buildFfmpegExportArgs({
          inputPath: src,
          outputPath: path.join(dir, 'out.mp4'),
          preset: 'exact_trim',
          audioMix: customMix,
          audioTrackCount: 4,
          micCleanup: ALL_ON,
          hwEncoder: 'cpu',
        });
        const graph = args[args.indexOf('-filter_complex') + 1];
        const micChain = `[0:a:3]${EXPECTED_CHAIN.join(',')},volume=1.00[a_mic]`;
        assert.ok(graph.includes(micChain), graph);
        assert.ok(graph.indexOf(micChain) < graph.indexOf('amix=inputs=3'), graph);
        assert.ok(graph.includes('[0:a:1]volume=1.00[a_game]'));
        assert.ok(graph.includes('[0:a:2]volume=1.00[a_discord]'));
        // Game/Discord are never cleaned
        assert.equal(graph.split('highpass=f=90').length - 1, 1);
        // Source is only ever an input, never an output
        assert.equal(args[args.length - 1], path.join(dir, 'out.mp4'));
        assert.equal(args.filter((a) => a === src).length, 1);
        const after = crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex');
        assert.equal(after, before);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('fast_trim + cleanup keeps exact video stream copy and re-encodes only audio', () => {
      const args = buildFfmpegExportArgs({
        inputPath: 'in.mkv',
        outputPath: 'out.mp4',
        preset: 'fast_trim',
        startSec: 2,
        endSec: 12,
        audioMix: { mode: 'passthrough_track1' },
        audioTrackCount: 4,
        micCleanup: { fanDenoise: true },
        audioPreset: 'game_and_mic',
      });
      assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
      assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
      assert.ok(!args.includes('-vf'));
      const graph = args[args.indexOf('-filter_complex') + 1];
      assert.ok(graph.includes('[0:a:3]afftdn=nf=-25,aresample=48000,volume=1.00[a_mic]'), graph);
      assert.ok(!graph.includes('[0:a:2]'), 'game_and_mic must mute Discord');
      assert.ok(graph.includes('amix=inputs=2'), graph);
      assert.deepEqual(args.slice(args.indexOf('-map'), args.indexOf('-map') + 2), ['-map', '0:v:0']);
    });

    it('applies gameplay_only preset (Game only) and leaves legacy fast_trim stream copy untouched', () => {
      const presetArgs = buildFfmpegExportArgs({
        inputPath: 'in.mkv',
        outputPath: 'out.mp4',
        preset: 'exact_trim',
        audioMix: { mode: 'passthrough_track1' },
        audioTrackCount: 4,
        audioPreset: 'gameplay_only',
        hwEncoder: 'cpu',
      });
      const graph = presetArgs[presetArgs.indexOf('-filter_complex') + 1];
      assert.equal(graph, '[0:a:1]volume=1.00[a_game]');
      assert.ok(presetArgs.includes('[a_game]'));

      const legacy = buildFfmpegExportArgs({
        inputPath: 'in.mkv',
        outputPath: 'out.mp4',
        preset: 'fast_trim',
        audioMix: { mode: 'passthrough_track1' },
        audioTrackCount: 4,
      });
      assert.ok(!legacy.includes('-filter_complex'));
      assert.deepEqual(legacy.slice(legacy.indexOf('-c'), legacy.indexOf('-c') + 4), ['-c', 'copy', '-map', '0']);
    });

    it('ignores cleanup when no filter is active or Track 4 is absent', () => {
      const noop = buildFfmpegExportArgs({
        inputPath: 'in.mkv',
        outputPath: 'out.mp4',
        preset: 'exact_trim',
        audioMix: customMix,
        audioTrackCount: 4,
        micCleanup: {},
        hwEncoder: 'cpu',
      });
      assert.ok(!noop[noop.indexOf('-filter_complex') + 1].includes('aresample'));
      const fewTracks = buildFfmpegExportArgs({
        inputPath: 'in.mkv',
        outputPath: 'out.mp4',
        preset: 'exact_trim',
        audioMix: customMix,
        audioTrackCount: 2,
        micCleanup: ALL_ON,
        hwEncoder: 'cpu',
      });
      assert.ok(!fewTracks.join(' ').includes('highpass'));
    });
  });
});
