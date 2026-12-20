'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');

const QueueServer = require('../lib/queue-server');
const QueueLocker = require('../lib/queue-locker');
const config = require('@zone-eu/wild-config');
const QueueClient = require('../lib/transport/client');
const Blacklist = require('../lib/blacklist');
const sendingZone = require('../lib/sending-zone');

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

test('queue server does not listen when no SMTP interface or queue processing needs it', async () => {
    let original = Object.assign({}, config.queueServer);
    let originalInterfaces = config.smtpInterfaces;
    Object.assign(config.queueServer, { enabled: false, port: 0, host: '127.0.0.1' });
    config.smtpInterfaces = { feeder: { enabled: false }, other: { enabled: false } };

    let queueServer = new QueueServer();
    try {
        let listening = await new Promise((resolve, reject) => queueServer.start((err, result) => (err ? reject(err) : resolve(result))));
        assert.strictEqual(listening, false);
        assert.strictEqual(queueServer.server.server.listening, false);

        // either one is enough to need it
        config.smtpInterfaces.other.enabled = true;
        assert.strictEqual(QueueServer.isNeeded(), true);
        config.smtpInterfaces.other.enabled = false;
        config.queueServer.enabled = true;
        assert.strictEqual(QueueServer.isNeeded(), true);
    } finally {
        await new Promise(resolve => queueServer.close(() => resolve()));
        Object.assign(config.queueServer, original);
        config.smtpInterfaces = originalInterfaces;
    }
});

test('a delivery found after its client disconnected is released at once', () => {
    let released = [];
    let queueServer = new QueueServer();
    queueServer.queue = {
        releaseLockOwner: owner => released.push(owner),
        locks: { releaseLockOwner: () => [] }
    };
    let pending;
    queueServer.findNext = (zone, lockOwner, req, callback) => {
        pending = callback;
    };

    let client = new EventEmitter();
    let sent = [];
    client.send = data => sent.push(data);
    queueServer.server.emit('client', client);
    client.onData({ cmd: 'HELLO', id: 'sender-gone' }, () => false);
    client.zone = { name: 'testzone' };
    client.onData({ cmd: 'GET', req: 1 }, () => false);

    client.emit('close');
    assert.deepStrictEqual(released, ['sender-gone']);

    // the GET completes with a locked delivery after the client is gone
    pending(null, { id: '1a2b3c', seq: '001', _lock: LOCK_KEY });
    assert.deepStrictEqual(released, ['sender-gone', 'sender-gone']);
    assert.deepStrictEqual(sent, []);

    // nothing more to release if the GET found nothing
    let other = new EventEmitter();
    other.send = () => false;
    queueServer.server.emit('client', other);
    other.onData({ cmd: 'HELLO', id: 'sender-empty' }, () => false);
    other.zone = { name: 'testzone' };
    let finish;
    queueServer.findNext = (zone, lockOwner, req, callback) => {
        finish = () => callback(null, false);
    };
    other.onData({ cmd: 'GET', req: 1 }, () => false);
    other.emit('close');
    finish();
    assert.deepStrictEqual(released, ['sender-gone', 'sender-gone', 'sender-empty']);
});

test('PUSH with a malformed filesId is refused without throwing', async () => {
    let original = Object.assign({}, config.queueServer);
    Object.assign(config.queueServer, { enabled: false, port: 0, host: '127.0.0.1' });

    let queueServer = new QueueServer();
    let pushed = [];
    queueServer.setQueue({ push: (id, envelope, callback, filesId) => pushed.push({ id, filesId }) && callback() });
    try {
        await new Promise((resolve, reject) => queueServer.start(err => (err ? reject(err) : resolve())));

        let client = new QueueClient({ host: '127.0.0.1', port: queueServer.server.server.address().port });
        let responses = new Map();
        let waiting = new Map();
        client.onData = (data, next) => {
            next();
            responses.set(data.req, data);
            if (waiting.has(data.req)) {
                waiting.get(data.req)(data);
            }
        };
        await new Promise((resolve, reject) => client.connect(err => (err ? reject(err) : resolve())));
        let request = (req, filesId) =>
            new Promise(resolve => {
                waiting.set(req, resolve);
                client.send({ cmd: 'PUSH', req, id: 'msg' + req, envelope: {}, filesId });
            });

        for (let [req, filesId] of [
            [1, 'not-an-object-id'],
            [2, { $oid: 'x' }],
            [3, '0123456789ab']
        ]) {
            assert.strictEqual((await request(req, filesId)).error, 'Invalid filesId');
        }
        assert.strictEqual((await request(4, '0123456789abcdef01234567')).response, true);
        assert.strictEqual((await request(5)).response, true);

        assert.deepStrictEqual(
            pushed.map(entry => [entry.id, entry.filesId && String(entry.filesId)]),
            [
                ['msg4', '0123456789abcdef01234567'],
                ['msg5', null]
            ]
        );
        client.close();
    } finally {
        await new Promise(resolve => queueServer.close(() => resolve()));
        Object.assign(config.queueServer, original);
    }
});

test('GET marks a delivery with no clean address left, a rejected blacklist response blocks its address', t => {
    let blacklist = new Blacklist({ instanceId: 'test', mongodb: null, options: {} });
    let added = [];
    blacklist.add = data => added.push(data);
    blacklist.entries.set(Blacklist.key('blocked.example', '192.0.2.1'), {
        domain: 'blocked.example',
        address: '192.0.2.1',
        expires: new Date(Date.now() + 3600 * 1000)
    });
    blacklist.inventory = new Map([['testzone', new Set(['192.0.2.1'])]]);

    let queueServer = new QueueServer();
    queueServer.queue = { blacklist, locks: { releaseLockOwner: () => [] } };
    queueServer.findNext = (zone, lockOwner, req, callback) => callback(null, { id: '1a2b3c', seq: '001', domain: req.domain });
    queueServer.releaseDelivery = () => false;

    let client = new EventEmitter();
    let sent = [];
    client.send = data => sent.push(data);
    queueServer.server.emit('client', client);
    client.onData({ cmd: 'HELLO', id: 'sender-1' }, () => false);
    client.zone = new sendingZone.SendingZone('testzone', { pool: [{ address: '192.0.2.1' }] }, { get: () => false }, queueServer.queue);

    // off by default
    client.onData({ cmd: 'GET', req: 1, domain: 'blocked.example' }, () => false);
    assert.strictEqual(sent[0].response.noCleanAddress, undefined);

    t.after(() => {
        config.blacklist.rejectOnNoCleanAddress = false;
    });
    config.blacklist.rejectOnNoCleanAddress = 'true';
    client.onData({ cmd: 'GET', req: 2, domain: 'blocked.example' }, () => false);
    client.onData({ cmd: 'GET', req: 3, domain: 'clean.example' }, () => false);
    assert.strictEqual(sent[1].response.noCleanAddress, true);
    assert.strictEqual(sent[2].response.noCleanAddress, undefined);

    let release = (req, status) =>
        client.onData({ cmd: 'RELEASE', req, id: '1a2b3c', seq: '001', domain: 'other.example', address: '192.0.2.1', status }, () => false);
    release(4, { delivered: false, category: 'recipient', response: '550 no such user' });
    release(5, { delivered: true, response: '250 ok' });
    assert.deepStrictEqual(added, []);
    release(6, { delivered: false, category: 'blacklist', response: '554 5.7.1 listed' });
    assert.deepStrictEqual(
        added.map(entry => [entry.domain, entry.address, entry.response]),
        [['other.example', '192.0.2.1', '554 5.7.1 listed']]
    );
});
