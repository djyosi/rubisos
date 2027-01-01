// The iPhone app: location while the phone is locked, and messages through Apple. Runs the page with a pretend app.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http2 = require('node:http2');
const path = require('node:path');
const { chromium } = require('playwright');
const { io } = require('socket.io-client');
const APP_NAME = require('../client/app-name');
const applePush = require('../server/services/apple-push');
const { startServer, loginThroughUI } = require('./helpers');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const kmNorth = km => ({ lat: 51.5 + km / 111.2, lng: -0.1 });
const GONE = 'dead'.repeat(16);
const received = []; // what "Apple" got
let apple, appleEnv, server, browser;
let counter = 0;
const nextPhone = () => `+4477008${String(++counter).padStart(5, '0')}`;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

before(async () => {
    apple = http2.createServer();
    apple.on('stream', (stream, headers) => {
        let body = '';
        stream.on('data', chunk => { body += chunk; });
        stream.on('end', () => {
            const token = headers[':path'].split('/').pop();
            received.push({ token, headers, body: JSON.parse(body) });
            stream.respond({ ':status': token === GONE ? 410 : 200 });
            stream.end(token === GONE ? JSON.stringify({ reason: 'Unregistered' }) : '');
        });
    });
    await new Promise(resolve => apple.listen(0, resolve));
    appleEnv = {
        APPLE_PUSH_URL: `http://localhost:${apple.address().port}`,
        APPLE_PUSH_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).replace(/\n/g, '\\n'),
        APPLE_PUSH_KEY_ID: 'KEY123',
        APPLE_TEAM_ID: 'TEAM123'
    };
    server = await startServer({ ARRIVED_AFTER_SECONDS: 1, ...appleEnv });
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    server?.stop();
    apple?.close();
});

async function connect(t, token, km) {
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.close());
    await new Promise(resolve => socket.once('connect', resolve));
    socket.ask = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    await socket.ask('register', { location: kmNorth(km) });
    return socket;
}

const post = (token, km) => server.request('POST', '/api/users/journey-location', { token, body: { location: { ...kmNorth(km), accuracy: 5 } } });

test('the location counts only while the helper is on their way, and the answer says when to stop', async t => {
    const [annToken, benToken] = [await server.signUp(nextPhone(), 'Ann'), await server.signUp(nextPhone(), 'Ben')];
    const [ann, ben] = [await connect(t, annToken, 0), await connect(t, benToken, 2.5)];
    assert.equal((await post(benToken, 0.5)).data.isComing, false);

    const { alertId } = await ann.ask('send-sos', { type: 'medical', location: kmNorth(0) });
    const asked = await ben.ask('respond-to-alert', { alertId });
    assert.match(JSON.stringify(asked), /2\.5 km/, 'the position from before the journey was not kept');

    ben.close(); // the phone is locked
    const progress = new Promise(resolve => ann.once('responder-progress', resolve));
    assert.deepEqual((await post(benToken, 1)).data, { success: true, isComing: true });
    assert.equal((await progress).distance, '1.0 km');

    await ann.ask('cancel-alert', { alertId, reason: 'safe' });
    assert.equal((await post(benToken, 0.9)).data.isComing, false);
});

test('a helper with a locked phone arrives by staying close, also with a little less than the needed time between positions', async t => {
    const [annToken, benToken] = [await server.signUp(nextPhone(), 'Ada'), await server.signUp(nextPhone(), 'Bill')];
    const [ann, ben] = [await connect(t, annToken, 0), await connect(t, benToken, 0.8)];
    const { alertId } = await ann.ask('send-sos', { type: 'medical', location: kmNorth(0) });
    await ben.ask('respond-to-alert', { alertId });
    ben.close();
    const arrived = new Promise(resolve => ann.once('responder-arrived', resolve));
    const answers = [];
    for (let i = 0; i < 3; i++) {
        answers.push((await post(benToken, 0.01)).data.isComing);
        if (i < 2) await wait(700); // ARRIVED_AFTER_SECONDS is 1 here
    }
    assert.deepEqual(answers, [true, true, false]);
    assert.equal((await arrived).status, 'arrived');
});

test('a wrong location or login is refused', async () => {
    const token = await server.signUp(nextPhone(), 'Cat');
    assert.equal((await server.request('POST', '/api/users/journey-location', { token, body: { location: { lat: 'x' } } })).status, 400);
    assert.equal((await post('nonsense', 1)).status, 401);
    assert.equal((await server.request('POST', '/api/users/apple-device', { token, body: { token: '../../x' } })).status, 400);
});

test('Apple gets a signed message for each alert, and a removed app is forgotten', async t => {
    const [annToken, benToken] = [await server.signUp(nextPhone(), 'Amy'), await server.signUp(nextPhone(), 'Bob')];
    const phone = 'ab12'.repeat(16);
    for (const token of [phone.toUpperCase(), GONE]) {
        const { data } = await server.request('POST', '/api/users/apple-device', { token: benToken, body: { token } });
        assert.equal(data.success, true);
    }
    (await connect(t, benToken, 0.3)).close();
    const amy = await connect(t, annToken, 0);
    received.length = 0;
    const { alertId } = await amy.ask('send-sos', { type: 'medical', location: kmNorth(0) });
    for (let i = 0; i < 40 && received.length < 2; i++) await wait(50);

    const { headers, body } = received.find(r => r.token === phone);
    assert.equal(headers['apns-topic'], 'app.helphood.phone');
    assert.equal(headers['apns-collapse-id'], alertId);
    assert.match(body.aps.alert.title, /SOS/);
    assert.equal(body.aps.sound, 'default');
    const [head, claims, signature] = headers.authorization.replace('bearer ', '').split('.');
    assert.ok(crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')));
    assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).iss, 'TEAM123');

    await wait(200);
    received.length = 0;
    await amy.ask('cancel-alert', { alertId, reason: 'safe' });
    for (let i = 0; i < 40 && !received.length; i++) await wait(50);
    await wait(200);
    assert.deepEqual([...new Set(received.map(r => r.token))], [phone]);
});

test('for an iPhone that is off, Apple keeps the SOS and not what completes it', async () => {
    Object.assign(process.env, appleEnv);
    received.length = 0;
    try {
        const message = { title: 'SOS', body: 'Ann needs help', alertId: 'a1' };
        await applePush.send('ab12'.repeat(16), message);
        await applePush.send('ab12'.repeat(16), { ...message, body: '12 Finchley Road', isSilent: true, isUpdate: true });
    } finally {
        Object.keys(appleEnv).forEach(name => { delete process.env[name]; });
    }
    const [sos, update] = received;
    assert.ok(Number(sos.headers['apns-expiration']) > Date.now() / 1000 + 3000);
    assert.equal(update.headers['apns-expiration'], '0');
    assert.deepEqual([sos.body.aps.sound, update.body.aps.sound], ['default', undefined]);
});

// A pretend app around the page, which writes down what the page asks of it
async function openApp(t, { km, pushFails = false }) {
    const context = await browser.newContext();
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('dialog', dialog => dialog.accept());
    await page.addInitScript(({ position, pushFails }) => {
        const calls = window.calls = [];
        const found = { coords: { latitude: position.lat, longitude: position.lng, accuracy: 5 }, timestamp: Date.now() };
        const listeners = {};
        let receive = 'prompt';
        window.Capacitor = {
            isNativePlatform: () => true,
            Plugins: {
                Geolocation: {
                    getCurrentPosition: async () => found,
                    watchPosition: (options, callback) => { setTimeout(() => callback(found)); return 'w1'; },
                    clearWatch: async ({ id }) => { calls.push(`clear ${id}`); }
                },
                JourneyLocation: {
                    start: async ({ url, token }) => { calls.push(`start ${new URL(url).pathname} ${token.length}`); },
                    stop: async () => { calls.push('stop'); }
                },
                PushNotifications: {
                    checkPermissions: async () => ({ receive }),
                    requestPermissions: async () => { receive = 'granted'; return { receive }; },
                    addListener: (name, callback) => { listeners[name] = callback; },
                    register: async () => {
                        if (pushFails) listeners.registrationError({ error: 'no valid aps-environment' });
                        else listeners.registration({ value: 'cd34'.repeat(16) });
                    }
                }
            }
        };
    }, { position: kmNorth(km), pushFails });
    const phone = nextPhone();
    page.token = await server.signUp(phone, 'Dan');
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    return page;
}

test('the app shares in the background from accepting until the alert is over', async t => {
    const caller = await connect(t, await server.signUp(nextPhone(), 'Eve'), 0);
    const page = await openApp(t, { km: 0.8 });
    assert.equal(await page.isVisible('#homeScreenHint'), false);
    await page.waitForFunction(() => calls.at(-1) === 'stop'); // whatever an earlier page had started
    await page.waitForTimeout(300);
    const { alertId } = await caller.ask('send-sos', { type: 'medical', location: kmNorth(0) });
    await page.locator('#incomingAlertModal.active').waitFor();
    assert.equal(await page.evaluate(() => calls.some(call => call.startsWith('start'))), false);
    await page.click('#acceptAlertBtn');
    await page.waitForFunction(() => calls.at(-1) === 'start /api/users/journey-location 64');
    await caller.ask('cancel-alert', { alertId, reason: 'safe' });
    await page.waitForFunction(() => calls.includes('stop') && calls.lastIndexOf('stop') > calls.findIndex(c => c.startsWith('start')));
});

test('the app asks for notifications and says so when it cannot get them', async t => {
    const page = await openApp(t, { km: 50, pushFails: true });
    await page.click('#enableNotificationsBtn');
    await page.locator('#notificationCardText', { hasText: 'cannot get alerts while it is closed' }).waitFor();

    const working = await openApp(t, { km: 50 });
    await working.click('#enableNotificationsBtn');
    await working.locator('#notificationCard').waitFor({ state: 'hidden' });
});

test('the app has the same name and address everywhere', () => {
    const read = file => fs.readFileSync(path.join(__dirname, '../phone-app', file), 'utf8');
    const { appName, appId, server: { url } } = JSON.parse(read('capacitor.config.json'));
    assert.equal(appName, APP_NAME);
    assert.ok(read('ios/App/App/Info.plist').includes(`<string>${APP_NAME}</string>`));
    assert.ok(read('ios/App/App.xcodeproj/project.pbxproj').includes(`PRODUCT_BUNDLE_IDENTIFIER = ${appId};`));
    assert.ok(read('www/offline.html').includes(`'${url}'`));
});
