import assert from 'node:assert/strict';
import fs from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

/**
 * ZeroFrame Studio UI Smoke & Honesty Regression Suite (`npm test`)
 * Uses Vite SSR + React renderToStaticMarkup to render real TSX components
 * with zero extra dependencies and verify every v7.6.0 promotion-gate invariant.
 */

const vite = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
  logLevel: 'silent',
});

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`  PASS: ${name}`);
}

try {
  console.log('=== ZeroFrame Studio Smoke Tests ===');

  const { GameHubPanel } = await vite.ssrLoadModule('/src/components/GameHubPanel.tsx');
  const { SessionAlertsPrompt } = await vite.ssrLoadModule('/src/components/SessionAlertsPrompt.tsx');
  const { WayfinderPalette } = await vite.ssrLoadModule('/src/components/WayfinderPalette.tsx');
  const { RecordingGroup } = await vite.ssrLoadModule('/src/next/settings/Recording.tsx');
  const { SoundGroup } = await vite.ssrLoadModule('/src/next/settings/Sound.tsx');
  const { ClipsGroup } = await vite.ssrLoadModule('/src/next/settings/ClipSettings.tsx');
  const { AlertsGroup } = await vite.ssrLoadModule('/src/next/settings/Alerts.tsx');
  const { StorageGroup } = await vite.ssrLoadModule('/src/next/settings/Storage.tsx');
  const { StreamingGroup } = await vite.ssrLoadModule('/src/next/settings/Streaming.tsx');
  const { AppGroup } = await vite.ssrLoadModule('/src/next/settings/AppSettings.tsx');
  const { SETTINGS } = await vite.ssrLoadModule('/src/next/settings/find.ts');
  const { loadTrim, saveTrim } = await vite.ssrLoadModule('/src/utils/trimMemory.ts');
  const { default: StreamExtensionPanel } = await vite.ssrLoadModule('/src/stream/StreamExtensionPanel.tsx');

  await test('Review pairs deaths with their notes and counts what happens again', async () => {
    const { itemsOf, patternsOf, reasonsOf } = await vite.ssrLoadModule('/src/next/review/review.ts');
    const death = (id, t, more = {}) => ({ id, kind: 'death', label: 'Death', timestamp_sec: t, dismissed: false, ...more });
    const match = (id, map, clips) => ({ id, game: 'overwatch2', map_name: map, started_at: '2026-12-2' + id + 'T20:00:00Z', clips });
    const note = (clip_id, t, tag, text = '') => ({ id: clip_id + t, clip_id, match_id: null, game: 'overwatch2', timestamp_sec: t, tag, note: text });
    const a = match('1', 'Dorado', [
      { id: 'a', match_offset_sec: 0, markers: [death('d1', 50), death('d2', 90), death('d3', 120, { dismissed: true }), { ...death('k', 60), kind: 'kill' }] },
      { id: 'a2', match_offset_sec: 40, markers: [death('d1b', 10.5)] }, // a saved clip of the first death
    ]);
    // Two matches in one recording: the second one starts at 500.
    const b = match('2', 'Ilios', [{ id: 'b', match_offset_sec: -500, span_in_sec: 500, span_out_sec: 900, markers: [death('d4', 100), death('d5', 600)] }]);
    const c = match('3', 'Dorado', [{ id: 'c', match_offset_sec: 0, markers: [death('d6', 20)] }]);
    const notes = [note('a', 51, 'Overpeek', 'wait'), note('a', 70, '', 'Good ult'), note('b', 600, 'overpeek'), note('c', 20, 'Overpeek'), note('b', 100, 'Bad position'), note('a', 90, 'Nothing wrong')];
    const items = itemsOf(a, notes);
    assert.deepEqual(items.map((i) => [i.abs, i.death, i.note?.tag ?? null]), [[50, true, 'Overpeek'], [70, false, ''], [90, true, 'Nothing wrong']]);
    assert.deepEqual(itemsOf(b, notes).map((i) => [i.abs, i.markerId]), [[100, 'd5']]);
    const p = patternsOf([a, b, c], notes);
    assert.deepEqual([p.deaths, p.reviewed, p.nothing, p.list.length], [4, 4, 1, 1]);
    assert.equal(p.list[0].moments.length, 3);
    assert.equal(p.list[0].matches, 3);
    assert.deepEqual(p.list[0].map, ['Dorado', 2]);
    assert.equal(patternsOf([b], notes).list[0].map, null, 'one time is not a pattern');
    for (const g of ['overwatch2', 'valorant', 'the_finals', 'other']) assert.equal(reasonsOf(g).length, 8, g);
  });

  await test('Trim ranges are kept per clip and dropped when the clip got shorter', () => {
    const store = new Map();
    globalThis.window = { localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) } };
    try {
      assert.equal(loadTrim('a', 60), null);
      saveTrim('a', 60, 12.5, 20);
      saveTrim('b', 30, 1, 2);
      saveTrim('a', 60, 13, 21);
      assert.deepEqual(loadTrim('a', 60.4), { start: 13, end: 21 });
      assert.deepEqual(loadTrim('b', 30), { start: 1, end: 2 });
      assert.equal(loadTrim('a', 40), null);
      for (let i = 0; i < 150; i += 1) saveTrim(`c${i}`, 60, 1, 2);
      assert.equal(JSON.parse(store.get('zf_trim_ranges')).length, 100);
      store.set('zf_trim_ranges', '{broken');
      assert.equal(loadTrim('a', 60), null);
    } finally {
      delete globalThis.window;
    }
  });

  await test('GameHubPanel renders 3 Game Hubs, excludes unknown games from OW2 averages, has no fake schedule, and displays verified native ack', () => {
    const html = renderToStaticMarkup(
      React.createElement(GameHubPanel, {
        activeGame: 'overwatch2',
        activeCaptureMethod: 'game_capture',
        activeProcess: null,
        fpsSessions: [
          {
            id: 's1',
            game: 'overwatch2',
            source: 'rtss',
            recOnAvgFps: 240,
            recOffAvgFps: 242,
            low1PctFps: 180,
            deltaPct: -0.8,
            obsRenderLagPct: 0.02,
            sampleCount: 120,
            durationSec: 600,
            createdAt: '2026-12-16T10:00:00Z',
          },
          {
            id: 's_unknown',
            game: 'marvel_rivals',
            source: 'rtss',
            recOnAvgFps: 60,
            recOffAvgFps: null,
            low1PctFps: 30,
            deltaPct: null,
            obsRenderLagPct: 0,
            sampleCount: 60,
            durationSec: 300,
            createdAt: '2026-12-16T11:00:00Z',
          },
        ],
        perfLog: null,
        fpsGuard: {
          enabled: true,
          monitoring: false,
          grade: 'A+',
          gradeLabel: 'Clean OBS pacing',
          latest: null,
          averages: { sampleCount: 0, avgGameSmPct: 0, avgObsSmPct: 0, maxObsSmPct: 0, avgObsEncPct: 0 },
          culprits: [],
          obsPreviewEnabled: false,
          zeroFrameUiProcesses: 0,
          updatedAt: null,
        },
        widgetTroubleshootFeedback: {
          ok: false,
          message: 'Only 1 monitor detected — connect a 2nd display to snap there.',
          ts: 1,
        },
        onSelectGame: () => {},
        onRunFpsGuard: async () => {},
        onWidgetTroubleshoot: () => {},
        onOpenExternalUrl: () => {},
      }),
    );

    assert.ok(html.includes('Overwatch 2'));
    assert.ok(html.includes('Valorant'));
    assert.ok(html.includes('THE FINALS'));
    // Must average ONLY the OW2 session (240 fps), NOT the 60 fps marvel_rivals session (would have been 150)!
    assert.ok(html.includes('Average 240'), `Expected OW2 average 240, got: ${html.slice(0, 600)}`);
    assert.ok(!html.includes('Average 150'), 'Unknown game must not pollute OW2 averages');
    // Fake schedule dropdown must be gone!
    assert.ok(!html.includes('Before Ranked (Idle)'), 'Fake FPS Guard schedule dropdown must be removed');
    assert.ok(!html.includes('Daily Auto-Check'), 'Fake FPS Guard schedule dropdown must be removed');
    // Verified native ack renders cleanly
    assert.ok(html.includes('Only 1 monitor detected'));
  });

  await test('SessionAlertsPrompt says Not set up (never on) when channels are unset and includes Don\'t show checkbox', () => {
    const html = renderToStaticMarkup(
      React.createElement(SessionAlertsPrompt, {
        open: true,
        settings: {
          queueAlertsEnabled: true,
          queueAlertNtfyEnabled: true,
          queueAlertDiscordEnabled: true,
          queueAlertNtfyUrlSet: false,
          queueAlertDiscordWebhookSet: false,
        },
        onSaveChannels: async () => {},
        onOpenSetup: () => {},
        onDismiss: () => {},
      }),
    );
    assert.ok(html.includes('Not set up'));
    assert.ok(html.includes('Set up'));
    assert.ok(html.includes('Ask me every time ZeroFrame opens'));
  });

  await test('WayfinderPalette renders browseable category tabs with item counts', () => {
    const html = renderToStaticMarkup(
      React.createElement(WayfinderPalette, {
        open: true,
        actions: [
          {
            id: 'a1',
            group: 'Watch and clip',
            title: 'Match Reels Studio',
            description: 'Build highlight reels',
            location: 'Sessions',
            keywords: 'reels',
            icon: 'reel',
            onSelect: () => {},
          },
          {
            id: 'a2',
            group: 'Performance',
            title: 'FPS Guard Check',
            description: 'Check OBS overhead',
            location: 'Capture',
            keywords: 'fps',
            icon: 'fps',
            onSelect: () => {},
          },
        ],
        onClose: () => {},
      }),
    );
    assert.ok(html.includes('Watch and clip'));
    assert.ok(html.includes('Performance'));
    assert.ok(html.includes('Match Reels Studio'));
    assert.ok(html.includes('FPS Guard Check'));
  });

  const settingsProps = {
    channel: 'canary',
    status: {
      backend: {
        backendType: 'obs',
        connected: true,
        mode: 'session_continuous',
        game: 'overwatch2',
        captureMethod: 'game_capture',
        obsProfile: 'ZeroFrame-Competitive',
        replayBufferActive: false,
        replaySeconds: 120,
        recordingActive: false,
        streamingActive: false,
        streamTarget: null,
        lastSaveDurationMs: null,
        activeSessionId: null,
        lastError: null,
      },
      gameWatcher: {
        enabled: true,
        polling: true,
        pollIntervalMs: 2500,
        cooldownMs: 30000,
        autoScanOnExit: true,
        state: 'IDLE',
        activeGame: null,
        activeProcess: null,
        detectedProcesses: [],
        idleWorkersPaused: false,
        lastTransitionAt: null,
        lastPollAt: null,
        transitionsCount: 0,
      },
    },
    settings: {
      mode: 'session_continuous',
      queueAlertsEnabled: true,
      queueAlertNtfyEnabled: true,
      queueAlertDiscordEnabled: true,
      queueAlertNtfyUrlSet: false,
      queueAlertDiscordWebhookSet: false,
    },
    setup: null,
    matchDetector: null,
    fpsGuard: null,
    fpsSessions: [],
    perfLogs: null,
    videoSettings: { outputWidth: 1920, outputHeight: 1080, fps: 60 },
    qualityPreset: 'balanced',
    samplingFps: false,
    optimizingFps: false,
    onModeChange: () => {},
    onSwitchGameProfile: () => {},
    onToggleMatchDetector: () => {},
    onToggleSuspendOcrInMatch: () => {},
    onToggleGameWatcher: () => {},
    onVideoChange: () => {},
    onSaveReplay: () => {},
    onMinimizeToTray: () => {},
    onSampleFps: async () => {},
    onOptimizeFps: () => {},
    onReconnectObs: () => {},
    onInstallObsProfile: () => {},
    onPickClipsFolder: () => {},
    onOpenPerfLogs: () => {},
    onUpdateThresholdDb: () => {},
    onToggleAlertChannels: async () => {},
    askConfirm: async () => false,
    onSettings: () => {},
  };
  const group = (Component, more = {}) => renderToStaticMarkup(React.createElement(Component, { ...settingsProps, ...more }));

  await test('Settings, Recording shows all 3 capture modes and an honest capture method', () => {
    const html = group(RecordingGroup);
    // All 3 modes visible (no session_continuous split-brain!), by their names in captureModes.ts
    assert.ok(html.includes('Whole sessions'));
    assert.ok(html.includes('Every match'));
    assert.ok(html.includes('Only clips'));
    // Honest capture method for game_capture (NOT falsely claiming WGC!)
    assert.ok(html.includes('Records the game'));
    assert.ok(!html.includes('Records the game window'));
    assert.ok(!html.includes('Anti-Cheat Safe · WGC'));
    assert.ok(group(RecordingGroup, { status: { ...settingsProps.status, backend: { ...settingsProps.status.backend, captureMethod: 'wgc' } } }).includes('Records the game window'));
  });

  await test('Settings, Alerts says Not set up (never on) while phone and Discord have no address', () => {
    const html = group(AlertsGroup);
    assert.equal(html.split('Not set up').length - 1, 2, 'phone and Discord both say Not set up');
    // Without an address there is no switch at all, so nothing can look switched on.
    assert.ok(!html.includes('aria-label="Phone alerts"'));
    assert.ok(!html.includes('aria-label="Discord alerts"'));
    const ready = group(AlertsGroup, { settings: { ...settingsProps.settings, queueAlertNtfyUrlSet: true, queueAlertDiscordWebhookSet: true } });
    assert.ok(!ready.includes('Not set up'));
    assert.match(ready, /aria-checked="true" aria-label="Phone alerts"/);
    assert.match(ready, /aria-checked="true" aria-label="Discord alerts"/);
  });

  await test('Settings, App hides the hotkeys in Canary and shows them in the normal version', () => {
    const html = group(AppGroup);
    assert.ok(html.includes('Shortcuts are off in this test version'));
    assert.ok(!html.includes('data-set="hotkeyClip"'));
    assert.ok(!html.includes('F8'));
    const stable = group(AppGroup, { channel: 'stable' });
    assert.ok(!stable.includes('Shortcuts are off in this test version'));
    assert.ok(stable.includes('F8') && stable.includes('Ctrl+F9') && stable.includes('Ctrl+F10'));
  });

  await test('Every setting the search knows is on its page', () => {
    const views = { rec: RecordingGroup, snd: SoundGroup, clp: ClipsGroup, alr: AlertsGroup, sto: StorageGroup, str: StreamingGroup, app: AppGroup };
    for (const [id, view] of Object.entries(views)) {
      // Mic, Discord and webcam are asked from the engine first, so their lines are read from the source.
      const later = id === 'snd' ? fs.readFileSync(new URL('../src/components/AudioWebcamCard.tsx', import.meta.url), 'utf8').replace(/<S id=\{`(\w+)-\$\{channel\}`\}>/g, '<S id="$1-mic"><S id="$1-discord">').replaceAll('<S id=', '<div data-set=') : '';
      const html = group(view, { channel: 'stable' }) + later;
      const known = SETTINGS.filter((s) => s.group === id);
      assert.ok(known.length > 2, id);
      for (const s of known) assert.ok(html.includes(`data-set="${s.or ?? s.id}"`), `${id}/${s.or ?? s.id} is not on the page`);
      for (const [, shown] of html.matchAll(/data-set="([^"]+)"/g)) assert.ok(known.some((s) => s.id === shown), `${id}/${shown} cannot be found with the search`);
    }
  });

  await test('StreamExtensionPanel mounts cleanly, and never says live or connected before it knows', () => {
    const html = renderToStaticMarkup(React.createElement(StreamExtensionPanel, { settings: null, askConfirm: async () => false }));
    assert.ok(html.includes('OBS: not known'));
    assert.ok(html.includes('Score not known'));
    assert.ok(!html.includes('You are live'));
    assert.ok(!html.includes('OBS is connected'));
  });

  const { default: WayfinderSpotlightOverlay } = await vite.ssrLoadModule('/src/components/WayfinderSpotlightOverlay.tsx');
  const { default: SquadHubView } = await vite.ssrLoadModule('/src/components/SquadHubView.tsx');

  await test('WayfinderSpotlightOverlay renders the coach card with badge, step counter, where-to-click hint, Next and Dismiss', () => {
    const html = renderToStaticMarkup(
      React.createElement(WayfinderSpotlightOverlay, {
        highlight: {
          targetId: 'squad-mode-switch',
          selector: null,
          tab: 'squad',
          title: 'Host or join',
          body: 'Host a hub from your own PC.',
          actionHint: 'Pick Host a Squad Hub.',
          badge: 'NEW IN v8.0 · SQUAD HUB',
          stepIndex: 1,
          totalSteps: 7,
          placement: 'bottom',
          source: 'tour',
          shownAt: '2026-12-17T10:00:00.000Z',
        },
        currentTab: 'squad',
        onSwitchTab: () => {},
        onHighlightChange: () => {},
      }),
    );
    assert.ok(html.includes('NEW IN v8.0 · SQUAD HUB'));
    assert.ok(html.includes('Step <!-- -->2<!-- --> of <!-- -->7') || html.includes('Step 2 of 7'), 'step counter');
    assert.ok(html.includes('Host or join'));
    assert.ok(html.includes('Where to click'));
    assert.ok(html.includes('Pick Host a Squad Hub.'));
    assert.ok(html.includes('>Next<'));
    assert.ok(html.includes('Dismiss (Esc)'));
  });

  await test('SquadHubView header exposes Wayfinder anchors and the tour button', () => {
    const html = renderToStaticMarkup(React.createElement(SquadHubView, {}));
    assert.ok(html.includes('data-wayfinder="squad-mode-switch"'));
    assert.ok(html.includes('>Tour<') || html.includes('Tour</button>'));
  });

  console.log(`PASS: All ${passed} Studio smoke & honesty tests passed!`);
} finally {
  await vite.close();
}
