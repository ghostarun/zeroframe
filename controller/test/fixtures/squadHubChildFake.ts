// Test-only Squad Hub child entry: the real hubChildMain runtime + real SquadHubStore/SquadVault (via hubWiring),
// with ffprobe / ffmpeg replaced so the integration test does not depend on FFmpeg being installed.
// Also reports its environment KEYS (never values) on stderr so the test can assert env sanitization.
import fs from 'node:fs';
import { startHubChildProcess } from '../../src/squad/hubChildMain.js';
import { createHubChildFactories } from '../../src/squad/hubWiring.js';

process.stderr.write(`ENVKEYS:${Object.keys(process.env).sort().join(',')}\n`);

const queue: unknown[] = [];
const listener = (m: unknown) => {
  if (queue.length < 16) queue.push(m);
};
process.on('message', listener);

const factories = createHubChildFactories({
  vault: {
    probe: async (abs) => ({
      formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
      durationSec: 12.5,
      videoCodec: 'h264',
      width: 1920,
      height: 1080,
      audioCodecs: ['aac'],
      sizeBytes: fs.statSync(abs).size,
    }),
    remux: async (src, dst) => {
      await fs.promises.copyFile(src, dst);
    },
  },
});

startHubChildProcess(factories, { queue, listener });
