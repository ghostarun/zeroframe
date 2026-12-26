import { KILLS, useMx } from './useMatchScreen';
import { mmss } from '../lib';
import { Btn, IconBtn, Pop, Seg } from '../ui';

export const speedText = (r: number): string => `${r}x`;

/** One line under the video: play, jumps, time, speed, loop, drawing, sound, full screen. */
export function Transport() {
  const { s, jumpMark, marks, cam } = useMx();
  const off = !s.selectedClip;
  const kills = marks.some((m) => KILLS.has(m.kind));
  const deaths = marks.some((m) => m.kind === 'death');
  const vol = s.muted ? 0 : s.volumePct;
  return (
    <div className="mx-bar panel" role="group" aria-label="Player">
      <IconBtn n={s.isPlaying ? 'pause' : 'play'} label={s.isPlaying ? 'Pause (Space)' : 'Play (Space)'} disabled={off} onClick={s.togglePlay} />
      <IconBtn n="prev" label="Kill before (J)" disabled={!kills} onClick={() => jumpMark(-1, (m) => KILLS.has(m.kind))} />
      <IconBtn n="next" label="Next kill (L)" disabled={!kills} onClick={() => jumpMark(1, (m) => KILLS.has(m.kind))} />
      <Btn size="sm" className="mx-nd" disabled={!deaths} title="Next death (N)" onClick={() => jumpMark(1, (m) => m.kind === 'death')}>Next death</Btn>
      {s.selectedClip && <span className="mx-time" title="Where the video is, and how long it is"><b>{mmss(s.playheadSec, true)}</b> <span className="dim">of {mmss(s.videoDuration || s.selectedClip?.duration_sec || 0)}</span></span>}
      <span className="sp" />
      <Pop label="Speed" className="mx-pad" button={(open, toggle) => <Btn size="sm" className="mx-speed" disabled={off} on={s.playbackRate !== 1} aria-expanded={open} title="Speed ( [ and ] )" onClick={toggle}>{speedText(s.playbackRate)}</Btn>}>
        {(close) => <Seg label="Speed" value={s.playbackSpeedIdx} options={s.PLAYBACK_SPEEDS.map((r, i) => [i, speedText(r)] as const)} onChange={(i) => { s.setPlaybackSpeedIdx(i); close(); }} />}
      </Pop>
      <IconBtn n="loop" label="Repeat the selected part (R)" on={s.loopSelection} disabled={off} onClick={() => s.setLoopSelection((v) => !v)} />
      <IconBtn n="pen" label="Draw on the video (D)" on={s.drawMode} disabled={off} onClick={() => s.setDrawMode((v) => !v)} />
      {cam.part && <IconBtn n="cam" label="Show the webcam" on={cam.state.enabled} onClick={() => cam.set({ enabled: !cam.state.enabled })} />}
      <IconBtn n={vol ? 'sound' : 'mute'} label={s.muted ? 'Sound on (M)' : 'Mute (M)'} on={s.volumePct > 100 && !s.muted} onClick={() => s.setMuted((v) => !v)} />
      <input className="mx-vol" type="range" min={0} max={300} step={5} value={vol} aria-label="Volume" title={`Volume ${vol} %`} onChange={(e) => { const v = Number(e.target.value); s.setVolumePct(v); if (v > 0 && s.muted) s.setMuted(false); }} />
      <span className="mx-pct dim">{vol ? `${vol} %` : 'Off'}</span>
      <IconBtn n="full" label="Full screen (F)" disabled={off} onClick={s.toggleFullscreen} />
    </div>
  );
}
