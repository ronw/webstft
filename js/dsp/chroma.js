/**
 * CQT-based Chromagram engine (batch + live streaming).
 * Folds multi-rate Constant-Q energy across octaves modulo pitch class (C = 0 .. B = 11),
 * preserving exact 0 dBFS calibration for a single full-scale pure tone, with optional
 * per-frame peak normalization (noise-gated so silence stays dark).
 */

import { computeCQT, StreamingCQTProcessor } from './cqt.js';
import { DB_FLOOR } from './stft.js';

const EPS_POW = 1e-16;
const LOG10_10 = 10 / Math.LN10;
const NOISE_GATE_DB = -75.0;

export const CHROMA_NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/**
 * Resolve Chroma + underlying CQT parameters.
 * Uses 24 (or 36) CQT bins/octave internally for clean pitch-class folding,
 * and maps every CQT bin via exact MIDI pitch so bin 0 is always C.
 */
export function resolveChromaConfig(params) {
  const nChroma = Math.max(12, Math.min(36, Math.round(Number(params.chromaBins) || 12)));
  const fMin = Math.max(16, Math.min(523.25, Number(params.chromaFMin) || 32.70319566257483));
  const octaves = Math.max(2, Math.min(9, Math.round(Number(params.chromaOctaves) || 7)));
  const normalize = Boolean(params.chromaNormalize);

  // 1-to-1 CQT bins per pitch class avoids +50c half-semitone rounding bias,
  // preserves exact 0 dBFS single-tone calibration, and doubles speed.
  const cqtBpo = nChroma;

  return {
    nChroma,
    fMin,
    octaves,
    normalize,
    cqtParams: {
      cqtFMin: fMin,
      binsPerOctave: cqtBpo,
      cqtOctaves: octaves,
      hopMs: params.hopMs,
      windowType: params.windowType,
      kaiserBeta: params.kaiserBeta,
    },
  };
}

/**
 * Build mapping from each CQT bin index -> target chroma bin index [0 .. nChroma - 1],
 * aligned strictly to C = 0 regardless of fMin.
 */
function buildCqtToChromaMap(binFreqs, nChroma) {
  const nCqt = binFreqs.length;
  const map = new Int32Array(nCqt);
  for (let b = 0; b < nCqt; b++) {
    const hz = binFreqs[b];
    // MIDI note where C is 0 mod 12 (A4 = 440 Hz -> MIDI 69 -> 9 mod 12)
    const midi = 69 + 12 * Math.log2(hz / 440.0);
    const scaled = Math.round((midi / 12) * nChroma);
    map[b] = ((scaled % nChroma) + nChroma) % nChroma;
  }
  return map;
}

/**
 * Fold a single CQT frame (in dB) into `nChroma` chroma bins (in dB).
 */
export function foldCqtFrameToChromaDb(cqtDb, srcOffset, nCqtBins, binMap, nChroma, normalize, outDb, dstOffset) {
  const power = new Float64Array(nChroma);

  for (let b = 0; b < nCqtBins; b++) {
    const db = cqtDb[srcOffset + b];
    if (db <= DB_FLOOR + 0.5) continue;
    // Convert dB amplitude -> linear power: 10^(db / 10)
    const p = Math.pow(10, db * 0.1);
    power[binMap[b]] += p;
  }

  let peakDb = DB_FLOOR;
  for (let c = 0; c < nChroma; c++) {
    const db = Math.max(DB_FLOOR, LOG10_10 * Math.log(power[c] + EPS_POW));
    outDb[dstOffset + c] = db;
    if (db > peakDb) peakDb = db;
  }

  if (normalize && peakDb > NOISE_GATE_DB) {
    // Shift frame relative to its strongest pitch class (dominant pitch -> 0 dB)
    for (let c = 0; c < nChroma; c++) {
      outDb[dstOffset + c] = Math.max(DB_FLOOR, outDb[dstOffset + c] - peakDb);
    }
  }
}

/**
 * Compute offline CQT-based Chromagram for a single channel (full signal or windowed slice).
 */
export function computeChroma(signal, sampleRate, params, onProgress, sliceRange = null) {
  const cfg = resolveChromaConfig(params);
  const cqtRes = computeCQT(signal, sampleRate, cfg.cqtParams, onProgress, sliceRange);

  const { nFrames, nBins: nCqtBins, binFreqs: cqtFreqs, meta: cqtMeta } = cqtRes;
  const nChroma = cfg.nChroma;
  const binMap = buildCqtToChromaMap(cqtFreqs, nChroma);
  const data = new Float32Array(nFrames * nChroma);

  for (let m = 0; m < nFrames; m++) {
    foldCqtFrameToChromaDb(
      cqtRes.data,
      m * nCqtBins,
      nCqtBins,
      binMap,
      nChroma,
      cfg.normalize,
      data,
      m * nChroma
    );
  }

  // Bin pitch-class indices (0..11.5 semitones relative to C)
  const binFreqs = new Float32Array(nChroma);
  for (let c = 0; c < nChroma; c++) {
    binFreqs[c] = (c * 12) / nChroma;
  }

  return {
    data,
    nFrames,
    nBins: nChroma,
    meta: {
      ...cqtMeta,
      transform: 'chroma',
      nBins: nChroma,
      nChroma,
      chromaNormalize: cfg.normalize,
    },
    binFreqs,
  };
}

/**
 * Streaming CQT-based Chromagram processor for real-time microphone visualization.
 */
export class StreamingChromaProcessor {
  constructor(sampleRate, params) {
    const cfg = resolveChromaConfig(params);
    this.cqt = new StreamingCQTProcessor(sampleRate, cfg.cqtParams);
    this.nChroma = cfg.nChroma;
    this.normalize = cfg.normalize;
    this.nBins = cfg.nChroma;
    this.binMap = buildCqtToChromaMap(this.cqt.kernel.binFreqs, this.nChroma);

    this.binFreqs = new Float32Array(this.nChroma);
    for (let c = 0; c < this.nChroma; c++) {
      this.binFreqs[c] = (c * 12) / this.nChroma;
    }

    this.meta = {
      ...this.cqt.kernel.meta,
      transform: 'chroma',
      nBins: this.nChroma,
      nChroma: this.nChroma,
      chromaNormalize: this.normalize,
    };
  }

  pushSamples(samples, onFrame) {
    this.cqt.pushSamples(samples, (cqtFrameDb) => {
      const chromaFrame = new Float32Array(this.nChroma);
      foldCqtFrameToChromaDb(
        cqtFrameDb,
        0,
        cqtFrameDb.length,
        this.binMap,
        this.nChroma,
        this.normalize,
        chromaFrame,
        0
      );
      onFrame(chromaFrame);
    });
  }
}
