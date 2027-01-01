// For the tests with the real app, on a simulated or a real iPhone: stands between the app and a server on this computer
const http = require('node:http');
const net = require('node:net');

const PORT = 4600; // also in build:simulator and build-for-real-phone.sh

// Also a note on the GitHub run, which can be read before the log is there
const report = text => console.log(process.env.CI ? `::notice::${text}` : text);

function check(isRight, text) {
    report(`${isRight ? 'ok' : 'FAILED'} - ${text}`);
    if (!isRight) process.exitCode = 1;
}

const phone = { place: null }; // where a real phone is, when its page tells

// In front of the server: logs the app in, taps Accept, and sees what the phone sends
const sent = []; // times of locations from the app itself
const beats = []; // times that the page was running
const background = { since: 0 }; // when the page went to the background
// inPageToo: more that the page must do
function startProxy(server, login, inPageToo = '') {
    const inPage = `<script>
        setInterval(() => fetch('/beat'), 5000);
        document.addEventListener('visibilitychange', () => fetch(document.hidden ? '/hidden' : '/shown', { keepalive: true }));
        setInterval(() => { if (document.querySelector('#incomingAlertModal.active')) document.getElementById('acceptAlertBtn').click(); }, 1000);
        ${inPageToo}
    </script></body>`;
    let isLoggedIn = false;
    const proxy = http.createServer((req, res) => {
        if (req.url === '/beat') { beats.push(Date.now()); return res.end(); }
        if (req.url === '/hidden' || req.url === '/shown') {
            background.since = req.url === '/hidden' ? Date.now() : 0;
            return res.end();
        }
        const place = new URL(req.url, 'http://phone').searchParams.get('here');
        if (place) { phone.place = JSON.parse(place); return res.end(); }
        if (req.url === '/' && !isLoggedIn) {
            isLoggedIn = true;
            console.log(`${new Date().toISOString()} the app asks for the page`);
            res.setHeader('Content-Type', 'text/html');
            return res.end(`<script>
                localStorage.setItem('rubisos_token', ${JSON.stringify(login.token)});
                localStorage.setItem('rubisos_user', ${JSON.stringify(JSON.stringify(login.user))});
                location.reload();
            </script>`);
        }
        if (req.url === '/api/users/journey-location') sent.push(Date.now());
        const headers = { ...req.headers, 'accept-encoding': 'identity' };
        req.pipe(http.request({ port: server.port, path: req.url, method: req.method, headers }, answer => {
            if (req.url !== '/') { res.writeHead(answer.statusCode, answer.headers); return answer.pipe(res); }
            let html = '';
            answer.setEncoding('utf8').on('data', chunk => { html += chunk; }).on('end', () => {
                res.setHeader('Content-Type', 'text/html');
                res.end(html.replace('</body>', () => inPage));
            });
        }).on('error', () => res.destroy()));
    });
    proxy.on('upgrade', (req, socket, head) => {
        const upstream = net.connect(server.port, () => {
            const headers = req.rawHeaders.reduce((text, value, i) => text + (i % 2 ? `${value}\r\n` : `${value}: `), '');
            upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n`);
            upstream.write(head);
            socket.pipe(upstream).pipe(socket);
        });
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
    });
    return new Promise(resolve => proxy.listen(PORT, () => resolve(proxy)));
}

module.exports = { sent, beats, background, phone, startProxy, report, check };
