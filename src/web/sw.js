// The service worker. It is there so the app installs; it caches nothing and hands every request
// to the network, so no message, approval or page is ever stored on the phone. Old caches, should
// any exist, are deleted. A page that can't load (off the private network) gets a plain offline note.
//
// It also shows Web Push notifications (src/push.ts). Every push is shown, as iOS requires; the
// payload is only a title, a short preview and a path. A tap focuses an open app window and takes
// it there, or opens the app there; only paths on this origin are opened.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e =>
  e.waitUntil(
    caches
      .keys()
      .then(k => Promise.all(k.map(n => caches.delete(n))))
      .then(() => self.clients.claim()),
  ),
);
const OFFLINE =
  '<!DOCTYPE html><meta name="viewport" content="width=device-width"><title>Mormo</title><p>Mormo answers only on your private network. Check that your VPN (Tailscale, say) is connected, then reload.</p>';
self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(
    fetch(e.request).catch(() => new Response(OFFLINE, { headers: { 'content-type': 'text/html; charset=utf-8' } })),
  );
});
self.addEventListener('push', e => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch (x) {}
  const url = typeof d.url === 'string' && d.url.startsWith('/') && !d.url.startsWith('//') ? d.url : '/';
  e.waitUntil(
    self.registration.showNotification(String(d.title || 'Mormo').slice(0, 60), {
      body: String(d.body || '').slice(0, 200),
      tag: d.tag || undefined,
      renotify: !!d.tag,
      icon: '/apple-touch-icon.png',
      data: { url },
    }),
  );
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  const path = new URL(url, self.location.origin).pathname;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(all => {
      const mine = all.filter(w => new URL(w.url).origin === self.location.origin);
      // The page itself, if it's open, only scrolls; the chat and the inbox can both go elsewhere on being told.
      const at = p => mine.find(w => new URL(w.url).pathname === p);
      const c = at(path) || at('/') || at('/app/inbox');
      if (c) return c.focus().then(w => (w || c).postMessage({ open: url }));
      return self.clients.openWindow(url);
    }),
  );
});
