// At night the people who are awake are asked first. Sleeping ones are woken only when nobody else comes.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');
const { isAsleep, cleanSleep } = require('../server/services/sleep');

const WAIT = 3; // seconds until sleeping people are woken, and the least the server waits
let server, browser;
let counter = 0;
const nextPhone = () => `+4477008${String(++counter).padStart(5, '0')}`;
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
    for (let i = 0; i < 200; i++) {
        if (check()) return;
        await wait(50);
    }
    throw new Error(`never: ${check}`);
}
const endpointOf = (name) => `https://web.push.apple.com/${name}`;
const pushesTo = (name) => [...server.log().matchAll(/PUSH (\S+) (.*)/g)]
    .filter(m => m[1] === endpointOf(name)).map(m => JSON.parse(m[2]));

before(async () => {
    [server, browser] = await Promise.all([startServer({
        NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}`, WIDEN_AFTER_SECONDS: WAIT
    }), chromium.launch()]);
});
after(async () => { await browser?.close(); server?.stop(); });

// Asleep now, wherever the clock is
const clock = (hours) => new Date(Date.now() + hours * 3600000).toISOString().slice(11, 16);
const NIGHT = { isOn: true, from: clock(-2), to: clock(2), canWake: true };

// km: how far north of this test's own place
const newPlace = () => 30 + ++counter * 0.2;
async function connect(t, name, place, { km = 0, sleep } = {}) {
    const phone = nextPhone();
    const token = await server.signUp(phone, name);
    const keys = { p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
    await server.request('POST', '/api/users/push-subscription', { token, body: { subscription: { endpoint: endpointOf(name), keys } } });
    if (sleep) assert.equal((await settings(token, { sleep })).status, 200);
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const got = [];
    socket.onAny((event, data) => got.push({ event, data }));
    const send = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    await send('register', { location: { lat: place + km / 111.2, lng: 10 }, timeZone: 'UTC' });
    return { name, phone, token, send, socket, asked: () => got.filter(e => e.event === 'incoming-alert').map(e => e.data) };
}
const settings = (token, body) => server.request('PATCH', '/api/users/settings', { token, body });
const sos = async (sender, place) => (await sender.send('send-sos', { type: 'medical', location: { lat: place, lng: 10 } })).alertId;

test('sleep times cross midnight and follow the time zone of the phone', () => {
    const at = (text) => Date.parse(`2027-01-10T${text}:00Z`);
    const user = { timeZone: 'UTC', sleep: { isOn: true, from: '23:00', to: '07:00' } };
    assert.deepEqual(['22:59', '23:00', '03:00', '06:59', '07:00'].map(time => isAsleep(user, at(time))), [false, true, true, true, false]);
    assert.equal(isAsleep({ ...user, timeZone: 'Asia/Tokyo' }, at('15:00')), true); // midnight there
    assert.equal(isAsleep({ ...user, timeZone: undefined }, at('03:00')), false);
    assert.equal(isAsleep({ timeZone: 'UTC' }, at('03:00')), true, 'on for people who never chose');
    for (const wrong of [{ from: '24:00' }, { from: '07:00' }, { isOn: 1 }, { canWake: undefined }]) {
        assert.equal(cleanSleep({ ...NIGHT, from: '23:00', to: '07:00', ...wrong }), null);
    }
});

test('with someone awake nobody is woken at first, and not at all once they come', async t => {
    const place = newPlace();
    const [amy, bo, zed] = [await connect(t, 'amy', place), await connect(t, 'bo', place), await connect(t, 'zed', place, { sleep: NIGHT })];
    const { nearbyCount, asleepCount } = await amy.send('get-stats', {});
    assert.deepEqual([nearbyCount, asleepCount], [1, 1]);
    const alertId = await sos(amy, place);
    await bo.send('respond-to-alert', { alertId });
    await wait(WAIT * 1000 + 600);
    assert.equal(bo.asked().length, 1);
    assert.equal(zed.asked().length, 0);
    await amy.send('cancel-alert', { alertId, reason: 'safe' });
    assert.deepEqual(pushesTo('zed'), []); // also nothing about the end
});

test('when nobody who is awake comes, the closest sleeping people are woken, never those who refuse', async t => {
    const place = newPlace();
    const cy = await connect(t, 'cy', place);
    const dot = await connect(t, 'dot', place);
    const sleepers = [];
    for (let i = 0; i < 6; i++) sleepers.push(await connect(t, `sleeper${i}`, place, { km: 2.5 - i * 0.4, sleep: NIGHT }));
    const never = await connect(t, 'never', place, { sleep: { ...NIGHT, canWake: false } });
    const far = await connect(t, 'far', place, { km: 4, sleep: NIGHT });

    const alertId = await sos(cy, place);
    await wait(300);
    assert.equal(sleepers.some(s => s.asked().length), false);
    await until(() => sleepers[5].asked().length);
    await wait(100);
    assert.deepEqual(sleepers.map(s => s.asked().length), [0, 1, 1, 1, 1, 1]); // all but the one furthest away
    assert.match(pushesTo('sleeper5')[0].body, /Sorry to wake you/);
    assert.ok(!pushesTo('sleeper5')[0].isSilent);
    await until(() => sleepers[0].asked().length === 1); // still nobody: the next ones

    // Asked again, they hear nothing
    await cy.send('still-need-help', { alertId, more: true });
    await until(() => pushesTo('sleeper5').at(-1).isSilent === true);
    await until(() => sleepers[5].asked().at(-1).isQuiet === true);
    assert.ok(!pushesTo('dot').at(-1).isSilent);
    assert.deepEqual([never.asked(), far.asked()], [[], []]);

    // Someone who can't help hears nothing more at all
    sleepers[5].socket.emit('alert-declined', { alertId });
    dot.socket.emit('alert-declined', { alertId });
    await wait(200);
    const before = pushesTo('dot').length;
    await cy.send('still-need-help', { alertId, more: true });
    assert.equal(pushesTo('dot').length, before);
    await cy.send('cancel-alert', { alertId, reason: 'safe' });
    assert.equal(pushesTo('dot').at(-1).isSilent, true); // the end takes the place of the SOS, without a sound
});

test('when everybody sleeps, someone is woken at once', async t => {
    const place = newPlace();
    const [eve, flo] = [await connect(t, 'eve', place), await connect(t, 'flo', place, { sleep: NIGHT })];
    await sos(eve, place);
    await until(() => flo.asked().length === 1);
});

test('someone who can no longer come is replaced, if need be by waking people', async t => {
    const place = newPlace();
    const [gil, hal, ira] = [await connect(t, 'gil', place), await connect(t, 'hal', place), await connect(t, 'ira', place, { sleep: NIGHT })];
    const alertId = await sos(gil, place);
    await hal.send('respond-to-alert', { alertId });
    await wait(WAIT * 1000 + 300);
    assert.equal(ira.asked().length, 0);
    await hal.send('withdraw-response', { alertId });
    await until(() => ira.asked().length === 1);
});

test('sleep times and a pause are set in the app, and a pause is clear on the home screen', async t => {
    const phone = nextPhone();
    const token = await server.signUp(phone, 'Jo');
    const context = await browser.newContext({ viewport: { width: 390, height: 664 }, deviceScaleFactor: 2, permissions: ['geolocation'], geolocation: { latitude: 10, longitude: 10 } });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    assert.equal(await page.locator('#noAlertsCard').isVisible(), false);
    await page.evaluate(() => navigateTo('settings'));
    await page.check('#sleepOn');
    await page.fill('#sleepFrom', '22:30');
    await page.fill('#sleepTo', '06:15');
    await page.uncheck('#sleepWake');
    await page.evaluate(() => saveSettings());
    await page.locator('#toast', { hasText: 'Settings saved' }).waitFor();
    await page.reload();
    await page.locator('#screen-home.active').waitFor();
    await page.evaluate(() => navigateTo('settings'));
    assert.deepEqual(await page.evaluate(() => ['sleepFrom', 'sleepTo'].map(id => document.getElementById(id).value)), ['22:30', '06:15']);
    assert.equal(await page.isChecked('#sleepWake'), false);
    if (process.env.SHOTS) { await page.locator('#sleepSettings').scrollIntoViewIfNeeded(); await page.screenshot({ path: `${process.env.SHOTS}/settings.png`, fullPage: true }); }

    await page.click('#pauseBtn');
    await page.locator('#toast', { hasText: 'No alerts until' }).waitFor();
    await page.evaluate(() => { currentUser.pausedUntil = 1; }); // over, as far as this phone knows: it asks the server
    await page.waitForFunction(() => currentUser.pausedUntil > Date.now(), null, { timeout: 15000 });
    await page.evaluate(() => saveSettings()); // must not end or lengthen the pause
    await page.waitForTimeout(300);
    await page.evaluate(() => navigateTo('home'));
    await page.locator('#noAlertsCard', { hasText: 'paused until' }).waitFor();
    if (process.env.SHOTS) { await page.waitForTimeout(3500); await page.screenshot({ path: `${process.env.SHOTS}/paused.png` }); }
    await page.click('#noAlertsEnd');
    await page.locator('#noAlertsCard').waitFor({ state: 'hidden' });
    assert.equal((await settings(token, { sleep: null })).status, 400);
});
