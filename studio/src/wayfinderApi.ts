// Wayfinder Spotlight client (tiny; lives in the App entry so the overlay chunk loads only when a highlight is active).
export type WayfinderPlacement = 'auto' | 'top' | 'bottom' | 'left' | 'right';

export interface WayfinderHighlight {
  targetId: string | null;
  selector: string | null;
  tab: string | null;
  title: string;
  body: string;
  actionHint: string | null;
  badge: string | null;
  stepIndex: number | null;
  totalSteps: number | null;
  placement: WayfinderPlacement;
  source: 'tour' | 'external';
  shownAt: string;
  tourId?: string | null;
}

export interface WayfinderState {
  active: boolean;
  highlight: WayfinderHighlight | null;
  tourId: string | null;
  stepIndex: number | null;
  totalSteps: number | null;
  lastAck: { targetId: string | null; clickedAt: string; via: 'target' | 'next' } | null;
  availableTours: Array<{ id: string; name: string; badge: string; totalSteps: number }>;
}

async function call<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(err?.error || `Wayfinder request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export const wayfinderApi = {
  getState: () => call<WayfinderState>('/api/wayfinder/state'),
  startTour: (tourId: string) => call<WayfinderState>('/api/wayfinder/tour/start', { tourId }),
  ack: (targetId: string | null, via: 'target' | 'next') =>
    call<WayfinderState>('/api/wayfinder/ack', { targetId, via, clickedAt: new Date().toISOString() }),
  clear: () => call<WayfinderState>('/api/wayfinder/clear', {}),
};
