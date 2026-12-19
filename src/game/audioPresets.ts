// Versioned audio parameter presets (Phase 0 freeze of the original
// procedural audio; Phase 5 should add a tuned `v2` here and flip
// ACTIVE_AUDIO_PRESET, not edit `v1`).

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
  };
  click: {
    minIntervalMs: number;
    duration: number;
    freqBase: number;
    freqSpread: number;
    gainPerIntensity: number;
    gainBase: number;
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
  },
};

export type AudioPresetName = keyof typeof AUDIO_PRESETS;

export const ACTIVE_AUDIO_PRESET: AudioPresetName = 'v1';
