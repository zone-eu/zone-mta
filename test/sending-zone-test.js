'use strict';

const test = require('node:test');
const assert = require('node:assert');
const child_process = require('node:child_process');

const config = require('@zone-eu/wild-config');
const Headers = require('@zone-eu/mailsplit').Headers;
const { SendingZone, findByHeaders } = require('../lib/sending-zone');
const log = require('npmlog');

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

test('A zone warns when its maxQueueTime ends before its retry schedule does', () => {
    let warnings = [];
    let originalWarn = log.warn;
    log.warn = (...args) => warnings.push(args);
    try {
        let deferTimes = [5 * 60 * 1000];
        [
            ['short', { maxQueueTime: 60 * 1000, deferTimes }, {}],
            ['long', { maxQueueTime: 60 * 60 * 1000, deferTimes }, {}],
            ['disabled', { maxQueueTime: 0, deferTimes }, {}],
            // a child process has no queue and leaves the warning to the master
            ['child', { maxQueueTime: 60 * 1000, deferTimes }, false]
        ].forEach(([name, zone, queue]) => new SendingZone(name, zone, false, queue));
    } finally {
        log.warn = originalWarn;
    }

    assert.deepEqual(
        warnings.map(args => args[2]),
        ['short']
    );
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
