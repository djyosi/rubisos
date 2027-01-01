// The log tells the whole story of an SOS, also what went wrong on a phone, and nothing private.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { io } = require('socket.io-client');
const log = require('../server/services/log');
const { createClientLog } = require('../server/services/client-log');
const { startServer, loginThroughUI, isWebKit } = require('./helpers');

const kmNorth = km => ({ lat: 51.50123 + km / 111.2, lng: -0.10456 });
let server, browser;
let counter = 0;
const nextPhone = () => `+4477007${String(++counter).padStart(5, '0')}`;

before(async () => { [server, browser] = await Promise.all([startServer(), chromium.launch()]); });
after(async () => {
    await browser?.close();
    server?.stop();
});

async function until(check) {
    for (let i = 0; i < 100; i++) {
        const result = check();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Never happened: ${check}`);
}
// Without what only the test server prints: login codes, as there is no real way to send them
const lines = () => server.log().split('\n').filter(line => !line.startsWith('[dev] SMS'));
const linesAbout = id => lines().filter(line => line.includes(`sos=${id.slice(0, 8)}`));
const has = (list, pattern) => assert.ok(list.some(line => pattern.test(line)), `${pattern} not in:\n${list.join('\n')}`);

// Collects what a function writes
function capture(run) {
    const written = [];
    const methods = ['log', 'warn', 'error'];
    const originals = methods.map(name => console[name]);
    methods.forEach(name => { console[name] = text => written.push(text); });
    try { run(); } finally { methods.forEach((name, i) => { console[name] = originals[i]; }); }
    return written;
}

async function connect(t, token, km) {
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.close());
    await new Promise(resolve => socket.once('connect', resolve));
    socket.ask = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    await socket.ask('register', { location: kmNorth(km) });
    return socket;
}

test('private things in an error message are hidden, and ids are not', () => {
    const [line] = capture(() => log.error('Broken', new Error(
        "The 'To' number +44 7700 900123 or 07700900124, ann@example.com at 51.50123,-0.10456 code 123456 key "
        + `${'ab12'.repeat(16)}\nFAKE line`), { user: '12345678' }));
    assert.doesNotMatch(line, /7700|900124|ann@|51\.5|0\.10|123456 |ab12|\n/);
    assert.match(line, /^ERROR Broken user=12345678 error=".*FAKE line" at="/);
    assert.equal(log.describeId('user_c47fe262-0133-464d-98b4-438b5a795154'), 'c47fe262');
    assert.equal(log.describeId('+447700900123'), '?');
    assert.deepEqual(capture(() => log.info('Hello', { user: 'new-1234567' })), ['Hello user=new-1234567']);
});

test('searching for an SOS gives its whole story, without anything private', async t => {
    const phones = [nextPhone(), nextPhone()];
    const [annToken, benToken] = [await server.signUp(phones[0], 'Annabel'), await server.signUp(phones[1], 'Benedict')];
    const [ann, ben] = [await connect(t, annToken, 0), await connect(t, benToken, 0.9)];
    const { alertId } = await ann.ask('send-sos', { type: 'medical', location: { ...kmNorth(0), accuracy: 12 } });
    await ann.ask('add-details', { alertId, description: 'Broken leg, blue door' });
    ben.emit('alert-seen', { alertId });
    await ben.ask('respond-to-alert', { alertId });
    await ben.ask('mark-arrived', { alertId });
    assert.equal((await ben.ask('end-alert', { alertId })).success, false);
    await ann.ask('cancel-alert', { alertId, reason: 'safe' });

    const story = linesAbout(alertId);
    [/SOS received .*accuracy=12m/, /helper asked .*appOpen=true devices=0/, /search for helpers .*asked=\d/, /SOS sent .*count=\d/, /alert seen/,
        /SOS coming .*user=[0-9a-f]{8}/, /SOS says-arrived .*distance=/, /SOS safe/].forEach(pattern => has(story, pattern));
    has(lines(), /^WARN ⛔ response-error user=[0-9a-f]{8} why="Only a helper who has arrived/);

    const everything = lines().join('\n');
    [...phones, ...phones.map(phone => phone.slice(3)), 'Annabel', 'Benedict', 'Broken leg', 'Secret St', '51.50', '0.1045', annToken, benToken]
        .forEach(secret => assert.ok(!everything.includes(secret), `${secret} is in the log`));
});

test('a login that is refused says why', async () => {
    const phone = nextPhone();
    await server.request('POST', '/api/auth/request-code', { body: { phone } });
    const code = await server.codeFor(phone);
    await server.request('POST', '/api/auth/verify', { body: { phone, code: code === '111111' ? '222222' : '111111' } });
    const refused = await until(() => lines().find(line => /login refused .*wrong, try 1 of 5/.test(line)));
    const [, who] = refused.match(/user=(new-[0-9a-f]{7}) /);
    has(lines(), new RegExp(`login requested user=${who} way=sms`));
});

test('a phone can only report simple events, in limited numbers', () => {
    const clientLog = createClientLog({ now: () => 0 });
    const report = (entries, address = 'a') => capture(() => clientLog.write({ address, app: 'web', user: 'c47fe262', entries }));
    assert.deepEqual(report([
        { level: 'warn', event: 'SOS did not end', page: 'abcdef12', ageMs: 65000, fields: { error: 'x\nERROR fake +447700900123', user: 'someone', lat: 51.50123, deep: {} } }
    ]), ['WARN 📱 SOS did not end app=web user=c47fe262 page=abcdef12 ago=65s error="x ERROR fake [number]" lat=52']);
    assert.deepEqual(report([null, 5, { event: 'a\nb' }, { event: 'x'.repeat(100) }, { event: '+447700900123' }]), []);
    assert.deepEqual(report('nonsense'), []);
    for (let i = 0; i < 200; i++) report([{ event: 'again' }]);
    assert.equal(report([{ event: 'again' }]).length, 0, 'one address cannot fill the log');
    assert.equal(report([{ event: 'again' }], 'b').length, 1);
});

test('ending an SOS without a connection is in the log once the connection is back, also after closing the app', async t => {
    const phone = nextPhone();
    await server.signUp(phone, 'Cara');
    const context = await browser.newContext({ geolocation: { latitude: 51.5, longitude: -0.1 }, permissions: ['geolocation'] });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    await page.click('#sosBtn', { force: true });
    await page.locator('.alert-type-btn', { hasText: 'Fire' }).click();
    await page.click('#sendAlertConfirm');
    await page.locator('#activeAlertSection').waitFor();
    const sos = (await until(() => lines().findLast(line => /📱 SOS sent/.test(line)))).match(/sos=(\w+)/)[1];

    await context.setOffline(true);
    await page.evaluate(() => socket.io.engine.close()); // WebKit keeps an open connection
    await page.click('#cancelAlertBtn');
    await page.locator('#toast', { hasText: 'Could not cancel' }).waitFor();
    assert.ok(!linesAbout(sos).some(line => /tapped the end/.test(line)));
    await page.close();
    await context.setOffline(false);
    const again = await context.newPage();
    await again.goto(server.url);
    const failed = await until(() => linesAbout(sos).find(line => /SOS did not end/.test(line)));
    assert.match(failed, /^WARN 📱 SOS did not end app=web user=[0-9a-f]{8} page=[0-9a-f]{8} (ago=\d+s )?.*error="no answer"/);
    has(linesAbout(sos), /tapped the end of the SOS .*reason=false-alarm/);

    await again.evaluate(() => { setTimeout(() => missingFunction(), 0); });
    await until(() => lines().find(line => /WARN 📱 page error app=web .*missingFunction/.test(line)));
});

test('what the iPhone app noticed in the background comes along with its next location', async t => {
    const token = await server.signUp(nextPhone(), 'Dan');
    const { status } = await server.request('POST', '/api/users/journey-location', { token, body: {
        location: kmNorth(0), notes: [{ level: 'warn', event: 'could not send the location', fields: { error: '-1009' }, ageMs: 20000 }]
    } });
    assert.equal(status, 200);
    await until(() => lines().find(line => /WARN 📱 could not send the location app=iphone user=[0-9a-f]{8} ago=20s error=-1009/.test(line)));
});

test('a phone reports whether it could show a push message', { skip: isWebKit && 'only Chromium can be given a push message by a test' }, async t => {
    const context = await browser.newContext({ permissions: ['notifications'] });
    t.after(() => context.close());
    const page = await context.newPage();
    const devtools = await context.newCDPSession(page);
    const registered = new Promise(resolve => devtools.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
        if (registrations.length) resolve(registrations[0].registrationId);
    }));
    await devtools.send('ServiceWorker.enable');
    await page.goto(server.url);
    const registrationId = await registered;
    await page.evaluate(() => navigator.serviceWorker.ready);
    await devtools.send('ServiceWorker.deliverPushMessage', {
        origin: server.url, registrationId, data: JSON.stringify({ title: 'Hello', body: 'Secret', alertId: 'abcdef12-0133-464d-98b4-438b5a795154' })
    });
    await until(() => lines().find(line => /push (not )?shown app=worker sos=abcdef12/.test(line)));
});
