// Unit tests: login codes and sessions, with a controllable clock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAuth, createSessions } = require('../server/services/auth');

const PHONE = '+972500000001';
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

function setup() {
    const clock = { now: 1_000_000 };
    const texts = [];
    const auth = createAuth({
        now: () => clock.now,
        sendSMS: async (phone, message) => { texts.push(message.match(/\d{6}/)[0]); }
    });
    return { auth, clock, texts };
}

test('the right code opens a session for that phone, once', async () => {
    const { auth, texts } = setup();
    await auth.requestCode(PHONE, 'ip');
    const token = auth.verifyCode(PHONE, texts[0]);
    assert.equal(auth.getSession(token).phone, PHONE);
    assert.equal(auth.verifyCode(PHONE, texts[0]), null);
});

test('a code does not work for another phone', async () => {
    const { auth, texts } = setup();
    await auth.requestCode(PHONE, 'ip');
    assert.equal(auth.verifyCode('+972500000002', texts[0]), null);
});

test('a code stops working after five minutes', async () => {
    const { auth, clock, texts } = setup();
    await auth.requestCode(PHONE, 'ip');
    clock.now += 5 * MINUTE + 1;
    assert.equal(auth.verifyCode(PHONE, texts[0]), null);
});

test('five wrong guesses burn the code', async () => {
    const { auth, texts } = setup();
    await auth.requestCode(PHONE, 'ip');
    const wrong = texts[0] === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) assert.equal(auth.verifyCode(PHONE, wrong), null);
    assert.equal(auth.verifyCode(PHONE, texts[0]), null);
});

test('a phone gets at most five codes an hour', async () => {
    const { auth, clock, texts } = setup();
    for (let i = 0; i < 5; i++) assert.equal(await auth.requestCode(PHONE, `ip${i}`), true);
    assert.equal(await auth.requestCode(PHONE, 'ip9'), false);
    assert.equal(texts.length, 5);
    clock.now += 60 * MINUTE + 1;
    assert.equal(await auth.requestCode(PHONE, 'ip9'), true);
});

test('one address gets at most twenty codes an hour', async () => {
    const { auth } = setup();
    for (let i = 0; i < 20; i++) assert.equal(await auth.requestCode(`+9725000001${10 + i}`, 'ip'), true);
    assert.equal(await auth.requestCode(PHONE, 'ip'), false);
});

test('a session is renewed by using it, and ends after a year without use', async () => {
    const { auth, clock, texts } = setup();
    await auth.requestCode(PHONE, 'ip');
    const token = auth.verifyCode(PHONE, texts[0]);
    for (let i = 0; i < 5; i++) {
        clock.now += 300 * DAY;
        assert.equal(auth.getSession(token)?.phone, PHONE);
    }
    clock.now += 366 * DAY;
    assert.equal(auth.getSession(token), null);
});

test("an operator's session is not renewed", () => {
    const clock = { now: 1_000_000 };
    const logins = createSessions(new Map(), { lifetime: DAY, now: () => clock.now });
    const token = logins.start(PHONE);
    clock.now += 0.9 * DAY;
    assert.equal(logins.get(token).phone, PHONE);
    clock.now += 0.2 * DAY;
    assert.equal(logins.get(token), null);
});

test('a made-up or missing token is not a session', () => {
    const { auth } = setup();
    for (const token of [undefined, null, '', 'token_123', {}, 5]) assert.equal(auth.getSession(token), null);
});

test('texts go out through Twilio when it is configured', async t => {
    Object.assign(process.env, { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'secret', TWILIO_FROM: '+15550001111' });
    t.after(() => { for (const k of ['ACCOUNT_SID', 'AUTH_TOKEN', 'FROM']) delete process.env[`TWILIO_${k}`]; });
    const axios = require('../server/node_modules/axios');
    const post = t.mock.method(axios, 'post', async () => ({ data: { sid: 'SM1' } }));
    await require('../server/services/notifications').sendSMS(PHONE, 'Your code is 123456');
    const [url, body, config] = post.mock.calls[0].arguments;
    assert.equal(url, 'https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json');
    assert.deepEqual(Object.fromEntries(body), { To: PHONE, From: '+15550001111', Body: 'Your code is 123456' });
    assert.deepEqual(config.auth, { username: 'AC1', password: 'secret' });
});
