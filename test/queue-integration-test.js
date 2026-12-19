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
const sendingZone = require('../lib/sending-zone');
const RemoteQueue = require('../lib/remote-queue');
const gridfsPending = require('../lib/gridfs-pending');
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
    const chunkSize = 64 * 1024;
    config.queue.gfsChunkSizeBytes = chunkSize;
    const options = {
        collection: 'deliveries',
        gfs: config.queue.gfs,
        gfsChunkSizeBytes: chunkSize,
        instanceId: 'queue-test',
        maxQueueTime: 60000,
        emptyZoneCacheTtl: '7000'
    };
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
    const bounced = [];
    plugins.handler = {
        runHooks(name, args, callback) {
            if (name === 'queue:delayed') {
                delayed.push(args[2]);
            }
            if (name === 'queue:bounce') {
                bounced.push(args[0]);
            }
            setImmediate(callback);
        },
        remotelog() {}
    };

    const deliveries = db.senderDb.collection(options.collection);
    const stale = await deliveries.insertOne({ locked: true, assigned: options.instanceId });
    // the claim index of earlier versions, left alone by init for instances not upgraded yet
    await deliveries.createIndex({ sendingZone: 1, queued: 1, locked: 1, assigned: 1, domain: 1 }, { name: 'search_next' });
    await invoke(queue, 'init');
    assert.equal((await deliveries.findOne({ _id: stale.insertedId })).locked, false);
    await deliveries.deleteOne({ _id: stale.insertedId });
    const indexes = await deliveries.indexes();
    assert.deepEqual(indexes.find(index => index.name === 'search_next').key, {
        sendingZone: 1,
        queued: 1,
        locked: 1,
        assigned: 1,
        domain: 1
    });
    assert.deepEqual(indexes.find(index => index.name === 'search_next_v2').key, {
        sendingZone: 1,
        locked: 1,
        assigned: 1,
        queued: 1,
        domain: 1
    });
    assert.ok((await deliveries.indexes()).some(index => index.name === 'bounce_time' && index.sparse));
    assert.equal(await db.senderDb.listCollections({ name: options.collection + '.schema' }).hasNext(), false);
    // what the operator does once every instance is upgraded
    await deliveries.dropIndex('search_next');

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
        assert.equal(file.chunkSize, chunkSize);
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
        assert.equal(queue.cache.data.get('empty:' + zone).ttl, 7000);
        assert.equal(await invoke(queue, 'getInfo', id), false);
        assert.equal(await invoke(queue, 'getMeta', id), false);
        assert.deepEqual(await suppressionRequest('DELETE', { id: suppressed.id }), { deleted: suppressed.id });
        const { suppressed: byQuery } = await suppressionRequest('POST', { domain: 'example.org' });
        const queryDelete = await fetch(url + '?id=' + byQuery.id, { method: 'DELETE' });
        assert.deepEqual(await queryDelete.json(), { deleted: byQuery.id });
        const repeatedDelete = await fetch(url + '?id=' + suppressed.id + '&id=' + suppressed.id, { method: 'DELETE' });
        assert.deepEqual(await repeatedDelete.json(), { error: 'Only one entry ID can be deleted per request' });
        assert.deepEqual(await suppressionRequest('GET'), { suppressed: [] });
    });

    await t.test('Index setup leaves an existing index with other keys alone', async () => {
        const collection = queue.mongodb.collection('index-setup');
        await collection.createIndex({ a: 1 }, { name: 'kept' });

        await queue.ensureIndexes([
            { collection: 'index-setup', index: { name: 'kept', key: { b: 1 } } },
            { collection: 'index-setup', index: { name: 'added', key: { c: 1 } } }
        ]);

        const indexes = Object.fromEntries((await collection.indexes()).map(index => [index.name, index]));
        assert.deepEqual(indexes.kept.key, { a: 1 });
        assert.deepEqual(indexes.added.key, { c: 1 });
        await collection.drop();
    });

    await t.test('Claiming a delivery does not read rows that cannot be claimed', async () => {
        const zone = 'claim-index';
        const due = new Date(Date.now() - 60000);
        const rows = [];
        for (let i = 0; i < 200; i++) {
            rows.push({ id: 'locked' + i, seq: '001', sendingZone: zone, queued: due, locked: true, assigned: options.instanceId, domain: 'example.com' });
            rows.push({ id: 'other' + i, seq: '001', sendingZone: zone, queued: due, locked: false, assigned: 'other-instance', domain: 'example.com' });
        }
        rows.push({ id: 'claimable', seq: '001', sendingZone: zone, queued: new Date(), locked: false, assigned: 'no', domain: 'example.com' });
        await deliveries.insertMany(rows);

        await queue.mongodb.command({ profile: 2 });
        try {
            // the claimed row has no stored message, so shift deletes it and finds nothing else
            assert.equal(await invoke(queue, 'shift', zone), false);
        } finally {
            await queue.mongodb.command({ profile: 0 });
        }

        const claim = await queue.mongodb
            .collection('system.profile')
            .findOne({ op: 'command', 'command.findAndModify': options.collection, 'command.query.sendingZone': zone });
        assert.equal(claim.planSummary, 'IXSCAN { sendingZone: 1, locked: 1, assigned: 1, queued: 1, domain: 1 }');
        assert.ok(claim.keysExamined <= 3, `keysExamined ${claim.keysExamined}`);
        await deliveries.deleteMany({ sendingZone: zone });
    });

    await t.test('Deliveries locked by a disconnected client are unlocked at once', async () => {
        const zone = 'default';
        const id = 'disconnected';
        await invoke(queue, 'store', id, Readable.from([Buffer.from('From: sender@example.net\r\n\r\nHello')]));
        await invoke(queue, 'setMeta', id, { from: 'sender@example.net', headers: [] });
        await invoke(queue, 'push', id, { from: 'sender@example.net', to: ['rcpt@example.com'], headers: [] });
        queue.cache.remove('empty:' + zone);

        const delivery = await invoke(queue, 'shift', zone, { lockOwner: 'gone' });
        assert.equal((await deliveries.findOne({ id, seq: delivery.seq })).locked, true);
        assert.equal(await invoke(queue, 'shift', zone, { lockOwner: 'other' }), false);

        assert.equal(await invoke(queue, 'releaseLockOwner', 'gone'), 1);
        assert.equal((await deliveries.findOne({ id, seq: delivery.seq })).locked, false);
        assert.equal(await invoke(queue, 'releaseLockOwner', 'gone'), 0);

        queue.cache.remove('empty:' + zone);
        const retry = await invoke(queue, 'shift', zone, { lockOwner: 'other' });
        assert.equal(retry.seq, delivery.seq);
        await invoke(queue, 'releaseDelivery', retry);
        assert.equal(await invoke(queue, 'getMeta', id), false);
    });

    await t.test('Garbage collection deletes the contents of an expired delivery', async () => {
        await invoke(queue, 'store', 'expired', Readable.from([Buffer.from('expired message')]));
        assert.equal((await queue.mongodb.collection(options.gfs + '.files').findOne({ filename: 'message expired' })).chunkSize, chunkSize);
        await deliveries.insertOne({ _id: ObjectId.createFromTime(1), id: 'expired', seq: '001', locked: false });
        await queue.clearGarbage();
        assert.equal(await invoke(queue, 'getDelivery', 'expired', '001'), false);
        assert.equal(await invoke(queue, 'getMeta', 'expired'), false);
        assert.equal(await queue.mongodb.collection(options.gfs + '.chunks').countDocuments(), 0);
        // no envelope sender to address a bounce to
        assert.equal(bounced.length, 0);
    });

    await t.test('Garbage collection keeps old bodies that are still arriving or queued', async () => {
        const idAt = minutesAgo => ObjectId.createFromTime(Math.floor((Date.now() - minutesAgo * 60000) / 1000));
        const files = queue.mongodb.collection(options.gfs + '.files');
        const chunks = queue.mongodb.collection(options.gfs + '.chunks');
        const pending = queue.mongodb.collection(options.gfs + '.pending');
        // a slow upload still arriving, a slow upload already queued and an orphan, all older than the grace
        const arriving = idAt(40);
        const queued = idAt(30);
        const orphan = idAt(60);
        await files.insertMany([
            { _id: queued, filename: 'message slowqueued', length: 1, chunkSize, uploadDate: new Date() },
            { _id: orphan, filename: 'message sloworphan', length: 1, chunkSize, uploadDate: new Date() }
        ]);
        await chunks.insertMany([
            { _id: idAt(39), files_id: arriving, n: 0, data: Buffer.from('a') },
            { _id: idAt(29), files_id: queued, n: 0, data: Buffer.from('q') },
            { _id: idAt(59), files_id: orphan, n: 0, data: Buffer.from('o') }
        ]);
        await pending.insertOne({ _id: arriving, state: 'writing', expires: new Date(Date.now() + 3 * 60000) });
        await deliveries.insertOne({ id: 'slowqueued', seq: '001', sendingZone: 'gc-keep', locked: false, queued: new Date(Date.now() + 3600000) });

        await queue.clearGarbage();

        assert.deepEqual(
            (await files.find({}).toArray()).map(file => String(file._id)),
            [String(queued)]
        );
        assert.deepEqual(
            (await chunks.find({}).sort({ _id: 1 }).toArray()).map(chunk => String(chunk.files_id)),
            [String(arriving), String(queued)]
        );

        await pending.deleteOne({ _id: arriving });
        await deliveries.deleteMany({ id: 'slowqueued' });
        await files.deleteMany({});
        await chunks.deleteMany({});
    });

    await t.test('Marker deadlines follow the database clock, not the host clock', async t => {
        const chunks = queue.mongodb.collection(options.gfs + '.chunks');
        const pending = queue.mongodb.collection(options.gfs + '.pending');
        const live = new ObjectId();
        const abandoned = new ObjectId();
        const skewed = async (offset, action) => {
            t.mock.timers.enable({ apis: ['Date'], now: Date.now() + offset });
            try {
                return await action();
            } finally {
                t.mock.timers.reset();
            }
        };

        // a writer whose clock is behind would otherwise write a deadline that has already passed
        await skewed(-10 * 60000, () => promisify(gridfsPending.markPending)(queue.mongodb, options.gfs, live, 'writing'));
        gridfsPending.stopPending(live);
        await chunks.insertOne({ files_id: live, n: 0, data: Buffer.from('live') });
        await pending.insertOne({ _id: abandoned, state: 'writing', expires: new Date(Date.now() - 60000) });
        await chunks.insertOne({ files_id: abandoned, n: 0, data: Buffer.from('abandoned') });

        // and a collector whose clock is ahead would take the live upload for an abandoned one
        await skewed(10 * 60000, () => queue.collectPendingGridfs());

        assert.ok(await pending.findOne({ _id: live }));
        assert.equal(await chunks.countDocuments({ files_id: live }), 1);
        assert.equal(await pending.findOne({ _id: abandoned }), null);
        assert.equal(await chunks.countDocuments({ files_id: abandoned }), 0);

        await pending.deleteOne({ _id: live });
        await chunks.deleteMany({ files_id: live });
    });

    await t.test('Garbage collection bounces an expired delivery', async () => {
        const created = new Date(1000);
        await invoke(queue, 'store', 'bounced', Readable.from([Buffer.from('expired message')]));
        await invoke(queue, 'setMeta', 'bounced', {
            from: 'sender@example.com',
            to: ['rcpt@example.net'],
            interface: 'feeder',
            headers: [{ key: 'subject', line: 'Subject: test' }]
        });
        await deliveries.insertOne({
            _id: ObjectId.createFromTime(1),
            id: 'bounced',
            seq: '001',
            recipient: 'rcpt@example.net',
            sendingZone: 'default',
            sessionId: 'session',
            created,
            locked: false,
            _deferred: { count: 3, response: '451 4.7.1 Try again later' }
        });
        await queue.clearGarbage();

        assert.equal(await invoke(queue, 'getDelivery', 'bounced', '001'), false);
        assert.equal(bounced.length, 1);
        assert.equal(bounced[0].id, 'bounced');
        assert.equal(bounced[0].from, 'sender@example.com');
        assert.equal(bounced[0].to, 'rcpt@example.net');
        assert.equal(bounced[0].zone, 'default');
        assert.deepEqual(bounced[0].arrivalDate, created);
        assert.equal(bounced[0].headers.getFirst('subject'), 'test');
        assert.equal(bounced[0].category, 'expired');
        assert.match(bounced[0].response, /maximum queue time, last error: 451 4\.7\.1 Try again later$/);
        assert.equal(bounced[0].lastResponse, '451 4.7.1 Try again later');
    });

    await t.test('Garbage collection bounces an expired delivery with the bounce a sender could not queue', async () => {
        await invoke(queue, 'store', 'rejected', Readable.from([Buffer.from('expired message')]));
        await invoke(queue, 'setMeta', 'rejected', { from: 'sender@example.com', headers: [] });
        await deliveries.insertOne({
            _id: ObjectId.createFromTime(1),
            id: 'rejected',
            seq: '001',
            recipient: 'rcpt@example.net',
            locked: false,
            _bounce: { category: 'recipient', response: '550 5.1.1 User unknown' }
        });
        let bouncedBefore = bounced.length;
        await queue.clearGarbage();

        assert.equal(await invoke(queue, 'getDelivery', 'rejected', '001'), false);
        assert.equal(bounced.length, bouncedBefore + 1);
        assert.equal(bounced.at(-1).category, 'recipient');
        assert.equal(bounced.at(-1).response, '550 5.1.1 User unknown');
    });

    await t.test('A delivery marked for a bounce is deferred without a delay notice', async () => {
        await invoke(queue, 'store', 'marked', Readable.from([Buffer.from('rejected message')]));
        await invoke(queue, 'setMeta', 'marked', { from: 'sender@example.com', headers: [] });
        await deliveries.insertOne({ id: 'marked', seq: '001', recipient: 'rcpt@example.net', locked: true, _deferred: { first: 1, last: 1, count: 1 } });
        const marker = { category: 'recipient', response: '550 5.1.1 User unknown' };
        assert.equal(await invoke(queue, 'markBounce', 'marked', '001', marker), true);
        assert.equal(await invoke(queue, 'markBounce', 'missing', '001', marker), false);

        let delayedBefore = delayed.length;
        await invoke(queue, 'deferDelivery', { id: 'marked', seq: '001' }, 1000, { response: marker.response });
        assert.equal(delayed.length, delayedBefore);

        let delivery = await invoke(queue, 'getDelivery', 'marked', '001');
        assert.equal(delivery.locked, false);
        assert.equal(delivery._bounce.category, 'recipient');
        await invoke(queue, 'removeMessage', 'marked');
    });

    await t.test('Garbage collection removes an expired delivery whose DSN was already queued without bouncing it again', async () => {
        await invoke(queue, 'store', 'dsnqueued', Readable.from([Buffer.from('expired message')]));
        await invoke(queue, 'setMeta', 'dsnqueued', { from: 'sender@example.com', headers: [] });
        await deliveries.insertMany([
            {
                _id: ObjectId.createFromTime(1),
                id: 'dsnqueued',
                seq: '001',
                recipient: 'rcpt@example.net',
                locked: false,
                _bounce: { category: 'recipient', response: '550 5.1.1 User unknown' }
            },
            { id: 'dsnqueued', seq: '002', recipient: 'other@example.net', locked: false }
        ]);

        // only a delivery marked for a bounce records its DSN
        await queue.markBounceQueued('dsnqueued', '001', 'dsn-id');
        await queue.markBounceQueued('dsnqueued', '002', 'dsn-id');
        assert.equal((await invoke(queue, 'getDelivery', 'dsnqueued', '001'))._bounce.dsn, 'dsn-id');
        assert.equal((await invoke(queue, 'getDelivery', 'dsnqueued', '002'))._bounce, undefined);

        await deliveries.deleteOne({ id: 'dsnqueued', seq: '002' });
        let bouncedBefore = bounced.length;
        await queue.clearGarbage();

        assert.equal(await invoke(queue, 'getDelivery', 'dsnqueued', '001'), false);
        assert.equal(bounced.length, bouncedBefore);
    });

    await t.test('Garbage collection removes an expired delivery with an empty envelope sender without a bounce', async () => {
        await invoke(queue, 'store', 'nullsender', Readable.from([Buffer.from('expired message')]));
        await invoke(queue, 'setMeta', 'nullsender', { from: '', headers: [] });
        await deliveries.insertOne({ _id: ObjectId.createFromTime(1), id: 'nullsender', seq: '001', recipient: 'rcpt@example.net', locked: false });
        let bouncedBefore = bounced.length;
        await queue.clearGarbage();

        assert.equal(await invoke(queue, 'getDelivery', 'nullsender', '001'), false);
        assert.equal(await invoke(queue, 'getMeta', 'nullsender'), false);
        assert.equal(bounced.length, bouncedBefore);
    });

    await t.test('Garbage collection expires each zone by its own maxQueueTime', async () => {
        sendingZone.sendingZonelist.set('short', { maxQueueTime: 1000 });
        sendingZone.sendingZonelist.set('kept', { maxQueueTime: 0 });
        sendingZone.sendingZonelist.set('global', { maxQueueTime: false });
        // config keys keep their case, deliveries store the zone name in lowercase
        sendingZone.sendingZonelist.set('Mixed', { maxQueueTime: 1000 });
        // distinct ids created at a given second
        const at = seconds => ObjectId.createFromHexString(seconds.toString(16).padStart(8, '0') + randomUUID().replace(/-/g, '').slice(0, 16));
        const recent = () => at(Math.round(Date.now() / 1000) - 10);
        const old = () => at(1);
        const rows = [
            ['short', recent],
            ['kept', old],
            ['global', recent],
            ['global', old],
            // a zone that is no longer configured falls back to the global maxQueueTime
            ['removed', old],
            ['mixed', recent]
        ];
        try {
            await deliveries.insertMany(rows.map(([zone, _id], i) => ({ _id: _id(), id: 'zones' + i, seq: '001', sendingZone: zone, locked: false })));
            await queue.clearGarbage();
        } finally {
            ['short', 'kept', 'global', 'Mixed'].forEach(zone => sendingZone.sendingZonelist.delete(zone));
        }

        const left = (await deliveries.find({ id: /^zones/ }).toArray()).map(row => row.id).sort();
        assert.deepEqual(left, ['zones1', 'zones2']);
        await deliveries.deleteMany({ id: /^zones/ });
    });

    await t.test('Garbage collection keeps an expired delivery whose bounce could not be queued for any instance to retry', async () => {
        await invoke(queue, 'store', 'unbounced', Readable.from([Buffer.from('expired message')]));
        await invoke(queue, 'setMeta', 'unbounced', { from: 'sender@example.com', headers: [] });
        await deliveries.insertOne({
            _id: ObjectId.createFromTime(1),
            id: 'unbounced',
            seq: '001',
            recipient: 'rcpt@example.net',
            locked: false,
            assigned: 'other-instance'
        });

        let runHooks = plugins.handler.runHooks;
        plugins.handler.runHooks = (name, args, callback) => setImmediate(() => callback(name === 'queue:bounce' ? new Error('Queue unavailable') : null));
        try {
            await queue.clearGarbage();
        } finally {
            plugins.handler.runHooks = runHooks;
        }

        // unlocked and handed back, so the GC of any instance can retry the bounce
        let delivery = await invoke(queue, 'getDelivery', 'unbounced', '001');
        assert.equal(delivery.locked, false);
        assert.equal(delivery.assigned, 'other-instance');
        assert.equal(delivery._bounce.category, 'expired');

        // the GridStore pass of a delivery from 1970 removed the message, store it again
        await invoke(queue, 'store', 'unbounced', Readable.from([Buffer.from('expired message')]));
        await invoke(queue, 'setMeta', 'unbounced', { from: 'sender@example.com', headers: [] });
        const other = new MailQueue({ ...options, instanceId: 'other-gc' });
        other.mongodb = queue.mongodb;
        other.gridstore = queue.gridstore;
        let bouncedBefore = bounced.length;
        await other.clearGarbage();
        assert.equal(await invoke(queue, 'getDelivery', 'unbounced', '001'), false);
        assert.equal(bounced.length, bouncedBefore + 1);
    });

    await t.test('Reports how long due deliveries wait to be picked up', async () => {
        const queueServerEnabled = config.queueServer.enabled;
        config.queueServer.enabled = false;
        config.zones.outbound = { pool: 'default' };
        config.zones.retired = { pool: 'default', disabled: true };
        await promisify(sendingZone.init)(queue);
        config.queueServer.enabled = queueServerEnabled;
        delete config.zones.outbound;
        delete config.zones.retired;

        const now = Date.now();
        const rows = [
            { sendingZone: 'default', queued: new Date(now - 3000), locked: false },
            { sendingZone: 'default', queued: new Date(now - 10 * 60 * 1000), locked: false, _deferred: { count: 0 } },
            { sendingZone: 'default', queued: new Date(now - 10 * 60 * 1000), locked: true },
            { sendingZone: 'default', queued: new Date(now - 3000), locked: false, _deferred: { count: 1 } },
            { sendingZone: 'default', queued: new Date(now - 3 * 60 * 1000), locked: false, _deferred: { count: 4 } },
            { sendingZone: 'default', queued: new Date(now - 3 * 60 * 1000), locked: true, _deferred: { count: 2 } },
            { sendingZone: 'default', queued: new Date(now + 60 * 1000), locked: false },
            { sendingZone: 'default', queued: new Date(now + 60 * 1000), locked: false, _deferred: { count: 1 } },
            { sendingZone: 'bounces', queued: new Date(now - 10 * 1000), locked: false },
            { sendingZone: 'bounces', queued: new Date(now - 10 * 1000), locked: false },
            { sendingZone: 'outbound', queued: new Date(now - 90 * 1000), locked: false, _deferred: { count: 1 } },
            { sendingZone: 'retired', queued: new Date(now - 3000), locked: false }
        ];
        const { insertedIds } = await deliveries.insertMany(rows);

        await queue.pickupDelayUpdate();
        await deliveries.deleteMany({ _id: { $in: Object.values(insertedIds) } });

        const { values } = await promClient.register.getSingleMetric('zonemta_pickup_delay_buckets').get();
        const counted = {};
        values.forEach(sample => {
            if (sample.value) {
                counted[[sample.labels.zone, sample.labels.attempt, sample.labels.bucket].join(' ')] = sample.value;
            }
        });
        assert.deepEqual(counted, {
            'default first 01_1-5s': 1,
            'default first 07_>5m': 1,
            'default retry 01_1-5s': 1,
            'default retry 06_2-5m': 1,
            'bounces first 02_5-15s': 2,
            'outbound retry 05_1-2m': 1
        });
        assert.deepEqual([...new Set(values.map(sample => sample.labels.zone))].sort(), ['bounces', 'default', 'outbound']);
        assert.equal(values.length, 3 * 2 * 8);
    });

    await t.test('Reports how long ago deferred deliveries were queued', async () => {
        const queueServerEnabled = config.queueServer.enabled;
        config.queueServer.enabled = false;
        config.zones.outbound = { pool: 'default' };
        config.zones.retired = { pool: 'default', disabled: true };
        await promisify(sendingZone.init)(queue);
        config.queueServer.enabled = queueServerEnabled;
        delete config.zones.outbound;
        delete config.zones.retired;

        const now = Date.now();
        const minutes = n => new Date(now - n * 60 * 1000);
        const rows = [
            { sendingZone: 'default', created: minutes(2), _deferred: { count: 1 } },
            { sendingZone: 'default', created: minutes(90), _deferred: { count: 3 } },
            { sendingZone: 'default', created: minutes(90), _deferred: { count: 4 } },
            { sendingZone: 'default', created: minutes(5 * 24 * 60), _deferred: { count: 17 } },
            { sendingZone: 'default', created: minutes(90), _deferred: { count: 0 } },
            { sendingZone: 'default', created: minutes(90) },
            { sendingZone: 'bounces', created: minutes(20), _deferred: { count: 1 } },
            { sendingZone: 'outbound', created: minutes(30 * 60), _deferred: { count: 9 } },
            { sendingZone: 'retired', created: minutes(20), _deferred: { count: 1 } }
        ];
        const { insertedIds } = await deliveries.insertMany(rows);

        await queue.deferredAgeUpdate();
        await deliveries.deleteMany({ _id: { $in: Object.values(insertedIds) } });

        const { values } = await promClient.register.getSingleMetric('zonemta_deferred_age_buckets').get();
        const counted = {};
        values.forEach(sample => {
            if (sample.value) {
                counted[sample.labels.zone + ' ' + sample.labels.bucket] = sample.value;
            }
        });
        assert.deepEqual(counted, { 'default 00_<5m': 1, 'default 04_1-2h': 2, 'default 10_>72h': 1, 'bounces 02_15-30m': 1, 'outbound 08_24-48h': 1 });
        assert.deepEqual([...new Set(values.map(sample => sample.labels.zone))].sort(), ['bounces', 'default', 'outbound']);
        assert.equal(values.length, 3 * 11);
    });

    await t.test('The deferred age gauge reads a partial index of the deferred rows', async () => {
        const index = (await deliveries.indexes()).find(entry => entry.name === 'deferred_age');
        assert.deepEqual(index.key, { sendingZone: 1, created: 1 });
        assert.deepEqual(index.partialFilterExpression, { '_deferred.count': { $gte: 1 } });

        // the gauge's $match is served by the partial index
        const plan = await deliveries.find({ sendingZone: { $in: ['default'] }, '_deferred.count': { $gte: 1 } }).explain();
        assert.match(JSON.stringify(plan.queryPlanner.winningPlan), /deferred_age/);
    });

    await t.test('Backlog gauges run where queue.backlogMetrics says', t => {
        const queueServerEnabled = config.queueServer.enabled;
        t.after(() => {
            config.queueServer.enabled = queueServerEnabled;
        });
        const enabled = (backlogMetrics, queueProcessing) => {
            config.queueServer.enabled = queueProcessing;
            return new MailQueue({ backlogMetrics }).backlogMetricsEnabled();
        };
        // auto: only where queue processing is disabled
        for (const value of [undefined, 'auto', 'sometimes']) {
            assert.equal(enabled(value, true), false);
            assert.equal(enabled(value, false), true);
        }
        for (const value of [true, 'true']) {
            assert.equal(enabled(value, true), true);
        }
        for (const value of [false, 'false']) {
            assert.equal(enabled(value, false), false);
        }

        assert.equal(new MailQueue({}).backlogMetricsInterval, 60 * 1000);
        assert.equal(new MailQueue({ backlogMetricsInterval: '30000' }).backlogMetricsInterval, 30000);
        assert.equal(new MailQueue({ backlogMetricsInterval: 10 }).backlogMetricsInterval, 60 * 1000);
    });

    await t.test('Garbage collection reclaims the deliveries of an instance that is gone', async t => {
        const instances = db.senderDb.collection(options.collection + '.instances');
        // no document until the zones are known
        assert.equal(await instances.findOne({ _id: options.instanceId }), null);
        await queue.setInventory([{ name: 'reclaimzone', addresses: ['192.0.2.1'] }]);
        const own = await instances.findOne({ _id: options.instanceId });
        assert.deepEqual(own.zones, [{ name: 'reclaimzone', addresses: ['192.0.2.1'] }]);
        assert.ok(Date.now() - own.seen.getTime() < 60 * 1000);

        const longAgo = new Date(Date.now() - 60 * 60 * 1000);
        const zones = [{ name: 'reclaimzone', addresses: [] }];
        await instances.insertMany([
            { _id: 'gone', seen: longAgo, zones },
            { _id: 'alive', seen: new Date(), zones },
            { _id: 'returned', seen: longAgo, zones },
            { _id: 'dying', seen: longAgo, zones }
        ]);
        const rows = await deliveries.insertMany([
            { id: 'reclaim', sendingZone: 'reclaimzone', seq: '001', assigned: 'gone', locked: true, lockTime: longAgo.getTime() },
            { id: 'reclaim', sendingZone: 'reclaimzone', seq: '002', assigned: 'gone', locked: false, lockTime: 0 },
            { id: 'reclaim', sendingZone: 'reclaimzone', seq: '003', assigned: 'alive', locked: true, lockTime: longAgo.getTime() },
            { id: 'reclaim', sendingZone: 'reclaimzone', seq: '004', assigned: 'alive', locked: false, lockTime: 0 },
            // locked again by an instance that came back before its heartbeat was refreshed
            { id: 'reclaim', sendingZone: 'reclaimzone', seq: '005', assigned: 'returned', locked: true, lockTime: Date.now() },
            // locked shortly before its instance went away
            { id: 'reclaim', sendingZone: 'reclaimzone', seq: '006', assigned: 'dying', locked: true, lockTime: Date.now() },
            { id: 'reclaim', sendingZone: 'reclaimzone', seq: '007', assigned: 'dying', locked: false, lockTime: 0 }
        ]);
        const state = async seq => {
            const row = await deliveries.findOne({ _id: rows.insertedIds[Number(seq) - 1] });
            return [row.assigned, row.locked];
        };
        t.after(async () => {
            queue.reclaimGoneInstances = false;
            await deliveries.deleteMany({ id: 'reclaim' });
            await instances.deleteMany({ _id: { $in: ['gone', 'alive', 'returned', 'dying'] } });
        });

        // off unless enabled
        assert.equal(queue.reclaimGoneInstances, false);
        await queue.clearGarbage();
        assert.deepEqual(await state('002'), ['gone', false]);
        assert.ok(await instances.findOne({ _id: 'gone' }));

        queue.reclaimGoneInstances = true;
        // a host whose clock is 7 minutes ahead does not take a live instance for gone
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 7 * 60 * 1000 });
        try {
            await queue.reclaimGoneOwners();
        } finally {
            t.mock.timers.reset();
        }
        assert.deepEqual(await state('001'), ['no', false]);
        assert.deepEqual(await state('002'), ['no', false]);
        assert.deepEqual(await state('003'), ['alive', true]);
        assert.deepEqual(await state('004'), ['alive', false]);
        assert.deepEqual(await state('005'), ['returned', true]);
        assert.deepEqual(await state('006'), ['dying', true]);
        assert.deepEqual(await state('007'), ['no', false]);
        assert.equal(await instances.findOne({ _id: 'gone' }), null);
        assert.ok(await instances.findOne({ _id: 'alive' }));
        // kept while a lock of its own is left, so a later pass can still reclaim it
        assert.ok(await instances.findOne({ _id: 'dying' }));

        await deliveries.updateOne({ _id: rows.insertedIds[5] }, { $set: { lockTime: longAgo.getTime() } });
        await queue.clearGarbage();
        assert.deepEqual(await state('006'), ['no', false]);
        assert.equal(await instances.findOne({ _id: 'dying' }), null);
    });

    await t.test('Garbage collection reclaims the deliveries of a zone a live instance no longer delivers', async t => {
        const instances = db.senderDb.collection(options.collection + '.instances');
        await instances.insertOne({ _id: 'zoned', seen: new Date(), zones: [{ name: 'kept', addresses: ['192.0.2.1'] }] });
        const rows = await deliveries.insertMany([
            { id: 'zonereclaim', seq: '001', sendingZone: 'kept', assigned: 'zoned', locked: false, lockTime: 0 },
            { id: 'zonereclaim', seq: '002', sendingZone: 'dropped', assigned: 'zoned', locked: false, lockTime: 0 },
            { id: 'zonereclaim', seq: '003', sendingZone: 'dropped', assigned: 'zoned', locked: true, lockTime: Date.now() }
        ]);
        const assigned = async seq => (await deliveries.findOne({ _id: rows.insertedIds[Number(seq) - 1] })).assigned;
        t.after(async () => {
            queue.reclaimGoneInstances = false;
            await deliveries.deleteMany({ id: 'zonereclaim' });
            await instances.deleteOne({ _id: 'zoned' });
        });

        queue.reclaimGoneInstances = true;
        await queue.reclaimGoneOwners();
        assert.equal(await assigned('001'), 'zoned');
        assert.equal(await assigned('002'), 'no');
        // the instance may still be sending it
        assert.equal(await assigned('003'), 'zoned');
    });

    await t.test('The addresses of the live instances make the inventory, an instance that delivers no zone leaves it', async t => {
        const instances = db.senderDb.collection(options.collection + '.instances');
        const own = await instances.findOne({ _id: options.instanceId });
        t.after(async () => {
            await instances.deleteMany({ _id: { $in: ['other', 'stale'] } });
            await queue.setInventory(own.zones);
        });

        await instances.insertMany([
            { _id: 'other', seen: new Date(), zones: [{ name: 'reclaimzone', addresses: ['192.0.2.2'] }] },
            { _id: 'stale', seen: new Date(Date.now() - 60 * 60 * 1000), zones: [{ name: 'reclaimzone', addresses: ['192.0.2.3'] }] }
        ]);
        let inventory = await queue.blacklist.loadInventory();
        assert.deepEqual([...inventory.get('reclaimzone')].sort(), ['192.0.2.1', '192.0.2.2']);

        await queue.setInventory([]);
        assert.equal(await instances.findOne({ _id: options.instanceId }), null);
        inventory = await queue.blacklist.loadInventory();
        assert.deepEqual([...inventory.get('reclaimzone')], ['192.0.2.2']);
    });

    await t.test('A failed reclaim does not stop the rest of garbage collection', async t => {
        t.mock.method(queue, 'reclaimGoneOwners', async () => {
            throw new Error('reclaim failed');
        });
        const { insertedId } = await deliveries.insertOne({
            id: 'expiredlock',
            seq: '001',
            assigned: options.instanceId,
            locked: true,
            lockTime: Date.now() - 2 * 60 * 60 * 1000
        });
        await queue.clearGarbage();
        assert.equal((await deliveries.findOne({ _id: insertedId })).locked, false);
        await deliveries.deleteOne({ _id: insertedId });
    });

    await t.test('The reclaim settings are read from text and checked', () => {
        const settings = value => {
            const other = new MailQueue({ reclaimGoneInstances: value.enabled, reclaimGoneInstancesAfter: value.after });
            return [other.reclaimGoneInstances, other.reclaimGoneInstancesAfter];
        };
        assert.deepEqual(settings({}), [false, 5 * 60 * 1000]);
        assert.deepEqual(settings({ enabled: 'true', after: '600000' }), [true, 600000]);
        // shorter than two heartbeats would take a live instance for gone
        assert.deepEqual(settings({ enabled: true, after: 60000 }), [true, 5 * 60 * 1000]);
        assert.deepEqual(settings({ enabled: 'off', after: 'soon' }), [false, 5 * 60 * 1000]);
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
        const assignedAfterOne = async (zoneConfig, globalValue) =>
            (await deferAll({ retryFromAnyInstanceAfter: 1, ...zoneConfig }, globalValue, [{}]))[0].assigned;

        try {
            assert.equal(await assignedAfterOne({}, false), options.instanceId);
            assert.equal(await assignedAfterOne({}, true), 'no');
            assert.equal(await assignedAfterOne({ retryFromAnyInstance: true }, false), 'no');
            assert.equal(await assignedAfterOne({ retryFromAnyInstance: false }, true), options.instanceId);

            // released only on the third attempt from this instance, and never on greylisting
            const rows = await deferAll({ retryFromAnyInstance: true, retryFromAnyInstanceAfter: 3 }, false, [{}, { category: 'greylist' }, {}, {}]);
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

    await t.test('A blacklisted delivery is released at once when every pool address of the instance is blocked', async () => {
        const zone = new SendingZone('blockedpool', { pool: [{ address: '192.0.2.1' }] }, false, queue);
        const id = 'blockedpool' + randomUUID().replace(/-/g, '');
        await deliveries.insertOne({ id, seq: '001', domain: 'blocked.example', sendingZone: 'blockedpool', locked: true, assigned: options.instanceId });
        const key = queue.blacklist.constructor.key('blocked.example', '192.0.2.1');
        queue.blacklist.entries.set(key, { address: '192.0.2.1', domain: 'blocked.example', expires: new Date(Date.now() + 3600 * 1000) });
        try {
            const delivery = await deliveries.findOne({ id });
            const before = Date.now();
            await invoke(zone, 'deferDelivery', delivery, 60000, { category: 'blacklist', response: '554 5.7.1 Listed', address: '192.0.2.1' });
            const row = await deliveries.findOne({ id });
            assert.equal(row.assigned, 'no');
            assert.deepEqual(row._deferred.releasedFrom, { instanceId: options.instanceId, address: '192.0.2.1' });
            assert.ok(row._deferred.next < before + 2 * 60000, 'deferred by the schedule, not to the end of the block');
        } finally {
            queue.blacklist.entries.delete(key);
            await deliveries.deleteOne({ id });
        }
    });

    await t.test('Garbage collection drops a failed delivery whose bounce could not be queued within bounceRetryTime', async () => {
        sendingZone.sendingZonelist.set('noexpiry', { maxQueueTime: 0 });
        const hour = 3600 * 1000;
        const rows = [
            ['stale', 25 * hour],
            ['fresh', 23 * hour]
        ];
        for (let [id] of rows) {
            await invoke(queue, 'store', id, Readable.from([Buffer.from('failed message')]));
            await invoke(queue, 'setMeta', id, { from: 'sender@example.com', headers: [] });
        }
        // queued just now in a zone that never expires its deliveries
        await deliveries.insertMany(
            rows.map(([id, age]) => ({
                id,
                seq: '001',
                recipient: 'rcpt@example.net',
                sendingZone: 'noexpiry',
                locked: false,
                assigned: 'no',
                _bounce: { category: 'recipient', response: '550 5.1.1 User unknown', time: Date.now() - age }
            }))
        );

        let runHooks = plugins.handler.runHooks;
        let attempts = [];
        plugins.handler.runHooks = (name, args, callback) => {
            attempts.push(args[0].id);
            setImmediate(() => callback(name === 'queue:bounce' ? new Error('Queue unavailable') : null));
        };
        try {
            await queue.clearGarbage();
        } finally {
            plugins.handler.runHooks = runHooks;
            sendingZone.sendingZonelist.delete('noexpiry');
        }

        // the stale one got one last try before it was dropped, the fresh one is left to its sender
        assert.deepEqual(attempts, ['stale']);
        assert.equal(await invoke(queue, 'getDelivery', 'stale', '001'), false);
        assert.equal((await invoke(queue, 'getDelivery', 'fresh', '001')).locked, false);
        await deliveries.deleteMany({ id: 'fresh' });
    });

    await t.test('Garbage collection removes expired deliveries without a bounce when bounceExpired is off', async () => {
        for (let id of ['silent', 'failed']) {
            await invoke(queue, 'store', id, Readable.from([Buffer.from('expired message')]));
            await invoke(queue, 'setMeta', id, { from: 'sender@example.com', headers: [] });
        }
        await deliveries.insertMany([
            { _id: ObjectId.createFromTime(1), id: 'silent', seq: '001', recipient: 'rcpt@example.net', locked: false },
            // a delivery that failed for good still gets the bounce it is waiting for
            {
                _id: ObjectId.createFromTime(2),
                id: 'failed',
                seq: '001',
                recipient: 'rcpt@example.net',
                locked: false,
                _bounce: { category: 'recipient', response: '550 5.1.1 User unknown', time: Date.now() }
            }
        ]);

        let bouncedBefore = bounced.length;
        options.bounceExpired = 'false';
        try {
            await queue.clearGarbage();
        } finally {
            delete options.bounceExpired;
        }

        assert.equal(await invoke(queue, 'getDelivery', 'silent', '001'), false);
        assert.equal(await invoke(queue, 'getDelivery', 'failed', '001'), false);
        assert.deepEqual(
            bounced.slice(bouncedBefore).map(bounce => bounce.id),
            ['failed']
        );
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

    await t.test('Stopping the queue waits for a disconnected client to be unlocked', async () => {
        const zone = 'default';
        const id = 'stopping';
        await invoke(queue, 'store', id, Readable.from([Buffer.from('From: sender@example.net\r\n\r\nHello')]));
        await invoke(queue, 'setMeta', id, { from: 'sender@example.net', headers: [] });
        await invoke(queue, 'push', id, { from: 'sender@example.net', to: ['rcpt@example.com'], headers: [] });
        queue.cache.remove('empty:' + zone);

        const delivery = await invoke(queue, 'shift', zone, { lockOwner: 'stopped' });
        queue.releaseLockOwner('stopped');
        await queue.stop();
        await db.mongoclient.connect();
        assert.equal((await deliveries.findOne({ id, seq: delivery.seq })).locked, false);
    });
});
