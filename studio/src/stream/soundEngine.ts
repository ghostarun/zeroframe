export type StreamSoundCueId =
  | 'clip'
  | 'clutch'
  | 'horn'
  | 'hype'
  | 'follower'
  | 'victory'
  | 'defeat'
  | 'airhorn';

/**
 * Pure Web Audio broadcast synthesizer with 140ms cue deduplication & brickwall dynamics limiter.
 * Zero external audio files required; loaded lazily ONLY when ZeroFrame Stream extension is active.
 */
class ZeroFrameSoundEngine {
  private ctx: AudioContext | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  private muted = false;
  private volume = 0.72;
  private lastPlayedByCue = new Map<string, number>();
  private seenSoundIds = new Set<string>();

  public ensureContext(): AudioContext | null {
    if (typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : this.volume;

      this.compressor = this.ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -6;
      this.compressor.knee.value = 12;
      this.compressor.ratio.value = 12;
      this.compressor.attack.value = 0.003;
      this.compressor.release.value = 0.16;

      this.masterGain.connect(this.compressor);
      this.compressor.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public setMuted(m: boolean): void {
    this.muted = m;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(m ? 0 : this.volume, this.ctx.currentTime, 0.02);
    }
  }

  /**
   * Plays a synthesized cue with strict 140ms deduplication + soundEventId dedupe so
   * combined macro (sound + alert) or rapid events never double-fire.
   */
  public playCue(cue: StreamSoundCueId, soundEventId?: string): boolean {
    if (this.muted) return false;
    if (soundEventId) {
      if (this.seenSoundIds.has(soundEventId)) return false;
      this.seenSoundIds.add(soundEventId);
      if (this.seenSoundIds.size > 120) {
        const first = this.seenSoundIds.values().next().value;
        if (first) this.seenSoundIds.delete(first);
      }
    }

    const nowMs = performance.now();
    const prevMs = this.lastPlayedByCue.get(cue) ?? 0;
    if (nowMs - prevMs < 140) return false;
    this.lastPlayedByCue.set(cue, nowMs);

    const ctx = this.ensureContext();
    if (!ctx || !this.masterGain || ctx.state !== 'running') return false;

    const t = ctx.currentTime + 0.01;
    switch (cue) {
      case 'clip':
        this.tone(ctx, this.masterGain, t, 587.33, 880, 0.16, 'triangle', 0.35);
        this.tone(ctx, this.masterGain, t + 0.08, 1174.66, 1174.66, 0.24, 'sine', 0.25);
        break;
      case 'clutch':
      case 'victory':
        [261.63, 329.63, 392.0, 523.25, 659.25].forEach((f, idx) => {
          this.tone(ctx, this.masterGain!, t + idx * 0.055, f, f, 0.45, 'sawtooth', 0.14);
        });
        break;
      case 'horn':
        [98.0, 130.81, 196.0].forEach((f) => {
          this.tone(ctx, this.masterGain!, t, f * 0.97, f, 0.85, 'sawtooth', 0.16);
        });
        break;
      case 'airhorn':
      case 'hype':
        [466.16, 587.33, 698.46].forEach((f) => {
          this.tone(ctx, this.masterGain!, t, f, f * 1.01, 0.38, 'sawtooth', 0.18);
        });
        break;
      case 'follower':
        this.tone(ctx, this.masterGain, t, 523.25, 659.25, 0.22, 'sine', 0.28);
        this.tone(ctx, this.masterGain, t + 0.14, 783.99, 1046.5, 0.34, 'sine', 0.28);
        break;
      case 'defeat':
        this.tone(ctx, this.masterGain, t, 329.63, 246.94, 0.38, 'triangle', 0.24);
        break;
    }
    return true;
  }

  private tone(
    ctx: AudioContext,
    dest: AudioNode,
    start: number,
    f0: number,
    f1: number,
    dur: number,
    type: OscillatorType,
    vol: number,
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, start);
    if (f1 !== f0) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), start + dur * 0.65);
    }
    gain.gain.setValueAtTime(0.001, start);
    gain.gain.linearRampToValueAtTime(vol, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
    osc.connect(gain).connect(dest);
    osc.start(start);
    osc.stop(start + dur + 0.03);
  }
}

export const streamSoundEngine = new ZeroFrameSoundEngine();
