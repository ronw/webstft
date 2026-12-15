/**
 * Web Audio Engine for WebSTFT.
 * Handles URL fetching, local file decoding, Mid/Side PCM extraction,
 * and sample-accurate playback with glitch-free Stereo / Mid / Side monitoring.
 */

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.audioBuffer = null;
    this.sourceLabel = '';
    this.isStereo = false;

    // Extracted analysis channels: [mono] or [mid, side]
    this.analysisChannels = [];

    // Playback state
    this.sourceNode = null;
    this.isPlaying = false;
    this.playbackRate = 1.0;
    this.loop = false;
    this.stereoMode = 'ms'; // 'ms' | 'lr'
    this.monitorMode = 'stereo'; // 'stereo' | 'mid' | 'side' | 'left' | 'right'

    // Playhead tracking
    this._playStartCtxTime = 0;
    this._playStartOffset = 0;
    this._pausedAt = 0;

    // Persistent monitoring routing graph
    this._graphReady = false;
    this._stereoInput = null;
    this._monoInput = null;
    this._gLL = null;
    this._gRL = null;
    this._gLR = null;
    this._gRR = null;
    this._masterGain = null;

    this.onEnded = null;
  }

  /**
   * Synchronously get or create the AudioContext without blocking on autoplay resume.
   * Safe to call on initial page load (e.g. ?url= deep links) for decodeAudioData/createBuffer.
   */
  getContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('Web Audio API is not supported in this browser.');
      }
      this.ctx = new AudioCtx();
    }
    if (!this._graphReady) {
      this._buildMonitoringGraph();
    }
    return this.ctx;
  }

  /**
   * Ensure AudioContext exists and is resumed (call inside user gestures like Play or Record).
   */
  async ensureContext() {
    const ctx = this.getContext();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    return ctx;
  }

  _buildMonitoringGraph() {
    const ctx = this.ctx;

    // Master output gain
    this._masterGain = ctx.createGain();
    this._masterGain.gain.value = 1.0;
    this._masterGain.connect(ctx.destination);

    // Mono bypass path
    this._monoInput = ctx.createGain();
    this._monoInput.gain.value = 1.0;
    this._monoInput.connect(this._masterGain);

    // Stereo M/S matrix path:
    // input -> splitter(2) -> 2x2 Gain matrix -> merger(2) -> masterGain
    this._stereoInput = ctx.createGain();
    this._stereoInput.channelCount = 2;
    this._stereoInput.channelCountMode = 'explicit';

    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);

    this._gLL = ctx.createGain();
    this._gRL = ctx.createGain();
    this._gLR = ctx.createGain();
    this._gRR = ctx.createGain();
    for (const g of [this._gLL, this._gRL, this._gLR, this._gRR]) {
      g.channelCount = 1;
      g.channelCountMode = 'explicit';
    }

    this._stereoInput.connect(splitter);
    splitter.connect(this._gLL, 0);
    splitter.connect(this._gRL, 1);
    splitter.connect(this._gLR, 0);
    splitter.connect(this._gRR, 1);

    this._gLL.connect(merger, 0, 0);
    this._gRL.connect(merger, 0, 0);
    this._gLR.connect(merger, 0, 1);
    this._gRR.connect(merger, 0, 1);

    merger.connect(this._masterGain);

    this._graphReady = true;
    this._applyMonitorGains(true);
  }

  /**
   * Switch stereo analysis representation between 'ms' (Mid/Side) and 'lr' (Left/Right).
   */
  setStereoMode(mode) {
    if (mode !== 'ms' && mode !== 'lr') return;
    if (this.stereoMode === mode) return;
    this.stereoMode = mode;
    if (this.audioBuffer) {
      this._extractAnalysisChannels();
    }
  }

  /**
   * Switch playback monitoring between 'stereo', 'mid', 'side', 'left', and 'right' seamlessly.
   */
  setMonitorMode(mode) {
    if (!['stereo', 'mid', 'side', 'left', 'right'].includes(mode)) return;
    this.monitorMode = mode;
    if (this._graphReady) {
      this._applyMonitorGains(false);
    }
  }

  _applyMonitorGains(immediate = false) {
    if (!this.ctx || !this._graphReady) return;
    let ll = 1, rl = 0, lr = 0, rr = 1;
    if (this.monitorMode === 'mid') {
      ll = 0.5; rl = 0.5; lr = 0.5; rr = 0.5;
    } else if (this.monitorMode === 'side') {
      ll = 0.5; rl = -0.5; lr = 0.5; rr = -0.5;
    } else if (this.monitorMode === 'left') {
      ll = 1; rl = 0; lr = 0; rr = 0;
    } else if (this.monitorMode === 'right') {
      ll = 0; rl = 0; lr = 0; rr = 1;
    }

    const now = this.ctx.currentTime;
    const snap = immediate || this.ctx.state !== 'running';
    const setGain = (param, target) => {
      param.cancelScheduledValues(now);
      if (snap) {
        param.setValueAtTime(target, now);
        param.value = target;
      } else {
        param.setTargetAtTime(target, now, 0.015);
      }
    };

    setGain(this._gLL.gain, ll);
    setGain(this._gRL.gain, rl);
    setGain(this._gLR.gain, lr);
    setGain(this._gRR.gain, rr);
  }

  /**
   * Fetch and decode an arbitrary audio file from a URL.
   */
  async loadFromUrl(url) {
    const trimmed = (url || '').trim();
    if (!trimmed) throw new Error('Please enter an audio URL.');

    const ctx = this.getContext();
    let response;
    try {
      response = await fetch(trimmed, { mode: 'cors' });
    } catch (err) {
      throw new Error(
        `Network or CORS error fetching URL. Remote servers must send Access-Control-Allow-Origin headers for browser audio analysis. Try downloading the file and uploading or dropping it here.`
      );
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} (${response.statusText || 'Error'}) loading URL.`);
    }

    const arrayBuffer = await response.arrayBuffer();
    if (!arrayBuffer || arrayBuffer.byteLength === 0) {
      throw new Error('Fetched file is empty.');
    }

    let decoded;
    try {
      decoded = await this._decodeArrayBuffer(ctx, arrayBuffer);
    } catch (err) {
      throw new Error(`Could not decode audio format from URL (${err.message || 'unsupported codec'}).`);
    }

    let label = trimmed;
    try {
      const u = new URL(trimmed);
      const base = u.pathname.split('/').filter(Boolean).pop();
      label = decodeURIComponent(base || u.hostname);
    } catch {
      // keep raw string
    }

    return this.loadFromAudioBuffer(decoded, label);
  }

  /**
   * Decode a local File/Blob uploaded or dropped by the user.
   */
  async loadFromFile(file) {
    if (!file) throw new Error('No file selected.');
    const ctx = this.getContext();
    const arrayBuffer = await file.arrayBuffer();
    let decoded;
    try {
      decoded = await this._decodeArrayBuffer(ctx, arrayBuffer);
    } catch (err) {
      throw new Error(`Could not decode "${file.name}" (${err.message || 'unsupported audio codec'}).`);
    }
    return this.loadFromAudioBuffer(decoded, file.name);
  }

  /**
   * Load an existing AudioBuffer (from file, URL, mic stop, or synthetic test signal),
   * extracting Mono, Mid/Side, or Left/Right Float32Arrays.
   */
  loadFromAudioBuffer(audioBuffer, label = 'Audio') {
    this.stop();
    this.audioBuffer = audioBuffer;
    this.sourceLabel = label;
    this._pausedAt = 0;

    this._extractAnalysisChannels();

    return {
      sampleRate: audioBuffer.sampleRate,
      duration: audioBuffer.duration,
      length: audioBuffer.length,
      numChannels: this.analysisChannels.length,
      isStereo: this.isStereo,
      label: this.sourceLabel,
    };
  }

  _extractAnalysisChannels() {
    if (!this.audioBuffer) {
      this.analysisChannels = [];
      this.isStereo = false;
      return;
    }
    const nCh = this.audioBuffer.numberOfChannels;
    const len = this.audioBuffer.length;

    if (nCh >= 2) {
      this.isStereo = true;
      const left = this.audioBuffer.getChannelData(0);
      const right = this.audioBuffer.getChannelData(1);
      if (this.stereoMode === 'lr') {
        this.analysisChannels = [left, right];
      } else {
        const mid = new Float32Array(len);
        const side = new Float32Array(len);
        for (let i = 0; i < len; i++) {
          const l = left[i];
          const r = right[i];
          mid[i] = 0.5 * (l + r);
          side[i] = 0.5 * (l - r);
        }
        this.analysisChannels = [mid, side];
      }
    } else {
      this.isStereo = false;
      this.analysisChannels = [new Float32Array(this.audioBuffer.getChannelData(0))];
    }
  }

  /**
   * Return fresh copies of analysis channels (safe to transfer to a Web Worker).
   */
  cloneAnalysisChannels() {
    return this.analysisChannels.map((ch) => new Float32Array(ch));
  }

  /**
   * Extract a bounded sample slice [startSample, endSample) of the analysis channels
   * as fresh Float32Arrays ready for zero-copy transfer to the DSP worker.
   */
  extractAnalysisSlice(startSample, endSample) {
    if (this.analysisChannels.length === 0) return [];
    const totalLen = this.analysisChannels[0].length;
    const s0 = Math.max(0, Math.min(totalLen, Math.floor(startSample)));
    const s1 = Math.max(s0, Math.min(totalLen, Math.ceil(endSample)));
    return this.analysisChannels.map((ch) => ch.slice(s0, s1));
  }

  get sampleLength() {
    return this.analysisChannels.length > 0 ? this.analysisChannels[0].length : 0;
  }

  get duration() {
    return this.audioBuffer ? this.audioBuffer.duration : 0;
  }

  get sampleRate() {
    return this.audioBuffer ? this.audioBuffer.sampleRate : this.ctx ? this.ctx.sampleRate : 48000;
  }

  getCurrentTime() {
    if (!this.audioBuffer) return 0;
    if (!this.isPlaying || !this.ctx) {
      return Math.max(0, Math.min(this.duration, this._pausedAt));
    }
    const elapsed = (this.ctx.currentTime - this._playStartCtxTime) * this.playbackRate;
    let t = this._playStartOffset + elapsed;
    if (this.loop && this.duration > 0) {
      t = ((t % this.duration) + this.duration) % this.duration;
    } else {
      t = Math.max(0, Math.min(this.duration, t));
    }
    return t;
  }

  async play(fromOffset = null) {
    if (!this.audioBuffer) return;
    const ctx = await this.ensureContext();

    this._stopSourceNode();

    let offset = fromOffset !== null ? fromOffset : this._pausedAt;
    if (offset >= this.duration - 0.01) offset = 0;
    offset = Math.max(0, Math.min(this.duration, offset));

    const src = ctx.createBufferSource();
    src.buffer = this.audioBuffer;
    src.playbackRate.value = this.playbackRate;
    src.loop = this.loop;

    if (this.isStereo) {
      src.connect(this._stereoInput);
    } else {
      src.connect(this._monoInput);
    }

    src.onended = () => {
      if (this.sourceNode === src && !this.loop) {
        this.sourceNode = null;
        this.isPlaying = false;
        this._pausedAt = this.duration;
        if (this.onEnded) this.onEnded();
      }
    };

    this.sourceNode = src;
    this._playStartOffset = offset;
    this._playStartCtxTime = ctx.currentTime;
    this.isPlaying = true;
    this._applyMonitorGains(true);
    src.start(0, offset);
  }

  pause() {
    if (!this.isPlaying) return;
    this._pausedAt = this.getCurrentTime();
    this._stopSourceNode();
    this.isPlaying = false;
  }

  stop() {
    this._stopSourceNode();
    this.isPlaying = false;
    this._pausedAt = 0;
  }

  seek(timeSec) {
    if (!this.audioBuffer) return;
    const clamped = Math.max(0, Math.min(this.duration, timeSec));
    if (this.isPlaying) {
      this.play(clamped);
    } else {
      this._pausedAt = clamped;
    }
  }

  setPlaybackRate(rate) {
    const parsed = Number(rate);
    const r = Number.isFinite(parsed) && parsed > 0 ? Math.max(0.05, Math.min(16.0, parsed)) : 1.0;
    if (this.isPlaying && this.sourceNode && this.ctx) {
      const current = this.getCurrentTime();
      this._playStartOffset = current;
      this._playStartCtxTime = this.ctx.currentTime;
      this.sourceNode.playbackRate.setValueAtTime(r, this.ctx.currentTime);
    }
    this.playbackRate = r;
    return r;
  }

  setLoop(enabled) {
    this.loop = Boolean(enabled);
    if (this.sourceNode) {
      this.sourceNode.loop = this.loop;
    }
  }

  _stopSourceNode() {
    if (this.sourceNode) {
      const old = this.sourceNode;
      this.sourceNode = null;
      old.onended = null;
      try {
        old.stop();
      } catch {
        // already stopped
      }
      try {
        old.disconnect();
      } catch {
        // ignore
      }
    }
  }

  _decodeArrayBuffer(ctx, arrayBuffer) {
    return new Promise((resolve, reject) => {
      // Safari compatibility: support both callback and promise signatures
      const p = ctx.decodeAudioData(
        arrayBuffer,
        (decoded) => resolve(decoded),
        (err) => reject(err || new Error('Audio decode failed'))
      );
      if (p && typeof p.catch === 'function') {
        p.catch(() => {});
      }
    });
  }
}
