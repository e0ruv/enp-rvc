/* ENP RVC service worker — app shell only, never caches GPU API calls */
const CACHE = 'enp-rvc-v11';
const SHELL = [
  './',
  './index.html',
  './guide.html',
  './css/app.css?v=8',
  './css/guide.css?v=6',
  './js/wave.js?v=2',
  './js/mix.js?v=2',
  './js/lame.min.js?v=1',
  './js/pro.js?v=2',
  './js/app.js?v=8',
  './manifest.webmanifest?v=2',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './icons/favicon-32.png',
  './icons/favicon-48.png',
  './icons/brand-120.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // never touch backend traffic (tunnels, local servers)
  if (url.origin !== location.origin) return;
  if (url.pathname.endsWith('.ipynb') || url.pathname.endsWith('.md')) return;

  e.respondWith(
    caches.match(req).then(hit => {
      if (hit) {
        // refresh in background
        fetch(req).then(r => {
          if (r && r.ok) caches.open(CACHE).then(c => c.put(req, r.clone()));
        }).catch(() => {});
        return hit;
      }
      return fetch(req).then(r => {
        if (r && r.ok) {
          const copy = r.clone();
          caches.open(CACHE).then(c => c.put(req, copy));
        }
        return r;
      }).catch(() => caches.match('./index.html'));
    })
  );
});
