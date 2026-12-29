// Logging in by sending us a WhatsApp message, against a stand-in for Meta's servers.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { chromium, devices } = require('playwright');
const { startServer } = require('./helpers');

const SECRET = 'app-secret';
const VERIFY = 'verify-token';
const PHONE_ID = '1234567890';
const WEBHOOK = '/api/whatsapp/webhook';
const TWILIO = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'x', TWILIO_FROM: '+15550000000' };

let meta, server, env, browser;
const sent = []; // what our server asked Meta to send
let metaFails = false;
let lastPhone = 447700910000;
const nextPhone = () => `+${++lastPhone}`;
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

before(async () => {
    meta = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            if (!metaFails) sent.push({ url: req.url, authorization: req.headers.authorization, ...JSON.parse(body) });
            res.writeHead(metaFails ? 500 : 200, { 'Content-Type': 'application/json' });
            res.end('{}');
        });
    });
    await new Promise(resolve => meta.listen(0, resolve));
    env = {
        NODE_ENV: 'production', // so codes can only arrive through WhatsApp
        WHATSAPP_API_URL: `http://127.0.0.1:${meta.address().port}`,
        WHATSAPP_NUMBER: '+44 7700 900999', WHATSAPP_PHONE_ID: PHONE_ID, WHATSAPP_TOKEN: 'meta-token',
        WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: VERIFY
    };
    server = await startServer(env);
    browser = await chromium.launch();
});
after(async () => { await browser?.close(); server?.stop(); meta?.close(); });

const start = (phone, body = {}, on = server) => on.request('POST', '/api/auth/request-code', { body: { phone, ...body } });
const textOf = ({ data }) => new URL(data.whatsapp.url).searchParams.get('text');

// Delivers a message to our server the way Meta does
function deliver(text, from, { secret = SECRET, phoneId = PHONE_ID } = {}) {
    const message = { id: 'wamid.1', timestamp: '1', type: 'text', text: { body: text } };
    if (from) message.from = from.replace('+', '');
    else message.from_user_id = 'GB.13491208655302741918'; // someone with a WhatsApp username
    const body = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ id: '1', changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneId }, messages: [message] } }] }]
    });
    const signature = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
    return fetch(server.url + WEBHOOK, {
        method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature }
    });
}

const sentTo = (phone) => sent.filter(({ to }) => `+${to}` === phone);
async function codeFor(phone) {
    for (let i = 0; i < 80 && sentTo(phone).length === 0; i++) await wait(25);
    return sentTo(phone).at(-1)?.text.body.match(/\d{6}/)[0];
}
async function assertNoCode(phone) {
    await wait(300);
    assert.equal(sentTo(phone).length, 0);
}

test('sending the message brings a code that logs in', async () => {
    const phone = nextPhone();
    const reply = await start(phone);
    assert.equal(reply.data.whatsapp.number, '+447700900999');
    assert.match(reply.data.whatsapp.url, /^https:\/\/wa\.me\/447700900999\?text=/);
    assert.equal((await deliver(textOf(reply), phone)).status, 200);
    const code = await codeFor(phone);
    assert.equal(sentTo(phone)[0].url, `/${PHONE_ID}/messages`);
    assert.equal(sentTo(phone)[0].authorization, 'Bearer meta-token');
    const { data } = await server.request('POST', '/api/auth/verify', { body: { phone, code } });
    assert.ok(data.token);
    assert.ok(!server.log().includes(code));
});

test('nobody is logged in just because the message was sent', async () => {
    const victim = nextPhone();
    const reply = await start(victim); // by an attacker, who then tricks the victim into sending it
    await deliver(textOf(reply), victim);
    const code = await codeFor(victim); // only the victim sees it, with a warning
    assert.match(sentTo(victim)[0].text.body, /someone else ask you/);
    assert.ok(!JSON.stringify(reply.data).includes(code));
});

test('a message from another phone brings no code to anyone', async () => {
    const [phone, other] = [nextPhone(), nextPhone()];
    await deliver(textOf(await start(phone)), other);
    await assertNoCode(phone);
    await assertNoCode(other);
});

test('with a WhatsApp username, the code goes to the phone that is logging in', async () => {
    const phone = nextPhone();
    await deliver(textOf(await start(phone)), null);
    assert.ok(await codeFor(phone));
});

test('the same message delivered twice brings one code', async () => {
    const phone = nextPhone();
    const text = textOf(await start(phone));
    await deliver(text, phone);
    await codeFor(phone);
    await deliver(text, phone);
    await wait(300);
    assert.equal(sentTo(phone).length, 1);
});

test('after a failure at Meta, sending the message again works', async () => {
    const phone = nextPhone();
    const text = textOf(await start(phone));
    metaFails = true;
    await deliver(text, phone);
    await wait(300);
    metaFails = false;
    await deliver(text, phone);
    assert.ok(await codeFor(phone));
});

test('forged messages, and messages to another number, are ignored', async () => {
    const phone = nextPhone();
    const text = textOf(await start(phone));
    assert.equal((await deliver(text, phone, { secret: 'wrong' })).status, 401);
    assert.equal((await fetch(server.url + WEBHOOK, { method: 'POST', body: '{}' })).status, 401);
    await deliver(text, phone, { phoneId: '999' });
    await deliver('Hello, is anyone there?', phone);
    await deliver('Request RS-AAAAAAAA', phone);
    await assertNoCode(phone);
});

test('Meta can confirm the address only with the right verify token', async () => {
    const ask = (token) => fetch(`${server.url}${WEBHOOK}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=4242`);
    const right = await ask(VERIFY);
    assert.equal(right.status, 200);
    assert.equal(await right.text(), '4242');
    assert.equal((await ask('wrong')).status, 403);
});

test('a phone can start at most five logins an hour', async () => {
    const phone = nextPhone();
    for (let i = 0; i < 5; i++) assert.equal((await start(phone)).status, 200);
    assert.equal((await start(phone)).status, 429);
});

test('the settings decide which ways to log in there are', async t => {
    const run = async (extra) => {
        const other = await startServer({ ...env, ...extra });
        t.after(() => other.stop());
        return other;
    };
    assert.equal((await start(nextPhone())).data.canText, false);
    assert.equal((await start(nextPhone(), { via: 'sms' })).status, 503);

    const both = await run(TWILIO);
    const { data } = await start(nextPhone(), {}, both);
    assert.ok(data.whatsapp && data.canText);

    const onlyWhatsApp = await run({ ...TWILIO, LOGIN_METHODS: 'whatsapp' });
    assert.equal((await start(nextPhone(), {}, onlyWhatsApp)).data.canText, false);

    const onlySMS = await run({ LOGIN_METHODS: 'sms' });
    assert.equal((await start(nextPhone(), {}, onlySMS)).status, 503); // no Twilio settings

    const newNumber = await run({ WHATSAPP_NUMBER: '+972 50 000 0009' });
    assert.equal((await start(nextPhone(), {}, newNumber)).data.whatsapp.number, '+972500000009');

    const incomplete = await run({ WHATSAPP_TOKEN: '' });
    assert.equal((await start(nextPhone(), {}, incomplete)).status, 503);
    assert.equal((await fetch(`${incomplete.url}${WEBHOOK}`)).status, 404);
});

test('on the phone: open WhatsApp, come back to a page that was reloaded, type the code', async t => {
    const context = await browser.newContext({ ...devices['iPhone 13'] });
    t.after(() => context.close());
    const page = await context.newPage();
    const phone = nextPhone();
    await page.goto(server.url);
    await page.fill('#loginPhone', phone);
    await page.click('#loginForm button[type=submit]');
    const link = page.locator('#whatsappLink');
    await link.waitFor();
    assert.equal(await page.locator('#textInstead').isVisible(), false);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/login.png`, fullPage: true });
    const text = new URL(await link.getAttribute('href')).searchParams.get('text');
    await deliver(text, phone);
    const code = await codeFor(phone);

    await page.reload();
    await link.waitFor();
    await page.fill('#loginCode', code);
    await page.click('#codeForm button[type=submit]');
    await page.locator('#screen-register.active').waitFor();
    await page.reload();
    assert.equal(await page.locator('#codeForm').isVisible(), false);
});

test('an operator gets the center code through WhatsApp', async t => {
    const operator = nextPhone();
    const center = await startServer({ ...env, OPERATOR_PHONES: operator, CENTER_PASSWORD: 'a-long-password' });
    t.after(() => center.stop());
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.goto(`${center.url}/center`);
    await page.fill('#phone', operator);
    await page.click('#requestCode');
    await page.locator('#whatsappLink').waitFor();
    assert.match(await page.locator('#whatsappLink').getAttribute('href'), /^https:\/\/wa\.me\/447700900999/);
    if (process.env.SCREENSHOTS) await page.screenshot({ path: `${process.env.SCREENSHOTS}/center.png` });
});
