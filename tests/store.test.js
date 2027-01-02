// The App Store refuses texts that are too long, and privacy answers must be the same everywhere.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '../phone-app', file), 'utf8');
const text = (field) => read(`store/en-GB/${field}.txt`).trim();

test('The texts fit in App Store Connect', () => {
    Object.entries({ name: 30, subtitle: 30, promotional_text: 170, description: 4000, release_notes: 4000 }).forEach(([field, limit]) => {
        assert.ok(text(field).length > 0 && text(field).length <= limit, `${field}: ${text(field).length} of ${limit}`);
    });
    assert.ok(Buffer.byteLength(text('keywords')) <= 100);
    assert.ok(text('keywords').split(',').every(word => word.length > 2 && word === word.trim()));
    const notes = read('store/review-notes.txt');
    assert.ok(Buffer.byteLength(notes) <= 4000, `${Buffer.byteLength(notes)} bytes`);
    assert.match(notes, new RegExp(require('../server/demo/gate').DEMO_PHONE.replace('+', '\\+')));
});

test('The privacy answers name the same data as the file inside the app', () => {
    const listed = [...read('store/README.md').split('## Privacy answers')[1].split('## Age')[0].matchAll(/^\| ([A-Z][\w ]+) \|/gm)]
        .map(match => match[1].replaceAll(' ', ''));
    const inApp = [...read('ios/App/App/PrivacyInfo.xcprivacy').matchAll(/>NSPrivacyCollectedDataType([A-Z]\w+)<\/string/g)]
        .map(match => match[1]).filter(name => !name.startsWith('Purpose'));
    assert.deepEqual(listed.sort(), inApp.sort());
});
