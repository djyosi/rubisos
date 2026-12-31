// Test mode: an SOS from a tester reaches only the other testers. Everybody else's SOS is real.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');
const { createTestMode } = require('../server/center-test-mode');

const PASSWORD = 'correct horse battery';
const [OPERATOR, SECOND] = ['+447700610001', '+447700610002'];
const HERE = { lat: 40, lng: 20 };
let server, browser, ann, ben, guy, desk;
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function connect(phone, name) {
    const token = await server.signUp(phone, name);
    const socket = io(server.url, { auth: { token }, forceNew: true });
    const got = [];
    socket.onAny((event, data) => got.push({ event, data }));
    const send = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    const { userId } = await send('register', { location: HERE });
    return { phone, token, id: userId, send, socket, asked: () => got.filter(e => e.event === 'incoming-alert').map(e => e.data.alertId) };
}
async function until(check) {
    for (let i = 0; i < 100; i++) {
        const found = await check();
        if (found) return found;
        await wait(50);
    }
    throw new Error(`never: ${check}`);
}
async function centerToken(phone) {
    await server.request('POST', '/api/auth/request-code', { body: { phone } });
    const { data } = await server.request('POST', '/api/center/login', { body: { phone, code: await server.codeFor(phone), password: PASSWORD } });
    return data.token;
}
const sos = async (sender) => (await sender.send('send-sos', { type: 'medical', location: HERE })).alertId;
const end = (sender, alertId) => sender.send('cancel-alert', { alertId, reason: 'safe' });
const switchTo = (body, token = desk.token) => server.request('POST', '/api/center/test-mode', { token, body });

before(async () => {
    [server, browser] = await Promise.all([
        startServer({
            OPERATOR_PHONES: `${OPERATOR},${SECOND}`, CENTER_PASSWORD: PASSWORD,
            NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}`
        }), chromium.launch()
    ]);
    ann = await connect(OPERATOR, 'Yosi iphone');
    ben = await connect('+447700610003', 'Yosi mac');
    guy = await connect('+447700610004', 'Guy');
    const token = await centerToken(OPERATOR);
    const socket = io(`${server.url}/center`, { auth: { token }, forceNew: true });
    desk = { token, socket, act: (action, body) => socket.timeout(3000).emitWithAck(action, body) };
    socket.on('overview', data => { desk.overview = data; });
    socket.on('details', data => { desk.details = data; });
});
after(async () => {
    [ann, ben, guy, desk].forEach(one => one?.socket.disconnect());
    await browser?.close();
    server?.stop();
});

test('an SOS from a tester reaches only testers, by every way there is', async () => {
    const endpoint = 'https://web.push.apple.com/guy';
    const keys = { p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
    await server.request('POST', '/api/users/push-subscription', { token: guy.token, body: { subscription: { endpoint, keys } } });

    assert.equal((await switchTo({ isOn: true, testerIds: [ann.id, ben.id] })).status, 200);
    await until(() => desk.overview?.testMode?.testers.length === 2);
    const alertId = await sos(ann);
    await until(() => ben.asked().includes(alertId));
    await desk.act('ask-more', { alertId, radiusKm: 25 });
    await ann.send('still-need-help', { alertId, more: true });
    assert.equal((await guy.send('register', { location: HERE })).pendingAlert, null);
    assert.equal((await server.request('GET', '/api/alerts/all-active', { token: guy.token })).data.count, 0);
    assert.equal((await guy.send('respond-to-alert', { alertId })).success, false);
    assert.equal((await ann.send('register', {})).activeAlert.isTest, true);
    await until(() => desk.overview.alerts.find(a => a.alertId === alertId)?.isTest); // the center sees it

    // Also when the test mode is switched off while the alert goes on
    await switchTo({ isOn: false });
    await until(() => desk.overview.testMode === null);
    await ann.send('still-need-help', { alertId, more: true });
    await end(ann, alertId);
    await wait(300);
    assert.equal(guy.asked().includes(alertId), false);
    assert.doesNotMatch(server.log(), new RegExp(`PUSH ${endpoint}`));
});

test('an SOS from anyone else is real, and reaches everyone', async () => {
    await switchTo({ isOn: true, testerIds: [ann.id, ben.id] });
    const zed = await connect('+447700610005', 'Zed');
    const alertId = await sos(guy);
    await until(() => [ann, ben, zed].every(person => person.asked().includes(alertId)));
    assert.equal((await guy.send('register', {})).activeAlert.isTest, false);
    await end(guy, alertId);
    zed.socket.disconnect();
});

test('a test that turns out to be real alerts everyone', async () => {
    const alertId = await sos(ann);
    assert.equal(guy.asked().includes(alertId), false);
    const answer = await desk.act('not-a-test', { alertId });
    assert.equal(answer.success, true);
    await until(() => guy.asked().includes(alertId));
    assert.equal((await ann.send('register', {})).activeAlert.isTest, false);
    assert.equal((await desk.act('not-a-test', { alertId })).success, false);
    await end(ann, alertId);
});

test('test alerts are not in the statistics, and every switch is recorded', async () => {
    const total = async () => (await server.request('GET', '/api/center/statistics?days=7&zone=UTC', { token: desk.token })).data.statistics.total;
    const before = await total();
    await end(ann, await sos(ann));
    assert.equal(await total(), before);
    await switchTo({ isOn: false });
    const { data } = await server.request('GET', '/api/center/log', { token: desk.token });
    assert.ok(data.entries.some(e => e.action === 'switched the test mode on for Yosi iphone, Yosi mac'));
    assert.ok(data.entries.some(e => e.action === 'switched the test mode off'));
    await end(ann, await until(async () => { const id = await sos(ann); return guy.asked().includes(id) && id; }));
});

test('only operators can switch it, and it needs two registered testers', async () => {
    const on = { isOn: true, testerIds: [ann.id, ben.id] };
    assert.equal((await switchTo(on, ann.token)).status, 401);
    assert.equal((await switchTo(on, null)).status, 401);
    for (const body of [{}, { isOn: true }, { isOn: true, testerIds: [ann.id] }, { isOn: true, testerIds: [ann.id, 'x'] }, { isOn: 'yes', testerIds: on.testerIds }]) {
        assert.equal((await switchTo(body)).status, 400);
    }
    assert.equal((await server.request('POST', '/api/center/test-mode/find', { token: ann.token, body: { phone: ben.phone } })).status, 401);
    assert.equal((await server.request('POST', '/api/center/test-mode/find', { token: desk.token, body: { phone: '+447700619999' } })).status, 404);
});

test('it is over by itself, and remembers the testers', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 0 });
    const mode = createTestMode({ settings: new Map(), users: new Map() });
    mode.switchOn(['a', 'b'], 'op');
    t.mock.timers.setTime(8 * 60 * 60 * 1000 - 1);
    assert.deepEqual(mode.findTesters('a'), ['a', 'b']);
    assert.equal(mode.findTesters('c'), null);
    t.mock.timers.setTime(8 * 60 * 60 * 1000);
    assert.equal(mode.findTesters('a'), null);
    assert.equal(mode.describe(), null);
    assert.deepEqual(mode.remembered(), ['a', 'b']);
});

test('on screen: choose testers, see the banner, and the caller is told', async t => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    t.after(() => context.close());
    await context.route('**/*tile.openstreetmap.org/**', route => route.fulfill({ status: 204 }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => { page.problem = error; });
    await page.goto(`${server.url}/center`);
    await page.fill('#phone', SECOND);
    await page.click('#requestCode');
    await page.fill('#code', await server.codeFor(SECOND));
    await page.fill('#password', PASSWORD);
    await page.click('#login');
    await page.locator('#desk').waitFor();

    await page.click('#showTest');
    const row = name => page.locator('#testers li', { hasText: name });
    await row('Yosi mac').waitFor(); // remembered
    await row('Yosi mac').locator('button').click();
    await row('Yosi mac').waitFor({ state: 'detached' });
    await page.fill('#testerPhone', '+44 7700 610003');
    await page.click('#testerForm button');
    await row('Yosi mac').waitFor();
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/test-dialog.png` });
    await page.click('#testOn');
    await page.locator('#testBanner', { hasText: 'Yosi iphone, Yosi mac' }).waitFor();

    const phone = await (await browser.newContext({ geolocation: { latitude: 40, longitude: 20 }, permissions: ['geolocation'] })).newPage();
    t.after(() => phone.context().close());
    await loginThroughUI(phone, server, OPERATOR);
    await phone.locator('#screen-home.active').waitFor();
    const alertId = await sos(ann);
    await phone.reload();
    await phone.locator('#aloneWarning', { hasText: 'Test mode: only the testers are alerted. In a real emergency, call 999.' }).waitFor();
    await page.locator(`#alerts .alert[data-id="${alertId}"]`, { hasText: '🧪 Test' }).click();
    await page.locator('#notATest').waitFor();
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/test-mode.png` });
    await page.click('#testOff');
    await page.locator('#testBanner').waitFor({ state: 'hidden' });
    assert.equal(page.problem, undefined);
});
