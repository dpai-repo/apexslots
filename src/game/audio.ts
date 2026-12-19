// Procedural "ASMR slot cars" audio (spec §6.2): electric motor whine that
// tracks throttle/speed, guide-pin click-clack over track joints, hollow
// plastic crash when a car deslots. Everything is synthesised — no assets.
// Tunable parameters live in audioPresets.ts (`v1` is the frozen original).

import { ACTIVE_AUDIO_PRESET, AUDIO_PRESETS } from './audioPresets.js';

const P = AUDIO_PRESETS[ACTIVE_AUDIO_PRESET];

class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private motorOsc: OscillatorNode | null = null;
  private motorOsc2: OscillatorNode | null = null;
  private motorGain: GainNode | null = null;
  private motorFilter: BiquadFilterNode | null = null;
  private skidGain: GainNode | null = null;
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
    this.skidGain = this.ctx.createGain(); this.skidGain.gain.value = 0;
    skidSrc.connect(skidFilter).connect(this.skidGain).connect(this.master);
    skidSrc.start();
  }

  /** drift 0..1 — tyre-shriek level while the tail is out. */
  updateSkid(drift: number) {
    if (!this.ctx || !this.skidGain) return;
    this.skidGain.gain.setTargetAtTime(Math.min(1, Math.max(0, drift)) * P.skid.maxGain, this.ctx.currentTime, 0.09);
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
  }

  /** speedRatio 0..1, throttle 0..1 */
  updateMotor(speedRatio: number, throttle: number, running: boolean) {
    if (!this.ctx || !this.motorOsc || !this.motorOsc2 || !this.motorGain || !this.motorFilter) return;
    const t = this.ctx.currentTime;
    const freq = P.motor.freqBase + speedRatio * P.motor.freqSpeed + throttle * P.motor.freqThrottle;
    this.motorOsc.frequency.setTargetAtTime(freq, t, 0.06);
    this.motorOsc2.frequency.setTargetAtTime(freq * P.motor.osc2Ratio + P.motor.osc2Offset, t, 0.06);
    this.motorFilter.frequency.setTargetAtTime(P.motor.filterBase + speedRatio * P.motor.filterSpeed, t, 0.08);
    this.motorGain.gain.setTargetAtTime(running ? P.motor.gainBase + throttle * P.motor.gainThrottle + speedRatio * P.motor.gainSpeed : 0, t, 0.07);
  }

  stopEngine() {
    if (!this.ctx) return;
    this.setAmbience(false);
    const t = this.ctx.currentTime;
    this.motorGain?.gain.setTargetAtTime(0, t, 0.05);
    this.skidGain?.gain.setTargetAtTime(0, t, 0.05);
    const o1 = this.motorOsc, o2 = this.motorOsc2;
    setTimeout(() => {
      try { o1?.stop(); o2?.stop(); } catch { /* already stopped */ }
      // Fully silence the context when idle (no hiss at the menu).
      if (!this.motorOsc) void this.ctx?.suspend();
    }, 250);
    this.motorOsc = null; this.motorOsc2 = null; this.motorGain = null; this.motorFilter = null;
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
    this.burst(P.click.duration, P.click.freqBase + Math.random() * P.click.freqSpread, P.click.gainPerIntensity * intensity + P.click.gainBase);
  }

  /** Short low thump for car-to-car contact (distinct from a deslot crash;
   *  final sound design lands in the audio refinement pass). */
  thump(intensity = 0.5) {
    this.burst(0.14, 160, 0.18 + 0.25 * Math.max(0, Math.min(1, intensity)), 'lowpass');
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
