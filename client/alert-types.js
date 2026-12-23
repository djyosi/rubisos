// The types of emergency, used by the app and by the server.
// warning: shown to helpers where coming could put them in danger
const POLICE_WARNING = "Don't put yourself in danger. Call the police.";
const ALERT_TYPES = {
    medical: { icon: '🏥', label: 'Medical' },
    fire: { icon: '🔥', label: 'Fire' },
    accident: { icon: '🚗', label: 'Car accident' },
    violence: { icon: '🛡️', label: 'Violence or threat', warning: POLICE_WARNING },
    'break-in': { icon: '🏠', label: 'Break-in', warning: POLICE_WARNING },
    unsafe: { icon: '👀', label: 'Feeling unsafe' },
    other: { icon: '🆘', label: 'Other' }
};

if (typeof module !== 'undefined') module.exports = ALERT_TYPES;
