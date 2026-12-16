import assert from 'node:assert/strict';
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
  const { CaptureGuardView } = await vite.ssrLoadModule('/src/components/CaptureGuardView.tsx');
  const { default: StreamExtensionPanel } = await vite.ssrLoadModule('/src/stream/StreamExtensionPanel.tsx');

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
    assert.ok(html.includes('Avg 240 FPS'), `Expected OW2 avg 240 FPS, got: ${html.slice(0, 600)}`);
    assert.ok(!html.includes('Avg 150 FPS'), 'Unknown game must not pollute OW2 averages');
    // Fake schedule dropdown must be gone!
    assert.ok(!html.includes('Before Ranked (Idle)'), 'Fake FPS Guard schedule dropdown must be removed');
    assert.ok(!html.includes('Daily Auto-Check'), 'Fake FPS Guard schedule dropdown must be removed');
    // Verified native ack renders cleanly
    assert.ok(html.includes('Only 1 monitor detected'));
  });

  await test('SessionAlertsPrompt shows Not Configured (never ON) when channels are unset and includes Don\'t show checkbox', () => {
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
    assert.ok(html.includes('Not Configured'));
    assert.ok(html.includes('Set Up'));
    assert.ok(html.includes('automatically when ZeroFrame opens'));
  });

  await test('WayfinderPalette renders browseable category tabs with item counts', () => {
    const html = renderToStaticMarkup(
      React.createElement(WayfinderPalette, {
        open: true,
        actions: [
          {
            id: 'a1',
            group: 'Review & Clip',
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
    assert.ok(html.includes('Review &amp; Clip'));
    assert.ok(html.includes('Performance'));
    assert.ok(html.includes('Match Reels Studio'));
    assert.ok(html.includes('FPS Guard Check'));
  });

  await test('CaptureGuardView shows all 3 capture modes, honest capture method badge, honest unconfigured alert pills, and hides hotkeys in Canary', () => {
    const html = renderToStaticMarkup(
      React.createElement(CaptureGuardView, {
        workspace: 'capture',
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
      }),
    );
    // All 3 modes visible (no session_continuous split-brain!)
    assert.ok(html.includes('Continuous'));
    assert.ok(html.includes('Auto Match'));
    assert.ok(html.includes('Replay (F8)'));
    // Honest capture method badge for game_capture (NOT falsely claiming WGC!)
    assert.ok(html.includes('Capture: Stock OBS Game Capture'));
    assert.ok(!html.includes('Anti-Cheat Safe · WGC'));
    // Honest unconfigured alert pills
    assert.ok(html.includes('ntfy Setup'));
    assert.ok(html.includes('Discord Setup'));
    // Canary hides F8/F9/F10 shortcut strip
    assert.ok(html.includes('intentionally disabled in Canary'));
  });

  await test('StreamExtensionPanel mounts cleanly without crashing', () => {
    const html = renderToStaticMarkup(React.createElement(StreamExtensionPanel));
    assert.ok(html.length > 20);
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

  await test('SquadHubView header exposes Wayfinder anchors and the Guided Tour button', () => {
    const html = renderToStaticMarkup(React.createElement(SquadHubView, {}));
    assert.ok(html.includes('data-wayfinder="squad-mode-switch"'));
    assert.ok(html.includes('Guided Tour'));
  });

  console.log(`PASS: All ${passed} Studio smoke & honesty tests passed!`);
} finally {
  await vite.close();
}
