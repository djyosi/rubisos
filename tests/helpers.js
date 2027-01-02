// Starts the real server and reads login codes from its log, where they are
// printed when no SMS provider is configured (never in production).
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer().once('error', reject);
        probe.listen(0, () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

async function startServer(env = {}) {
    const port = env.PORT || await freePort();
    const url = `http://localhost:${port}`;
    const child = spawn(process.execPath, ['index.js'], {
        cwd: path.join(__dirname, '../server'),
        env: {
            ...process.env,
            PORT: port,
            AUTH_CODES_PER_IP: 1000, // every test user shares one address
            WIDEN_AFTER_SECONDS: 600, // or an alert left by one test pops up in a later one
            SLEEP_DEFAULT: 'off', // or the tests would behave differently at night
            GEOCODER_URL: 'http://127.0.0.1:1', // tests never call the real map service
            ...env
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    child.stdout.on('data', chunk => { log += chunk; });
    child.stderr.on('data', chunk => { log += chunk; process.stderr.write(chunk); });

    let exited = false;
    child.once('exit', () => { exited = true; });
    for (let i = 0; ; i++) {
        if (exited) throw new Error('The server stopped while starting');
        try {
            const { status } = await fetch(`${url}/api/health`);
            if (status !== 200) throw new Error(`The health check answers ${status}`); // it would not go live
            break;
        } catch (error) {
            if (i > 300) throw error; // a busy computer needs a while
            await new Promise(r => setTimeout(r, 100));
        }
    }

    async function request(method, route, { token, body } = {}) {
        const response = await fetch(url + route, {
            method,
            headers: {
                'Content-Type': 'application/json',
                ...(token && { Authorization: `Bearer ${token}` })
            },
            body: body && JSON.stringify(body)
        });
        const text = await response.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* not JSON */ }
        return { status: response.status, data, text };
    }

    // The next unread code texted to this phone
    const read = {};
    async function codeFor(phone) {
        for (let i = 0; i < 40; i++) {
            const codes = [...log.matchAll(/SMS to (\+\d+): .*?(\d{6})/g)].filter(m => m[1] === phone);
            if (codes.length > (read[phone] || 0)) {
                read[phone] = codes.length;
                return codes.at(-1)[2];
            }
            await new Promise(r => setTimeout(r, 25));
        }
        throw new Error(`No code was sent to ${phone}`);
    }

    async function verifyPhone(phone) {
        await request('POST', '/api/auth/request-code', { body: { phone } });
        const { data } = await request('POST', '/api/auth/verify', { body: { phone, code: await codeFor(phone) } });
        return data.token;
    }

    async function signUp(phone, name) {
        const token = await verifyPhone(phone);
        await request('POST', '/api/users/register', {
            token, body: { name, isAdult: true, dateOfBirth: '1990-01-01', homeAddress: { street: 'Secret St 1' } }
        });
        return token;
    }

    const stopAndWait = () => new Promise(resolve => {
        if (exited) return resolve();
        child.once('exit', resolve);
        child.kill(); // like the hosting provider does
    });

    return { url, port, request, codeFor, verifyPhone, signUp, log: () => log, stop: () => child.kill(), stopAndWait };
}

// Logs in through the real login screen
async function loginThroughUI(page, server, phone) {
    await page.goto(server.url);
    await page.fill('#loginPhone', phone);
    await page.click('#loginForm button[type=submit]');
    await page.locator('#codeForm').waitFor();
    await page.fill('#loginCode', await server.codeFor(phone));
    await page.click('#codeForm button[type=submit]');
}

// Someone who left the app, for example for the phone's settings, and returns to it
async function comeBack(page) {
    await page.evaluate(() => {
        for (const isHidden of [true, false]) {
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => isHidden });
            document.dispatchEvent(new Event('visibilitychange'));
        }
    }).catch(() => {}); // the page can start again at once
}

// See with-webkit.js
const isWebKit = Boolean(require('playwright').isWebKit);

module.exports = { startServer, loginThroughUI, comeBack, isWebKit };
