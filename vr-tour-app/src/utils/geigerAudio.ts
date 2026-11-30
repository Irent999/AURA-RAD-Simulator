/**
 * Процедурный синтезатор счётчика Гейгера-Мюллера и тревожного сигнала на базе Web Audio API.
 * Без внешних аудиофайлов и с гарантированным закрытием AudioContext при выходе.
 */
class GeigerAudioEngine {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;
  private clickAccum = 0;
  private alarmTimer = 0;

  private ensureContext(): AudioContext | null {
    if (this.muted || typeof window === 'undefined') return null;
    if (!this.ctx) {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      try {
        this.ctx = new Ctor();
        this.noiseBuffer = this.buildNoiseClickBuffer(this.ctx);
      } catch {
        this.ctx = null;
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }
    return this.ctx;
  }

  private buildNoiseClickBuffer(ctx: AudioContext): AudioBuffer {
    const len = Math.max(64, Math.floor(ctx.sampleRate * 0.005));
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const env = Math.exp((-i / len) * 5.5);
      data[i] = (Math.random() * 2 - 1) * env;
    }
    return buf;
  }

  public unlock() {
    this.ensureContext();
  }

  public setMuted(muted: boolean) {
    this.muted = muted;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  private emitGeigerClick(ctx: AudioContext, loudness: number) {
    try {
      const now = ctx.currentTime;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(Math.min(0.24, Math.max(0.03, loudness)), now);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.006);

      if (this.noiseBuffer) {
        const src = ctx.createBufferSource();
        src.buffer = this.noiseBuffer;

        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(2400 + Math.random() * 900, now);
        filter.Q.setValueAtTime(2.5, now);

        src.connect(filter);
        filter.connect(gain);
        gain.connect(ctx.destination);
        src.start(now);
      } else {
        const osc = ctx.createOscillator();
        osc.type = 'square';
        osc.frequency.setValueAtTime(1950, now);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.005);
      }
    } catch {
      // Игнорируем ограничения автовоспроизведения до первого клика
    }
  }

  private emitDangerBeep(ctx: AudioContext) {
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(920, now);
      osc.frequency.setValueAtTime(680, now + 0.075);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.095, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.16);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.17);
    } catch {
      // Игнорируем ошибку Web Audio при закрытом контексте
    }
  }

  public playActionConfirm() {
    if (this.muted) return;
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.3, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.11);
      gain.gain.setValueAtTime(0.07, now);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.15);
    } catch {
      // safe fallback
    }
  }

  /**
   * Вызывается в цикле кадров: генерирует случайные (пуассоновские) щелчки
   * пропорционально мощности дозы (мЗв/ч) и прерывистый сигнал тревоги.
   */
  public tick(dtSec: number, effectiveDoseRateMsvH: number, isDanger: boolean) {
    if (this.muted || !this.ctx || this.ctx.state !== 'running') return;

    const rateClamped = Math.max(0.0001, effectiveDoseRateMsvH);
    // Логарифмически-плавная шкала частоты щелчков: от ~0.7 Гц (фон) до ~55 Гц (опасно)
    const microSvH = rateClamped * 1000;
    const clicksPerSec = Math.min(58, 0.65 + 4.8 * Math.log10(1 + microSvH * 1.4));

    this.clickAccum += dtSec * clicksPerSec * (0.65 + Math.random() * 0.75);
    if (this.clickAccum >= 1.0) {
      const burst = Math.min(3, Math.floor(this.clickAccum));
      this.clickAccum -= burst;
      for (let i = 0; i < burst; i++) {
        this.emitGeigerClick(this.ctx, 0.08 + Math.min(0.14, clicksPerSec / 350));
      }
    }

    if (isDanger) {
      this.alarmTimer += dtSec;
      if (this.alarmTimer >= 1.15) {
        this.alarmTimer = 0;
        this.emitDangerBeep(this.ctx);
      }
    } else {
      this.alarmTimer = 0.7;
    }
  }

  public dispose() {
    this.clickAccum = 0;
    this.alarmTimer = 0;
    this.noiseBuffer = null;
    if (this.ctx) {
      const toClose = this.ctx;
      this.ctx = null;
      void toClose.close().catch(() => undefined);
    }
  }
}

export const geigerAudio = new GeigerAudioEngine();
