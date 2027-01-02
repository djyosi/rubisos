// Reports about people, and blocked people. Uses the helpers of center.js once the page has loaded.

function drawReportCount() {
    const count = overview.openReports || 0;
    $('showReports').textContent = count ? `Reports (${count})` : 'Reports';
    $('showReports').classList.toggle('has-news', count > 0);
}

// Does it, says what went wrong, and shows the lists again
async function changeReports(route, body) {
    $('reportsResult').textContent = 'One moment…';
    const { success, error } = await call('POST', route, body);
    if (success) await loadReports();
    $('reportsResult').textContent = success ? 'Done.' : `⚠️ ${error}`;
    return success;
}

function makeReport({ id, at, reason, text, alertId, about, reporter, total }) {
    const item = make('li');
    const buttons = make('div');
    const add = (label, className, onclick) => {
        const button = make('button', className, label);
        button.onclick = onclick;
        buttons.append(button, ' ');
    };
    if (alertId) {
        add('Open the alert', 'small', () => {
            $('reports').close();
            closeStatistics();
            openAlert(alertId);
        });
    }
    add('Close, nothing to do', 'small', () => changeReports('/api/center/reports/close', { reportId: id }));
    add('Block…', 'small danger', () => {
        const why = prompt(`Block ${about}? They can no longer send an SOS or help others.\n\nReason, only for the center:`, REPORT_REASONS[reason]);
        if (why !== null) changeReports('/api/center/block', { reportId: id, why });
    });
    item.append(
        make('strong', '', about), make('p', '', `${REPORT_REASONS[reason]}${text ? `: ${text}` : ''}`),
        make('p', 'muted', `Reported by ${reporter}, ${new Date(at).toLocaleString()}${total > 1 ? `. ${total} reports about this person in all` : ''}`),
        buttons
    );
    return item;
}

function makeBlocked({ id, name, at, why }) {
    const item = make('li');
    const button = make('button', 'small', 'Unblock');
    button.onclick = () => { if (confirm(`Unblock ${name}?`)) changeReports('/api/center/unblock', { personId: id }); };
    item.append(make('strong', '', name), make('p', 'muted', `Blocked ${new Date(at).toLocaleString()}${why ? `: ${why}` : ''}`), button);
    return item;
}

async function loadReports() {
    const { success, error, reports = [], blocked = [] } = await call('GET', '/api/center/reports');
    const fill = (id, items) => $(id).replaceChildren(...(items.length ? items : [make('li', 'muted', success ? 'None' : 'Not loaded')]));
    fill('reportList', reports.map(makeReport));
    fill('blockedList', blocked.map(makeBlocked));
    $('reportsResult').textContent = success ? '' : error;
}

function closeReports() {
    $('reports').close();
    ['reportList', 'blockedList'].forEach(id => $(id).replaceChildren());
    $('blockForm').reset();
    $('reportsResult').textContent = '';
}

document.getElementById('showReports').onclick = () => {
    $('reports').showModal();
    loadReports();
};
document.getElementById('blockForm').onsubmit = async event => {
    event.preventDefault();
    const { success, id, name, error } = await call('POST', '/api/center/block/find', { phone: $('blockPhone').value.replace(/[^\d+]/g, '') });
    if (!success) $('reportsResult').textContent = `⚠️ ${error}`;
    else if (confirm(`Block ${name}? They can no longer send an SOS or help others.`)
        && await changeReports('/api/center/block', { personId: id, why: $('blockWhy').value })) $('blockForm').reset();
};
