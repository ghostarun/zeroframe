/** Settings, Sound and webcam. */
import { MicPanel, useAudioWebcam, VoicePanel, WebcamPanel } from '../../components/AudioWebcamCard';
import { Cols, Panel, S } from './parts';
import type { GroupProps } from './types';

const TRACKS = [[1, 'Everything together'], [2, 'Game'], [3, 'Discord'], [4, 'Your mic']] as const;

function Levels({ status, engineLost }: GroupProps) {
  const tracks = status?.audioHealth?.tracks ?? [];
  return (
    <Panel title="Sound levels" right={<span className="dim">Close to 0 dB is too loud</span>} className="se-levels">
      <S id="levels">
        {TRACKS.map(([no, name]) => {
          const t = tracks.find((x) => x.track === no);
          const db = !engineLost && t && !t.muted && t.peakDb !== null && Number.isFinite(t.peakDb) ? t.peakDb : null;
          const text = engineLost || !t ? 'No signal' : t.muted ? 'Muted' : db === null ? 'No signal' : `${Math.round(db)} dB`;
          return (
            <div className="st" key={no}>
              <span>{name}</span>
              <span className="row">
                <span className="lv" role="img" aria-label={`${name}: ${text}`}><i className={db !== null && db > -7.5 ? 'hot' : ''} style={{ width: `${db === null ? 0 : Math.max(0, Math.min(1, (db + 60) / 60)) * 100}%` }} /></span>
                <span className="dim rv" style={{ minWidth: '5rem' }}>{text}</span>
              </span>
            </div>
          );
        })}
      </S>
    </Panel>
  );
}

export function SoundGroup(p: GroupProps) {
  const av = useAudioWebcam(p.onToast);
  return (
    <Cols
      panels={[
        [1, 1, <Levels key="levels" {...p} />],
        [1, 2, <MicPanel key="mic" av={av} />],
        [1, 2, <VoicePanel key="voice" av={av} />],
        [2, 3, <WebcamPanel key="cam" av={av} />],
      ]}
    />
  );
}