/**
 * Studio-only Web Audio Gain + Safety Limiter booster for HTMLMediaElement (<video> / <audio>).
 * Solves low OBS headroom playback (allows smooth 0%..300% gain with a transparent brickwall
 * DynamicsCompressor so boosted laughs/gunshots never digitally clip).
 * Zero impact on gameplay — runs exclusively inside Studio WebView2/browser during playback.
 */

interface BoostGraph {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  gain: GainNode;
  compressor: DynamicsCompressorNode;
}

const graphByElement = new WeakMap<HTMLMediaElement, BoostGraph>();
let sharedAudioCtx: AudioContext | null = null;

function getSharedAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctor();
  }
  return sharedAudioCtx;
}

function ensureGraph(el: HTMLMediaElement): BoostGraph | null {
  const existing = graphByElement.get(el);
  if (existing) return existing;

  const ctx = getSharedAudioContext();
  if (!ctx) return null;

  try {
    const source = ctx.createMediaElementSource(el);
    const gain = ctx.createGain();
    const compressor = ctx.createDynamicsCompressor();
    // Transparent safety limiter: lets normal audio pass untouched, prevents clipping above -2 dBFS
    compressor.threshold.value = -2;
    compressor.knee.value = 6;
    compressor.ratio.value = 12;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.12;

    source.connect(gain);
    gain.connect(compressor);
    compressor.connect(ctx.destination);

    const graph: BoostGraph = { ctx, source, gain, compressor };
    graphByElement.set(el, graph);
    return graph;
  } catch {
    return null;
  }
}

/**
 * Applies volume (0..300%) and mute state to a video/audio element.
 * Automatically engages Web Audio GainNode + Limiter when boosted above 100%.
 */
export function applyMediaVolumeBoost(
  el: HTMLMediaElement | null | undefined,
  volumePct: number,
  muted: boolean,
): void {
  if (!el) return;
  const clampedPct = Math.max(0, Math.min(300, Number.isFinite(volumePct) ? volumePct : 100));
  const linearGain = muted ? 0 : clampedPct / 100;

  const existing = graphByElement.get(el);
  if (existing || clampedPct > 100) {
    const graph = existing ?? ensureGraph(el);
    if (graph) {
      el.muted = muted;
      el.volume = 1;
      if (graph.ctx.state === 'suspended') {
        void graph.ctx.resume().catch(() => {});
      }
      try {
        graph.gain.gain.setTargetAtTime(linearGain, graph.ctx.currentTime, 0.015);
      } catch {
        graph.gain.gain.value = linearGain;
      }
      return;
    }
  }

  el.muted = muted;
  el.volume = Math.max(0, Math.min(1, linearGain));
}

export function resumeAudioBooster(): void {
  if (sharedAudioCtx && sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => {});
  }
}
