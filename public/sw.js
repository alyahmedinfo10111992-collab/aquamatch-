'use strict';
const CACHE = 'aquamatch-shell-v1';
const SHELL = ['/offline.html', '/assets/pwa/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith('aquamatch-shell-') && key !== CACHE)
    .map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // No API caching, no account data, and no offline writes. Only navigations
  // to the public entry point can use the static offline fallback.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || event.request.mode !== 'navigate' || url.pathname !== '/') return;
  event.respondWith(fetch(event.request).catch(() => caches.match('/offline.html')));
});
self.addEventListener('push', (event) => {
  let data;
  try { data = event.data?.json(); } catch { return; }
  if (!data || !['booking', 'message'].includes(data.kind) || !Number.isSafeInteger(data.id) || data.id < 1) return;
  const booking = data.kind === 'booking';
  event.waitUntil(self.registration.showNotification(booking ? 'حجز جديد في AquaMatch' : 'رسالة جديدة في AquaMatch', {
    body: 'افتح التطبيق عشان تشوف التنبيه.', icon: '/assets/pwa/icon-192.png', tag: `aquamatch-${data.id}`
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      const url = new URL(client.url);
      if (url.origin === self.location.origin && url.pathname === '/') {
        client.postMessage({ type: 'AQUAMATCH_NOTIFICATIONS' });
        await client.focus();
        return;
      }
    }
    await self.clients.openWindow('/?notifications=1');
  })());
});
