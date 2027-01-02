// Once registered on a phone, people stay logged in there.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;
before(async () => { [server, browser] = await Promise.all([startServer(), chromium.launch()]); });
after(async () => { await browser?.close(); server?.stop(); });

async function open(t, options = {}) {
    const context = await browser.newContext({ geolocation: { latitude: 10, longitude: 10 }, permissions: ['geolocation'], ...options });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    return page;
}
async function login(t, name) {
    const phone = `+4477005${String(++counter).padStart(5, '0')}`;
    if (name) await server.signUp(phone, name);
    const page = await open(t);
    await loginThroughUI(page, server, phone);
    await page.locator(name ? '#screen-home.active' : '#screen-register.active').waitFor();
    return Object.assign(page, { phone });
}
const codesSent = (phone) => server.log().split(`SMS to ${phone}`).length - 1;

test('the login survives when the phone clears what the app has stored, as Safari does after a week', async t => {
    const page = await login(t, 'Ann');
    const codes = codesSent(page.phone);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.locator('#screen-home.active', { hasText: 'Ann' }).waitFor();
    await page.locator('#connectionBar.connected').waitFor({ state: 'attached' });
    assert.equal(codesSent(page.phone), codes);
});

test('a login from before this version gets the same protection when the app is opened', async t => {
    const page = await login(t, 'Bob');
    await page.context().clearCookies();
    const isSaved = page.waitForResponse(r => r.url().endsWith('/api/auth/resume') && r.ok());
    await page.reload();
    await isSaved;
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.locator('#screen-home.active', { hasText: 'Bob' }).waitFor();
});

test('a page cannot read the saved login', async t => {
    const page = await login(t, 'Cat');
    const [cookie] = await page.context().cookies(`${server.url}/api/auth`);
    assert.deepEqual([cookie.httpOnly, cookie.sameSite], [true, 'Strict']);
    assert.ok(cookie.expires > Date.now() / 1000 + 300 * 24 * 60 * 60);
});

test('after logging out, also without a connection, the app stays logged out', async t => {
    for (const isOffline of [false, true]) {
        const page = await login(t, 'Dan');
        if (isOffline) await page.route('**/api/auth/logout', route => route.abort());
        await page.evaluate(() => logout());
        await page.locator('#screen-login.active').waitFor();
        await page.reload();
        await page.waitForTimeout(700);
        assert.equal(await page.locator('#screen-login.active').count(), 1, `offline: ${isOffline}`);
        assert.equal(await page.evaluate(() => localStorage.getItem('rubisos_token')), null);
    }
});

test('someone who closes the app before finishing registration goes on without a new code', async t => {
    const page = await login(t);
    await page.reload();
    await page.locator('#screen-register.active').waitFor();
    assert.equal(await page.inputValue('#regPhone'), page.phone);
    await page.fill('#regName', 'Eve');
    await page.check('[name=isAdult][value=yes]');
    await page.click('#registerForm button[type=submit]');
    await page.locator('#screen-home.active', { hasText: 'Eve' }).waitFor();
    assert.equal(codesSent(page.phone), 1);
});

test('logging in again never asks for the details again', async t => {
    const page = await login(t, 'Fay');
    const other = await open(t);
    await loginThroughUI(other, server, page.phone);
    await other.locator('#screen-home.active', { hasText: 'Fay' }).waitFor();
});

test('on an iPhone, Safari says to use the Home Screen icon first, as it keeps its own login', async t => {
    const { defaultBrowserType, ...iPhone } = devices['iPhone 13'];
    const safari = await open(t, iPhone);
    await safari.goto(server.url);
    await safari.locator('#homeScreenHint', { hasText: 'Add to Home Screen' }).waitFor();

    const icon = await open(t, iPhone);
    await icon.addInitScript(() => { Object.defineProperty(navigator, 'standalone', { value: true }); });
    await icon.goto(server.url);
    await icon.locator('#screen-login.active').waitFor();
    assert.equal(await icon.locator('#homeScreenHint').isVisible(), false);

    const computer = await open(t);
    await computer.goto(server.url);
    assert.equal(await computer.locator('#homeScreenHint').isVisible(), false);
});
