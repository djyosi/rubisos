const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const mongoose = require('mongoose');
const { v4: uuidv4 } = require('uuid');

// Services
const connectDB = require('./services/database');
const GeoService = require('./services/geolocation');
const NotificationService = require('./services/notifications');
const ALERT_TYPES = require('../client/alert-types');
const { createStorage } = require('./services/storage');
const push = require('./services/push');
const { findAddress } = require('./services/geocoding');
const { createAuth, isValidPhone } = require('./services/auth');

// Routes
const userRoutes = require('./routes/users');
const alertRoutes = require('./routes/alerts');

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
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, '../client')));

const inMemoryUsers = new Map();
const inMemoryAlerts = new Map();
const activeSockets = new Map();
const sessions = new Map();
const settings = new Map(); // 'pushKeys' -> the key pair for push messages

const storage = createStorage({ users: inMemoryUsers, alerts: inMemoryAlerts, sessions, settings }, {
    onLoad(kind, value) {
        if (kind === 'users') Object.assign(value, { isOnline: false, socketId: null });
        if (kind === 'alerts') scheduleWidening(value);
    }
});

const auth = createAuth({
    sendSMS: (phone, message) => NotificationService.sendSMS(phone, message),
    maxCodesPerIp: Number(process.env.AUTH_CODES_PER_IP) || undefined,
    sessions
});

// Connect to database (non-blocking)
connectDB().catch(err => {
    console.log('⚠️ MongoDB not available, using in-memory storage only');
});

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
        age: Math.floor((new Date() - user.dateOfBirth) / 31536000000)
    };
}

// An SOS goes to people within NEAR_KM first, and up to WIDE_KM if nobody says they are coming
const NEAR_KM = 1;
const WIDE_KM = 3;
const ALMOST_THERE_KM = 0.3;
const WIDEN_AFTER_MS = (Number(process.env.WIDEN_AFTER_SECONDS) || 60) * 1000;

// The text of a push message to helpers
function describeNeed(alert, distance) {
    const { label, warning } = ALERT_TYPES[alert.type];
    return [`${alert.senderName} needs help: ${label}.`, warning, distance, alert.streetAddress].filter(Boolean).join(' ');
}

// Alerts everyone within this distance who was not alerted before. Returns how many that was.
function alertHelpers(alert, radiusKm) {
    alert.radiusKm = radiusKm;
    const before = alert.recipients.length;

    inMemoryUsers.forEach((user, phone) => {
        const reachable = user.isOnline || push.canPush(user);
        const alreadyAlerted = alert.recipients.some(r => r.phone === phone);
        if (phone === alert.senderPhone || alreadyAlerted || !reachable || user.canReceiveAlerts === false) return;

        // Helpers whose location is unknown may be close, so they are included in the wider group
        const { km, distance } = GeoService.describeTrip(user.currentLocation, alert.location);
        if (km === null ? radiusKm < WIDE_KM : km > radiusKm) return;

        if (user.socketId) io.to(user.socketId).emit('incoming-alert', describeRequest(alert, user));
        // Also when the app seems open: a phone that was just locked still looks connected
        push.pushTo(user, {
            title: '🆘 SOS alert',
            body: describeNeed(alert, km === null ? 'Tap for the location.' : `${distance} away.`),
            alertId: alert.alertId
        });
        alert.recipients.push({
            userId: user.id,
            phone,
            notifiedAt: new Date(),
            notificationMethod: user.socketId ? 'socket' : 'push'
        });
    });

    alert.totalNotified = alert.recipients.length;
    return alert.recipients.length - before;
}

// Also after a restart, when part of the waiting time has passed
function scheduleWidening(alert) {
    if (alert.status !== 'active' || alert.radiusKm === WIDE_KM || alert.expiresAt < new Date()) return;
    // At least a few seconds, so that helpers can reconnect after a restart
    const wait = Math.max(alert.createdAt.getTime() + WIDEN_AFTER_MS - Date.now(), 3000);
    setTimeout(() => widenAlert(inMemoryAlerts.get(alert.alertId)), wait).unref();
}

// Nobody close by is coming: ask people further away
function widenAlert(alert) {
    if (alert.status !== 'active' || alert.responders.length > 0 || alert.radiusKm === WIDE_KM) return;
    const helpersNotified = alertHelpers(alert, WIDE_KM);
    console.log(`🚨 SOS ${alert.alertId} widened to ${WIDE_KM} km: ${helpersNotified} more users`);
    const sender = inMemoryUsers.get(alert.senderPhone);
    if (sender?.socketId) io.to(sender.socketId).emit('alert-widened', { alertId: alert.alertId, helpersNotified });
}

// Alerts are visible to the sender, to everyone alerted, and to users within the distance it has reached
function canSeeAlert(alert, user) {
    if (!user) return false;
    const involved = [...alert.recipients, ...alert.responders].some(p => p.phone === user.phone);
    if (alert.senderPhone === user.phone || involved) return true;
    const { km } = GeoService.describeTrip(user.currentLocation, alert.location);
    return km !== null && km <= alert.radiusKm;
}

// Sends an event to everyone who was alerted, not only those who answered
function notifyHelpers(alert, event, payload) {
    const phones = new Set([...alert.recipients, ...alert.responders].map(p => p.phone));
    phones.forEach(phone => {
        const helper = inMemoryUsers.get(phone);
        if (helper?.socketId) io.to(helper.socketId).emit(event, payload);
    });
}

// What the sender sees about someone who is helping
function describeResponder(responder) {
    return {
        responderName: responder.name,
        responderPhone: responder.phone,
        eta: responder.eta == null ? 'Unknown' : GeoService.formatDuration(responder.eta),
        distance: responder.distance == null ? 'Unknown' : `${responder.distance.toFixed(1)} km`,
        secondsAgo: Math.round((Date.now() - responder.updatedAt) / 1000),
        status: responder.status
    };
}

// Tells the people this helper is on their way to how close they are now
function shareProgress(helper) {
    inMemoryAlerts.forEach(alert => {
        const responder = alert.status === 'active' && alert.responders.find(r => r.phone === helper.phone);
        if (!responder || responder.status !== 'coming') return;

        const { km, eta } = GeoService.describeTrip(helper.currentLocation, alert.location);
        Object.assign(responder, { distance: km, eta: eta.minutes, location: helper.currentLocation, updatedAt: Date.now() });

        const isAlmostThere = km <= ALMOST_THERE_KM && !responder.wasNear;
        if (isAlmostThere) responder.wasNear = true;
        const sender = inMemoryUsers.get(alert.senderPhone);
        if (sender?.socketId) {
            io.to(sender.socketId).emit('responder-progress', { alertId: alert.alertId, isAlmostThere, ...describeResponder(responder) });
        }
        if (isAlmostThere) {
            push.pushTo(sender, { title: '🚗 Help is almost there', body: `${responder.name} is almost there.`, alertId: alert.alertId });
        }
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
        status: alert.responders.find(r => r.phone === helper.phone).status,
        destination: alert.location,
        eta,
        distance,
        ...GeoService.getNavigationUrls(alert.location.lat, alert.location.lng, alert.location.address)
    };
}

// The latest alert this user is on their way to
function findJourney(helper) {
    const alert = Array.from(inMemoryAlerts.values())
        .filter(a => a.status === 'active' && a.expiresAt > new Date()
            && a.responders.some(r => r.phone === helper.phone))
        .pop();
    return alert ? describeJourney(alert, helper) : null;
}

// The latest alert still waiting for this helper's answer
function findPendingAlert(helper) {
    return Array.from(inMemoryAlerts.values())
        .filter(a => a.status === 'active' && a.expiresAt > new Date()
            && a.recipients.some(r => r.phone === helper.phone)
            && !a.responders.some(r => r.phone === helper.phone)
            && !a.withdrawn.includes(helper.phone))
        .pop();
}

// Phone numbers are shared only between the sender and the people responding
function describeAlert(alert, viewer) {
    const isSender = alert.senderPhone === viewer.phone;
    const isResponder = alert.responders.some(r => r.phone === viewer.phone);
    return {
        alertId: alert.alertId,
        type: alert.type,
        status: alert.status,
        senderName: alert.senderName,
        ...((isSender || isResponder) && { senderPhone: alert.senderPhone }),
        location: alert.location,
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

// Text a login code. The answer never reveals whether the phone has an account.
app.post('/api/auth/request-code', async (req, res) => {
    const { phone } = req.body || {};
    if (!isValidPhone(phone)) {
        return res.status(400).json({ success: false, error: 'Enter your number with + and the country code, like +447700900123' });
    }
    if (!NotificationService.canSendSMS()) {
        console.error('Login is unavailable: set the TWILIO_* variables (see DEPLOY.md)');
        return res.status(503).json({ success: false, error: 'Login is temporarily unavailable' });
    }
    try {
        if (!(await auth.requestCode(phone, req.ip))) {
            return res.status(429).json({ success: false, error: 'Too many codes requested. Try again in an hour.' });
        }
        res.json({ success: true });
    } catch (error) {
        console.error('Could not send the login code:', error.message);
        res.status(502).json({ success: false, error: 'Could not send the code. Please try again.' });
    }
});

// Exchange the code for a session. user is null when the phone has no account yet.
app.post('/api/auth/verify', (req, res) => {
    const { phone, code } = req.body || {};
    const token = auth.verifyCode(phone, code);
    if (!token) {
        return res.status(401).json({ success: false, error: 'Wrong or expired code' });
    }
    const user = inMemoryUsers.get(phone);
    res.json({ success: true, token, user: user ? describeUser(user) : null });
});

app.post('/api/auth/logout', auth.requireAuth, (req, res) => {
    auth.endSession(req.session);
    push.removeSession(inMemoryUsers.get(req.session.phone), req.session.id);
    io.in(`session:${req.session.id}`).disconnectSockets(true);
    res.json({ success: true });
});

app.get('/api/push-key', (req, res) => res.json({ key: settings.get('pushKeys').publicKey }));

// Everything below needs a session, and can only act for the logged-in phone
app.use(['/api/users', '/api/alerts'], auth.requireAuth, auth.requireOwnPhone);

// Create the account for the verified phone
app.post('/api/users/register', (req, res) => {
    const { phone } = req.session;
    const { dateOfBirth, homeAddress, bloodType } = req.body || {};
    const name = cleanText(req.body?.name, 100);
    const birthDate = new Date(typeof dateOfBirth === 'string' ? dateOfBirth : NaN);

    if (!name || isNaN(birthDate)) {
        return res.status(400).json({ success: false, error: 'Name and date of birth are required' });
    }
    if (inMemoryUsers.has(phone)) {
        return res.status(409).json({ success: false, error: 'This phone already has an account' });
    }

    const user = {
        id: `user_${uuidv4()}`,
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
        isOnline: false,
        canReceiveAlerts: true,
        alertsSent: 0,
        alertsResponded: 0,
        createdAt: new Date()
    };
    inMemoryUsers.set(phone, user);
    res.status(201).json({ success: true, user: describeUser(user) });
});

// Send this user's alerts to the device, even while the app is closed
app.post('/api/users/push-subscription', (req, res) => {
    const user = inMemoryUsers.get(req.session.phone);
    const subscription = push.cleanSubscription(req.body?.subscription);
    if (!user || !subscription) {
        return res.status(400).json({ success: false, error: 'Invalid subscription' });
    }
    push.addDevice(user, req.session.id, subscription);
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
app.use('/api/users', userRoutes);
app.use('/api/alerts', alertRoutes);

// ============ SOCKET.IO ============

// Only logged-in users may connect. The phone always comes from the session.
io.use((socket, next) => {
    const session = auth.getSession(socket.handshake.auth?.token);
    if (!session) return next(new Error('unauthorized'));
    socket.userPhone = session.phone;
    socket.join(`session:${session.id}`);
    next();
});

io.on('connection', (socket) => {
    // Answers the client's request: always through the acknowledgement when it asked
    // for one, and through the named event for clients that listen for that instead.
    const reply = (ack, event, payload) => {
        socket.emit(event, payload);
        if (typeof ack === 'function') ack(payload);
    };

    console.log('🔌 User connected:', socket.id);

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
            
            socket.userId = user.id;
            activeSockets.set(user.id, socket.id);
            
            console.log(`✅ User online: ${user.id}`);
            
            // Count nearby helpers
            let nearbyCount = 0;
            if (location) {
                inMemoryUsers.forEach((u, p) => {
                    if (p !== phone && u.isOnline && u.currentLocation) {
                        const dist = GeoService.calculateDistance(
                            location.lat, location.lng,
                            u.currentLocation.lat, u.currentLocation.lng
                        );
                        if (dist <= WIDE_KM) nearbyCount++;
                    }
                });
            }
            
            // Lets the sender pick their alert back up (and cancel it) after a reload
            const ownAlert = Array.from(inMemoryAlerts.values())
                .filter(a => a.status === 'active' && a.senderPhone === phone)
                .pop();

            const pendingAlert = findPendingAlert(user);

            reply(ack, 'registered', {
                success: true,
                userId: user.id,
                nearbyCount,
                pendingAlert: pendingAlert ? describeRequest(pendingAlert, user) : null,
                journey: findJourney(user),
                activeAlert: ownAlert ? {
                    alertId: ownAlert.alertId,
                    responders: ownAlert.responders.map(describeResponder)
                } : null
            });
        } catch (error) {
            console.error('Registration error:', error);
            reply(ack, 'registered', { success: false, error: error.message });
        }
    });

    // Update location
    socket.on('update-location', (data, ack) => {
        try {
            const user = inMemoryUsers.get(socket.userPhone);
            const location = cleanLocation(data?.location);
            if (!user || !location) return;

            user.currentLocation = { ...location, timestamp: new Date() };
            user.lastActive = new Date();
            shareProgress(user);
            if (typeof ack === 'function') ack({ success: true, journey: findJourney(user) });
        } catch (error) {
            console.error('Update location error:', error);
        }
    });

    // Send SOS alert
    socket.on('send-sos', (data, ack) => {
        try {
            const sender = inMemoryUsers.get(socket.userPhone);
            if (!sender) {
                reply(ack, 'alert-error', { success: false, error: 'Sender not found' });
                return;
            }

            const location = cleanLocation(data?.location);
            if (!location) {
                reply(ack, 'alert-error', { success: false, error: 'Your location is not valid' });
                return;
            }

            const type = Object.hasOwn(ALERT_TYPES, data.type) ? data.type : 'other';
            // The street address follows once it is found: an SOS never waits for it
            const address = `${location.lat.toFixed(5)}, ${location.lng.toFixed(5)}`;
            const alertId = uuidv4();
            const alert = {
                alertId,
                type,
                priority: type === 'medical' ? 'critical' : 'high',
                senderId: sender.id,
                senderName: sender.name,
                senderPhone: sender.phone,
                location: {
                    lat: location.lat,
                    lng: location.lng,
                    address
                },
                description: cleanText(data.description, 1000),
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 60 * 60 * 1000),
                status: 'active',
                recipients: [],
                responders: [],
                withdrawn: [], // phones of people who accepted and then could not come
                totalNotified: 0
            };

            // Store alert
            inMemoryAlerts.set(alertId, alert);
            console.log(`🚨 SOS Alert created: ${alertId}`);

            alertHelpers(alert, NEAR_KM);
            if (alert.recipients.length === 0) {
                alertHelpers(alert, WIDE_KM); // nobody close by, so there is nobody to wait for
            } else {
                scheduleWidening(alert);
            }
            const notifiedCount = alert.recipients.length;
            sender.alertsSent = (sender.alertsSent || 0) + 1;
            
            console.log(`🚨 SOS ${alertId} notified ${notifiedCount} nearby users`);

            reply(ack, 'alert-sent', {
                success: true,
                alertId,
                helpersNotified: notifiedCount,
                onlineNotified: notifiedCount
            });

            findAddress(location).then(found => {
                if (!found) return;
                alert.location.address = found;
                alert.streetAddress = found;
                notifyHelpers(alert, 'alert-address', { alertId, address: found });
                if (alert.status !== 'active') return;
                new Set(alert.recipients.map(r => r.phone)).forEach(phone => push.pushTo(inMemoryUsers.get(phone), {
                    title: '🆘 SOS alert', body: describeNeed(alert), alertId
                }));
            });
        } catch (error) {
            console.error('Send SOS error:', error);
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

            const { km, distance, eta } = GeoService.describeTrip(responder.currentLocation, alert.location);

            // The same alert can be accepted from the pop-up and from Live Alerts
            const alreadyResponding = alert.responders.some(r => r.phone === responder.phone);
            if (!alreadyResponding) {
                alert.responders.push({
                    userId: responder.id,
                    name: responder.name,
                    phone: responder.phone,
                    distance: km,
                    eta: eta.minutes,
                    location: responder.currentLocation,
                    updatedAt: Date.now(),
                    wasNear: km !== null && km <= ALMOST_THERE_KM, // so close already: no need to announce it
                    status: 'coming'
                });
                responder.alertsResponded = (responder.alertsResponded || 0) + 1;
            }

            // Notify sender
            const sender = inMemoryUsers.get(alert.senderPhone);
            if (!alreadyResponding && sender && sender.socketId) {
                io.to(sender.socketId).emit('help-coming', { alertId, ...describeResponder(alert.responders.at(-1)) });
            }

            if (!alreadyResponding) {
                push.pushTo(sender, { title: '✅ Help is coming', body: `${responder.name} is on the way. ETA: ${eta.formatted}`, alertId });
            }

            reply(ack, 'navigation-data', { success: true, ...describeJourney(alert, responder) });

            console.log(`🚗 ${responder.id} is responding to alert ${alertId}`);
        } catch (error) {
            console.error('Respond error:', error);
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

            alert.responders = alert.responders.filter(r => r !== responder);
            alert.withdrawn.push(responder.phone);

            const remaining = alert.responders.length;
            // Time was lost, so ask everyone in the wider area now
            const added = remaining === 0 ? alertHelpers(alert, WIDE_KM) : 0;
            const people = (count) => `${count} ${count === 1 ? 'helper' : 'helpers'}`;
            let message = `${responder.name} can no longer come. `;
            if (remaining > 0) message += `${people(remaining)} ${remaining === 1 ? 'is' : 'are'} still coming.`;
            else if (added > 0) message += `Nobody else is coming yet: ${added} more ${added === 1 ? 'helper' : 'helpers'} alerted.`;
            else message += 'Nobody else is coming yet. Call emergency services.';

            const sender = inMemoryUsers.get(alert.senderPhone);
            if (sender?.socketId) {
                io.to(sender.socketId).emit('responder-withdrew', { alertId, responderPhone: responder.phone, message });
            }
            push.pushTo(sender, { title: '⚠️ A helper can no longer come', body: message, alertId });

            reply(ack, 'response-withdrawn', { success: true, alertId });
            console.log(`↩️ ${responder.userId} can no longer come to alert ${alertId}`);
        } catch (error) {
            console.error('Withdraw error:', error);
            reply(ack, 'response-error', { success: false, error: error.message });
        }
    });

    // Whether a helper's device really made a sound
    socket.on('siren-status', (data) => {
        console.log(`🔔 Siren${data?.test ? ' test' : ''}: ${data?.playing ? 'playing' : 'BLOCKED'}, app ${data?.visible ? 'on screen' : 'in background'} (${socket.userId})`);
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

            if (responder.status !== 'arrived') {
                responder.status = 'arrived';
                responder.arrivedAt = new Date();

                const sender = inMemoryUsers.get(alert.senderPhone);
                if (sender?.socketId) {
                    io.to(sender.socketId).emit('responder-arrived', { alertId, ...describeResponder(responder) });
                }
                push.pushTo(sender, {
                    title: '📍 Help has arrived',
                    body: `${responder.name} has arrived. Phone: ${responder.phone}`,
                    alertId
                });
                console.log(`🎉 ${responder.userId} arrived at alert ${alertId}`);
            }

            reply(ack, 'arrived-confirmed', { success: true, alertId });
        } catch (error) {
            console.error('Mark arrived error:', error);
            reply(ack, 'response-error', { success: false, error: error.message });
        }
    });

    // Cancel alert
    socket.on('cancel-alert', (data, ack) => {
        try {
            const { alertId } = data || {};
            const alert = inMemoryAlerts.get(alertId);

            if (!alert || alert.senderPhone !== socket.userPhone) {
                reply(ack, 'alert-error', { success: false, error: 'Alert not found' });
                return;
            }

            alert.status = 'cancelled';

            notifyHelpers(alert, 'alert-cancelled', { alertId });
            new Set(alert.recipients.map(r => r.phone)).forEach(phone => push.pushTo(inMemoryUsers.get(phone), {
                title: 'Alert cancelled', body: `${alert.senderName} no longer needs help.`, alertId
            }));

            reply(ack, 'alert-cancelled-confirmed', { success: true, alertId });
            console.log(`❌ Alert ${alertId} cancelled`);
        } catch (error) {
            console.error('Cancel alert error:', error);
            reply(ack, 'alert-error', { success: false, error: error.message });
        }
    });

    // Disconnect
    socket.on('disconnect', () => {
        console.log('🔌 User disconnected:', socket.id);
        
        if (socket.userPhone) {
            const user = inMemoryUsers.get(socket.userPhone);
            // Ignore an old connection closing after the user has already reconnected
            if (user && user.socketId === socket.id) {
                user.isOnline = false;
                user.socketId = null;
                user.lastActive = new Date();
                activeSockets.delete(socket.userId);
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
        mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'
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

// Serve main HTML
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '../client/index.html'));
});

// Error handling
app.use((err, req, res, next) => {
    console.error(err.stack);
    res.status(500).json({ success: false, error: 'Something went wrong!' });
});

const PORT = process.env.PORT || 3000;

async function start() {
    await storage.start();
    const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey } = process.env;
    if (publicKey && privateKey) settings.set('pushKeys', { publicKey, privateKey });
    else if (!settings.has('pushKeys')) settings.set('pushKeys', push.createKeys());
    push.useKeys(settings.get('pushKeys'));

    server.listen(PORT, () => {
        console.log('🆘 ╔══════════════════════════════════════╗');
        console.log('🆘 ║     rubiSOS Server Running!          ║');
        console.log('🆘 ╠══════════════════════════════════════╣');
        console.log(`🆘 ║  Port: ${PORT}                          ║`);
        console.log(`🆘 ║  Local: http://localhost:${PORT}        ║`);
        console.log('🆘 ╚══════════════════════════════════════╝');
    });
}

start().catch(error => {
    // Without its data the server must not start. The hosting provider then keeps the old version running.
    console.error('Could not start:', error.message);
    process.exit(1);
});

process.on('SIGTERM', async () => {
    console.log('SIGTERM received, saving before shutting down');
    server.close();
    await storage.stop();
    process.exit(0);
});
