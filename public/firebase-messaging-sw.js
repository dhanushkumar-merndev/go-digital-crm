/* Browser push for CRM alerts (Firebase Cloud Messaging, sent by crm-worker).
 *
 * A plain service worker: it shows the notification FCM delivers and opens the CRM link
 * when it is clicked. It is registered with the scope /firebase-cloud-messaging-push-scope,
 * so it never controls or caches CRM pages. */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

function sameOriginUrl(value) {
  try {
    const url = new URL(value, self.location.origin);
    return url.origin === self.location.origin ? url.href : self.location.origin + '/';
  } catch {
    return self.location.origin + '/';
  }
}

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const data = payload.data || {};
  const notification = payload.notification || {};
  const title = String(notification.title || data.title || 'Go Digital CRM').slice(0, 120);
  const body = String(notification.body || data.body || '').slice(0, 400);
  const url = sameOriginUrl(data.url || '/');
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icon.png',
      badge: '/icon.png',
      tag: data.notification_id || undefined,
      data: { url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = sameOriginUrl((event.notification.data && event.notification.data.url) || '/');
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const client of windows) {
        if (new URL(client.url).origin === self.location.origin && 'focus' in client) {
          return client.focus().then((focused) => (focused || client).navigate(url));
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
