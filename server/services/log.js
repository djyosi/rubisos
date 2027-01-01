// services/log.js - Writes what happens to the server log, one line for each event. See docs/LOGS.md
//
// Never log a name, phone number, address, position, description or login code. Use describeId for accounts and alerts.
// hidePrivate is only a safety net for texts we did not write ourselves, such as error messages.

const hidePrivate = (text) => String(text)
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
    .replace(/\b(?:Bearer\s+)?[\w-]*[0-9a-f]{32,}[\w-]*/gi, '[secret]')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, '[number]') // phone numbers, also with spaces
    .replace(/-?\d{1,3}\.\d{3,}/g, '[position]')
    .replace(/\b\d{6}\b/g, '[code]');

// One line, so that nothing can look like an event of its own
const clean = (text, maxLength = 300) => hidePrivate(String(text).slice(0, maxLength * 4))
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, maxLength);

// 'user_c47fe262-0133-...' or '8705a04e-d8d3-...' -> the first part, which is enough to search for
const ID_FORMAT = /^(?:user_)?([0-9a-f]{8})-[0-9a-f-]{27}$/;
const describeId = (id) => (typeof id === 'string' && id.match(ID_FORMAT)?.[1]) || '?';

const SAFE_ID = /^[0-9a-f]{8}$/;
function describeFields(fields) {
    return Object.entries(fields)
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([name, value]) => {
            if (typeof value === 'number' || typeof value === 'boolean' || SAFE_ID.test(value)) return `${name}=${value}`;
            const text = clean(value);
            return `${name}=${/[\s="]/.test(text) ? JSON.stringify(text) : text}`;
        }).join(' ');
}

const write = (method, level, event, fields) => console[method](`${level}${event} ${describeFields(fields)}`.trim());

// event: a fixed text, never with something a person typed
const info = (event, fields = {}) => write('log', '', event, fields);
const warn = (event, fields = {}) => write('warn', 'WARN ', event, fields);

// Something failed that others depend on. The first lines of the stack tell where it went wrong
function error(event, problem, fields = {}) {
    const stack = (problem?.stack || '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 4)
        .map(line => line.trim().replace(/^at /, '').replace(/\/\S*\/(?=(?:server|node_modules)\/)/, '')).join(' < ');
    write('error', 'ERROR ', event, { ...fields, error: problem?.message || problem, code: problem?.code, at: stack });
}

module.exports = { info, warn, error, clean, describeId };
