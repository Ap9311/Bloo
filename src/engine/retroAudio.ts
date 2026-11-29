/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 100% Offline Web Audio API Retro Chiptune Synthesizer.
 * Generates 8-bit background music and sound effects for jumping, shooting,
 * coins, hits, potion purchases, skin unlocks, and portal transitions with zero
 * external audio dependencies.
 */
export class RetroSoundEngine {
  private ctx: AudioContext | null = null;
  private muted = false;
  private bgmTimer: number | null = null;
  private bgmStep = 0;
  private isPlayingBgm = false;

  // Classic 8-bit minor dungeon arpeggio notes (Hz)
  private readonly melody = [
    220.0, 261.63, 329.63, 293.66, 261.63, 246.94, 220.0, 196.0,
    220.0, 261.63, 349.23, 329.63, 293.66, 261.63, 246.94, 329.63,
    174.61, 220.0, 261.63, 349.23, 329.63, 261.63, 246.94, 196.0,
    220.0, 164.81, 220.0, 261.63, 293.66, 246.94, 220.0, 220.0,
  ];

  constructor(initialMuted = false) {
    this.muted = initialMuted;
  }

  private ensureContext(): AudioContext | null {
    if (this.muted) return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        this.ctx = new AudioCtx();
      }
    }
    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(mute: boolean): void {
    this.muted = mute;
    if (mute) {
      this.stopBgm();
    } else {
      this.startBgm();
    }
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  public startBgm(): void {
    if (this.muted || this.isPlayingBgm) return;
    this.isPlayingBgm = true;
    this.bgmTimer = window.setInterval(() => {
      if (this.muted) return;
      const ctx = this.ensureContext();
      if (!ctx || ctx.state !== "running") return;

      const freq = this.melody[this.bgmStep % this.melody.length];
      this.bgmStep++;

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, ctx.currentTime);

      gain.gain.setValueAtTime(0.035, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.19);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.2);
    }, 220);
  }

  public stopBgm(): void {
    this.isPlayingBgm = false;
    if (this.bgmTimer !== null) {
      clearInterval(this.bgmTimer);
      this.bgmTimer = null;
    }
  }

  private playTone(
    freqStart: number,
    freqEnd: number,
    duration: number,
    type: OscillatorType = "square",
    volume = 0.08
  ) {
    if (this.muted) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqStart, ctx.currentTime);
    if (freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(freqEnd, ctx.currentTime + duration);
    }

    gain.gain.setValueAtTime(volume, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + duration);
  }

  public playJump() {
    this.playTone(180, 420, 0.12, "square", 0.06);
  }

  public playShoot() {
    this.playTone(620, 140, 0.14, "sawtooth", 0.07);
  }

  public playCoin() {
    this.playTone(987.77, 1318.51, 0.12, "square", 0.07);
  }

  public playEnemyKill() {
    this.playTone(280, 90, 0.16, "sawtooth", 0.08);
  }

  public playHit() {
    this.playTone(150, 55, 0.25, "sawtooth", 0.11);
  }

  public playBuy() {
    this.playTone(523.25, 1046.5, 0.18, "triangle", 0.09);
  }

  public playPortal() {
    this.playTone(330, 880, 0.3, "sine", 0.09);
  }

  public playPowerUp() {
    this.playTone(440, 1174.66, 0.22, "triangle", 0.09);
  }

  public playBreakBrick() {
    this.playTone(190, 62, 0.18, "square", 0.09);
  }

  public playBossKill() {
    this.playTone(220, 880, 0.35, "sawtooth", 0.1);
    setTimeout(() => {
      this.playTone(440, 1318.5, 0.3, "triangle", 0.09);
    }, 120);
  }

  public playClick() {
    this.playTone(740, 980, 0.05, "square", 0.05);
  }

  public playBossShoot() {
    this.playTone(310, 95, 0.22, "sawtooth", 0.08);
  }

  public playTsarBoom() {
    this.playTone(140, 38, 0.38, "sawtooth", 0.12);
    setTimeout(() => {
      this.playTone(95, 32, 0.32, "square", 0.1);
    }, 90);
  }

  public playChestOpen() {
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((freq, idx) => {
      setTimeout(() => {
        this.playTone(freq, freq * 1.05, 0.16, "square", 0.08);
      }, idx * 110);
    });
  }
}
