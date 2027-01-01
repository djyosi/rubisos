// services/auth.js - Phone verification codes and login sessions
const crypto = require('crypto');
const APP_NAME = require('../../client/app-name');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const CODE_LIFETIME = 5 * MINUTE;
const DAY = 24 * HOUR;
const SESSION_LIFETIME = 365 * DAY; // without use: an emergency app may not be opened for months
const REQUEST_LIFETIME = 10 * MINUTE; // time to send us the WhatsApp message
const MAX_GUESSES = 5;
const MAX_CODES_PER_PHONE = 5; // per hour

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

// International format: + and the country code, 8 to 15 digits in all.
// Any country is accepted, so limit the destinations in Twilio's geo permissions.
const PHONE_FORMAT = /^\+[1-9][0-9]{7,14}$/;
const isValidPhone = (phone) => typeof phone === 'string' && PHONE_FORMAT.test(phone);

// Logins, kept in a Map: hash of the token -> { id, phone, expiresAt }
// renews: every use makes the login last its whole lifetime again
function createSessions(store, { lifetime, renews = false, now = Date.now }) {
    function start(phone) {
        const token = crypto.randomBytes(32).toString('hex');
        const id = hash(token); // only the hash is kept, so stored sessions cannot be replayed
        store.set(id, { id, phone, expiresAt: now() + lifetime });
        return token;
    }

    function get(token) {
        if (typeof token !== 'string' || !token) return null;
        const session = store.get(hash(token));
        if (!session || session.expiresAt < now()) return null;
        // Once a day is enough, as every change is saved to the database
        if (renews && now() + lifetime - session.expiresAt > DAY) session.expiresAt = now() + lifetime;
        return session;
    }

    const end = (session) => store.delete(session.id);

    // Ends every other login of the same phone. Returns their ids.
    function endOthers({ id: current, phone }) {
        const others = Array.from(store.values()).filter(s => s.phone === phone && s.id !== current).map(s => s.id);
        others.forEach(id => store.delete(id));
        return others;
    }

    const removeExpired = () => store.forEach((session, id) => { if (session.expiresAt < now()) store.delete(id); });

    return { start, get, end, endOthers, removeExpired };
}

// The phone may clear what the app itself has stored (Safari does after a week without a visit), but not this
// cookie from the server. It only serves to get the login back: every other request needs the token itself.
const LOGIN_COOKIE = 'rubisos_login';
const cookieOptions = (req) => ({ httpOnly: true, secure: req.secure, sameSite: 'strict', path: '/api/auth' });
const saveLogin = (req, res, token) => res.cookie(LOGIN_COOKIE, token, { ...cookieOptions(req), maxAge: SESSION_LIFETIME });
const forgetLogin = (req, res) => res.clearCookie(LOGIN_COOKIE, cookieOptions(req));
const readSavedLogin = (req) => (req.get('Cookie') || '').match(/(?:^|; )rubisos_login=([0-9a-f]+)/)?.[1];

const readToken = (req) => (req.get('Authorization') || '').match(/^Bearer (.+)$/)?.[1];

function createAuth({ sendSMS, now = Date.now, maxCodesPerIp = 20, sessions = new Map() }) {
    const codes = new Map();    // phone -> { code, expiresAt, guessesLeft }
    const waiting = new Map();  // reference -> { phone, expiresAt }: logins waiting for a WhatsApp message
    const requests = new Map(); // 'phone:...' or 'ip:...' -> times of recent code requests
    const logins = createSessions(sessions, { lifetime: SESSION_LIFETIME, renews: true, now });

    function removeExpired() {
        codes.forEach((entry, phone) => { if (entry.expiresAt < now()) codes.delete(phone); });
        waiting.forEach((entry, reference) => { if (entry.expiresAt < now()) waiting.delete(reference); });
        logins.removeExpired();
        requests.forEach((times, key) => {
            const recent = times.filter(time => time > now() - HOUR);
            if (recent.length) requests.set(key, recent);
            else requests.delete(key);
        });
    }

    // Counts a request. False when there were too many.
    function allowRequest(phone, ip) {
        removeExpired();
        const phoneRequests = requests.get(`phone:${phone}`) || [];
        const ipRequests = requests.get(`ip:${ip}`) || [];
        if (phoneRequests.length >= MAX_CODES_PER_PHONE || ipRequests.length >= maxCodesPerIp) return false;
        requests.set(`phone:${phone}`, [...phoneRequests, now()]);
        requests.set(`ip:${ip}`, [...ipRequests, now()]);
        return true;
    }

    function createCode(phone) {
        const code = String(crypto.randomInt(1000000)).padStart(6, '0');
        codes.set(phone, { code, expiresAt: now() + CODE_LIFETIME, guessesLeft: MAX_GUESSES });
        return code;
    }

    // Texts a new code. Resolves with false when too many were requested.
    async function requestCode(phone, ip) {
        if (!allowRequest(phone, ip)) return false;
        await sendSMS(phone, `Your ${APP_NAME} code is ${createCode(phone)}. Never share it with anyone.`);
        return true;
    }

    // Waits for a WhatsApp message with this reference. Returns false when too many were requested.
    function expectMessage(phone, ip, reference) {
        if (!allowRequest(phone, ip)) return false;
        waiting.set(reference, { phone, expiresAt: now() + REQUEST_LIFETIME });
        return true;
    }

    // The phone waiting for a message with this reference, or null
    function findWaiting(reference) {
        const entry = waiting.get(reference);
        return entry && entry.expiresAt >= now() ? entry.phone : null;
    }

    // Answers the message with a code, once. send(phone, text) must reach only the phone that is logging in.
    async function answerMessage(reference, send) {
        const phone = findWaiting(reference);
        if (!phone) return;
        const entry = waiting.get(reference);
        waiting.delete(reference); // the same message may be delivered to us twice
        try {
            await send(phone, `Your ${APP_NAME} code is ${createCode(phone)}. Type it in the ${APP_NAME} app within 5 minutes.\n\n`
                + '⚠️ Did someone else ask you to send this message? Then do not give them this code: '
                + `they could log in as you. ${APP_NAME} will never ask you for it.`);
        } catch (error) {
            waiting.set(reference, entry); // sending the message again may work
            throw error;
        }
    }

    // Whether this is the code texted to the phone. A right code works only once.
    function checkCode(phone, code) {
        const entry = codes.get(phone);
        if (!entry || entry.expiresAt < now() || typeof code !== 'string') return false;

        if (!crypto.timingSafeEqual(Buffer.from(hash(code)), Buffer.from(hash(entry.code)))) {
            entry.guessesLeft -= 1;
            if (entry.guessesLeft === 0) codes.delete(phone);
            return false;
        }

        codes.delete(phone);
        return true;
    }

    // For the log, before the try: why this code will be refused. Changes nothing.
    function explainRefusal(phone, code) {
        const entry = codes.get(phone);
        if (!entry) return 'none was sent, or it was used already';
        if (entry.expiresAt < now()) return 'too late';
        return entry.code === code ? undefined : `wrong, try ${MAX_GUESSES - entry.guessesLeft + 1} of ${MAX_GUESSES}`;
    }

    // Returns a session token for the phone, or null if the code is wrong or expired
    const verifyCode = (phone, code) => (checkCode(phone, code) ? logins.start(phone) : null);

    // Express middleware: sets req.session, or answers 401
    function requireAuth(req, res, next) {
        req.session = logins.get(readToken(req));
        if (!req.session) return res.status(401).json({ success: false, error: 'Please log in again' });
        next();
    }

    // Express middleware: a request may only name the phone it is logged in with
    function requireOwnPhone(req, res, next) {
        const { phone, senderPhone, responderPhone } = req.body || {};
        const claimed = [phone, senderPhone, responderPhone].filter(value => value !== undefined);
        if (claimed.some(value => value !== req.session.phone)) {
            return res.status(403).json({ success: false, error: 'Not authorized' });
        }
        next();
    }

    return { requestCode, expectMessage, findWaiting, answerMessage, checkCode, explainRefusal, verifyCode, getSession: logins.get, endSession: logins.end, endOtherSessions: logins.endOthers, requireAuth, requireOwnPhone };
}

module.exports = { createAuth, createSessions, readToken, isValidPhone, saveLogin, forgetLogin, readSavedLogin };
