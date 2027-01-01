// Preloaded to run the tests in WebKit, the browser engine of every iPhone:
//   npx playwright install webkit && NODE_OPTIONS="--require ./tests/with-webkit.js" node --test tests/for-everyone.test.js
const Module = require('node:module');
const load = Module._load;
Module._load = function (name, ...rest) {
    const loaded = load.call(this, name, ...rest);
    if (name !== 'playwright' || loaded.isWebKit) return loaded;
    return { ...loaded, isWebKit: true, chromium: { launch: async () => {
        const browser = await loaded.webkit.launch();
        const newContext = browser.newContext.bind(browser);
        // WebKit knows no such permission for a web page, and refuses the whole list
        browser.newContext = (options = {}) => newContext({
            serviceWorkers: 'block', // its requests would get past the answers the tests prepare
            ...options, permissions: options.permissions?.filter(name => name === 'geolocation')
        });
        return browser;
    } } };
};
