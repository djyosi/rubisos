// services/auth.js - Phone verification codes and login sessions
const crypto = require('crypto');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const CODE_LIFETIME = 5 * MINUTE;
const SESSION_LIFETIME = 30 * 24 * HOUR;
const MAX_GUESSES = 5;
const MAX_CODES_PER_PHONE = 5; // per hour

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');

// International format: + and the country code, 8 to 15 digits in all.
// Any country is accepted, so limit the destinations in Twilio's geo permissions.
const PHONE_FORMAT = /^\+[1-9][0-9]{7,14}$/;
const isValidPhone = (phone) => typeof phone === 'string' && PHONE_FORMAT.test(phone);

// Logins, kept in a Map: hash of the token -> { id, phone, expiresAt }
function createSessions(store, { lifetime, now = Date.now }) {
    function start(phone) {
        const token = crypto.randomBytes(32).toString('hex');
        const id = hash(token); // only the hash is kept, so stored sessions cannot be replayed
        store.set(id, { id, phone, expiresAt: now() + lifetime });
        return token;
    }

    function get(token) {
        if (typeof token !== 'string' || !token) return null;
        const session = store.get(hash(token));
        return session && session.expiresAt >= now() ? session : null;
    }

    const end = (session) => store.delete(session.id);
    const removeExpired = () => store.forEach((session, id) => { if (session.expiresAt < now()) store.delete(id); });

    return { start, get, end, removeExpired };
}

const readToken = (req) => (req.get('Authorization') || '').match(/^Bearer (.+)$/)?.[1];

function createAuth({ sendSMS, now = Date.now, maxCodesPerIp = 20, sessions = new Map() }) {
    const codes = new Map();    // phone -> { code, expiresAt, guessesLeft }
    const requests = new Map(); // 'phone:...' or 'ip:...' -> times of recent code requests
    const logins = createSessions(sessions, { lifetime: SESSION_LIFETIME, now });

    function removeExpired() {
        codes.forEach((entry, phone) => { if (entry.expiresAt < now()) codes.delete(phone); });
        logins.removeExpired();
        requests.forEach((times, key) => {
            const recent = times.filter(time => time > now() - HOUR);
            if (recent.length) requests.set(key, recent);
            else requests.delete(key);
        });
    }

    // Texts a new code. Resolves with false when too many were requested.
    async function requestCode(phone, ip) {
        removeExpired();
        const phoneRequests = requests.get(`phone:${phone}`) || [];
        const ipRequests = requests.get(`ip:${ip}`) || [];
        if (phoneRequests.length >= MAX_CODES_PER_PHONE || ipRequests.length >= maxCodesPerIp) return false;
        requests.set(`phone:${phone}`, [...phoneRequests, now()]);
        requests.set(`ip:${ip}`, [...ipRequests, now()]);

        const code = String(crypto.randomInt(1000000)).padStart(6, '0');
        codes.set(phone, { code, expiresAt: now() + CODE_LIFETIME, guessesLeft: MAX_GUESSES });
        await sendSMS(phone, `Your rubiSOS code is ${code}. Never share it with anyone.`);
        return true;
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

    return { requestCode, checkCode, verifyCode, getSession: logins.get, endSession: logins.end, requireAuth, requireOwnPhone };
}

module.exports = { createAuth, createSessions, readToken, isValidPhone };
