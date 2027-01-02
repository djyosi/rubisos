// Attacks a stranger could try, against the real server.
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

const HERE = { latitude: 32.08, longitude: 34.78 };
const FAR = { latitude: 31.25, longitude: 34.79 }; // ~90 km away
const XSS = '<img src=x onerror="window.pwned=1">';

let server, browser;
let contexts = [];
let counter = 0;
const nextPhone = () => `+972511${String(++counter).padStart(6, '0')}`;

before(async () => {
    server = await startServer();
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    server?.stop();
});
afterEach(async () => {
    await Promise.all(contexts.map(c => c.close()));
    contexts = [];
});

async function openPage(geolocation = HERE) {
    const context = await browser.newContext({ geolocation, permissions: ['geolocation'] });
    contexts.push(context);
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    return page;
}

async function login(name, geolocation) {
    const phone = nextPhone();
    await server.signUp(phone, name);
    const page = await openPage(geolocation);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(300);
    page.phone = phone;
    page.token = await page.evaluate(() => localStorage.getItem('rubisos_token'));
    return page;
}

async function sendSOS(page, description = '') {
    await page.click('#sosBtn', { force: true });
    await page.click('.alert-type-btn[data-type=medical]');
    await page.click('#sendAlertConfirm');
    await page.locator('#activeAlertSection').waitFor();
    if (!description) return;
    await page.fill('#alertDescription', description);
    await page.click('#sendDetailsBtn');
}

const alertsSeenBy = async page =>
    (await server.request('GET', '/api/alerts/all-active', { token: page.token })).data.alerts;

test('knowing a phone number reveals nothing about its owner', async () => {
    const phone = nextPhone();
    await server.signUp(phone, 'Private Person');
    const known = await server.request('POST', '/api/auth/request-code', { body: { phone } });
    const unknown = await server.request('POST', '/api/auth/request-code', { body: { phone: nextPhone() } });
    assert.equal(known.status, 200);
    assert.equal(known.text, unknown.text);
    const old = await server.request('POST', '/api/users/login', { body: { phone } });
    assert.doesNotMatch(old.text, /Private Person|Secret St/);
});

test('a wrong code gets no session', async () => {
    const phone = nextPhone();
    await server.request('POST', '/api/auth/request-code', { body: { phone } });
    const code = await server.codeFor(phone) === '000000' ? '000001' : '000000';
    const { status, data } = await server.request('POST', '/api/auth/verify', { body: { phone, code } });
    assert.equal(status, 401);
    assert.equal(data.token, undefined);
});

test('malformed login requests are refused', async () => {
    for (const phone of [undefined, 'abc', '+1555', { $gt: '' }, ['+972500000001']]) {
        assert.equal((await server.request('POST', '/api/auth/request-code', { body: { phone } })).status, 400);
        assert.equal((await server.request('POST', '/api/auth/verify', { body: { phone, code: {} } })).status, 401);
    }
});

test('the hosting provider can check the server without logging in', async () => {
    for (const route of ['/api/health', '/api/stats']) {
        assert.equal((await server.request('GET', route)).status, 200, route);
    }
});

test('user and alert data need a session', async () => {
    const routes = [
        ['GET', '/api/alerts/all-active'], ['GET', '/api/alerts/some-id'], ['GET', '/api/alerts/user/+972500000001'],
        ['POST', '/api/alerts/send'], ['POST', '/api/alerts/resolve'], ['GET', '/api/users/nearby?lat=32&lng=34'],
        ['POST', '/api/users/register'], ['PATCH', '/api/users/profile'], ['PATCH', '/api/users/settings'],
        ['POST', '/api/users/location']
    ];
    for (const [method, route] of routes) {
        const { status } = await server.request(method, route, { body: method === 'GET' ? undefined : {} });
        assert.equal(status, 401, `${method} ${route}`);
    }
});

test('you can only register the phone you verified', async () => {
    const phone = nextPhone();
    const token = await server.verifyPhone(phone);
    const register = body => server.request('POST', '/api/users/register', {
        token, body: { name: 'Mallory', dateOfBirth: '1990-01-01', ...body }
    });
    assert.equal((await register({ phone: nextPhone() })).status, 403);
    assert.equal((await register({})).data.user.phone, phone);
});

test('registration without a name or a real birth date is refused', async () => {
    const token = await server.verifyPhone(nextPhone());
    for (const body of [{}, { name: ' ', dateOfBirth: '1990-01-01' }, { name: 'A', dateOfBirth: 'soon' },
        { name: { a: 1 }, dateOfBirth: '1990-01-01' }]) {
        assert.equal((await server.request('POST', '/api/users/register', { token, body })).status, 400);
    }
});

test('you cannot act for another phone number', async () => {
    const token = await server.signUp(nextPhone(), 'Mallory');
    const victim = nextPhone();
    const attempts = [
        ['PATCH', '/api/users/profile', { phone: victim, name: 'Hacked' }],
        ['PATCH', '/api/users/settings', { phone: victim }],
        ['POST', '/api/alerts/send', { senderPhone: victim }],
        ['POST', '/api/alerts/respond', { responderPhone: victim }]
    ];
    for (const [method, route, body] of attempts) {
        assert.equal((await server.request(method, route, { token, body })).status, 403, `${method} ${route}`);
    }
    // There is no address for the history of someone else
    assert.equal((await server.request('GET', `/api/alerts/user/${victim}`, { token })).status, 404);
});

test('a socket without a valid session is refused', async () => {
    const page = await openPage();
    await page.goto(server.url);
    for (const auth of [{}, { token: 'token_123_abc' }]) {
        const outcome = await page.evaluate(options => new Promise(resolve => {
            const s = io({ auth: options, forceNew: true, reconnection: false });
            s.on('connect', () => resolve('connected'));
            s.on('connect_error', e => resolve(e.message));
        }), auth);
        assert.equal(outcome, 'unauthorized');
    }
});

test('a socket cannot claim to be someone else', async () => {
    const victimPhone = nextPhone();
    await server.signUp(victimPhone, 'Victim');
    const attacker = await login('Mallory');
    await attacker.evaluate(phone => socket.emitWithAck('register', { phone, location: currentLocation }), victimPhone);
    await sendSOS(attacker);
    const [alert] = await alertsSeenBy(attacker);
    assert.equal(alert.senderName, 'Mallory');
});

test('an alert is hidden from people outside its area', async () => {
    const sender = await login('Hidden Victim');
    const stranger = await login('Stranger', FAR);
    await sendSOS(sender);
    assert.deepEqual((await alertsSeenBy(stranger)).filter(a => a.senderName === 'Hidden Victim'), []);
    const { alertId } = (await alertsSeenBy(sender)).find(a => a.senderName === 'Hidden Victim');
    const reply = await stranger.evaluate(id => socket.emitWithAck('respond-to-alert', { alertId: id }), alertId);
    assert.equal(reply.success, false);
});

test("phone numbers are shared only between the sender and people who respond", async () => {
    const sender = await login('Caller');
    const helper = await login('Helper');
    await sendSOS(sender);
    const seen = async page => (await alertsSeenBy(page)).find(a => a.senderName === 'Caller');
    assert.equal((await seen(helper)).senderPhone, undefined);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    assert.equal((await seen(helper)).senderPhone, sender.phone);
    const bystander = await login('Bystander');
    assert.doesNotMatch(JSON.stringify(await seen(bystander)), new RegExp(`\\${sender.phone}|\\${helper.phone}`));
});

test('names and descriptions cannot run code in other browsers', async () => {
    const sender = await login(`${XSS}Eve`);
    const helper = await login(`${XSS}Trudy`);
    await sendSOS(sender, XSS);
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal.active').waitFor();
    await sender.locator('#respondersList', { hasText: 'Trudy' }).waitFor();
    await helper.evaluate(() => closeModal('navigationModal'));
    await helper.evaluate(() => navigateTo('live-alerts'));
    await helper.locator('#liveAlertsList .stat-card', { hasText: 'Eve' }).click();
    await helper.locator('#navigationModal.active', { hasText: 'Eve' }).waitFor();
    await helper.evaluate(() => navigateTo('notifications'));
    await helper.waitForTimeout(300);
    for (const page of [sender, helper]) assert.equal(await page.evaluate(() => window.pwned), undefined);
});

test('an alert type or location that is not valid cannot be stored', async () => {
    const page = await login('Fuzzer');
    const send = data => page.evaluate(d => socket.emitWithAck('send-sos', d), data);
    assert.equal((await send({ type: 'medical', location: { lat: '"><script>', lng: 1 } })).success, false);
    assert.equal((await send({ type: 'medical' })).success, false);
    assert.equal((await send(null)).success, false);
    assert.equal((await send({ type: XSS, location: { lat: 32.08, lng: 34.78 } })).success, true);
    assert.equal((await alertsSeenBy(page)).find(a => a.senderName === 'Fuzzer').type, 'other');
});

test('logging out ends the session everywhere it is used', async () => {
    const page = await login('Leaver');
    const other = await page.context().newPage();
    await other.goto(server.url);
    await other.locator('#connectionBar.connected').waitFor({ state: 'attached' });
    await page.evaluate(() => addNotification({ type: 'alert', title: 't', message: 'private', timestamp: new Date() }));
    await page.evaluate(() => logout());
    await page.locator('#screen-login.active').waitFor();
    await other.waitForFunction(() => !socket.connected);
    assert.equal((await server.request('GET', '/api/alerts/all-active', { token: page.token })).status, 401);
    assert.equal(await page.evaluate(() => localStorage.length), 0);
});

test('a session the server no longer knows sends you back to login', async () => {
    const page = await openPage();
    await page.goto(server.url);
    await page.evaluate(() => {
        localStorage.setItem('rubisos_user', JSON.stringify({ name: 'Old', phone: '+972500000009' }));
        localStorage.setItem('rubisos_token', 'token_1_old');
        // Not a reload: the app starts again by itself, and WebKit may never finish loading when the two overlap
        initApp();
    });
    await page.locator('#toast', { hasText: 'log in again' }).waitFor();
    await page.locator('#screen-login.active').waitFor();
});

test('a new user can verify their phone and create an account', async () => {
    const page = await openPage();
    const phone = nextPhone();
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-register.active').waitFor();
    assert.equal(await page.inputValue('#regPhone'), phone);
    await page.fill('#regName', 'Newcomer');
    await page.click('#moreDetails summary');
    await page.fill('#regDOB', '1990-01-01');
    await page.fill('#regPostcode', '12345');
    await page.fill('#regStreet', 'Herzl 1');
    await page.fill('#regCity', 'Tel Aviv');
    await page.fill('#regCountry', 'Israel');
    await page.check('[name=isAdult][value=yes]');
    await page.click('#registerForm button[type=submit]');
    await page.locator('#screen-home.active').waitFor();
    await page.locator('#userNameDisplay', { hasText: 'Newcomer' }).waitFor();
});

test('a wrong code in the login screen can be corrected', async () => {
    const page = await openPage();
    const phone = nextPhone();
    await server.signUp(phone, 'Typo');
    await page.goto(server.url);
    await page.fill('#loginPhone', phone);
    await page.click('#loginForm button[type=submit]');
    await page.locator('#codeForm').waitFor();
    const code = await server.codeFor(phone);
    await page.fill('#loginCode', code === '000000' ? '000001' : '000000');
    await page.click('#codeForm button[type=submit]');
    await page.locator('#toast', { hasText: 'Wrong or expired code' }).waitFor();
    await page.fill('#loginCode', code);
    await page.click('#codeForm button[type=submit]');
    await page.locator('#screen-home.active').waitFor();
});

test('production without an SMS provider refuses logins and never logs a code', async t => {
    const production = await startServer({ NODE_ENV: 'production' });
    t.after(() => production.stop());
    const { status } = await production.request('POST', '/api/auth/request-code', { body: { phone: nextPhone() } });
    assert.equal(status, 503);
    assert.doesNotMatch(production.log(), /\d{6}\b.*code|code.*\b\d{6}\b/);
});

test('numbers from any country can log in, but need a country code', async () => {
    const status = async phone =>
        (await server.request('POST', '/api/auth/request-code', { body: { phone } })).status;
    for (const phone of ['+447700900001', '+972500000777', '+12025550123', '+33199000001']) {
        assert.equal(await status(phone), 200, phone);
    }
    for (const phone of ['07700900001', '+07700900001', '+4477', '+4477009000011234', '+44770090000x']) {
        assert.equal(await status(phone), 400, phone);
    }
});

test('a UK number typed with spaces works on the login screen', async () => {
    const page = await openPage();
    await page.goto(server.url);
    await page.fill('#loginPhone', '+44 7700 900-002');
    await page.click('#loginForm button[type=submit]');
    await page.locator('#codeForm').waitFor();
    await page.fill('#loginCode', await server.codeFor('+447700900002'));
    await page.click('#codeForm button[type=submit]');
    await page.locator('#screen-register.active').waitFor();
});
