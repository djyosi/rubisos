// demo/world.js - A copy of our server with simulated neighbours, for Apple's reviewer. Started by gate.js.
//
// It runs the same index.js as the real one, in a process of its own. Every login gets a new account, so that a
// reviewer can also delete it. The neighbours are ordinary users of that server, moved by the code below.
const crypto = require('crypto');
const { io } = require('socket.io-client');

// Nobody texts us here: the codes of the simulated people stay in this process
const notifications = require('../services/notifications');
const codes = new Map();
notifications.canSendSMS = () => true;
notifications.sendSMS = async (phone, text) => { codes.set(phone, text.match(/\d{6}/)[0]); };

const { server, users, auth } = require('../index');

const SPEED = Number(process.env.DEMO_SPEED) || 1; // tests are in a hurry
const wait = (seconds) => new Promise(resolve => setTimeout(resolve, seconds * 1000 / SPEED));
const MAX_REVIEWERS = 50; // the oldest goes first
const MOVED_AWAY_KM = 2;
const AWAY_MS = 10 * 60 * 1000; // the neighbours of a reviewer who left would crowd the next one's map
const ACCURACY = 8;

// Helpers say what they do: how soon they answer, and how long they need to come
const HELPERS = [
    { name: 'Sam Okafor', km: 0.35, bearing: 60, answersAfter: 5, needs: 40 },
    { name: 'Maria Lopez', km: 0.8, bearing: 190, answersAfter: 14, needs: 75 },
    { name: 'Daniel Reed', km: 1.6, bearing: 300 } // cannot come
];
const CALLER = { name: 'Grace Bennett', km: 0.6, bearing: 120 };
const SIMULATED = new Set([...HELPERS, CALLER].map(({ name }) => name));

// ---------- People ----------
let url;
async function call(method, route, token, body) {
    const response = await fetch(url + route, {
        method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body)
    });
    return response.json();
}

// +44 7700 900000 to 900999 belong to nobody
let lastNumber = -1;
function nextPhone() {
    lastNumber = (lastNumber + 1) % 1000;
    return `+447700900${String(lastNumber).padStart(3, '0')}`;
}

async function signUp(name, profile) {
    const phone = nextPhone();
    users.delete(phone);
    await auth.requestCode(phone, 'demo');
    const token = auth.verifyCode(phone, codes.get(phone));
    codes.delete(phone);
    const answer = await call('POST', '/api/users/register', token, { name, dateOfBirth: '1990-05-14', isAdult: true });
    if (!answer.success) throw new Error(`Could not make a demo account: ${answer.error}`);
    if (profile) await call('PATCH', '/api/users/profile', token, profile);
    return { phone, token };
}

// ---------- Places ----------
const KM_PER_DEGREE = 111.2;
function move({ lat, lng }, km, bearing) {
    const angle = bearing * Math.PI / 180;
    return {
        lat: lat + km * Math.cos(angle) / KM_PER_DEGREE,
        lng: lng + km * Math.sin(angle) / (KM_PER_DEGREE * Math.cos(lat * Math.PI / 180)),
        accuracy: ACCURACY
    };
}
const between = (a, b, part) => ({ lat: a.lat + (b.lat - a.lat) * part, lng: a.lng + (b.lng - a.lng) * part, accuracy: ACCURACY });
const kmBetween = (a, b) => Math.hypot(a.lat - b.lat, (a.lng - b.lng) * Math.cos(a.lat * Math.PI / 180)) * KM_PER_DEGREE;

// ---------- Neighbours ----------
async function createNeighbour(person, near) {
    const { phone, token } = await signUp(person.name);
    const socket = io(url, { auth: { token }, transports: ['websocket'] });
    const neighbour = { ...person, socket, leave() { socket.close(); users.delete(phone); } };
    neighbour.goTo = (location) => {
        neighbour.location = location;
        socket.emit('update-location', { location });
    };
    neighbour.settle = (place) => {
        neighbour.home = move(place, person.km, person.bearing);
        neighbour.goTo(neighbour.home);
    };
    neighbour.home = neighbour.location = move(near, person.km, person.bearing);
    socket.on('connect', () => socket.emit('register', { location: neighbour.location }));
    socket.on('alert-over', ({ alertId } = {}) => wait(3).then(() => socket.emit('read-alert-over', { alertId })));
    return neighbour;
}

// Answers an SOS like someone would: comes, walks there and stays, or cannot come
async function createHelper(person, near) {
    const helper = await createNeighbour(person, near);
    const { socket } = helper;
    let trip = null; // the alert they are on their way to
    const goHome = ({ alertId } = {}) => {
        if (trip !== alertId) return;
        trip = null;
        wait(5).then(() => { if (!trip) helper.goTo(helper.home); });
    };
    ['alert-over', 'alert-cancelled'].forEach(event => socket.on(event, goHome));

    socket.on('incoming-alert', async ({ alertId, senderName, location }) => {
        if (SIMULATED.has(senderName) || trip) return; // those are for the reviewer
        socket.emit('alert-seen', { alertId });
        if (!person.needs) {
            await wait(8);
            socket.emit('alert-declined', { alertId });
            return;
        }
        trip = alertId;
        await wait(person.answersAfter);
        if (trip !== alertId) return;
        const answer = await socket.emitWithAck('respond-to-alert', { alertId });
        if (!answer.success) return goHome({ alertId });
        const from = helper.location;
        const steps = person.needs / 2;
        // A little before the door, and then a few more updates, as our server waits to see whether they stay
        const to = move(location, 0.008, person.bearing);
        for (let step = 1; step <= steps + 15 && trip === alertId; step++) {
            await wait(2);
            if (trip === alertId) helper.goTo(between(from, to, Math.min(1, step / steps)));
        }
    });
    return helper;
}

// Sends an SOS when the reviewer asks for one, and is helped by them
async function createCaller(near) {
    const caller = await createNeighbour(CALLER, near);
    const { socket } = caller;
    let current = null;
    const end = (alertId) => {
        if (current !== alertId) return;
        current = null;
        socket.emit('cancel-alert', { alertId, reason: 'safe' });
    };
    const endAfter = (seconds, alertId) => wait(seconds).then(() => end(alertId));

    // The reviewer stays at their desk, so their location will not confirm it
    socket.on('responder-says-arrived', ({ alertId, responderPhone }) => {
        wait(4).then(() => socket.emit('confirm-arrival', { alertId, phone: responderPhone }));
    });
    socket.on('responder-arrived', ({ alertId }) => endAfter(60, alertId));
    socket.on('responder-withdrew', ({ alertId }) => endAfter(5, alertId));

    caller.askForHelp = async () => {
        if (current) end(current);
        const { success, alertId, error } = await socket.emitWithAck('send-sos', {
            type: 'medical', location: caller.location, requestId: crypto.randomUUID(),
            description: 'I fell in the kitchen and cannot get up. The back door is open.'
        });
        if (!success) throw new Error(error);
        current = alertId;
        endAfter(45 * 60, alertId); // never left open
    };
    const { leave } = caller;
    caller.leave = () => {
        if (current) end(current);
        setTimeout(leave, 1000); // after the message about it
    };
    return caller;
}

// ---------- Reviewers ----------
const reviewers = new Map(); // token -> { phone, near, neighbours }

async function login() {
    const reviewer = await signUp('Alex Taylor', {
        bloodType: 'O+', medicalNotes: 'Asthma. Inhaler in my bag.', shareMedical: true,
        emergencyContact: { name: 'Jo Taylor', phone: '+447700900999' }
    });
    while (reviewers.size >= MAX_REVIEWERS) remove(reviewers.keys().next().value);
    reviewers.set(reviewer.token, { phone: reviewer.phone, near: null, neighbours: [] });
    const { user } = await call('POST', '/api/auth/resume', reviewer.token);
    return { token: reviewer.token, user };
}

function remove(token) {
    const { phone, neighbours } = reviewers.get(token);
    reviewers.delete(token);
    neighbours.forEach(neighbour => neighbour.leave());
    users.delete(phone);
}

// Neighbours live around wherever the reviewer is
async function settle(reviewer) {
    const { currentLocation: place, isOnline, lastActive } = users.get(reviewer.phone) || {};
    if (!isOnline && Date.now() - (lastActive || 0) > AWAY_MS) {
        reviewer.neighbours.forEach(neighbour => neighbour.leave());
        Object.assign(reviewer, { near: null, neighbours: [] });
        return;
    }
    if (!place || (reviewer.near && kmBetween(reviewer.near, place) < MOVED_AWAY_KM)) return;
    const isNew = !reviewer.near;
    reviewer.near = place;
    if (isNew) reviewer.neighbours = await Promise.all([...HELPERS.map(person => createHelper(person, place)), createCaller(place)]);
    else reviewer.neighbours.forEach(neighbour => neighbour.settle(place));
}
setInterval(() => reviewers.forEach(reviewer => {
    settle(reviewer).catch(error => console.error('Could not place the neighbours:', error.message));
}), 1000).unref();

// A neighbour asks for help in a few seconds: time to lock the phone and see the notification
async function practice({ token }) {
    const reviewer = reviewers.get(token);
    const caller = reviewer?.neighbours.at(-1);
    if (!caller) return { success: false, error: 'Allow your location first. Neighbours appear around you.' };
    wait(5).then(caller.askForHelp).catch(error => console.error('Practice SOS failed:', error.message));
    return { success: true };
}

// ---------- Questions from gate.js ----------
const answers = { login, practice };
process.on('message', async ({ id, what, ...details }) => {
    try {
        process.send({ id, result: await answers[what](details) });
    } catch (error) {
        process.send({ id, error: error.message });
    }
});
process.on('disconnect', () => process.exit(0)); // the real server stopped

const tellPort = () => {
    const { port } = server.address();
    url = `http://127.0.0.1:${port}`;
    process.send({ port });
};
if (server.listening) tellPort();
else server.once('listening', tellPort);
