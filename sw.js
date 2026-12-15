// sw.js — offline support. Lives at the root so its scope covers the whole app.
// Bump VERSION when you deploy changes so installed copies update.
const VERSION = 'stm32buddy-v1.1.0';
const SHELL = [
  './',
  'index.html',
  'src/css/style.css',
  'src/js/app.js',
  'src/js/dfuse.js',
  'src/js/profiles.js',
  'src/js/formats.js',
  'src/js/serial.js',
  'src/js/apbl.js',
  'src/js/mavlink.js',
  'src/manifest.webmanifest',
  'src/icons/icon-192.png',
  'src/icons/icon-512.png',
  'src/icons/icon-maskable-512.png',
  'src/fonts/michroma-latin-400-normal.woff2',
  'src/fonts/jost-latin-400-normal.woff2',
  'src/fonts/jost-latin-500-normal.woff2',
  'src/fonts/jost-latin-600-normal.woff2',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== 'stm32buddy-firmware').map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  const path = new URL(req.url).pathname;

  // Firmware library: network first (so new builds show up), cached copy when offline.
  if (path.includes('/firmware/')) {
    e.respondWith(
      fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open('stm32buddy-firmware').then((c) => c.put(req, copy)); }
        return res;
      }).catch(() => caches.match(req).then((r) => r || new Response('offline', { status: 503 })))
    );
    return;
  }

  // App shell: cache first, refresh in the background.
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      const net = fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
        return res;
      }).catch(() => cached);
      return cached || net;
    })
  );
});
