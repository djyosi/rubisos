// What happens when several things happen at once: two emergencies, two phones, a helper in danger themselves.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;
const nextPhone = () => `+4477009${String(++counter).padStart(5, '0')}`;
const newPlace = () => 30 + ++counter * 0.2;
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
    for (let i = 0; i < 200; i++) {
        if (check()) return;
        await wait(50);
    }
    throw new Error(`never: ${check}`);
}

before(async () => { [server, browser] = await Promise.all([startServer({ WIDEN_AFTER_SECONDS: 3 }), chromium.launch()]); });
after(async () => { await browser?.close(); server?.stop(); });

// km: how far north of this test's own place. account: the login of someone else, for their second phone.
async function connect(t, name, place, { km = 0, account } = {}) {
    const phone = account?.phone || nextPhone();
    const token = account?.token || await server.signUp(phone, name);
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const got = [];
    socket.onAny((event, data) => got.push({ event, data }));
    const send = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    await send('register', { location: { lat: place + km / 111.2, lng: 10 }, timeZone: 'UTC' });
    const all = (event) => got.filter(e => e.event === event).map(e => e.data);
    return { name, phone, token, send, socket, all, asked: () => all('incoming-alert') };
}
const sos = async (sender, place, type = 'medical') => (await sender.send('send-sos', { type, location: { lat: place, lng: 10 } })).alertId;

async function open(t, name, place, km = 0) {
    const context = await browser.newContext({
        permissions: ['geolocation'], geolocation: { latitude: place + km / 111.2, longitude: 10, accuracy: 8 }, viewport: { width: 390, height: 844 }
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('dialog', dialog => dialog.accept());
    const phone = nextPhone();
    await server.signUp(phone, name);
    await loginThroughUI(page, server, phone);
    await page.locator('#connectionBar.connected').waitFor({ state: 'attached' });
    await page.waitForFunction(() => currentLocation);
    return page;
}
const sendSOS = async (page, type = 'medical') => {
    await page.click('#sosBtn');
    await page.click(`.alert-type-btn[data-type="${type}"]`);
    await page.click('#sendAlertConfirm');
    await page.locator('#safeBtn').waitFor();
};

test('someone who needs help themselves is not asked to help: a siren could give them away', async t => {
    const place = newPlace();
    const [hiding, other] = [await connect(t, 'Hiding', place), await connect(t, 'Other', place)];
    await sos(hiding, place, 'break-in');
    const alertId = await sos(other, place);
    await wait(3500); // also not when nobody else comes
    await other.send('still-need-help', { alertId, more: true });
    await wait(200);
    assert.equal(hiding.asked().length, 0);
});

test('someone who was asked to help, and then needs help, is not asked again', async t => {
    const place = newPlace();
    const [ann, ben] = [await connect(t, 'Ann', place), await connect(t, 'Ben', place)];
    const alertId = await sos(ann, place);
    await until(() => ben.asked().length === 1);
    await sos(ben, place, 'break-in');
    await ann.send('still-need-help', { alertId, more: true });
    await wait(200);
    assert.equal(ben.asked().length, 1);
    const { pendingAlert } = await ben.send('register', {});
    assert.equal(pendingAlert, null);
});

test('an SOS reaches every phone a helper has open, also after one of them closes', async t => {
    const place = newPlace();
    const ann = await connect(t, 'Ann', place);
    const first = await connect(t, 'Ben', place);
    const second = await connect(t, 'Ben', place, { account: first });
    const alertId = await sos(ann, place);
    await until(() => first.asked().length === 1 && second.asked().length === 1);

    await second.send('respond-to-alert', { alertId });
    await until(() => first.all('alert-cancelled').length === 1); // no need to answer twice
    await ann.send('cancel-alert', { alertId, reason: 'safe' });

    second.socket.disconnect();
    await wait(200);
    await sos(ann, place);
    await until(() => first.asked().length === 2);
});

test('with one helper who does not turn up, the caller can ask people further away', async t => {
    const place = newPlace();
    const people = await Promise.all(['A', 'B', 'C', 'D'].map(name => connect(t, name, place)));
    const far = await connect(t, 'Far', place, { km: 2 });
    const [caller, helper] = people;
    const alertId = await sos(caller, place);
    await helper.send('respond-to-alert', { alertId });
    await until(() => caller.all('alert-state').at(-1)?.canAskMore === true);
    assert.equal(far.asked().length, 0);
    await caller.send('still-need-help', { alertId, more: true });
    await until(() => far.asked().length === 1);
});

test('the caller is not told that someone is still coming who is already there', async t => {
    const place = newPlace();
    const [caller, there, coming] = await Promise.all(['Cal', 'There', 'Coming'].map(name => connect(t, name, place)));
    const alertId = await sos(caller, place);
    await there.send('respond-to-alert', { alertId });
    await coming.send('respond-to-alert', { alertId });
    await there.send('mark-arrived', { alertId, location: { lat: place, lng: 10 } });
    await coming.send('withdraw-response', { alertId });
    await until(() => caller.all('responder-withdrew').length === 1);
    assert.equal(caller.all('responder-withdrew')[0].message, 'Coming can no longer come. There is with you.');
});

test('on screen: of two emergencies at once, the second does not hide the first for good', async t => {
    const place = newPlace();
    const [helper, ann, ben] = [await open(t, 'Helper', place), await connect(t, 'Ann', place), await connect(t, 'Ben', place)];
    await sos(ann, place);
    await helper.locator('#incomingAlertModal.active #alertSender', { hasText: 'Ann' }).waitFor();
    await sos(ben, place);
    await helper.locator('#incomingAlertModal.active #alertSender', { hasText: 'Ben' }).waitFor();
    await helper.click('#declineAlertBtn');
    await helper.locator('#incomingAlertModal.active #alertSender', { hasText: 'Ann' }).waitFor();
    await helper.click('#declineAlertBtn');
    await helper.waitForTimeout(500);
    assert.equal(await helper.locator('#incomingAlertModal.active').count(), 0);
});

test('on screen: a helper of two people goes back to the first when the second is safe', async t => {
    const place = newPlace();
    const [helper, ann, ben] = [await open(t, 'Helper', place, 0.5), await connect(t, 'Ann', place), await connect(t, 'Ben', place)];
    await sos(ann, place);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    const second = await sos(ben, place);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navSender', { hasText: 'Ben' }).waitFor();
    await ben.send('cancel-alert', { alertId: second, reason: 'safe' });
    await helper.click('#alertOverOk');
    await helper.locator('#tripCard', { hasText: 'Ann' }).waitFor();
});

test('on screen: with two SOS, made on two phones, ending one shows the other', async t => {
    const place = newPlace();
    const ann = await open(t, 'Ann', place);
    const token = await ann.evaluate(() => localStorage.getItem('rubisos_token'));
    const phone = await ann.evaluate(() => currentUser.phone);
    const other = await connect(t, 'Ann', place, { account: { phone, token } });
    await sos(other, place, 'fire');
    await sendSOS(ann);
    await ann.click('#safeBtn');
    await ann.locator('#toast', { hasText: 'one more SOS' }).waitFor();
    assert.equal(await ann.locator('#safeBtn').isVisible(), true);
    await ann.click('#safeBtn');
    await ann.locator('#sosBtn').waitFor();
});
