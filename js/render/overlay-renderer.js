/**
 * HiDPI 2D Canvas overlay renderer for WebSTFT.
 * Draws frequency axes (Linear Hz, Log Hz, Mel Hz, CQT musical notes),
 * shared time axis, Mid/Side channel badges, centered playhead, out-of-bounds
 * shading, dB colorbar, and synchronized interactive crosshair telemetry.
 */

import { hzToMel, melToHz } from '../dsp/mel.js';
import { getColormapLUT } from './colormaps.js';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/**
 * Convert frequency in Hz to musical note name + cents deviation.
 */
export function freqToNote(hz) {
  if (!Number.isFinite(hz) || hz < 8) return '';
  const midiFloat = 69 + 12 * Math.log2(hz / 440);
  const midi = Math.round(midiFloat);
  const cents = Math.round((midiFloat - midi) * 100);
  const noteIdx = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  const sign = cents >= 0 ? '+' : '';
  return `${NOTE_NAMES[noteIdx]}${octave} ${sign}${cents}¢`;
}

export function freqToShortNote(hz) {
  if (!Number.isFinite(hz) || hz < 8) return '';
  const midi = Math.round(69 + 12 * Math.log2(hz / 440));
  const noteIdx = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES[noteIdx]}${octave}`;
}

export function formatFreq(hz) {
  if (hz >= 10000) return `${(hz / 1000).toFixed(1)}k`;
  if (hz >= 1000) {
    const k = hz / 1000;
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`;
  }
  return hz >= 100 ? `${Math.round(hz)}` : `${hz.toFixed(hz < 10 ? 1 : 0)}`;
}

function formatCqtHz(hz) {
  if (hz >= 1000) return `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)}k`;
  if (hz >= 100) return `${Math.round(hz)}Hz`;
  return `${hz.toFixed(1)}Hz`;
}

export function formatTime(sec, showMillis = false) {
  const neg = sec < 0;
  const abs = Math.abs(sec);
  const mins = Math.floor(abs / 60);
  const rem = abs - mins * 60;
  const sStr = showMillis ? rem.toFixed(2).padStart(5, '0') : rem.toFixed(1).padStart(4, '0');
  const prefix = neg ? '-' : '';
  return mins > 0 ? `${prefix}${mins}:${sStr}` : `${prefix}${rem.toFixed(showMillis ? 2 : 1)}s`;
}

/**
 * Compute visible time range [tStart, tEnd] for the spectrogram:
 * - Live recording: pins left at 0 while currentTime <= W/2, then scrolls centered.
 * - Short offline signal (duration <= W): fits the entire signal [0, duration] without shifting.
 * - Longer offline signal (duration > W): pins [0, W] at start, scrolls centered in middle,
 *   and pins [duration - W, duration] at end.
 */
export function computeViewWindow(currentTime, duration, viewDuration, isRecording) {
  const W = Math.max(0.1, Number(viewDuration) || 10);
  const halfW = W / 2;

  if (isRecording) {
    if (currentTime <= halfW) {
      return { tStart: 0, tEnd: W, isPinnedFull: false };
    }
    return { tStart: currentTime - halfW, tEnd: currentTime + halfW, isPinnedFull: false };
  }

  if (duration > 0 && duration <= W) {
    return { tStart: 0, tEnd: duration, isPinnedFull: true };
  }

  if (duration > W) {
    const tStart = Math.max(0, Math.min(duration - W, currentTime - halfW));
    return { tStart, tEnd: tStart + W, isPinnedFull: false };
  }

  return { tStart: 0, tEnd: W, isPinnedFull: false };
}

/**
 * Compute responsive layout geometry (CSS pixels) for Mono, Stereo (Mid & Side or Left & Right),
 * or soloed single-pane channel view.
 */
export function computeLayout(
  width,
  height,
  numChannels,
  transform = 'mel',
  monitorMode = 'stereo',
  stereoMode = 'ms',
  stftDisplay = 'magnitude'
) {
  const compact = width < 640;
  const isCqt = transform === 'cqt';
  const isBivariate =
    (transform === 'linear' || transform === 'log') &&
    (stftDisplay === 'rainbowgram' || stftDisplay === 'if_dev' || stftDisplay === 'group_delay');
  const marginLeft = isCqt ? (compact ? 68 : 88) : compact ? 46 : 58;
  const marginRight = isBivariate ? (compact ? 82 : 98) : compact ? 48 : 58;
  const marginTop = 14;
  const marginBottom = 38;
  const showDual = numChannels > 1 && monitorMode === 'stereo';
  const paneGap = showDual ? (compact ? 14 : 18) : 0;

  const plotW = Math.max(40, width - marginLeft - marginRight);
  const totalPlotH = Math.max(40, height - marginTop - marginBottom);

  const isLR = stereoMode === 'lr';
  const ch0Label = isLR ? 'LEFT  (L)' : 'MID  (L+R)/2';
  const ch1Label = isLR ? 'RIGHT  (R)' : 'SIDE  (L−R)/2';

  const panes = [];
  if (numChannels <= 1) {
    panes.push({
      x: marginLeft,
      y: marginTop,
      w: plotW,
      h: totalPlotH,
      channel: 0,
      label: 'MONO',
    });
  } else if (monitorMode === 'mid' || monitorMode === 'left') {
    panes.push({
      x: marginLeft,
      y: marginTop,
      w: plotW,
      h: totalPlotH,
      channel: 0,
      label: ch0Label,
    });
  } else if (monitorMode === 'side' || monitorMode === 'right') {
    panes.push({
      x: marginLeft,
      y: marginTop,
      w: plotW,
      h: totalPlotH,
      channel: 1,
      label: ch1Label,
    });
  } else {
    const paneH = Math.max(20, (totalPlotH - paneGap) / 2);
    panes.push({
      x: marginLeft,
      y: marginTop,
      w: plotW,
      h: paneH,
      channel: 0,
      label: ch0Label,
    });
    panes.push({
      x: marginLeft,
      y: marginTop + paneH + paneGap,
      w: plotW,
      h: paneH,
      channel: 1,
      label: ch1Label,
    });
  }

  const colorbarW = isBivariate ? (compact ? 38 : 50) : compact ? 10 : 12;
  const colorbarGap = isBivariate ? (compact ? 10 : 14) : compact ? 8 : 10;
  const colorbar = {
    x: marginLeft + plotW + colorbarGap,
    y: marginTop,
    w: colorbarW,
    h: totalPlotH,
    isBivariate,
  };

  return {
    width,
    height,
    compact,
    marginLeft,
    marginRight,
    marginTop,
    marginBottom,
    plotX: marginLeft,
    plotW,
    totalPlotH,
    panes,
    colorbar,
  };
}

/**
 * Map a normalized vertical coordinate v in [0=bottom, 1=top] to { freqHz, binIndex }.
 */
export function verticalNormToFreqAndBin(v, state, meta, nBins) {
  const clampedV = Math.max(0, Math.min(1, v));
  const nyquist = meta ? meta.sampleRate / 2 : 22050;
  const transform = state.transform;

  if (transform === 'linear') {
    const freqHz = state.dispFMin + (state.dispFMax - state.dispFMin) * clampedV;
    const binIndex = (freqHz / Math.max(1, nyquist)) * (nBins - 1);
    return { freqHz, binIndex };
  }

  if (transform === 'log') {
    const fMin = Math.max(1, state.dispFMin);
    const fMax = Math.max(fMin + 1, state.dispFMax);
    const freqHz = fMin * Math.pow(fMax / fMin, clampedV);
    const binIndex = (freqHz / Math.max(1, nyquist)) * (nBins - 1);
    return { freqHz, binIndex };
  }

  if (transform === 'mel' && meta) {
    const scale = meta.melScale || 'slaney';
    const melMin = hzToMel(meta.fMin || 0, scale);
    const melMax = hzToMel(meta.fMax || nyquist, scale);
    const freqHz = melToHz(melMin + (melMax - melMin) * clampedV, scale);
    const binIndex = clampedV * (nBins - 1);
    return { freqHz, binIndex };
  }

  if (transform === 'cqt' && meta) {
    const fMin = meta.fMin || 32.703;
    const bpo = meta.binsPerOctave || 24;
    const binIndex = clampedV * (nBins - 1);
    const freqHz = fMin * Math.pow(2, binIndex / bpo);
    return { freqHz, binIndex };
  }

  if (transform === 'chroma') {
    const binIndex = Math.max(0, Math.min(nBins - 1, Math.floor(clampedV * nBins)));
    const semitonePos = (binIndex * 12) / Math.max(1, nBins);
    const baseIdx = Math.floor(semitonePos) % 12;
    const fracCents = Math.round((semitonePos - Math.floor(semitonePos)) * 100);
    const pitchLabel =
      fracCents > 0 ? `${NOTE_NAMES[baseIdx]} +${fracCents}¢` : NOTE_NAMES[baseIdx];
    return { freqHz: null, binIndex, pitchLabel };
  }

  return { freqHz: clampedV * nyquist, binIndex: clampedV * (nBins - 1) };
}

/**
 * Inverse map: frequency in Hz to normalized vertical coordinate v in [0=bottom, 1=top].
 */
function freqHzToVerticalNorm(hz, state, meta, nBins) {
  const transform = state.transform;

  if (transform === 'linear') {
    const span = Math.max(1e-3, state.dispFMax - state.dispFMin);
    return (hz - state.dispFMin) / span;
  }

  if (transform === 'log') {
    const fMin = Math.max(1, state.dispFMin);
    const fMax = Math.max(fMin + 1, state.dispFMax);
    if (hz < fMin || hz > fMax) return -1;
    return Math.log(hz / fMin) / Math.log(fMax / fMin);
  }

  if (transform === 'mel' && meta) {
    const scale = meta.melScale || 'slaney';
    const fMin = meta.fMin || 0;
    const fMax = meta.fMax || meta.sampleRate / 2;
    if (hz < fMin || hz > fMax) return -1;
    const mMin = hzToMel(fMin, scale);
    const mMax = hzToMel(fMax, scale);
    return (hzToMel(hz, scale) - mMin) / Math.max(1e-6, mMax - mMin);
  }

  if (transform === 'cqt' && meta) {
    const fMin = meta.fMin || 32.703;
    const bpo = meta.binsPerOctave || 24;
    if (hz < fMin || nBins <= 1) return -1;
    const bin = bpo * Math.log2(hz / fMin);
    return bin / (nBins - 1);
  }

  return -1;
}

export class OverlayRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   */
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
  }

  /**
   * Render all overlay elements at crisp HiDPI resolution.
   */
  render({ layout, dpr, state, renderer, currentTime, duration, tStart, tEnd, isRecording, crosshair }) {
    const pixelW = Math.max(1, Math.round(layout.width * dpr));
    const pixelH = Math.max(1, Math.round(layout.height * dpr));

    if (this.canvas.width !== pixelW || this.canvas.height !== pixelH) {
      this.canvas.width = pixelW;
      this.canvas.height = pixelH;
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, layout.width, layout.height);

    const meta = renderer.meta;
    const nBins = renderer.nBins;
    const hasData = Boolean(meta && renderer.nFrames > 0);

    // 1. Out-of-bounds shading inside panes
    for (const pane of layout.panes) {
      this._drawOutOfBounds(ctx, pane, tStart, tEnd, duration, currentTime, isRecording, hasData);
    }

    // 2. Gridlines, frequency axes, pane borders, channel badges
    for (let i = 0; i < layout.panes.length; i++) {
      const pane = layout.panes[i];
      if (hasData) {
        this._drawFreqAxis(ctx, pane, state, meta, nBins, layout.compact);
      }
      this._drawPaneChrome(ctx, pane, isRecording && i === 0);
    }

    // 3. Shared time axis (bottom)
    this._drawTimeAxis(ctx, layout, tStart, tEnd, currentTime, state);

    // 4. Playhead cursor (sweeps left->center at start, centers during scroll, sweeps center->right at end)
    this._drawPlayhead(ctx, layout, tStart, tEnd, currentTime, isRecording);

    // 5. Colorbar (right)
    this._drawColorbar(ctx, layout.colorbar, state, meta, layout.compact);

    // 6. Interactive crosshair & telemetry readout
    if (crosshair && crosshair.active && hasData) {
      this._drawCrosshair(ctx, layout, crosshair, tStart, tEnd, state, renderer);
    }

    ctx.restore();
  }

  _drawOutOfBounds(ctx, pane, tStart, tEnd, duration, currentTime, isRecording, hasData) {
    const tSpan = Math.max(1e-6, tEnd - tStart);
    ctx.save();
    ctx.beginPath();
    ctx.rect(pane.x, pane.y, pane.w, pane.h);
    ctx.clip();

    const shadeRegion = (rStart, rEnd, label) => {
      const x0 = pane.x + ((rStart - tStart) / tSpan) * pane.w;
      const x1 = pane.x + ((rEnd - tStart) / tSpan) * pane.w;
      const w = x1 - x0;
      if (w <= 0.5) return;

      ctx.fillStyle = 'rgba(13, 17, 23, 0.58)';
      ctx.fillRect(x0, pane.y, w, pane.h);

      // Subtle diagonal hatch lines
      ctx.strokeStyle = 'rgba(139, 148, 158, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      const step = 14;
      for (let d = -pane.h; d < w + pane.h; d += step) {
        ctx.moveTo(x0 + d, pane.y);
        ctx.lineTo(x0 + d - pane.h, pane.y + pane.h);
      }
      ctx.stroke();

      if (label && w > 64) {
        ctx.fillStyle = 'rgba(139, 148, 158, 0.45)';
        ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, x0 + w / 2, pane.y + pane.h / 2);
      }
    };

    if (hasData) {
      if (tStart < 0) {
        shadeRegion(tStart, Math.min(0, tEnd), '');
      }
      const endLimit = isRecording ? currentTime : duration;
      if (tEnd > endLimit) {
        shadeRegion(Math.max(endLimit, tStart), tEnd, isRecording ? 'LIVE EDGE' : '');
      }
    }

    ctx.restore();
  }

  _drawFreqAxis(ctx, pane, state, meta, nBins, compact) {
    const ticks = this._computeFreqTicks(pane.h, state, meta, nBins, compact);
    const fontSize = compact ? 9.5 : 10.5;
    ctx.font = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    // For Chroma, draw crisp semitone lane boundaries when gridlines are enabled
    if (state.transform === 'chroma' && state.showGrid) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
      ctx.lineWidth = 1;
      for (let s = 1; s < 12; s++) {
        const py = Math.round(pane.y + (1 - s / 12) * pane.h) + 0.5;
        ctx.beginPath();
        ctx.moveTo(pane.x, py);
        ctx.lineTo(pane.x + pane.w, py);
        ctx.stroke();
      }
    }

    for (const tick of ticks) {
      const py = pane.y + (1 - tick.v) * pane.h;
      if (py < pane.y + 4 || py > pane.y + pane.h - 4) continue;

      // Optional subtle horizontal gridline (skip chroma since lane borders drawn above)
      if (state.showGrid && state.transform !== 'chroma') {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.10)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pane.x, Math.round(py) + 0.5);
        ctx.lineTo(pane.x + pane.w, Math.round(py) + 0.5);
        ctx.stroke();
      }

      // Tick mark
      ctx.strokeStyle = 'rgba(139, 148, 158, 0.65)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pane.x - 4, Math.round(py) + 0.5);
      ctx.lineTo(pane.x, Math.round(py) + 0.5);
      ctx.stroke();

      // Label
      ctx.fillStyle = '#9ca3af';
      ctx.fillText(tick.label, pane.x - 6, py);
    }
  }

  _computeFreqTicks(paneH, state, meta, nBins, compact = false) {
    const minSpacingPx = 22;
    const maxTicks = Math.max(2, Math.floor(paneH / minSpacingPx));
    const transform = state.transform;
    const ticks = [];

    if (transform === 'chroma') {
      const laneH = paneH / 12;
      const showAll = laneH >= 13;
      const naturalIndices = new Set([0, 2, 4, 5, 7, 9, 11]); // C, D, E, F, G, A, B
      for (let s = 0; s < 12; s++) {
        if (!showAll && !naturalIndices.has(s)) continue;
        ticks.push({
          v: (s + 0.5) / 12,
          label: NOTE_NAMES[s],
        });
      }
      return ticks;
    }

    if (transform === 'linear') {
      const fMin = state.dispFMin;
      const fMax = state.dispFMax;
      const span = Math.max(1, fMax - fMin);
      const rawStep = span / maxTicks;
      const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
      const norm = rawStep / mag;
      const niceNorm = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10;
      const step = niceNorm * mag;
      const first = Math.ceil(fMin / step) * step;

      for (let f = first; f <= fMax + 1e-3; f += step) {
        const v = (f - fMin) / span;
        ticks.push({ v, label: formatFreq(f) });
      }
      return ticks;
    }

    if (transform === 'cqt') {
      const fMin = meta.fMin || 32.703;
      const octaves = meta.octaves || 8;
      const bpo = meta.binsPerOctave || 24;
      // Show octave boundaries (e.g. C1 32.7Hz, C2 65.4Hz, ..., C8 4.19k) + intermediate steps if tall enough
      const stepBins = paneH / octaves > 48 ? Math.max(1, Math.round(bpo / 2)) : bpo;
      let lastPy = Infinity;
      for (let b = 0; b < nBins; b += stepBins) {
        const v = b / Math.max(1, nBins - 1);
        const py = (1 - v) * paneH;
        if (Math.abs(lastPy - py) < minSpacingPx) continue;
        lastPy = py;
        const hz = fMin * Math.pow(2, b / bpo);
        const note = freqToShortNote(hz);
        const hzStr = compact ? formatFreq(hz) : formatCqtHz(hz);
        ticks.push({ v, label: note ? `${note} ${hzStr}` : hzStr });
      }
      return ticks;
    }

    // Log STFT or Mel: nice logarithmic candidate Hz values
    const candidates = [
      20, 30, 50, 75, 100, 150, 200, 300, 500, 750,
      1000, 1500, 2000, 3000, 4000, 5000, 6000, 8000, 10000, 12000, 16000, 20000,
    ];
    let lastPy = Infinity;
    for (const hz of candidates) {
      const v = freqHzToVerticalNorm(hz, state, meta, nBins);
      if (v < 0.01 || v > 0.99) continue;
      const py = (1 - v) * paneH;
      if (Math.abs(lastPy - py) < minSpacingPx) continue;
      lastPy = py;
      ticks.push({ v, label: formatFreq(hz) });
    }
    return ticks;
  }

  _drawPaneChrome(ctx, pane, showRecBadge) {
    // Crisp border
    ctx.strokeStyle = 'rgba(139, 148, 158, 0.35)';
    ctx.lineWidth = 1;
    ctx.strokeRect(
      Math.round(pane.x) + 0.5,
      Math.round(pane.y) + 0.5,
      Math.round(pane.w) - 1,
      Math.round(pane.h) - 1
    );

    // Channel pill badge (top-left inside pane)
    const label = pane.label;
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    const textW = ctx.measureText(label).width;
    const badgeW = textW + 14;
    const badgeH = 18;
    const bx = pane.x + 8;
    const by = pane.y + 8;

    ctx.fillStyle = 'rgba(13, 17, 23, 0.80)';
    this._roundRect(ctx, bx, by, badgeW, badgeH, 4);
    ctx.fill();

    ctx.strokeStyle =
      pane.channel === 0 ? 'rgba(88, 166, 255, 0.45)' : 'rgba(210, 153, 34, 0.45)';
    ctx.lineWidth = 1;
    this._roundRect(ctx, bx + 0.5, by + 0.5, badgeW - 1, badgeH - 1, 4);
    ctx.stroke();

    ctx.fillStyle = pane.channel === 0 ? '#79c0ff' : '#e3b341';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + 7, by + badgeH / 2 + 0.5);

    if (showRecBadge) {
      const rx = bx + badgeW + 8;
      ctx.fillStyle = 'rgba(248, 81, 73, 0.9)';
      ctx.beginPath();
      ctx.arc(rx + 4, by + badgeH / 2, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ff7b72';
      ctx.fillText('REC', rx + 12, by + badgeH / 2 + 0.5);
    }
  }

  _drawTimeAxis(ctx, layout, tStart, tEnd, currentTime, state) {
    const lastPane = layout.panes[layout.panes.length - 1];
    const axisY = lastPane.y + lastPane.h;
    const tSpan = Math.max(1e-6, tEnd - tStart);

    // Choose clean time tick interval
    const targetTicks = Math.max(3, Math.floor(layout.plotW / (layout.compact ? 68 : 88)));
    const rawStep = tSpan / targetTicks;
    const niceSteps = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60];
    let step = niceSteps[niceSteps.length - 1];
    for (const s of niceSteps) {
      if (s >= rawStep) {
        step = s;
        break;
      }
    }

    ctx.font = `${layout.compact ? 10 : 11}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    if (state.timeAxisMode === 'relative') {
      // Relative ticks anchored at currentTime (0s)
      const relMin = tStart - currentTime;
      const relMax = tEnd - currentTime;
      const firstRel = Math.ceil(relMin / step) * step;
      for (let rel = firstRel; rel <= relMax + 1e-6; rel += step) {
        const cleanRel = Math.abs(rel) < 1e-6 ? 0 : rel;
        const px = layout.plotX + ((currentTime + cleanRel - tStart) / tSpan) * layout.plotW;
        this._drawTimeTick(
          ctx,
          layout,
          px,
          axisY,
          cleanRel === 0 ? '0s' : `${cleanRel > 0 ? '+' : ''}${Number(cleanRel.toFixed(2))}s`,
          state.showGrid
        );
      }
    } else {
      // Absolute time ticks
      const firstTick = Math.ceil(tStart / step) * step;
      for (let t = firstTick; t <= tEnd + 1e-6; t += step) {
        if (t < -1e-6) continue;
        const px = layout.plotX + ((t - tStart) / tSpan) * layout.plotW;
        const label = formatTime(Math.max(0, t), step < 0.25);
        this._drawTimeTick(ctx, layout, px, axisY, label, state.showGrid);
      }

      // Subtle relative bounds annotation when playhead is centered (away from edges)
      const playFrac = (currentTime - tStart) / tSpan;
      if (playFrac > 0.18 && playFrac < 0.82) {
        const leftRel = (tStart - currentTime).toFixed(tSpan < 4 ? 1 : 0);
        const rightRel = (tEnd - currentTime).toFixed(tSpan < 4 ? 1 : 0);
        ctx.fillStyle = 'rgba(139, 148, 158, 0.55)';
        ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'left';
        ctx.fillText(`${leftRel}s`, layout.plotX, axisY + 21);
        ctx.textAlign = 'right';
        ctx.fillText(`+${rightRel}s`, layout.plotX + layout.plotW, axisY + 21);
      }
    }
  }

  _drawTimeTick(ctx, layout, px, axisY, label, showGrid) {
    const rx = Math.round(px) + 0.5;
    if (showGrid) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      for (const pane of layout.panes) {
        ctx.beginPath();
        ctx.moveTo(rx, pane.y);
        ctx.lineTo(rx, pane.y + pane.h);
        ctx.stroke();
      }
    }

    ctx.strokeStyle = 'rgba(139, 148, 158, 0.65)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(rx, axisY);
    ctx.lineTo(rx, axisY + 5);
    ctx.stroke();

    ctx.fillStyle = '#9ca3af';
    ctx.fillText(label, px, axisY + 7);
  }

  _drawPlayhead(ctx, layout, tStart, tEnd, currentTime, isRecording) {
    const tSpan = Math.max(1e-6, tEnd - tStart);
    const frac = Math.max(0, Math.min(1, (currentTime - tStart) / tSpan));
    const cx = Math.round(layout.plotX + frac * layout.plotW) + 0.5;
    const firstPane = layout.panes[0];
    const lastPane = layout.panes[layout.panes.length - 1];
    const color = isRecording ? '#ff7b72' : '#58a6ff';

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx, firstPane.y);
    ctx.lineTo(cx, lastPane.y + lastPane.h);
    ctx.stroke();

    // Small top triangle indicator
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(cx - 5, firstPane.y - 1);
    ctx.lineTo(cx + 5, firstPane.y - 1);
    ctx.lineTo(cx, firstPane.y + 6);
    ctx.closePath();
    ctx.fill();

    // Current time pill clamped cleanly inside plot horizontal bounds
    const label = formatTime(Math.max(0, currentTime), true);
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    const w = ctx.measureText(label).width + 10;
    const pillX = Math.max(
      layout.plotX,
      Math.min(layout.plotX + layout.plotW - w, cx - w / 2)
    );
    const pillY = lastPane.y + lastPane.h + 19;
    ctx.fillStyle = isRecording ? 'rgba(248, 81, 73, 0.22)' : 'rgba(88, 166, 255, 0.18)';
    this._roundRect(ctx, pillX, pillY, w, 15, 3);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, pillX + w / 2, pillY + 8);
    ctx.restore();
  }

  _getActiveDisplayMode(state) {
    if (state.transform !== 'linear' && state.transform !== 'log') return 'magnitude';
    return state.stftDisplay || 'magnitude';
  }

  _drawColorbar(ctx, cb, state, meta, compact) {
    const displayMode = this._getActiveDisplayMode(state);
    const isBivariate =
      displayMode === 'rainbowgram' || displayMode === 'if_dev' || displayMode === 'group_delay';

    if (isBivariate) {
      this._drawBivariateColorbar(ctx, cb, state, meta, compact, displayMode);
      return;
    }

    const steps = Math.max(16, Math.round(cb.h));
    const lut = getColormapLUT(state.colormap, state.colormapInvert);
    for (let i = 0; i < steps; i++) {
      const norm = 1 - i / (steps - 1);
      const idx = Math.round(norm * 255) * 4;
      ctx.fillStyle = `rgb(${lut[idx]},${lut[idx + 1]},${lut[idx + 2]})`;
      const y0 = cb.y + (i / steps) * cb.h;
      const y1 = cb.y + ((i + 1) / steps) * cb.h;
      ctx.fillRect(cb.x, y0, cb.w, Math.ceil(y1 - y0));
    }

    ctx.strokeStyle = 'rgba(139, 148, 158, 0.45)';
    ctx.lineWidth = 1;
    ctx.strokeRect(
      Math.round(cb.x) + 0.5,
      Math.round(cb.y) + 0.5,
      cb.w - 1,
      Math.round(cb.h) - 1
    );

    // dB ticks
    const dbSpan = Math.max(1, state.dbMax - state.dbMin);
    const nTicks = Math.max(3, Math.min(7, Math.floor(cb.h / 45)));
    ctx.font = `${compact ? 9 : 10}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.fillStyle = '#9ca3af';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= nTicks; i++) {
      const frac = i / nTicks;
      const db = state.dbMax - frac * dbSpan;
      const py = cb.y + frac * cb.h;
      ctx.fillText(`${Math.round(db)}`, cb.x + cb.w + 5, py);
    }

    ctx.fillStyle = '#8b949e';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('dB', cb.x + cb.w + 5, cb.y + cb.h + 12);
  }

  /**
   * Transposed 2D bivariate colorbar: dB vertical (top=maxDb, bottom=minDb) x Phase/IF/GD horizontal
   * (left=-max, center=0, right=+max) blended over the active phase background.
   */
  _drawBivariateColorbar(ctx, cb, state, meta, compact, displayMode) {
    const isDiverging = displayMode === 'if_dev' || displayMode === 'group_delay';
    const w = Math.max(8, Math.round(cb.w));
    const h = Math.max(16, Math.round(cb.h));

    if (!this._bivCanvas) {
      this._bivCanvas = document.createElement('canvas');
      this._bivCtx = this._bivCanvas.getContext('2d');
    }
    if (this._bivCanvas.width !== w || this._bivCanvas.height !== h) {
      this._bivCanvas.width = w;
      this._bivCanvas.height = h;
    }

    const bCtx = this._bivCtx;
    const img = bCtx.createImageData(w, h);
    const out = img.data;
    const lut = isDiverging
      ? null
      : getColormapLUT(state.rainbowColormap || 'twilight_shifted', state.colormapInvert);
    const isTwilight = !isDiverging && state.rainbowColormap === 'twilight';
    const bgR = isTwilight ? 128 : 9;
    const bgG = isTwilight ? 128 : 12;
    const bgB = isTwilight ? 128 : 17;

    // Precompute horizontal color row (w entries)
    const rowR = new Uint8Array(w);
    const rowG = new Uint8Array(w);
    const rowB = new Uint8Array(w);
    for (let px = 0; px < w; px++) {
      const xNorm = px / Math.max(1, w - 1);
      if (isDiverging) {
        const gd = xNorm * 2 - 1;
        const k = Math.min(1, Math.abs(gd) * 1.4);
        if (gd < 0) {
          rowR[px] = Math.round((0.94 + (0.22 - 0.94) * k) * 255);
          rowG[px] = Math.round((0.96 + (0.74 - 0.96) * k) * 255);
          rowB[px] = Math.round((0.98 + (0.97 - 0.98) * k) * 255);
        } else {
          rowR[px] = Math.round((0.94 + (0.98 - 0.94) * k) * 255);
          rowG[px] = Math.round((0.96 + (0.57 - 0.96) * k) * 255);
          rowB[px] = Math.round((0.98 + (0.24 - 0.98) * k) * 255);
        }
      } else {
        const idx = Math.round(xNorm * 255) * 4;
        rowR[px] = lut[idx];
        rowG[px] = lut[idx + 1];
        rowB[px] = lut[idx + 2];
      }
    }

    for (let py = 0; py < h; py++) {
      const yNorm = 1 - py / Math.max(1, h - 1);
      const a = isDiverging ? (yNorm > 0.0001 ? Math.pow(yNorm, 0.82) : 0) : yNorm;
      const rowOff = py * w * 4;
      for (let px = 0; px < w; px++) {
        const idx = rowOff + px * 4;
        out[idx] = Math.round(bgR + (rowR[px] - bgR) * a);
        out[idx + 1] = Math.round(bgG + (rowG[px] - bgG) * a);
        out[idx + 2] = Math.round(bgB + (rowB[px] - bgB) * a);
        out[idx + 3] = 255;
      }
    }
    bCtx.putImageData(img, 0, 0);
    ctx.drawImage(this._bivCanvas, cb.x, cb.y, cb.w, cb.h);

    ctx.strokeStyle = 'rgba(139, 148, 158, 0.45)';
    ctx.lineWidth = 1;
    ctx.strokeRect(
      Math.round(cb.x) + 0.5,
      Math.round(cb.y) + 0.5,
      cb.w - 1,
      Math.round(cb.h) - 1
    );

    // Vertical dB ticks on right (consistent with Magnitude mode)
    const dbSpan = Math.max(1, state.dbMax - state.dbMin);
    const nTicks = Math.max(3, Math.min(7, Math.floor(cb.h / 45)));
    ctx.font = `${compact ? 9 : 10}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.fillStyle = '#9ca3af';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= nTicks; i++) {
      const frac = i / nTicks;
      const db = state.dbMax - frac * dbSpan;
      const py = cb.y + frac * cb.h;
      ctx.fillText(`${Math.round(db)}`, cb.x + cb.w + 6, py);
    }

    // Horizontal ticks along bottom row 1 (-max, 0, +max)
    let unit = 'rad';
    let minLabel = '−π';
    let maxLabel = '+π';
    if (displayMode === 'group_delay') {
      unit = 'ms';
      const quarterWinMs =
        meta && meta.winLength && meta.sampleRate
          ? (meta.winLength / (4 * meta.sampleRate)) * 1000
          : (state.windowMs || 40) * 0.25;
      const maxStr = quarterWinMs >= 10 ? quarterWinMs.toFixed(0) : quarterWinMs.toFixed(1);
      minLabel = `−${maxStr}`;
      maxLabel = `+${maxStr}`;
    } else if (displayMode === 'if_dev') {
      unit = 'Hz';
      const hopSec = meta?.hopSeconds || Math.max(0.0005, (state.hopMs || 10) / 1000);
      const binHz = meta && meta.sampleRate && meta.fftSize ? meta.sampleRate / meta.fftSize : 25;
      const maxHz = Math.min(binHz, 0.5 / hopSec);
      const maxStr = maxHz >= 10 ? String(Math.round(maxHz)) : maxHz.toFixed(1);
      minLabel = `−${maxStr}`;
      maxLabel = `+${maxStr}`;
    }

    const overhang = compact ? 4 : 6;
    ctx.fillStyle = '#9ca3af';
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillText(minLabel, cb.x - overhang, cb.y + cb.h + 5);
    ctx.textAlign = 'center';
    ctx.fillText('0', cb.x + cb.w / 2, cb.y + cb.h + 5);
    ctx.textAlign = 'right';
    ctx.fillText(maxLabel, cb.x + cb.w + overhang, cb.y + cb.h + 5);

    // Both unit labels aligned cleanly on row 2
    ctx.fillStyle = '#8b949e';
    ctx.textAlign = 'center';
    ctx.fillText(unit, cb.x + cb.w / 2, cb.y + cb.h + 19);
    ctx.textAlign = 'left';
    ctx.fillText('dB', cb.x + cb.w + 6, cb.y + cb.h + 19);
  }

  _drawCrosshair(ctx, layout, crosshair, tStart, tEnd, state, renderer) {
    const { x, y } = crosshair;
    const activePane = layout.panes.find(
      (p) => x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h
    );
    if (!activePane) return;

    const u = (x - activePane.x) / activePane.w;
    const v = 1 - (y - activePane.y) / activePane.h;
    const timeSec = tStart + u * (tEnd - tStart);
    const { freqHz, binIndex, pitchLabel } = verticalNormToFreqAndBin(
      v,
      state,
      renderer.meta,
      renderer.nBins
    );

    // Synchronized vertical & horizontal lines across ALL panes
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = 1;

    const rx = Math.round(x) + 0.5;
    for (const pane of layout.panes) {
      // Vertical time cursor
      ctx.beginPath();
      ctx.moveTo(rx, pane.y);
      ctx.lineTo(rx, pane.y + pane.h);
      ctx.stroke();

      // Synchronized horizontal frequency cursor at same v
      const py = Math.round(pane.y + (1 - v) * pane.h) + 0.5;
      ctx.strokeStyle =
        pane === activePane ? 'rgba(255, 255, 255, 0.65)' : 'rgba(255, 255, 255, 0.28)';
      ctx.beginPath();
      ctx.moveTo(pane.x, py);
      ctx.lineTo(pane.x + pane.w, py);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    }
    ctx.setLineDash([]);

    // Query exact dB (and optional phase aux) values
    const db0 = renderer.getDbAt(0, timeSec, binIndex);
    const db1 = renderer.numChannels > 1 ? renderer.getDbAt(1, timeSec, binIndex) : null;
    const displayMode = this._getActiveDisplayMode(state);
    const formatAux = (chIdx, dbVal) => {
      if (dbVal === null || displayMode === 'magnitude') return '';
      const aux = renderer.getAuxAt(chIdx, timeSec, binIndex);
      if (displayMode === 'rainbowgram') {
        const rad = (aux * 2 - 1) * Math.PI;
        return `  (${rad >= 0 ? '+' : '−'}${Math.abs(rad).toFixed(2)} rad)`;
      }
      if (displayMode === 'if_dev') {
        const hopSec = renderer.meta?.hopSeconds || Math.max(0.0005, (state.hopMs || 10) / 1000);
        const binHz =
          renderer.meta && renderer.meta.sampleRate && renderer.meta.fftSize
            ? renderer.meta.sampleRate / renderer.meta.fftSize
            : 25;
        const maxHz = Math.min(binHz, 0.5 / hopSec);
        const df = (aux * 2 - 1) * maxHz;
        return `  (${df >= 0 ? '+' : '−'}${Math.abs(df).toFixed(1)} Hz)`;
      }
      if (displayMode === 'group_delay') {
        const quarterWinMs =
          renderer.meta && renderer.meta.winLength && renderer.meta.sampleRate
            ? (renderer.meta.winLength / (4 * renderer.meta.sampleRate)) * 1000
            : (state.windowMs || 40) * 0.25;
        const gdMs = (aux * 2 - 1) * quarterWinMs;
        return `  (${gdMs >= 0 ? '+' : '−'}${Math.abs(gdMs).toFixed(1)} ms)`;
      }
      return '';
    };

    const freqLine =
      state.transform === 'chroma'
        ? `pitch = ${pitchLabel || '—'} (bin ${Math.round(binIndex)})`
        : (() => {
            const noteStr = freqToNote(freqHz);
            const hzText =
              freqHz >= 1000 ? `${(freqHz / 1000).toFixed(3)} kHz` : `${freqHz.toFixed(1)} Hz`;
            return `f = ${hzText}${noteStr ? ` (${noteStr})` : ''}`;
          })();

    const lines = [
      `t = ${timeSec >= 0 ? formatTime(timeSec, true) : `${timeSec.toFixed(2)}s`}`,
      freqLine,
    ];
    if (renderer.numChannels > 1) {
      const ch0Name = state.stereoMode === 'lr' ? 'Left: ' : 'Mid:  ';
      const ch1Name = state.stereoMode === 'lr' ? 'Right:' : 'Side: ';
      lines.push(`${ch0Name} ${db0 !== null ? `${db0.toFixed(1)} dB${formatAux(0, db0)}` : '—'}`);
      lines.push(`${ch1Name} ${db1 !== null ? `${db1.toFixed(1)} dB${formatAux(1, db1)}` : '—'}`);
    } else {
      lines.push(`Mag:  ${db0 !== null ? `${db0.toFixed(1)} dB${formatAux(0, db0)}` : '—'}`);
    }

    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    let maxW = 0;
    for (const line of lines) {
      const w = ctx.measureText(line).width;
      if (w > maxW) maxW = w;
    }

    const padX = 10;
    const padY = 7;
    const lineH = 15;
    const boxW = maxW + padX * 2;
    const boxH = lines.length * lineH + padY * 2;

    let bx = x + 14;
    let by = y - boxH - 10;
    if (bx + boxW > layout.plotX + layout.plotW - 4) bx = x - boxW - 14;
    if (bx < layout.plotX + 4) bx = layout.plotX + 4;
    if (by < layout.marginTop + 4) by = y + 14;
    if (by + boxH > layout.height - layout.marginBottom - 4) {
      by = layout.height - layout.marginBottom - boxH - 4;
    }

    ctx.fillStyle = 'rgba(13, 17, 23, 0.90)';
    this._roundRect(ctx, bx, by, boxW, boxH, 6);
    ctx.fill();
    ctx.strokeStyle = 'rgba(139, 148, 158, 0.5)';
    ctx.lineWidth = 1;
    this._roundRect(ctx, bx + 0.5, by + 0.5, boxW - 1, boxH - 1, 6);
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    for (let i = 0; i < lines.length; i++) {
      if (i === 2 && renderer.numChannels > 1) ctx.fillStyle = '#79c0ff';
      else if (i === 3 && renderer.numChannels > 1) ctx.fillStyle = '#e3b341';
      else ctx.fillStyle = '#e6edf3';
      ctx.fillText(lines[i], bx + padX, by + padY + i * lineH);
    }

    ctx.restore();
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
}
