/**
 * Процедурный синтезатор звука пожарной машины МЧС (дизельный двигатель, сирена,
 * струя пены/воды и щелчок сцепки рукава) на базе Web Audio API без внешних файлов.
 */
class TruckAudioEngine {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private muted = false;

  // Узлы двигателя
  private engineOsc: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;

  // Узлы сирены
  private sirenOsc: OscillatorNode | null = null;
  private sirenGain: GainNode | null = null;

  // Узел струи (вода / пена)
  private spraySrc: AudioBufferSourceNode | null = null;
  private sprayFilter: BiquadFilterNode | null = null;
  private sprayGain: GainNode | null = null;

  private ensureContext(): AudioContext | null {
    if (this.muted || typeof window === 'undefined') return null;
    if (!this.ctx) {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      try {
        this.ctx = new Ctor();
        this.noiseBuffer = this.buildNoiseBuffer(this.ctx);
      } catch {
        this.ctx = null;
      }
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }
    return this.ctx;
  }

  private buildNoiseBuffer(ctx: AudioContext): AudioBuffer {
    const len = ctx.sampleRate * 2;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }
    return buf;
  }

  public unlock() {
    this.ensureContext();
  }

  public setMuted(muted: boolean) {
    this.muted = muted;
    if (muted) {
      this.stopContinuous();
    }
  }

  public playCouplingClick(connected: boolean) {
    if (this.muted) return;
    const ctx = this.ensureContext();
    if (!ctx || ctx.state !== 'running') return;
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(connected ? 280 : 420, now);
      osc.frequency.exponentialRampToValueAtTime(connected ? 560 : 190, now + 0.09);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.12);
    } catch {
      // safe fallback
    }
  }

  /**
   * Обновляет непрерывные звуки: двигатель при вождении, сирену (клавиша H) и струю тушения.
   */
  public tick(
    elapsedTime: number,
    drivingActive: boolean,
    speedMs: number,
    sirenOn: boolean,
    sprayingMode: 'none' | 'extinguisher' | 'hose'
  ) {
    if (this.muted) return;
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const now = ctx.currentTime;

    // 1. Двигатель пожарного автомобиля
    if (drivingActive) {
      if (!this.engineOsc) {
        try {
          const osc = ctx.createOscillator();
          const filter = ctx.createBiquadFilter();
          const gain = ctx.createGain();
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(42, now);
          filter.type = 'lowpass';
          filter.frequency.setValueAtTime(140, now);
          gain.gain.setValueAtTime(0.001, now);
          osc.connect(filter);
          filter.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          this.engineOsc = osc;
          this.engineFilter = filter;
          this.engineGain = gain;
        } catch {
          // ignore
        }
      }
      if (this.engineOsc && this.engineFilter && this.engineGain) {
        const rpmRatio = Math.min(1, Math.abs(speedMs) / 16);
        this.engineOsc.frequency.setTargetAtTime(42 + rpmRatio * 52, now, 0.08);
        this.engineFilter.frequency.setTargetAtTime(145 + rpmRatio * 240, now, 0.08);
        this.engineGain.gain.setTargetAtTime(0.032 + rpmRatio * 0.032, now, 0.08);
      }
    } else if (this.engineGain) {
      this.engineGain.gain.setTargetAtTime(0.0001, now, 0.08);
    }

    // 2. Сирена МЧС (двухтональный сигнал)
    if (sirenOn) {
      if (!this.sirenOsc) {
        try {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(660, now);
          gain.gain.setValueAtTime(0.001, now);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now);
          this.sirenOsc = osc;
          this.sirenGain = gain;
        } catch {
          // ignore
        }
      }
      if (this.sirenOsc && this.sirenGain) {
        const hi = Math.floor(elapsedTime * 2.2) % 2 === 0;
        this.sirenOsc.frequency.setTargetAtTime(hi ? 820 : 610, now, 0.03);
        this.sirenGain.gain.setTargetAtTime(drivingActive ? 0.045 : 0.028, now, 0.05);
      }
    } else if (this.sirenGain) {
      this.sirenGain.gain.setTargetAtTime(0.0001, now, 0.06);
    }

    // 3. Звук подачи пены/порошка или воды под давлением
    if (sprayingMode !== 'none' && this.noiseBuffer) {
      if (!this.spraySrc) {
        try {
          const src = ctx.createBufferSource();
          src.buffer = this.noiseBuffer;
          src.loop = true;
          const filter = ctx.createBiquadFilter();
          filter.type = 'bandpass';
          filter.frequency.setValueAtTime(1400, now);
          filter.Q.setValueAtTime(0.9, now);
          const gain = ctx.createGain();
          gain.gain.setValueAtTime(0.001, now);
          src.connect(filter);
          filter.connect(gain);
          gain.connect(ctx.destination);
          src.start(now);
          this.spraySrc = src;
          this.sprayFilter = filter;
          this.sprayGain = gain;
        } catch {
          // ignore
        }
      }
      if (this.sprayFilter && this.sprayGain) {
        const isHose = sprayingMode === 'hose';
        this.sprayFilter.frequency.setTargetAtTime(isHose ? 1150 : 2100, now, 0.05);
        this.sprayGain.gain.setTargetAtTime(isHose ? 0.055 : 0.042, now, 0.05);
      }
    } else if (this.sprayGain) {
      this.sprayGain.gain.setTargetAtTime(0.0001, now, 0.05);
    }
  }

  private stopContinuous() {
    try {
      this.engineOsc?.stop();
      this.sirenOsc?.stop();
      this.spraySrc?.stop();
    } catch {
      // ignore
    }
    this.engineOsc = null;
    this.engineFilter = null;
    this.engineGain = null;
    this.sirenOsc = null;
    this.sirenGain = null;
    this.spraySrc = null;
    this.sprayFilter = null;
    this.sprayGain = null;
  }

  public dispose() {
    this.stopContinuous();
    this.noiseBuffer = null;
    if (this.ctx) {
      const toClose = this.ctx;
      this.ctx = null;
      void toClose.close().catch(() => undefined);
    }
  }
}

export const truckAudio = new TruckAudioEngine();
