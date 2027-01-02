// services/delete-account.js - Forgets a person
//
// The alerts they were part of stay, as they belong to others too and count in the statistics. Their name, number,
// words and exact place are taken out of them, and out of the emergency center's record of who looked.
const NAME = 'Deleted account';

// Someone may be counting on them right now. Returns what to do first, or null.
function findReasonToStay({ phone }, alerts) {
    const active = Array.from(alerts.values()).filter(alert => alert.status === 'active');
    if (active.some(alert => alert.senderPhone === phone)) return 'Your SOS is still active. End it first.';
    if (active.some(alert => alert.responders.some(r => r.phone === phone))) {
        return "You are helping someone. Arrive and end the alert, or tell them you can't come, first.";
    }
    return null;
}

function forgetSender(alert) {
    const { lat, lng } = alert.location;
    Object.assign(alert, {
        senderId: null, senderName: NAME, senderPhone: null, description: '', streetAddress: null, endedBy: null,
        location: { lat: Number(lat.toFixed(2)), lng: Number(lng.toFixed(2)), address: 'Removed' } // about 1 km
    });
    // The center's notes are about them
    alert.timeline.forEach(event => { if (event.text) event.text = 'Removed'; });
    if (alert.end?.text) alert.end.text = 'Removed';
}

function forgetHelper(alert, { phone, id, name }) {
    alert.recipients.filter(r => r.phone === phone).forEach(r => Object.assign(r, { userId: null, phone: null }));
    alert.withdrawn = alert.withdrawn.filter(other => other !== phone);
    const helper = alert.responders.find(r => r.phone === phone);
    if (helper) Object.assign(helper, { userId: null, name: NAME, phone: null, location: null, knowsEnd: true });
    // Two helpers can have the same name: then it stays, for the other one
    if (!alert.responders.some(r => r.name === name)) {
        alert.timeline.forEach(event => { if (event.name === name) event.name = NAME; });
    }
    if (alert.end?.helperPhone === phone) Object.assign(alert.end, { helperPhone: null, helperName: NAME });
    if (alert.senderId !== id && alert.endedBy === name) alert.endedBy = NAME;
}

function deleteAccount(user, { users, alerts, settings, centerLog }) {
    const own = new Set();
    alerts.forEach(alert => {
        if (alert.senderPhone === user.phone) {
            own.add(alert.alertId);
            forgetSender(alert);
        }
        forgetHelper(alert, user);
    });

    const escaped = user.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const mention = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'gu');
    centerLog.forEach(entry => {
        if (own.has(entry.alertId)) entry.subject = NAME;
        entry.action = entry.action.replace(/(?<=the number of |paused alerts for |the pause of |looked up |mode on for |blocked |the report about ).*/, text => text.replace(mention, NAME));
    });

    const testMode = settings.get('testMode');
    if (testMode?.phones) testMode.phones = testMode.phones.filter(phone => phone !== user.phone);
    users.delete(user.phone);
}

module.exports = { deleteAccount, findReasonToStay };
