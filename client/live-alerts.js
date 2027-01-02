// Live Alerts: the list of active emergencies

// Global variables (add to existing globals)
let myResponses = new Map();

// Makes text typed by other people safe to put into HTML
function escapeHtml(text) {
    const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(text ?? '').replace(/[&<>"']/g, character => entities[character]);
}

// Load saved responses from localStorage on init
function loadSavedResponses() {
    const saved = localStorage.getItem('rubisos_responses');
    if (saved) {
        myResponses = new Map(JSON.parse(saved));
    }
}

// Remembers our answer to an alert, on this device
function saveResponse(alertId, response) {
    myResponses.set(alertId, response);
    localStorage.setItem('rubisos_responses', JSON.stringify(Array.from(myResponses.entries())));
    renderLiveAlerts();
}

// Loads the active alerts that we may see
async function loadLiveAlerts() {
    try {
        const data = await api('/api/alerts/all-active');
        if (!data.success) throw new Error(data.error);
        
        activeLiveAlerts = data.alerts || [];
        
        renderLiveAlerts();
    } catch (error) {
        console.error('Failed to load live alerts:', error);
        document.getElementById('liveAlertsList').innerHTML = `
            <div class="stat-card">
                <p class="card-title">Failed to load alerts</p>
                <p style="margin-bottom: 12px;">There may be an emergency that you don't see here.</p>
                <button class="btn btn-primary" onclick="loadLiveAlerts()">Try again</button>
            </div>
        `;
    }
}

// An alert is over: do not offer it any longer
function forgetIncident(alertId) {
    activeLiveAlerts = activeLiveAlerts.filter(a => a.alertId !== alertId);
    clearBadge('liveAlertBadge'); // it said that something is going on
    renderLiveAlerts();
    const isOpen = document.getElementById('incomingAlertModal').classList.contains('active');
    if (incomingAlertData?.alertId !== alertId) return;
    if (isOpen) {
        closeModal('incomingAlertModal');
        if (incomingAlertData.isReview) showToast('This alert is over', '', 5000);
    }
    incomingAlertData = null;
}

const MY_ANSWERS = { arrived: 'You have arrived', attending: 'You are attending', decline: 'You declined' };

function renderLiveAlerts() {
    document.getElementById('liveAlertsList').innerHTML = activeLiveAlerts.map(alert => {
        const { icon, label } = typeInfo(alert.type);
        const answer = alert.isMine ? 'This is your alert' : MY_ANSWERS[myResponses.get(alert.alertId)];
        const count = alert.responderCount || 0;
        return `
            <button class="stat-card" onclick="openLiveAlert('${alert.alertId}')">
                <span class="card-top">
                    <span class="card-title">${icon} ${label}</span>
                    <span class="muted small">${getTimeAgo(new Date(alert.createdAt))}</span>
                </span>
                <span class="break" style="display: block;">${escapeHtml(alert.senderName)}${alert.isMine || alert.distance === 'Unknown' ? '' : `, ${escapeHtml(alert.distance)} away`}</span>
                <span class="break" style="display: block;">${escapeHtml(alert.location?.address || 'Unknown')}</span>
                <span class="muted" style="display: block;">${count === 0 ? 'Nobody is coming yet' : count === 1 ? '1 person is helping' : `${count} people are helping`}</span>
                ${answer ? `<strong style="display: block; margin-top: 6px;">${answer}</strong>` : ''}
            </button>
        `;
    }).join('') || (currentUser?.mayHelp === false
        ? describeEmpty('Only helpers see alerts', 'You can become one in Settings, if you are 18 or older.')
        : describeEmpty('No active alerts near you', 'When someone nearby needs help, you see it here and your phone rings.'));
}

// One alert looks the same everywhere: the request, or the directions once we are helping
function openLiveAlert(alertId) {
    const alert = activeLiveAlerts.find(a => a.alertId === alertId);
    if (!alert) {
        showToast('Alert not found', 'error');
    } else if (alert.isMine) {
        showScreen('screen-home');
    } else if (respondingAlertId === alertId) {
        openJourney();
    } else {
        incomingAlertData = { ...alert, emergencyType: alert.type, address: alert.location.address, isReview: true };
        showIncomingAlert(incomingAlertData);
    }
}
