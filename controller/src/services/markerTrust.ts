/**
 * Single shared marker-trust policy across Timeline, Death Reel, Comedy Trim, and Weekly Recap.
 * Rejects dismissed/rejected markers and unaccepted audio/sonar suggestions so fake gunshots
 * or unreviewed legacy audio spikes never pollute stats or automated reels.
 */
export function isTrustedMarker(marker: {
  dismissed?: number | boolean | null;
  review_state?: string | null;
  source?: string | null;
}): boolean {
  if (marker.dismissed) return false;
  if (marker.review_state === 'rejected') return false;
  const src = marker.source ?? 'manual';
  if ((src === 'hype_audio' || src === 'lab_sonar') && marker.review_state !== 'accepted') {
    return false;
  }
  return true;
}
