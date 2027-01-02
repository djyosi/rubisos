// Who may help, reporting a person, and keeping two people apart. The server decides (server/services/moderation.js).

// ---- Who may help ----

function showAccountState() {
    const { isBlocked, isAdult, isUnderage } = currentUser;
    document.getElementById('screen-home').classList.toggle('is-blocked', Boolean(isBlocked));
    document.getElementById('blockedCard').style.display = isBlocked ? 'block' : 'none';
    // For accounts from before we asked
    const isAsking = isAdult === null && !isUnderage && !isBlocked;
    document.getElementById('ageCard').style.display = isAsking ? 'block' : 'none';
    // One question at a time, so that the SOS button stays in view on a small phone
    document.getElementById('screen-home').classList.toggle('is-asking', isAsking);
}

async function answerAge(isAdult) {
    if (!await saveAccount('settings', { isAdult, ...(isAdult && { canReceiveAlerts: true }) })) return;
    showToast(isAdult ? 'Thank you! Neighbours can now ask you for help' : 'Nobody will ask you for help. You can still send an SOS', 'success', 5000);
}
document.getElementById('ageYes').addEventListener('click', () => answerAge(true));
document.getElementById('ageNo').addEventListener('click', () => answerAge(false));

// Turning this on is also saying that they are an adult
function showHelperAge() {
    document.getElementById('availableText').textContent = currentUser.isAdult ? 'I can help' : 'I can help, and I am 18 or older';
    document.getElementById('settingsAvailable').disabled = Boolean(currentUser.isUnderage || currentUser.isBlocked);
}

// ---- Reporting ----

let pastAlerts = []; // as shown in History

function describeReports({ alertId, people }) {
    const reported = people.filter(person => person.isReported).map(person => escapeHtml(person.name));
    return `
        ${reported.length ? `<p class="break" style="margin-top: 6px;">You reported ${reported.join(' and ')}</p>` : ''}
        ${reported.length < people.length ? `<button class="btn btn-plain" style="width: auto; padding-inline: 0;" onclick="openReport('${alertId}')">Report a problem</button>` : ''}
    `;
}

let reportedAlertId = null;
function openReport(alertId) {
    const people = pastAlerts.find(alert => alert.alertId === alertId)?.people.filter(person => !person.isReported) || [];
    if (people.length === 0) return showToast('There is nobody to report here, or you did so already', '', 5000);
    reportedAlertId = alertId;
    document.getElementById('reportForm').reset();
    const fill = (id, options) => document.getElementById(id).replaceChildren(...options.map(([value, text]) => new Option(text, value)));
    const choose = ['', 'Choose…'];
    fill('reportPerson', [...(people.length > 1 ? [choose] : []), ...people.map(({ id, name }) => [id, name])]);
    fill('reportReason', [choose, ...Object.entries(REPORT_REASONS)]);
    openModal('reportModal');
}

document.getElementById('reportForm').addEventListener('submit', async event => {
    event.preventDefault();
    const value = (id) => document.getElementById(id).value;
    const button = document.getElementById('reportSend');
    button.disabled = true;
    try {
        const { success, error, user } = await api('/api/users/reports', {
            method: 'POST',
            body: {
                alertId: reportedAlertId, personId: value('reportPerson'), reason: value('reportReason'), text: value('reportText'),
                isApart: document.getElementById('reportApart').checked
            }
        });
        if (!success) throw new Error(error);
        saveCurrentUser(user);
        closeModal('reportModal');
        showToast('Thank you. The team will look at your report', 'success', 5000);
        loadAlerts();
        loadLiveAlerts();
    } catch (error) {
        console.error('Could not report:', error);
        showToast(`Not sent: ${error.message}`, 'error', 6000);
    } finally {
        button.disabled = false;
    }
});

// From an alert in the list of live alerts
document.getElementById('reportAlertBtn').addEventListener('click', async () => {
    const { alertId } = incomingAlertData;
    await loadAlerts();
    if (!pastAlerts.some(alert => alert.alertId === alertId)) return showToast('This alert cannot be reported right now. Please try again', 'error', 5000);
    closeModal('incomingAlertModal');
    openReport(alertId);
});

// ---- Kept apart ----

function showApart() {
    const people = currentUser.apart || [];
    document.getElementById('apartSection').style.display = people.length ? 'block' : 'none';
    document.getElementById('apartList').replaceChildren(...people.map(({ id, name }) => {
        const row = document.createElement('p');
        row.className = 'told';
        const text = document.createElement('strong');
        text.className = 'break';
        text.textContent = name;
        const undo = document.createElement('button');
        undo.className = 'btn btn-secondary';
        undo.style.cssText = 'width: auto; min-height: 44px; margin: 0;';
        undo.textContent = 'Undo';
        undo.setAttribute('aria-label', `Undo: ${name}`);
        undo.addEventListener('click', async () => {
            try {
                const { success, error, user } = await api(`/api/users/apart/${id}`, { method: 'DELETE' });
                if (!success) throw new Error(error);
                saveCurrentUser(user);
                showApart();
            } catch (error) {
                showToast(`Not done: ${error.message}`, 'error', 6000);
            }
        });
        row.append(text, undo);
        return row;
    }));
}
