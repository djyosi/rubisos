// Helpers must notice an alert: by sound with the app open, by push message without it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;
const nextPhone = () => `+4477007${String(++counter).padStart(5, '0')}`;

before(async () => {
    server = await startServer({ NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}` });
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    server?.stop();
});

async function login(t, name) {
    const phone = nextPhone();
    await server.signUp(phone, name);
    const context = await browser.newContext({
        geolocation: { latitude: 51.5, longitude: -0.1 }, permissions: ['geolocation']
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    page.token = await page.evaluate(() => localStorage.getItem('rubisos_token'));
    return page;
}

const KEYS = {
    p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'),
    auth: crypto.randomBytes(16).toString('base64url')
};
const subscribe = (token, endpoint, keys = KEYS) => server.request('POST', '/api/users/push-subscription', {
    token, body: { subscription: { endpoint, keys } }
});

async function sendSOS(page) {
    await page.click('#sosBtn', { force: true });
    await page.click('.alert-type-btn[data-type=medical]');
    await page.click('#sendAlertConfirm');
    await page.locator('#activeAlertSection').waitFor();
}

const pushesTo = endpoint => [...server.log().matchAll(/PUSH (\S+) (.*)/g)]
    .filter(m => m[1] === endpoint).map(m => JSON.parse(m[2]));

test('sound is unlocked by a tap before any alert, and the alarm repeats until answered', async t => {
    const [sender, helper] = await Promise.all([login(t, 'Amy'), login(t, 'Bo')]);
    assert.equal(await helper.evaluate(() => audioContext && audioContext.state), 'running');
    await sendSOS(sender);
    await helper.locator('#incomingAlertModal.active').waitFor();
    assert.equal(await helper.evaluate(() => alarmTimer !== null), true);
    await helper.click('#declineAlertBtn');
    assert.equal(await helper.evaluate(() => alarmTimer), null);
});

test('after a reload the app asks for a tap to turn sound on', async t => {
    const page = await login(t, 'Cy');
    await page.evaluate(() => { audioContext = null; updateSoundHint(); });
    await page.locator('#soundHint').waitFor();
    await page.click('#userNameDisplay');
    await page.locator('#soundHint').waitFor({ state: 'hidden' });
});

test('a helper whose app is closed gets a push, and sees the alert on opening the app', async t => {
    const [sender, helper] = await Promise.all([login(t, 'Dee'), login(t, 'Eli')]);
    const endpoint = 'https://web.push.apple.com/eli';
    assert.equal((await subscribe(helper.token, endpoint)).status, 200);
    await helper.goto('about:blank');
    await helper.waitForTimeout(300);
    await sendSOS(sender);
    await sender.locator('#toast', { hasText: '1 helper alerted' }).waitFor();
    const [push] = pushesTo(endpoint);
    assert.match(push.title, /SOS/);
    assert.match(push.body, /Dee.*medical/i);

    await helper.goto(server.url);
    await helper.locator('#incomingAlertModal.active').waitFor();
    assert.equal(await helper.textContent('#alertSender'), 'Dee');
    await helper.click('#declineAlertBtn');
    await helper.reload();
    await helper.waitForTimeout(600);
    assert.equal(await helper.locator('#incomingAlertModal.active').count(), 0);

    await sender.click('#cancelAlertBtn');
    await sender.locator('#toast', { hasText: 'Alert cancelled' }).waitFor();
    assert.match(pushesTo(endpoint).at(-1).title, /cancelled/i);
});

test('the sender gets a push when someone is coming', async t => {
    const [sender, helper] = await Promise.all([login(t, 'Fay'), login(t, 'Gus')]);
    await subscribe(sender.token, 'https://web.push.apple.com/fay');
    await sendSOS(sender);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    assert.match(pushesTo('https://web.push.apple.com/fay').at(-1).body, /Gus/);
});

test('logging out stops pushes to that device', async t => {
    const [sender, helper] = await Promise.all([login(t, 'Hal'), login(t, 'Ida')]);
    const endpoint = 'https://web.push.apple.com/ida';
    await subscribe(helper.token, endpoint);
    await helper.evaluate(() => logout());
    await sendSOS(sender);
    assert.deepEqual(pushesTo(endpoint), []);
});

test('a device that no longer accepts pushes is forgotten', async t => {
    const [sender, helper] = await Promise.all([login(t, 'Jan'), login(t, 'Kim')]);
    const endpoint = 'https://web.push.apple.com/gone';
    await subscribe(helper.token, endpoint);
    await sendSOS(sender);
    await sender.click('#cancelAlertBtn');
    await sender.locator('#toast', { hasText: 'Alert cancelled' }).waitFor();
    assert.equal(pushesTo(endpoint).length, 1);
});

test('only real push services are accepted, so the server cannot be aimed elsewhere', async () => {
    const token = await server.signUp(nextPhone(), 'Lou');
    for (const endpoint of ['https://evil.example/x', 'http://web.push.apple.com/x', 'https://127.0.0.1/',
        'https://web.push.apple.com.evil.example/x', 'https://web.push.apple.com:8443/x', 'nonsense', undefined]) {
        assert.equal((await subscribe(token, endpoint)).status, 400, String(endpoint));
    }
    const real = 'https://web.push.apple.com/x';
    assert.equal((await subscribe(token, real, { p256dh: 'key', auth: 'auth' })).status, 400);
    assert.equal((await subscribe(token, real)).status, 200);
    assert.equal((await subscribe(undefined, 'https://web.push.apple.com/x')).status, 401);
});

test('the app can be installed, and explains how on an iPhone', async t => {
    const manifest = await server.request('GET', '/manifest.webmanifest');
    assert.equal(manifest.data.display, 'standalone');
    for (const icon of [...manifest.data.icons.map(i => i.src), '/icons/icon-180.png', '/sw.js']) {
        assert.equal((await fetch(new URL(icon, server.url))).status, 200, icon);
    }
    const phone = nextPhone();
    await server.signUp(phone, 'Mo');
    const context = await browser.newContext({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' });
    t.after(() => context.close());
    const page = await context.newPage();
    await page.addInitScript(() => { delete window.PushManager; });
    await loginThroughUI(page, server, phone);
    await page.locator('#notificationCard', { hasText: 'Add to Home Screen' }).waitFor({ timeout: 4000 });
});
