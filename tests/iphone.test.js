// Problems found by walking through the whole app on an iPhone-sized screen.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;

before(async () => { [server, browser] = await Promise.all([startServer(), chromium.launch()]); });
after(async () => { await browser?.close(); server?.stop(); });

async function login(t, name, latitude, on = server) {
    const phone = `+4477008${String(++counter).padStart(5, '0')}`;
    const token = await on.signUp(phone, name);
    const context = await browser.newContext({
        viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true,
        geolocation: { latitude, longitude: -0.1 }, permissions: ['geolocation']
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('dialog', dialog => dialog.accept());
    await loginThroughUI(page, on, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    return Object.assign(page, { phone, token });
}
const place = () => 40 + ++counter * 0.2; // away from the other tests

async function sendSOS(page, type = 'medical') {
    await page.click('#sosBtn', { force: true });
    await page.click(`.alert-type-btn[data-type=${type}]`);
    await page.click('#sendAlertConfirm');
    await page.locator('#safeBtn').waitFor();
}
const isOnScreen = (page, selector) => page.locator(selector).evaluate(el => {
    const { top, bottom, height } = el.getBoundingClientRect();
    return height > 0 && top >= 0 && bottom <= innerHeight;
});
const toast = (page, hasText) => page.locator('#toast.show', { hasText }).waitFor();
const go = (page, to) => page.evaluate(to => navigateTo(to), to);

test('an app left open during an update loads the new version when it reconnects, staying logged in', async t => {
    const own = await startServer({ APP_VERSION: 'one' });
    t.after(() => own.stop());
    const [idle, busy] = await Promise.all([login(t, 'Ida', 10, own), login(t, 'Bo', 20, own)]);
    for (const page of [idle, busy]) await page.evaluate(() => { window.isOldPage = true; });
    await busy.click('#sosBtn', { force: true }); // about to send an SOS: must not be interrupted

    // Reconnecting to the same version changes nothing
    await idle.evaluate(() => socket.disconnect().connect());
    await idle.waitForTimeout(1500);
    assert.equal(await idle.evaluate(() => window.isOldPage), true);

    // The accounts are gone with this server, so answer for it: only the version matters here
    for (const page of [idle, busy]) {
        await page.evaluate(() => { socket.listeners('registered').forEach(f => f({ success: true, version: 'two', nearbyCount: 0 })); });
    }
    await idle.waitForFunction(() => !window.isOldPage);
    await idle.locator('#screen-home.active').waitFor();
    await busy.waitForTimeout(3500);
    assert.equal(await busy.evaluate(() => window.isOldPage), true);
    await busy.evaluate(() => showScreen('screen-home'));
    await busy.waitForFunction(() => !window.isOldPage, null, { timeout: 8000 });
});

test('updating while the directions are open brings them back', async t => {
    const at = place();
    const [sender, helper] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at)]);
    await sendSOS(sender);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    await helper.evaluate(() => { window.isOldPage = true; newVersionIsOut = true; });
    await helper.waitForFunction(() => !window.isOldPage, null, { timeout: 8000 });
    await helper.locator('#navigationModal.active', { hasText: 'Helping Ann' }).waitFor();
});

test('after sending an SOS the caller sees who is coming and how to end it, without scrolling', async t => {
    const at = place();
    const [sender, helper] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at)]);
    await sendSOS(sender);
    assert.equal(await isOnScreen(sender, '#safeBtn'), true);
    assert.equal(await sender.locator('#sosBtn').isVisible(), false); // not a second SOS by mistake
    await helper.click('#acceptAlertBtn');
    await sender.locator('#respondersList', { hasText: 'Hal' }).waitFor();
    await helper.click('#markArrivedBtn');
    await sender.locator('#alertQuestion', { hasText: 'Are you safe' }).waitFor();
    await sender.click('#arrivedOk');
    for (const id of ['#alertQuestion', '#respondersList', '#safeBtn', '#moreHelpBtn']) assert.equal(await isOnScreen(sender, id), true, id);
    await sender.click('#safeBtn');
    await sender.locator('#sosBtn').waitFor();
    assert.equal(await isOnScreen(sender, '#toldCard'), true);
});

test('the menu button covers no title', async t => {
    const page = await login(t, 'Tim', place());
    for (const to of ['home', 'live-alerts', 'notifications', 'profile', 'alerts', 'nearby', 'settings']) {
        await go(page, to);
        const covered = await page.evaluate(() => {
            const button = document.getElementById('menuBtn').getBoundingClientRect();
            return [...document.querySelectorAll('.screen.active h1, .screen.active h2, .screen.active .tagline, .screen.active .status-indicator')].filter(title => {
                const range = document.createRange();
                range.selectNodeContents(title);
                return [...range.getClientRects()].some(r => r.left < button.right && r.top < button.bottom && r.bottom > button.top);
            }).map(title => title.textContent);
        });
        assert.deepEqual(covered, [], to);
    }
});

test('a new screen opens at the top', async t => {
    const page = await login(t, 'Tom', place());
    await go(page, 'profile');
    await page.evaluate(() => scrollTo(0, 9999));
    await go(page, 'home');
    assert.equal(await page.evaluate(() => scrollY), 0);
});

test('the numbers on the home screen are real', async t => {
    const at = place();
    const [sender, helper] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at)]);
    const shows = (id, text) => helper.locator(id).getByText(text, { exact: true }).or(helper.locator(id, { hasText: new RegExp(`^${text}$`) })).first().waitFor();
    await helper.evaluate(() => socket.disconnect().connect());
    await shows('#nearbyCount', '1 helper nearby');
    await sendSOS(sender);
    await shows('#statAlerts', '1');
    await helper.click('#acceptAlertBtn');
    await helper.click('#markArrivedBtn');
    await shows('#statResponded', '1');
    await sender.click('#arrivedOk');
    await sender.click('#safeBtn');
    await shows('#statAlerts', '0');
});

test('settings are saved, and decide which alerts arrive', async t => {
    const at = place();
    const [sender, noFire, away] = await Promise.all([login(t, 'Ann', at), login(t, 'Nof', at), login(t, 'Away', at)]);
    await go(noFire, 'settings');
    await noFire.locator('.alert-type-checkbox[value=fire]').uncheck();
    await noFire.click('#screen-settings .btn-primary');
    await toast(noFire, 'Settings saved');
    await go(away, 'settings');
    await away.locator('#settingsAvailable').uncheck();
    await away.click('#screen-settings .btn-primary');
    await toast(away, 'Settings saved');

    await sendSOS(sender, 'fire');
    await sender.waitForTimeout(500);
    for (const page of [noFire, away]) assert.equal(await page.locator('#incomingAlertModal.active').count(), 0);
    await sender.click('#cancelAlertBtn');
    await sender.locator('#sosBtn').waitFor();
    await sendSOS(sender, 'medical');
    await noFire.locator('#incomingAlertModal.active').waitFor();
    assert.equal(await away.locator('#incomingAlertModal.active').count(), 0);
    await sender.click('#cancelAlertBtn');

    await away.reload();
    await away.waitForTimeout(700);
    await go(away, 'settings');
    assert.equal(await away.locator('#settingsAvailable').isChecked(), false);
    await noFire.reload();
    await noFire.waitForTimeout(700);
    await go(noFire, 'settings');
    assert.equal(await noFire.locator('.alert-type-checkbox[value=fire]').isChecked(), false);
    assert.equal(await noFire.locator('.alert-type-checkbox[value=medical]').isChecked(), true);
});

test('unusable settings are refused', async t => {
    const token = await server.signUp('+447700899999', 'Bad');
    for (const body of [{ alertTypes: 'fire' }, { alertTypes: ['nonsense'] }, { canReceiveAlerts: 'no' }]) {
        assert.equal((await server.request('PATCH', '/api/users/settings', { token, body })).status, 400);
    }
    assert.equal((await server.request('PATCH', '/api/users/profile', { token, body: { name: '  ' } })).status, 400);
});

test('the profile is saved', async t => {
    const page = await login(t, 'Old', place());
    await go(page, 'profile');
    await page.fill('#profileNameInput', 'New Name');
    await page.fill('#profileMedicalNotes', 'Penicillin allergy');
    await page.fill('#profileEmergencyName', 'Mum');
    await page.click('#screen-profile .btn-primary');
    await toast(page, 'Profile updated');
    await page.evaluate(() => localStorage.setItem('rubisos_user', JSON.stringify({ name: 'stale', phone: currentUser.phone })));
    await page.reload();
    await page.locator('#userNameDisplay', { hasText: 'New Name' }).waitFor();
    await go(page, 'profile');
    assert.equal(await page.inputValue('#profileMedicalNotes'), 'Penicillin allergy');
    assert.equal(await page.inputValue('#profileEmergencyName'), 'Mum');
});

test('the history shows alerts you sent and helped with, and for a while those you were asked about, without the address', async t => {
    const at = place();
    const [sender, helper, other] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at), login(t, 'Oth', at)]);
    await sendSOS(sender);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    await sender.click('#safeBtn');
    await sender.locator('#sosBtn').waitFor();
    for (const [page, text] of [[sender, 'You asked for help'], [helper, 'You helped Ann']]) {
        await go(page, 'alerts');
        await page.locator('#alertsList', { hasText: text }).filter({ hasText: 'Medical' }).waitFor();
    }
    await go(other, 'alerts');
    await other.locator('#alertsList', { hasText: 'Ann asked for help' }).waitFor();
    assert.doesNotMatch(await other.textContent('#alertsList'), /\d+\.\d{4}/);
    const stranger = await login(t, 'Str', at + 1);
    await go(stranger, 'alerts');
    await stranger.locator('#alertsList', { hasText: 'No alerts yet' }).waitFor();
});

test('nearby shows how far helpers are, without telling strangers who they are', async t => {
    const at = place();
    const [page] = await Promise.all([login(t, 'Me', at), login(t, 'Private Person', at + 0.009), login(t, 'Far', at + 0.05)]);
    await go(page, 'nearby');
    await page.locator('#nearbyList', { hasText: '1.0 km away' }).waitFor();
    assert.equal(await page.textContent('#nearbyOnline'), '1');
    const { text } = await server.request('GET', '/api/users/nearby?lat=0&lng=0', { token: page.token });
    assert.doesNotMatch(text, /Private|\+44/);
});

test('you cannot respond to your own alert', async t => {
    const page = await login(t, 'Ann', place());
    await sendSOS(page);
    await go(page, 'live-alerts');
    await page.click('#liveAlertsList .stat-card');
    await page.locator('#screen-home.active #safeBtn').waitFor();
    assert.equal(await page.locator('#incomingAlertModal.active').count(), 0);
    const result = await page.evaluate(() => request('respond-to-alert', { alertId: currentAlertId }));
    assert.equal(result.success, false);
});

test('an alert that is over is not offered again, in Notifications or in its details', async t => {
    const at = place();
    const [sender, helper] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at)]);
    await sendSOS(sender);
    await helper.click('#declineAlertBtn');
    await go(helper, 'notifications');
    await helper.click('#notificationsList .btn-primary');
    await helper.locator('#incomingAlertModal.active', { hasText: 'Ann' }).waitFor();
    assert.equal(await helper.evaluate(() => alarmTimer), null); // they opened it themselves: no siren
    await sender.click('#safeBtn');
    await helper.locator('#incomingAlertModal.active').waitFor({ state: 'detached' });
    await go(helper, 'notifications');
    await helper.click('#notificationsList .btn-primary');
    await toast(helper, 'This alert is over');
    assert.equal(await helper.locator('#incomingAlertModal.active').count(), 0);
});

test('coming back to the app shows no false alarm about the connection', async t => {
    const page = await login(t, 'Con', place());
    await page.evaluate(() => {
        window.toasts = [];
        const show = showToast;
        window.showToast = (...args) => { toasts.push(args[0]); show(...args); };
        socket.disconnect().connect();
    });
    await page.waitForTimeout(700);
    assert.deepEqual(await page.evaluate(() => toasts), []);
});
