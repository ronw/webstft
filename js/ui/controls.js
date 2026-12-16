/**
 * DSP & Display Control Panel Controller.
 * Distinguishes between instant GPU-only display updates (colormap, dB limits,
 * sliding window duration, linear/log frequency zoom, grid/smooth) and
 * debounced DSP worker recomputations (transform, window, hop, FFT, Mel, CQT).
 */

import { COLORMAP_LIST, CYCLIC_COLORMAP_LIST, getColormapCSSGradient } from '../render/colormaps.js';
import { WINDOW_TYPES } from '../dsp/windows.js';

export class ControlsController {
  /**
   * @param {object} opts
   * @param {object} opts.state Shared app state
   * @param {() => void} opts.onDspChange Trigger debounced DSP recomputation
   * @param {() => void} opts.onDisplayChange Trigger immediate render
   * @param {() => void} opts.onColormapChange Trigger colormap LUT upload + render
   * @param {() => void} opts.onAutoDb Trigger automatic dB limit detection
   */
  constructor({ state, onDspChange, onDisplayChange, onColormapChange, onAutoDb }) {
    this.state = state;
    this.onDspChange = onDspChange;
    this.onDisplayChange = onDisplayChange;
    this.onColormapChange = onColormapChange;
    this.onAutoDb = onAutoDb;

    this._dspTimer = null;
    this._el = {};
    this._colormapListMode = null;

    this._initDOM();
    this._bindEvents();
    this.syncFromState();
  }

  _initDOM() {
    const q = (id) => document.getElementById(id);

    this._el = {
      transformButtons: Array.from(document.querySelectorAll('[data-transform]')),
      windowType: q('ctrl-window-type'),
      kaiserRow: q('row-kaiser-beta'),
      kaiserBeta: q('ctrl-kaiser-beta'),
      kaiserBetaNum: q('ctrl-kaiser-beta-num'),
      windowMsRow: q('row-window-ms'),
      windowMs: q('ctrl-window-ms'),
      windowMsNum: q('ctrl-window-ms-num'),
      hopMs: q('ctrl-hop-ms'),
      hopMsNum: q('ctrl-hop-ms-num'),
      zeroPadRow: q('row-zero-pad'),
      zeroPad: q('ctrl-zero-pad'),
      dspSummary: q('dsp-meta-summary'),

      // Context sections
      secStftFreq: q('section-stft-freq'),
      secMel: q('section-mel'),
      secCqt: q('section-cqt'),
      secChroma: q('section-chroma'),

      stftDisplay: q('ctrl-stft-display'),
      dispFMin: q('ctrl-disp-fmin'),
      dispFMax: q('ctrl-disp-fmax'),

      nMels: q('ctrl-n-mels'),
      nMelsNum: q('ctrl-n-mels-num'),
      melScale: q('ctrl-mel-scale'),
      melFMin: q('ctrl-mel-fmin'),
      melFMax: q('ctrl-mel-fmax'),

      cqtFMinPreset: q('ctrl-cqt-fmin-preset'),
      cqtFMin: q('ctrl-cqt-fmin'),
      cqtBpo: q('ctrl-cqt-bpo'),
      cqtOctaves: q('ctrl-cqt-octaves'),
      cqtOctavesNum: q('ctrl-cqt-octaves-num'),

      chromaBins: q('ctrl-chroma-bins'),
      chromaFMin: q('ctrl-chroma-fmin'),
      chromaOctaves: q('ctrl-chroma-octaves'),
      chromaNorm: q('ctrl-chroma-norm'),

      // View & Appearance
      viewDur: q('ctrl-view-dur'),
      viewDurNum: q('ctrl-view-dur-num'),
      viewDurHalf: q('view-dur-half-label'),
      labelColorLimits: q('label-color-limits'),
      rowStftDisplay: q('row-stft-display'),
      rowColormap: q('row-colormap'),
      colormapSelect: q('ctrl-colormap'),
      colormapPreview: q('ctrl-colormap-preview'),
      colormapInvert: q('ctrl-colormap-invert'),
      dbMin: q('ctrl-db-min'),
      dbMinNum: q('ctrl-db-min-num'),
      dbMax: q('ctrl-db-max'),
      dbMaxNum: q('ctrl-db-max-num'),
      btnAutoDb: q('btn-auto-db'),
      timeAxisMode: q('ctrl-time-axis-mode'),
      showGrid: q('ctrl-show-grid'),
      smoothInterp: q('ctrl-smooth-interp'),
    };

    // Populate window types
    this._el.windowType.innerHTML = '';
    for (const w of WINDOW_TYPES) {
      const opt = document.createElement('option');
      opt.value = w.id;
      opt.textContent = w.label;
      this._el.windowType.appendChild(opt);
    }

    // Populate colormap dropdown (sequential by default)
    this._populateColormapOptions(false);
  }

  _populateColormapOptions(isCyclic) {
    const mode = isCyclic ? 'cyclic' : 'sequential';
    if (this._colormapListMode === mode) return;
    this._colormapListMode = mode;
    const list = isCyclic ? CYCLIC_COLORMAP_LIST : COLORMAP_LIST;
    this._el.colormapSelect.innerHTML = '';
    for (const cm of list) {
      const opt = document.createElement('option');
      opt.value = cm.id;
      opt.textContent = cm.label;
      this._el.colormapSelect.appendChild(opt);
    }
  }

  _scheduleDsp(delayMs = 140) {
    if (this._dspTimer) clearTimeout(this._dspTimer);
    this._dspTimer = setTimeout(() => {
      this._dspTimer = null;
      this.onDspChange();
    }, delayMs);
  }

  _bindEvents() {
    const el = this._el;
    const st = this.state;

    // Frequency mapping / Transform tabs
    for (const btn of el.transformButtons) {
      btn.addEventListener('click', () => {
        const next = btn.dataset.transform;
        if (next === st.transform) return;
        const prev = st.transform;
        st.transform = next;

        // Adjust default dispFMin cleanly when toggling Linear <-> Log
        if (next === 'log' && st.dispFMin < 10) {
          st.dispFMin = 20;
        } else if (next === 'linear' && prev === 'log' && st.dispFMin === 20) {
          st.dispFMin = 0;
        }

        this.syncFromState();
        this.onColormapChange();

        // Switching between Linear <-> Log uses identical STFT data (zero recomputation!)
        const isStftToggle =
          (prev === 'linear' && next === 'log') || (prev === 'log' && next === 'linear');
        if (isStftToggle && st.hasSpectrogram) {
          this.onDisplayChange();
        } else {
          this._scheduleDsp(0);
        }
      });
    }

    // Window function
    el.windowType.addEventListener('change', () => {
      st.windowType = el.windowType.value;
      this.syncFromState();
      this._scheduleDsp(30);
    });

    // Helper for paired slider + number input
    const bindPair = (slider, num, key, { min, max, isDsp, immediate = false, after }) => {
      const apply = (raw, fromSlider) => {
        let v = parseFloat(raw);
        if (!Number.isFinite(v)) return;
        v = Math.max(min, Math.min(max, v));
        st[key] = v;
        if (slider && !fromSlider) slider.value = String(v);
        if (num && fromSlider) num.value = String(v);
        if (after) after(v);
        if (isDsp) this._scheduleDsp(fromSlider ? 160 : 60);
        else if (immediate) this.onDisplayChange();
      };
      slider?.addEventListener('input', () => apply(slider.value, true));
      num?.addEventListener('change', () => apply(num.value, false));
    };

    bindPair(el.kaiserBeta, el.kaiserBetaNum, 'kaiserBeta', { min: 0, max: 25, isDsp: true });
    bindPair(el.windowMs, el.windowMsNum, 'windowMs', { min: 2, max: 500, isDsp: true });
    bindPair(el.hopMs, el.hopMsNum, 'hopMs', { min: 0.5, max: 200, isDsp: true });

    el.zeroPad.addEventListener('change', () => {
      st.zeroPadFactor = parseInt(el.zeroPad.value, 10) || 1;
      this._scheduleDsp(0);
    });

    // Linear / Log frequency bounds (instant GPU update!)
    // STFT phase / view mode & display frequency range
    if (el.stftDisplay) {
      el.stftDisplay.addEventListener('change', () => {
        st.stftDisplay = el.stftDisplay.value;
        this.syncFromState();
        this.onColormapChange();
        this._scheduleDsp(0);
      });
    }
    el.dispFMin.addEventListener('change', () => {
      const minBound = st.transform === 'log' ? 5 : 0;
      const v = Math.max(minBound, Math.min(st.dispFMax - 20, parseFloat(el.dispFMin.value) || 0));
      st.dispFMin = v;
      el.dispFMin.value = String(Math.round(v));
      this.onDisplayChange();
    });
    el.dispFMax.addEventListener('change', () => {
      const nyq = st.sampleRate / 2;
      const v = Math.max(st.dispFMin + 20, Math.min(nyq, parseFloat(el.dispFMax.value) || nyq));
      st.dispFMax = v;
      el.dispFMax.value = String(Math.round(v));
      this.onDisplayChange();
    });

    // Mel settings
    bindPair(el.nMels, el.nMelsNum, 'nMels', { min: 16, max: 512, isDsp: true });
    el.melScale.addEventListener('change', () => {
      st.melScale = el.melScale.value;
      this._scheduleDsp(0);
    });
    el.melFMin.addEventListener('change', () => {
      const v = Math.max(0, Math.min(st.melFMax - 50, parseFloat(el.melFMin.value) || 0));
      st.melFMin = v;
      el.melFMin.value = String(Math.round(v));
      this._scheduleDsp(50);
    });
    el.melFMax.addEventListener('change', () => {
      const nyq = st.sampleRate / 2;
      const v = Math.max(st.melFMin + 50, Math.min(nyq, parseFloat(el.melFMax.value) || nyq));
      st.melFMax = v;
      el.melFMax.value = String(Math.round(v));
      this._scheduleDsp(50);
    });

    // CQT settings
    el.cqtFMinPreset.addEventListener('change', () => {
      const val = parseFloat(el.cqtFMinPreset.value);
      if (Number.isFinite(val) && val > 0) {
        st.cqtFMin = val;
        el.cqtFMin.value = val.toFixed(2);
        this._scheduleDsp(0);
      }
    });
    el.cqtFMin.addEventListener('change', () => {
      const v = Math.max(10, Math.min(2000, parseFloat(el.cqtFMin.value) || 32.7));
      st.cqtFMin = v;
      el.cqtFMin.value = v.toFixed(2);
      el.cqtFMinPreset.value = 'custom';
      this._scheduleDsp(50);
    });
    el.cqtBpo.addEventListener('change', () => {
      st.binsPerOctave = parseInt(el.cqtBpo.value, 10) || 24;
      this._scheduleDsp(0);
    });
    bindPair(el.cqtOctaves, el.cqtOctavesNum, 'cqtOctaves', { min: 2, max: 10, isDsp: true });

    // Chroma settings
    el.chromaBins.addEventListener('change', () => {
      st.chromaBins = parseInt(el.chromaBins.value, 10) || 12;
      this._scheduleDsp(0);
    });
    el.chromaFMin.addEventListener('change', () => {
      st.chromaFMin = parseFloat(el.chromaFMin.value) || 32.70319566;
      this._scheduleDsp(0);
    });
    el.chromaOctaves.addEventListener('change', () => {
      const v = Math.max(2, Math.min(9, parseInt(el.chromaOctaves.value, 10) || 7));
      st.chromaOctaves = v;
      el.chromaOctaves.value = String(v);
      this._scheduleDsp(50);
    });
    el.chromaNorm.addEventListener('change', () => {
      st.chromaNormalize = el.chromaNorm.checked;
      this._scheduleDsp(0);
    });

    // Sliding window duration (seconds)
    bindPair(el.viewDur, el.viewDurNum, 'viewDuration', {
      min: 0.5,
      max: 60,
      isDsp: false,
      immediate: true,
      after: (v) => {
        el.viewDurHalf.textContent = `(±${(v / 2).toFixed(1)}s)`;
      },
    });

    // Colormap select & invert
    el.colormapSelect.addEventListener('change', () => {
      if (this._getActiveStftDisplay() === 'rainbowgram') {
        st.rainbowColormap = el.colormapSelect.value;
      } else {
        st.colormap = el.colormapSelect.value;
      }
      this._updateColorBarPreview();
      this.onColormapChange();
    });

    el.colormapInvert.addEventListener('change', () => {
      st.colormapInvert = el.colormapInvert.checked;
      this._updateColorBarPreview();
      this.onColormapChange();
    });

    // dB Color limits (dual-thumb range + numeric inputs)
    bindPair(el.dbMin, el.dbMinNum, 'dbMin', {
      min: -150,
      max: 15,
      isDsp: false,
      immediate: true,
      after: (v) => {
        if (v >= st.dbMax - 5) {
          st.dbMax = Math.min(20, v + 5);
          el.dbMax.value = String(st.dbMax);
          el.dbMaxNum.value = String(st.dbMax);
        }
        this._updateColorBarPreview();
      },
    });
    bindPair(el.dbMax, el.dbMaxNum, 'dbMax', {
      min: -140,
      max: 20,
      isDsp: false,
      immediate: true,
      after: (v) => {
        if (v <= st.dbMin + 5) {
          st.dbMin = Math.max(-150, v - 5);
          el.dbMin.value = String(st.dbMin);
          el.dbMinNum.value = String(st.dbMin);
        }
        this._updateColorBarPreview();
      },
    });

    el.btnAutoDb.addEventListener('click', () => {
      this.onAutoDb();
    });

    // Appearance checkboxes / selects
    el.timeAxisMode.addEventListener('change', () => {
      st.timeAxisMode = el.timeAxisMode.value;
      this.onDisplayChange();
    });
    el.showGrid.addEventListener('change', () => {
      st.showGrid = el.showGrid.checked;
      this.onDisplayChange();
    });
    el.smoothInterp.addEventListener('change', () => {
      st.smooth = el.smoothInterp.checked;
      this.onDisplayChange();
    });
  }

  _getActiveStftDisplay() {
    const st = this.state;
    if (st.transform !== 'linear' && st.transform !== 'log') return 'magnitude';
    return st.stftDisplay || 'magnitude';
  }

  _updateColorBarPreview() {
    const el = this._el;
    const st = this.state;
    const sliderMin = -140;
    const sliderMax = 20;
    const span = sliderMax - sliderMin;
    const pMin = Math.max(0, Math.min(100, ((st.dbMin - sliderMin) / span) * 100));
    const pMax = Math.max(pMin + 1, Math.min(100, ((st.dbMax - sliderMin) / span) * 100));

    el.colormapPreview.style.left = `${pMin}%`;
    el.colormapPreview.style.width = `${pMax - pMin}%`;
    const activeDisplay = this._getActiveStftDisplay();
    if (activeDisplay === 'magnitude') {
      el.colormapPreview.style.background = getColormapCSSGradient(st.colormap, st.colormapInvert);
    } else {
      el.colormapPreview.style.background = 'linear-gradient(90deg, #0d1117 0%, #e6edf3 100%)';
    }

    // Prevent thumbs from locking when close to sliderMax
    el.dbMin.style.zIndex = st.dbMin > sliderMax - 20 ? '4' : '2';
    el.dbMax.style.zIndex = '3';
  }

  /**
   * Synchronize all UI controls to match current `this.state`.
   */
  syncFromState() {
    const el = this._el;
    const st = this.state;

    for (const btn of el.transformButtons) {
      btn.classList.toggle('active', btn.dataset.transform === st.transform);
    }

    el.windowType.value = st.windowType;
    el.kaiserRow.hidden = st.windowType !== 'kaiser';
    el.kaiserBeta.value = String(st.kaiserBeta);
    el.kaiserBetaNum.value = String(st.kaiserBeta);

    const isCqt = st.transform === 'cqt';
    const isChroma = st.transform === 'chroma';
    const isMel = st.transform === 'mel';
    const isCqtBased = isCqt || isChroma;
    el.windowMsRow.hidden = isCqtBased;
    el.zeroPadRow.hidden = isCqtBased;

    el.windowMs.value = String(st.windowMs);
    el.windowMsNum.value = String(st.windowMs);
    el.hopMs.value = String(st.hopMs);
    el.hopMsNum.value = String(st.hopMs);
    el.zeroPad.value = String(st.zeroPadFactor);

    const isStft = !isCqtBased && !isMel;
    el.secStftFreq.hidden = !isStft;
    el.secMel.hidden = !isMel;
    el.secCqt.hidden = !isCqt;
    el.secChroma.hidden = !isChroma;

    if (el.rowStftDisplay) el.rowStftDisplay.hidden = !isStft;
    if (el.stftDisplay) el.stftDisplay.value = st.stftDisplay || 'magnitude';
    const activeDisplay = this._getActiveStftDisplay();
    const isRainbow = activeDisplay === 'rainbowgram';
    const isDiverging = activeDisplay === 'if_dev' || activeDisplay === 'group_delay';
    if (el.rowColormap) el.rowColormap.hidden = isDiverging;
    this._populateColormapOptions(isRainbow);
    if (el.labelColorLimits) {
      el.labelColorLimits.textContent = isRainbow
        ? 'Color & Alpha (dB)'
        : isDiverging
          ? 'Color & Brightness (dB)'
          : 'Color & Limits (dB)';
    }
    el.dispFMin.value = String(Math.round(st.dispFMin));
    el.dispFMax.value = String(Math.round(st.dispFMax));

    el.nMels.value = String(st.nMels);
    el.nMelsNum.value = String(st.nMels);
    el.melScale.value = st.melScale;
    el.melFMin.value = String(Math.round(st.melFMin));
    el.melFMax.value = String(Math.round(st.melFMax));

    el.cqtFMin.value = st.cqtFMin.toFixed(2);
    el.cqtBpo.value = String(st.binsPerOctave);
    el.cqtOctaves.value = String(st.cqtOctaves);
    el.cqtOctavesNum.value = String(st.cqtOctaves);

    el.chromaBins.value = String(st.chromaBins);
    el.chromaFMin.value = String(st.chromaFMin);
    el.chromaOctaves.value = String(st.chromaOctaves);
    el.chromaNorm.checked = Boolean(st.chromaNormalize);

    el.viewDur.value = String(st.viewDuration);
    el.viewDurNum.value = String(Number(st.viewDuration.toFixed(1)));
    el.viewDurHalf.textContent = `(±${(st.viewDuration / 2).toFixed(1)}s)`;

    el.colormapSelect.value = isRainbow
      ? st.rainbowColormap || 'twilight_shifted'
      : st.colormap;
    el.colormapInvert.checked = st.colormapInvert;

    el.dbMin.value = String(Math.max(-140, Math.min(20, st.dbMin)));
    el.dbMinNum.value = String(st.dbMin);
    el.dbMax.value = String(Math.max(-140, Math.min(20, st.dbMax)));
    el.dbMaxNum.value = String(st.dbMax);
    this._updateColorBarPreview();

    el.timeAxisMode.value = st.timeAxisMode;
    el.showGrid.checked = st.showGrid;
    el.smoothInterp.checked = st.smooth;
  }

  /**
   * Display resolved DSP parameters (FFT size, bin resolution, Q-factor, compute time, tile cache).
   */
  updateDspSummary(meta, elapsedMs = null, tileNote = null) {
    const el = this._el.dspSummary;
    if (!meta) {
      el.textContent = 'No audio loaded';
      return;
    }

    const srKhz = (meta.sampleRate / 1000).toFixed(1);
    const timeStr = elapsedMs !== null ? ` · ${Math.round(elapsedMs)} ms` : '';
    const tileStr = tileNote ? ` · ${tileNote}` : '';

    if (meta.transform === 'chroma') {
      const normStr = meta.chromaNormalize ? ' · norm' : '';
      el.textContent = `${srKhz} kHz · ${meta.nChroma} pitch bins (${meta.octaves} oct)${normStr} · hop ${meta.hopLength} smp${timeStr}${tileStr}`;
    } else if (meta.transform === 'cqt') {
      const qStr = meta.Q ? meta.Q.toFixed(1) : '—';
      el.textContent = `${srKhz} kHz · Q=${qStr} · ${meta.nBins} bins (${meta.octaves} oct) · hop ${meta.hopLength} smp${timeStr}${tileStr}`;
    } else if (meta.transform === 'mel') {
      const df = (meta.sampleRate / meta.fftSize).toFixed(1);
      const unit = meta.melScale === 'erb' ? 'ERB' : meta.melScale === 'bark' ? 'Bark' : 'mels';
      el.textContent = `${srKhz} kHz · win ${meta.winLength} · Nfft ${meta.fftSize} (Δf ${df} Hz) · ${meta.nMels} ${unit}${timeStr}${tileStr}`;
    } else {
      const df = (meta.sampleRate / meta.fftSize).toFixed(1);
      el.textContent = `${srKhz} kHz · win ${meta.winLength} · hop ${meta.hopLength} · Nfft ${meta.fftSize} (Δf ${df} Hz)${timeStr}${tileStr}`;
    }
  }
}
