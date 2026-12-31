// center-test-mode.js - Lets a few people try everything without disturbing anyone else.
//
// While it is on, an SOS from a tester reaches only the other testers. An SOS from anyone else is
// real, and goes to everybody as always. It switches itself off, so that nobody can forget it.
const LASTS = 8 * 60 * 60 * 1000;
const MAX_TESTERS = 20;

// Kept in settings: { until, by, phones }. The phones are remembered for the next time.
function createTestMode({ settings, users }) {
    const saved = () => settings.get('testMode') || { until: 0, phones: null };
    const isOn = () => saved().until > Date.now();

    // Whom an SOS from this phone is limited to, or null for a real one
    const findTesters = (phone) => (isOn() && saved().phones.includes(phone) ? [...saved().phones] : null);

    function switchOn(phones, by) {
        settings.set('testMode', { until: Date.now() + LASTS, by, phones });
    }
    const switchOff = () => settings.set('testMode', { ...saved(), until: 0 });

    const describePerson = ({ id, name, phone }) => ({ id, name, digits: phone.slice(-3) });
    const describePeople = (phones) => phones.map(phone => users.get(phone)).filter(Boolean).map(describePerson);
    const describe = () => (isOn() ? { until: saved().until, testers: describePeople(saved().phones) } : null);

    return { findTesters, switchOn, switchOff, describe, describePerson, describePeople, remembered: () => saved().phones };
}

module.exports = { createTestMode, MAX_TESTERS };
