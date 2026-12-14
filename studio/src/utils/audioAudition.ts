import type { AudioMixConfig, MarkerKind } from '../types';

export interface AuditionTrackLevels {
  game: number;
  discord: number;
  mic: number;
}

/**
 * Live 4-Track Browser Audio Audition Engine (Web Audio API).
 * - P1-ZF-04 hardened: monotonic `generation` prevents async `ctx.resume()` races
 *   from leaking AudioContext / oscillators / timers; checks non-`'running'` states
 *   (including WebKit `'interrupted'`); disconnects cue GainNodes on `osc.onended`;
 *   and reuses a single pre-allocated `Uint8Array(256)` scratch buffer.
 */
export class FourTrackAuditionEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private gameGain: GainNode | null = null;
  private discordGain: GainNode | null = null;
  private micGain: GainNode | null = null;

  private gameAnalyser: AnalyserNode | null = null;
  private discordAnalyser: AnalyserNode | null = null;
  private micAnalyser: AnalyserNode | null = null;

  private gameSubGain: GainNode | null = null;
  private discordModGain: GainNode | null = null;
  private micModGain: GainNode | null = null;

  private oscillators: OscillatorNode[] = [];
  private patternTimer: number | null = null;
  private readonly scratchBuf = new Uint8Array(256);
  private generation = 0;
  private step = 0;
  private running = false;
  private isPlaying = false;

  public get isRunning(): boolean {
    return this.running;
  }

  public async start(initialMix: AudioMixConfig, isPlaying: boolean): Promise<void> {
    if (this.running) {
      this.updateMix(initialMix, isPlaying);
      return;
    }

    const myGen = ++this.generation;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API is not supported in this browser.');
    }

    const ctx = new AudioCtx();
    this.ctx = ctx;
    if ((ctx.state as string) !== 'running') {
      await ctx.resume();
    }

    // Abort cleanly if stop() or a newer start() raced during await ctx.resume()
    if (myGen !== this.generation) {
      void ctx.close().catch(() => {});
      if (this.ctx === ctx) this.ctx = null;
      return;
    }

    this.isPlaying = isPlaying;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -14;
    compressor.ratio.value = 4;

    const masterGain = ctx.createGain();
    masterGain.gain.value = 0.24;
    masterGain.connect(compressor);
    compressor.connect(ctx.destination);
    this.masterGain = masterGain;

    const makeStemBus = () => {
      const gain = ctx.createGain();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      gain.connect(analyser);
      analyser.connect(masterGain);
      return { gain, analyser };
    };

    const gameBus = makeStemBus();
    const discordBus = makeStemBus();
    const micBus = makeStemBus();

    this.gameGain = gameBus.gain;
    this.discordGain = discordBus.gain;
    this.micGain = micBus.gain;

    this.gameAnalyser = gameBus.analyser;
    this.discordAnalyser = discordBus.analyser;
    this.micAnalyser = micBus.analyser;

    // Track 2: Game Audio Stem
    const gameFilter = ctx.createBiquadFilter();
    gameFilter.type = 'lowpass';
    gameFilter.frequency.value = 420;
    gameFilter.Q.value = 1.6;

    const gameSubGain = ctx.createGain();
    gameSubGain.gain.value = 0.34;
    gameFilter.connect(gameSubGain);
    gameSubGain.connect(gameBus.gain);
    this.gameSubGain = gameSubGain;

    const gameOsc1 = ctx.createOscillator();
    gameOsc1.type = 'sawtooth';
    gameOsc1.frequency.value = 73.42;

    const gameOsc2 = ctx.createOscillator();
    gameOsc2.type = 'triangle';
    gameOsc2.frequency.value = 110.0;

    gameOsc1.connect(gameFilter);
    gameOsc2.connect(gameFilter);
    gameOsc1.start();
    gameOsc2.start();
    this.oscillators.push(gameOsc1, gameOsc2);

    // Track 3: Discord Comms Stem
    const discordBand = ctx.createBiquadFilter();
    discordBand.type = 'bandpass';
    discordBand.frequency.value = 980;
    discordBand.Q.value = 3.2;

    const discordModGain = ctx.createGain();
    discordModGain.gain.value = 0.16;
    discordBand.connect(discordModGain);
    discordModGain.connect(discordBus.gain);
    this.discordModGain = discordModGain;

    const discOsc1 = ctx.createOscillator();
    discOsc1.type = 'triangle';
    discOsc1.frequency.value = 310;

    const discOsc2 = ctx.createOscillator();
    discOsc2.type = 'sine';
    discOsc2.frequency.value = 620;

    discOsc1.connect(discordBand);
    discOsc2.connect(discordBand);
    discOsc1.start();
    discOsc2.start();
    this.oscillators.push(discOsc1, discOsc2);

    // Track 4: Mic Only Stem
    const micBand = ctx.createBiquadFilter();
    micBand.type = 'bandpass';
    micBand.frequency.value = 460;
    micBand.Q.value = 1.8;

    const micModGain = ctx.createGain();
    micModGain.gain.value = 0.18;
    micBand.connect(micModGain);
    micModGain.connect(micBus.gain);
    this.micModGain = micModGain;

    const micOsc = ctx.createOscillator();
    micOsc.type = 'sine';
    micOsc.frequency.value = 196.0;

    const micHarm = ctx.createOscillator();
    micHarm.type = 'triangle';
    micHarm.frequency.value = 392.0;

    micOsc.connect(micBand);
    micHarm.connect(micBand);
    micOsc.start();
    micHarm.start();
    this.oscillators.push(micOsc, micHarm);

    this.step = 0;
    this.patternTimer = window.setInterval(() => {
      if (!this.ctx || !this.running) return;
      const now = this.ctx.currentTime;
      const s = this.step;
      this.step += 1;

      const gameNotes = [73.42, 73.42, 82.41, 65.41];
      gameOsc1.frequency.setTargetAtTime(gameNotes[Math.floor(s / 4) % gameNotes.length], now, 0.05);
      const gameAccent = s % 4 === 0 ? (this.isPlaying ? 0.52 : 0.36) : 0.28;
      this.gameSubGain?.gain.setTargetAtTime(gameAccent, now, 0.04);

      const discordPattern = [0.34, 0.06, 0.28, 0.38, 0.04, 0.05, 0.32, 0.14];
      const discordPitch = [295, 340, 315, 365, 280, 325, 355, 305];
      const discAmp = discordPattern[s % discordPattern.length];
      discOsc1.frequency.setTargetAtTime(discordPitch[s % discordPitch.length], now, 0.03);
      discOsc2.frequency.setTargetAtTime(discordPitch[s % discordPitch.length] * 2.02, now, 0.03);
      this.discordModGain?.gain.setTargetAtTime(discAmp, now, 0.03);

      const micPattern = [0.05, 0.05, 0.32, 0.24, 0.36, 0.08, 0.04, 0.28];
      const micPitch = [185, 196, 212, 204, 224, 192, 185, 208];
      const micAmp = micPattern[s % micPattern.length];
      micOsc.frequency.setTargetAtTime(micPitch[s % micPitch.length], now, 0.04);
      micHarm.frequency.setTargetAtTime(micPitch[s % micPitch.length] * 2, now, 0.04);
      this.micModGain?.gain.setTargetAtTime(micAmp, now, 0.03);
    }, 220);

    this.running = true;
    this.updateMix(initialMix, isPlaying);
  }

  public updateMix(mix: AudioMixConfig, isPlaying: boolean): void {
    this.isPlaying = isPlaying;
    if (!this.ctx || !this.running) return;

    const now = this.ctx.currentTime;
    const playingScale = isPlaying ? 1.0 : 0.72;

    if (mix.mode === 'passthrough_track1') {
      this.gameGain?.gain.setTargetAtTime(1.0 * playingScale, now, 0.04);
      this.discordGain?.gain.setTargetAtTime(1.0 * playingScale, now, 0.04);
      this.micGain?.gain.setTargetAtTime(1.0 * playingScale, now, 0.04);
      return;
    }

    const g = mix.tracks?.game;
    const d = mix.tracks?.discord;
    const m = mix.tracks?.mic;

    const gameVal = g && g.enabled ? Math.min(2.0, Math.max(0, g.gain)) * playingScale : 0;
    const discordVal = d && d.enabled ? Math.min(2.0, Math.max(0, d.gain)) * playingScale : 0;
    const micVal = m && m.enabled ? Math.min(2.0, Math.max(0, m.gain)) * playingScale : 0;

    this.gameGain?.gain.setTargetAtTime(gameVal, now, 0.035);
    this.discordGain?.gain.setTargetAtTime(discordVal, now, 0.035);
    this.micGain?.gain.setTargetAtTime(micVal, now, 0.035);
  }

  public triggerMarkerCue(kind: MarkerKind): void {
    if (!this.ctx || !this.running) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const env = this.ctx.createGain();

    const targetBus =
      kind === 'hype'
        ? this.micGain
        : kind === 'bookmark'
          ? this.masterGain
          : this.gameGain;

    if (!targetBus) return;

    osc.type = kind === 'multikill' ? 'triangle' : 'sine';
    const startFreq = kind === 'multikill' ? 880 : kind === 'kill' ? 660 : kind === 'hype' ? 520 : 440;
    osc.frequency.setValueAtTime(startFreq, now);
    osc.frequency.exponentialRampToValueAtTime(startFreq * 1.35, now + 0.14);

    env.gain.setValueAtTime(0.001, now);
    env.gain.linearRampToValueAtTime(0.24, now + 0.02);
    env.gain.exponentialRampToValueAtTime(0.001, now + 0.22);

    osc.connect(env);
    env.connect(targetBus);
    // P1-ZF-04: Disconnect transient cue nodes cleanly once ended
    osc.onended = () => {
      try {
        osc.disconnect();
        env.disconnect();
      } catch {
        // Ignore already disconnected nodes
      }
    };
    osc.start(now);
    osc.stop(now + 0.24);
  }

  public getLevels(): AuditionTrackLevels {
    if (!this.running || !this.gameAnalyser || !this.discordAnalyser || !this.micAnalyser) {
      return { game: 0, discord: 0, mic: 0 };
    }
    const readRms = (analyser: AnalyserNode): number => {
      analyser.getByteTimeDomainData(this.scratchBuf);
      let sum = 0;
      for (let i = 0; i < this.scratchBuf.length; i += 1) {
        const v = (this.scratchBuf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / this.scratchBuf.length);
      return Math.min(1, rms * 3.8);
    };

    return {
      game: readRms(this.gameAnalyser),
      discord: readRms(this.discordAnalyser),
      mic: readRms(this.micAnalyser),
    };
  }

  public stop(): void {
    this.generation += 1;
    this.running = false;
    if (this.patternTimer !== null) {
      window.clearInterval(this.patternTimer);
      this.patternTimer = null;
    }
    for (const osc of this.oscillators) {
      try {
        osc.stop();
        osc.disconnect();
      } catch {
        // Ignore already stopped oscillators
      }
    }
    this.oscillators = [];
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.masterGain = null;
    this.gameGain = null;
    this.discordGain = null;
    this.micGain = null;
    this.gameAnalyser = null;
    this.discordAnalyser = null;
    this.micAnalyser = null;
    this.gameSubGain = null;
    this.discordModGain = null;
    this.micModGain = null;
  }
}

/**
 * Isolated Real-Stem Browser Playback Synchronizer (W1-C `/api/clips/:id/audio/:track`).
 * Streams extracted Track 2 (Game), Track 3 (Discord), and Track 4 (Mic) M4A stems
 * synchronized to the Clip Studio playhead, applying live gain/mute/solo changes!
 */
export class IsolatedStemPlayer {
  private elements: Record<'game' | 'discord' | 'mic', HTMLAudioElement> | null = null;
  private activeClipId: string | null = null;

  public load(clipId: string): void {
    if (this.activeClipId === clipId && this.elements) return;
    this.dispose();
    this.activeClipId = clipId;

    const makeEl = (track: 2 | 3 | 4): HTMLAudioElement => {
      const el = new Audio(`/api/clips/${encodeURIComponent(clipId)}/audio/${track}`);
      el.preload = 'metadata';
      el.crossOrigin = 'anonymous';
      return el;
    };

    this.elements = {
      game: makeEl(2),
      discord: makeEl(3),
      mic: makeEl(4),
    };
  }

  public sync(
    mix: AudioMixConfig,
    currentTime: number,
    isPlaying: boolean,
    playbackRate: number,
    masterMuted: boolean,
  ): void {
    if (!this.elements) return;
    const keys: Array<'game' | 'discord' | 'mic'> = ['game', 'discord', 'mic'];
    for (const key of keys) {
      const el = this.elements[key];
      const trackCfg = mix.mode === 'custom' ? mix.tracks?.[key] : { enabled: true, gain: 1.0 };
      const enabled = !masterMuted && Boolean(trackCfg?.enabled);
      const gain = enabled ? Math.min(1.0, Math.max(0, (trackCfg?.gain ?? 1.0) / 1.0)) : 0;

      el.muted = !enabled;
      el.volume = gain;
      el.playbackRate = playbackRate;

      if (Math.abs(el.currentTime - currentTime) > 0.35 && Number.isFinite(currentTime)) {
        try {
          el.currentTime = currentTime;
        } catch {
          // Ignore seek before metadata loaded
        }
      }

      if (isPlaying && el.paused) {
        void el.play().catch(() => {});
      } else if (!isPlaying && !el.paused) {
        el.pause();
      }
    }
  }

  public dispose(): void {
    if (this.elements) {
      for (const el of Object.values(this.elements)) {
        try {
          el.pause();
          el.removeAttribute('src');
          el.load();
        } catch {
          // Ignore teardown errors
        }
      }
      this.elements = null;
    }
    this.activeClipId = null;
  }
}
