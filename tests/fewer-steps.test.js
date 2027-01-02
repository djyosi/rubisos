// Less to do in an emergency, and less to fill in before one.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;

before(async () => {
    [server, browser] = await Promise.all([
        startServer({ NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}` }), chromium.launch()
    ]);
});
after(async () => { await browser?.close(); server?.stop(); });

const place = () => 40 + ++counter * 0.2; // away from the other tests
const nextPhone = () => `+4477006${String(++counter).padStart(5, '0')}`;

async function openPage(t, options = {}) {
    const context = await browser.newContext({
        viewport: { width: 390, height: 664 }, geolocation: { latitude: 40, longitude: -0.1 }, permissions: ['geolocation'], ...options
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('dialog', dialog => dialog.accept());
    return page;
}

async function login(t, name, latitude) {
    const phone = nextPhone();
    const token = await server.signUp(phone, name);
    const page = await openPage(t, { geolocation: { latitude, longitude: -0.1 } });
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    return Object.assign(page, { phone, token });
}
const chooseType = async (page, type = 'medical') => {
    await page.click('#sosBtn', { force: true });
    await page.click(`.alert-type-btn[data-type=${type}]`);
};
const alertsOf = async page => (await server.request('GET', '/api/alerts/all-active', { token: page.token })).data.alerts.filter(a => a.isMine);

// ---- Sending ----

test('choosing the type is enough: the SOS goes out by itself after a few seconds', async t => {
    const page = await login(t, 'Ann', place());
    await chooseType(page, 'fire');
    await page.locator('#pendingTitle', { hasText: /in [345]/ }).waitFor();
    assert.equal((await alertsOf(page)).length, 0);
    await page.locator('#activeAlertSection').waitFor({ timeout: 8000 });
    assert.equal((await alertsOf(page))[0].type, 'fire');
});

test('an SOS can be called off before it goes out', async t => {
    const page = await login(t, 'Ann', place());
    await chooseType(page);
    await page.click('#pendingCancel');
    await page.locator('#sosBtn').waitFor();
    await page.waitForTimeout(6000);
    assert.equal((await alertsOf(page)).length, 0);
});

test('leaving the app during the countdown sends the SOS at once', async t => {
    const page = await login(t, 'Ann', place());
    await chooseType(page);
    await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.locator('#activeAlertSection').waitFor({ timeout: 2000 });
});

test('details added later reach everyone who is asked or coming, and stay after a reload', async t => {
    const at = place();
    const [sender, coming, asked] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at), login(t, 'Oda', at)]);
    await chooseType(sender);
    await sender.click('#sendAlertConfirm');
    await coming.click('#acceptAlertBtn');
    await sender.fill('#alertDescription', 'Third floor, flat 12');
    await sender.click('#sendDetailsBtn');
    await sender.locator('#toast', { hasText: 'Helpers can see this' }).waitFor();
    await coming.locator('#navDetails', { hasText: 'Third floor, flat 12' }).waitFor();
    await asked.locator('#alertDetails', { hasText: 'Third floor, flat 12' }).waitFor();
    await sender.reload();
    await sender.locator('#activeAlertSection').waitFor();
    assert.equal(await sender.inputValue('#alertDescription'), 'Third floor, flat 12');
    const refused = await asked.evaluate(alertId => request('add-details', { alertId, description: 'x' }), (await alertsOf(sender))[0].alertId);
    assert.equal(refused.success, false);
});

// ---- Medical details ----

async function saveMedical(page, share) {
    await page.evaluate(() => navigateTo('profile'));
    await page.selectOption('#profileBloodType', 'O-');
    await page.fill('#profileMedicalNotes', 'Allergic to <b>penicillin</b>');
    await page.fill('#profileEmergencyName', 'Mum');
    await page.fill('#profileEmergencyPhone', '+447700900555');
    await page.setChecked('#profileShareMedical', share);
    await page.click('#screen-profile .btn-primary');
    await page.locator('#toast', { hasText: 'Profile updated' }).waitFor();
    await page.evaluate(() => navigateTo('home'));
}

test('medical details are shown only to a helper who accepted, and only until the alert ends', async t => {
    const at = place();
    const [sender, coming, asked] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at), login(t, 'Oda', at)]);
    await saveMedical(sender, true);
    const received = [];
    asked.on('websocket', () => {});
    await asked.evaluate(() => { window.got = []; socket.onAny((...args) => got.push(args)); });
    await chooseType(sender);
    await sender.click('#sendAlertConfirm');
    await coming.click('#acceptAlertBtn');
    const box = coming.locator('#navMedical');
    await box.filter({ hasText: 'O-' }).filter({ hasText: 'Allergic to <b>penicillin</b>' }).filter({ hasText: 'Mum' }).waitFor();
    assert.equal(await box.locator('a').getAttribute('href'), 'tel:+447700900555');
    await asked.locator('#incomingAlertModal.active').waitFor();
    assert.doesNotMatch(JSON.stringify([received, await asked.evaluate(() => got)]), /penicillin|900555/);
    const { text } = await server.request('GET', '/api/alerts/all-active', { token: asked.token });
    assert.doesNotMatch(text, /penicillin|900555/);
    await sender.click('#safeBtn');
    await coming.click('#alertOverOk');
    assert.doesNotMatch(await coming.evaluate(() => document.body.innerHTML), /penicillin|900555/);
});

test('medical details stay private unless the caller agreed', async t => {
    const at = place();
    const [sender, helper] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at)]);
    await sender.evaluate(() => navigateTo('profile'));
    assert.equal(await sender.isChecked('#profileShareMedical'), false); // never decided for them
    await saveMedical(sender, false);
    await chooseType(sender);
    await sender.click('#sendAlertConfirm');
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    assert.equal(await helper.locator('#navMedical').isVisible(), false);
    assert.equal(await helper.evaluate(() => journey.medical), null);
});

// ---- Joining ----

test('a name is enough to register', async t => {
    const page = await openPage(t);
    await loginThroughUI(page, server, nextPhone());
    await page.locator('#screen-register.active').waitFor();
    assert.equal(await page.locator('#regDOB').isVisible(), false);
    await page.fill('#regName', 'Quick');
    await page.check('[name=isAdult][value=yes]');
    await page.click('#registerForm button[type=submit]');
    await page.locator('#screen-home.active').waitFor();
    await page.reload();
    await page.locator('#userNameDisplay', { hasText: 'Quick' }).waitFor();
    assert.equal(await page.evaluate(() => currentUser.age), null);
});

test('a date of birth that is not real is still refused', async t => {
    const token = await server.verifyPhone(nextPhone());
    const register = dateOfBirth => server.request('POST', '/api/users/register', { token, body: { name: 'X', dateOfBirth } });
    assert.equal((await register('not a date')).status, 400);
    assert.equal((await register('2999-01-01')).status, 400);
});

test('local numbers work where the phone is, and others ask for the country code', async t => {
    const page = await openPage(t, { timezoneId: 'Europe/London' });
    const phone = nextPhone();
    await page.goto(server.url);
    await page.fill('#loginPhone', `0${phone.slice(3, 7)} ${phone.slice(7)}`);
    await page.click('#loginForm button[type=submit]');
    await page.locator('#codePhone', { hasText: phone }).waitFor();
    const numbers = ['+44 (0)7700 900123', '0044 7700 900123', '7700900123'];
    assert.deepEqual(await page.evaluate(all => all.map(readPhoneNumber), numbers), ['+447700900123', '+447700900123', '7700900123']);

    const israel = await openPage(t, { timezoneId: 'Asia/Jerusalem' });
    await israel.goto(server.url);
    assert.equal(await israel.evaluate(() => readPhoneNumber('050-123-4567')), '+972501234567');
    const elsewhere = await openPage(t, { timezoneId: 'America/New_York' });
    await elsewhere.goto(server.url);
    await elsewhere.fill('#loginPhone', '07700900123');
    await elsewhere.click('#loginForm button[type=submit]');
    await elsewhere.locator('#toast', { hasText: 'country code' }).waitFor();
});

// ---- Who is nearby ----

test('helpers nearby counts everyone an SOS would reach, also with the app closed', async t => {
    const at = place();
    const [page, closed, unavailable] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at), login(t, 'Una', at)]);
    const { status } = await server.request('POST', '/api/users/push-subscription', {
        token: await closed.evaluate(() => localStorage.getItem('rubisos_token')),
        body: { subscription: { endpoint: 'https://web.push.apple.com/hal', keys: {
            p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url')
        } } }
    });
    assert.equal(status, 200);
    await closed.goto('about:blank');
    await server.request('PATCH', '/api/users/settings', { token: unavailable.token, body: { canReceiveAlerts: false } });
    await page.waitForTimeout(300);
    await page.evaluate(() => refreshStats());
    await page.locator('#nearbyCount', { hasText: '1 helper nearby' }).waitFor();
    await page.evaluate(() => navigateTo('nearby'));
    await page.locator('#nearbyList', { hasText: 'App closed, gets a notification' }).waitFor();
    assert.equal(await page.locator('#nearbyList .responder-item').count(), 1);
});
