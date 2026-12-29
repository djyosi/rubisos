// The last few hundred metres: both people live on a map, an arrow, and a way to make the phone ring.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

let server, browser;
let counter = 0;
before(async () => { [server, browser] = await Promise.all([startServer(), chromium.launch()]); });
after(async () => { await browser?.close(); server?.stop(); });

const METRES = 1 / 111200;
const place = () => 40 + ++counter * 0.2;

async function login(t, name, latitude) {
    const phone = `+4477005${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext({
        viewport: { width: 390, height: 664 }, geolocation: { latitude, longitude: -0.1, accuracy: 8 }, permissions: ['geolocation']
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('dialog', dialog => dialog.accept());
    await page.route('https://tile.openstreetmap.org/**', route => route.abort());
    page.moveTo = (latitude, accuracy = 8) => context.setGeolocation({ latitude, longitude: -0.1, accuracy });
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.evaluate(() => { locationInterval = 100; });
    await page.waitForTimeout(400);
    return page;
}

async function start(t, metres, type = 'medical', at = place()) {
    const [sender, helper] = await Promise.all([login(t, 'Ann', at), login(t, 'Hal', at + metres * METRES)]);
    await sender.click('#sosBtn', { force: true });
    await sender.click(`.alert-type-btn[data-type=${type}]`);
    await sender.click('#sendAlertConfirm');
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    return { sender, helper, at };
}

test('close to the caller, the helper sees both of them on a map, with distance and direction', async t => {
    const { helper, at } = await start(t, 800);
    assert.equal(await helper.locator('#findBtn').isVisible(), false);
    await helper.moveTo(at + 200 * METRES);
    await helper.click('#findBtn');
    await helper.locator('#findDistance', { hasText: '200 m' }).waitFor();
    await helper.locator('#findDirection', { hasText: 'south' }).waitFor();
    await helper.locator('#findAccuracy', { hasText: /accurate to about 8 m/ }).waitFor();
    await helper.locator('#findMap .me').waitFor();
    await helper.locator('#findMap .caller').waitFor();
    await helper.moveTo(at + 50 * METRES);
    await helper.locator('#findDistance', { hasText: '50 m' }).waitFor();
});

test('the caller is followed while the alert is active, and nobody else sees it', async t => {
    const at = place();
    const watcher = await login(t, 'Oda', at + 10 * METRES);
    const { sender, helper } = await start(t, 200, 'medical', at);
    await watcher.evaluate(() => { window.got = []; socket.onAny(event => got.push(event)); });
    await helper.click('#findBtn');
    await helper.locator('#findDistance', { hasText: '200 m' }).waitFor();
    await sender.moveTo(at + 60 * METRES);
    await helper.locator('#findDistance', { hasText: '140 m' }).waitFor();
    assert.equal(await watcher.evaluate(() => got.includes('caller-position')), false);
    assert.equal(await sender.evaluate(() => locationWatch !== null), true);
    await sender.click('#safeBtn');
    await helper.locator('#findModal.active').waitFor({ state: 'detached' });
    assert.equal(await sender.evaluate(() => locationWatch), null);
    assert.equal(await helper.evaluate(() => locationWatch), null);
});

test('when the caller moves far, the directions follow; a poor GPS reading changes nothing', async t => {
    const { sender, helper, at } = await start(t, 500);
    const link = () => helper.getAttribute('#googleLink', 'href');
    const before = await link();
    await sender.moveTo(at + 300 * METRES, 400);
    await helper.waitForTimeout(700);
    assert.equal(await link(), before);
    await sender.moveTo(at + 300 * METRES, 10);
    await helper.locator('#toast', { hasText: 'Ann has moved' }).waitFor();
    assert.notEqual(await link(), before);
    await helper.locator('#findBtn').waitFor(); // 200 m away now
});

test('the arrow points to the caller, and turns with the phone', async t => {
    const { helper } = await start(t, 100); // the caller is to the south
    await helper.click('#findBtn');
    const arrow = helper.locator('#findArrow');
    assert.equal(await arrow.isVisible(), false); // no compass yet
    const turnTo = heading => helper.evaluate(h => {
        window.dispatchEvent(Object.assign(new Event('deviceorientation'), { webkitCompassHeading: h }));
    }, heading);
    const angle = () => arrow.evaluate(a => Math.round(Number(a.dataset.angle)));
    await turnTo(0);
    await arrow.waitFor();
    assert.equal(await angle(), 180);
    await turnTo(180);
    assert.equal(await angle(), 0);
});

test("a helper can make the caller's phone ring, except where a noise is dangerous", async t => {
    const { sender, helper } = await start(t, 100);
    await helper.click('#findBtn');
    await helper.click('#ringBtn');
    await helper.locator('#toast', { hasText: 'is ringing' }).waitFor();
    await sender.locator('#toast', { hasText: 'Hal is looking for you' }).waitFor();
    assert.equal(await sender.evaluate(() => isSirenPlaying()), true);

    for (const type of ['violence', 'break-in', 'unsafe']) {
        const quiet = await start(t, 100, type);
        await quiet.helper.click('#findBtn');
        assert.equal(await quiet.helper.locator('#ringBtn').isVisible(), false, type);
        const refused = await quiet.helper.evaluate(() => request('ring-caller', { alertId: respondingAlertId }));
        assert.equal(refused.success, false, type);
    }
});
