// services/client-log.js - What phones and the emergency center report about themselves, such as an error on the page
// or an SOS that could not be sent. Nobody has to be logged in, as logging in can be the problem.
const log = require('./log');

const MINUTE = 60 * 1000;
const MAX_ENTRIES = 50; // in one request
const MAX_PER_MINUTE = 200; // from one address
const MAX_PER_MINUTE_IN_ALL = 2000; // so that nobody can fill the log
const EVENT_FORMAT = /^[a-z][a-z0-9 .'-]{1,60}$/i;
const FIELD_FORMAT = /^[a-z][a-zA-Z]{0,20}$/;
const APPS = ['web', 'iphone', 'center', 'worker'];
const RESERVED = ['app', 'user', 'page', 'ago'];

// { level, event, ageMs, page, fields } as a phone may send it, or null
function cleanEntry(entry) {
    const { level, event, ageMs, page, fields } = entry || {};
    if (typeof event !== 'string' || !EVENT_FORMAT.test(event)) return null;
    const isSimple = value => typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value);
    const own = Object.entries(fields && typeof fields === 'object' ? fields : {})
        .filter(([name, value]) => FIELD_FORMAT.test(name) && !RESERVED.includes(name) && isSimple(value)).slice(0, 10)
        // A number can be half of a position
        .map(([name, value]) => [name, typeof value === 'number' ? Math.round(value) : value]);
    const age = Number.isFinite(ageMs) ? Math.round(ageMs / 1000) : 0;
    return {
        isProblem: level === 'warn',
        event,
        fields: {
            page: typeof page === 'string' && /^[0-9a-f]{8}$/.test(page) ? page : undefined,
            ago: age >= 2 ? `${age}s` : undefined, // it was kept on the phone, for example without a connection
            ...Object.fromEntries(own)
        }
    };
}

function createClientLog({ now = Date.now } = {}) {
    let minute = 0;
    let counts = new Map();
    let total = 0;

    function allow(address, count) {
        const current = Math.floor(now() / MINUTE);
        if (current !== minute) [minute, counts, total] = [current, new Map(), 0];
        const own = (counts.get(address) || 0) + count;
        if (own > MAX_PER_MINUTE || total + count > MAX_PER_MINUTE_IN_ALL) return false;
        counts.set(address, own);
        total += count;
        return true;
    }

    // Returns false when this address reports too much
    function write({ address, app, user, entries }) {
        const list = (Array.isArray(entries) ? entries : []).slice(0, MAX_ENTRIES);
        if (!allow(address, Math.max(1, list.length))) return false;
        list.map(cleanEntry).filter(Boolean).forEach(({ isProblem, event, fields }) => {
            log[isProblem ? 'warn' : 'info'](`📱 ${event}`, { app: APPS.includes(app) ? app : '?', user, ...fields });
        });
        return true;
    }

    return { write };
}

module.exports = { createClientLog };
