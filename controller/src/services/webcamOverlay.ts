// Webcam overlay config for Full Session / Full Match recording: OBS transform math, dshow device list, persistence.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ObsResolver } from './audioNoiseGate.js';

export type WebcamCorner = 'bottom_right' | 'bottom_left' | 'top_right' | 'top_left' | 'custom';
export type WebcamShape = 'rounded' | 'rect' | 'circle';

export interface WebcamConfig {
  enabled: boolean;
  deviceName: string | null;
  includeInFullMatch: boolean;
  includeInFullSession: boolean;
  corner: WebcamCorner;
  xPct: number;
  yPct: number;
  widthPct: number;
  shape: WebcamShape;
  mirrorHorizontal: boolean;
  opacity: number;
  borderAccent: boolean;
}

export const WEBCAM_CORNERS: readonly WebcamCorner[] = ['bottom_right', 'bottom_left', 'top_right', 'top_left', 'custom'];
export const WEBCAM_SHAPES: readonly WebcamShape[] = ['rounded', 'rect', 'circle'];
export const WEBCAM_MIN_WIDTH_PCT = 12;
export const WEBCAM_MAX_WIDTH_PCT = 35;
export const WEBCAM_MARGIN_PCT = 2;
export const WEBCAM_SOURCE_NAME = 'ZeroFrame Webcam';

export function defaultWebcamConfig(): WebcamConfig {
  return {
    enabled: false,
    deviceName: null,
    includeInFullMatch: true,
    includeInFullSession: true,
    corner: 'bottom_right',
    xPct: 100 - WEBCAM_MARGIN_PCT - 20,
    yPct: 100 - WEBCAM_MARGIN_PCT - 20,
    widthPct: 20,
    shape: 'rounded',
    mirrorHorizontal: false,
    opacity: 100,
    borderAccent: true,
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** Webcam is 16:9 for shape 'rect'/'rounded'; circle uses a square box. Height as a % of canvas HEIGHT. */
export function webcamHeightPct(cfg: Pick<WebcamConfig, 'widthPct' | 'shape'>, canvasW = 1920, canvasH = 1080): number {
  const boxW = (cfg.widthPct / 100) * canvasW;
  const boxH = cfg.shape === 'circle' ? boxW : (boxW * 9) / 16;
  return (boxH / canvasH) * 100;
}

/** Resolve top-left position in % of canvas for the config's corner, kept fully on-canvas. */
export function resolveWebcamPositionPct(cfg: WebcamConfig, canvasW = 1920, canvasH = 1080): { xPct: number; yPct: number } {
  const w = clamp(cfg.widthPct, WEBCAM_MIN_WIDTH_PCT, WEBCAM_MAX_WIDTH_PCT);
  const h = webcamHeightPct({ widthPct: w, shape: cfg.shape }, canvasW, canvasH);
  const m = WEBCAM_MARGIN_PCT;
  let x: number;
  let y: number;
  switch (cfg.corner) {
    case 'top_left':
      x = m; y = m; break;
    case 'top_right':
      x = 100 - m - w; y = m; break;
    case 'bottom_left':
      x = m; y = 100 - m - h; break;
    case 'bottom_right':
      x = 100 - m - w; y = 100 - m - h; break;
    default:
      x = cfg.xPct; y = cfg.yPct;
  }
  return {
    xPct: clamp(x, 0, Math.max(0, 100 - w)),
    yPct: clamp(y, 0, Math.max(0, 100 - h)),
  };
}

export function normalizeWebcamConfig(patch: unknown, base: WebcamConfig = defaultWebcamConfig()): WebcamConfig {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
  const next: WebcamConfig = { ...base };
  const bool = (k: keyof WebcamConfig) => {
    if (typeof p[k] === 'boolean') (next as unknown as Record<string, unknown>)[k] = p[k];
  };
  bool('enabled'); bool('includeInFullMatch'); bool('includeInFullSession'); bool('mirrorHorizontal'); bool('borderAccent');
  if (p.deviceName === null) next.deviceName = null;
  else if (typeof p.deviceName === 'string') next.deviceName = p.deviceName.trim().slice(0, 200) || null;
  if (typeof p.corner === 'string' && WEBCAM_CORNERS.includes(p.corner as WebcamCorner)) next.corner = p.corner as WebcamCorner;
  if (typeof p.shape === 'string' && WEBCAM_SHAPES.includes(p.shape as WebcamShape)) next.shape = p.shape as WebcamShape;
  const num = (k: 'xPct' | 'yPct' | 'widthPct' | 'opacity', min: number, max: number) => {
    const v = p[k];
    if (typeof v === 'number' && Number.isFinite(v)) next[k] = clamp(v, min, max);
  };
  num('widthPct', WEBCAM_MIN_WIDTH_PCT, WEBCAM_MAX_WIDTH_PCT);
  num('xPct', 0, 100);
  num('yPct', 0, 100);
  num('opacity', 0, 100);
  return next;
}

export interface ObsWebcamTransform {
  positionX: number;
  positionY: number;
  boundsWidth: number;
  boundsHeight: number;
  boundsType: 'OBS_BOUNDS_SCALE_INNER';
  scaleX: number;
  scaleY: 1;
  rotation: 0;
}

/** Exact OBS `SetSceneItemTransform` payload for the overlay. Mirrored items flip via scaleX -1 (position shifts by width). */
export function buildObsWebcamTransform(cfg: WebcamConfig, canvasW = 1920, canvasH = 1080): ObsWebcamTransform {
  const widthPct = clamp(cfg.widthPct, WEBCAM_MIN_WIDTH_PCT, WEBCAM_MAX_WIDTH_PCT);
  const boundsWidth = Math.round((widthPct / 100) * canvasW);
  const boundsHeight = Math.round(cfg.shape === 'circle' ? boundsWidth : (boundsWidth * 9) / 16);
  const pos = resolveWebcamPositionPct({ ...cfg, widthPct }, canvasW, canvasH);
  const positionX = Math.round((pos.xPct / 100) * canvasW);
  const positionY = Math.round((pos.yPct / 100) * canvasH);
  return {
    positionX,
    positionY,
    boundsWidth,
    boundsHeight,
    boundsType: 'OBS_BOUNDS_SCALE_INNER',
    scaleX: cfg.mirrorHorizontal ? -1 : 1,
    scaleY: 1,
    rotation: 0,
  };
}

/** Whether the webcam should be on for the given recording mode. */
export function webcamActiveFor(cfg: WebcamConfig, mode: 'full_match' | 'session_continuous'): boolean {
  if (!cfg.enabled || !cfg.deviceName) return false;
  return mode === 'full_match' ? cfg.includeInFullMatch : cfg.includeInFullSession;
}

/** Parse `ffmpeg -list_devices true -f dshow -i dummy` stderr into video device names. */
export function parseDshowVideoDevices(stderr: string): string[] {
  const out: string[] = [];
  let inVideo = false;
  for (const line of stderr.split(/\r?\n/)) {
    if (/DirectShow video devices/i.test(line)) { inVideo = true; continue; }
    if (/DirectShow audio devices/i.test(line)) { inVideo = false; continue; }
    const m = /"([^"]+)"/.exec(line);
    if (!m || /Alternative name/i.test(line)) continue;
    if (/\(video\)/i.test(line) || (inVideo && !/\(audio\)/i.test(line))) {
      if (!out.includes(m[1])) out.push(m[1]);
    }
  }
  return out;
}

export type ListVideoDevicesFn = () => Promise<string[]>;

export function listVideoDevices(ffmpegPath = process.env.ZEROFRAME_FFMPEG_PATH || 'ffmpeg', timeoutMs = 3000): Promise<string[]> {
  return new Promise((resolve) => {
    try {
      execFile(
        ffmpegPath,
        ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
        // ffmpeg always exits non-zero for this probe; device list is on stderr.
        (_err, _stdout, stderr) => resolve(parseDshowVideoDevices(String(stderr ?? ''))),
      );
    } catch {
      resolve([]);
    }
  });
}

export interface WebcamOverlayOptions {
  stateDir?: string;
  obs?: ObsResolver;
  listDevices?: ListVideoDevicesFn;
  canvas?: { width: number; height: number };
}

export interface WebcamApplyResult {
  applied: boolean;
  error?: string;
}

export class WebcamOverlayService {
  private config: WebcamConfig;
  private readonly file: string | null;
  private readonly obs: ObsResolver;
  private readonly listDevicesFn: ListVideoDevicesFn;
  private readonly canvas: { width: number; height: number };

  constructor(opts: WebcamOverlayOptions = {}) {
    this.file = opts.stateDir ? path.join(opts.stateDir, 'webcam-overlay.json') : null;
    this.obs = opts.obs ?? (async () => null);
    this.listDevicesFn = opts.listDevices ?? (() => listVideoDevices());
    this.canvas = opts.canvas ?? { width: 1920, height: 1080 };
    this.config = this.load();
  }

  private load(): WebcamConfig {
    if (!this.file) return defaultWebcamConfig();
    try {
      return normalizeWebcamConfig(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {
      return defaultWebcamConfig();
    }
  }

  private persist(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.config, null, 2), 'utf8');
  }

  get(): WebcamConfig {
    return { ...this.config };
  }

  async listDevices(): Promise<string[]> {
    try {
      return await this.listDevicesFn();
    } catch {
      return [];
    }
  }

  async update(patch: unknown): Promise<{ config: WebcamConfig; obs: WebcamApplyResult }> {
    this.config = normalizeWebcamConfig(patch, this.config);
    this.persist();
    return { config: this.get(), obs: await this.applyToObs() };
  }

  /** Best-effort: transform + visibility of the webcam scene item in the current program scene. */
  async applyToObs(): Promise<WebcamApplyResult> {
    try {
      const obs = await this.obs();
      if (!obs) return { applied: false, error: 'OBS not connected' };
      const cur = (await obs.call('GetCurrentProgramScene')) as { currentProgramSceneName?: string };
      const sceneName = cur.currentProgramSceneName;
      if (!sceneName) return { applied: false, error: 'No current OBS scene' };
      const cfg = this.config;
      let sceneItemId: number | undefined;
      try {
        const r = (await obs.call('GetSceneItemId', { sceneName, sourceName: WEBCAM_SOURCE_NAME })) as { sceneItemId?: number };
        sceneItemId = r.sceneItemId;
      } catch {
        if (!cfg.enabled || !cfg.deviceName) return { applied: true };
        await obs.call('CreateInput', {
          sceneName,
          inputName: WEBCAM_SOURCE_NAME,
          inputKind: 'dshow_input',
          inputSettings: { video_device_id: cfg.deviceName },
          sceneItemEnabled: true,
        });
        const r = (await obs.call('GetSceneItemId', { sceneName, sourceName: WEBCAM_SOURCE_NAME })) as { sceneItemId?: number };
        sceneItemId = r.sceneItemId;
      }
      if (sceneItemId === undefined) return { applied: false, error: 'Webcam scene item not found' };
      if (cfg.deviceName) {
        await obs.call('SetInputSettings', { inputName: WEBCAM_SOURCE_NAME, inputSettings: { video_device_id: cfg.deviceName }, overlay: true });
      }
      await obs.call('SetSceneItemTransform', {
        sceneName,
        sceneItemId,
        sceneItemTransform: buildObsWebcamTransform(cfg, this.canvas.width, this.canvas.height),
      });
      await obs.call('SetSceneItemEnabled', { sceneName, sceneItemId, sceneItemEnabled: cfg.enabled && Boolean(cfg.deviceName) });
      return { applied: true };
    } catch (err) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
