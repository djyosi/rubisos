// center.js - The emergency center: approved operators follow every alert live
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const GeoService = require('./services/geolocation');
const serverLog = require('./services/log'); // log is the list of who looked
const APP_NAME = require('../client/app-name');
const { serveNamed } = require('./services/pages');
const { isPaused, isAvailable, isBlocked, PAUSE_FOR } = require('./services/availability');
const { isAsleep } = require('./services/sleep');
const { describeStatistics, isTimeZone, PERIODS } = require('./center-statistics');
const { MAX_TESTERS } = require('./center-test-mode');
const { createSessions, readToken, isValidPhone } = require('./services/auth');

const HOUR = 60 * 60 * 1000;
const SESSION_LIFETIME = 12 * HOUR;
const MIN_PASSWORD_LENGTH = 12;
const SHOW_ENDED_FOR = 24 * HOUR;
const SHOW_LOCATIONS_FOR = 24 * HOUR;
const MAX_ENDED = 20;
const MAX_LOG = 200;
const UPDATE_EVERY = 1000;
const ASK_DISTANCES = [3, 10, 25]; // km
const ASK_AGAIN_AFTER = 30 * 1000; // every time, helpers' phones ring
const END_REASONS = ['safe', 'emergency-services', 'false-alarm', 'other'];
const TEAM = `The ${APP_NAME} team`;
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

function createCenter({
    app, io, auth, users, alerts, sessions, log, endAlert, askForMore, updateSender, pushToCaller, cleanText, describeStage,
    testMode, reports, blockedNumbers, moderation, tellAccountChanged
}) {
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

    const describeOperator = (phone) => serverLog.describeId(users.get(phone)?.id);

    // ---- What operators see ----

    const nameOperator = (phone) => users.get(phone)?.name || `Operator ${phone.slice(-3)}`;
    const isHere = (phone) => Array.from(center.sockets.values()).some(socket => socket.data.phone === phone);

    // The operator who takes care of this alert, if any
    const describeHandler = ({ status, handledBy }) => (
        status === 'active' && handledBy
            ? { phone: handledBy, name: nameOperator(handledBy), isHere: isHere(handledBy) }
            : null
    );

    // Phone numbers and descriptions are shown, and recorded, only once an alert is opened
    // The helper to watch, for the list of alerts
    function describeClosest({ status, responders }) {
        const [closest] = status !== 'active' ? [] : responders.filter(r => r.distance != null)
            .sort((a, b) => (b.status === 'arrived') - (a.status === 'arrived') || a.distance - b.distance);
        return closest ? { name: closest.name, distance: GeoService.formatDistance(closest.distance), ...describeStage(closest) } : null;
    }
    const describeAlert = (alert) => ({
        alertId: alert.alertId,
        type: alert.type,
        situation: describeSituation(alert),
        senderName: alert.senderName,
        location: { lat: alert.location.lat, lng: alert.location.lng, address: alert.location.address, isOld: Boolean(alert.location.oldSince) },
        responderCount: alert.responders.length,
        closest: describeClosest(alert),
        handler: describeHandler(alert),
        isTest: Boolean(alert.testers),
        secondsAgo: secondsSince(alert.createdAt)
    });

    // Helpers are nameless, and only roughly placed, until they are helping
    function describeHelpers(active) {
        const senders = new Set(active.map(a => a.senderPhone));
        const helping = new Set(active.flatMap(a => a.responders.map(r => r.phone)));
        return Array.from(users.values())
            .filter(user => (
                user.currentLocation && isAvailable(user) && !senders.has(user.phone)
                && Date.now() - user.currentLocation.timestamp < SHOW_LOCATIONS_FOR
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
        // A note can be added later
        const endedAt = (alert) => alert.timeline.findLast(e => e.type !== 'note')?.at || alert.createdAt.getTime();
        return {
            alerts: active
                .sort((a, b) => a.createdAt - b.createdAt)
                .map(describeAlert)
                .sort((a, b) => URGENCY.indexOf(a.situation) - URGENCY.indexOf(b.situation)
                    || Boolean(a.handler) - Boolean(b.handler)),
            recent: all
                .filter(a => a.status !== 'active' && Date.now() - endedAt(a) < SHOW_ENDED_FOR)
                .sort((a, b) => endedAt(b) - endedAt(a))
                .slice(0, MAX_ENDED)
                .map(describeAlert),
            helpers: describeHelpers(active),
            testMode: testMode.describe(),
            openReports: openReports().length
        };
    }

    const openReports = () => Array.from(reports.values()).filter(r => r.status === 'open').sort((a, b) => a.at - b.at);
    function describeReport(report) {
        const about = moderation.findReported(report);
        const reporter = moderation.findById(report.reporterId);
        const isAlertKept = alerts.has(report.alertId);
        return {
            id: report.id, at: report.at, reason: report.reason, text: report.text,
            alertId: isAlertKept ? report.alertId : null,
            about: about ? about.name : 'Deleted account',
            reporter: reporter ? reporter.name : 'Deleted account',
            total: about ? Array.from(reports.values()).filter(r => moderation.findReported(r) === about).length : 1
        };
    }
    const describeBlocked = () => [
        ...Array.from(users.values()).filter(isBlocked).map(({ id, name, blocked }) => ({ id, name, ...blocked })),
        ...Array.from(blockedNumbers, ([id, { at }]) => ({ id, name: 'Deleted account', at, why: '' }))
    ].sort((a, b) => b.at - a.at);

    // Everyone who was alerted and is not helping. Their numbers are shown, and recorded, only when asked for.
    const ANSWERS = ['withdrew', 'seen', 'alerted', 'declined'];
    // They have not accepted, so this stays rough: whole kilometres, and nothing when their position is old
    function describeRoughly(user, location) {
        const isRecent = user?.currentLocation && Date.now() - user.currentLocation.timestamp < SHOW_LOCATIONS_FOR;
        const { km } = isRecent ? GeoService.describeTrip(user.currentLocation, location) : { km: null };
        if (km === null) return 'Distance unknown';
        return km < 1 ? 'Less than 1 km away' : `About ${Math.round(km)} km away`;
    }
    const describeAsked = ({ recipients, responders, withdrawn, location }) => recipients
        .filter(({ phone }) => !responders.some(r => r.phone === phone))
        .map(({ userId, phone, notifiedAt, seenAt, declinedAt, isWoken }) => {
            const user = users.get(phone);
            const person = {
                id: userId, name: user?.name || 'Unknown', distance: describeRoughly(user, location),
                pausedUntil: user && isPaused(user) ? user.pausedUntil : null,
                isAsleep: Boolean(user && isAsleep(user)), isWoken: Boolean(isWoken)
            };
            if (withdrawn.includes(phone)) return { ...person, answer: 'withdrew' };
            if (declinedAt) return { ...person, answer: 'declined', at: declinedAt };
            if (seenAt) return { ...person, answer: 'seen', at: seenAt };
            return { ...person, answer: 'alerted', at: notifiedAt.getTime() };
        })
        .sort((a, b) => ANSWERS.indexOf(a.answer) - ANSWERS.indexOf(b.answer));

    const describeDetails = (alert) => ({
        ...describeAlert(alert),
        senderPhone: alert.senderPhone,
        description: alert.description,
        notified: alert.recipients.length,
        radiusKm: alert.radiusKm,
        responders: alert.responders.map(r => ({
            name: r.name,
            phone: r.phone,
            ...describeStage(r),
            distance: r.distance == null ? 'Unknown' : GeoService.formatDistance(r.distance),
            eta: r.eta == null ? 'Unknown' : GeoService.formatDuration(r.eta),
            secondsAgo: secondsSince(r.updatedAt)
        })),
        asked: describeAsked(alert),
        timeline: alert.timeline
    });

    // ---- Page and login ----

    app.use('/center', (req, res, next) => {
        res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https://tile.openstreetmap.org; "
            + "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
        next();
    });
    app.use('/center/leaflet', express.static(path.join(__dirname, 'node_modules/leaflet/dist')));
    app.use('/center', serveNamed(path.join(__dirname, '../center')), express.static(path.join(__dirname, '../center')));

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
            serverLog.warn('🖥️ center login refused', { operator: describeOperator(phone), codeRight: isCodeRight, passwordRight: isPasswordRight, isOperator: operators.includes(phone) });
            return res.status(401).json({ success: false, error: 'Something is not right. Ask for a new code and try again.' });
        }
        logins.removeExpired();
        const token = logins.start(phone);
        record(phone, 'login');
        serverLog.info('🖥️ center login', { operator: describeOperator(phone) });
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

    app.get('/api/center/statistics', requireOperator, (req, res) => {
        const days = Number(req.query.days);
        const { zone } = req.query;
        if (!PERIODS.includes(days) || typeof zone !== 'string' || !isTimeZone(zone)) {
            return res.status(400).json({ success: false, error: 'This period is not valid' });
        }
        record(req.session.phone, 'opened the statistics');
        res.json({ success: true, statistics: describeStatistics({ alerts, users, days, zone }) });
    });

    // Test mode. The first time, the operators themselves are proposed as testers.
    app.get('/api/center/test-mode', requireOperator, (req, res) => {
        res.json({ success: true, testers: testMode.describePeople(testMode.remembered() || operators) });
    });

    app.post('/api/center/test-mode/find', requireOperator, (req, res) => {
        const user = users.get(req.body?.phone);
        if (!user) return res.status(404).json({ success: false, error: 'Nobody has registered with this number' });
        record(req.session.phone, `looked up ${user.name} for the test mode`);
        res.json({ success: true, tester: testMode.describePerson(user) });
    });

    app.post('/api/center/test-mode', requireOperator, (req, res) => {
        const { isOn, testerIds } = req.body || {};
        if (isOn === false) {
            testMode.switchOff();
            serverLog.info('🖥️ test mode off', { operator: describeOperator(req.session.phone) });
            record(req.session.phone, 'switched the test mode off');
            return res.json({ success: true });
        }
        const ids = Array.isArray(testerIds) ? testerIds.slice(0, MAX_TESTERS) : [];
        const testers = Array.from(users.values()).filter(({ id }) => ids.includes(id));
        if (isOn !== true || testers.length < 2) {
            return res.status(400).json({ success: false, error: 'Choose at least two testers: one to send and one to receive' });
        }
        testMode.switchOn(testers.map(({ phone }) => phone), req.session.phone);
        serverLog.info('🖥️ test mode on', { operator: describeOperator(req.session.phone), testers: testers.length });
        record(req.session.phone, `switched the test mode on for ${testers.map(({ name }) => name).join(', ')}`);
        res.json({ success: true });
    });

    // Reports and blocked people
    const refuse = (res, status, error) => res.status(status).json({ success: false, error });

    app.get('/api/center/reports', requireOperator, (req, res) => {
        record(req.session.phone, 'opened the reports');
        res.json({ success: true, reports: openReports().map(describeReport), blocked: describeBlocked() });
    });

    app.post('/api/center/reports/close', requireOperator, (req, res) => {
        const report = reports.get(req.body?.reportId);
        if (report?.status !== 'open') return refuse(res, 409, 'This report is closed already');
        record(req.session.phone, `closed the report about ${describeReport(report).about}`);
        moderation.closeReport(report, 'no-action');
        serverLog.info('🖥️ report closed', { operator: describeOperator(req.session.phone), reason: report.reason });
        res.json({ success: true });
    });

    // Who would be blocked, so that the operator can check the name first
    app.post('/api/center/block/find', requireOperator, (req, res) => {
        const user = users.get(req.body?.phone);
        if (!user) return refuse(res, 404, 'Nobody has registered with this number');
        record(req.session.phone, `looked up ${user.name} to block them`);
        res.json({ success: true, id: user.id, name: user.name });
    });

    // By the report about them, or by their account
    app.post('/api/center/block', requireOperator, (req, res) => {
        const { reportId, personId, why } = req.body || {};
        const report = reports.get(reportId);
        if (reportId && report?.status !== 'open') return refuse(res, 409, 'This report is closed already');
        const user = report ? moderation.findReported(report) : moderation.findById(personId);
        const reason = cleanText(why, 500);
        if (!user && !report?.aboutNumber) return refuse(res, 404, 'This account does not exist');
        if (!reason) return refuse(res, 400, 'Write down the reason');
        if (user && operators.includes(user.phone)) return refuse(res, 409, 'This is an operator of the center. Take them off the list of operators first');
        // Nobody may think that help is coming while it is not
        if (user && Array.from(alerts.values()).some(a => a.status === 'active' && a.senderPhone === user.phone)) {
            return refuse(res, 409, 'They have an active SOS. End it first');
        }
        record(req.session.phone, `blocked ${user ? user.name : 'Deleted account'}`);
        serverLog.info('🖥️ account blocked', { operator: describeOperator(req.session.phone), user: user && serverLog.describeId(user.id) });
        if (user) {
            moderation.block(user, reason);
            tellAccountChanged(user);
        } else {
            moderation.blockNumber(report.aboutNumber);
        }
        res.json({ success: true });
    });

    app.post('/api/center/unblock', requireOperator, (req, res) => {
        const { personId } = req.body || {};
        const name = moderation.unblock(personId);
        if (!name) return refuse(res, 409, 'This person is not blocked');
        record(req.session.phone, `unblocked ${name}`);
        serverLog.info('🖥️ account unblocked', { operator: describeOperator(req.session.phone) });
        const user = moderation.findById(personId);
        if (user) tellAccountChanged(user);
        res.json({ success: true });
    });

    // ---- What operators do ----

    // Each returns what to answer, or throws a Refusal with the reason
    class Refusal extends Error {}
    const needActive = (alert) => {
        if (alert.status !== 'active') throw new Refusal('This alert has already ended');
    };

    const ACTIONS = {
        // instead: the phone of the operator this one takes over from, so that two cannot take it at once
        handle(alert, operator, { isHandling, instead = null }) {
            needActive(alert);
            const current = alert.handledBy || null;
            if (isHandling === true) {
                if (current === operator) return {};
                if (current !== instead) throw new Refusal(`${current ? nameOperator(current) : 'Nobody'} is handling this now`);
                alert.handledBy = operator;
            } else {
                if (current !== operator) throw new Refusal('You are not handling this alert');
                alert.handledBy = null;
            }
            note(alert, operator, isHandling === true ? 'handling' : 'not-handling');
            record(operator, `${isHandling === true ? 'started' : 'stopped'} handling the alert`, describeSubject(alert));
            return {};
        },

        'ask-more'(alert, operator, { radiusKm }) {
            needActive(alert);
            if (!ASK_DISTANCES.includes(radiusKm)) throw new Refusal('This distance is not valid');
            if (Date.now() - (alert.askedAt || 0) < ASK_AGAIN_AFTER) {
                throw new Refusal('Helpers were alerted a moment ago. Give them half a minute to answer.');
            }
            alert.askedAt = Date.now();
            const count = askForMore(alert, radiusKm);
            note(alert, operator, 'team-asked', { count, radiusKm: alert.radiusKm });
            record(operator, 'alerted more helpers for the alert', describeSubject(alert));
            updateSender(alert);
            return { count };
        },

        // A tester really needs help: everyone may be alerted after all
        'not-a-test'(alert, operator) {
            needActive(alert);
            if (!alert.testers) throw new Refusal('This is not a test');
            alert.testers = null;
            const count = askForMore(alert);
            note(alert, operator, 'not-a-test', { count });
            record(operator, 'turned a test into a real alert, the alert', describeSubject(alert));
            updateSender(alert);
            return { count };
        },

        // Nobody asks this helper for a while, for example because they sleep. It ends by itself.
        'pause-helper'(alert, operator, { helperId, isOn }) {
            const helper = users.get(alert.recipients.find(r => r.userId === helperId)?.phone);
            if (!helper) throw new Refusal('This person was not alerted');
            if (isOn === true) helper.pausedUntil = Date.now() + PAUSE_FOR;
            else delete helper.pausedUntil;
            record(operator, isOn === true ? `paused alerts for ${helper.name} for 8 hours, in the alert` : `ended the pause of ${helper.name}, in the alert`,
                describeSubject(alert));
            return {};
        },

        'show-number'(alert, operator, { helperId }) {
            const helper = alert.recipients.find(r => r.userId === helperId);
            if (!helper) throw new Refusal('This person was not alerted');
            const name = users.get(helper.phone)?.name || 'Unknown';
            record(operator, `looked up the number of ${name}, for the alert`, describeSubject(alert));
            return { phone: helper.phone };
        },

        'add-note'(alert, operator, { text }) {
            const clean = cleanText(text, 1000);
            if (!clean) throw new Refusal('The note is empty');
            note(alert, operator, 'note', { text: clean });
            record(operator, 'added a note to the alert', describeSubject(alert));
            return {};
        },

        'end-alert'(alert, operator, { why, text }) {
            needActive(alert);
            const clean = cleanText(text, 1000);
            if (!END_REASONS.includes(why)) throw new Refusal('Choose a reason');
            if (why === 'other' && !clean) throw new Refusal('Write down the reason');
            alert.endedBy = TEAM; // the caller is asked whether that is right, and can reopen the alert
            alert.handledBy = null;
            endAlert(alert, { reason: 'team', why, by: nameOperator(operator), text: clean });
            record(operator, 'ended the alert', describeSubject(alert));
            updateSender(alert);
            pushToCaller(alert, {
                title: `✅ ${TEAM} ended your alert`, body: `Still need help? Open ${APP_NAME} to tell everyone.`
            });
            return {};
        }
    };
    const note = (alert, operator, type, details = {}) => (
        alert.timeline.push({ type, at: Date.now(), by: nameOperator(operator), ...details })
    );
    const describeSubject = (alert) => ({ alertId: alert.alertId, subject: alert.senderName });

    function act(socket, action, data, ack) {
        const answer = (result) => { if (typeof ack === 'function') ack(result); };
        const about = { action, sos: serverLog.describeId(data?.alertId), operator: describeOperator(socket.data.phone) };
        try {
            if (!getSession(socket.data.token)) throw new Refusal('Please log in again');
            const alert = alerts.get(data?.alertId);
            if (!alert) throw new Refusal('Alert not found');
            const result = ACTIONS[action](alert, socket.data.phone, data);
            serverLog.info('🖥️ center action', { ...about, count: result.count });
            answer({ success: true, ...result });
            sendDetails(socket);
        } catch (error) {
            if (error instanceof Refusal) serverLog.warn('🖥️ center action refused', about);
            else serverLog.error('Center action failed', error, about);
            answer({ success: false, error: error instanceof Refusal ? error.message : 'Something went wrong. Please try again.' });
        }
    }

    // ---- Live connection ----

    const center = io.of('/center');
    center.use((socket, next) => {
        const token = socket.handshake.auth?.token;
        const session = getSession(token);
        if (!session) {
            serverLog.warn('🖥️ center connection refused', { why: 'not logged in' });
            return next(new Error('unauthorized'));
        }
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
        const operator = describeOperator(socket.data.phone);
        serverLog.info('🖥️ center connected', { operator });
        socket.on('disconnect', why => serverLog.info('🖥️ center disconnected', { operator, why }));
        socket.emit('me', { phone: socket.data.phone });
        send(socket, 'overview', describeOverview());
        Object.keys(ACTIONS).forEach(action => socket.on(action, (data, ack) => act(socket, action, data, ack)));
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
            serverLog.error('Center update failed', error); // the phone app must go on
        }
    }, UPDATE_EVERY).unref();
}

module.exports = createCenter;
