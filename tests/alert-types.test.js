// Each type of emergency is offered, and helpers see what it is and how to stay safe.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

const LABELS = ['Medical', 'Fire', 'Car accident', 'Feeling unsafe', 'Other'];
const DANGEROUS = ['Feeling unsafe'];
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

async function login(t, name) {
    const phone = `+4477002${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext({
        geolocation: { latitude: 51.5, longitude: -0.1 }, permissions: ['geolocation'], viewport: { width: 375, height: 667 }
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    return page;
}

test('every type reaches the helper by name, with a warning where helping is dangerous', async t => {
    const [sender, helper] = await Promise.all([login(t, 'Ann'), login(t, 'Ben')]);
    const endpoint = 'https://web.push.apple.com/ben';
    await server.request('POST', '/api/users/push-subscription', {
        token: await helper.evaluate(() => localStorage.getItem('rubisos_token')),
        body: { subscription: { endpoint, keys: {
            p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'),
            auth: crypto.randomBytes(16).toString('base64url')
        } } }
    });
    await sender.click('#sosBtn', { force: true });
    const names = await sender.locator('.alert-type-btn').evaluateAll(all => all.map(b => b.lastElementChild.textContent.trim()));
    assert.deepEqual(names, LABELS);

    for (const label of LABELS) {
        await sender.evaluate(() => showScreen('screen-send-alert'));
        await sender.locator('.alert-type-btn', { hasText: label }).click();
        await sender.click('#sendAlertConfirm');
        await helper.locator('#incomingAlertModal.active #alertType', { hasText: label }).waitFor();
        assert.equal(await helper.locator('#alertWarning').isVisible(), DANGEROUS.includes(label), label);
        const push = server.log().split('\n').filter(line => line.startsWith(`PUSH ${endpoint}`)).at(-1);
        assert.ok(push.includes(label), push);
        assert.equal(push.includes('Call the police'), DANGEROUS.includes(label), push);
        await sender.click('#cancelAlertBtn');
        await helper.locator('#incomingAlertModal.active').waitFor({ state: 'detached' });
    }
});

test('the joined types still work for apps and choices from before', async t => {
    const phone = '+447700299999';
    const token = await server.signUp(phone, 'Old');
    const choose = alertTypes => server.request('PATCH', '/api/users/settings', { token, body: { alertTypes } });
    assert.deepEqual((await choose(['fire', 'violence'])).data.user.alertTypes, ['fire', 'unsafe']);
    assert.deepEqual((await choose(['fire', 'unsafe'])).data.user.alertTypes, ['fire', 'unsafe']);
    assert.deepEqual((await choose(['fire'])).data.user.alertTypes, ['fire']);

    const [sender, helper] = await Promise.all([login(t, 'Kim'), login(t, 'Lou')]);
    await sender.evaluate(() => request('send-sos', { type: 'break-in', location: { lat: 51.5, lng: -0.1 } }));
    await helper.locator('#incomingAlertModal.active #alertType', { hasText: 'Feeling unsafe' }).waitFor();
    assert.ok(await helper.locator('#alertWarning').isVisible());
    await sender.evaluate(() => request('cancel-alert', { alertId: currentAlertId, reason: 'safe' }));
});

test('the helper sees the details the sender typed, as plain text', async t => {
    const [sender, helper] = await Promise.all([login(t, 'Cat'), login(t, 'Dov')]);
    await sender.click('#sosBtn', { force: true });
    await sender.locator('.alert-type-btn', { hasText: 'Other' }).click();
    await sender.click('#sendAlertConfirm');
    await helper.locator('#incomingAlertModal.active').waitFor();
    assert.equal(await helper.locator('#alertDetails').isVisible(), false);
    await sender.fill('#alertDescription', 'Stuck in the lift <b>floor 3</b>');
    await sender.click('#sendDetailsBtn');
    await helper.locator('#incomingAlertModal.active #alertDetails', { hasText: 'Stuck in the lift <b>floor 3</b>' }).waitFor();
    await sender.click('#cancelAlertBtn');
    await helper.locator('#incomingAlertModal.active').waitFor({ state: 'detached' });
    await sender.locator('#activeAlertSection').waitFor({ state: 'hidden' }); // the page moves when it goes

    await sender.click('#sosBtn', { force: true }); // the next alert starts empty
    await sender.locator('.alert-type-btn', { hasText: 'Fire' }).click();
    await sender.click('#sendAlertConfirm');
    await sender.locator('#activeAlertSection').waitFor();
    assert.equal(await sender.inputValue('#alertDescription'), '');
    await helper.locator('#incomingAlertModal.active').waitFor();
    assert.equal(await helper.locator('#alertDetails').isVisible(), false);
});

test('sending now and calling it off are visible without scrolling on a small phone', async t => {
    const page = await login(t, 'Eve');
    await page.click('#sosBtn', { force: true });
    await page.locator('.alert-type-btn').last().click({ trial: true });
    await page.locator('.alert-type-btn').first().click();
    for (const id of ['#sendAlertConfirm', '#pendingCancel']) {
        const box = await page.locator(id).boundingBox();
        assert.ok(box.y + box.height <= 667, JSON.stringify(box));
    }
    await page.click('#pendingCancel');
});

test('nothing looks chosen until a type is tapped', async t => {
    const page = await login(t, 'Fay');
    await page.evaluate(() => showScreen('screen-send-alert'));
    const border = () => page.locator('.alert-type-btn').last().evaluate(b => getComputedStyle(b).borderColor);
    const before = await border();
    await page.locator('.alert-type-btn').last().hover();
    await page.waitForTimeout(400);
    assert.equal(await border(), before);
});

test('a helper can answer without scrolling, however long the alert is', async t => {
    const page = await login(t, 'Gus');
    await page.evaluate(() => showIncomingAlert({
        alertId: 'x', senderName: 'Sam', emergencyType: 'unsafe', description: 'word '.repeat(150), distance: '0.4 km', eta: '1 min',
        location: { lat: 51.5, lng: -0.1 }, address: 'Near 7 Station Approach, Marylebone, London, NW1 5LA, United Kingdom'
    }));
    await page.waitForTimeout(400);
    for (const id of ['#acceptAlertBtn', '#declineAlertBtn']) {
        const box = await page.locator(id).boundingBox();
        assert.ok(box.y >= 0 && box.y + box.height <= 667, `${id} ${JSON.stringify(box)}`);
    }
});
