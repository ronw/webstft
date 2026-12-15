/**
 * Cross-browser Microphone Recorder for WebSTFT.
 * Captures raw unprocessed audio (EC/NS/AGC disabled by default), streams live
 * Mid/Side (or mono) PCM chunks for real-time spectrogram rendering, and retains
 * a bounded rolling ring buffer of the most recent `maxDurationSec` seconds so
 * memory stays strictly bounded during continuous listening.
 */

export const DEFAULT_MAX_RECORDING_SEC = 60;

export class MicRecorder {
  /**
   * @param {import('./audio-engine.js').AudioEngine} audioEngine
   */
  constructor(audioEngine) {
    this.audioEngine = audioEngine;
    this.isRecording = false;
    this.stream = null;
    this.sourceNode = null;
    this.processorNode = null;
    this.silentGain = null;

    this.numChannels = 1;
    this.stereoMode = 'ms'; // 'ms' | 'lr'
    this.sampleRate = 48000;
    this.maxDurationSec = DEFAULT_MAX_RECORDING_SEC;
    this.maxSamples = 0;

    // Fixed-size circular PCM ring buffers (one Float32Array per channel)
    this.ringBuffers = [];
    this.ringWritePos = 0;
    this.bufferedSamples = 0;
    this.totalSamples = 0;
    this.peakLevel = 0;

    this.onPcmChunk = null; // (analysisChannels: Float32Array[], totalSamples: number, rmsDb: number) => void
  }

  /**
   * Start microphone capture.
   * @param {object} [options]
   * @param {boolean} [options.rawAudio=true] Disable browser EC/NS/AGC processing
   * @param {boolean} [options.preferStereo=true] Request 2-channel stereo capture
   * @param {number} [options.maxDurationSec=60] Rolling retention cap in seconds
   * @param {boolean} [options.autoStart=false] Do not block on AudioContext.resume() if called before user gesture
   */
  async start({
    rawAudio = true,
    preferStereo = true,
    maxDurationSec = DEFAULT_MAX_RECORDING_SEC,
    autoStart = false,
  } = {}) {
    if (this.isRecording) return null;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error(
        'Microphone API unavailable. Note: browsers require HTTPS or localhost for microphone access.'
      );
    }

    const ctx = autoStart
      ? this.audioEngine.getContext()
      : await this.audioEngine.ensureContext();

    const constraints = {
      audio: {
        echoCancellation: !rawAudio,
        noiseSuppression: !rawAudio,
        autoGainControl: !rawAudio,
        channelCount: preferStereo ? { ideal: 2 } : { ideal: 1 },
      },
      video: false,
    };

    try {
      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        throw new Error('Microphone permission was denied.');
      }
      if (err.name === 'NotFoundError') {
        throw new Error('No microphone device found.');
      }
      throw new Error(`Could not access microphone: ${err.message || err.name}`);
    }

    // Attempt non-blocking resume after permission grant during autoStart
    if (ctx.state === 'suspended') {
      try {
        await Promise.race([
          ctx.resume(),
          new Promise((resolve) => setTimeout(resolve, 250)),
        ]);
      } catch {
        // Will resume on first user interaction
      }
    }

    const track = this.stream.getAudioTracks()[0];
    const settings = track && typeof track.getSettings === 'function' ? track.getSettings() : {};
    const reportedChannels = settings.channelCount || 1;
    this.numChannels = preferStereo && reportedChannels >= 2 ? 2 : 1;
    this.sampleRate = ctx.sampleRate;
    this.maxDurationSec = Math.max(5, Math.min(600, Number(maxDurationSec) || DEFAULT_MAX_RECORDING_SEC));
    this.maxSamples = Math.max(1, Math.round(this.maxDurationSec * this.sampleRate));

    this.ringBuffers = Array.from(
      { length: this.numChannels },
      () => new Float32Array(this.maxSamples)
    );
    this.ringWritePos = 0;
    this.bufferedSamples = 0;
    this.totalSamples = 0;
    this.peakLevel = 0;

    this.sourceNode = ctx.createMediaStreamSource(this.stream);

    // Silent sink keeps processing active without acoustic feedback
    this.silentGain = ctx.createGain();
    this.silentGain.gain.value = 0;
    this.silentGain.connect(ctx.destination);

    // Prefer AudioWorklet, fall back to ScriptProcessorNode if unavailable
    let usingWorklet = false;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        const workletUrl = new URL('./mic-worklet.js', import.meta.url);
        await ctx.audioWorklet.addModule(workletUrl);
        const node = new AudioWorkletNode(ctx, 'mic-recorder-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: this.numChannels,
          channelCountMode: 'explicit',
          processorOptions: { numChannels: this.numChannels },
        });
        node.port.onmessage = (e) => {
          if (!this.isRecording || !e.data || !e.data.channels) return;
          this._handleRawChunk(e.data.channels);
        };
        this.sourceNode.connect(node);
        node.connect(this.silentGain);
        this.processorNode = node;
        usingWorklet = true;
      } catch (err) {
        console.warn('AudioWorklet unavailable, falling back to ScriptProcessorNode:', err);
      }
    }

    if (!usingWorklet) {
      const sp = ctx.createScriptProcessor(1024, this.numChannels, 1);
      sp.onaudioprocess = (ev) => {
        if (!this.isRecording) return;
        const channels = [];
        for (let ch = 0; ch < this.numChannels; ch++) {
          const src = ev.inputBuffer.getChannelData(Math.min(ch, ev.inputBuffer.numberOfChannels - 1));
          channels.push(new Float32Array(src));
        }
        this._handleRawChunk(channels);
      };
      this.sourceNode.connect(sp);
      sp.connect(this.silentGain);
      this.processorNode = sp;
    }

    this.isRecording = true;
    return {
      sampleRate: this.sampleRate,
      numChannels: this.numChannels,
      isStereo: this.numChannels >= 2,
      maxDurationSec: this.maxDurationSec,
      contextSuspended: ctx.state === 'suspended',
      deviceLabel: (track && track.label) || 'Microphone',
    };
  }

  _writeToRing(rawChannels) {
    const n = rawChannels[0].length;
    const cap = this.maxSamples;
    if (n === 0 || cap === 0) return;

    // If a single chunk exceeds the entire ring capacity, keep only its tail
    const startOffset = n > cap ? n - cap : 0;
    const writeLen = n - startOffset;
    const pos = this.ringWritePos;
    const firstPart = Math.min(writeLen, cap - pos);
    const secondPart = writeLen - firstPart;

    for (let ch = 0; ch < this.numChannels; ch++) {
      const ring = this.ringBuffers[ch];
      const src = rawChannels[ch];
      ring.set(src.subarray(startOffset, startOffset + firstPart), pos);
      if (secondPart > 0) {
        ring.set(src.subarray(startOffset + firstPart, startOffset + writeLen), 0);
      }
    }

    this.ringWritePos = (pos + writeLen) % cap;
    this.totalSamples += n;
    this.bufferedSamples = Math.min(cap, this.bufferedSamples + writeLen);
  }

  setStereoMode(mode) {
    if (mode === 'ms' || mode === 'lr') {
      this.stereoMode = mode;
    }
  }

  _handleRawChunk(rawChannels) {
    const n = rawChannels[0].length;
    if (n === 0) return;

    this._writeToRing(rawChannels);

    // Compute live RMS level
    let sumSq = 0;
    const c0 = rawChannels[0];
    for (let i = 0; i < n; i++) {
      sumSq += c0[i] * c0[i];
    }
    const rms = Math.sqrt(sumSq / n);
    const rmsDb = 20 * Math.log10(Math.max(1e-6, rms));
    this.peakLevel = rms;

    // Prepare analysis channels: [mono], [mid, side], or [left, right]
    let analysis;
    if (this.numChannels >= 2) {
      const L = rawChannels[0];
      const R = rawChannels[1];
      if (this.stereoMode === 'lr') {
        analysis = [new Float32Array(L), new Float32Array(R)];
      } else {
        const mid = new Float32Array(n);
        const side = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          mid[i] = 0.5 * (L[i] + R[i]);
          side[i] = 0.5 * (L[i] - R[i]);
        }
        analysis = [mid, side];
      }
    } else {
      analysis = [new Float32Array(c0)];
    }

    if (this.onPcmChunk) {
      this.onPcmChunk(analysis, this.totalSamples, rmsDb);
    }
  }

  /**
   * Extract the most recent `maxSeconds` of captured audio as analysis channels
   * ([mono] or [mid, side]) without disturbing the live ring buffer.
   * Used to back-fill the live spectrogram immediately when switching transforms.
   */
  getRecentAnalysisChannels(maxSeconds) {
    if (!this.isRecording || this.bufferedSamples === 0 || this.ringBuffers.length === 0) {
      return { channels: null, durationSec: 0 };
    }
    const want = Math.min(
      this.bufferedSamples,
      Math.max(1, Math.round(maxSeconds * this.sampleRate))
    );
    const cap = this.maxSamples;
    const startPos = (this.ringWritePos - want + cap) % cap;

    const raw = [];
    for (let ch = 0; ch < this.numChannels; ch++) {
      const ring = this.ringBuffers[ch];
      const out = new Float32Array(want);
      const firstLen = Math.min(want, cap - startPos);
      out.set(ring.subarray(startPos, startPos + firstLen), 0);
      if (firstLen < want) {
        out.set(ring.subarray(0, want - firstLen), firstLen);
      }
      raw.push(out);
    }

    if (this.numChannels >= 2) {
      const L = raw[0];
      const R = raw[1];
      if (this.stereoMode === 'lr') {
        return { channels: [L, R], durationSec: want / this.sampleRate };
      }
      const mid = new Float32Array(want);
      const side = new Float32Array(want);
      for (let i = 0; i < want; i++) {
        mid[i] = 0.5 * (L[i] + R[i]);
        side[i] = 0.5 * (L[i] - R[i]);
      }
      return { channels: [mid, side], durationSec: want / this.sampleRate };
    }
    return { channels: [raw[0]], durationSec: want / this.sampleRate };
  }

  /**
   * Stop recording, release the microphone stream, and assemble an AudioBuffer
   * containing up to the most recent `maxDurationSec` seconds of captured audio.
   * @returns {{ buffer: AudioBuffer, wasCapped: boolean, maxDurationSec: number } | null}
   */
  stop() {
    if (!this.isRecording) return null;
    this.isRecording = false;

    if (this.processorNode) {
      try {
        this.processorNode.disconnect();
      } catch {
        // ignore
      }
      if (this.processorNode.port) {
        this.processorNode.port.onmessage = null;
      }
      this.processorNode = null;
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }

    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // ignore
      }
      this.silentGain = null;
    }

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }

    if (this.bufferedSamples === 0 || !this.audioEngine.ctx) {
      this.ringBuffers = [];
      return null;
    }

    const ctx = this.audioEngine.ctx;
    const outLen = this.bufferedSamples;
    const cap = this.maxSamples;
    const wrapped = this.totalSamples > cap;
    const buffer = ctx.createBuffer(this.numChannels, outLen, this.sampleRate);

    for (let ch = 0; ch < this.numChannels; ch++) {
      const ring = this.ringBuffers[ch];
      const dst = buffer.getChannelData(ch);
      if (!wrapped) {
        dst.set(ring.subarray(0, outLen), 0);
      } else {
        // Oldest sample sits at ringWritePos
        const tailLen = cap - this.ringWritePos;
        dst.set(ring.subarray(this.ringWritePos, cap), 0);
        if (this.ringWritePos > 0) {
          dst.set(ring.subarray(0, this.ringWritePos), tailLen);
        }
      }
    }

    this.ringBuffers = [];
    return {
      buffer,
      wasCapped: wrapped,
      maxDurationSec: this.maxDurationSec,
    };
  }
}
