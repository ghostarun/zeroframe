// Wayfinder Spotlight — loopback-only control plane that lets an external LLM (or a user-triggered
// curated tour) draw a glowing boxed highlight over a live Studio element and teach features step by step.
// Mounted on the core :4410 app, so it inherits the ZF-SQ-01 Cloudflare-header rejection and the ZF-01
// loopback Host/Origin guards. State is in-memory only (never persisted).
import { Router } from 'express';

export type WayfinderPlacement = 'auto' | 'top' | 'bottom' | 'left' | 'right';
const PLACEMENTS: readonly WayfinderPlacement[] = ['auto', 'top', 'bottom', 'left', 'right'];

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
  /** 'tour' when driven by a curated tour, 'external' when posted directly (LLM / script). */
  source: 'tour' | 'external';
  shownAt: string;
}

export interface WayfinderAck {
  targetId: string | null;
  clickedAt: string;
  via: 'target' | 'next';
  tourId: string | null;
  stepIndex: number | null;
}

export interface WayfinderTourStep {
  targetId?: string;
  selector?: string;
  tab?: string;
  title: string;
  body: string;
  actionHint?: string;
  placement?: WayfinderPlacement;
}

export interface WayfinderTour {
  id: string;
  name: string;
  badge: string;
  steps: WayfinderTourStep[];
}

export interface WayfinderStateDto {
  active: boolean;
  highlight: WayfinderHighlight | null;
  tourId: string | null;
  stepIndex: number | null;
  totalSteps: number | null;
  lastAck: WayfinderAck | null;
  availableTours: Array<{ id: string; name: string; badge: string; totalSteps: number }>;
}

export const WAYFINDER_TOURS: Record<string, WayfinderTour> = {
  'squad-hub-v8': {
    id: 'squad-hub-v8',
    name: 'Squad Hub tour',
    badge: 'NEW IN v8.0 · SQUAD HUB',
    steps: [
      {
        targetId: 'tab-squad',
        title: 'Meet the Squad tab',
        body: 'Squad Hub lets you share clips with friends over a private link. No accounts, no cloud storage.',
        actionHint: 'Click the Squad tab in the top navigation.',
        placement: 'bottom',
      },
      {
        targetId: 'squad-mode-switch',
        tab: 'squad',
        title: 'Host or join',
        body: 'Host a hub from your own PC, or join a friend’s hub with their link and an invite code.',
        actionHint: 'Pick “Host a Squad Hub” to run your own, or “Join a Friend’s Hub” to connect.',
        placement: 'bottom',
      },
      {
        targetId: 'squad-host-start',
        tab: 'squad',
        title: 'Start the hub on a Quick Tunnel',
        body: 'Quick Tunnel is free and needs no account. The URL changes each time you start, so send friends a rebind link after a restart.',
        actionHint: 'Enter your display name, then click “Start Squad Hub”.',
        placement: 'top',
      },
      {
        targetId: 'squad-invite-copy',
        tab: 'squad',
        title: 'Copy an invite code',
        body: 'Once the hub is online, an invite code (5 uses, 48 hours) lets a friend join. Send it together with the hub URL.',
        actionHint: 'Click “Copy Invite Code” and paste it to your squad.',
        placement: 'top',
      },
      {
        targetId: 'squad-locker-upload',
        tab: 'squad',
        title: 'Share to the Locker Room',
        body: 'Share a clip from your library. It uploads in the background and pauses while you are in game. You can also hand out a browser share link.',
        actionHint: 'Click “Share a Clip”, choose a clip, then “Share to Squad”.',
        placement: 'left',
      },
      {
        targetId: 'squad-stacks-card',
        tab: 'squad',
        title: 'Squad Stacks and Multi-POV Studio',
        body: 'When you queue into the same match, your stack appears here. Confirm the party, pull everyone’s POVs, then cut them together in the Multi-POV Studio.',
        actionHint: 'Use “Confirm Party”, then “Pull Squad POVs”, then “Open Multi-POV Studio”.',
        placement: 'top',
      },
      {
        targetId: 'squad-reviews-card',
        tab: 'squad',
        title: 'VOD Review Room and telestrator',
        body: 'Frame-synced playback with a shared telestrator and coach tags. Guests join from a browser link.',
        actionHint: 'Click “Start VOD Review” on any Locker Room clip, then open the room here.',
        placement: 'top',
      },
    ],
  },
};

const MAX_TEXT = 600;
const MAX_SHORT = 160;

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t ? t.slice(0, max) : null;
}

function cleanIndex(value: unknown, min: number): number | null {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n);
  return r >= min && r <= 999 ? r : null;
}

interface WayfinderEventSink {
  broadcast(event: string, data: unknown): void;
}

export class WayfinderStore {
  private highlight: WayfinderHighlight | null = null;
  private tourId: string | null = null;
  private lastAck: WayfinderAck | null = null;

  constructor(
    private readonly sse: WayfinderEventSink,
    private readonly tours: Record<string, WayfinderTour> = WAYFINDER_TOURS,
  ) {}

  getState(): WayfinderStateDto {
    return {
      active: this.highlight !== null,
      highlight: this.highlight,
      tourId: this.tourId,
      stepIndex: this.highlight?.stepIndex ?? null,
      totalSteps: this.highlight?.totalSteps ?? null,
      lastAck: this.lastAck,
      availableTours: Object.values(this.tours).map((t) => ({
        id: t.id,
        name: t.name,
        badge: t.badge,
        totalSteps: t.steps.length,
      })),
    };
  }

  /** Externally posted highlight: ends any running tour. */
  setExternal(h: Omit<WayfinderHighlight, 'source' | 'shownAt'>): WayfinderStateDto {
    this.tourId = null;
    return this.show({ ...h, source: 'external', shownAt: new Date().toISOString() });
  }

  startTour(tourId: string): WayfinderStateDto | null {
    const tour = this.tours[tourId];
    if (!tour || tour.steps.length === 0) return null;
    this.tourId = tour.id;
    return this.showStep(tour, 0);
  }

  clear(reason: 'dismissed' | 'completed' = 'dismissed'): WayfinderStateDto {
    const tourId = this.tourId;
    this.highlight = null;
    this.tourId = null;
    this.sse.broadcast('wayfinder.clear', { type: 'wayfinder.clear', reason, tourId });
    return this.getState();
  }

  ack(input: { targetId: string | null; clickedAt: string; via: 'target' | 'next' }): {
    state: WayfinderStateDto;
    advanced: boolean;
    completed: boolean;
  } {
    const ack: WayfinderAck = {
      targetId: input.targetId ?? this.highlight?.targetId ?? null,
      clickedAt: input.clickedAt,
      via: input.via,
      tourId: this.tourId,
      stepIndex: this.highlight?.stepIndex ?? null,
    };
    this.lastAck = ack;
    this.sse.broadcast('wayfinder.ack', { type: 'wayfinder.ack', ...ack });

    const tour = this.tourId ? this.tours[this.tourId] : undefined;
    if (tour && this.highlight) {
      const next = (this.highlight.stepIndex ?? 0) + 1;
      if (next < tour.steps.length) {
        return { state: this.showStep(tour, next), advanced: true, completed: false };
      }
      return { state: this.clear('completed'), advanced: false, completed: true };
    }
    return { state: this.getState(), advanced: false, completed: false };
  }

  private showStep(tour: WayfinderTour, index: number): WayfinderStateDto {
    const step = tour.steps[index]!;
    return this.show({
      targetId: step.targetId ?? null,
      selector: step.selector ?? null,
      tab: step.tab ?? null,
      title: step.title,
      body: step.body,
      actionHint: step.actionHint ?? null,
      badge: tour.badge,
      stepIndex: index,
      totalSteps: tour.steps.length,
      placement: step.placement ?? 'auto',
      source: 'tour',
      shownAt: new Date().toISOString(),
    });
  }

  private show(h: WayfinderHighlight): WayfinderStateDto {
    this.highlight = h;
    this.sse.broadcast('wayfinder.highlight', { type: 'wayfinder.highlight', tourId: this.tourId, ...h });
    return this.getState();
  }
}

export function createWayfinderRouter(store: WayfinderStore): Router {
  const router = Router();

  router.get('/state', (_req, res) => {
    res.json(store.getState());
  });

  router.post('/highlight', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const title = cleanText(body.title, MAX_SHORT);
    const text = cleanText(body.body, MAX_TEXT);
    const targetId = cleanText(body.targetId, MAX_SHORT);
    const selector = cleanText(body.selector, MAX_SHORT);
    if (!title || !text) {
      res.status(400).json({ error: 'title and body are required non-empty strings.' });
      return;
    }
    if (targetId && !/^[A-Za-z0-9_.:-]+$/.test(targetId)) {
      res.status(400).json({ error: 'targetId may only contain letters, digits, and _ . : -' });
      return;
    }
    const placementRaw = typeof body.placement === 'string' ? body.placement : 'auto';
    if (!PLACEMENTS.includes(placementRaw as WayfinderPlacement)) {
      res.status(400).json({ error: `placement must be one of ${PLACEMENTS.join(', ')}.` });
      return;
    }
    const totalSteps = cleanIndex(body.totalSteps, 1);
    let stepIndex = cleanIndex(body.stepIndex, 0);
    if (stepIndex !== null && totalSteps !== null && stepIndex >= totalSteps) stepIndex = totalSteps - 1;

    const state = store.setExternal({
      targetId,
      selector,
      tab: cleanText(body.tab, 32),
      title,
      body: text,
      actionHint: cleanText(body.actionHint, MAX_TEXT),
      badge: cleanText(body.badge, 64),
      stepIndex,
      totalSteps,
      placement: placementRaw as WayfinderPlacement,
    });
    res.json(state);
  });

  router.post('/clear', (_req, res) => {
    res.json(store.clear('dismissed'));
  });

  router.post('/ack', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const clickedAtRaw = cleanText(body.clickedAt, 40);
    const clickedAt =
      clickedAtRaw && Number.isFinite(Date.parse(clickedAtRaw))
        ? new Date(clickedAtRaw).toISOString()
        : new Date().toISOString();
    const result = store.ack({
      targetId: cleanText(body.targetId, MAX_SHORT),
      clickedAt,
      via: body.via === 'target' ? 'target' : 'next',
    });
    res.json({ ...result.state, advanced: result.advanced, completed: result.completed });
  });

  router.post('/tour/start', (req, res) => {
    const tourId = cleanText((req.body ?? {}).tourId, 64);
    if (!tourId) {
      res.status(400).json({ error: 'tourId is required.' });
      return;
    }
    const state = store.startTour(tourId);
    if (!state) {
      res.status(404).json({ error: `Unknown tour '${tourId}'.` });
      return;
    }
    res.json(state);
  });

  return router;
}
