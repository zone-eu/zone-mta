'use strict';

const test = require('node:test');
const assert = require('node:assert');
const child_process = require('node:child_process');

const config = require('@zone-eu/wild-config');
const Blacklist = require('../lib/blacklist');
const Headers = require('@zone-eu/mailsplit').Headers;
const { SendingZone, DomainConfig, findByHeaders, getDeferTimes, getMaxQueueTime } = require('../lib/sending-zone');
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

test('A zone reads deferTimes and maxQueueTime given as text and warns about unusable values', () => {
    let warnings = [];
    let originalWarn = log.warn;
    log.warn = (...args) => warnings.push(args);
    let zones;
    try {
        zones = [
            ['text', { deferTimes: '60000, 120000', maxQueueTime: '86400000' }],
            ['zero', { deferTimes: ['60000'], maxQueueTime: '0' }],
            ['bad', { deferTimes: '60000,soon', maxQueueTime: '1 day' }],
            ['negative', { deferTimes: [60000, -1], maxQueueTime: -1 }],
            ['unset', { deferTimes: [], maxQueueTime: '' }]
        ].map(([name, zone]) => new SendingZone(name, zone, false, {}));
    } finally {
        log.warn = originalWarn;
    }

    assert.deepEqual(
        zones.map(zone => [zone.deferTimes, zone.maxQueueTime]),
        [
            [[60000, 120000], 86400000],
            [[60000], 0],
            [false, false],
            [false, false],
            [false, false]
        ]
    );
    assert.deepEqual(
        warnings.map(args => args[2]),
        ['Zone "bad" deferTimes', 'Zone "bad" maxQueueTime', 'Zone "negative" deferTimes', 'Zone "negative" maxQueueTime']
    );
});

test('queue.deferTimes and queue.maxQueueTime given as text are parsed, unusable values use the defaults', () => {
    let warnings = [];
    let originalWarn = log.warn;
    let { deferTimes, maxQueueTime } = config.queue;
    log.warn = (...args) => warnings.push(args);
    try {
        config.queue.deferTimes = '60000,120000';
        assert.deepEqual(getDeferTimes(), [60000, 120000]);
        config.queue.deferTimes = [];
        assert.deepEqual(getDeferTimes(), []);
        config.queue.deferTimes = '60000,later';
        assert.deepEqual(getDeferTimes(), deferTimes);
        assert.deepEqual(getDeferTimes(), deferTimes);

        assert.equal(getMaxQueueTime('0'), 0);
        assert.equal(getMaxQueueTime('3600000'), 3600000);
        config.queue.maxQueueTime = 'forever';
        assert.equal(getMaxQueueTime(), 30 * 24 * 3600 * 1000);
    } finally {
        log.warn = originalWarn;
        Object.assign(config.queue, { deferTimes, maxQueueTime });
    }

    // each unusable value is reported once
    assert.deepEqual(
        warnings.map(args => args[2]),
        ['queue.deferTimes', 'queue.maxQueueTime']
    );
});

test('retryFromAnyInstance settings are read from text and checked', t => {
    const warnings = [];
    t.mock.method(log, 'warn', (...args) => warnings.push(args));
    const saved = { flag: config.queue.retryFromAnyInstance, after: config.queue.retryFromAnyInstanceAfter };
    t.after(() => {
        config.queue.retryFromAnyInstance = saved.flag;
        config.queue.retryFromAnyInstanceAfter = saved.after;
    });
    const settings = zone => {
        let sendingZone = new SendingZone('anyretry', zone, false);
        return [sendingZone.retryFromAnyInstance, sendingZone.retryFromAnyInstanceAfter];
    };

    config.queue.retryFromAnyInstance = 'true';
    config.queue.retryFromAnyInstanceAfter = '5';
    assert.deepEqual(settings({}), [true, 5]);
    assert.deepEqual(settings({ retryFromAnyInstance: 'false', retryFromAnyInstanceAfter: '2' }), [false, 2]);
    assert.equal(warnings.length, 0);

    // an unusable zone value falls back to the global one, an unusable global value to 3
    assert.deepEqual(settings({ retryFromAnyInstanceAfter: 0 }), [true, 5]);
    config.queue.retryFromAnyInstance = 'false';
    for (const value of [0, -2, 'often', 1.5]) {
        config.queue.retryFromAnyInstanceAfter = value;
        assert.deepEqual(settings({ retryFromAnyInstance: 'true' }), [true, 3], `value ${JSON.stringify(value)}`);
    }
    assert.equal(warnings.length, 5);
    assert.match(warnings[0][3], /zones\.anyretry\.retryFromAnyInstanceAfter/);
});

test('A blacklisted delivery waits for the first block to end when every pool address is blocked', () => {
    let blacklist = new Blacklist({ instanceId: 'test', mongodb: null, options: {} });
    let now = Date.now();
    let block = (address, ms) => blacklist.entries.set(Blacklist.key('example.com', address), { address, domain: 'example.com', expires: new Date(now + ms) });

    let deferred = [];
    let queue = { blacklist, deferDelivery: (delivery, ttl, responseData, callback) => deferred.push(ttl) && callback() };
    let zone = new SendingZone('pool', { pool: [{ address: '192.0.2.1' }, { address: '192.0.2.2' }] }, false, queue);
    let defer = () =>
        zone.deferDelivery({ id: 'a', seq: '001', domain: 'example.com' }, 5 * 60 * 1000, { category: 'blacklist', address: '192.0.2.1' }, () => false);

    // one clean address left: the schedule applies
    block('192.0.2.1', 3600 * 1000);
    defer();
    assert.equal(deferred.pop(), 5 * 60 * 1000);

    // every address blocked: wait for the earlier block to end
    block('192.0.2.2', 30 * 60 * 1000);
    defer();
    let ttl = deferred.pop();
    assert.ok(ttl > 29 * 60 * 1000 && ttl <= 30 * 60 * 1000, `ttl ${ttl}`);
});

test('#domainConfig falls back to the default entry for an unlisted domain', () => {
    let domainConfig = new DomainConfig({
        default: { maxConnections: 10, disabledAddresses: ['192.0.2.1'] },
        'example.com': { maxConnections: 2 }
    });

    assert.strictEqual(domainConfig.get('example.com', 'maxConnections'), 2);
    assert.strictEqual(domainConfig.get('example.net', 'maxConnections'), 10);
    assert.deepStrictEqual(domainConfig.get('example.net', 'disabledAddresses'), ['192.0.2.1']);
    assert.ok(!domainConfig.domains.has('default'));
});

test('#domainConfig keeps its built-in defaults without a default entry', () => {
    let domainConfig = new DomainConfig({ 'example.com': { maxConnections: 2 } });

    assert.strictEqual(domainConfig.get('example.net', 'maxConnections'), 5);
    assert.deepStrictEqual(domainConfig.get('example.net', 'disabledAddresses'), []);
});
