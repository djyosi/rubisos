// services/sleep.js - When someone sleeps, so that an SOS asks the people who are awake first
//
// user.sleep: { isOn, from: '23:00', to: '07:00', canWake }. Someone who never chose has the default.
// canWake: may be woken when nobody else can help.
const DEFAULT_SLEEP = { isOn: process.env.SLEEP_DEFAULT !== 'off', from: '23:00', to: '07:00', canWake: true };
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const isTimeZone = (zone) => {
    if (typeof zone !== 'string' || zone.length > 100) return false;
    try { return Boolean(new Intl.DateTimeFormat('en', { timeZone: zone })); } catch { return false; }
};

const sleepOf = (user) => user.sleep || DEFAULT_SLEEP;

// Returns valid sleep times, or null
function cleanSleep({ isOn, from, to, canWake } = {}) {
    const areTimes = [from, to].every(time => typeof time === 'string' && TIME.test(time));
    if (typeof isOn !== 'boolean' || typeof canWake !== 'boolean' || !areTimes || from === to) return null;
    return { isOn, from, to, canWake };
}

// The time of day comes from the phone's time zone. Without one we cannot know, so they count as awake.
function isAsleep(user, now = Date.now()) {
    const { isOn, from, to } = sleepOf(user);
    if (!isOn || !user.timeZone) return false;
    const time = new Intl.DateTimeFormat('en-GB', {
        timeZone: user.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(now);
    return from < to ? time >= from && time < to : time >= from || time < to;
}

const canWake = (user) => sleepOf(user).canWake;

module.exports = { isTimeZone, sleepOf, cleanSleep, isAsleep, canWake };
