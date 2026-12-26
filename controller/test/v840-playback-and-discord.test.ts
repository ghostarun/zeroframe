import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import { ZeroFrameDB } from '../src/db.js';
import type { ControllerContext } from '../src/context.js';
import {
  buildRemuxCacheFileName,
  computeRemuxTimeoutMs,
  createMediaRouter,
} from '../src/routes/media.js';
import {
  computeDiscordMaxBytes,
  computeDiscordRetryBitrateKbps,
  evaluateDiscordSizeLimit,
  rewriteFfmpegVideoBitrateArgs,
} from '../src/services/exporter.js';

const MB = 1024 * 1024;
const GB = 1024 * MB;

describe('v8.4.0 Playback Remux Scaling & Revision Cache Key', () => {
  it('scales remux timeout above 120s for multi-GB files and caps at 900s', () => {
    // Small / medium files stay at the 120s floor
    assert.equal(computeRemuxTimeoutMs(0), 120_000);
    assert.equal(computeRemuxTimeoutMs(50 * MB), 120_000);
    assert.equal(computeRemuxTimeoutMs(600 * MB), 120_000);

    // 1 GB (~1024 MB) => ceil(1024 / 5) * 1000 = 205_000 ms (> 120s)
    const oneGbMs = computeRemuxTimeoutMs(1 * GB);
    assert.equal(oneGbMs, 205_000);
    assert.ok(oneGbMs > 120_000);

    // 3 GB (~3072 MB) => ceil(3072 / 5) * 1000 = 615_000 ms
    assert.equal(computeRemuxTimeoutMs(3 * GB), 615_000);

    // 10 GB caps cleanly at 900_000 ms (15 min)
    assert.equal(computeRemuxTimeoutMs(10 * GB), 900_000);
    assert.equal(computeRemuxTimeoutMs(50 * GB), 900_000);
  });

  it('keys remux cache files by clip.id, media_revision, and byte size to prevent collisions', () => {
    const keyA = buildRemuxCacheFileName({ id: 'clip_alpha', media_revision: 1 }, 123_456);
    const keyB = buildRemuxCacheFileName({ id: 'clip_beta', media_revision: 1 }, 123_456);
    assert.equal(keyA, 'clip_alpha_r1_123456.mp4');
    assert.equal(keyB, 'clip_beta_r1_123456.mp4');
    assert.notEqual(keyA, keyB);

    // Default revision to 1 when omitted or null
    assert.equal(buildRemuxCacheFileName({ id: 'clip_alpha' }, 123_456), 'clip_alpha_r1_123456.mp4');
    assert.equal(
      buildRemuxCacheFileName({ id: 'clip_alpha', media_revision: null }, 123_456),
      'clip_alpha_r1_123456.mp4',
    );

    // Revision bump changes the cache key even when size matches
    const keyARev2 = buildRemuxCacheFileName({ id: 'clip_alpha', media_revision: 2 }, 123_456);
    assert.equal(keyARev2, 'clip_alpha_r2_123456.mp4');
    assert.notEqual(keyA, keyARev2);

    // Unsafe characters in clip ID are sanitized safely
    assert.equal(
      buildRemuxCacheFileName({ id: 'clip/bad:id*', media_revision: 3 }, 999),
      'clip_bad_id__r3_999.mp4',
    );
  });
});

describe('v8.4.0 Discord Export Strict Byte-Limit Enforcement', () => {
  it('computes safe 96% byte ceiling and approves outputs within limit', () => {
    const max10 = computeDiscordMaxBytes(10);
    assert.equal(max10, Math.floor(10 * 1024 * 1024 * 0.96));

    const max25 = computeDiscordMaxBytes(25);
    assert.equal(max25, Math.floor(25 * 1024 * 1024 * 0.96));

    const okExact = evaluateDiscordSizeLimit({
      targetSizeMb: 10,
      actualBytes: max10,
      videoBitrateKbps: 2000,
    });
    assert.equal(okExact.action, 'ok');
    assert.equal(okExact.maxBytes, max10);

    const noTarget = evaluateDiscordSizeLimit({
      targetSizeMb: null,
      actualBytes: 500 * MB,
      videoBitrateKbps: 8000,
    });
    assert.equal(noTarget.action, 'ok');
  });

  it('triggers a single proportionally reduced bitrate retry when oversized and floors at 250 kbps', () => {
    const maxBytes = computeDiscordMaxBytes(10);
    const actualBytes = Math.floor(maxBytes * 1.25); // 25% over ceiling
    const initialBitrate = 2000;

    const retry = evaluateDiscordSizeLimit({
      targetSizeMb: 10,
      actualBytes,
      videoBitrateKbps: initialBitrate,
      retryAttempted: false,
    });
    const expectedBitrate = Math.max(250, Math.floor(initialBitrate * (maxBytes / actualBytes) * 0.90));
    assert.equal(retry.action, 'retry');
    assert.equal(retry.retryVideoBitrateKbps, expectedBitrate);
    assert.ok(retry.retryVideoBitrateKbps! < initialBitrate);

    // Extreme overshoot clamps retry bitrate at 250 kbps floor
    assert.equal(computeDiscordRetryBitrateKbps(400, maxBytes, maxBytes * 10), 250);

    // Rewrite args without mutating original array
    const origArgs = ['-i', 'in.mkv', '-b:v', '2000k', '-maxrate', '2040k', '-bufsize', '3000k', 'out.mp4'];
    const rewritten = rewriteFfmpegVideoBitrateArgs(origArgs, expectedBitrate);
    assert.deepEqual(origArgs.slice(2, 8), ['-b:v', '2000k', '-maxrate', '2040k', '-bufsize', '3000k']);
    assert.deepEqual(rewritten.slice(2, 8), [
      '-b:v',
      `${expectedBitrate}k`,
      '-maxrate',
      `${Math.round(expectedBitrate * 1.02)}k`,
      '-bufsize',
      `${Math.round(expectedBitrate * 1.5)}k`,
    ]);
  });

  it('fails honestly with a clear error message if output still exceeds Discord limit after retry', () => {
    const maxBytes = computeDiscordMaxBytes(25);
    const oversized = maxBytes + 1024;

    const fail = evaluateDiscordSizeLimit({
      targetSizeMb: 25,
      actualBytes: oversized,
      videoBitrateKbps: 1200,
      retryAttempted: true,
    });
    assert.equal(fail.action, 'fail');
    assert.equal(
      fail.error,
      'Export exceeded Discord 25 MB limit even after bitrate retry — try a shorter trim.',
    );

    // Missing bitrate also fails honestly rather than falsely completing
    const failNoBitrate = evaluateDiscordSizeLimit({
      targetSizeMb: 10,
      actualBytes: computeDiscordMaxBytes(10) + 500,
      videoBitrateKbps: null,
      retryAttempted: false,
    });
    assert.equal(failNoBitrate.action, 'fail');
    assert.equal(
      failNoBitrate.error,
      'Export exceeded Discord 10 MB limit even after bitrate retry — try a shorter trim.',
    );
  });
});

describe('v8.4.0 Unlimited Safe Scan-Folder Reconciliation Index', () => {
  it('indexes >500 existing clips without cap and never auto-prunes missing clip rows', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v840-scan-'));
    const clipsDir = path.join(tmpRoot, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    const db = new ZeroFrameDB(path.join(tmpRoot, 'zf.sqlite'));
    db.updateSettings({ clipsDir });

    try {
      // Seed 520 existing clip rows: 519 missing/offline + 1 real clip on disk (inserted first so it would sit past offset 500!)
      const existingFile = path.join(clipsDir, 'existing_clip_520.mp4');
      fs.writeFileSync(existingFile, Buffer.alloc(4096));
      const oldTime = new Date(Date.now() - 60_000);
      fs.utimesSync(existingFile, oldTime, oldTime);

      db.createClip({
        title: 'existing_clip_520',
        game: 'overwatch2',
        source_type: 'replay',
        file_path: existingFile,
        duration_sec: 30,
        width: 1920,
        height: 1080,
        fps: 60,
        codec: 'h264',
        size_bytes: 4096,
        audio_tracks: [],
        tracks_probed: true,
        pinned: false,
        reviewed: false,
        tags: [],
        created_at: new Date('2025-01-01T00:00:00.000Z').toISOString(),
      });

      const insertStmt = db.getRawDatabase().prepare(
        `INSERT INTO clips (id, title, game, source_type, file_path, duration_sec, width, height, fps, codec, size_bytes, audio_tracks_json, tracks_probed, pinned, reviewed, tags_json, created_at)
         VALUES (?, ?, 'overwatch2', 'replay', ?, 45, 1920, 1080, 60, 'h264', 1000, '[]', 1, 0, 0, '[]', ?)`,
      );
      for (let i = 0; i < 519; i += 1) {
        const missingPath = path.join(clipsDir, `missing_${i}.mp4`);
        const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        insertStmt.run(`clip_missing_${i}`, `missing_${i}`, missingPath, ts);
      }

      const app = express();
      app.use(express.json());
      const fakeCtx = {
        db,
        sse: { broadcast: () => {} },
        backend: { getCurrentRecordingPath: () => null },
        mediaProbe: {
          probeFile: async () => ({
            probed: true,
            durationSec: 30,
            width: 1920,
            height: 1080,
            fps: 60,
            codec: 'h264',
            sizeBytes: 4096,
            audioTracks: [],
          }),
        },
        gameWatcher: { isGameActive: () => false, isBackgroundBlocked: () => false },
      } as unknown as ControllerContext;
      app.use('/api', createMediaRouter(fakeCtx));

      const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });

      try {
        const addr = server.address();
        assert.ok(addr && typeof addr === 'object');
        const resp = await fetch(`http://127.0.0.1:${addr.port}/api/clips/scan-folder?pruneMissing=true`, {
          method: 'POST',
        });
        assert.equal(resp.status, 200);
        const body = (await resp.json()) as {
          added: number;
          removedMissing: number;
          offlineCount: number;
        };
        assert.equal(body.removedMissing, 0);
        assert.equal(body.offlineCount, 519);
        assert.equal(body.added, 0);

        const totalRows = Number(
          (db.getRawDatabase().prepare('SELECT COUNT(*) AS c FROM clips').get() as { c: number }).c,
        );
        assert.equal(totalRows, 520);
      } finally {
        server.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
