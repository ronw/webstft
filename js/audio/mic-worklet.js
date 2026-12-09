/**
 * AudioWorkletProcessor for low-latency raw PCM microphone streaming.
 * Batches 128-sample Web Audio quanta into 512-sample chunks to minimize
 * postMessage overhead while keeping live spectrogram latency ~10 ms.
 */

class MicRecorderProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const numChannels = (options.processorOptions && options.processorOptions.numChannels) || 1;
    this.numChannels = numChannels;
    this.batchSize = 512;
    this.buffers = Array.from({ length: numChannels }, () => new Float32Array(this.batchSize));
    this.offset = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;

    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) return true;

    const n = ch0.length;
    const ch1 = this.numChannels >= 2 ? input[1] || ch0 : null;

    let pos = 0;
    while (pos < n) {
      const space = this.batchSize - this.offset;
      const take = Math.min(space, n - pos);

      this.buffers[0].set(ch0.subarray(pos, pos + take), this.offset);
      if (this.numChannels >= 2) {
        this.buffers[1].set(ch1.subarray(pos, pos + take), this.offset);
      }

      this.offset += take;
      pos += take;

      if (this.offset >= this.batchSize) {
        const out = this.buffers;
        const transferables = out.map((b) => b.buffer);
        this.port.postMessage({ channels: out }, transferables);
        this.buffers = Array.from(
          { length: this.numChannels },
          () => new Float32Array(this.batchSize)
        );
        this.offset = 0;
      }
    }

    return true;
  }
}

registerProcessor('mic-recorder-processor', MicRecorderProcessor);
