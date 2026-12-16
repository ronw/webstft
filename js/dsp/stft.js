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

    // Lazily allocated time-ramped window & FFT scratch for Group Delay
    this._tWin = null;
    this._reT = null;
    this._imT = null;
  }

  _ensureGroupDelayBuffers() {
    if (this._tWin) return;
    const L = this.winLength;
    const center = (L - 1) * 0.5;
    this._tWin = new Float32Array(L);
    for (let n = 0; n < L; n++) {
      this._tWin[n] = (n - center) * this.window[n];
    }
    this._reT = new Float32Array(this.meta.fftSize);
    this._imT = new Float32Array(this.meta.fftSize);
  }

  /**
   * Allocate per-channel cross-frame phase state for Rainbowgram / IF Deviation.
   */
  createPhaseState() {
    return {
      hasPrev: false,
      frameIndex: 0,
      prevRe: new Float32Array(this.nBins),
      prevIm: new Float32Array(this.nBins),
    };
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

  /**
   * Compute both dB magnitude and 8-bit auxiliary phase feature for a centered frame.
   * @param {Float32Array} signal
   * @param {number} centerSample
   * @param {Float32Array} outDb
   * @param {Uint8Array} outAux
   * @param {number} outOffset
   * @param {'rainbowgram'|'group_delay'|'coherence'} mode
   * @param {object} [phaseState]
   */
  computeFramePhaseAux(signal, centerSample, outDb, outAux, outOffset, mode, phaseState) {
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

    if (mode === 'group_delay') {
      this._ensureGroupDelayBuffers();
      const reT = this._reT;
      const imT = this._imT;
      const tWin = this._tWin;
      reT.fill(0);
      imT.fill(0);
      for (let n = nStart; n < nEnd; n++) {
        reT[n] = signal[start + n] * tWin[n];
      }
      this.fft.forward(reT, imT);
      this._emitDbAndGroupDelay(outDb, outAux, outOffset);
      return;
    }

    this._emitDbAndPhase(outDb, outAux, outOffset, mode, phaseState, start);
  }

  /**
   * Streaming ring-buffer version of computeFramePhaseAux.
   */
  computeRingFramePhaseAux(ringBuffer, writePos, outDb, outAux, outOffset, mode, phaseState) {
    const re = this.re;
    const im = this.im;
    const win = this.window;
    const winLength = this.winLength;
    const ringLen = ringBuffer.length;
    let readStart = (writePos - winLength) % ringLen;
    if (readStart < 0) readStart += ringLen;

    re.fill(0);
    im.fill(0);
    let readIdx = readStart;
    for (let n = 0; n < winLength; n++) {
      re[n] = ringBuffer[readIdx] * win[n];
      readIdx++;
      if (readIdx === ringLen) readIdx = 0;
    }
    this.fft.forward(re, im);

    if (mode === 'group_delay') {
      this._ensureGroupDelayBuffers();
      const reT = this._reT;
      const imT = this._imT;
      const tWin = this._tWin;
      reT.fill(0);
      imT.fill(0);
      readIdx = readStart;
      for (let n = 0; n < winLength; n++) {
        reT[n] = ringBuffer[readIdx] * tWin[n];
        readIdx++;
        if (readIdx === ringLen) readIdx = 0;
      }
      this.fft.forward(reT, imT);
      this._emitDbAndGroupDelay(outDb, outAux, outOffset);
      return;
    }

    const startSample = phaseState ? phaseState.frameIndex * this.meta.hopLength : 0;
    if (phaseState) phaseState.frameIndex++;
    this._emitDbAndPhase(outDb, outAux, outOffset, mode, phaseState, startSample);
  }

  /**
   * Compute dB magnitude and Auger-Flandrin local group delay (-dphi/dw = Re(S_{t*h}/S_h)),
   * matching the time-reassignment offset in librosa.reassigned_spectrogram, scaled to +/- W/4.
   */
  _emitDbAndGroupDelay(outDb, outAux, outOffset) {
    const re = this.re;
    const im = this.im;
    const reT = this._reT;
    const imT = this._imT;
    const nBins = this.nBins;
    const lastBin = nBins - 1;
    const invCG = this.invCG;
    const twoInvCG = this.twoInvCG;
    // Scale full color range to +/- W/4 (effective support of tapered analysis window)
    const invQuarterL = 1.0 / Math.max(1, this.winLength * 0.25);

    for (let k = 0; k < nBins; k++) {
      const rk = re[k];
      const ik = im[k];
      const pow = rk * rk + ik * ik;
      const scale = k === 0 || k === lastBin ? invCG : twoInvCG;
      const mag = Math.sqrt(pow) * scale;
      outDb[outOffset + k] = Math.max(DB_FLOOR, LOG10_20 * Math.log(mag + EPS_AMP));

      let norm = 0.5;
      if (pow > 1e-18) {
        const tau = (reT[k] * rk + imT[k] * ik) / pow; // samples relative to window center
        norm = Math.max(0, Math.min(1, 0.5 + 0.5 * tau * invQuarterL));
      }
      outAux[outOffset + k] = Math.round(norm * 255);
    }
  }

  _emitDbAndPhase(outDb, outAux, outOffset, mode, phaseState, startSample) {
    const re = this.re;
    const im = this.im;
    const nBins = this.nBins;
    const lastBin = nBins - 1;
    const invCG = this.invCG;
    const twoInvCG = this.twoInvCG;
    const TWO_PI = 2 * Math.PI;
    const INV_TWO_PI = 1 / TWO_PI;
    const INV_PI = 1 / Math.PI;
    const fftSize = this.meta.fftSize;

    if (mode === 'rainbowgram') {
      // Librosa-style Rainbowgram: demodulated phase wrap(angle(X) - 2*pi*k*start/N) in [-pi, pi]
      const startModN = ((startSample % fftSize) + fftSize) % fftSize;
      const phaseStep = (TWO_PI * startModN) / fftSize;

      for (let k = 0; k < nBins; k++) {
        const rk = re[k];
        const ik = im[k];
        const scale = k === 0 || k === lastBin ? invCG : twoInvCG;
        const mag = Math.hypot(rk, ik) * scale;
        if (outDb) {
          outDb[outOffset + k] = Math.max(DB_FLOOR, LOG10_20 * Math.log(mag + EPS_AMP));
        }
        if (outAux) {
          let norm = 0.5;
          if (mag > 1e-7) {
            let ph = Math.atan2(ik, rk) - k * phaseStep;
            ph -= TWO_PI * Math.round(ph * INV_TWO_PI);
            norm = Math.max(0, Math.min(1, 0.5 + 0.5 * (ph * INV_PI)));
          }
          outAux[outOffset + k] = Math.round(norm * 255);
        }
      }
      return;
    }

    // Instantaneous Frequency (librosa.ifgram / reassigned_spectrogram frequency offset):
    // heterodyned temporal phase derivative scaled to +/- 1 FFT bin (clamped to +/- pi)
    const prevRe = phaseState.prevRe;
    const prevIm = phaseState.prevIm;
    const hasPrev = phaseState.hasPrev;
    const expectedBinStep = (TWO_PI * this.meta.hopLength) / fftSize;
    const maxDevRad = Math.min(expectedBinStep, Math.PI);
    const invMaxDev = 1.0 / Math.max(1e-6, maxDevRad);

    for (let k = 0; k < nBins; k++) {
      const rk = re[k];
      const ik = im[k];
      const scale = k === 0 || k === lastBin ? invCG : twoInvCG;
      const mag = Math.hypot(rk, ik) * scale;
      if (outDb) {
        outDb[outOffset + k] = Math.max(DB_FLOOR, LOG10_20 * Math.log(mag + EPS_AMP));
      }

      if (outAux) {
        let norm = 0.5;
        if (hasPrev && mag > 1e-7) {
          const cr = rk * prevRe[k] + ik * prevIm[k];
          const ci = ik * prevRe[k] - rk * prevIm[k];
          const dPhi = Math.atan2(ci, cr);
          let dev = dPhi - k * expectedBinStep;
          dev -= TWO_PI * Math.round(dev * INV_TWO_PI);
          norm = Math.max(0, Math.min(1, 0.5 + 0.5 * (dev * invMaxDev)));
        }
        outAux[outOffset + k] = Math.round(norm * 255);
      }

      prevRe[k] = rk;
      prevIm[k] = ik;
    }

    phaseState.hasPrev = true;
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
