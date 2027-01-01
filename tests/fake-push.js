// Preloaded into the test server: prints push messages instead of sending them.
const Module = require('node:module');
const load = Module._load;
Module._load = function (name, ...rest) {
    const loaded = load.call(this, name, ...rest);
    if (name !== 'web-push') return loaded;
    return {
        ...loaded,
        sendNotification: async (subscription, payload, { urgency, TTL, topic }) => {
            console.log(`PUSH-OPTIONS ${subscription.endpoint} ${JSON.stringify({ urgency, TTL, topic })}`);
            console.log(`PUSH ${subscription.endpoint} ${payload}`);
            if (subscription.endpoint.endsWith('/gone')) throw Object.assign(new Error('gone'), { statusCode: 410 });
        }
    };
};
