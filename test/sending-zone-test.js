'use strict';

const test = require('node:test');
const assert = require('node:assert');

const config = require('@zone-eu/wild-config');
const Headers = require('@zone-eu/mailsplit').Headers;
const { SendingZone, findByHeaders } = require('../lib/sending-zone');

test('#speedometer spaces sequential deliveries evenly', () => {
    let zone = new SendingZone('test', { throttling: '10 messages/second' }, false);
    let ref = {};
    let releases = [];
    let scheduled = [];
    let currentTime = 0;
    let originalDateNow = Date.now;
    let originalSetTimeout = global.setTimeout;

    Date.now = () => currentTime;
    global.setTimeout = (callback, delay) => {
        scheduled.push({ callback, time: currentTime + delay });
    };

    let sendNext = () => {
        if (releases.length >= 7) {
            return;
        }

        zone.speedometer(ref, () => {
            releases.push(Date.now());
            setTimeout(sendNext, 1);
        });
    };

    try {
        sendNext();

        while (scheduled.length && releases.length < 7) {
            scheduled.sort((a, b) => a.time - b.time);
            let entry = scheduled.shift();
            currentTime = entry.time;
            entry.callback();
        }
    } finally {
        Date.now = originalDateNow;
        global.setTimeout = originalSetTimeout;
    }

    let gaps = releases.slice(1).map((release, i) => release - releases[i]);
    assert.deepEqual(gaps, [101, 101, 101, 101, 101, 101]);
});

test('#findByHeaders matches routingHeaders without init()', () => {
    // a receiver process matches headers but never runs init(), only the master does
    let zones = config.zones;
    config.zones = Object.assign({}, zones, {
        Routed: { routingHeaders: { 'X-Route-Test': 'Yes' } },
        off: { disabled: true, routingHeaders: { 'X-Route-Off': 'yes' } }
    });

    let headers = line => new Headers(Buffer.from(line + '\r\n\r\n'));

    try {
        assert.strictEqual(findByHeaders(headers('X-Route-Test: yes')), 'routed');
        assert.strictEqual(findByHeaders(headers('x-route-test:  YES ')), 'routed');
        assert.strictEqual(findByHeaders(headers('X-Route-Test: no')), false);
        assert.strictEqual(findByHeaders(headers('X-Route-Off: yes')), false);
    } finally {
        config.zones = zones;
    }
});
