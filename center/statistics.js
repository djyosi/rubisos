// The statistics of the emergency center. Uses the helpers of center.js once the page has loaded.

function describeTime(seconds) {
    if (seconds === null) return '–';
    if (seconds < 90) return `${seconds} s`;
    if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min`;
    return `${(seconds / 3600).toFixed(1)} h`;
}
const countAlerts = (count) => `${count} ${count === 1 ? 'alert' : 'alerts'}`;

function makeTile(value, label, detail) {
    const tile = make('div', 'tile');
    tile.append(make('strong', '', value), make('span', '', label), make('span', 'muted', detail));
    return tile;
}

function makePanel(title, content, className = '') {
    const panel = make('div', `panel ${className}`);
    panel.append(make('h3', '', title), content);
    return panel;
}

// Bars from left to right, each with its number
function makeRows(items) {
    const rows = make('div', 'rows');
    const most = Math.max(1, ...items.map(i => i.count));
    items.forEach(({ name, count }) => {
        const track = make('div', 'track');
        const fill = make('div', 'fill');
        fill.style.width = `${count / most * 85}%`;
        track.append(fill, make('span', '', String(count)));
        rows.append(make('span', '', name), track);
    });
    return rows;
}

function makeHours(items) {
    const columns = make('div', 'columns');
    const most = Math.max(1, ...items.map(i => i.count));
    items.forEach(({ name, count }, hour) => {
        const column = make('div', 'column');
        column.title = `${name}:00 to ${name}:59: ${countAlerts(count)}`;
        const space = make('div', 'space');
        const fill = make('div', 'fill');
        fill.style.height = `${count / most * 105}px`;
        space.append(make('span', '', count ? String(count) : ''), fill);
        column.append(space, make('span', '', hour % 3 === 0 ? name : '\u00a0'));
        columns.append(column);
    });
    return columns;
}

function makeAreas(areas) {
    if (areas.length === 0) return make('p', 'muted', 'No alerts in this period');
    const table = make('table');
    const head = make('tr');
    ['Area, about 2 km wide', 'Alerts', 'Helpers within 3 km', 'Map'].forEach(text => head.append(make('th', '', text)));
    table.append(head);
    areas.forEach(area => {
        const row = make('tr');
        const show = make('button', '', 'Show on map');
        show.onclick = () => showArea(area);
        const button = make('td');
        button.append(show);
        row.append(
            make('td', '', area.name || `${area.lat.toFixed(2)}, ${area.lng.toFixed(2)}`),
            make('td', '', String(area.alerts)),
            make('td', '', `${area.helpers}${area.hasFewHelpers ? ' ⚠️ Few helpers' : ''}`), button
        );
        table.append(row);
    });
    return table;
}

let areaCircle = null;
function showArea({ lat, lng }) {
    closeStatistics();
    areaCircle?.remove();
    areaCircle = L.circle([lat, lng], { radius: 1400, color: '#1668d8', fillOpacity: 0.08, interactive: false }).addTo(map);
    map.fitBounds(areaCircle.getBounds());
}

function drawStatistics(data) {
    const tiles = make('div', 'tiles');
    const share = data.ended ? ` of ${countAlerts(data.ended)} that ended` : '';
    tiles.append(
        makeTile(String(data.total), data.total === 1 ? 'alert' : 'alerts', 'without false alarms'),
        makeTile(String(data.withoutHelp), 'got no help', `nobody said they were coming${share && `,${share}`}`),
        makeTile(describeTime(data.accepted.median), 'until someone is coming', `typical time, from ${countAlerts(data.accepted.count)}`),
        makeTile(describeTime(data.arrived.median), 'until someone arrives', `typical time, from ${countAlerts(data.arrived.count)}`),
        makeTile(String(data.falseAlarms), data.falseAlarms === 1 ? 'false alarm' : 'false alarms', 'not counted anywhere else')
    );
    const panels = make('div', 'panels');
    const types = data.byType
        .map(({ name, count }) => ({ name: describeType({ type: name }), count }))
        .sort((a, b) => b.count - a.count);
    panels.append(
        makePanel('Alerts by type', makeRows(types)),
        makePanel('Alerts by day of the week', makeRows(data.byDay)),
        makePanel('Alerts by hour of the day', makeHours(data.byHour), 'wide'),
        makePanel('Areas with the most alerts', makeAreas(data.areas), 'wide')
    );
    panels.lastChild.append(make('p', 'muted', 'Helpers are counted where they last had the app open, in the last 30 days.'));
    $('numbers').replaceChildren(tiles, panels);
}

async function openStatistics() {
    $('live').hidden = true;
    $('statistics').hidden = false;
    $('numbers').replaceChildren(make('p', 'muted', 'Loading…'));
    const days = $('days').value;
    const zone = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const { success, statistics, error } = await call('GET', `/api/center/statistics?days=${days}&zone=${zone}`);
    if ($('statistics').hidden || days !== $('days').value) return;
    if (success) drawStatistics(statistics);
    else $('numbers').replaceChildren(make('p', '', error));
}

function closeStatistics() {
    if ($('statistics').hidden) return;
    $('statistics').hidden = true;
    $('live').hidden = false;
    $('numbers').replaceChildren();
    map?.invalidateSize();
}

document.getElementById('showStatistics').onclick = openStatistics;
document.getElementById('days').onchange = openStatistics;
document.getElementById('closeStatistics').onclick = closeStatistics;
