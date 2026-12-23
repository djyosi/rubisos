// Getting the user's attention: the alarm sound and push notifications

// ---------- Alarm ----------
// Browsers, iPhones above all, only allow sound that was started by a tap. So the
// first tap anywhere switches sound on, ready for an alert that arrives later.
let audioContext = null;
let alarmTimer = null;
const ALARM_LENGTH = 60000; // ms

function unlockSound() {
    try {
        if (!audioContext) {
            if (navigator.audioSession) navigator.audioSession.type = 'playback'; // sound even in silent mode
            audioContext = new (window.AudioContext || window.webkitAudioContext)();
            audioContext.onstatechange = updateSoundHint;
        }
        if (audioContext.state !== 'running') audioContext.resume().then(updateSoundHint, updateSoundHint);
    } catch (error) {
        console.error('Sound is not available:', error);
    }
    updateSoundHint();
}
['touchend', 'click', 'keydown'].forEach(type => document.addEventListener(type, unlockSound, true));

function updateSoundHint() {
    const isOn = audioContext && audioContext.state === 'running';
    document.getElementById('soundHint').style.display = currentUser && !isOn ? 'block' : 'none';
}

// Two rising tones, like a siren
function playSiren() {
    if (!audioContext || audioContext.state !== 'running') return;
    const start = audioContext.currentTime;
    const oscillator = audioContext.createOscillator();
    const volume = audioContext.createGain();
    oscillator.type = 'square';
    oscillator.connect(volume);
    volume.connect(audioContext.destination);
    volume.gain.value = 0.6;
    [0, 0.5].forEach(offset => {
        oscillator.frequency.setValueAtTime(600, start + offset);
        oscillator.frequency.linearRampToValueAtTime(1300, start + offset + 0.45);
    });
    oscillator.start(start);
    oscillator.stop(start + 1);
}

function startAlarm() {
    stopAlarm();
    const endsAt = Date.now() + ALARM_LENGTH;
    const ring = () => {
        if (Date.now() > endsAt) return stopAlarm();
        playSiren();
        if (navigator.vibrate) navigator.vibrate([400, 200, 400]);
    };
    alarmTimer = setInterval(ring, 1500);
    ring();
}

function stopAlarm() {
    clearInterval(alarmTimer);
    alarmTimer = null;
}

// ---------- Push notifications ----------
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(error => console.error('Service worker failed:', error));
}

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

// Tells the user what is left to do before alerts can reach a closed app
function updateNotificationCard() {
    const card = document.getElementById('notificationCard');
    const text = document.getElementById('notificationCardText');
    const button = document.getElementById('enableNotificationsBtn');
    const isIphone = /iPhone|iPad|iPod/.test(navigator.userAgent);
    let message = '';
    let canAsk = false;

    if (pushSupported()) {
        if (Notification.permission === 'denied') {
            message = 'Notifications are blocked, so you will miss alerts while the app is closed. Allow them for rubiSOS in your settings.';
        } else if (Notification.permission === 'default') {
            message = 'Get alerts even when the app is closed or your phone is locked.';
            canAsk = true;
        }
    } else if (isIphone && !navigator.standalone) {
        message = 'To get alerts when your iPhone is locked: tap Share, then Add to Home Screen. Open rubiSOS from there and log in.';
    } else {
        message = 'This browser cannot show notifications. Keep the app open to receive alerts.';
    }

    text.textContent = message;
    button.style.display = canAsk ? 'block' : 'none';
    card.style.display = message ? 'block' : 'none';
}

async function enableNotifications() {
    try {
        await Notification.requestPermission(); // must come directly from the tap
        // While registering there is no account yet: openHome() subscribes once there is
        if (currentUser && await subscribeToPush()) showToast('Notifications are on', 'success');
    } catch (error) {
        console.error('Could not turn on notifications:', error);
        showToast('Could not turn on notifications. Please try again.', 'error');
    }
    updateNotificationCard();
}

// Registers this device with the server. Resolves with true when it will receive pushes.
async function subscribeToPush() {
    if (!pushSupported() || Notification.permission !== 'granted') return false;
    const { key } = await api('/api/push-key');
    const applicationServerKey = Uint8Array.from(
        atob(key.replace(/-/g, '+').replace(/_/g, '/')), character => character.charCodeAt(0)
    );
    const { pushManager } = await navigator.serviceWorker.ready;

    let subscription = await pushManager.getSubscription();
    const currentKey = subscription && new Uint8Array(subscription.options.applicationServerKey || []);
    if (subscription && String(currentKey) !== String(applicationServerKey)) {
        await subscription.unsubscribe(); // made for a key the server no longer has
        subscription = null;
    }
    subscription = subscription || await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });

    const result = await api('/api/users/push-subscription', { method: 'POST', body: { subscription } });
    if (!result.success) throw new Error(result.error);
    return true;
}
