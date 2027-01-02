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
const END_REASONS = {
    safe: 'the caller is safe',
    'emergency-services': 'the emergency services are there',
    'false-alarm': 'it was a false alarm',
    other: 'another reason'
};
const EVENTS = {
    sent: (e, name) => `${name} sent the SOS. ${e.count} alerted`,
    widened: e => `Nobody was coming: ${e.count} more alerted further away`,
    woken: e => `Nobody else was coming: ${e.count} woken in their sleep time`,
    coming: e => `${e.name} is coming`,
    located: (e, name) => `The position of ${name} was corrected`,
    withdrew: e => `${e.name} can no longer come`,
    removed: e => `${e.name} was taken out of this alert, after a report or a block`,
    nearby: e => `${e.name} is nearby`,
    'says-arrived': e => `${e.name} says they have arrived, not confirmed by location (${e.distance === 'Unknown' ? 'distance unknown' : `${e.distance} away`})`,
    arrived: (e, name) => `${e.name} has arrived${{ location: ', confirmed by location', caller: `, confirmed by ${name}` }[e.by] || ''}`,
    asked: (e, name) => `${name} was asked whether they still need help`,
    unanswered: (e, name) => `${name} did not answer`,
    'still-needs-help': (e, name) => `${name} still needs help`,
    'wants-more': (e, name) => `${name} asked for more helpers`,
    'ended-by-helper': e => `${e.name} ended the alert`,
    'ended-by-team': e => `${e.by} ended the alert: ${END_REASONS[e.why]}${e.text ? `. ${e.text}` : ''}`,
    handling: e => `${e.by} is handling this`,
    'not-handling': e => `${e.by} stopped handling this`,
    'not-a-test': e => `${e.by} said this is not a test: ${e.count} asked`,
    'team-asked': e => `${e.by} alerted helpers within ${e.radiusKm} km: ${e.count} asked`,
    note: e => `📝 ${e.by}: ${e.text}`,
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
let myPhone = null;
const numbers = new Map(); // helper id -> the number we asked for, while their alert is open
const drafts = new Map(); // alertId -> a note that was not saved yet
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
    } catch (error) {
        logProblem('no answer', { request: `${method} ${route.split('?')[0]}`, error: error.message });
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
    drafts.clear();
    numbers.clear();
    clearActions();
    closeStatistics();
    closeTestMode();
    closeReports();
    $('actions').hidden = true;
    [$('alerts'), $('recent'), $('summary'), $('history'), $('logEntries')].forEach(element => element.replaceChildren());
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
    const active = new Set(overview.alerts.map(a => a.alertId));
    seen.forEach((_, alertId) => { if (!active.has(alertId)) seen.delete(alertId); }); // sounds again when reopened
    overview.alerts.forEach(({ alertId, situation, handler }) => {
        const before = seen.get(alertId);
        const isWorse = before?.situation !== situation && ['nobody', 'silent'].includes(situation);
        const isWaiting = situation === 'nobody' && !handler?.isHere && before && Date.now() - before.soundedAt >= REMIND_AFTER * 1000;
        if (!before) closeStatistics(); // a new alert must be seen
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
    if (alert.closest) {
        const { name, distance, status, isNear, saysArrived } = alert.closest;
        const icon = status === 'arrived' ? '✅' : saysArrived ? '❔' : isNear ? '📍' : '🚗';
        card.append(make('span', 'closest', `${icon} ${name}: ${distance} away`));
    }
    if (alert.isTest) card.append(make('span', 'handler', '🧪 Test: only testers are alerted'));
    if (alert.handler) card.append(make('span', 'handler', describeHandler(alert.handler)));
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
    document.title = `${alone ? `(${alone}) ` : ''}${APP_NAME} Emergency Center`;
}

function describeHandler({ phone, name, isHere }) {
    if (phone === myPhone) return '👤 You are handling this';
    return `👤 ${name} is handling this${isHere ? '' : ', but is not connected'}`;
}

function clearActions() {
    [$('note'), $('why'), $('endText')].forEach(field => { field.value = ''; });
    $('radius').value = '3';
    $('ending').open = false;
    $('result').textContent = '';
}

// A note that is being written stays with its own alert
function switchTo(alertId) {
    if (openId) drafts.set(openId, $('note').value);
    clearActions();
    $('actions').hidden = true;
    $('history').replaceChildren();
    numbers.clear();
    openId = alertId;
    $('note').value = drafts.get(alertId) || '';
}

function openAlert(alertId) {
    if (alertId !== openId) switchTo(alertId);
    details = null;
    socket?.emit('open-alert', { alertId });
    const alert = [...overview.alerts, ...overview.recent].find(a => a.alertId === alertId);
    $('details').hidden = false;
    $('summary').replaceChildren(make('p', 'muted', 'Loading…'));
    drawLists();
    map.invalidateSize();
    if (alert) map.setView(alert.location, Math.max(map.getZoom(), 14));
}

function closeAlert() {
    switchTo(null);
    details = null;
    socket?.emit('close-alert');
    $('details').hidden = true;
    $('summary').replaceChildren();
    drawLists();
    map.invalidateSize();
}

function makeCall(phone, text, className) {
    const link = make('a', className, text);
    link.href = `tel:${phone}`;
    return link;
}

const describeClock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const ANSWERS = {
    withdrew: () => '↩️ Was coming, but can no longer come',
    seen: at => `👁️ Saw it at ${at}, no answer yet`,
    alerted: at => `🔔 Alerted at ${at}, has not opened it yet`,
    declined: at => `❌ Can't help, answered at ${at}`
};

// Someone who was alerted and is not helping
function makeAsked({ id, name, answer, at, distance, pausedUntil, isAsleep, isWoken }) {
    const item = make('li');
    item.dataset.id = id;
    item.append(make('strong', '', name), make('div', 'muted', ANSWERS[answer](at && describeClock(at))), make('div', 'muted', distance));
    if (isAsleep) item.append(make('div', 'muted', isWoken ? '🌙 Sleep time: was woken for this' : '🌙 Sleep time'));
    if (pausedUntil) {
        const time = new Date(pausedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        item.append(make('div', '', `⏸️ Gets no alerts until ${time}`));
    }
    if (!id) return item; // they deleted their account
    const pause = make('button', 'small', pausedUntil ? 'Alert them again' : 'Pause alerts for 8 hours');
    pause.onclick = () => act('pause-helper', { helperId: id, isOn: !pausedUntil }, () => '');
    if (numbers.has(id)) {
        item.append(makeCall(numbers.get(id), `📞 ${numbers.get(id)}`), make('br'), pause);
        return item;
    }
    const show = make('button', 'small', 'Show number');
    show.onclick = async () => {
        const { success, isOpen, phone } = await act('show-number', { helperId: id }, () => '');
        if (!success || !isOpen) return;
        numbers.set(id, phone);
        drawDetails();
    };
    item.append(show, ' ', pause);
    return item;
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
        const hasArrived = r.status === 'arrived';
        let [stage, label] = ['coming', '🚗 On the way'];
        if (hasArrived) [stage, label] = ['arrived', '✅ ARRIVED'];
        else if (r.saysArrived) [stage, label] = ['claimed', '❔ Says they arrived, NOT CONFIRMED by location'];
        else if (r.isNear) [stage, label] = ['near', '📍 NEARBY'];
        const item = make('li', `helper ${stage}`);
        const distance = r.distance === 'Unknown' ? 'Distance unknown' : `${r.distance} from ${alert.senderName}`;
        const eta = hasArrived || r.saysArrived ? '' : `ETA ${r.eta}, `;
        item.append(make('strong', '', r.name), make('div', 'state', label), make('div', 'distance', distance),
            make('div', 'muted', `${eta}updated ${describeAge(r.secondsAgo, detailsAt)}`));
        if (r.phone) item.append(makeCall(r.phone, `📞 ${r.phone}`)); // not after they deleted their account
        helpers.append(item);
    });
    alert.asked.forEach(person => helpers.append(makeAsked(person)));
    const timeline = make('ul');
    alert.timeline.forEach(entry => {
        const item = make('li');
        const text = EVENTS[entry.type]?.(entry, alert.senderName) || entry.type;
        item.append(make('span', 'muted', `${describeClock(entry.at)} `), text);
        timeline.append(item);
    });

    $('summary').replaceChildren(
        close,
        make('div', `situation ${alert.situation}`, SITUATIONS[alert.situation]),
        make('h2', 'name', alert.senderName),
        make('div', '', `${describeType(alert)}, ${describeAge(alert.secondsAgo, detailsAt)}`),
        alert.senderPhone ? makeCall(alert.senderPhone, `📞 Call ${alert.senderPhone}`, 'call') : '',
        make('p', '', alert.description || 'No description'),
        make('div', '', alert.location.address),
        ...(alert.location.isOld ? [make('p', 'old-position', '⚠️ This position is older and may be wrong. Call to check.')] : []), map
    );
    drawActions(alert);
    $('history').replaceChildren(
        make('h2', '', `Helpers (${alert.notified} alerted within ${alert.radiusKm} km)`),
        helpers.children.length ? helpers : make('p', 'muted', 'Nobody'),
        make('h2', '', 'What happened'),
        alert.timeline.length ? timeline : make('p', 'muted', 'Not recorded for this older alert')
    );
}

function drawActions({ situation, handler, isTest }) {
    $('notATest').hidden = !isTest;
    const isMine = handler?.phone === myPhone;
    $('actions').hidden = false;
    $('activeActions').hidden = $('ending').hidden = situation === 'ended';
    $('handler').textContent = handler ? describeHandler(handler) : 'Nobody in the center is handling this yet';
    $('handle').textContent = isMine ? 'Stop handling this' : handler ? 'Take over' : "I'm handling this";
    $('handle').className = handler ? '' : 'primary';
}

// Asks the server to do something with the open alert. Resolves with its answer.
async function act(action, data, describe) {
    const alertId = openId;
    $('result').textContent = 'One moment…';
    const fields = $('actions').querySelectorAll('button');
    fields.forEach(button => { button.disabled = true; });
    let answer;
    try {
        answer = await socket.timeout(8000).emitWithAck(action, { alertId, ...data });
    } catch {
        logProblem('no answer', { request: action, sos: shortId(alertId), connected: socket?.connected });
        answer = { success: false, error: 'No confirmation from the server. Check below whether it worked before you try again.' };
    }
    fields.forEach(button => { button.disabled = false; });
    if (alertId === openId) $('result').textContent = answer.success ? describe(answer) : `⚠️ ${answer.error}`;
    return { ...answer, isOpen: alertId === openId, alertId };
}

$('handle').onclick = () => {
    const current = details?.handler?.phone || null;
    const isHandling = current !== myPhone;
    act('handle', { isHandling, instead: current }, () => '');
};
$('notATest').onclick = () => {
    if (confirm('Alert everyone nearby, not only the testers?')) act('not-a-test', {}, ({ count }) => `Not a test any more. ${count} asked.`);
};
$('askForm').onsubmit = event => {
    event.preventDefault();
    act('ask-more', { radiusKm: Number($('radius').value) }, ({ count }) => (
        count === 0 ? '⚠️ There is nobody else to alert within this distance.' : `${count} ${count === 1 ? 'helper' : 'helpers'} asked.`
    ));
};
$('noteForm').onsubmit = async event => {
    event.preventDefault();
    const { success, isOpen, alertId } = await act('add-note', { text: $('note').value }, () => 'Note saved.');
    if (!success) return;
    if (isOpen) $('note').value = '';
    else drafts.delete(alertId);
};
$('endForm').onsubmit = event => {
    event.preventDefault();
    act('end-alert', { why: $('why').value, text: $('endText').value }, () => 'The alert has ended.');
};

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
    socket.on('connect_error', error => {
        logProblem('cannot connect', { error: error.message });
        if (error.message === 'unauthorized') showLogin();
        else showProblem(true);
    });
    socket.on('disconnect', reason => {
        if (!socket) return; // logged out here
        logEvent('connection lost', { why: reason });
        showProblem(true);
        if (reason === 'io server disconnect') socket.connect(); // tells whether the login ran out
    });
    socket.on('me', ({ phone }) => { myPhone = phone; });
    socket.on('overview', data => {
        overview = data;
        receivedAt = Date.now();
        showProblem(false);
        drawLists();
        drawMap();
        drawTestMode();
        drawReportCount();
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
