// routes/account.js - The logged-in user's settings, profile and history, and who is nearby.
// They run behind the session check in index.js, which sets req.session.
const express = require('express');
const ALERT_TYPES = require('../../client/alert-types');
const { withJoined } = require('../services/types');
const GeoService = require('../services/geolocation');
const { isPaused, isUnderage, PAUSE_FOR } = require('../services/availability');
const log = require('../services/log');
const { cleanSleep, isAsleep } = require('../services/sleep');

function createAccountRoutes({ users, alerts, describeUser, findNearby, countNearby, cleanText, moderation }) {
    const userRoutes = express.Router();
    const alertRoutes = express.Router();
    const refuse = (res, status, error) => res.status(status).json({ success: false, error });

    // Everything here is about the user's own account
    const findUser = (req, res, next) => {
        req.user = users.get(req.session.phone);
        if (!req.user) return refuse(res, 404, 'Please register first');
        next();
    };
    userRoutes.use(findUser);
    alertRoutes.use(findUser);

    userRoutes.patch('/settings', (req, res) => {
        const { canReceiveAlerts, pushEnabled, alertTypes, sleep, isPaused: wantsPause, isAdult } = req.body || {};
        const isSwitch = value => value === undefined || typeof value === 'boolean';
        const areTypes = alertTypes === undefined
            || (Array.isArray(alertTypes) && alertTypes.every(type => typeof type === 'string' && Object.hasOwn(ALERT_TYPES, type)));
        if (!isSwitch(canReceiveAlerts) || !isSwitch(pushEnabled) || !isSwitch(isAdult) || !areTypes || !isSwitch(wantsPause)
            || (sleep !== undefined && !cleanSleep(sleep || {}))) return refuse(res, 400, 'These settings are not valid');

        if (isAdult && isUnderage(req.user)) return refuse(res, 400, 'Your date of birth says that you are under 18');
        if (canReceiveAlerts && !(isAdult ?? req.user.isAdult)) return refuse(res, 400, 'Only people of 18 or older can help others');
        if (isAdult !== undefined && isAdult !== req.user.isAdult) Object.assign(req.user, { isAdult, answeredAgeAt: Date.now() });

        // During a break the switch shows "off". Saving that changes nothing,
        // so the break still ends by itself. Switching it on ends the break.
        if (canReceiveAlerts !== undefined && (canReceiveAlerts || !isPaused(req.user))) {
            req.user.canReceiveAlerts = canReceiveAlerts;
            delete req.user.pausedUntil;
        }
        if (wantsPause === true) req.user.pausedUntil = Date.now() + PAUSE_FOR;
        if (wantsPause === false) delete req.user.pausedUntil;
        if (sleep !== undefined) req.user.sleep = cleanSleep(sleep);
        if (pushEnabled !== undefined) req.user.pushEnabled = pushEnabled;
        if (alertTypes !== undefined) req.user.alertTypes = withJoined(alertTypes);
        res.json({ success: true, user: describeUser(req.user) });
    });

    userRoutes.patch('/profile', (req, res) => {
        const { name, email, bloodType, medicalNotes, emergencyContact, shareMedical } = req.body || {};
        if (name !== undefined && !cleanText(name, 100)) return refuse(res, 400, 'Your name cannot be empty');

        if (shareMedical !== undefined) req.user.shareMedical = shareMedical === true;
        if (name !== undefined) req.user.name = cleanText(name, 100);
        if (email !== undefined) req.user.email = cleanText(email, 200);
        if (bloodType !== undefined) req.user.bloodType = cleanText(bloodType, 3);
        if (medicalNotes !== undefined) req.user.medicalNotes = cleanText(medicalNotes, 2000);
        if (emergencyContact !== undefined) {
            req.user.emergencyContact = {
                name: cleanText(emergencyContact?.name, 100),
                phone: cleanText(emergencyContact?.phone, 20)
            };
        }
        res.json({ success: true, user: describeUser(req.user) });
    });

    // How far helpers are, but not who they are: users do not know each other
    userRoutes.get('/nearby', (req, res) => {
        const helpers = findNearby(req.user)
            .filter(user => !isAsleep(user)) // only their number: where people sleep is nobody's business
            .map(user => ({
                km: GeoService.describeTrip(user.currentLocation, req.user.currentLocation).km, isOnline: Boolean(user.isOnline)
            }))
            .sort((a, b) => a.km - b.km)
            .map(({ km, isOnline }) => ({ distance: km.toFixed(1), isOnline }));
        res.json({ success: true, count: helpers.length, asleepCount: countNearby(req.user).asleepCount, helpers });
    });

    // Something is wrong with a person they met in an alert. That person is never told who reported them.
    userRoutes.post('/reports', (req, res) => {
        const problem = moderation.report(req.user, req.body || {});
        if (problem) return refuse(res, 400, problem);
        const { alertId, personId, reason, isApart } = req.body;
        log.info('🚩 person reported', {
            user: log.describeId(req.user.id), about: log.describeId(personId), sos: log.describeId(alertId), reason, apart: isApart === true
        });
        res.status(201).json({ success: true, user: describeUser(req.user) });
    });

    // They may meet again
    userRoutes.delete('/apart/:id', (req, res) => {
        req.user.apart = (req.user.apart || []).filter(id => id !== req.params.id);
        res.json({ success: true, user: describeUser(req.user) });
    });

    // Alerts this user sent, or said they would come to. Those they were only asked about stay for a week, without
    // the address, so that they can be reported.
    const SHOW_ASKED_FOR = 7 * 24 * 60 * 60 * 1000;
    const findRole = (alert, phone) => {
        if (alert.senderPhone === phone) return 'sender';
        if (alert.responders.some(r => r.phone === phone)) return 'helper';
        const wasAsked = alert.withdrawn.includes(phone) || alert.recipients.some(r => r.phone === phone);
        return wasAsked && Date.now() - alert.createdAt < SHOW_ASKED_FOR ? 'asked' : null;
    };
    alertRoutes.get('/history', (req, res) => {
        const { phone } = req.user;
        const history = Array.from(alerts.values())
            .filter(alert => findRole(alert, phone))
            .sort((a, b) => b.createdAt - a.createdAt)
            .map(alert => ({
                alertId: alert.alertId,
                role: findRole(alert, phone),
                people: moderation.findPeople(alert, req.user)
                    .map(person => ({ id: person.id, name: person.name, isReported: moderation.isReported(req.user, person, alert.alertId) })),
                type: alert.type,
                status: alert.status,
                isMine: alert.senderPhone === phone,
                senderName: alert.senderName,
                address: findRole(alert, phone) === 'asked' ? null : alert.location.address,
                responderCount: alert.responders.length,
                createdAt: alert.createdAt
            }));
        res.json({ success: true, alerts: history });
    });

    return { users: userRoutes, alerts: alertRoutes };
}

module.exports = createAccountRoutes;
