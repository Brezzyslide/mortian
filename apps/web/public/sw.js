/*
 * Service worker: notifications only. It deliberately caches nothing, so the app is never
 * stuck on an old version; the network is always used.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let msg = {};
  try {
    msg = event.data ? event.data.json() : {};
  } catch {
    msg = { body: event.data ? event.data.text() : '' };
  }
  const url = typeof msg.url === 'string' && msg.url.startsWith('/app/') ? msg.url : '/app/';
  event.waitUntil(
    self.registration.showNotification(msg.title || msg.brand || '', {
      body: msg.body || '',
      icon: '/app/icon-192.png',
      badge: '/app/icon-192.png',
      tag: msg.tag || undefined,
      data: { url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/app/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      for (const w of wins) {
        if (w.url.includes('/app/') && 'focus' in w) {
          w.navigate(url);
          return w.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
