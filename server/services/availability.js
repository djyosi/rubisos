// services/availability.js - Whether someone wants to be asked to help right now
const isPaused = (user, now = Date.now()) => user.pausedUntil > now;

// The user's own setting, unless the emergency center gave them a break
const isAvailable = (user, now) => user.canReceiveAlerts !== false && !isPaused(user, now);

module.exports = { isPaused, isAvailable };
