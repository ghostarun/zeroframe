// v10.0.0: the player's own background pictures.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { readPicture } from '../src/backgrounds.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';

const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
};
const png = (w: number, h: number, pad = 10) => {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', head), chunk('IDAT', Buffer.alloc(pad)), chunk('IEND', Buffer.alloc(0))]);
};
const seg = (marker: number, data: Buffer) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([head, data]);
};
const jpeg = (w: number, h: number, orientation = 1) => {
  const exif = Buffer.from('Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\0\0\0\0\0\0\0\0', 'latin1');
  exif.writeUInt16LE(orientation, 24);
  const sof = Buffer.alloc(15);
  sof[0] = 8;
  sof.writeUInt16BE(h, 1);
  sof.writeUInt16BE(w, 3);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xe1, exif), seg(0xc2, sof), seg(0xda, Buffer.alloc(10)), Buffer.from([1, 2, 3, 0xff, 0xd9])]);
};
const webp = (kind: 'VP8X' | 'VP8L' | 'VP8 ', w: number, h: number) => {
  const b = Buffer.alloc(40);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(32, 4);
  b.write(`WEBP${kind}`, 8, 'latin1');
  if (kind === 'VP8X') {
    b.writeUIntLE(w - 1, 24, 3);
    b.writeUIntLE(h - 1, 27, 3);
  } else if (kind === 'VP8L') {
    b[20] = 0x2f;
    b.writeUInt32LE(((w - 1) | ((h - 1) << 14)) >>> 0, 21);
  } else {
    b.writeUIntLE(0x2a019d, 23, 3);
    b.writeUInt16LE(w, 26);
    b.writeUInt16LE(h, 28);
  }
  return b;
};

const open: Array<() => Promise<void>> = [];
const savedState = process.env.ZEROFRAME_STATE_DIR;
afterEach(async () => {
  while (open.length) await open.pop()!();
  if (savedState === undefined) delete process.env.ZEROFRAME_STATE_DIR;
  else process.env.ZEROFRAME_STATE_DIR = savedState;
});

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-look-'));
  process.env.ZEROFRAME_STATE_DIR = path.join(dir, 'state');
  const db = new ZeroFrameDB(path.join(dir, 'test.sqlite'));
  db.updateSettings({ clipsDir: path.join(dir, 'clips') });
  const ctx = new ControllerContext({ db, backend: new MockCaptureBackend({ clipsDir: path.join(dir, 'clips') }) });
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/look/backgrounds`;
  open.push(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    ctx.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const send = async (body: Buffer, type = 'image/jpeg', headers: Record<string, string> = {}) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': type, ...headers }, body: new Uint8Array(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const list = async () => (await (await fetch(url)).json()) as { items: any[]; rules: any };
  return { dir, url, send, list };
}

describe('v10.0.0 background pictures', () => {
  it('reads type and size from the bytes', () => {
    assert.deepEqual(readPicture(png(1920, 1080)), { ext: 'png', width: 1920, height: 1080 });
    assert.deepEqual(readPicture(jpeg(2560, 1440)), { ext: 'jpg', width: 2560, height: 1440 });
    assert.deepEqual(readPicture(jpeg(2560, 1440, 6)), { ext: 'jpg', width: 1440, height: 2560 });
    for (const kind of ['VP8X', 'VP8L', 'VP8 '] as const) assert.deepEqual(readPicture(webp(kind, 1600, 900)), { ext: 'webp', width: 1600, height: 900 });
  });

  it('keeps, shows and removes a picture', async () => {
    const s = await setup();
    const bytes = png(1920, 1080);
    const { status, body } = await s.send(bytes, 'image/jpeg');
    assert.equal(status, 201);
    assert.deepEqual([body.item.width, body.item.height, body.item.bytes], [1920, 1080, bytes.length]);
    const { items, rules } = await s.list();
    assert.deepEqual(items, [body.item]);
    assert.deepEqual(rules, { minWidth: 1280, minHeight: 720, maxBytes: 26214400, types: ['image/jpeg', 'image/png', 'image/webp'], maxItems: 12 });
    const img = await fetch(`${s.url}/${body.item.id}/image`);
    assert.equal(img.headers.get('content-type'), 'image/png', 'the real type, not the claimed one');
    assert.match(img.headers.get('cache-control')!, /max-age=31536000/);
    assert.ok(Buffer.from(await img.arrayBuffer()).equals(bytes));
    assert.equal((await fetch(`${s.url}/${body.item.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(`${s.url}/${body.item.id}/image`)).status, 404);
    assert.deepEqual((await s.list()).items, []);
  });

  it('refuses what cannot be used, with a sentence', async () => {
    const s = await setup();
    const code = async (b: Buffer, type?: string) => {
      const r = await s.send(b, type);
      assert.equal(r.status, 400);
      assert.match(r.body.error, /^[A-Z].*\.$/);
      return r.body.code;
    };
    assert.equal(await code(png(1279, 720)), 'too_small');
    assert.equal(await code(png(1280, 719)), 'too_small');
    assert.equal(await code(Buffer.from('GIF89a, but its name ends with .jpg')), 'wrong_type');
    assert.equal(await code(Buffer.from('<svg xmlns="x"></svg>'), 'image/svg+xml'), 'wrong_type');
    assert.equal(await code(png(1920, 1080), 'application/octet-stream'), 'wrong_type');
    assert.equal(await code(png(1920, 1080).subarray(0, 50)), 'broken');
    assert.equal(await code(jpeg(1920, 1080).subarray(0, -2)), 'broken');
    assert.equal(await code(webp('VP8X', 1920, 1080).subarray(0, 34)), 'broken');
    assert.equal(await code(Buffer.alloc(0)), 'broken');
    assert.equal(await code(png(40_000, 40_000)), 'too_big');
    assert.equal(await code(png(1920, 1080, 26_214_400)), 'too_big');
    assert.deepEqual((await s.list()).items, []);
  });

  it('takes 12 pictures', async () => {
    const s = await setup();
    for (let i = 0; i < 12; i += 1) assert.equal((await s.send(jpeg(1920, 1080))).status, 201);
    assert.equal((await s.send(jpeg(1920, 1080))).body.code, 'too_many');
    assert.equal((await s.list()).items.length, 12);
  });

  it('an id cannot lead out of the folder, and other websites are refused', async () => {
    const s = await setup();
    await s.send(jpeg(1920, 1080));
    for (const id of ['..%2F..%2Ftest.sqlite', '..%5Ctest.sqlite', '%2e%2e', 'test.sqlite']) {
      assert.equal((await fetch(`${s.url}/${id}/image`)).status, 404);
      assert.equal((await fetch(`${s.url}/${id}`, { method: 'DELETE' })).status, 404);
    }
    assert.ok(fs.existsSync(path.join(s.dir, 'test.sqlite')));
    assert.equal((await s.send(jpeg(1920, 1080), 'image/jpeg', { origin: 'https://evil.example' })).status, 403);
  });

  it('works in a read-only library', async () => {
    const s = await setup();
    const prev = process.env.ZEROFRAME_LIBRARY_READONLY;
    process.env.ZEROFRAME_LIBRARY_READONLY = '1';
    try {
      const { status, body } = await s.send(webp('VP8X', 1920, 1080), 'image/webp');
      assert.equal(status, 201);
      assert.equal((await fetch(`${s.url}/${body.item.id}`, { method: 'DELETE' })).status, 200);
    } finally {
      if (prev === undefined) delete process.env.ZEROFRAME_LIBRARY_READONLY;
      else process.env.ZEROFRAME_LIBRARY_READONLY = prev;
    }
  });
});
