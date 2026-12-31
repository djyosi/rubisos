// The iPhone app shows this same page inside a real app (see phone-app/). That app can do what a web page cannot:
// share the location while the phone is locked or another app is open, and it gets its messages from Apple.
const phoneApp = window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins : null;

// The page's own location question comes back every time the app starts; the app's is asked once.
if (phoneApp?.Geolocation) {
    const { Geolocation } = phoneApp;
    const toError = ({ code, message } = {}) => ({
        PERMISSION_DENIED: 1,
        code: /000[378]$/.test(code) ? 1 : 2, // refused, or location is off for the whole phone
        message
    });
    Object.defineProperty(navigator, 'geolocation', {
        configurable: true,
        value: {
            getCurrentPosition: (found, failed, options) => { Geolocation.getCurrentPosition(options).then(found, error => failed?.(toError(error))); },
            watchPosition: (found, failed, options) => Geolocation.watchPosition(options, (position, error) => {
                if (position) found(position);
                else failed?.(toError(error));
            }),
            clearWatch: id => { Geolocation.clearWatch({ id }); }
        }
    });
}

// ---------- Location in the background ----------
// Only while we are on our way to someone. The app also stops by itself, as soon as the server says it is over.
let isSharingInBackground = null; // null: a page that was loaded again does not know what the app is still doing

function shareInBackground(isComing) {
    if (!phoneApp?.JourneyLocation || isComing === isSharingInBackground) return;
    isSharingInBackground = isComing;
    const { JourneyLocation } = phoneApp;
    const done = isComing
        ? JourneyLocation.start({ url: `${window.location.origin}/api/users/journey-location`, token: localStorage.getItem('rubisos_token') })
        : JourneyLocation.stop();
    done.catch(error => {
        console.error('Could not change sharing in the background:', error);
        isSharingInBackground = null; // the next time will do
    });
}
// Back in the app: make sure that it is still sharing
document.addEventListener('visibilitychange', () => {
    if (document.hidden || !isSharingInBackground) return;
    isSharingInBackground = null;
    shareInBackground(true);
});

// ---------- Messages from Apple ----------
let applePermission = 'default'; // like Notification.permission
let applePushFails = false;

async function readApplePermission(answer) {
    const { receive } = await answer;
    applePermission = { granted: 'granted', denied: 'denied' }[receive] || 'default';
    updateNotificationCard();
}
if (phoneApp?.PushNotifications) {
    document.addEventListener('DOMContentLoaded', () => {
        readApplePermission(phoneApp.PushNotifications.checkPermissions()).catch(error => console.error('Could not read the permission:', error));
    });
}

const askApplePermission = () => readApplePermission(phoneApp.PushNotifications.requestPermissions());

// The address of this phone at Apple
let appleToken = null;
function getAppleToken() {
    const { PushNotifications } = phoneApp;
    appleToken = appleToken || new Promise((resolve, reject) => {
        PushNotifications.addListener('registration', ({ value }) => resolve(value));
        PushNotifications.addListener('registrationError', ({ error }) => reject(new Error(error)));
        PushNotifications.register();
    });
    return appleToken;
}

// Registers this phone with the server. Resolves with true when it will receive messages.
async function subscribeToApple() {
    await readApplePermission(phoneApp.PushNotifications.checkPermissions());
    if (applePermission !== 'granted') return false;
    try {
        const result = await api('/api/users/apple-device', { method: 'POST', body: { token: await getAppleToken() } });
        if (!result.success) throw new Error(result.error);
        applePushFails = false;
        return true;
    } catch (error) {
        applePushFails = true;
        throw error;
    } finally {
        updateNotificationCard();
    }
}
