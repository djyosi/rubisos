// Makes the App Store pictures from the real app, with the simulated neighbours of the demo login.
//
//     node phone-app/store/pictures.js     (first: npm ci here and in server/)
//
// Writes phone-app/pictures/app-store/<size>/. Run it again when the app looks different.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { startServer } = require('../../tests/helpers');

const OUT = path.join(__dirname, '../pictures/app-store');
const HERE = { latitude: 51.5462, longitude: -0.0759 };
const ELSEWHERE = { latitude: 51.4613, longitude: -0.1156 };
// The sizes App Store Connect asks for, at 3 pixels to a point. Others are made from these.
const SIZES = { 'iphone-6.9': { width: 440, height: 956 }, 'iphone-6.3': { width: 402, height: 874 } };
const CODE = '482913';

const CAPTIONS = {
    home: ['Neighbours,', 'one tap away'],
    coming: ['See who is', 'on the way'],
    asked: ['Know when someone', 'near you needs help'],
    journey: ['Find your way', 'to them'],
    settings: ['You choose when', 'and how you help'],
    profile: ['Share medical notes', 'only if you want to']
};

// An address without asking the real map service
function startGeocoder() {
    const geocoder = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ address: { house_number: '14', road: 'Elm Road', city: 'London' } }));
    });
    return new Promise(resolve => geocoder.listen(0, () => resolve(geocoder)));
}

async function openApp(browser, server, viewport, geolocation) {
    const context = await browser.newContext({
        viewport, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
        geolocation, permissions: ['geolocation', 'notifications'], timezoneId: 'Europe/London', locale: 'en-GB'
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    await page.goto(server.url);
    // What is only there for the demo or in a browser
    await page.addStyleTag({ content: '#demoCard, #notificationCard, #soundHint, .toast { display: none !important; }' });
    await page.fill('#loginPhone', '+447700900900');
    await page.click('#loginForm button[type=submit]');
    await page.fill('#loginCode', CODE);
    await page.click('#codeForm button[type=submit]');
    await page.getByText('4 helpers nearby').waitFor();
    return page;
}

// Puts a picture of the app under its caption, in the look of the app
async function frame(browser, server, viewport, picture, [first, second]) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 3 });
    const page = await context.newPage();
    await page.goto(`${server.url}/privacy.html`); // for the font
    const scale = 0.86;
    await page.setContent(`<link rel="stylesheet" href="/styles.css"><style>
        body { height: 100vh; overflow: hidden; background: #ffc95c; color: #1a1a2e; text-align: center; }
        h1 { margin: ${viewport.height * 0.055}px 0 ${viewport.height * 0.035}px; font-size: ${viewport.width * 0.088}px; font-weight: 800; letter-spacing: -0.01em; }
        img { display: block; width: ${viewport.width * scale}px; margin: 0 auto; border: 7px solid #1a1a2e; border-radius: 44px; background: #1a1a2e; }
    </style><h1>${first}<br>${second}</h1><img src="data:image/png;base64,${picture.toString('base64')}">`);
    await page.evaluate(() => Promise.all([document.fonts.ready, document.querySelector('img').decode()]));
    const result = await page.screenshot();
    await context.close();
    return result;
}

async function takePictures(browser, server, name, viewport) {
    const folder = path.join(OUT, name);
    fs.mkdirSync(folder, { recursive: true });
    let count = 0;
    const save = async (page, what) => {
        await page.waitForTimeout(500); // for what moves
        const file = path.join(folder, `${++count}-${what}.png`);
        fs.writeFileSync(file, await frame(browser, server, viewport, await page.screenshot(), CAPTIONS[what]));
    };
    const page = await openApp(browser, server, viewport, HERE);
    await save(page, 'home');

    await page.evaluate(() => { document.getElementById('sosBtn').click(); });
    await page.click('.alert-type-btn[data-type=medical]');
    await page.click('#sendAlertConfirm');
    await page.locator('#respondersList').getByText('Maria Lopez').waitFor();
    await save(page, 'coming');
    await page.click('#safeBtn');
    await page.context().close();

    // Someone else and away from the first one's neighbours, so that nothing of that SOS is left
    const helper = await openApp(browser, server, viewport, ELSEWHERE);
    await helper.evaluate(() => askPracticeSOS());
    await helper.locator('#incomingAlertModal').getByText('Elm Road').waitFor();
    await save(helper, 'asked');
    await helper.click('#acceptAlertBtn');
    await helper.locator('#navigationModal').waitFor();
    await save(helper, 'journey');
    await helper.evaluate(() => { closeModal('navigationModal'); navigateTo('settings'); });
    await helper.addStyleTag({ content: '#screen-settings { padding-bottom: 300px; }' }); // room to scroll to the sleep time
    await helper.check('#sleepOn');
    await helper.evaluate(() => { document.getElementById('sleepSettings').scrollIntoView(); window.scrollBy(0, -24); });
    await save(helper, 'settings');
    await helper.evaluate(() => { navigateTo('profile'); document.getElementById('profileBloodType').scrollIntoView(); window.scrollBy(0, -70); });
    await save(helper, 'profile');
    await helper.context().close();
}

(async () => {
    const geocoder = await startGeocoder();
    const browser = await chromium.launch();
    try {
        await Promise.all(Object.entries(SIZES).map(async ([name, viewport]) => {
            const server = await startServer({ DEMO_CODE: CODE, DEMO_SPEED: '2', GEOCODER_URL: `http://127.0.0.1:${geocoder.address().port}` });
            try {
                await takePictures(browser, server, name, viewport);
            } finally {
                await server.stopAndWait();
            }
        }));
    } finally {
        await browser.close();
        geocoder.close();
    }
    console.log(`Pictures are in ${path.relative(process.cwd(), OUT)}`);
})().catch(error => {
    console.error(error);
    process.exit(1);
});
