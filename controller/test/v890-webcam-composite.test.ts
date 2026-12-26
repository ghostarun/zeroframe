import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ZeroFrameDB } from '../src/db.js';
import {
  buildWebcamCompositeFilterGraph,
  computeWebcamCompositeGeometry,
  parseWebcamOverlayRequest,
  type WebcamCompositeOptions,
} from '../src/services/webcamComposite.js';
import { buildFfmpegExportArgs, ExportService } from '../src/services/exporter.js';
import { SseHub } from '../src/services/sse.js';
import type { ClipRecord } from '../src/types.js';

function makeMockClip(overrides: Partial<ClipRecord> = {}): ClipRecord {
  return {
    id: 'clip_cam_test',
    session_id: null,
    match_id: 'match_cam_test',
    match_offset_sec: 0,
    title: 'Test Match',
    game: 'overwatch2',
    file_path: 'C:/clips/match.mkv',
    created_at: new Date().toISOString(),
    duration_sec: 60,
    size_bytes: 1024,
    width: 1920,
    height: 1080,
    fps: 60,
    codec: 'h264',
    audio_tracks: [
      { index: 0, label: 'Mix', channels: 2 },
      { index: 1, label: 'Game', channels: 2 },
      { index: 2, label: 'Discord', channels: 2 },
      { index: 3, label: 'Mic', channels: 1 },
    ],
    kind: 'full_match',
    favorite: false,
    tags: [],
    markers: [],
    ...overrides,
  } as ClipRecord;
}

describe('v8.9.0 Post-Recording Sidecar Webcam Export Compositing', () => {
  it('computes exact even-pixel coordinates for all 4 corners with 2% margin', () => {
    const base = { widthPct: 20, shape: 'rect' as const };
    // 1920x1080: w=384, h=216, marginX=38, marginY=22
    const tl = computeWebcamCompositeGeometry({ ...base, corner: 'top_left' }, 1920, 1080);
    const tr = computeWebcamCompositeGeometry({ ...base, corner: 'top_right' }, 1920, 1080);
    const bl = computeWebcamCompositeGeometry({ ...base, corner: 'bottom_left' }, 1920, 1080);
    const br = computeWebcamCompositeGeometry({ ...base, corner: 'bottom_right' }, 1920, 1080);

    assert.deepEqual([tl.targetW, tl.targetH, tl.marginX, tl.marginY], [384, 216, 38, 22]);
    assert.deepEqual([tl.x, tl.y], [38, 22]);
    assert.deepEqual([tr.x, tr.y], [1498, 22]);
    assert.deepEqual([bl.x, bl.y], [38, 842]);
    assert.deepEqual([br.x, br.y], [1498, 842]);

    for (const corner of ['top_left', 'top_right', 'bottom_left', 'bottom_right'] as const) {
      const { filterNodes, outLabel } = buildWebcamCompositeFilterGraph(
        { sidecarPath: 'cam.mp4', corner, widthPct: 20, shape: 'rect' },
        1920,
        1080,
      );
      const geom = computeWebcamCompositeGeometry({ ...base, corner }, 1920, 1080);
      assert.equal(outLabel, '[vcam]');
      assert.equal(filterNodes.length, 2);
      assert.ok(filterNodes[0].startsWith('[1:v]'), filterNodes[0]);
      assert.equal(filterNodes[1], `[0:v][wc]overlay=${geom.x}:${geom.y}:shortest=1[vcam]`);
    }
  });

  it('clamps widthPct to 12-35% and forces even pixel dimensions', () => {
    const low = computeWebcamCompositeGeometry({ corner: 'top_left', widthPct: 4, shape: 'rect' }, 1920, 1080);
    const high = computeWebcamCompositeGeometry({ corner: 'top_left', widthPct: 80, shape: 'rect' }, 1920, 1080);
    const odd = computeWebcamCompositeGeometry({ corner: 'top_left', widthPct: 17.5, shape: 'circle' }, 1280, 720);

    assert.equal(low.widthPct, 12);
    assert.equal(low.targetW, 230); // round(1920*0.12)=230
    assert.equal(low.targetW % 2, 0);
    assert.equal(low.targetH % 2, 0);

    assert.equal(high.widthPct, 35);
    assert.equal(high.targetW, 672); // round(1920*0.35)=672
    assert.equal(high.targetW % 2, 0);
    assert.equal(high.targetH % 2, 0);

    assert.equal(odd.targetW, odd.targetH);
    assert.equal(odd.targetW % 2, 0);
  });

  it('applies circular alpha mask via geq and square dimensions when shape is circle', () => {
    const { filterNodes } = buildWebcamCompositeFilterGraph(
      {
        sidecarPath: 'cam.mp4',
        corner: 'bottom_right',
        widthPct: 20,
        shape: 'circle',
      },
      1920,
      1080,
      2,
    );
    assert.ok(filterNodes[0].startsWith('[2:v]'), filterNodes[0]);
    assert.ok(filterNodes[0].includes('scale=384:384'), filterNodes[0]);
    assert.ok(filterNodes[0].includes('format=yuva420p'), filterNodes[0]);
    assert.ok(filterNodes[0].includes('geq='), filterNodes[0]);
    assert.ok(filterNodes[0].includes('hypot(X-W/2,Y-H/2)'), filterNodes[0]);
    assert.ok(!filterNodes[0].includes('hflip'), filterNodes[0]);
    // 1920-38-384=1498, 1080-22-384=674
    assert.equal(filterNodes[1], '[0:v][wc]overlay=1498:674:shortest=1[vcam]');
  });

  it('includes hflip when mirrorHorizontal is true and omits it when false', () => {
    const mirrored = buildWebcamCompositeFilterGraph(
      { sidecarPath: 'cam.mp4', corner: 'top_right', widthPct: 25, shape: 'rounded', mirrorHorizontal: true },
      1920,
      1080,
    );
    const normal = buildWebcamCompositeFilterGraph(
      { sidecarPath: 'cam.mp4', corner: 'top_right', widthPct: 25, shape: 'rounded', mirrorHorizontal: false },
      1920,
      1080,
    );
    assert.ok(mirrored.filterNodes[0].includes('hflip'), mirrored.filterNodes[0]);
    assert.ok(mirrored.filterNodes[0].includes('geq='), mirrored.filterNodes[0]);
    assert.ok(!normal.filterNodes[0].includes('hflip'), normal.filterNodes[0]);
  });

  it('parses valid webcamOverlay requests and ignores missing/empty sidecarId', () => {
    assert.equal(parseWebcamOverlayRequest(undefined), undefined);
    assert.equal(parseWebcamOverlayRequest({}), undefined);
    assert.equal(parseWebcamOverlayRequest({ sidecarId: '   ' }), undefined);
    assert.deepEqual(
      parseWebcamOverlayRequest({
        sidecarId: ' wc_123 ',
        corner: 'top_left',
        widthPct: 22,
        shape: 'circle',
        mirrorHorizontal: true,
      }),
      {
        sidecarId: 'wc_123',
        corner: 'top_left',
        widthPct: 22,
        shape: 'circle',
        mirrorHorizontal: true,
      },
    );
  });

  it('combines webcamComposite + micCleanup + audioPreset in exporter args and forces video re-encode on fast_trim', () => {
    const webcamComposite: WebcamCompositeOptions = {
      sidecarPath: 'C:/clips/sidecars/cam_0.mp4',
      sidecarOffsetSec: 2.5,
      corner: 'bottom_left',
      widthPct: 20,
      shape: 'circle',
      mirrorHorizontal: true,
    };

    const args = buildFfmpegExportArgs({
      inputPath: 'C:/clips/match.mkv',
      outputPath: 'C:/clips/exports/out.mp4',
      preset: 'fast_trim',
      startSec: 12.5,
      endSec: 42.5,
      audioMix: { mode: 'passthrough_track1' },
      audioTrackCount: 4,
      hwEncoder: 'cpu',
      micCleanup: { windCut90Hz: true, fanDenoise: true },
      audioPreset: 'game_and_mic',
      webcamComposite,
      canvasWidth: 1920,
      canvasHeight: 1080,
      clipMatchOffsetSec: 0,
    });

    // Sidecar is FFmpeg input #1 with aligned seek (12.5 - 2.5 = 10)
    const inputIndices = args.reduce<number[]>((acc, a, i) => (a === '-i' ? [...acc, i] : acc), []);
    assert.equal(inputIndices.length, 2);
    assert.equal(args[inputIndices[0] + 1], 'C:/clips/match.mkv');
    assert.equal(args[inputIndices[1] - 2], '-ss');
    assert.equal(args[inputIndices[1] - 1], '10');
    assert.equal(args[inputIndices[1] + 1], 'C:/clips/sidecars/cam_0.mp4');

    // Video MUST be re-encoded (not stream-copied)
    assert.equal(args[args.indexOf('-c:v') + 1], 'libx264');
    assert.ok(!args.includes('copy'), 'fast_trim with webcam overlay must not stream-copy');
    assert.equal(args[args.indexOf('-c:a') + 1], 'aac');

    const graph = args[args.indexOf('-filter_complex') + 1];
    assert.ok(graph.includes('[1:v]'), graph);
    assert.ok(graph.includes('hflip'), graph);
    assert.ok(graph.includes('geq='), graph);
    assert.ok(graph.includes('overlay=38:674:shortest=1[vout]'), graph);
    assert.ok(graph.includes('[0:a:3]highpass=f=90,afftdn=nf=-25,aresample=48000,volume=1.00[a_mic]'), graph);
    assert.ok(graph.includes('[0:a:1]volume=1.00[a_game]'), graph);
    assert.ok(!graph.includes('[0:a:2]'), 'game_and_mic must mute Discord');
    assert.ok(graph.includes('amix=inputs=2'), graph);
  });

  it('keeps webcam overlay below drawtext watermark on shorts_9x16 and uses 1080x1920 canvas', () => {
    const args = buildFfmpegExportArgs({
      inputPath: 'match.mkv',
      outputPath: 'out.mp4',
      preset: 'shorts_9x16',
      audioMix: { mode: 'passthrough_track1' },
      audioTrackCount: 4,
      hwEncoder: 'cpu',
      watermarkText: 'ACE',
      webcamComposite: {
        sidecarPath: 'cam.mp4',
        corner: 'top_left',
        widthPct: 25,
        shape: 'rect',
      },
    });
    const graph = args[args.indexOf('-filter_complex') + 1];
    // 1080x1920: targetW = 270 (even), targetH = even(270*9/16) = 152, marginX = 22, marginY = 38
    assert.ok(graph.includes('[vpre][wc]overlay=22:38:shortest=1[vcam]'), graph);
    assert.ok(graph.includes("[vcam]drawtext=text='ACE'"), graph);
  });

  it('ExportService.previewExportCommand resolves db.getWebcamSidecar only when file exists on disk', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v890-'));
    const dbPath = path.join(tmpDir, 'zf.db');
    const sidecarPath = path.join(tmpDir, 'cam_0.mp4');
    fs.writeFileSync(sidecarPath, Buffer.from('fake-sidecar-bytes'));

    const db = new ZeroFrameDB(dbPath);
    const exporter = new ExportService(db, new SseHub());
    try {
      const sidecar = db.insertWebcamSidecar({
        match_id: 'match_cam_test',
        file_path: sidecarPath,
        started_at: new Date().toISOString(),
        offset_sec: 4,
        status: 'completed',
      });
      const missingSidecar = db.insertWebcamSidecar({
        match_id: 'match_cam_test',
        file_path: path.join(tmpDir, 'does_not_exist.mp4'),
        started_at: new Date().toISOString(),
        offset_sec: 1,
        status: 'completed',
      });
      const clip = makeMockClip({ match_offset_sec: 10 });

      const withSidecar = await exporter.previewExportCommand(clip, {
        preset: 'fast_trim',
        startSec: 5,
        endSec: 25,
        webcamOverlay: {
          sidecarId: sidecar.id,
          corner: 'top_right',
          widthPct: 20,
          shape: 'circle',
          mirrorHorizontal: true,
        },
        micCleanup: { noiseGate: true },
        audioPreset: 'full_squad',
      });
      // alignedStart = max(0, startSec(5) + clipMatchOffset(10) - sidecarOffset(4)) = 11
      const camInputPos = withSidecar.ffmpegArgs.indexOf(sidecarPath);
      assert.ok(camInputPos > 0, withSidecar.ffmpegCommand);
      assert.equal(withSidecar.ffmpegArgs[camInputPos - 3], '-ss');
      assert.equal(withSidecar.ffmpegArgs[camInputPos - 2], '11');
      assert.ok(!withSidecar.ffmpegArgs.includes('copy'), 'must force video re-encode');
      assert.ok(withSidecar.ffmpegCommand.includes('agate='), withSidecar.ffmpegCommand);
      assert.ok(withSidecar.ffmpegCommand.includes('overlay=1498:22:shortest=1'), withSidecar.ffmpegCommand);

      const withoutFile = await exporter.previewExportCommand(clip, {
        preset: 'fast_trim',
        startSec: 5,
        endSec: 25,
        webcamOverlay: { sidecarId: missingSidecar.id, corner: 'top_right', widthPct: 20, shape: 'rect' },
      });
      assert.ok(withoutFile.ffmpegArgs.includes('copy'), 'missing sidecar file must fall back to normal stream copy');
      assert.ok(!withoutFile.ffmpegArgs.includes(missingSidecar.file_path));
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
