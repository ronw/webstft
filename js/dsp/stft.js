/**
 * Centered Short-Time Fourier Transform (STFT) engine.
 * Supports batch computation and streaming frame-by-frame computation.
 *
 * Calibration: single-sided amplitude spectrum normalized by window coherent gain,
 * so a full-scale (peak = 1.0) pure sinusoid reads 0.0 dB.
 */

import { getFFT, nextPowerOf2 } from './fft.js';
import { createWindow } from './windows.js';

export const DB_FLOOR = -160.0;
const EPS_AMP = 1e-8;
const LOG10_20 = 20 / Math.LN10;

/**
 * Derive STFT dimensions from user parameters in milliseconds.
 */
export function resolveSTFTParams(sampleRate, params) {
  const windowMs = Math.max(1, Math.min(2000, Number(params.windowMs) || 40));
  const hopMs = Math.max(0.25, Math.min(1000, Number(params.hopMs) || 10));
  const zeroPadFactor = Math.max(1, Math.min(8, Number(params.zeroPadFactor) || 1));

  const winLength = Math.max(8, Math.round((windowMs * sampleRate) / 1000));
  const hopLength = Math.max(1, Math.round((hopMs * sampleRate) / 1000));
  const baseFft = nextPowerOf2(winLength);
  const fftSize = Math.min(65536, baseFft * zeroPadFactor);
  const nBins = (fftSize >> 1) + 1;

  return {
    sampleRate,
    windowMs,
    hopMs,
    winLength,
    hopLength,
    fftSize,
    nBins,
    hopSeconds: hopLength / sampleRate,
    windowType: params.windowType || 'hann',
    kaiserBeta: Number.isFinite(params.kaiserBeta) ? params.kaiserBeta : 8.6,
  };
}

/**
 * Reusable single-frame STFT processor (zero allocations per frame).
 */
export class STFTFrameProcessor {
  constructor(sampleRate, params) {
    this.meta = resolveSTFTParams(sampleRate, params);
    const { winLength, fftSize, nBins, windowType, kaiserBeta } = this.meta;

    const win = createWindow(windowType, winLength, kaiserBeta);
    this.window = win.data;
    this.coherentGain = win.coherentGain;
    this.enbw = win.enbw;
    this.invCG = 1.0 / win.coherentGain;
    this.twoInvCG = 2.0 / win.coherentGain;

    this.fft = getFFT(fftSize);
    this.re = new Float32Array(fftSize);
    this.im = new Float32Array(fftSize);
    this.nBins = nBins;
    this.winLength = winLength;
    this.halfWin = Math.floor(winLength / 2);
  }

  /**
   * Compute single-sided linear amplitudes for a frame centered at `centerSample` in `signal`.
   * Out-of-bounds indices are zero-padded.
   * @param {Float32Array} signal
   * @param {number} centerSample
   * @param {Float32Array} outAmp Output buffer of length nBins
   */
  computeFrameAmplitude(signal, centerSample, outAmp) {
    const re = this.re;
    const im = this.im;
    const win = this.window;
    const winLength = this.winLength;
    const sigLen = signal.length;
    const start = centerSample - this.halfWin;

    re.fill(0);
    im.fill(0);

    const nStart = Math.max(0, -start);
    const nEnd = Math.min(winLength, sigLen - start);
    for (let n = nStart; n < nEnd; n++) {
      re[n] = signal[start + n] * win[n];
    }

    this.fft.forward(re, im);

    const nBins = this.nBins;
    const lastBin = nBins - 1;
    const invCG = this.invCG;
    const twoInvCG = this.twoInvCG;

    outAmp[0] = Math.hypot(re[0], im[0]) * invCG;
    for (let k = 1; k < lastBin; k++) {
      outAmp[k] = Math.hypot(re[k], im[k]) * twoInvCG;
    }
    outAmp[lastBin] = Math.hypot(re[lastBin], im[lastBin]) * invCG;
  }

  /**
   * Compute single-sided magnitude spectrum in dB for a frame centered at `centerSample`.
   * @param {Float32Array} signal
   * @param {number} centerSample
   * @param {Float32Array} outDb Output buffer of length >= nBins
   * @param {number} [outOffset=0]
   */
  computeFrameDb(signal, centerSample, outDb, outOffset = 0) {
    const re = this.re;
    const im = this.im;
    const win = this.window;
    const winLength = this.winLength;
    const sigLen = signal.length;
    const start = centerSample - this.halfWin;

    re.fill(0);
    im.fill(0);

    const nStart = Math.max(0, -start);
    const nEnd = Math.min(winLength, sigLen - start);
    for (let n = nStart; n < nEnd; n++) {
      re[n] = signal[start + n] * win[n];
    }

    this.fft.forward(re, im);

    const nBins = this.nBins;
    const lastBin = nBins - 1;
    const invCG = this.invCG;
    const twoInvCG = this.twoInvCG;

    const dc = Math.hypot(re[0], im[0]) * invCG;
    outDb[outOffset] = Math.max(DB_FLOOR, LOG10_20 * Math.log(dc + EPS_AMP));

    for (let k = 1; k < lastBin; k++) {
      const mag = Math.hypot(re[k], im[k]) * twoInvCG;
      outDb[outOffset + k] = Math.max(DB_FLOOR, LOG10_20 * Math.log(mag + EPS_AMP));
    }

    const nyq = Math.hypot(re[lastBin], im[lastBin]) * invCG;
    outDb[outOffset + lastBin] = Math.max(DB_FLOOR, LOG10_20 * Math.log(nyq + EPS_AMP));
  }

  /**
   * Compute dB magnitudes from a contiguous window-length ring slice (for streaming).
   * @param {Float32Array} ringBuffer Circular buffer of length >= winLength
   * @param {number} writePos Current write index in ringBuffer (oldest sample is writePos - winLength)
   * @param {Float32Array} outDb Output buffer of length >= nBins
   * @param {number} [outOffset=0]
   */
  computeRingFrameAmplitude(ringBuffer, writePos, outAmp) {
    const re = this.re;
    const im = this.im;
    const win = this.window;
    const winLength = this.winLength;
    const ringLen = ringBuffer.length;
    let readIdx = (writePos - winLength) % ringLen;
    if (readIdx < 0) readIdx += ringLen;

    re.fill(0);
    im.fill(0);

    for (let n = 0; n < winLength; n++) {
      re[n] = ringBuffer[readIdx] * win[n];
      readIdx++;
      if (readIdx === ringLen) readIdx = 0;
    }

    this.fft.forward(re, im);

    const nBins = this.nBins;
    const lastBin = nBins - 1;
    const invCG = this.invCG;
    const twoInvCG = this.twoInvCG;

    outAmp[0] = Math.hypot(re[0], im[0]) * invCG;
    for (let k = 1; k < lastBin; k++) {
      outAmp[k] = Math.hypot(re[k], im[k]) * twoInvCG;
    }
    outAmp[lastBin] = Math.hypot(re[lastBin], im[lastBin]) * invCG;
  }
}

/**
 * Compute full STFT magnitude spectrogram (in dB) for a single channel.
 * Returns { data: Float32Array (nFrames * nBins, frame-major), nFrames, nBins, meta, binFreqs }.
 */
export function computeSTFT(signal, sampleRate, params) {
  const proc = new STFTFrameProcessor(sampleRate, params);
  const { hopLength, nBins, fftSize } = proc.meta;
  const nFrames = Math.max(1, Math.floor((signal.length - 1) / hopLength) + 1);
  const data = new Float32Array(nFrames * nBins);

  for (let m = 0; m < nFrames; m++) {
    proc.computeFrameDb(signal, m * hopLength, data, m * nBins);
  }

  const binFreqs = new Float32Array(nBins);
  const df = sampleRate / fftSize;
  for (let k = 0; k < nBins; k++) {
    binFreqs[k] = k * df;
  }

  return {
    data,
    nFrames,
    nBins,
    meta: {
      ...proc.meta,
      fMin: 0,
      fMax: sampleRate / 2,
      enbw: proc.enbw,
    },
    binFreqs,
  };
}
