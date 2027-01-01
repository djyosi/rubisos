// Getting the user's attention: the alarm sound and push notifications

// ---------- Siren ----------
// Browsers, iPhones above all, only allow sound that was started by a tap. Playing the siren
// once, muted, during any tap allows the same audio element to be played later without one.
const SIREN_LENGTH = 60000; // ms
const siren = new Audio(createSound(createBell));
siren.loop = true;
let soundReady = false;
const chime = new Audio(createSound(createChime));
let chimeReady = false;
let isTestingSiren = false;
let alarmTimer = null; // set while an alert is waiting for an answer

// An urgent bell: three rising notes, twice, that ring on into each other when repeated
function createBell(rate) {
    const samples = new Float32Array(rate * 2);
    const notes = [[0, 1047], [0.16, 1319], [0.32, 1568], [0.8, 1047], [0.96, 1319], [1.12, 1568]]; // seconds, Hz
    const overtones = [[1, 1, 4], [2, 0.5, 6], [2.76, 0.35, 9], [5.4, 0.15, 14]]; // times the note, loudness, fading
    notes.forEach(([start, note]) => {
        for (let i = 0; i < rate * 0.9; i++) {
            const time = i / rate;
            const sound = overtones.reduce((sum, [times, loudness, fading]) => (
                sum + loudness * Math.sin(2 * Math.PI * note * times * time) * Math.exp(-fading * time)
            ), 0);
            const fadeIn = Math.min(1, time / 0.003); // without this it clicks
            samples[(Math.round(start * rate) + i) % samples.length] += sound * fadeIn;
        }
    });
    const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
    return samples.map(value => Math.tanh(3 * value / peak) * 0.95); // louder, without distorting harshly
}

// Two soft falling notes: good news, nothing like the siren
function createChime(rate) {
    const samples = new Float32Array(rate * 1.6);
    [[0, 784], [0.35, 523]].forEach(([start, note]) => {
        for (let i = 0; i < rate * 1.2; i++) {
            const time = i / rate;
            samples[Math.round(start * rate) + i] += 0.4 * Math.sin(2 * Math.PI * note * time)
                * Math.exp(-4 * time) * Math.min(1, time / 0.02);
        }
    });
    return samples;
}

// The address of a WAV file made here: it must play without a connection
function createSound(createSamples) {
    const rate = 32000;
    const samples = createSamples(rate);
    const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
    const text = (offset, value) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
    text(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    text(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    samples.forEach((value, i) => view.setInt16(44 + i * 2, value * 32767, true));
    return URL.createObjectURL(new Blob([view], { type: 'audio/wav' }));
}

function playSiren() {
    siren.muted = false;
    return siren.play().then(() => { soundReady = true; });
}

function silenceSiren() {
    siren.pause();
    siren.currentTime = 0;
}

function playChime() {
    chime.muted = false;
    chime.currentTime = 0;
    chime.play().then(() => { chimeReady = true; }).catch(error => console.error('The chime is blocked until a tap:', error));
}

async function unlockChime() {
    if (chimeReady || !chime.paused) return;
    try {
        chime.muted = true;
        await chime.play();
        chimeReady = true;
        if (chime.muted) chime.pause(); // unless it was needed in the meantime
    } catch (error) {
        console.error('The chime is still blocked:', error);
    }
}

async function unlockSound() {
    unlockChime();
    if (soundReady && !(alarmTimer && siren.paused)) return;
    try {
        if (navigator.audioSession) navigator.audioSession.type = 'playback'; // sound even in silent mode
        if (alarmTimer) {
            await playSiren(); // an alert is waiting and could not be heard until now
        } else {
            siren.muted = true;
            await siren.play();
            soundReady = true;
            if (alarmTimer || isTestingSiren) siren.muted = false; // needed in the meantime
            else silenceSiren();
        }
    } catch (error) {
        if (error.name !== 'AbortError') console.error('Sound is still blocked:', error); // otherwise it was stopped on purpose
    }
    updateSoundHint();
}
['touchend', 'click', 'keydown'].forEach(type => document.addEventListener(type, unlockSound, true));

function updateSoundHint() {
    document.getElementById('soundHint').style.display = currentUser && !soundReady ? 'block' : 'none';
    document.getElementById('alarmHint').style.display = alarmTimer && siren.paused ? 'block' : 'none';
}

function startAlarm() {
    stopAlarm();
    const endsAt = Date.now() + SIREN_LENGTH;
    alarmTimer = setInterval(() => {
        if (Date.now() > endsAt) return stopAlarm();
        if (navigator.vibrate) navigator.vibrate([400, 200, 400]);
    }, 1500);
    playSiren().catch(error => {
        // Answered before it could start: nothing is blocked
        if (error.name !== 'AbortError') console.error('The siren is blocked until a tap:', error);
    }).then(updateSoundHint);
    setTimeout(reportSiren, 1000);
}

function stopAlarm() {
    clearInterval(alarmTimer);
    alarmTimer = null;
    silenceSiren();
    updateSoundHint();
}

const isSirenPlaying = () => !siren.paused && !siren.muted && siren.currentTime > 0;

// Lets the server log show whether people really hear their alerts
function reportSiren() {
    if (!socket || !(alarmTimer || isTestingSiren)) return;
    socket.emit('siren-status', { playing: isSirenPlaying(), visible: !document.hidden, test: isTestingSiren });
}

function testSiren() {
    if (alarmTimer || isTestingSiren) return;
    isTestingSiren = true;
    playSiren().catch(error => console.error('The siren test is blocked:', error));
    setTimeout(() => {
        reportSiren();
        if (isSirenPlaying()) showToast('The siren is playing. Hear nothing? Turn the volume up.', 'success', 5000);
        else showToast('This device is blocking the siren', 'error', 5000);
    }, 1000);
    setTimeout(() => {
        isTestingSiren = false;
        if (!alarmTimer) silenceSiren();
    }, 3000);
}

// ---------- Push notifications ----------
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(error => console.error('Service worker failed:', error));
}

const pushSupported = () => Boolean(phoneApp) || ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
const pushPermission = () => (phoneApp ? applePermission : Notification.permission);

// Tells the user what is left to do before alerts can reach a closed app
function updateNotificationCard() {
    const card = document.getElementById('notificationCard');
    const text = document.getElementById('notificationCardText');
    const button = document.getElementById('enableNotificationsBtn');
    const isIphone = /iPhone|iPad|iPod/.test(navigator.userAgent);
    let message = '';
    let canAsk = false;

    if (pushSupported()) {
        if (pushPermission() === 'denied') {
            message = `Notifications are blocked, so you will miss alerts while the app is closed. Allow them for ${APP_NAME} in your settings.`;
        } else if (pushPermission() === 'default') {
            message = 'Get alerts even when the app is closed or your phone is locked.';
            canAsk = true;
        } else if (phoneApp && applePushFails) {
            message = `This app cannot get alerts while it is closed yet. Keep the ${APP_NAME} icon you added from Safari too, with its notifications on.`;
        }
    } else if (isIphone && !navigator.standalone) {
        message = `To get alerts when your iPhone is locked: tap Share, then Add to Home Screen. Open ${APP_NAME} from there and log in.`;
    } else {
        message = 'This browser cannot show notifications. Keep the app open to receive alerts.';
    }

    text.textContent = message;
    button.style.display = canAsk ? '' : 'none';
    card.style.display = message ? 'block' : 'none';
}

async function enableNotifications() {
    try {
        await (phoneApp ? askApplePermission() : Notification.requestPermission()); // must come directly from the tap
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
    if (phoneApp) return subscribeToApple();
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

// Someone who came to help cannot find us
function ringPhone() {
    if (alarmTimer || isTestingSiren) return;
    isTestingSiren = true;
    playSiren().catch(error => console.error('Ringing is blocked:', error));
    if (navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400]);
    setTimeout(() => {
        isTestingSiren = false;
        if (!alarmTimer) silenceSiren();
    }, 8000);
}
