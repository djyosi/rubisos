// Runs the real app on a real iPhone that lies still: a helper accepts an SOS, Waze opens, and the phone locks itself.
// Does its location keep coming, does the caller see them arrive, and does it stop then? The phone cannot drive, so the
// caller comes to it. Everything stays on this Mac: no other user is told, and the phone's place is never printed.
// Needs build-for-real-phone.sh first. Usage: node real-phone-test.js <iPhone id>
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { io } = require('socket.io-client');
const { startServer } = require('../tests/helpers');
const { sent, beats, background, phone, startProxy, report, check } = require('./test-proxy');

const APP_ID = 'app.helphood.phone.test';
const APP = path.join(__dirname, 'build-real-phone/products/Build/Products/Debug-iphoneos/App.app');
const DEVICE = process.argv[2];
const LOCKED_MINUTES = Number(process.env.LOCKED_MINUTES) || 10;
const LONGEST_GAP = 45; // seconds
const wait = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));
const say = text => report(`${new Date().toLocaleTimeString('en-GB')} ${text}`);

// The options go between the command, always three words, and the rest: what follows an app's id is for the app
async function devicectl(...args) {
    const file = path.join(os.tmpdir(), `devicectl-${process.pid}-${Math.random()}.json`);
    try {
        await promisify(execFile)('xcrun', ['devicectl', ...args.slice(0, 3), '--device', DEVICE, '--json-output', file, ...args.slice(3)], { timeout: 120000 });
        return JSON.parse(fs.readFileSync(file, 'utf8')).result;
    } finally { fs.rmSync(file, { force: true }); }
}
const open = id => devicectl('device', 'process', 'launch', id);
const isLocked = async () => (await devicectl('device', 'info', 'lockState')).passcodeRequired;

async function until(isTrue, seconds, text) {
    for (let i = 0; i < seconds; i++) {
        if (await isTrue()) return check(true, text);
        await wait(1);
    }
    check(false, text);
    throw new Error(text);
}

function checkGaps(from, name) {
    const times = [from, ...sent.filter(time => time > from), Date.now()];
    const longest = Math.max(...times.slice(1).map((time, i) => time - times[i])) / 1000;
    say(`${name}: ${times.length - 2} locations in ${((Date.now() - from) / 60000).toFixed(1)} minutes, longest gap ${longest.toFixed(0)} s.`);
    check(longest < LONGEST_GAP, `locations keep coming: ${name}`);
}

async function run() {
    const server = await startServer();
    const callerToken = await server.signUp('+447700900101', 'Ann');
    const token = await server.signUp('+447700900102', 'Ben');
    const { data: { user } } = await server.request('POST', '/api/auth/resume', { token });
    const proxy = await startProxy(server, { token, user }, `
        const tellPlace = () => navigator.geolocation.getCurrentPosition(({ coords: { latitude, longitude } }) =>
            fetch('/place?here=' + encodeURIComponent(JSON.stringify({ lat: latitude, lng: longitude }))), () => setTimeout(tellPlace, 3000));
        addEventListener('load', () => setTimeout(tellPlace, 3000));`);
    const caller = io(server.url, { auth: { token: callerToken } });
    const ask = (event, data) => caller.timeout(30000).emitWithAck(event, data);
    const north = km => ({ lat: phone.place.lat + km / 111.2, lng: phone.place.lng, accuracy: 10 });
    const comeCloser = async (from, to, minutes) => {
        for (let i = 1, steps = minutes * 4; i <= steps; i++) {
            await wait(15);
            caller.emit('update-location', { location: north(from + (to - from) * i / steps) });
        }
    };

    try {
        await devicectl('device', 'install', 'app', APP);
        say('"HelpHood test" opens on the iPhone. Allow the location ("While Using") and the local network there.');
        await open(APP_ID);
        await until(() => beats.length > 1, 600, 'the app opens the page');
        await until(() => phone.place, 300, 'the phone knows where it is');
        await wait(5);

        await ask('register', { location: north(2.8) });
        const seen = [];
        let arrived = null;
        caller.on('responder-progress', ({ distance }) => { if (distance !== seen.at(-1)) seen.push(distance); });
        caller.on('responder-arrived', news => { arrived = news; });
        await ask('send-sos', { type: 'medical', location: north(2.8) });
        await until(() => sent.length > 0, 600, 'the app shares its location after accepting');

        const map = await open('com.waze.iphone').then(() => 'Waze', () => open('com.apple.Maps').then(() => 'Apple Maps'));
        await until(() => background.since, 30, `${map} opens over it`);
        const coveredAt = background.since;
        await comeCloser(2.8, 2, 3);
        checkGaps(coveredAt, `${map} open`);

        // A map keeps the screen on. Behind Settings the phone locks by itself.
        await open('com.apple.Preferences');
        check(await isLocked() === false, 'the phone says that it is not locked yet');
        say('LOCK: press the side button now, or leave the iPhone alone until its screen is off.');
        for (let i = 0; i < 24 && !await isLocked(); i++) await wait(15); // the longest automatic setting is 5 minutes
        check(await isLocked(), 'the phone is locked');
        const lockedAt = Date.now();
        await comeCloser(2, 0.4, LOCKED_MINUTES);
        checkGaps(lockedAt, 'locked');
        check(await isLocked(), 'the phone is still locked');
        check(background.since === coveredAt, 'the app was never on the screen');
        say(`The caller saw: ${seen.join(', ')}`);

        caller.emit('update-location', { location: north(0) });
        await until(() => arrived, 120, 'the helper arrives without a tap, with the phone locked');
        await wait(15);
        const count = sent.length;
        await wait(40);
        check(sent.length === count, 'nothing is sent after arriving');
    } finally {
        caller.close();
        proxy.close();
        proxy.closeAllConnections();
        server.stop();
        await devicectl('device', 'uninstall', 'app', APP_ID).then(() => say('The test app is off the iPhone again.'),
            error => say(`Could not remove the test app: ${error.message.split('\n')[0]}`));
    }
}

run().catch(error => { report(`FAILED - ${error.message}`); console.error(error); process.exitCode = 1; }).finally(() => process.exit());
