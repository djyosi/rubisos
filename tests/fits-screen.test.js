// Every button must be reachable on the smallest iPhone.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { startServer, loginThroughUI } = require('./helpers');

test('the alert and directions windows can be used on a small phone', async t => {
    const server = await startServer();
    const browser = await chromium.launch();
    t.after(async () => { await browser.close(); server.stop(); });
    await server.signUp('+447700400001', 'Small');
    const page = await browser.newPage({ viewport: { width: 320, height: 568 } });
    page.setDefaultTimeout(4000);
    await loginThroughUI(page, server, '+447700400001');
    await page.locator('#screen-home.active').waitFor();
    await page.waitForTimeout(500); // the server's own answers would clear the made-up alert below
    const address = 'Near 7 Station Approach, Marylebone Road, Marylebone, City of Westminster, NW1 5LA, United Kingdom';
    await page.evaluate(address => {
        showNavigation({ alertId: 'x', senderName: 'Sam', senderPhone: '+447700900113', emergencyType: 'medical', status: 'coming',
            destination: { address }, distance: '1.2 km', eta: { formatted: '3 min' } });
    }, address);
    const top = selector => page.evaluate(s => {
        document.querySelector(`${s} .alert-content`).scrollTop = 0;
        return document.querySelector(`${s} .alert-icon`).getBoundingClientRect().top;
    }, selector);
    assert.ok(await top('#navigationModal') >= 0);
    await page.click('#closeNavigationBtn');
    await page.evaluate(address => showIncomingAlert({ alertId: 'y', senderName: 'Sam', emergencyType: 'medical', distance: '1.2 km',
        eta: '3 min', address, location: { lat: 51.5, lng: -0.1 } }), address);
    assert.ok(await top('#incomingAlertModal') >= 0);
    await page.click('#declineAlertBtn');
});
