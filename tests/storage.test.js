// With a database, nothing is lost when the server restarts or is updated.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { startServer, loginThroughUI } = require('./helpers');

let database, databaseServer, browser, port, env;
let server;

before(async () => {
    database = await PGlite.create();
    databaseServer = new PGLiteSocketServer({ db: database, port: 0, host: '127.0.0.1', maxConnections: 10 });
    const listening = new Promise(resolve => databaseServer.addEventListener('listening', e => resolve(e.detail.port)));
    await databaseServer.start();
    port = await listening;
    env = {
        DATABASE_URL: `postgres://postgres:postgres@127.0.0.1:${port}/postgres`,
        NODE_OPTIONS: `--require ${path.join(__dirname, 'fake-push.js')}`,
        WIDEN_AFTER_SECONDS: 3
    };
    browser = await chromium.launch();
});
after(async () => {
    await browser?.close();
    await server?.stopAndWait();
    await databaseServer?.stop();
    await database?.close();
});
beforeEach(async () => { server = server || await startServer(env); });

async function until(check) {
    for (let i = 0; i < 100 && !check(); i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(check(), `Never happened: ${check}`);
}

async function restart() {
    await server.stopAndWait();
    server = await startServer(env);
}

const KEYS = {
    p256dh: crypto.createECDH('prime256v1').generateKeys('base64url'),
    auth: crypto.randomBytes(16).toString('base64url')
};

async function login(t, phone, name, km) {
    await server.signUp(phone, name);
    const context = await browser.newContext({
        geolocation: { latitude: 51.5 + km / 111.2, longitude: -0.1 }, permissions: ['geolocation']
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
    await page.locator('.alert-type-btn', { hasText: 'Fire' }).click();
    await page.click('#sendAlertConfirm');
    await page.locator('#activeAlertSection').waitFor();
}

test('accounts, logins and notification settings survive a restart', async t => {
    const token = await server.signUp('+447700100001', "Zoë O'Neil 🚑");
    const saved = await server.request('POST', '/api/users/push-subscription', {
        token, body: { subscription: { endpoint: 'https://web.push.apple.com/zoe', keys: KEYS } }
    });
    assert.equal(saved.status, 200);
    const key = (await server.request('GET', '/api/push-key')).data.key;
    await restart();

    assert.equal((await server.request('GET', '/api/push-key')).data.key, key);
    assert.equal((await server.request('GET', '/api/alerts/all-active', { token })).status, 200);
    await server.request('POST', '/api/auth/request-code', { body: { phone: '+447700100001' } });
    const verified = await server.request('POST', '/api/auth/verify', {
        body: { phone: '+447700100001', code: await server.codeFor('+447700100001') }
    });
    assert.equal(verified.data.user.name, "Zoë O'Neil 🚑");
    assert.ok(verified.data.user.age > 30);

    // The device still gets alerts, with nobody having opened the app again
    const sender = await login(t, '+447700100002', 'Sender', 0);
    await sendSOS(sender);
    assert.match(server.log(), /PUSH https:\/\/web.push.apple.com\/zoe .*Sender needs help/);
    await sender.click('#cancelAlertBtn');
    await sender.locator('#toast', { hasText: 'Alert cancelled' }).waitFor();
});

test('text the database cannot hold does not stop anything from being saved', async () => {
    await server.signUp('+447700100030', 'Odd\u0000 name \ud800');
    const token = await server.signUp('+447700100031', 'After');
    await restart();
    assert.equal((await server.request('GET', '/api/alerts/all-active', { token })).status, 200);
    assert.doesNotMatch(server.log(), /Could not save/);
    const { rows } = await database.query("SELECT data->>'name' AS name FROM rubisos_records WHERE id = '+447700100030'");
    assert.match(rows[0].name, /^Odd name/);
});

test('while the database does not answer the app goes on, and everything is saved once it is back', async () => {
    const kept = await server.signUp('+447700100033', 'Kept');
    const leaving = await server.signUp('+447700100034', 'Leaving');
    await new Promise(r => setTimeout(r, 1500));
    await database.exec('ALTER TABLE rubisos_records RENAME TO unreachable');
    try {
        const during = await server.signUp('+447700100035', 'During');
        assert.equal((await server.request('GET', '/api/alerts/all-active', { token: during })).status, 200);
        assert.equal((await server.request('DELETE', '/api/users/me', { token: leaving })).data.success, true);
        await until(() => /Could not save, trying again/.test(server.log()));
    } finally {
        await database.exec('ALTER TABLE unreachable RENAME TO rubisos_records');
    }
    await until(() => /Saving works again/.test(server.log()));
    await restart();
    const { rows } = await database.query("SELECT id FROM rubisos_records WHERE kind = 'users' AND id LIKE '+44770010003_' ORDER BY id");
    const ids = rows.map(row => row.id);
    assert.deepEqual(['+447700100033', '+447700100034', '+447700100035'].map(id => ids.includes(id)), [true, false, true]);
    assert.equal((await server.request('GET', '/api/alerts/all-active', { token: kept })).status, 200);
});

test('logging out is remembered too', async () => {
    const token = await server.signUp('+447700100003', 'Lou');
    await server.request('POST', '/api/auth/logout', { token });
    await restart();
    assert.equal((await server.request('GET', '/api/alerts/all-active', { token })).status, 401);
});

test('an SOS in progress carries on after a restart: it still widens, and can be answered', async t => {
    const [sender, near, further] = [
        await login(t, '+447700100010', 'Ann', 0), await login(t, '+447700100011', 'Near', 0.5), await login(t, '+447700100012', 'Further', 2)
    ];
    await sendSOS(sender);
    await near.locator('#incomingAlertModal.active').waitFor();
    await server.stopAndWait();
    server = await startServer({ ...env, PORT: server.port }); // same address: the open apps reconnect by themselves

    await further.locator('#incomingAlertModal.active #alertType', { hasText: 'Fire' }).waitFor({ timeout: 15000 });
    await further.click('#acceptAlertBtn');
    await sender.locator('#respondersList', { hasText: 'Further' }).waitFor({ timeout: 8000 });
    await sender.click('#cancelAlertBtn');
    await sender.locator('#toast', { hasText: 'Alert cancelled' }).waitFor();
});

test('someone who is asked late, because the server was asleep, still gets the whole time to answer', async t => {
    const page = await login(t, '+447700100015', 'Sleepy', 500);
    await sendSOS(page);
    await server.stopAndWait();
    await database.query("UPDATE rubisos_records SET data = jsonb_set(data, '{expiresAt}', '\"2026-01-01T00:00:00Z\"') WHERE data->>'senderName' = 'Sleepy' AND kind = 'alerts'");
    server = await startServer({ ...env, PORT: server.port });

    for (let i = 0; i < 100 && !/SOS asked/.test(server.log()); i++) await page.waitForTimeout(100);
    assert.match(server.log(), /SOS asked/);
    assert.match(server.log(), /WARN .*SOS check is late/);
    await page.waitForTimeout(4000);
    assert.doesNotMatch(server.log(), /SOS unanswered/);
    await page.click('#cancelAlertBtn');
    await page.locator('#toast', { hasText: 'Alert cancelled' }).waitFor();
});

test('an account made on the old version while the new one starts is not lost', async () => {
    const next = await startServer({ ...env, STORAGE_REFRESH_MS: 300 });
    try {
        const token = await server.signUp('+447700100020', 'Overlap');
        await new Promise(r => setTimeout(r, 2200));
        assert.equal((await next.request('GET', '/api/alerts/all-active', { token })).status, 200);
    } finally {
        await next.stopAndWait();
    }
});

test('the server refuses to start without its data, instead of starting empty', async () => {
    await assert.rejects(startServer({ ...env, DATABASE_URL: 'postgres://x:x@127.0.0.1:1/x', DATABASE_RETRY_MS: 10 }));
});

test('the emergency center keeps its logins, its log and what happened to an alert, also one from before', async t => {
    const settings = { OPERATOR_PHONES: '+447700100090', CENTER_PASSWORD: 'correct horse battery' };
    Object.assign(env, settings);
    t.after(() => Object.keys(settings).forEach(key => delete env[key]));
    const page = await login(t, '+447700100091', 'Old Alert', 500);
    await sendSOS(page);
    await restart();
    await server.request('POST', '/api/auth/request-code', { body: { phone: '+447700100090' } });
    const { data: { token } } = await server.request('POST', '/api/center/login', {
        body: { phone: '+447700100090', code: await server.codeFor('+447700100090'), password: 'correct horse battery' }
    });
    await server.stopAndWait();

    const { rows } = await database.query("SELECT data->'timeline' AS timeline FROM rubisos_records WHERE kind = 'alerts' AND data->>'senderName' = 'Old Alert'");
    assert.deepEqual(rows[0].timeline.map(e => e.type).slice(0, 1), ['sent']);
    // As saved by the version without a timeline
    await database.query("UPDATE rubisos_records SET data = data - 'timeline' WHERE kind = 'alerts' AND data->>'senderName' = 'Old Alert'");
    server = await startServer(env);

    const { status, data } = await server.request('GET', '/api/center/log', { token });
    assert.equal(status, 200);
    assert.ok(data.entries.some(e => e.action === 'login'));
    const socket = io(`${server.url}/center`, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const { alerts } = await new Promise(resolve => socket.once('overview', resolve));
    const { alertId } = alerts.find(a => a.senderName === 'Old Alert');
    socket.emit('open-alert', { alertId });
    assert.ok(Array.isArray((await new Promise(resolve => socket.once('details', resolve))).timeline));
});

test('an SOS that was left open while the server was off for hours wakes nobody up', async t => {
    env.ANSWER_WITHIN_SECONDS = 4;
    t.after(() => { delete env.ANSWER_WITHIN_SECONDS; });
    const place = 300;
    const sender = await login(t, '+447700100130', 'Forgot', place);
    const token = await server.signUp('+447700100131', 'Dozer');
    const subscribe = (owner, name) => server.request('POST', '/api/users/push-subscription', {
        token: owner, body: { subscription: { endpoint: `https://web.push.apple.com/${name}`, keys: KEYS } }
    });
    await subscribe(token, 'dozer');
    await subscribe(await sender.evaluate(() => localStorage.getItem('rubisos_token')), 'forgot');
    const socket = io(server.url, { auth: { token }, forceNew: true });
    await socket.timeout(3000).emitWithAck('register', { location: { lat: 51.5 + place / 111.2, lng: -0.1 } });
    socket.disconnect();
    await sendSOS(sender);
    await sender.context().close();
    await server.stopAndWait();
    const longAgo = new Date(Date.now() - 5 * 3600000).toISOString();
    const { rows } = await database.query(`UPDATE rubisos_records
        SET data = jsonb_set(data, '{expiresAt}', to_jsonb($1::text))
        WHERE kind = 'alerts' AND data->>'senderName' = 'Forgot' RETURNING id`, [longAgo]);
    assert.equal(rows.length, 1);
    server = await startServer(env);

    const pushes = (name) => [...server.log().matchAll(/PUSH (\S+) (.*)/g)].filter(m => m[1].endsWith(`/${name}`)).map(m => JSON.parse(m[2]));
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    for (let i = 0; i < 100 && pushes('forgot').length === 0; i++) await wait(50);
    assert.match(pushes('forgot')[0].title, /still need help/);
    await wait(3300);
    assert.deepEqual(pushes('dozer'), []); // the caller gets the whole time to answer
    await wait(1500);
    assert.deepEqual(pushes('dozer').map(p => [p.title, p.isSilent]), [['🆘 Help is still needed', true]]);

    // Also when the question was already asked before the server stopped, as the version before this one saved it
    await server.stopAndWait();
    await database.query(`UPDATE rubisos_records SET data = jsonb_set(data, '{expiresAt}', to_jsonb($1::text))
        - 'askedCallerAt' - 'isAskedLate' - 'isUnanswered' || '{"isAsking": true}'
        WHERE kind = 'alerts' AND data->>'senderName' = 'Forgot'`, [longAgo]);
    server = await startServer(env);
    for (let i = 0; i < 120 && pushes('dozer').length === 0; i++) await wait(50);
    assert.deepEqual(pushes('dozer').map(p => p.isSilent), [true]);
});

test('a deleted account is gone from the database too, and a blocked number stays blocked after a restart', async t => {
    const [operator, phone] = ['+447700100090', '+447700100199'];
    Object.assign(env, { OPERATOR_PHONES: operator, CENTER_PASSWORD: 'correct horse battery' });
    t.after(() => { delete env.OPERATOR_PHONES; delete env.CENTER_PASSWORD; });
    await restart();
    const token = await server.signUp(phone, 'Blocked Bob');
    await server.request('POST', '/api/auth/request-code', { body: { phone: operator } });
    const center = (await server.request('POST', '/api/center/login', {
        body: { phone: operator, code: await server.codeFor(operator), password: 'correct horse battery' }
    })).data.token;
    const found = await server.request('POST', '/api/center/block/find', { token: center, body: { phone } });
    assert.equal((await server.request('POST', '/api/center/block', { token: center, body: { personId: found.data.id, why: 'Test' } })).status, 200);
    assert.equal((await server.request('DELETE', '/api/users/me', { token })).status, 200);
    await restart();
    const { rows } = await database.query('SELECT id, data::text AS json FROM rubisos_records');
    assert.doesNotMatch(JSON.stringify(rows), /7700100199|Blocked Bob/);
    const again = await server.request('POST', '/api/users/register', { token: await server.verifyPhone(phone), body: { name: 'Bob', isAdult: true } });
    assert.equal(again.status, 403);
});
