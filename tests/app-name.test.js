// People see one name everywhere, and it comes from one place.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const APP_NAME = require('../client/app-name');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
before(async () => { [server, browser] = await Promise.all([startServer(), chromium.launch()]); });
after(async () => { await browser?.close(); server?.stop(); });

test('the pages, the Home Screen icon and the emergency center have the name', async () => {
    for (const page of ['/', '/index.html', '/manifest.webmanifest', '/center/', '/center/index.html']) {
        const { status, text } = await server.request('GET', page);
        assert.equal(status, 200, page);
        assert.ok(text.includes(APP_NAME), page);
        assert.doesNotMatch(text, /rubiSOS|\{\{APP/, page);
    }
    const { data } = await server.request('GET', '/manifest.webmanifest');
    assert.deepEqual([data.name, data.short_name], [APP_NAME, APP_NAME]);
    const response = await fetch(`${server.url}/center/`);
    assert.match(response.headers.get('content-type'), /html/);
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
});

test('no other text uses the old name, or names the app by itself', () => {
    const root = path.join(__dirname, '..');
    const files = ['client', 'center', 'server', 'server/services', 'server/routes'].flatMap(folder => (
        fs.readdirSync(path.join(root, folder)).filter(f => /\.(js|html|webmanifest)$/.test(f)).map(f => path.join(folder, f))
    )).filter(f => f !== path.join('client', 'app-name.js'));
    const found = files.filter(f => new RegExp(`rubiSOS|${APP_NAME}`).test(fs.readFileSync(path.join(root, f), 'utf8')));
    assert.deepEqual(found, []);
});

test('the login, the login code and the app say it', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(4000);
    await loginThroughUI(page, server, '+447700600001');
    await page.locator('#screen-register.active').waitFor();
    assert.equal(await page.textContent('.app-title'), APP_NAME);
    assert.equal(await page.title(), `${APP_NAME} - Emergency Response`);
    assert.match(server.log(), new RegExp(`Your ${APP_NAME} code is`));
});
