// Runs the real app on a simulated iPhone: a helper accepts an SOS and opens another app. Does the caller still see
// them come closer and arrive, and does it stop then? Needs a Mac with Xcode, and the app built with
// npm run build:simulator. Pictures go to phone-app/pictures.
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { io } = require('socket.io-client');
const { startServer } = require('../tests/helpers');

const APP_ID = 'app.helphood.phone';
const PORT = 4600; // also in build:simulator
const BACKGROUND_MINUTES = Number(process.env.BACKGROUND_MINUTES) || 4;
const wait = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000));
// Never waits for ever, and the proxy goes on meanwhile
const command = async (name, ...args) => (await promisify(execFile)(name, args, { timeout: 180000, killSignal: 'SIGKILL', maxBuffer: 1e8 })).stdout;
const simctl = async (...args) => {
    console.log(`${new Date().toISOString()} ${args.slice(0, 4).join(' ')}`);
    return command('xcrun', 'simctl', ...args);
};
const at = km => ({ lat: 51.5 + km / 111.2, lng: -0.1 });
const spot = km => `${at(km).lat},${at(km).lng}`;
const pictures = path.join(__dirname, 'pictures');
const picture = async name => {
    try {
        const file = path.join(pictures, name);
        await simctl('io', 'booted', 'screenshot', `${file}.png`);
        // A small one in the log, for whoever can only read that
        await command('sips', '-Z', '700', '-s', 'format', 'jpeg', '-s', 'formatOptions', '35', `${file}.png`, '--out', `${file}.jpg`);
        console.log(`PICTURE ${name} ${fs.readFileSync(`${file}.jpg`, 'base64')}`);
    } catch { console.log(`No picture of ${name}`); }
};

// Also a note on the GitHub run, which can be read before the log is there
const report = text => console.log(process.env.CI ? `::notice::${text}` : text);

function check(isRight, text) {
    report(`${isRight ? 'ok' : 'FAILED'} - ${text}`);
    if (!isRight) process.exitCode = 1;
}

// In front of the server: logs the app in, taps Accept, and sees what the phone sends
const sent = []; // times of locations from the app itself
const beats = []; // times that the page was running
let hiddenAt = 0; // when the page went to the background
function startProxy(server, login) {
    const inPage = `<script>
        setInterval(() => fetch('/beat'), 5000);
        document.addEventListener('visibilitychange', () => fetch(document.hidden ? '/hidden' : '/shown', { keepalive: true }));
        setInterval(() => { if (document.querySelector('#incomingAlertModal.active')) document.getElementById('acceptAlertBtn').click(); }, 1000);
    </script></body>`;
    let isLoggedIn = false;
    const proxy = http.createServer((req, res) => {
        if (req.url === '/beat') { beats.push(Date.now()); return res.end(); }
        if (req.url === '/hidden' || req.url === '/shown') {
            hiddenAt = req.url === '/hidden' ? Date.now() : 0;
            return res.end();
        }
        if (req.url === '/' && !isLoggedIn) {
            isLoggedIn = true;
            console.log(`${new Date().toISOString()} the app asks for the page`);
            res.setHeader('Content-Type', 'text/html');
            return res.end(`<script>
                localStorage.setItem('rubisos_token', ${JSON.stringify(login.token)});
                localStorage.setItem('rubisos_user', ${JSON.stringify(JSON.stringify(login.user))});
                location.reload();
            </script>`);
        }
        if (req.url === '/api/users/journey-location') sent.push(Date.now());
        const headers = { ...req.headers, 'accept-encoding': 'identity' };
        req.pipe(http.request({ port: server.port, path: req.url, method: req.method, headers }, answer => {
            if (req.url !== '/') { res.writeHead(answer.statusCode, answer.headers); return answer.pipe(res); }
            let html = '';
            answer.setEncoding('utf8').on('data', chunk => { html += chunk; }).on('end', () => {
                res.setHeader('Content-Type', 'text/html');
                res.end(html.replace('</body>', () => inPage));
            });
        }).on('error', () => res.destroy()));
    });
    proxy.on('upgrade', (req, socket, head) => {
        const upstream = net.connect(server.port, () => {
            const headers = req.rawHeaders.reduce((text, value, i) => text + (i % 2 ? `${value}\r\n` : `${value}: `), '');
            upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n`);
            upstream.write(head);
            socket.pipe(upstream).pipe(socket);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
    });
    return new Promise(resolve => proxy.listen(PORT, () => resolve(proxy)));
}

async function until(isTrue, seconds, text) {
    for (let i = 0; i < seconds; i++) {
        if (isTrue()) return check(true, text);
        await wait(1);
    }
    check(false, text);
    await picture('failed');
    try {
        const log = await simctl('spawn', 'booted', 'log', 'show', '--last', '6m', '--style', 'compact', '--predicate', 'process == "App"');
        console.log(log.split('\n').filter(line => !line.includes('compose failure')).slice(-60).join('\n'));
    } catch (error) { console.log('No log of the app:', error.message); }
    throw new Error(text);
}

async function run() {
    fs.mkdirSync(pictures, { recursive: true });
    // A simulated iPhone keeps the whole computer busy for minutes after it starts
    for (let i = 0; i < 9 && os.loadavg()[0] > os.cpus().length * 1.5; i++) await wait(10);
    console.log(`Load ${os.loadavg()[0].toFixed(1)} on ${os.cpus().length} processors, ${Math.round(os.totalmem() / 1e9)} GB`);
    const server = await startServer();
    const [callerPhone, helperPhone] = ['+447700900101', '+447700900102'];
    const callerToken = await server.signUp(callerPhone, 'Ann');
    const token = await server.signUp(helperPhone, 'Ben');
    const { data: { user } } = await server.request('POST', '/api/auth/resume', { token });
    const proxy = await startProxy(server, { token, user });
    const caller = io(server.url, { auth: { token: callerToken } });
    const ask = (event, data) => caller.timeout(30000).emitWithAck(event, data);

    try {
        await ask('register', { location: at(0) });
        await simctl('install', 'booted', process.argv[2]);
        await simctl('privacy', 'booted', 'grant', 'location', APP_ID);
        await simctl('location', 'booted', 'set', spot(2.8));
        console.log(`${new Date().toISOString()} installed`);
        console.log(`${(await simctl('launch', 'booted', APP_ID)).trim()} at ${new Date().toISOString()}`);
        await until(() => beats.length > 1, 600, 'the app opens the page');
        await wait(8);
        await picture('1-home');

        const progress = [];
        caller.on('responder-progress', news => progress.push({ ...news, at: Date.now() }));
        await ask('send-sos', { type: 'medical', location: at(0) });
        await until(() => sent.length > 0, 120, 'the app shares its location after accepting');
        await picture('2-accepted');

        // On a slow computer this can be done long before the command ends
        simctl('launch', 'booted', 'com.apple.Preferences').catch(error => console.log('Opening Settings:', error.message));
        await until(() => hiddenAt, 240, 'another app opens over it');
        const startedAt = hiddenAt;
        // From 2.8 to 0.4 km away, at a speed that takes the whole time
        simctl('location', 'booted', 'start', `--speed=${(2400 / (BACKGROUND_MINUTES * 60)).toFixed(2)}`, spot(2.8), spot(0.4))
            .catch(error => console.log('The route ended:', error.message)); // some versions answer only at its end
        await wait(15);
        await picture('3-other-app-open');
        await wait(BACKGROUND_MINUTES * 60 - 15);

        const times = [startedAt, ...sent.filter(time => time > startedAt), Date.now()];
        const longestGap = Math.max(...times.slice(1).map((time, i) => time - times[i])) / 1000;
        const beatsSince = beats.filter(time => time > startedAt).length;
        report(`${times.length - 2} locations in ${BACKGROUND_MINUTES} minutes in the background, longest gap ${longestGap.toFixed(0)} s.`);
        console.log(`The page itself ran ${beatsSince} of ${BACKGROUND_MINUTES * 12} times.`);
        check(longestGap < 45, 'locations keep coming with another app open');
        report(`The caller saw: ${progress.map(({ distance }) => distance).filter((d, i, all) => d !== all[i - 1]).join(', ')}`);
        check(parseFloat(progress.at(-1)?.distance) < 0.8 || / m$/.test(progress.at(-1)?.distance), 'the caller sees the helper come closer');

        check(hiddenAt === startedAt, 'the app stayed in the background');
        const stoppedAt = Date.now();
        await wait(60);
        const still = [stoppedAt, ...sent.filter(time => time > stoppedAt), Date.now()];
        const longestSilence = Math.max(...still.slice(1).map((time, i) => time - still[i])) / 1000;
        report(`Standing still: ${still.length - 2} locations in a minute, longest gap ${longestSilence.toFixed(0)} s.`);
        check(longestSilence < 25, 'locations keep coming while the phone does not move');

        let arrived = null;
        caller.on('responder-arrived', news => { arrived = news; });
        await simctl('location', 'booted', 'set', spot(0));
        await until(() => arrived, 60, 'the helper arrives without a tap, with another app open');
        await wait(15);
        const count = sent.length;
        await wait(40);
        check(sent.length === count, 'nothing is sent after arriving');
        await simctl('launch', 'booted', APP_ID);
        await wait(5);
        await picture('4-arrived');
    } finally {
        caller.close();
        proxy.close();
        proxy.closeAllConnections();
        server.stop();
    }
}

// GitHub shows the log only once this has ended
setTimeout(() => { report('FAILED - it took too long'); process.exit(1); }, 25 * 60 * 1000).unref();
run().catch(error => { report(`FAILED - ${error.message}`); console.error(error); process.exitCode = 1; }).finally(() => process.exit());
