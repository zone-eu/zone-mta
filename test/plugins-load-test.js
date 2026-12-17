'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const util = require('util');
const log = require('npmlog');
const plugins = require('../lib/plugins');

test('plugins.load() names the plugin whose init does not finish', async t => {
    let warnings = [];
    let originalWarn = log.warn;
    log.warn = (...args) => warnings.push(util.format(...args.slice(1)));
    let originalHandler = plugins.handler;
    let finish;
    plugins.handler = {
        loaded: [],
        plugins: [
            { title: 'Fast', path: 'plugins/fast.js', module: { init: () => false } },
            { title: 'Stuck', path: 'plugins/stuck.js', module: { init: () => false } },
            { title: 'Later', path: 'plugins/later.js' }
        ],
        load(done) {
            this.loaded.push(this.plugins[0]);
            finish = done;
        }
    };
    t.after(() => {
        log.warn = originalWarn;
        plugins.handler = originalHandler;
    });

    let loaded = false;
    plugins.load(() => (loaded = true), { warnAfter: 20 });
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.ok(warnings.length >= 1);
    assert.match(warnings[0], /waiting for "Stuck" from <plugins\/stuck\.js>/);

    finish();
    assert.equal(loaded, true);
    let count = warnings.length;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(warnings.length, count, 'no warnings once loading is done');
});
