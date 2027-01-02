// routes/account.js - The logged-in user's settings, profile and history, and who is nearby.
// They run behind the session check in index.js, which sets req.session.
const express = require('express');
const ALERT_TYPES = require('../../client/alert-types');
const { withJoined } = require('../services/types');
const GeoService = require('../services/geolocation');
const { isPaused, PAUSE_FOR } = require('../services/availability');
const { cleanSleep, isAsleep } = require('../services/sleep');

function createAccountRoutes({ users, alerts, describeUser, findNearby, countNearby, cleanText }) {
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
        const { canReceiveAlerts, pushEnabled, alertTypes, sleep, isPaused: wantsPause } = req.body || {};
        const isSwitch = value => value === undefined || typeof value === 'boolean';
        const areTypes = alertTypes === undefined
            || (Array.isArray(alertTypes) && alertTypes.every(type => typeof type === 'string' && Object.hasOwn(ALERT_TYPES, type)));
        if (!isSwitch(canReceiveAlerts) || !isSwitch(pushEnabled) || !areTypes || !isSwitch(wantsPause)
            || (sleep !== undefined && !cleanSleep(sleep || {}))) return refuse(res, 400, 'These settings are not valid');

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

    // Alerts this user sent, or said they would come to
    alertRoutes.get('/history', (req, res) => {
        const { phone } = req.user;
        const history = Array.from(alerts.values())
            .filter(alert => alert.senderPhone === phone || alert.responders.some(r => r.phone === phone))
            .sort((a, b) => b.createdAt - a.createdAt)
            .map(alert => ({
                type: alert.type,
                status: alert.status,
                isMine: alert.senderPhone === phone,
                senderName: alert.senderName,
                address: alert.location.address,
                responderCount: alert.responders.length,
                createdAt: alert.createdAt
            }));
        res.json({ success: true, alerts: history });
    });

    return { users: userRoutes, alerts: alertRoutes };
}

module.exports = createAccountRoutes;
