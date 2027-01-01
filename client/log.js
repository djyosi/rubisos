// What happened on this phone, for finding bugs: kept until the server has it, also without a connection.
// Never pass a name, number, address, position or description to logEvent or logProblem. See docs/LOGS.md
// A function of its own, so that no name in here clashes with one of the page.
const { logEvent, logProblem, sendLog, closeLog, shortId } = (() => {
    const MAX_LOG = 50; // events waiting to be sent
    const LOG_APP = document.currentScript?.dataset.app || (window.Capacitor?.isNativePlatform?.() ? 'iphone' : 'web');
    const LOG_KEY = `rubisos_log_${LOG_APP}`;
    const LOG_PAGE = Array.from(crypto.getRandomValues(new Uint8Array(4)), byte => byte.toString(16).padStart(2, '0')).join('');
    const shortId = (id) => (typeof id === 'string' ? id.slice(0, 8) : undefined);

    let waitingLog = readLog();
    let logTimer = null;
    let isSendingLog = false;
    const lastProblems = new Map(); // problem -> when it was last written down

    // Storage can be blocked or full. Logging must never break the app.
    function readLog() {
        try {
            const saved = JSON.parse(localStorage.getItem(LOG_KEY));
            return Array.isArray(saved) ? saved.slice(-MAX_LOG) : [];
        } catch { return []; }
    }
    function storeLog() {
        try {
            if (waitingLog.length) localStorage.setItem(LOG_KEY, JSON.stringify(waitingLog));
            else localStorage.removeItem(LOG_KEY);
        } catch { /* it is still in memory */ }
    }

    function addToLog(level, event, fields) {
        waitingLog = [...waitingLog, { at: Date.now(), level, event, page: LOG_PAGE, fields }].slice(-MAX_LOG);
        storeLog();
        logTimer = logTimer || setTimeout(sendLog, 2000); // a few at a time
    }

    const logEvent = (event, fields = {}) => addToLog('info', event, fields);

    // The same problem again within a minute is no news
    function logProblem(event, fields = {}) {
        const key = JSON.stringify([event, fields.what, fields.request, fields.error]);
        if (Date.now() - (lastProblems.get(key) || 0) < 60000) return;
        lastProblems.set(key, Date.now());
        addToLog('warn', event, fields);
    }

    async function sendLog() {
        clearTimeout(logTimer);
        logTimer = null;
        if (isSendingLog || waitingLog.length === 0) return;
        isSendingLog = true;
        const sent = waitingLog;
        let isDone = false;
        try {
            const token = localStorage.getItem('rubisos_token');
            const response = await fetch('/api/client-log', {
                method: 'POST',
                keepalive: true, // also while the page is closing
                headers: { 'Content-Type': 'application/json', ...(LOG_APP !== 'center' && token && { Authorization: `Bearer ${token}` }) },
                body: JSON.stringify({ app: LOG_APP, entries: sent.map(({ at, ...entry }) => ({ ...entry, ageMs: Date.now() - at })) })
            });
            isDone = response.ok;
        } catch { /* no connection: it is tried again below */ }
        isSendingLog = false;
        if (isDone) {
            waitingLog = waitingLog.filter(entry => !sent.includes(entry));
            storeLog();
        }
        if (waitingLog.length) logTimer = logTimer || setTimeout(sendLog, isDone ? 2000 : 30000);
    }

    // After a logout nothing may be taken for something the next person did
    function closeLog() {
        sendLog();
        waitingLog = [];
        storeLog();
    }

    // ---------- Errors nobody expected ----------
    // Some errors of the phone, such as those about the location, have only a code
    const describeError = (error) => ({
        error: String(error?.message || (error?.code ? error.constructor.name : error)).slice(0, 200), code: error?.code
    });
    const describePlace = (text = '') => [...text.matchAll(/([\w.-]*:\d+:\d+)/g)].slice(0, 3).map(match => match[1]).join(' < ');

    window.addEventListener('error', ({ message, error, filename = '', lineno, colno }) => {
        if (!message) return; // a picture or file that did not load
        logProblem('page error', { error: message, at: describePlace(error?.stack) || `${filename.split('/').pop()}:${lineno}:${colno}` });
    });
    window.addEventListener('unhandledrejection', ({ reason }) => {
        logProblem('page error', { ...describeError(reason), at: describePlace(reason?.stack) });
    });

    // What the app itself reports with console.error: a fixed text, and mostly an error
    const writeToConsole = console.error.bind(console);
    console.error = (...values) => {
        writeToConsole(...values);
        try {
            const [first, second] = values;
            if (typeof first === 'string') logProblem('app error', { what: first.replace(/:$/, ''), ...(second !== undefined && describeError(second)) });
            else logProblem('app error', { ...describeError(first), at: describePlace(first?.stack) });
        } catch { /* never more trouble than there was */ }
    };

    window.addEventListener('online', sendLog);
    document.addEventListener('visibilitychange', () => { if (document.hidden) sendLog(); });
    document.addEventListener('DOMContentLoaded', () => {
        const [, system = 'other', version = ''] = navigator.userAgent.match(/(iPhone OS|CPU OS|Android|Mac OS X|Windows NT) ?([\d_.]*)/) || [];
        logEvent('opened', {
            system: `${system.replace(/^(iPhone|CPU) OS$/, 'iOS')} ${version.replace(/_/g, '.')}`.trim(),
            homeScreen: Boolean(navigator.standalone || window.matchMedia?.('(display-mode: standalone)').matches)
        });
    });

    return { logEvent, logProblem, sendLog, closeLog, shortId };
})();
