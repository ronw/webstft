/**
 * DSP Web Worker (ES Module).
 * Offloads offline spectrogram computation (STFT, Log-Freq STFT, Mel, CQT)
 * and live microphone streaming analysis from the UI thread.
 */

import { STFTFrameProcessor, DB_FLOOR } from './stft.js';
import { MelFilterbank } from './mel.js';
import { computeCQT, StreamingCQTProcessor } from './cqt.js';
import { computeChroma, StreamingChromaProcessor } from './chroma.js';

const EPS_AMP = 1e-8;
const LOG10_20 = 20 / Math.LN10;

let activeJobId = 0;
let streamState = null;

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;

  try {
    switch (msg.type) {
      case 'analyze':
        handleAnalyze(msg);
        break;
      case 'analyze_tile':
        handleAnalyzeTile(msg);
        break;
      case 'stream_init':
        handleStreamInit(msg);
        break;
      case 'stream_push':
        handleStreamPush(msg);
        break;
      case 'stream_stop':
        streamState = null;
        break;
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      jobId: msg.jobId || 0,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

const VALID_TRANSFORMS = new Set(['linear', 'log', 'mel', 'cqt', 'chroma']);

/**
 * Full offline spectrogram computation for 1 (mono) or 2 (Mid + Side) channels.
 */
function handleAnalyze(msg) {
  const { jobId, channels, sampleRate, params } = msg;
  activeJobId = jobId;
  const transform = params.transform || 'linear';
  if (!VALID_TRANSFORMS.has(transform)) {
    throw new Error(`Unsupported transform: "${transform}"`);
  }
  const numChannels = channels.length;
  const sigLen = channels[0].length;
  const t0 = performance.now();

  if (transform === 'cqt' || transform === 'chroma') {
    const channelResults = [];
    let meta = null;
    let binFreqs = null;
    let nFrames = 0;
    let nBins = 0;
    const computeFn = transform === 'chroma' ? computeChroma : computeCQT;

    for (let ch = 0; ch < numChannels; ch++) {
      if (jobId !== activeJobId) return;
      const res = computeFn(channels[ch], sampleRate, params, (p) => {
        const overall = (ch + p) / numChannels;
        self.postMessage({ type: 'progress', jobId, progress: overall });
      });
      channelResults.push(res.data);
      meta = res.meta;
      binFreqs = res.binFreqs;
      nFrames = res.nFrames;
      nBins = res.nBins;
    }

    if (jobId !== activeJobId) return;

    const transferables = channelResults.map((arr) => arr.buffer);
    transferables.push(binFreqs.buffer);

    self.postMessage(
      {
        type: 'result',
        jobId,
        transform,
        nFrames,
        nBins,
        meta: { ...meta, transform },
        binFreqs,
        channels: channelResults,
        elapsedMs: performance.now() - t0,
      },
      transferables
    );
    return;
  }

  // STFT-based transforms: 'linear', 'log', 'mel'
  const proc = new STFTFrameProcessor(sampleRate, params);
  const { hopLength, fftSize, nBins: stftBins } = proc.meta;
  const nFrames = Math.max(1, Math.floor((sigLen - 1) / hopLength) + 1);

  let melFb = null;
  let outBins = stftBins;
  let binFreqs = null;
  let extraMeta = {
    fMin: 0,
    fMax: sampleRate / 2,
    enbw: proc.enbw,
  };

  if (transform === 'mel') {
    melFb = new MelFilterbank(sampleRate, fftSize, {
      nMels: params.nMels,
      fMin: params.melFMin,
      fMax: params.melFMax,
      melScale: params.melScale,
    });
    outBins = melFb.nMels;
    binFreqs = melFb.binFreqs;
    extraMeta = {
      fMin: melFb.fMin,
      fMax: melFb.fMax,
      nMels: melFb.nMels,
      melScale: melFb.melScale,
      enbw: proc.enbw,
    };
  } else {
    binFreqs = new Float32Array(stftBins);
    const df = sampleRate / fftSize;
    for (let k = 0; k < stftBins; k++) {
      binFreqs[k] = k * df;
    }
  }

  const stftDisplay =
    !melFb &&
    (params.stftDisplay === 'rainbowgram' ||
      params.stftDisplay === 'if_dev' ||
      params.stftDisplay === 'group_delay')
      ? params.stftDisplay
      : 'magnitude';
  const needAux = stftDisplay !== 'magnitude';

  const channelResults = [];
  const auxResults = needAux ? [] : null;
  const tmpAmp = melFb ? new Float32Array(stftBins) : null;
  const reportStep = Math.max(1, Math.floor(nFrames / 20));

  for (let ch = 0; ch < numChannels; ch++) {
    if (jobId !== activeJobId) return;
    const signal = channels[ch];
    const data = new Float32Array(nFrames * outBins);
    const aux = needAux ? new Uint8Array(nFrames * outBins) : null;

    if (melFb) {
      for (let m = 0; m < nFrames; m++) {
        proc.computeFrameAmplitude(signal, m * hopLength, tmpAmp);
        melFb.applyAmplitudeToDb(tmpAmp, data, m * outBins);
        if (m % reportStep === 0) {
          self.postMessage({
            type: 'progress',
            jobId,
            progress: (ch + m / nFrames) / numChannels,
          });
        }
      }
    } else if (needAux) {
      const phaseState = stftDisplay !== 'group_delay' ? proc.createPhaseState() : null;
      for (let m = 0; m < nFrames; m++) {
        proc.computeFramePhaseAux(signal, m * hopLength, data, aux, m * outBins, stftDisplay, phaseState);
        if (m % reportStep === 0) {
          self.postMessage({
            type: 'progress',
            jobId,
            progress: (ch + m / nFrames) / numChannels,
          });
        }
      }
    } else {
      for (let m = 0; m < nFrames; m++) {
        proc.computeFrameDb(signal, m * hopLength, data, m * outBins);
        if (m % reportStep === 0) {
          self.postMessage({
            type: 'progress',
            jobId,
            progress: (ch + m / nFrames) / numChannels,
          });
        }
      }
    }

    channelResults.push(data);
    if (auxResults) auxResults.push(aux);
  }

  if (jobId !== activeJobId) return;

  const transferables = channelResults.map((arr) => arr.buffer);
  if (auxResults) {
    for (const arr of auxResults) transferables.push(arr.buffer);
  }
  transferables.push(binFreqs.buffer);

  self.postMessage(
    {
      type: 'result',
      jobId,
      transform,
      nFrames,
      nBins: outBins,
      meta: {
        ...proc.meta,
        ...extraMeta,
        nBins: outBins,
        transform,
        stftDisplay,
      },
      binFreqs,
      channels: channelResults,
      auxChannels: auxResults,
      elapsedMs: performance.now() - t0,
    },
    transferables
  );
}

/**
 * On-demand single-tile spectrogram computation for large offline audio files.
 * Computes only [frameStart .. frameStart + frameCount - 1] from a padded PCM slice.
 */
function handleAnalyzeTile(msg) {
  const {
    epoch,
    tileIdx,
    frameStart,
    frameCount,
    sliceStartSample,
    channels,
    sampleRate,
    params,
  } = msg;
  const transform = params.transform || 'mel';
  if (!VALID_TRANSFORMS.has(transform)) {
    throw new Error(`Unsupported transform: "${transform}"`);
  }

  const numChannels = channels.length;
  const t0 = performance.now();
  const sliceRange = { frameStart, frameCount, sliceStartSample };

  if (transform === 'cqt' || transform === 'chroma') {
    const channelResults = [];
    let meta = null;
    let binFreqs = null;
    let nBins = 0;
    const computeFn = transform === 'chroma' ? computeChroma : computeCQT;

    for (let ch = 0; ch < numChannels; ch++) {
      const res = computeFn(channels[ch], sampleRate, params, null, sliceRange);
      channelResults.push(res.data);
      meta = res.meta;
      binFreqs = res.binFreqs;
      nBins = res.nBins;
    }

    const transferables = channelResults.map((arr) => arr.buffer);
    transferables.push(binFreqs.buffer);

    self.postMessage(
      {
        type: 'tile_result',
        epoch,
        tileIdx,
        frameStart,
        frameCount,
        nBins,
        meta: { ...meta, transform },
        binFreqs,
        channels: channelResults,
        elapsedMs: performance.now() - t0,
      },
      transferables
    );
    return;
  }

  // STFT / Log / Mel tile
  const proc = new STFTFrameProcessor(sampleRate, params);
  const { hopLength, fftSize, nBins: stftBins } = proc.meta;

  let melFb = null;
  let outBins = stftBins;
  let binFreqs = null;
  let extraMeta = {
    fMin: 0,
    fMax: sampleRate / 2,
    enbw: proc.enbw,
  };

  if (transform === 'mel') {
    melFb = new MelFilterbank(sampleRate, fftSize, {
      nMels: params.nMels,
      fMin: params.melFMin,
      fMax: params.melFMax,
      melScale: params.melScale,
    });
    outBins = melFb.nMels;
    binFreqs = melFb.binFreqs;
    extraMeta = {
      fMin: melFb.fMin,
      fMax: melFb.fMax,
      nMels: melFb.nMels,
      melScale: melFb.melScale,
      enbw: proc.enbw,
    };
  } else {
    binFreqs = new Float32Array(stftBins);
    const df = sampleRate / fftSize;
    for (let k = 0; k < stftBins; k++) {
      binFreqs[k] = k * df;
    }
  }

  const stftDisplay =
    !melFb &&
    (params.stftDisplay === 'rainbowgram' ||
      params.stftDisplay === 'if_dev' ||
      params.stftDisplay === 'group_delay')
      ? params.stftDisplay
      : 'magnitude';
  const needAux = stftDisplay !== 'magnitude';

  const channelResults = [];
  const auxResults = needAux ? [] : null;
  const tmpAmp = melFb ? new Float32Array(stftBins) : null;

  for (let ch = 0; ch < numChannels; ch++) {
    const signal = channels[ch];
    const data = new Float32Array(frameCount * outBins);
    const aux = needAux ? new Uint8Array(frameCount * outBins) : null;

    if (melFb) {
      for (let m = 0; m < frameCount; m++) {
        const localCenter = (frameStart + m) * hopLength - sliceStartSample;
        proc.computeFrameAmplitude(signal, localCenter, tmpAmp);
        melFb.applyAmplitudeToDb(tmpAmp, data, m * outBins);
      }
    } else if (needAux) {
      const phaseState = stftDisplay !== 'group_delay' ? proc.createPhaseState() : null;
      // Pre-seed prior frame from padded slice so cross-frame IF deviation is seamless across tile boundaries
      if (phaseState && stftDisplay === 'if_dev') {
        const preFrames = 1;
        for (let p = preFrames; p >= 1; p--) {
          const prevFrame = frameStart - p;
          if (prevFrame >= 0) {
            const localCenter = prevFrame * hopLength - sliceStartSample;
            proc.computeFramePhaseAux(signal, localCenter, null, null, 0, stftDisplay, phaseState);
          }
        }
      }
      for (let m = 0; m < frameCount; m++) {
        const localCenter = (frameStart + m) * hopLength - sliceStartSample;
        proc.computeFramePhaseAux(signal, localCenter, data, aux, m * outBins, stftDisplay, phaseState);
      }
    } else {
      for (let m = 0; m < frameCount; m++) {
        const localCenter = (frameStart + m) * hopLength - sliceStartSample;
        proc.computeFrameDb(signal, localCenter, data, m * outBins);
      }
    }

    channelResults.push(data);
    if (auxResults) auxResults.push(aux);
  }

  const transferables = channelResults.map((arr) => arr.buffer);
  if (auxResults) {
    for (const arr of auxResults) transferables.push(arr.buffer);
  }
  transferables.push(binFreqs.buffer);

  self.postMessage(
    {
      type: 'tile_result',
      epoch,
      tileIdx,
      frameStart,
      frameCount,
      nBins: outBins,
      meta: {
        ...proc.meta,
        ...extraMeta,
        nBins: outBins,
        transform,
        stftDisplay,
      },
      binFreqs,
      channels: channelResults,
      auxChannels: auxResults,
      elapsedMs: performance.now() - t0,
    },
    transferables
  );
}

/**
 * Initialize live streaming processor for microphone input.
 */
function handleStreamInit(msg) {
  const { streamId = 0, timeOrigin = 0, sampleRate, numChannels, params } = msg;
  const transform = params.transform || 'linear';
  if (!VALID_TRANSFORMS.has(transform)) {
    throw new Error(`Unsupported streaming transform: "${transform}"`);
  }

  if (transform === 'cqt' || transform === 'chroma') {
    const ProcClass = transform === 'chroma' ? StreamingChromaProcessor : StreamingCQTProcessor;
    const processors = Array.from(
      { length: numChannels },
      () => new ProcClass(sampleRate, params)
    );
    const first = processors[0];
    const binFreqs = new Float32Array(transform === 'chroma' ? first.binFreqs : first.kernel.binFreqs);
    const meta = transform === 'chroma' ? first.meta : { ...first.kernel.meta, transform };
    streamState = {
      streamId,
      transform,
      numChannels,
      nBins: first.nBins,
      cqtProcessors: processors,
      meta,
    };

    self.postMessage(
      {
        type: 'stream_ready',
        streamId,
        timeOrigin,
        transform,
        nBins: first.nBins,
        meta: streamState.meta,
        binFreqs,
      },
      [binFreqs.buffer]
    );
    return;
  }

  // STFT / Log / Mel streaming
  const proc = new STFTFrameProcessor(sampleRate, params);
  const { winLength, hopLength, fftSize, nBins: stftBins } = proc.meta;

  let melFb = null;
  let outBins = stftBins;
  let binFreqs = null;
  let extraMeta = {
    fMin: 0,
    fMax: sampleRate / 2,
    enbw: proc.enbw,
  };

  if (transform === 'mel') {
    melFb = new MelFilterbank(sampleRate, fftSize, {
      nMels: params.nMels,
      fMin: params.melFMin,
      fMax: params.melFMax,
      melScale: params.melScale,
    });
    outBins = melFb.nMels;
    binFreqs = new Float32Array(melFb.binFreqs);
    extraMeta = {
      fMin: melFb.fMin,
      fMax: melFb.fMax,
      nMels: melFb.nMels,
      melScale: melFb.melScale,
      enbw: proc.enbw,
    };
  } else {
    binFreqs = new Float32Array(stftBins);
    const df = sampleRate / fftSize;
    for (let k = 0; k < stftBins; k++) {
      binFreqs[k] = k * df;
    }
  }

  const stftDisplay =
    !melFb &&
    (params.stftDisplay === 'rainbowgram' ||
      params.stftDisplay === 'if_dev' ||
      params.stftDisplay === 'group_delay')
      ? params.stftDisplay
      : 'magnitude';
  const needAux = stftDisplay !== 'magnitude';

  const ringSize = Math.max(winLength * 2, 4096);
  const rings = Array.from({ length: numChannels }, () => new Float32Array(ringSize));

  streamState = {
    streamId,
    transform,
    stftDisplay,
    needAux,
    phaseStates: needAux && stftDisplay !== 'group_delay'
      ? Array.from({ length: numChannels }, () => proc.createPhaseState())
      : null,
    numChannels,
    nBins: outBins,
    proc,
    melFb,
    rings,
    ringSize,
    writePos: 0,
    samplesSinceHop: 0,
    hopLength,
    tmpAmp: new Float32Array(stftBins),
    meta: {
      ...proc.meta,
      ...extraMeta,
      nBins: outBins,
      transform,
      stftDisplay,
    },
  };

  self.postMessage(
    {
      type: 'stream_ready',
      streamId,
      timeOrigin,
      transform,
      nBins: outBins,
      meta: streamState.meta,
      binFreqs,
    },
    [binFreqs.buffer]
  );
}

/**
 * Push live PCM chunks (1 or 2 channels of equal length) and emit newly completed frames.
 */
function handleStreamPush(msg) {
  if (!streamState) return;
  if (msg.streamId !== undefined && msg.streamId !== streamState.streamId) return;
  const { channels } = msg;
  const numChannels = Math.min(channels.length, streamState.numChannels);
  const nBins = streamState.nBins;
  const streamId = streamState.streamId;

  if (streamState.transform === 'cqt' || streamState.transform === 'chroma') {
    const framesPerCh = Array.from({ length: numChannels }, () => []);
    for (let ch = 0; ch < numChannels; ch++) {
      streamState.cqtProcessors[ch].pushSamples(channels[ch], (frameDb) => {
        framesPerCh[ch].push(frameDb);
      });
    }
    const count = framesPerCh[0].length;
    if (count === 0) return;

    const packed = [];
    const transferables = [];
    for (let ch = 0; ch < numChannels; ch++) {
      const flat = new Float32Array(count * nBins);
      for (let f = 0; f < count; f++) {
        flat.set(framesPerCh[ch][f], f * nBins);
      }
      packed.push(flat);
      transferables.push(flat.buffer);
    }

    self.postMessage(
      { type: 'stream_frames', streamId, frameCount: count, channels: packed },
      transferables
    );
    return;
  }

  // STFT / Log / Mel streaming
  const sampleCount = channels[0].length;
  const { rings, ringSize, hopLength, proc, melFb, tmpAmp, stftDisplay, needAux, phaseStates } = streamState;
  const framesPerCh = Array.from({ length: numChannels }, () => []);
  const auxPerCh = needAux ? Array.from({ length: numChannels }, () => []) : null;

  for (let i = 0; i < sampleCount; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      rings[ch][streamState.writePos] = channels[ch][i];
    }
    streamState.writePos = (streamState.writePos + 1) % ringSize;
    streamState.samplesSinceHop++;

    if (streamState.samplesSinceHop >= hopLength) {
      streamState.samplesSinceHop -= hopLength;
      for (let ch = 0; ch < numChannels; ch++) {
        const frameDb = new Float32Array(nBins);
        if (melFb) {
          proc.computeRingFrameAmplitude(rings[ch], streamState.writePos, tmpAmp);
          melFb.applyAmplitudeToDb(tmpAmp, frameDb, 0);
        } else if (needAux) {
          const frameAux = new Uint8Array(nBins);
          proc.computeRingFramePhaseAux(
            rings[ch],
            streamState.writePos,
            frameDb,
            frameAux,
            0,
            stftDisplay,
            phaseStates ? phaseStates[ch] : null
          );
          auxPerCh[ch].push(frameAux);
        } else {
          proc.computeRingFrameAmplitude(rings[ch], streamState.writePos, tmpAmp);
          for (let k = 0; k < nBins; k++) {
            frameDb[k] = Math.max(DB_FLOOR, LOG10_20 * Math.log(tmpAmp[k] + EPS_AMP));
          }
        }
        framesPerCh[ch].push(frameDb);
      }
    }
  }

  const count = framesPerCh[0].length;
  if (count === 0) return;

  const packed = [];
  const packedAux = needAux ? [] : null;
  const transferables = [];
  for (let ch = 0; ch < numChannels; ch++) {
    const flat = new Float32Array(count * nBins);
    for (let f = 0; f < count; f++) {
      flat.set(framesPerCh[ch][f], f * nBins);
    }
    packed.push(flat);
    transferables.push(flat.buffer);

    if (needAux) {
      const flatAux = new Uint8Array(count * nBins);
      for (let f = 0; f < count; f++) {
        flatAux.set(auxPerCh[ch][f], f * nBins);
      }
      packedAux.push(flatAux);
      transferables.push(flatAux.buffer);
    }
  }

  self.postMessage(
    { type: 'stream_frames', streamId, frameCount: count, channels: packed, auxChannels: packedAux },
    transferables
  );
}
