// The login for Apple's reviewer: everything works there, and nothing of it touches the real app.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

const HERE = { latitude: 37.3349, longitude: -122.009 };
const ELSEWHERE = { latitude: 51.5, longitude: -0.12 }; // away from the neighbours of the first reviewer
const THIRD = { latitude: 32.08, longitude: 34.78 };
const DEMO = '+447700900900';
const CODE = '482913';

let server, browser;
before(async () => {
    server = await startServer({ DEMO_CODE: CODE, DEMO_SPEED: '10', ARRIVED_AFTER_SECONDS: '1' });
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    await server?.stopAndWait();
});

async function openPage(geolocation = HERE) {
    const context = await browser.newContext({ geolocation, permissions: ['geolocation'] });
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    await page.goto(server.url);
    return page;
}

async function demoLogin(geolocation) {
    const page = await openPage(geolocation);
    await page.fill('#loginPhone', DEMO);
    await page.click('#loginForm button[type=submit]');
    await page.locator('#codeForm').waitFor();
    await page.fill('#loginCode', CODE);
    await page.click('#codeForm button[type=submit]');
    await page.locator('#screen-home.active').waitFor();
    return page;
}

const verify = (code, phone = DEMO) => server.request('POST', '/api/auth/verify', { body: { phone, code } });
const shows = (page, text) => page.waitForFunction(wanted => document.body.innerText.includes(wanted), text);

test('The reviewer sends an SOS and is helped, and a real user right next to them sees nothing of it', async () => {
    const neighbour = '+972511000001';
    await server.signUp(neighbour, 'Real Neighbour');
    const real = await openPage();
    await loginThroughUI(real, server, neighbour);
    await real.locator('#screen-home.active').waitFor();
    assert.equal(await real.locator('#demoCard').isVisible(), false);

    const page = await demoLogin();
    await shows(page, '4 helpers nearby');
    assert.ok(await page.locator('#demoCard').isVisible());
    await page.click('#sosBtn', { force: true });
    await page.click('.alert-type-btn[data-type=medical]');
    await page.click('#sendAlertConfirm');
    await page.locator('#respondersList').getByText('Sam Okafor').waitFor();
    await shows(page, 'Sam Okafor has arrived');

    assert.equal(await real.locator('#incomingAlertModal').isVisible(), false);
    assert.match(await real.textContent('#nearbyCount'), /^0 helpers/);
    const { data } = await server.request('GET', '/api/stats');
    assert.deepEqual([data.totalUsers, data.totalAlerts], [1, 0], 'the real server knows nobody else');
    await Promise.all([page, real].map(p => p.context().close()));
});

test('The reviewer is asked to help, says they are there, and the neighbour confirms it', async () => {
    const page = await demoLogin(ELSEWHERE);
    await shows(page, '4 helpers nearby');
    await page.click('#practiceBtn');
    await page.locator('#incomingAlertModal').getByText('Grace Bennett').waitFor();
    await page.click('#acceptAlertBtn');
    await page.locator('#navigationModal').waitFor();

    // The app shares the location like this while the phone is locked
    const token = await page.evaluate(() => localStorage.getItem('rubisos_token'));
    const sent = await server.request('POST', '/api/users/journey-location', { token, body: { location: { lat: ELSEWHERE.latitude, lng: ELSEWHERE.longitude } } });
    assert.deepEqual(sent.data, { success: true, isComing: true });

    await page.click('#markArrivedBtn');
    await page.waitForFunction(() => /arrived|with them/i.test(document.getElementById('navigationModal').innerText));
    await page.context().close();
});

test('The login stays after opening the app again, and ends with the account', async () => {
    const page = await demoLogin(THIRD);
    await page.reload();
    await page.locator('#screen-home.active').waitFor();
    await shows(page, 'Alex Taylor');
    await shows(page, '4 helpers nearby');
    const token = await page.evaluate(() => localStorage.getItem('rubisos_token'));
    assert.deepEqual((await server.request('DELETE', '/api/users/me', { token })).data, { success: true });
    assert.equal((await server.request('GET', '/api/users/nearby', { token })).status, 401);
    assert.equal((await verify(CODE)).data.user.name, 'Alex Taylor', 'the next login has an account again');
    await page.context().close();
});

test('The demo code opens nothing else', async () => {
    const phone = '+972511000002';
    await server.request('POST', '/api/auth/request-code', { body: { phone } });
    assert.equal((await verify(CODE, phone)).status, 401, 'not for another number');

    const { data: { token } } = await verify(CODE);
    assert.equal((await server.request('GET', '/api/users/nearby', { token: token.replace('demo-', '') })).status, 401);
    assert.equal((await server.request('GET', '/api/center/me', { token })).status === 200, false);
});

test('Guessing the demo code is stopped', async () => {
    const wrong = [];
    for (let i = 0; i < 11; i++) wrong.push((await verify('000000')).status);
    assert.deepEqual(wrong, [...Array(10).fill(401), 429]);
});

test('Without DEMO_CODE the demo number is like any other', async () => {
    const plain = await startServer({ DEMO_CODE: '' });
    try {
        await plain.request('POST', '/api/auth/request-code', { body: { phone: DEMO } });
        const code = await plain.codeFor(DEMO);
        const { data } = await plain.request('POST', '/api/auth/verify', { body: { phone: DEMO, code } });
        assert.equal(data.user, null);
        assert.doesNotMatch(data.token, /^demo-/);
        assert.equal((await plain.request('GET', '/api/users/nearby', { token: `demo-${data.token}` })).status, 401);
    } finally {
        await plain.stopAndWait();
    }
});
