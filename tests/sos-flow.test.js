// End-to-end tests of the SOS flow: the real server, driven by real browser users.
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI, comeBack } = require('./helpers');

const TEL_AVIV = { latitude: 32.08, longitude: 34.78 };
const NEARBY = { latitude: 32.09, longitude: 34.78 }; // ~1.1 km north
async function getThere(helper) {
    await helper.context().setGeolocation(TEL_AVIV);
    await helper.waitForFunction(lat => currentLocation.lat === lat, TEL_AVIV.latitude);
}

let server, browser;
let contexts = [];
let pageErrors = [];
let userCounter = 0;

before(async () => {
    server = await startServer();
    browser = await chromium.launch();
});

after(async () => {
    await browser?.close();
    server?.stop();
});

afterEach(async () => {
    await Promise.all(contexts.map(c => c.close()));
    contexts = [];
    // The next test counts who is online, so wait until the server has seen everyone leave
    for (let i = 0; i < 200; i++) {
        if ((await server.request('GET', '/api/health')).data.onlineUsers === 0) break;
        await new Promise(r => setTimeout(r, 50));
    }
    const errors = pageErrors;
    pageErrors = [];
    assert.deepEqual(errors, [], 'no uncaught errors in the page');
});

// Registers a user and logs them in through the UI. geo: null means GPS is denied.
async function login(name, geo = TEL_AVIV) {
    const phone = `+972500${String(++userCounter).padStart(6, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext(
        geo ? { geolocation: geo, permissions: ['geolocation'] } : {}
    );
    contexts.push(context);
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('pageerror', e => pageErrors.push(`${name}: ${e.message}`));
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.locator('#connectionBar.connected').waitFor({ state: 'attached' });
    await page.waitForTimeout(300); // GPS + socket registration
    return page;
}

async function tapSend(page) {
    await page.click('#sosBtn', { force: true }); // force: the button pulses forever
    await page.click('.alert-type-btn[data-type=medical]');
    await page.click('#sendAlertConfirm');
}

async function sendSOS(page) {
    await tapSend(page);
    await page.locator('#activeAlertSection').waitFor();
}

const toast = (page, text) => page.locator('#toast', { hasText: text }).waitFor();
const incoming = page => page.locator('#incomingAlertModal.active').waitFor();

// The sender's own alert, as the server reports it
const activeAlertOf = page => page.evaluate(async () => {
    const response = await fetch('/api/alerts/all-active', {
        headers: { Authorization: `Bearer ${localStorage.getItem('rubisos_token')}` }
    });
    return (await response.json()).alerts.find(a => a.senderName === currentUser.name) || null;
});

test('tapping SOS opens the alert screen, and a reload keeps you logged in', async () => {
    const page = await login('Starter');
    await page.click('#sosBtn', { force: true });
    await page.locator('#screen-send-alert.active').waitFor();
    await page.reload();
    await page.locator('#screen-home.active').waitFor();
});

test('an SOS reaches a nearby helper and tells the sender how many were alerted', async () => {
    const [sender, helper] = await Promise.all([login('Alice'), login('Bob', NEARBY)]);
    await sendSOS(sender);
    await toast(sender, '1 helper alerted');
    await incoming(helper);
    assert.equal(await helper.textContent('#alertSender'), 'Alice');
    assert.equal(await helper.textContent('#alertDistance'), '1.1 km');
});

test('an SOS works when GPS only becomes available after connecting', async () => {
    const sender = await login('LateGps', null);
    await sender.context().grantPermissions(['geolocation']);
    await sender.context().setGeolocation(TEL_AVIV);
    await Promise.all([sender.waitForEvent('load'), comeBack(sender)]);
    await sender.locator('#connectionBar.connected').waitFor({ state: 'attached' });
    await sendSOS(sender);
    assert.equal((await activeAlertOf(sender)).location.lat, TEL_AVIV.latitude);
});

test('an SOS without any location says it was not sent', async () => {
    const sender = await login('NoGps', null);
    await tapSend(sender);
    await sender.locator('#pendingSOS', { hasText: 'NOT SENT YET' }).waitFor();
    assert.equal(await sender.locator('#activeAlertSection').isVisible(), false);
});

test('an SOS the server rejects says it was not sent', async () => {
    const sender = await login('Ghost');
    await sender.evaluate(() => { // GPS gives something that is not a place
        navigator.geolocation.getCurrentPosition = found => found({ coords: { latitude: 999, longitude: 0 } });
    });
    await tapSend(sender);
    await sender.locator('#pendingSOS', { hasText: 'Your location is not valid' }).waitFor();
    assert.equal(await sender.locator('#activeAlertSection').isVisible(), false);
});

test('an SOS sent while disconnected does not claim success', async () => {
    const sender = await login('Offline');
    await sender.evaluate(() => { socket.disconnect(); socket.connect = () => socket; });
    await tapSend(sender);
    await sender.locator('#pendingSOS', { hasText: 'NOT SENT YET' }).waitFor();
    assert.equal(await sender.locator('#activeAlertSection').isVisible(), false);
    assert.equal(await activeAlertOf(sender), null);
});

test('accepting an alert gives working navigation links and tells the sender', async () => {
    const [sender, helper] = await Promise.all([login('Carol'), login('Dan', NEARBY)]);
    await sendSOS(sender);
    await incoming(helper);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    for (const id of ['wazeLink', 'googleLink', 'appleLink']) {
        assert.match(await helper.getAttribute(`#${id}`, 'href'), /32\.08,34\.78/);
    }
    await sender.locator('#respondersList', { hasText: 'Dan' }).waitFor();
});

test('cancelling ends the alert for the server and for helpers who have not answered', async () => {
    const [sender, helper] = await Promise.all([login('Erin'), login('Frank', NEARBY)]);
    await sendSOS(sender);
    await incoming(helper);
    await sender.click('#cancelAlertBtn');
    await toast(sender, 'Alert cancelled');
    assert.equal(await activeAlertOf(sender), null);
    await helper.locator('#incomingAlertModal.active').waitFor({ state: 'detached' });
});

test('a cancel that fails keeps the alert on screen', async () => {
    const sender = await login('Stuck');
    await sendSOS(sender);
    await sender.evaluate(() => { currentAlertId = 'unknown'; });
    await sender.click('#cancelAlertBtn');
    await toast(sender, 'still active');
    assert.equal(await sender.locator('#activeAlertSection').isVisible(), true);
});

test('the sender can still cancel after reloading the page', async () => {
    const sender = await login('Reloader');
    await sendSOS(sender);
    await sender.reload();
    await sender.locator('#activeAlertSection').waitFor();
    await sender.click('#cancelAlertBtn');
    await toast(sender, 'Alert cancelled');
    assert.equal(await activeAlertOf(sender), null);
});

test('another alert being cancelled does not close your navigation', async () => {
    const [first, second, helper] = await Promise.all(
        [login('First'), login('Second'), login('Helper', { latitude: 32.085, longitude: 34.78 })]);
    await sendSOS(first);
    await helper.locator('#alertSender', { hasText: 'First' }).waitFor();
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    await second.click('#declineAlertBtn'); // they were alerted about First too
    await sendSOS(second);
    await helper.locator('#alertSender', { hasText: 'Second' }).waitFor();
    await second.click('#cancelAlertBtn');
    await helper.locator('#incomingAlertModal.active').waitFor({ state: 'detached' });
    assert.equal(await helper.locator('#navigationModal.active').count(), 1);
    await getThere(helper);
    await helper.click('#markArrivedBtn');
    await first.locator('#arrivedModal.active', { hasText: 'Helper has arrived' }).waitFor();
});

test('a helper stays reachable when an older connection closes', async () => {
    const helper = await login('TwoTabs', NEARBY);
    const newer = await helper.context().newPage();
    await newer.goto(server.url);
    await newer.locator('#connectionBar.connected').waitFor({ state: 'attached' });
    await newer.waitForTimeout(300);
    await helper.close();
    const sender = await login('Gina');
    await sendSOS(sender);
    await incoming(newer);
});

test('a helper without GPS is alerted, with the distance shown as unknown', async () => {
    const [sender, helper] = await Promise.all([login('Hana'), login('Ivan', null)]);
    await sendSOS(sender);
    await incoming(helper);
    assert.equal(await helper.textContent('#alertDistance'), 'Unknown');
    assert.equal(await helper.textContent('#alertETA'), 'Unknown');
});

test('Live Alerts lists an emergency and responding shows the real ETA', async () => {
    const sender = await login('Judy');
    await sendSOS(sender);
    const helper = await login('Ken', { latitude: 32.105, longitude: 34.78 }); // ~2.8 km = 6 min
    await helper.evaluate(() => navigateTo('live-alerts'));
    await helper.locator('#liveAlertsList .stat-card', { hasText: 'Judy' }).click();
    await helper.locator('#incomingAlertModal.active #alertETA', { hasText: '6 min' }).waitFor();
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navETA', { hasText: '6 min' }).waitFor();
    await sender.locator('#respondersList', { hasText: 'Ken' }).waitFor();
});

test('Live Alerts shows an error, not an all-clear, when loading fails', async () => {
    const page = await login('Leo');
    await page.route('**/api/alerts/**', route => route.fulfill({
        status: 500, contentType: 'application/json', body: '{"success":false,"error":"down"}'
    }));
    await page.evaluate(() => navigateTo('live-alerts'));
    await page.locator('#liveAlertsList', { hasText: 'Failed to load alerts' }).waitFor();
});

test('responding to an alert that was already cancelled is refused', async () => {
    const [sender, helper] = await Promise.all([login('Mia'), login('Ned', NEARBY)]);
    await sendSOS(sender);
    await helper.evaluate(() => navigateTo('live-alerts'));
    await helper.evaluate(() => closeModal('incomingAlertModal'));
    await helper.locator('#liveAlertsList .stat-card', { hasText: 'Mia' }).click();
    const alertId = await helper.evaluate(() => incomingAlertData.alertId);
    await sender.click('#cancelAlertBtn');
    await toast(sender, 'Alert cancelled');
    await toast(helper, 'This alert is over');
    await helper.locator('#incomingAlertModal.active').waitFor({ state: 'detached' });
    await helper.evaluate(id => respondToAlert(id), alertId); // tapped just before the news arrived
    await toast(helper, 'no longer active');
    assert.equal(await helper.locator('#navigationModal.active').count(), 0);
});

test('a helper who has arrived is not shown as having declined', async () => {
    const [sender, helper] = await Promise.all([login('Olga'), login('Pete', NEARBY)]);
    await sendSOS(sender);
    await incoming(helper);
    await helper.click('#declineAlertBtn');
    await helper.evaluate(() => navigateTo('live-alerts'));
    const card = helper.locator('#liveAlertsList .stat-card', { hasText: 'Olga' });
    await card.click();
    await helper.click('#acceptAlertBtn'); // changed their mind
    await helper.locator('#navigationModal.active').waitFor();
    await getThere(helper);
    await helper.click('#markArrivedBtn');
    await sender.locator('#arrivedModal.active', { hasText: 'Pete has arrived' }).waitFor();
    await helper.evaluate(() => navigateTo('live-alerts'));
    await card.filter({ hasText: 'You have arrived' }).click();
    await helper.locator('#navigationModal.active #endAlertBtn').waitFor();
});
