/**
 * Synthetic Stereo Mid/Side & Calibration Test Signal Generator.
 * Allows instant offline testing of Linear/Log/Mel/CQT transforms and
 * Mid (L+R)/2 vs Side (L-R)/2 separation.
 */

export const TEST_SIGNALS = [
  { id: 'ms-demo', label: 'Stereo M/S Showcase (12s)' },
  { id: 'harmonic-cqt', label: 'Musical Chord & Octaves (10s)' },
  { id: 'calibration', label: '0 dBFS Calibration Tones (8s)' },
];

/**
 * Create a synthetic AudioBuffer for the requested test signal ID.
 * @param {AudioContext} ctx
 * @param {string} id
 * @returns {{ buffer: AudioBuffer, label: string }}
 */
export function generateTestSignal(ctx, id = 'ms-demo') {
  const sr = ctx.sampleRate;

  if (id === 'calibration') {
    const duration = 8;
    const len = Math.round(sr * duration);
    const buffer = ctx.createBuffer(2, len, sr);
    const L = buffer.getChannelData(0);
    const R = buffer.getChannelData(1);

    // 0-2s: 1 kHz pure sine in Mid only (L=R -> Mid=0 dBFS, Side=-inf)
    // 2-4s: 440 Hz pure sine in Side only (L=-R -> Mid=-inf, Side=0 dBFS)
    // 4-6s: 250 Hz Mid + 2000 Hz Side simultaneously
    // 6-8s: Unit impulse clicks every 0.5s (Mid) + 4000 Hz tone (Side)
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      let mid = 0;
      let side = 0;

      if (t < 2.0) {
        mid = Math.sin(2 * Math.PI * 1000 * t);
      } else if (t < 4.0) {
        side = Math.sin(2 * Math.PI * 440 * t);
      } else if (t < 6.0) {
        mid = 0.5 * Math.sin(2 * Math.PI * 250 * t);
        side = 0.5 * Math.sin(2 * Math.PI * 2000 * t);
      } else {
        const local = (t - 6.0) % 0.5;
        if (local < 1.5 / sr) mid = 0.9;
        side = 0.35 * Math.sin(2 * Math.PI * 4000 * t);
      }

      L[i] = mid + side;
      R[i] = mid - side;
    }

    return { buffer, label: 'Calibration Tones (M/S)' };
  }

  if (id === 'harmonic-cqt') {
    const duration = 10;
    const len = Math.round(sr * duration);
    const buffer = ctx.createBuffer(2, len, sr);
    const L = buffer.getChannelData(0);
    const R = buffer.getChannelData(1);

    // Rich musical progression: C2 (65.41 Hz) -> G2 -> A2 -> F2 bass in Mid,
    // C4-E4-G4-B4 arpeggio with stereo shimmer in Side
    const bassNotes = [65.406, 97.999, 110.0, 87.307]; // C2, G2, A2, F2
    const arpNotes = [261.63, 329.63, 392.0, 493.88, 523.25, 659.25, 783.99, 1046.5];

    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const bar = Math.min(3, Math.floor(t / 2.5));
      const fBass = bassNotes[bar];
      const barT = t - bar * 2.5;
      const envBass = Math.min(1, barT * 20) * Math.exp(-barT * 0.6);

      // Mid: harmonic bass + octave stack
      let mid = 0;
      for (let h = 1; h <= 6; h++) {
        mid += (0.28 / h) * Math.sin(2 * Math.PI * fBass * h * t);
      }
      mid *= envBass;

      // Side: crisp musical arpeggio notes panning across stereo width
      const stepIdx = Math.floor(t / 0.3125);
      const stepT = t - stepIdx * 0.3125;
      const fArp = arpNotes[stepIdx % arpNotes.length];
      const envArp = Math.min(1, stepT * 80) * Math.exp(-stepT * 5.0);
      const side =
        envArp *
        (0.28 * Math.sin(2 * Math.PI * fArp * t) +
          0.14 * Math.sin(2 * Math.PI * fArp * 2 * t) +
          0.07 * Math.sin(2 * Math.PI * fArp * 3 * t));

      L[i] = mid + side;
      R[i] = mid - side;
    }

    return { buffer, label: 'Musical Chord & Octaves (M/S)' };
  }

  // Default: 'ms-demo' — clear visual separation between Mid and Side
  const duration = 12;
  const len = Math.round(sr * duration);
  const buffer = ctx.createBuffer(2, len, sr);
  const L = buffer.getChannelData(0);
  const R = buffer.getChannelData(1);

  const f0 = 80;
  const f1 = Math.min(14000, sr * 0.38);
  const k = Math.log(f1 / f0) / duration;

  for (let i = 0; i < len; i++) {
    const t = i / sr;

    // Mid: smooth logarithmic frequency sweep + fundamental harmonic drone at 220 Hz (A3)
    const sweepPhase = (2 * Math.PI * f0 * (Math.exp(k * t) - 1)) / k;
    const sweep = 0.38 * Math.sin(sweepPhase);
    const drone =
      0.16 * Math.sin(2 * Math.PI * 220 * t) +
      0.09 * Math.sin(2 * Math.PI * 440 * t) +
      0.05 * Math.sin(2 * Math.PI * 880 * t);
    const fade = Math.min(1, t / 0.15) * Math.min(1, (duration - t) / 0.15);
    const mid = (sweep + drone) * fade;

    // Side: frequency-modulated vibrato tone around 1200 Hz + rhythmic stereo pulses every 1.0s
    const fmPhase = 2 * Math.PI * 1200 * t + 35 * Math.sin(2 * Math.PI * 3.5 * t);
    const vibrato = 0.22 * Math.sin(fmPhase);
    const pulseT = t % 1.0;
    const pulseEnv = Math.exp(-pulseT * 18);
    const pulse =
      pulseEnv *
      (0.24 * Math.sin(2 * Math.PI * 3200 * t) + 0.12 * Math.sin(2 * Math.PI * 6400 * t));
    const side = (vibrato + pulse) * fade;

    L[i] = mid + side;
    R[i] = mid - side;
  }

  return { buffer, label: 'Stereo M/S Showcase' };
}
