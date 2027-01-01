// services/availability.js - Whether someone wants to be asked to help right now
const PAUSE_FOR = 8 * 60 * 60 * 1000;
const isPaused = (user, now = Date.now()) => user.pausedUntil > now;

// The user's own setting, unless they or the emergency center paused it
const isAvailable = (user, now) => user.canReceiveAlerts !== false && !isPaused(user, now);

module.exports = { PAUSE_FOR, isPaused, isAvailable };
