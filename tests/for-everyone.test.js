// The app works for people who see badly, shake, or use a keyboard or screen reader, and tells them the truth.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { source: axe } = require('axe-core');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;
before(async () => {
    [server, browser] = await Promise.all([startServer({ CONTACT_EMAIL: 'help@example.org' }), chromium.launch()]);
});
after(async () => { await browser?.close(); server?.stop(); });

async function login(t, name, latitude = 20 + counter) {
    const phone = `+4477007${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext({
        viewport: { width: 320, height: 568 }, geolocation: { latitude, longitude: 1 }, permissions: ['geolocation'], reducedMotion: 'reduce'
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    return page;
}

// Contrast, names for screen readers, sizes of what can be tapped, and nothing wider than the phone
async function check(page, where) {
    await page.evaluate(axe);
    const problems = await page.evaluate(async () => {
        const { violations } = await window.axe.run({ runOnly: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] });
        const modal = document.querySelector('.alert-modal.active');
        const small = [...(modal || document).querySelectorAll('button, .btn, input, select, textarea')]
            .filter(el => el.type !== 'checkbox' && el.offsetParent && !el.closest('[inert]'))
            .filter(el => el.getBoundingClientRect().height < 44 || el.getBoundingClientRect().width < 44).map(el => `too small: ${el.id || el.textContent}`);
        const cut = [...document.querySelectorAll('.screen.active, .alert-modal.active .alert-content')]
            .filter(el => el.scrollWidth > el.clientWidth).map(el => `too wide: ${el.id || el.parentElement.id}`);
        return [...violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join()}`), ...small, ...cut];
    });
    assert.deepEqual(problems, [], where);
}

test('every screen passes the accessibility checks on the smallest phone', async t => {
    const page = await login(t, 'Ann');
    for (const to of ['home', 'live-alerts', 'notifications', 'nearby', 'alerts', 'profile', 'settings']) {
        await page.evaluate(to => navigateTo(to), to);
        await page.waitForTimeout(150);
        await check(page, to);
    }
    await page.click('#deleteAccountBtn');
    await check(page, 'delete');
    await page.goto(`${server.url}/privacy.html`);
    await check(page, 'privacy');
});

test('so do the screens of an emergency, for the caller and the helper', async t => {
    const [caller, helper] = await Promise.all([login(t, 'Christopher Longname-Montgomery', 60), login(t, 'Hal', 60.004)]);
    await helper.waitForTimeout(400);
    await caller.click('#sosBtn');
    await check(caller, 'types');
    await caller.click('.alert-type-btn[data-type=violence]');
    await check(caller, 'countdown');
    await caller.click('#sendAlertConfirm');
    await helper.locator('#incomingAlertModal.active').waitFor();
    await check(helper, 'request');
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    await check(helper, 'directions');
    await caller.locator('#respondersList .responder-item').waitFor();
    await check(caller, 'own alert');
    await caller.click('#cancelAlertBtn');
    await helper.locator('#alertOverModal.active').waitFor();
    await check(helper, 'over');
    await helper.click('#alertOverOk');
    await helper.evaluate(() => navigateTo('alerts'));
    await helper.click('#alertsList >> text=Report a problem');
    await check(helper, 'report');
});

test('with a keyboard only: the menu and the types work, and a window keeps the focus', async t => {
    const page = await login(t, 'Kay');
    await page.focus('#menuBtn');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.side-menu.active').count(), 0);
    await page.focus('#sosBtn');
    await page.keyboard.press('Enter');
    await page.focus('.alert-type-btn[data-type=fire]');
    await page.keyboard.press('Enter');
    await page.focus('#pendingCancel');
    await page.keyboard.press('Enter');
    await page.evaluate(() => openModal('deleteModal'));
    for (let i = 0; i < 6; i++) {
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => Boolean(document.activeElement.closest('.screen, #menuBtn'))), false);
    }
});

test('someone without an account sees no menu that leads to an SOS button that cannot work', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto(server.url);
    assert.equal(await page.locator('#menuBtn').isVisible(), false);
    const inside = await login(t, 'Lou');
    await inside.locator('#menuBtn').waitFor();
    await inside.evaluate(() => logout());
    await inside.locator('#screen-login.active').waitFor();
    assert.equal(await inside.locator('#menuBtn').isVisible(), false);
});

test('the home screen keeps saying it when the connection is gone', async t => {
    const page = await login(t, 'Moe');
    await page.evaluate(() => { socket.io.reconnection(false); socket.io.engine.close(); });
    await page.locator('#connectionBar', { hasText: 'An SOS cannot go out or reach you now. In danger, call 999.' }).waitFor();
    await page.evaluate(() => socket.connect());
    await page.locator('#connectionBar').waitFor({ state: 'hidden' });
});

test('helpers are drawn as far away as they are, without saying who or where', async t => {
    const [page] = await Promise.all([login(t, 'Ned', 70), login(t, 'Near', 70.004), login(t, 'Far', 70.02)]);
    await page.waitForTimeout(400);
    const stats = await page.evaluate(() => request('get-stats'));
    assert.deepEqual(stats.nearbyKm, [0.4, 2.2]);
    await page.evaluate(() => refreshStats());
    await page.locator('.helper-light').nth(1).waitFor();
    const fromMiddle = await page.locator('.helper-light').evaluateAll(lights => lights.map(l => Math.hypot(parseFloat(l.style.left) - 50, parseFloat(l.style.top) - 50)));
    assert.ok(fromMiddle[0] < 39 && fromMiddle[1] > 39 && fromMiddle[1] < 50, String(fromMiddle));
});

test('the privacy page says whom to ask, and no other site can put the app in a frame', async () => {
    const response = await fetch(`${server.url}/privacy.html`);
    const text = await response.text();
    assert.match(text, /mailto:help@example\.org/);
    assert.doesNotMatch(text, /\{\{/);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
});
