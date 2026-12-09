/**
 * Analysis window functions (periodic / DFT-even for STFT and CQT).
 * Returns { data: Float32Array, coherentGain: number, enbw: number }.
 */

export const WINDOW_TYPES = [
  { id: 'hann', label: 'Hann' },
  { id: 'hamming', label: 'Hamming' },
  { id: 'blackman', label: 'Blackman' },
  { id: 'blackman-harris', label: 'Blackman-Harris (4-term)' },
  { id: 'kaiser', label: 'Kaiser' },
  { id: 'flattop', label: 'Flat-top' },
  { id: 'rectangular', label: 'Rectangular (Boxcar)' },
];

/**
 * 0th-order modified Bessel function of the first kind I_0(x).
 * Converges to float64 precision across all practical Kaiser beta values (0..30).
 */
export function besselI0(x) {
  let sum = 1.0;
  let term = 1.0;
  const halfX = 0.5 * x;
  const halfX2 = halfX * halfX;
  for (let k = 1; k <= 40; k++) {
    term *= halfX2 / (k * k);
    sum += term;
    if (term < 1e-16 * sum) break;
  }
  return sum;
}

/**
 * Create a periodic (DFT-even) analysis window of length `length`.
 * @param {string} type Window identifier
 * @param {number} length Window length in samples (>= 1)
 * @param {number} [kaiserBeta=8.6] Beta parameter for Kaiser window
 * @returns {{ data: Float32Array, coherentGain: number, enbw: number }}
 */
export function createWindow(type, length, kaiserBeta = 8.6) {
  const N = Math.max(1, Math.round(length));
  const data = new Float32Array(N);

  if (N === 1) {
    data[0] = 1.0;
    return { data, coherentGain: 1.0, enbw: 1.0 };
  }

  const twoPiOverN = (2 * Math.PI) / N;

  switch (type) {
    case 'hann': {
      for (let n = 0; n < N; n++) {
        data[n] = 0.5 - 0.5 * Math.cos(twoPiOverN * n);
      }
      break;
    }

    case 'hamming': {
      for (let n = 0; n < N; n++) {
        data[n] = 0.54 - 0.46 * Math.cos(twoPiOverN * n);
      }
      break;
    }

    case 'blackman': {
      for (let n = 0; n < N; n++) {
        const p = twoPiOverN * n;
        data[n] = 0.42 - 0.5 * Math.cos(p) + 0.08 * Math.cos(2 * p);
      }
      break;
    }

    case 'blackman-harris': {
      const a0 = 0.35875;
      const a1 = 0.48829;
      const a2 = 0.14128;
      const a3 = 0.01168;
      for (let n = 0; n < N; n++) {
        const p = twoPiOverN * n;
        data[n] =
          a0 -
          a1 * Math.cos(p) +
          a2 * Math.cos(2 * p) -
          a3 * Math.cos(3 * p);
      }
      break;
    }

    case 'kaiser': {
      const beta = Number.isFinite(kaiserBeta) ? Math.max(0, kaiserBeta) : 8.6;
      const invI0Beta = 1.0 / besselI0(beta);
      // Periodic Kaiser: evaluate symmetric length-(N+1) window and drop final point
      const halfM = 0.5 * N;
      for (let n = 0; n < N; n++) {
        const ratio = (n - halfM) / halfM;
        const arg = Math.max(0, 1 - ratio * ratio);
        data[n] = besselI0(beta * Math.sqrt(arg)) * invI0Beta;
      }
      break;
    }

    case 'flattop': {
      // ISO 18431-2 / scipy symmetric-periodic flat-top coefficients
      const a0 = 0.21557895;
      const a1 = 0.41663158;
      const a2 = 0.277263158;
      const a3 = 0.083578947;
      const a4 = 0.006947368;
      for (let n = 0; n < N; n++) {
        const p = twoPiOverN * n;
        data[n] =
          a0 -
          a1 * Math.cos(p) +
          a2 * Math.cos(2 * p) -
          a3 * Math.cos(3 * p) +
          a4 * Math.cos(4 * p);
      }
      break;
    }

    case 'rectangular':
    default: {
      data.fill(1.0);
      break;
    }
  }

  let sum = 0;
  let sumSq = 0;
  for (let n = 0; n < N; n++) {
    sum += data[n];
    sumSq += data[n] * data[n];
  }

  const coherentGain = sum > 0 ? sum : N;
  const enbw = (N * sumSq) / (coherentGain * coherentGain);

  return { data, coherentGain, enbw };
}
