import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CloudflaredManager, installBinary, parseQuickTunnelUrl, buildCloudflaredArgs, type PinnedRelease,
} from '../src/squad/cloudflaredManager.js';
import type { TunnelStatus } from '../src/squad/contracts.js';

// A tiny fake cloudflared: records argv/env to FAKE_OUT, then behaves per FAKE_BEHAVIOR.
const FAKE_SCRIPT = `
const fs = require('node:fs');
const out = process.env.FAKE_OUT;
fs.writeFileSync(out, JSON.stringify({
  argv: process.argv.slice(2),
  tunnelToken: process.env.TUNNEL_TOKEN ?? null,
  home: process.env.HOME ?? null,
  userprofile: process.env.USERPROFILE ?? null,
  otherTunnelVars: Object.keys(process.env).filter((k) => k.toUpperCase().startsWith('TUNNEL_') && k !== 'TUNNEL_TOKEN'),
  cwd: process.cwd(),
}));
const b = process.env.FAKE_BEHAVIOR || 'quick';
const log = (s) => process.stderr.write(new Date().toISOString() + ' INF ' + s + '\\n');
if (b === 'quick') {
  log('Requesting new quick Tunnel on trycloudflare.com...');
  setTimeout(() => {
    log('+--------------------------------------------------------------------------------------------+');
    log('|  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |');
    log('|  https://brave-otter-sample-quiet.trycloudflare.com                                        |');
  }, 50);
} else if (b === 'named') {
  setTimeout(() => log('Registered tunnel connection connIndex=0 connection=abc event=0 ip=198.41.200.13 location=maa01 protocol=http2'), 50);
} else if (b === 'silent') {
  log('Starting tunnel...');
} else if (b === 'crash') {
  log('failed to parse config');
  process.exit(3);
}
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`;

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zf-cfd-test-'));
}

function setup(behavior: string, extraEnv: Record<string, string> = {}) {
  const root = tmpDir();
  const toolsDir = path.join(root, 'tools');
  const bin = path.join(root, 'fake-cloudflared.cjs');
  fs.writeFileSync(bin, FAKE_SCRIPT);
  const outFile = path.join(root, 'out.json');
  const mgr = new CloudflaredManager({
    toolsDir, binaryPath: bin, pathEnv: '', startTimeoutMs: 8_000, stopGraceMs: 2_000,
    restartBackoff: { minMs: 50, maxMs: 50, maxRestarts: 0 },
    baseEnv: { ...process.env, FAKE_OUT: outFile, FAKE_BEHAVIOR: behavior, ...extraEnv },
  });
  const recorded = () => JSON.parse(fs.readFileSync(outFile, 'utf8')) as {
    argv: string[]; tunnelToken: string | null; home: string; userprofile: string; otherTunnelVars: string[]; cwd: string;
  };
  return { root, toolsDir, bin, mgr, recorded };
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(fn: () => boolean, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return fn();
}

test('parseQuickTunnelUrl extracts the tunnel URL and ignores api.trycloudflare.com', () => {
  assert.equal(parseQuickTunnelUrl('ERR POST https://api.trycloudflare.com/tunnel failed'), null);
  assert.equal(parseQuickTunnelUrl('|  https://Foo-Bar-1.trycloudflare.com   |'), 'https://foo-bar-1.trycloudflare.com');
  assert.equal(parseQuickTunnelUrl('nothing here'), null);
  assert.deepEqual(buildCloudflaredArgs('named', 4440), ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run']);
});

test('quick tunnel: parses URL from stderr, enforces flags, isolates HOME, writes + cleans PID file', async () => {
  const { toolsDir, mgr, recorded } = setup('quick', { TUNNEL_ORIGIN_CERT: 'C:\\leak\\cert.pem', TUNNEL_TOKEN: 'inherited-should-be-stripped-xxxxxxxx' });
  const states: string[] = [];
  mgr.on('status', (s: TunnelStatus) => states.push(s.state));

  const st = await mgr.start({ mode: 'quick', targetPort: 4440 });
  assert.equal(st.state, 'online');
  assert.equal(st.publicUrl, 'https://brave-otter-sample-quiet.trycloudflare.com');
  assert.ok(st.pid && st.pid > 0);
  assert.ok(states.includes('starting'));

  const rec = recorded();
  assert.deepEqual(rec.argv, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', 'http://127.0.0.1:4440']);
  assert.equal(rec.tunnelToken, null, 'inherited TUNNEL_TOKEN must be stripped in quick mode');
  assert.deepEqual(rec.otherTunnelVars, [], 'inherited TUNNEL_* config must be stripped');
  const home = path.join(toolsDir, 'cloudflared-home');
  assert.equal(path.resolve(rec.home), path.resolve(home));
  assert.equal(path.resolve(rec.userprofile), path.resolve(home));

  const pidFile = path.join(toolsDir, 'cloudflared.pid');
  assert.ok(fs.existsSync(pidFile));
  assert.equal(JSON.parse(fs.readFileSync(pidFile, 'utf8')).pid, st.pid);

  await mgr.stop();
  assert.equal(fs.existsSync(pidFile), false, 'PID file removed on stop');
  assert.ok(await waitFor(() => !alive(st.pid!)), 'child process terminated');
  const after = mgr.status();
  assert.equal(after.state, 'stopped');
  assert.equal(after.pid, null);
  assert.equal(after.publicUrl, null);
});

test('named tunnel: TUNNEL_TOKEN passed via env only, never argv; status never carries token', async () => {
  const { mgr, recorded } = setup('named');
  const token = 'eyJhIjoiZmFrZS1hY2NvdW50IiwidCI6ImZha2UtdHVubmVsIiwicyI6InNlY3JldCJ9';
  const st = await mgr.start({ mode: 'named', localPort: 4442, namedToken: token, namedPublicUrl: 'https://squad.example.com/' });
  assert.equal(st.state, 'online');
  assert.equal(st.publicUrl, 'https://squad.example.com');

  const rec = recorded();
  assert.equal(rec.tunnelToken, token, 'token delivered via env');
  assert.ok(!rec.argv.some((a) => a.includes(token)), 'token must not appear in argv');
  assert.ok(!rec.argv.includes('--token'));
  assert.deepEqual(rec.argv, ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run']);
  assert.ok(!JSON.stringify(mgr.status()).includes(token), 'status must not leak token');

  await mgr.stop();
  assert.ok(await waitFor(() => !alive(st.pid!)));
});

test('named tunnel rejects missing token / non-https public URL', async () => {
  const { mgr } = setup('named');
  await assert.rejects(mgr.start({ mode: 'named', targetPort: 4440, namedPublicUrl: 'https://x.example.com' }), /token/);
  await assert.rejects(mgr.start({ mode: 'named', targetPort: 4440, namedToken: 'a'.repeat(40), namedPublicUrl: 'http://x.example.com' }), /https/);
});

test('start times out when no URL appears and kills the child', async () => {
  const { root, bin, toolsDir } = setup('silent');
  const mgr = new CloudflaredManager({
    toolsDir, binaryPath: bin, pathEnv: '', startTimeoutMs: 600,
    baseEnv: { ...process.env, FAKE_OUT: path.join(root, 'o.json'), FAKE_BEHAVIOR: 'silent' },
  });
  await assert.rejects(mgr.start({ mode: 'quick', targetPort: 4440 }), /did not come online/);
  assert.equal(mgr.status().state, 'error');
  await mgr.stop();
  assert.equal(fs.existsSync(path.join(toolsDir, 'cloudflared.pid')), false);
});

test('start rejects when cloudflared exits before online', async () => {
  const { mgr } = setup('crash');
  await assert.rejects(mgr.start({ mode: 'quick', targetPort: 4440 }), /exited before online.*failed to parse config/);
});

test('reapOrphans kills a stale PID from a previous dev run and removes the PID file', async () => {
  const toolsDir = path.join(tmpDir(), 'tools');
  fs.mkdirSync(toolsDir, { recursive: true });
  const orphan = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((r) => orphan.once('spawn', r));
  const pid = orphan.pid!;
  fs.writeFileSync(path.join(toolsDir, 'cloudflared.pid'), JSON.stringify({ pid, imageName: path.basename(process.execPath), binaryPath: 'x', startedAtMs: 0 }));

  const mgr = new CloudflaredManager({ toolsDir, pathEnv: '' });
  const n = await mgr.reapOrphans();
  assert.equal(n, 1);
  assert.ok(await waitFor(() => !alive(pid)));
  assert.equal(fs.existsSync(path.join(toolsDir, 'cloudflared.pid')), false);

  // A PID file pointing at a process that is NOT ours (image mismatch) is removed but the process is spared.
  const bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise((r) => bystander.once('spawn', r));
  fs.writeFileSync(path.join(toolsDir, 'cloudflared.pid'), JSON.stringify({ pid: bystander.pid, imageName: 'cloudflared.exe', binaryPath: 'x', startedAtMs: 0 }));
  assert.equal(await mgr.reapOrphans(), 0);
  assert.ok(alive(bystander.pid!));
  assert.equal(fs.existsSync(path.join(toolsDir, 'cloudflared.pid')), false);
  bystander.kill('SIGKILL');
});

test('resolveBinary prefers toolsDir install, then PATH', () => {
  const root = tmpDir();
  const toolsDir = path.join(root, 'tools');
  const pathDir = path.join(root, 'bin');
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.mkdirSync(pathDir, { recursive: true });
  const name = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const mgr = new CloudflaredManager({ toolsDir, pathEnv: pathDir });
  assert.equal(mgr.resolveBinary(), null);
  fs.writeFileSync(path.join(pathDir, name), 'x');
  assert.equal(mgr.resolveBinary(), path.join(pathDir, name));
  fs.writeFileSync(path.join(toolsDir, name), 'x');
  assert.equal(mgr.resolveBinary(), path.join(toolsDir, name));
});

test('installBinary verifies SHA-256: mismatch rejects and leaves nothing behind; match installs', async () => {
  const dir = tmpDir();
  const dest = path.join(dir, 'cloudflared.exe');
  const payload = Buffer.from('fake cloudflared binary payload '.repeat(1000));
  const good = createHash('sha256').update(payload).digest('hex');
  const urls: string[] = [];
  const fetchFn = async (url: string) => { urls.push(url); return new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } }); };

  const badRelease: PinnedRelease = { version: 'test', url: 'https://example.invalid/cloudflared.exe', sha256: '0'.repeat(64), sizeBytes: null };
  await assert.rejects(installBinary({ destPath: dest, release: badRelease, fetchFn }), /SHA-256 mismatch/);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.existsSync(`${dest}.partial`), false);
  assert.deepEqual(urls, ['https://example.invalid/cloudflared.exe']);

  const pct: number[] = [];
  const res = await installBinary({ destPath: dest, release: { ...badRelease, sha256: good, sizeBytes: payload.length }, fetchFn, onProgress: (p) => pct.push(p) });
  assert.equal(res.sha256, good);
  assert.deepEqual(fs.readFileSync(dest), payload);
  assert.equal(pct.at(-1), 100);

  await assert.rejects(
    installBinary({ destPath: dest, release: { ...badRelease, sha256: good }, fetchFn: async () => new Response('nope', { status: 404 }) }),
    /HTTP 404/,
  );
  assert.deepEqual(fs.readFileSync(dest), payload, 'failed install leaves existing binary intact');
});

test('manager.install uses pinned release via injected fetch and updates status', async () => {
  const toolsDir = path.join(tmpDir(), 'tools');
  const payload = Buffer.from('binary');
  const release: PinnedRelease = { version: '9.9.9', url: 'https://example.invalid/c.exe', sha256: createHash('sha256').update(payload).digest('hex'), sizeBytes: payload.length };
  const mgr = new CloudflaredManager({ toolsDir, pathEnv: '', release, fetchFn: async () => new Response(payload) });
  const p = await mgr.install();
  assert.ok(fs.existsSync(p));
  const st = mgr.status();
  assert.equal(st.binaryPath, p);
  assert.equal(st.binaryVersion, '9.9.9');
  assert.equal(st.state, 'stopped');

  const bad = new CloudflaredManager({ toolsDir: path.join(tmpDir(), 't'), pathEnv: '', release: { ...release, sha256: 'f'.repeat(64) }, fetchFn: async () => new Response(payload) });
  await assert.rejects(bad.install(), /SHA-256 mismatch/);
  assert.equal(bad.status().state, 'error');
});
