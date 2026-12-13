'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { SendingZone } = require('../lib/sending-zone');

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

test('An instance that takes back a delivery it released tries another address', () => {
    let zone = new SendingZone('released', { pool: ['192.0.2.1', '192.0.2.2'] }, false);
    let delivery = { id: 'message', seq: '001' };
    let first = zone.getAddress(delivery, false).address;
    let other = first === '192.0.2.1' ? '192.0.2.2' : '192.0.2.1';
    let releasedFrom = instanceId => Object.assign({}, delivery, { _deferred: { releasedFrom: { instanceId, address: first } } });

    assert.equal(zone.getAddress(releasedFrom('default'), false).address, other);
    // the same address on another instance is another address
    assert.equal(zone.getAddress(releasedFrom('elsewhere'), false).address, first);
    // with no other address it stays on the one it has
    let single = new SendingZone('single', { pool: [first] }, false);
    assert.equal(single.getAddress(releasedFrom('default'), false).address, first);
    // an address the instance no longer has is never used
    let reconfigured = new SendingZone('reconfigured', { pool: ['192.0.2.3', '192.0.2.4'] }, false);
    assert.ok(['192.0.2.3', '192.0.2.4'].includes(reconfigured.getAddress(releasedFrom('default'), false).address));
});
