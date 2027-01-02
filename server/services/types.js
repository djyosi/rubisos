// services/types.js - Types of SOS that were joined into another one (joinedInto in client/alert-types.js)
const ALERT_TYPES = require('../../client/alert-types');

const ALL = Object.keys(ALERT_TYPES);
const currentType = (type) => ALERT_TYPES[type].joinedInto || type;

// The types this person wants to be asked about, from those offered now
const typesOf = (user) => [...new Set((user.alertTypes || ALL).map(currentType))];

// For saving a choice: also the types joined into it, so that they can be offered again later
const withJoined = (types) => ALL.filter(type => types.includes(type) || types.includes(currentType(type)));

module.exports = { currentType, typesOf, withJoined };
