/**
 * Single shared marker-trust & provenance policy across Timeline, Match Reels, Clip Reaction, and Weekly Recap.
 * Rejects dismissed/rejected markers and unaccepted audio/sonar suggestions so unreviewed
 * audio spikes never pollute stats or automated reels.
 */
export interface MarkerTrustShape {
  dismissed?: number | boolean | null;
  review_state?: string | null;
  source?: string | null;
  detector_version?: string | null;
  metadata?: Record<string, unknown> | null;
}

export type MarkerProvenanceTier =
  | 'manual'
  | 'accepted'
  | 'ai_verified'
  | 'fusion_verified'
  | 'live_dsp'
  | 'unverified';

export interface MarkerProvenance {
  tier: MarkerProvenanceTier;
  label: string;
  engine: string | null;
  trusted: boolean;
}

export function isTrustedMarker(marker: MarkerTrustShape): boolean {
  if (marker.dismissed) return false;
  if (marker.review_state === 'rejected') return false;
  const src = marker.source ?? 'manual';
  if ((src === 'hype_audio' || src === 'lab_sonar') && marker.review_state !== 'accepted') {
    return false;
  }
  return true;
}

export function markerProvenance(marker: MarkerTrustShape): MarkerProvenance {
  const trusted = isTrustedMarker(marker);
  const src = marker.source ?? 'manual';
  const meta = marker.metadata ?? null;
  const engine =
    typeof meta?.engine === 'string'
      ? meta.engine
      : typeof marker.detector_version === 'string'
        ? marker.detector_version
        : null;

  if (src === 'manual') {
    return { tier: 'manual', label: 'Manual', engine: 'manual', trusted };
  }
  if (marker.review_state === 'accepted') {
    return { tier: 'accepted', label: 'Accepted', engine, trusted };
  }
  if (engine && /ai_v|sherpa|yamnet/i.test(engine)) {
    return { tier: 'ai_verified', label: 'AI Tag (Unreviewed)', engine, trusted };
  }
  if (meta?.squadCorrelated || meta?.discordCorrelated || meta?.gameplayCorrelated) {
    return { tier: 'fusion_verified', label: 'Dual-Signal (Unreviewed)', engine, trusted };
  }
  if (engine && /live_dsp/i.test(engine)) {
    return { tier: 'live_dsp', label: 'Live Mic (Unreviewed)', engine, trusted };
  }
  return { tier: 'unverified', label: 'Auto (Unverified)', engine, trusted };
}
