// A crowd does random things at the same time. Whatever happens, nobody may be forgotten, get a stranger's
// phone number, or hear a siren that is not for them. CHAOS_SEED repeats a run, CHAOS_STEPS makes it longer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { io } = require('socket.io-client');
const { startServer } = require('./helpers');

const PEOPLE = 12;
const STEPS = Number(process.env.CHAOS_STEPS) || 400;
const SEED = Number(process.env.CHAOS_SEED) || Date.now() % 100000;
const TYPES = ['medical', 'fire', 'break-in', 'violence'];

let state = SEED;
const random = () => { // mulberry32
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const place = () => ({ lat: 51.5 + random() * 0.03, lng: -0.1, accuracy: 10 });

test(`a crowd that does everything at once (seed ${SEED})`, { timeout: 90000 }, async t => {
    const server = await startServer({ WIDEN_AFTER_SECONDS: 3, CHECK_AFTER_SECONDS: 6, ANSWER_WITHIN_SECONDS: 3, ARRIVED_AFTER_SECONDS: 1 });
    t.after(() => server.stop());
    const alerts = new Map(); // id -> what should be true: { sender, type, isActive, helpers: Set, everHelped: Set, declined: Set }
    const story = [];
    const wrong = [];

    const people = await Promise.all(Array.from({ length: PEOPLE }, async (_, i) => {
        const phone = `+44770070${String(i).padStart(4, '0')}`;
        return { phone, name: `P${i}`, token: await server.signUp(phone, `P${i}`), sockets: [], isPaused: false };
    }));
    const numbers = people.map(p => p.phone);

    async function connect(person) {
        const socket = io(server.url, { auth: { token: person.token }, forceNew: true, transports: ['websocket'] });
        socket.onAny((event, data) => check(person, event, data));
        person.sockets.push(socket);
        await send(person, 'register', { location: place(), timeZone: 'UTC' }, socket);
    }
    const send = async (person, event, data, socket = pick(person.sockets)) => {
        const answer = await socket.timeout(5000).emitWithAck(event, data);
        story.push(`${person.name} ${event} ${JSON.stringify(data).slice(0, 120)} -> ${JSON.stringify(answer).slice(0, 160)}`);
        check(person, `${event} answer`, answer);
        return answer;
    };
    const fail = (text) => { wrong.push(text); story.push(`WRONG: ${text}`); };

    // A phone number is only for the two people of a request for help
    function check(person, event, data) {
        const text = JSON.stringify(data) || '';
        numbers.filter(number => number !== person.phone && text.includes(number)).forEach(number => {
            const isKnown = [...alerts.values()].some(a => (
                (a.sender.phone === person.phone && [...a.everHelped].some(h => h.phone === number))
                || (a.sender.phone === number && a.everHelped.has(person))
            ));
            if (!isKnown) fail(`${person.name} got ${number} with ${event}`);
        });
        if (event === 'incoming-alert' && !data.isQuiet) {
            const alert = alerts.get(data.alertId);
            if (person.isPaused) fail(`${person.name} was asked during a pause`);
            if (alert?.declined.has(person)) fail(`${person.name} was asked again after declining`);
            if ([...alerts.values()].some(a => a.isActive && a.isOld && !a.isEnding && a.sender === person)) fail(`${person.name} was asked during their own SOS`);
        }
    }

    const active = () => [...alerts.entries()].filter(([, a]) => a.isActive);
    const actions = {
        async sos(person) {
            if (active().length >= 4 || active().some(([, a]) => a.sender === person)) return;
            const type = pick(TYPES);
            const alert = { sender: person, type, isActive: true, helpers: new Set(), everHelped: new Set(), declined: new Set() };
            const answer = await send(person, 'send-sos', { type, location: place(), requestId: `r${story.length}` });
            if (!answer.success) return fail(`SOS refused: ${answer.error}`);
            alerts.set(answer.alertId, alert);
            setTimeout(() => { alert.isOld = true; }, 200); // news may cross
        },
        async accept(person) {
            const [alertId, alert] = pick(active()) || [];
            if (!alert || alert.sender === person) return;
            const isNew = !alert.everHelped.has(person);
            alert.everHelped.add(person); // the news can be faster than the answer
            const answer = await send(person, 'respond-to-alert', { alertId });
            if (answer.success) { alert.helpers.add(person); alert.declined.delete(person); }
            else if (isNew) alert.everHelped.delete(person);
        },
        async decline(person) {
            const [alertId, alert] = pick(active()) || [];
            if (!alert || alert.sender === person || alert.helpers.has(person)) return;
            if (!person.sockets.length) return;
            const wasAsked = story.length; // only people who were asked can decline
            pick(person.sockets).emit('alert-declined', { alertId });
            const { pendingAlert } = await send(person, 'register', {});
            if (pendingAlert?.alertId === alertId) fail(`${person.name} still has to answer after declining (${wasAsked})`);
        },
        async withdraw(person) {
            const [alertId, alert] = pick(active().filter(([, a]) => a.helpers.has(person))) || [];
            if (!alert) return;
            if ((await send(person, 'withdraw-response', { alertId })).success) alert.helpers.delete(person);
        },
        async arrive(person) {
            const [alertId] = pick(active().filter(([, a]) => a.helpers.has(person))) || [];
            if (alertId) await send(person, 'mark-arrived', { alertId, location: place() });
        },
        async move(person) { await send(person, 'update-location', { location: place() }); },
        async confirm(person) {
            const [alertId, alert] = pick(active().filter(([, a]) => a.sender === person && a.helpers.size)) || [];
            if (alertId) await send(person, 'confirm-arrival', { alertId, phone: pick([...alert.helpers]).phone });
        },
        async end(person) {
            const [alertId, alert] = pick(active().filter(([, a]) => a.helpers.has(person))) || [];
            if (!alert) return;
            alert.isEnding = true; // the caller can be asked for others before this answer is back
            if ((await send(person, 'end-alert', { alertId })).success) Object.assign(alert, { isActive: false, isEndedByHelper: true });
            else alert.isEnding = false;
        },
        async reopen(person) {
            const [alertId, alert] = [...alerts].find(([, a]) => a.sender === person && a.isEndedByHelper) || [];
            if (!alert) return;
            const answer = await send(person, 'reopen-alert', { alertId });
            if (!answer.success) return fail(`could not reopen: ${answer.error}`);
            Object.assign(alert, { isActive: true, isEndedByHelper: false });
            setTimeout(() => { alert.isEnding = false; }, 200); // news may cross
        },
        async more(person) {
            const [alertId] = pick(active().filter(([, a]) => a.sender === person)) || [];
            if (alertId) await send(person, 'still-need-help', { alertId, more: random() < 0.5 });
        },
        async cancel(person) {
            const [alertId, alert] = pick([...alerts].filter(([, a]) => a.sender === person && (a.isActive || a.isEndedByHelper))) || [];
            if (!alert) return;
            alert.isEnding = true;
            const answer = await send(person, 'cancel-alert', { alertId, reason: pick(['safe', 'false-alarm']) });
            if (!answer.success) return fail(`could not cancel: ${answer.error}`);
            Object.assign(alert, { isActive: false, isEndedByHelper: false });
        },
        async disconnect(person) { if (person.sockets.length > 1 || random() < 0.5) person.sockets.pop()?.disconnect(); },
        async secondPhone(person) { if (person.sockets.length < 3) await connect(person); },
        async pause(person) {
            const isPaused = random() < 0.5;
            if (!isPaused) person.isPaused = false;
            await server.request('PATCH', '/api/users/settings', { token: person.token, body: { canReceiveAlerts: !isPaused } });
            person.isPaused = isPaused;
        },
        async nonsense(person) {
            const event = pick(['register', 'send-sos', 'respond-to-alert', 'mark-arrived', 'cancel-alert', 'update-location', 'confirm-arrival',
                'read-arrival', 'read-alert-over', 'alert-seen', 'siren-status', 'add-details', 'ring-caller', 'close-who-knows']);
            pick(person.sockets).emit(event, pick([null, 5, 'x', {}, { alertId: {} }, { location: { lat: 'x' } }, { alertId: '__proto__' }]));
        }
    };
    const names = ['sos', 'sos', 'accept', 'accept', 'accept', ...Object.keys(actions)];

    await Promise.all(people.map(connect));
    // Several people at a time, but each does one thing after another
    let left = STEPS;
    await Promise.all(people.map(async person => {
        while (left-- > 0 || alerts.size <= 5) { // some seeds cancel so rarely that few SOS fit in
            await new Promise(resolve => setTimeout(resolve, random() * 60));
            if (!person.sockets.length) await connect(person);
            await actions[pick(names)](person);
        }
    }));
    await new Promise(resolve => setTimeout(resolve, 500));

    // What everyone sees when they open the app again
    for (const person of people) {
        if (!person.sockets.length) await connect(person);
        const { activeAlert, journey } = await send(person, 'register', {});
        const own = [...alerts].filter(([, a]) => a.sender === person && (a.isActive || a.isEndedByHelper));
        assert.equal(activeAlert?.alertId, own.at(-1)?.[0], `${person.name}: own SOS`);
        if (activeAlert) {
            assert.deepEqual(activeAlert.responders.map(r => r.responderName).sort(), [...own.at(-1)[1].helpers].map(h => h.name).sort(), `${person.name}: helpers`);
        }
        const helping = active().filter(([, a]) => a.helpers.has(person)).map(([id]) => id);
        assert.equal(journey?.alertId, helping.at(-1), `${person.name}: on the way to`);
    }

    // Everyone is safe: nothing may be left over for anybody
    for (const [alertId, alert] of alerts) {
        if (alert.isActive || alert.isEndedByHelper) await send(alert.sender, 'cancel-alert', { alertId, reason: 'safe' });
    }
    for (const person of people) {
        let { alertOver, activeAlert, journey, pendingAlert } = await send(person, 'register', {});
        assert.deepEqual([activeAlert, journey, pendingAlert], [null, null, null], `${person.name} is done`);
        for (let i = 0; alertOver; i++) {
            assert.ok(i < alerts.size, 'the news has an end');
            ({ alertOver } = await send(person, 'read-alert-over', { alertId: alertOver.alertId }));
        }
    }
    people.forEach(({ sockets }) => sockets.forEach(socket => socket.disconnect()));

    const errors = server.log().split('\n').filter(line => /\bERROR\b|💥/.test(line) && !line.includes('Address lookup'));
    if (wrong.length || errors.length) console.log(story.slice(-60).join('\n'));
    assert.deepEqual([wrong, errors], [[], []]);
    assert.ok(alerts.size > 5, `only ${alerts.size} SOS`);
});
