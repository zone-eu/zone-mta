'use strict';

const test = require('node:test');
const assert = require('node:assert');
const child_process = require('node:child_process');

const { SendingZone } = require('../lib/sending-zone');
const config = require('@zone-eu/wild-config');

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

test('#spawnSenders starts no sender for a zone with disabledDelivery', async () => {
    let originalFork = child_process.fork;
    let forked = 0;
    child_process.fork = () => {
        forked++;
        throw new Error('Unexpected fork');
    };

    try {
        let zone = new SendingZone('test', { disabledDelivery: true }, false, { closing: false });
        await new Promise(resolve => zone.spawnSenders(resolve));
        await new Promise(resolve => zone.spawnSender(resolve));
        assert.strictEqual(forked, 0);
        assert.strictEqual(zone.children.size, 0);
    } finally {
        child_process.fork = originalFork;
    }
});

test('#generateReceivedHeader names the authenticated sender unless hideAuthenticatedSender is set', t => {
    let zone = new SendingZone('test', {}, false);
    let delivery = {
        id: 'abc',
        seq: '001',
        origin: '192.0.2.1',
        transhost: 'client.example.com',
        transtype: 'ESMTPSA',
        user: 'user@example.com',
        recipient: 'rcpt@example.com'
    };
    let original = config.hideAuthenticatedSender;
    t.after(() => {
        config.hideAuthenticatedSender = original;
    });

    config.hideAuthenticatedSender = false;
    assert.match(zone.generateReceivedHeader(delivery, 'mta.example.com'), /\(Authenticated sender: user@example\.com\)/);

    config.hideAuthenticatedSender = true;
    let header = zone.generateReceivedHeader(delivery, 'mta.example.com');
    assert.doesNotMatch(header, /Authenticated sender|user@example\.com/);
    assert.match(header, /^Received: from client\.example\.com \[192\.0\.2\.1\]\r\n by mta\.example\.com/);
});
