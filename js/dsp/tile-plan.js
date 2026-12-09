/**
 * Shared tile geometry & boundary-padding planner for on-demand spectrogram computation.
 * Keeps tile sizing and context padding consistent between the main thread and DSP worker.
 */

import { resolveSTFTParams } from './stft.js';
import { CQTOctaveKernel } from './cqt.js';
import { resolveChromaConfig } from './chroma.js';

export const MAX_TILE_FRAMES = 2048;
export const TARGET_TILE_SECONDS = 10.0;

/**
 * Compute tile grid geometry and exact boundary padding (in samples) needed so
 * windowed tile computation matches full-file computation across tile seams.
 */
export function computeTilePlan(sampleRate, totalSamples, params) {
  const transform = params.transform || 'mel';

  if (transform === 'cqt' || transform === 'chroma') {
    const cqtParams =
      transform === 'chroma' ? resolveChromaConfig(params).cqtParams : params;
    const kernel = new CQTOctaveKernel(sampleRate, cqtParams);
    const meta = kernel.meta;
    const hopLength = meta.hopLength;
    const hopSeconds = meta.hopSeconds;
    const totalFrames = Math.max(1, Math.floor((Math.max(1, totalSamples) - 1) / hopLength) + 1);
    const chunkFrames = Math.min(
      MAX_TILE_FRAMES,
      Math.max(256, Math.round(TARGET_TILE_SECONDS / hopSeconds))
    );
    const totalTiles = Math.ceil(totalFrames / chunkFrames);

    // Context padding covers half the lowest-octave CQT window + decimation FIR group delay.
    // Aligning sliceStartSample to `sliceAlign = 2^totalDecims` guarantees every decimation
    // stage samples the exact same grid as full-signal CQT (zero phase/seam drift).
    const totalDecims = meta.preDecimations + Math.max(0, meta.octaves - 1);
    const scaleFactor = Math.pow(2, totalDecims);
    const rawPad = Math.ceil((meta.fftSize * 0.6 + 64) * scaleFactor);
    const padSamples = Math.min(Math.round(sampleRate * 3.0), Math.max(256, rawPad));

    return {
      transform,
      sampleRate,
      totalSamples,
      hopLength,
      hopSeconds,
      totalFrames,
      chunkFrames,
      totalTiles,
      padSamples,
      sliceAlign: scaleFactor,
    };
  }

  // STFT / Log / Mel
  const stft = resolveSTFTParams(sampleRate, params);
  const hopLength = stft.hopLength;
  const hopSeconds = stft.hopSeconds;
  const totalFrames = Math.max(1, Math.floor((Math.max(1, totalSamples) - 1) / hopLength) + 1);
  const chunkFrames = Math.min(
    MAX_TILE_FRAMES,
    Math.max(256, Math.round(TARGET_TILE_SECONDS / hopSeconds))
  );
  const totalTiles = Math.ceil(totalFrames / chunkFrames);
  const padSamples = Math.ceil(stft.winLength / 2) + 8;

  return {
    transform,
    sampleRate,
    totalSamples,
    hopLength,
    hopSeconds,
    totalFrames,
    chunkFrames,
    totalTiles,
    padSamples,
    sliceAlign: 1,
  };
}
