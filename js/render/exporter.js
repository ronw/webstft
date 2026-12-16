/**
 * Exporters for WebSTFT:
 * 1. Composite PNG spectrogram export (WebGL + HiDPI overlay + metadata banner).
 * 2. Standard 16-bit PCM RIFF/WAVE (.wav) audio export from any loaded or captured AudioBuffer.
 */

import { formatTime } from './overlay-renderer.js';

function sanitizeFileStem(label, fallback = 'audio') {
  return (
    (label || fallback)
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || fallback
  );
}

function triggerBlobDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function exportSpectrogramPNG({ glCanvas, overlayCanvas, state, meta, sourceLabel, currentTime }) {
  const headerH = 44;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const outW = glCanvas.width;
  const outH = glCanvas.height + Math.round(headerH * dpr);

  const off = document.createElement('canvas');
  off.width = outW;
  off.height = outH;
  const ctx = off.getContext('2d');

  // Background
  ctx.fillStyle = '#0d1117';
  ctx.fillRect(0, 0, outW, outH);

  // Header metadata banner
  ctx.save();
  ctx.scale(dpr, dpr);
  const cssW = outW / dpr;

  ctx.fillStyle = '#161b22';
  ctx.fillRect(0, 0, cssW, headerH);
  ctx.strokeStyle = '#30363d';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, headerH - 0.5);
  ctx.lineTo(cssW, headerH - 0.5);
  ctx.stroke();

  const title = `WebSTFT — ${sourceLabel || 'Audio'}`;
  ctx.fillStyle = '#e6edf3';
  ctx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(title, 14, 8);

  const stftModeSuffix =
    state.stftDisplay === 'rainbowgram'
      ? ' · Rainbowgram'
      : state.stftDisplay === 'if_dev'
        ? ' · Instantaneous Frequency'
        : state.stftDisplay === 'group_delay'
          ? ' · Group Delay'
          : '';
  const transformLabels = {
    linear: `Linear STFT${stftModeSuffix}`,
    log: `Log-Freq STFT${stftModeSuffix}`,
    mel: `${state.melScale === 'erb' ? 'ERB' : state.melScale === 'bark' ? 'Bark' : 'Mel'} (${state.nMels} bands${state.melScale === 'slaney' || state.melScale === 'htk' ? `, ${state.melScale}` : ''})`,
    cqt: `Constant-Q (${state.binsPerOctave} bpo, ${meta?.octaves || state.cqtOctaves} oct)`,
    chroma: `Chroma (${state.chromaBins} bins, ${meta?.octaves || state.chromaOctaves} oct${state.chromaNormalize ? ', norm' : ''})`,
  };

  const isLR = state.stereoMode === 'lr';
  const channelLabel =
    state.numChannels > 1
      ? state.monitorMode === 'mid' || state.monitorMode === 'left'
        ? isLR
          ? 'Left (L)'
          : 'Mid (L+R)/2'
        : state.monitorMode === 'side' || state.monitorMode === 'right'
          ? isLR
            ? 'Right (R)'
            : 'Side (L−R)/2'
          : isLR
            ? 'Stereo (L/R)'
            : 'Stereo (M/S)'
      : 'Mono';

  const activeStftDisplay =
    state.transform === 'linear' || state.transform === 'log'
      ? state.stftDisplay || 'magnitude'
      : 'magnitude';
  const colorLabel =
    activeStftDisplay === 'rainbowgram'
      ? `${state.rainbowColormap || 'twilight_shifted'} [${state.dbMin}..${state.dbMax} dB]`
      : activeStftDisplay === 'if_dev' || activeStftDisplay === 'group_delay'
        ? `brightness [${state.dbMin}..${state.dbMax} dB]`
        : `${state.colormap} [${state.dbMin}..${state.dbMax} dB]`;

  const parts = [
    transformLabels[state.transform] || state.transform,
    channelLabel,
    state.transform === 'cqt' || state.transform === 'chroma'
      ? `hop ${state.hopMs} ms`
      : `win ${state.windowMs} ms (${state.windowType}) · hop ${state.hopMs} ms · Nfft ${meta?.fftSize || '—'}`,
    meta ? `${(meta.sampleRate / 1000).toFixed(1)} kHz` : '',
    `t = ${formatTime(currentTime, true)} (±${(state.viewDuration / 2).toFixed(1)}s)`,
    colorLabel,
  ].filter(Boolean);

  ctx.fillStyle = '#8b949e';
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillText(parts.join('  |  '), 14, 25);
  ctx.restore();

  // Composite spectrogram + overlay below header
  const offsetY = Math.round(headerH * dpr);
  ctx.drawImage(glCanvas, 0, offsetY);
  ctx.drawImage(overlayCanvas, 0, offsetY);

  const safeName = sanitizeFileStem(sourceLabel, 'spectrogram');
  const fileName = `webstft_${safeName}_${state.transform}_${currentTime.toFixed(1)}s.png`;

  off.toBlob((blob) => {
    if (blob) triggerBlobDownload(blob, fileName);
  }, 'image/png');
}

/**
 * Encode an AudioBuffer (or AudioBuffer-like object) to a 16-bit PCM RIFF/WAVE ArrayBuffer.
 * Preserves original sample rate and channel count (mono or stereo).
 * @param {{ numberOfChannels: number, length: number, sampleRate: number, getChannelData: (ch: number) => Float32Array }} audioBuffer
 * @returns {ArrayBuffer}
 */
export function encodeAudioBufferToWav(audioBuffer) {
  const numChannels = Math.max(1, Math.min(2, audioBuffer.numberOfChannels));
  const numFrames = audioBuffer.length;
  const sampleRate = Math.round(audioBuffer.sampleRate);
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) >> 3;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = numFrames * blockAlign;

  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  // RIFF header
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');

  // fmt chunk
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM audio format = 1
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  // data chunk
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  const channels = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(audioBuffer.getChannelData(ch));
  }

  let offset = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      let s = channels[ch][i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      const pcm = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
      view.setInt16(offset, pcm, true);
      offset += 2;
    }
  }

  return buffer;
}

/**
 * Trigger browser download of the given AudioBuffer as a 16-bit PCM .wav file.
 */
export function exportAudioWAV(audioBuffer, sourceLabel) {
  if (!audioBuffer || audioBuffer.length === 0) return false;
  const wavBuffer = encodeAudioBufferToWav(audioBuffer);
  const blob = new Blob([wavBuffer], { type: 'audio/wav' });
  const safeName = sanitizeFileStem(sourceLabel, 'audio').replace(/\.wav$/i, '');
  triggerBlobDownload(blob, `webstft_${safeName}.wav`);
  return true;
}
