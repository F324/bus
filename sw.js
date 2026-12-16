/*
 * Service worker for the Nysse countdown PWA.
 *
 * Caches the app shell (HTML/CSS/JS/data/icons) so the app opens instantly
 * and still renders when offline. Live departures are NEVER cached here:
 * requests to other origins (data.itsfactory.fi) are left completely alone.
 *
 * Bump CACHE when you change any shell file so installed apps pick it up.
 */
const CACHE = 'nysse-shell-v1';

const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './favicon.svg',
  './data/lines.json',
  './data/stops.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Leave the live API (and any other external host) on the network only.
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    // Start URL / index.html: answer from the cache instantly and refresh the
    // cached copy in the background when the network is available.
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const cached = await cache.match('./index.html');
        const fresh = fetch(request)
          .then((response) => {
            if (response && response.ok) cache.put('./index.html', response.clone());
            return response;
          })
          .catch(() => null);
        if (cached) return cached;
        return (await fresh) || Response.error();
      })
    );
    return;
  }

  // Shell assets (CSS, JS, data, icons): cache first, fill the cache on a miss.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => Response.error());
    })
  );
});
