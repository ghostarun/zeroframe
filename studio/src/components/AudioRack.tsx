import { Play, Square } from 'lucide-react';
import type { AudioMixConfig, ClipRecord } from '../types';

interface AudioRackProps {
  clip: ClipRecord | null;
  audioMix: AudioMixConfig;
  exportPreset: string;
  auditioning: boolean;
  onChange: (next: AudioMixConfig) => void;
  onReset: () => void;
  onToggleAudition: () => void;
}

function gainToDbLabel(gain: number, enabled: boolean): string {
  if (!enabled || gain <= 0.01) return '−∞ dB';
  const db = Math.round(20 * Math.log10(gain));
  if (db === 0) return '0 dB';
  return db > 0 ? `+${db} dB` : `−${Math.abs(db)} dB`;
}

function gainToPercent(gain: number): number {
  // 0.0 -> 0%, 1.0 -> 78%, 2.0 -> 100%
  return Math.max(0, Math.min(100, Math.round((gain / 2) * 100)));
}

export function AudioRack({
  clip,
  audioMix,
  exportPreset,
  auditioning,
  onChange,
  onReset,
  onToggleAudition,
}: AudioRackProps) {
  const trackCount = clip?.audio_tracks?.length ?? 0;
  const isLosslessCopy = exportPreset === 'fast_trim';
  const hasIsolatedTracks = trackCount >= 4 && !isLosslessCopy;
  const isFullMix = !hasIsolatedTracks || audioMix.mode === 'passthrough_track1';

  const tracks = audioMix.tracks ?? {
    game: { enabled: true, gain: 1.0 },
    discord: { enabled: false, gain: 0.7 },
    mic: { enabled: true, gain: 1.1 },
  };

  const toggleFullMix = () => {
    if (!hasIsolatedTracks) return;
    if (isFullMix) {
      onChange({ mode: 'custom', tracks });
    } else {
      onChange({ mode: 'passthrough_track1', tracks });
    }
  };

  const toggleStem = (key: 'game' | 'discord' | 'mic') => {
    if (!hasIsolatedTracks) return;
    if (isFullMix) {
      onChange({
        mode: 'custom',
        tracks: {
          ...tracks,
          [key]: { ...tracks[key], enabled: true, gain: Math.max(0.8, tracks[key].gain) },
        },
      });
      return;
    }
    onChange({
      mode: 'custom',
      tracks: {
        ...tracks,
        [key]: { ...tracks[key], enabled: !tracks[key].enabled },
      },
    });
  };

  const setStemGain = (key: 'game' | 'discord' | 'mic', gain: number) => {
    if (!hasIsolatedTracks) return;
    const clamped = Number(Math.max(0, Math.min(2, gain)).toFixed(2));
    onChange({
      mode: 'custom',
      tracks: {
        ...tracks,
        [key]: { enabled: clamped > 0.01, gain: clamped },
      },
    });
  };

  const includedNames: string[] = [];
  if (isFullMix) {
    includedNames.push('Full mix');
  } else {
    if (tracks.game.enabled && tracks.game.gain > 0.01) includedNames.push('Game');
    if (tracks.discord.enabled && tracks.discord.gain > 0.01) includedNames.push('Discord');
    if (tracks.mic.enabled && tracks.mic.gain > 0.01) includedNames.push('Mic');
  }

  const summaryText =
    includedNames.length === 0
      ? 'Silent export.'
      : `Export includes ${includedNames.join(' + ')}.`;

  const stemDefs: Array<{ num: string; key: 'game' | 'discord' | 'mic'; name: string }> = [
    { num: '02', key: 'game', name: 'Game' },
    { num: '03', key: 'discord', name: 'Discord' },
    { num: '04', key: 'mic', name: 'Mic' },
  ];

  return (
    <div className="zf-audio-rack" aria-label="Audio track mixer">
      <div className="zf-rack-head">
        <h2>Audio</h2>
        <button type="button" className="zf-rack-reset" onClick={onReset}>
          Reset
        </button>
      </div>

      <p className="zf-rack-source">
        Source &nbsp;/&nbsp; <b>{isFullMix ? 'Full mix' : 'Isolated tracks'}</b>
      </p>

      {/* Track 01: Full Mix (Exclusive routing switch) */}
      <div className={`zf-track ${!isFullMix ? 'is-muted' : ''}`}>
        <div className="zf-track-row">
          <span className="zf-track-num">01</span>
          <span className="zf-track-name">Full mix</span>
          <span className="zf-track-db">{isFullMix ? '0 dB' : '— dB'}</span>
          <button
            type="button"
            className={`zf-mute-btn ${!isFullMix ? 'mutedout' : ''}`}
            disabled={!hasIsolatedTracks}
            onClick={toggleFullMix}
          >
            {isFullMix ? 'On' : 'Off'}
          </button>
        </div>
        <div className="zf-fader-wrap">
          <div className="zf-fader-track">
            <div className="zf-fader-fill" style={{ width: isFullMix ? '78%' : '0%' }} />
            <div className="zf-fader-cap" style={{ left: isFullMix ? '78%' : '0%' }} />
          </div>
        </div>
      </div>

      {/* Tracks 02–04: Isolated Game, Discord, Mic */}
      {stemDefs.map((stem) => {
        const cfg = tracks[stem.key];
        const off = isFullMix || !cfg.enabled || cfg.gain <= 0.01;
        const pct = off && isFullMix ? 0 : gainToPercent(cfg.gain);
        return (
          <div key={stem.key} className={`zf-track ${off ? 'is-muted' : ''}`}>
            <div className="zf-track-row">
              <span className="zf-track-num">{stem.num}</span>
              <span className="zf-track-name">{stem.name}</span>
              <span className="zf-track-db">
                {isFullMix ? '— dB' : gainToDbLabel(cfg.gain, cfg.enabled)}
              </span>
              <button
                type="button"
                className={`zf-mute-btn ${off ? 'mutedout' : ''}`}
                disabled={!hasIsolatedTracks}
                onClick={() => toggleStem(stem.key)}
                title={off ? `Unmute ${stem.name}` : `Mute ${stem.name}`}
              >
                {off ? (isFullMix ? 'Off' : 'Muted') : 'M'}
              </button>
            </div>
            <div className="zf-fader-wrap">
              <div className="zf-fader-track">
                <div className="zf-fader-fill" style={{ width: `${pct}%` }} />
                <div className="zf-fader-cap" style={{ left: `${pct}%` }} />
              </div>
              <input
                type="range"
                className="zf-fader-input"
                aria-label={`${stem.name} gain`}
                min={0}
                max={2}
                step={0.05}
                value={cfg.gain}
                disabled={!hasIsolatedTracks}
                onChange={(e) => setStemGain(stem.key, Number(e.target.value))}
              />
            </div>
          </div>
        );
      })}

      <p className="zf-rack-note">
        {isLosslessCopy
          ? 'Lossless Copy preserves all original audio tracks unmodified. Switch to Discord or Shorts preset to mute Discord or remix stems.'
          : trackCount < 4
            ? `This file has ${trackCount} audio track${trackCount === 1 ? '' : 's'}. Record with ZeroFrame 4-track OBS profile to isolate Discord & Mic.`
            : `${summaryText} Original audio stays intact.`}
      </p>

      <button
        type="button"
        className="zf-btn"
        style={{ width: '100%', padding: '7px 10px' }}
        disabled={!clip}
        onClick={onToggleAudition}
      >
        {auditioning ? <Square size={12} /> : <Play size={12} />}
        {auditioning ? 'Stop audition' : 'Audition selection'}
      </button>
    </div>
  );
}
