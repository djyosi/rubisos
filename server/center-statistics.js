// center-statistics.js - What the emergency center can learn from past alerts
const ALERT_TYPES = require('../client/alert-types');
const GeoService = require('./services/geolocation');

const DAY = 24 * 60 * 60 * 1000;
const PERIODS = [7, 30, 365]; // days
const AREA_DEGREES = 0.018; // about 2 km
const HELPERS_WITHIN_KM = 3; // as far as an SOS goes by itself
const FEW_HELPERS = 3; // fewer than an alert asks for
const LOCATIONS_COUNT_FOR = 30 * DAY;
const MAX_AREAS = 15;

const isTimeZone = (zone) => {
    try { return Boolean(new Intl.DateTimeFormat('en', { timeZone: zone })); } catch { return false; }
};

const isFalseAlarm = ({ status, end }) => (
    status !== 'active' && (end ? end.reason === 'false-alarm' || end.why === 'false-alarm' : status === 'cancelled')
);

function median(values) {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return Math.round(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
}

// The area without the street: "Islington, London, N1 1AA, United Kingdom"
function nameArea({ streetAddress }) {
    const parts = (streetAddress || '').replace(/^Near /, '').split(', ').filter(Boolean);
    return parts.length > 2 ? parts.slice(1).join(', ') : parts.join(', ');
}

function findAreas(alerts, users, now) {
    const areas = new Map();
    alerts.forEach(alert => {
        const row = Math.floor(alert.location.lat / AREA_DEGREES);
        const lat = (row + 0.5) * AREA_DEGREES;
        const width = AREA_DEGREES / Math.max(Math.cos(lat * Math.PI / 180), 0.01);
        const column = Math.floor(alert.location.lng / width);
        const key = `${row}/${column}`;
        const area = areas.get(key) || { lat, lng: (column + 0.5) * width, name: '', alerts: 0 };
        area.alerts += 1;
        area.name = nameArea(alert) || area.name; // from the latest alert that has an address
        areas.set(key, area);
    });

    const helpers = Array.from(users.values()).filter(({ currentLocation, canReceiveAlerts }) => (
        currentLocation && canReceiveAlerts !== false && now - currentLocation.timestamp < LOCATIONS_COUNT_FOR
    ));
    return Array.from(areas.values(), area => {
        const count = helpers.filter(({ currentLocation: { lat, lng } }) => (
            GeoService.calculateDistance(area.lat, area.lng, lat, lng) <= HELPERS_WITHIN_KM
        )).length;
        return { ...area, helpers: count, hasFewHelpers: count < FEW_HELPERS };
    }).sort((a, b) => b.alerts - a.alerts || a.helpers - b.helpers).slice(0, MAX_AREAS);
}

// Alerts from the test mode are left out. False alarms appear only in their own number. Times are in seconds.
function describeStatistics({ alerts, users, days, zone, now = Date.now() }) {
    const recent = Array.from(alerts.values()).filter(a => !a.testers && now - a.createdAt < days * DAY);
    const real = recent.filter(a => !isFalseAlarm(a));
    const ended = real.filter(a => a.status !== 'active');

    // Alerts from before times were kept have no timeline
    const secondsUntil = (type) => real.flatMap(({ createdAt, timeline }) => {
        const event = timeline.find(e => e.type === type);
        return event ? [(event.at - createdAt) / 1000] : [];
    });
    const summarize = (times) => ({ median: median(times), count: times.length });
    const wasAccepted = ({ responders, timeline }) => responders.length > 0 || timeline.some(e => e.type === 'coming');

    const part = (options) => {
        const format = new Intl.DateTimeFormat('en-GB', { timeZone: zone, ...options });
        return (date) => format.format(date);
    };
    const hourOf = part({ hour: '2-digit', hourCycle: 'h23' });
    const dayOf = part({ weekday: 'short' });
    const countBy = (names, nameOf) => names.map(name => ({ name, count: real.filter(a => nameOf(a) === name).length }));

    return {
        days,
        total: real.length,
        falseAlarms: recent.length - real.length,
        ended: ended.length,
        withoutHelp: ended.filter(a => !wasAccepted(a)).length,
        accepted: summarize(secondsUntil('coming')),
        arrived: summarize(secondsUntil('arrived')),
        byType: countBy(Object.keys(ALERT_TYPES), a => a.type),
        byDay: countBy(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], a => dayOf(a.createdAt)),
        byHour: countBy(Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0')), a => hourOf(a.createdAt)),
        areas: findAreas(real, users, now)
    };
}

module.exports = { describeStatistics, isTimeZone, PERIODS };
