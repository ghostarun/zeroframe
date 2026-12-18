import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildOrganizedClipPath,
  organizeSavedClipFile,
  sanitizeFolderName,
} from '../src/services/clipOrganizer.js';

test('sanitizeFolderName maps known games and cleans custom names', () => {
  assert.equal(sanitizeFolderName('overwatch2'), 'Overwatch 2');
  assert.equal(sanitizeFolderName('valorant'), 'VALORANT');
  assert.equal(sanitizeFolderName('the_finals'), 'THE FINALS');
  assert.equal(sanitizeFolderName('universal'), 'Desktop');
  assert.equal(sanitizeFolderName('desktop'), 'Desktop');
  assert.equal(sanitizeFolderName('My: Cool/Game?.'), 'My Cool Game');
  assert.equal(sanitizeFolderName('   '), 'Desktop');
});

test('buildOrganizedClipPath builds game folder and named file', () => {
  const p = buildOrganizedClipPath('F:\\CLIPS\\Zeroframe', {
    game: 'valorant',
    mode: 'Match',
    timestamp: new Date(2026, 11, 18, 6, 15, 0),
    ext: '.mkv',
  });
  assert.equal(
    p,
    path.join('F:\\CLIPS\\Zeroframe', 'VALORANT', '2026-12-18_06-15-00_VALORANT_Match.mkv'),
  );
});

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zf-organizer-'));
}

test('organizeSavedClipFile moves into game folder and handles collisions', () => {
  delete process.env.ZEROFRAME_CHANNEL;
  delete process.env.ZEROFRAME_LIBRARY_READONLY;
  const dir = tmpDir();
  try {
    const ts = new Date(2026, 11, 18, 6, 15, 0);
    const a = path.join(dir, 'a.mkv');
    const b = path.join(dir, 'b.mkv');
    fs.writeFileSync(a, 'a');
    fs.writeFileSync(b, 'b');
    const r1 = organizeSavedClipFile(a, dir, { game: 'valorant', mode: 'Match', timestamp: ts });
    const r2 = organizeSavedClipFile(b, dir, { game: 'valorant', mode: 'Match', timestamp: ts });
    assert.equal(r1, path.join(dir, 'VALORANT', '2026-12-18_06-15-00_VALORANT_Match.mkv'));
    assert.equal(r2, path.join(dir, 'VALORANT', '2026-12-18_06-15-00_VALORANT_Match-2.mkv'));
    assert.equal(fs.existsSync(a), false);
    assert.equal(fs.readFileSync(r1, 'utf8'), 'a');
    assert.equal(fs.readFileSync(r2, 'utf8'), 'b');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('organizeSavedClipFile returns original path in read-only mode or on failure', () => {
  const dir = tmpDir();
  try {
    const a = path.join(dir, 'a.mkv');
    fs.writeFileSync(a, 'a');
    process.env.ZEROFRAME_CHANNEL = 'canary';
    assert.equal(organizeSavedClipFile(a, dir, { game: 'valorant' }), a);
    assert.equal(fs.existsSync(a), true);
    delete process.env.ZEROFRAME_CHANNEL;
    const missing = path.join(dir, 'missing.mkv');
    assert.equal(organizeSavedClipFile(missing, dir, { game: 'valorant' }), missing);
  } finally {
    delete process.env.ZEROFRAME_CHANNEL;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
