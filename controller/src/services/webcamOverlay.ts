// Webcam overlay config for Full Session / Full Match recording: OBS transform math, dshow device list, persistence.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type WebcamCorner = 'bottom_right' | 'bottom_left' | 'top_right' | 'top_left' | 'custom';
export type WebcamShape = 'rounded' | 'rect' | 'circle';
export type WebcamCaptureMode = 'off' | 'baked_in' | 'sidecar';

export interface WebcamConfig {
  enabled: boolean;
  captureMode?: WebcamCaptureMode;
  /** v9.0.2: how the webcam was recorded before it was switched off, so that the widget's switch brings that back. */
  modeWhenOn?: 'baked_in' | 'sidecar';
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
export const WEBCAM_CAPTURE_MODES: readonly WebcamCaptureMode[] = ['off', 'baked_in', 'sidecar'];
export const WEBCAM_MIN_WIDTH_PCT = 12;
export const WEBCAM_MAX_WIDTH_PCT = 35;
export const WEBCAM_MARGIN_PCT = 2;
export const WEBCAM_SOURCE_NAME = 'ZeroFrame Webcam';

export function defaultWebcamConfig(): WebcamConfig {
  return {
    enabled: false,
    captureMode: 'off',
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
  const rawMode =
    typeof p.captureMode === 'string' && WEBCAM_CAPTURE_MODES.includes(p.captureMode as WebcamCaptureMode)
      ? (p.captureMode as WebcamCaptureMode)
      : undefined;
  const baseMode: WebcamCaptureMode =
    base.captureMode && WEBCAM_CAPTURE_MODES.includes(base.captureMode)
      ? base.captureMode
      : base.enabled
        ? 'baked_in'
        : 'off';

  if (p.modeWhenOn === 'baked_in' || p.modeWhenOn === 'sidecar') next.modeWhenOn = p.modeWhenOn;
  if (p.enabled === false) {
    next.enabled = false;
    next.captureMode = 'off';
  } else if (rawMode === 'off') {
    next.captureMode = 'off';
    next.enabled = false;
  } else if (rawMode === 'baked_in' || rawMode === 'sidecar') {
    next.captureMode = rawMode;
    next.enabled = true;
  } else if (p.enabled === true) {
    next.enabled = true;
    next.captureMode = baseMode === 'off' ? (base.modeWhenOn ?? 'baked_in') : baseMode;
  } else {
    next.captureMode = next.enabled ? (baseMode === 'off' ? 'baked_in' : baseMode) : 'off';
  }
  if (next.captureMode === 'off' && baseMode !== 'off') next.modeWhenOn = baseMode;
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
  if (!cfg.enabled || !cfg.deviceName || cfg.captureMode === 'sidecar') return false;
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

/** Webcam surface of the capture backend (OBS-backed; optional on mock backends). */
export interface WebcamBackendLike {
  listObsVideoDevices?(): Promise<Array<{ name: string; id: string }>>;
  getPreviewFrame?(target: 'program' | 'webcam', width?: number): Promise<Buffer | null>;
  applyWebcamOverlay?(
    cfg: WebcamConfig,
    opts?: { canvas?: { width: number; height: number } },
  ): Promise<boolean>;
  openWebcamObsPreview?(): Promise<{ ok: boolean; error?: string }>;
}

export interface WebcamOverlayOptions {
  stateDir?: string;
  backend?: WebcamBackendLike;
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
  private readonly backend: WebcamBackendLike | null;
  private readonly listDevicesFn: ListVideoDevicesFn;
  private readonly canvas: { width: number; height: number };

  constructor(opts: WebcamOverlayOptions = {}) {
    this.file = opts.stateDir ? path.join(opts.stateDir, 'webcam-overlay.json') : null;
    this.backend = opts.backend ?? null;
    this.listDevicesFn =
      opts.listDevices ??
      (async () => {
        // Prefer the exact devices OBS can open; fall back to the FFmpeg dshow probe.
        if (this.backend && typeof this.backend.listObsVideoDevices === 'function') {
          try {
            const devs = await this.backend.listObsVideoDevices();
            const names = devs.map((d) => d.name).filter(Boolean);
            if (names.length > 0) return names;
          } catch {
            // fall through
          }
        }
        return listVideoDevices();
      });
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

  /**
   * Live webcam frame (JPEG) for the Studio preview. Never calls applyToObs() to re-enable a hidden webcam.
   */
  async previewFrame(width = 480): Promise<Buffer | null> {
    const b = this.backend;
    if (!b || typeof b.getPreviewFrame !== 'function') return null;
    return b.getPreviewFrame('webcam', width).catch(() => null);
  }

  /** Best-effort: transform + visibility of the webcam scene item in the current program scene. */
  async applyToObs(): Promise<WebcamApplyResult> {
    try {
      if (!this.backend || typeof this.backend.applyWebcamOverlay !== 'function') {
        return { applied: false, error: 'OBS not connected' };
      }
      // sidecar / off / disabled: OBS must keep "ZeroFrame Webcam" hidden AND never be handed a device id,
      // otherwise dshow_input is re-opened (physical camera LED on) and FFmpeg / other apps lose the camera.
      const obsCfg: WebcamConfig =
        this.config.captureMode === 'sidecar' || this.config.captureMode === 'off' || !this.config.enabled
          ? { ...this.config, enabled: false, deviceName: '' }
          : this.config;
      const ok = await this.backend.applyWebcamOverlay(obsCfg, { canvas: this.canvas });
      return ok ? { applied: true } : { applied: false, error: 'OBS not connected' };
    } catch (err) {
      return { applied: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
