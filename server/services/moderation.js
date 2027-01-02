// services/moderation.js - Reports about people, people who are kept apart, and blocked accounts
//
// user.apart: ids of people this user does not want to meet again. It works both ways.
// user.blocked: { at, why } once the emergency center has blocked them.
// Someone who deletes their account could come back with a clean slate. So their number is kept, scrambled with a
// secret key, while they are blocked or a report about them is open. Nothing else is.
const crypto = require('crypto');
const REPORT_REASONS = require('../../client/report-reasons');
const { isBlocked } = require('./availability');

const DAY = 24 * 60 * 60 * 1000;
const MAX_REPORTS_PER_DAY = 20;
const areApart = (a, b) => Boolean(a.apart?.includes(b.id) || b.apart?.includes(a.id));

function createModeration({ users, alerts, reports, blockedNumbers, settings, cleanText, dropHelper }) {
    const scramble = (phone) => {
        if (!settings.has('numberKey')) settings.set('numberKey', crypto.randomBytes(32).toString('hex'));
        return crypto.createHmac('sha256', settings.get('numberKey')).update(phone).digest('hex');
    };
    const findById = (id) => (id ? Array.from(users.values()).find(user => user.id === id) : undefined);
    const findReported = ({ aboutId, aboutNumber }) => findById(aboutId)
        || (aboutNumber && Array.from(users.values()).find(user => scramble(user.phone) === aboutNumber)) || undefined;
    const isNumberBlocked = (phone) => blockedNumbers.size > 0 && blockedNumbers.has(scramble(phone));
    const isReported = (reporter, about, alertId) => Array.from(reports.values())
        .some(r => r.reporterId === reporter.id && r.aboutId === about.id && r.alertId === alertId);

    // Whom this user met in an alert: its helpers, or the person who sent it
    function findPeople(alert, { phone }) {
        const helpers = [...alert.responders.map(r => r.phone), ...alert.withdrawn];
        const isInvolved = helpers.includes(phone) || alert.recipients.some(r => r.phone === phone);
        const phones = alert.senderPhone === phone ? helpers : isInvolved ? [alert.senderPhone] : [];
        return [...new Set(phones)].map(other => users.get(other)).filter(Boolean);
    }

    function keepApart(user, other) {
        user.apart = [...new Set([...(user.apart || []), other.id])];
        alerts.forEach(alert => {
            if (alert.status !== 'active') return;
            if (alert.senderPhone === user.phone) dropHelper(alert, other);
            // Not asked again either
            const asked = alert.senderPhone === other.phone && alert.recipients.find(r => r.phone === user.phone);
            if (asked) asked.declinedAt = asked.declinedAt || Date.now();
        });
    }

    // Returns what is wrong, or null when the report is made
    function report(reporter, { alertId, personId, reason, text, isApart }) {
        const alert = alerts.get(alertId);
        const about = alert && findPeople(alert, reporter).find(person => person.id === personId);
        if (!about) return 'You can only report someone you met in an alert';
        if (typeof reason !== 'string' || !Object.hasOwn(REPORT_REASONS, reason)) return 'Choose what is wrong';
        if (isReported(reporter, about, alertId)) return 'You have reported this already';
        const recent = Array.from(reports.values()).filter(r => r.reporterId === reporter.id && Date.now() - r.at < DAY);
        if (recent.length >= MAX_REPORTS_PER_DAY) return 'You have sent many reports today. Please try again tomorrow';
        const id = crypto.randomUUID();
        reports.set(id, {
            id, at: Date.now(), reporterId: reporter.id, aboutId: about.id, alertId, reason, text: cleanText(text, 1000), status: 'open'
        });
        if (isApart === true) keepApart(reporter, about);
        return null;
    }

    function closeReport(report, outcome) {
        Object.assign(report, { status: 'closed', outcome, closedAt: Date.now() });
        if (report.aboutNumber) Object.assign(report, { aboutNumber: null, text: '' }); // their account is gone
    }

    function block(user, why) {
        user.blocked = { at: Date.now(), why };
        alerts.forEach(alert => { if (alert.status === 'active') dropHelper(alert, user); });
        reports.forEach(r => { if (r.status === 'open' && findReported(r) === user) closeReport(r, 'blocked'); });
    }

    // They were reported, and deleted their account before anyone looked
    function blockNumber(number) {
        blockedNumbers.set(number, { at: Date.now() });
        reports.forEach(r => { if (r.status === 'open' && r.aboutNumber === number) closeReport(r, 'blocked'); });
    }

    // id: of an account, or the scrambled number of one that was deleted. Returns a name for the record, or null.
    function unblock(id) {
        const user = findById(id);
        if (user && isBlocked(user)) {
            delete user.blocked;
            return user.name;
        }
        return blockedNumbers.delete(id) ? 'Deleted account' : null;
    }

    // Before an account is deleted
    function forget(user) {
        if (isBlocked(user)) blockedNumbers.set(scramble(user.phone), { at: user.blocked.at });
        users.forEach(other => { if (other.apart) other.apart = other.apart.filter(id => id !== user.id); });
        reports.forEach(r => {
            if (r.reporterId === user.id) Object.assign(r, { reporterId: null, text: '' });
            if (r.aboutId === user.id) Object.assign(r, { aboutId: null, ...(r.status === 'open' ? { aboutNumber: scramble(user.phone) } : { text: '' }) });
        });
    }

    return { findById, findReported, findPeople, isReported, isNumberBlocked, report, closeReport, block, blockNumber, unblock, forget };
}

module.exports = { createModeration, areApart };
