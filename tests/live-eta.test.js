// The person who needs help can follow each helper getting closer.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

const kmNorth = (km) => ({ latitude: 51.5 + km / 111.2, longitude: -0.1 });
let server, browser;
let counter = 0;

before(async () => {
    server = await startServer({ NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}` });
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    server?.stop();
});

async function login(t, name, km) {
    const phone = `+4477003${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext({ geolocation: kmNorth(km), permissions: ['geolocation'] });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('dialog', dialog => dialog.accept());
    page.moveTo = (km) => context.setGeolocation(kmNorth(km));
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.evaluate(() => { locationInterval = 100; });
    await page.waitForTimeout(400);
    return page;
}

async function start(t, senderName, helperName, km) {
    const [sender, helper] = await Promise.all([login(t, senderName, 0), login(t, helperName, km)]);
    await sender.click('#sosBtn', { force: true });
    await sender.click('.alert-type-btn[data-type=medical]');
    await sender.click('#sendAlertConfirm');
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor(); // the sender can know before the helper does
    const entry = sender.locator('#respondersList .responder-item', { hasText: helperName });
    await entry.waitFor();
    return { sender, helper, entry };
}

test('the ETA and distance follow the helper, for both of them', async t => {
    const { sender, helper, entry } = await start(t, 'Ann', 'Ben', 2.8);
    await entry.filter({ hasText: '6 min' }).filter({ hasText: '2.8 km' }).waitFor();
    await helper.moveTo(1);
    await entry.filter({ hasText: '2 min' }).filter({ hasText: '1.0 km' }).filter({ hasText: 'Updated just now' }).waitFor();
    assert.equal(await entry.count(), 1);
    await helper.locator('#navETA', { hasText: '2 min' }).waitFor();

    await sender.reload();
    await entry.filter({ hasText: '2 min' }).filter({ hasText: '1.0 km' }).waitFor();
});

test('an old ETA says how old it is', async t => {
    const { sender, helper, entry } = await start(t, 'Cat', 'Dov', 2);
    await sender.waitForTimeout(400);
    await helper.evaluate(() => socket.disconnect()); // e.g. they switched to Waze
    await sender.evaluate(() => {
        document.querySelector('#respondersList .responder-item').dataset.updatedAt -= 5 * 60 * 1000;
        refreshResponderAges();
    });
    await entry.filter({ hasText: 'Updated 5m ago' }).waitFor();
});

test('the sender is told once when a helper is nearly there', async t => {
    const { sender, helper } = await start(t, 'Eve', 'Fred', 2);
    const endpoint = 'https://web.push.apple.com/eve';
    await server.request('POST', '/api/users/push-subscription', {
        token: await sender.evaluate(() => localStorage.getItem('rubisos_token')),
        body: { subscription: { endpoint, keys: {
            p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'),
            auth: crypto.randomBytes(16).toString('base64url')
        } } }
    });
    await helper.moveTo(0.25);
    await sender.locator('#toast', { hasText: 'Fred is nearby' }).waitFor();
    await helper.moveTo(0.1);
    await sender.waitForTimeout(500);
    const pushes = server.log().split('\n').filter(line => line.startsWith(`PUSH ${endpoint}`) && line.includes('is nearby'));
    assert.equal(pushes.length, 1);
});

test('location sharing stops on arriving, on withdrawing and when the alert ends', async t => {
    const isSharing = page => page.evaluate(() => locationWatch !== null);
    for (const stop of [
        async helper => { await helper.context().setGeolocation(kmNorth(0)); await helper.waitForTimeout(300); await helper.click('#markArrivedBtn'); },
        helper => helper.click('#withdrawBtn'),
        (helper, sender) => sender.click('#cancelAlertBtn')
    ]) {
        const { sender, helper } = await start(t, 'Gil', 'Hana', 0.5);
        assert.equal(await isSharing(helper), true);
        await stop(helper, sender);
        await helper.locator('#navigationModal.active').waitFor({ state: 'detached' });
        assert.equal(await isSharing(helper), false);
        await Promise.all([sender.context().close(), helper.context().close()]);
    }
});

test('only people on their way have their movements shared', async t => {
    const [sender, near] = await Promise.all([login(t, 'Mia', 0), login(t, 'Ned', 0.5)]);
    await sender.click('#sosBtn', { force: true });
    await sender.click('.alert-type-btn[data-type=medical]');
    await sender.click('#sendAlertConfirm');
    await near.locator('#incomingAlertModal.active').waitFor();
    await near.evaluate(() => request('update-location', { location: { lat: 51.501, lng: -0.1 } }));
    await sender.waitForTimeout(300);
    assert.equal(await sender.locator('#respondersList .responder-item').count(), 0);
});

test('the position is refreshed when the app is reopened', async t => {
    const page = await login(t, 'Oli', 5);
    await page.moveTo(1);
    await page.evaluate(() => {
        const show = hidden => {
            Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
        };
        show(true);
        hiddenAt -= 6000; // six seconds pass
        show(false);
    });
    await page.waitForFunction(lat => Math.abs(currentLocation.lat - lat) < 0.0001, kmNorth(1).latitude);
});

test('an ETA is never 0 minutes', async t => {
    const { helper } = await start(t, 'Pam', 'Quin', 0.1);
    assert.equal(await helper.textContent('#navETA'), '1 min');
});
