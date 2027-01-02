// services/availability.js - Whether someone may help others, and wants to be asked right now
const PAUSE_FOR = 8 * 60 * 60 * 1000;
const isPaused = (user, now = Date.now()) => user.pausedUntil > now;

const ADULT_AGE = 18;
// Only when they told us their date of birth
function isUnderage({ dateOfBirth }, now = Date.now()) {
    if (!dateOfBirth) return false;
    const birthday = new Date(dateOfBirth);
    return birthday.setUTCFullYear(birthday.getUTCFullYear() + ADULT_AGE) > now;
}

// Helpers are adults who said so. Anyone may ask for help, unless the emergency center blocked them.
// isAdult: true, false, or undefined while they have not answered
const isBlocked = (user) => Boolean(user.blocked);
const mayHelp = (user) => user.isAdult === true && !isBlocked(user);

// The user's own setting, unless they or the emergency center paused it
const isAvailable = (user, now) => mayHelp(user) && user.canReceiveAlerts !== false && !isPaused(user, now);

module.exports = { PAUSE_FOR, isPaused, isAvailable, isUnderage, isBlocked, mayHelp };
