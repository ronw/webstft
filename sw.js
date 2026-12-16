/**
 * WebSTFT Offline Service Worker.
 * Precaches all static app shell assets so the installed PWA runs 100% offline.
 * Uses network-first with cache fallback for same-origin assets so updates
 * deployed to GitHub Pages roll out automatically when online.
 */

const CACHE_NAME = 'webstft-v3';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './favicon.svg',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './js/main.js',
  './js/audio/audio-engine.js',
  './js/audio/mic-recorder.js',
  './js/audio/mic-worklet.js',
  './js/audio/test-signals.js',
  './js/dsp/chroma.js',
  './js/dsp/cqt.js',
  './js/dsp/dsp-worker.js',
  './js/dsp/fft.js',
  './js/dsp/mel.js',
  './js/dsp/stft.js',
  './js/dsp/tile-plan.js',
  './js/dsp/windows.js',
  './js/render/colormaps.js',
  './js/render/exporter.js',
  './js/render/gl-spectrogram.js',
  './js/render/overlay-renderer.js',
  './js/ui/controls.js',
  './js/ui/interaction.js',
  './js/ui/transport.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith('webstft-') && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Never intercept cross-origin audio URL fetches
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        if (req.mode === 'navigate') {
          return caches.match('./index.html');
        }
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      })
  );
});
