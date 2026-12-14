import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, HypeEventInput, VocalEmotionKind } from '../types.js';
import type { SseHub } from './sse.js';

export interface HypeHandleResult {
  accepted: boolean;
  action: 'scheduled' | 'merged' | 'cooldown_suppressed' | 'below_threshold';
  kind: VocalEmotionKind;
  aftermathSec: number;
  cooldownRemainingSec: number;
  mergedCount: number;
}

export interface HypeServiceState {
  pendingAftermathSave: boolean;
  inCooldown: boolean;
  mergedCount: number;
  lastTriggeredAt: string | null;
  lastKind: VocalEmotionKind | null;
  lastDeltaDb: number | null;
  lastLabel: string | null;
}

export type SaveHypeReplayFn = (opts: {
  kind: VocalEmotionKind;
  peakDb: number;
  deltaDb: number;
  burstCount: number;
  clipRatio: number;
  confidence: number;
  mergedCount: number;
  aftermathSec: number;
}) => Promise<ClipRecord | null>;

function formatEmotionLabel(kind: VocalEmotionKind, deltaDb: number, burstCount: number, clipRatio: number): string {
  if (kind === 'laugh') {
    return `Laugh (+${deltaDb.toFixed(1)} dB${burstCount >= 3 ? ` · ${burstCount} bursts` : ''})`;
  }
  if (kind === 'rage') {
    return `Rage (+${deltaDb.toFixed(1)} dB${clipRatio >= 0.03 ? ' · clipped' : ''})`;
  }
  return `Hype (+${deltaDb.toFixed(1)} dB)`;
}

/**
 * Coordinates adaptive vocal emotion spikes (Hype, Laugh, Rage):
 * - Enforces minimum threshold (+12 dB; +10 dB for rhythmic laughs) & duration (120 ms)
 * - Enforces configurable cooldown (default 8 s)
 * - Merges overlapping vocal bursts into a single replay save / marker (prioritizing laugh/rage specificity)
 * - Delays replay save by +8 s aftermath so both the play and reaction are retained
 */
export class HypeCoordinator {
  private pendingTimer: NodeJS.Timeout | null = null;
  private lastSaveCompletedMs = 0;
  private lastTriggeredAt: string | null = null;
  private lastKind: VocalEmotionKind | null = null;
  private lastDeltaDb: number | null = null;
  private lastLabel: string | null = null;
  private mergedCount = 0;
  private activeKind: VocalEmotionKind = 'hype';
  private highestPeakDb = -96;
  private highestDeltaDb = 0;
  private highestBurstCount = 0;
  private highestClipRatio = 0;
  private highestConfidence = 0.78;
  private pendingPromise: Promise<ClipRecord | null> | null = null;

  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse: SseHub,
    private readonly saveHypeReplay: SaveHypeReplayFn,
    private readonly aftermathDelayOverrideMs?: number,
  ) {}

  getState(): HypeServiceState {
    const settings = this.db.getSettings();
    const cooldownMs = settings.hypeCooldownSec * 1000;
    const inCooldown =
      this.lastSaveCompletedMs > 0 && Date.now() - this.lastSaveCompletedMs < cooldownMs;
    return {
      pendingAftermathSave: this.pendingTimer !== null,
      inCooldown,
      mergedCount: this.mergedCount,
      lastTriggeredAt: this.lastTriggeredAt,
      lastKind: this.lastKind,
      lastDeltaDb: this.lastDeltaDb,
      lastLabel: this.lastLabel,
    };
  }

  handleEvent(input: HypeEventInput): HypeHandleResult {
    const settings = this.db.getSettings();
    const now = Date.now();
    const cooldownMs = settings.hypeCooldownSec * 1000;
    const aftermathSec = settings.hypeAftermathSec;
    const delayMs = this.aftermathDelayOverrideMs ?? Math.max(0, aftermathSec * 1000);
    const kind: VocalEmotionKind =
      input.kind === 'laugh' || input.kind === 'rage' ? input.kind : 'hype';
    const burstCount = Math.max(0, Math.round(Number(input.burstCount ?? 0)));
    const clipRatio = Math.max(0, Math.min(1, Number(input.clipRatio ?? 0)));
    const confidence = Math.max(0.5, Math.min(0.99, Number(input.confidence ?? 0.8)));

    // Rhythmic laughs have slightly lower average RMS than shouting — allow a 2 dB grace margin
    const effectiveThreshold =
      kind === 'laugh' && burstCount >= 3
        ? Math.max(8, settings.hypeThresholdDb - 2)
        : settings.hypeThresholdDb;

    // Validate against adaptive threshold & min duration
    if (input.deltaDb < effectiveThreshold || input.durationMs < settings.hypeMinMs) {
      return {
        accepted: false,
        action: 'below_threshold',
        kind,
        aftermathSec,
        cooldownRemainingSec: 0,
        mergedCount: this.mergedCount,
      };
    }

    // If an aftermath save is already pending, merge overlapping bursts (prefer specific laugh/rage over generic hype)
    if (this.pendingTimer !== null) {
      this.mergedCount += 1;
      this.highestPeakDb = Math.max(this.highestPeakDb, input.peakDb);
      this.highestDeltaDb = Math.max(this.highestDeltaDb, input.deltaDb);
      this.highestBurstCount = Math.max(this.highestBurstCount, burstCount);
      this.highestClipRatio = Math.max(this.highestClipRatio, clipRatio);
      this.highestConfidence = Math.max(this.highestConfidence, confidence);
      if (this.activeKind === 'hype' && (kind === 'laugh' || kind === 'rage')) {
        this.activeKind = kind;
      }
      this.lastTriggeredAt = new Date(now).toISOString();
      this.lastKind = this.activeKind;
      this.lastDeltaDb = Number(this.highestDeltaDb.toFixed(1));
      this.lastLabel = formatEmotionLabel(
        this.activeKind,
        this.highestDeltaDb,
        this.highestBurstCount,
        this.highestClipRatio,
      );

      this.sse.broadcast('hype.merged', {
        kind: this.activeKind,
        peakDb: input.peakDb,
        deltaDb: input.deltaDb,
        mergedCount: this.mergedCount,
        aftermathSec,
      });

      return {
        accepted: true,
        action: 'merged',
        kind: this.activeKind,
        aftermathSec,
        cooldownRemainingSec: 0,
        mergedCount: this.mergedCount,
      };
    }

    // Check cooldown from last completed save
    if (this.lastSaveCompletedMs > 0 && now - this.lastSaveCompletedMs < cooldownMs) {
      const remainingSec = Number(
        ((cooldownMs - (now - this.lastSaveCompletedMs)) / 1000).toFixed(2),
      );
      this.sse.broadcast('hype.cooldown_suppressed', {
        kind,
        deltaDb: input.deltaDb,
        cooldownRemainingSec: remainingSec,
      });
      return {
        accepted: false,
        action: 'cooldown_suppressed',
        kind,
        aftermathSec,
        cooldownRemainingSec: remainingSec,
        mergedCount: 0,
      };
    }

    // Schedule delayed aftermath replay save / marker drop
    this.mergedCount = 1;
    this.activeKind = kind;
    this.highestPeakDb = input.peakDb;
    this.highestDeltaDb = input.deltaDb;
    this.highestBurstCount = burstCount;
    this.highestClipRatio = clipRatio;
    this.highestConfidence = confidence;
    this.lastTriggeredAt = new Date(now).toISOString();
    this.lastKind = kind;
    this.lastDeltaDb = Number(input.deltaDb.toFixed(1));
    this.lastLabel = formatEmotionLabel(kind, input.deltaDb, burstCount, clipRatio);

    this.sse.broadcast('hype.detected', {
      kind,
      peakDb: input.peakDb,
      baselineDb: input.baselineDb,
      deltaDb: input.deltaDb,
      durationMs: input.durationMs,
      burstCount,
      clipRatio,
      confidence,
      label: this.lastLabel,
      aftermathSec,
      scheduledAt: this.lastTriggeredAt,
    });

    this.pendingPromise = new Promise<ClipRecord | null>((resolve) => {
      this.pendingTimer = setTimeout(() => {
        const finalKind = this.activeKind;
        const peakDb = this.highestPeakDb;
        const deltaDb = this.highestDeltaDb;
        const finalBurst = this.highestBurstCount;
        const finalClip = this.highestClipRatio;
        const finalConf = this.highestConfidence;
        const mergedCount = this.mergedCount;

        this.pendingTimer = null;
        this.mergedCount = 0;

        void this.saveHypeReplay({
          kind: finalKind,
          peakDb,
          deltaDb,
          burstCount: finalBurst,
          clipRatio: finalClip,
          confidence: finalConf,
          mergedCount,
          aftermathSec,
        })
          .then((clip) => {
            this.lastSaveCompletedMs = Date.now();
            resolve(clip);
          })
          .catch(() => {
            this.lastSaveCompletedMs = Date.now();
            resolve(null);
          });
      }, delayMs);
      this.pendingTimer.unref?.();
    });

    return {
      accepted: true,
      action: 'scheduled',
      kind,
      aftermathSec,
      cooldownRemainingSec: 0,
      mergedCount: 1,
    };
  }

  /** Awaits any in-flight delayed aftermath replay save (useful in automated tests) */
  async waitForPendingSave(): Promise<ClipRecord | null> {
    if (!this.pendingPromise) return null;
    return this.pendingPromise;
  }

  dispose(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  }
}
