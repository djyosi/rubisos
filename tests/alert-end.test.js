// When enough people are helping nobody else is asked, and an alert ends only when a person ends it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

const HERE = { lat: 51.5, lng: -0.1 };
let server, checking, browser;
let counter = 0;

before(async () => {
    const env = { NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}` };
    [server, checking, browser] = await Promise.all([
        startServer(env),
        startServer({ ...env, CHECK_AFTER_SECONDS: 3, ANSWER_WITHIN_SECONDS: 3 }),
        chromium.launch()
    ]);
});
after(async () => {
    await browser?.close();
    server?.stop();
    checking?.stop();
});

// Every test happens somewhere else, so that its helpers are not alerted by the others
const place = () => ({ lat: HERE.lat + ++counter * 0.2 % 30, lng: HERE.lng });
const newPhone = () => `+4477006${String(++counter).padStart(5, '0')}`;

// A user without a screen: remembers every event it receives
async function connect(t, name, location, on = server) {
    const phone = newPhone();
    const token = await on.signUp(phone, name);
    const socket = io(on.url, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const events = [];
    socket.onAny((event, data) => events.push({ event, data }));
    const send = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    const user = {
        phone, token, name, send,
        got: event => events.filter(e => e.event === event).map(e => e.data),
        async waitFor(event, matches = () => true) {
            for (let i = 0; i < 200; i++) {
                const found = user.got(event).find(matches);
                if (found) return found;
                await new Promise(r => setTimeout(r, 50));
            }
            throw new Error(`${name} never received ${event}`);
        },
        register: () => send('register', { location })
    };
    user.registered = await user.register();
    return user;
}

async function emergency(t, helperCount, on = server) {
    const location = place();
    const names = Array.from({ length: helperCount }, (_, i) => `Helper${i + 1}`);
    const helpers = await Promise.all(names.map(name => connect(t, name, location, on)));
    const sender = await connect(t, 'Ann', location, on);
    const { alertId } = await sender.send('send-sos', { type: 'medical', location });
    return { sender, helpers, alertId, location };
}
const come = (alertId, ...helpers) => Promise.all(helpers.map(h => h.send('respond-to-alert', { alertId })));

test('a third helper is enough: the others are told, and can no longer join', async t => {
    const { sender, helpers, alertId } = await emergency(t, 4);
    const [a, b, c, d] = helpers;
    await come(alertId, a, b);
    assert.equal(d.got('alert-enough').length, 0);
    assert.equal((await c.send('respond-to-alert', { alertId })).success, true);
    await d.waitFor('alert-enough', e => e.alertId === alertId);
    assert.equal(a.got('alert-enough').length, 0);

    const [refused] = await come(alertId, d);
    assert.equal(refused.success, false);
    assert.match(refused.error, /enough people/i);
    assert.equal((await d.register()).pendingAlert, null);
    assert.equal((await a.send('respond-to-alert', { alertId })).success, true); // already helping
    assert.equal((await sender.register()).activeAlert.canAskMore, true);
});

test('nobody new is asked once there are enough helpers', async t => {
    const { helpers, alertId, location } = await emergency(t, 3);
    await come(alertId, ...helpers);
    const late = await connect(t, 'Late', location);
    assert.equal(late.registered.pendingAlert, null);
    assert.equal((await late.send('respond-to-alert', { alertId })).success, false);
});

test('when all helpers drop out, those told there was enough help are asked again', async t => {
    const { helpers, alertId } = await emergency(t, 4);
    const [a, b, c, d] = helpers;
    await come(alertId, a, b, c);
    await a.send('withdraw-response', { alertId });
    await b.send('withdraw-response', { alertId });
    assert.equal(d.got('incoming-alert').length, 1);
    await c.send('withdraw-response', { alertId });
    await d.waitFor('incoming-alert', () => d.got('incoming-alert').length === 2);
    assert.equal(a.got('incoming-alert').length, 1);
    assert.equal((await come(alertId, d))[0].success, true);
});

test('after the first arrival nobody new joins, until the caller asks for more help', async t => {
    const { sender, helpers: [a, b], alertId } = await emergency(t, 2);
    await come(alertId, a);
    await a.send('mark-arrived', { alertId });
    await b.waitFor('alert-enough');
    await sender.waitFor('alert-state', s => s.question === 'arrived' && s.canAskMore);
    assert.equal((await come(alertId, b))[0].success, false);

    const more = await sender.send('still-need-help', { alertId, more: true });
    assert.equal(more.success, true);
    assert.equal(more.helpersNotified, 1);
    await b.waitFor('incoming-alert', () => b.got('incoming-alert').length === 2);
    assert.equal((await come(alertId, b))[0].success, true);
    const { activeAlert } = await sender.register();
    assert.equal(activeAlert.question, null);
    assert.equal(activeAlert.responders.length, 2);
});

test('only the caller can ask for more help', async t => {
    const { helpers: [a], alertId } = await emergency(t, 1);
    assert.equal((await a.send('still-need-help', { alertId, more: true })).success, false);
    assert.equal((await a.send('reopen-alert', { alertId })).success, false);
});

test('"I\'m safe now" ends the alert for everyone', async t => {
    const { sender, helpers: [a, b], alertId } = await emergency(t, 2);
    await come(alertId, a);
    assert.equal((await sender.send('cancel-alert', { alertId, reason: 'safe' })).success, true);
    await a.waitFor('alert-over', e => e.title === 'Ann is safe');
    await b.waitFor('alert-cancelled');
    assert.equal(b.got('alert-over').length, 0); // never said they would come
    assert.equal((await a.register()).journey, null);
    assert.equal((await sender.register()).activeAlert, null);
    assert.equal((await a.send('mark-arrived', { alertId })).success, false);
});

test('only a helper who has arrived can end the alert, and the caller can reopen it', async t => {
    const { sender, helpers: [a, b], alertId } = await emergency(t, 2);
    assert.equal((await a.send('end-alert', { alertId })).success, false);
    await come(alertId, a);
    assert.equal((await a.send('end-alert', { alertId })).success, false);
    await a.send('mark-arrived', { alertId });
    assert.equal((await b.send('end-alert', { alertId })).success, false);
    assert.equal((await a.send('end-alert', { alertId })).success, true);
    const state = await sender.waitFor('alert-state', s => s.question === 'ended');
    assert.equal(state.endedBy, 'Helper1');
    assert.equal((await a.register()).journey, null);
    assert.equal((await sender.register()).activeAlert.question, 'ended'); // also when the app was closed

    assert.equal((await sender.send('reopen-alert', { alertId })).success, true);
    await a.waitFor('alert-reopened', e => e.journey.alertId === alertId);
    await b.waitFor('incoming-alert', () => b.got('incoming-alert').length === 2);
    assert.equal((await a.register()).journey.alertId, alertId);
    assert.equal((await come(alertId, b))[0].success, true);
});

test('once the caller confirms being safe, an ended alert is gone', async t => {
    const { sender, helpers: [a], alertId } = await emergency(t, 1);
    await come(alertId, a);
    await a.send('mark-arrived', { alertId });
    await a.send('end-alert', { alertId });
    const told = a.got('alert-over').length;
    assert.equal((await sender.send('cancel-alert', { alertId, reason: 'safe' })).success, true);
    assert.equal((await sender.register()).activeAlert, null);
    assert.equal((await sender.send('reopen-alert', { alertId })).success, false);
    assert.equal(a.got('alert-over').length, told);
});

test('time alone never ends an alert: a silent caller is reported to the helpers', async t => {
    const { sender, helpers: [a, b], alertId } = await emergency(t, 2, checking);
    await come(alertId, a);
    await sender.waitFor('alert-state', s => s.question === 'still');
    assert.equal(a.got('alert-unanswered').length, 0);
    await a.waitFor('alert-unanswered', e => /Ann has not answered/.test(e.message));
    assert.equal(b.got('alert-unanswered').length, 0);
    assert.equal((await a.register()).journey.alertId, alertId);
    assert.equal((await sender.register()).activeAlert.question, 'still');
});

test('a silent caller with nobody coming is announced to everyone nearby again', async t => {
    const { helpers: [a], alertId } = await emergency(t, 1, checking);
    await a.waitFor('incoming-alert', () => a.got('incoming-alert').length === 2);
    assert.equal((await come(alertId, a))[0].success, true);
});

test('a caller who answers is not reported, and is not bothered with more helpers', async t => {
    const { sender, helpers: [a, b], alertId } = await emergency(t, 2, checking);
    await come(alertId, a);
    await sender.waitFor('alert-state', s => s.question === 'still');
    assert.equal((await sender.send('still-need-help', { alertId })).success, true);
    assert.equal((await sender.register()).activeAlert.question, null);
    await new Promise(r => setTimeout(r, 2700)); // before the next question could go unanswered
    await new Promise(r => setTimeout(r, 1000));
    assert.equal(a.got('alert-unanswered').length, 0);
    assert.equal(b.got('incoming-alert').length, 1);
});

test('someone whose app is closed gets the news as a push message', async t => {
    const { sender, helpers, alertId } = await emergency(t, 4);
    const d = helpers[3];
    const endpoint = `https://web.push.apple.com/end-${d.phone.slice(1)}`;
    const keys = {
        p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url')
    };
    await server.request('POST', '/api/users/push-subscription', { token: d.token, body: { subscription: { endpoint, keys } } });
    const pushes = () => server.log().split('\n').filter(line => line.includes(endpoint));
    await come(alertId, ...helpers.slice(0, 3));
    await d.waitFor('alert-enough');
    assert.match(pushes().at(-1), /Enough people are helping/);
    await sender.send('cancel-alert', { alertId, reason: 'safe' });
    await d.waitFor('alert-cancelled');
    assert.match(pushes().at(-1), /The alert is over/);
});

// ---- On screen ----

async function open(t, name, location) {
    const phone = newPhone();
    await server.signUp(phone, name);
    const context = await browser.newContext({
        viewport: { width: 390, height: 664 },
        geolocation: { latitude: location.lat, longitude: location.lng }, permissions: ['geolocation']
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('dialog', dialog => dialog.accept());
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    return page;
}
const toast = (page, hasText) => page.locator('#toast', { hasText }).waitFor();

async function sendSOS(page) {
    await page.click('#sosBtn', { force: true });
    await page.click('.alert-type-btn[data-type=medical]');
    await page.click('#sendAlertConfirm');
    await page.locator('#activeAlertSection').waitFor();
}

test('on screen: arriving asks the caller, a helper ends it, the caller reopens and then ends it', async t => {
    const location = place();
    const [sender, helper] = await Promise.all([open(t, 'Bea', location), open(t, 'Hal', location)]);
    await sendSOS(sender);
    assert.equal(await sender.locator('#moreHelpBtn').isVisible(), false);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    assert.equal(await helper.locator('#endAlertBtn').isVisible(), false);
    await helper.click('#markArrivedBtn');
    await sender.locator('#alertQuestion', { hasText: 'Are you safe now?' }).waitFor();
    await sender.click('#arrivedOk');
    await sender.locator('#moreHelpBtn').waitFor();

    await helper.click('#tripCard');
    await helper.click('#endAlertBtn');
    await helper.locator('#tripCard').waitFor({ state: 'hidden' });
    await sender.locator('#alertQuestion', { hasText: 'Hal ended your alert' }).waitFor();
    await sender.reload();
    await sender.locator('#alertQuestion', { hasText: 'Hal ended your alert' }).waitFor();
    await sender.click('#moreHelpBtn');
    await helper.locator('#tripCard', { hasText: 'Bea' }).waitFor();
    await sender.locator('#alertQuestion').waitFor({ state: 'hidden' });

    await sender.click('#safeBtn');
    await sender.locator('#activeAlertSection').waitFor({ state: 'hidden' });
    await helper.locator('#alertOverModal.active', { hasText: 'Bea is safe' }).waitFor();
    await helper.locator('#tripCard').waitFor({ state: 'hidden' });
});

test('on screen: the pop-up closes when enough people are helping, also after being offline', async t => {
    const location = place();
    const helpers = await Promise.all(['A', 'B', 'C'].map(name => connect(t, name, location)));
    const [sender, online, offline] = await Promise.all(['Cat', 'On', 'Off'].map(name => open(t, name, location)));
    await sendSOS(sender);
    for (const page of [online, offline]) await page.locator('#incomingAlertModal.active').waitFor();
    await offline.evaluate(() => socket.disconnect());
    const { alertId } = helpers[0].got('incoming-alert')[0];
    await come(alertId, ...helpers);
    await toast(online, 'Enough people are helping, thank you');
    await online.locator('#incomingAlertModal.active').waitFor({ state: 'detached' });
    await offline.evaluate(() => socket.connect());
    await offline.locator('#incomingAlertModal.active').waitFor({ state: 'detached' });

    // Live Alerts still shows it, without offering to join
    await online.evaluate(() => navigateTo('live-alerts'));
    await online.click('#liveAlertsList .stat-card');
    await online.locator('#alertEnough').waitFor();
    assert.equal(await online.locator('#acceptAlertBtn').isVisible(), false);
    await online.click('#closeAlertBtn');
});
