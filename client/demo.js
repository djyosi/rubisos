// The demo login for Apple's reviewer: the same app, connected to a separate server with simulated neighbours.
// See server/demo/gate.js
const DEMO_PREFIX = 'demo-';
const isDemo = () => (localStorage.getItem('rubisos_token') || '').startsWith(DEMO_PREFIX);

// Where the live connection goes, and with which login
function describeConnection() {
    const token = localStorage.getItem('rubisos_token');
    return isDemo()
        ? { path: '/demo/socket.io', auth: { token: token.slice(DEMO_PREFIX.length) } }
        : { auth: { token } };
}

function showDemoCard() {
    document.getElementById('demoCard').style.display = isDemo() ? '' : 'none';
    // The neighbours appear a moment after our location is known
    if (isDemo()) [3000, 6000].forEach(delay => setTimeout(refreshStats, delay));
}

async function askPracticeSOS() {
    try {
        const { success, error } = await api('/api/demo/practice', { method: 'POST' });
        showToast(success ? 'A simulated neighbour will send an SOS in 5 seconds.' : error, success ? 'success' : 'error');
    } catch (error) {
        console.error('Practice SOS failed:', error);
        showToast(error.message, 'error');
    }
}
