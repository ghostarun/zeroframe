import type { CaptureMode, CaptureStatus } from '../types.js';

/** recording: a file is being written. waiting: everything is fine, nothing to do. off: the player switched it off. */
export type CaptureHeadlineTone = 'recording' | 'waiting' | 'off' | 'problem';

/** v9.0.0: the one answer to "what is ZeroFrame doing right now?". Studio, tray and widget all show this text. */
export interface CaptureHeadline {
  tone: CaptureHeadlineTone;
  /** At most 20 characters, for buttons and the widget. */
  label: string;
  /** One full sentence. */
  text: string;
}

export interface CaptureHeadlineInput {
  status: Pick<
    CaptureStatus,
    'connected' | 'recordingActive' | 'replayBufferActive' | 'replaySeconds' | 'streamingActive'
  >;
  mode: CaptureMode;
  /** Display name of the game being recorded or played, when known. */
  gameName: string | null;
  gameActive: boolean;
  /** The recording that runs was started by hand (F9, Universal Capture, OBS itself). */
  manual: boolean;
  matchLive: boolean;
  autoDetectionOn: boolean;
  /** False: ZeroFrame does not look for games at all. */
  gameWatchOn?: boolean;
  /** ZeroFrame looks for games but gets no answer: it hangs, or Windows does not list the programs. */
  gameWatchFails?: boolean;
  supervisor: { state: string; message: string | null } | null;
  pendingMatch: boolean;
  obsMessage: string | null;
  detectionProblem: string | null;
  /** The game picture stands still: minimised. Not a problem, but matches cannot be seen until it is back. */
  pictureStandsStill?: boolean;
  /** The picture of the match that is being recorded does not change any more. */
  recordingStandsStill?: boolean;
  /** OBS gets no sound from the game although it records. */
  gameSoundMissing?: boolean;
  /** The player stopped the recording of the match that is still running. */
  stoppedByPlayer?: boolean;
  clipKey: string;
}

const sentence = (text: string): string => {
  const t = text.trim();
  const cased = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?)]$/.test(cased) ? cased : `${cased}.`;
};

function describeReplaySeconds(sec: number): string {
  if (!(sec > 0)) return 'last moments';
  if (sec < 90) return `last ${Math.round(sec)} seconds`;
  return `last ${Number((sec / 60).toFixed(1))} minutes`;
}

export function describeCapture(input: CaptureHeadlineInput): CaptureHeadline {
  const { status, supervisor } = input;
  const yourMatch = input.gameName ? `your ${input.gameName} match` : 'your match';

  if (!status.connected) {
    return {
      tone: 'problem',
      label: 'OBS not connected',
      text: input.obsMessage
        ? sentence(input.obsMessage)
        : 'OBS is not connected, so nothing can be recorded. Start OBS.',
    };
  }
  if (supervisor && ['not_recording', 'obs_unreachable', 'paused', 'stalled'].includes(supervisor.state)) {
    return {
      tone: 'problem',
      label: supervisor.state === 'paused' ? 'Recording paused' : 'NOT RECORDING',
      text: sentence(supervisor.message ?? 'A match is running but OBS is not recording it'),
    };
  }
  if (input.pendingMatch) {
    return {
      tone: 'problem',
      label: 'NOT RECORDING',
      text: `A match was found, but OBS is not recording ${yourMatch} yet. ZeroFrame keeps trying.`,
    };
  }
  if (status.recordingActive) {
    if (input.manual) {
      return { tone: 'recording', label: 'Recording', text: 'Recording. You started this one, so you stop it.' };
    }
    if (input.matchLive && input.recordingStandsStill) {
      return {
        tone: 'problem',
        label: 'Picture stands still',
        text: `Recording ${yourMatch}, but the picture stands still. Go back to the game. If that does not help, restart OBS.`,
      };
    }
    if (input.matchLive) {
      const sound = input.gameSoundMissing ? ', but the game has no sound' : '';
      return { tone: 'recording', label: 'Recording', text: `Recording ${yourMatch}${sound}.` };
    }
    return { tone: 'recording', label: 'Recording', text: input.gameName ? `Recording ${input.gameName}.` : 'Recording.' };
  }
  if (status.streamingActive) {
    return { tone: 'recording', label: 'LIVE', text: 'You are live. Nothing is being recorded on this PC.' };
  }
  if (input.gameWatchOn === false && !status.replayBufferActive) {
    return {
      tone: 'off',
      label: 'Auto-record off',
      text: 'ZeroFrame is not looking for games, so nothing is recorded by itself. Switch it on under Capture.',
    };
  }
  if (input.gameWatchFails) {
    return {
      tone: 'problem',
      label: 'Cannot see games',
      text: 'ZeroFrame cannot see which games are open right now. It keeps trying by itself.',
    };
  }
  if (input.mode === 'competitive_replay') {
    if (status.replayBufferActive) {
      return {
        tone: 'waiting',
        label: 'Clips ready',
        text: `Press ${input.clipKey} to save the ${describeReplaySeconds(status.replaySeconds)}. Whole matches are not recorded.`,
      };
    }
    return input.gameActive
      ? { tone: 'off', label: 'Clips are off', text: `The replay buffer is off, so ${input.clipKey} saves nothing.` }
      : {
          tone: 'waiting',
          label: 'Waiting for a game',
          text: 'Instant clips switch on when your game opens. Whole matches are not recorded.',
        };
  }
  if (input.mode === 'session_continuous') {
    return { tone: 'waiting', label: 'Auto-record on', text: 'Auto-record is on. Recording starts when your game opens.' };
  }
  if (!input.autoDetectionOn) {
    return {
      tone: 'off',
      label: 'Auto-record off',
      text: 'Match detection is switched off, so matches are only recorded when you start them yourself.',
    };
  }
  if (input.stoppedByPlayer) {
    return { tone: 'off', label: 'Stopped by you', text: 'You stopped this recording. Auto-record goes on with the next match.' };
  }
  if (input.detectionProblem) {
    return { tone: 'problem', label: 'Cannot see matches', text: sentence(input.detectionProblem) };
  }
  if (input.pictureStandsStill) {
    return {
      tone: 'waiting',
      label: 'Game minimised',
      text: `${input.gameName ?? 'The game'} looks minimised. Auto-record goes on when you are back in the game.`,
    };
  }
  return { tone: 'waiting', label: 'Auto-record on', text: 'Auto-record is on. Waiting for a match.' };
}