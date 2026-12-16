import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { IdleGate } from '../src/squad/contracts.js';
import {
  SquadMomentPuller,
  SquadPresenceEmitter,
  calibrateClockOffsetMs,
  findCoveringClip,
  medianOf,
  type ExtractPovInput,
  type LocalClip,
  type SquadPresence,
  type UploadPovInput,
} from '../src/squad/squadMomentPuller.js';

class FakeGate implements IdleGate {
  active = false;
  private listeners = new Set<(idleSafe: boolean) => void>();
  isGameActive(): boolean { return this.active; }
  onIdleChange(fn: (idleSafe: boolean) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  set(active: boolean): void { this.active = active; for (const fn of [...this.listeners]) fn(!active); }
}

const T0 = Date.parse('2026-12-17T10:00:00.000Z');
const CLIPS: LocalClip[] = [
  { id: 'clip-a', filePath: 'C:/clips/a.mp4', clipStartUtc: T0, duration_sec: 120 },
  { id: 'clip-b', filePath: 'C:/clips/b.mp4', created_at: new Date(T0 + 300_000).toISOString(), duration_sec: 60 },
];

function harness(over: Partial<ConstructorParameters<typeof SquadMomentPuller>[0]> = {}) {
  const gate = new FakeGate();
  const calls = { extract: [] as ExtractPovInput[], upload: [] as UploadPovInput[], attach: [] as { momentId: string; assetId: string }[] };
  const puller = new SquadMomentPuller({
    idleGate: gate,
    listLocalClips: () => CLIPS,
    extractPovFn: async (input) => { calls.extract.push(input); return { filePath: `C:/tmp/${input.momentId}.mp4`, durationSec: input.endSec - input.startSec }; },
    uploadFn: async (input) => { calls.upload.push(input); return { id: `asset-${input.momentId}` }; },
    attachFn: async (input) => { calls.attach.push({ momentId: input.momentId, assetId: input.assetId }); },
    autoUploadTrusted: true,
    trustedMemberIds: ['mate-1'],
    confirmedStackIds: ['match-1'],
    ...over,
  });
  return { gate, calls, puller };
}

describe('calibrateClockOffsetMs', () => {
  it('pings /hub/time 3 times and returns the median offset (server - local midpoint)', async () => {
    // Local clock ticks; each ping has its own RTT and server reading.
    const timeline = [1000, 1020, /* ping2 */ 2000, 2100, /* ping3 */ 3000, 3010];
    let tick = 0;
    const now = () => timeline[tick++];
    // offsets: 6010-1010=5000, 7150-2050=5100, 7905-3005=4900 → median 5000
    const servers = [6010, 7150, 7905];
    const urls: string[] = [];
    const auths: (string | undefined)[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      urls.push(url);
      auths.push((init?.headers as Record<string, string>)?.authorization);
      return new Response(JSON.stringify({ serverUtcMs: servers[urls.length - 1] }), { status: 200 });
    }) as unknown as typeof fetch;
    const offset = await calibrateClockOffsetMs('https://hub.example/', fetchFn, 3, { now, memberToken: 'tok' });
    assert.equal(offset, 5000);
    assert.equal(urls.length, 3);
    assert.ok(urls.every((u) => u === 'https://hub.example/hub/time'));
    assert.ok(auths.every((a) => a === 'Bearer tok'));
  });

  it('median helper handles odd/even counts and rejects non-200', async () => {
    assert.equal(medianOf([3, 1, 2]), 2);
    assert.equal(medianOf([4, 1, 3, 2]), 2.5);
    const bad = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(calibrateClockOffsetMs('https://hub.example', bad));
  });
});

describe('findCoveringClip', () => {
  it('uses clipStartUtc, falls back to created_at, and respects duration', () => {
    assert.equal(findCoveringClip(CLIPS, T0 + 60_000)?.id, 'clip-a');
    assert.equal(findCoveringClip(CLIPS, T0 + 330_000)?.id, 'clip-b');
    assert.equal(findCoveringClip(CLIPS, T0 + 200_000), null);
  });
});

describe('SquadMomentPuller privacy guardrail', () => {
  it('auto-uploads for a trusted squadmate on a confirmed stack and attaches the asset', async () => {
    const { calls, puller } = harness({ clockOffsetMs: 2_000 });
    // Hub time T0+62s ⇒ local T0+60s ⇒ 60s into clip-a.
    puller.enqueueMomentPull({ momentId: 'm1', squadMatchId: 'match-1', requestedBy: 'mate-1', momentUtc: T0 + 62_000 });
    await puller.drain();
    assert.equal(calls.extract.length, 1);
    assert.equal(calls.extract[0].clip.id, 'clip-a');
    assert.equal(calls.extract[0].startSec, 50);
    assert.equal(calls.extract[0].endSec, 65);
    assert.equal(calls.upload.length, 1);
    assert.deepEqual(calls.attach, [{ momentId: 'm1', assetId: 'asset-m1' }]);
    const job = puller.job('m1')!;
    assert.equal(job.state, 'done');
    assert.equal(job.localClipId, 'clip-a');
    assert.equal(puller.pendingApproval.length, 0);
  });

  it('unconfirmed stack lands in pendingApproval with 0 extractions / uploads', async () => {
    const { calls, puller } = harness();
    puller.enqueueMomentPull({ momentId: 'm2', squadMatchId: 'match-UNVERIFIED', requestedBy: 'mate-1', momentUtc: T0 + 10_000 });
    await puller.drain();
    assert.equal(calls.extract.length + calls.upload.length + calls.attach.length, 0);
    assert.equal(puller.pendingApproval.length, 1);
    assert.equal(puller.pendingApproval[0].approvalReason, 'unconfirmed_stack');
  });

  it('untrusted requester lands in pendingApproval with 0 uploads', async () => {
    const { calls, puller } = harness();
    puller.enqueueMomentPull({ momentId: 'm3', squadMatchId: 'match-1', requestedBy: 'stranger', momentUtc: T0 + 10_000 });
    await puller.drain();
    assert.equal(calls.extract.length + calls.upload.length, 0);
    assert.equal(puller.pendingApproval[0].approvalReason, 'untrusted_requester');
  });

  it('autoUploadTrusted=false never auto-uploads even trusted+confirmed; explicit approve runs it', async () => {
    const { calls, puller } = harness({ autoUploadTrusted: false });
    puller.enqueueMomentPull({ momentId: 'm4', squadMatchId: 'match-1', requestedBy: 'mate-1', momentUtc: T0 + 10_000 });
    await puller.drain();
    assert.equal(calls.upload.length, 0);
    assert.equal(puller.pendingApproval[0].approvalReason, 'auto_upload_disabled');
    puller.approve('m4');
    await puller.drain();
    assert.equal(calls.upload.length, 1);
    assert.equal(puller.job('m4')!.state, 'done');
    assert.equal(puller.pendingApproval.length, 0);
  });

  it('reject() keeps a pending request from ever uploading', async () => {
    const { calls, puller } = harness();
    puller.enqueueMomentPull({ momentId: 'm5', squadMatchId: 'nope', requestedBy: 'mate-1', momentUtc: T0 + 10_000 });
    puller.reject('m5');
    await puller.drain();
    assert.equal(puller.job('m5')!.state, 'rejected');
    assert.equal(calls.upload.length, 0);
  });

  it('reports no_local_clip without extracting when nothing covers the moment', async () => {
    const { calls, puller } = harness();
    puller.enqueueMomentPull({ momentId: 'm6', squadMatchId: 'match-1', requestedBy: 'mate-1', momentUtc: T0 + 200_000 });
    await puller.drain();
    assert.equal(puller.job('m6')!.state, 'no_local_clip');
    assert.equal(calls.extract.length, 0);
  });
});

describe('SquadMomentPuller IdleGate', () => {
  it('defers while game active (0 FFmpeg, 0 uploads) and runs automatically once idle', async () => {
    const { gate, calls, puller } = harness();
    gate.set(true);
    puller.enqueueMomentPull({ momentId: 'g1', squadMatchId: 'match-1', requestedBy: 'mate-1', momentUtc: T0 + 30_000 });
    puller.enqueueMomentPull({ momentId: 'g2', squadMatchId: 'match-1', requestedBy: 'mate-1', momentUtc: T0 + 320_000 });
    await puller.drain();
    assert.equal(puller.job('g1')!.state, 'deferred_game_active');
    assert.equal(puller.job('g2')!.state, 'deferred_game_active');
    assert.equal(calls.extract.length + calls.upload.length + calls.attach.length, 0);

    gate.set(false);
    await puller.drain();
    assert.equal(calls.extract.length, 2);
    assert.equal(calls.upload.length, 2);
    assert.equal(puller.job('g1')!.state, 'done');
    assert.equal(puller.job('g2')!.state, 'done');
    assert.equal(calls.extract[1].clip.id, 'clip-b');
  });

  it('aborts an in-flight extraction on game launch, defers, and resumes when idle', async () => {
    const gate = new FakeGate();
    let extractCalls = 0;
    const uploads: string[] = [];
    const puller = new SquadMomentPuller({
      idleGate: gate,
      listLocalClips: () => CLIPS,
      extractPovFn: (input) => {
        extractCalls++;
        if (extractCalls === 1) {
          return new Promise((_, reject) => input.signal.addEventListener('abort', () => reject(new Error('ffmpeg killed')), { once: true }));
        }
        return Promise.resolve({ filePath: 'C:/tmp/x.mp4' });
      },
      uploadFn: async (input) => { uploads.push(input.momentId); return { id: 'a1' }; },
      attachFn: async () => {},
      autoUploadTrusted: true, trustedMemberIds: ['mate-1'], confirmedStackIds: ['match-1'],
    });
    puller.enqueueMomentPull({ momentId: 'g3', squadMatchId: 'match-1', requestedBy: 'mate-1', momentUtc: T0 + 30_000 });
    await new Promise((r) => setImmediate(r));
    assert.equal(puller.job('g3')!.state, 'extracting');
    gate.set(true);
    await puller.drain();
    assert.equal(puller.job('g3')!.state, 'deferred_game_active');
    assert.equal(uploads.length, 0);
    gate.set(false);
    await puller.drain();
    assert.equal(extractCalls, 2);
    assert.deepEqual(uploads, ['g3']);
    assert.equal(puller.job('g3')!.state, 'done');
    puller.dispose();
  });

  it('approved request is still idle-gated', async () => {
    const { gate, calls, puller } = harness({ autoUploadTrusted: false });
    puller.enqueueMomentPull({ momentId: 'g4', squadMatchId: 'match-1', requestedBy: 'mate-1', momentUtc: T0 + 30_000 });
    gate.set(true);
    puller.approve('g4');
    await puller.drain();
    assert.equal(puller.job('g4')!.state, 'deferred_game_active');
    assert.equal(calls.upload.length, 0);
    gate.set(false);
    await puller.drain();
    assert.equal(calls.upload.length, 1);
  });
});

describe('SquadPresenceEmitter', () => {
  it('emits deduped idle/in_game/in_match and offline on dispose', () => {
    const gate = new FakeGate();
    const sent: SquadPresence[] = [];
    let inMatch = false;
    const em = new SquadPresenceEmitter({ idleGate: gate, send: (p) => { sent.push(p); }, inMatch: () => inMatch });
    gate.set(false);
    gate.set(true);
    inMatch = true;
    em.refresh();
    em.refresh();
    em.dispose();
    gate.set(false);
    assert.deepEqual(sent, ['idle', 'in_game', 'in_match', 'offline']);
  });
});
