// services/whatsapp.js - Login codes through WhatsApp (Meta's Cloud API)
//
// Someone who wants to log in sends us a message with the reference of their request. That is free,
// and it lets us answer without a paid template. The answer, with the code, goes only to the phone
// number that is logging in: whoever tricks another person into sending a message gains nothing by it.
const crypto = require('crypto');
const axios = require('axios');
const log = require('./log');
const express = require('express');
const APP_NAME = require('../../client/app-name');
const { isValidPhone } = require('./auth');

const API_URL = process.env.WHATSAPP_API_URL || 'https://graph.facebook.com/v27.0';
const SETTINGS = ['WHATSAPP_NUMBER', 'WHATSAPP_PHONE_ID', 'WHATSAPP_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN'];

// Without letters and digits that look alike
const ALPHABET = 'ABCDEFGHJKMNPQRTUVWXYZ2346789';
const REFERENCE = new RegExp(`\\bRS-([${ALPHABET}]{8})\\b`, 'i');
const createReference = () => Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');

const digits = (value) => String(value).replace(/\D/g, '');
const isSame = (a, b) => {
    const hash = (value) => crypto.createHash('sha256').update(value).digest();
    return typeof a === 'string' && crypto.timingSafeEqual(hash(a), hash(b));
};

// Some countries' numbers look slightly different in WhatsApp, but their last digits do not.
// This only spares people a code they did not ask for: it goes to the right phone in any case.
const mayBeSamePhone = (a, b) => digits(a).slice(-8) === digits(b).slice(-8);

function createWhatsApp(env = process.env) {
    const missing = SETTINGS.filter(name => !env[name]?.trim());
    const [number, phoneId, token, appSecret, verifyToken] = SETTINGS.map(name => env[name]?.trim());
    const ourNumber = `+${digits(number || '')}`;
    const isReady = missing.length === 0 && isValidPhone(ourNumber);

    if (missing.length > 0 && missing.length < SETTINGS.length) {
        log.error(`WhatsApp login is off. Missing settings: ${missing.join(', ')} (see DEPLOY.md)`);
    } else if (missing.length === 0 && !isReady) {
        log.error('WhatsApp login is off: WHATSAPP_NUMBER must be a number with its country code');
    }

    // What the login screen needs to open WhatsApp with the message ready to send
    function describeRequest(reference) {
        const text = `Please send me my ${APP_NAME} login code. Request RS-${reference}`;
        return { number: ourNumber, url: `https://wa.me/${digits(ourNumber)}?text=${encodeURIComponent(text)}` };
    }

    // Rejects if WhatsApp did not accept the message
    async function send(phone, body) {
        await axios.post(
            `${API_URL}/${phoneId}/messages`,
            { messaging_product: 'whatsapp', recipient_type: 'individual', to: digits(phone), type: 'text', text: { body } },
            { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 }
        );
    }

    // The address Meta sends incoming messages to. onRequest({ reference, from }) gets each login
    // request; from is undefined for people who hide their number behind a WhatsApp username.
    function createWebhook(onRequest) {
        const router = express.Router();
        router.use((req, res, next) => (isReady ? next() : res.sendStatus(404)));

        // Meta asks this once, when the address is entered there
        router.get('/', (req, res) => {
            const { 'hub.mode': mode, 'hub.verify_token': given, 'hub.challenge': challenge } = req.query;
            if (mode !== 'subscribe' || !isSame(given, verifyToken)) return res.sendStatus(403);
            res.type('text/plain').send(String(challenge));
        });

        router.post('/', express.raw({ type: () => true, limit: '3mb' }), (req, res) => {
            const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
            const signature = `sha256=${crypto.createHmac('sha256', appSecret).update(body).digest('hex')}`;
            if (!isSame(req.get('X-Hub-Signature-256'), signature)) return res.sendStatus(401);

            res.sendStatus(200); // at once, or Meta sends the message again
            try {
                findMessages(JSON.parse(body)).forEach(message => {
                    const reference = message.text?.body?.match(REFERENCE)?.[1].toUpperCase();
                    if (reference) onRequest({ reference, from: message.from });
                });
            } catch (error) {
                log.error('Could not read a WhatsApp message', error);
            }
        });
        return router;
    }

    const findMessages = ({ entry = [] }) => entry
        .flatMap(({ changes = [] }) => changes)
        .filter(({ field, value }) => field === 'messages' && value?.metadata?.phone_number_id === phoneId)
        .flatMap(({ value }) => value.messages || [])
        .filter(({ type }) => type === 'text');

    return { isReady, describeRequest, send, createWebhook };
}

module.exports = { createWhatsApp, createReference, mayBeSamePhone };
