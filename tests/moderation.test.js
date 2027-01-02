// Only adults help, people can report each other and be kept apart, and the emergency center can block someone.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');
const { isUnderage } = require('../server/services/availability');

const PASSWORD = 'correct horse battery';
const SHIFT = Array.from({ length: 9 }, (_, i) => `+44770060030${i}`);
const OPERATOR = '+447700600399';
let server, browser;
let counter = 0;
before(async () => {
    [server, browser] = await Promise.all([
        startServer({ OPERATOR_PHONES: [...SHIFT, OPERATOR].join(), CENTER_PASSWORD: PASSWORD }), chromium.launch()
    ]);
});
after(async () => { await browser?.close(); server?.stop(); });

const nextPhone = () => `+4477009${String(++counter).padStart(5, '0')}`;
const nextPlace = () => ({ lat: 10 + ++counter / 2, lng: 30 });
async function until(check) {
    for (let i = 0; i < 100; i++) {
        const found = await check();
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`never true: ${check}`);
}
const post = (person, route, body) => server.request('POST', route, { token: person.token, body });
const change = (person, body) => server.request('PATCH', '/api/users/settings', { token: person.token, body });
const history = async (person) => (await server.request('GET', '/api/alerts/history', { token: person.token })).data.alerts;
const remove = (person) => server.request('DELETE', '/api/users/me', { token: person.token });

// details: what they answered when registering. By default they are an adult.
async function join(t, name, location, { phone = nextPhone(), ...details } = {}) {
    const token = await server.verifyPhone(phone);
    const { status, data } = await server.request('POST', '/api/users/register', { token, body: { name, isAdult: true, ...details } });
    if (status !== 201) return { phone, token, status, data };
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const got = [];
    socket.onAny((event, payload) => got.push({ event, payload }));
    const send = (event, body) => socket.timeout(3000).emitWithAck(event, body);
    await send('register', { location });
    return { phone, token, name, id: data.user.id, user: data.user, send, got, last: event => got.findLast(e => e.event === event)?.payload };
}
const isRung = (person, alertId) => person.got.some(e => e.event === 'incoming-alert' && e.payload.alertId === alertId);
const sos = (person, location) => person.send('send-sos', { type: 'medical', location });
const report = (person, alertId, about, more = {}) => post(person, '/api/users/reports', { alertId, personId: about.id, reason: 'behaviour', text: 'He shouted', ...more });

async function operate(phone = SHIFT.pop()) {
    await server.request('POST', '/api/auth/request-code', { body: { phone } });
    const { data } = await server.request('POST', '/api/center/login', { body: { phone, code: await server.codeFor(phone), password: PASSWORD } });
    return { token: data.token };
}
const readReports = async (operator) => (await server.request('GET', '/api/center/reports', { token: operator.token })).data;
const findReport = async (operator, about) => (await readReports(operator)).reports.find(r => r.about === about);
const block = (operator, person) => post(operator, '/api/center/block', { personId: person.id, why: 'Test' });

test('someone is 18 from their birthday, not from a rough number of days', () => {
    const now = Date.parse('2027-01-02T12:00:00Z');
    assert.equal(isUnderage({ dateOfBirth: new Date('2009-01-02') }, now), false);
    assert.equal(isUnderage({ dateOfBirth: new Date('2009-01-03') }, now), true);
    assert.equal(isUnderage({ dateOfBirth: null }, now), false);
});

test('only people who say that they are adults are asked to help, and everyone can ask for help', async t => {
    const here = nextPlace();
    const [adult, minor, silent] = [await join(t, 'Ada', here), await join(t, 'Min', here, { isAdult: false }), await join(t, 'Sil', here, { isAdult: undefined })];
    assert.deepEqual([adult, minor, silent].map(p => [p.user.isAdult, p.user.canReceiveAlerts]), [[true, true], [false, false], [null, false]]);

    const { alertId, helpersNotified } = await sos(minor, here);
    assert.equal(helpersNotified, 1);
    await until(() => isRung(adult, alertId));
    assert.equal(isRung(silent, alertId), false);
    // Nor by another way in
    assert.equal((await silent.send('respond-to-alert', { alertId })).success, false);
    assert.equal((await server.request('GET', '/api/alerts/all-active', { token: silent.token })).data.count, 0);
    assert.equal((await change(silent, { canReceiveAlerts: true })).status, 400);

    assert.equal((await change(silent, { isAdult: true, canReceiveAlerts: true })).data.user.canReceiveAlerts, true);
    assert.equal((await silent.send('respond-to-alert', { alertId })).success, true);
});

test('a date of birth under 18 and "I am an adult" do not go together', async t => {
    const dateOfBirth = `${new Date().getFullYear() - 15}-06-01`;
    const phone = nextPhone();
    assert.equal((await join(t, 'Kid', nextPlace(), { phone, dateOfBirth })).status, 400);
    const kid = await join(t, 'Kid', nextPlace(), { phone, dateOfBirth, isAdult: false });
    assert.equal(kid.user.isUnderage, true);
    assert.equal((await change(kid, { isAdult: true })).status, 400);
});

test('a report reaches the center, keeps the two apart both ways, and can be undone', async t => {
    const here = nextPlace();
    const [ann, bad, good] = [await join(t, 'Ann R', here), await join(t, 'Bad R', here), await join(t, 'Good R', here)];
    const { alertId } = await sos(ann, here);
    await bad.send('respond-to-alert', { alertId });
    await good.send('respond-to-alert', { alertId });

    const stranger = await join(t, 'Stranger', nextPlace());
    assert.equal((await report(stranger, alertId, ann)).status, 400);
    assert.equal((await report(ann, alertId, stranger)).status, 400);
    assert.equal((await report(ann, alertId, bad, { reason: 'toString' })).status, 400);
    const { status, data } = await report(ann, alertId, bad, { isApart: true });
    assert.equal(status, 201);
    assert.deepEqual(data.user.apart, [{ id: bad.id, name: 'Bad R' }]);
    assert.equal((await report(ann, alertId, bad)).status, 400); // once is enough

    // Sent away from this SOS at once, without hearing why; the other helper stays
    await until(() => bad.last('alert-over')?.title === 'You are no longer needed here');
    assert.equal((await bad.send('register', {})).journey, null);
    assert.equal((await bad.send('respond-to-alert', { alertId })).success, false);
    await until(() => ann.last('alert-state')?.responders.length === 1);
    assert.doesNotMatch(JSON.stringify([bad.got, await history(bad)]), /"isReported":true|He shouted/);
    await ann.send('cancel-alert', { alertId, reason: 'safe' });

    for (const [caller, other] of [[ann, bad], [bad, ann]]) {
        const next = await sos(caller, here);
        await until(() => isRung(good, next.alertId));
        assert.equal(isRung(other, next.alertId), false);
        await caller.send('cancel-alert', { alertId: next.alertId, reason: 'safe' });
    }
    await server.request('DELETE', `/api/users/apart/${bad.id}`, { token: ann.token });
    const last = await sos(bad, here);
    await until(() => isRung(ann, last.alertId));
    await bad.send('cancel-alert', { alertId: last.alertId, reason: 'safe' });

    const operator = await operate();
    const found = await findReport(operator, 'Bad R');
    assert.deepEqual([found.reporter, found.reason, found.text, found.alertId], ['Ann R', 'behaviour', 'He shouted', alertId]);
    assert.equal((await post(operator, '/api/center/reports/close', { reportId: found.id })).status, 200);
    assert.equal(await findReport(operator, 'Bad R'), undefined);
    assert.equal((await server.request('GET', '/api/center/reports', { token: ann.token })).status, 401);
});

test('someone who was only asked to help can report the caller too, without seeing the address again', async t => {
    const here = nextPlace();
    const [fake, hal] = [await join(t, 'Fake F', here), await join(t, 'Hal F', here)];
    const { alertId } = await sos(fake, here);
    await until(() => isRung(hal, alertId));
    await fake.send('cancel-alert', { alertId });
    const [entry] = await history(hal);
    assert.deepEqual([entry.role, entry.address, entry.people[0].name], ['asked', null, 'Fake F']);
    assert.equal((await report(hal, alertId, fake, { reason: 'fake-sos' })).status, 201);
    assert.equal((await history(hal))[0].people[0].isReported, true);
});

test('a blocked person can neither help nor send an SOS, is told so, and can be unblocked', async t => {
    const here = nextPlace();
    const [ann, bad] = [await join(t, 'Ann B', here), await join(t, 'Bad B', here)];
    const operator = await operate();
    const own = await sos(bad, here);
    assert.equal((await block(operator, bad)).status, 409); // nobody may think that help is coming
    await bad.send('cancel-alert', { alertId: own.alertId });

    const { alertId } = await sos(ann, here);
    await bad.send('respond-to-alert', { alertId });
    assert.equal((await block(ann, bad)).status, 401);
    assert.equal((await post(operator, '/api/center/block', { personId: bad.id })).status, 400); // no reason
    assert.equal((await block(operator, bad)).status, 200);
    await until(() => bad.got.some(e => e.event === 'account-changed') && bad.last('alert-over'));
    await until(() => ann.last('alert-state')?.responders.length === 0);
    const { user, journey, pendingAlert } = await bad.send('register', {});
    assert.deepEqual([user.isBlocked, user.canReceiveAlerts, journey, pendingAlert], [true, false, null, null]);
    assert.equal((await bad.send('respond-to-alert', { alertId })).success, false);
    assert.equal((await sos(bad, here)).error, 'This account is blocked');
    assert.equal((await change(bad, { isAdult: true, canReceiveAlerts: true })).data.user.canReceiveAlerts, false);

    assert.equal((await post(operator, '/api/center/unblock', { personId: bad.id })).status, 200);
    assert.equal((await bad.send('register', {})).user.canReceiveAlerts, true);
    assert.equal((await sos(bad, here)).success, true);
});

test('a team that ended an SOS and blocked its sender does not see it reopened', async t => {
    const here = nextPlace();
    const bad = await join(t, 'Bad O', here);
    const operator = await operate();
    const { alertId } = await sos(bad, here);
    const center = io(`${server.url}/center`, { auth: { token: operator.token }, forceNew: true });
    t.after(() => center.disconnect());
    await center.timeout(3000).emitWithAck('end-alert', { alertId, why: 'false-alarm' });
    assert.equal((await block(operator, bad)).status, 200);
    assert.equal((await bad.send('reopen-alert', { alertId })).error, 'This account is blocked');
});

test('an operator cannot be blocked', async t => {
    const colleague = await join(t, 'Olga', nextPlace(), { phone: OPERATOR });
    assert.equal((await block(await operate(), colleague)).status, 409);
});

test('deleting the account does not undo a block, or hide from a report that nobody read yet', async t => {
    const here = nextPlace();
    const operator = await operate();
    const [ann, bad] = [await join(t, 'Ann D', here), await join(t, 'Bad D', here)];
    const { alertId } = await sos(ann, here);
    await bad.send('respond-to-alert', { alertId });
    await report(ann, alertId, bad, { isApart: true });
    await ann.send('cancel-alert', { alertId, reason: 'safe' });
    assert.equal((await remove(bad)).status, 200);

    const waiting = await until(() => findReport(operator, 'Deleted account'));
    const again = await join(t, 'New Name', here, { phone: bad.phone }); // not blocked yet
    assert.equal(again.user.name, 'New Name');
    assert.equal((await findReport(operator, 'New Name')).id, waiting.id);
    assert.equal((await post(operator, '/api/center/block', { reportId: waiting.id, why: 'Shouted' })).status, 200);
    assert.equal((await remove(again)).status, 200);
    assert.equal((await join(t, 'Third Name', here, { phone: bad.phone })).status, 403);

    const { text } = await server.request('GET', '/api/center/reports', { token: operator.token });
    const log = (await server.request('GET', '/api/center/log', { token: operator.token })).text;
    assert.doesNotMatch(text + log, new RegExp(`Bad D|New Name|${bad.phone.slice(1)}`));
    const [{ id }] = JSON.parse(text).blocked.filter(b => b.name === 'Deleted account');
    await post(operator, '/api/center/unblock', { personId: id });
    assert.equal((await join(t, 'Third Name', here, { phone: bad.phone })).user.name, 'Third Name');
});

test('the words of someone who leaves go with them', async t => {
    const here = nextPlace();
    const [ann, bad] = [await join(t, 'Ann W', here), await join(t, 'Bad W', here)];
    const { alertId } = await sos(ann, here);
    await bad.send('respond-to-alert', { alertId });
    await ann.send('cancel-alert', { alertId });
    await report(ann, alertId, bad, { text: 'My secret', isApart: true });
    await remove(ann);
    const found = await findReport(await operate(), 'Bad W');
    assert.deepEqual([found.reporter, found.text], ['Deleted account', '']);
});

// ---- On the screen ----

async function open(t, location, phone) {
    const context = await browser.newContext({
        viewport: { width: 390, height: 664 }, geolocation: { latitude: location.lat, longitude: location.lng }, permissions: ['geolocation']
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await loginThroughUI(page, server, phone);
    return page;
}

test('on screen: an account from before the question answers it once, and the SOS button stays in view', async t => {
    const here = nextPlace();
    const old = await join(t, 'Old', here, { isAdult: undefined });
    const page = await open(t, here, old.phone);
    await page.setViewportSize({ width: 320, height: 568 });
    await page.locator('#ageCard').waitFor();
    assert.equal(await page.locator('#noAlertsCard').isVisible(), false);
    const box = await page.locator('#sosBtn').boundingBox();
    assert.ok(box.y + box.height < 568, `the SOS button ends at ${box.y + box.height}`);
    await page.click('#ageNo');
    await page.locator('#ageCard').waitFor({ state: 'hidden' });
    await page.reload();
    await page.locator('#nearbyCount', { hasText: /helper/i }).waitFor();
    assert.equal(await page.locator('#ageCard, #noAlertsCard').filter({ visible: true }).count(), 0);

    await page.evaluate(() => navigateTo('settings'));
    await page.locator('label', { hasText: 'I can help, and I am 18 or older' }).click();
    await page.click('text=Save settings');
    await page.locator('#toast', { hasText: 'Settings saved' }).waitFor();
    assert.equal(await page.evaluate(() => currentUser.canReceiveAlerts && currentUser.isAdult), true);
});

test('on screen: report a helper, block them in the center, and what they see', async t => {
    const here = nextPlace();
    const [ann, bad] = [await join(t, 'Ann S', here), await join(t, 'Bad <b>S</b>', here)];
    const { alertId } = await sos(ann, here);
    await bad.send('respond-to-alert', { alertId });
    await ann.send('cancel-alert', { alertId, reason: 'safe' });

    const page = await open(t, here, ann.phone);
    await page.locator('#screen-home.active').waitFor();
    await page.evaluate(() => navigateTo('alerts'));
    await page.click('#alertsList >> text=Report a problem');
    await page.selectOption('#reportReason', 'behaviour');
    await page.fill('#reportText', 'Would <i>not</i> leave');
    await page.click('#reportSend');
    await page.locator('#alertsList', { hasText: 'You reported Bad <b>S</b>' }).waitFor();
    await page.evaluate(() => navigateTo('settings'));
    await page.locator('#apartList', { hasText: 'Bad <b>S</b>' }).getByRole('button', { name: 'Undo' }).click();
    await page.locator('#apartSection').waitFor({ state: 'hidden' });

    const badPage = await open(t, here, bad.phone);
    await badPage.locator('#sosBtn').waitFor();
    const center = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    t.after(() => center.close());
    const { token } = await operate();
    await center.route('**/tile.openstreetmap.org/**', route => route.abort());
    await center.addInitScript(value => sessionStorage.setItem('rubisos_center_token', value), token);
    await center.goto(`${server.url}/center/`);
    await center.locator('#showReports', { hasText: /Reports \(\d+\)/ }).click();
    const item = center.locator('#reportList li', { hasText: 'Bad <b>S</b>' });
    await item.filter({ hasText: 'Would <i>not</i> leave' }).waitFor();
    center.on('dialog', dialog => dialog.accept(dialog.defaultValue()));
    await item.getByRole('button', { name: 'Block…' }).click();
    await center.locator('#blockedList', { hasText: 'Bad <b>S</b>' }).waitFor();

    await badPage.locator('#blockedCard', { hasText: 'Your account is blocked' }).waitFor();
    await badPage.locator('#blockedCall', { hasText: 'Call 999' }).waitFor();
    assert.equal(await badPage.locator('#sosBtn').isVisible(), false);
    await center.locator('#blockedList li', { hasText: 'Bad <b>S</b>' }).getByRole('button', { name: 'Unblock' }).click();
    await badPage.locator('#sosBtn').waitFor();
});
