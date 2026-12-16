import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { SquadError, type MediaProbeSummary, type UploadInitRequest } from '../src/squad/contracts.js';
import { SquadHubStore, SQUAD_HUB_DB_FILENAME } from '../src/squad/hubDb.js';
import {
  hashTokenSha256,
  hostKeyFingerprint,
  signChallenge,
  validateMp4MagicBytes,
  verifyChallengeSignature,
} from '../src/squad/tokens.js';
import { SquadVault, isPathInsideRoot } from '../src/squad/vault.js';

const tmpRoots: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-squad-w1-'));
  tmpRoots.push(d);
  return d;
}
after(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');

class Clock {
  constructor(public t = Date.parse('2026-12-17T00:00:00.000Z')) {}
  now = () => this.t;
  advance(ms: number) { this.t += ms; }
}

function openStore(dir: string, extra: Partial<ConstructorParameters<typeof SquadHubStore>[0]> = {}) {
  return new SquadHubStore({ dbPath: path.join(dir, SQUAD_HUB_DB_FILENAME), hubName: 'Test Hub', chunkSizeBytes: 64, ...extra });
}

/** Minimal ISO-BMFF: ftyp(isom) + free + mdat(payload). */
function makeMp4(payloadBytes: number): Buffer {
  const ftyp = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'latin1'), Buffer.from([0, 0, 2, 0]), Buffer.from('isommp42', 'latin1')]);
  const free = Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from('free', 'latin1')]);
  const payload = crypto.randomBytes(payloadBytes);
  const mdatHead = Buffer.alloc(8);
  mdatHead.writeUInt32BE(8 + payloadBytes, 0);
  mdatHead.write('mdat', 4, 'latin1');
  return Buffer.concat([ftyp, free, mdatHead, payload]);
}

const okProbe = async (): Promise<MediaProbeSummary> => ({
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2', durationSec: 12.5, videoCodec: 'h264', width: 1920, height: 1080, audioCodecs: ['aac'], sizeBytes: 0,
});
const copyRemux = async (src: string, dst: string) => { fs.copyFileSync(src, dst); };

function initReq(file: Buffer, over: Partial<UploadInitRequest> = {}): UploadInitRequest {
  return {
    clientUploadId: `cli_${crypto.randomBytes(8).toString('hex')}`, fileName: 'clip.mp4', totalBytes: file.length,
    sha256: sha(file), kind: 'shared_clip', title: 'Ace clutch', includesDiscordAudio: false, ...over,
  };
}

async function uploadAll(store: SquadHubStore, vault: SquadVault, uploadId: string, file: Buffer) {
  let s = store.getUpload(uploadId)!;
  for (let i = 0; i < s.chunkCount; i++) {
    const part = file.subarray(i * s.chunkSize, Math.min(file.length, (i + 1) * s.chunkSize));
    const { sha256 } = await vault.writeChunk(s, i, Buffer.from(part), sha(part));
    s = store.markChunk(uploadId, i, sha256);
  }
  return s;
}

function assertSquadError(fn: () => unknown, code: string, status?: number) {
  assert.throws(fn, (e: unknown) => e instanceof SquadError && e.code === code && (status === undefined || e.httpStatus === status));
}
async function assertSquadReject(p: Promise<unknown>, code: string, status?: number) {
  await assert.rejects(p, (e: unknown) => e instanceof SquadError && e.code === code && (status === undefined || e.httpStatus === status));
}

// =====================================================================================
describe('SquadHubStore: schema, config, Ed25519 identity, epoch', () => {
  it('uses a separate WAL db at user_version 2 and persists Ed25519 identity + epoch across reopen', () => {
    const dir = tmpDir();
    const store = openStore(dir);
    const id1 = store.getHostIdentity();
    assert.match(id1.publicKeyPem, /BEGIN PUBLIC KEY/);
    assert.match(id1.privateKeyPem, /BEGIN PRIVATE KEY/);
    assert.equal(crypto.createPublicKey(id1.publicKeyPem).asymmetricKeyType, 'ed25519');
    assert.equal(id1.sessionEpoch, 1);
    const sig = signChallenge(id1.privateKeyPem, 'hello');
    assert.ok(verifyChallengeSignature(id1.publicKeyPem, 'hello', sig));

    assert.equal(store.advanceSessionEpoch(), 2);
    assert.equal(store.advanceSessionEpoch(), 3);
    const cfg = store.getConfig();
    assert.equal(cfg.hubName, 'Test Hub');
    assert.ok(cfg.hubId.startsWith('hub_'));
    assert.equal(Buffer.from(cfg.signingKeyB64, 'base64').length, 32);
    store.close();

    const reopened = openStore(dir, { hubName: 'Ignored On Reopen' });
    const id2 = reopened.getHostIdentity();
    assert.equal(id2.publicKeyPem, id1.publicKeyPem);
    assert.equal(id2.privateKeyPem, id1.privateKeyPem);
    assert.equal(hostKeyFingerprint(id2.publicKeyPem), hostKeyFingerprint(id1.publicKeyPem));
    assert.equal(id2.sessionEpoch, 3, 'epoch is monotonic + persisted');
    assert.equal(reopened.advanceSessionEpoch(), 4);
    assert.deepEqual(reopened.getConfig(), cfg);
    reopened.close();

    const raw = new DatabaseSync(path.join(dir, SQUAD_HUB_DB_FILENAME));
    assert.equal(Number(raw.prepare('PRAGMA user_version').get()!.user_version), 2);
    assert.equal(String(raw.prepare('PRAGMA journal_mode').get()!.journal_mode).toLowerCase(), 'wal');
    raw.close();
  });

  it('updateConfig validates + persists, never touches hubId/signingKey', () => {
    const store = openStore(tmpDir());
    const before = store.getConfig();
    const next = store.updateConfig({ hubName: '  Night Squad  ', maxVaultBytes: 5000, tunnelMode: 'quick' });
    assert.equal(next.hubName, 'Night Squad');
    assert.equal(next.maxVaultBytes, 5000);
    assert.equal(next.hubId, before.hubId);
    assert.equal(next.signingKeyB64, before.signingKeyB64);
    assertSquadError(() => store.updateConfig({ maxVaultBytes: -1 }), 'invalid_request');
    assertSquadError(() => store.updateConfig({ tunnelMode: 'bogus' as never }), 'invalid_request');
    store.close();
  });
});

// =====================================================================================
describe('SquadHubStore: members + invites', () => {
  it('host member is created once; token rotation bumps authVersion', () => {
    const store = openStore(tmpDir());
    const first = store.ensureHostMember('Host');
    assert.ok(first.token);
    assert.equal(first.member.role, 'host');
    const again = store.ensureHostMember('Host');
    assert.equal(again.token, null);
    assert.equal(again.member.id, first.member.id);
    assert.equal(store.authenticateMember(first.token!)?.id, first.member.id);
    const rotated = store.rotateHostToken();
    assert.equal(store.authenticateMember(first.token!), null);
    const m = store.authenticateMember(rotated)!;
    assert.equal(m.authVersion, first.member.authVersion + 1);
    assert.equal(store.getMemberByTokenHash(hashTokenSha256(rotated))?.id, m.id);
    assertSquadError(() => store.revokeMember(m.id), 'forbidden', 403);
    store.close();
  });

  it('redeem respects maxUses, accepts normalized codes, and emits member_joined feed', () => {
    const store = openStore(tmpDir());
    const host = store.ensureHostMember('Host').member;
    const { invite, code } = store.createInvite({ createdBy: host.id, maxUses: 2, expiresInMs: 3_600_000 });
    assert.match(code, /^ZF-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.ok(!invite.codeHint.includes(code.slice(3, 7)), 'hint does not leak the full code');

    const a = store.redeemInvite(code.toLowerCase(), 'Alpha');
    const b = store.redeemInvite(code.replace(/-/g, ''), 'Bravo');
    assert.ok(a && b);
    assert.notEqual(a.member.colorHex, b.member.colorHex);
    assert.equal(store.redeemInvite(code, 'Charlie'), null, 'exhausted');
    assert.equal(store.listInvites()[0].uses, 2);
    assert.equal(store.redeemInvite('ZF-AAAA-AAAA', 'Nope'), null);
    assertSquadError(() => store.redeemInvite(code, '   '), 'invalid_request');

    const feed = store.listFeed(a.member.id, null, 10);
    assert.equal(feed.items.filter((i) => i.type === 'member_joined').length, 2);
    assert.ok(!('memberToken' in feed.items[0].actor));
    store.close();
  });

  it('expired and revoked invites cannot be redeemed', () => {
    const clock = new Clock();
    const store = openStore(tmpDir(), { now: clock.now });
    const host = store.ensureHostMember('Host').member;
    const exp = store.createInvite({ createdBy: host.id, maxUses: 5, expiresInMs: 60_000 });
    const rev = store.createInvite({ createdBy: host.id, maxUses: 5, expiresInMs: 60_000 });
    store.revokeInvite(rev.invite.id);
    assert.equal(store.redeemInvite(rev.code, 'X'), null);
    clock.advance(60_001);
    assert.equal(store.redeemInvite(exp.code, 'X'), null);
    assert.equal(store.listInvites().find((i) => i.id === exp.invite.id)!.uses, 0);
    assertSquadError(() => store.createInvite({ createdBy: host.id, maxUses: 0, expiresInMs: 1 }), 'invalid_request');
    store.close();
  });

  it('revokeMember marks revoked, bumps authVersion, and blocks auth', () => {
    const clock = new Clock();
    const store = openStore(tmpDir(), { now: clock.now });
    const host = store.ensureHostMember('Host').member;
    const { code } = store.createInvite({ createdBy: host.id, maxUses: 1, expiresInMs: 60_000 });
    const joined = store.redeemInvite(code, 'Mate')!;
    const authed = store.authenticateMember(joined.token)!;
    assert.ok(authed.lastSeenAt);
    const revoked = store.revokeMember(joined.member.id)!;
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.authVersion, joined.member.authVersion + 1);
    assert.equal(store.authenticateMember(joined.token), null);
    assert.equal(store.revokeMember('mem_missing'), null);
    assert.equal(store.listMembers().length, 2);
    store.close();
  });
});

// =====================================================================================
describe('SquadHubStore: uploads, markChunk conflicts, finalize, shares, feed', () => {
  it('createUpload is idempotent on clientUploadId and rejects conflicting re-init (409) and over-quota (507)', () => {
    const store = openStore(tmpDir(), { maxVaultBytes: 1000 });
    const file = makeMp4(200);
    const req = initReq(file);
    const s1 = store.createUpload('mem_a', req);
    assert.equal(s1.state, 'receiving');
    assert.equal(s1.chunkCount, Math.ceil(file.length / 64));
    assert.equal(store.createUpload('mem_a', req).id, s1.id);
    assert.equal(store.getUploadByClientId('mem_a', req.clientUploadId)?.id, s1.id);
    assertSquadError(() => store.createUpload('mem_a', { ...req, totalBytes: req.totalBytes + 1 }), 'upload_conflict', 409);
    assert.notEqual(store.createUpload('mem_b', req).id, s1.id, 'idempotency key is owner-scoped');
    assert.equal(store.vaultUsedBytes(), file.length * 2, 'reservations count toward quota');
    assertSquadError(() => store.createUpload('mem_a', initReq(makeMp4(600))), 'quota_exceeded', 507);
    assertSquadError(() => store.createUpload('mem_a', { ...req, clientUploadId: 'short' }), 'invalid_request');
    assertSquadError(() => store.createUpload('mem_a', { ...initReq(file), sha256: 'nothex' }), 'invalid_request');
    store.close();
  });

  it('markChunk persists digests, is idempotent, and throws 409 upload_conflict on a different digest', () => {
    const store = openStore(tmpDir());
    const s = store.createUpload('mem_a', initReq(makeMp4(200)));
    const d1 = sha('one');
    const d2 = sha('two');
    const after1 = store.markChunk(s.id, 0, d1);
    assert.deepEqual(after1.receivedChunks, [0]);
    assert.equal(after1.chunkSha256[0], d1);
    assert.deepEqual(store.markChunk(s.id, 0, d1.toUpperCase()).receivedChunks, [0]);
    assertSquadError(() => store.markChunk(s.id, 0, d2), 'upload_conflict', 409);
    assert.equal(store.getUpload(s.id)!.chunkSha256[0], d1, 'original digest kept');
    assertSquadError(() => store.markChunk(s.id, s.chunkCount, d1), 'invalid_request');
    assertSquadError(() => store.markChunk('upl_missing', 0, d1), 'not_found', 404);
    assertSquadError(() => store.setUploadState(s.id, 'finalizing'), 'upload_incomplete');
    store.close();
  });

  it('expired sessions refuse new chunks', () => {
    const clock = new Clock();
    const store = openStore(tmpDir(), { now: clock.now });
    const s = store.createUpload('mem_a', initReq(makeMp4(100)));
    clock.advance(24 * 3600_000 + 1);
    assertSquadError(() => store.markChunk(s.id, 0, sha('x')), 'upload_expired', 410);
    assert.deepEqual(store.listExpiredUploads(clock.t).map((u) => u.id), [s.id]);
    store.close();
  });

  it('shares resolve by token only, count views, expire and revoke; reactions surface in feed', () => {
    const clock = new Clock();
    const store = openStore(tmpDir(), { now: clock.now });
    const asset = store.createAsset({
      kind: 'shared_clip', uploaderId: 'mem_a', title: 'Clip', momentId: null, squadMatchId: null, fileRelPath: 'assets/x.mp4',
      thumbRelPath: null, sizeBytes: 10, durationSec: 3, inputSha256: sha('a'), sha256: sha('a'), includesDiscordAudio: false,
    });
    const { share, token } = store.createShareLink({ assetId: asset.id, createdBy: 'mem_a', title: '', expiresIn: '24h' });
    assert.equal(share.title, 'Clip');
    assert.equal(store.getShareByTokenHash(hashTokenSha256(token))?.id, share.id);
    assert.equal(store.resolveShare(token)?.asset.id, asset.id);
    assert.equal(store.resolveShare('wrong'), null);
    store.incrementShareViews(share.id);
    store.incrementShareViews(share.id);
    assert.equal(store.getShare(share.id)!.viewsCount, 2);
    clock.advance(24 * 3600_000 + 1);
    assert.equal(store.resolveShare(token), null, 'expired');

    const forever = store.createShare({ assetId: asset.id, createdBy: 'mem_a', title: 'T', expiresIn: 'never' });
    assert.equal(forever.share.expiresAt, null);
    assert.ok(store.resolveShare(forever.token));
    store.revokeShare(forever.share.id);
    assert.equal(store.resolveShare(forever.token), null);
    assert.equal(store.listShares({ assetId: asset.id }).length, 2);

    store.react(asset.id, 'mem_b', 'fire', true);
    store.react(asset.id, 'mem_b', 'fire', true);
    store.react(asset.id, 'mem_c', 'fire', true);
    store.react(asset.id, 'mem_c', 'skull', true);
    store.react(asset.id, 'mem_c', 'skull', false);
    assertSquadError(() => store.react('ast_missing', 'mem_b', 'fire', true), 'not_found', 404);
    store.close();
  });
});

// =====================================================================================
describe('MP4 magic-byte validation', () => {
  it('accepts ISO-BMFF and rejects HLS playlists, HTML, QuickTime and truncated heads', () => {
    assert.equal(validateMp4MagicBytes(makeMp4(64)).ok, true);
    const m3u = validateMp4MagicBytes(Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10,\nseg0.ts\n'));
    assert.deepEqual(m3u.ok ? null : m3u.reason, 'playlist_signature');
    const bomM3u = validateMp4MagicBytes(Buffer.from('\uFEFF#EXTM3U\n#EXT-X-TARGETDURATION:10\n'));
    assert.equal(bomM3u.ok, false);
    const html = validateMp4MagicBytes(Buffer.from('<html><body><script>alert(1)</script></body></html>'));
    assert.deepEqual(html.ok ? null : html.reason, 'markup_signature');
    const qt = makeMp4(32);
    qt.write('qt  ', 8, 'latin1');
    const qtRes = validateMp4MagicBytes(qt);
    assert.deepEqual(qtRes.ok ? null : qtRes.reason, 'brand_not_allowed');
    const short = validateMp4MagicBytes(Buffer.from('abc'));
    assert.deepEqual(short.ok ? null : short.reason, 'too_short');
  });
});

// =====================================================================================
describe('SquadVault', () => {
  function setup(opts: { maxVaultBytes?: number } = {}) {
    const dir = tmpDir();
    const store = openStore(dir, { maxVaultBytes: opts.maxVaultBytes ?? 1_000_000 });
    const vault = new SquadVault({ rootDir: path.join(dir, 'vault'), probe: okProbe, remux: copyRemux, thumbnailer: async () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]) });
    return { dir, store, vault };
  }

  it('end-to-end: chunks -> assemble (per-chunk + file sha + magic) -> publish -> finalize exactly once', async () => {
    const { store, vault } = setup();
    const file = makeMp4(300);
    const s0 = store.createUpload('mem_a', initReq(file));
    vault.reserveQuota(store, 1);
    const s = await uploadAll(store, vault, s0.id, file);
    assert.equal(s.receivedChunks.length, s.chunkCount);

    // idempotent chunk retry + conflicting retry
    const part0 = file.subarray(0, 64);
    assert.equal((await vault.writeChunk(s, 0, Buffer.from(part0), sha(part0))).alreadyPresent, true);
    const evil = Buffer.alloc(64, 7);
    await assertSquadReject(vault.writeChunk(s, 0, evil, sha(evil)), 'upload_conflict', 409);
    await assertSquadReject(vault.writeChunk(s, 1, evil, sha('different')), 'chunk_hash_mismatch');
    await assertSquadReject(vault.writeChunk(s, 1, Buffer.alloc(3)), 'invalid_request');

    const fin = store.setUploadState(s.id, 'finalizing');
    assert.ok(fin.assetId);
    assert.equal(store.setUploadState(s.id, 'finalizing').assetId, fin.assetId, 'retries converge on reserved asset id');
    assert.deepEqual(store.listFinalizingUploads().map((u) => u.id), [s.id]);

    const staged = await vault.assembleUpload(fin);
    assert.equal(staged.inputSha256, sha(file));
    assert.equal(staged.sizeBytes, file.length);
    assert.match(staged.stagedRelPath, /^staging\//);

    const pub = await vault.publishValidated(fin, staged.stagedRelPath, fin.assetId!);
    assert.equal(pub.relPath, `assets/${fin.assetId}.mp4`);
    assert.equal(pub.sha256, sha(file));
    assert.equal(pub.thumbRelPath, `thumbs/${fin.assetId}.jpg`);
    assert.ok(!fs.existsSync(vault.resolveRel(staged.stagedRelPath)), 'staged file consumed');

    const assetInput = {
      kind: fin.kind, uploaderId: fin.uploaderId, title: fin.title, momentId: fin.momentId, squadMatchId: null,
      fileRelPath: pub.relPath, thumbRelPath: pub.thumbRelPath, sizeBytes: pub.sizeBytes, durationSec: pub.probe.durationSec,
      inputSha256: staged.inputSha256, sha256: pub.sha256, includesDiscordAudio: fin.includesDiscordAudio,
    };
    const asset = store.finalizeUpload(fin.id, assetInput);
    assert.equal(asset.id, fin.assetId);
    assert.equal(store.finalizeUpload(fin.id, assetInput).id, asset.id, 're-call returns the same asset');
    assert.equal(store.listAssets().length, 1);
    assert.equal(store.getUpload(fin.id)!.state, 'ready');
    assert.equal(store.vaultUsedBytes(), pub.sizeBytes, 'reservation converted to asset charge');
    assert.equal(fs.readFileSync(vault.resolveAssetPath(asset)).equals(file), true);

    const feed = store.listFeed('mem_a', null, 10);
    assert.equal(feed.items.filter((i) => i.type === 'shared_clip' && i.asset?.id === asset.id).length, 1);
    assertSquadError(() => store.setUploadState(fin.id, 'rejected'), 'upload_conflict', 409);
    vault.removeUploadDir(fin.id);
    assert.ok(!fs.existsSync(path.dirname(vault.chunkPath(fin.id, 0))));
    store.close();
  });

  it('rejects an HLS playlist / HTML upload at assembly with invalid_media and leaves nothing staged', async () => {
    const { store, vault } = setup();
    for (const body of ['#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10.0,\nhttp://evil/seg.ts\n'.padEnd(150, '#'), '<html><script>x()</script></html>'.padEnd(130, ' ')]) {
      const file = Buffer.from(body);
      const s0 = store.createUpload('mem_a', initReq(file));
      await uploadAll(store, vault, s0.id, file);
      const fin = store.setUploadState(s0.id, 'finalizing');
      await assertSquadReject(vault.assembleUpload(fin), 'invalid_media', 415);
      assert.deepEqual(fs.readdirSync(vault.resolveRel('staging')), []);
      assert.equal(store.setUploadState(fin.id, 'rejected', { code: 'invalid_media', message: 'playlist' }).rejectCode, 'invalid_media');
    }
    store.close();
  });

  it('detects tampered chunks on disk, wrong whole-file digest, missing chunks and bad probe output', async () => {
    const { store, vault } = setup();
    const file = makeMp4(200);
    const s0 = store.createUpload('mem_a', initReq(file));
    await assertSquadReject(vault.assembleUpload(s0), 'upload_incomplete', 409);
    const s = await uploadAll(store, vault, s0.id, file);
    fs.writeFileSync(vault.chunkPath(s.id, 1), Buffer.alloc(64, 1));
    await assertSquadReject(vault.assembleUpload(s), 'chunk_hash_mismatch');

    const file2 = makeMp4(100);
    const s2 = store.createUpload('mem_a', initReq(file2, { sha256: sha('not the file') }));
    await uploadAll(store, vault, s2.id, file2);
    await assertSquadReject(vault.assembleUpload(store.getUpload(s2.id)!), 'file_hash_mismatch');
    assert.deepEqual(fs.readdirSync(vault.resolveRel('staging')), []);

    const badProbeVault = new SquadVault({ rootDir: vault.rootDir, remux: copyRemux, probe: async () => ({ ...(await okProbe()), videoCodec: 'mpeg2video' }) });
    const file3 = makeMp4(100);
    const s3 = store.createUpload('mem_a', initReq(file3));
    await uploadAll(store, badProbeVault, s3.id, file3);
    const staged = await badProbeVault.assembleUpload(store.getUpload(s3.id)!);
    await assertSquadReject(badProbeVault.publishValidated(store.getUpload(s3.id)!, staged.stagedRelPath, 'ast_bad'), 'invalid_media', 415);
    assert.ok(!fs.existsSync(vault.resolveRel('assets/ast_bad.mp4')));
    store.close();
  });

  it('quota reservation evicts oldest unpinned assets (LRU) and never pinned ones', () => {
    const { store, vault } = setup({ maxVaultBytes: 1000 });
    const mk = (title: string, createdAt: string, size: number, pinned = false) => {
      const id = `ast_${title}`;
      const rel = `assets/${id}.mp4`;
      fs.writeFileSync(vault.resolveRel(rel), Buffer.alloc(size));
      return store.createAsset({
        id, kind: 'shared_clip', uploaderId: 'mem_a', title, momentId: null, squadMatchId: null, fileRelPath: rel,
        thumbRelPath: null, sizeBytes: size, durationSec: 1, inputSha256: sha(title), sha256: sha(title),
        includesDiscordAudio: false, createdAt, pinned,
      });
    };
    const pinnedOld = mk('pinned', '2026-01-01T00:00:00.000Z', 300, true);
    const oldest = mk('oldest', '2026-02-01T00:00:00.000Z', 300);
    const middle = mk('middle', '2026-03-01T00:00:00.000Z', 300);
    const newest = mk('newest', '2026-04-01T00:00:00.000Z', 100);
    assert.equal(store.vaultUsedBytes(), 1000);

    const r = vault.reserveQuota(store, 250);
    assert.equal(r.evictedBytes, 300);
    assert.equal(store.getAsset(oldest.id), null);
    assert.ok(!fs.existsSync(vault.resolveAssetPath(oldest)));
    assert.ok(store.getAsset(pinnedOld.id) && store.getAsset(middle.id) && store.getAsset(newest.id));
    store.createUpload('mem_a', initReq(Buffer.alloc(250)));

    assertSquadError(() => vault.reserveQuota(store, 2000), 'quota_exceeded', 507);
    assertSquadError(() => vault.reserveQuota(store, 900), 'quota_exceeded', 507); // only middle+newest (400) evictable
    assert.ok(store.getAsset(pinnedOld.id), 'pinned survives');

    store.updateConfig({ maxVaultBytes: 600 });
    const freed = vault.enforceQuota(store);
    assert.ok(freed >= 50);
    assert.ok(store.vaultUsedBytes() <= 600);
    assert.ok(store.getAsset(pinnedOld.id));
    store.close();
  });

  it('confines every path to rootDir (traversal, absolute, null byte, bad ids)', async () => {
    const { store, vault } = setup();
    for (const bad of ['../escape.mp4', 'assets/../../escape', '..\\..\\win.mp4', '/etc/passwd', 'C:\\Windows\\win.ini', '\\\\server\\share\\x', 'assets/\0x', '', '.']) {
      assertSquadError(() => vault.resolveRel(bad), 'forbidden', 403);
    }
    assert.ok(vault.resolveRel('assets/ok.mp4').startsWith(vault.rootDir));
    assertSquadError(() => vault.chunkPath('../../x', 0), 'invalid_request');
    assertSquadError(() => vault.chunkPath('upl_ok', -1), 'invalid_request');
    assertSquadError(() => vault.removeUploadDir('..'), 'invalid_request');
    assertSquadError(() => vault.writeThumb('../x', Buffer.from([0xff, 0xd8, 0xff, 0])), 'invalid_request');
    assertSquadError(() => vault.writeThumb('ast_x', Buffer.from('<svg/>')), 'invalid_media');
    assertSquadError(() => vault.resolveAssetPath({ fileRelPath: '../../secret' }), 'forbidden');
    const s = store.createUpload('mem_a', initReq(makeMp4(10)));
    await assertSquadReject(vault.publishValidated(s, '../outside.mp4', 'ast_y'), 'forbidden');
    await assertSquadReject(vault.publishValidated(s, 'assets/other.mp4', 'ast_y'), 'forbidden');
    await assertSquadReject(vault.publishValidated(s, 'staging/x.staged.mp4', '../ast'), 'invalid_request');
    assert.equal(isPathInsideRoot('/a/vault', '/a/vault-evil/x'), false, 'sibling prefix is not inside');
    assert.equal(isPathInsideRoot(vault.rootDir, path.join(vault.rootDir, 'assets', 'x')), true);
    store.close();
  });

  it('reconcileStaged removes orphan chunks, tmp/partial/scratch files and unreferenced assets; keeps live state', async () => {
    const { store, vault } = setup();
    // live receiving upload with one recorded chunk
    const file = makeMp4(200);
    const live = store.createUpload('mem_a', initReq(file));
    const part0 = file.subarray(0, 64);
    const w = await vault.writeChunk(live, 0, Buffer.from(part0), sha(part0));
    store.markChunk(live.id, 0, w.sha256);
    const liveDir = path.dirname(vault.chunkPath(live.id, 0));
    fs.writeFileSync(path.join(liveDir, '1.chunk'), 'unrecorded');           // orphan chunk (not marked)
    fs.writeFileSync(path.join(liveDir, '0.chunk.abcd.tmp'), 'tmp');          // torn write
    // finalizing upload with staged file + reserved asset file
    const fin0 = store.createUpload('mem_a', initReq(Buffer.alloc(10)));
    store.markChunk(fin0.id, 0, sha(Buffer.alloc(10)));
    const fin = store.setUploadState(fin0.id, 'finalizing');
    fs.writeFileSync(vault.resolveRel(`staging/${fin.id}.staged.mp4`), 'x');
    fs.writeFileSync(vault.resolveRel(`assets/${fin.assetId}.mp4`), 'x');
    // orphans
    fs.mkdirSync(vault.resolveRel('uploads/upl_ghost'), { recursive: true });
    fs.writeFileSync(vault.resolveRel('uploads/upl_ghost/0.chunk'), 'ghost');
    fs.writeFileSync(vault.resolveRel(`staging/${live.id}.partial`), 'partial');
    fs.writeFileSync(vault.resolveRel('staging/upl_ghost.staged.mp4'), 'x');
    fs.writeFileSync(vault.resolveRel('scratch/ast_z.remux.mp4'), 'x');
    fs.writeFileSync(vault.resolveRel('assets/ast_orphan.mp4'), 'x');
    fs.writeFileSync(vault.resolveRel('thumbs/ast_orphan.jpg'), 'x');
    // rejected upload dir
    const rej = store.createUpload('mem_a', initReq(Buffer.alloc(5)));
    fs.mkdirSync(path.dirname(vault.chunkPath(rej.id, 0)), { recursive: true });
    fs.writeFileSync(vault.chunkPath(rej.id, 0), 'x');
    store.setUploadState(rej.id, 'rejected', { code: 'invalid_media', message: 'bad' });

    const removed = await vault.reconcileStaged(store);
    assert.equal(removed, 9);
    assert.ok(fs.existsSync(vault.chunkPath(live.id, 0)), 'recorded chunk kept');
    assert.ok(!fs.existsSync(path.join(liveDir, '1.chunk')));
    assert.ok(!fs.existsSync(path.join(liveDir, '0.chunk.abcd.tmp')));
    assert.ok(fs.existsSync(vault.resolveRel(`staging/${fin.id}.staged.mp4`)), 'finalizing staged kept');
    assert.ok(fs.existsSync(vault.resolveRel(`assets/${fin.assetId}.mp4`)), 'reserved asset kept');
    assert.ok(!fs.existsSync(vault.resolveRel('uploads/upl_ghost')));
    assert.ok(!fs.existsSync(vault.resolveRel('assets/ast_orphan.mp4')));
    assert.ok(!fs.existsSync(vault.resolveRel('thumbs/ast_orphan.jpg')));
    assert.ok(!fs.existsSync(path.dirname(vault.chunkPath(rej.id, 0))));
    assert.deepEqual(fs.readdirSync(vault.resolveRel('scratch')), []);
    assert.equal(await vault.reconcileStaged(store), 0, 'idempotent');
    store.close();
  });
});
