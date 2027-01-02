// Sleep time, and a break from alerts. When to wake whom is decided by the server (server/services/sleep.js).

function loadSleep() {
    const { isOn = true, from = '23:00', to = '07:00', canWake = true } = currentUser.sleep || {};
    document.getElementById('sleepOn').checked = isOn;
    document.getElementById('sleepFrom').value = from;
    document.getElementById('sleepTo').value = to;
    document.getElementById('sleepWake').checked = canWake;
    showSleepDetails();
}

const readSleep = () => ({
    isOn: document.getElementById('sleepOn').checked,
    from: document.getElementById('sleepFrom').value,
    to: document.getElementById('sleepTo').value,
    canWake: document.getElementById('sleepWake').checked
});

function showSleepDetails() {
    document.getElementById('sleepDetails').style.display = document.getElementById('sleepOn').checked ? 'block' : 'none';
}
document.getElementById('sleepOn').addEventListener('change', showSleepDetails);

// Nobody should think they get alerts while they don't
const isPaused = () => currentUser?.pausedUntil > Date.now();
const describePause = () => new Date(currentUser.pausedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function showPause() {
    const isOff = currentUser?.canReceiveAlerts === false && !(currentUser.pausedUntil && !isPaused());
    document.getElementById('noAlertsText').textContent = isPaused()
        ? `🔕 Your alerts are paused until ${describePause()}.` : '🔕 You get no alerts when someone needs help.';
    // Someone who cannot help, or chose not to, needs no reminder
    document.getElementById('noAlertsCard').style.display = isOff && currentUser.mayHelp !== false ? 'flex' : 'none';
    document.getElementById('pauseBtn').textContent = isPaused()
        ? `End the pause (until ${describePause()})` : 'Pause alerts for 8 hours';
}
document.getElementById('pauseBtn').addEventListener('click', async () => {
    const wasPaused = isPaused();
    if (!await saveAccount('settings', { isPaused: !wasPaused })) return;
    document.getElementById('settingsAvailable').checked = currentUser.canReceiveAlerts !== false;
    showToast(isPaused() ? `No alerts until ${describePause()}` : 'The pause is over', 'success', 5000);
});
document.getElementById('noAlertsEnd').addEventListener('click', async () => {
    if (await saveAccount('settings', { canReceiveAlerts: true })) showToast('You get alerts again', 'success');
});
// A pause ends by itself. The server knows whether we get alerts after it.
setInterval(async () => {
    if (!currentUser?.pausedUntil || isPaused() || !socket?.connected) return;
    await registerWithServer();
    document.getElementById('settingsAvailable').checked = currentUser?.canReceiveAlerts !== false;
}, 10000);
