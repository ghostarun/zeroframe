import { api } from '../../api';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { PlayerTelestrator } from '../../components/PlayerTelestrator';
import { FullscreenVideoOverlay } from '../../components/FullscreenVideoOverlay';
import { recordingTitle } from '../../utils/gameNames';
import { applyMediaVolumeBoost } from '../../utils/audioBoost';

import { useStudio } from '../../state/studioState';
import { clock, mapOf } from '../lib';
import { Btn } from '../ui';
import { useMx } from './useMatchScreen';

/** The player of the match screen: video, webcam, drawings, waiting and error states, full screen. */
export function VideoStage() {
  const { volumePct, setVolumePct, muted, setMuted, videoRef, videoStageRef, videoClickTimerRef, isPlaying, setIsPlaying, setFsHudInteracting, isFullscreen, exitFullscreen, toggleFullscreen, fsHudVisible, wakeFsHud, playheadSec, setPlayheadSec, videoDuration, setVideoDuration, trimStart, trimEnd, setTrimEnd, openedTrimRef, auditioning, setAuditioning, videoProxyClipId, setVideoProxyClipId, webcamState, webcamVideoRef, drawMode, setDrawMode, setPlaybackSpeedIdx, loopSelection, preparingProxyClipId, setPreparingProxyClipId, setMissingFileClipId, setSettledVideoClipId, streamWait, pendingLabSeekRef, notify, notifyError, selectedMatch, selectedClip, lastPlayheadUiRef, clipFileMissing, applyPendingSeek, togglePlay, PLAYBACK_SPEEDS, playbackRate, stopStemAudition, noteWatched, handleRevealFile, handleDeleteClip } = useStudio();
  const { jump, wantPlay, partEnd } = useMx();
  return (
    <div
                  ref={videoStageRef}
                  className={`mx-stage ${isFullscreen ? 'mx-full' : ''}`}
                  onMouseMove={isFullscreen ? wakeFsHud : undefined}
                  onPointerDown={isFullscreen ? wakeFsHud : undefined}
                  onTouchStart={isFullscreen ? wakeFsHud : undefined}
                  onDoubleClick={() => {
                    if (!selectedClip || drawMode) return;
                    if (videoClickTimerRef.current !== null) {
                      window.clearTimeout(videoClickTimerRef.current);
                      videoClickTimerRef.current = null;
                    }
                    toggleFullscreen();
                  }}
                  style={isFullscreen && !fsHudVisible ? { cursor: 'none' } : undefined}
                >
                  {selectedClip ? (
                    <>
                      <video
                        ref={videoRef}
                        key={`${selectedClip.id}_${videoProxyClipId === selectedClip.id ? 'proxy' : 'raw'}`}
                        src={
                          videoProxyClipId === selectedClip.id
                            ? `/api/clips/${encodeURIComponent(selectedClip.id)}/proxy`
                            : `/api/clips/${encodeURIComponent(selectedClip.id)}/stream`
                        }
                        poster={`/api/clips/${encodeURIComponent(selectedClip.id)}/thumb?t=${Math.min(5, Math.floor((selectedClip.duration_sec || 10) * 0.15))}&w=1600`}
                        className="mx-video"
                        preload="metadata"
                        onClick={() => {
                          if (drawMode) return;
                          if (videoClickTimerRef.current !== null) {
                            window.clearTimeout(videoClickTimerRef.current);
                            videoClickTimerRef.current = null;
                          }
                          videoClickTimerRef.current = window.setTimeout(() => {
                            videoClickTimerRef.current = null;
                            togglePlay();
                          }, 200);
                        }}
                        onDoubleClick={(e) => {
                          if (drawMode) return;
                          e.stopPropagation();
                          if (videoClickTimerRef.current !== null) {
                            window.clearTimeout(videoClickTimerRef.current);
                            videoClickTimerRef.current = null;
                          }
                          toggleFullscreen();
                        }}
                        onError={() => {
                          setSettledVideoClipId(selectedClip.id);
                          if (videoProxyClipId === selectedClip.id || clipFileMissing) return;
                          // The copy that is shown instead starts at the same place.
                          pendingLabSeekRef.current ??= { clipId: selectedClip.id, timestampSec: playheadSec };
                          setPreparingProxyClipId(selectedClip.id);
                          void api
                            .getProxyMeta(selectedClip.id)
                            .then((meta) => {
                              if (meta.status === 'READY') {
                                setVideoProxyClipId(selectedClip.id);
                              } else if (meta.status === 'SOURCE_MISSING') {
                                setMissingFileClipId(selectedClip.id);
                              } else if (meta.status === 'DEFERRED_GAME_ACTIVE') {
                                notify('This video needs a preview copy. It is made as soon as your game is closed.');
                              } else {
                                notify('This video cannot be shown here. Open its folder and play it with another player.', 'error');
                              }
                            })
                            .catch((err) => notifyError(err, 'This video could not be loaded.'))
                            .finally(() => setPreparingProxyClipId((prev) => (prev === selectedClip.id ? null : prev)));
                        }}
                        onLoadedMetadata={(e) => {
                          setPreparingProxyClipId(null);
                          setSettledVideoClipId(selectedClip.id);
                          setMissingFileClipId(null);
                          e.currentTarget.playbackRate = playbackRate;
                          const d = e.currentTarget.duration;
                          if (Number.isFinite(d) && d > 0) {
                            setVideoDuration(d);
                            const opened = openedTrimRef.current;
                            if (opened && !opened.edited) opened.end = Math.min(d, opened.end);
                            setTrimEnd((prev) => Math.min(d, prev > 0 ? prev : Math.min(d, 15)));
                          }
                          applyPendingSeek(e.currentTarget);
                        }}
                        onCanPlay={(e) => {
                          // A jump can get lost while the first pictures load: check it once more.
                          const pending = pendingLabSeekRef.current;
                          if (pending && Math.abs(e.currentTarget.currentTime - pending.timestampSec) > 1) applyPendingSeek(e.currentTarget);
                          if (!pending?.clipId || pending.clipId === selectedClip.id) pendingLabSeekRef.current = null;
                          if (wantPlay.current) {
                            wantPlay.current = false;
                            void e.currentTarget.play().catch(() => {});
                          }
                        }}
                        onPlay={(e) => {
                          setIsPlaying(true);
                          e.currentTarget.playbackRate = playbackRate;
                          if (!auditioning) {
                            applyMediaVolumeBoost(e.currentTarget, volumePct, muted);
                          }
                          const cam = webcamVideoRef.current;
                          if (cam && webcamState.enabled) {
                            cam.playbackRate = playbackRate;
                            try { cam.currentTime = e.currentTarget.currentTime; } catch {}
                            void cam.play().catch(() => {});
                          }
                        }}
                        onPause={() => {
                          setIsPlaying(false);
                          stopStemAudition();
                          setAuditioning(false);
                          webcamVideoRef.current?.pause();
                        }}
                        onSeeked={(e) => {
                          const cam = webcamVideoRef.current;
                          if (cam && webcamState.enabled) {
                            try { cam.currentTime = e.currentTarget.currentTime; } catch {}
                          }
                        }}
                        onTimeUpdate={(e) => {
                          const cur = e.currentTarget.currentTime;
                          noteWatched(selectedClip, cur);
                          const cam = webcamVideoRef.current;
                          if (cam && webcamState.enabled && Math.abs(cam.currentTime - cur) > 0.25) {
                            try { cam.currentTime = cur; } catch {}
                          }
                          if (loopSelection && trimEnd > trimStart + 0.5 && cur >= trimEnd) {
                            if (partEnd.current?.()) return;
                            e.currentTarget.currentTime = trimStart;
                            lastPlayheadUiRef.current = trimStart;
                            setPlayheadSec(trimStart);
                            return;
                          }
                          if (auditioning && cur >= trimEnd) {
                            e.currentTarget.pause();
                            stopStemAudition();
                            setAuditioning(false);
                            lastPlayheadUiRef.current = cur;
                            setPlayheadSec(cur);
                            return;
                          }
                          // Throttle React tree commits during playback to <= 5 Hz (200 ms) while keeping loop/audition exact
                          if (Math.abs(cur - lastPlayheadUiRef.current) >= 0.2) {
                            lastPlayheadUiRef.current = cur;
                            setPlayheadSec(cur);
                          }
                        }}
                      />
                      {webcamState.enabled && webcamState.streamUrl && (
                        <video
                          ref={webcamVideoRef}
                          src={webcamState.streamUrl}
                          muted
                          playsInline
                          preload="auto"
                          aria-label="Webcam"
                          style={{
                            position: 'absolute',
                            pointerEvents: 'none',
                            zIndex: 4,
                            ...(webcamState.corner.includes('top') ? { top: '2%' } : { bottom: '2%' }),
                            ...(webcamState.corner.includes('left') ? { left: '2%' } : { right: '2%' }),
                            width: `${Math.max(15, Math.min(32, webcamState.widthPct))}%`,
                            aspectRatio: webcamState.shape === 'circle' ? '1 / 1' : '16 / 9',
                            borderRadius: webcamState.shape === 'circle' ? '9999px' : '10px',
                            objectFit: 'cover',
                            transform: webcamState.mirrorHorizontal ? 'scaleX(-1)' : undefined,
                            boxShadow: '0 6px 20px rgba(0, 0, 0, 0.55)',
                            border: '1px solid rgba(255, 255, 255, 0.16)',
                          }}
                        />
                      )}
                      <ErrorBoundary name="Player Telestrator">
                        <PlayerTelestrator
                          clipId={selectedClip.id}
                          matchId={selectedMatch?.id ?? null}
                          game={selectedClip.game}
                          mapName={selectedMatch?.map_name ?? null}
                          playheadSec={playheadSec}
                          drawMode={drawMode}
                          onExitDrawMode={() => setDrawMode(false)}
                          videoRef={videoRef}
                          onSeek={jump}
                          onNotify={notify}
                        />
                      </ErrorBoundary>
                      {clipFileMissing && (
                        <div role="status" className="mx-note">
                          <h2>The file is missing</h2>
                          <p>The video was moved or deleted outside ZeroFrame:</p>
                          <p className="dim mx-path">{selectedClip.file_path}</p>
                          <div className="row">
                            <Btn onClick={() => handleRevealFile(selectedClip.file_path.replace(/[\\/][^\\/]*$/, ''))}>Open the folder</Btn>
                            <Btn onClick={() => void handleDeleteClip(selectedClip)}>Remove from the library</Btn>
                          </div>
                        </div>
                      )}
                      {!clipFileMissing && (preparingProxyClipId === selectedClip.id || streamWait) && (
                        <div role="status" className={`mx-wait ${drawMode ? 'up' : ''}`} style={{ bottom: isFullscreen ? '7rem' : '1rem' }}>
                          {streamWait?.percent != null ? `Preparing the video, ${Math.round(streamWait.percent)} %` : 'Preparing the video…'}
                        </div>
                      )}
                      {isFullscreen && (
                        <FullscreenVideoOverlay
                          visible={fsHudVisible}
                          title={recordingTitle(selectedClip, selectedMatch)}
                          isPlaying={isPlaying}
                          currentSec={playheadSec}
                          durationSec={videoDuration}
                          markers={selectedClip.markers}
                          muted={muted}
                          volumePct={volumePct}
                          maxVolumePct={300}
                          playbackRate={playbackRate}
                          onTogglePlay={togglePlay}
                          onSeek={jump}
                          onToggleMute={() => setMuted((m) => !m)}
                          onVolumeChange={(v) => {
                            setVolumePct(v);
                            if (v > 0 && muted) setMuted(false);
                          }}
                          onPlaybackRateChange={(rate) => {
                            const idx = PLAYBACK_SPEEDS.findIndex((s) => Math.abs(s - rate) < 0.01);
                            if (idx >= 0) setPlaybackSpeedIdx(idx);
                          }}
                          onExitFullscreen={() => void exitFullscreen()}
                          onInteractChange={setFsHudInteracting}
                        />
                      )}
                    </>
                  ) : (
                    <NoVideo />
                  )}
                </div>
  );
}

/** The place of the video when there is none: loading, no answer, still recording, or never recorded. */
function NoVideo() {
  const { loadedMatches, matchesLoaded, matchesError, refreshMatches, engineLost, selectedMatch: m, settings, setTab, livePreflight, setWayfinderOpen } = useStudio();
  if (matchesError && loadedMatches.length === 0) {
    return (
      <div className="mx-note" role="alert">
        <h2>Your matches could not be loaded</h2>
        <p className="dim">{matchesError} Your recordings are not affected.</p>
        <Btn onClick={() => void refreshMatches()}>Try again</Btn>
      </div>
    );
  }
  if (engineLost && !m) return <div className="mx-note" role="status"><h2>ZeroFrame does not answer</h2><p className="dim">It restarts by itself. Your recordings are safe.</p></div>;
  if (!matchesLoaded) return <div className="mx-note" role="status"><h2>Loading the match…</h2></div>;
  if (m?.status === 'recording') {
    const clip = settings?.hotkeyClip ?? 'F8';
    const mark = settings?.hotkeyBookmark ?? 'Ctrl+F10';
    const keys = [clip && `${clip} saves a clip`, mark && `${mark} sets a bookmark`].filter(Boolean).join(', ');
    return (
      <div className="mx-note" role="status">
        <h2 className="row"><i className="led rec" />Recording {mapOf(m)} since {clock(m.started_at)}</h2>
        <p className="dim">{keys && `${keys}. `}The video opens here shortly after the match.</p>
      </div>
    );
  }
  if (m?.status === 'finalizing') return <div className="mx-note" role="status"><h2>Finishing the recording…</h2><p className="dim">It opens here by itself in a moment.</p></div>;
  if (m) return <div className="mx-note"><h2>This match has no video</h2><p className="dim">It was deleted, or the recording never reached the disk. Its numbers and your notes are still here.</p></div>;
  return (
    <div className="mx-note">
      <h2>{loadedMatches.length ? 'This match is not here any more' : 'No recordings yet'}</h2>
      <p className="dim">{loadedMatches.length ? 'It was deleted, or the link is old.' : 'Your next match shows up here by itself.'}</p>
      <div className="row">
        <Btn onClick={() => setTab('matches')}>Go to Matches</Btn>
        {livePreflight && !livePreflight.overallReady && <Btn kind="primary" onClick={() => setWayfinderOpen(true)}>Finish setup</Btn>}
      </div>
    </div>
  );
}