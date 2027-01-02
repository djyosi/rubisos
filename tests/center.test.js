// The emergency center: approved operators see every alert live. Nobody else sees anything.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { startServer } = require('./helpers');

const OPERATOR = '+447700600001';
// One for each test: a phone may ask for only five codes per hour
const SHIFT = Array.from({ length: 20 }, (_, i) => `+4477006001${String(i).padStart(2, '0')}`);
const nextOperator = () => SHIFT.pop();
const PASSWORD = 'correct horse battery';
const HERE = { lat: 51.5, lng: -0.1 };
let server, browser;
let counter = 0;

before(async () => {
    [server, browser] = await Promise.all([
        startServer({
            OPERATOR_PHONES: `${OPERATOR}, +44 7700 600002, ${SHIFT.join()}`, CENTER_PASSWORD: PASSWORD,
            WIDEN_AFTER_SECONDS: 2, CHECK_AFTER_SECONDS: 4, ANSWER_WITHIN_SECONDS: 3
        }),
        chromium.launch()
    ]);
});
after(async () => { await browser?.close(); server?.stop(); });

async function code(phone, on = server) {
    await on.request('POST', '/api/auth/request-code', { body: { phone } });
    return on.codeFor(phone);
}
const centerLogin = (body, on = server) => on.request('POST', '/api/center/login', { body });
async function operatorToken(phone = nextOperator()) {
    const { data } = await centerLogin({ phone, code: await code(phone), password: PASSWORD });
    return data.token;
}

// A user of the phone app, without a screen
async function connect(t, name, location = HERE) {
    const phone = `+4477009${String(++counter).padStart(5, '0')}`;
    const token = await server.signUp(phone, name);
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const send = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    await send('register', { location });
    return { phone, token, name, send, socket };
}

async function sos(t, sender, data = {}) {
    const { alertId } = await sender.send('send-sos', { type: 'medical', location: HERE, ...data });
    t.after(() => sender.socket.connected && sender.socket.emit('cancel-alert', { alertId, reason: 'safe' }));
    return alertId;
}

// An operator without a screen
async function watch(t, token) {
    const socket = io(`${server.url}/center`, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const got = {};
    socket.onAny((event, data) => { got[event] = data; });
    return {
        socket, got,
        async until(event, matches) {
            for (let i = 0; i < 240; i++) {
                const found = got[event] && matches(got[event]);
                if (found) return found;
                await new Promise(r => setTimeout(r, 50));
            }
            throw new Error(`never matched ${event}: ${JSON.stringify(got[event])?.slice(0, 600)}`);
        }
    };
}
const find = (alertId, matches = () => true) => ({ alerts }) => alerts.find(a => a.alertId === alertId && matches(a));

test('only approved operators with the password and a code get in, and all mistakes look the same', async t => {
    await server.signUp('+447700600099', 'Ordinary User');
    const attempts = [
        { phone: '+447700600099', code: await code('+447700600099'), password: PASSWORD },
        { phone: OPERATOR, code: '000000', password: PASSWORD },
        { phone: OPERATOR, code: await code(OPERATOR), password: 'wrong' },
        { phone: OPERATOR, password: PASSWORD }, { phone: [OPERATOR], code: {}, password: [] }, {}
    ];
    const answers = [];
    for (const body of attempts) answers.push(await centerLogin(body));
    for (const { status, text } of answers) {
        assert.equal(status, 401);
        assert.equal(text, answers[0].text);
    }
    assert.ok(await operatorToken('+447700600002')); // written with spaces in the settings
});

test('an app login does not open the center, and a center login does not open the app', async t => {
    const user = await connect(t, 'Una');
    const token = await operatorToken();
    const refused = given => new Promise((resolve, reject) => {
        const socket = io(`${server.url}/center`, { auth: { token: given }, forceNew: true });
        t.after(() => socket.disconnect());
        socket.on('connect', () => reject(new Error('let in')));
        socket.on('connect_error', error => resolve(error.message));
    });
    assert.equal(await refused(user.token), 'unauthorized');
    assert.equal(await refused(undefined), 'unauthorized');
    assert.equal((await server.request('GET', '/api/center/log', { token: user.token })).status, 401);
    assert.equal((await server.request('GET', '/api/alerts/all-active', { token })).status, 401);
});

test('without its settings, or with a short password, the center is closed', async t => {
    const own = await startServer({ OPERATOR_PHONES: OPERATOR, CENTER_PASSWORD: 'short' });
    t.after(() => own.stop());
    const { status, data } = await centerLogin({ phone: OPERATOR, code: await code(OPERATOR, own), password: 'short' }, own);
    assert.equal(status, 503);
    assert.match(data.error, /not set up/);
});

test('an alert is followed live: nobody coming, coming, arrived, ended, with every moment recorded', async t => {
    const [sender, helper] = await Promise.all([connect(t, 'Ann'), connect(t, 'Hal')]);
    const desk = await watch(t, await operatorToken());
    const alertId = await sos(t, sender, { description: 'Fell down the stairs' });
    const listed = await desk.until('overview', find(alertId, a => a.situation === 'nobody'));
    assert.equal(listed.senderName, 'Ann');
    assert.equal(JSON.stringify(listed).includes(sender.phone), false); // only once the alert is opened

    desk.socket.emit('open-alert', { alertId });
    const details = await desk.until('details', d => d.alertId === alertId && d);
    assert.equal(details.senderPhone, sender.phone);
    assert.equal(details.description, 'Fell down the stairs');

    await helper.send('respond-to-alert', { alertId });
    await desk.until('overview', find(alertId, a => a.situation === 'coming'));
    await desk.until('details', d => d.responders[0]?.phone === helper.phone);
    await helper.send('mark-arrived', { alertId });
    await desk.until('overview', find(alertId, a => a.situation === 'arrived'));
    await sender.send('cancel-alert', { alertId, reason: 'safe' });
    await desk.until('overview', ({ alerts, recent }) => !alerts.some(a => a.alertId === alertId) && recent.some(a => a.alertId === alertId));

    const { timeline } = await desk.until('details', d => d.situation === 'ended' && d);
    assert.deepEqual(timeline.map(e => e.type), ['sent', 'coming', 'arrived', 'safe']);
    assert.equal(timeline[1].name, 'Hal');
    assert.ok(timeline.every((e, i) => Number.isFinite(e.at) && (i === 0 || e.at >= timeline[i - 1].at)));
});

test('the most urgent alert comes first: nobody coming, then a silent caller, then the rest', async t => {
    const [a, b, c, h1, h2] = await Promise.all(['A', 'B', 'C', 'H1', 'H2'].map(name => connect(t, name)));
    const desk = await watch(t, await operatorToken());
    const helped = await sos(t, a);
    await h1.send('respond-to-alert', { alertId: helped });
    const silent = await sos(t, b);
    await h2.send('respond-to-alert', { alertId: silent });
    await desk.until('overview', find(silent, x => x.situation === 'silent')); // nobody answered the question
    await a.send('still-need-help', { alertId: helped });
    const alone = await sos(t, c);
    const mine = [helped, silent, alone];
    await desk.until('overview', ({ alerts }) => (
        alerts.filter(x => mine.includes(x.alertId)).map(x => x.alertId).join() === [alone, silent, helped].join()
    ));
});

test('widening, dropping out and a helper ending the alert are recorded too', async t => {
    const far = { lat: HERE.lat + 1, lng: HERE.lng };
    // Three close by, so that people further away are asked only later
    const [sender, helper] = await Promise.all(['Eve', 'Fay', 'Gil', 'Hod'].map(name => connect(t, name, far)));
    const desk = await watch(t, await operatorToken());
    const alertId = await sos(t, sender, { location: far });
    desk.socket.emit('open-alert', { alertId });
    await desk.until('details', d => d.timeline.some(e => e.type === 'widened'));
    await helper.send('respond-to-alert', { alertId });
    await helper.send('withdraw-response', { alertId });
    await helper.send('respond-to-alert', { alertId });
    await helper.send('mark-arrived', { alertId });
    await helper.send('end-alert', { alertId });
    await sender.send('reopen-alert', { alertId });
    await sender.send('cancel-alert', { alertId });
    const { timeline } = await desk.until('details', d => d.timeline.at(-1).type === 'false-alarm' && d);
    assert.deepEqual(timeline.map(e => e.type).filter(type => !['asked', 'unanswered'].includes(type)),
        ['sent', 'widened', 'coming', 'withdrew', 'coming', 'arrived', 'ended-by-helper', 'reopened', 'false-alarm']);
});

test('helpers on the map have no name until they are helping', async t => {
    const [sender, helper] = await Promise.all([connect(t, 'Gia'), connect(t, 'Secretive')]);
    const desk = await watch(t, await operatorToken());
    const overview = await desk.until('overview', o => o.helpers.length >= 2 && o);
    assert.equal(JSON.stringify(overview.helpers).includes('Secretive'), false);
    assert.equal(JSON.stringify(overview).includes(helper.phone), false);
    assert.ok(overview.helpers.every(h => h.lat === Number(h.lat.toFixed(3)))); // about 100 m: not their front door
    assert.ok(overview.helpers.every(h => Number.isFinite(h.lat) && Number.isFinite(h.secondsAgo) && typeof h.isOnline === 'boolean'));
    const alertId = await sos(t, sender);
    await helper.send('respond-to-alert', { alertId });
    await desk.until('overview', o => o.helpers.some(h => h.name === 'Secretive'));
});

test('it is recorded who logged in and who opened which alert, and logging out ends access', async t => {
    const sender = await connect(t, 'Ivy');
    const operator = nextOperator();
    const token = await operatorToken(operator);
    const desk = await watch(t, token);
    const alertId = await sos(t, sender);
    desk.socket.emit('open-alert', { alertId });
    await desk.until('details', d => d.alertId === alertId);
    const { data } = await server.request('GET', '/api/center/log', { token });
    assert.ok(data.entries.some(e => e.action === 'login' && e.operator === operator));
    assert.ok(data.entries.some(e => e.action === 'opened alert' && e.alertId === alertId && e.operator === operator && e.subject === 'Ivy'));

    const gone = new Promise(resolve => desk.socket.on('disconnect', resolve));
    await server.request('POST', '/api/center/logout', { token });
    await gone;
    assert.equal((await server.request('GET', '/api/center/log', { token })).status, 401);
});

// ---- On screen ----

async function openCenter(t) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    t.after(() => context.close());
    await context.route('**/*tile.openstreetmap.org/**', route => route.fulfill({ status: 204 }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => { page.problem = error; });
    await page.goto(`${server.url}/center`);
    const operator = nextOperator();
    await page.fill('#phone', operator);
    await page.click('#requestCode');
    await page.fill('#code', await server.codeFor(operator));
    await page.fill('#password', PASSWORD);
    await page.click('#login');
    await page.locator('#desk').waitFor();
    return page;
}

test('on screen: a new alert sounds, shows on the map, and its details open', async t => {
    const page = await openCenter(t);
    const [sender, helper] = await Promise.all([connect(t, 'Kim <img src=x onerror=boom()>'), connect(t, 'Lee')]);
    const alertId = await sos(t, sender, { description: 'Help <b>now</b>' });
    const card = page.locator(`#alerts .alert[data-id="${alertId}"]`);
    await card.filter({ hasText: 'NOBODY IS COMING' }).filter({ hasText: 'Medical' }).waitFor();
    await page.waitForFunction(() => soundsPlayed > 0);
    await page.locator(`.leaflet-marker-icon[data-id="${alertId}"]`).waitFor();
    const sounds = await page.evaluate(() => soundsPlayed);
    await card.click();
    await page.locator('#details', { hasText: 'Help <b>now</b>' }).filter({ hasText: 'Kim <img' }).waitFor();
    assert.equal(await page.getAttribute('#details a[href^="tel:"]', 'href'), `tel:${sender.phone}`);

    await helper.send('respond-to-alert', { alertId });
    await card.filter({ hasText: 'Help is coming' }).waitFor();
    await page.locator('#details', { hasText: 'Lee is coming' }).waitFor();

    // It is obvious who is on the way and who has arrived
    const at = metres => ({ location: { lat: alertPlace.lat + metres / 111195, lng: alertPlace.lng, accuracy: 5 } });
    const alertPlace = await page.evaluate(() => details.location);
    await helper.send('update-location', at(1400));
    await page.locator('#history li.coming', { hasText: 'On the way' }).filter({ hasText: '1.4 km from Kim' }).waitFor();
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/helper-coming.png` });
    await helper.send('mark-arrived', { alertId });
    await page.locator('#history li.claimed', { hasText: 'NOT CONFIRMED' }).waitFor();
    await card.filter({ hasText: 'Help is coming' }).waitFor(); // not 'has arrived'
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/helper-claims.png` });
    await card.filter({ hasText: 'Lee: 1.4 km away' }).waitFor();
    await helper.send('update-location', at(20));
    await page.locator('#history li.arrived', { hasText: 'ARRIVED' }).filter({ hasText: '20 m from Kim' }).waitFor();
    await page.locator('#details', { hasText: 'Lee has arrived, confirmed by location' }).waitFor();
    await card.filter({ hasText: 'Helper has arrived' }).waitFor();
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/helper-arrived.png` });

    await sender.send('cancel-alert', { alertId, reason: 'safe' });
    await card.waitFor({ state: 'detached' });
    await page.locator('#details', { hasText: 'says they are safe' }).waitFor();
    assert.ok(sounds >= 1);
    assert.equal(page.problem, undefined);
});

test('on screen: an alert that still has no helper after a minute sounds again', async t => {
    const page = await openCenter(t);
    await page.evaluate(() => { REMIND_AFTER = 1; });
    const alone = { lat: 10, lng: 10 };
    const sender = await connect(t, 'Max', alone);
    await sos(t, sender, { location: alone });
    await page.waitForFunction(() => soundsPlayed >= 2, null, { timeout: 8000 });
});

test('on screen: a lost connection is obvious, and a reload stays logged in and asks to turn the sound on', async t => {
    const page = await openCenter(t);
    // In the middle of changing to a WebSocket, close() waits for the end of that, which never comes offline
    await page.waitForFunction(() => socket.io.engine.transport.name === 'websocket' && !socket.io.engine.upgrading);
    await page.context().setOffline(true);
    await page.evaluate(() => socket.io.engine.close());
    await page.locator('#problem', { hasText: 'NOT LIVE' }).waitFor();
    await page.context().setOffline(false);
    await page.locator('#problem').waitFor({ state: 'hidden', timeout: 10000 });
    await page.reload();
    await page.locator('#desk').waitFor();
    await page.locator('#sound').waitFor(); // browsers keep a page silent until it is clicked
    await page.click('#sound');
    await page.locator('#sound').waitFor({ state: 'hidden' });
    await page.click('#logout');
    await page.locator('#loginForm').waitFor();
    await page.reload();
    await page.locator('#loginForm').waitFor();
});

test('people are told about the center before they register', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto(server.url);
    assert.match(await page.textContent('#registerForm'), /HelpHood team can see your alerts/);
    assert.match(await page.textContent('#registerForm'), /your name, whether you saw the alert[^.]*phone number/);
    assert.match(await page.textContent('#registerForm'), /call the emergency services/i);
});
