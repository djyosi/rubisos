// The address part of registration. OpenStreetMap is replaced by canned replies.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

const place = (lat, lon, address) => ({ lat: String(lat), lon: String(lon), address });
const LONDON = place(51.58, -0.2, { postcode: 'NW11 7AA', suburb: 'Golders Green', city: 'London', country: 'United Kingdom' });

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

// Opens the registration form. `reply` answers each address lookup, given its URL.
async function openForm(t, reply) {
    const context = await browser.newContext({
        geolocation: { latitude: 51.58, longitude: -0.2 }, permissions: ['geolocation']
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    page.lookups = [];
    await page.route('https://nominatim.openstreetmap.org/**', route => {
        const url = new URL(route.request().url());
        page.lookups.push(url);
        const json = reply(url);
        return json ? route.fulfill({ json }) : route.abort();
    });
    await loginThroughUI(page, server, `+4477009${String(++counter).padStart(5, '0')}`);
    await page.locator('#screen-register.active').waitFor();
    await page.click('#moreDetails summary');
    return page;
}

const fields = page => page.evaluate(() =>
    ['regStreet', 'regCity', 'regCountry', 'regPostcode'].map(id => document.getElementById(id).value));

async function find(page, postcode) {
    await page.fill('#regPostcode', postcode);
    await page.click('#findPostcodeBtn');
}

test('a postcode fills in its real city and country, and the account keeps its position', async t => {
    const page = await openForm(t, () => [LONDON]);
    await find(page, 'NW11 7AA');
    await page.locator('#toast', { hasText: 'Golders Green' }).waitFor();
    assert.deepEqual(await fields(page), ['', 'London', 'United Kingdom', 'NW11 7AA']);
    assert.equal(page.lookups[0].searchParams.get('postalcode'), 'NW11 7AA');

    await page.fill('#regStreet', '1 Test Road');
    await page.fill('#regName', 'Londoner');
    await page.fill('#regDOB', '1990-01-01');
    await page.check('[name=isAdult][value=yes]');
    await page.click('#registerForm button[type=submit]');
    await page.locator('#screen-home.active').waitFor();
    const { homeAddress } = await page.evaluate(() => currentUser);
    assert.deepEqual(homeAddress, {
        street: '1 Test Road', city: 'London', country: 'United Kingdom', postcode: 'NW11 7AA',
        coordinates: { lat: 51.58, lng: -0.2 }
    });
});

test('a postcode used in several countries lets you choose', async t => {
    const page = await openForm(t, () => [
        place(42.8, -73.9, { city: 'Schenectady', country: 'United States' }),
        place(52.5, 13.4, { town: 'Berlin', country: 'Germany' })
    ]);
    await find(page, '12345');
    await page.selectOption('#regAddressSelect', { label: 'Berlin, Germany' });
    assert.deepEqual((await fields(page)).slice(1, 3), ['Berlin', 'Germany']);
});

test('your current location fills in the whole address', async t => {
    const page = await openForm(t, () => place(51.58, -0.2, {
        house_number: '12', road: 'Finchley Road', city: 'London', country: 'United Kingdom', postcode: 'NW11 7AA'
    }));
    await page.click('#useLocationBtn');
    await page.locator('#toast', { hasText: 'check' }).waitFor();
    assert.deepEqual(await fields(page), ['12 Finchley Road', 'London', 'United Kingdom', 'NW11 7AA']);
    assert.equal(page.lookups[0].searchParams.get('lat'), '51.58');
});

test('an unknown postcode or a failed lookup never invents an address', async t => {
    for (const reply of [() => [], () => null]) {
        const page = await openForm(t, reply);
        await find(page, 'ZZ99 9ZZ');
        await page.locator('#toast', { hasText: 'type your address' }).waitFor();
        assert.deepEqual((await fields(page)).slice(0, 3), ['', '', '']);
    }
});
