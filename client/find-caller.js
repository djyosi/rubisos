// The last few hundred metres: the caller and the helper on a map, and an arrow that turns with the phone

const FIND_WITHIN = 300; // metres
let isFinding = false;
let callerPosition = null; // { lat, lng, accuracy, seenAt }
let heading = null; // where the top of the phone points, in degrees from the north
let findMap = null;
let findMarks = null;
let findMapLoading = null;

const toRadians = degrees => degrees * Math.PI / 180;

function metresBetween(a, b) {
    const x = toRadians(b.lng - a.lng) * Math.cos(toRadians((a.lat + b.lat) / 2));
    const y = toRadians(b.lat - a.lat);
    return Math.hypot(x, y) * 6371000;
}

// Degrees from the north, clockwise
function bearingTo(a, b) {
    const x = toRadians(b.lng - a.lng) * Math.cos(toRadians((a.lat + b.lat) / 2));
    return (Math.atan2(x, toRadians(b.lat - a.lat)) * 180 / Math.PI + 360) % 360;
}

const describeMetres = (metres) => {
    if (metres >= 1000) return `${(metres / 1000).toFixed(1)} km`;
    const step = metres > 20 ? 5 : 1; // GPS is not better than this
    return `${Math.round(metres / step) * step} m`;
};
const describeDirection = (bearing) => (
    ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(bearing / 45) % 8]
);

function setCallerPosition(caller) {
    callerPosition = caller ? { ...caller, seenAt: Date.now() - caller.secondsAgo * 1000 } : null;
    updateFind();
}

// Keeps the button and the open map up to date
function updateFind() {
    const isKnown = Boolean(journey && callerPosition && currentLocation);
    const metres = isKnown ? metresBetween(currentLocation, callerPosition) : Infinity;
    document.getElementById('findBtn').style.display = metres <= FIND_WITHIN || (isKnown && journey.status === 'arrived') ? 'block' : 'none';
    if (!isFinding || !isKnown) return;

    const bearing = bearingTo(currentLocation, callerPosition);
    document.getElementById('findDistance').textContent = describeMetres(metres);
    document.getElementById('findDirection').textContent = metres > 5 ? `to the ${describeDirection(bearing)}` : '';
    const seconds = Math.max(0, Math.round((Date.now() - callerPosition.seenAt) / 1000));
    const age = seconds < 60 ? `${seconds} s ago` : `${Math.round(seconds / 60)} min ago`;
    const accuracy = callerPosition.accuracy ? `accurate to about ${Math.max(1, Math.round(callerPosition.accuracy))} m, ` : '';
    document.getElementById('findAccuracy').textContent = `${journey.senderName}'s position: ${accuracy}${age}`;

    const arrow = document.getElementById('findArrow');
    arrow.style.display = heading === null ? 'none' : 'block';
    if (heading !== null) {
        const angle = (bearing - heading + 360) % 360;
        arrow.dataset.angle = angle;
        arrow.style.transform = `rotate(${angle}deg)`;
    }
    drawFindMap();
}
setInterval(() => { if (isFinding) updateFind(); }, 1000); // the age counts on

function drawFindMap() {
    if (!findMap) return;
    const caller = [callerPosition.lat, callerPosition.lng];
    const me = [currentLocation.lat, currentLocation.lng];
    if (!findMarks) {
        const callerLabel = Object.assign(document.createElement('span'), { textContent: journey.senderName });
        const mark = (className, color) => L.circleMarker([0, 0], {
            className, radius: 10, color: '#fff', weight: 3, fillColor: color, fillOpacity: 1
        });
        findMarks = {
            area: L.circle(caller, { radius: 1, color: '#c81e1e', weight: 1, fillOpacity: 0.12 }).addTo(findMap),
            caller: mark('caller', '#c81e1e').setLatLng(caller).bindTooltip(callerLabel, { permanent: true, direction: 'top', offset: [0, -8] }).addTo(findMap),
            me: mark('me', '#1668d8').setLatLng(me).bindTooltip('You', { permanent: true, direction: 'bottom', offset: [0, 8] }).addTo(findMap)
        };
        findMap.fitBounds([caller, me], { padding: [50, 50], maxZoom: 18, animate: false });
    }
    findMarks.area.setLatLng(caller).setRadius(callerPosition.accuracy || 1);
    findMarks.caller.setLatLng(caller);
    findMarks.me.setLatLng(me);
    const view = findMap.getBounds();
    if (!view.contains(caller) || !view.contains(me)) findMap.fitBounds([caller, me], { padding: [50, 50], maxZoom: 18 });
}

// The map is loaded only when it is needed, so that the app itself starts fast
function loadFindMap() {
    findMapLoading = findMapLoading || new Promise((resolve, reject) => {
        const style = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/leaflet/leaflet.css' });
        const styleReady = new Promise(done => { style.onload = style.onerror = done; });
        const script = Object.assign(document.createElement('script'), { src: '/leaflet/leaflet.js' });
        script.onload = () => styleReady.then(resolve);
        script.onerror = () => { findMapLoading = null; reject(new Error('The map could not be loaded')); };
        document.head.append(style, script);
    });
    return findMapLoading;
}

function readCompass(event) {
    // iPhones give the heading; others turn the other way round, and only an absolute event knows the north
    if (typeof event.webkitCompassHeading === 'number') heading = event.webkitCompassHeading;
    else if (event.absolute && event.alpha !== null) heading = (360 - event.alpha) % 360;
    else return;
    updateFind();
}

async function openFind() {
    isFinding = true;
    document.getElementById('findModal').classList.add('active');
    document.getElementById('ringBtn').style.display = journey.canRing ? '' : 'none';
    document.getElementById('findCall').style.gridColumn = journey.canRing ? '' : 'span 2';
    document.getElementById('findCall').href = `tel:${journey.senderPhone}`;
    ['deviceorientation', 'deviceorientationabsolute'].forEach(type => window.addEventListener(type, readCompass));
    // iPhones ask for permission, and only as a direct result of a tap
    window.DeviceOrientationEvent?.requestPermission?.().catch(error => console.error('No compass:', error));
    shareLocationWhileComing();
    updateFind();
    try {
        await loadFindMap();
    } catch (error) {
        console.error(error);
        showToast('The map could not be loaded. The distance and direction still work.', 'error', 6000);
        return;
    }
    if (!isFinding) return;
    if (!findMap) {
        findMap = L.map('findMap', { zoomControl: false }).setView([callerPosition.lat, callerPosition.lng], 17);
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        }).addTo(findMap);
    }
    findMap.invalidateSize();
    updateFind();
}

function closeFind() {
    if (!isFinding) return;
    isFinding = false;
    heading = null;
    ['deviceorientation', 'deviceorientationabsolute'].forEach(type => window.removeEventListener(type, readCompass));
    document.getElementById('findModal').classList.remove('active');
    findMap?.remove(); // the next time may be about someone else
    findMap = null;
    findMarks = null;
    shareLocationWhileComing();
}

async function handleRing() {
    const button = document.getElementById('ringBtn');
    button.disabled = true;
    setTimeout(() => { button.disabled = false; }, 8000);
    const result = await request('ring-caller', { alertId: respondingAlertId });
    if (!result?.success) showToast(result ? result.error : 'No answer. Please try again.', 'error');
    else if (result.isOpen) showToast('Their phone is ringing. Listen for it.', 'success', 6000);
    else showToast(`${APP_NAME} is closed on their phone, so it only gets a notification.`, 'error', 6000);
}
