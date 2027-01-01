// Leaving: deleting an account forgets the person, and a lost phone can be logged out.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { io } = require('socket.io-client');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');
const { deleteAccount } = require('../server/services/delete-account');

const HERE = { lat: 51.50123, lng: -0.10123 };
let server, browser;
let counter = 0;
before(async () => { [server, browser] = await Promise.all([startServer(), chromium.launch()]); });
after(async () => { await browser?.close(); server?.stop(); });

async function connect(t, name) {
    const phone = `+4477008${String(++counter).padStart(5, '0')}`;
    const token = await server.signUp(phone, name);
    const socket = io(server.url, { auth: { token }, forceNew: true });
    t.after(() => socket.disconnect());
    const send = (event, data) => socket.timeout(3000).emitWithAck(event, data);
    await send('register', { location: HERE });
    return { phone, token, name, send, socket };
}
const remove = ({ token }) => server.request('DELETE', '/api/users/me', { token });

test('a deleted account is gone, logged out everywhere, and its number can start again', async t => {
    const ann = await connect(t, 'Ann Deleted');
    const otherPhone = await server.verifyPhone(ann.phone);
    const closed = new Promise(resolve => ann.socket.once('disconnect', resolve));
    assert.deepEqual((await remove(ann)).data, { success: true });
    await closed;
    for (const token of [ann.token, otherPhone]) {
        assert.equal((await server.request('GET', '/api/alerts/history', { token })).status, 401);
    }
    const token = await server.verifyPhone(ann.phone);
    assert.equal((await server.request('GET', '/api/alerts/history', { token })).status, 404); // no account
});

test('nobody disappears in the middle of an alert, and afterwards the others see no name or number', async t => {
    const [ann, hal] = [await connect(t, 'Ann Caller'), await connect(t, 'Hal Helper')];
    const { alertId } = await ann.send('send-sos', { type: 'medical', location: HERE, description: 'My flat is 7B' });
    await hal.send('respond-to-alert', { alertId });
    for (const person of [ann, hal]) {
        const { status, data } = await remove(person);
        assert.equal(status, 409);
        assert.match(data.error, /still active|helping someone/);
    }
    await ann.send('cancel-alert', { alertId, reason: 'safe' });
    assert.equal((await remove(ann)).status, 200);
    const history = await server.request('GET', '/api/alerts/history', { token: hal.token });
    assert.equal(history.data.alerts.length, 1);
    assert.equal(history.data.alerts[0].senderName, 'Deleted account');
    assert.doesNotMatch(history.text, /Ann|7B|\+44|51\.501/);
});

test('nothing about the person is left in any record', () => {
    const phone = '+447700900001';
    const user = { id: 'user_1', phone, name: 'Dana (Levi)' };
    const person = { name: user.name, phone, userId: user.id, location: HERE };
    const alert = (own) => ({
        status: 'resolved', senderName: own ? user.name : 'Ann', senderPhone: own ? phone : '+1', senderId: own ? user.id : 'x', description: 'secret',
        location: { ...HERE, address: '7 Secret St' }, streetAddress: '7 Secret St', withdrawn: [phone], endedBy: user.name,
        recipients: [{ phone, userId: user.id }], responders: own ? [] : [{ ...person }],
        timeline: [{ type: 'coming', name: user.name }, { type: 'note', text: 'Dana (Levi) is fine' }], end: { helperPhone: phone, helperName: user.name }
    });
    const data = {
        users: new Map([[phone, user]]), alerts: new Map([['1', { ...alert(true), alertId: '1' }], ['2', { ...alert(false), alertId: '2' }]]),
        settings: new Map([['testMode', { phones: [phone, '+2'] }]]),
        centerLog: new Map([
            ['a', { action: 'opened alert', alertId: '1', subject: user.name }],
            ['b', { action: 'looked up the number of Dana (Levi), for the alert', alertId: '2', subject: 'Ann' }]
        ])
    };
    deleteAccount(user, data);
    const left = JSON.stringify(Object.values(data).map(map => [...map]));
    assert.doesNotMatch(left.replace('Dana (Levi) is fine', ''), /Dana|7700900001|user_1/);
    assert.match(left, /looked up the number of Deleted account, for the alert/);
    assert.equal(data.alerts.get('1').description, '');
    assert.equal(data.alerts.get('2').description, 'secret'); // Ann's own words stay
});

async function open(t, name) {
    const phone = `+4477008${String(++counter).padStart(5, '0')}`;
    await server.signUp(phone, name);
    const context = await browser.newContext({
        viewport: { width: 390, height: 664 }, geolocation: { latitude: 10 + counter, longitude: 1 }, permissions: ['geolocation']
    });
    t.after(() => context.close());
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await loginThroughUI(page, server, phone);
    await page.locator('#screen-home.active').waitFor();
    return { page, phone };
}

test('from Settings: other phones are logged out, and the account is deleted only after a question', async t => {
    const { page, phone } = await open(t, 'Una');
    const lost = await server.verifyPhone(phone);
    await page.evaluate(() => navigateTo('settings'));
    await page.click('#logoutOthersBtn');
    await page.locator('#toast', { hasText: 'Your other phones are logged out' }).waitFor();
    assert.equal((await server.request('GET', '/api/alerts/history', { token: lost })).status, 401);

    await page.click('#deleteAccountBtn');
    await page.getByRole('button', { name: 'Keep my account' }).click();
    await page.click('#deleteAccountBtn');
    await page.click('#deleteConfirmBtn');
    await page.locator('#screen-login.active').waitFor();
    await page.locator('#toast', { hasText: 'Your account is deleted' }).waitFor();
    await page.reload();
    await page.locator('#screen-login.active').waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('rubisos_token')), null);
});
