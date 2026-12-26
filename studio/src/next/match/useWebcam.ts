/** The webcam video that belongs to a match, and how it lies on the picture. */
import { useEffect, useRef, useState } from 'react';
import type { WebcamSidecarRecord } from '../../api';
import { useStudio } from '../../state/studioState';

const streamOf = (id: string): string => `/api/webcam-sidecar/${encodeURIComponent(id)}/stream`;

export function useWebcam(matchId: string | null) {
  const { webcamState, setWebcamState } = useStudio();
  const [parts, setParts] = useState<WebcamSidecarRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const cur = useRef(webcamState);
  cur.current = webcamState;
  useEffect(() => {
    const off = () => {
      setParts([]);
      const c = cur.current;
      if (c.enabled || c.sidecarId !== null || c.streamUrl !== null) setWebcamState({ ...c, enabled: false, sidecarId: null, streamUrl: null });
    };
    if (!matchId) {
      off();
      return;
    }
    const stop = new AbortController();
    setLoading(true);
    fetch(`/api/webcam-sidecar/match/${encodeURIComponent(matchId)}`, { signal: stop.signal, headers: { Accept: 'application/json' } })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { sidecars?: WebcamSidecarRecord[] };
      })
      .then((r) => {
        if (stop.signal.aborted) return;
        const there = (r.sidecars ?? []).filter((x) => x.available);
        const c = cur.current;
        const pick = there.find((x) => x.id === c.sidecarId) ?? there.find((x) => x.status === 'completed') ?? there[0];
        if (!pick) return off();
        setParts(there);
        if (c.sidecarId !== pick.id || c.streamUrl !== streamOf(pick.id)) setWebcamState({ ...c, sidecarId: pick.id, streamUrl: streamOf(pick.id) });
      })
      .catch(() => { if (!stop.signal.aborted) off(); })
      .finally(() => { if (!stop.signal.aborted) setLoading(false); });
    return () => stop.abort();
  }, [matchId]);
  const part = parts.find((x) => x.id === webcamState.sidecarId) ?? parts[0] ?? null;
  const set = (p: Partial<typeof webcamState>) => {
    if (part) setWebcamState({ ...webcamState, sidecarId: part.id, streamUrl: streamOf(part.id), ...p });
  };
  return { parts, part, loading, state: webcamState, set, choose: (id: string) => set({ sidecarId: id, streamUrl: streamOf(id) }) };
}
