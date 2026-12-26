import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ZeroFrameDB } from '../src/db.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';
import { describeCapture, type CaptureHeadlineInput } from '../src/services/captureHeadline.js';
import { stitchMatchSegments } from '../src/services/matchStitcher.js';

const base: CaptureHeadlineInput = {
  status: { connected: true, recordingActive: false, replayBufferActive: false, replaySeconds: 120, streamingActive: false },
  mode: 'full_match',
  gameName: 'Overwatch 2',
  gameActive: true,
  manual: false,
  matchLive: false,
  autoDetectionOn: true,
  supervisor: null,
  pendingMatch: false,
  obsMessage: null,
  detectionProblem: null,
  clipKey: 'F8',
};
const recording = { ...base.status, recordingActive: true };

describe('v9.0.0 status text', () => {
  it('only calls a recording the player\'s own when it is', () => {
    assert.match(describeCapture({ ...base, status: recording }).text, /^Recording Overwatch 2\.$/);
    assert.match(describeCapture({ ...base, status: recording, matchLive: true }).text, /^Recording your Overwatch 2 match\.$/);
    assert.match(describeCapture({ ...base, status: recording, manual: true }).text, /You started this one/);
  });

  it('says when the match has no game sound', () => {
    const h = describeCapture({ ...base, status: recording, matchLive: true, gameSoundMissing: true });
    assert.equal(h.tone, 'recording');
    assert.match(h.text, /no sound/);
  });

  it('a minimised game is not a problem, a missing picture is', () => {
    assert.equal(describeCapture({ ...base, pictureStandsStill: true }).tone, 'waiting');
    assert.equal(describeCapture({ ...base, detectionProblem: 'no picture' }).tone, 'problem');
  });

  it('every label fits the widget', () => {
    for (const x of [{}, { pictureStandsStill: true }, { detectionProblem: 'x' }, { pendingMatch: true }, { autoDetectionOn: false }, { stoppedByPlayer: true }]) {
      assert.ok(describeCapture({ ...base, ...x }).label.length <= 20);
    }
  });
});

describe('v9.0.0 joining the parts of one match', () => {
  it('joins a part that OBS could not close (crash or power cut), in the right order and length', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-parts-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const make = (name: string, sec: number, live: boolean): string => {
        const file = path.join(dir, name);
        const args = ['-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=320x180:rate=30:duration=${sec}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30'];
        // Written to a pipe the muxer can never go back to fill in the length: the same file a power cut leaves.
        if (live) fs.writeFileSync(file, execFileSync(resolveFfmpegBinary(), [...args, '-f', 'matroska', 'pipe:1'], { maxBuffer: 64e6 }));
        else execFileSync(resolveFfmpegBinary(), [...args, file]);
        return file;
      };
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const files = [make('a.mkv', 8, true), make('b.mkv', 5, false)];
      files.forEach((file, i) =>
        db.createClip({
          match_id: match.id,
          title: 'Match',
          game: 'overwatch2',
          source_type: 'segment',
          file_path: file,
          duration_sec: i === 0 ? 8 : 5,
          size_bytes: fs.statSync(file).size,
          created_at: new Date(Date.UTC(2026, 0, 1, 12, i)).toISOString(),
        }),
      );
      const res = await stitchMatchSegments({ db, matchId: match.id });
      assert.equal(res.stitched, true, res.reason);
      assert.ok(Math.abs((res.totalDurationSec ?? 0) - 13) < 0.5, `length ${res.totalDurationSec}`);
      assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.zf_stitch') || f.startsWith('.zf_concat')), []);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
