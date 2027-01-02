// Someone on their way must not miss that they are no longer needed, and the caller sees who knows.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;

before(async () => {
    server = await startServer({ NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}` });
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    server?.stop();
});

async function login(t, name, latitude) {
    const phone = `+4477007${String(++counter).padStart(5, '0')}`;
    const token = await server.signUp(phone, name);
    const context = await browser.newContext({
        viewport: { width: 320, height: 568 }, geolocation: { latitude, longitude: -0.1 }, permissions: ['geolocation']
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('dialog', dialog => dialog.accept());
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    return Object.assign(page, { phone, token });
}

// Every test is somewhere else, so that its helpers are not alerted by the others
async function onTheWay(t, { type = 'medical', helpers: names = ['Hal'] } = {}) {
    const latitude = 40 + ++counter * 0.2;
    const [sender, ...helpers] = await Promise.all(['Ann', ...names].map(name => login(t, name, latitude)));
    await sender.click('#sosBtn', { force: true });
    await sender.click(`.alert-type-btn[data-type=${type}]`);
    await sender.click('#sendAlertConfirm');
    for (const helper of helpers) {
        await helper.click('#acceptAlertBtn');
        await helper.locator('#navigationModal.active').waitFor();
    }
    return { sender, helpers };
}
const over = (page, hasText) => page.locator('#alertOverModal.active', hasText && { hasText });
const told = (page, hasText) => page.locator('#toldCard', { hasText });

test('the message stays until OK, plays a sound that is not the siren, and the caller sees it was read', async t => {
    const { sender, helpers: [helper] } = await onTheWay(t);
    await helper.evaluate(() => { window.chimes = 0; chime.addEventListener('playing', () => { if (!chime.muted) chimes++; }); });
    await sender.click('#safeBtn');
    await over(helper, 'Ann is safe').filter({ hasText: 'You can turn back' }).waitFor();
    await helper.locator('#navigationModal.active').waitFor({ state: 'detached' });
    await helper.waitForTimeout(300);
    assert.equal(await helper.evaluate(() => chimes), 1);
    assert.equal(await helper.evaluate(() => siren.paused), true);
    assert.equal(await helper.locator('#alertOverCall').isVisible(), false);
    await told(sender, 'Hal').filter({ hasText: 'Not seen yet' }).waitFor();
    assert.equal(await sender.getAttribute('#toldCard a', 'href'), `tel:${helper.phone}`);

    await helper.waitForTimeout(6500); // longer than any passing message
    await over(helper).waitFor();
    await helper.click('#alertOverOk');
    await over(helper).waitFor({ state: 'detached' });
    await told(sender, 'Has read it').waitFor();
    await helper.reload();
    await helper.waitForTimeout(700);
    assert.equal(await over(helper).count(), 0);

    await sender.click('#toldCloseBtn');
    await told(sender).waitFor({ state: 'hidden' });
    await sender.reload();
    await sender.waitForTimeout(700);
    assert.equal(await told(sender).isVisible(), false);
});

test('a helper who was offline is told when they come back, and the caller keeps seeing who does not know', async t => {
    const { sender, helpers: [helper] } = await onTheWay(t);
    await helper.goto('about:blank');
    await sender.click('#safeBtn');
    await sender.reload();
    await told(sender, 'Not seen yet').waitFor();
    await helper.goto(server.url);
    await over(helper, 'Ann is safe').waitFor();
    await helper.click('#alertOverOk');
    await told(sender, 'Has read it').waitFor();
});

test('a false alarm says so', async t => {
    const { sender, helpers: [helper] } = await onTheWay(t);
    await sender.click('#cancelAlertBtn');
    await over(helper, 'false alarm').filter({ hasText: 'turn back' }).waitFor();
});

test('when someone feels unsafe, the caller may be forced to say it: the helper can still call', async t => {
    const { sender, helpers: [helper] } = await onTheWay(t, { type: 'unsafe' });
    await sender.click('#safeBtn');
    await over(helper, 'Ann says they are safe').waitFor();
    assert.equal(await helper.getAttribute('#alertOverCall', 'href'), `tel:${sender.phone}`);
    assert.equal(await helper.locator('#alertOverCall').isVisible(), true);
});

test('when a helper ends it, only the others are told, and reopening takes the message away', async t => {
    const { sender, helpers: [hal, ivy] } = await onTheWay(t, { helpers: ['Hal', 'Ivy'] });
    await hal.click('#markArrivedBtn');
    await hal.click('#tripCard');
    await hal.click('#endAlertBtn');
    await over(ivy, 'Hal is with Ann').filter({ hasText: 'turn back' }).waitFor();
    assert.equal(await over(hal).count(), 0);
    await sender.click('#moreHelpBtn');
    await over(ivy).waitFor({ state: 'detached' });
    await ivy.locator('#tripCard', { hasText: 'Ann' }).waitFor();
    await sender.click('#safeBtn');
    await over(hal, 'Ann is safe').waitFor();
    await over(ivy, 'Ann is safe').waitFor();
});

test('the push tells people on their way to turn back, with the app closed', async t => {
    const { sender, helpers: [helper] } = await onTheWay(t);
    const endpoint = 'https://web.push.apple.com/turn-back';
    const keys = {
        p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url')
    };
    await server.request('POST', '/api/users/push-subscription', { token: helper.token, body: { subscription: { endpoint, keys } } });
    await helper.goto('about:blank');
    await sender.click('#safeBtn');
    await told(sender, 'Hal').waitFor();
    assert.match(server.log(), /turn-back .*Ann is safe.*turn back/);
});
