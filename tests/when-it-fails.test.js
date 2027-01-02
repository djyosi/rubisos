// When the connection or the server fails, the app says so, loses nothing, and trying again works.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;
const nextPhone = () => `+4477007${String(++counter).padStart(5, '0')}`;
const nextPlace = () => 20 + ++counter * 0.2;
before(async () => { [server, browser] = await Promise.all([startServer(), chromium.launch()]); });
after(async () => { await browser?.close(); server?.stop(); });

async function openPage(t, latitude = nextPlace()) {
    const context = await browser.newContext({ geolocation: { latitude, longitude: 1, accuracy: 5 }, permissions: ['geolocation'] });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    page.on('dialog', dialog => dialog.accept());
    await page.route('https://tile.openstreetmap.org/**', route => route.abort());
    return page;
}

async function login(t, name, latitude) {
    const phone = nextPhone();
    await server.signUp(phone, name);
    const page = await openPage(t, latitude);
    await loginThroughUI(page, server, phone);
    await page.locator('#connectionBar.connected').waitFor({ state: 'attached' });
    return page;
}

const toast = (page, hasText) => page.locator('#toast.show', { hasText }).waitFor();
const go = (page, name) => page.evaluate(name => navigateTo(name), name);

// The next request of this kind fails. isDone: the server did what was asked, but its answer got lost.
const failOnce = (page, event, isDone = false) => page.evaluate(([event, isDone]) => {
    const real = request;
    request = async (name, data) => {
        if (name !== event) return real(name, data);
        request = real;
        if (isDone) await real(name, data);
        return null;
    };
}, [event, isDone]);

async function sendSOS(page, type = 'medical') {
    await page.click('#sosBtn', { force: true });
    await page.click(`.alert-type-btn[data-type=${type}]`);
    await page.click('#sendAlertConfirm');
    await page.locator('#activeAlertSection').waitFor();
}

// A caller, and a neighbour who was asked
async function startSOS(t) {
    const at = nextPlace();
    const caller = await login(t, 'Ann', at);
    const helper = await login(t, 'Hal', at + 0.0003);
    await sendSOS(caller);
    await helper.locator('#incomingAlertModal.active').waitFor();
    return { caller, helper };
}

test('logging in and registering without a connection can be tried again', async t => {
    const page = await openPage(t);
    const phone = nextPhone();
    await page.goto(server.url);
    const api = '**/api/{auth,users}/**';
    const tryTwice = async (button) => {
        await page.route(api, route => route.abort());
        await page.click(button);
        await toast(page, 'Network error. Please try again.');
        await page.unroute(api);
        await page.click(button);
    };
    await page.fill('#loginPhone', phone);
    await tryTwice('#loginForm button[type=submit]');
    await page.fill('#loginCode', await server.codeFor(phone));
    await tryTwice('#codeForm button[type=submit]');
    await page.fill('#regName', 'Ann');
    await page.check('[name=isAdult][value=yes]');
    await tryTwice('#registerForm button[type=submit]');
    await page.locator('#screen-home.active #userNameDisplay', { hasText: 'Ann' }).waitFor();
});

test('pages and settings say that there is no answer, in words, and work afterwards', async t => {
    const page = await login(t, 'Ann');
    const noAnswers = {
        'no connection': route => route.abort(),
        'the page of a hosting provider': route => route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad Gateway</h1>' })
    };
    for (const [why, answer] of Object.entries(noAnswers)) {
        await t.test(why, async () => {
            await page.route('**/api/**', answer);
            await go(page, 'alerts');
            await page.locator('#alertsList', { hasText: 'Could not load' }).waitFor();
            await go(page, 'nearby');
            await page.locator('#nearbyList', { hasText: 'Could not load' }).waitFor();
            await go(page, 'profile');
            await page.fill('#profileNameInput', `Ann after ${why}`);
            await page.click('#screen-profile .btn-primary');
            await toast(page, 'Not saved: No answer. Check your connection and try again.');
            await go(page, 'settings');
            await page.click('#logoutOthersBtn');
            await toast(page, 'Not done: No answer');
            await page.click('#deleteAccountBtn');
            await page.click('#deleteConfirmBtn');
            await toast(page, 'Not done: No answer');
            await page.click('#deleteModal .btn-secondary');

            await page.unroute('**/api/**');
            await go(page, 'profile');
            await page.fill('#profileNameInput', `Ann after ${why}`);
            await page.click('#screen-profile .btn-primary');
            await toast(page, 'Profile updated');
            await go(page, 'alerts');
            await page.locator('#alertsList', { hasText: 'No alerts yet' }).waitFor();
            await go(page, 'nearby');
            await page.locator('#nearbyList', { hasText: 'no helpers within 3 km' }).waitFor();
        });
    }
});

test('"I\'m coming" without an answer leaves the SOS on screen, to tap again', async t => {
    for (const isDone of [false, true]) {
        await t.test(isDone ? 'the answer got lost' : 'it never arrived', async t => {
            const { caller, helper } = await startSOS(t);
            await failOnce(helper, 'respond-to-alert', isDone);
            await helper.click('#acceptAlertBtn');
            await toast(helper, 'Please try again');
            if (!isDone) {
                assert.equal(await helper.locator('#alertSender').textContent(), 'Ann');
                await helper.click('#acceptAlertBtn');
            }
            await helper.locator('#navigationModal.active').waitFor();
            assert.equal(await helper.locator('#incomingAlertModal.active').count(), 0);
            await caller.locator('#respondersList .responder-item', { hasText: 'Hal' }).waitFor();
        });
    }
});

test('an SOS that ended while "I\'m coming" got no answer does not come back', async t => {
    const { caller, helper } = await startSOS(t);
    await helper.evaluate(() => {
        const real = request;
        request = (name, data) => (name === 'respond-to-alert' ? new Promise(resolve => { window.giveUp = () => resolve(null); }) : real(name, data));
    });
    await helper.click('#acceptAlertBtn');
    await caller.click('#safeBtn');
    await toast(caller, 'Good to hear you are safe');
    await helper.waitForFunction(() => incomingAlertData === null);
    await helper.evaluate(() => giveUp());
    await toast(helper, 'Please try again');
    assert.equal(await helper.locator('#incomingAlertModal.active').count(), 0);
});

test('nothing changes on screen that the server did not confirm, for the helper and the caller', async t => {
    const { caller, helper } = await startSOS(t);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();

    await caller.fill('#alertDescription', 'Blue door');
    await failOnce(caller, 'add-details');
    await caller.click('#sendDetailsBtn');
    await toast(caller, 'Not sent. Please try again.');
    assert.equal(await caller.inputValue('#alertDescription'), 'Blue door');
    await caller.click('#sendDetailsBtn');
    await helper.locator('#navDetails', { hasText: 'Blue door' }).waitFor();

    await failOnce(helper, 'withdraw-response');
    await helper.click('#withdrawBtn');
    await toast(helper, 'No confirmation');
    await helper.locator('#navigationModal.active').waitFor();

    await helper.click('#findBtn');
    await failOnce(helper, 'ring-caller');
    await helper.click('#ringBtn');
    await toast(helper, 'No answer');
    await helper.click('#findClose');

    await helper.click('#markArrivedBtn');
    await caller.click('#arrivedOk');
    await failOnce(caller, 'still-need-help');
    await caller.click('#moreHelpBtn');
    await toast(caller, 'Could not reach the server');

    await helper.click('#tripCard');
    await failOnce(helper, 'end-alert');
    await helper.click('#endAlertBtn');
    await toast(helper, 'No confirmation');
    await helper.click('#endAlertBtn');
    await toast(helper, 'The alert is over');
    await caller.locator('#alertQuestion', { hasText: 'ended' }).waitFor();
});

test('without the map, the distance and direction still show the way, and the map can be tried again', async t => {
    const { helper } = await startSOS(t);
    await helper.click('#acceptAlertBtn');
    await helper.route('**/leaflet/leaflet.js', route => route.abort());
    await helper.click('#findBtn');
    await toast(helper, 'The map could not be loaded');
    await helper.locator('#findDistance', { hasText: 'm' }).waitFor();
    await helper.locator('#findDirection', { hasText: 'south' }).waitFor();
    await helper.click('#findClose');
    await helper.unroute('**/leaflet/leaflet.js');
    await helper.click('#findBtn');
    await helper.locator('#findMap .caller').waitFor();
});

test('an SOS that is called off at the very moment it goes out is ended, or stays visible', async t => {
    for (const canEnd of [true, false]) {
        await t.test(canEnd ? 'ended' : 'still visible', async t => {
            const page = await login(t, 'Ann');
            await page.evaluate(canEnd => {
                const real = request;
                request = async (name, data) => {
                    if (name === 'cancel-alert' && !canEnd) return null;
                    const result = await real(name, data);
                    if (name === 'send-sos') document.getElementById('pendingCancel').click();
                    return result;
                };
            }, canEnd);
            await page.click('#sosBtn', { force: true });
            await page.click('.alert-type-btn[data-type=medical]');
            await page.click('#sendAlertConfirm');
            await page.locator('#pendingSOS').waitFor({ state: 'hidden' });
            if (!canEnd) return page.locator('#activeAlertSection').waitFor();
            await page.waitForTimeout(300);
            await page.reload();
            await page.locator('#connectionBar.connected').waitFor({ state: 'attached' });
            assert.equal(await page.locator('#activeAlertSection').isVisible(), false);
        });
    }
});
