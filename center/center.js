// The emergency center's screen. Names and descriptions come from users: always shown as text, never as HTML.
let REMIND_AFTER = 60; // seconds until an alert nobody is coming to sounds again
const STALE_AFTER = 25; // seconds without a word from the server
const SITUATIONS = {
    nobody: '🔴 NOBODY IS COMING',
    silent: '🟠 CALLER IS NOT ANSWERING',
    coming: '🔵 Help is coming',
    arrived: '🟢 Helper has arrived',
    ended: 'Ended'
};
const EVENTS = {
    sent: (e, name) => `${name} sent the SOS. ${e.count} alerted`,
    widened: e => `Nobody was coming: ${e.count} more alerted further away`,
    coming: e => `${e.name} is coming`,
    located: (e, name) => `The position of ${name} was corrected`,
    withdrew: e => `${e.name} can no longer come`,
    arrived: e => `${e.name} has arrived`,
    asked: (e, name) => `${name} was asked whether they still need help`,
    unanswered: (e, name) => `${name} did not answer`,
    'still-needs-help': (e, name) => `${name} still needs help`,
    'wants-more': (e, name) => `${name} asked for more helpers`,
    'ended-by-helper': e => `${e.name} ended the alert`,
    reopened: (e, name) => `${name} still needs help and reopened the alert`,
    confirmed: (e, name) => `${name} confirmed that it is over`,
    safe: (e, name) => `${name} says they are safe`,
    'false-alarm': (e, name) => `${name} says it was a false alarm`
};

const $ = (id) => document.getElementById(id);
const TOKEN = 'rubisos_center_token'; // gone when the tab is closed
let socket = null;
let overview = null;
let details = null;
let openId = null;
let receivedAt = 0;
let detailsAt = 0;

function make(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
}

function describeAge(secondsAgo, since) {
    const seconds = secondsAgo + Math.round((Date.now() - since) / 1000);
    if (seconds < 60) return `${seconds} s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
    return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min ago`;
}
const describeType = ({ type }) => `${(ALERT_TYPES[type] || ALERT_TYPES.other).icon} ${(ALERT_TYPES[type] || ALERT_TYPES.other).label}`;

// ---- Login ----

async function call(method, route, body) {
    try {
        const response = await fetch(route, {
            method,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionStorage.getItem(TOKEN)}` },
            body: body && JSON.stringify(body)
        });
        return await response.json();
    } catch {
        return { success: false, error: 'No connection. Please try again.' };
    }
}
const readPhone = () => $('phone').value.replace(/[^\d+]/g, '');

async function requestCode(via) {
    $('message').textContent = 'One moment…';
    const { success, error, whatsapp, canText } = await call('POST', '/api/auth/request-code', { phone: readPhone(), via });
    $('whatsapp').hidden = !whatsapp;
    $('textInstead').hidden = !canText;
    if (whatsapp) $('whatsappLink').href = whatsapp.url;
    if (!success) $('message').textContent = error;
    else $('message').textContent = whatsapp ? '' : 'The code is on its way.';
}
$('requestCode').onclick = () => requestCode();
$('textInstead').onclick = () => requestCode('sms');

$('loginForm').onsubmit = async event => {
    event.preventDefault();
    turnSoundOn();
    const { success, token, error } = await call('POST', '/api/center/login', {
        phone: readPhone(), code: $('code').value.trim(), password: $('password').value
    });
    $('message').textContent = success ? '' : error;
    $('code').value = '';
    if (!success) return;
    $('password').value = '';
    sessionStorage.setItem(TOKEN, token);
    openDesk();
};

function showLogin() {
    sessionStorage.removeItem(TOKEN);
    socket?.disconnect();
    socket = null;
    // Nothing about anyone stays on the screen
    overview = details = openId = null;
    seen.clear();
    [$('alerts'), $('recent'), $('details'), $('logEntries')].forEach(element => element.replaceChildren());
    $('log').close();
    $('desk').hidden = true;
    $('loginForm').hidden = false;
}

$('logout').onclick = async () => {
    const { success, error } = await call('POST', '/api/center/logout');
    if (!success && sessionStorage.getItem(TOKEN)) alert(`${error} You may still be logged in on the server.`);
    showLogin();
};

// ---- Sound ----

let audio = null;
let soundsPlayed = 0;
const seen = new Map(); // alertId -> { situation, soundedAt }

function turnSoundOn() {
    audio = audio || new AudioContext();
    audio.onstatechange = showSound;
    audio.resume().then(showSound);
}
function showSound() { $('sound').hidden = audio?.state === 'running'; }
$('sound').onclick = turnSoundOn;

function playSound() {
    if (audio?.state !== 'running') return;
    soundsPlayed += 1;
    [0, 0.25, 0.5, 0.75].forEach((delay, i) => {
        const tone = audio.createOscillator();
        const volume = audio.createGain();
        const start = audio.currentTime + delay;
        tone.frequency.value = i % 2 ? 660 : 880;
        volume.gain.setValueAtTime(0.4, start);
        volume.gain.exponentialRampToValueAtTime(0.001, start + 0.24);
        tone.connect(volume).connect(audio.destination);
        tone.start(start);
        tone.stop(start + 0.25);
    });
}

// Sounds for a new alert, when one gets worse, and again while nobody is coming
function checkSound() {
    if (!overview) return;
    let isNeeded = false;
    overview.alerts.forEach(({ alertId, situation }) => {
        const before = seen.get(alertId);
        const isWorse = before?.situation !== situation && ['nobody', 'silent'].includes(situation);
        const isWaiting = situation === 'nobody' && before && Date.now() - before.soundedAt >= REMIND_AFTER * 1000;
        const sounds = !before || isWorse || isWaiting;
        isNeeded = isNeeded || sounds;
        seen.set(alertId, { situation, soundedAt: sounds ? Date.now() : before.soundedAt });
    });
    if (isNeeded) playSound();
}

// ---- Map ----

let map = null;
let helperLayer = null;
const pins = new Map(); // alertId -> marker
let shownArea = null;

function createMap() {
    map = L.map('map', { preferCanvas: true }).setView([30, 10], 2);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
    helperLayer = L.layerGroup().addTo(map);
}

function drawMap() {
    helperLayer.clearLayers();
    overview.helpers.forEach(helper => {
        const color = helper.name ? '#1668d8' : helper.isOnline ? '#138a4c' : '#6b7285';
        L.circleMarker([helper.lat, helper.lng], { radius: helper.name ? 9 : 6, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 })
            .bindTooltip(() => make('span', '', `${helper.name || 'Helper'}, ${helper.isOnline ? 'app open' : 'app closed'}, `
                + `seen here ${describeAge(helper.secondsAgo, receivedAt)}`))
            .addTo(helperLayer);
    });

    const active = new Set(overview.alerts.map(a => a.alertId));
    pins.forEach((pin, alertId) => { if (!active.has(alertId)) { pin.remove(); pins.delete(alertId); } });
    overview.alerts.forEach(alert => {
        const { alertId, situation, location } = alert;
        let pin = pins.get(alertId);
        if (!pin) {
            pin = L.marker(location, { zIndexOffset: 1000, keyboard: false }).on('click', () => openAlert(alertId)).addTo(map);
            pins.set(alertId, pin);
        }
        if (pin.situation !== situation) {
            pin.situation = situation;
            pin.setIcon(L.divIcon({
                className: situation, iconSize: [38, 38],
                html: make('div', 'pin', (ALERT_TYPES[alert.type] || ALERT_TYPES.other).icon)
            }));
        }
        pin.getElement().dataset.id = alertId;
    });

    // Moves only when alerts come or go, and never away from the alert someone is looking at
    const area = [...active].sort().join();
    if (area === shownArea || openId) return;
    if (active.size === 0 && shownArea !== null) { shownArea = area; return; }
    shownArea = area;
    const points = (active.size ? overview.alerts.map(a => a.location) : overview.helpers).map(p => [p.lat, p.lng]);
    if (points.length) map.fitBounds(points, { padding: [60, 60], maxZoom: 14 });
}

// ---- Lists and details ----

function makeCard(alert) {
    const card = make('button', `alert ${alert.situation}${alert.alertId === openId ? ' open' : ''}`);
    card.dataset.id = alert.alertId;
    const age = make('span', 'muted', describeAge(alert.secondsAgo, receivedAt));
    card.append(
        make('span', 'situation', SITUATIONS[alert.situation]),
        make('strong', '', `${describeType(alert)}: ${alert.senderName}`),
        make('span', '', alert.location.address), age
    );
    card.onclick = () => openAlert(alert.alertId);
    return card;
}

function drawLists() {
    const focused = document.activeElement?.closest?.('.alert')?.dataset.id;
    const fill = (element, alerts, empty) => (
        element.replaceChildren(...(alerts.length ? alerts.map(makeCard) : [make('p', 'muted', empty)]))
    );
    fill($('alerts'), overview.alerts, 'No active alerts');
    fill($('recent'), overview.recent, 'None');
    if (focused) document.querySelector(`.alert[data-id="${CSS.escape(focused)}"]`)?.focus();

    const online = overview.helpers.filter(h => h.isOnline).length;
    const alone = overview.alerts.filter(a => a.situation === 'nobody').length;
    $('counts').textContent = `${overview.alerts.length} active, ${alone} without help, ${online} helpers with the app open`;
    document.title = `${alone ? `(${alone}) ` : ''}rubiSOS Emergency Center`;
}

function openAlert(alertId) {
    openId = alertId;
    details = null;
    socket?.emit('open-alert', { alertId });
    const alert = [...overview.alerts, ...overview.recent].find(a => a.alertId === alertId);
    $('details').hidden = false;
    $('details').replaceChildren(make('p', 'muted', 'Loading…'));
    drawLists();
    map.invalidateSize();
    if (alert) map.setView(alert.location, Math.max(map.getZoom(), 14));
}

function closeAlert() {
    openId = details = null;
    socket?.emit('close-alert');
    $('details').hidden = true;
    $('details').replaceChildren();
    drawLists();
    map.invalidateSize();
}

function makeCall(phone, text, className) {
    const link = make('a', className, text);
    link.href = `tel:${phone}`;
    return link;
}

function drawDetails() {
    if (!details) return;
    const alert = details;
    const close = make('button', 'close', 'Close');
    close.onclick = closeAlert;
    const map = make('a', '', 'Open in Google Maps');
    map.href = `https://www.google.com/maps/search/?api=1&query=${alert.location.lat},${alert.location.lng}`;
    map.target = '_blank';
    map.rel = 'noopener noreferrer';

    const helpers = make('ul');
    alert.responders.forEach(r => {
        const item = make('li');
        const progress = r.status === 'arrived' ? 'arrived' : `${r.distance} away, ETA ${r.eta}, updated ${describeAge(r.secondsAgo, detailsAt)}`;
        item.append(make('strong', '', r.name), make('div', 'muted', progress), makeCall(r.phone, `📞 ${r.phone}`));
        helpers.append(item);
    });
    const timeline = make('ul');
    alert.timeline.forEach(entry => {
        const item = make('li');
        const text = EVENTS[entry.type]?.(entry, alert.senderName) || entry.type;
        item.append(make('span', 'muted', `${new Date(entry.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} `), text);
        timeline.append(item);
    });

    $('details').replaceChildren(
        close,
        make('div', `situation ${alert.situation}`, SITUATIONS[alert.situation]),
        make('h2', 'name', alert.senderName),
        make('div', '', `${describeType(alert)}, ${describeAge(alert.secondsAgo, detailsAt)}`),
        makeCall(alert.senderPhone, `📞 Call ${alert.senderPhone}`, 'call'),
        make('p', '', alert.description || 'No description'),
        make('div', '', alert.location.address),
        ...(alert.location.isOld ? [make('p', 'old-position', '⚠️ This position is older and may be wrong. Call to check.')] : []), map,
        make('h2', '', `Helpers (${alert.notified} alerted within ${alert.radiusKm} km)`),
        alert.responders.length ? helpers : make('p', 'muted', 'Nobody'),
        make('h2', '', 'What happened'),
        alert.timeline.length ? timeline : make('p', 'muted', 'Not recorded for this older alert')
    );
}

$('showLog').onclick = async () => {
    const { success, entries, error } = await call('GET', '/api/center/log');
    const lines = success ? entries.map(e => (
        `${new Date(e.at).toLocaleString()}: ${e.operator} ${e.action}${e.subject ? ` of ${e.subject}` : ''}`
    )) : [error];
    $('logEntries').replaceChildren(...lines.map(line => make('li', '', line)));
    $('log').showModal();
};

// ---- Live connection ----

function showProblem(isLost) {
    $('problem').textContent = isLost ? '⚠️ NOT LIVE: the connection is lost. New alerts are not shown!' : '';
    $('problem').hidden = !isLost;
}

function openDesk() {
    $('loginForm').hidden = true;
    $('desk').hidden = false;
    $('details').hidden = true;
    if (!map) createMap();
    map.invalidateSize();
    showSound();
    receivedAt = Date.now();

    socket = io('/center', { auth: { token: sessionStorage.getItem(TOKEN) }, forceNew: true, reconnectionDelayMax: 3000 });
    socket.on('connect', () => { if (openId) socket.emit('open-alert', { alertId: openId }); });
    socket.on('connect_error', error => (error.message === 'unauthorized' ? showLogin() : showProblem(true)));
    socket.on('disconnect', reason => {
        if (!socket) return; // logged out here
        showProblem(true);
        if (reason === 'io server disconnect') socket.connect(); // tells whether the login ran out
    });
    socket.on('overview', data => {
        overview = data;
        receivedAt = Date.now();
        showProblem(false);
        drawLists();
        drawMap();
        checkSound();
    });
    socket.on('details', data => {
        if (data.alertId !== openId) return;
        details = data;
        detailsAt = Date.now();
        drawDetails();
    });
}

setInterval(() => {
    if (!socket) return;
    if (Date.now() - receivedAt > STALE_AFTER * 1000) showProblem(true);
    checkSound();
}, 1000);

if (sessionStorage.getItem(TOKEN)) openDesk();
else $('loginForm').hidden = false;
