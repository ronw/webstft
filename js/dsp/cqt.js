/**
 * Multi-rate octave-by-octave Constant-Q Transform (Schörkhuber & Klapuri approach).
 *
 * Features:
 * - True Constant-Q frequency resolution across octaves via sparse frequency-domain
 *   kernels on the top octave and zero-phase symmetric windowed-sinc 2x decimation
 *   for each lower octave.
 * - Arbitrary hopMs support (evaluates each octave at exact centered timestamps).
 * - Calibrated so a full-scale pure sinusoid at any CQT bin frequency reads 0.0 dB.
 * - Includes both batch (offline file) and streaming (live microphone) processors.
 */

import { getFFT, nextPowerOf2 } from './fft.js';
import { createWindow, besselI0 } from './windows.js';
import { DB_FLOOR } from './stft.js';

const EPS_AMP = 1e-8;
const LOG10_20 = 20 / Math.LN10;

/**
 * Design a symmetric odd-length lowpass FIR filter for 2x decimation.
 * Cutoff at 0.24 * fs (normalized to 0.48 of Nyquist), Kaiser window (beta = 8.5)
 * giving > 82 dB stopband attenuation and exact integer group delay (halfLen).
 */
function designDecimationFIR(numTaps = 63, cutoff = 0.24, beta = 8.5) {
  const half = (numTaps - 1) >> 1;
  const taps = new Float32Array(numTaps);
  const invI0 = 1.0 / besselI0(beta);
  let sum = 0;

  for (let i = 0; i < numTaps; i++) {
    const n = i - half;
    const sinc = n === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * n) / (Math.PI * n);
    const ratio = n / half;
    const win = besselI0(beta * Math.sqrt(Math.max(0, 1 - ratio * ratio))) * invI0;
    const val = sinc * win;
    taps[i] = val;
    sum += val;
  }

  for (let i = 0; i < numTaps; i++) {
    taps[i] /= sum;
  }
  return taps;
}

const DECIM_TAPS = designDecimationFIR(63, 0.24, 8.5);
const DECIM_HALF = (DECIM_TAPS.length - 1) >> 1;

/**
 * Zero-phase 2x decimation of a signal array using symmetric FIR filter.
 * Output sample m corresponds to input sample 2*m (exact time alignment).
 */
export function decimateBy2(signal) {
  const inLen = signal.length;
  const outLen = Math.max(1, Math.ceil(inLen / 2));
  const out = new Float32Array(outLen);
  const taps = DECIM_TAPS;
  const nTaps = taps.length;
  const half = DECIM_HALF;

  for (let m = 0; m < outLen; m++) {
    const center = m << 1;
    const start = center - half;
    let acc = 0;

    if (start >= 0 && start + nTaps <= inLen) {
      // Fast inner loop (no bounds checks)
      for (let k = 0; k < nTaps; k++) {
        acc += signal[start + k] * taps[k];
      }
    } else {
      const kMin = Math.max(0, -start);
      const kMax = Math.min(nTaps, inLen - start);
      for (let k = kMin; k < kMax; k++) {
        acc += signal[start + k] * taps[k];
      }
    }
    out[m] = acc;
  }

  return out;
}

/**
 * Resolve CQT geometry and construct sparse frequency-domain kernels for one octave.
 */
export class CQTOctaveKernel {
  constructor(sampleRate, params) {
    const fMin = Math.max(10, Math.min(sampleRate * 0.1, Number(params.cqtFMin) || 32.70319566257483));
    const binsPerOctave = Math.max(6, Math.min(96, Math.round(Number(params.binsPerOctave) || 24)));
    const requestedOctaves = Math.max(1, Math.min(11, Math.round(Number(params.cqtOctaves) || 8)));
    const maxAllowedFreq = sampleRate * 0.43;

    // Auto-clamp octaves so the highest CQT bin stays safely below anti-aliasing cutoff
    let octaves = requestedOctaves;
    while (octaves > 1 && fMin * Math.pow(2, octaves - 1 / binsPerOctave) > maxAllowedFreq) {
      octaves--;
    }

    const nBins = octaves * binsPerOctave;
    const fMax = fMin * Math.pow(2, (nBins - 1) / binsPerOctave);

    // Pre-decimate if top octave is far below Nyquist (keeps FFT size small & fast)
    let preDecimations = 0;
    let topSampleRate = sampleRate;
    while (fMax <= topSampleRate * 0.21 && topSampleRate > 2000) {
      topSampleRate *= 0.5;
      preDecimations++;
    }

    const Q = 1.0 / (Math.pow(2, 1.0 / binsPerOctave) - 1.0);
    const fTopMin = fMin * Math.pow(2, octaves - 1);
    const maxWinLen = Math.ceil((Q * topSampleRate) / fTopMin);
    const fftSize = Math.min(32768, Math.max(64, nextPowerOf2(maxWinLen)));

    const hopMs = Math.max(0.5, Math.min(1000, Number(params.hopMs) || 10));
    const hopLength = Math.max(1, Math.round((hopMs * sampleRate) / 1000));
    const hopSeconds = hopLength / sampleRate;

    this.meta = {
      sampleRate,
      topSampleRate,
      preDecimations,
      fMin,
      fMax,
      binsPerOctave,
      octaves,
      nBins,
      Q,
      fftSize,
      hopMs,
      hopLength,
      hopSeconds,
      windowType: params.windowType || 'hann',
      kaiserBeta: Number.isFinite(params.kaiserBeta) ? params.kaiserBeta : 8.6,
    };

    // Exact center frequencies of all CQT bins
    this.binFreqs = new Float32Array(nBins);
    for (let b = 0; b < nBins; b++) {
      this.binFreqs[b] = fMin * Math.pow(2, b / binsPerOctave);
    }

    // Build sparse frequency-domain conjugate kernels for the top octave
    const fft = getFFT(fftSize);
    const re = new Float64Array(fftSize);
    const im = new Float64Array(fftSize);
    const invN = 1.0 / fftSize;
    const halfN = fftSize / 2;

    this.kernels = new Array(binsPerOctave);
    const windowType = this.meta.windowType;
    const kaiserBeta = this.meta.kaiserBeta;

    for (let k = 0; k < binsPerOctave; k++) {
      const fk = fTopMin * Math.pow(2, k / binsPerOctave);
      const Nk = Math.min(fftSize, Math.max(8, Math.round((Q * topSampleRate) / fk)));
      const win = createWindow(windowType, Nk, kaiserBeta);
      const start = Math.floor((fftSize - Nk) / 2);
      const scale = 2.0 / win.coherentGain;
      const omega = (2 * Math.PI * fk) / topSampleRate;

      re.fill(0);
      im.fill(0);

      for (let n = 0; n < Nk; n++) {
        const idx = start + n;
        const phase = omega * (idx - halfN);
        const amp = win.data[n] * scale;
        re[idx] = amp * Math.cos(phase);
        im[idx] = amp * Math.sin(phase);
      }

      fft.forward(re, im);

      // Find peak magnitude for relative sparsity threshold
      let maxMag = 0;
      for (let j = 0; j < fftSize; j++) {
        const m = Math.hypot(re[j], im[j]);
        if (m > maxMag) maxMag = m;
      }
      const thresh = maxMag * 1e-4;

      const indices = [];
      const kRe = [];
      const kIm = [];
      for (let j = 0; j < fftSize; j++) {
        const m = Math.hypot(re[j], im[j]);
        if (m > thresh) {
          indices.push(j);
          // Conjugate divided by N for Parseval inner product
          kRe.push(re[j] * invN);
          kIm.push(-im[j] * invN);
        }
      }

      this.kernels[k] = {
        indices: new Int32Array(indices),
        re: new Float32Array(kRe),
        im: new Float32Array(kIm),
      };
    }

    this.fft = fft;
    this.fftRe = new Float32Array(fftSize);
    this.fftIm = new Float32Array(fftSize);
  }

  /**
   * Project an already-FFT'd frame (fftRe, fftIm) onto the octave's `binsPerOctave` CQT bins
   * and write dB magnitudes into `outDb[outOffset .. outOffset + binsPerOctave - 1]`.
   */
  projectOctaveDb(fftRe, fftIm, outDb, outOffset) {
    const kernels = this.kernels;
    const bpo = kernels.length;

    for (let k = 0; k < bpo; k++) {
      const { indices, re, im } = kernels[k];
      let sumRe = 0;
      let sumIm = 0;
      for (let i = 0; i < indices.length; i++) {
        const j = indices[i];
        const xr = fftRe[j];
        const xi = fftIm[j];
        const kr = re[i];
        const ki = im[i];
        sumRe += xr * kr - xi * ki;
        sumIm += xr * ki + xi * kr;
      }
      const mag = Math.hypot(sumRe, sumIm);
      outDb[outOffset + k] = Math.max(DB_FLOOR, LOG10_20 * Math.log(mag + EPS_AMP));
    }
  }
}

/**
 * Compute multi-rate Constant-Q spectrogram (in dB) for a single channel (full signal or windowed slice).
 * @param {Float32Array} signal
 * @param {number} sampleRate
 * @param {object} params
 * @param {(progress: number) => void} [onProgress]
 * @param {{ frameStart: number, frameCount: number, sliceStartSample: number }} [sliceRange]
 */
export function computeCQT(signal, sampleRate, params, onProgress, sliceRange = null) {
  const kernel = new CQTOctaveKernel(sampleRate, params);
  const {
    octaves,
    binsPerOctave,
    nBins,
    fftSize,
    hopLength,
    hopSeconds,
    preDecimations,
    topSampleRate,
  } = kernel.meta;

  const frameStart = sliceRange ? sliceRange.frameStart : 0;
  const nFrames = sliceRange
    ? sliceRange.frameCount
    : Math.max(1, Math.floor((signal.length - 1) / hopLength) + 1);
  const sliceStartSec = sliceRange ? sliceRange.sliceStartSample / sampleRate : 0;

  const data = new Float32Array(nFrames * nBins);
  const fft = kernel.fft;
  const re = kernel.fftRe;
  const im = kernel.fftIm;
  const halfN = fftSize >> 1;

  // Apply any pre-decimations to reach topSampleRate
  let octSignal = signal;
  for (let p = 0; p < preDecimations; p++) {
    octSignal = decimateBy2(octSignal);
  }

  // Process octaves from highest (o = 0) down to lowest (o = octaves - 1)
  let octSr = topSampleRate;
  for (let o = 0; o < octaves; o++) {
    const binBase = (octaves - 1 - o) * binsPerOctave;
    const sigLen = octSignal.length;

    const sliceOctOffset = Math.round(sliceStartSec * octSr);
    for (let m = 0; m < nFrames; m++) {
      const centerSample = Math.round((frameStart + m) * hopSeconds * octSr) - sliceOctOffset;
      const start = centerSample - halfN;

      re.fill(0);
      im.fill(0);

      const nStart = Math.max(0, -start);
      const nEnd = Math.min(fftSize, sigLen - start);
      for (let n = nStart; n < nEnd; n++) {
        re[n] = octSignal[start + n];
      }

      fft.forward(re, im);
      kernel.projectOctaveDb(re, im, data, m * nBins + binBase);
    }

    if (onProgress) {
      onProgress((o + 1) / octaves);
    }

    if (o < octaves - 1) {
      octSignal = decimateBy2(octSignal);
      octSr *= 0.5;
    }
  }

  return {
    data,
    nFrames,
    nBins,
    meta: kernel.meta,
    binFreqs: kernel.binFreqs,
  };
}

/**
 * Streaming 2x FIR decimator stage for live microphone CQT.
 */
class StreamingDecimator2x {
  constructor() {
    this.taps = DECIM_TAPS;
    this.nTaps = DECIM_TAPS.length;
    this.delay = new Float32Array(this.nTaps);
    this.pos = 0;
    this.phase = 0;
  }

  /**
   * Push one sample. Returns { ready: boolean, value: number } (ready every 2 samples).
   */
  push(sample) {
    this.delay[this.pos] = sample;
    this.pos = (this.pos + 1) % this.nTaps;
    this.phase ^= 1;
    if (this.phase !== 0) return null;

    // Convolve delay line (newest sample at pos - 1)
    let acc = 0;
    let idx = this.pos;
    const delay = this.delay;
    const taps = this.taps;
    const nTaps = this.nTaps;
    for (let k = 0; k < nTaps; k++) {
      acc += delay[idx] * taps[k];
      idx++;
      if (idx === nTaps) idx = 0;
    }
    return acc;
  }
}

/**
 * Streaming multi-rate CQT processor for real-time microphone visualization.
 */
export class StreamingCQTProcessor {
  constructor(sampleRate, params) {
    this.kernel = new CQTOctaveKernel(sampleRate, params);
    const { octaves, preDecimations, fftSize, hopLength, nBins } = this.kernel.meta;

    this.octaves = octaves;
    this.preDecimations = preDecimations;
    this.fftSize = fftSize;
    this.hopLength = hopLength;
    this.nBins = nBins;
    this.binsPerOctave = this.kernel.meta.binsPerOctave;

    // Pre-decimators before octave 0
    this.preDecims = Array.from({ length: preDecimations }, () => new StreamingDecimator2x());

    // Per-octave ring buffer + decimator to next lower octave
    this.rings = Array.from({ length: octaves }, () => new Float32Array(fftSize));
    this.ringPos = new Int32Array(octaves);
    this.octDecims = Array.from({ length: Math.max(0, octaves - 1) }, () => new StreamingDecimator2x());

    this.samplesSinceHop = 0;
  }

  /**
   * Push a chunk of PCM samples and invoke `onFrame(frameDb)` for each completed hop.
   * @param {Float32Array} samples
   * @param {(frameDb: Float32Array) => void} onFrame
   */
  pushSamples(samples, onFrame) {
    const preDecims = this.preDecims;
    const octDecims = this.octDecims;
    const rings = this.rings;
    const ringPos = this.ringPos;
    const octaves = this.octaves;
    const fftSize = this.fftSize;
    const hopLength = this.hopLength;

    for (let i = 0; i < samples.length; i++) {
      let val = samples[i];

      // Cascade pre-decimators
      let active = true;
      for (let p = 0; p < preDecims.length; p++) {
        const dec = preDecims[p].push(val);
        if (dec === null) {
          active = false;
          break;
        }
        val = dec;
      }

      // Cascade octave ring buffers and inter-octave decimators
      if (active) {
        for (let o = 0; o < octaves; o++) {
          const ring = rings[o];
          const pos = ringPos[o];
          ring[pos] = val;
          ringPos[o] = pos + 1 === fftSize ? 0 : pos + 1;

          if (o < octaves - 1) {
            const dec = octDecims[o].push(val);
            if (dec === null) break;
            val = dec;
          }
        }
      }

      this.samplesSinceHop++;
      if (this.samplesSinceHop >= hopLength) {
        this.samplesSinceHop -= hopLength;
        const frameDb = this._computeCurrentFrame();
        onFrame(frameDb);
      }
    }
  }

  _computeCurrentFrame() {
    const outDb = new Float32Array(this.nBins);
    const fft = this.kernel.fft;
    const re = this.kernel.fftRe;
    const im = this.kernel.fftIm;
    const fftSize = this.fftSize;
    const octaves = this.octaves;
    const bpo = this.binsPerOctave;

    for (let o = 0; o < octaves; o++) {
      const ring = this.rings[o];
      let idx = this.ringPos[o]; // oldest sample in ring
      for (let n = 0; n < fftSize; n++) {
        re[n] = ring[idx];
        im[n] = 0;
        idx++;
        if (idx === fftSize) idx = 0;
      }
      fft.forward(re, im);
      const binBase = (octaves - 1 - o) * bpo;
      this.kernel.projectOctaveDb(re, im, outDb, binBase);
    }

    return outDb;
  }
}
