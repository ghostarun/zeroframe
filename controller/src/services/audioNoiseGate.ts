// Noise Gate for Track 4 Mic + Track 3 Discord. Pure config/presets/OBS-settings builder + best-effort OBS apply.
import fs from 'node:fs';
import path from 'node:path';

export type NoiseGateChannel = 'mic' | 'discord';
export const NOISE_GATE_CHANNELS: readonly NoiseGateChannel[] = ['mic', 'discord'];
export type NoiseGatePreset = 'quiet_room' | 'wind_fan' | 'loud_keyboard' | 'custom';

export interface NoiseGateConfig {
  enabled: boolean;
  closeThresholdDb: number;
  openThresholdDb: number;
  attackMs: number;
  holdMs: number;
  releaseMs: number;
  preset: NoiseGatePreset;
  rnnoiseEnabled?: boolean;
}

export type NoiseGateState = Record<NoiseGateChannel, NoiseGateConfig>;

export const NOISE_GATE_PRESETS: Record<Exclude<NoiseGatePreset, 'custom'>, Omit<NoiseGateConfig, 'enabled' | 'preset' | 'rnnoiseEnabled'>> = {
  quiet_room: { closeThresholdDb: -45, openThresholdDb: -39, attackMs: 25, holdMs: 200, releaseMs: 150 },
  wind_fan: { closeThresholdDb: -38, openThresholdDb: -32, attackMs: 20, holdMs: 180, releaseMs: 140 },
  loud_keyboard: { closeThresholdDb: -32, openThresholdDb: -26, attackMs: 15, holdMs: 160, releaseMs: 120 },
};

export const NOISE_GATE_FILTER_NAME = 'ZeroFrame Noise Gate';
export const RNNOISE_FILTER_NAME = 'ZeroFrame RNNoise';
const FILTER_KIND = 'noise_gate_filter';
const RNNOISE_FILTER_KIND = 'noise_suppress_filter_v2';

export function defaultNoiseGateConfig(): NoiseGateConfig {
  return { enabled: false, preset: 'quiet_room', ...NOISE_GATE_PRESETS.quiet_room };
}

export function defaultNoiseGateState(): NoiseGateState {
  return {
    mic: { ...defaultNoiseGateConfig(), rnnoiseEnabled: false },
    discord: defaultNoiseGateConfig(),
  };
}

function clamp(n: unknown, min: number, max: number, fallback: number): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : fallback;
  return Math.min(max, Math.max(min, v));
}

/** Merge a partial patch onto a config; selecting a built-in preset snaps values, editing a value flips to 'custom'. */
export function normalizeNoiseGateConfig(patch: unknown, base: NoiseGateConfig = defaultNoiseGateConfig()): NoiseGateConfig {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  let next: NoiseGateConfig = { ...base };
  if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
  if (typeof p.rnnoiseEnabled === 'boolean') next.rnnoiseEnabled = p.rnnoiseEnabled;
  const presetKey = p.preset;
  if (typeof presetKey === 'string' && presetKey in NOISE_GATE_PRESETS) {
    next = { ...next, ...NOISE_GATE_PRESETS[presetKey as keyof typeof NOISE_GATE_PRESETS], preset: presetKey as NoiseGatePreset };
  } else {
    const numeric = ['closeThresholdDb', 'openThresholdDb', 'attackMs', 'holdMs', 'releaseMs'] as const;
    const touched = numeric.some((k) => typeof p[k] === 'number');
    if (touched) {
      next.closeThresholdDb = clamp(p.closeThresholdDb, -96, 0, next.closeThresholdDb);
      next.openThresholdDb = clamp(p.openThresholdDb, -96, 0, next.openThresholdDb);
      next.attackMs = Math.round(clamp(p.attackMs, 1, 500, next.attackMs));
      next.holdMs = Math.round(clamp(p.holdMs, 0, 1000, next.holdMs));
      next.releaseMs = Math.round(clamp(p.releaseMs, 1, 1000, next.releaseMs));
      next.preset = 'custom';
    } else if (presetKey === 'custom') {
      next.preset = 'custom';
    }
  }
  // Gate must open at/above where it closes.
  if (next.openThresholdDb < next.closeThresholdDb) next.openThresholdDb = next.closeThresholdDb;
  return next;
}

/** Exact settings for OBS `noise_gate_filter`. */
export function buildObsNoiseGateFilterSettings(cfg: NoiseGateConfig): {
  close_threshold: number;
  open_threshold: number;
  attack_time: number;
  hold_time: number;
  release_time: number;
} {
  return {
    close_threshold: cfg.closeThresholdDb,
    open_threshold: cfg.openThresholdDb,
    attack_time: cfg.attackMs,
    hold_time: cfg.holdMs,
    release_time: cfg.releaseMs,
  };
}

export interface ObsCaller {
  call(requestType: string, data?: Record<string, unknown>): Promise<unknown>;
}

export type ObsResolver = () => Promise<ObsCaller | null>;

const CHANNEL_KEYWORDS: Record<NoiseGateChannel, { keywords: string[]; fallback: string }> = {
  mic: { keywords: ['mic', 'microphone'], fallback: 'Track 4 Mic' },
  discord: { keywords: ['discord'], fallback: 'Track 3 Discord' },
};

export interface NoiseGateApplyResult {
  applied: boolean;
  inputName?: string;
  rnnoiseApplied?: boolean;
  error?: string;
}

export interface AudioNoiseGateOptions {
  /** Directory for audio-noise-gate.json. Omit for in-memory (tests). */
  stateDir?: string;
  /** Returns a connected OBS caller, or null when OBS is offline. */
  obs?: ObsResolver;
}

export class AudioNoiseGateService {
  private state: NoiseGateState;
  private readonly file: string | null;
  private readonly obs: ObsResolver;

  constructor(opts: AudioNoiseGateOptions = {}) {
    this.file = opts.stateDir ? path.join(opts.stateDir, 'audio-noise-gate.json') : null;
    this.obs = opts.obs ?? (async () => null);
    this.state = this.load();
  }

  private load(): NoiseGateState {
    const state = defaultNoiseGateState();
    if (!this.file) return state;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Record<NoiseGateChannel, unknown>>;
      for (const ch of NOISE_GATE_CHANNELS) {
        const saved = raw[ch] as Record<string, unknown> | undefined;
        if (!saved) continue;
        // Trust stored numbers (restore as-is); only sanitize types/bounds.
        const restored = normalizeNoiseGateConfig({ ...saved, preset: undefined }, state[ch]);
        restored.preset = ['quiet_room', 'wind_fan', 'loud_keyboard', 'custom'].includes(String(saved.preset))
          ? (saved.preset as NoiseGatePreset)
          : 'custom';
        if (ch === 'mic') restored.rnnoiseEnabled = Boolean(restored.rnnoiseEnabled);
        else delete restored.rnnoiseEnabled;
        state[ch] = restored;
      }
    } catch {
      /* missing or corrupt → defaults */
    }
    return state;
  }

  private persist(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.state, null, 2), 'utf8');
  }

  get(): NoiseGateState {
    return { mic: { ...this.state.mic }, discord: { ...this.state.discord } };
  }

  /** Patch one or both channels, persist, then apply best-effort to OBS. */
  async update(patch: Partial<Record<NoiseGateChannel, unknown>>): Promise<{ config: NoiseGateState; obs: Record<NoiseGateChannel, NoiseGateApplyResult> }> {
    const touched: NoiseGateChannel[] = [];
    for (const ch of NOISE_GATE_CHANNELS) {
      if (patch[ch] !== undefined) {
        const next = normalizeNoiseGateConfig(patch[ch], this.state[ch]);
        if (ch === 'mic') next.rnnoiseEnabled = Boolean(next.rnnoiseEnabled);
        else delete next.rnnoiseEnabled;
        this.state[ch] = next;
        touched.push(ch);
      }
    }
    this.persist();
    const obs = { mic: { applied: false }, discord: { applied: false } } as Record<NoiseGateChannel, NoiseGateApplyResult>;
    for (const ch of touched) obs[ch] = await this.applyToObs(ch);
    return { config: this.get(), obs };
  }

  async applyToObs(ch: NoiseGateChannel): Promise<NoiseGateApplyResult> {
    try {
      const obs = await this.obs();
      if (!obs) return { applied: false, error: 'OBS not connected' };
      const inputName = await this.resolveInputName(obs, ch);
      const cfg = this.state[ch];
      // On the mic channel, apply/toggle OBS RNNoise suppression BEFORE the Noise Gate filter.
      const rnnoiseApplied =
        ch === 'mic' ? await this.applyRnnoiseToObs(obs, inputName, Boolean(cfg.rnnoiseEnabled)) : undefined;
      const settings = buildObsNoiseGateFilterSettings(cfg);
      let exists = true;
      try {
        await obs.call('GetSourceFilter', { sourceName: inputName, filterName: NOISE_GATE_FILTER_NAME });
      } catch {
        exists = false;
      }
      if (!exists) {
        await obs.call('CreateSourceFilter', {
          sourceName: inputName,
          filterName: NOISE_GATE_FILTER_NAME,
          filterKind: FILTER_KIND,
          filterSettings: settings,
        });
      } else {
        await obs.call('SetSourceFilterSettings', {
          sourceName: inputName,
          filterName: NOISE_GATE_FILTER_NAME,
          filterSettings: settings,
          overlay: true,
        });
      }
      await obs.call('SetSourceFilterEnabled', {
        sourceName: inputName,
        filterName: NOISE_GATE_FILTER_NAME,
        filterEnabled: cfg.enabled,
      });
      return rnnoiseApplied !== undefined ? { applied: true, inputName, rnnoiseApplied } : { applied: true, inputName };
    } catch (err) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Best-effort apply/toggle of OBS built-in `noise_suppress_filter_v2` (RNNoise) placed before the Noise Gate. */
  private async applyRnnoiseToObs(obs: ObsCaller, inputName: string, enabled: boolean): Promise<boolean> {
    try {
      let exists = true;
      try {
        await obs.call('GetSourceFilter', { sourceName: inputName, filterName: RNNOISE_FILTER_NAME });
      } catch {
        exists = false;
      }
      if (!exists) {
        if (!enabled) return false;
        await obs.call('CreateSourceFilter', {
          sourceName: inputName,
          filterName: RNNOISE_FILTER_NAME,
          filterKind: RNNOISE_FILTER_KIND,
          filterSettings: { method: 'rnnoise' },
        });
        try {
          await obs.call('SetSourceFilterIndex', {
            sourceName: inputName,
            filterName: RNNOISE_FILTER_NAME,
            filterIndex: 0,
          });
        } catch {
          /* best-effort ordering */
        }
      } else if (enabled) {
        await obs.call('SetSourceFilterSettings', {
          sourceName: inputName,
          filterName: RNNOISE_FILTER_NAME,
          filterSettings: { method: 'rnnoise' },
          overlay: true,
        });
        try {
          await obs.call('SetSourceFilterIndex', {
            sourceName: inputName,
            filterName: RNNOISE_FILTER_NAME,
            filterIndex: 0,
          });
        } catch {
          /* best-effort ordering */
        }
      }
      await obs.call('SetSourceFilterEnabled', {
        sourceName: inputName,
        filterName: RNNOISE_FILTER_NAME,
        filterEnabled: enabled,
      });
      return true;
    } catch {
      // Gracefully no-op if OBS does not support noise_suppress_filter_v2.
      return false;
    }
  }

  private async resolveInputName(obs: ObsCaller, ch: NoiseGateChannel): Promise<string> {
    const { keywords, fallback } = CHANNEL_KEYWORDS[ch];
    try {
      const list = (await obs.call('GetInputList')) as { inputs?: Array<{ inputName?: string }> };
      const names = (list.inputs ?? []).map((i) => String(i.inputName ?? '')).filter(Boolean);
      const exact = names.find((n) => n.toLowerCase() === fallback.toLowerCase());
      if (exact) return exact;
      const hit = names.find((n) => keywords.some((k) => n.toLowerCase().includes(k)));
      if (hit) return hit;
    } catch {
      /* use fallback */
    }
    return fallback;
  }
}
