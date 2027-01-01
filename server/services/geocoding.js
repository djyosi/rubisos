// services/geocoding.js - Turns a position into a street address, using OpenStreetMap
const axios = require('axios');
const log = require('./log');

const GEOCODER_URL = process.env.GEOCODER_URL || 'https://nominatim.openstreetmap.org';

// Resolves with an address such as "Near 12 High Street, Islington, London, N1 1AA, United Kingdom",
// or null when none can be found. Never rejects.
async function findAddress({ lat, lng }) {
    try {
        const { data } = await axios.get(`${GEOCODER_URL}/reverse`, {
            params: { format: 'jsonv2', addressdetails: 1, 'accept-language': 'en', lat, lon: lng },
            headers: { 'User-Agent': 'emergency-alert-app/1.0' },
            timeout: 8000
        });
        const { house_number: number, road, suburb, city, town, village, postcode, country } = data.address || {};
        const street = [number, road].filter(Boolean).join(' ');
        const parts = [street, suburb, city || town || village, postcode, country].filter(Boolean);
        return parts.length ? `Near ${[...new Set(parts)].join(', ')}` : null;
    } catch (error) {
        log.error('Address lookup failed', error);
        return null;
    }
}

module.exports = { findAddress };
