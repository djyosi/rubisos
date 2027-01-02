// Why someone reports another person. Used by the app, the emergency center and the server.
const REPORT_REASONS = {
    'fake-sos': 'Fake SOS, or a joke',
    behaviour: 'Threatening behaviour',
    words: 'Offensive name or words',
    other: 'Something else'
};

if (typeof module !== 'undefined') module.exports = REPORT_REASONS;
