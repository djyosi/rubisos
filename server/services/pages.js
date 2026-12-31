// services/pages.js - Serves the files that say {{APP_NAME}}, with the name of the app filled in
const fs = require('fs');
const path = require('path');
const APP_NAME = require('../../client/app-name');

// Express middleware for the pages and the manifest in this folder. Other files are left to express.static.
function serveNamed(folder) {
    const files = new Map(fs.readdirSync(folder)
        .filter(name => /\.(html|webmanifest)$/.test(name))
        .map(name => [`/${name}`, fs.readFileSync(path.join(folder, name), 'utf8').replaceAll('{{APP_NAME}}', APP_NAME)]));
    return (req, res, next) => {
        const isFolder = req.path === '/' && req.originalUrl.split('?')[0].endsWith('/'); // /center goes to /center/ first
        const name = isFolder ? '/index.html' : req.path;
        if (!files.has(name) || !['GET', 'HEAD'].includes(req.method)) return next();
        res.set('Cache-Control', 'public, max-age=0').type(path.extname(name)).send(files.get(name));
    };
}

module.exports = { serveNamed };
