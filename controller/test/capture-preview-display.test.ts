import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';

const PRIMARY = '\\\\?\\DISPLAY#ACR0E0C#primary';
const SECOND = '\\\\?\\DISPLAY#ACR06C1#second';

function makeObs(extra: (req: string, data?: Record<string, unknown>) => unknown = () => undefined) {
  const handlers = new Map<string, (data: unknown) => void>();
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  const fakeObs: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev, cb) => {
      handlers.set(ev, cb);
    },
    call: async (req: string, data?: Record<string, unknown>) => {
      calls.push({ req, data });
      const custom = extra(req, data);
      if (custom !== undefined) return custom;
      if (req === 'GetInputList') return { inputs: [] };
      if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 100, outputTotalFrames: 100 };
      if (req === 'GetCurrentProgramScene') return { currentProgramSceneName: 'ZeroFrame Generic' };
      if (req === 'GetSceneItemId') return { sceneItemId: 6 };
      if (req === 'GetVideoSettings') return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
      if (req === 'GetInputPropertiesListPropertyItems') {
        return {
          propertyItems: [
            { itemName: '[Select a display to capture]', itemValue: 'DUMMY', itemEnabled: false },
            { itemName: 'XV272U: 2560x1440 @ 1920,0', itemValue: SECOND, itemEnabled: true },
            { itemName: 'XV272K V5: 1920x1080 @ 0,0 (Primary Monitor)', itemValue: PRIMARY, itemEnabled: true },
          ],
        };
      }
      if (req === 'GetInputSettings') return { inputKind: 'monitor_capture', inputSettings: {} };
      return { outputActive: false };
    },
  };
  const backend = new ObsWebsocketBackend({
    wsUrl: 'ws://127.0.0.1:4455',
    obsClient: fakeObs,
    initialMode: 'full_match',
    statsPollIntervalMs: 0,
    mediaProbe: new MediaProbeService({
      execRunner: async () => {
        throw new Error('ffprobe skipped in unit test');
      },
    }),
  });
  return { backend, handlers, calls };
}

test('universal recording reaches Sessions even when stop flips mode back to replay before OBS reports STOPPED', async () => {
  const { backend, handlers } = makeObs();
  const file = path.join(os.tmpdir(), `zf_ucap_${process.pid}.mkv`);
  fs.writeFileSync(file, Buffer.alloc(4096, 1));
  const emitted: string[] = [];
  backend.onEvent((ev) => {
    if (ev.type === 'segment_created') emitted.push(ev.filePath);
  });
  await backend.connect();
  // Real sequence: setMode('full_match') calls StartRecord and sets recordingActive=true BEFORE OBS's event
  (backend as unknown as { recordingActive: boolean }).recordingActive = true;
  handlers.get('RecordStateChanged')?.({ outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING' });
  handlers.get('RecordStateChanged')?.({ outputActive: true, outputPath: file });
  // stopFullMatch() sets mode = competitive_replay (and recordingActive=false) BEFORE OBS emits STOPPED
  (backend as unknown as { mode: string; recordingActive: boolean }).mode = 'competitive_replay';
  (backend as unknown as { recordingActive: boolean }).recordingActive = false;
  handlers.get('RecordStateChanged')?.({ outputActive: false, outputPath: file });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(emitted, [file]);
  await backend.disconnect();
  fs.rmSync(file, { force: true });
});

test('a recording that started in replay-only mode still never emits a segment', async () => {
  const { backend, handlers } = makeObs();
  const emitted: string[] = [];
  backend.onEvent((ev) => {
    if (ev.type === 'segment_created') emitted.push(ev.filePath);
  });
  await backend.connect();
  (backend as unknown as { mode: string }).mode = 'competitive_replay';
  handlers.get('RecordStateChanged')?.({ outputActive: true, outputPath: 'C:\\x\\manual.mkv' });
  handlers.get('RecordStateChanged')?.({ outputActive: false, outputPath: 'C:\\x\\manual.mkv' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(emitted.length, 0);
  await backend.disconnect();
});

test('Full Display binds a real monitor_id (primary by default, or the chosen display) instead of legacy monitor:0', async () => {
  const { backend, calls } = makeObs();
  await backend.connect();

  const displays = await backend.listDisplays();
  assert.equal(displays.length, 2, 'DUMMY placeholder is excluded');
  assert.equal(displays[0].id, PRIMARY, 'primary display listed first');
  assert.equal(displays[0].primary, true);

  await backend.applyUniversalSource({ mode: 'display_fullscreen', captureMethod: 'display' });
  let set = calls.filter((c) => c.req === 'SetInputSettings' && c.data?.inputName === 'ZeroFrame Universal Display').pop();
  assert.equal((set?.data?.inputSettings as Record<string, unknown>).monitor_id, PRIMARY);
  assert.equal('monitor' in (set?.data?.inputSettings as Record<string, unknown>), false);

  await backend.applyUniversalSource({ mode: 'display_fullscreen', captureMethod: 'display', monitorId: SECOND });
  set = calls.filter((c) => c.req === 'SetInputSettings' && c.data?.inputName === 'ZeroFrame Universal Display').pop();
  assert.equal((set?.data?.inputSettings as Record<string, unknown>).monitor_id, SECOND);
  await backend.disconnect();
});

test('getPreviewFrame returns the OBS program screenshot as JPEG bytes, null when OBS fails', async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let fail = false;
  const { backend, calls } = makeObs((req) => {
    if (req === 'GetSourceScreenshot') {
      if (fail) throw new Error('Failed to render screenshot.');
      return { imageData: `data:image/jpg;base64,${jpeg.toString('base64')}` };
    }
    return undefined;
  });
  await backend.connect();
  const frame = await backend.getPreviewFrame('program', 640);
  assert.deepEqual(frame, jpeg);
  const shot = calls.find((c) => c.req === 'GetSourceScreenshot');
  assert.equal(shot?.data?.sourceName, 'ZeroFrame Generic', 'program preview = the scene OBS is recording');
  fail = true;
  assert.equal(await backend.getPreviewFrame('webcam'), null);
  await backend.disconnect();
});
