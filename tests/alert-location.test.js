// Helpers must see where the emergency is. The map service is a local stand-in.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser, mapService;
let mapReply;
let counter = 0;

before(async () => {
    mapService = http.createServer((req, res) => setTimeout(() => {
        res.writeHead(mapReply ? 200 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mapReply || {}));
    }, 700));
    await new Promise(resolve => mapService.listen(0, resolve));
    server = await startServer({
        NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}`,
        GEOCODER_URL: `http://127.0.0.1:${mapService.address().port}`
    });
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    server?.stop();
    mapService?.close();
});

async function login(t, name) {
    const phone = `+4477008${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext({
        geolocation: { latitude: 51.57725, longitude: -0.19625 }, permissions: ['geolocation']
    });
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

const ADDRESS = 'Near 12 Finchley Road, Golders Green, London, NW11 7NA, United Kingdom';

test('a helper sees the position at once, then the street address, everywhere it is shown', async t => {
    mapReply = { address: { house_number: '12', road: 'Finchley Road', suburb: 'Golders Green', city: 'London', postcode: 'NW11 7NA', country: 'United Kingdom' } };
    const [sender, helper] = await Promise.all([login(t, 'Ann'), login(t, 'Ben')]);
    await sendSOS(sender);
    await helper.locator('#incomingAlertModal.active').waitFor();
    assert.equal(await helper.textContent('#alertLocation'), '51.57725, -0.19625');
    assert.match(await helper.getAttribute('#alertMapLink', 'href'), /^https:\/\/www\.google\.com\/maps\/.*51\.57725,-0\.19625/);
    await helper.locator('#alertLocation', { hasText: ADDRESS }).waitFor();

    await helper.click('#acceptAlertBtn');
    await helper.locator('#navAddress', { hasText: ADDRESS }).waitFor();
    await helper.click('#navigationModal .btn-secondary');
    await helper.evaluate(() => navigateTo('live-alerts'));
    await helper.locator('#liveAlertsList', { hasText: ADDRESS }).waitFor();
});

test('without an address, the helper still gets the position and a map link', async t => {
    mapReply = null;
    const [sender, helper] = await Promise.all([login(t, 'Cat'), login(t, 'Dov')]);
    await sendSOS(sender);
    await helper.locator('#incomingAlertModal.active').waitFor();
    await helper.waitForTimeout(1200);
    assert.equal(await helper.textContent('#alertLocation'), '51.57725, -0.19625');
    await helper.locator('#alertMapLink').waitFor();
});

test('a helper whose app is closed gets the full address in a push message', async t => {
    mapReply = { address: { house_number: '12', road: 'Finchley Road', suburb: 'Golders Green', city: 'London', postcode: 'NW11 7NA', country: 'United Kingdom' } };
    const [sender, helper] = await Promise.all([login(t, 'Eve'), login(t, 'Flo')]);
    const saved = await server.request('POST', '/api/users/push-subscription', {
        token: await helper.evaluate(() => localStorage.getItem('rubisos_token')),
        body: { subscription: { endpoint: 'https://web.push.apple.com/flo', keys: {
            p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'),
            auth: crypto.randomBytes(16).toString('base64url')
        } } }
    });
    assert.equal(saved.status, 200);
    await helper.goto('about:blank');
    await sendSOS(sender);
    await sender.waitForTimeout(1200);
    const pushes = server.log().split('\n').filter(line => line.startsWith('PUSH https://web.push.apple.com/flo'));
    assert.equal(pushes.length, 2); // at once, then again with the address
    assert.ok(pushes[1].includes('Eve') && pushes[1].includes(ADDRESS), pushes[1]);
});
