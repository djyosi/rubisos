// A helper is nearby, or has arrived, when their location says so. A tap alone is not enough.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

const METRE = 1 / 111195; // degrees of latitude
let server, browser;
let counter = 0;
before(async () => {
    [server, browser] = await Promise.all([
        startServer({ NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}`, ARRIVED_AFTER_SECONDS: 1 }), chromium.launch()
    ]);
});
after(async () => { await browser?.close(); server?.stop(); });

const place = () => ({ lat: 20 + ++counter * 0.2, lng: 5 });
const newPhone = () => `+4477007${String(++counter).padStart(5, '0')}`;
const away = (from, metres, accuracy) => ({ lat: from.lat + metres * METRE, lng: from.lng, ...(accuracy && { accuracy }) });
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function connect(t, name, location) {
    const phone = newPhone();
    const token = await server.signUp(phone, name);
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const events = [];
    socket.onAny((event, data) => events.push({ event, data }));
    const send = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    await send('register', { location });
    return { phone, send, all: event => events.filter(e => e.event === event).map(e => e.data) };
}

// A caller, and a helper who is this far away and coming
async function start(t, metres, type = 'medical') {
    const at = place();
    const caller = await connect(t, 'Ann', at);
    const helper = await connect(t, 'Hal', metres === null ? undefined : away(at, metres));
    const { alert: { alertId } } = await caller.send('send-sos', { type, location: at });
    assert.equal((await helper.send('respond-to-alert', { alertId })).success, true);
    return {
        at, caller, helper, alertId,
        move: (metres, accuracy) => helper.send('update-location', { location: away(at, metres, accuracy) }),
        tap: (metres, accuracy) => helper.send('mark-arrived', { alertId, ...(metres !== undefined && { location: away(at, metres, accuracy) }) }),
        seen: async () => { await sleep(100); return caller.all('alert-state').at(-1).responders[0]; }
    };
}

test('a tap far away does not count as arrived, and the caller is told what the location says', async t => {
    const { helper, caller, tap, seen, alertId } = await start(t, 2000);
    const answer = await tap(1200);
    assert.deepEqual([answer.success, answer.isConfirmed, answer.journey.status, answer.journey.saysArrived], [true, false, 'coming', true]);
    assert.match(answer.reason, /1\.2 km/);
    const hal = await seen();
    assert.deepEqual([hal.status, hal.saysArrived, hal.distance], ['coming', true, '1.2 km']);
    assert.equal(caller.all('responder-arrived').length, 0);
    const state = caller.all('alert-state').at(-1);
    assert.notEqual(state.question, 'arrived');
    assert.equal(state.canAskMore, false); // others can still join, as nobody is there yet
    assert.equal((await helper.send('end-alert', { alertId })).success, false);
});

test('a tap close by counts, with some room for weak GPS', async t => {
    for (const [metres, accuracy, isConfirmed] of [[45, 10, true], [90, 45, true], [90, 10, false], [120, 90, false], [20, 1500, false]]) {
        const { tap } = await start(t, 900);
        assert.equal((await tap(metres, accuracy)).isConfirmed, isConfirmed, `${metres} m, accurate to ${accuracy} m`);
    }
});

test('a tap without any location is not confirmed either', async t => {
    const { tap } = await start(t, null);
    const answer = await tap();
    assert.equal(answer.isConfirmed, false);
    assert.match(answer.reason, /location/i);
});

test('after a tap that was too early, getting there confirms it', async t => {
    const { tap, move, seen } = await start(t, 2000);
    await tap(1000);
    await move(40);
    assert.equal((await seen()).status, 'arrived');
});

test('first nearby, then arrived, without any tap', async t => {
    const { caller, helper, move, seen } = await start(t, 2000);
    await move(600);
    assert.deepEqual([(await seen()).isNear, caller.all('responder-progress').at(-1).isNear], [false, false]);
    await move(250);
    const progress = caller.all('responder-progress').at(-1);
    assert.deepEqual([progress.isNear, progress.isAlmostThere, progress.distance, progress.status], [true, true, '250 m', 'coming']);
    await move(20);
    await sleep(1200);
    assert.equal(caller.all('responder-arrived').length, 0); // may be passing by, with the phone locked
    await move(15);
    await sleep(100);
    assert.equal(caller.all('responder-arrived').length, 1);
    assert.equal(helper.all('journey-moved').at(-1).journey.status, 'arrived');
});

test('driving past is not arriving', async t => {
    const { caller, move } = await start(t, 2000);
    await move(20);
    await sleep(1200);
    await move(200);
    await move(20);
    await sleep(100);
    assert.equal(caller.all('responder-arrived').length, 0);
});

test('a neighbour who is close when they accept has to say that they are there', async t => {
    const { caller, move, tap } = await start(t, 25);
    await move(20);
    await sleep(1200);
    await move(20);
    assert.equal(caller.all('responder-arrived').length, 0);
    assert.equal((await tap(20)).isConfirmed, true);
});

test('the caller can confirm what the location cannot, and nobody else can', async t => {
    const { caller, helper, tap, seen, alertId } = await start(t, 2000);
    assert.equal((await caller.send('confirm-arrival', { alertId, phone: helper.phone })).success, false); // did not say so
    await tap(1000);
    assert.equal((await helper.send('confirm-arrival', { alertId, phone: helper.phone })).success, false);
    assert.equal((await caller.send('confirm-arrival', { alertId, phone: helper.phone })).success, true);
    const hal = await seen();
    assert.deepEqual([hal.status, hal.isArrivalSeen], ['arrived', true]);
    assert.equal(helper.all('journey-moved').at(-1).journey.status, 'arrived');
});

test('on screen: nearby, a tap too early, and arrived', async t => {
    const at = place();
    const open = async (name, location) => {
        const phone = newPhone();
        await server.signUp(phone, name);
        const context = await browser.newContext({ viewport: { width: 390, height: 664 }, permissions: ['geolocation'],
            geolocation: { latitude: location.lat, longitude: location.lng, accuracy: 5 } });
        t.after(() => context.close());
        const page = await context.newPage();
        page.setDefaultTimeout(5000);
        await loginThroughUI(page, server, phone);
        await page.locator('#screen-home.active').waitFor();
        await page.waitForTimeout(400);
        await page.evaluate(() => { locationInterval = 200; });
        return page;
    };
    const [caller, helper] = await Promise.all([open('Ann', at), open('Hal', away(at, 2500))]);
    const move = metres => helper.context().setGeolocation({ latitude: at.lat + metres * METRE, longitude: at.lng, accuracy: 5 });
    const card = hasText => caller.locator('#respondersList .responder-item', { hasText }).waitFor();
    await caller.click('#sosBtn', { force: true });
    await caller.click('.alert-type-btn[data-type=medical]');
    await caller.click('#sendAlertConfirm');
    await helper.click('#acceptAlertBtn');
    await card(/Hal is on the way to you.*2\.5 km away/s);

    await helper.click('#markArrivedBtn');
    await helper.locator('#navClaimNote', { hasText: 'not confirmed' }).waitFor();
    await card(/Hal says they have arrived.*Not confirmed.*2\.5 km away/s);
    assert.equal(await caller.locator('#arrivedModal.active').count(), 0);

    await move(240);
    await card(/240 m away/);
    await move(15);
    await caller.locator('#arrivedModal.active', { hasText: 'Hal has arrived' }).waitFor();
    await helper.locator('#endAlertBtn').waitFor();
});

test('on screen: the caller confirms that the helper is there', async t => {
    const at = place();
    const phone = newPhone();
    await server.signUp(phone, 'Ann');
    const context = await browser.newContext({ permissions: ['geolocation'], geolocation: { latitude: at.lat, longitude: at.lng } });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    const helper = await connect(t, 'Hal', away(at, 800));
    await page.click('#sosBtn', { force: true });
    await page.click('.alert-type-btn[data-type=medical]');
    await page.click('#sendAlertConfirm');
    await page.locator('#activeAlertSection').waitFor();
    const alertId = await page.evaluate(() => currentAlertId);
    await helper.send('respond-to-alert', { alertId });
    await helper.send('mark-arrived', { alertId });
    await page.click('#respondersList .confirm-arrival');
    await page.locator('#respondersList', { hasText: 'Hal has arrived' }).waitFor();
    assert.equal(await page.locator('#arrivedModal.active').count(), 0); // they know
});
