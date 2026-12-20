// Procedural "ASMR slot cars" audio (spec §6.2): electric motor whine that
// tracks throttle/speed, guide-pin click-clack over track joints, hollow
// plastic crash when a car deslots. Everything is synthesised — no assets.
// Tunable parameters live in audioPresets.ts (`v1` is the frozen original,
// `v2` the Phase 5 refinement; flipping ACTIVE_AUDIO_PRESET is the A/B).

import { ACTIVE_AUDIO_PRESET, AUDIO_PRESETS } from './audioPresets.js';

const P = AUDIO_PRESETS[ACTIVE_AUDIO_PRESET];

class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private motorOsc: OscillatorNode | null = null;
  private motorOsc2: OscillatorNode | null = null;
  private motorOsc3: OscillatorNode | null = null;
  private motorGain: GainNode | null = null;
  private motorFilter: BiquadFilterNode | null = null;
  private skidFilter: BiquadFilterNode | null = null;
  private skidGain: GainNode | null = null;
  private slotHumOsc: OscillatorNode | null = null;
  private slotHumGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private roomGain: GainNode | null = null;
  muted = false;
  private lastClick = 0;

  ensure() {
    if (this.ctx) { if (this.ctx.state === 'suspended') void this.ctx.resume(); return; }
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    this.master = this.ctx.createGain();
    this.master.gain.value = this.muted ? 0 : P.masterGain;
    this.master.connect(this.ctx.destination);

    // white-noise buffer reused by clicks/crashes
    const len = this.ctx.sampleRate * 0.5;
    this.noiseBuffer = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const data = this.noiseBuffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;

    // faint room tone: filtered noise, gated — only audible during a race
    // (an always-on loop reads as constant hiss on good headphones)
    const roomSrc = this.ctx.createBufferSource();
    roomSrc.buffer = this.noiseBuffer; roomSrc.loop = true;
    const roomFilter = this.ctx.createBiquadFilter();
    roomFilter.type = 'lowpass'; roomFilter.frequency.value = P.roomTone.filterFrequency;
    this.roomGain = this.ctx.createGain(); this.roomGain.gain.value = 0;
    roomSrc.connect(roomFilter).connect(this.roomGain).connect(this.master);
    roomSrc.start();

    // Tyre skid: looped noise through a bandpass, gain driven by drift.
    const skidSrc = this.ctx.createBufferSource();
    skidSrc.buffer = this.noiseBuffer; skidSrc.loop = true;
    const skidFilter = this.ctx.createBiquadFilter();
    skidFilter.type = 'bandpass'; skidFilter.frequency.value = P.skid.filterFrequency; skidFilter.Q.value = P.skid.filterQ;
    this.skidFilter = skidFilter;
    this.skidGain = this.ctx.createGain(); this.skidGain.gain.value = 0;
    skidSrc.connect(skidFilter).connect(this.skidGain).connect(this.master);
    skidSrc.start();
  }

  /** drift 0..1 — tyre-shriek level while the tail is out. In v2 the
   *  bandpass centre also rises with drift (proportional to slip angle,
   *  since drift = |slipAngle| / MAX_SLIP), not just the gain. */
  updateSkid(drift: number) {
    if (!this.ctx || !this.skidGain) return;
    const d = Math.min(1, Math.max(0, drift));
    this.skidGain.gain.setTargetAtTime(d * P.skid.maxGain, this.ctx.currentTime, 0.09);
    if (this.skidFilter && P.skid.freqDrift !== undefined) {
      this.skidFilter.frequency.setTargetAtTime(P.skid.filterFrequency + d * P.skid.freqDrift, this.ctx.currentTime, 0.09);
    }
  }

  setMuted(m: boolean) {
    this.muted = m;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(m ? 0 : P.masterGain, this.ctx.currentTime, 0.05);
  }

  private setAmbience(on: boolean) {
    if (this.ctx && this.roomGain) {
      this.roomGain.gain.setTargetAtTime(on ? P.roomTone.gain : 0, this.ctx.currentTime, 0.4);
    }
  }

  startEngine() {
    this.ensure();
    this.setAmbience(true);
    if (!this.ctx || this.motorOsc) return;
    const ctx = this.ctx;
    this.motorGain = ctx.createGain(); this.motorGain.gain.value = 0;
    this.motorFilter = ctx.createBiquadFilter();
    this.motorFilter.type = 'bandpass'; this.motorFilter.frequency.value = P.motor.filterFrequency; this.motorFilter.Q.value = P.motor.filterQ;
    this.motorOsc = ctx.createOscillator(); this.motorOsc.type = 'sawtooth'; this.motorOsc.frequency.value = P.motor.oscFrequency;
    this.motorOsc2 = ctx.createOscillator(); this.motorOsc2.type = 'square'; this.motorOsc2.frequency.value = P.motor.osc2Frequency;
    const g2 = ctx.createGain(); g2.gain.value = P.motor.osc2Gain;
    this.motorOsc.connect(this.motorFilter);
    this.motorOsc2.connect(g2).connect(this.motorFilter);
    this.motorFilter.connect(this.motorGain).connect(this.master!);
    this.motorOsc.start(); this.motorOsc2.start();
    // v2-only: detuned upper harmonic (slightly inharmonic ratio beats
    // against osc1/saw harmonics — the ring/PWM-ish character).
    if (P.motor.osc3Ratio !== undefined) {
      this.motorOsc3 = ctx.createOscillator();
      this.motorOsc3.type = P.motor.osc3Type ?? 'square';
      this.motorOsc3.frequency.value = P.motor.oscFrequency * P.motor.osc3Ratio + (P.motor.osc3Offset ?? 0);
      const g3 = ctx.createGain(); g3.gain.value = P.motor.osc3Gain ?? 0;
      this.motorOsc3.connect(g3).connect(this.motorFilter);
      this.motorOsc3.start();
    }
    // v2-only: faint slot hum through a lowpass, direct to master (not
    // the motor bandpass). Created here — with the engine — so there is
    // never hum at the menu; gain is driven by throttle in updateMotor.
    if (P.slotHum) {
      const humFilter = ctx.createBiquadFilter();
      humFilter.type = 'lowpass'; humFilter.frequency.value = P.slotHum.filterFrequency;
      this.slotHumGain = ctx.createGain(); this.slotHumGain.gain.value = 0;
      this.slotHumOsc = ctx.createOscillator();
      this.slotHumOsc.type = P.slotHum.type;
      this.slotHumOsc.frequency.value = P.slotHum.frequency;
      this.slotHumOsc.connect(humFilter).connect(this.slotHumGain).connect(this.master!);
      this.slotHumOsc.start();
    }
  }

  /** speedRatio 0..1, throttle 0..1 */
  updateMotor(speedRatio: number, throttle: number, running: boolean) {
    if (!this.ctx || !this.motorOsc || !this.motorOsc2 || !this.motorGain || !this.motorFilter) return;
    const t = this.ctx.currentTime;
    // Clamped before the v2 power curve (pow of a negative would be NaN);
    // callers already pass 0..1, so the v1 linear path is unchanged.
    const ratio = Math.min(1, Math.max(0, speedRatio));
    const thr = Math.min(1, Math.max(0, throttle));
    const curve = P.motor.freqCurveExponent !== undefined ? Math.pow(ratio, P.motor.freqCurveExponent) : ratio;
    const freq = P.motor.freqBase + curve * P.motor.freqSpeed + thr * P.motor.freqThrottle;
    this.motorOsc.frequency.setTargetAtTime(freq, t, 0.06);
    this.motorOsc2.frequency.setTargetAtTime(freq * P.motor.osc2Ratio + P.motor.osc2Offset, t, 0.06);
    if (this.motorOsc3 && P.motor.osc3Ratio !== undefined) {
      this.motorOsc3.frequency.setTargetAtTime(freq * P.motor.osc3Ratio + (P.motor.osc3Offset ?? 0), t, 0.06);
    }
    const filterFreq = P.motor.whineRatio !== undefined
      ? freq * P.motor.whineRatio
      : P.motor.filterBase + ratio * P.motor.filterSpeed;
    this.motorFilter.frequency.setTargetAtTime(filterFreq, t, 0.08);
    let gain = running ? P.motor.gainBase + thr * P.motor.gainThrottle + ratio * P.motor.gainSpeed : 0;
    if (P.motor.gainMax !== undefined) gain = Math.min(gain, P.motor.gainMax);
    this.motorGain.gain.setTargetAtTime(gain, t, 0.07);
    if (this.slotHumGain && P.slotHum) {
      this.slotHumGain.gain.setTargetAtTime(running ? thr * P.slotHum.gain : 0, t, 0.08);
    }
  }

  stopEngine() {
    if (!this.ctx) return;
    this.setAmbience(false);
    const t = this.ctx.currentTime;
    this.motorGain?.gain.setTargetAtTime(0, t, 0.05);
    this.skidGain?.gain.setTargetAtTime(0, t, 0.05);
    this.slotHumGain?.gain.setTargetAtTime(0, t, 0.05);
    const o1 = this.motorOsc, o2 = this.motorOsc2, o3 = this.motorOsc3, hum = this.slotHumOsc;
    setTimeout(() => {
      try { o1?.stop(); o2?.stop(); o3?.stop(); hum?.stop(); } catch { /* already stopped */ }
      // Fully silence the context when idle (no hiss at the menu).
      if (!this.motorOsc) void this.ctx?.suspend();
    }, 250);
    this.motorOsc = null; this.motorOsc2 = null; this.motorOsc3 = null;
    this.motorGain = null; this.motorFilter = null;
    this.slotHumOsc = null; this.slotHumGain = null;
  }

  private burst(dur: number, freq: number, gain: number, type: BiquadFilterType = 'bandpass') {
    if (!this.ctx || !this.master || !this.noiseBuffer) return;
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.playbackRate.value = 0.8 + Math.random() * 0.4;
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq;
    const g = ctx.createGain();
    const t = ctx.currentTime;
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(f).connect(g).connect(this.master);
    src.start(t, Math.random() * 0.3, dur + 0.05);
  }

  /** guide-pin click-clack over a track joint */
  clickClack(intensity = 0.5) {
    if (!this.ctx) return;
    const now = performance.now();
    if (now - this.lastClick < P.click.minIntervalMs) return;
    this.lastClick = now;
    const pitch = P.click.freqBase + Math.random() * P.click.freqSpread
      + (P.click.freqPerIntensity ?? 0) * Math.max(0, Math.min(1, intensity));
    this.burst(P.click.duration, pitch, P.click.gainPerIntensity * intensity + P.click.gainBase);
  }

  /** Short low thump for car-to-car contact (distinct from a deslot crash:
   *  one lowpassed burst vs the crash's layered HF bursts). */
  thump(intensity = 0.5) {
    const th = P.thump ?? { duration: 0.14, frequency: 160, gainBase: 0.18, gainPerIntensity: 0.25, type: 'lowpass' as BiquadFilterType };
    this.burst(th.duration, th.frequency, th.gainBase + th.gainPerIntensity * Math.max(0, Math.min(1, intensity)), th.type);
  }

  /** Brief filtered sweep shimmer when the player car phases through a
   *  car ahead (anti-grief pass-through). No-op in presets without a
   *  `phasing` entry (v1), keeping the revert exact. */
  phasing() {
    const ph = P.phasing;
    if (!this.ctx || !this.master || !ph) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const o = ctx.createOscillator(); o.type = ph.type;
    o.frequency.setValueAtTime(ph.frequencyFrom, t);
    o.frequency.exponentialRampToValueAtTime(ph.frequencyTo, t + ph.duration);
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = ph.frequencyFrom; f.Q.value = 2;
    f.frequency.setValueAtTime(ph.frequencyFrom, t);
    f.frequency.exponentialRampToValueAtTime(ph.frequencyTo, t + ph.duration);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(ph.gain, t + 0.04);
    g.gain.exponentialRampToValueAtTime(0.001, t + ph.duration);
    o.connect(f).connect(g).connect(this.master);
    o.start(t); o.stop(t + ph.duration + 0.05);
  }

  crash() {
    for (const b of P.crash) {
      if (b.delayMs > 0) setTimeout(() => this.burst(b.duration, b.frequency, b.gain, b.type), b.delayMs);
      else this.burst(b.duration, b.frequency, b.gain, b.type);
    }
  }

  /** Countdown tones: 3|2|1 are short identical ticks, 0 is the longer,
   *  higher GO tone. Pitches/durations come from the `beep` preset, so the
   *  frozen v1 sound is unchanged; `beep()` itself stays as-is for the
   *  lap notification. */
  countBeep(step: 3 | 2 | 1 | 0) {
    this.beep(step === 0);
  }

  beep(final: boolean) {
    if (!this.ctx || !this.master) return;
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = P.beep.type;
    o.frequency.value = final ? P.beep.finalFrequency : P.beep.frequency;
    const g = ctx.createGain();
    const t = ctx.currentTime;
    g.gain.setValueAtTime(P.beep.gain, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + (final ? P.beep.finalDuration : P.beep.duration));
    o.connect(g).connect(this.master);
    o.start(t); o.stop(t + (final ? P.beep.finalStopOffset : P.beep.stopOffset));
  }

  ui() { this.burst(P.ui.duration, P.ui.frequency, P.ui.gain); }
}

export const audio = new AudioEngine();
