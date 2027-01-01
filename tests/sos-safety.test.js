// What happens to an SOS when something goes wrong: an old position, nobody around, no connection.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { io } = require('socket.io-client');
const { startServer, loginThroughUI, comeBack } = require('./helpers');

let server, browser;
let counter = 0;

before(async () => { [server, browser] = await Promise.all([startServer(), chromium.launch()]); });
after(async () => { await browser?.close(); server?.stop(); });

const place = () => 40 + ++counter * 0.2; // away from the other tests
const at = (latitude) => ({ latitude, longitude: -0.1 });

async function login(t, name, latitude, prefix = '+4477007') {
    const phone = `${prefix}${String(++counter).padStart(5, '0')}`;
    const token = await server.signUp(phone, name);
    const context = await browser.newContext({
        viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true,
        ...(latitude !== null && { geolocation: at(latitude), permissions: ['geolocation'] })
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('dialog', dialog => dialog.accept());
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    return Object.assign(page, { phone, token });
}

async function tapSend(page) {
    await page.click('#sosBtn', { force: true });
    await page.click('.alert-type-btn[data-type=medical]');
    await page.click('#sendAlertConfirm');
}
const sent = (page) => page.locator('#activeAlertSection').waitFor();
const notSent = (page, hasText = 'NOT SENT YET') => page.locator('#pendingSOS', { hasText }).waitFor();
async function alertsOf(page) {
    const { data } = await server.request('GET', '/api/alerts/all-active', { token: page.token });
    return data.alerts.filter(a => a.isMine);
}
async function cutConnection(page) {
    await page.context().setOffline(true);
    await page.evaluate(() => socket.io.engine.close());
}
// The phone finds its position only when page.gpsWorks() is called
async function breakGps(page) {
    await page.evaluate(() => {
        const real = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
        window.waiting = [];
        navigator.geolocation.getCurrentPosition = (...args) => waiting.push(args);
        window.repairGps = () => {
            navigator.geolocation.getCurrentPosition = real;
            waiting.splice(0).forEach(args => real(...args));
        };
        locatedAt = Date.now() - 12 * 60 * 1000;
    });
    page.gpsWorks = () => page.evaluate(() => repairGps());
}

// ---- 1. The position ----

test('an SOS carries the position of now, not of when the app was opened', async t => {
    const from = place();
    const sender = await login(t, 'Ann', from);
    await sender.context().setGeolocation(at(from + 0.05));
    await sender.evaluate(() => { locatedAt = Date.now() - 60000; });
    await tapSend(sender);
    await sent(sender);
    assert.equal((await alertsOf(sender))[0].location.lat, from + 0.05);
});

test('when GPS is slow the SOS goes out with the last position, says so, and is corrected later', async t => {
    const from = place();
    const [sender, helper, other] = await Promise.all([login(t, 'Ann', from), login(t, 'Hal', from), login(t, 'Oda', from)]);
    await breakGps(sender);
    await sender.context().setGeolocation(at(from + 0.01));
    await tapSend(sender);
    await sender.locator('#activeAlertSection').waitFor({ timeout: 8000 });
    await helper.locator('#alertLocationNote', { hasText: '12 min' }).waitFor();
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navLocationNote', { hasText: '12 min' }).waitFor();

    await sender.gpsWorks();
    await helper.locator('#toast', { hasText: 'Ann is somewhere else' }).waitFor();
    assert.ok((await helper.getAttribute('#googleLink', 'href')).includes(String(from + 0.01)));
    assert.equal(await helper.locator('#navLocationNote').isVisible(), false);
    assert.equal(await helper.textContent('#navDistance'), '1.1 km');
    await other.locator('#alertDistance', { hasText: '1.1 km' }).waitFor();
    assert.equal(await other.locator('#alertLocationNote').isVisible(), false);
    assert.equal((await alertsOf(sender))[0].location.lat, from + 0.01);
});

test('correcting the position also alerts people who are near the real place', async t => {
    const from = place();
    const [sender, near] = await Promise.all([login(t, 'Ann', from), login(t, 'Nia', from + 0.1)]);
    await breakGps(sender);
    await sender.context().setGeolocation(at(from + 0.1));
    await tapSend(sender);
    await sender.locator('#aloneWarning').waitFor({ timeout: 8000 });
    await sender.gpsWorks();
    await near.locator('#incomingAlertModal.active').waitFor();
    await sender.locator('#aloneWarning', { hasText: 'Nobody is coming yet' }).waitFor(); // instead of: no helpers nearby
});

test('only the caller can correct the position of an alert', async t => {
    const connect = async name => {
        const token = await server.signUp(`+4477007${String(++counter).padStart(5, '0')}`, name);
        const socket = io(server.url, { auth: { token }, forceNew: true });
        t.after(() => socket.disconnect());
        return (event, data) => socket.timeout(3000).emitWithAck(event, data);
    };
    const [caller, stranger] = await Promise.all([connect('Ann'), connect('Eve')]);
    const location = { lat: place(), lng: 1 };
    await Promise.all([caller('register', { location }), stranger('register', { location })]);
    const { alertId } = await caller('send-sos', { type: 'medical', location, locationAge: 700 });
    const moved = { alertId, location: { lat: 1, lng: 1 } };
    assert.equal((await stranger('correct-location', moved)).success, false);
    assert.equal((await caller('correct-location', moved)).success, true);
});

// ---- 2. Nobody around ----

test('when nobody is nearby, the warning and the call button stay, also after a reload', async t => {
    const sender = await login(t, 'Ann', place());
    await tapSend(sender);
    const check = async () => {
        await sender.locator('#aloneWarning', { hasText: 'Call 999' }).waitFor();
        assert.equal(await sender.getAttribute('#callEmergency', 'href'), 'tel:999');
        assert.equal(await sender.locator('#callEmergency').isVisible(), true);
        assert.equal(await sender.locator('#respondersList').isVisible(), false); // nobody to wait for
    };
    await check();
    await sender.waitForTimeout(11000);
    await check();
    await sender.reload();
    await check();
});

test('the warning goes when someone is coming, returns when they drop out, and the call button stays', async t => {
    const from = place();
    const [sender, helper] = await Promise.all([login(t, 'Ann', from), login(t, 'Hal', from)]);
    await tapSend(sender);
    await sent(sender);
    assert.equal(await sender.locator('#callEmergency').isVisible(), true);
    await helper.click('#acceptAlertBtn');
    await sender.locator('#respondersList', { hasText: 'Hal' }).waitFor();
    assert.equal(await sender.locator('#aloneWarning').isVisible(), false);
    assert.equal(await sender.locator('#callEmergency').isVisible(), true);
    await helper.click('#withdrawBtn');
    await sender.locator('#aloneWarning', { hasText: 'Nobody is coming' }).waitFor();
});

test('the call button uses the number of the country of the phone', async t => {
    const page = await login(t, 'Ann', place());
    const numbers = await page.evaluate(() => ['+447700900123', '+12025550123', '+972500000001', '+33612345678'].map(emergencyNumber));
    assert.deepEqual(numbers, ['999', '911', '112', '112']);
});

// ---- 3. An SOS that cannot be sent ----

test('without a connection the SOS is shown as not sent, and goes out once when it is back', async t => {
    const from = place();
    const [sender, helper] = await Promise.all([login(t, 'Ann', from), login(t, 'Hal', from)]);
    await cutConnection(sender);
    await tapSend(sender);
    await notSent(sender);
    assert.equal(await sender.getAttribute('#pendingCall', 'href'), 'tel:999');
    assert.equal(await sender.locator('#sosBtn').isVisible(), false);
    await sender.waitForTimeout(4000);
    await notSent(sender); // it does not disappear like a message at the bottom
    await sender.context().setOffline(false);
    await sender.locator('#activeAlertSection').waitFor({ timeout: 12000 });
    assert.equal(await sender.locator('#pendingSOS').isVisible(), false);
    await helper.locator('#incomingAlertModal.active').waitFor();
    assert.equal((await alertsOf(sender)).length, 1);
});

test('without a location the SOS says what to do, survives a reload, and goes out once there is one', async t => {
    const sender = await login(t, 'Ann', null);
    await tapSend(sender);
    await notSent(sender, 'Turn on location');
    await sender.reload();
    await notSent(sender, 'Turn on location');
    await sender.context().setGeolocation(at(place()));
    await sender.context().grantPermissions(['geolocation']);
    await comeBack(sender);
    await sender.locator('#activeAlertSection').waitFor({ timeout: 12000 });
    assert.equal((await alertsOf(sender)).length, 1);
});

test('when the answer gets lost, sending again does not make a second alert', async t => {
    const sender = await login(t, 'Ann', place());
    await sender.evaluate(() => {
        const real = request;
        let isFirst = true;
        window.request = async (event, data) => {
            const answer = await real(event, data);
            if (event !== 'send-sos' || !isFirst) return answer;
            isFirst = false;
            return null;
        };
    });
    await tapSend(sender);
    await notSent(sender);
    await sender.locator('#pendingSOS').waitFor({ state: 'hidden', timeout: 12000 });
    await sent(sender);
    assert.equal((await alertsOf(sender)).length, 1);
});

test('an SOS that was called off is not sent later', async t => {
    const sender = await login(t, 'Ann', place());
    await cutConnection(sender);
    await tapSend(sender);
    await notSent(sender);
    await sender.click('#pendingCancel');
    await sender.locator('#sosBtn').waitFor();
    await sender.context().setOffline(false);
    await sender.waitForFunction(() => socket.connected, null, { timeout: 12000 });
    await sender.waitForTimeout(3500);
    assert.equal((await alertsOf(sender)).length, 0);
});

test('an SOS that could not be sent long ago asks before it goes out', async t => {
    const sender = await login(t, 'Ann', place());
    const reloadWithOldSOS = async () => {
        await sender.evaluate(() => localStorage.setItem('rubisos_sos', JSON.stringify({
            requestId: crypto.randomUUID(), type: 'fire', description: '', lastTriedAt: Date.now() - 11 * 60 * 1000
        })));
        await sender.reload();
        await notSent(sender, 'Do you still need help?');
    };
    await reloadWithOldSOS();
    await sender.waitForTimeout(3500);
    assert.equal((await alertsOf(sender)).length, 0);
    await sender.click('#pendingSend');
    await sent(sender);
    assert.equal((await alertsOf(sender))[0].type, 'fire');
});

test('when the login has run out, the caller is told that the SOS was not sent', async t => {
    const sender = await login(t, 'Ann', null);
    await tapSend(sender);
    await notSent(sender);
    // The server closes the connection; the app then finds out that the login is gone
    await server.request('POST', '/api/auth/logout', { token: await sender.evaluate(() => localStorage.getItem('rubisos_token')) });
    await sender.locator('#screen-login.active').waitFor();
    await sender.locator('#toast.show', { hasText: 'SOS was NOT sent' }).waitFor();
});
