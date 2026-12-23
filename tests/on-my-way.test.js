// Someone on their way can always get back to where they are going and whom they are helping.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;

before(async () => {
    server = await startServer();
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    server?.stop();
});

async function login(t, name) {
    const phone = `+4477005${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext({ geolocation: { latitude: 51.5, longitude: -0.1 }, permissions: ['geolocation'] });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.phone = phone;
    page.on('dialog', dialog => dialog.accept());
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    return page;
}

// A sender with an alert, and a helper who accepted it and closed the directions
async function onTheWay(t, senderName) {
    const [sender, helper] = await Promise.all([login(t, senderName), login(t, 'Helper')]);
    await sender.click('#sosBtn', { force: true });
    await sender.click('.alert-type-btn[data-type=medical]');
    await sender.click('#sendAlertConfirm');
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    await helper.click('#closeNavigationBtn');
    return { sender, helper };
}

async function checkDetails(helper, sender, name) {
    await helper.click('#tripCard');
    const modal = helper.locator('#navigationModal.active');
    await modal.filter({ hasText: name }).filter({ hasText: 'MEDICAL' }).waitFor();
    assert.equal(await helper.getAttribute('#navCallLink', 'href'), `tel:${sender.phone}`);
    assert.equal(await helper.textContent('#navAddress'), '51.50000, -0.10000');
    assert.match(await helper.getAttribute('#googleLink', 'href'), /51\.5/);
}

test('the details can be opened again after closing them, and after reopening the app', async t => {
    const { sender, helper } = await onTheWay(t, 'Ann');
    await helper.locator('#tripCard', { hasText: 'Ann' }).waitFor();
    await checkDetails(helper, sender, 'Ann');
    await helper.reload();
    await helper.locator('#tripCard', { hasText: 'Ann' }).waitFor();
    assert.equal(await helper.locator('#navigationModal.active').count(), 0);
    await checkDetails(helper, sender, 'Ann');
});

test('after arriving, the details stay available without the arrival buttons', async t => {
    const { sender, helper } = await onTheWay(t, 'Bea');
    await helper.click('#tripCard');
    await helper.click('#markArrivedBtn');
    await helper.locator('#navigationModal.active').waitFor({ state: 'detached' });
    await helper.locator('#tripCard', { hasText: 'You are with Bea' }).waitFor();
    await checkDetails(helper, sender, 'Bea');
    assert.equal(await helper.locator('#markArrivedBtn').isVisible(), false);
    assert.equal(await helper.locator('#withdrawBtn').isVisible(), false);
});

test('the card goes away when the alert is cancelled, even while the helper is offline', async t => {
    const first = await onTheWay(t, 'Cid');
    await first.sender.click('#cancelAlertBtn');
    await first.helper.locator('#tripCard').waitFor({ state: 'hidden' });

    const second = await onTheWay(t, 'Dan');
    await second.helper.click('#tripCard');
    await second.helper.evaluate(() => socket.disconnect());
    await second.sender.click('#cancelAlertBtn');
    await second.sender.locator('#toast', { hasText: 'Alert cancelled' }).waitFor();
    await second.helper.evaluate(() => socket.connect());
    await second.helper.locator('#tripCard').waitFor({ state: 'hidden' });
    await second.helper.locator('#navigationModal.active').waitFor({ state: 'detached' });
});

test('the card goes away for someone who can no longer come', async t => {
    const { helper } = await onTheWay(t, 'Eve');
    await helper.click('#tripCard');
    await helper.click('#withdrawBtn');
    await helper.locator('#tripCard').waitFor({ state: 'hidden' });
});
