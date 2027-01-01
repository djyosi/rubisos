// services/pages.js - Serves the files that say {{APP_NAME}} or {{CONTACT}}, with these filled in
const fs = require('fs');
const path = require('path');
const APP_NAME = require('../../client/app-name');

// Where people can ask about their data. Set CONTACT_EMAIL before the launch: the privacy page needs it.
const email = process.env.CONTACT_EMAIL || '';
const CONTACT = /^[\w.+-]+@[\w.-]+$/.test(email)
    ? `Write to <a href="mailto:${email}">${email}</a>.`
    : 'This is a test version: ask the person who invited you. An address follows before the launch.';

// Express middleware: no other site can put ours in a frame and steal taps, and links never tell where they came from
function protectPages(req, res, next) {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin', // the map pictures need to know the site, not the page
        ...(req.secure && { 'Strict-Transport-Security': 'max-age=31536000' })
    });
    next();
}

// Express middleware for the pages and the manifest in this folder. Other files are left to express.static.
function serveNamed(folder) {
    const files = new Map(fs.readdirSync(folder)
        .filter(name => /\.(html|webmanifest)$/.test(name))
        .map(name => [`/${name}`, fs.readFileSync(path.join(folder, name), 'utf8').replaceAll('{{CONTACT}}', CONTACT).replaceAll('{{APP_NAME}}', APP_NAME)]));
    return (req, res, next) => {
        const isFolder = req.path === '/' && req.originalUrl.split('?')[0].endsWith('/'); // /center goes to /center/ first
        const name = isFolder ? '/index.html' : req.path;
        if (!files.has(name) || !['GET', 'HEAD'].includes(req.method)) return next();
        res.set('Cache-Control', 'public, max-age=0').type(path.extname(name)).send(files.get(name));
    };
}

module.exports = { serveNamed, protectPages };
