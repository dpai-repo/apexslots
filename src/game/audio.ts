// Procedural "ASMR slot cars" audio (spec §6.2): electric motor whine that
// tracks throttle/speed, guide-pin click-clack over track joints, hollow
// plastic crash when a car deslots. Everything is synthesised — no assets.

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
    this.master.gain.value = this.muted ? 0 : 0.55;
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
    roomFilter.type = 'lowpass'; roomFilter.frequency.value = 220;
    this.roomGain = this.ctx.createGain(); this.roomGain.gain.value = 0;
    roomSrc.connect(roomFilter).connect(this.roomGain).connect(this.master);
    roomSrc.start();

    // Tyre skid: looped noise through a bandpass, gain driven by drift.
    const skidSrc = this.ctx.createBufferSource();
    skidSrc.buffer = this.noiseBuffer; skidSrc.loop = true;
    const skidFilter = this.ctx.createBiquadFilter();
    skidFilter.type = 'bandpass'; skidFilter.frequency.value = 1400; skidFilter.Q.value = 0.9;
    this.skidGain = this.ctx.createGain(); this.skidGain.gain.value = 0;
    skidSrc.connect(skidFilter).connect(this.skidGain).connect(this.master);
    skidSrc.start();
  }

  /** drift 0..1 — tyre-shriek level while the tail is out. */
  updateSkid(drift: number) {
    if (!this.ctx || !this.skidGain) return;
    this.skidGain.gain.setTargetAtTime(Math.min(1, Math.max(0, drift)) * 0.055, this.ctx.currentTime, 0.09);
  }

  setMuted(m: boolean) {
    this.muted = m;
    if (this.master && this.ctx) this.master.gain.setTargetAtTime(m ? 0 : 0.55, this.ctx.currentTime, 0.05);
  }

  private setAmbience(on: boolean) {
    if (this.ctx && this.roomGain) {
      this.roomGain.gain.setTargetAtTime(on ? 0.012 : 0, this.ctx.currentTime, 0.4);
    }
  }

  startEngine() {
    this.ensure();
    this.setAmbience(true);
    if (!this.ctx || this.motorOsc) return;
    const ctx = this.ctx;
    this.motorGain = ctx.createGain(); this.motorGain.gain.value = 0;
    this.motorFilter = ctx.createBiquadFilter();
    this.motorFilter.type = 'bandpass'; this.motorFilter.frequency.value = 900; this.motorFilter.Q.value = 1.2;
    this.motorOsc = ctx.createOscillator(); this.motorOsc.type = 'sawtooth'; this.motorOsc.frequency.value = 70;
    this.motorOsc2 = ctx.createOscillator(); this.motorOsc2.type = 'square'; this.motorOsc2.frequency.value = 35;
    const g2 = ctx.createGain(); g2.gain.value = 0.5;
    this.motorOsc.connect(this.motorFilter);
    this.motorOsc2.connect(g2).connect(this.motorFilter);
    this.motorFilter.connect(this.motorGain).connect(this.master!);
    this.motorOsc.start(); this.motorOsc2.start();
  }

  /** speedRatio 0..1, throttle 0..1 */
  updateMotor(speedRatio: number, throttle: number, running: boolean) {
    if (!this.ctx || !this.motorOsc || !this.motorOsc2 || !this.motorGain || !this.motorFilter) return;
    const t = this.ctx.currentTime;
    const freq = 55 + speedRatio * 320 + throttle * 40;
    this.motorOsc.frequency.setTargetAtTime(freq, t, 0.06);
    this.motorOsc2.frequency.setTargetAtTime(freq * 0.5 + 2, t, 0.06);
    this.motorFilter.frequency.setTargetAtTime(500 + speedRatio * 2400, t, 0.08);
    this.motorGain.gain.setTargetAtTime(running ? 0.015 + throttle * 0.05 + speedRatio * 0.03 : 0, t, 0.07);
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
    if (now - this.lastClick < 45) return;
    this.lastClick = now;
    this.burst(0.05, 2600 + Math.random() * 700, 0.05 * intensity + 0.015);
  }

  crash() {
    this.burst(0.32, 900, 0.3, 'lowpass');
    this.burst(0.18, 3200, 0.16);
    setTimeout(() => this.burst(0.1, 1800, 0.1), 70);
    setTimeout(() => this.burst(0.08, 2400, 0.07), 160);
  }

  beep(final: boolean) {
    if (!this.ctx || !this.master) return;
    const ctx = this.ctx;
    const o = ctx.createOscillator(); o.type = 'square';
    o.frequency.value = final ? 880 : 440;
    const g = ctx.createGain();
    const t = ctx.currentTime;
    g.gain.setValueAtTime(0.08, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + (final ? 0.5 : 0.18));
    o.connect(g).connect(this.master);
    o.start(t); o.stop(t + (final ? 0.55 : 0.2));
  }

  ui() { this.burst(0.04, 1800, 0.05); }
}

export const audio = new AudioEngine();
