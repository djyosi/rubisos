// demo/gate.js - The login for Apple's reviewer, who cannot get a code from us
//
// The demo number and its fixed code open a separate little server (world.js) with simulated neighbours. That one is
// another process, with its own accounts and alerts in memory and without our database or keys. So whatever happens
// there cannot reach a real person, and nothing in it can show one. The real login knows no fixed code.
//
// Off unless DEMO_CODE is set. Logins there start with "demo-": everything that carries one is passed on.
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { fork } = require('child_process');
const log = require('../services/log');

const DEMO_PHONE = '+447700900900'; // from the numbers Ofcom keeps free for films: it can never be someone's
const PREFIX = 'demo-';
const SOCKET_PATH = '/demo/socket.io';
const HOUR = 60 * 60 * 1000;
const MAX_WRONG = 10; // codes per address and hour
const START_WITHIN_MS = 20000;

// The only settings the other server gets. Never the database, WhatsApp, Twilio, operators or the center.
const PASSED_ON = ['PATH', 'HOME', 'CONTACT_EMAIL', 'RENDER_EXTERNAL_URL', 'RENDER_GIT_COMMIT', 'GEOCODER_URL',
    'APPLE_PUSH_KEY', 'APPLE_PUSH_KEY_ID', 'APPLE_TEAM_ID', 'DEMO_SPEED', 'ARRIVED_AFTER_SECONDS'];

const isDemoToken = (token) => typeof token === 'string' && token.startsWith(PREFIX);
const sameText = (a, b) => {
    const hash = (text) => crypto.createHash('sha256').update(text).digest();
    return crypto.timingSafeEqual(hash(a), hash(b));
};

function createDemoGate({ code = process.env.DEMO_CODE, readToken, now = Date.now } = {}) {
    const isOn = /^\d{6}$/.test(code || '');
    if (code && !isOn) log.warn('🍏 demo login is off', { why: 'DEMO_CODE must be 6 digits' });

    // ---------- The other server ----------
    let world = null; // a promise of { port, ask }

    function startWorld() {
        const env = Object.fromEntries(PASSED_ON.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]));
        const child = fork(path.join(__dirname, 'world.js'), {
            env: { ...env, NODE_ENV: 'production', PORT: '0', HOST: '127.0.0.1', SLEEP_DEFAULT: 'off', AUTH_CODES_PER_IP: '100000' },
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            execArgv: []
        });
        // Or its SOSs would look real in the log
        [child.stdout, child.stderr].forEach(stream => {
            let rest = '';
            stream.setEncoding('utf8').on('data', chunk => {
                const lines = (rest + chunk).split('\n');
                rest = lines.pop();
                lines.filter(Boolean).forEach(line => console.log(`🍏 demo | ${line}`));
            });
        });

        const waiting = new Map(); // id -> how to answer
        const ask = (what, details) => new Promise((resolve, reject) => {
            const id = crypto.randomUUID();
            waiting.set(id, { resolve, reject });
            child.send({ id, what, ...details }, error => { if (error) reject(error); });
        });
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => child.kill(), START_WITHIN_MS);
            child.on('message', ({ port, id, result, error }) => {
                if (port) {
                    clearTimeout(timer);
                    resolve({ port, ask });
                    return;
                }
                const { resolve: answer, reject: fail } = waiting.get(id);
                waiting.delete(id);
                if (error) fail(new Error(error));
                else answer(result);
            });
            child.once('exit', exitCode => {
                clearTimeout(timer);
                world = null; // the next login starts it again
                log.warn('🍏 demo server stopped', { exitCode });
                const problem = new Error('The demo server stopped');
                reject(problem);
                waiting.forEach(({ reject: fail }) => fail(problem));
            });
        });
    }

    // ---------- The login ----------
    const wrong = new Map(); // address -> times of wrong codes
    function countWrong(ip) {
        wrong.forEach((times, address) => {
            const recent = times.filter(time => time > now() - HOUR);
            if (recent.length) wrong.set(address, recent);
            else wrong.delete(address);
        });
        return (wrong.get(ip) || []).length;
    }

    async function logIn(req, res) {
        if (countWrong(req.ip) >= MAX_WRONG) return res.status(429).json({ success: false, error: 'Too many wrong codes. Try again in an hour.' });
        if (typeof req.body.code !== 'string' || !sameText(req.body.code, code)) {
            wrong.set(req.ip, [...(wrong.get(req.ip) || []), now()]);
            return res.status(401).json({ success: false, error: 'Wrong or expired code' });
        }
        world = world || startWorld();
        const { ask } = await world;
        const { token, user } = await ask('login');
        log.info('🍏 demo login');
        res.json({ success: true, token: PREFIX + token, user });
    }

    // ---------- Passing on ----------
    async function passOn(req, res, token) {
        const open = await world?.catch(() => null);
        if (!open) return res.status(401).json({ success: false, error: 'Please log in again' });
        const inner = token.slice(PREFIX.length);
        if (req.path === '/api/demo/practice') return res.json(await open.ask('practice', { token: inner }));

        const response = await fetch(`http://127.0.0.1:${open.port}${req.originalUrl}`, {
            method: req.method,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${inner}`, 'X-Forwarded-For': req.ip },
            body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body || {})
        });
        // No cookies: the phone may hold one of a real login
        const text = await response.text();
        if (!/json/.test(response.headers.get('Content-Type'))) return res.status(response.status).end();
        const data = JSON.parse(text);
        if (data.token) data.token = PREFIX + data.token;
        res.status(response.status).json(data);
    }

    // Express middleware, after the JSON parser
    function middleware(req, res, next) {
        const fail = (error) => {
            log.error('🍏 demo request failed', error, { request: `${req.method} ${req.path}` });
            if (!res.headersSent) res.status(502).json({ success: false, error: 'The demo is not available now. Please try again.' });
        };
        const isPost = req.method === 'POST';
        if (isOn && isPost && req.body?.phone === DEMO_PHONE) {
            if (req.path === '/api/auth/request-code') return res.json({ success: true }); // the reviewer has the code already
            if (req.path === '/api/auth/verify') return logIn(req, res).catch(fail);
        }
        if (req.path.startsWith(`${SOCKET_PATH}/`)) return passOnPoll(req, res).catch(fail);
        const token = req.path.startsWith('/api/') && readToken(req);
        if (isDemoToken(token)) return passOn(req, res, token).catch(fail);
        next();
    }

    const describeRequest = (req, port) => ({
        host: '127.0.0.1', port, method: req.method, path: (req.originalUrl || req.url).replace(/^\/demo/, ''),
        headers: { ...req.headers, cookie: '' }
    });

    async function passOnPoll(req, res) {
        const open = await world?.catch(() => null);
        if (!open) return res.status(503).end();
        const inner = http.request(describeRequest(req, open.port), response => {
            res.writeHead(response.statusCode, response.headers);
            response.pipe(res);
        });
        inner.on('error', () => res.destroy());
        res.on('close', () => inner.destroy());
        req.pipe(inner);
    }

    // The live connection
    async function upgrade(req, socket, head) {
        if (!req.url.startsWith(`${SOCKET_PATH}/`)) return;
        socket.on('error', () => socket.destroy());
        const open = await world?.catch(() => null);
        if (!open) return socket.destroy();
        const inner = http.request(describeRequest(req, open.port));
        inner.on('upgrade', (response, innerSocket, innerHead) => {
            const headers = Object.entries(response.headers).map(([name, value]) => `${name}: ${value}\r\n`).join('');
            socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n`);
            socket.write(innerHead);
            innerSocket.write(head);
            innerSocket.pipe(socket).pipe(innerSocket);
            innerSocket.on('error', () => socket.destroy());
            innerSocket.on('close', () => socket.destroy());
            socket.on('close', () => innerSocket.destroy());
        });
        inner.on('response', () => socket.destroy());
        inner.on('error', () => socket.destroy());
        inner.end();
    }

    return { middleware, upgrade, isOn };
}

module.exports = { createDemoGate, DEMO_PHONE };
