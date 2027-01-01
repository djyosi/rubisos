// What a check with real phones would show, as far as a computer can: which messages make a sound, and whether
// walking up to someone is noticed when GPS is as inexact as it is in a street.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { checkArrival } = require('../server/services/arrival');
const { startServer, loginThroughUI } = require('./helpers');

const METRE = 1 / 111195; // degrees of latitude
let server, browser, addresses;
let counter = 0;
before(async () => {
    addresses = http.createServer((req, res) => setTimeout(() => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ address: { house_number: '12', road: 'Finchley Road', city: 'London' } }));
    }, 300)).listen(0);
    await new Promise(resolve => addresses.once('listening', resolve));
    [server, browser] = await Promise.all([startServer({
        NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}`, ARRIVED_AFTER_SECONDS: 1,
        GEOCODER_URL: `http://127.0.0.1:${addresses.address().port}`
    }), chromium.launch()]);
});
after(async () => { await browser?.close(); server?.stop(); addresses?.close(); });

const place = () => ({ lat: 20 + ++counter * 0.2, lng: 5 });
const newPhone = () => `+4477007${String(++counter).padStart(5, '0')}`;
const away = (from, metres) => ({ lat: from.lat + metres * METRE, lng: from.lng });
const KEYS = {
    p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'),
    auth: crypto.randomBytes(16).toString('base64url')
};

async function until(check) {
    for (let i = 0; i < 80; i++) {
        const result = await check();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Never happened: ${check}`);
}

// Someone whose phone can get messages
async function connect(t, name, location) {
    const token = await server.signUp(newPhone(), name);
    const endpoint = `https://web.push.apple.com/${crypto.randomUUID()}`;
    await server.request('POST', '/api/users/push-subscription', { token, body: { subscription: { endpoint, keys: KEYS } } });
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const send = async (event, data) => {
        const reply = await socket.timeout(3000).emitWithAck(event, data);
        assert.equal(reply.success, true, `${event}: ${reply.error}`);
        return reply;
    };
    await send('register', { location });
    const read = (word) => [...server.log().matchAll(new RegExp(`^${word} (\\S+) (.*)$`, 'gm'))].filter(m => m[1] === endpoint).map(m => JSON.parse(m[2]));
    const messages = () => read('PUSH');
    return {
        send, messages,
        options: () => read('PUSH-OPTIONS'), // how each of them was handed to the push service
        // Waits for a message with this in its title, and tells whether it makes a sound
        sound: async title => ((await until(() => messages().findLast(m => m.title.includes(title)))).isSilent ? 'silent' : 'sound')
    };
}

// Everything that can happen in an SOS, and what the two phones and a neighbour's do
async function wholeStory(t, type) {
    const at = place();
    const [caller, helper, neighbour] = await Promise.all([
        connect(t, 'Ann', at), connect(t, 'Hal', away(at, 900)), connect(t, 'Ned', away(at, 500))
    ]);
    const { alert: { alertId } } = await caller.send('send-sos', { type, location: at });
    const heard = { asked: helper.messages()[0].isSilent ? 'silent' : 'sound' };
    await until(() => helper.messages().some(m => m.body.includes('Finchley Road')));
    const walk = metres => helper.send('update-location', { location: { ...away(at, metres), accuracy: 8 } });
    await helper.send('respond-to-alert', { alertId });
    heard.coming = await caller.sound('on the way');
    await walk(200);
    heard.nearby = await caller.sound('is nearby');
    await helper.send('mark-arrived', { alertId });
    heard.early = await caller.sound('says they have arrived');
    await walk(5);
    heard.arrived = await caller.sound('has arrived');
    await helper.send('end-alert', { alertId });
    heard.ended = await caller.sound('ended your alert');
    heard.neighbour = await neighbour.sound('is over');
    return heard;
}

test('an SOS and its news for the caller make a sound, and its end wakes no neighbour', async t => {
    assert.deepEqual(await wholeStory(t, 'medical'), {
        asked: 'sound', coming: 'sound', nearby: 'sound', early: 'sound', arrived: 'sound', ended: 'sound', neighbour: 'silent'
    });
});

test("with a burglar in the house the helpers' phones ring, and the caller's never does", async t => {
    assert.deepEqual(await wholeStory(t, 'break-in'), {
        asked: 'sound', coming: 'silent', nearby: 'silent', early: 'silent', arrived: 'silent', ended: 'silent', neighbour: 'silent'
    });
});

test('a phone without a connection still rings once it is back: the street address does not replace the SOS', async t => {
    const at = place();
    const [caller, neighbour] = await Promise.all([connect(t, 'Ann', at), connect(t, 'Ned', away(at, 300))]);
    const { alert: { alertId } } = await caller.send('send-sos', { type: 'medical', location: at });
    await until(() => neighbour.messages().length === 2);
    await caller.send('cancel-alert', { alertId, reason: 'safe' });
    await until(() => neighbour.options().length === 3);
    const [sos, address, over] = neighbour.options();
    // Push services keep the latest message of each topic for a phone that is off. 32 characters is their limit.
    assert.deepEqual([sos.urgency, sos.TTL, sos.topic.length], ['high', 3600, 32]);
    assert.deepEqual([address.TTL, address.topic], [0, undefined]);
    assert.deepEqual([over.urgency, over.topic], ['normal', sos.topic]); // no need to ring for what is over
});

// Runs client/sw.js without a browser: none lets a test look at its notifications
async function showOnPhone(message, { isIPhone = false } = {}) {
    const listeners = {};
    const shown = [];
    class Notification {}
    if (!isIPhone) Notification.prototype.renotify = false; // iPhones do not know it
    const self = {
        addEventListener: (event, listener) => { listeners[event] = listener; },
        registration: { showNotification: async (title, options) => { shown.push({ title, ...options }); } }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../client/sw.js'), 'utf8'), { self, Notification, fetch: async () => {} });
    const waits = [];
    listeners.push({ data: { json: () => message }, waitUntil: promise => waits.push(promise) });
    await Promise.all(waits);
    assert.equal(shown.length, 1); // a message that shows nothing can cost the permission
    return shown[0];
}

test('the phone shows each message as loud or silent as it was sent, one per SOS', async () => {
    const sos = { title: 'SOS', body: 'Ann needs help', alertId: 'a1' };
    for (const isIPhone of [false, true]) {
        const loud = await showOnPhone(sos, { isIPhone });
        assert.deepEqual([loud.silent, loud.renotify, loud.tag, loud.requireInteraction], [false, true, 'a1', true]);
        const over = await showOnPhone({ ...sos, isSilent: true }, { isIPhone });
        assert.deepEqual([over.silent, over.tag], [true, 'a1']);
    }
});

test('the street address, a moment after the SOS, neither stops its sound nor makes a second one', async () => {
    const address = { title: 'SOS', body: '12 Finchley Road', alertId: 'a1', isSilent: true, isUpdate: true };
    const android = await showOnPhone(address);
    assert.deepEqual([android.silent, android.renotify], [false, false]);
    assert.equal((await showOnPhone(address, { isIPhone: true })).silent, true);
});

// ---- Walking up to someone ----

// The same "random" errors every time. GPS drifts slowly rather than jumping about.
function createGps(typicalError, seed) {
    const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    const normal = () => Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random());
    const drift = [normal() * typicalError, normal() * typicalError];
    return (north, east = 0) => {
        drift.forEach((d, i) => { drift[i] = 0.95 * d + 0.31 * typicalError * normal(); });
        return { lat: 51.5 + (north + drift[0]) * METRE, lng: -0.1 + (east + drift[1]) * METRE / Math.cos(51.5 * Math.PI / 180), accuracy: typicalError * 1.5 };
    };
}

// The share of 400 helpers, standing 2 metres away for a minute, who are noticed without and with a tap
function countNoticed(callerError, helperError) {
    let byItself = 0;
    let byTap = 0;
    for (let seed = 1; seed <= 400; seed++) {
        const caller = createGps(callerError, seed * 7919)(0);
        const gps = createGps(helperError, seed * 104729);
        let closeSince = null;
        for (let second = 0; second <= 60; second += 5) {
            const now = second * 1000;
            const { isThere, isClose } = checkArrival({ ...gps(2), timestamp: now }, caller, now);
            if (second === 0 && isThere) byTap++;
            if (!isClose) closeSince = null;
            else closeSince = closeSince ?? second;
            if (closeSince !== null && second - closeSince >= 10) { byItself++; break; }
        }
    }
    return { byItself: byItself / 400, byTap: byTap / 400 };
}

test('someone at the door is noticed by itself outdoors, and with a tap also where GPS is poor', () => {
    const outdoors = countNoticed(5, 5);
    assert.ok(outdoors.byItself > 0.98 && outdoors.byTap > 0.98, JSON.stringify(outdoors));
    const byTheWindow = countNoticed(12, 6);
    assert.ok(byTheWindow.byItself > 0.85 && byTheWindow.byTap > 0.98, JSON.stringify(byTheWindow));
    const betweenTallHouses = countNoticed(18, 18);
    assert.ok(betweenTallHouses.byTap > 0.95, JSON.stringify(betweenTallHouses));
});

test("when the caller's phone hardly knows where it is, nobody is called arrived by mistake", () => {
    const now = Date.now();
    const helper = { lat: 51.5, lng: -0.1, accuracy: 5, timestamp: now };
    for (const caller of [{ lat: 51.5, lng: -0.1, accuracy: 400 }, { lat: 51.5, lng: -0.1, accuracy: 5, oldSince: now - 600000 }]) {
        const { isThere, isClose, reason } = checkArrival(helper, caller, now);
        assert.deepEqual([isThere, isClose], [false, false]);
        assert.match(reason, /Their phone doesn't know/);
    }
});

test('on screen: walking 400 metres with inexact GPS, first nearby and then arrived, without a tap', async t => {
    const gps = createGps(6, 12345);
    const open = async (name, metres) => {
        const phone = newPhone();
        await server.signUp(phone, name);
        const { lat, lng, accuracy } = gps(metres);
        const context = await browser.newContext({ viewport: { width: 390, height: 664 }, permissions: ['geolocation'],
            geolocation: { latitude: lat, longitude: lng, accuracy } });
        t.after(() => context.close());
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        await loginThroughUI(page, server, phone);
        await page.locator('#connectionBar.connected').waitFor({ state: 'attached' });
        return page;
    };
    const [caller, helper] = await Promise.all([open('Ann', 0), open('Hal', 400)]);
    await helper.evaluate(() => { locationInterval = 100; });
    await caller.click('#sosBtn', { force: true });
    await caller.click('.alert-type-btn[data-type=medical]');
    await caller.click('#sendAlertConfirm');
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();

    const arrived = caller.locator('#arrivedModal.active', { hasText: 'Hal has arrived' });
    const walkTo = async metres => {
        const { lat, lng, accuracy } = gps(metres);
        await helper.context().setGeolocation({ latitude: lat, longitude: lng, accuracy });
        await helper.waitForTimeout(200);
    };
    for (let metres = 350; metres >= 60; metres -= 40) {
        await walkTo(metres);
        assert.equal(await arrived.count(), 0, `said to have arrived at ${metres} metres`);
    }
    await caller.locator('#respondersList .responder-item', { hasText: /Hal is nearby/ }).waitFor();
    for (let i = 0; i < 20 && !(await arrived.count()); i++) await walkTo(3);
    await arrived.waitFor();
    await helper.locator('#endAlertBtn').waitFor();
});
