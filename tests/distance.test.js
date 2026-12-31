// Who is alerted: people within 1 km first, then up to 3 km if nobody is coming.
// With fewer than three people within 1 km, everyone up to 3 km is alerted at once.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

const kmNorth = (km) => ({ latitude: 51.5 + km / 111.2, longitude: -0.1 });
const WIDEN_AFTER = 2; // seconds
let server, browser;
let counter = 0;

before(async () => {
    server = await startServer({ WIDEN_AFTER_SECONDS: WIDEN_AFTER });
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    server?.stop();
});

async function login(t, name, geolocation) {
    const phone = `+4477006${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext(geolocation ? { geolocation, permissions: ['geolocation'] } : {});
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    return page;
}

async function sendSOS(page) {
    await page.click('#sosBtn', { force: true });
    await page.click('.alert-type-btn[data-type=medical]');
    await page.click('#sendAlertConfirm');
    await page.locator('#activeAlertSection').waitFor();
}

// Enough people close by for the others to wait
const loginNear = t => Promise.all([0.3, 0.5, 0.8].map(km => login(t, 'Near', kmNorth(km))));
const alerted = page => page.locator('#incomingAlertModal.active').waitFor();
const wasAlerted = async page => await page.locator('#incomingAlertModal.active').count() === 1;
const pastWidening = page => page.waitForTimeout(WIDEN_AFTER * 1000 + 700);

test('the closest people first, then up to 3 km when nobody is coming', async t => {
    const [near, sender, further, far, unknown] = await Promise.all([
        loginNear(t), login(t, 'Ann', kmNorth(0)), login(t, 'Further', kmNorth(2.5)),
        login(t, 'Far', kmNorth(3.5)), login(t, 'Unknown', null)
    ]);
    await sendSOS(sender);
    await Promise.all(near.map(alerted));
    await sender.locator('#toast', { hasText: '3 helpers alerted' }).waitFor();
    assert.deepEqual(await Promise.all([further, far, unknown].map(wasAlerted)), [false, false, false]);
    assert.equal(await further.evaluate(() => api('/api/alerts/all-active').then(r => r.alerts.length)), 0);

    await Promise.all([further, unknown].map(alerted));
    await sender.locator('#toast', { hasText: '2 more helpers alerted' }).waitFor();
    assert.equal(await wasAlerted(far), false);
    assert.equal(await far.evaluate(() => api('/api/alerts/all-active').then(r => r.alerts.length)), 0);

    await further.click('#acceptAlertBtn');
    await sender.locator('#respondersList', { hasText: 'Further' }).waitFor();
});

test('nobody else is disturbed once someone is coming', async t => {
    const [[near], sender, further] = await Promise.all([
        loginNear(t), login(t, 'Bea', kmNorth(0)), login(t, 'Further', kmNorth(2))
    ]);
    await sendSOS(sender);
    await near.click('#acceptAlertBtn');
    await pastWidening(further);
    assert.equal(await wasAlerted(further), false);
});

test('a cancelled alert does not widen', async t => {
    const [[near], sender, further] = await Promise.all([
        loginNear(t), login(t, 'Cid', kmNorth(0)), login(t, 'Further', kmNorth(2))
    ]);
    await sendSOS(sender);
    await alerted(near);
    await sender.click('#cancelAlertBtn');
    await pastWidening(further);
    assert.equal(await wasAlerted(further), false);
});

test('with nobody within 1 km, the alert goes to 3 km without waiting', async t => {
    const [sender, further] = await Promise.all([login(t, 'Dan', kmNorth(0)), login(t, 'Further', kmNorth(2))]);
    await sendSOS(sender);
    await sender.locator('#toast', { hasText: '1 helper alerted' }).waitFor();
    await alerted(further);
});

test('with only two people within 1 km, everyone up to 3 km is alerted without waiting', async t => {
    const [sender, near, alsoNear, further, far, unknown] = await Promise.all([
        login(t, 'Fin', kmNorth(0)), login(t, 'Near', kmNorth(0.3)), login(t, 'AlsoNear', kmNorth(0.8)),
        login(t, 'Further', kmNorth(2.5)), login(t, 'Far', kmNorth(3.5)), login(t, 'Unknown', null)
    ]);
    await sendSOS(sender);
    await sender.locator('#toast', { hasText: '4 helpers alerted' }).waitFor(); // all at once
    await Promise.all([near, alsoNear, further, unknown].map(alerted));
    assert.equal(await wasAlerted(far), false);
    // There is nobody left to ask later, so the caller is told right away what to do meanwhile
    await sender.locator('#aloneWarning', { hasText: 'Nobody is coming yet. Call 999' }).waitFor();
});

test('the sender is told to call emergency services when widening finds nobody', async t => {
    const [sender] = await Promise.all([login(t, 'Eve', kmNorth(0)), loginNear(t)]);
    await sendSOS(sender);
    await sender.locator('#toast', { hasText: /Nobody has answered yet.*Call emergency services/ }).waitFor();
});
