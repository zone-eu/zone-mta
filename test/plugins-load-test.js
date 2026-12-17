'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const captureLogs = require('./fixtures/capture-logs');
const plugins = require('../lib/plugins');

test('plugins.load() names the plugin whose init does not finish', async t => {
    let entries = captureLogs.untilEnd(t);
    let warnings = () => entries.filter(entry => entry.level === 'warn').map(entry => entry.message);
    let originalHandler = plugins.handler;
    let finish;
    plugins.handler = {
        loaded: [],
        plugins: [
            { title: 'Fast', path: 'plugins/fast.js', module: { init: () => false } },
            { title: 'Stuck', path: path.join(process.cwd(), 'plugins/stuck.js'), module: { init: () => false } },
            { title: 'Later', path: 'plugins/later.js' }
        ],
        load(done) {
            this.loaded.push(this.plugins[0]);
            finish = done;
        }
    };
    t.after(() => {
        plugins.handler = originalHandler;
    });

    let loaded = false;
    plugins.load(() => (loaded = true), { warnAfter: 20 });
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.ok(warnings().length >= 1);
    assert.match(warnings()[0], /waiting for "Stuck" from <plugins\/stuck\.js>/);

    finish();
    assert.equal(loaded, true);
    let count = warnings().length;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(warnings().length, count, 'no warnings once loading is done');
});
