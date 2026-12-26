/** How it sounds and looks: volume, speed, the tracks, the mic, the webcam. Fits without scrolling. */
import { useState } from 'react';
import type { AudioMixPresetId, MicCleanupState } from '../../components/rail/ClipInspectorRailExtras';
import { DEFAULT_AUDIO_MIX } from '../../state/shared';
import { mmss } from '../lib';
import { Btn, Check, Icon, Range, Seg, Select, SwitchRow } from '../ui';
import { speedText } from './Transport';
import { useMx } from './useMatchScreen';

const TRACKS = [['game', 'Game'], ['discord', 'Discord'], ['mic', 'Mic']] as const;
const CLEAN: ReadonlyArray<readonly [keyof MicCleanupState, string, string]> = [
  ['windCut90Hz', 'Less rumble', 'Takes out deep rumble and desk bumps'],
  ['noiseGate', 'Quiet pauses', 'Turns the mic down while you are not talking'],
  ['fanDenoise', 'Less fan noise', 'Takes out steady noise from fans and the room'],
  ['normalize', 'Even volume', 'Makes your voice equally loud all the time'],
];
const CORNERS = [['top_left', 'Top left'], ['top_right', 'Top right'], ['bottom_left', 'Bottom left'], ['bottom_right', 'Bottom right']] as const;

export function SoundTab() {
  const { s, cam } = useMx();
  const { audioMix, setAudioMix, micCleanup, setMicCleanup, sound, exportPreset } = s;
  const count = s.selectedClip?.audio_tracks?.length ?? 0;
  const separate = count >= 4;
  const copy = exportPreset === 'fast_trim';
  const tracks = audioMix.tracks ?? DEFAULT_AUDIO_MIX.tracks!;
  const all = audioMix.mode === 'passthrough_track1';
  const [last, setLast] = useState<AudioMixPresetId | null>(null);
  const shown = all ? 'all' : last && tracks.game.enabled && tracks.game.gain === 1 && tracks.discord.enabled === (last === 'full_squad') && tracks.mic.enabled === (last !== 'gameplay_only')
    ? last : tracks.game.enabled && !tracks.discord.enabled ? (tracks.mic.enabled ? 'game_and_mic' : 'gameplay_only') : tracks.game.enabled && tracks.mic.enabled ? 'full_squad' : 'own';
  const setTrack = (k: 'game' | 'discord' | 'mic', p: { enabled?: boolean; gain?: number }) => {
    const gain = Number(Math.max(0, Math.min(2, p.gain ?? tracks[k].gain)).toFixed(2));
    setAudioMix({ mode: 'custom', tracks: { ...tracks, [k]: { enabled: p.enabled ?? gain > 0.01, gain: p.enabled && gain < 0.05 ? 1 : gain } } });
  };
  const w = cam.state;
  return (
    <div className="mx-sound">
      <div className="mx-line"><span>Volume</span><Range label="Volume" min={0} max={300} step={5} unit="%" value={s.muted ? 0 : s.volumePct} onChange={(v) => { s.setVolumePct(v); if (v > 0) s.setMuted(false); }} />
        <Seg label="Volume steps" value={s.muted ? 0 : s.volumePct} options={[[100, '100'], [200, '200'], [300, '300']]} onChange={(v) => { s.setVolumePct(v); s.setMuted(false); }} /></div>
      <div className="mx-line"><span>Speed</span><Seg label="Speed" value={s.playbackSpeedIdx} options={s.PLAYBACK_SPEEDS.map((r, i) => [i, speedText(r)] as const)} onChange={(i) => s.setPlaybackSpeedIdx(i)} /></div>

      <section>
        <div className="row mx-h"><h3>Sound of your exports</h3><span className="sp" />
          <Btn size="sm" disabled={!s.selectedClip} title="Plays the selected part with exactly this sound" onClick={() => void s.handleToggleAudition()}><Icon n={s.auditioning ? 'pause' : 'play'} />{s.auditioning ? 'Stop' : 'Listen'}</Btn>
        </div>
        {separate && (
          <>
            <Seg label="Ready mixes" disabled={copy} value={shown} options={[['gameplay_only', 'Game only'], ['game_and_mic', 'Game and mic'], ['full_squad', 'With Discord'], ['all', 'As recorded']]}
              onChange={(v) => { if (v === 'all') { setLast(null); setAudioMix({ mode: 'passthrough_track1', tracks }); } else { setLast(v as AudioMixPresetId); s.handleApplyAudioPreset(v as AudioMixPresetId); } }} />
            <div className={`mx-tracks ${all || copy ? 'off' : ''}`}>
              {TRACKS.map(([k, name]) => {
                const on = !all && tracks[k].enabled;
                return (
                  <div className="mx-line" key={k}>
                    <Check on={on} disabled={copy} onChange={(v) => setTrack(k, { enabled: v })}>{name}</Check>
                    <Range label={`How loud ${name} is`} disabled={copy || all} min={0} max={200} step={5} unit="%" value={Math.round((on ? tracks[k].gain : 0) * 100)} onChange={(v) => setTrack(k, { gain: v / 100 })} />
                  </div>
                );
              })}
            </div>
          </>
        )}
        <p className="dim mx-say">{sound.text}{copy && separate ? ' To choose the sound, pick another format under Share.' : ''}{separate && !copy && !all && (tracks.game.gain !== 1 || shown === 'own') && <> <button type="button" className="lk u" onClick={() => { setLast(null); setAudioMix(DEFAULT_AUDIO_MIX); }}>Reset the mix</button></>}</p>
      </section>

      {separate && <section>
        <h3>Clean up your mic</h3>
        <div className="mx-two">{CLEAN.map(([k, name, hint]) => <Check key={k} on={micCleanup[k]} title={hint} onChange={(v) => setMicCleanup({ ...micCleanup, [k]: v })}>{name}</Check>)}</div>
      </section>}

      <section>
        {!cam.part ? (
          <>
            <h3>Webcam</h3>
            <p className="dim mx-say">{cam.loading ? 'Looking for the webcam video of this match…' : <>There is no webcam video for this match. <button type="button" className="lk u" onClick={() => s.openSettingsSection('rec')}>Recording settings</button></>}</p>
          </>
        ) : (
          <>
            <SwitchRow on={w.enabled} onChange={(v) => cam.set({ enabled: v })} label={<b className="mx-h3">Webcam on the video</b>} />
            <div className={`mx-cam ${w.enabled ? '' : 'off'}`}>
              <Select label="Corner" value={w.corner} options={CORNERS} onChange={(v) => cam.set({ corner: v })} />
              <Seg label="Shape" value={w.shape} options={[['rounded', 'Wide'], ['circle', 'Round']]} onChange={(v) => cam.set({ shape: v })} />
              <Range label="Size of the webcam picture" min={15} max={32} unit="%" value={Math.max(15, Math.min(32, Math.round(w.widthPct)))} onChange={(v) => cam.set({ widthPct: v })} />
              <Check on={w.mirrorHorizontal} onChange={(v) => cam.set({ mirrorHorizontal: v })}>Mirrored</Check>
              {cam.parts.length > 1 && <Select label="Part of the webcam video" value={cam.part.id} options={cam.parts.map((x) => [x.id, `Part ${x.segment_index + 1}${x.duration_sec ? `, ${mmss(x.duration_sec)}` : ''}`] as const)} onChange={cam.choose} />}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
