// The types of emergency, used by the app and by the server.
// isQuiet: the caller's phone must not make a noise that could give them away
// warning: shown to helpers where coming could put them in danger
// joinedInto: not offered anymore, and an SOS of this type becomes the other one. Past alerts keep their label.
//   Two types are joined because Apple is strict about apps for reporting crime (App Store rule 1.7). To offer them
//   again, remove joinedInto: what people chose to be alerted about was kept for them too.
const POLICE_WARNING = "Don't put yourself in danger. Call the police.";
const ALERT_TYPES = {
    medical: { icon: '🏥', label: 'Medical' },
    fire: { icon: '🔥', label: 'Fire' },
    accident: { icon: '🚗', label: 'Car accident' },
    violence: { icon: '🛡️', label: 'Violence or threat', isQuiet: true, warning: POLICE_WARNING, joinedInto: 'unsafe' },
    'break-in': { icon: '🏠', label: 'Break-in', isQuiet: true, warning: POLICE_WARNING, joinedInto: 'unsafe' },
    unsafe: { icon: '👀', label: 'Feeling unsafe', isQuiet: true, warning: POLICE_WARNING },
    other: { icon: '🆘', label: 'Other' }
};

if (typeof module !== 'undefined') module.exports = ALERT_TYPES;
