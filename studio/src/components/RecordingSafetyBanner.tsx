import { AlertTriangle } from 'lucide-react';
import type { CaptureHeadline, RecordingSafetyStatus } from '../types';

const STATE_TEXT: Record<string, string> = {
  not_recording: 'A match is running, but OBS is not recording it. ZeroFrame keeps trying to start it.',
  obs_unreachable: 'A match is running, but OBS cannot be reached.',
  paused: 'The recording is paused in OBS.',
  stalled: 'OBS says it is recording, but the file is not growing.',
};

const GAME_NAME: Record<string, string> = {
  overwatch2: 'Overwatch 2',
  valorant: 'VALORANT',
  the_finals: 'THE FINALS',
};

/** What stands in the way of recording right now, in one sentence. Null when everything works. */
export function recordingProblem(safety: RecordingSafetyStatus | null | undefined): string | null {
  if (!safety) return null;
  const state = safety.supervisor?.state;
  if (state && STATE_TEXT[state]) return safety.supervisor?.message || STATE_TEXT[state]!;
  if (safety.pendingMatch) {
    const game = GAME_NAME[safety.pendingMatch.game] ?? 'game';
    return `Your ${game} match was detected, but OBS is not recording it yet. ${safety.obs?.message ?? 'ZeroFrame keeps trying.'}`;
  }
  if (safety.obs?.problem && safety.obs.message) return safety.obs.message;
  if (!safety.detectionProblem) return null;
  const text = safety.detectionProblem.charAt(0).toUpperCase() + safety.detectionProblem.slice(1);
  return safety.activeSource === 'failsafe'
    ? `${text}. ZeroFrame records everything until that works again, so no match is lost.`
    : `${text}. ZeroFrame keeps trying on its own.`;
}

export function RecordingSafetyBanner(props: {
  safety: RecordingSafetyStatus | null | undefined;
  headline: CaptureHeadline | null;
  /** The ZeroFrame engine does not answer: everything else on the page is old. */
  engineLost: boolean;
  onOpenSetup: () => void;
}) {
  const headlineProblem = props.headline?.tone === 'problem' ? props.headline.text : null;
  const safetyProblem = props.engineLost ? null : recordingProblem(props.safety);
  const problem = safetyProblem ?? headlineProblem;
  if (!problem) return null;
  // The setup guide helps with OBS. It has nothing to offer when only the screen reading is stuck.
  const setupHelps = !props.engineLost && (
    !safetyProblem ||
    Boolean(props.safety?.supervisor && STATE_TEXT[props.safety.supervisor.state]) ||
    Boolean(props.safety?.pendingMatch || props.safety?.obs?.problem)
  );
  return (
    <div role="alert" className="warn">
      <AlertTriangle size={18} style={{ color: 'var(--accent)', flex: 'none' }} />
      <p style={{ minWidth: 0 }}>{problem}</p>
      {setupHelps && (
        <button type="button" className="btn sm" onClick={props.onOpenSetup}>
          Fix it
        </button>
      )}
    </div>
  );
}
