// Versioned audio parameter presets (Phase 0 freeze of the original
// procedural audio; Phase 5 added the tuned `v2` here and flipped
// ACTIVE_AUDIO_PRESET — `v1` is kept verbatim as the instant revert).
// Fields marked v2-only are optional: when absent, audio.ts takes the
// legacy v1 path (linear freq curve, no osc3/slot hum/phasing sweep), so
// flipping ACTIVE_AUDIO_PRESET alone is a complete A/B switch.

export interface AudioBurstPreset {
  duration: number;
  frequency: number;
  gain: number;
  type?: BiquadFilterType;
  delayMs: number;
}

export interface AudioPreset {
  masterGain: number;
  roomTone: {
    filterFrequency: number;
    /** Gain while a race is running (gated off otherwise). */
    gain: number;
  };
  skid: {
    filterFrequency: number;
    filterQ: number;
    /** Peak gain at drift = 1. */
    maxGain: number;
    /** v2-only: bandpass centre rises by this many Hz from drift 0→1. */
    freqDrift?: number;
  };
  motor: {
    filterFrequency: number;
    filterQ: number;
    oscFrequency: number;
    osc2Frequency: number;
    osc2Gain: number;
    freqBase: number;
    freqSpeed: number;
    freqThrottle: number;
    osc2Ratio: number;
    osc2Offset: number;
    filterBase: number;
    filterSpeed: number;
    gainBase: number;
    gainThrottle: number;
    gainSpeed: number;
    /** v2-only: speedRatio^this in the freq curve (exponential rise);
     *  absent = linear (v1). */
    freqCurveExponent?: number;
    /** v2-only: whine bandpass tracks motor freq × this ratio (RPM);
     *  absent = legacy filterBase + speedRatio × filterSpeed (v1). */
    whineRatio?: number;
    /** v2-only: hard cap on motor gain (gain staging). */
    gainMax?: number;
    /** v2-only: detuned upper harmonic osc (ring/PWM-ish beating). */
    osc3Type?: OscillatorType;
    osc3Ratio?: number;
    osc3Offset?: number;
    osc3Gain?: number;
  };
  /** v2-only: faint slot/guide hum, gain scaled by throttle; created only
   *  with the engine (never at the menu). Absent in v1. */
  slotHum?: {
    frequency: number;
    type: OscillatorType;
    filterFrequency: number;
    /** Gain at throttle = 1. */
    gain: number;
  };
  click: {
    minIntervalMs: number;
    duration: number;
    freqBase: number;
    freqSpread: number;
    gainPerIntensity: number;
    gainBase: number;
    /** v2-only: click pitch also rises with intensity. */
    freqPerIntensity?: number;
  };
  /** Car-to-car contact thump (Phase 1; tuned in Phase 5). Present in v1
   *  with the original hardcoded values. */
  thump?: {
    duration: number;
    frequency: number;
    gainBase: number;
    gainPerIntensity: number;
    type: BiquadFilterType;
  };
  /** v2-only: brief filtered sweep when the player car phases through a
   *  car ahead. Absent in v1 (no phasing sound, as before Phase 5). */
  phasing?: {
    duration: number;
    frequencyFrom: number;
    frequencyTo: number;
    gain: number;
    type: OscillatorType;
  };
  crash: AudioBurstPreset[];
  beep: {
    type: OscillatorType;
    frequency: number;
    finalFrequency: number;
    gain: number;
    duration: number;
    finalDuration: number;
    stopOffset: number;
    finalStopOffset: number;
  };
  ui: {
    duration: number;
    frequency: number;
    gain: number;
  };
}

export const AUDIO_PRESETS: Record<string, AudioPreset> = {
  // Exact snapshot of the pre-Phase-0 hardcoded values in audio.ts.
  v1: {
    masterGain: 0.55,
    roomTone: {
      filterFrequency: 220,
      gain: 0.012,
    },
    skid: {
      filterFrequency: 1400,
      filterQ: 0.9,
      maxGain: 0.055,
    },
    motor: {
      filterFrequency: 900,
      filterQ: 1.2,
      oscFrequency: 70,
      osc2Frequency: 35,
      osc2Gain: 0.5,
      freqBase: 55,
      freqSpeed: 320,
      freqThrottle: 40,
      osc2Ratio: 0.5,
      osc2Offset: 2,
      filterBase: 500,
      filterSpeed: 2400,
      gainBase: 0.015,
      gainThrottle: 0.05,
      gainSpeed: 0.03,
    },
    click: {
      minIntervalMs: 45,
      duration: 0.05,
      freqBase: 2600,
      freqSpread: 700,
      gainPerIntensity: 0.05,
      gainBase: 0.015,
    },
    crash: [
      { duration: 0.32, frequency: 900, gain: 0.3, type: 'lowpass', delayMs: 0 },
      { duration: 0.18, frequency: 3200, gain: 0.16, delayMs: 0 },
      { duration: 0.1, frequency: 1800, gain: 0.1, delayMs: 70 },
      { duration: 0.08, frequency: 2400, gain: 0.07, delayMs: 160 },
    ],
    beep: {
      type: 'square',
      frequency: 440,
      finalFrequency: 880,
      gain: 0.08,
      duration: 0.18,
      finalDuration: 0.5,
      stopOffset: 0.2,
      finalStopOffset: 0.55,
    },
    ui: {
      duration: 0.04,
      frequency: 1800,
      gain: 0.05,
    },
    // Phase 1 hardcoded values, moved here verbatim in Phase 5.
    thump: {
      duration: 0.14,
      frequency: 160,
      gainBase: 0.18,
      gainPerIntensity: 0.25,
      type: 'lowpass',
    },
  },

  // Phase 5 tuning against v1. Motor peak gain 0.012+0.028+0.018 = 0.058
  // (capped 0.06) sits below the skid peak 0.065, so full throttle no
  // longer drowns the skid; the whine bandpass tracks RPM via the motor
  // freq itself; freq rises exponentially (pow 1.4) toward top speed.
  // Crash/beep/ui are unchanged from v1.
  v2: {
    masterGain: 0.5,
    roomTone: {
      filterFrequency: 180,
      gain: 0.009,
    },
    skid: {
      filterFrequency: 1000,
      filterQ: 1.2,
      maxGain: 0.065,
      freqDrift: 1400,
    },
    motor: {
      filterFrequency: 600,
      filterQ: 1.6,
      oscFrequency: 48,
      osc2Frequency: 26,
      osc2Gain: 0.35,
      freqBase: 45,
      freqSpeed: 380,
      freqThrottle: 55,
      freqCurveExponent: 1.4,
      osc2Ratio: 0.5,
      osc2Offset: 2,
      osc3Type: 'square',
      osc3Ratio: 2.02,
      osc3Offset: 3,
      osc3Gain: 0.13,
      whineRatio: 7,
      filterBase: 400,
      filterSpeed: 3000,
      gainBase: 0.012,
      gainThrottle: 0.028,
      gainSpeed: 0.018,
      gainMax: 0.06,
    },
    slotHum: {
      frequency: 100,
      type: 'sawtooth',
      filterFrequency: 280,
      gain: 0.01,
    },
    click: {
      minIntervalMs: 35,
      duration: 0.045,
      freqBase: 2300,
      freqSpread: 800,
      gainPerIntensity: 0.055,
      gainBase: 0.012,
      freqPerIntensity: 600,
    },
    crash: [
      { duration: 0.32, frequency: 900, gain: 0.3, type: 'lowpass', delayMs: 0 },
      { duration: 0.18, frequency: 3200, gain: 0.16, delayMs: 0 },
      { duration: 0.1, frequency: 1800, gain: 0.1, delayMs: 70 },
      { duration: 0.08, frequency: 2400, gain: 0.07, delayMs: 160 },
    ],
    beep: {
      type: 'square',
      frequency: 440,
      finalFrequency: 880,
      gain: 0.08,
      duration: 0.18,
      finalDuration: 0.5,
      stopOffset: 0.2,
      finalStopOffset: 0.55,
    },
    ui: {
      duration: 0.04,
      frequency: 1800,
      gain: 0.05,
    },
    // Shorter/lower than v1 and well below the crash bursts — reads as a
    // body contact, not a deslot.
    thump: {
      duration: 0.11,
      frequency: 140,
      gainBase: 0.14,
      gainPerIntensity: 0.3,
      type: 'lowpass',
    },
    phasing: {
      duration: 0.38,
      frequencyFrom: 900,
      frequencyTo: 2600,
      gain: 0.045,
      type: 'sine',
    },
  },
};

export type AudioPresetName = keyof typeof AUDIO_PRESETS;

export const ACTIVE_AUDIO_PRESET: AudioPresetName = 'v2';
