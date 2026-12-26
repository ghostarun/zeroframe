import { Suspense, useMemo } from 'react';
import { api } from '../api';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { SessionAlertsPrompt } from '../components/SessionAlertsPrompt';
import { WayfinderPalette, type WayfinderAction } from '../components/WayfinderPalette';
import { recordingProblem } from '../components/RecordingSafetyBanner';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ToastStack } from '../components/ToastStack';
import { lazyPage } from '../utils/lazyPage';
import type { CaptureMode } from '../types';
import { postNativeMessage, fpsGuardText } from '../state/shared';
import { useStudio } from '../state/studioState';
import { presetName } from './clips/actions';
import { useFind } from './clips/find';
import { showPatterns, useView } from './review/review';
import { Sheet } from './Sheet';
import { Btn } from './ui';

const ExportsModal = lazyPage(() => import('../components/ExportsModal').then((m) => ({ default: m.ExportsModal })));
const ConvertClipModal = lazyPage(() => import('../components/ConvertClipModal').then((m) => ({ default: m.ConvertClipModal })));
const MatchReelsModal = lazyPage(() =>
  import('../components/MatchReelsModal').then((m) => ({ default: m.MatchReelsModal })),
);
const SetupWayfinderModal = lazyPage(() =>
  import('../components/SetupWayfinderModal').then((m) => ({ default: m.SetupWayfinderModal })),
);
const WeeklyRecapModal = lazyPage(() =>
  import('../components/WeeklyRecapModal').then((m) => ({ default: m.WeeklyRecapModal })),
);
const Patterns = lazyPage(() => import('./review/Patterns').then((m) => ({ default: m.Patterns })));
const WayfinderSpotlightOverlay = lazyPage(() => import('../components/WayfinderSpotlightOverlay'));

const KEYS: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  ['Play', [['Space', 'Play or pause'], ['J and L', 'The kill before or after, with Shift 5 seconds'], ['N', 'The next death'], ['← and →', '2 seconds, with Shift 10'], [', and .', 'One picture back or forward'], ['[ and ]', 'Slower or faster'], ['M', 'Sound on or off'], ['F', 'Full screen, Esc leaves it']]],
  ['Clips', [['K', 'Keep, and on to the next clip'], ['S', 'Keep and stay'], ['X or Delete', 'Drop, and on to the next clip'], ['↑ and ↓', 'The clip before or after'], ['C', 'Cut 15 seconds here'], ['I and O', 'Start and end of the cut'], ['E', 'Share'], ['Z', 'Undo']]],
  ['Review', [['1 to 8', 'Why you died, and on to the next death'], ['↑ and ↓', 'The death or note before or after']]],
  ['More', [ ['R', 'Play the cut again and again'], ['D', 'Draw on the video'], ['Shift ↑ and ↓', 'The match before or after'], ['Esc', 'Back to the list'], ['Ctrl K', 'Find a clip, a match or a feature'], ['?', 'Show or hide this list']]],
];

/** Every dialog that can open from any page, and the messages. */
export function Dialogs() {
  const { tab, setTab, wayfinderHighlight, setWayfinderHighlight, switchTabForWayfinder, settings, setSettings, setup, preflight, setPreflight, optimizer, setOptimizer, fpsGuard, setFpsGuard, convertOpen, setConvertOpen, exportProgress, exportsOpen, setExportsOpen, lastCompletedExport, previewExportOpen, setPreviewExportOpen, exportPreviewRef, deathReelMatch, setDeathReelMatch, matchReelsInitialMode, setMatchReelsInitialMode, weeklyRecapOpen, setWeeklyRecapOpen, paletteOpen, setPaletteOpen, sessionAlertsOpen, setSessionAlertsOpen, setAlertsMuted, wayfinderOpen, setWayfinderOpen, openSettingsSection, shortcutsOpen, setShortcutsOpen, shortcutsRef, toasts, pendingLabSeekRef, closeToast, notify, notifyError, confirmRequest, answerConfirm, selectedMatch, selectedClip, refreshMatches, openRecording, loadVideoSettings, refreshSystem, engineLost, activeGameName, seekTo, handleAnalyzeMatch, handleScanFolder, applyOptimizer, reconnectObs, handleRevealFile, liveStatus, livePreflight, liveSetup, headline, wayfinderActions } = useStudio();
  const find = useFind();
  const { patterns } = useView();
  const actions = useMemo((): WayfinderAction[] => [
    ...wayfinderActions,
    {
      id: 'exports', group: 'Export and share', icon: 'reel', title: 'Exports and files', description: 'Every file you made: play, copy or delete it.', location: 'Top bar › Exports and files',
      keywords: 'exports exported files shared videos size copy', onSelect: () => setExportsOpen(true),
    },
    {
      id: 'disk-files', group: 'Recording', icon: 'settings', title: 'Storage: disk space, bin, every recording', description: 'What fills your disk, what you can delete, and what you can bring back.', location: 'Settings › Storage',
      keywords: 'storage disk space full gb clean up bin trash deleted restore bring back library recordings size', onSelect: () => openSettingsSection('storage'),
    },
    {
      id: 'scan-folder', group: 'Recording', icon: 'capture', title: 'Look for videos in the clips folder', description: 'Adds videos that you put there yourself.', location: 'Settings › Storage',
      keywords: 'scan clips folder import add own video file', onSelect: () => void handleScanFolder(),
    },
    {
      id: 'patterns', group: 'Watch and clip', icon: 'recap', title: 'Your patterns', description: 'Why you die, counted over your matches, with every moment to watch.', location: 'Matches › a match › Review',
      keywords: 'review deaths mistakes coach vod reasons improve overpeek tags notes', onSelect: () => showPatterns(true),
    },
    {
      id: 'shortcuts', group: 'Watch and clip', icon: 'settings', title: 'Keys of the player', description: 'All keys for playing, cutting and drawing.', location: 'Matches › a match', shortcut: '?',
      keywords: 'keyboard shortcuts hotkeys keys help', onSelect: () => setShortcutsOpen(true),
    },
  ], [wayfinderActions, setExportsOpen, setTab, setShortcutsOpen]);
  return (
    <>{patterns && <ErrorBoundary name="Your patterns"><Suspense fallback={null}><Patterns /></Suspense></ErrorBoundary>}
      {convertOpen && selectedMatch && selectedClip && (
        <ErrorBoundary name="Convert Clip">
          <Suspense fallback={null}><ConvertClipModal
            open={true}
            matchId={selectedMatch.id}
            clipId={selectedClip.id}
            filePath={selectedClip.file_path}
            onClose={() => setConvertOpen(false)}
            onRevealFolder={handleRevealFile}
            onConverted={(r) => {
              notify(`Saved as ${r.format.toUpperCase()}`, 'mint');
              void refreshMatches();
            }}
          /></Suspense>
        </ErrorBoundary>
      )}

      {wayfinderOpen && (
        <ErrorBoundary name="Setup Wayfinder">
        <Suspense fallback={null}>
          <SetupWayfinderModal
        open={wayfinderOpen}
        engineLost={engineLost}
        problem={recordingProblem(liveStatus?.recordingSafety) ?? (headline?.tone === 'problem' ? headline.text : null)}
        preflight={livePreflight ?? preflight}
        optimizer={optimizer}
        fpsGuard={fpsGuard}
        settings={settings}
        setup={liveSetup ?? setup}
        onSampleFpsGuard={async () => {
          try {
            const res = await api.getFpsGuard(true);
            setFpsGuard(res.fpsGuard);
            notify(fpsGuardText(res.fpsGuard), 'mint');
          } catch (err) {
            notifyError(err, 'The load could not be measured.');
          }
        }}
        onClose={(markCompleted) => {
          setWayfinderOpen(false);
          try {
            // "Later" / Esc / backdrop: don't nag again on every launch (re-open via Setup Guide)
            window.localStorage.setItem('zeroframe.setupDismissed', '1');
          } catch {
            // ignore
          }
          if (markCompleted) {
            try {
              window.localStorage.setItem('zeroframe_wayfinder_done_v1', '1');
            } catch {
              // ignore
            }
          }
        }}
        onRefreshLive={async () => {
          const [pf, opt] = await Promise.all([
            api.getPreflight(true).catch(() => null),
            api.getFpsOptimizer(true).catch(() => null),
          ]);
          if (pf?.preflight) setPreflight(pf.preflight);
          if (opt?.optimizer) setOptimizer(opt.optimizer);
        }}
        onInstallObs={async () => {
          try {
            const res = await api.installObs();
            if (res.method === 'browser' && res.downloadUrl) {
              if (!postNativeMessage({ type: 'openExternalUrl', url: res.downloadUrl })) {
                window.open(res.downloadUrl, '_blank', 'noopener,noreferrer');
              }
            }
            notify(res.message || 'The OBS Studio installer starts now.', 'mint');
          } catch (err) {
            notifyError(err, 'The OBS installer could not be started.');
          }
        }}
        onLaunchObs={async () => {
          try {
            await api.launchObs({ minimizeToTray: false });
            notify('Starting OBS Studio…', 'mint');
          } catch (err) {
            notifyError(err, 'OBS Studio could not be started.');
          }
        }}
        onToggleAutoStartObs={async (enabled) => {
          try {
            const res = await api.updateSettings({ autoStartObs: enabled });
            setSettings(res.settings);
            notify(
              enabled
                ? 'OBS now starts together with ZeroFrame.'
                : 'OBS no longer starts by itself.',
              'mint',
            );
          } catch (err) {
            notifyError(err, 'The setting could not be saved.');
          }
        }}
        onLaunchRtss={async () => {
          try {
            await api.launchRtss();
            notify('RTSS was started.', 'mint');
          } catch (err) {
            notifyError(err, 'RTSS could not be started.');
          }
        }}
        onReconnectObs={reconnectObs}
        onSetCaptureMode={async (mode: CaptureMode) => {
          // A failure is shown inside the guide.
          const res = await api.setCaptureMode({ mode });
          setSettings((prev) => (prev ? { ...prev, mode: res.mode } : prev));
          await refreshSystem();
        }}
        onTestRecording={() => api.testRecording()}
        onSaveObsPassword={async (pw) => {
          const res = await api.updateSettings({ obsWsPassword: pw });
          setSettings(res.settings);
          notify('Password saved', 'mint');
        }}
        onInstallObsProfile={async () => {
          try {
            await api.installObsProfile();
            await Promise.all([refreshSystem(), loadVideoSettings().catch(() => {})]);
            notify('OBS is set up for your games.', 'mint');
          } catch (err) {
            notifyError(err, 'OBS could not be set up.');
          }
        }}
        onApplyOptimizer={applyOptimizer}
        onRollbackOptimizer={async () => {
          try {
            const res = await api.rollbackFpsOptimizations();
            setOptimizer(res.report);
            await refreshSystem();
            notify(res.message, 'mint');
          } catch (err) {
            notifyError(err, 'The old settings could not be put back.');
          }
        }}
        onPickClipsFolder={() => {
          if (!postNativeMessage({ type: 'pickFolder', currentPath: setup?.clipsDir || settings?.clipsDir })) {
            notify('Open the ZeroFrame app to choose a folder. It does not work in a browser.');
          }
        }}
        onGenerateNtfyTopic={async () => {
          try {
            const res = await api.generateNtfyTopic();
            setSettings(res.settings);
            notify('Your private address is ready. Type it into the ntfy app on your phone.', 'mint');
            return { topic: res.topic, url: res.url };
          } catch (err) {
            notifyError(err, 'The address could not be made.');
            return null;
          }
        }}
        onTestQueueAlert={async (opts) => {
          try {
            const res = await api.testQueueAlert(opts);
            notify(
              res.ntfy?.sent
                ? 'Sent. Look at your phone.'
                : res.ntfy?.error || 'The test alert was not delivered.',
              res.ntfy?.sent ? 'mint' : 'error',
            );
          } catch (err) {
            notifyError(err, 'The test alert could not be sent.');
          }
        }}
        onOpenExternalUrl={(url) => {
          if (!postNativeMessage({ type: 'openExternalUrl', url })) {
            window.open(url, '_blank', 'noopener,noreferrer');
          }
        }}
        onFinishToPlay={() => {
          setTab('capture');
        }}
      />
        </Suspense>
        </ErrorBoundary>
      )}

      {settings && (
        <SessionAlertsPrompt
          open={sessionAlertsOpen}
          settings={settings}
          onSaveChannels={async (patch) => {
            try {
              const res = await api.updateAlertChannels(patch);
              setSettings(res.settings);
              setAlertsMuted(Boolean(res.alertChannels.sessionMuted));
              const onList = [
                res.alertChannels.ntfyEnabled && res.alertChannels.ntfyConfigured ? 'phone' : null,
                res.alertChannels.discordEnabled && res.alertChannels.discordConfigured ? 'Discord' : null,
              ].filter(Boolean);
              notify(
                onList.length > 0
                  ? `Alerts are on: ${onList.join(' and ')}`
                  : 'Phone and Discord alerts are off until you switch them on again.',
                'mint',
              );
            } catch (err) {
              notifyError(err, 'The alert settings could not be saved.');
              throw err;
            }
          }}
          onMuteSession={async () => {
            try {
              const res = await api.updateAlertChannels({ muteSession: true });
              if (!res.alertChannels.sessionMuted) throw new Error('The alerts could not be muted. Restart ZeroFrame and try again.');
              setAlertsMuted(true);
              notify('Muted for this session. The alerts are back when ZeroFrame restarts, or after 12 hours.', 'mint');
            } catch (err) {
              notifyError(err, 'The alerts could not be muted.');
              throw err;
            }
          }}
          onOpenSetup={() => openSettingsSection('alerts')}
          onDismiss={() => setSessionAlertsOpen(false)}
        />
      )}

      {shortcutsOpen && (
        <Sheet title="Keys of the player" width="50rem" onClose={() => setShortcutsOpen(false)}>
          <div className="ky" ref={shortcutsRef}>
            {KEYS.map(([name, list]) => (
              <section key={name}>
                <h3>{name}</h3>
                {list.map(([key, what]) => <div key={key}><span>{what}</span><kbd>{key}</kbd></div>)}
              </section>
            ))}
          </div>
        </Sheet>
      )}

      <WayfinderPalette
        open={paletteOpen}
        actions={actions}
        find={find}
        onClose={() => setPaletteOpen(false)}
      />

      {wayfinderHighlight && (
        <ErrorBoundary name="Wayfinder Spotlight">
          <Suspense fallback={null}>
            <WayfinderSpotlightOverlay
              highlight={wayfinderHighlight}
              currentTab={tab}
              onSwitchTab={switchTabForWayfinder}
              onHighlightChange={setWayfinderHighlight}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {deathReelMatch && (
        <ErrorBoundary name="Match Reels">
          <Suspense fallback={null}>
            <MatchReelsModal
              match={deathReelMatch}
              initialMode={matchReelsInitialMode}
              onClose={() => {
                setDeathReelMatch(null);
                setMatchReelsInitialMode(undefined);
              }}
              onJumpToClip={(clipId, ts) => {
                if (selectedClip?.id === clipId) {
                  seekTo(ts);
                  return;
                }
                pendingLabSeekRef.current = { clipId, timestampSec: ts };
                void openRecording({ matchId: deathReelMatch.id, clipId }).then((opened) => {
                  if (!opened) pendingLabSeekRef.current = null;
                });
              }}
              onNotify={notify}
              onRevealFile={handleRevealFile}
              gameActive={Boolean(activeGameName)}
              onMarkersChanged={() => void refreshMatches()}
              onFindHighlights={() => {
                const { id } = deathReelMatch;
                setDeathReelMatch(null);
                setMatchReelsInitialMode(undefined);
                void handleAnalyzeMatch(id);
              }}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {weeklyRecapOpen && (
        <ErrorBoundary name="Weekly Recap">
          <Suspense fallback={null}>
            <WeeklyRecapModal
              savedDiscordWebhook={Boolean(settings?.queueAlertDiscordWebhookSet)}
              onClose={() => setWeeklyRecapOpen(false)}
              onJumpToMatch={(matchId) => void openRecording({ matchId })}
              onNotify={notify}
            />
          </Suspense>
        </ErrorBoundary>
      )}

      {previewExportOpen && lastCompletedExport && (
        <Sheet
          title={`${presetName(lastCompletedExport.preset)}${lastCompletedExport.actual_mb != null ? `, ${lastCompletedExport.actual_mb.toFixed(1)} MB` : ''}`}
          width="60rem"
          onClose={() => setPreviewExportOpen(false)}
        >
          <div className="ex-one" ref={exportPreviewRef}>
            <video key={lastCompletedExport.id} src={`/api/exports/${encodeURIComponent(lastCompletedExport.id)}/stream`} controls autoPlay />
          </div>
          <div className="sh-foot">
            <Btn onClick={() => { setPreviewExportOpen(false); setExportsOpen(true); }}>All exports</Btn>
            {lastCompletedExport.output_path && <Btn onClick={() => handleRevealFile(lastCompletedExport.output_path)}>Show in folder</Btn>}
            <Btn
              kind="primary"
              onClick={() =>
                void api
                  .copyExportToClipboard(lastCompletedExport.id)
                  .then((r) => notify(r.copied ? 'Copied. Press Ctrl+V in Discord.' : r.error || 'It could not be copied.', r.copied ? 'mint' : 'error'))
                  .catch((err) => notifyError(err, 'It could not be copied.'))
              }
            >
              Copy the file
            </Btn>
          </div>
        </Sheet>
      )}

      {exportsOpen && (
        <Suspense fallback={null}><ExportsModal
          exportingId={exportProgress?.id ?? null}
          onClose={() => setExportsOpen(false)}
          onRevealFile={handleRevealFile}
          onNotify={notify}
        /></Suspense>
      )}

      {confirmRequest && <ConfirmDialog request={confirmRequest} onAnswer={answerConfirm} />}
      <ToastStack toasts={toasts} onClose={closeToast} />
    </>
  );
}
