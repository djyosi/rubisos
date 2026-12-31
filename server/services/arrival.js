// services/arrival.js - Whether a helper's location says that they are with the caller
const GeoService = require('./geolocation');

const NEARBY_KM = 0.3;
const ARRIVED_METRES = 50;      // for someone who says that they have arrived
const WEAK_GPS_METRES = 50;     // at most this much more, when the phones say that their position is less exact
const USELESS_METRES = 100;     // a position that may be this far off confirms nothing
const STAYS_WITHIN_METRES = 30; // for someone who says nothing, but stays there
const GOOD_ACCURACY = 50;
const FRESH_FOR = 2 * 60 * 1000;

// helper: { lat, lng, accuracy, timestamp } or nothing. caller: { lat, lng, accuracy, oldSince }.
function checkArrival(helper, caller, now = Date.now()) {
    const { km, distance } = GeoService.describeTrip(helper, caller);
    if (km === null || now - new Date(helper.timestamp) > FRESH_FOR) {
        return { isThere: false, isClose: false, reason: "We don't know where you are. Turn on location for this app and try again." };
    }
    const metres = km * 1000;
    const { accuracy: helperError = 0 } = helper;
    const { accuracy: callerError = 0 } = caller;
    if (helperError > USELESS_METRES) {
        return { isThere: false, isClose: false, reason: `Your phone knows your position only to about ${GeoService.formatDistance(helperError / 1000)}. Turn on precise location, or go outside.` };
    }
    if (caller.oldSince || callerError > USELESS_METRES) {
        return { isThere: false, isClose: false, reason: "Their phone doesn't know its position well enough." };
    }
    return {
        isThere: metres <= ARRIVED_METRES + Math.min(helperError + callerError, WEAK_GPS_METRES),
        isClose: metres <= STAYS_WITHIN_METRES && Math.max(helperError, callerError) <= GOOD_ACCURACY,
        reason: `Your phone's location is ${distance} away from them.`
    };
}

module.exports = { checkArrival, NEARBY_KM };
