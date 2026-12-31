// The person who needs help cannot miss that a helper is on the way, or has arrived.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;
before(async () => {
    [server, browser] = await Promise.all([
        startServer({ NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}` }), chromium.launch()
    ]);
});
after(async () => { await browser?.close(); server?.stop(); });

async function login(t, name, latitude) {
    const phone = `+4477004${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext({
        viewport: { width: 390, height: 664 }, geolocation: { latitude, longitude: -0.1 }, permissions: ['geolocation']
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(400);
    return Object.assign(page, { phone });
}

async function start(t, type, ...helperNames) {
    const at = 40 + ++counter * 0.2;
    const [sender, ...helpers] = await Promise.all(['Ann', ...helperNames].map(name => login(t, name, at)));
    await sender.evaluate(() => {
        window.chimes = 0;
        const real = playChime;
        window.playChime = () => { chimes += 1; real(); };
    });
    await sender.click('#sosBtn', { force: true });
    await sender.click(`.alert-type-btn[data-type=${type}]`);
    await sender.click('#sendAlertConfirm');
    await sender.locator('#activeAlertSection').waitFor();
    for (const helper of helpers) await helper.click('#acceptAlertBtn');
    return [sender, ...helpers];
}
const card = (page, hasText) => page.locator('#respondersList .responder-item', { hasText });
const message = (page, hasText) => page.locator('#arrivedModal.active', { hasText });

test('a full-screen message with a sound says who has arrived, until the caller taps OK', async t => {
    const [sender, helper] = await start(t, 'medical', 'Hal');
    await card(sender, 'Hal').waitFor();
    await sender.evaluate(() => { chimes = 0; });
    await helper.click('#markArrivedBtn');
    await message(sender, 'Hal has arrived').waitFor();
    assert.equal(await sender.getAttribute('#arrivedList a', 'href'), `tel:${helper.phone}`);
    assert.equal(await sender.evaluate(() => chimes), 1);
    await sender.waitForTimeout(6500); // longer than the messages at the bottom
    await message(sender, 'Hal has arrived').waitFor();
    await sender.click('#arrivedOk');
    await sender.locator('#alertQuestion', { hasText: 'Are you safe now?' }).waitFor();
    await sender.reload();
    await sender.locator('#activeAlertSection').waitFor();
    await sender.waitForTimeout(300);
    assert.equal(await message(sender).count(), 0);
});

test('a caller who was away sees it when they come back', async t => {
    const [sender, helper] = await start(t, 'medical', 'Hal');
    await sender.locator('#respondersList', { hasText: 'Hal' }).waitFor();
    await sender.goto('about:blank');
    await helper.click('#markArrivedBtn');
    await helper.locator('#toast', { hasText: 'Marked as arrived' }).waitFor();
    await sender.goto(server.url);
    await message(sender, 'Hal has arrived').waitFor();
});

test('a second helper who arrives is announced too, without the first one', async t => {
    const [sender, first, second] = await start(t, 'medical', 'Hal', 'Oda');
    await first.click('#markArrivedBtn');
    await message(sender, 'Hal has arrived').waitFor();
    await sender.click('#arrivedOk');
    await second.click('#markArrivedBtn');
    await message(sender, 'Oda has arrived').waitFor();
    assert.doesNotMatch(await sender.textContent('#arrivedModal'), /Hal/);
});

test('the message goes away when the helper ends the alert', async t => {
    const [sender, helper] = await start(t, 'medical', 'Hal');
    helper.on('dialog', dialog => dialog.accept());
    await helper.click('#markArrivedBtn');
    await message(sender, 'Hal has arrived').waitFor();
    await helper.click('#tripCard');
    await helper.click('#endAlertBtn');
    await sender.locator('#alertQuestion', { hasText: 'Hal ended your alert' }).waitFor();
    assert.equal(await message(sender).count(), 0);
});

test('a card that stays says who is on the way, with a sound, on whatever screen the caller is', async t => {
    const [sender, helper] = await start(t, 'medical', 'Hal');
    await card(sender, 'Hal is on the way to you').waitFor();
    assert.equal(await sender.evaluate(() => chimes), 1);
    await sender.waitForTimeout(3500); // longer than the messages at the bottom
    assert.equal(await card(sender, 'Hal is on the way to you').isVisible(), true);
    assert.equal(await sender.getAttribute('#respondersList a', 'href'), `tel:${helper.phone}`);

    await sender.evaluate(() => navigateTo('profile'));
    await sender.locator('#screen-profile.active').waitFor();
    helper.on('dialog', dialog => dialog.accept());
    await helper.evaluate(() => request('withdraw-response', { alertId: respondingAlertId }));
    await helper.evaluate(id => request('respond-to-alert', { alertId: id }), await sender.evaluate(() => currentAlertId));
    await sender.locator('#screen-home.active').waitFor();
    await card(sender, 'Hal is on the way to you').waitFor();

    await helper.evaluate(id => request('mark-arrived', { alertId: id }), await sender.evaluate(() => currentAlertId));
    await sender.click('#arrivedOk');
    await card(sender, 'Hal has arrived').waitFor();
});

test('a helper on the way does not take the caller away from what they are writing', async t => {
    const [sender] = await start(t, 'medical');
    await sender.evaluate(() => navigateTo('profile'));
    const field = sender.locator('#screen-profile input[type=text], #screen-profile input:not([type]), #screen-profile textarea').first();
    await field.evaluate(f => { for (let d = f.closest('details'); d; d = d.parentElement.closest('details')) d.open = true; f.focus(); });
    await sender.evaluate(() => showHelpComing({ alertId: currentAlertId, responderName: 'Hal', responderPhone: '+447700900001', eta: '3 min', distance: '1 km', secondsAgo: 0, status: 'coming' }));
    assert.equal(await sender.locator('#screen-profile.active').count(), 1);
    await sender.locator('#toast', { hasText: 'Hal is on the way to you' }).waitFor();
});

test('where a noise is dangerous everything is silent, also as a notification', async t => {
    const heard = {};
    for (const type of ['medical', 'violence']) {
        const [sender, helper] = await start(t, type, 'Hal');
        await card(sender, 'Hal is on the way to you').waitFor();
        const endpoint = `https://web.push.apple.com/${type}`;
        await server.request('POST', '/api/users/push-subscription', {
            token: await sender.evaluate(() => localStorage.getItem('rubisos_token')),
            body: { subscription: { endpoint, keys: {
                p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url')
            } } }
        });
        const alertId = await sender.evaluate(() => currentAlertId);
        await helper.evaluate(id => request('withdraw-response', { alertId: id }), alertId);
        await helper.evaluate(id => request('respond-to-alert', { alertId: id }), alertId);
        await helper.evaluate(id => request('mark-arrived', { alertId: id }), alertId);
        await message(sender, 'Hal has arrived').waitFor();
        heard[type] = { chimes: await sender.evaluate(() => chimes), pushes: server.log().split('\n')
            .filter(l => l.startsWith(`PUSH ${endpoint}`)).map(l => JSON.parse(l.slice(l.indexOf('{'))))
            .map(({ title, isSilent = false }) => `${title}${isSilent ? ' (silent)' : ''}`) };
    }
    const titles = ['⚠️ A helper can no longer come', '🚗 Hal is on the way to you', '📍 Hal has arrived'];
    assert.deepEqual(heard, {
        medical: { chimes: 3, pushes: titles },
        violence: { chimes: 0, pushes: titles.map(title => `${title} (silent)`) }
    });
});
