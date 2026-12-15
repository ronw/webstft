/**
 * Auditory Filterbank construction and projection (Mel, ERB, Bark).
 * Supports:
 * - Slaney Mel (librosa default, piecewise linear/log with area normalization)
 * - HTK Mel (2595 * log10(1 + f / 700) with unit-peak triangular filters)
 * - ERB-rate (Glasberg & Moore 1990: 21.4 * log10(1 + 0.00437 * f), area normalized)
 * - Bark (Traunmüller 1990: 26.81 * f / (1960 + f) - 0.53, area normalized)
 */

import { DB_FLOOR } from './stft.js';

const EPS_POW = 1e-16;
const LOG10_10 = 10 / Math.LN10;

// Slaney constants (matching librosa / Auditory Toolbox)
const SLANEY_F_MIN = 0.0;
const SLANEY_F_SP = 200.0 / 3.0;
const SLANEY_MIN_LOG_HZ = 1000.0;
const SLANEY_MIN_LOG_MEL = (SLANEY_MIN_LOG_HZ - SLANEY_F_MIN) / SLANEY_F_SP;
const SLANEY_LOGSTEP = Math.log(6.4) / 27.0;

const VALID_SCALES = new Set(['slaney', 'htk', 'erb', 'bark']);

export function hzToMel(hz, scale = 'slaney') {
  if (scale === 'htk') {
    return 2595.0 * Math.log10(1.0 + hz / 700.0);
  }
  if (scale === 'erb') {
    return 21.4 * Math.log10(1.0 + 0.00437 * hz);
  }
  if (scale === 'bark') {
    return (26.81 * hz) / (1960.0 + hz) - 0.53;
  }
  if (hz >= SLANEY_MIN_LOG_HZ) {
    return SLANEY_MIN_LOG_MEL + Math.log(hz / SLANEY_MIN_LOG_HZ) / SLANEY_LOGSTEP;
  }
  return (hz - SLANEY_F_MIN) / SLANEY_F_SP;
}

export function melToHz(mel, scale = 'slaney') {
  if (scale === 'htk') {
    return 700.0 * (Math.pow(10.0, mel / 2595.0) - 1.0);
  }
  if (scale === 'erb') {
    return (Math.pow(10.0, mel / 21.4) - 1.0) / 0.00437;
  }
  if (scale === 'bark') {
    const z = mel + 0.53;
    return (1960.0 * z) / Math.max(1e-6, 26.81 - z);
  }
  if (mel >= SLANEY_MIN_LOG_MEL) {
    return SLANEY_MIN_LOG_HZ * Math.exp(SLANEY_LOGSTEP * (mel - SLANEY_MIN_LOG_MEL));
  }
  return SLANEY_F_MIN + SLANEY_F_SP * mel;
}

/**
 * Sparse Mel Filterbank for fast frame projection.
 */
export class MelFilterbank {
  /**
   * @param {number} sampleRate
   * @param {number} fftSize
   * @param {object} options
   * @param {number} [options.nMels=128]
   * @param {number} [options.fMin=0]
   * @param {number} [options.fMax] Defaults to sampleRate / 2
   * @param {'slaney'|'htk'} [options.melScale='slaney']
   */
  constructor(sampleRate, fftSize, options = {}) {
    const nyquist = sampleRate / 2;
    const nMels = Math.max(8, Math.min(512, Math.round(Number(options.nMels) || 128)));
    const fMin = Math.max(0, Math.min(nyquist * 0.9, Number(options.fMin) || 0));
    const fMax = Math.max(
      fMin + 10,
      Math.min(nyquist, Number(options.fMax) > 0 ? Number(options.fMax) : nyquist)
    );
    const melScale = VALID_SCALES.has(options.melScale) ? options.melScale : 'slaney';

    this.sampleRate = sampleRate;
    this.fftSize = fftSize;
    this.nBins = (fftSize >> 1) + 1;
    this.nMels = nMels;
    this.fMin = fMin;
    this.fMax = fMax;
    this.melScale = melScale;

    const melMin = hzToMel(fMin, melScale);
    const melMax = hzToMel(fMax, melScale);

    // nMels + 2 mel edge points
    const edgeHz = new Float64Array(nMels + 2);
    for (let i = 0; i < nMels + 2; i++) {
      const m = melMin + ((melMax - melMin) * i) / (nMels + 1);
      edgeHz[i] = melToHz(m, melScale);
    }

    this.binFreqs = new Float32Array(nMels);
    for (let m = 0; m < nMels; m++) {
      this.binFreqs[m] = edgeHz[m + 1];
    }

    const df = sampleRate / fftSize;
    this.filters = new Array(nMels);

    for (let m = 0; m < nMels; m++) {
      const fLeft = edgeHz[m];
      const fCenter = edgeHz[m + 1];
      const fRight = edgeHz[m + 2];

      const kStart = Math.max(0, Math.floor(fLeft / df));
      const kEnd = Math.min(this.nBins - 1, Math.ceil(fRight / df));

      const indices = [];
      const weights = [];
      let weightSum = 0;

      for (let k = kStart; k <= kEnd; k++) {
        const fk = k * df;
        let w = 0;
        if (fk > fLeft && fk <= fCenter && fCenter > fLeft) {
          w = (fk - fLeft) / (fCenter - fLeft);
        } else if (fk > fCenter && fk < fRight && fRight > fCenter) {
          w = (fRight - fk) / (fRight - fCenter);
        }
        if (w > 0) {
          indices.push(k);
          weights.push(w);
          weightSum += w;
        }
      }

      // If FFT bin spacing is coarser than a very narrow low-freq Mel band,
      // linearly interpolate between the two nearest FFT bins so the band is never dead.
      if (indices.length === 0) {
        const exactK = fCenter / df;
        const k0 = Math.max(0, Math.min(this.nBins - 1, Math.floor(exactK)));
        const k1 = Math.min(this.nBins - 1, k0 + 1);
        const frac = exactK - k0;
        if (k0 === k1) {
          indices.push(k0);
          weights.push(1.0);
          weightSum = 1.0;
        } else {
          indices.push(k0, k1);
          weights.push(1 - frac, frac);
          weightSum = 1.0;
        }
      }

      // Area normalization for Slaney, ERB, and Bark (so constant PSD white noise
      // produces flat dB across bands while staying in the [-100, 0] dB range).
      // HTK preserves unit-peak triangular filters (weight peak = 1.0).
      if (melScale !== 'htk' && weightSum > 0) {
        const invSum = 1.0 / weightSum;
        for (let i = 0; i < weights.length; i++) {
          weights[i] *= invSum;
        }
      }

      this.filters[m] = {
        indices: new Int32Array(indices),
        weights: new Float32Array(weights),
      };
    }
  }

  /**
   * Project single-sided STFT linear amplitudes onto the Mel filterbank (power domain)
   * and convert to dB.
   * @param {Float32Array} stftAmp Length >= nBins
   * @param {Float32Array} outDb Output buffer of length >= nMels
   * @param {number} [outOffset=0]
   */
  applyAmplitudeToDb(stftAmp, outDb, outOffset = 0) {
    const filters = this.filters;
    const nMels = this.nMels;

    for (let m = 0; m < nMels; m++) {
      const { indices, weights } = filters[m];
      let energy = 0;
      for (let i = 0; i < indices.length; i++) {
        const a = stftAmp[indices[i]];
        energy += weights[i] * a * a;
      }
      outDb[outOffset + m] = Math.max(DB_FLOOR, LOG10_10 * Math.log(energy + EPS_POW));
    }
  }
}
