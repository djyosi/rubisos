const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const log = require('./services/log');

// Services
const GeoService = require('./services/geolocation');
const NotificationService = require('./services/notifications');
const ALERT_TYPES = require('../client/alert-types');
const { currentType, typesOf } = require('./services/types');
const APP_NAME = require('../client/app-name');
const { serveNamed, protectPages } = require('./services/pages');
const { deleteAccount, findReasonToStay } = require('./services/delete-account');
const { createStorage } = require('./services/storage');
const push = require('./services/push');
const applePush = require('./services/apple-push');
const { createClientLog } = require('./services/client-log');
const { isAvailable, isPaused, isBlocked, isUnderage, mayHelp } = require('./services/availability');
const { createModeration, areApart } = require('./services/moderation');
const { isTimeZone, sleepOf, isAsleep, canWake } = require('./services/sleep');
const { checkArrival, NEARBY_KM } = require('./services/arrival');
const { findAddress } = require('./services/geocoding');
const { createAuth, isValidPhone, readToken, saveLogin, forgetLogin, readSavedLogin } = require('./services/auth');
const { createWhatsApp, createReference, mayBeSamePhone } = require('./services/whatsapp');

// Routes
const crypto = require('crypto');
const fs = require('fs');
const createAccountRoutes = require('./routes/account');
const createCenter = require('./center');
const { createTestMode } = require('./center-test-mode');
const { createDemoGate } = require('./demo/gate');

const { describeId } = log;
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

app.set('trust proxy', 1); // the hosting provider's proxy adds the caller's address

// Middleware
app.use(protectPages);
app.use(cors());
const SLOW_MS = 2000;
app.use('/api', (req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
        const ms = Date.now() - startedAt;
        // Everyone who is not logged in yet gets this answer
        const isFirstVisit = req.originalUrl === '/api/auth/resume' && !readToken(req) && !readSavedLogin(req);
        if ((res.statusCode < 400 && ms < SLOW_MS) || isFirstVisit) return;
        const fields = { request: `${req.method} ${req.originalUrl.split('?')[0]}`, status: res.statusCode, ms, user: req.session && describeWho(req.session.phone) };
        log.warn(res.statusCode < 400 ? '🐢 slow request' : '🌐 request failed', fields);
    });
    next();
});
// Before the JSON parser: the signature is about the exact bytes that were sent
const whatsapp = createWhatsApp();
app.use('/api/whatsapp/webhook', whatsapp.createWebhook(message => answerLogin(message)));
app.use(express.json({ limit: '10mb' }));
// Apple's reviewer: before everything that knows real people
const demo = createDemoGate({ readToken });
app.use(demo.middleware);
server.on('upgrade', demo.upgrade);
app.use(serveNamed(path.join(__dirname, '../client')));
app.use(express.static(path.join(__dirname, '../client')));
app.use('/leaflet', express.static(path.join(__dirname, 'node_modules/leaflet/dist')));

const inMemoryUsers = new Map();
const inMemoryAlerts = new Map();
const sessions = new Map();

// For the log: the account, or for a phone without one a name that only lasts until the server restarts
// Seven characters: six digits would be hidden as if they were a login code.
const WHO_KEY = crypto.randomBytes(16);
function describeWho(phone) {
    const user = inMemoryUsers.get(phone);
    return user ? describeId(user.id) : `new-${crypto.createHmac('sha256', WHO_KEY).update(String(phone)).digest('hex').slice(0, 7)}`;
}

const settings = new Map(); // 'pushKeys' -> the key pair for push messages

const testMode = createTestMode({ settings, users: inMemoryUsers });

const reports = new Map(); // what users say about each other
const blockedNumbers = new Map(); // blocked people who deleted their account, see services/moderation.js
const centerSessions = new Map(); // logins of the emergency center's operators
const centerLog = new Map(); // who logged in there, and who opened which alert

const storage = createStorage({
    users: inMemoryUsers, alerts: inMemoryAlerts, sessions, settings, centerSessions, centerLog, reports, blockedNumbers
}, {
    onLoad(kind, value) {
        if (kind === 'users') Object.assign(value, { isOnline: false, socketId: null });
        if (kind === 'alerts') {
            // Alerts from before there was a limit
            value.helpersWanted = value.helpersWanted || ENOUGH_HELPERS;
            value.arrivalIsEnough = value.arrivalIsEnough ?? true;
            value.timeline = value.timeline || [];
            scheduleWidening(value);
            scheduleWaking(value);
            scheduleCheck(value);
        }
    }
});

const auth = createAuth({
    sendSMS: (phone, message) => NotificationService.sendSMS(phone, message),
    maxCodesPerIp: Number(process.env.AUTH_CODES_PER_IP) || undefined,
    sessions
});

// Changes with every version of the app, so that apps left open can tell they are outdated
const APP_VERSION = process.env.APP_VERSION || readVersion();
function readVersion() {
    const folder = path.join(__dirname, '../client');
    const hash = crypto.createHash('sha256');
    fs.readdirSync(folder).filter(name => /\.(html|js|css)$/.test(name)).sort()
        .forEach(name => hash.update(fs.readFileSync(path.join(folder, name))));
    return hash.digest('hex').slice(0, 12);
}

// ============ API ENDPOINTS ============


// Also drops what a database cannot store: NUL and halves of characters
const cleanText = (value, maxLength) => (
    typeof value === 'string' ? value.replaceAll('\0', '').trim().slice(0, maxLength).toWellFormed() : ''
);

// Returns only valid coordinates, or null
function cleanLocation(location) {
    const { lat, lng, accuracy } = location || {};
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !GeoService.isValidCoordinates(lat, lng)) return null;
    return { lat, lng, ...(Number.isFinite(accuracy) && { accuracy }) };
}

function describeUser(user) {
    return {
        id: user.id,
        phone: user.phone,
        name: user.name,
        dateOfBirth: user.dateOfBirth,
        homeAddress: user.homeAddress,
        bloodType: user.bloodType,
        email: user.email || '',
        medicalNotes: user.medicalNotes || '',
        emergencyContact: user.emergencyContact || { name: '', phone: '' },
        canReceiveAlerts: isAvailable(user),
        isAdult: user.isAdult ?? null, // null: not answered yet
        isUnderage: isUnderage(user),
        mayHelp: mayHelp(user),
        isBlocked: isBlocked(user),
        apart: (user.apart || []).map(moderation.findById).filter(Boolean).map(({ id, name }) => ({ id, name })),
        pausedUntil: isPaused(user) ? user.pausedUntil : null,
        sleep: sleepOf(user),
        pushEnabled: user.pushEnabled !== false,
        alertTypes: typesOf(user),
        shareMedical: Boolean(user.shareMedical),
        age: user.dateOfBirth ? Math.floor((new Date() - user.dateOfBirth) / 31536000000) : null
    };
}

// An SOS goes to people within NEAR_KM first, and up to WIDE_KM if nobody says they are coming
const NEAR_KM = 1;
const WIDE_KM = 3;
// A helper who stays with the caller this long has arrived, also without saying so
const ARRIVED_AFTER_MS = (Number(process.env.ARRIVED_AFTER_SECONDS) || 10) * 1000;
const WIDEN_AFTER_MS = (Number(process.env.WIDEN_AFTER_SECONDS) || 60) * 1000;
const ENOUGH_HELPERS = 3;
// People in their sleep time are woken only when nobody else comes: the closest few, then a few more every minute
const WAKE_AT_ONCE = 5;
const WOKEN_RECENTLY_MS = 12 * 60 * 60 * 1000; // others go first
// The server may have been off for hours. What it should have done long ago must not ring phones now.
const TOO_LATE_MS = (Number(process.env.TOO_LATE_SECONDS) || 30 * 60) * 1000;
const isTooLate = (due) => Date.now() - due > TOO_LATE_MS;
// An alert never ends by itself. After this time its sender is asked whether they still need help,
const CHECK_AFTER_MS = (Number(process.env.CHECK_AFTER_SECONDS) || 60 * 60) * 1000;
// and without an answer the helpers are told.
const ANSWER_WITHIN_MS = (Number(process.env.ANSWER_WITHIN_SECONDS) || 5 * 60) * 1000;

// The text of a push message to helpers
function describeNeed(alert, distance) {
    const { label, warning } = ALERT_TYPES[alert.type];
    return [`${alert.senderName} needs help: ${label}.`, warning, distance, alert.streetAddress, noteAge(alert.location)]
        .filter(Boolean).join(' ');
}

// An SOS never waits long for GPS, so it can go out with an older position until the right one is found
const OLD_POSITION_SECONDS = 30;
const MOVED_KM = 0.05; // less than this is no news for helpers
const MOVED_FAR_KM = 0.1; // the caller went somewhere else, so the directions have to follow
const GOOD_ACCURACY = 50; // metres
const TELL_MOVED_EVERY = 2 * 60 * 1000; // ms between push messages about a caller who keeps moving
const livePositions = new WeakMap(); // alert -> where its caller is now; not kept in the database

function createLocation({ lat, lng }, ageSeconds = 0) {
    return {
        lat,
        lng,
        address: `${lat.toFixed(5)}, ${lng.toFixed(5)}`,
        ...(ageSeconds > OLD_POSITION_SECONDS && { oldSince: Date.now() - ageSeconds * 1000 })
    };
}

// The warning about an older position, or '' when it is right
function noteAge({ oldSince }) {
    if (!oldSince) return '';
    const minutes = Math.max(1, Math.round((Date.now() - oldSince) / 60000));
    const age = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h`;
    return `⚠️ This position is from ${age} ago and may be wrong.`;
}

// The street address follows once it is found: an SOS never waits for it
function lookUpAddress(alert) {
    const { location } = alert;
    findAddress(location).then(found => {
        if (!found || alert.location !== location) return; // corrected in the meantime
        location.address = found;
        alert.streetAddress = found;
        notifyHelpers(alert, 'alert-address', { alertId: alert.alertId, address: found });
        if (!needsHelpers(alert)) return;
        // Their phones rang a moment ago, or will once they have a connection: this only completes the message
        findUndecided(alert).forEach(phone => push.pushTo(inMemoryUsers.get(phone), {
            title: '🆘 SOS alert', body: describeNeed(alert), alertId: alert.alertId, isSilent: true, isUpdate: true
        }));
    });
}

// Alerts those close by, or everyone in the wider area when there are too few to wait for.
// Sleeping people are left alone for a minute, or woken at once when nobody is awake.
function alertNearest(alert) {
    alertHelpers(alert, alert.radiusKm || NEAR_KM);
    if (alert.recipients.length < ENOUGH_HELPERS) alertHelpers(alert, WIDE_KM);
    if (alert.radiusKm >= WIDE_KM) startWaking(alert, alert.recipients.length === 0);
    else scheduleWidening(alert);
}

// The right position of an alert that went out with an older one, or whose caller moved
function correctLocation(alert, position) {
    const isCorrection = Boolean(alert.location.oldSince);
    const { km } = GeoService.describeTrip(position, alert.location);
    alert.location = createLocation(position);
    alert.streetAddress = null;
    livePositions.set(alert, { ...position, at: Date.now() });
    if (isCorrection) record(alert, 'located');

    const message = `${alert.senderName} ${isCorrection ? 'is somewhere else than we told you' : 'has moved'}. Open the directions again.`;
    const sendsPush = isCorrection || Date.now() - (alert.toldMovedAt || 0) > TELL_MOVED_EVERY;
    if (sendsPush) alert.toldMovedAt = Date.now();
    alert.responders.forEach(responder => {
        const helper = inMemoryUsers.get(responder.phone);
        if (!helper) return;
        const trip = GeoService.describeTrip(helper.currentLocation, alert.location);
        Object.assign(responder, { distance: trip.km, eta: trip.eta.minutes });
        const hasMoved = km > MOVED_KM;
        emitTo(responder.phone, 'journey-moved', { journey: describeJourney(alert, helper), message: hasMoved ? message : '' });
        if (hasMoved && sendsPush) push.pushTo(helper, { title: '📍 New position', body: message, alertId: alert.alertId });
    });
    findUndecided(alert).forEach(phone => {
        const helper = inMemoryUsers.get(phone);
        if (helper) emitTo(phone, 'alert-moved', describeRequest(alert, helper));
    });
    if (needsHelpers(alert)) alertNearest(alert); // other people may be near the right place
    updateSender(alert);
    lookUpAddress(alert);
}

// Keeps what happened to an alert and when, for the emergency center and for statistics
// person: whom it is about, by account id. Names and texts stay out of the log.
function record(alert, type, details = {}, person = undefined) {
    alert.timeline.push({ type, at: Date.now(), ...details });
    const { count, distance, why, by } = details;
    log.info(`🚨 SOS ${type}`, {
        sos: describeId(alert.alertId), user: person && describeId(person), count, distance, why,
        by: ['location', 'caller'].includes(by) ? by : undefined // otherwise the name of an operator
    });
}

// Someone in an emergency is not asked to help others: a siren could give them away. An SOS that its sender
// seems to have forgotten does not count.
const needsHelp = (phone) => Array.from(inMemoryAlerts.values())
    .some(a => a.status === 'active' && a.senderPhone === phone && !a.isUnanswered);

// One of them reported the other, and asked not to meet again
function isApartFromSender(alert, user) {
    const sender = inMemoryUsers.get(alert.senderPhone);
    return Boolean(sender) && areApart(sender, user);
}

// Why an SOS cannot go to this person now, or null. Says nothing about how far they are, or whether they sleep.
function findProblem(alert, user) {
    if (user.phone === alert.senderPhone || alert.recipients.some(r => r.phone === user.phone)) return 'asked';
    if (needsHelp(user.phone)) return 'needsHelp';
    if (isBlocked(user)) return 'blocked';
    if (!mayHelp(user)) return 'notAdult';
    if (isApartFromSender(alert, user)) return 'apart';
    if (!user.isOnline && !push.canPush(user)) return 'offline';
    if (!isAvailable(user)) return isPaused(user) ? 'paused' : 'switchedOff';
    if (alert.testers && !alert.testers.includes(user.phone)) return 'notTester';
    if (!typesOf(user).includes(currentType(alert.type))) return 'otherTypes';
    return null;
}
const canAsk = (alert, user) => findProblem(alert, user) === null;

function askHelper(alert, user, { isQuiet = false, isWoken = false } = {}) {
    const { km, distance } = GeoService.describeTrip(user.currentLocation, alert.location);
    emitTo(user.phone, 'incoming-alert', { ...describeRequest(alert, user), isQuiet });
    // Also when the app seems open: a phone that was just locked still looks connected
    const need = describeNeed(alert, km === null ? 'Tap for the location.' : `${distance} away.`);
    push.pushTo(user, {
        title: '🆘 SOS alert',
        body: isWoken ? `Sorry to wake you: nobody else is coming yet. ${need}` : need,
        alertId: alert.alertId,
        isSilent: isQuiet
    });
    alert.recipients.push({
        userId: user.id,
        phone: user.phone,
        notifiedAt: new Date(),
        notificationMethod: user.socketId ? 'socket' : 'push',
        ...(isWoken && { isWoken })
    });
    alert.totalNotified = alert.recipients.length;
    log.info('🙋 helper asked', {
        sos: describeId(alert.alertId), user: describeId(user.id), appOpen: Boolean(user.socketId),
        devices: push.canPush(user) ? user.pushDevices.length : 0, woken: isWoken || undefined, quiet: isQuiet || undefined
    });
}

// Alerts everyone within this distance who is awake and was not alerted before. Returns how many that was.
// The distance never shrinks: the emergency center may have made it larger.
function alertHelpers(alert, wantedKm, { isQuiet = false } = {}) {
    const radiusKm = Math.max(wantedKm, alert.radiusKm || 0);
    alert.radiusKm = radiusKm;
    const before = alert.recipients.length;
    const sos = describeId(alert.alertId);
    const skipped = {}; // why others were not asked -> how many
    const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };

    inMemoryUsers.forEach(user => {
        const problem = findProblem(alert, user);
        if (problem === 'asked') return;
        if (problem) return skip(problem);
        if (isAsleep(user)) return skip('asleep');
        // Helpers whose location is unknown may be close, so they are included in the wider group
        const { km } = GeoService.describeTrip(user.currentLocation, alert.location);
        if (km === null ? radiusKm < WIDE_KM : km > radiusKm) return skip(km === null ? 'noLocation' : 'tooFar');
        askHelper(alert, user, { isQuiet });
    });
    log.info('🚨 SOS search for helpers', { sos, radiusKm, asked: alert.recipients.length - before, ...skipped });
    return alert.recipients.length - before;
}

// Starts asking people in their sleep time: now, or in a minute if nobody comes. Returns how many were woken now.
function startWaking(alert, isNow) {
    alert.wakeUntil = alert.wakeUntil || 1; // how many have to be coming before sleeping people are left alone
    if (isNow) return wakeMore(alert);
    if (alert.wakeAt > Date.now()) return 0; // already planned
    alert.wakeAt = Date.now() + WIDEN_AFTER_MS;
    log.info('🌙 waking sleeping helpers is planned', { sos: describeId(alert.alertId), inSeconds: WIDEN_AFTER_MS / 1000 });
    scheduleWaking(alert);
    return 0;
}

function wakeMore(alert) {
    alert.wakeAt = null;
    if (!needsHelpers(alert) || alert.responders.length >= alert.wakeUntil) return 0;
    const wasWoken = (user) => Date.now() - (user.wokenAt || 0) < WOKEN_RECENTLY_MS;
    const closest = Array.from(inMemoryUsers.values())
        .filter(user => canAsk(alert, user) && isAsleep(user) && canWake(user))
        .map(user => ({ user, km: GeoService.describeTrip(user.currentLocation, alert.location).km ?? WIDE_KM }))
        .filter(({ km }) => km <= WIDE_KM)
        .sort((a, b) => wasWoken(a.user) - wasWoken(b.user) || a.km - b.km)
        .slice(0, WAKE_AT_ONCE);
    if (closest.length === 0) return 0;

    closest.forEach(({ user }) => {
        askHelper(alert, user, { isWoken: true });
        user.wokenAt = Date.now();
    });
    record(alert, 'woken', { count: closest.length });
    alert.wakeAt = Date.now() + WIDEN_AFTER_MS;
    scheduleWaking(alert);
    return closest.length;
}

// Also after a restart
function scheduleWaking(alert) {
    const { alertId, wakeAt } = alert;
    if (alert.status !== 'active' || !wakeAt || isTooLate(wakeAt)) return;
    setTimeout(() => {
        const current = inMemoryAlerts.get(alertId);
        if (current.wakeAt !== wakeAt) return; // something else happened meanwhile
        const helpersNotified = wakeMore(current);
        if (helpersNotified === 0) return;
        emitTo(current.senderPhone, 'alert-widened', { alertId, helpersNotified });
        updateSender(current);
    }, Math.max(wakeAt - Date.now(), 3000)).unref();
}

// Also after a restart, when part of the waiting time has passed
function scheduleWidening(alert) {
    const due = alert.createdAt.getTime() + WIDEN_AFTER_MS;
    if (alert.status !== 'active' || alert.radiusKm >= WIDE_KM || isTooLate(due)) return;
    // At least a few seconds, so that helpers can reconnect after a restart
    const wait = Math.max(due - Date.now(), 3000);
    setTimeout(() => widenAlert(inMemoryAlerts.get(alert.alertId)), wait).unref();
}

// Where the caller is now, for the people helping them and nobody else
function describeCaller(alert) {
    const { lat, lng, accuracy, at } = livePositions.get(alert)
        || { ...alert.location, at: alert.location.oldSince || alert.createdAt.getTime() };
    return { lat, lng, accuracy, secondsAgo: Math.max(0, Math.round((Date.now() - at) / 1000)) };
}

function followCaller(caller) {
    const alert = Array.from(inMemoryAlerts.values())
        .filter(a => a.status === 'active' && a.senderPhone === caller.phone)
        .pop();
    if (!alert) return;
    const position = cleanLocation(caller.currentLocation);
    livePositions.set(alert, { ...position, at: Date.now() });

    const { km } = GeoService.describeTrip(position, alert.location);
    const isGood = position.accuracy === undefined || position.accuracy <= GOOD_ACCURACY;
    if (alert.location.oldSince || (isGood && km > MOVED_FAR_KM)) correctLocation(alert, position);
    alert.responders.forEach(({ phone }) => {
        emitTo(phone, 'caller-position', { alertId: alert.alertId, caller: describeCaller(alert) });
    });
}

// What the caller agreed to share with people who are coming, or null
function describeMedical(alert) {
    const caller = inMemoryUsers.get(alert.senderPhone);
    if (!caller?.shareMedical) return null;
    const { bloodType = '', medicalNotes: notes = '', emergencyContact } = caller;
    const contact = emergencyContact?.phone ? emergencyContact : null;
    return bloodType || notes || contact ? { bloodType, notes, contact } : null;
}

// Nobody close by is coming: ask people further away
function widenAlert(alert) {
    if (alert.status !== 'active' || alert.responders.length > 0 || alert.radiusKm >= WIDE_KM) return;
    const added = alertHelpers(alert, WIDE_KM);
    record(alert, 'widened', { count: added });
    const helpersNotified = added + startWaking(alert, true);
    emitTo(alert.senderPhone, 'alert-widened', { alertId: alert.alertId, helpersNotified });
    updateSender(alert);
}

// Other people within the distance alerts can reach, who would get one
function findNearby(user) {
    if (!user.currentLocation) return [];
    return Array.from(inMemoryUsers.values()).filter(other => {
        const isReachable = other.isOnline || push.canPush(other);
        if (other === user || !isReachable || !isAvailable(other)) return false;
        const { km } = GeoService.describeTrip(other.currentLocation, user.currentLocation);
        return km !== null && km <= WIDE_KM;
    });
}

// Those who may not be woken cannot help now
function countNearby(user) {
    const sleeping = findNearby(user).filter(other => isAsleep(other));
    return { nearbyCount: findNearby(user).length - sleeping.length, asleepCount: sleeping.filter(canWake).length };
}

// The numbers on the home screen
function describeStats(user) {
    const alerts = Array.from(inMemoryAlerts.values());
    const nearby = findNearby(user);
    return {
        ...countNearby(user),
        // How far, for the picture around the SOS button, but not who or where
        nearbyKm: nearby.map(other => GeoService.describeTrip(other.currentLocation, user.currentLocation).km)
            .sort((a, b) => a - b).slice(0, 30).map(km => Number(km.toFixed(1))),
        activeAlerts: alerts.filter(a => a.status === 'active' && canSeeAlert(a, user)).length,
        helped: alerts.filter(a => a.responders.some(r => r.phone === user.phone && r.status === 'arrived')).length
    };
}

// Whether more people may still join
function needsHelpers(alert) {
    const isEnough = alert.responders.length >= alert.helpersWanted
        || (alert.arrivalIsEnough && alert.responders.some(r => r.status === 'arrived'));
    return alert.status === 'active' && !isEnough;
}

// Sends an event to one user, on every phone where their app is open
const roomOf = (phone) => `user:${phone}`;
function emitTo(phone, event, payload) {
    io.to(roomOf(phone)).emit(event, payload);
}

// Whether an alerted person still wants to hear about it
const wantsNews = (phone) => inMemoryUsers.has(phone) && isAvailable(inMemoryUsers.get(phone));

// People who were alerted and have not said whether they come. Those who can't help are not bothered again.
function findUndecided(alert) {
    return [...new Set(alert.recipients.filter(r => !r.declinedAt).map(r => r.phone))]
        .filter(phone => wantsNews(phone) && !alert.withdrawn.includes(phone) && !alert.responders.some(r => r.phone === phone));
}

// Once enough people are helping, the others can put their phones away
function announceEnough(alert) {
    if (alert.status !== 'active' || needsHelpers(alert)) return;
    const message = 'Enough people are helping, thank you';
    findUndecided(alert).forEach(phone => {
        emitTo(phone, 'alert-enough', { alertId: alert.alertId, message });
        if (alert.toldEnough) return; // one push message about it is plenty
        push.pushTo(inMemoryUsers.get(phone), {
            title: '✅ Help is there', body: `${message}.`, alertId: alert.alertId, isSilent: true
        });
    });
    alert.toldEnough = true;
}

// Asks everyone in the wider area, also those who were asked before. Returns how many were asked.
// Nobody is woken twice for the same alert. isQuiet: nobody's phone makes a sound, and nobody is woken.
function askEveryone(alert, radiusKm = WIDE_KM, { isQuiet = false } = {}) {
    const undecided = findUndecided(alert).filter(phone => !needsHelp(phone)).map(phone => inMemoryUsers.get(phone));
    undecided.forEach(helper => {
        const isSilent = isQuiet || isAsleep(helper);
        emitTo(helper.phone, 'incoming-alert', { ...describeRequest(alert, helper), isQuiet: isSilent });
        push.pushTo(helper, { title: '🆘 Help is still needed', body: describeNeed(alert), alertId: alert.alertId, isSilent });
    });
    alert.toldEnough = false;
    log.info('🚨 SOS asked again', { sos: describeId(alert.alertId), count: undecided.length });
    const added = alertHelpers(alert, radiusKm, { isQuiet });
    if (isQuiet) return undecided.length + added;
    const isAnyoneAwake = added > 0 || undecided.some(helper => !isAsleep(helper));
    return undecided.length + added + startWaking(alert, !isAnyoneAwake);
}

function askForMore(alert, radiusKm) {
    alert.helpersWanted = alert.responders.length + ENOUGH_HELPERS;
    alert.arrivalIsEnough = false;
    alert.wakeUntil = alert.responders.length + 1;
    return askEveryone(alert, radiusKm);
}

// What the sender sees about their own alert, and the question we have for them:
// 'arrived' (are you safe now?), 'still' (do you still need help?), 'ended' (a helper ended it) or null
function describeOwnAlert(alert) {
    let question = null;
    if (alert.endedBy) question = 'ended';
    else if (alert.isAsking || alert.isUnanswered) question = 'still';
    else if (alert.arrivalIsEnough && alert.responders.some(r => r.status === 'arrived')) question = 'arrived';
    return {
        alertId: alert.alertId,
        responders: alert.responders.map(describeResponder),
        question,
        endedBy: alert.endedBy || null,
        // Also when the one who is coming takes too long, and people further away do not know yet
        canAskMore: !needsHelpers(alert) || (alert.responders.length > 0 && alert.radiusKm < WIDE_KM),
        helpersNotified: alert.recipients.length,
        isWidened: alert.radiusKm >= WIDE_KM,
        isTest: Boolean(alert.testers),
        hasOldLocation: Boolean(alert.location.oldSince),
        isQuiet: Boolean(ALERT_TYPES[alert.type].isQuiet),
        description: alert.description
    };
}

// Also when the app is closed. Where a noise could give the caller away, it comes without a sound.
function pushToCaller(alert, { isSilent = false, ...message }) {
    const caller = inMemoryUsers.get(alert.senderPhone);
    push.pushTo(caller, { ...message, alertId: alert.alertId, isSilent: isSilent || Boolean(ALERT_TYPES[alert.type].isQuiet) });
}

const updateSender = (alert) => emitTo(alert.senderPhone, 'alert-state', describeOwnAlert(alert));

// The alert goes on, and its sender is asked again later
function keepGoing(alert) {
    alert.expiresAt = new Date(Date.now() + CHECK_AFTER_MS);
    alert.isAsking = false;
    alert.askedCallerAt = null;
    scheduleCheck(alert);
}

const answerDue = (alert) => (alert.askedCallerAt || alert.expiresAt.getTime()) + ANSWER_WITHIN_MS;

function scheduleCheck(alert) {
    if (alert.status !== 'active') return;
    const { alertId, isAsking = false } = alert;
    const expiresAt = alert.expiresAt.getTime();
    // From when they were really asked, which can be late after a restart
    const due = isAsking ? answerDue(alert) : expiresAt;
    const lateMs = Date.now() - due;
    if (lateMs > 60000) log.warn('🚨 SOS check is late, the server was not running', { sos: describeId(alertId), minutes: Math.round(lateMs / 60000) });
    setTimeout(() => {
        const current = inMemoryAlerts.get(alertId);
        // Something else may have happened meanwhile, with a check of its own
        const isSame = current.expiresAt.getTime() === expiresAt && Boolean(current.isAsking) === isAsking;
        if (current.status === 'active' && isSame) checkSender(current);
    }, Math.max(due - Date.now(), 3000)).unref(); // people reconnect first after a restart
}

function checkSender(alert) {
    if (!alert.isAsking) {
        alert.isAsking = true;
        alert.askedCallerAt = Date.now();
        alert.isAskedLate = isTooLate(alert.expiresAt.getTime());
        record(alert, 'asked');
        updateSender(alert);
        pushToCaller(alert, {
            title: '❓ Do you still need help?', body: `Open ${APP_NAME} and tell us how you are.`,
            isSilent: Boolean(alert.isUnanswered) // once with a sound, not every hour of the night
        });
        scheduleCheck(alert);
        return;
    }

    // Silence can be a bad sign. The helpers are told once; the question stays on the sender's screen.
    if (!alert.isUnanswered) {
        alert.isUnanswered = true;
        record(alert, 'unanswered');
        const message = `${alert.senderName} has not answered. Please check on them, or call emergency services.`;
        alert.responders.forEach(({ phone }) => {
            emitTo(phone, 'alert-unanswered', { alertId: alert.alertId, message });
            push.pushTo(inMemoryUsers.get(phone), { title: '⚠️ No answer', body: message, alertId: alert.alertId });
        });
        if (alert.responders.length === 0) {
            alert.wakeUntil = 1;
            askEveryone(alert, WIDE_KM, { isQuiet: alert.isAskedLate || isTooLate(answerDue(alert)) });
        }
    }
    keepGoing(alert);
}

// What someone who was coming, or is there, has to know when the alert is over
function describeEnd(alert, helper) {
    const { reason, helperName, why } = alert.end;
    const name = alert.senderName;
    // Someone may be forced to say that all is well
    const isDangerous = Boolean(ALERT_TYPES[alert.type].warning) && reason !== 'ended';
    const title = {
        safe: isDangerous ? `${name} says they are safe` : `${name} is safe`,
        'false-alarm': isDangerous ? `${name} says it was a false alarm` : 'It was a false alarm',
        ended: `${helperName} is with ${name} and ended the alert`,
        team: {
            safe: `The ${APP_NAME} team says ${name} is safe`,
            'emergency-services': `The emergency services are helping ${name}`,
            'false-alarm': `The ${APP_NAME} team says it was a false alarm`,
            other: `The ${APP_NAME} team ended the alert of ${name}`
        }[why]
    }[reason];
    const advice = isDangerous ? 'If something feels wrong, call them or the police. ' : '';
    return {
        alertId: alert.alertId,
        title,
        message: `${advice}${helper.status === 'coming' ? 'You can turn back. ' : ''}Thank you for helping!`,
        ...(isDangerous && { senderPhone: alert.senderPhone })
    };
}

// The latest ended alert this helper has not confirmed knowing about
function findUnreadEnd(phone) {
    const alert = Array.from(inMemoryAlerts.values())
        .filter(a => a.end && a.responders.some(r => r.phone === phone && !r.knowsEnd))
        .pop();
    return alert ? describeEnd(alert, alert.responders.find(r => r.phone === phone)) : null;
}

// Shows the sender which helpers know that the alert is over
function describeWhoKnows(alert) {
    return {
        alertId: alert.alertId,
        reason: alert.end.reason === 'team' ? 'ended' : alert.end.reason,
        helpers: alert.responders.map(({ name, phone, knowsEnd }) => ({ name, phone, knowsEnd: Boolean(knowsEnd) }))
    };
}

// Only about the latest alert, until the sender closes it
function findWhoKnows(phone) {
    const alert = Array.from(inMemoryAlerts.values()).filter(a => a.senderPhone === phone).pop();
    const isShown = alert?.end && !alert.endedBy && !alert.end.isClosed && alert.responders.length > 0;
    return isShown ? describeWhoKnows(alert) : null;
}

// end: { reason: 'safe', 'false-alarm', 'ended' or 'team' }, with helperName and helperPhone of the helper who
// ended it, or with why, by and text from the emergency center
function endAlert(alert, end) {
    alert.status = end.reason === 'false-alarm' ? 'cancelled' : 'resolved';
    alert.isAsking = false;
    alert.isUnanswered = false;
    alert.end = end;
    if (end.reason === 'ended') record(alert, 'ended-by-helper', { name: end.helperName }, inMemoryUsers.get(end.helperPhone)?.id);
    else if (end.reason === 'team') record(alert, 'ended-by-team', { by: end.by, why: end.why, text: end.text });
    else record(alert, end.reason);

    alert.responders.forEach(helper => {
        helper.knowsEnd = helper.phone === end.helperPhone;
        if (helper.knowsEnd) return;
        const news = describeEnd(alert, helper);
        emitTo(helper.phone, 'alert-over', news);
        push.pushTo(inMemoryUsers.get(helper.phone), { title: `✅ ${news.title}`, body: news.message, alertId: alert.alertId });
    });
    // The others never said they would come, so this only takes the place of the SOS on their screen
    new Set(alert.recipients.map(r => r.phone)).forEach(phone => {
        if (alert.responders.some(r => r.phone === phone)) return;
        emitTo(phone, 'alert-cancelled', { alertId: alert.alertId });
        if (!wantsNews(phone)) return;
        push.pushTo(inMemoryUsers.get(phone), {
            title: 'The alert is over', body: `${alert.senderName} no longer needs help.`, alertId: alert.alertId, isSilent: true
        });
    });
}

// Alerts are visible to the sender, to everyone alerted, and to users within the distance it has reached
function canSeeAlert(alert, user) {
    if (!user) return false;
    if (alert.senderPhone === user.phone) return true;
    if (alert.responders.some(r => r.phone === user.phone)) return true;
    if (!mayHelp(user) || isApartFromSender(alert, user)) return false;
    if (alert.recipients.some(r => r.phone === user.phone)) return true;
    if (alert.testers && !alert.testers.includes(user.phone)) return false;
    const { km } = GeoService.describeTrip(user.currentLocation, alert.location);
    return km !== null && km <= alert.radiusKm;
}

// Sends an event to everyone who was alerted, not only those who answered
function notifyHelpers(alert, event, payload) {
    const phones = new Set([...alert.recipients, ...alert.responders].map(p => p.phone));
    phones.forEach(phone => { if (canSeeAlert(alert, inMemoryUsers.get(phone))) emitTo(phone, event, payload); });
}

// This person no longer helps with the alert. Tells the caller, and asks others when nobody is left.
function removeResponder(alert, responder, type, news) {
    const { alertId } = alert;
    alert.responders = alert.responders.filter(r => r !== responder);
    alert.withdrawn.push(responder.phone);
    record(alert, type, { name: responder.name }, responder.userId);

    const remaining = alert.responders.length;
    // Time was lost, so ask everyone in the wider area now
    let added = 0;
    if (remaining === 0) {
        alert.wakeUntil = 1;
        added = alert.toldEnough ? askEveryone(alert) : alertHelpers(alert, WIDE_KM);
        if (!alert.toldEnough) added += startWaking(alert, added === 0);
    }
    const there = alert.responders.filter(r => r.status === 'arrived').map(r => r.name);
    const people = (count) => `${count} ${count === 1 ? 'helper' : 'helpers'}`;
    let message = `${news} `;
    if (there.length > 0) message += `${there.join(' and ')} ${there.length === 1 ? 'is' : 'are'} with you.`;
    else if (remaining > 0) message += `${people(remaining)} ${remaining === 1 ? 'is' : 'are'} still coming.`;
    else if (added > 0) message += `Nobody else is coming yet: ${added} more ${added === 1 ? 'helper' : 'helpers'} alerted.`;
    else message += 'Nobody else is coming yet. Call emergency services.';

    emitTo(alert.senderPhone, 'responder-withdrew', { alertId, responderPhone: responder.phone, message });
    pushToCaller(alert, { title: '⚠️ A helper can no longer come', body: message });
    updateSender(alert);
}

// Someone who was blocked, or whom the caller reported, is sent away without saying why
function dropHelper(alert, user) {
    const responder = alert.responders.find(r => r.phone === user.phone);
    if (!responder) return;
    removeResponder(alert, responder, 'removed', `${responder.name} no longer helps with your SOS.`);
    const news = { title: 'You are no longer needed here', message: 'Please do not go there. Thank you for your help.' };
    emitTo(user.phone, 'alert-over', { alertId: alert.alertId, ...news });
    push.pushTo(user, { title: news.title, body: news.message, alertId: alert.alertId });
}

const moderation = createModeration({
    users: inMemoryUsers, alerts: inMemoryAlerts, reports, blockedNumbers, settings, cleanText, dropHelper
});

// What the sender sees about someone who is helping
function describeResponder(responder) {
    return {
        responderName: responder.name,
        responderPhone: responder.phone,
        eta: responder.eta == null ? 'Unknown' : GeoService.formatDuration(responder.eta),
        distance: responder.distance == null ? 'Unknown' : GeoService.formatDistance(responder.distance),
        secondsAgo: Math.round((Date.now() - responder.updatedAt) / 1000),
        isArrivalSeen: Boolean(responder.isArrivalSeen),
        ...describeStage(responder)
    };
}

// 'arrived' only when the location, or the caller, confirms it. Until then the helper can be near, and can say
// that they are there.
function describeStage({ status, distance, saysArrivedAt }) {
    const isComing = status === 'coming';
    return { status, isNear: isComing && distance != null && distance <= NEARBY_KM, saysArrived: isComing && Boolean(saysArrivedAt) };
}

// Compares with where the caller's phone is now, unless it cannot tell exactly
function checkLocation(alert, helper) {
    const live = livePositions.get(alert);
    const isGood = live && (live.accuracy === undefined || live.accuracy <= GOOD_ACCURACY);
    return checkArrival(helper.currentLocation, isGood ? live : alert.location);
}

// by: 'location' or 'caller'
function confirmArrival(alert, responder, by) {
    responder.status = 'arrived';
    responder.arrivedAt = new Date();
    responder.isArrivalSeen = by === 'caller';
    record(alert, 'arrived', { name: responder.name, by }, responder.userId);

    emitTo(alert.senderPhone, 'responder-arrived', { alertId: alert.alertId, ...describeResponder(responder) });
    if (by !== 'caller') pushToCaller(alert, { title: `📍 ${responder.name} has arrived`, body: `Phone: ${responder.phone}` });
    const helper = inMemoryUsers.get(responder.phone);
    if (helper) emitTo(responder.phone, 'journey-moved', { journey: describeJourney(alert, helper), message: '' });
    announceEnough(alert);
    updateSender(alert);
}

// A helper says that they have arrived, and their location does not confirm it
function announceClaim(alert, responder) {
    const { distance } = describeResponder(responder);
    const where = distance === 'Unknown' ? 'We cannot see where they are' : `Their phone is ${distance} away`;
    record(alert, 'says-arrived', { name: responder.name, distance }, responder.userId);
    emitTo(alert.senderPhone, 'responder-says-arrived', { alertId: alert.alertId, ...describeResponder(responder) });
    pushToCaller(alert, { title: `❔ ${responder.name} says they have arrived`, body: `Not confirmed: ${where}. Phone: ${responder.phone}` });
}

// Someone who said that they have arrived is there once their location agrees. Someone who said nothing has to
// stay a moment, as they may be passing by. A neighbour was close from the start, so only they can tell.
function followArrival(alert, responder, helper) {
    const { isThere, isClose } = checkLocation(alert, helper);
    if (responder.saysArrivedAt && isThere) return confirmArrival(alert, responder, 'location');
    if (!isClose || responder.startedClose) {
        responder.closeSince = null;
        return;
    }
    if (responder.closeSince && Date.now() - responder.closeSince >= ARRIVED_AFTER_MS) return confirmArrival(alert, responder, 'location');
    responder.closeSince = responder.closeSince || Date.now();
}

// Tells the people this helper is on their way to how close they are now
function shareProgress(helper) {
    inMemoryAlerts.forEach(alert => {
        const responder = alert.status === 'active' && alert.responders.find(r => r.phone === helper.phone);
        if (!responder) return;

        const { km, eta } = GeoService.describeTrip(helper.currentLocation, alert.location);
        Object.assign(responder, { distance: km, eta: eta.minutes, location: helper.currentLocation, updatedAt: Date.now() });

        const isAlmostThere = responder.status === 'coming' && km <= NEARBY_KM && !responder.wasNear;
        if (isAlmostThere) responder.wasNear = true;
        emitTo(alert.senderPhone, 'responder-progress', { alertId: alert.alertId, isAlmostThere, ...describeResponder(responder) });
        if (isAlmostThere) {
            record(alert, 'nearby', { name: responder.name }, responder.userId);
            pushToCaller(alert, { title: `📍 ${responder.name} is nearby`, body: `${GeoService.formatDistance(km)} away from you.` });
            updateSender(alert);
        }
        if (responder.status === 'coming') followArrival(alert, responder, helper);
    });
}

// What a helper sees when asked to help
function describeRequest(alert, helper) {
    const trip = GeoService.describeTrip(helper.currentLocation, alert.location);
    return {
        alertId: alert.alertId,
        senderName: alert.senderName,
        location: { lat: alert.location.lat, lng: alert.location.lng },
        address: alert.location.address,
        locationNote: noteAge(alert.location),
        distance: trip.distance,
        eta: trip.eta.formatted,
        emergencyType: alert.type,
        description: alert.description,
        timestamp: alert.createdAt,
        priority: alert.priority
    };
}

// Everything someone on their way needs: whom they are helping, where, and how to get there
function describeJourney(alert, helper) {
    const { distance, eta } = GeoService.describeTrip(helper.currentLocation, alert.location);
    return {
        alertId: alert.alertId,
        senderName: alert.senderName,
        senderPhone: alert.senderPhone,
        emergencyType: alert.type,
        description: alert.description,
        ...describeStage(alert.responders.find(r => r.phone === helper.phone)),
        destination: alert.location,
        caller: describeCaller(alert),
        medical: describeMedical(alert),
        canRing: !ALERT_TYPES[alert.type].isQuiet,
        locationNote: noteAge(alert.location),
        eta,
        distance,
        ...GeoService.getNavigationUrls(alert.location.lat, alert.location.lng, alert.location.address)
    };
}

// The latest alert this user is on their way to
function findJourney(helper) {
    const alert = Array.from(inMemoryAlerts.values())
        .filter(a => a.status === 'active'
            && a.responders.some(r => r.phone === helper.phone))
        .pop();
    return alert ? describeJourney(alert, helper) : null;
}

// The latest alert still waiting for this helper's answer
function findPendingAlert(helper) {
    if (!isAvailable(helper) || needsHelp(helper.phone)) return undefined;
    return Array.from(inMemoryAlerts.values())
        .filter(a => needsHelpers(a)
            && a.recipients.some(r => r.phone === helper.phone && !r.declinedAt)
            && !a.responders.some(r => r.phone === helper.phone)
            && !a.withdrawn.includes(helper.phone))
        .pop();
}

// Phone numbers are shared only between the sender and the people responding
function describeAlert(alert, viewer) {
    const isSender = alert.senderPhone === viewer.phone;
    const trip = GeoService.describeTrip(viewer.currentLocation, alert.location);
    const isResponder = alert.responders.some(r => r.phone === viewer.phone);
    return {
        alertId: alert.alertId,
        type: alert.type,
        status: alert.status,
        needsHelpers: needsHelpers(alert),
        isMine: isSender,
        senderName: alert.senderName,
        ...((isSender || isResponder) && { senderPhone: alert.senderPhone }),
        location: alert.location,
        locationNote: noteAge(alert.location),
        distance: trip.distance,
        eta: trip.eta.formatted,
        description: alert.description,
        createdAt: alert.createdAt,
        responderCount: alert.responders.length,
        responders: alert.responders.map(r => ({
            name: r.name,
            eta: r.eta,
            status: r.status,
            ...(isSender && { phone: r.phone })
        }))
    };
}

// How people can get a login code: every way that is set up, unless LOGIN_METHODS names only some.
// Codes in the server log are for development, and only when there is no real way.
const wantedMethods = (process.env.LOGIN_METHODS || 'whatsapp,sms').toLowerCase().split(',').map(name => name.trim());
const canUseWhatsApp = wantedMethods.includes('whatsapp') && whatsapp.isReady;
const canUseSMS = wantedMethods.includes('sms')
    && (canUseWhatsApp ? Boolean(NotificationService.twilioConfig()) : NotificationService.canSendSMS());
log.info(`🔑 Login codes: ${[canUseWhatsApp && 'WhatsApp', canUseSMS && 'text message'].filter(Boolean).join(' and ') || 'NOT AVAILABLE'}`);

// Someone sent us the WhatsApp message from the login screen
async function answerLogin({ reference, from }) {
    const phone = auth.findWaiting(reference);
    if (!canUseWhatsApp || !phone) return;
    if (from && !mayBeSamePhone(from, phone)) {
        log.warn('🔐 login refused', { user: describeWho(phone), why: 'another WhatsApp number' });
        return;
    }
    try {
        await auth.answerMessage(reference, whatsapp.send);
    } catch (error) {
        log.error('Could not send the WhatsApp message for the login', error, { user: describeWho(phone), reason: error.response?.data?.error?.message });
    }
}

// Start a login: by WhatsApp message, or by text with { via: 'sms' } or when that is the only way.
// The answer never reveals whether the phone has an account.
app.post('/api/auth/request-code', async (req, res) => {
    const { phone, via } = req.body || {};
    if (!isValidPhone(phone)) {
        return res.status(400).json({ success: false, error: 'Enter your number with + and the country code, like +447700900123' });
    }
    const who = describeWho(phone);
    const way = canUseWhatsApp && via !== 'sms' ? 'whatsapp' : 'sms';
    log.info('🔐 login requested', { user: who, way });
    const tooMany = () => res.status(429).json({ success: false, error: 'Too many codes requested. Try again in an hour.' });
    if (canUseWhatsApp && via !== 'sms') {
        const reference = createReference();
        if (!auth.expectMessage(phone, req.ip, reference)) return tooMany();
        return res.json({ success: true, whatsapp: whatsapp.describeRequest(reference), canText: canUseSMS });
    }
    if (!canUseSMS) {
        log.error('Login by text is unavailable: set the WHATSAPP_* or TWILIO_* variables (see DEPLOY.md)');
        return res.status(503).json({ success: false, error: 'Login is temporarily unavailable' });
    }
    try {
        if (!(await auth.requestCode(phone, req.ip))) return tooMany();
        res.json({ success: true });
    } catch (error) {
        log.error('Could not send the text message for the login', error, { user: who });
        res.status(502).json({ success: false, error: 'Could not send the code. Please try again.' });
    }
});

// Exchange the code for a session. user is null when the phone has no account yet.
app.post('/api/auth/verify', (req, res) => {
    const { phone, code } = req.body || {};
    const why = auth.explainRefusal(phone, code);
    const token = auth.verifyCode(phone, code);
    if (!token) {
        log.warn('🔐 login refused', { user: describeWho(phone), why });
        return res.status(401).json({ success: false, error: 'Wrong or expired code' });
    }
    const user = inMemoryUsers.get(phone);
    log.info('🔐 logged in', { user: describeWho(phone), isNew: !user });
    saveLogin(req, res, token);
    res.json({ success: true, token, user: user ? describeUser(user) : null });
});

// The app was opened: gives the login back if the phone has cleared it, and saves it for next time
app.post('/api/auth/resume', (req, res) => {
    const token = readToken(req) || readSavedLogin(req);
    const session = auth.getSession(token);
    if (!session) {
        forgetLogin(req, res);
        return res.status(401).json({ success: false, error: 'Please log in' });
    }
    const user = inMemoryUsers.get(session.phone);
    if (!readToken(req)) log.info('🔐 login given back', { user: describeWho(session.phone) });
    saveLogin(req, res, token);
    res.json({ success: true, token, phone: session.phone, user: user ? describeUser(user) : null });
});

app.post('/api/auth/logout', auth.requireAuth, (req, res) => {
    auth.endSession(req.session);
    push.removeSession(inMemoryUsers.get(req.session.phone), req.session.id);
    forgetLogin(req, res);
    log.info('🔐 logged out', { user: describeWho(req.session.phone) });
    io.in(`session:${req.session.id}`).disconnectSockets(true);
    res.json({ success: true });
});

// For a lost or sold phone: everywhere except here
app.post('/api/auth/logout-others', auth.requireAuth, (req, res) => {
    const ended = auth.endOtherSessions(req.session);
    ended.forEach(id => {
        push.removeSession(inMemoryUsers.get(req.session.phone), id);
        io.in(`session:${id}`).disconnectSockets(true);
    });
    log.info('🔐 logged out the other phones', { user: describeWho(req.session.phone), count: ended.length });
    res.json({ success: true, count: ended.length });
});

// What the apps report about themselves, also before the login
const clientLog = createClientLog();
app.post('/api/client-log', (req, res) => {
    const session = auth.getSession(readToken(req));
    const { app: name, entries } = req.body || {};
    const isWritten = clientLog.write({ address: req.ip, app: name, user: session && describeWho(session.phone), entries });
    res.status(isWritten ? 204 : 429).end();
});

app.get('/api/push-key', (req, res) => res.json({ key: settings.get('pushKeys').publicKey }));

// Everything below needs a session, and can only act for the logged-in phone
app.use(['/api/users', '/api/alerts'], auth.requireAuth, auth.requireOwnPhone);

// Create the account for the verified phone
app.post('/api/users/register', (req, res) => {
    const { phone } = req.session;
    const { dateOfBirth, homeAddress, bloodType } = req.body || {};
    const name = cleanText(req.body?.name, 100);
    const birthDate = dateOfBirth ? new Date(typeof dateOfBirth === 'string' ? dateOfBirth : NaN) : null;

    if (!name) return res.status(400).json({ success: false, error: 'Your name is required' });
    if (birthDate && !(birthDate < new Date())) { // also when it is no date at all
        return res.status(400).json({ success: false, error: 'This date of birth is not valid' });
    }
    const isAdult = typeof req.body?.isAdult === 'boolean' ? req.body.isAdult : undefined;
    if (isAdult && isUnderage({ dateOfBirth: birthDate })) {
        return res.status(400).json({ success: false, error: 'Your date of birth says that you are under 18. You can still ask for help: choose "No"' });
    }
    if (moderation.isNumberBlocked(phone)) {
        log.warn('👤 account refused', { user: describeWho(phone), why: 'blocked' });
        return res.status(403).json({ success: false, error: 'This number is blocked. In danger, call the emergency services' });
    }
    if (inMemoryUsers.has(phone)) {
        return res.status(409).json({ success: false, error: 'This phone already has an account' });
    }

    const user = {
        id: `user_${crypto.randomUUID()}`,
        phone,
        name,
        dateOfBirth: birthDate,
        homeAddress: {
            street: cleanText(homeAddress?.street, 200),
            city: cleanText(homeAddress?.city, 100),
            country: cleanText(homeAddress?.country, 100),
            postcode: cleanText(homeAddress?.postcode, 20),
            coordinates: cleanLocation(homeAddress?.coordinates)
        },
        bloodType: cleanText(bloodType, 3),
        ...(isAdult !== undefined && { isAdult, answeredAgeAt: Date.now() }),
        isOnline: false,
        canReceiveAlerts: true,
        alertsSent: 0,
        alertsResponded: 0,
        createdAt: new Date()
    };
    inMemoryUsers.set(phone, user);
    log.info('👤 account made', { user: describeId(user.id) });
    res.status(201).json({ success: true, user: describeUser(user) });
});

// Send this user's alerts to the device, even while the app is closed
app.post('/api/users/push-subscription', (req, res) => {
    const user = inMemoryUsers.get(req.session.phone);
    const subscription = push.cleanSubscription(req.body?.subscription);
    if (!user || !subscription) {
        return res.status(400).json({ success: false, error: 'Invalid subscription' });
    }
    push.addDevice(user, req.session.id, { subscription });
    log.info('📲 notifications on', { user: describeId(user.id), to: new URL(subscription.endpoint).hostname, devices: user.pushDevices.length });
    res.json({ success: true });
});

// The same for the iPhone app, which has an address from Apple instead
app.post('/api/users/apple-device', (req, res) => {
    const user = inMemoryUsers.get(req.session.phone);
    const appleToken = applePush.cleanToken(req.body?.token);
    if (!user || !appleToken) return res.status(400).json({ success: false, error: 'Invalid device' });
    // Never let someone count on messages that cannot be sent
    if (!applePush.isReady()) return res.status(503).json({ success: false, error: 'Push messages to the iPhone app are not set up' });
    push.addDevice(user, req.session.id, { appleToken });
    log.info('📲 notifications on', { user: describeId(user.id), to: 'iphone-app', devices: user.pushDevices.length });
    res.json({ success: true });
});

// The phone app sends its location here while the helper is on their way, also with the phone locked. The answer
// tells it when to stop. Nothing is kept from someone who is not on their way.
app.post('/api/users/journey-location', (req, res) => {
    const user = inMemoryUsers.get(req.session.phone);
    const location = cleanLocation(req.body?.location);
    if (!user || !location) return res.status(400).json({ success: false, error: 'Your location is not valid' });
    // What the app noticed while the page could not run
    if (req.body.notes) clientLog.write({ address: req.ip, app: 'iphone', user: describeId(user.id), entries: req.body.notes });
    const isComing = () => findJourney(user)?.status === 'coming';
    if (isComing()) {
        user.currentLocation = { ...location, timestamp: new Date() };
        user.lastActive = new Date();
        shareProgress(user);
    }
    res.json({ success: true, isComing: isComing() });
});

// Forget this person
app.delete('/api/users/me', (req, res) => {
    const user = inMemoryUsers.get(req.session.phone);
    const problem = user ? findReasonToStay(user, inMemoryAlerts) : 'This account does not exist';
    if (problem) return res.status(409).json({ success: false, error: problem });
    log.info('👋 account deleted', { user: describeWho(user.phone) });
    moderation.forget(user);
    deleteAccount(user, { users: inMemoryUsers, alerts: inMemoryAlerts, settings, centerLog });
    [...auth.endOtherSessions(req.session), req.session.id].forEach(id => io.in(`session:${id}`).disconnectSockets(true));
    auth.endSession(req.session);
    forgetLogin(req, res);
    res.json({ success: true });
});

// Active alerts this user may see
app.get('/api/alerts/all-active', (req, res) => {
    const viewer = inMemoryUsers.get(req.session.phone);
    const alerts = Array.from(inMemoryAlerts.values())
        .filter(a => a.status === 'active' && canSeeAlert(a, viewer))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(a => describeAlert(a, viewer));
    res.json({ success: true, count: alerts.length, alerts });
});

// Other routes
const account = createAccountRoutes({ users: inMemoryUsers, alerts: inMemoryAlerts, describeUser, findNearby, countNearby, cleanText, moderation });
app.use('/api/users', account.users);
app.use('/api/alerts', account.alerts);

createCenter({
    app, io, auth, users: inMemoryUsers, alerts: inMemoryAlerts, sessions: centerSessions, log: centerLog,
    endAlert, askForMore, updateSender, pushToCaller, cleanText, describeStage, testMode, reports, blockedNumbers, moderation,
    tellAccountChanged: ({ phone }) => emitTo(phone, 'account-changed')
});

// ============ SOCKET.IO ============

// Only logged-in users may connect. The phone always comes from the session.
io.use((socket, next) => {
    const session = auth.getSession(socket.handshake.auth?.token);
    if (!session) {
        log.warn('🔌 connection refused', { why: 'not logged in' });
        return next(new Error('unauthorized'));
    }
    socket.userPhone = session.phone;
    socket.join(`session:${session.id}`);
    next();
});

io.on('connection', (socket) => {
    // Answers the client's request: always through the acknowledgement when it asked
    // for one, and through the named event for clients that listen for that instead.
    const reply = (ack, event, payload) => {
        if (!payload.success) log.warn(`⛔ ${event}`, { user: describeWho(socket.userPhone), why: payload.error });
        socket.emit(event, payload);
        if (typeof ack === 'function') ack(payload);
    };

    // Answered here, so their other phones need no answer anymore
    const closeElsewhere = (alertId) => socket.to(roomOf(socket.userPhone)).emit('alert-cancelled', { alertId });

    const connectedAt = Date.now();
    log.info('🔌 connected', { user: describeWho(socket.userPhone), connection: log.clean(socket.id, 6) });

    // Register user with socket
    socket.on('register', (data, ack) => {
        try {
            const phone = socket.userPhone;
            const location = cleanLocation(data?.location);
            const user = inMemoryUsers.get(phone);
            
            if (!user) {
                reply(ack, 'registered', {
                    success: false,
                    error: 'User not found. Please register first.'
                });
                return;
            }

            user.socketId = socket.id;
            user.isOnline = true;
            user.lastActive = new Date();
            if (location) user.currentLocation = { ...location, timestamp: new Date() };
            if (isTimeZone(data?.timeZone)) user.timeZone = data.timeZone;
            
            socket.userId = user.id;
            socket.join(roomOf(phone));
            
            // The same connection registers again with every new location
            if (!socket.isRegistered) log.info('✅ online', { user: describeId(user.id), hasLocation: Boolean(user.currentLocation) });
            socket.isRegistered = true;

            // Lets the sender pick their alert back up (and cancel it) after a reload
            const ownAlert = Array.from(inMemoryAlerts.values())
                .filter(a => (a.status === 'active' || a.endedBy) && a.senderPhone === phone)
                .pop();

            const pendingAlert = findPendingAlert(user);

            reply(ack, 'registered', {
                success: true,
                userId: user.id,
                user: describeUser(user),
                version: APP_VERSION,
                // Someone who has seen it already needs no siren again
                pendingAlert: pendingAlert ? {
                    ...describeRequest(pendingAlert, user),
                    isQuiet: pendingAlert.recipients.some(r => r.phone === phone && r.seenAt)
                } : null,
                journey: findJourney(user),
                activeAlert: ownAlert ? describeOwnAlert(ownAlert) : null,
                alertOver: findUnreadEnd(phone),
                whoKnows: findWhoKnows(phone)
            });
        } catch (error) {
            log.error('Registration error', error, { user: describeId(socket.userId) });
            reply(ack, 'registered', { success: false, error: error.message });
        }
    });

    // Update location
    socket.on('update-location', (data, ack) => {
        try {
            const user = inMemoryUsers.get(socket.userPhone);
            const location = cleanLocation(data?.location);
            if (!user || !location) {
                if (!socket.toldIgnored) log.warn('📍 location ignored', { user: describeWho(socket.userPhone), why: user ? 'not valid' : 'no account' });
                socket.toldIgnored = true;
                return;
            }

            user.currentLocation = { ...location, timestamp: new Date() };
            user.lastActive = new Date();
            shareProgress(user);
            followCaller(user);
            if (typeof ack === 'function') ack({ success: true, journey: findJourney(user) });
        } catch (error) {
            log.error('Update location error', error, { user: describeId(socket.userId) });
        }
    });

    socket.on('get-stats', (data, ack) => {
        const user = inMemoryUsers.get(socket.userPhone);
        if (user && typeof ack === 'function') ack(describeStats(user));
    });

    // Send SOS alert
    socket.on('send-sos', (data, ack) => {
        try {
            const sender = inMemoryUsers.get(socket.userPhone);
            if (!sender) {
                reply(ack, 'alert-error', { success: false, error: 'Sender not found' });
                return;
            }

            if (isBlocked(sender)) {
                reply(ack, 'alert-error', { success: false, error: 'This account is blocked' });
                return;
            }

            const location = cleanLocation(data?.location);
            if (!location) {
                reply(ack, 'alert-error', { success: false, error: 'Your location is not valid' });
                return;
            }

            // The app sends an SOS again when it got no answer: that is still the same one
            const requestId = cleanText(data.requestId, 50);
            const earlier = requestId && Array.from(inMemoryAlerts.values())
                .find(a => a.senderPhone === sender.phone && a.requestId === requestId);
            if (earlier) {
                log.info('🚨 SOS received again', { sos: describeId(earlier.alertId), user: describeId(sender.id), status: earlier.status });
                reply(ack, 'alert-sent', {
                    success: true,
                    alertId: earlier.alertId,
                    helpersNotified: earlier.recipients.length,
                    isActive: earlier.status === 'active',
                    alert: describeOwnAlert(earlier)
                });
                return;
            }

            const type = Object.hasOwn(ALERT_TYPES, data.type) ? currentType(data.type) : 'other';
            const alertId = crypto.randomUUID();
            const alert = {
                alertId,
                requestId,
                type,
                priority: type === 'medical' ? 'critical' : 'high',
                senderId: sender.id,
                senderName: sender.name,
                senderPhone: sender.phone,
                location: createLocation(location, Number(data.locationAge) || 0),
                description: cleanText(data.description, 1000),
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + CHECK_AFTER_MS), // when to ask whether help is still needed
                status: 'active',
                recipients: [],
                responders: [],
                helpersWanted: ENOUGH_HELPERS,
                arrivalIsEnough: true, // until the sender asks for more help
                testers: testMode.findTesters(sender.phone), // when set, nobody else is alerted
                withdrawn: [], // phones of people who accepted and then could not come
                totalNotified: 0,
                timeline: []
            };

            // Store alert
            inMemoryAlerts.set(alertId, alert);
            livePositions.set(alert, { ...location, at: alert.location.oldSince || Date.now() });
            log.info('🚨 SOS received', {
                sos: describeId(alertId), user: describeId(sender.id), isTest: Boolean(alert.testers),
                locationAge: `${Math.round(Number(data.locationAge) || 0)}s`, accuracy: location.accuracy && `${Math.round(location.accuracy)}m`
            });

            alertNearest(alert);
            scheduleCheck(alert);
            const notifiedCount = alert.recipients.length;
            record(alert, 'sent', { count: notifiedCount });
            sender.alertsSent = (sender.alertsSent || 0) + 1;
            
            reply(ack, 'alert-sent', {
                success: true,
                alertId,
                helpersNotified: notifiedCount,
                onlineNotified: notifiedCount,
                isActive: true,
                alert: describeOwnAlert(alert)
            });
            lookUpAddress(alert);
        } catch (error) {
            log.error('Send SOS error', error, { user: describeId(socket.userId) });
            reply(ack, 'alert-error', { success: false, error: error.message });
        }
    });

    // The caller tells more, such as the floor or what happened
    socket.on('add-details', (data, ack) => {
        try {
            const alert = inMemoryAlerts.get(data?.alertId);
            if (alert?.senderPhone !== socket.userPhone || alert.status !== 'active') {
                reply(ack, 'alert-error', { success: false, error: 'This alert is no longer active' });
                return;
            }
            alert.description = cleanText(data.description, 1000);
            const { alertId, description } = alert;
            notifyHelpers(alert, 'alert-details', { alertId, description });
            alert.responders.filter(r => r.status === 'coming').forEach(({ phone }) => push.pushTo(inMemoryUsers.get(phone), {
                title: `📝 More from ${alert.senderName}`, body: description || 'The details were removed.', alertId
            }));
            reply(ack, 'details-added', { success: true, alertId });
        } catch (error) {
            log.error('Add details error', error, { user: describeId(socket.userId) });
            reply(ack, 'alert-error', { success: false, error: error.message });
        }
    });

    // A helper who is close cannot find the caller
    socket.on('ring-caller', (data, ack) => {
        try {
            const alert = inMemoryAlerts.get(data?.alertId);
            const helper = alert?.responders.find(r => r.phone === socket.userPhone);
            if (!helper || alert.status !== 'active' || ALERT_TYPES[alert.type].isQuiet) {
                reply(ack, 'response-error', { success: false, error: 'Their phone cannot ring for this alert' });
                return;
            }
            const caller = inMemoryUsers.get(alert.senderPhone);
            const message = `${helper.name} is looking for you`;
            emitTo(alert.senderPhone, 'ring', { alertId: alert.alertId, message });
            push.pushTo(caller, { title: `🔔 ${message}`, body: 'Call out or wave if you can.', alertId: alert.alertId });
            reply(ack, 'caller-ringing', { success: true, isOpen: Boolean(caller?.isOnline) });
        } catch (error) {
            log.error('Ring error', error, { user: describeId(socket.userId) });
            reply(ack, 'response-error', { success: false, error: error.message });
        }
    });

    // The caller's phone has found its position after the SOS went out with an older one
    socket.on('correct-location', (data, ack) => {
        try {
            const alert = inMemoryAlerts.get(data?.alertId);
            const location = cleanLocation(data?.location);
            const isOwn = alert?.senderPhone === socket.userPhone && alert.status === 'active';
            if (!isOwn || !location) {
                reply(ack, 'alert-error', { success: false, error: 'This position cannot be corrected' });
                return;
            }
            if (alert.location.oldSince) {
                correctLocation(alert, location);
            }
            reply(ack, 'location-corrected', { success: true, alertId: alert.alertId });
        } catch (error) {
            log.error('Correct location error', error, { user: describeId(socket.userId) });
            reply(ack, 'alert-error', { success: false, error: error.message });
        }
    });

    // Respond to alert
    socket.on('respond-to-alert', (data, ack) => {
        try {
            const { alertId } = data || {};
            const responder = inMemoryUsers.get(socket.userPhone);
            const alert = inMemoryAlerts.get(alertId);
            
            if (!alert || !responder || !canSeeAlert(alert, responder)) {
                reply(ack, 'response-error', { success: false, error: 'Alert or responder not found' });
                return;
            }

            if (alert.status !== 'active') {
                reply(ack, 'response-error', { success: false, error: 'This alert is no longer active' });
                return;
            }

            if (alert.senderPhone === responder.phone) {
                reply(ack, 'response-error', { success: false, error: 'This is your own alert' });
                return;
            }

            // The same alert can be accepted from the pop-up and from Live Alerts
            const alreadyResponding = alert.responders.some(r => r.phone === responder.phone);
            if (!alreadyResponding && !needsHelpers(alert)) {
                reply(ack, 'response-error', { success: false, error: 'Enough people are already helping, thank you' });
                return;
            }

            const { km, distance, eta } = GeoService.describeTrip(responder.currentLocation, alert.location);
            if (!alreadyResponding) {
                alert.responders.push({
                    userId: responder.id,
                    name: responder.name,
                    phone: responder.phone,
                    distance: km,
                    eta: eta.minutes,
                    location: responder.currentLocation,
                    updatedAt: Date.now(),
                    wasNear: km !== null && km <= NEARBY_KM, // so close already: no need to announce it
                    startedClose: km === null || km <= NEARBY_KM / 3,
                    status: 'coming'
                });
                record(alert, 'coming', { name: responder.name }, responder.id);
                responder.alertsResponded = (responder.alertsResponded || 0) + 1;
            }

            if (!alreadyResponding) {
                closeElsewhere(alertId);
                emitTo(alert.senderPhone, 'help-coming', { alertId, ...describeResponder(alert.responders.at(-1)) });
                pushToCaller(alert, { title: `🚗 ${responder.name} is on the way to you`, body: `ETA: ${eta.formatted}. Phone: ${responder.phone}` });
            }

            reply(ack, 'navigation-data', { success: true, ...describeJourney(alert, responder) });
            announceEnough(alert);
            updateSender(alert);
        } catch (error) {
            log.error('Respond error', error, { user: describeId(socket.userId) });
            reply(ack, 'response-error', { success: false, error: error.message });
        }
    });

    // Someone who was coming no longer can
    socket.on('withdraw-response', (data, ack) => {
        try {
            const { alertId } = data || {};
            const alert = inMemoryAlerts.get(alertId);
            const responder = alert?.responders.find(r => r.phone === socket.userPhone);

            if (!responder || alert.status !== 'active' || responder.status !== 'coming') {
                reply(ack, 'response-error', { success: false, error: 'You are not on your way to this alert' });
                return;
            }

            removeResponder(alert, responder, 'withdrew', `${responder.name} can no longer come.`);
            reply(ack, 'response-withdrawn', { success: true, alertId });
        } catch (error) {
            log.error('Withdraw error', error, { user: describeId(socket.userId) });
            reply(ack, 'response-error', { success: false, error: error.message });
        }
    });

    // An alerted person had the alert on their screen, or said that they can't help. Only the emergency center sees this.
    const noteAnswer = (event, field) => socket.on(event, (data) => {
        const recipient = inMemoryAlerts.get(data?.alertId)?.recipients.find(r => r.phone === socket.userPhone);
        if (!recipient || recipient[field]) return;
        recipient[field] = Date.now();
        if (field === 'declinedAt') closeElsewhere(data.alertId);
        log.info(event === 'alert-seen' ? '👀 alert seen' : '🙅 alert declined', { sos: describeId(data.alertId), user: describeId(recipient.userId) });
    });
    noteAnswer('alert-seen', 'seenAt');
    noteAnswer('alert-declined', 'declinedAt');

    // Whether a helper's device really made a sound
    socket.on('siren-status', (data) => {
        log[data?.playing ? 'info' : 'warn'](`🔔 Siren${data?.test ? ' test' : ''}: ${data?.playing ? 'playing' : 'BLOCKED'}`, {
            user: describeWho(socket.userPhone), app: data?.visible ? 'on screen' : 'in background'
        });
    });

    // Mark as arrived
    socket.on('mark-arrived', (data, ack) => {
        try {
            const { alertId } = data || {};
            const alert = inMemoryAlerts.get(alertId);
            const responder = alert?.responders.find(r => r.phone === socket.userPhone);

            if (!responder) {
                reply(ack, 'response-error', { success: false, error: 'Alert not found' });
                return;
            }

            if (alert.status !== 'active') {
                reply(ack, 'response-error', { success: false, error: 'This alert is no longer active' });
                return;
            }

            const helper = inMemoryUsers.get(responder.phone);
            const location = cleanLocation(data.location);
            if (location) helper.currentLocation = { ...location, timestamp: new Date() };
            const trip = GeoService.describeTrip(helper.currentLocation, alert.location);
            if (location) Object.assign(responder, { distance: trip.km, eta: trip.eta.minutes, location: helper.currentLocation, updatedAt: Date.now() });

            const { isThere, reason } = checkLocation(alert, helper);
            const isNews = !responder.saysArrivedAt;
            if (responder.status !== 'arrived') {
                responder.saysArrivedAt = responder.saysArrivedAt || Date.now();
                if (isThere) confirmArrival(alert, responder, 'location');
                else if (isNews) announceClaim(alert, responder);
                updateSender(alert);
            }
            const isConfirmed = responder.status === 'arrived';
            reply(ack, 'arrived-confirmed', {
                success: true, alertId, isConfirmed, reason: isConfirmed ? '' : reason, journey: describeJourney(alert, helper)
            });
        } catch (error) {
            log.error('Mark arrived error', error, { user: describeId(socket.userId) });
            reply(ack, 'response-error', { success: false, error: error.message });
        }
    });

    // The caller says that a helper is there, where the location cannot tell
    socket.on('confirm-arrival', (data, ack) => {
        const alert = inMemoryAlerts.get(data?.alertId);
        const isOwn = Boolean(alert) && alert.senderPhone === socket.userPhone && alert.status === 'active';
        const responder = isOwn && alert.responders.find(r => r.phone === data.phone);
        const isClaimed = Boolean(responder) && (responder.status === 'arrived' || Boolean(responder.saysArrivedAt));
        if (isClaimed && responder.status !== 'arrived') confirmArrival(alert, responder, 'caller');
        if (!isClaimed) log.warn('⛔ confirm-arrival', { user: describeWho(socket.userPhone), sos: alert && describeId(alert.alertId), why: isOwn ? 'this helper did not say so' : 'not their active SOS' });
        if (typeof ack === 'function') ack({ success: isClaimed });
    });

    // The caller has read who is there
    socket.on('read-arrival', (data, ack) => {
        const alert = inMemoryAlerts.get(data?.alertId);
        const isOwn = Boolean(alert) && alert.senderPhone === socket.userPhone;
        const phones = Array.isArray(data?.phones) ? data.phones : [];
        if (isOwn) {
            alert.responders
                .filter(r => r.status === 'arrived' && phones.includes(r.phone))
                .forEach(r => { r.isArrivalSeen = true; });
        }
        if (typeof ack === 'function') ack({ success: isOwn });
    });

    // Finds the user's own alert, or answers that there is none
    function findOwnAlert(data, ack, isAllowed) {
        const alert = inMemoryAlerts.get(data?.alertId);
        if (alert && alert.senderPhone === socket.userPhone && isAllowed(alert)) return alert;
        reply(ack, 'alert-error', { success: false, error: 'Alert not found' });
        return null;
    }

    // The sender still needs help. With "more", people are asked to come in addition to those already helping.
    socket.on('still-need-help', (data, ack) => {
        try {
            const alert = findOwnAlert(data, ack, a => a.status === 'active');
            if (!alert) return;
            alert.isUnanswered = false;
            keepGoing(alert);
            record(alert, data.more === true ? 'wants-more' : 'still-needs-help');
            const isAsked = data.more === true || alert.responders.length === 0;
            const helpersNotified = isAsked ? askForMore(alert) : 0;
            updateSender(alert);
            reply(ack, 'help-continues', { success: true, alertId: alert.alertId, helpersNotified });
        } catch (error) {
            log.error('Still need help error', error, { user: describeId(socket.userId) });
            reply(ack, 'alert-error', { success: false, error: error.message });
        }
    });

    // A helper who is there can end the alert: the sender may not be able to
    socket.on('end-alert', (data, ack) => {
        try {
            const alert = inMemoryAlerts.get(data?.alertId);
            const helper = alert?.responders.find(r => r.phone === socket.userPhone);
            if (!helper || alert.status !== 'active' || helper.status !== 'arrived') {
                reply(ack, 'response-error', { success: false, error: 'Only a helper who has arrived can end the alert' });
                return;
            }
            alert.endedBy = helper.name;
            endAlert(alert, { reason: 'ended', helperName: helper.name, helperPhone: helper.phone });
            updateSender(alert);
            pushToCaller(alert, {
                title: `✅ ${helper.name} ended your alert`, body: `Still need help? Open ${APP_NAME} to tell everyone.`
            });
            reply(ack, 'alert-ended', { success: true, alertId: alert.alertId });
        } catch (error) {
            log.error('End alert error', error, { user: describeId(socket.userId) });
            reply(ack, 'response-error', { success: false, error: error.message });
        }
    });

    // The sender still needs help after a helper ended the alert
    socket.on('reopen-alert', (data, ack) => {
        try {
            const alert = findOwnAlert(data, ack, a => a.endedBy);
            if (!alert) return;
            if (isBlocked(inMemoryUsers.get(socket.userPhone))) {
                reply(ack, 'alert-error', { success: false, error: 'This account is blocked' });
                return;
            }
            alert.status = 'active';
            alert.endedBy = null;
            alert.end = null;
            record(alert, 'reopened');
            alert.responders.forEach(r => { r.isArrivalSeen = r.status === 'arrived'; }); // no news anymore
            keepGoing(alert);
            const helpersNotified = askForMore(alert);
            alert.responders.forEach(({ phone }) => {
                const helper = inMemoryUsers.get(phone);
                if (!helper) return;
                const message = `${alert.senderName} still needs help!`;
                emitTo(phone, 'alert-reopened', { message, journey: describeJourney(alert, helper) });
                push.pushTo(helper, { title: '🆘 Help is still needed', body: message, alertId: alert.alertId });
            });
            updateSender(alert);
            reply(ack, 'help-continues', { success: true, alertId: alert.alertId, helpersNotified });
        } catch (error) {
            log.error('Reopen error', error, { user: describeId(socket.userId) });
            reply(ack, 'alert-error', { success: false, error: error.message });
        }
    });

    // The sender ends the alert: they are safe, or it was a false alarm
    socket.on('cancel-alert', (data, ack) => {
        try {
            const alert = findOwnAlert(data, ack, a => a.status === 'active' || a.endedBy);
            if (!alert) return;
            const { alertId } = alert;

            if (alert.endedBy) {
                alert.endedBy = null; // the helpers already know that it is over
                record(alert, 'confirmed');
            } else {
                endAlert(alert, { reason: data.reason === 'safe' ? 'safe' : 'false-alarm' });
            }

            reply(ack, 'alert-cancelled-confirmed', { success: true, alertId, whoKnows: findWhoKnows(alert.senderPhone) });
        } catch (error) {
            log.error('Cancel alert error', error, { user: describeId(socket.userId) });
            reply(ack, 'alert-error', { success: false, error: error.message });
        }
    });

    // A helper has read that the alert is over
    socket.on('read-alert-over', (data, ack) => {
        try {
            const alert = inMemoryAlerts.get(data?.alertId);
            const helper = alert?.end && alert.responders.find(r => r.phone === socket.userPhone);
            if (helper) {
                helper.knowsEnd = true;
                emitTo(alert.senderPhone, 'who-knows', findWhoKnows(alert.senderPhone));
            }
            // Another alert may have ended too
            if (typeof ack === 'function') ack({ success: true, alertOver: findUnreadEnd(socket.userPhone) });
        } catch (error) {
            log.error('Read alert over error', error, { user: describeId(socket.userId) });
        }
    });

    // The sender has seen enough of who knows
    socket.on('close-who-knows', (data) => {
        const alert = inMemoryAlerts.get(data?.alertId);
        if (alert?.end && alert.senderPhone === socket.userPhone) alert.end.isClosed = true;
    });

    // Disconnect
    socket.on('disconnect', (reason) => {
        log.info('🔌 disconnected', {
            user: describeWho(socket.userPhone), connection: log.clean(socket.id, 6), why: reason, after: `${Math.round((Date.now() - connectedAt) / 1000)}s`
        });

        if (socket.userPhone) {
            const user = inMemoryUsers.get(socket.userPhone);
            // They may have reconnected already, or have the app open on another phone
            const [other = null] = io.sockets.adapter.rooms.get(roomOf(socket.userPhone)) || [];
            if (user && user.socketId === socket.id) {
                user.isOnline = Boolean(other);
                user.socketId = other;
                user.lastActive = new Date();
            }
        }
    });
});

// Health check
app.get('/api/health', (req, res) => {
    res.json({ 
        status: 'ok', 
        timestamp: new Date(),
        onlineUsers: Array.from(inMemoryUsers.values()).filter(u => u.isOnline).length,
        activeAlerts: Array.from(inMemoryAlerts.values()).filter(a => a.status === 'active').length,
        storage: process.env.DATABASE_URL ? 'database' : 'memory'
    });
});

// Stats
app.get('/api/stats', (req, res) => {
    const users = Array.from(inMemoryUsers.values());
    const alerts = Array.from(inMemoryAlerts.values());
    
    res.json({
        totalUsers: users.length,
        onlineUsers: users.filter(u => u.isOnline).length,
        totalAlerts: alerts.length,
        activeAlerts: alerts.filter(a => a.status === 'active').length,
        resolvedAlerts: alerts.filter(a => a.status === 'resolved').length
    });
});

// Error handling
app.use((err, req, res, next) => {
    // The message about text that is not JSON quotes the text
    const isUnreadable = Boolean(err.type);
    log.error(isUnreadable ? 'Unreadable request' : 'Request crashed', isUnreadable ? err.type : err, { request: `${req.method} ${req.path}` });
    res.status(500).json({ success: false, error: 'Something went wrong!' });
});

const PORT = process.env.PORT || 3000;

async function start() {
    await storage.start();
    const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = process.env;
    if (publicKey && privateKey) settings.set('pushKeys', { publicKey, privateKey });
    else if (!settings.has('pushKeys')) settings.set('pushKeys', push.createKeys());
    push.useKeys(settings.get('pushKeys'));

    server.listen(PORT, process.env.HOST, () => {
        const open = Array.from(inMemoryAlerts.values()).filter(a => a.status === 'active');
        log.info('🆘 server started', {
            app: APP_NAME, port: Number(PORT), version: APP_VERSION, commit: process.env.RENDER_GIT_COMMIT?.slice(0, 7),
            storage: process.env.DATABASE_URL ? 'database' : 'memory', iphonePush: applePush.isReady(), demoLogin: demo.isOn, openSOS: open.length
        });
        open.forEach(alert => log.info('🚨 SOS still open', {
            sos: describeId(alert.alertId), user: describeId(alert.senderId), minutes: Math.round((Date.now() - alert.createdAt) / 60000),
            helpers: alert.responders.length
        }));
    });
}

// Node still prints the whole error and stops. This line says it in the same way as the others.
process.on('uncaughtExceptionMonitor', error => log.error('💥 server crashed', error));

start().catch(error => {
    // Without its data the server must not start. The hosting provider then keeps the old version running.
    log.error('Could not start', error);
    process.exit(1);
});

process.on('SIGTERM', async () => {
    log.info('🆘 server stopping, saving first', { upMinutes: Math.round(process.uptime() / 60) });
    server.close();
    await storage.stop();
    process.exit(0);
});

module.exports = { server, users: inMemoryUsers, auth }; // for demo/world.js only
