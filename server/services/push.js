// services/push.js - Push messages, which arrive even when the app is closed
const webpush = require('web-push');

let publicKey = process.env.VAPID_PUBLIC_KEY;
let privateKey = process.env.VAPID_PRIVATE_KEY;
if (!publicKey || !privateKey) {
    // Works until the next restart; browsers then subscribe again with the new key
    console.warn('No VAPID keys set: using temporary ones (see DEPLOY.md)');
    ({ publicKey, privateKey } = webpush.generateVAPIDKeys());
}
webpush.setVapidDetails(process.env.RENDER_EXTERNAL_URL || 'https://example.com', publicKey, privateKey);

// The address comes from the browser, so accept only the real push services
const PUSH_SERVICES = [
    /^web\.push\.apple\.com$/,
    /^fcm\.googleapis\.com$/,
    /\.push\.services\.mozilla\.com$/,
    /\.notify\.windows\.com$/
];

// Returns a clean subscription, or null if it is not valid
function cleanSubscription(subscription) {
    const { endpoint, keys } = subscription || {};
    if (![endpoint, keys?.p256dh, keys?.auth].every(value => typeof value === 'string' && value.length < 1000)) return null;
    const size = (key) => Buffer.from(key, 'base64url').length;
    if (size(keys.p256dh) !== 65 || size(keys.auth) !== 16) return null; // could never be delivered to
    let url;
    try { url = new URL(endpoint); } catch { return null; }
    if (url.protocol !== 'https:' || url.port || !PUSH_SERVICES.some(host => host.test(url.hostname))) return null;
    return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

const canPush = (user) => !!user?.pushDevices?.length;

// sessionId ties the device to a login, so logging out stops its messages
function addDevice(user, sessionId, subscription) {
    const others = (user.pushDevices || []).filter(d => d.subscription.endpoint !== subscription.endpoint);
    user.pushDevices = [...others, { sessionId, subscription }].slice(-10);
}

function removeSession(user, sessionId) {
    if (user?.pushDevices) user.pushDevices = user.pushDevices.filter(d => d.sessionId !== sessionId);
}

// message: { title, body, alertId }. Never rejects, and never delays the caller.
function pushTo(user, message) {
    (user?.pushDevices || []).forEach(async (device) => {
        try {
            await webpush.sendNotification(device.subscription, JSON.stringify(message), {
                urgency: 'high', TTL: 60 * 60, timeout: 10000
            });
        } catch (error) {
            console.error('Push failed:', error.statusCode || '', error.message);
            if (error.statusCode === 404 || error.statusCode === 410) {
                user.pushDevices = user.pushDevices.filter(d => d !== device);
            }
        }
    });
}

module.exports = { publicKey, cleanSubscription, canPush, addDevice, removeSession, pushTo };
