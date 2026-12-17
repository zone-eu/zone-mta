'use strict';

const test = require('node:test');
const assert = require('node:assert');

const QueueServer = require('../lib/queue-server');
const QueueLocker = require('../lib/queue-locker');
const config = require('@zone-eu/wild-config');
const QueueClient = require('../lib/transport/client');

const LOCK_KEY = 'lock 1a2b3c 001';

// A delivery whose queue row was deleted while it was being sent
function setup() {
    let locks = new QueueLocker();
    locks.lock(LOCK_KEY, 'testzone', 'example.com', 'sender-1', 1, 60 * 60 * 1000);

    let queueServer = Object.create(QueueServer.prototype);
    queueServer.queue = {
        locks,
        getDelivery: (id, seq, callback) => setImmediate(() => callback(null, false))
    };
    return { queueServer, locks };
}

test('RELEASE of a delivery whose row is gone releases its domain lock', (_t, finishTest) => {
    let { queueServer, locks } = setup();
    assert.strictEqual(locks.domainIsSkipped('testzone', 'example.com'), true);

    queueServer.releaseDelivery(null, 'sender-1', { id: '1a2b3c', seq: '001', _lock: LOCK_KEY }, (err, response) => {
        assert.ifError(err);
        assert.strictEqual(response, false);
        assert.strictEqual(locks.lockExists(LOCK_KEY), false);
        assert.strictEqual(locks.domainIsSkipped('testzone', 'example.com'), false);
        finishTest();
    });
});

test('DEFER of a delivery whose row is gone releases its domain lock', (_t, finishTest) => {
    let { queueServer, locks } = setup();
    assert.strictEqual(locks.domainIsSkipped('testzone', 'example.com'), true);

    queueServer.deferDelivery(null, 'sender-1', { id: '1a2b3c', seq: '001', _lock: LOCK_KEY, ttl: 60000 }, (err, response) => {
        assert.ifError(err);
        assert.strictEqual(response, false);
        assert.strictEqual(locks.lockExists(LOCK_KEY), false);
        assert.strictEqual(locks.domainIsSkipped('testzone', 'example.com'), false);
        finishTest();
    });
});

test('queue server accepts receiver connections when queue processing is disabled', async () => {
    let original = Object.assign({}, config.queueServer);
    Object.assign(config.queueServer, { enabled: false, port: 0, host: '127.0.0.1' });

    let queueServer = new QueueServer();
    try {
        await new Promise((resolve, reject) => queueServer.start(err => (err ? reject(err) : resolve())));

        let client = new QueueClient({ host: '127.0.0.1', port: queueServer.server.server.address().port });
        client.onData = (data, next) => next();
        await new Promise((resolve, reject) => client.connect(err => (err ? reject(err) : resolve())));
        assert.strictEqual(client.connected, true);
        client.close();
    } finally {
        await new Promise(resolve => queueServer.close(() => resolve()));
        Object.assign(config.queueServer, original);
    }
});
