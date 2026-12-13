'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const dns = require('node:dns');
const { Readable } = require('node:stream');
const { buffer } = require('node:stream/consumers');
const { promisify } = require('node:util');
const { ObjectId } = require('mongodb');
const promClient = require('prom-client');
const config = require('@zone-eu/wild-config');

config.dns.caching = true;
const { getMxConnectDnsOptions } = require('../lib/ip-tools');
const db = require('../lib/db');
const MailQueue = require('../lib/mail-queue');
const RemoteQueue = require('../lib/remote-queue');
const APIServer = require('../lib/api-server');
const plugins = require('../lib/plugins');
const { SendingZone } = require('../lib/sending-zone');

const hasTestServices = process.env.APPCONF_dbs_mongo && process.env.APPCONF_dbs_redis;
const invoke = (obj, method, ...args) => promisify(obj[method]).call(obj, ...args);

test('Queue and cache operations with MongoDB and Redis', { skip: !hasTestServices, timeout: 20000 }, async t => {
    const suffix = randomUUID().replace(/-/g, '');
    const databaseName = 'zone_mta_test_' + suffix;
    const domain = suffix + '.test';
    const dnsKey = 'resolve_' + domain + '_MX';
    const options = { collection: 'deliveries', gfs: config.queue.gfs, instanceId: 'queue-test', maxQueueTime: 60000 };
    const queue = new MailQueue(options);

    Object.assign(config.dbs, {
        sender: databaseName,
        gridfs: false,
        users: 'mongodb://',
        mongoOptions: { serverSelectionTimeoutMS: 3000, useNewUrlParser: true, useUnifiedTopology: true }
    });
    await assert.rejects(invoke(db, 'connect'));
    assert.equal(db.database, false);
    assert.equal(db.redis, false);
    config.dbs.users = false;
    const [mainDb, sameDb] = await Promise.all([invoke(db, 'connect'), invoke(db, 'connect')]);

    t.after(async () => {
        try {
            await db.mongoclient.db(databaseName).dropDatabase();
            await db.redis.del('dns:' + dnsKey, 'sts:' + domain);
        } finally {
            db.redis.disconnect();
            await queue.stop();
        }
    });
    assert.equal(mainDb, sameDb);
    assert.equal(db.gridfs, mainDb);
    assert.equal(db.senderDb.databaseName, databaseName);

    const delayed = [];
    plugins.handler = {
        runHooks(name, args, callback) {
            if (name === 'queue:delayed') {
                delayed.push(args[2]);
            }
            setImmediate(callback);
        },
        remotelog() {}
    };

    const deliveries = db.senderDb.collection(options.collection);
    const stale = await deliveries.insertOne({ locked: true, assigned: options.instanceId });
    await invoke(queue, 'init');
    assert.equal((await deliveries.findOne({ _id: stale.insertedId })).locked, false);
    await deliveries.deleteOne({ _id: stale.insertedId });
    assert.ok((await deliveries.indexes()).some(index => index.name === 'search_next'));

    await t.test('Suppresses, defers, retries and deletes stored deliveries', async t => {
        config.api.host = '127.0.0.1';
        config.api.port = 0;
        const api = new APIServer();
        api.setQueue(queue);
        await invoke(api, 'start');
        t.after(() => invoke(api, 'close'));
        const url = 'http://127.0.0.1:' + api.server.address().port + '/suppressionlist';
        const suppressionRequest = async (method, body) => {
            const response = await fetch(url, {
                method,
                headers: body && { 'Content-Type': 'application/json' },
                body: body && JSON.stringify(body)
            });
            assert.equal(response.status, 200);
            return response.json();
        };

        const { suppressed } = await suppressionRequest('POST', { address: 'DROP@example.com' });
        assert.equal((await suppressionRequest('GET')).suppressed[0].address, 'drop@example.com');

        const worker = new RemoteQueue();
        await invoke(worker, 'init', () => assert.fail('Unexpected queue command'));
        const id = 'message';
        const message = Buffer.from('From: sender@example.net\r\n\r\nHello');
        const envelope = { from: 'sender@example.net', headers: [{ key: 'from', line: 'From: sender@example.net' }] };
        await invoke(worker, 'store', id, Readable.from([message]));
        await invoke(worker, 'setMeta', id, envelope);
        const file = await queue.mongodb.collection(options.gfs + '.files').findOne({ filename: 'message ' + id });
        assert.equal(file.contentType, 'message/rfc822');
        assert.equal(file.metadata.contentType, 'message/rfc822');
        assert.deepEqual(await buffer(queue.retrieve(id)), message);

        const zone = 'default';
        await invoke(queue, 'push', id, { ...envelope, to: ['drop@example.com', 'keep@example.com'] });
        assert.equal((await invoke(queue, 'count', zone, 'active')).rows, 2);
        assert.equal((await invoke(queue, 'listQueued', zone, 'active', null, 0, 10)).length, 2);

        const delivery = await invoke(queue, 'shift', zone);
        assert.equal(delivery.recipient, 'keep@example.com');
        assert.equal(delivery.locked, true);
        assert.equal(delivery.assigned, options.instanceId);
        await invoke(queue, 'deferDelivery', delivery, 60000, { response: 'temporary failure' });
        assert.equal((await invoke(queue, 'getDelivery', id, delivery.seq))._deferred.count, 1);
        assert.equal((await invoke(queue, 'getInfo', id)).messages.find(entry => entry.seq === delivery.seq).status, 'DEFERRED');

        await queue.queueCounterUpdate();
        const gauge = await promClient.register.getSingleMetric('zonemta_queue_size').get();
        assert.equal(gauge.values.find(sample => sample.labels.type === 'deferred').value, 1);

        await invoke(queue, 'update', id, delivery.seq, { $set: { queued: new Date(0) } });
        const retry = await invoke(queue, 'shift', zone);
        assert.equal(retry.seq, delivery.seq);
        await invoke(queue, 'deferDelivery', retry, 60000, { response: 'temporary failure' });
        assert.equal(delayed[0].first, retry._deferred.first);
        await invoke(queue, 'remove', id, retry.seq);
        assert.equal(await invoke(queue, 'shift', zone), false);
        assert.equal(await invoke(queue, 'getInfo', id), false);
        assert.equal(await invoke(queue, 'getMeta', id), false);
        assert.deepEqual(await suppressionRequest('DELETE', { id: suppressed.id }), { deleted: suppressed.id });
        assert.deepEqual(await suppressionRequest('GET'), { suppressed: [] });
    });

    await t.test('Garbage collection deletes the contents of an expired delivery', async () => {
        await invoke(queue, 'store', 'expired', Readable.from([Buffer.from('expired message')]));
        await deliveries.insertOne({ _id: ObjectId.createFromTime(1), id: 'expired', seq: '001', locked: false });
        await queue.clearGarbage();
        assert.equal(await invoke(queue, 'getDelivery', 'expired', '001'), false);
        assert.equal(await invoke(queue, 'getMeta', 'expired'), false);
        assert.equal(await queue.mongodb.collection(options.gfs + '.chunks').countDocuments(), 0);
    });

    await t.test('A deferred delivery stays with its instance unless any instance may retry it', async () => {
        // defers a delivery once per response and returns the row after each deferral
        const deferAll = async (zoneConfig, globalValue, responses) => {
            config.queue.retryFromAnyInstance = globalValue;
            const zone = new SendingZone('anyretry', zoneConfig, false, queue);
            const id = 'anyretry' + randomUUID().replace(/-/g, '');
            await deliveries.insertOne({ id, seq: '001', sendingZone: 'anyretry', locked: true, assigned: options.instanceId });
            const rows = [];
            for (const response of responses) {
                const delivery = await deliveries.findOne({ id });
                await invoke(zone, 'deferDelivery', delivery, 60000, { response: '451 4.7.1 Try again later', address: '192.0.2.1', ...response });
                rows.push(await deliveries.findOne({ id }));
            }
            await deliveries.deleteOne({ id });
            return rows;
        };
        const assignedAfterOne = async (zoneConfig, globalValue) => (await deferAll({ retryFromAnyInstanceAfter: 1, ...zoneConfig }, globalValue, [{}]))[0].assigned;

        try {
            assert.equal(await assignedAfterOne({}, false), options.instanceId);
            assert.equal(await assignedAfterOne({}, true), 'no');
            assert.equal(await assignedAfterOne({ retryFromAnyInstance: true }, false), 'no');
            assert.equal(await assignedAfterOne({ retryFromAnyInstance: false }, true), options.instanceId);

            // released only on the third attempt from this instance, and never on greylisting
            const rows = await deferAll({ retryFromAnyInstance: true, retryFromAnyInstanceAfter: 3 }, false, [
                {},
                { category: 'greylist' },
                {},
                {}
            ]);
            assert.deepEqual(
                rows.map(row => [row.assigned, row._deferred.instanceAttempts]),
                [
                    [options.instanceId, 1],
                    [options.instanceId, 1],
                    [options.instanceId, 2],
                    ['no', 0]
                ]
            );
            assert.equal(rows[3].locked, false);
            assert.deepEqual(rows[3]._deferred.releasedFrom, { instanceId: options.instanceId, address: '192.0.2.1' });
        } finally {
            config.queue.retryFromAnyInstance = false;
        }
    });

    await t.test('ioredis supports the DNS and MTA-STS cache paths', async () => {
        const records = [{ priority: 10, exchange: 'mx.' + domain }];
        await invoke(dns.internalCache, 'set', dnsKey, records);
        assert.deepEqual(await getMxConnectDnsOptions({}).resolveRecords(domain, 'MX'), records);
        assert.ok((await db.redis.ttl('dns:' + dnsKey)) > 0);

        const { default: Sender } = await import('../lib/sender.js');
        const sender = new Sender('cache-test', 1, { name: 'default' });
        sender.close();
        const policy = { enabled: true, mode: 'enforce', mx: ['mx.' + domain] };
        await sender.mtaStsHandler.cache.set(domain, policy);
        assert.deepEqual(await sender.mtaStsHandler.cache.get(domain), policy);
        assert.ok((await db.redis.ttl('sts:' + domain)) > 0);
    });
});
