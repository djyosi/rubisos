// services/push.js - Push messages, which arrive even when the app is closed
const webpush = require('web-push');
const applePush = require('./apple-push');
const log = require('./log');

const createKeys = webpush.generateVAPIDKeys;

// Devices subscribe to one key pair, so it has to stay the same
function useKeys({ publicKey, privateKey }) {
    webpush.setVapidDetails(process.env.RENDER_EXTERNAL_URL || 'https://example.com', publicKey, privateKey);
}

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

const canPush = (user) => user?.pushEnabled !== false && !!user?.pushDevices?.length;

// address: { subscription } for a browser or web app, { appleToken } for the iPhone app
// sessionId ties the device to a login, so logging out stops its messages
function addDevice(user, sessionId, address) {
    const nameOf = ({ subscription, appleToken }) => subscription?.endpoint || appleToken;
    const others = (user.pushDevices || []).filter(d => nameOf(d) !== nameOf(address));
    user.pushDevices = [...others, { sessionId, ...address }].slice(-10);
}

function removeSession(user, sessionId) {
    if (user?.pushDevices) user.pushDevices = user.pushDevices.filter(d => d.sessionId !== sessionId);
}

// message: { title, body, alertId, isSilent, isUpdate }. Never rejects, and never delays the caller.
// isUpdate: completes the message before it, and is not worth keeping for a phone that is off.
function pushTo(user, message) {
    // The symbol in the title tells which message it was, without the names in it
    const about = { user: log.describeId(user?.id), sos: message.alertId && log.describeId(message.alertId), message: message.title.split(' ')[0] };
    if (!canPush(user)) {
        log.info('📲 no push', { ...about, why: user?.pushEnabled === false ? 'switched off' : 'no device' });
        return;
    }
    user.pushDevices.forEach(async (device) => {
        const to = device.appleToken ? 'iphone-app' : new URL(device.subscription.endpoint).hostname;
        const startedAt = Date.now();
        try {
            if (device.appleToken) await applePush.send(device.appleToken, message);
            else await webpush.sendNotification(device.subscription, JSON.stringify(message), {
                urgency: message.isSilent ? 'normal' : 'high', timeout: 10000,
                TTL: message.isUpdate ? 0 : 60 * 60,
                // A phone that was off gets only the latest message about an alert, not all of them. But never
                // an update instead of the SOS: that one still has to make a sound.
                ...(message.alertId && !message.isUpdate && { topic: message.alertId.replaceAll('-', '') })
            });
            log.info('📲 push accepted', { ...about, to, ms: Date.now() - startedAt });
        } catch (error) {
            const isGone = Boolean(error.isGone) || error.statusCode === 404 || error.statusCode === 410;
            if (!isGone) log.error('📲 push failed', error, { ...about, to, status: error.statusCode, reason: error.body });
            if (isGone) {
                log.warn('📲 push failed, device removed', { ...about, to, why: 'the app or its permission is gone' });
                user.pushDevices = user.pushDevices.filter(d => d !== device);
            }
        }
    });
}

module.exports = { createKeys, useKeys, cleanSubscription, canPush, addDevice, removeSession, pushTo };
