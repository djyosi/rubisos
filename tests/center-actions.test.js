// What operators of the emergency center can do about an alert, and the statistics.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');
const { describeStatistics } = require('../server/center-statistics');

const PASSWORD = 'correct horse battery';
const SHIFT = Array.from({ length: 20 }, (_, i) => `+4477006002${String(i).padStart(2, '0')}`);
const REMOVABLE = SHIFT[0];
let server, browser;
let counter = 0;
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
// Every test has a place of its own, so that its helpers are not asked by another test
const nextPlace = () => ({ lat: 10 + counter, lng: 20 });
const north = ({ lat, lng }, km) => ({ lat: lat + km / 111.2, lng });

before(async () => {
    [server, browser] = await Promise.all([
        startServer({
            OPERATOR_PHONES: SHIFT.join(), CENTER_PASSWORD: PASSWORD,
            NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}`
        }), chromium.launch()
    ]);
});
after(async () => { await browser?.close(); server?.stop(); });

async function connect(t, name, location) {
    const phone = `+4477008${String(++counter).padStart(5, '0')}`;
    const token = await server.signUp(phone, name);
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const got = [];
    socket.onAny((event, data) => got.push({ event, data }));
    const send = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    await send('register', { location });
    return { phone, token, send, got, last: event => got.findLast(e => e.event === event)?.data };
}

async function operate(t, phone = SHIFT.pop()) {
    await server.request('POST', '/api/auth/request-code', { body: { phone } });
    const { data } = await server.request('POST', '/api/center/login', {
        body: { phone, code: await server.codeFor(phone), password: PASSWORD }
    });
    const socket = io(`${server.url}/center`, { auth: { token: data.token }, forceNew: true });
    t.after(() => socket.disconnect());
    const got = {};
    socket.onAny((event, payload) => { got[event] = payload; });
    return {
        phone, token: data.token, socket,
        act: (action, body) => socket.timeout(3000).emitWithAck(action, body),
        async until(event, matches) {
            for (let i = 0; i < 100; i++) {
                const found = got[event] && matches(got[event]);
                if (found) return found;
                await wait(50);
            }
            throw new Error(`never matched ${event}: ${JSON.stringify(got[event])?.slice(0, 600)}`);
        }
    };
}
const find = (alertId, matches) => ({ alerts }) => alerts.find(a => a.alertId === alertId && matches(a));
const sos = async (sender, location, data = {}) => (
    (await sender.send('send-sos', { type: 'medical', location, ...data })).alertId
);
async function until(check) {
    for (let i = 0; i < 100; i++) {
        const found = check();
        if (found) return found;
        await wait(50);
    }
    throw new Error(`never: ${check}`);
}

test('an operator reaches helpers further away, but cannot keep ringing their phones', async t => {
    const here = nextPlace();
    const [sender, near, far, tooFar] = await Promise.all([
        connect(t, 'Ann', here), connect(t, 'Near', here), connect(t, 'Far', north(here, 8)), connect(t, 'TooFar', north(here, 18))
    ]);
    const desk = await operate(t);
    const alertId = await sos(sender, here);
    const answer = await desk.act('ask-more', { alertId, radiusKm: 10 });
    assert.deepEqual(answer, { success: true, count: 2 });
    await until(() => far.last('incoming-alert')?.alertId === alertId);
    await until(() => near.got.filter(e => e.event === 'incoming-alert').length === 2);
    assert.equal(tooFar.last('incoming-alert'), undefined);
    assert.match((await desk.act('ask-more', { alertId, radiusKm: 25 })).error, /moment ago/);
    assert.equal((await desk.act('ask-more', { alertId, radiusKm: 5000 })).success, false);

    // Asking again later, on a smaller scale, does not make the reach smaller
    await sender.send('still-need-help', { alertId, more: true });
    desk.socket.emit('open-alert', { alertId });
    const details = await desk.until('details', d => d.alertId === alertId && d);
    assert.equal(details.radiusKm, 10);
    assert.ok(details.timeline.some(e => e.type === 'team-asked' && e.count === 2));
    assert.equal((await far.send('respond-to-alert', { alertId })).success, true);
});

test('only one operator handles an alert, and taking over needs to know from whom', async t => {
    const here = nextPlace();
    const sender = await connect(t, 'Ben', here);
    const [a, b] = await Promise.all([operate(t), operate(t)]);
    const alertId = await sos(sender, here);
    const both = await Promise.all([a, b].map(desk => desk.act('handle', { alertId, isHandling: true, instead: null })));
    assert.deepEqual(both.map(r => r.success).sort(), [false, true]);
    const [first, second] = both[0].success ? [a, b] : [b, a];
    await second.until('overview', find(alertId, x => x.handler?.phone === first.phone && x.handler.isHere));

    assert.equal((await second.act('handle', { alertId, isHandling: false })).success, false);
    assert.equal((await second.act('handle', { alertId, isHandling: true, instead: first.phone })).success, true);
    second.socket.disconnect();
    await first.until('overview', find(alertId, x => x.handler?.phone === second.phone && !x.handler.isHere));
});

test('the center sees by name who was alerted, who saw it and who cannot help, and numbers only on request', async t => {
    const here = nextPlace();
    const [sender, ...helpers] = await Promise.all(['Ava', 'Bob', 'Cleo', 'Dov', 'Eve'].map(name => connect(t, name, here)));
    const [bob, cleo, dov, eve] = helpers;
    const stranger = await connect(t, 'Zoe', nextPlace());
    const desk = await operate(t);
    const alertId = await sos(sender, here);
    desk.socket.emit('open-alert', { alertId });
    const names = d => Object.fromEntries(d.asked.map(p => [p.name, p.answer]));
    const before = await desk.until('details', d => d.alertId === alertId && d);
    assert.deepEqual(names(before), { Bob: 'alerted', Cleo: 'alerted', Dov: 'alerted', Eve: 'alerted' });

    await assert.rejects(bob.send('alert-seen', { alertId })); // it needs no answer
    await assert.rejects(cleo.send('alert-declined', { alertId }));
    await assert.rejects(stranger.send('alert-seen', { alertId })); // was not alerted
    await dov.send('respond-to-alert', { alertId });
    await eve.send('respond-to-alert', { alertId });
    await eve.send('withdraw-response', { alertId });
    const after = await desk.until('details', d => d.asked.length === 3 && names(d).Eve === 'withdrew' && d);
    assert.deepEqual(names(after), { Eve: 'withdrew', Bob: 'seen', Cleo: 'declined' });
    assert.equal(after.responders[0].name, 'Dov');
    // Their exact distance is only for the ones who are helping
    assert.deepEqual([after.responders[0].distance, after.asked[0].distance], ['10 m', 'Less than 1 km away']);
    for (const { phone } of [bob, cleo, eve]) assert.equal(JSON.stringify(after).includes(phone), false);

    const { id } = after.asked.find(p => p.name === 'Bob');
    assert.deepEqual(await desk.act('show-number', { alertId, helperId: id }), { success: true, phone: bob.phone });
    assert.equal((await desk.act('show-number', { alertId, helperId: 'someone' })).success, false);
    assert.equal((await desk.act('show-number', { alertId })).success, false);
    const { data } = await server.request('GET', '/api/center/log', { token: desk.token });
    assert.ok(data.entries.some(e => e.action.includes('number of Bob') && e.operator === desk.phone && e.alertId === alertId));
    // Neither the caller nor other helpers learn who saw it
    assert.doesNotMatch(JSON.stringify([sender.got, dov.got]), /seenAt|declinedAt|Cleo/);
});

test('a paused helper gets nothing until they switch themselves on again or the pause is over', async t => {
    const here = nextPlace();
    const [sender, helper, other] = await Promise.all(['Pia', 'Guy', 'Ron'].map(name => connect(t, name, here)));
    const endpoint = 'https://web.push.apple.com/paused';
    const keys = { p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
    await server.request('POST', '/api/users/push-subscription', { token: helper.token, body: { subscription: { endpoint, keys } } });
    const pushes = () => server.log().split('\n').filter(l => l.startsWith(`PUSH ${endpoint}`)).length;
    const alerts = () => helper.got.filter(e => e.event === 'incoming-alert').length;
    const settings = body => server.request('PATCH', '/api/users/settings', { token: helper.token, body });

    const desk = await operate(t);
    const first = await sos(sender, here);
    desk.socket.emit('open-alert', { alertId: first });
    const { id } = await desk.until('details', d => d.alertId === first && d.asked.find(p => p.name === 'Guy'));
    assert.equal((await desk.act('pause-helper', { alertId: first, helperId: 'x', isOn: true })).success, false);
    assert.equal((await desk.act('pause-helper', { alertId: first, helperId: id, isOn: true })).success, true);
    const { pausedUntil } = await desk.until('details', d => d.asked.find(p => p.name === 'Guy' && p.pausedUntil));
    assert.ok(Math.abs(pausedUntil - Date.now() - 8 * 60 * 60 * 1000) < 10000);
    await wait(200);
    const [pushed, alerted] = [pushes(), alerts()];

    // Neither the alert that goes on, nor its end, nor a new one, nor the center asking further away
    await desk.act('ask-more', { alertId: first, radiusKm: 25 });
    await sender.send('cancel-alert', { alertId: first, reason: 'safe' });
    const second = await sos(sender, here);
    await desk.act('ask-more', { alertId: second, radiusKm: 25 });
    await until(() => other.last('incoming-alert')?.alertId === second);
    assert.equal((await helper.send('register', { location: here })).pendingAlert, null);
    await wait(300);
    assert.deepEqual([pushes(), alerts()], [pushed, alerted]);

    // Their own app shows it as "not available". Saving that does not make it last.
    assert.equal((await settings({ canReceiveAlerts: false, pushEnabled: true })).data.user.canReceiveAlerts, false);
    desk.socket.emit('open-alert', { alertId: first });
    await desk.until('details', d => d.alertId === first && d.asked.find(p => p.name === 'Guy' && p.pausedUntil === pausedUntil));
    assert.equal((await settings({ canReceiveAlerts: true })).data.user.canReceiveAlerts, true);
    await sender.send('cancel-alert', { alertId: second, reason: 'safe' });
    const third = await sos(sender, here);
    await until(() => helper.last('incoming-alert')?.alertId === third);
});

test('the pause is over by itself, and does not switch on someone who is not available', () => {
    const { isAvailable } = require('../server/services/availability');
    const adult = { isAdult: true };
    assert.equal(isAvailable({ ...adult, pausedUntil: 1000 }, 999), false);
    assert.equal(isAvailable({ ...adult, pausedUntil: 1000 }, 1000), true);
    assert.equal(isAvailable({ ...adult, canReceiveAlerts: false, pausedUntil: 1000 }, 1000), false);
    assert.equal(isAvailable(adult), true);
});

test('notes are kept for the center, and the phone app never gets them', async t => {
    const here = nextPlace();
    const [sender, helper] = await Promise.all([connect(t, 'Cat', here), connect(t, 'Dan', here)]);
    const desk = await operate(t);
    const alertId = await sos(sender, here);
    assert.equal((await desk.act('add-note', { alertId, text: '  ' })).success, false);
    await desk.act('add-note', { alertId, text: 'Ambulance called 14:32' });
    await helper.send('respond-to-alert', { alertId });
    await sender.send('cancel-alert', { alertId, reason: 'safe' });
    assert.equal((await desk.act('add-note', { alertId, text: 'All good' })).success, true); // also afterwards
    desk.socket.emit('open-alert', { alertId });
    const { timeline } = await desk.until('details', d => d.alertId === alertId && d);
    assert.deepEqual(timeline.filter(e => e.type === 'note').map(e => e.text), ['Ambulance called 14:32', 'All good']);
    const seen = JSON.stringify([sender.got, helper.got, await sender.send('register', {}),
        (await server.request('GET', '/api/alerts/history', { token: sender.token })).data]);
    assert.doesNotMatch(seen, /Ambulance|All good/);
});

test('an operator ends an alert: helpers turn back, and the caller can reopen it', async t => {
    const here = nextPlace();
    const [sender, helper] = await Promise.all([connect(t, 'Eli', here), connect(t, 'Flo', here)]);
    const desk = await operate(t);
    const alertId = await sos(sender, here);
    await helper.send('respond-to-alert', { alertId });
    await desk.act('handle', { alertId, isHandling: true });
    assert.equal((await desk.act('end-alert', { alertId })).success, false);
    assert.equal((await desk.act('end-alert', { alertId, why: 'other' })).success, false); // needs an explanation
    assert.equal((await desk.act('end-alert', { alertId, why: 'emergency-services', text: 'Crew 12 is there' })).success, true);

    const over = await until(() => helper.last('alert-over'));
    assert.equal(over.title, 'The emergency services are helping Eli');
    assert.match(over.message, /turn back/);
    const state = await until(() => { const s = sender.last('alert-state'); return s?.question === 'ended' && s; });
    assert.equal(state.endedBy, 'The HelpHood team');
    assert.doesNotMatch(JSON.stringify([sender.got, helper.got]), /Crew 12|\+44770060/); // nor who the operator is
    assert.match((await desk.act('ask-more', { alertId, radiusKm: 3 })).error, /already ended/);

    assert.equal((await sender.send('reopen-alert', { alertId })).success, true);
    const alert = await desk.until('overview', find(alertId, a => a.situation === 'coming'));
    assert.equal(alert.handler, null);

    await desk.act('end-alert', { alertId, why: 'safe' });
    const { whoKnows } = await sender.send('cancel-alert', { alertId }); // "yes, I am safe"
    assert.equal(whoKnows.reason, 'ended'); // a wording the phone app knows
});

test('helpers at a dangerous alert are still told to be careful when the center ends it', async t => {
    const here = nextPlace();
    const [sender, helper] = await Promise.all([connect(t, 'Gus', here), connect(t, 'Hana', here)]);
    const desk = await operate(t);
    const alertId = await sos(sender, here, { type: 'violence' });
    await helper.send('respond-to-alert', { alertId });
    await desk.act('end-alert', { alertId, why: 'safe' });
    const over = await until(() => helper.last('alert-over'));
    assert.match(over.message, /If something feels wrong/);
    assert.equal(over.senderPhone, sender.phone);
});

test('the message that the center ended an alert makes no sound where a noise is dangerous', async t => {
    const desk = await operate(t);
    for (const type of ['medical', 'violence']) {
        const here = nextPlace();
        const sender = await connect(t, 'Hugo', here);
        const endpoint = `https://web.push.apple.com/center-${type}`;
        const keys = {
            p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url')
        };
        await server.request('POST', '/api/users/push-subscription', { token: sender.token, body: { subscription: { endpoint, keys } } });
        const alertId = await sos(sender, here, { type });
        await desk.act('end-alert', { alertId, why: 'safe' });
        const line = await until(() => server.log().split('\n').find(l => l.startsWith(`PUSH ${endpoint}`) && l.includes('ended your alert')));
        assert.equal(JSON.parse(line.slice(line.indexOf('{'))).isSilent, type === 'violence');
    }
});

test('every action is recorded, needs an open login, and the phone app cannot do it', async t => {
    const here = nextPlace();
    const sender = await connect(t, 'Ida', here);
    const desk = await operate(t, REMOVABLE);
    const alertId = await sos(sender, here);
    await assert.rejects(sender.send('end-alert-by-team', { alertId }));
    assert.equal((await sender.send('end-alert', { alertId, why: 'safe' })).success, false);
    await desk.act('handle', { alertId, isHandling: true });
    await desk.act('ask-more', { alertId, radiusKm: 3 });
    await desk.act('add-note', { alertId, text: 'x' });
    await desk.act('end-alert', { alertId, why: 'false-alarm' });
    const { data } = await server.request('GET', '/api/center/log', { token: desk.token });
    const mine = data.entries.filter(e => e.alertId === alertId && e.operator === desk.phone).map(e => e.action).sort();
    assert.deepEqual(mine, ['added a note to the alert', 'alerted more helpers for the alert', 'ended the alert', 'started handling the alert']);
    for (const bad of [undefined, null, {}, { alertId: 'nope' }, { alertId: { $gt: '' } }]) {
        assert.equal((await desk.act('add-note', bad)).success, false);
    }
});

// ---- Statistics ----

const MINUTE = 60 * 1000;
const NOW = Date.UTC(2026, 6, 15, 12); // a Wednesday
function pastAlert({ daysAgo = 1, hour = 21, type = 'medical', at = { lat: 51.5, lng: -0.1 }, coming, arrived, end = 'safe', why, address }) {
    const createdAt = new Date(Date.UTC(2026, 6, 15 - daysAgo, hour));
    const event = (name, minutes) => (minutes === undefined ? [] : [{ type: name, at: createdAt.getTime() + minutes * MINUTE }]);
    return {
        type, createdAt, location: at, streetAddress: address,
        status: end === 'active' ? 'active' : end === 'false-alarm' ? 'cancelled' : 'resolved',
        end: end === 'active' ? undefined : { reason: end, why }, responders: [],
        timeline: [{ type: 'sent', at: createdAt.getTime() }, ...event('coming', coming), ...event('arrived', arrived)]
    };
}
const count = (list) => Object.fromEntries(list.filter(i => i.count).map(i => [i.name, i.count]));
const describe = (list, users = [], options = {}) => describeStatistics({
    alerts: new Map(list.map((a, i) => [i, a])), users: new Map(users.map((u, i) => [i, u])),
    days: 30, zone: 'Europe/London', now: NOW, ...options
});

test('statistics count alerts, false alarms, times and alerts without help', () => {
    const result = describe([
        pastAlert({ coming: 1, arrived: 5 }), pastAlert({ coming: 3, arrived: 9, type: 'fire' }), pastAlert({ coming: 20 }),
        pastAlert({}), pastAlert({ end: 'active' }), // still going on: not without help yet
        pastAlert({ end: 'false-alarm' }), pastAlert({ end: 'team', why: 'false-alarm' }),
        pastAlert({ daysAgo: 40, coming: 1 })
    ]);
    assert.equal(result.total, 5);
    assert.equal(result.falseAlarms, 2);
    assert.equal(result.withoutHelp, 1);
    assert.equal(result.ended, 4);
    assert.deepEqual(result.accepted, { median: 180, count: 3 });
    assert.deepEqual(result.arrived, { median: 420, count: 2 });
    assert.deepEqual(count(result.byType), { medical: 4, fire: 1 });
});

test('hours and days follow the clock of the operator', () => {
    const late = [pastAlert({ hour: 23 })]; // Tuesday 23:00 UTC is Wednesday 00:00 in London in summer
    assert.deepEqual(count(describe(late).byHour), { '00': 1 });
    assert.deepEqual(count(describe(late).byDay), { Wed: 1 });
    assert.deepEqual(count(describe(late, [], { zone: 'UTC' }).byDay), { Tue: 1 });
});

test('areas show where there are many alerts and few helpers', () => {
    const [city, village] = [{ lat: 51.507, lng: -0.1 }, { lat: 52.507, lng: -1 }];
    const helper = (currentLocation, extra) => ({ currentLocation: { ...currentLocation, timestamp: new Date(NOW - MINUTE) }, ...extra });
    const { areas } = describe([
        pastAlert({ at: village, address: 'Near 1 Mill Lane, Little Village, LV1 1AA, United Kingdom' }),
        pastAlert({ at: village }), pastAlert({ at: city })
    ], [
        helper(city), helper(city), helper(city), helper(village), helper(village, { canReceiveAlerts: false }),
        { currentLocation: { ...village, timestamp: new Date(NOW - 40 * 24 * 60 * MINUTE) } }, {}
    ]);
    assert.deepEqual(areas.map(({ alerts, helpers, hasFewHelpers }) => [alerts, helpers, hasFewHelpers]), [[2, 1, true], [1, 3, false]]);
    assert.equal(areas[0].name, 'Little Village, LV1 1AA, United Kingdom'); // without the house
});

test('statistics are only for operators', async t => {
    const user = await connect(t, 'Joe', nextPlace());
    const desk = await operate(t);
    const ask = (token, query = 'days=30&zone=Europe/London') => server.request('GET', `/api/center/statistics?${query}`, { token });
    assert.equal((await ask(user.token)).status, 401);
    assert.equal((await ask()).status, 401);
    const { status, data } = await ask(desk.token);
    assert.equal(status, 200);
    assert.equal(data.statistics.byHour.length, 24);
    for (const query of ['', 'days=5&zone=UTC', 'days=7&zone=Mars', 'days=7']) assert.equal((await ask(desk.token, query)).status, 400, query);
});

// ---- On screen ----

async function openCenter(t) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    t.after(() => context.close());
    await context.route('**/*tile.openstreetmap.org/**', route => route.fulfill({ status: 204 }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => { page.problem = error; });
    await page.goto(`${server.url}/center`);
    const operator = SHIFT.pop();
    await page.fill('#phone', operator);
    await page.click('#requestCode');
    await page.fill('#code', await server.codeFor(operator));
    await page.fill('#password', PASSWORD);
    await page.click('#login');
    await page.locator('#desk').waitFor();
    return page;
}
const shoot = (page, name) => process.env.SCREENSHOTS && page.screenshot({ path: `${process.env.SCREENSHOTS}/${name}.png` });

test('on screen: handle an alert, write a note, alert more helpers and end it', async t => {
    const page = await openCenter(t);
    const here = nextPlace();
    // Leo has an emergency too, so only Mia can be asked
    const [sender, other] = await Promise.all([connect(t, 'Kim', here), connect(t, 'Leo', here), connect(t, 'Mia', here)]);
    const alertId = await sos(sender, here);
    const otherId = await sos(other, here);
    const card = id => page.locator(`#alerts .alert[data-id="${id}"]`);
    await card(alertId).click();
    await page.click('#handle');
    await card(alertId).filter({ hasText: 'You are handling this' }).waitFor();

    // A half-written note survives updates, and stays with its alert
    await page.fill('#note', 'Ambulance <b>called</b>');
    await card(otherId).click();
    await page.locator('#summary', { hasText: 'Leo' }).waitFor();
    assert.equal(await page.inputValue('#note'), '');
    await card(alertId).click();
    await page.locator('#summary', { hasText: 'Kim' }).waitFor();
    await wait(1500);
    assert.equal(await page.inputValue('#note'), 'Ambulance <b>called</b>');
    await page.click('#noteForm button');
    await page.locator('#history', { hasText: 'Ambulance <b>called</b>' }).waitFor();
    assert.equal(await page.inputValue('#note'), '');

    await page.selectOption('#radius', '10');
    await page.click('#askForm button');
    await page.locator('#result', { hasText: '1 helper asked' }).waitFor();
    await page.click('#ending summary');
    await shoot(page, 'actions');
    await page.selectOption('#why', 'safe');
    await page.click('#endForm button');
    await card(alertId).waitFor({ state: 'detached' });
    await page.locator('#history', { hasText: 'ended the alert: the caller is safe' }).waitFor();
    assert.equal(await page.locator('#activeActions').isVisible(), false);
    assert.equal(await page.locator('#noteForm').isVisible(), true);

    // Reopened by the caller: it is back, and it sounds
    const sounds = await page.evaluate(() => soundsPlayed);
    await sender.send('reopen-alert', { alertId });
    await card(alertId).waitFor();
    await page.waitForFunction(before => soundsPlayed > before, sounds);
    assert.equal(page.problem, undefined);
});

test('on screen: an alert counts as seen only when it is in front of someone', async t => {
    const page = await openCenter(t);
    const here = nextPlace();
    const context = await browser.newContext({ geolocation: { latitude: here.lat, longitude: here.lng }, permissions: ['geolocation'] });
    t.after(() => context.close());
    const helper = await context.newPage();
    const phone = `+4477008${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, 'Noa <b>x</b>');
    await loginThroughUI(helper, server, phone);
    await helper.locator('#screen-home.active').waitFor();
    await wait(500);
    // The phone is locked, or another app is open
    const setHidden = hidden => helper.evaluate(value => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
        document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    await setHidden(true);

    const sender = await connect(t, 'Oz', here);
    const alertId = await sos(sender, here);
    await page.locator(`#alerts .alert[data-id="${alertId}"]`).click();
    const row = page.locator('#history li', { hasText: 'Noa <b>x</b>' });
    await helper.locator('#incomingAlertModal.active').waitFor();
    await wait(1500);
    await row.filter({ hasText: 'has not opened it yet' }).waitFor();
    await setHidden(false);
    await row.filter({ hasText: 'Saw it at' }).waitFor();

    assert.equal((await page.textContent('#details')).includes(phone), false);
    await row.locator('button', { hasText: 'Show number' }).click();
    await page.locator(`#history a[href="tel:${phone}"]`).waitFor();
    await row.locator('button', { hasText: 'Pause alerts for 8 hours' }).click();
    await row.filter({ hasText: 'Gets no alerts until' }).waitFor();
    await shoot(page, 'paused');
    await row.locator('button', { hasText: 'Alert them again' }).click();
    await row.filter({ hasNotText: 'Gets no alerts until' }).waitFor();
    await helper.click('#declineAlertBtn');
    await row.filter({ hasText: "Can't help" }).waitFor();
    assert.equal(page.problem, undefined);
});

test('on screen: the statistics open, and give way to a new alert', async t => {
    const page = await openCenter(t);
    const here = nextPlace();
    const sender = await connect(t, 'Mia', here);
    await page.click('#showStatistics');
    await page.locator('#numbers .tile').first().waitFor();
    assert.equal(await page.locator('.column').count(), 24);
    await shoot(page, 'statistics');
    await page.locator('#numbers table button').first().click();
    await page.locator('#live').waitFor();
    await page.click('#showStatistics');
    await page.locator('#numbers .tile').first().waitFor();
    const alertId = await sos(sender, here);
    await page.locator(`#alerts .alert[data-id="${alertId}"]`).waitFor(); // visible, so the statistics are gone
    assert.equal(page.problem, undefined);
});
