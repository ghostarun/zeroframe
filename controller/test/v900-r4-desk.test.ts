// v9.0.0 round 4: undo of the FPS settings, texts with the chosen keys, squad link, updates.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, beforeEach, describe, it } from 'node:test';
import type { ControllerContext } from '../src/context.js';
import { applyObsFileChanges, hasObsFilesBackup, planObsFpsChanges, undoObsFileChanges } from '../src/services/fpsGuard.js';
import {
  applyFpsOptimizations,
  readOptimizerBackup,
  rollbackFpsOptimizations,
  type OptimizerHost,
  type RegistryValue,
} from '../src/services/fpsOptimizer.js';
import type { ICloudflaredManager, TunnelStatus } from '../src/squad/contracts.js';
import { downloadVerifiedInstallerUpdate, resetUpdateCheckCacheForTest } from '../src/services/updater.js';
import { HubSupervisor } from '../src/squad/hubSupervisor.js';
import { SquadService } from '../src/squad/squadService.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r4-desk-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }));

/** Each test gets its own Windows folders; the real ones are never touched. */
function useOwnFolders(name: string): string {
  const root = path.join(tmpRoot, name);
  for (const dir of ['local', 'roaming', 'onedrive']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  process.env.LOCALAPPDATA = path.join(root, 'local');
  process.env.APPDATA = path.join(root, 'roaming');
  process.env.OneDrive = path.join(root, 'onedrive');
  return root;
}

function put(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
const read = (file: string): string => fs.readFileSync(file, 'utf8');

describe('FPS Guard undo gives back only what it changed (C22)', () => {
  let obs = '';
  let ini = '';
  let encoder = '';
  let nr = 0;
  beforeEach(() => {
    obs = path.join(useOwnFolders(`guard-${(nr += 1)}`), 'roaming', 'obs-studio');
    ini = put(path.join(obs, 'user.ini'), '\uFEFF[General]\r\nName=old\r\n\r\n[BasicWindow]\r\nPreviewEnabled=true\r\ngeometry=abc=\r\n');
    encoder = put(
      path.join(obs, 'basic', 'profiles', 'ZeroFrame-Competitive', 'recordEncoder.json'),
      JSON.stringify({ rate_control: 'CQP', cqp: 20, bitrate: 40000, bf: 2 }),
    );
  });
  const optimize = () => applyObsFileChanges(planObsFpsChanges(obs, 'nvidia'));

  it('keeps settings that were changed later', () => {
    optimize();
    assert.match(read(ini), /PreviewEnabled=false/);
    fs.writeFileSync(ini, read(ini).replace('Name=old', 'Name=new'));
    const undone = undoObsFileChanges();
    assert.deepEqual(undone?.changedSince, []);
    assert.equal(read(ini), '\uFEFF[General]\r\nName=new\r\n\r\n[BasicWindow]\r\nPreviewEnabled=true\r\ngeometry=abc=\r\n');
    assert.deepEqual(JSON.parse(read(encoder)), { rate_control: 'CQP', cqp: 20, bitrate: 40000, bf: 2 });
    assert.equal(hasObsFilesBackup(), false);
  });

  it('leaves a value alone that was changed since, and names it', () => {
    optimize();
    fs.writeFileSync(encoder, JSON.stringify({ ...JSON.parse(read(encoder)), bitrate: 12000 }));
    assert.deepEqual(undoObsFileChanges()?.changedSince, ['bitrate in kbps (now 12000)']);
    assert.deepEqual(JSON.parse(read(encoder)), { rate_control: 'CQP', cqp: 20, bitrate: 12000, bf: 2 });
  });

  it('after two rounds it goes back to before the first one', () => {
    optimize();
    fs.writeFileSync(encoder, JSON.stringify({ ...JSON.parse(read(encoder)), bf: 3 }));
    optimize();
    undoObsFileChanges();
    assert.deepEqual(JSON.parse(read(encoder)), { rate_control: 'CQP', cqp: 20, bitrate: 40000, bf: 3 });
  });

  it('puts the old values back even when the file was damaged since', () => {
    optimize();
    fs.writeFileSync(encoder, '');
    undoObsFileChanges();
    assert.deepEqual(JSON.parse(read(encoder)).bitrate, 40000);
    assert.equal(hasObsFilesBackup(), false);
  });

  it('takes out a line that was not there before', () => {
    fs.writeFileSync(ini, '[General]\nName=old\n\n[BasicWindow]\nx=1\n');
    optimize();
    assert.match(read(ini), /PreviewEnabled=false/);
    undoObsFileChanges();
    assert.equal(read(ini), '[General]\nName=old\n\n[BasicWindow]\nx=1\n');
  });

  it('understands the whole-file copies of older versions', () => {
    const old = read(ini);
    const oldEncoder = read(encoder);
    optimize();
    put(
      path.join(process.env.LOCALAPPDATA!, 'ZeroFrame', 'fps-guard-backup.json'),
      JSON.stringify({ createdAt: 'x', files: [{ path: ini, content: old }, { path: encoder, content: oldEncoder }] }),
    );
    fs.writeFileSync(ini, read(ini).replace('Name=old', 'Name=new'));
    assert.deepEqual(undoObsFileChanges()?.changedSince, []);
    assert.equal(read(ini), old.replace('Name=old', 'Name=new'));
    assert.deepEqual(JSON.parse(read(encoder)), JSON.parse(oldEncoder));
  });
});

describe('the optimizer restores Windows exactly (C23)', () => {
  const mouse = 'HKCU\\Control Panel\\Mouse';
  const gameBar = 'HKCU\\Software\\Microsoft\\GameBar';
  const plan = { balanced: '381b4222-f694-41f0-9685-ff5bb260df2e', high: '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c' };
  let values: Map<string, RegistryValue>;
  let refused: Set<string>;
  let activePlan = plan.balanced;
  let nr = 0;
  let root = '';
  const at = (key: string, name: string) => `${key}\\${name}`;
  const host: OptimizerHost = {
    readValue: async (key, name) => values.get(at(key, name)) ?? null,
    writeValue: async (key, name, value) => {
      if (refused.has(name)) throw new Error('blocked');
      values.set(at(key, name), value);
    },
    removeValue: async (key, name) => {
      if (refused.has(name)) throw new Error('blocked');
      values.delete(at(key, name));
    },
    activePowerPlan: async () => activePlan,
    powerPlanExists: async () => true,
    activatePowerPlan: async (guid) => void (activePlan = guid),
    activateHighPerformance: async () => (activePlan = plan.high),
  };
  const ctx = { gameWatcher: { isGameActive: () => false, isAnyGameOpen: () => false } } as unknown as ControllerContext;
  const apply = (...ids: string[]) => applyFpsOptimizations(ctx, { ids, includeGameInis: true }, host);
  const sz = (data: string): RegistryValue => ({ type: 'REG_SZ', data });

  beforeEach(() => {
    root = useOwnFolders(`optimizer-${(nr += 1)}`);
    refused = new Set();
    activePlan = plan.balanced;
    values = new Map([
      [at(mouse, 'MouseSpeed'), sz('1')],
      [at(mouse, 'MouseThreshold1'), sz('4')],
      [at(mouse, 'MouseSensitivity'), sz('10')],
    ]);
  });

  it('brings back all three mouse values, and that one did not exist', async () => {
    const original = new Map(values);
    const res = await apply('win_mouse_accel', 'win_gamemode', 'win_gamedvr', 'win_power_plan');
    assert.deepEqual(res.failed, []);
    for (const name of ['MouseSpeed', 'MouseThreshold1', 'MouseThreshold2']) assert.equal(values.get(at(mouse, name))?.data, '0');
    assert.equal(values.get(at(gameBar, 'AutoGameModeEnabled'))?.data, '0x1');
    await apply('win_mouse_accel');
    const undone = await rollbackFpsOptimizations(ctx, host);
    assert.deepEqual(new Map([...values].sort()), new Map([...original].sort()));
    assert.deepEqual(undone.changedSince, []);
    assert.equal(activePlan, plan.balanced);
    assert.equal(readOptimizerBackup(), null);
  });

  it('keeps the old values when one cannot be put back, and the next try finishes', async () => {
    const original = new Map(values);
    await apply('win_mouse_accel');
    refused.add('MouseThreshold1');
    await assert.rejects(rollbackFpsOptimizations(ctx, host), /could not be put back: mouse acceleration\. .*still saved/);
    assert.ok(readOptimizerBackup());
    refused.clear();
    await rollbackFpsOptimizations(ctx, host);
    assert.deepEqual(new Map([...values].sort()), new Map([...original].sort()));
    assert.equal(readOptimizerBackup(), null);
  });

  it('saves the old values before a change that breaks off half-way', async () => {
    const original = new Map(values);
    refused.add('MouseThreshold2');
    const res = await apply('win_mouse_accel');
    assert.equal(res.failed.length, 1);
    refused.clear();
    await rollbackFpsOptimizations(ctx, host);
    assert.deepEqual(new Map([...values].sort()), new Map([...original].sort()));
  });

  it('leaves alone what was changed since', async () => {
    await apply('win_mouse_accel');
    values.set(at(mouse, 'MouseSpeed'), sz('2'));
    const undone = await rollbackFpsOptimizations(ctx, host);
    assert.deepEqual(undone.changedSince, ['MouseSpeed']);
    assert.equal(values.get(at(mouse, 'MouseSpeed'))?.data, '2');
    assert.equal(values.get(at(mouse, 'MouseThreshold1'))?.data, '4');
  });

  it('a backup of an older version gives back the thresholds Windows uses', async () => {
    for (const name of ['MouseSpeed', 'MouseThreshold1', 'MouseThreshold2']) values.set(at(mouse, name), sz('0'));
    put(
      path.join(process.env.LOCALAPPDATA!, 'ZeroFrame', 'fps-optimizer-backup.json'),
      JSON.stringify({ createdAt: 'x', appVersion: '8.9.3', registry: { mouseSpeed: '1', gameDvrEnabled: null } }),
    );
    await rollbackFpsOptimizations(ctx, host);
    assert.deepEqual(
      ['MouseSpeed', 'MouseThreshold1', 'MouseThreshold2'].map((n) => values.get(at(mouse, n))?.data),
      ['1', '6', '10'],
    );
  });

  it('a second round on top of an older backup keeps the first power plan', async () => {
    activePlan = plan.high;
    put(
      path.join(process.env.LOCALAPPDATA!, 'ZeroFrame', 'fps-optimizer-backup.json'),
      JSON.stringify({ createdAt: 'x', appVersion: '8.9.3', powerPlanGuid: plan.balanced }),
    );
    await apply('win_power_plan');
    await rollbackFpsOptimizations(ctx, host);
    assert.equal(activePlan, plan.balanced);
  });

  it('a power plan that could not be activated is not undone', async () => {
    await applyFpsOptimizations(ctx, { ids: ['win_power_plan', 'win_mouse_accel'] }, {
      ...host,
      activateHighPerformance: async () => {
        throw new Error('blocked');
      },
    });
    activePlan = 'a1841308-3541-4fab-bc81-f71556f20b4a'; // chosen by the player afterwards
    await rollbackFpsOptimizations(ctx, host);
    assert.equal(activePlan, 'a1841308-3541-4fab-bc81-f71556f20b4a');
  });

  it('an empty OBS encoder file does not stop the optimizer', async () => {
    const dir = path.join(root, 'roaming', 'obs-studio', 'basic', 'profiles', 'ZeroFrame-Competitive');
    put(path.join(dir, 'basic.ini'), '[BasicWindow]\nPreviewEnabled=true\n');
    put(path.join(dir, 'recordEncoder.json'), '');
    const res = await apply('obs_gpu_encoder');
    assert.deepEqual(res.failed, []);
    await rollbackFpsOptimizations(ctx, host);
    assert.equal(read(path.join(dir, 'basic.ini')).trimEnd(), '[BasicWindow]\nPreviewEnabled=true');
  });

  it('game settings: later changes stay, a locked file stays locked, a second round uses fresh values', async () => {
    const file = put(
      path.join(root, 'onedrive', 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini'),
      '[Render.13]\nHDR = "1"\nLimit = "60"\n',
    );
    fs.chmodSync(file, 0o444);
    await apply('ow2_ini_safe');
    assert.match(read(file), /HDR = "0"/);
    assert.equal(fs.statSync(file).mode & 0o200, 0);
    fs.chmodSync(file, 0o666);
    fs.writeFileSync(file, read(file).replace('"60"', '"240"'));
    await rollbackFpsOptimizations(ctx, host);
    assert.equal(read(file), '[Render.13]\nHDR = "1"\nLimit = "240"\n');
    fs.writeFileSync(file, read(file).replace('"240"', '"360"'));
    await apply('ow2_ini_safe');
    assert.match(read(`${file}.zeroframe.bak`), /"360"/);
    await rollbackFpsOptimizations(ctx, host);
    assert.equal(read(file), '[Render.13]\nHDR = "1"\nLimit = "360"\n');
  });
});

describe('squad hub', () => {
  const FAKE_CHILD = fileURLToPath(new URL('./fixtures/squadHubChildFake.js', import.meta.url));
  const token = 'eyJhIjoiTESTTOKENTESTTOKEN';

  /** The quick link does not come until the tunnel is stopped; a named one is there at once. */
  const slowQuickTunnel = (started: string[]) => {
    let status = { state: 'stopped', mode: 'off', publicUrl: null } as unknown as TunnelStatus;
    let giveUp: (() => void) | null = null;
    return () =>
      ({
        status: () => status,
        on: () => () => undefined,
        start: async (opts: { mode: string; namedPublicUrl?: string }) => {
          started.push(opts.mode);
          if (opts.mode === 'quick') {
            await new Promise<void>((_resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('no link in time')), 3000);
              giveUp = () => {
                clearTimeout(timer);
                reject(new Error('stopped'));
              };
            });
          }
          status = { ...status, state: 'online', mode: opts.mode as TunnelStatus['mode'], publicUrl: opts.namedPublicUrl ?? 'https://x.trycloudflare.com' };
          return status;
        },
        stop: async () => {
          giveUp?.();
          status = { ...status, state: 'stopped', publicUrl: null };
        },
      }) as unknown as ICloudflaredManager;
  };
  const service = (stateDir: string, createTunnel: () => ICloudflaredManager) =>
    new SquadService({
      stateDir,
      corePort: 4410,
      hubPort: 0,
      createTunnel,
      createSupervisor: () => new HubSupervisor({ childModulePath: FAKE_CHILD, isGameActive: () => false, leaseRefreshMs: 500 }),
      clientOptions: { reconnect: { minMs: 50, maxMs: 400 } },
      resumeHostRetryMs: [20],
    });

  it('a tunnel started while the old quick link is still coming back is the one that runs', async () => {
    const stateDir = path.join(tmpRoot, 'hub-named');
    put(path.join(stateDir, 'hosting.json'), JSON.stringify({ tunnelMode: 'quick', displayName: 'Host', publicOrigin: 'https://old.trycloudflare.com' }));
    const started: string[] = [];
    const s = service(stateDir, slowQuickTunnel(started));
    try {
      s.resumePersisted();
      while (started.length === 0) await new Promise((r) => setTimeout(r, 20));
      const st = await s.enableHost({ tunnelMode: 'named', displayName: 'New name', namedToken: token, namedPublicUrl: 'https://squad.example.com' });
      assert.equal(st.host.tunnel.publicUrl, 'https://squad.example.com');
      assert.equal(st.client.displayName, 'New name');
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(started, ['quick', 'named'], 'the quick link is not tried again');
    } finally {
      await s.dispose();
    }
  });

  it('Start with the saved settings waits for the old link instead of starting over', async () => {
    const stateDir = path.join(tmpRoot, 'hub-same');
    put(path.join(stateDir, 'hosting.json'), JSON.stringify({ tunnelMode: 'quick', displayName: 'Host', publicOrigin: 'https://old.trycloudflare.com' }));
    const started: string[] = [];
    const s = service(stateDir, slowQuickTunnel(started));
    try {
      s.resumePersisted();
      while (started.length === 0) await new Promise((r) => setTimeout(r, 20));
      // The way the route passes it on: no hub name is undefined there and null in the saved file.
      s.enableHost({ tunnelMode: 'quick', displayName: 'Host', hubName: undefined, namedToken: undefined, namedPublicUrl: undefined }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(started, ['quick']);
    } finally {
      await s.dispose();
    }
  });

  it('Stop also ends a Start that still waits for the old link', async () => {
    const stateDir = path.join(tmpRoot, 'hub-stop');
    put(path.join(stateDir, 'hosting.json'), JSON.stringify({ tunnelMode: 'quick', displayName: 'Host', publicOrigin: 'https://old.trycloudflare.com' }));
    const started: string[] = [];
    const s = service(stateDir, slowQuickTunnel(started));
    try {
      s.resumePersisted();
      while (started.length === 0) await new Promise((r) => setTimeout(r, 20));
      const start = s.enableHost({ tunnelMode: 'named', displayName: 'Host', namedToken: token, namedPublicUrl: 'https://squad.example.com' });
      const ended = assert.rejects(start, /was stopped/);
      await s.disableHost();
      await ended;
      await new Promise((r) => setTimeout(r, 200));
      assert.equal((await s.status()).host.enabled, false);
      assert.deepEqual(started, ['quick']);
    } finally {
      await s.dispose();
    }
  });

  it('two clicks on Start with the same input start it once', async () => {
    const started: string[] = [];
    const s = service(path.join(tmpRoot, 'hub-twice'), slowQuickTunnel(started));
    const input = { tunnelMode: 'named', displayName: 'Host', namedToken: token, namedPublicUrl: 'https://squad.example.com' } as const;
    try {
      await Promise.all([s.enableHost({ ...input }), s.enableHost({ ...input })]);
      assert.deepEqual(started, ['named']);
    } finally {
      await s.dispose();
    }
  });

  it('the note about a new address ends when that address was copied', async () => {
    const s = service(path.join(tmpRoot, 'hub-address'), slowQuickTunnel([]));
    try {
      await s.enableHost({ tunnelMode: 'named', displayName: 'Host', namedToken: token, namedPublicUrl: 'https://squad.example.com' });
      (s as unknown as { addressChanged: boolean }).addressChanged = true;
      assert.equal((await s.confirmAddressCopied('https://older.example.com')).host.addressChanged, true);
      assert.equal((await s.confirmAddressCopied('https://squad.example.com')).host.addressChanged, false);
    } finally {
      await s.dispose();
    }
  });
});

describe('the tray script', () => {
  it('starts with the byte order mark: without it Windows PowerShell 5.1 cannot read the file', () => {
    const script = fs.readFileSync(fileURLToPath(new URL('../../../scripts/zeroframe-tray.ps1', import.meta.url)));
    assert.deepEqual([...script.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  });
});

describe('an update that goes wrong keeps the old version and says why', () => {
  const base = 'https://github.com/ghostarun/zeroframe-releases/releases/download/v99.0.0';
  const name = 'ZeroFrame-Setup-v99.0.0.exe';
  const installer = crypto.randomBytes(50_000);
  const sha = crypto.createHash('sha256').update(installer).digest('hex');
  after(() => resetUpdateCheckCacheForTest());

  const run = (serve: () => Response, outputDir = fs.mkdtempSync(path.join(tmpRoot, 'upd-'))) => {
    resetUpdateCheckCacheForTest();
    let downloads = 0;
    const fetchFn = (async (url: string) => {
      if (url.includes('api.github.com')) {
        return Response.json({
          tag_name: 'v99.0.0',
          assets: [
            { name, size: installer.length, browser_download_url: `${base}/${name}` },
            { name: 'SHA256SUMS.txt', browser_download_url: `${base}/SHA256SUMS.txt` },
          ],
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) return new Response(`${sha}  ${name}\n`);
      downloads += 1;
      return serve();
    }) as unknown as typeof fetch;
    return { outputDir, downloads: () => downloads, done: downloadVerifiedInstallerUpdate({ fetchFn, outputDir, retryWaitsMs: [1] }) };
  };

  it('wrong checksum: the file is deleted', async () => {
    const r = run(() => new Response(crypto.randomBytes(50_000)));
    await assert.rejects(r.done, /^Error: The downloaded update is damaged, so it was deleted/);
    assert.deepEqual(fs.readdirSync(r.outputDir), []);
  });

  it('full drive: says so and leaves no half file', async (t) => {
    const open = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
      const file = await open(...args);
      file.write = (async () => {
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }) as unknown as typeof file.write;
      return file;
    });
    const r = run(() => new Response(new Uint8Array(installer)));
    await assert.rejects(r.done, /^Error: There is not enough free space/);
    assert.deepEqual(fs.readdirSync(r.outputDir), []);
  });

  it('an update that is already there and complete is not downloaded again', async () => {
    const first = run(() => new Response(new Uint8Array(installer)));
    await first.done;
    const again = run(() => new Response('no', { status: 500 }), first.outputDir);
    assert.equal((await again.done).sha256, sha);
    assert.equal(again.downloads(), 0);
    fs.writeFileSync((await again.done).filePath, 'damaged');
    const repaired = run(() => new Response(new Uint8Array(installer)), first.outputDir);
    assert.equal((await repaired.done).sizeBytes, installer.length);
    assert.equal(repaired.downloads(), 1);
  });
});
