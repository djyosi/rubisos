// Live Alerts: the list of active emergencies

// Global variables (add to existing globals)
let currentLiveFilter = 'all';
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

// Load ALL active alerts (not filtered by location)
async function loadLiveAlerts() {
    try {
        // Get ALL alerts from the system
        const data = await api('/api/alerts/all-active');
        if (!data.success) throw new Error(data.error);
        
        activeLiveAlerts = data.alerts || [];
        
        // Update counts
        const activeCount = activeLiveAlerts.filter(a => a.status === 'active').length;
        document.getElementById('liveActiveCount').textContent = activeCount;
        document.getElementById('liveTotalCount').textContent = activeLiveAlerts.length;
        
        renderLiveAlerts();
    } catch (error) {
        console.error('Failed to load live alerts:', error);
        document.getElementById('liveAlertsList').innerHTML = `
            <div class="stat-card" style="text-align: center; padding: 40px;">
                <p style="color: #ff4444;">Failed to load alerts</p>
                <button class="btn btn-secondary" onclick="loadLiveAlerts()" style="margin-top: 10px;">Retry</button>
            </div>
        `;
    }
}

function filterLiveAlerts(filter) {
    currentLiveFilter = filter;
    renderLiveAlerts();
}

// An alert is over: do not offer it any longer
function forgetIncident(alertId) {
    activeLiveAlerts = activeLiveAlerts.filter(a => a.alertId !== alertId);
    renderLiveAlerts();
    const isOpen = document.getElementById('incomingAlertModal').classList.contains('active');
    if (isOpen && incomingAlertData?.alertId === alertId) {
        closeModal('incomingAlertModal');
        if (incomingAlertData.isReview) showToast('This alert is over', '', 5000);
    }
}

function renderLiveAlerts() {
    const container = document.getElementById('liveAlertsList');
    
    let filtered = activeLiveAlerts;
    
    if (currentLiveFilter === 'active') {
        filtered = activeLiveAlerts.filter(a => a.status === 'active');
    } else if (currentLiveFilter === 'my-responses') {
        filtered = activeLiveAlerts.filter(a => myResponses.has(a.alertId));
    }
    
    if (filtered.length === 0) {
        container.innerHTML = `
            <div class="stat-card" style="text-align: center; padding: 40px;">
                <div style="font-size: 48px; margin-bottom: 10px;">✅</div>
                <p style="color: #888;">No ${currentLiveFilter === 'my-responses' ? 'responses' : 'alerts'}</p>
            </div>
        `;
        return;
    }
    
    container.innerHTML = filtered.map(alert => {
        const timeAgo = getTimeAgo(new Date(alert.createdAt));
        const isActive = alert.status === 'active';
        const statusColor = isActive ? '#ff4444' : '#44ff44';
        const { icon: typeIcon, label: typeLabel } = typeInfo(alert.type);
        
        const hasResponded = myResponses.has(alert.alertId);
        const myResponse = hasResponded ? myResponses.get(alert.alertId) : null;
        
        return `
            <div class="stat-card" style="margin-bottom: 15px; text-align: left; border-left: 4px solid ${statusColor}; cursor: pointer;"
                 onclick="openLiveAlert('${alert.alertId}')">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
                    <span style="font-weight: 600; font-size: 18px;">${typeIcon} ${typeLabel}</span>
                    <span style="color: ${statusColor}; font-weight: 600; font-size: 12px;">
                        ${isActive ? '🔴 ACTIVE' : '✅ RESOLVED'}
                    </span>
                </div>
                
                <div style="display: flex; justify-content: space-between; margin-bottom: 8px;">
                    <span style="color: #888;">From:</span>
                    <span>${escapeHtml(alert.senderName)}</span>
                </div>
                
                <div style="display: flex; justify-content: space-between; margin-bottom: 8px;">
                    <span style="color: #888;">When:</span>
                    <span>${timeAgo}</span>
                </div>
                
                <div style="display: flex; justify-content: space-between; margin-bottom: 8px;">
                    <span style="color: #888;">Location:</span>
                    <span style="text-align: right; max-width: 60%;">${escapeHtml(alert.location?.address || 'Unknown')}</span>
                </div>
                
                <div style="display: flex; justify-content: space-between; margin-bottom: 10px;">
                    <span style="color: #888;">Responders:</span>
                    <span style="color: #44ff44;">${alert.responderCount || 0} attending</span>
                </div>
                
                ${hasResponded ? `
                    <div style="padding: 8px 12px; background: ${myResponse !== 'decline' ? '#44ff4422' : '#ff444422'}; 
                                border-radius: 8px; margin-top: 10px;">
                        <span style="color: ${myResponse !== 'decline' ? '#44ff44' : '#ff4444'}; font-weight: 600;">
                            ${myResponse === 'arrived' ? '📍 You have arrived' : myResponse === 'attending' ? '✅ You are attending' : '❌ You declined'}
                        </span>
                    </div>
                ` : ''}
                
                <p style="color: #888; font-size: 12px; margin-top: 10px; text-align: center;">
                    ${alert.isMine ? 'This is your alert' : 'Tap for details'} →
                </p>
            </div>
        `;
    }).join('');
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
