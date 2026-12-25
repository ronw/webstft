/**
 * WebSTFT — Main Application Orchestrator.
 * Connects AudioEngine, MicRecorder, DSP Web Worker, WebGL & Overlay Renderers,
 * and UI Controllers.
 */

import { AudioEngine } from './audio/audio-engine.js';
import { MicRecorder } from './audio/mic-recorder.js';
import { generateTestSignal } from './audio/test-signals.js';
import { SpectrogramRenderer } from './render/gl-spectrogram.js';
import { OverlayRenderer, computeLayout, computeViewWindow } from './render/overlay-renderer.js';
import { exportSpectrogramPNG, exportAudioWAV } from './render/exporter.js';
import { computeTilePlan } from './dsp/tile-plan.js';
import { ControlsController } from './ui/controls.js';
import { TransportController } from './ui/transport.js';
import { CanvasInteractionController } from './ui/interaction.js';

const state = {
  // Audio metadata
  sampleRate: 48000,
  numChannels: 2,
  isStereo: true,
  hasAudio: false,
  hasSpectrogram: false,
  stereoMode: 'ms', // 'ms' | 'lr'
  monitorMode: 'stereo',

  // Transform & DSP parameters
  transform: 'mel', // 'linear' | 'log' | 'mel' | 'cqt' | 'chroma'
  stftDisplay: 'magnitude', // 'magnitude' | 'rainbowgram' | 'group_delay' | 'coherence'
  windowType: 'hann',
  kaiserBeta: 8.6,
  windowMs: 40,
  hopMs: 10,
  zeroPadFactor: 1,

  // Linear / Log display bounds (Hz)
  dispFMin: 0,
  dispFMax: 24000,

  // Mel parameters
  nMels: 256,
  melScale: 'slaney',
  melFMin: 0,
  melFMax: 24000,

  // Constant-Q parameters
  cqtFMin: 32.70319566257483, // C1
  binsPerOctave: 24,
  cqtOctaves: 8,

  // Chroma parameters
  chromaBins: 12,
  chromaFMin: 32.70319566, // C1
  chromaOctaves: 7,
  chromaNormalize: false,

  // View & Appearance
  viewDuration: 10.0, // Default 10s: 5s before current time, 5s after
  colormap: 'viridis',
  rainbowColormap: 'twilight_shifted',
  colormapInvert: false,
  dbMin: -100,
  dbMax: 0,
  timeAxisMode: 'absolute', // 'absolute' | 'relative'
  showGrid: true,
  smooth: true,
};

// Core subsystems
const audioEngine = new AudioEngine();
const micRecorder = new MicRecorder(audioEngine);

const viewportEl = document.getElementById('spectrogram-viewport');
const glCanvas = document.getElementById('spectrogram-gl');
const overlayCanvas = document.getElementById('spectrogram-overlay');
const emptyStateEl = document.getElementById('empty-state');
const progressWrap = document.getElementById('compute-progress');
const progressBar = document.getElementById('compute-progress-bar');
const progressLabel = document.getElementById('compute-progress-label');

const glRenderer = new SpectrogramRenderer(glCanvas);
const overlayRenderer = new OverlayRenderer(overlayCanvas);

let layout = null;
let crosshair = { active: false, x: 0, y: 0 };
let needsRender = true;
let jobCounter = 0;
let streamSessionId = 0;
let liveDuration = 0;

// On-demand lazy tile scheduler state (for arbitrarily long offline files)
let tileEpoch = 0;
let tilePlan = null;
let inFlightTile = null;
let tileQueue = [];
let visibleTileSet = new Set();

// DSP Web Worker (versioned URL avoids stale browser worker caches across updates)
const dspWorker = new Worker(new URL('./dsp/dsp-worker.js', import.meta.url), {
  type: 'module',
});

// UI Controllers
const controls = new ControlsController({
  state,
  onDspChange: () => {
    if (micRecorder.isRecording) {
      restartLiveStream();
    } else if (state.hasAudio) {
      runOfflineAnalysis();
    }
  },
  onDisplayChange: () => {
    updateLayout();
    requestRender();
  },
  onColormapChange: () => {
    const isRainbow =
      (state.transform === 'linear' || state.transform === 'log') &&
      state.stftDisplay === 'rainbowgram';
    const activeMap = isRainbow ? state.rainbowColormap : state.colormap;
    glRenderer.setColormap(activeMap, state.colormapInvert);
    updateLayout();
    requestRender();
  },
  onAutoDb: () => {
    const { dbMin, dbMax } = glRenderer.computeAutoDbRange();
    state.dbMin = dbMin;
    state.dbMax = dbMax;
    controls.syncFromState();
    requestRender();
  },
});

const transport = new TransportController({
  onLoadUrl: async (url) => {
    await stopRecordingIfActive();
    transport.setStatus('Fetching and decoding audio URL…', 'info');
    try {
      const info = await audioEngine.loadFromUrl(url);
      onAudioLoaded(info);
      transport.setStatus('');
    } catch (err) {
      transport.setStatus(err.message || 'Failed to load audio URL.', 'error');
    }
  },
  onLoadFile: async (file) => {
    await stopRecordingIfActive();
    transport.setStatus(`Decoding "${file.name}"…`, 'info');
    try {
      const info = await audioEngine.loadFromFile(file);
      onAudioLoaded(info);
      transport.setStatus('');
    } catch (err) {
      transport.setStatus(err.message || 'Failed to decode audio file.', 'error');
    }
  },
  onToggleMic: async (opts) => {
    if (micRecorder.isRecording) {
      await stopRecordingAndLoadBuffer();
    } else {
      await startMicRecording(opts);
    }
  },
  onLoadDemo: async (demoId) => {
    await stopRecordingIfActive();
    try {
      const ctx = audioEngine.getContext();
      const { buffer, label } = generateTestSignal(ctx, demoId);
      const info = audioEngine.loadFromAudioBuffer(buffer, label);
      onAudioLoaded(info);
      transport.setStatus('');
    } catch (err) {
      transport.setStatus(err.message || 'Could not generate demo signal.', 'error');
    }
  },
  onTogglePlay: async () => {
    if (micRecorder.isRecording || !state.hasAudio) return;
    if (audioEngine.isPlaying) {
      audioEngine.pause();
      transport.setPlaying(false);
    } else {
      await audioEngine.play();
      transport.setPlaying(true);
    }
    requestRender();
  },
  onSeek: (timeSec) => {
    if (micRecorder.isRecording || !state.hasAudio) return;
    audioEngine.seek(timeSec);
    requestRender();
  },
  onStepTime: (deltaSec) => {
    if (micRecorder.isRecording || !state.hasAudio) return;
    audioEngine.seek(audioEngine.getCurrentTime() + deltaSec);
    requestRender();
  },
  onPlaybackRate: (rate) => {
    audioEngine.setPlaybackRate(rate);
  },
  onLoop: (enabled) => {
    audioEngine.setLoop(enabled);
  },
  onStereoMode: (mode, mappedMonitorMode) => {
    state.stereoMode = mode;
    if (mappedMonitorMode) {
      state.monitorMode = mappedMonitorMode;
      audioEngine.setMonitorMode(mappedMonitorMode);
    }
    audioEngine.setStereoMode(mode);
    micRecorder.setStereoMode(mode);
    if (state.isStereo) {
      const chTag = mode === 'lr' ? 'Stereo (L/R)' : 'Stereo (M/S)';
      if (micRecorder.isRecording) {
        transport.setSourceTitle(
          `Live Mic · ${chTag} · ${(state.sampleRate / 1000).toFixed(1)} kHz · ${micRecorder.maxDurationSec}s buf`
        );
        restartLiveStream();
      } else if (state.hasAudio) {
        transport.setSourceTitle(
          `${audioEngine.sourceLabel || 'Audio'} · ${chTag} · ${(state.sampleRate / 1000).toFixed(1)} kHz`
        );
        runOfflineAnalysis();
      }
    }
    updateLayout();
    requestRender();
  },
  onMonitorMode: (mode) => {
    state.monitorMode = mode;
    audioEngine.setMonitorMode(mode);
    updateLayout();
    requestRender();
  },
  onZoomViewDuration: (factor) => {
    state.viewDuration = Math.max(0.5, Math.min(60, state.viewDuration * factor));
    controls.syncFromState();
    requestRender();
  },
  onExportPng: () => {
    if (!state.hasSpectrogram) {
      transport.setStatus('Load or record audio before exporting a PNG.', 'info');
      return;
    }
    // Render a fresh frame synchronously (without transient crosshair) before capture
    const prevCrosshair = crosshair;
    crosshair = { active: false, x: 0, y: 0 };
    renderFrame();
    exportSpectrogramPNG({
      glCanvas,
      overlayCanvas,
      state,
      meta: glRenderer.meta,
      sourceLabel: audioEngine.sourceLabel || 'Recording',
      currentTime: micRecorder.isRecording ? liveDuration : audioEngine.getCurrentTime(),
    });
    crosshair = prevCrosshair;
    requestRender();
  },
  onExportWav: () => {
    if (micRecorder.isRecording) {
      transport.setStatus('Click Stop & Freeze first to export the captured microphone audio as WAV.', 'info');
      return;
    }
    if (!audioEngine.audioBuffer) {
      transport.setStatus('Load or record audio before exporting a WAV file.', 'info');
      return;
    }
    exportAudioWAV(audioEngine.audioBuffer, audioEngine.sourceLabel || 'audio');
  },
  onLayoutChange: () => {
    updateLayout();
    requestRender();
  },
});

audioEngine.onEnded = () => {
  transport.setPlaying(false);
  requestRender();
};

// Pointer / Touch / Wheel interactions on spectrogram canvas
new CanvasInteractionController({
  element: overlayCanvas,
  getLayout: () => layout,
  getViewDuration: () => state.viewDuration,
  getViewWindow: () => {
    const isRec = micRecorder.isRecording;
    const cur = isRec ? liveDuration : audioEngine.getCurrentTime();
    const dur = isRec ? liveDuration : audioEngine.duration;
    return computeViewWindow(cur, dur, state.viewDuration, isRec);
  },
  getCurrentTime: () => (micRecorder.isRecording ? liveDuration : audioEngine.getCurrentTime()),
  isRecording: () => micRecorder.isRecording,
  onScrub: (t) => {
    if (!state.hasAudio) return;
    audioEngine.seek(t);
    requestRender();
  },
  onZoomViewDuration: (nextDur) => {
    state.viewDuration = nextDur;
    controls.syncFromState();
    requestRender();
  },
  onCrosshair: (ch) => {
    crosshair = ch;
    requestRender();
  },
});

// Quick-start buttons inside empty state overlay
document.getElementById('empty-btn-demo')?.addEventListener('click', () => {
  transport.cb.onLoadDemo('ms-demo');
});
document.getElementById('empty-btn-file')?.addEventListener('click', () => {
  document.getElementById('input-audio-file')?.click();
});
document.getElementById('empty-btn-mic')?.addEventListener('click', () => {
  transport.setActiveSourceTab('mic');
  transport.cb.onToggleMic(transport.getMicOptions());
});

// Worker message handler
dspWorker.onmessage = (event) => {
  const msg = event.data;
  if (!msg) return;

  switch (msg.type) {
    case 'progress': {
      if (msg.jobId !== jobCounter) return;
      showProgress(msg.progress, `Computing ${state.transform.toUpperCase()}…`);
      break;
    }

    case 'result': {
      if (msg.jobId !== jobCounter) return;
      hideProgress();
      glRenderer.setData({
        channels: msg.channels,
        auxChannels: msg.auxChannels || null,
        nFrames: msg.nFrames,
        nBins: msg.nBins,
        meta: msg.meta,
        binFreqs: msg.binFreqs,
      });
      state.hasSpectrogram = true;
      emptyStateEl.hidden = true;
      controls.updateDspSummary(msg.meta, msg.elapsedMs);
      updateLayout();
      requestRender();
      break;
    }

    case 'tile_result': {
      if (msg.epoch !== tileEpoch || !tilePlan) return;
      inFlightTile = null;
      glRenderer.setLazyTile({
        tileIdx: msg.tileIdx,
        frameStart: msg.frameStart,
        frameCount: msg.frameCount,
        nBins: msg.nBins,
        meta: msg.meta,
        binFreqs: msg.binFreqs,
        channels: msg.channels,
        auxChannels: msg.auxChannels || null,
        protectSet: visibleTileSet,
      });
      state.hasSpectrogram = true;
      emptyStateEl.hidden = true;
      const tileNote =
        tilePlan.totalTiles > 1
          ? `${glRenderer.cachedTileCount}/${tilePlan.totalTiles} tiles`
          : null;
      controls.updateDspSummary(msg.meta, msg.elapsedMs, tileNote);
      updateLayout();
      requestRender();

      // Re-evaluate visible + prefetch queue and dispatch next tile if needed
      const cur = audioEngine.getCurrentTime();
      const { tStart, tEnd } = computeViewWindow(cur, audioEngine.duration, state.viewDuration, false);
      ensureVisibleTiles(tStart, tEnd);
      break;
    }

    case 'stream_ready': {
      if (msg.streamId !== streamSessionId) return;
      glRenderer.initStream({
        numChannels: state.numChannels,
        nBins: msg.nBins,
        meta: msg.meta,
        binFreqs: msg.binFreqs,
        maxDurationSec: micRecorder.maxDurationSec,
        timeOrigin: msg.timeOrigin || 0,
      });
      state.hasSpectrogram = true;
      emptyStateEl.hidden = true;
      controls.updateDspSummary(msg.meta);
      updateLayout();
      requestRender();
      break;
    }

    case 'stream_frames': {
      if (!micRecorder.isRecording || msg.streamId !== streamSessionId) return;
      glRenderer.appendStreamFrames(msg.channels, msg.frameCount, msg.auxChannels || null);
      if (glRenderer.meta) {
        liveDuration = glRenderer.timeOrigin + glRenderer.nFrames * glRenderer.meta.hopSeconds;
      }
      requestRender();
      break;
    }

    case 'error': {
      hideProgress();
      transport.setStatus(`DSP error: ${msg.message}`, 'error');
      break;
    }
  }
};

dspWorker.onerror = (err) => {
  hideProgress();
  transport.setStatus(`Worker error: ${err.message || 'Failed to execute DSP worker.'}`, 'error');
};

function getDspParamsSnapshot() {
  return {
    transform: state.transform,
    stftDisplay: state.stftDisplay,
    windowType: state.windowType,
    kaiserBeta: state.kaiserBeta,
    windowMs: state.windowMs,
    hopMs: state.hopMs,
    zeroPadFactor: state.zeroPadFactor,
    nMels: state.nMels,
    melScale: state.melScale,
    melFMin: state.melFMin,
    melFMax: state.melFMax,
    cqtFMin: state.cqtFMin,
    binsPerOctave: state.binsPerOctave,
    cqtOctaves: state.cqtOctaves,
    chromaBins: state.chromaBins,
    chromaFMin: state.chromaFMin,
    chromaOctaves: state.chromaOctaves,
    chromaNormalize: state.chromaNormalize,
  };
}

function onAudioLoaded(info) {
  const prevNyq = state.sampleRate / 2;
  const newNyq = info.sampleRate / 2;

  state.sampleRate = info.sampleRate;
  state.numChannels = info.numChannels;
  state.isStereo = info.isStereo;
  state.hasAudio = true;
  emptyStateEl.hidden = true;

  // Keep fMax synced to Nyquist if it was previously at Nyquist or exceeds new Nyquist
  if (Math.abs(state.dispFMax - prevNyq) < 5 || state.dispFMax > newNyq) {
    state.dispFMax = newNyq;
  }
  if (Math.abs(state.melFMax - prevNyq) < 5 || state.melFMax > newNyq) {
    state.melFMax = newNyq;
  }

  controls.syncFromState();
  transport.setStereoAvailable(info.isStereo);
  transport.setPlaying(false);
  const chTag = state.stereoMode === 'lr' ? 'Stereo (L/R)' : 'Stereo (M/S)';
  transport.setSourceTitle(
    `${info.label} · ${info.isStereo ? chTag : 'Mono'} · ${(info.sampleRate / 1000).toFixed(1)} kHz`
  );
  transport.updateTime(0, info.duration);

  runOfflineAnalysis();
}

function runOfflineAnalysis() {
  if (!state.hasAudio) return;
  tileEpoch++;
  inFlightTile = null;
  tileQueue = [];
  visibleTileSet.clear();

  const params = getDspParamsSnapshot();
  tilePlan = computeTilePlan(audioEngine.sampleRate, audioEngine.sampleLength, params);

  // Cache up to ~12 tiles (~2 minutes of audio) in GPU/RAM via LRU eviction
  const maxCachedTiles = Math.max(8, Math.min(16, Math.ceil((state.viewDuration * 2.5) / 10) + 4));
  glRenderer.initLazyTiles({
    numChannels: state.numChannels,
    totalFrames: tilePlan.totalFrames,
    chunkFrames: tilePlan.chunkFrames,
    maxCachedTiles,
  });

  const cur = audioEngine.getCurrentTime();
  const { tStart, tEnd } = computeViewWindow(cur, audioEngine.duration, state.viewDuration, false);
  ensureVisibleTiles(tStart, tEnd);
  requestRender();
}

function ensureVisibleTiles(tStart, tEnd) {
  if (!state.hasAudio || micRecorder.isRecording || !tilePlan || !glRenderer.isLazy) return;

  const tileSec = tilePlan.chunkFrames * tilePlan.hopSeconds;
  const maxIdx = tilePlan.totalTiles - 1;
  const firstVis = Math.max(0, Math.min(maxIdx, Math.floor(tStart / tileSec)));
  const lastVis = Math.max(firstVis, Math.min(maxIdx, Math.floor(Math.max(0, tEnd - 1e-6) / tileSec)));

  visibleTileSet = new Set();
  for (let idx = firstVis; idx <= lastVis; idx++) {
    visibleTileSet.add(idx);
  }

  // Prioritize visible missing tiles closest to view center, then 1 tile ahead & behind
  const centerIdx = (firstVis + lastVis) / 2;
  const missingVisible = [];
  for (let idx = firstVis; idx <= lastVis; idx++) {
    if (!glRenderer.hasLazyTile(idx)) {
      missingVisible.push(idx);
    }
  }
  missingVisible.sort((a, b) => Math.abs(a - centerIdx) - Math.abs(b - centerIdx));

  const prefetch = [];
  if (lastVis + 1 <= maxIdx && !glRenderer.hasLazyTile(lastVis + 1)) {
    prefetch.push(lastVis + 1);
  }
  if (firstVis - 1 >= 0 && !glRenderer.hasLazyTile(firstVis - 1)) {
    prefetch.push(firstVis - 1);
  }

  // Show progress indicator only when a currently visible tile is still computing
  if (missingVisible.length > 0) {
    const totalVis = lastVis - firstVis + 1;
    const readyVis = totalVis - missingVisible.length;
    showProgress(
      Math.max(0.15, readyVis / Math.max(1, totalVis)),
      `Computing ${state.transform.toUpperCase()}…`
    );
  } else {
    hideProgress();
  }

  tileQueue = [];
  for (const idx of missingVisible) {
    if (idx !== inFlightTile) tileQueue.push(idx);
  }
  for (const idx of prefetch) {
    if (idx !== inFlightTile) tileQueue.push(idx);
  }

  pumpTileQueue();
}

function pumpTileQueue() {
  if (inFlightTile !== null || tileQueue.length === 0 || !tilePlan || !state.hasAudio) return;

  const tileIdx = tileQueue.shift();
  if (glRenderer.hasLazyTile(tileIdx)) {
    pumpTileQueue();
    return;
  }

  inFlightTile = tileIdx;
  const frameStart = tileIdx * tilePlan.chunkFrames;
  const frameCount = Math.min(tilePlan.chunkFrames, tilePlan.totalFrames - frameStart);
  const firstCenter = frameStart * tilePlan.hopLength;
  const lastCenter = (frameStart + frameCount - 1) * tilePlan.hopLength;

  const align = tilePlan.sliceAlign || 1;
  const rawStart = Math.max(0, firstCenter - tilePlan.padSamples);
  const sliceStartSample = Math.floor(rawStart / align) * align;
  const sliceEndSample = Math.min(audioEngine.sampleLength, lastCenter + tilePlan.padSamples + 1);
  const channels = audioEngine.extractAnalysisSlice(sliceStartSample, sliceEndSample);
  const transferables = channels.map((c) => c.buffer);

  dspWorker.postMessage(
    {
      type: 'analyze_tile',
      epoch: tileEpoch,
      tileIdx,
      frameStart,
      frameCount,
      sliceStartSample,
      channels,
      sampleRate: audioEngine.sampleRate,
      params: getDspParamsSnapshot(),
    },
    transferables
  );
}

async function startMicRecording(opts = {}) {
  const autoStart = Boolean(opts.autoStart);
  audioEngine.pause();
  transport.setPlaying(false);
  if (!autoStart) {
    transport.setStatus('Requesting microphone access…', 'info');
  }

  try {
    const info = await micRecorder.start(opts);
    if (!info) return;

    const prevNyq = state.sampleRate / 2;
    const newNyq = info.sampleRate / 2;
    state.sampleRate = info.sampleRate;
    state.numChannels = info.numChannels;
    state.isStereo = info.isStereo;
    state.hasAudio = false;
    emptyStateEl.hidden = true;
    tileEpoch++;
    tilePlan = null;
    inFlightTile = null;
    tileQueue = [];
    liveDuration = 0;

    if (Math.abs(state.dispFMax - prevNyq) < 5 || state.dispFMax > newNyq) {
      state.dispFMax = newNyq;
    }
    if (Math.abs(state.melFMax - prevNyq) < 5 || state.melFMax > newNyq) {
      state.melFMax = newNyq;
    }

    controls.syncFromState();
    transport.setRecording(true);
    transport.setStereoAvailable(info.isStereo);
    const chTag = state.stereoMode === 'lr' ? 'Stereo (L/R)' : 'Stereo (M/S)';
    transport.setSourceTitle(
      `Live Mic (${info.deviceLabel}) · ${info.isStereo ? chTag : 'Mono'} · ${(info.sampleRate / 1000).toFixed(1)} kHz · ${info.maxDurationSec}s buf`
    );

    if (info.contextSuspended) {
      transport.setStatus('Microphone active — click or tap anywhere to resume live audio.', 'info');
      const resumeOnGesture = () => {
        audioEngine.ensureContext().then(() => {
          if (micRecorder.isRecording) transport.setStatus('');
        }).catch(() => {});
      };
      window.addEventListener('pointerdown', resumeOnGesture, { once: true });
      window.addEventListener('keydown', resumeOnGesture, { once: true });
    } else {
      transport.setStatus('');
    }

    streamSessionId++;
    const activeStreamId = streamSessionId;
    dspWorker.postMessage({
      type: 'stream_init',
      streamId: activeStreamId,
      timeOrigin: 0,
      sampleRate: info.sampleRate,
      numChannels: info.numChannels,
      params: getDspParamsSnapshot(),
    });

    micRecorder.onPcmChunk = (analysisChannels, totalSamples, rmsDb) => {
      transport.setMicLevel(rmsDb);
      const transferables = analysisChannels.map((c) => c.buffer);
      dspWorker.postMessage(
        {
          type: 'stream_push',
          streamId: streamSessionId,
          channels: analysisChannels,
        },
        transferables
      );
    };

    requestRender();
  } catch (err) {
    transport.setRecording(false);
    if (autoStart) {
      if (!state.hasAudio && !state.hasSpectrogram) {
        emptyStateEl.hidden = false;
      }
    } else {
      transport.setStatus(err.message || 'Microphone start failed.', 'error');
    }
  }
}

function restartLiveStream() {
  if (!micRecorder.isRecording) return;
  streamSessionId++;
  const sid = streamSessionId;

  // Back-fill the visible left half of the sliding window from the rolling PCM ring buffer
  const seedSec = Math.min(micRecorder.maxDurationSec, state.viewDuration * 0.55);
  const seed = micRecorder.getRecentAnalysisChannels(seedSec);
  const currentLive = Math.max(liveDuration, micRecorder.totalSamples / micRecorder.sampleRate);
  const timeOrigin = Math.max(0, currentLive - seed.durationSec);

  dspWorker.postMessage({
    type: 'stream_init',
    streamId: sid,
    timeOrigin,
    sampleRate: micRecorder.sampleRate,
    numChannels: micRecorder.numChannels,
    params: getDspParamsSnapshot(),
  });

  if (seed.channels) {
    const transferables = seed.channels.map((c) => c.buffer);
    dspWorker.postMessage(
      {
        type: 'stream_push',
        streamId: sid,
        channels: seed.channels,
      },
      transferables
    );
  }
}

async function stopRecordingAndLoadBuffer() {
  micRecorder.onPcmChunk = null;
  dspWorker.postMessage({ type: 'stream_stop' });
  const result = micRecorder.stop();
  transport.setRecording(false);

  if (!result || !result.buffer) {
    transport.setStatus('No microphone audio captured.', 'info');
    return;
  }

  const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const info = audioEngine.loadFromAudioBuffer(result.buffer, `Mic Capture ${stamp}`);
  onAudioLoaded(info);
  const capNote = result.wasCapped ? ` (most recent ${result.maxDurationSec}s buffer cap)` : '';
  transport.setStatus(
    `Captured ${info.duration.toFixed(1)}s${capNote} — ready for playback, scrubbing & re-analysis.`,
    'success'
  );
  setTimeout(() => transport.setStatus(''), 4500);
}

async function stopRecordingIfActive() {
  if (!micRecorder.isRecording) return;
  micRecorder.onPcmChunk = null;
  dspWorker.postMessage({ type: 'stream_stop' });
  micRecorder.stop();
  transport.setRecording(false);
}

function showProgress(fraction, label) {
  progressWrap.hidden = false;
  progressBar.style.width = `${Math.max(4, Math.min(100, Math.round(fraction * 100)))}%`;
  progressLabel.textContent = label || 'Computing…';
}

function hideProgress() {
  progressWrap.hidden = true;
}

function updateLayout() {
  const rect = viewportEl.getBoundingClientRect();
  const w = Math.max(100, rect.width);
  const h = Math.max(120, rect.height);
  layout = computeLayout(
    w,
    h,
    state.numChannels,
    state.transform,
    state.monitorMode,
    state.stereoMode,
    state.stftDisplay
  );
  transport.syncTimelineLayout(layout);
}

function requestRender() {
  needsRender = true;
}

function renderFrame() {
  if (!layout) updateLayout();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const isRec = micRecorder.isRecording;
  const currentTime = isRec ? liveDuration : audioEngine.getCurrentTime();
  const duration = isRec ? liveDuration : audioEngine.duration;
  const { tStart, tEnd } = computeViewWindow(currentTime, duration, state.viewDuration, isRec);

  if (!isRec && state.hasAudio && tilePlan) {
    ensureVisibleTiles(tStart, tEnd);
  }

  glRenderer.render({
    dpr,
    width: layout.width,
    height: layout.height,
    panes: layout.panes,
    tStart,
    tEnd,
    transform: state.transform,
    dispFMin: state.dispFMin,
    dispFMax: state.dispFMax,
    dbMin: state.dbMin,
    dbMax: state.dbMax,
    smooth: state.smooth,
    stftDisplay: state.stftDisplay,
  });

  overlayRenderer.render({
    layout,
    dpr,
    state,
    renderer: glRenderer,
    currentTime,
    duration,
    tStart,
    tEnd,
    isRecording: isRec,
    crosshair,
  });

  transport.updateTime(currentTime, duration, isRec ? micRecorder.maxDurationSec : null, tStart, tEnd);
}

// Animation loop: renders continuously while playing/recording, on-demand when idle
function tick() {
  if (audioEngine.isPlaying || micRecorder.isRecording || needsRender) {
    needsRender = false;
    renderFrame();
  }
  requestAnimationFrame(tick);
}

// Responsive ResizeObserver
const resizeObserver = new ResizeObserver(() => {
  updateLayout();
  requestRender();
});
resizeObserver.observe(viewportEl);

// Initialize desktop drawer open by default on wide, non-short screens (without initial transition flash)
transport.setStereoAvailable(false);
if (window.innerWidth > 900 && window.innerHeight > 540) {
  transport.openDrawer({ immediate: true });
}
requestAnimationFrame(() => {
  document.body.classList.add('ui-ready');
});

updateLayout();
requestAnimationFrame(tick);

// Auto-configure from query string (?url=, ?demo=, ?transform=, ?cmap=, ?t=)
const query = new URLSearchParams(window.location.search);
const qTransform = query.get('transform');
if (qTransform && ['linear', 'log', 'mel', 'cqt', 'chroma'].includes(qTransform)) {
  state.transform = qTransform;
  if (qTransform === 'log' && state.dispFMin < 10) state.dispFMin = 20;
}
const qCmap = query.get('cmap');
if (qCmap) {
  state.colormap = qCmap;
  glRenderer.setColormap(state.colormap, state.colormapInvert);
}
const qStereo = query.get('stereo');
if (qStereo === 'lr' || qStereo === 'ms') {
  state.stereoMode = qStereo;
  audioEngine.setStereoMode(qStereo);
  micRecorder.setStereoMode(qStereo);
  transport.setStereoMode(qStereo);
}
const qView = parseFloat(query.get('view'));
if (Number.isFinite(qView) && qView >= 0.5 && qView <= 60) {
  state.viewDuration = qView;
}
controls.syncFromState();

const initialTime = parseFloat(query.get('t'));
const initialUrl = query.get('url');
const initialDemo = query.get('demo');

if (initialUrl) {
  const urlInput = document.getElementById('input-audio-url');
  if (urlInput) urlInput.value = initialUrl;
  transport.setActiveSourceTab('url');
  transport.cb.onLoadUrl(initialUrl).then(() => {
    if (Number.isFinite(initialTime) && initialTime > 0) {
      audioEngine.seek(initialTime);
      requestRender();
    }
  });
} else if (initialDemo) {
  const demoSel = document.getElementById('select-demo-signal');
  if (demoSel) demoSel.value = initialDemo;
  transport.setActiveSourceTab('demo');
  transport.cb.onLoadDemo(initialDemo).then(() => {
    if (Number.isFinite(initialTime) && initialTime > 0) {
      audioEngine.seek(initialTime);
      requestRender();
    }
  });
} else {
  // Auto-start live microphone listening by default (falls back to welcome card if denied/unavailable)
  transport.setActiveSourceTab('mic');
  startMicRecording({ ...transport.getMicOptions(), autoStart: true });
}

// PWA Service Worker registration (HTTPS production only, to avoid sticky SW caches during local dev)
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  });
}
