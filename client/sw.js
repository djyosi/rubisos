// Shows push messages while the app is closed. It caches nothing, so the app is always current.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
    const { title, body, alertId, isSilent = false } = event.data.json();
    event.waitUntil(self.registration.showNotification(title, {
        body,
        tag: alertId, // a later message about the same alert replaces this one
        renotify: true,
        silent: isSilent, // a noise could give someone away
        requireInteraction: true,
        icon: '/icons/icon-192.png'
    }));
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        .then(windows => windows.find(({ url }) => !new URL(url).pathname.startsWith('/center')))
        .then(open => (open ? open.focus() : self.clients.openWindow('/'))));
});
