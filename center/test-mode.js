// Test mode in the emergency center. Uses the helpers of center.js once the page has loaded.
let testers = []; // chosen in the dialog

function drawTesters() {
    document.getElementById('testers').replaceChildren(...testers.map(({ id, name, digits }) => {
        const item = make('li');
        const remove = make('button', 'small', 'Remove');
        remove.onclick = () => {
            testers = testers.filter(t => t.id !== id);
            drawTesters();
        };
        item.append(make('span', '', `${name} (number ending in ${digits})`), remove);
        return item;
    }));
}

async function openTestMode() {
    $('testResult').textContent = 'Loading…';
    testers = overview?.testMode?.testers || [];
    drawTesters();
    $('test').showModal();
    const answer = await call('GET', '/api/center/test-mode');
    $('testResult').textContent = answer.success ? '' : answer.error;
    if (answer.success) testers = answer.testers;
    drawTesters();
}

function closeTestMode() {
    testers = [];
    $('test').close();
    $('testers').replaceChildren();
    $('testBanner').hidden = true;
}

// Always visible while it is on, so that nobody forgets it
function drawTestMode() {
    const { testMode } = overview;
    $('testBanner').hidden = !testMode;
    if (!testMode) return;
    const time = new Date(testMode.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    $('testText').textContent = `🧪 TEST MODE until ${time}: an SOS from ${testMode.testers.map(t => t.name).join(', ')} reaches only these people.`;
}

document.getElementById('showTest').onclick = openTestMode;
document.getElementById('closeTest').onclick = () => $('test').close();
document.getElementById('testerForm').onsubmit = async event => {
    event.preventDefault();
    const phone = $('testerPhone').value.replace(/[^\d+]/g, '');
    const { success, tester, error } = await call('POST', '/api/center/test-mode/find', { phone });
    $('testResult').textContent = success ? '' : error;
    if (!success) return;
    if (!testers.some(t => t.id === tester.id)) testers.push(tester);
    $('testerPhone').value = '';
    drawTesters();
};
document.getElementById('testOn').onclick = async () => {
    const { success, error } = await call('POST', '/api/center/test-mode', { isOn: true, testerIds: testers.map(t => t.id) });
    if (success) $('test').close();
    else $('testResult').textContent = error;
};
document.getElementById('testOff').onclick = async () => {
    const { success, error } = await call('POST', '/api/center/test-mode', { isOn: false });
    if (!success) alert(error);
};
