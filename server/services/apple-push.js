// services/apple-push.js - Push messages to the iPhone app, through Apple. The web app gets them through push.js.
const crypto = require('node:crypto');
const http2 = require('node:http2');

const PRODUCTION = 'https://api.push.apple.com';
const DEVELOPMENT = 'https://api.sandbox.push.apple.com'; // for an app that was installed from a Mac
const PASS_LIFETIME = 50 * 60 * 1000; // Apple refuses one older than an hour

const TOKEN_FORMAT = /^[0-9a-f]{64,200}$/;
const cleanToken = (token) => (typeof token === 'string' && TOKEN_FORMAT.test(token.toLowerCase()) ? token.toLowerCase() : null);

function readConfig(env = process.env) {
    const { APPLE_PUSH_KEY, APPLE_PUSH_KEY_ID: keyId, APPLE_TEAM_ID: teamId } = env;
    if (!APPLE_PUSH_KEY || !keyId || !teamId) return null;
    return {
        key: APPLE_PUSH_KEY.replace(/\\n/g, '\n'), // some hosts keep a setting on one line
        keyId,
        teamId,
        appId: env.APPLE_APP_ID || 'app.helphood.phone',
        addresses: env.APPLE_PUSH_URL ? [env.APPLE_PUSH_URL] : [PRODUCTION, DEVELOPMENT]
    };
}

const isReady = () => Boolean(readConfig());

let pass = null; // { text, madeAt }
function createPass({ key, keyId, teamId }) {
    if (pass && Date.now() - pass.madeAt < PASS_LIFETIME) return pass.text;
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const content = `${encode({ alg: 'ES256', kid: keyId })}.${encode({ iss: teamId, iat: Math.floor(Date.now() / 1000) })}`;
    const signature = crypto.sign('sha256', Buffer.from(content), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    pass = { text: `${content}.${signature}`, madeAt: Date.now() };
    return pass.text;
}

// Resolves with { status, reason }
function post(address, headers, payload) {
    return new Promise((resolve, reject) => {
        const connection = http2.connect(address);
        const fail = (error) => { connection.destroy(); reject(error); };
        connection.on('error', fail);
        connection.setTimeout(10000, () => fail(new Error('Apple did not answer')));
        const request = connection.request(headers);
        let status;
        let body = '';
        request.setEncoding('utf8');
        request.on('response', (answer) => { status = answer[':status']; });
        request.on('data', (chunk) => { body += chunk; });
        request.on('error', fail);
        request.on('end', () => {
            connection.close();
            let reason = '';
            try { ({ reason } = JSON.parse(body)); } catch { /* empty when it was accepted */ }
            resolve({ status, reason });
        });
        request.end(payload);
    });
}

// message: { title, body, alertId, isSilent, isUpdate }. Rejects when it was not accepted, with isGone when the app was removed.
async function send(token, { title, body, alertId, isSilent = false, isUpdate = false }) {
    const config = readConfig();
    if (!config) throw new Error('Push messages to the iPhone app are not set up');
    const payload = JSON.stringify({
        aps: { alert: { title, body }, 'interruption-level': isSilent ? 'passive' : 'time-sensitive', ...(!isSilent && { sound: 'default' }) },
        alertId
    });
    const headers = {
        ':method': 'POST',
        ':path': `/3/device/${token}`,
        authorization: `bearer ${createPass(config)}`,
        'apns-topic': config.appId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        // 0: an update is not kept for a phone that is off, as it would take the place of the SOS and its sound
        'apns-expiration': isUpdate ? '0' : String(Math.floor(Date.now() / 1000) + 60 * 60),
        ...(alertId && { 'apns-collapse-id': alertId }) // a later message about the same alert replaces this one
    };
    let answer;
    for (const address of config.addresses) {
        answer = await post(address, headers, payload);
        if (answer.reason !== 'BadDeviceToken') break; // else it may belong to the other address
    }
    if (answer.status === 200) return;
    const isGone = answer.status === 410 || answer.reason === 'BadDeviceToken';
    throw Object.assign(new Error(`Apple refused the message: ${answer.reason || answer.status}`), { isGone });
}

module.exports = { cleanToken, isReady, send };
