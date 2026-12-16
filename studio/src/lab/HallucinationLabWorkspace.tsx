import { useState } from 'react';
import {
  AudioLines,
  Crosshair,
  FlaskConical,
  Map as MapIcon,
  MessageSquareText,
  Sparkles,
} from 'lucide-react';
import type { ClipRecord, MatchSummary } from '../types';
import { SonarDeathCourtPanel } from './SonarDeathCourtPanel';
import { CommsLedgerPanel } from './CommsLedgerPanel';
import { WarRoomCrosshairPanel } from './WarRoomCrosshairPanel';
import { CoachMapReviewPanel } from './CoachMapReviewPanel';
import { FactorySquadPanel } from './FactorySquadPanel';

export interface HallucinationLabWorkspaceProps {
  matches: MatchSummary[];
  clips: ClipRecord[];
  selectedMatchId: string | null;
  selectedClipId: string | null;
}

type LabSection = 'audio_death' | 'comms_ledger' | 'war_crosshair' | 'coach_map_review' | 'factory_squad';

const LAB_SECTIONS: Array<{
  id: LabSection;
  label: string;
  subtitle: string;
  icon: typeof AudioLines;
}> = [
  {
    id: 'audio_death',
    label: '1 · Sonar & Death Court',
    subtitle: 'Track 2 Game-Sound DSP · 90s Death Reel',
    icon: AudioLines,
  },
  {
    id: 'comms_ledger',
    label: '2 · Comms Brain & Teamfights',
    subtitle: 'Mic-First FTS5 · Karaoke · Auto-Bleep · Ult Ledger',
    icon: MessageSquareText,
  },
  {
    id: 'war_crosshair',
    label: '3 · War Room & Crosshair Truth',
    subtitle: 'Monitor-2 Pace · Tilt Stop-Loss · Offline Aim ms/°',
    icon: Crosshair,
  },
  {
    id: 'coach_map_review',
    label: '4 · Coach, Map & Watch Party',
    subtitle: 'Telestrator · 2D Heatmaps · Synced Review Room',
    icon: MapIcon,
  },
  {
    id: 'factory_squad',
    label: '5 · Clip Factory, Squad Sync & Wrapped',
    subtitle: '9:16 HUD Remix · Beat-Sync · 5-POV Math · Wrapped',
    icon: Sparkles,
  },
];

export default function HallucinationLabWorkspace(props: HallucinationLabWorkspaceProps) {
  const [section, setSection] = useState<LabSection>('audio_death');

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        padding: '16px 20px 28px',
        height: '100%',
        overflowY: 'auto',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 10,
          padding: '12px 16px',
          borderRadius: 12,
          background: 'var(--surface-1)',
          border: '1px solid var(--border)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div
            style={{
              width: 34,
              height: 34,
              borderRadius: 9,
              background: 'rgba(255, 70, 85, 0.14)',
              border: '1px solid rgba(255, 70, 85, 0.42)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--accent)',
            }}
          >
            <FlaskConical size={18} />
          </div>
          <div>
            <div style={{ fontSize: 15, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 8 }}>
              ZeroFrame Hallucination Lab
              <span
                className="mono"
                style={{
                  fontSize: 10.5,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: 'rgba(46, 230, 166, 0.14)',
                  border: '1px solid rgba(46, 230, 166, 0.4)',
                  color: 'var(--mint)',
                }}
              >
                12 OPUS FEATURES · EXP
              </span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              Experimental Lab · Heavy FFmpeg/Whisper jobs run at low priority and auto-abort if a game launches.
            </div>
          </div>
        </div>
      </div>

      {/* 5-Suite Switcher */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 8 }}>
        {LAB_SECTIONS.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              style={{
                textAlign: 'left',
                padding: '10px 12px',
                borderRadius: 10,
                cursor: 'pointer',
                background: active ? 'rgba(255, 70, 85, 0.12)' : 'var(--surface-1)',
                border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                color: 'var(--ink)',
                display: 'flex',
                flexDirection: 'column',
                gap: 3,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 700 }}>
                <Icon size={14} style={{ color: active ? 'var(--accent)' : 'var(--ink-muted)' }} />
                <span>{item.label}</span>
              </div>
              <div style={{ fontSize: 11, color: 'var(--ink-muted)' }}>{item.subtitle}</div>
            </button>
          );
        })}
      </div>

      {/* Active Feature Suite */}
      <div style={{ flex: 1, minHeight: 0 }}>
        {section === 'audio_death' && (
          <SonarDeathCourtPanel
            matches={props.matches}
            clips={props.clips}
            selectedMatchId={props.selectedMatchId}
            selectedClipId={props.selectedClipId}
          />
        )}
        {section === 'comms_ledger' && (
          <CommsLedgerPanel
            matches={props.matches}
            clips={props.clips}
            selectedMatchId={props.selectedMatchId}
            selectedClipId={props.selectedClipId}
          />
        )}
        {section === 'war_crosshair' && (
          <WarRoomCrosshairPanel
            matches={props.matches}
            clips={props.clips}
            selectedMatchId={props.selectedMatchId}
            selectedClipId={props.selectedClipId}
          />
        )}
        {section === 'coach_map_review' && (
          <CoachMapReviewPanel
            matches={props.matches}
            clips={props.clips}
            selectedMatchId={props.selectedMatchId}
            selectedClipId={props.selectedClipId}
          />
        )}
        {section === 'factory_squad' && (
          <FactorySquadPanel
            matches={props.matches}
            clips={props.clips}
            selectedMatchId={props.selectedMatchId}
            selectedClipId={props.selectedClipId}
          />
        )}
      </div>
    </div>
  );
}
