import type { CaptureMode } from '../types';

/** The same names in the setup guide, on the Capture page and in every message. */
export const CAPTURE_MODE_NAMES: Record<CaptureMode, string> = {
  full_match: 'Every match',
  session_continuous: 'Whole sessions',
  competitive_replay: 'Only clips',
};