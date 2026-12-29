// center.js - The emergency center: approved operators follow every alert live
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const GeoService = require('./services/geolocation');
const { createSessions, readToken, isValidPhone } = require('./services/auth');

const HOUR = 60 * 60 * 1000;
const SESSION_LIFETIME = 12 * HOUR;
const MIN_PASSWORD_LENGTH = 12;
const SHOW_ENDED_FOR = 24 * HOUR;
const SHOW_LOCATIONS_FOR = 24 * HOUR;
const MAX_ENDED = 20;
const MAX_LOG = 200;
const UPDATE_EVERY = 1000;
const REPEAT_EVERY = 10000; // even without news, so that the screen can tell it is still live

// The most urgent first
const URGENCY = ['nobody', 'silent', 'coming', 'arrived'];

function describeSituation(alert) {
    if (alert.status !== 'active') return 'ended';
    if (alert.responders.length === 0) return 'nobody';
    if (alert.isUnanswered) return 'silent';
    return alert.responders.some(r => r.status === 'arrived') ? 'arrived' : 'coming';
}

const secondsSince = (time) => Math.max(0, Math.round((Date.now() - time) / 1000));
const isSameText = (a, b) => {
    const hash = (value) => crypto.createHash('sha256').update(value).digest();
    return typeof a === 'string' && crypto.timingSafeEqual(hash(a), hash(b));
};

function createCenter({ app, io, auth, users, alerts, sessions, log }) {
    const operators = (process.env.OPERATOR_PHONES || '').split(',')
        .map(phone => phone.replace(/[^\d+]/g, '')).filter(isValidPhone);
    const password = process.env.CENTER_PASSWORD || '';
    const isOpen = operators.length > 0 && password.length >= MIN_PASSWORD_LENGTH;
    const logins = createSessions(sessions, { lifetime: SESSION_LIFETIME });

    // Someone taken off the list loses access at once
    function getSession(token) {
        const session = isOpen && logins.get(token);
        return session && operators.includes(session.phone) ? session : null;
    }

    const record = (operator, action, details = {}) => (
        log.set(crypto.randomUUID(), { at: Date.now(), operator, action, ...details })
    );

    // ---- What operators see ----

    // Phone numbers and descriptions are shown, and recorded, only once an alert is opened
    const describeAlert = (alert) => ({
        alertId: alert.alertId,
        type: alert.type,
        situation: describeSituation(alert),
        senderName: alert.senderName,
        location: { lat: alert.location.lat, lng: alert.location.lng, address: alert.location.address, isOld: Boolean(alert.location.oldSince) },
        responderCount: alert.responders.length,
        secondsAgo: secondsSince(alert.createdAt)
    });

    // Helpers are nameless, and only roughly placed, until they are helping
    function describeHelpers(active) {
        const senders = new Set(active.map(a => a.senderPhone));
        const helping = new Set(active.flatMap(a => a.responders.map(r => r.phone)));
        return Array.from(users.values())
            .filter(({ phone, currentLocation, canReceiveAlerts }) => (
                currentLocation && canReceiveAlerts !== false && !senders.has(phone)
                && Date.now() - currentLocation.timestamp < SHOW_LOCATIONS_FOR
            ))
            .map(({ phone, name, isOnline, currentLocation: { lat, lng, timestamp } }) => {
                const isHelping = helping.has(phone);
                const place = (value) => (isHelping ? value : Number(value.toFixed(3)));
                return {
                    lat: place(lat), lng: place(lng), isOnline: Boolean(isOnline),
                    secondsAgo: secondsSince(timestamp), ...(isHelping && { name })
                };
            });
    }

    function describeOverview() {
        const all = Array.from(alerts.values());
        const active = all.filter(a => a.status === 'active');
        const endedAt = (alert) => alert.timeline.at(-1)?.at || alert.createdAt.getTime();
        return {
            alerts: active
                .sort((a, b) => a.createdAt - b.createdAt)
                .map(describeAlert)
                .sort((a, b) => URGENCY.indexOf(a.situation) - URGENCY.indexOf(b.situation)),
            recent: all
                .filter(a => a.status !== 'active' && Date.now() - endedAt(a) < SHOW_ENDED_FOR)
                .sort((a, b) => endedAt(b) - endedAt(a))
                .slice(0, MAX_ENDED)
                .map(describeAlert),
            helpers: describeHelpers(active)
        };
    }

    const describeDetails = (alert) => ({
        ...describeAlert(alert),
        senderPhone: alert.senderPhone,
        description: alert.description,
        notified: alert.recipients.length,
        radiusKm: alert.radiusKm,
        responders: alert.responders.map(r => ({
            name: r.name,
            phone: r.phone,
            status: r.status,
            distance: r.distance == null ? 'Unknown' : `${r.distance.toFixed(1)} km`,
            eta: r.eta == null ? 'Unknown' : GeoService.formatDuration(r.eta),
            secondsAgo: secondsSince(r.updatedAt)
        })),
        timeline: alert.timeline
    });

    // ---- Page and login ----

    app.use('/center', (req, res, next) => {
        res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; "
            + "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
        next();
    });
    app.use('/center/leaflet', express.static(path.join(__dirname, 'node_modules/leaflet/dist')));
    app.use('/center', express.static(path.join(__dirname, '../center')));

    app.post('/api/center/login', (req, res) => {
        if (!isOpen) {
            return res.status(503).json({ success: false, error: 'The emergency center is not set up yet (see DEPLOY.md)' });
        }
        const { phone, code, password: given } = req.body || {};
        // Every try uses up the code, so the password cannot be guessed without the operator's phone.
        // The answer never tells what was wrong.
        const isCodeRight = auth.checkCode(phone, code);
        const isPasswordRight = isSameText(given, password);
        if (!isCodeRight || !isPasswordRight || !operators.includes(phone)) {
            return res.status(401).json({ success: false, error: 'Something is not right. Ask for a new code and try again.' });
        }
        logins.removeExpired();
        const token = logins.start(phone);
        record(phone, 'login');
        res.json({ success: true, token });
    });

    const requireOperator = (req, res, next) => {
        req.session = getSession(readToken(req));
        if (!req.session) return res.status(401).json({ success: false, error: 'Please log in again' });
        next();
    };

    app.post('/api/center/logout', requireOperator, (req, res) => {
        logins.end(req.session);
        center.in(`session:${req.session.id}`).disconnectSockets(true);
        record(req.session.phone, 'logout');
        res.json({ success: true });
    });

    app.get('/api/center/log', requireOperator, (req, res) => {
        const entries = Array.from(log.values()).sort((a, b) => b.at - a.at).slice(0, MAX_LOG);
        res.json({ success: true, entries });
    });

    // ---- Live connection ----

    const center = io.of('/center');
    center.use((socket, next) => {
        const token = socket.handshake.auth?.token;
        const session = getSession(token);
        if (!session) return next(new Error('unauthorized'));
        Object.assign(socket.data, { token, phone: session.phone });
        socket.join(`session:${session.id}`);
        next();
    });

    // Sends an event only when there is news in it, or when it was not sent for a while.
    // Time passing is no news: the screen counts on by itself.
    function send(socket, event, payload, news = findNews(payload)) {
        const last = socket.data[event];
        if (last && last.news === news && Date.now() - last.at < REPEAT_EVERY) return;
        socket.data[event] = { news, at: Date.now() };
        socket.emit(event, payload);
    }
    const findNews = (payload) => JSON.stringify(payload, (key, value) => (key === 'secondsAgo' ? undefined : value));

    function sendDetails(socket) {
        const alert = alerts.get(socket.data.openAlert);
        if (alert) send(socket, 'details', describeDetails(alert));
    }

    center.on('connection', socket => {
        send(socket, 'overview', describeOverview());
        socket.on('open-alert', data => {
            const alert = alerts.get(data?.alertId);
            if (!alert) return;
            socket.data.openAlert = alert.alertId;
            record(socket.data.phone, 'opened alert', { alertId: alert.alertId, subject: alert.senderName });
            sendDetails(socket);
        });
        socket.on('close-alert', () => { socket.data.openAlert = null; });
    });

    setInterval(() => {
        if (center.sockets.size === 0) return;
        try {
            const overview = describeOverview();
            const news = findNews(overview);
            center.sockets.forEach(socket => {
                if (!getSession(socket.data.token)) return socket.disconnect(true); // the login ran out
                send(socket, 'overview', overview, news);
                sendDetails(socket);
            });
        } catch (error) {
            console.error('Center update error:', error); // the phone app must go on
        }
    }, UPDATE_EVERY).unref();
}

module.exports = createCenter;
