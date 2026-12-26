import type { PreflightReport, SetupCheckResponse } from '../types';

/**
 * The setup check is up to a minute old, the status is of now. Where both speak about OBS the status counts, so no
 * page says "OBS is connected" under a banner that says the opposite.
 */
export function preflightWithLiveObs(
  preflight: PreflightReport | null,
  connected: boolean | undefined,
  problem?: string | null,
): PreflightReport | null {
  if (!preflight || connected === undefined || preflight.obsWebsocket.connected === connected) return preflight;
  if (connected) {
    return {
      ...preflight,
      obsInstalled: true,
      obsProcessRunning: true,
      obsWebsocket: { ...preflight.obsWebsocket, connected, lastError: null },
      // The old reason was about the connection. The next check knows the new one.
      readinessProblem: preflight.overallReady ? preflight.readinessProblem : null,
    };
  }
  return {
    ...preflight,
    overallReady: false,
    readinessProblem: problem || 'OBS is not connected. Start OBS.',
    obsProcessRunning: false,
    obsWebsocket: { ...preflight.obsWebsocket, connected },
  };
}

export function setupWithLiveObs(setup: SetupCheckResponse | null, connected: boolean | undefined): SetupCheckResponse | null {
  if (!setup || connected === undefined || setup.obsConnected === connected) return setup;
  return { ...setup, obsConnected: connected, obsRunning: connected, obsLastError: null };
}
