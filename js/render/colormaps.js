/**
 * Perceptual scientific colormaps (256-entry RGBA lookup tables).
 * Default: viridis. Also supports magma, inferno, plasma, cividis, turbo,
 * grayscale, and grayscale_r (inverted print-friendly).
 */

export const COLORMAP_LIST = [
  { id: 'viridis', label: 'Viridis' },
  { id: 'magma', label: 'Magma' },
  { id: 'inferno', label: 'Inferno' },
  { id: 'plasma', label: 'Plasma' },
  { id: 'cividis', label: 'Cividis' },
  { id: 'turbo', label: 'Turbo' },
  { id: 'grayscale', label: 'Grayscale' },
  { id: 'grayscale_r', label: 'Grayscale (Inverted)' },
];

export const CYCLIC_COLORMAP_LIST = [
  { id: 'twilight_shifted', label: 'Twilight Shifted' },
  { id: 'twilight', label: 'Twilight' },
  { id: 'hsv', label: 'HSV' },
];

// Accurate 17-point perceptual anchor tables (matplotlib / Anton Mikhailov Turbo)
const STOPS = {
  viridis: [
    [68, 1, 84],
    [72, 23, 105],
    [71, 45, 123],
    [63, 71, 136],
    [53, 95, 141],
    [45, 112, 142],
    [37, 131, 142],
    [31, 150, 139],
    [35, 169, 131],
    [55, 184, 120],
    [86, 198, 103],
    [122, 209, 81],
    [162, 218, 55],
    [202, 225, 31],
    [234, 229, 26],
    [253, 231, 37],
  ],
  magma: [
    [0, 0, 4],
    [12, 9, 38],
    [35, 17, 81],
    [66, 15, 117],
    [98, 25, 128],
    [129, 37, 129],
    [161, 48, 126],
    [192, 58, 118],
    [221, 74, 105],
    [241, 96, 93],
    [251, 126, 94],
    [254, 159, 109],
    [254, 191, 132],
    [253, 221, 160],
    [252, 240, 181],
    [252, 253, 191],
  ],
  inferno: [
    [0, 0, 4],
    [17, 10, 48],
    [47, 11, 94],
    [82, 14, 109],
    [116, 26, 110],
    [149, 38, 103],
    [181, 54, 90],
    [211, 75, 70],
    [234, 102, 46],
    [248, 133, 20],
    [252, 166, 12],
    [251, 200, 34],
    [245, 229, 87],
    [247, 246, 136],
    [252, 255, 164],
  ],
  plasma: [
    [13, 8, 135],
    [51, 5, 151],
    [83, 2, 163],
    [114, 1, 168],
    [144, 13, 164],
    [171, 36, 148],
    [194, 60, 129],
    [213, 84, 110],
    [229, 107, 93],
    [241, 132, 75],
    [250, 158, 59],
    [253, 186, 44],
    [251, 213, 36],
    [243, 238, 39],
    [240, 249, 33],
  ],
  cividis: [
    [0, 32, 77],
    [0, 45, 105],
    [24, 59, 111],
    [53, 72, 108],
    [76, 86, 108],
    [97, 99, 111],
    [116, 113, 115],
    [136, 127, 119],
    [156, 142, 120],
    [177, 158, 118],
    [198, 175, 113],
    [219, 193, 104],
    [239, 212, 91],
    [253, 231, 72],
    [253, 234, 69],
  ],
  turbo: [
    [48, 18, 59],
    [65, 69, 170],
    [70, 118, 238],
    [56, 162, 250],
    [28, 204, 216],
    [39, 234, 165],
    [101, 252, 107],
    [164, 252, 60],
    [212, 234, 53],
    [246, 198, 58],
    [254, 152, 44],
    [246, 102, 23],
    [221, 61, 8],
    [183, 29, 2],
    [122, 4, 3],
  ],
  grayscale: [
    [0, 0, 0],
    [255, 255, 255],
  ],
  grayscale_r: [
    [255, 255, 255],
    [0, 0, 0],
  ],
  // Official matplotlib cyclic colormaps (used by librosa rainbowgram)
  twilight: [
    [226, 217, 226],
    [196, 206, 212],
    [149, 181, 199],
    [114, 151, 193],
    [98, 118, 186],
    [94, 81, 173],
    [89, 42, 143],
    [69, 19, 92],
    [47, 20, 54],
    [74, 19, 66],
    [116, 30, 79],
    [152, 53, 80],
    [178, 86, 82],
    [194, 124, 99],
    [204, 163, 137],
    [216, 199, 190],
    [226, 217, 226],
  ],
  twilight_shifted: [
    [48, 20, 55],
    [69, 19, 92],
    [89, 42, 143],
    [94, 81, 173],
    [98, 118, 186],
    [114, 151, 193],
    [149, 181, 199],
    [196, 206, 212],
    [226, 217, 226],
    [216, 199, 190],
    [204, 163, 137],
    [194, 124, 99],
    [178, 86, 82],
    [152, 53, 80],
    [116, 30, 79],
    [74, 19, 66],
    [47, 20, 54],
  ],
  hsv: [
    [255, 0, 0],
    [255, 95, 0],
    [255, 189, 0],
    [226, 255, 0],
    [132, 255, 0],
    [37, 255, 0],
    [0, 255, 57],
    [0, 255, 151],
    [0, 255, 246],
    [0, 170, 255],
    [0, 75, 255],
    [19, 0, 255],
    [114, 0, 255],
    [208, 0, 255],
    [255, 0, 207],
    [255, 0, 113],
    [255, 0, 0],
  ],
};

const lutCache = new Map();

/**
 * Return a 256x4 Uint8Array RGBA lookup table for the given colormap.
 * @param {string} name
 * @param {boolean} [invert=false]
 * @returns {Uint8Array}
 */
export function getColormapLUT(name, invert = false) {
  const key = `${name}:${invert ? '1' : '0'}`;
  const cached = lutCache.get(key);
  if (cached) return cached;

  const stops = STOPS[name] || STOPS.viridis;
  const nStops = stops.length;
  const lut = new Uint8Array(256 * 4);

  for (let i = 0; i < 256; i++) {
    const t = invert ? 1 - i / 255 : i / 255;
    const pos = t * (nStops - 1);
    const idx0 = Math.min(nStops - 1, Math.floor(pos));
    const idx1 = Math.min(nStops - 1, idx0 + 1);
    const frac = pos - idx0;

    const c0 = stops[idx0];
    const c1 = stops[idx1];

    const off = i * 4;
    lut[off] = Math.round(c0[0] + (c1[0] - c0[0]) * frac);
    lut[off + 1] = Math.round(c0[1] + (c1[1] - c0[1]) * frac);
    lut[off + 2] = Math.round(c0[2] + (c1[2] - c0[2]) * frac);
    lut[off + 3] = 255;
  }

  lutCache.set(key, lut);
  return lut;
}

/**
 * Generate a CSS linear-gradient string for colormap preview swatches.
 * @param {string} name
 * @param {boolean} [invert=false]
 * @returns {string}
 */
export function getColormapCSSGradient(name, invert = false) {
  const lut = getColormapLUT(name, invert);
  const samples = [];
  const steps = 16;
  for (let i = 0; i <= steps; i++) {
    const idx = Math.round((i / steps) * 255) * 4;
    const pct = Math.round((i / steps) * 100);
    samples.push(`rgb(${lut[idx]},${lut[idx + 1]},${lut[idx + 2]}) ${pct}%`);
  }
  return `linear-gradient(to right, ${samples.join(', ')})`;
}
