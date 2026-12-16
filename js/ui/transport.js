/**
 * Audio Source & Transport UI Controller.
 * Manages the unified single-row top bar, docked Source & Controls side panels,
 * URL input, File upload + drag-and-drop, Microphone capture toggle, Demo signals,
 * Playback transport, Stereo/Mid/Side view & monitor selector, Export menu (PNG & WAV),
 * and keyboard hotkeys.
 */

import { TEST_SIGNALS } from '../audio/test-signals.js';
import { formatTime } from '../render/overlay-renderer.js';

const MIN_SPEED = 0.05;
const MAX_SPEED = 16.0;

function formatCompactStereoLabel(stereoMode, monitorMode) {
  const prefix = stereoMode === 'lr' ? 'L/R' : 'M/S';
  const viewNames = {
    stereo: 'Both',
    mid: 'Mid',
    side: 'Side',
    left: 'Left',
    right: 'Right',
  };
  const view = viewNames[monitorMode] || 'Both';
  return `${prefix} · ${view} ▾`;
}

function formatSpeed(rate) {
  return `${parseFloat(rate.toFixed(3))}×`;
}

function parseSpeedText(raw) {
  const s = String(raw || '').trim().replace(/[x×]$/i, '').trim();
  if (!s) return NaN;
  const frac = s.match(/^(\d*\.?\d+)\s*\/\s*(\d*\.?\d+)$/);
  if (frac) {
    const num = parseFloat(frac[1]);
    const den = parseFloat(frac[2]);
    return den > 0 ? num / den : NaN;
  }
  return parseFloat(s);
}

export class TransportController {
  constructor(callbacks) {
    this.cb = callbacks;
    this._isScrubbingSlider = false;
    this._stereoMode = 'ms';
    this._monitorMode = 'stereo';
    this._isStereo = true;
    this._playbackRate = 1.0;
    this._exportAnchor = null;

    this._initDOM();
    this._bindEvents();
    this._syncDrawerButtonHighlight();
  }

  _initDOM() {
    const q = (id) => document.getElementById(id);

    this.el = {
      // Unified top bar
      btnTopMic: q('btn-top-mic'),
      btnRestart: q('btn-restart'),
      btnPlayPause: q('btn-play-pause'),
      timeCur: q('time-cur'),
      timeDur: q('time-dur'),
      seekSlider: q('transport-seek'),
      timelineBar: q('timeline-bar'),
      timelineWindow: q('timeline-window'),
      timelineProgress: q('timeline-progress'),
      speedInput: q('transport-speed'),
      btnSpeedPresets: q('btn-speed-presets'),
      speedDropdown: q('speed-dropdown'),
      speedPresetItems: Array.from(document.querySelectorAll('.speed-preset-item')),
      btnLoop: q('btn-loop'),
      stereoControlsWide: q('stereo-controls-wide'),
      stereoModeGroup: q('stereo-mode-group'),
      stereoModeButtons: Array.from(document.querySelectorAll('[data-stereo-mode]')),
      topMonitorGroup: q('top-monitor-group'),
      btnMonitorCh0: q('btn-monitor-ch0'),
      btnMonitorCh1: q('btn-monitor-ch1'),
      btnTopMonitor: q('btn-top-monitor'),
      monitorButtons: Array.from(document.querySelectorAll('[data-monitor]')),
      stereoDropdown: q('stereo-dropdown'),
      stereoMenuViewButtons: Array.from(document.querySelectorAll('[data-stereo-view]')),
      stereoMenuViewCh0: q('btn-menu-view-ch0'),
      stereoMenuViewCh1: q('btn-menu-view-ch1'),
      stereoMenuSubBoth: q('stereo-menu-sub-both'),
      stereoMenuLblCh0: q('stereo-menu-lbl-ch0'),
      stereoMenuSubCh0: q('stereo-menu-sub-ch0'),
      stereoMenuKbdCh0: q('stereo-menu-kbd-ch0'),
      stereoMenuLblCh1: q('stereo-menu-lbl-ch1'),
      stereoMenuSubCh1: q('stereo-menu-sub-ch1'),
      stereoMenuKbdCh1: q('stereo-menu-kbd-ch1'),
      btnExportMenu: q('btn-export-menu'),
      btnToggleControls: q('btn-toggle-controls'),

      // Source controls (top of docked Controls drawer)
      sourceTabs: Array.from(document.querySelectorAll('[data-source-tab]')),
      sourcePanels: Array.from(document.querySelectorAll('[data-source-panel]')),
      urlInput: q('input-audio-url'),
      btnLoadUrl: q('btn-load-url'),
      fileInput: q('input-audio-file'),
      btnPickFile: q('btn-pick-file'),
      btnMicToggle: q('btn-mic-toggle'),
      micMaxDur: q('ctrl-mic-max-dur'),
      micRawAudio: q('ctrl-mic-raw'),
      micStereo: q('ctrl-mic-stereo'),
      micMeterFill: q('mic-meter-fill'),
      demoSelect: q('select-demo-signal'),
      btnLoadDemo: q('btn-load-demo'),

      // Export dropdown
      exportDropdown: q('export-dropdown'),
      btnExportPng: q('btn-export-png'),
      btnExportWav: q('btn-export-wav'),

      // Side drawer
      btnCloseDrawer: q('btn-close-drawer'),
      controlsDrawer: q('controls-drawer'),
      drawerBackdrop: q('drawer-backdrop'),

      // Status & drop overlay
      sourceTitle: q('source-title'),
      statusBanner: q('status-banner'),
      dropOverlay: q('drop-overlay'),
    };

    // Populate synthetic demo signals
    this.el.demoSelect.innerHTML = '';
    for (const sig of TEST_SIGNALS) {
      const opt = document.createElement('option');
      opt.value = sig.id;
      opt.textContent = sig.label;
      this.el.demoSelect.appendChild(opt);
    }
  }

  _syncDrawerButtonHighlight() {
    const isOpen = this.el.controlsDrawer.classList.contains('open');
    this.el.btnToggleControls.classList.toggle('active', isOpen);
  }

  openDrawer({ immediate = false } = {}) {
    this.el.controlsDrawer.classList.add('open');
    this.el.drawerBackdrop.classList.add('visible');
    this._syncDrawerButtonHighlight();
    if (!immediate) {
      setTimeout(() => this.cb.onLayoutChange(), 210);
      this.cb.onLayoutChange();
    }
  }

  closeDrawer() {
    this.el.controlsDrawer.classList.remove('open');
    this.el.drawerBackdrop.classList.remove('visible');
    this._syncDrawerButtonHighlight();
    setTimeout(() => this.cb.onLayoutChange(), 210);
    this.cb.onLayoutChange();
  }

  toggleDrawer() {
    if (this.el.controlsDrawer.classList.contains('open')) {
      this.closeDrawer();
    } else {
      this.openDrawer();
    }
  }

  _openSpeedMenu() {
    const menu = this.el.speedDropdown;
    if (!menu.hidden) {
      this._closeSpeedMenu();
      return;
    }
    this._closeExportMenu();
    this._closeStereoMenu();
    menu.hidden = false;
    this.el.btnSpeedPresets.setAttribute('aria-expanded', 'true');
    this.el.btnSpeedPresets.classList.add('active');

    const wrap = this.el.speedInput.parentElement || this.el.btnSpeedPresets;
    const rect = wrap.getBoundingClientRect();
    const menuW = menu.offsetWidth || 82;
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
    const top = Math.min(window.innerHeight - 120, rect.bottom + 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  _closeSpeedMenu() {
    const menu = this.el.speedDropdown;
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    this.el.btnSpeedPresets.setAttribute('aria-expanded', 'false');
    this.el.btnSpeedPresets.classList.remove('active');
  }

  setPlaybackRate(rate, { notify = true } = {}) {
    const parsed = Number(rate);
    const clamped =
      Number.isFinite(parsed) && parsed > 0
        ? Math.max(MIN_SPEED, Math.min(MAX_SPEED, parsed))
        : this._playbackRate;
    this._playbackRate = clamped;
    this.el.speedInput.value = formatSpeed(clamped);
    for (const item of this.el.speedPresetItems) {
      const preset = parseFloat(item.dataset.speed);
      item.classList.toggle('active', Math.abs(preset - clamped) < 1e-4);
    }
    if (notify) this.cb.onPlaybackRate(clamped);
    return clamped;
  }

  _openExportMenu(anchorEl) {
    const menu = this.el.exportDropdown;
    if (!menu.hidden && this._exportAnchor === anchorEl) {
      this._closeExportMenu();
      return;
    }
    this._closeSpeedMenu();
    this._closeStereoMenu();
    this._exportAnchor = anchorEl;
    menu.hidden = false;
    anchorEl.setAttribute('aria-expanded', 'true');
    anchorEl.classList.add('active');

    const rect = anchorEl.getBoundingClientRect();
    const menuW = menu.offsetWidth || 168;
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
    const top = Math.min(window.innerHeight - 96, rect.bottom + 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  _closeExportMenu() {
    const menu = this.el.exportDropdown;
    if (menu.hidden) return;
    menu.hidden = true;
    if (this._exportAnchor) {
      this._exportAnchor.setAttribute('aria-expanded', 'false');
      this._exportAnchor.classList.remove('active');
      this._exportAnchor = null;
    }
  }

  _openStereoMenu() {
    const menu = this.el.stereoDropdown;
    if (!menu) return;
    if (!menu.hidden) {
      this._closeStereoMenu();
      return;
    }
    this._closeSpeedMenu();
    this._closeExportMenu();
    menu.hidden = false;
    this.el.btnTopMonitor.setAttribute('aria-expanded', 'true');
    this.el.btnTopMonitor.classList.add('active');

    const rect = this.el.btnTopMonitor.getBoundingClientRect();
    const menuW = menu.offsetWidth || 228;
    const menuH = menu.offsetHeight || 200;
    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
    const top = Math.min(window.innerHeight - menuH - 8, rect.bottom + 4);
    menu.style.left = `${left}px`;
    menu.style.top = `${Math.max(8, top)}px`;
  }

  _closeStereoMenu() {
    const menu = this.el.stereoDropdown;
    if (!menu || menu.hidden) return;
    menu.hidden = true;
    this.el.btnTopMonitor.setAttribute('aria-expanded', 'false');
    this.el.btnTopMonitor.classList.toggle('active', this._monitorMode !== 'stereo');
  }

  _bindEvents() {
    const el = this.el;

    // Source tabs
    for (const tab of el.sourceTabs) {
      tab.addEventListener('click', () => {
        this.setActiveSourceTab(tab.dataset.sourceTab);
      });
    }

    // URL load
    el.btnLoadUrl.addEventListener('click', () => {
      this.cb.onLoadUrl(el.urlInput.value);
    });
    el.urlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.cb.onLoadUrl(el.urlInput.value);
      }
    });

    // File upload
    el.btnPickFile.addEventListener('click', () => el.fileInput.click());
    el.fileInput.addEventListener('change', () => {
      const file = el.fileInput.files && el.fileInput.files[0];
      if (file) {
        this.cb.onLoadFile(file);
        el.fileInput.value = '';
      }
    });

    // Drag & Drop anywhere on window
    let dragCounter = 0;
    window.addEventListener('dragenter', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
        dragCounter++;
        el.dropOverlay.classList.add('visible');
      }
    });
    window.addEventListener('dragover', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    });
    window.addEventListener('dragleave', () => {
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) el.dropOverlay.classList.remove('visible');
    });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragCounter = 0;
      el.dropOverlay.classList.remove('visible');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) {
        this.setActiveSourceTab('file');
        this.cb.onLoadFile(file);
      }
    });

    // Microphone (top bar quick toggle & Source panel button)
    const triggerMic = () => this.cb.onToggleMic(this.getMicOptions());
    el.btnMicToggle.addEventListener('click', triggerMic);
    el.btnTopMic.addEventListener('click', triggerMic);

    // Demo signal
    el.btnLoadDemo.addEventListener('click', () => {
      this.cb.onLoadDemo(el.demoSelect.value);
    });

    // Playback transport
    el.btnPlayPause.addEventListener('click', () => this.cb.onTogglePlay());
    el.btnRestart.addEventListener('click', () => this.cb.onSeek(0));

    el.seekSlider.addEventListener('pointerdown', () => {
      this._isScrubbingSlider = true;
    });
    el.seekSlider.addEventListener('input', () => {
      const val = parseFloat(el.seekSlider.value) || 0;
      const max = parseFloat(el.seekSlider.max) || 0;
      if (el.timelineProgress && max > 0) {
        const pct = Math.max(0, Math.min(100, (val / max) * 100));
        el.timelineProgress.style.width = `${pct.toFixed(3)}%`;
      }
      this.cb.onSeek(val);
    });
    const endScrub = () => {
      this._isScrubbingSlider = false;
    };
    el.seekSlider.addEventListener('pointerup', endScrub);
    el.seekSlider.addEventListener('change', endScrub);

    // Editable playback speed + preset menu
    const commitSpeedInput = () => {
      const parsed = parseSpeedText(el.speedInput.value);
      if (Number.isFinite(parsed) && parsed > 0) {
        this.setPlaybackRate(parsed, { notify: true });
      } else {
        el.speedInput.value = formatSpeed(this._playbackRate);
      }
    };
    el.speedInput.addEventListener('focus', () => {
      el.speedInput.value = String(parseFloat(this._playbackRate.toFixed(3)));
      el.speedInput.select();
    });
    el.speedInput.addEventListener('blur', () => commitSpeedInput());
    el.speedInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitSpeedInput();
        el.speedInput.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        el.speedInput.value = formatSpeed(this._playbackRate);
        el.speedInput.blur();
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const step = e.shiftKey ? 0.25 : 0.05;
        const delta = e.key === 'ArrowUp' ? step : -step;
        const base = parseSpeedText(el.speedInput.value);
        const cur = Number.isFinite(base) && base > 0 ? base : this._playbackRate;
        const next = Math.round((cur + delta) * 1000) / 1000;
        const applied = this.setPlaybackRate(next, { notify: true });
        el.speedInput.value = String(parseFloat(applied.toFixed(3)));
      }
    });
    el.speedInput.addEventListener('dblclick', () => {
      this.setPlaybackRate(1.0, { notify: true });
      el.speedInput.select();
    });
    el.btnSpeedPresets.addEventListener('click', (e) => {
      e.stopPropagation();
      this._openSpeedMenu();
    });
    for (const item of el.speedPresetItems) {
      item.addEventListener('click', () => {
        const val = parseFloat(item.dataset.speed);
        this.setPlaybackRate(val, { notify: true });
        this._closeSpeedMenu();
      });
    }

    el.btnLoop.addEventListener('click', () => {
      const next = !el.btnLoop.classList.contains('active');
      el.btnLoop.classList.toggle('active', next);
      el.btnLoop.setAttribute('aria-pressed', String(next));
      this.cb.onLoop(next);
    });

    // Stereo channel representation (M/S vs L/R)
    for (const btn of el.stereoModeButtons) {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.stereoMode;
        if (mode === this._stereoMode) return;
        this.setStereoMode(mode);
        if (this.cb.onStereoMode) this.cb.onStereoMode(mode, this._monitorMode);
      });
    }

    // Both / Mid / Side (or Both / Left / Right) view & monitor selector
    for (const btn of el.monitorButtons) {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.monitor;
        this.setMonitorMode(mode);
        this.cb.onMonitorMode(mode);
      });
    }
    el.btnTopMonitor.addEventListener('click', (e) => {
      if (!this._isStereo) return;
      e.stopPropagation();
      this._openStereoMenu();
    });
    for (const btn of el.stereoMenuViewButtons) {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.stereoView;
        this.setMonitorMode(mode);
        this._closeStereoMenu();
        this.cb.onMonitorMode(mode);
      });
    }

    // Export dropdown menu (PNG & WAV)
    el.btnExportMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      this._openExportMenu(el.btnExportMenu);
    });
    el.btnExportPng.addEventListener('click', () => {
      this._closeExportMenu();
      this.cb.onExportPng();
    });
    el.btnExportWav.addEventListener('click', () => {
      this._closeExportMenu();
      this.cb.onExportWav();
    });
    document.addEventListener('pointerdown', (e) => {
      if (
        !el.exportDropdown.hidden &&
        !el.exportDropdown.contains(e.target) &&
        !(this._exportAnchor && this._exportAnchor.contains(e.target))
      ) {
        this._closeExportMenu();
      }
      if (
        !el.speedDropdown.hidden &&
        !el.speedDropdown.contains(e.target) &&
        !el.btnSpeedPresets.contains(e.target)
      ) {
        this._closeSpeedMenu();
      }
      if (
        el.stereoDropdown &&
        !el.stereoDropdown.hidden &&
        !el.stereoDropdown.contains(e.target) &&
        !el.btnTopMonitor.contains(e.target)
      ) {
        this._closeStereoMenu();
      }
    });
    window.addEventListener('resize', () => {
      this._closeExportMenu();
      this._closeSpeedMenu();
      this._closeStereoMenu();
    });

    // Side panel toggle
    el.btnToggleControls.addEventListener('click', () => this.toggleDrawer());
    el.btnCloseDrawer.addEventListener('click', () => this.closeDrawer());
    el.drawerBackdrop.addEventListener('click', () => this.closeDrawer());

    const selectChannel = (stereoMode, monitorMode) => {
      if (!this._isStereo) return;
      if (this._stereoMode !== stereoMode) {
        this.setStereoMode(stereoMode);
        this.setMonitorMode(monitorMode);
        if (this.cb.onStereoMode) this.cb.onStereoMode(stereoMode, monitorMode);
      } else {
        this.setMonitorMode(monitorMode);
        this.cb.onMonitorMode(monitorMode);
      }
    };

    // Keyboard shortcuts (ignore when typing in an input/select)
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        this._closeExportMenu();
        this._closeSpeedMenu();
        this._closeStereoMenu();
        return;
      }
      const tag = document.activeElement && document.activeElement.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        this.cb.onTogglePlay();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.cb.onStepTime(e.shiftKey ? -5 : -1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        this.cb.onStepTime(e.shiftKey ? 5 : 1);
      } else if (e.key === 'm' || e.key === 'M') {
        selectChannel('ms', 'mid');
      } else if (e.key === 's' || e.key === 'S') {
        selectChannel('ms', 'side');
      } else if (e.key === 'l' || e.key === 'L') {
        selectChannel('lr', 'left');
      } else if (e.key === 'r' || e.key === 'R') {
        selectChannel('lr', 'right');
      } else if (e.key === 'b' || e.key === 'B') {
        if (!this._isStereo) return;
        this.setMonitorMode('stereo');
        this.cb.onMonitorMode('stereo');
      } else if (e.key === '+' || e.key === '=') {
        this.cb.onZoomViewDuration(0.8);
      } else if (e.key === '-' || e.key === '_') {
        this.cb.onZoomViewDuration(1.25);
      }
    });
  }

  setActiveSourceTab(target) {
    for (const tab of this.el.sourceTabs) {
      tab.classList.toggle('active', tab.dataset.sourceTab === target);
    }
    for (const panel of this.el.sourcePanels) {
      panel.hidden = panel.dataset.sourcePanel !== target;
    }
  }

  setStereoMode(mode) {
    if (mode !== 'ms' && mode !== 'lr') return;
    this._stereoMode = mode;
    for (const btn of this.el.stereoModeButtons) {
      btn.classList.toggle('active', btn.dataset.stereoMode === mode);
    }
    const isLR = mode === 'lr';
    if (this.el.btnMonitorCh0) {
      this.el.btnMonitorCh0.dataset.monitor = isLR ? 'left' : 'mid';
      this.el.btnMonitorCh0.textContent = isLR ? 'Left' : 'Mid';
    }
    if (this.el.btnMonitorCh1) {
      this.el.btnMonitorCh1.dataset.monitor = isLR ? 'right' : 'side';
      this.el.btnMonitorCh1.textContent = isLR ? 'Right' : 'Side';
    }
    if (this.el.stereoMenuViewCh0) {
      this.el.stereoMenuViewCh0.dataset.stereoView = isLR ? 'left' : 'mid';
    }
    if (this.el.stereoMenuViewCh1) {
      this.el.stereoMenuViewCh1.dataset.stereoView = isLR ? 'right' : 'side';
    }
    if (this.el.stereoMenuSubBoth) {
      this.el.stereoMenuSubBoth.textContent = isLR ? 'Left + Right' : 'Mid + Side';
    }
    if (this.el.stereoMenuLblCh0) {
      this.el.stereoMenuLblCh0.textContent = isLR ? 'Left-only' : 'Mid-only';
    }
    if (this.el.stereoMenuSubCh0) {
      this.el.stereoMenuSubCh0.textContent = isLR ? '(L)' : '(L+R)/2';
    }
    if (this.el.stereoMenuKbdCh0) {
      this.el.stereoMenuKbdCh0.textContent = isLR ? 'L' : 'M';
    }
    if (this.el.stereoMenuLblCh1) {
      this.el.stereoMenuLblCh1.textContent = isLR ? 'Right-only' : 'Side-only';
    }
    if (this.el.stereoMenuSubCh1) {
      this.el.stereoMenuSubCh1.textContent = isLR ? '(R)' : '(L−R)/2';
    }
    if (this.el.stereoMenuKbdCh1) {
      this.el.stereoMenuKbdCh1.textContent = isLR ? 'R' : 'S';
    }
    // Map active solo channel seamlessly across M/S <-> L/R
    if (this._monitorMode === 'mid' && isLR) this._monitorMode = 'left';
    else if (this._monitorMode === 'side' && isLR) this._monitorMode = 'right';
    else if (this._monitorMode === 'left' && !isLR) this._monitorMode = 'mid';
    else if (this._monitorMode === 'right' && !isLR) this._monitorMode = 'side';
    this.setMonitorMode(this._monitorMode);
  }

  setMonitorMode(mode) {
    this._monitorMode = mode;
    for (const btn of this.el.monitorButtons) {
      btn.classList.toggle('active', btn.dataset.monitor === mode);
    }
    for (const btn of this.el.stereoMenuViewButtons) {
      const isActive = btn.dataset.stereoView === mode;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-checked', String(isActive));
    }
    this.el.btnTopMonitor.textContent = formatCompactStereoLabel(this._stereoMode, mode);
    const menuOpen = this.el.stereoDropdown && !this.el.stereoDropdown.hidden;
    this.el.btnTopMonitor.classList.toggle('active', mode !== 'stereo' || menuOpen);
  }

  setStereoAvailable(isStereo) {
    this._isStereo = Boolean(isStereo);
    if (this.el.stereoControlsWide) this.el.stereoControlsWide.hidden = !isStereo;
    if (this.el.stereoModeGroup) this.el.stereoModeGroup.hidden = !isStereo;
    this.el.topMonitorGroup.hidden = !isStereo;
    this.el.btnTopMonitor.hidden = !isStereo;
    if (!isStereo) this._closeStereoMenu();
    for (const btn of this.el.monitorButtons) {
      btn.disabled = !isStereo;
    }
  }

  setPlaying(isPlaying) {
    this.el.btnPlayPause.textContent = isPlaying ? '⏸' : '▶';
    this.el.btnPlayPause.classList.toggle('playing', isPlaying);
  }

  getMicOptions() {
    return {
      rawAudio: this.el.micRawAudio.checked,
      preferStereo: this.el.micStereo.checked,
      maxDurationSec: parseInt(this.el.micMaxDur.value, 10) || 60,
    };
  }

  setRecording(isRecording) {
    this.el.btnMicToggle.textContent = isRecording ? '⏹ Stop & Freeze' : '● Listen';
    this.el.btnMicToggle.classList.toggle('recording', isRecording);
    this.el.btnTopMic.innerHTML = isRecording
      ? '⏹<span class="hide-xs"> Stop</span>'
      : '●<span class="hide-xs"> Mic</span>';
    this.el.btnTopMic.classList.toggle('recording', isRecording);
    this.el.micMaxDur.disabled = isRecording;
    if (!isRecording) {
      this.el.micMeterFill.style.width = '0%';
    }
  }

  setMicLevel(rmsDb) {
    const pct = Math.max(0, Math.min(100, ((rmsDb + 60) / 60) * 100));
    this.el.micMeterFill.style.width = `${pct.toFixed(1)}%`;
  }

  setSourceTitle(text) {
    this.el.sourceTitle.textContent = text;
    this.el.sourceTitle.title = text;
  }

  syncTimelineLayout(layout) {
    if (!layout || !this.el.timelineBar) return;
    const rightMargin = Math.max(0, layout.width - (layout.plotX + layout.plotW));
    this.el.timelineBar.style.setProperty('--plot-left', `${layout.plotX}px`);
    this.el.timelineBar.style.setProperty('--plot-right', `${rightMargin}px`);
  }

  updateTime(currentTime, duration, liveMaxBufSec = null, tStart = 0, tEnd = 0) {
    if (liveMaxBufSec !== null) {
      const cur = Math.max(0, currentTime);
      const span = Math.max(0.1, tEnd - tStart);
      const liveFrac = Math.max(0, Math.min(1, (cur - tStart) / span));
      this.el.timeCur.textContent = formatTime(cur, cur < 60);
      this.el.timeDur.textContent = `${liveMaxBufSec}s`;
      if (this.el.timelineWindow) this.el.timelineWindow.hidden = true;
      if (this.el.timelineProgress) {
        this.el.timelineProgress.style.width = `${(liveFrac * 100).toFixed(3)}%`;
      }
      if (!this._isScrubbingSlider) {
        this.el.seekSlider.max = '1';
        this.el.seekSlider.value = String(liveFrac);
      }
      return;
    }

    const dur = Math.max(0, duration);
    const cur = Math.max(0, Math.min(dur || currentTime, currentTime));
    this.el.timeCur.textContent = formatTime(cur, cur < 60);
    this.el.timeDur.textContent = formatTime(dur, false);

    const frac = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
    if (this.el.timelineProgress) {
      this.el.timelineProgress.style.width = `${(frac * 100).toFixed(3)}%`;
    }

    if (this.el.timelineWindow) {
      const winSpan = tEnd - tStart;
      if (dur > 0 && winSpan > 0) {
        const wLeft = Math.max(0, Math.min(1, tStart / dur));
        const wRight = Math.max(wLeft, Math.min(1, tEnd / dur));
        this.el.timelineWindow.hidden = false;
        this.el.timelineWindow.style.left = `${(wLeft * 100).toFixed(3)}%`;
        this.el.timelineWindow.style.width = `${((wRight - wLeft) * 100).toFixed(3)}%`;
      } else {
        this.el.timelineWindow.hidden = true;
      }
    }

    if (!this._isScrubbingSlider) {
      this.el.seekSlider.max = String(Math.max(0.01, dur));
      this.el.seekSlider.value = String(cur);
    }
  }

  setStatus(message, kind = 'info') {
    const banner = this.el.statusBanner;
    if (!message) {
      banner.hidden = true;
      banner.textContent = '';
      banner.className = 'status-banner';
      return;
    }
    banner.hidden = false;
    banner.textContent = message;
    banner.className = `status-banner ${kind}`;
  }
}
