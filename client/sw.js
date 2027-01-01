// Shows push messages while the app is closed. It caches nothing, so the app is always current.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
    const { title, body, alertId, isSilent = false, isUpdate = false } = event.data.json();
    // An update comes while the SOS may still be sounding. Android stops that sound when a silent message takes its
    // place, but not for one that is only changed. iPhones cannot tell the difference, and would sound twice.
    const onlyChanges = isUpdate && 'renotify' in Notification.prototype;
    const shown = self.registration.showNotification(title, {
        body,
        tag: alertId, // a later message about the same alert replaces this one
        renotify: !onlyChanges,
        silent: isSilent && !onlyChanges, // a noise could give someone away
        requireInteraction: true,
        icon: '/icons/icon-192.png'
    });
    // For finding out why someone did not hear about an SOS. See docs/LOGS.md
    const report = (level, name, error) => fetch('/api/client-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: 'worker', entries: [{ level, event: name, fields: { ...(alertId && { sos: alertId.slice(0, 8) }), ...(error && { error }) } }] })
    }).catch(() => {});
    event.waitUntil(shown);
    event.waitUntil(shown.then(() => report('info', 'push shown'), error => report('warn', 'push not shown', error.message)));
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        .then(windows => windows.find(({ url }) => !new URL(url).pathname.startsWith('/center')))
        .then(open => (open ? open.focus() : self.clients.openWindow('/'))));
});
