/**
 * High-performance tiled WebGL Spectrogram Renderer with automatic 2D Canvas fallback.
 *
 * Key design choices:
 * - WebGL1-compatible (no float texture extensions required): encodes dB values in
 *   [-160, +20] dB as 16-bit fixed-point across R (high byte) & G (low byte) of RGBA8.
 * - Fragment shader performs artifact-free 4-tap bilinear (or nearest) decoding,
 *   real-time linear/log frequency axis remapping, dB range clamping, and 1D LUT lookup.
 * - Horizontal tiling (2048 frames/tile) supports arbitrarily long audio files without
 *   exceeding GPU MAX_TEXTURE_SIZE, and supports incremental live streaming via texSubImage2D.
 */

import { getColormapLUT } from './colormaps.js';

const TILE_FRAMES = 2048;
const DB_ENC_MIN = -160.0;
const DB_ENC_MAX = 20.0;
const DB_ENC_SPAN = DB_ENC_MAX - DB_ENC_MIN;
const DB_ENC_SCALE = 65535.0 / DB_ENC_SPAN;

const VERT_SRC = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
precision highp float;

varying vec2 vUv;

uniform sampler2D uTileTex;
uniform sampler2D uLutTex;

uniform vec2 uTexSize;       // (tileWidth, texHeight)
uniform float uTileU0;       // normalized u start inside tile [0..1]
uniform float uTileU1;       // normalized u end inside tile [0..1]
uniform float uValidFrames;  // number of valid frames in this tile

uniform int uFreqMode;       // 0 = linear STFT, 1 = log STFT, 2 = pre-mapped (mel/cqt), 3 = chroma lanes
uniform float uDispFMin;
uniform float uDispFMax;
uniform float uNyquist;

uniform float uDbMin;
uniform float uDbMax;
uniform float uSmooth;       // 1.0 = bilinear, 0.0 = nearest
uniform int uDisplayMode;    // 0 = magnitude, 1 = rainbowgram, 2 = diverging (if_dev / group_delay)
uniform vec3 uPhaseBg;       // background color for alpha-blended phase views

vec2 decodeTexel(vec2 texelCoord) {
  vec2 maxCoord = vec2(max(0.0, uValidFrames - 1.0), uTexSize.y - 1.0);
  vec2 clamped = clamp(texelCoord, vec2(0.0), maxCoord);
  vec2 uv = (clamped + 0.5) / uTexSize;
  vec4 c = texture2D(uTileTex, uv);
  float q = c.r * 65280.0 + c.g * 255.0;
  float db = -160.0 + (q / 65535.0) * 180.0;
  return vec2(db, c.b);
}

void main() {
  // Compute vertical bin coordinate
  float binNorm = vUv.y;
  if (uFreqMode == 0) {
    float f = mix(uDispFMin, uDispFMax, vUv.y);
    binNorm = clamp(f / max(1.0, uNyquist), 0.0, 1.0);
  } else if (uFreqMode == 1) {
    float safeMin = max(1.0, uDispFMin);
    float safeMax = max(safeMin + 1.0, uDispFMax);
    float f = safeMin * pow(safeMax / safeMin, vUv.y);
    binNorm = clamp(f / max(1.0, uNyquist), 0.0, 1.0);
  }

  float uCoord = mix(uTileU0, uTileU1, vUv.x);
  float xTex = uCoord * uTexSize.x - 0.5;
  float yTex = uFreqMode == 3
    ? floor(clamp(vUv.y * uTexSize.y, 0.0, uTexSize.y - 1.0))
    : binNorm * (uTexSize.y - 1.0);

  vec2 val;
  if (uSmooth > 0.5) {
    if (uFreqMode == 3) {
      float x0 = floor(xTex);
      float fx = fract(xTex);
      vec2 d0 = decodeTexel(vec2(x0, yTex));
      vec2 d1 = decodeTexel(vec2(x0 + 1.0, yTex));
      val = mix(d0, d1, fx);
    } else {
      vec2 f0 = floor(vec2(xTex, yTex));
      vec2 frac = fract(vec2(xTex, yTex));
      vec2 d00 = decodeTexel(f0);
      vec2 d10 = decodeTexel(f0 + vec2(1.0, 0.0));
      vec2 d01 = decodeTexel(f0 + vec2(0.0, 1.0));
      vec2 d11 = decodeTexel(f0 + vec2(1.0, 1.0));
      val = mix(mix(d00, d10, frac.x), mix(d01, d11, frac.x), frac.y);
      if (uDisplayMode == 1) {
        // Avoid cyclic hue wrap artifacts across 0/1 boundary by taking nearest hue
        val.y = decodeTexel(floor(vec2(xTex + 0.5, yTex + 0.5))).y;
      }
    }
  } else {
    val = decodeTexel(floor(vec2(xTex + 0.5, yTex + 0.5)));
  }

  float denom = max(0.001, uDbMax - uDbMin);
  float norm = clamp((val.x - uDbMin) / denom, 0.0, 1.0);

  if (uDisplayMode == 1) {
    // Librosa-style Rainbowgram: cyclic LUT on demodulated IF deviation, alpha = linear dB norm
    vec3 rgb = texture2D(uLutTex, vec2(val.y, 0.5)).rgb;
    gl_FragColor = vec4(mix(uPhaseBg, rgb, norm), 1.0);
  } else if (uDisplayMode == 2) {
    // Diverging Cyan (-1) -> White (0) -> Orange (+1) for IF Deviation & Group Delay, magnitude-weighted
    float gd = val.y * 2.0 - 1.0; // [-1, +1]
    vec3 earlyCol = vec3(0.22, 0.74, 0.97);
    vec3 centerCol = vec3(0.94, 0.96, 0.98);
    vec3 lateCol = vec3(0.98, 0.57, 0.24);
    vec3 col = gd < 0.0
      ? mix(centerCol, earlyCol, clamp(-gd * 1.4, 0.0, 1.0))
      : mix(centerCol, lateCol, clamp(gd * 1.4, 0.0, 1.0));
    float bri = norm > 0.0001 ? pow(norm, 0.82) : 0.0;
    vec3 bg = vec3(0.035, 0.047, 0.065);
    gl_FragColor = vec4(mix(bg, col, bri), 1.0);
  } else {
    gl_FragColor = texture2D(uLutTex, vec2(norm, 0.5));
  }
}
`;

function encodeDbToRG(db) {
  let q = Math.round((db - DB_ENC_MIN) * DB_ENC_SCALE);
  if (q < 0) q = 0;
  else if (q > 65535) q = 65535;
  return q;
}

export class SpectrogramRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   */
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = null;
    this.ctx2d = null;
    this.isWebGL = false;
    this.maxTexSize = 4096;

    // Spectrogram backing data (1 channel for mono, 2 channels [Mid, Side] for stereo)
    this.numChannels = 0;
    this.nFrames = 0;
    this.nBins = 0;
    this.texHeight = 0;
    this.meta = null;
    this.binFreqs = null;
    this.channelData = []; // Float32Array[] (full-res dB values for readout & auto-range)
    this.channelAux = null; // Uint8Array[] | null (optional phase auxiliary data)
    this.channelTiles = []; // Array of tile arrays per channel

    // Streaming & lazy-LRU backing structures
    this.isStreaming = false;
    this.isLazy = false;
    this.timeOrigin = 0;
    this.maxRetainedFrames = Infinity;
    this.streamFramesPerChunk = 1024;
    this.streamChunks = [];

    this.chunkFrames = TILE_FRAMES;
    this.maxCachedTiles = 12;
    this.lazyTiles = new Map(); // tileIdx -> { tileIdx, startFrame, validFrames, width, channels, textures, lastUsed }
    this._lruTick = 0;

    // Current colormap state
    this.colormapName = 'viridis';
    this.colormapInvert = false;
    this.lutData = getColormapLUT('viridis', false);

    this._initContext();
  }

  _initContext() {
    const opts = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    };

    const gl =
      this.canvas.getContext('webgl2', opts) ||
      this.canvas.getContext('webgl', opts) ||
      this.canvas.getContext('experimental-webgl', opts);

    if (gl) {
      try {
        this._initWebGL(gl);
        this.gl = gl;
        this.isWebGL = true;
        return;
      } catch (err) {
        console.warn('WebGL spectrogram init failed, falling back to 2D Canvas:', err);
      }
    }

    this.ctx2d = this.canvas.getContext('2d');
    this.isWebGL = false;
  }

  _initWebGL(gl) {
    this.maxTexSize = Math.min(8192, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);

    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const info = gl.getShaderInfoLog(sh);
        gl.deleteShader(sh);
        throw new Error(`Shader compile error: ${info}`);
      }
      return sh;
    };

    const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
    }

    this.program = prog;
    gl.useProgram(prog);

    // Full-quad vertex buffer
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW
    );
    this.quadBuffer = buf;

    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    this.uniforms = {
      uTileTex: gl.getUniformLocation(prog, 'uTileTex'),
      uLutTex: gl.getUniformLocation(prog, 'uLutTex'),
      uTexSize: gl.getUniformLocation(prog, 'uTexSize'),
      uTileU0: gl.getUniformLocation(prog, 'uTileU0'),
      uTileU1: gl.getUniformLocation(prog, 'uTileU1'),
      uValidFrames: gl.getUniformLocation(prog, 'uValidFrames'),
      uFreqMode: gl.getUniformLocation(prog, 'uFreqMode'),
      uDispFMin: gl.getUniformLocation(prog, 'uDispFMin'),
      uDispFMax: gl.getUniformLocation(prog, 'uDispFMax'),
      uNyquist: gl.getUniformLocation(prog, 'uNyquist'),
      uDbMin: gl.getUniformLocation(prog, 'uDbMin'),
      uDbMax: gl.getUniformLocation(prog, 'uDbMax'),
      uSmooth: gl.getUniformLocation(prog, 'uSmooth'),
      uDisplayMode: gl.getUniformLocation(prog, 'uDisplayMode'),
      uPhaseBg: gl.getUniformLocation(prog, 'uPhaseBg'),
    };

    // 1D Colormap LUT texture (256 x 1)
    this.lutTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.lutData);

    gl.uniform1i(this.uniforms.uTileTex, 0);
    gl.uniform1i(this.uniforms.uLutTex, 1);
  }

  /**
   * Update active colormap LUT (instant GPU upload).
   */
  setColormap(name, invert = false) {
    this.colormapName = name;
    this.colormapInvert = invert;
    this.lutData = getColormapLUT(name, invert);
    if (this.isWebGL && this.gl && this.lutTex) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.lutData);
    }
  }

  /**
   * Release GPU textures.
   */
  clear() {
    if (this.isWebGL && this.gl) {
      for (const tiles of this.channelTiles) {
        for (const tile of tiles) {
          if (tile.tex) this.gl.deleteTexture(tile.tex);
        }
      }
      for (const entry of this.lazyTiles.values()) {
        if (entry.textures) {
          for (const tex of entry.textures) {
            if (tex) this.gl.deleteTexture(tex);
          }
        }
      }
    }
    this.channelTiles = [];
    this.channelData = [];
    this.streamChunks = [];
    this.lazyTiles.clear();
    this.numChannels = 0;
    this.nFrames = 0;
    this.nBins = 0;
    this.texHeight = 0;
    this.meta = null;
    this.binFreqs = null;
    this.isStreaming = false;
    this.isLazy = false;
    this.timeOrigin = 0;
  }

  /**
   * Initialize lazy on-demand tiled mode for offline audio files of arbitrary length.
   * Only visible + lookahead tiles are computed and cached (with LRU GPU texture eviction).
   */
  initLazyTiles({ numChannels, totalFrames, chunkFrames, maxCachedTiles = 12 }) {
    this.clear();
    this.numChannels = numChannels;
    this.nFrames = totalFrames;
    this.chunkFrames = chunkFrames;
    this.maxCachedTiles = Math.max(4, maxCachedTiles);
    this.isLazy = true;
    this.isStreaming = false;
    this.timeOrigin = 0;
  }

  hasLazyTile(tileIdx) {
    return this.isLazy && this.lazyTiles.has(tileIdx);
  }

  get cachedTileCount() {
    return this.lazyTiles.size;
  }

  /**
   * Store a newly computed tile into the LRU cache, upload its GPU texture(s),
   * and evict least-recently-used tiles beyond `maxCachedTiles`.
   */
  setLazyTile({ tileIdx, frameStart, frameCount, nBins, meta, binFreqs, channels, auxChannels = null, protectSet = null }) {
    if (!this.isLazy) return;

    // Delete any existing texture if overwriting
    const existing = this.lazyTiles.get(tileIdx);
    if (existing && this.isWebGL && this.gl && existing.textures) {
      for (const tex of existing.textures) {
        if (tex) this.gl.deleteTexture(tex);
      }
    }

    this.nBins = nBins;
    this.texHeight = Math.min(nBins, this.maxTexSize);
    this.meta = meta;
    this.binFreqs = binFreqs;

    const textures = [];
    if (this.isWebGL && this.gl) {
      const gl = this.gl;
      for (let ch = 0; ch < channels.length; ch++) {
        const pixels = new Uint8Array(frameCount * this.texHeight * 4);
        this._packFramesToPixels(
          channels[ch],
          0,
          frameCount,
          nBins,
          this.texHeight,
          pixels,
          frameCount,
          auxChannels ? auxChannels[ch] : null
        );
        const tex = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          frameCount,
          this.texHeight,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          pixels
        );
        textures.push(tex);
      }
    }

    this.lazyTiles.set(tileIdx, {
      tileIdx,
      startFrame: frameStart,
      width: frameCount,
      validFrames: frameCount,
      channels,
      auxChannels,
      textures,
      lastUsed: ++this._lruTick,
    });

    // Evict least-recently-used non-protected tiles when cache exceeds cap
    while (this.lazyTiles.size > this.maxCachedTiles) {
      let victimKey = null;
      let oldestTick = Infinity;
      for (const [k, entry] of this.lazyTiles) {
        if (k === tileIdx) continue;
        if (protectSet && protectSet.has(k)) continue;
        if (entry.lastUsed < oldestTick) {
          oldestTick = entry.lastUsed;
          victimKey = k;
        }
      }
      if (victimKey === null) break;
      const victim = this.lazyTiles.get(victimKey);
      this.lazyTiles.delete(victimKey);
      if (this.isWebGL && this.gl && victim && victim.textures) {
        for (const tex of victim.textures) {
          if (tex) this.gl.deleteTexture(tex);
        }
      }
    }
  }

  /**
   * Load full offline spectrogram data (1 or 2 Float32Arrays in frame-major [frame * nBins + bin] layout).
   */
  setData({ channels, auxChannels = null, nFrames, nBins, meta, binFreqs }) {
    this.clear();
    this.numChannels = channels.length;
    this.nFrames = nFrames;
    this.nBins = nBins;
    this.meta = meta;
    this.binFreqs = binFreqs;
    this.channelData = channels;
    this.channelAux = auxChannels;
    this.texHeight = Math.min(nBins, this.maxTexSize);
    this.isStreaming = false;

    if (this.isWebGL) {
      for (let ch = 0; ch < this.numChannels; ch++) {
        this.channelTiles.push(
          this._buildTilesForChannel(
            channels[ch],
            nFrames,
            nBins,
            this.texHeight,
            auxChannels ? auxChannels[ch] : null
          )
        );
      }
    }
  }

  /**
   * Initialize empty streaming state for live microphone capture.
   */
  initStream({ numChannels, nBins, meta, binFreqs, maxDurationSec = 60, timeOrigin = 0 }) {
    this.clear();
    this.numChannels = numChannels;
    this.nFrames = 0;
    this.nBins = nBins;
    this.meta = meta;
    this.binFreqs = binFreqs;
    this.texHeight = Math.min(nBins, this.maxTexSize);
    this.isStreaming = true;
    this.timeOrigin = Math.max(0, Number(timeOrigin) || 0);
    // Keep slightly more than maxDurationSec so the visible sliding window is always populated
    const hopSec = (meta && meta.hopSeconds) || 0.01;
    this.maxRetainedFrames = Math.max(
      TILE_FRAMES,
      Math.ceil((Math.max(10, maxDurationSec) + 15) / hopSec)
    );
    this.channelTiles = Array.from({ length: numChannels }, () => []);
    this.streamChunks = Array.from({ length: numChannels }, () => []);
  }

  /**
   * Append newly computed live frames to the streaming textures & backing chunks,
   * evicting tiles and chunks older than `maxRetainedFrames` so VRAM & heap stay bounded.
   * @param {Float32Array[]} channelFrames Each array has length frameCount * nBins
   * @param {number} frameCount
   */
  appendStreamFrames(channelFrames, frameCount, auxFrames = null) {
    if (!this.isStreaming || frameCount <= 0) return;

    const nBins = this.nBins;
    const texHeight = this.texHeight;
    const startFrame = this.nFrames;

    for (let ch = 0; ch < this.numChannels; ch++) {
      const incoming = channelFrames[ch];
      const incomingAux = auxFrames ? auxFrames[ch] : null;
      this.streamChunks[ch].push({ startFrame, frameCount, data: incoming, aux: incomingAux });

      if (this.isWebGL) {
        let remaining = frameCount;
        let srcFrameOffset = 0;
        let globalFrame = startFrame;
        const tiles = this.channelTiles[ch];

        while (remaining > 0) {
          const tileStartFrame = Math.floor(globalFrame / TILE_FRAMES) * TILE_FRAMES;
          const colInTile = globalFrame - tileStartFrame;

          let tile = tiles.length > 0 ? tiles[tiles.length - 1] : null;
          if (!tile || tile.startFrame !== tileStartFrame) {
            tile = this._createEmptyStreamingTile(tileStartFrame, TILE_FRAMES, texHeight);
            tiles.push(tile);
          }

          const colsToWrite = Math.min(remaining, TILE_FRAMES - colInTile);
          this._uploadSubColumns(
            tile,
            colInTile,
            colsToWrite,
            incoming,
            srcFrameOffset,
            nBins,
            texHeight,
            incomingAux
          );
          tile.validFrames = Math.max(tile.validFrames, colInTile + colsToWrite);

          remaining -= colsToWrite;
          srcFrameOffset += colsToWrite;
          globalFrame += colsToWrite;
        }
      }
    }

    this.nFrames += frameCount;

    // Evict old frames/tiles beyond retention window
    if (this.nFrames > this.maxRetainedFrames) {
      const minRetainedFrame = this.nFrames - this.maxRetainedFrames;
      for (let ch = 0; ch < this.numChannels; ch++) {
        const chunks = this.streamChunks[ch];
        while (
          chunks.length > 1 &&
          chunks[0].startFrame + chunks[0].frameCount <= minRetainedFrame
        ) {
          chunks.shift();
        }

        if (this.isWebGL && this.gl) {
          const tiles = this.channelTiles[ch];
          while (
            tiles.length > 1 &&
            tiles[0].startFrame + tiles[0].width <= minRetainedFrame
          ) {
            const old = tiles.shift();
            if (old.tex) this.gl.deleteTexture(old.tex);
          }
        }
      }
    }
  }

  _buildTilesForChannel(data, nFrames, nBins, texHeight, auxData = null) {
    const tiles = [];
    const gl = this.gl;

    for (let f0 = 0; f0 < nFrames; f0 += TILE_FRAMES) {
      const validFrames = Math.min(TILE_FRAMES, nFrames - f0);
      const tileWidth = validFrames; // Exact width for offline tiles saves GPU memory
      const pixels = new Uint8Array(tileWidth * texHeight * 4);

      this._packFramesToPixels(data, f0, validFrames, nBins, texHeight, pixels, tileWidth, auxData);

      const tex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        tileWidth,
        texHeight,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        pixels
      );

      tiles.push({
        startFrame: f0,
        width: tileWidth,
        validFrames,
        tex,
      });
    }

    return tiles;
  }

  _createEmptyStreamingTile(startFrame, tileWidth, texHeight) {
    const gl = this.gl;
    const pixels = new Uint8Array(tileWidth * texHeight * 4);
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      tileWidth,
      texHeight,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixels
    );

    return {
      startFrame,
      width: tileWidth,
      validFrames: 0,
      tex,
    };
  }

  _uploadSubColumns(tile, colStart, colCount, srcData, srcFrameOffset, nBins, texHeight, srcAux = null) {
    const gl = this.gl;
    const subPixels = new Uint8Array(colCount * texHeight * 4);
    this._packFramesToPixels(srcData, srcFrameOffset, colCount, nBins, texHeight, subPixels, colCount, srcAux);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tile.tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      colStart,
      0,
      colCount,
      texHeight,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      subPixels
    );
  }

  /**
   * Pack frame-major Float32 dB data into row-major RGBA8 texture pixels (y = bin, x = frame).
   * If nBins > texHeight (rare, e.g., huge FFT on mobile GPU), uses max-pooling per texel row.
   */
  _packFramesToPixels(srcData, srcFrameStart, frameCount, nBins, texHeight, dstPixels, dstWidth, srcAux = null) {
    if (nBins === texHeight) {
      for (let f = 0; f < frameCount; f++) {
        const frameOff = (srcFrameStart + f) * nBins;
        for (let b = 0; b < nBins; b++) {
          const q = encodeDbToRG(srcData[frameOff + b]);
          const pOff = (b * dstWidth + f) * 4;
          dstPixels[pOff] = (q >> 8) & 0xff;
          dstPixels[pOff + 1] = q & 0xff;
          dstPixels[pOff + 2] = srcAux ? srcAux[frameOff + b] : 0;
          dstPixels[pOff + 3] = 255;
        }
      }
    } else {
      const ratio = nBins / texHeight;
      for (let f = 0; f < frameCount; f++) {
        const frameOff = (srcFrameStart + f) * nBins;
        for (let y = 0; y < texHeight; y++) {
          const b0 = Math.floor(y * ratio);
          const b1 = Math.min(nBins, Math.max(b0 + 1, Math.floor((y + 1) * ratio)));
          let maxDb = -160;
          let maxBin = b0;
          for (let b = b0; b < b1; b++) {
            const v = srcData[frameOff + b];
            if (v > maxDb) {
              maxDb = v;
              maxBin = b;
            }
          }
          const q = encodeDbToRG(maxDb);
          const pOff = (y * dstWidth + f) * 4;
          dstPixels[pOff] = (q >> 8) & 0xff;
          dstPixels[pOff + 1] = q & 0xff;
          dstPixels[pOff + 2] = srcAux ? srcAux[frameOff + maxBin] : 0;
          dstPixels[pOff + 3] = 255;
        }
      }
    }
  }

  /**
   * Compute robust auto dB range [minDb, maxDb] from currently loaded data.
   */
  computeAutoDbRange() {
    if (this.nFrames === 0 || this.nBins === 0) return { dbMin: -100, dbMax: 0 };

    const samples = [];

    if (this.isLazy) {
      let totalElems = 0;
      for (const entry of this.lazyTiles.values()) {
        for (const arr of entry.channels) totalElems += arr.length;
      }
      const stride = Math.max(1, Math.floor(totalElems / 20000));
      for (const entry of this.lazyTiles.values()) {
        for (const arr of entry.channels) {
          for (let i = 0; i < arr.length; i += stride) {
            const v = arr[i];
            if (v > -159.5) samples.push(v);
          }
        }
      }
    } else if (!this.isStreaming) {
      const totalPerCh = this.nFrames * this.nBins;
      const stride = Math.max(1, Math.floor((totalPerCh * this.numChannels) / 20000));
      for (let ch = 0; ch < this.numChannels; ch++) {
        const arr = this.channelData[ch];
        for (let i = 0; i < arr.length; i += stride) {
          const v = arr[i];
          if (v > -159.5) samples.push(v);
        }
      }
    } else {
      const totalPerCh = this.nFrames * this.nBins;
      const stride = Math.max(1, Math.floor((totalPerCh * this.numChannels) / 20000));
      for (let ch = 0; ch < this.numChannels; ch++) {
        for (const chunk of this.streamChunks[ch]) {
          const arr = chunk.data;
          for (let i = 0; i < arr.length; i += stride) {
            const v = arr[i];
            if (v > -159.5) samples.push(v);
          }
        }
      }
    }

    if (samples.length < 10) return { dbMin: -100, dbMax: 0 };
    samples.sort((a, b) => a - b);

    const p998 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.998))];
    const p10 = samples[Math.floor(samples.length * 0.1)];

    const dbMax = Math.min(12, Math.max(-60, Math.ceil(p998 / 2) * 2 + 2));
    const dbMin = Math.max(-140, Math.min(dbMax - 24, Math.floor(Math.max(p10 - 10, dbMax - 85) / 5) * 5));

    return { dbMin, dbMax };
  }

  /**
   * Look up the exact dB magnitude at (channelIndex, timeSec, binIndex) for crosshair telemetry.
   */
  getDbAt(channelIndex, timeSec, binIndex) {
    if (!this.meta || channelIndex < 0 || channelIndex >= this.numChannels) return null;
    const hopSec = this.meta.hopSeconds;
    const frame = Math.round((timeSec - this.timeOrigin) / hopSec);
    if (frame < 0 || frame >= this.nFrames) return null;
    const bin = Math.max(0, Math.min(this.nBins - 1, Math.round(binIndex)));

    if (this.isLazy) {
      const tileIdx = Math.floor(frame / this.chunkFrames);
      const entry = this.lazyTiles.get(tileIdx);
      if (!entry) return null;
      const localFrame = frame - entry.startFrame;
      if (localFrame < 0 || localFrame >= entry.validFrames) return null;
      const arr = entry.channels[channelIndex];
      return arr ? arr[localFrame * this.nBins + bin] : null;
    }

    if (!this.isStreaming) {
      const arr = this.channelData[channelIndex];
      return arr ? arr[frame * this.nBins + bin] : null;
    }

    // Binary search streaming chunks
    const chunks = this.streamChunks[channelIndex];
    let lo = 0;
    let hi = chunks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = chunks[mid];
      if (frame < c.startFrame) hi = mid - 1;
      else if (frame >= c.startFrame + c.frameCount) lo = mid + 1;
      else return c.data[(frame - c.startFrame) * this.nBins + bin];
    }
    return null;
  }

  /**
   * Look up auxiliary phase byte normalized to [0, 1] at (channelIndex, timeSec, binIndex).
   */
  getAuxAt(channelIndex, timeSec, binIndex) {
    if (!this.meta || channelIndex < 0 || channelIndex >= this.numChannels) return 0;
    const hopSec = this.meta.hopSeconds;
    const frame = Math.round((timeSec - this.timeOrigin) / hopSec);
    if (frame < 0 || frame >= this.nFrames) return 0;
    const bin = Math.max(0, Math.min(this.nBins - 1, Math.round(binIndex)));

    if (this.isLazy) {
      const tileIdx = Math.floor(frame / this.chunkFrames);
      const entry = this.lazyTiles.get(tileIdx);
      if (!entry || !entry.auxChannels) return 0;
      const localFrame = frame - entry.startFrame;
      if (localFrame < 0 || localFrame >= entry.validFrames) return 0;
      const arr = entry.auxChannels[channelIndex];
      return arr ? arr[localFrame * this.nBins + bin] / 255 : 0;
    }

    if (!this.isStreaming) {
      const arr = this.channelAux && this.channelAux[channelIndex];
      return arr ? arr[frame * this.nBins + bin] / 255 : 0;
    }

    const chunks = this.streamChunks[channelIndex];
    let lo = 0;
    let hi = chunks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = chunks[mid];
      if (frame < c.startFrame) hi = mid - 1;
      else if (frame >= c.startFrame + c.frameCount) lo = mid + 1;
      else return c.aux ? c.aux[(frame - c.startFrame) * this.nBins + bin] / 255 : 0;
    }
    return 0;
  }

  /**
   * Render all panes into the specified layout rectangles (in CSS pixels, converted via dpr).
   *
   * @param {object} view
   * @param {number} view.dpr Device pixel ratio
   * @param {number} view.width Canvas CSS width
   * @param {number} view.height Canvas CSS height
   * @param {Array<{x:number, y:number, w:number, h:number, channel:number}>} view.panes
   * @param {number} view.tStart Start time (seconds) at left edge of panes
   * @param {number} view.tEnd End time (seconds) at right edge of panes
   * @param {'linear'|'log'|'mel'|'cqt'} view.transform
   * @param {number} view.dispFMin Display min frequency (Hz) for linear/log STFT
   * @param {number} view.dispFMax Display max frequency (Hz) for linear/log STFT
   * @param {number} view.dbMin
   * @param {number} view.dbMax
   * @param {boolean} view.smooth
   */
  render(view) {
    const { dpr, width, height } = view;
    const pixelW = Math.max(1, Math.round(width * dpr));
    const pixelH = Math.max(1, Math.round(height * dpr));

    if (this.canvas.width !== pixelW || this.canvas.height !== pixelH) {
      this.canvas.width = pixelW;
      this.canvas.height = pixelH;
    }

    if (this.isWebGL) {
      this._renderWebGL(view, pixelW, pixelH);
    } else {
      this._render2D(view, pixelW, pixelH);
    }
  }

  _renderWebGL(view, pixelW, pixelH) {
    const gl = this.gl;
    gl.disable(gl.SCISSOR_TEST);
    gl.viewport(0, 0, pixelW, pixelH);
    gl.clearColor(0.051, 0.067, 0.09, 1.0); // #0d1117
    gl.clear(gl.COLOR_BUFFER_BIT);

    if (!this.meta || this.nFrames === 0 || view.panes.length === 0) return;

    const { dpr, tStart, tEnd, transform, dispFMin, dispFMax, dbMin, dbMax, smooth, stftDisplay } = view;
    const hopSec = this.meta.hopSeconds;
    const nyquist = this.meta.sampleRate / 2;
    const tSpan = Math.max(1e-6, tEnd - tStart);

    const freqMode =
      transform === 'linear' ? 0 : transform === 'log' ? 1 : transform === 'chroma' ? 3 : 2;
    const effDisplay =
      (transform === 'linear' || transform === 'log') && this.meta.stftDisplay === stftDisplay
        ? stftDisplay
        : 'magnitude';
    const displayMode =
      effDisplay === 'rainbowgram'
        ? 1
        : effDisplay === 'if_dev' || effDisplay === 'group_delay'
          ? 2
          : 0;

    gl.useProgram(this.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);

    gl.uniform1i(this.uniforms.uFreqMode, freqMode);
    gl.uniform1f(this.uniforms.uDispFMin, dispFMin);
    gl.uniform1f(this.uniforms.uDispFMax, dispFMax);
    gl.uniform1f(this.uniforms.uNyquist, nyquist);
    gl.uniform1f(this.uniforms.uDbMin, dbMin);
    gl.uniform1f(this.uniforms.uDbMax, dbMax);
    gl.uniform1f(this.uniforms.uSmooth, smooth ? 1.0 : 0.0);
    gl.uniform1i(this.uniforms.uDisplayMode, displayMode);
    if (displayMode === 1 && this.colormapName === 'twilight') {
      gl.uniform3f(this.uniforms.uPhaseBg, 0.5, 0.5, 0.5);
    } else {
      gl.uniform3f(this.uniforms.uPhaseBg, 0.035, 0.047, 0.065);
    }

    gl.enable(gl.SCISSOR_TEST);

    for (const pane of view.panes) {
      const panePxX = pane.x * dpr;
      const panePxW = pane.w * dpr;
      const panePxH = pane.h * dpr;
      // WebGL Y origin is bottom-left
      const panePxY = pixelH - (pane.y + pane.h) * dpr;

      const scX = Math.max(0, Math.floor(panePxX));
      const scY = Math.max(0, Math.floor(panePxY));
      const scW = Math.max(0, Math.ceil(panePxW));
      const scH = Math.max(0, Math.ceil(panePxH));
      gl.scissor(scX, scY, scW, scH);

      // Subtle darker background inside plot area
      gl.clearColor(0.035, 0.047, 0.065, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const drawTile = (startFrame, width, validFrames, tex) => {
        if (validFrames <= 0 || !tex) return;
        const tileT0 = this.timeOrigin + startFrame * hopSec;
        const tileT1 = this.timeOrigin + (startFrame + validFrames) * hopSec;
        if (tileT1 <= tStart || tileT0 >= tEnd) return;

        const visT0 = Math.max(tileT0, tStart);
        const visT1 = Math.min(tileT1, tEnd);

        const x0 = panePxX + ((visT0 - tStart) / tSpan) * panePxW;
        const x1 = panePxX + ((visT1 - tStart) / tSpan) * panePxW;
        const drawW = x1 - x0;
        if (drawW <= 0.25) return;

        const u0 = (visT0 - tileT0) / (width * hopSec);
        const u1 = (visT1 - tileT0) / (width * hopSec);

        gl.viewport(x0, panePxY, drawW, panePxH);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);

        gl.uniform2f(this.uniforms.uTexSize, width, this.texHeight);
        gl.uniform1f(this.uniforms.uTileU0, u0);
        gl.uniform1f(this.uniforms.uTileU1, u1);
        gl.uniform1f(this.uniforms.uValidFrames, validFrames);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      };

      if (this.isLazy) {
        const firstIdx = Math.max(0, Math.floor((tStart - this.timeOrigin) / (this.chunkFrames * hopSec)));
        const lastIdx = Math.max(
          firstIdx,
          Math.floor((tEnd - this.timeOrigin) / (this.chunkFrames * hopSec))
        );
        for (let idx = firstIdx; idx <= lastIdx; idx++) {
          const entry = this.lazyTiles.get(idx);
          if (!entry) continue;
          entry.lastUsed = ++this._lruTick;
          drawTile(entry.startFrame, entry.width, entry.validFrames, entry.textures[pane.channel]);
        }
      } else {
        const tiles = this.channelTiles[pane.channel];
        if (!tiles || tiles.length === 0) continue;
        for (let i = 0; i < tiles.length; i++) {
          const tile = tiles[i];
          drawTile(tile.startFrame, tile.width, tile.validFrames, tile.tex);
        }
      }
    }

    gl.disable(gl.SCISSOR_TEST);
  }

  /**
   * 2D Canvas fallback renderer if WebGL is unavailable.
   */
  _render2D(view, pixelW, pixelH) {
    const ctx = this.ctx2d;
    if (!ctx) return;

    ctx.fillStyle = '#0d1117';
    ctx.fillRect(0, 0, pixelW, pixelH);

    if (!this.meta || this.nFrames === 0 || view.panes.length === 0) return;

    const { dpr, tStart, tEnd, transform, dispFMin, dispFMax, dbMin, dbMax, stftDisplay } = view;
    const hopSec = this.meta.hopSeconds;
    const nyquist = this.meta.sampleRate / 2;
    const tSpan = Math.max(1e-6, tEnd - tStart);
    const dbDenom = Math.max(0.001, dbMax - dbMin);
    const lut = this.lutData;
    const nBins = this.nBins;
    const effDisplay =
      (transform === 'linear' || transform === 'log') && this.meta.stftDisplay === stftDisplay
        ? stftDisplay
        : 'magnitude';

    for (const pane of view.panes) {
      const pxX = Math.floor(pane.x * dpr);
      const pxY = Math.floor(pane.y * dpr);
      const pxW = Math.max(1, Math.floor(pane.w * dpr));
      const pxH = Math.max(1, Math.floor(pane.h * dpr));

      const img = ctx.createImageData(pxW, pxH);
      const out = img.data;

      // Precompute y -> bin mapping
      const yBins = new Int32Array(pxH);
      const safeMin = Math.max(1, dispFMin);
      const safeMax = Math.max(safeMin + 1, dispFMax);
      const logRatio = Math.log(safeMax / safeMin);

      for (let py = 0; py < pxH; py++) {
        const v = 1 - py / Math.max(1, pxH - 1);
        if (transform === 'chroma') {
          yBins[py] = Math.max(0, Math.min(nBins - 1, Math.floor(v * nBins)));
          continue;
        }
        let binNorm = v;
        if (transform === 'linear') {
          binNorm = (dispFMin + (dispFMax - dispFMin) * v) / Math.max(1, nyquist);
        } else if (transform === 'log') {
          binNorm = (safeMin * Math.exp(logRatio * v)) / Math.max(1, nyquist);
        }
        yBins[py] = Math.max(0, Math.min(nBins - 1, Math.round(binNorm * (nBins - 1))));
      }

      for (let px = 0; px < pxW; px++) {
        const t = tStart + (px / pxW) * tSpan;
        const f = Math.round((t - this.timeOrigin) / hopSec);
        if (f < 0 || f >= this.nFrames) {
          for (let py = 0; py < pxH; py++) {
            const idx = (py * pxW + px) * 4;
            out[idx] = 9;
            out[idx + 1] = 12;
            out[idx + 2] = 17;
            out[idx + 3] = 255;
          }
          continue;
        }

        for (let py = 0; py < pxH; py++) {
          const db = this.getDbAt(pane.channel, t, yBins[py]);
          const norm = db === null ? 0 : Math.max(0, Math.min(1, (db - dbMin) / dbDenom));
          const idx = (py * pxW + px) * 4;

          if (effDisplay === 'rainbowgram') {
            const aux = this.getAuxAt(pane.channel, t, yBins[py]);
            const cIdx = Math.round(aux * 255) * 4;
            const bgR = this.colormapName === 'twilight' ? 128 : 9;
            const bgG = this.colormapName === 'twilight' ? 128 : 12;
            const bgB = this.colormapName === 'twilight' ? 128 : 17;
            out[idx] = Math.round(bgR + (lut[cIdx] - bgR) * norm);
            out[idx + 1] = Math.round(bgG + (lut[cIdx + 1] - bgG) * norm);
            out[idx + 2] = Math.round(bgB + (lut[cIdx + 2] - bgB) * norm);
            out[idx + 3] = 255;
          } else if (effDisplay === 'if_dev' || effDisplay === 'group_delay') {
            const aux = this.getAuxAt(pane.channel, t, yBins[py]);
            const gd = aux * 2 - 1;
            const bri = Math.pow(norm, 0.82);
            const k = Math.min(1, Math.abs(gd) * 1.4);
            let r, g, b;
            if (gd < 0) {
              r = 0.94 + (0.22 - 0.94) * k;
              g = 0.96 + (0.74 - 0.96) * k;
              b = 0.98 + (0.97 - 0.98) * k;
            } else {
              r = 0.94 + (0.98 - 0.94) * k;
              g = 0.96 + (0.57 - 0.96) * k;
              b = 0.98 + (0.24 - 0.98) * k;
            }
            out[idx] = Math.round((0.035 + (r - 0.035) * bri) * 255);
            out[idx + 1] = Math.round((0.047 + (g - 0.047) * bri) * 255);
            out[idx + 2] = Math.round((0.065 + (b - 0.065) * bri) * 255);
            out[idx + 3] = 255;
          } else {
            const cIdx = Math.round(norm * 255) * 4;
            out[idx] = lut[cIdx];
            out[idx + 1] = lut[cIdx + 1];
            out[idx + 2] = lut[cIdx + 2];
            out[idx + 3] = 255;
          }
        }
      }

      ctx.putImageData(img, pxX, pxY);
    }
  }
}
