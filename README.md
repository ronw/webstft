# <img src="./favicon.svg" width="28" height="28" alt="" valign="middle" /> WebSTFT

Interactive, client-side time-frequency spectrogram analyzer for audio signal processing practitioners. Zero dependencies, zero build step — runs entirely in the browser using WebGL, Web Workers, and the Web Audio API.

Live app: **https://ronw.github.io/webstft/**

## Features

- **Audio Inputs**
  - **Live Microphone**: low-latency streaming via `AudioWorklet` (with `ScriptProcessorNode` fallback), configurable rolling capture buffer (`30s`–`300s`), raw audio toggle (disables browser AEC/NS/AGC), and optional stereo capture.
  - **Local Audio Files**: upload or drag-and-drop (`WAV`, `FLAC`, `MP3`, `OGG`, `M4A`, `OPUS`, `WebM`).
  - **Remote URLs**: fetch any CORS-enabled HTTPS audio URL (also via `?url=...`).
  - **Built-in Demo / Calibration Signals**: Stereo Mid/Side showcase, musical chords/octaves, and 0 dBFS reference signals.
- **Time-Frequency Transforms**
  - **Linear STFT** & **Log-Frequency STFT** with arbitrary window sizes, hop sizes, FFT zero-padding (`1×`–`8×`), and window functions (`Hann`, `Hamming`, `Blackman`, `Blackman-Harris`, `Kaiser` with β, `Flat-top`, `Rectangular`).
  - **STFT Phase Views** (*Color by*, with a 2D bivariate `dB × phase` colorbar):
    - **Rainbowgram (`rad`)** — demodulated STFT phase with magnitude alpha blending (`Twilight Shifted`, `Twilight`, `HSV`), matching [`librosa`'s rainbowgram](https://librosa.org/doc/latest/auto_examples/plot_rainbowgram.html).
    - **Instantaneous Frequency (`Hz`)** — heterodyned sub-bin instantaneous frequency offset ($\partial\phi/\partial t$, scaled to ±1 FFT bin), analogous to `librosa.ifgram` and the frequency correction in [`librosa.reassigned_spectrogram`](https://librosa.org/doc/latest/generated/librosa.reassigned_spectrogram.html).
    - **Group Delay (`ms`)** — Auger–Flandrin local group delay ($-\partial\phi/\partial\omega = \operatorname{Re}(S_{t\cdot h}/S_h)$, scaled to ±W/4), matching the time correction in [`librosa.reassigned_spectrogram`](https://librosa.org/doc/latest/generated/librosa.reassigned_spectrogram.html).
  - **Mel / Auditory Filterbank** (default: 256 bands; `Slaney`, `HTK`, `ERB`, and `Bark` scales — `Slaney` and `HTK` matching [`librosa.filters.mel`](https://librosa.org/doc/latest/generated/librosa.filters.mel.html)).
  - **Constant-Q Transform (CQT)** — multi-rate octave-by-octave analysis with musical note + Hz frequency ticks (analogous to [`librosa.cqt`](https://librosa.org/doc/latest/generated/librosa.cqt.html)).
  - **Chroma** — CQT pitch-class folding (`C`–`B`) with optional per-frame normalization (analogous to [`librosa.feature.chroma_cqt`](https://librosa.org/doc/latest/generated/librosa.feature.chroma_cqt.html)).
- **Stereo Analysis (Mid/Side & Left/Right)**
  - Automatically renders aligned **Mid `(L+R)/2` / Side `(L−R)/2`** or **Left `(L)` / Right `(R)`** panes for stereo signals (or single **Mono** pane for mono).
  - One-click **Stereo / Mid / Side** (or **Left / Right**) switching expands the soloed channel to full height and switches Web Audio monitoring simultaneously.
- **Interactive Inspection & Export**
  - Click-to-seek, drag-to-scrub, scroll/pinch time-window zoom (`0.5s`–`60s`), synchronized crosshair readout (time, frequency, musical note + cents, exact Mid/Side dB).
  - Editable playback speed (`0.05×`–`16×`, supports decimals and fractions like `3/2`) and loop toggle.
  - **Export ▾**: composite HiDPI `.png` spectrogram (with DSP metadata banner) and 16-bit PCM `.wav` audio.
- **Installable Offline PWA**
  - Installable on Android Chrome and desktop Chrome (`manifest.webmanifest` + offline Service Worker `sw.js`) for fully offline microphone and local-file analysis (launches in landscape on Android).

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Space` | Play / Pause |
| `←` / `→` | Step `-1s` / `+1s` (`Shift` for `±5s`) |
| `B` / `M` / `S` | Switch **Stereo** / **Mid** / **Side** view & audio |
| `+` / `-` | Zoom time window in / out |
| `↑` / `↓` (in speed box) | Nudge playback speed `±0.05×` (`Shift` for `±0.25×`) |

## URL Query Parameters

```text
https://ronw.github.io/webstft/?demo=ms-demo&transform=mel&cmap=viridis&view=10&t=5.5
https://ronw.github.io/webstft/?url=https://archive.org/download/householdwords17_2611_librivox/householdwords17_03_dickens_64kb.mp3
```

Live URL example: [Open LibriVox speech recording in WebSTFT](https://ronw.github.io/webstft/?url=https://archive.org/download/householdwords17_2611_librivox/householdwords17_03_dickens_64kb.mp3)

- `url` — CORS-enabled HTTPS audio URL to load automatically
- `demo` — built-in synthetic signal ID (`ms-demo`, `harmonic-cqt`, `calibration`)
- `transform` — `linear`, `log`, `mel`, `cqt`, or `chroma`
- `cmap` — `viridis`, `magma`, `inferno`, `plasma`, `cividis`, `turbo`, `grayscale`, `grayscale_r`
- `stereo` — `ms` (Mid/Side, default) or `lr` (Left/Right)
- `view` — visible time window in seconds (`0.5`–`60`)
- `t` — initial seek position in seconds

## Local Development & Tests

Serve the directory over localhost (required for ES modules, Web Workers, and microphone access):

```bash
python3 -m http.server 8000
```

- App: `http://localhost:8000/`
- DSP & layout test suite: `http://localhost:8000/tests/dsp-tests.html`

## License

Licensed under the **GNU General Public License v3.0 or later** (`GPL-3.0-or-later`). See [LICENSE](./LICENSE).
