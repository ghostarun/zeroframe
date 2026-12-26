/**
 * v8.9.0 Post-Recording Sidecar Webcam Export Compositing.
 *
 * Pure, deterministic FFmpeg filter-graph builder for compositing an independently recorded
 * sidecar webcam stream onto gameplay exports (`[0:v]` by default) with corner placement,
 * 2% canvas margin, width clamping (12-35%, even pixels), optional horizontal mirror, and
 * circular / rounded alpha masks via `geq`.
 */

import {
  WEBCAM_MARGIN_PCT,
  WEBCAM_MAX_WIDTH_PCT,
  WEBCAM_MIN_WIDTH_PCT,
} from './webcamOverlay.js';

export type WebcamCompositeCorner = 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';
export type WebcamCompositeShape = 'rounded' | 'circle' | 'rect';

export interface WebcamCompositeOptions {
  sidecarPath: string;
  sidecarOffsetSec?: number;
  corner: WebcamCompositeCorner;
  widthPct: number;
  shape: WebcamCompositeShape;
  mirrorHorizontal?: boolean;
}

export interface WebcamOverlayRequest {
  sidecarId: string;
  corner?: string;
  widthPct?: number;
  shape?: string;
  mirrorHorizontal?: boolean;
}

export interface WebcamCompositeGeometry {
  widthPct: number;
  targetW: number;
  targetH: number;
  marginX: number;
  marginY: number;
  x: number;
  y: number;
}

const VALID_CORNERS = new Set<WebcamCompositeCorner>([
  'top_left',
  'top_right',
  'bottom_left',
  'bottom_right',
]);
const VALID_SHAPES = new Set<WebcamCompositeShape>(['rounded', 'circle', 'rect']);

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function toEvenPx(n: number): number {
  const rounded = Math.round(n);
  return Math.max(2, rounded - (rounded % 2));
}

export function normalizeWebcamCompositeCorner(raw: unknown): WebcamCompositeCorner {
  if (typeof raw === 'string' && VALID_CORNERS.has(raw as WebcamCompositeCorner)) {
    return raw as WebcamCompositeCorner;
  }
  return 'bottom_right';
}

export function normalizeWebcamCompositeShape(raw: unknown): WebcamCompositeShape {
  if (typeof raw === 'string' && VALID_SHAPES.has(raw as WebcamCompositeShape)) {
    return raw as WebcamCompositeShape;
  }
  return 'rounded';
}

export function parseWebcamOverlayRequest(raw: unknown): WebcamOverlayRequest | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const sidecarId = typeof o.sidecarId === 'string' ? o.sidecarId.trim() : '';
  if (!sidecarId) return undefined;
  return {
    sidecarId,
    corner: typeof o.corner === 'string' ? o.corner : undefined,
    widthPct: typeof o.widthPct === 'number' && Number.isFinite(o.widthPct) ? o.widthPct : undefined,
    shape: typeof o.shape === 'string' ? o.shape : undefined,
    mirrorHorizontal: typeof o.mirrorHorizontal === 'boolean' ? o.mirrorHorizontal : undefined,
  };
}

/**
 * Computes exact even-pixel overlay dimensions and top-left `(x, y)` coordinates for a corner
 * with a 2% canvas margin. Width percentage is clamped to `[12, 35]`.
 */
export function computeWebcamCompositeGeometry(
  opts: Pick<WebcamCompositeOptions, 'corner' | 'widthPct' | 'shape'>,
  canvasW: number,
  canvasH: number,
): WebcamCompositeGeometry {
  const safeW = Math.max(2, Math.round(Number.isFinite(canvasW) ? canvasW : 1920));
  const safeH = Math.max(2, Math.round(Number.isFinite(canvasH) ? canvasH : 1080));
  const rawPct = Number.isFinite(opts.widthPct) ? opts.widthPct : 20;
  const widthPct = clamp(rawPct, WEBCAM_MIN_WIDTH_PCT, WEBCAM_MAX_WIDTH_PCT);
  const targetW = toEvenPx((safeW * widthPct) / 100);
  const targetH = opts.shape === 'circle' ? targetW : toEvenPx((targetW * 9) / 16);

  const marginX = Math.round((safeW * WEBCAM_MARGIN_PCT) / 100);
  const marginY = Math.round((safeH * WEBCAM_MARGIN_PCT) / 100);

  let rawX: number;
  let rawY: number;
  switch (opts.corner) {
    case 'top_left':
      rawX = marginX;
      rawY = marginY;
      break;
    case 'top_right':
      rawX = safeW - marginX - targetW;
      rawY = marginY;
      break;
    case 'bottom_left':
      rawX = marginX;
      rawY = safeH - marginY - targetH;
      break;
    case 'bottom_right':
    default:
      rawX = safeW - marginX - targetW;
      rawY = safeH - marginY - targetH;
      break;
  }

  return {
    widthPct,
    targetW,
    targetH,
    marginX,
    marginY,
    x: Math.round(clamp(rawX, 0, Math.max(0, safeW - targetW))),
    y: Math.round(clamp(rawY, 0, Math.max(0, safeH - targetH))),
  };
}

/**
 * Builds the FFmpeg filtergraph nodes that scale, optionally mirror/mask, and overlay the
 * sidecar webcam input (`[${inputIdx}:v]`) over `baseLabel` (default `[0:v]`) with
 * `overlay=x:y:shortest=1`.
 */
export function buildWebcamCompositeFilterGraph(
  opts: WebcamCompositeOptions,
  canvasW: number,
  canvasH: number,
  inputIdx = 1,
  baseLabel = '[0:v]',
  outLabel = '[vcam]',
): { filterNodes: string[]; outLabel: string } {
  const geom = computeWebcamCompositeGeometry(opts, canvasW, canvasH);
  const camFilters: string[] = [];

  if (opts.shape === 'circle') {
    camFilters.push(`crop='min(iw,ih)':'min(iw,ih)'`, `scale=${geom.targetW}:${geom.targetH}`);
  } else {
    camFilters.push(
      `scale=${geom.targetW}:${geom.targetH}:force_original_aspect_ratio=increase`,
      `crop=${geom.targetW}:${geom.targetH}`,
    );
  }

  if (opts.mirrorHorizontal) {
    camFilters.push('hflip');
  }

  if (opts.shape === 'circle') {
    camFilters.push(
      'format=yuva420p',
      "geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='if(lte(hypot(X-W/2,Y-H/2),min(W,H)/2),255,0)'",
    );
  } else if (opts.shape === 'rounded') {
    const r = Math.max(4, Math.round(Math.min(geom.targetW, geom.targetH) * 0.08));
    camFilters.push(
      'format=yuva420p',
      `geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='if(gt(abs(X-W/2),W/2-${r})*gt(abs(Y-H/2),H/2-${r}),if(lte(hypot(abs(X-W/2)-(W/2-${r}),abs(Y-H/2)-(H/2-${r})),${r}),255,0),255)'`,
    );
  }

  const wcLabel = '[wc]';
  const filterNodes = [
    `[${inputIdx}:v]${camFilters.join(',')}${wcLabel}`,
    `${baseLabel}${wcLabel}overlay=${geom.x}:${geom.y}:shortest=1${outLabel}`,
  ];

  return { filterNodes, outLabel };
}
