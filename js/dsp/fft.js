/**
 * Fast iterative radix-2 Cooley-Tukey FFT with cached twiddle factors
 * and bit-reversal permutation tables.
 */

const fftCache = new Map();

export function isPowerOf2(n) {
  return n >= 2 && (n & (n - 1)) === 0;
}

export function nextPowerOf2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return Math.max(2, p);
}

export class Radix2FFT {
  /**
   * @param {number} size Power-of-2 FFT length (>= 2)
   */
  constructor(size) {
    if (!isPowerOf2(size)) {
      throw new Error(`FFT size must be a power of 2, got ${size}`);
    }
    this.size = size;
    const half = size >> 1;

    // Bit-reversal table
    this.bitRev = new Uint32Array(size);
    const bits = Math.round(Math.log2(size));
    for (let i = 0; i < size; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = r;
    }

    // Precomputed twiddle table: W_N^k = cos(-2*pi*k/N) + j*sin(-2*pi*k/N)
    this.cosTable = new Float64Array(half);
    this.sinTable = new Float64Array(half);
    const angleStep = (-2 * Math.PI) / size;
    for (let k = 0; k < half; k++) {
      const angle = angleStep * k;
      this.cosTable[k] = Math.cos(angle);
      this.sinTable[k] = Math.sin(angle);
    }
  }

  /**
   * In-place forward complex FFT.
   * @param {Float32Array|Float64Array} re Real part (length >= size)
   * @param {Float32Array|Float64Array} im Imaginary part (length >= size)
   */
  forward(re, im) {
    const n = this.size;
    const bitRev = this.bitRev;
    const cosTable = this.cosTable;
    const sinTable = this.sinTable;

    // Bit-reversal permutation
    for (let i = 0; i < n; i++) {
      const j = bitRev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }

    // Cooley-Tukey butterflies
    for (let len = 2; len <= n; len <<= 1) {
      const halfLen = len >> 1;
      const tableStep = n / len;
      for (let i = 0; i < n; i += len) {
        let twIdx = 0;
        for (let j = 0; j < halfLen; j++) {
          const wr = cosTable[twIdx];
          const wi = sinTable[twIdx];
          twIdx += tableStep;

          const uIdx = i + j;
          const vIdx = uIdx + halfLen;

          const vr = re[vIdx];
          const vi = im[vIdx];
          const tr = wr * vr - wi * vi;
          const ti = wr * vi + wi * vr;

          re[vIdx] = re[uIdx] - tr;
          im[vIdx] = im[uIdx] - ti;
          re[uIdx] += tr;
          im[uIdx] += ti;
        }
      }
    }
  }

  /**
   * In-place inverse complex FFT (scaled by 1/N).
   * @param {Float32Array|Float64Array} re
   * @param {Float32Array|Float64Array} im
   */
  inverse(re, im) {
    const n = this.size;
    for (let i = 0; i < n; i++) {
      im[i] = -im[i];
    }
    this.forward(re, im);
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] = -im[i] * invN;
    }
  }
}

/**
 * Get or create a cached Radix2FFT instance for a given power-of-2 size.
 * @param {number} size
 * @returns {Radix2FFT}
 */
export function getFFT(size) {
  let inst = fftCache.get(size);
  if (!inst) {
    inst = new Radix2FFT(size);
    fftCache.set(size, inst);
  }
  return inst;
}
