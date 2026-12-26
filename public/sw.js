'use strict';

const SHELL_CACHE = 'cinemaplus-shell-v3';
const OFFLINE_CACHE = 'cinemaplus-offline-media-v1';

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/manifest.json',
  '/assets/icons/apple-touch-icon.png',
  '/assets/icons/icon-192.png',
  '/assets/icons/icon-512.png',
  '/assets/icons/favicon-32.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(cache => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        keys
          .filter(k => k !== SHELL_CACHE && k !== OFFLINE_CACHE)
          .map(k => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never intercept auth/session mutations or non-GET requests
  if (url.pathname.startsWith('/api/auth/')) return;

  // Network-first for API catalog with cache fallback for offline browsing
  if (url.pathname.startsWith('/api/movies')) {
    event.respondWith(
      fetch(req)
        .then(res => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(SHELL_CACHE).then(cache => cache.put(req, clone));
          }
          return res;
        })
        .catch(() => caches.match(req).then(r => r || caches.match(url.pathname)))
    );
    return;
  }

  // Prefer offline media cache for downloaded posters & videos
  if (url.pathname.startsWith('/assets/images/')) {
    event.respondWith(
      caches.open(OFFLINE_CACHE).then(off =>
        off.match(req).then(hit => {
          if (hit) return hit;
          return caches.open(SHELL_CACHE).then(sh =>
            sh.match(req).then(shHit => {
              if (shHit) return shHit;
              return fetch(req).then(res => {
                if (res.ok) sh.put(req, res.clone());
                return res;
              });
            })
          );
        })
      )
    );
    return;
  }

  // Same-origin shell assets: stale-while-revalidate
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req).then(cached => {
        const networkFetch = fetch(req)
          .then(res => {
            if (res.ok) {
              caches.open(SHELL_CACHE).then(cache => cache.put(req, res.clone()));
            }
            return res;
          })
          .catch(() => cached || caches.match('/index.html'));
        return cached || networkFetch;
      })
    );
  }
});
