'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const config = require('@zone-eu/wild-config');

const db = require('../lib/db');
const MailQueue = require('../lib/mail-queue');
const APIServer = require('../lib/api-server');
const { SendingZone } = require('../lib/sending-zone');

const hasTestServices = process.env.APPCONF_dbs_mongo && process.env.APPCONF_dbs_redis;
const invoke = (obj, method, ...args) => promisify(obj[method]).call(obj, ...args);

test('Blacklist entries are stored in MongoDB and shared by every instance', { skip: !hasTestServices, timeout: 20000 }, async t => {
    const databaseName = 'zone_mta_test_' + randomUUID().replace(/-/g, '');
    const options = instanceId => ({ collection: 'deliveries', gfs: config.queue.gfs, instanceId, maxQueueTime: 60000 });

    Object.assign(config.dbs, { sender: databaseName, gridfs: false, users: false });
    await invoke(db, 'connect');

    let first = new MailQueue(options('first'));
    const second = new MailQueue(options('second'));
    await invoke(first, 'init');
    await invoke(second, 'init');

    config.api.host = '127.0.0.1';
    config.api.port = 0;
    const api = new APIServer();
    api.setQueue(second);
    await invoke(api, 'start');

    t.after(async () => {
        await invoke(api, 'close');
        first.stopPeriodicCheck();
        second.stopPeriodicCheck();
        try {
            await db.mongoclient.db(databaseName).dropDatabase();
        } finally {
            db.redis.disconnect();
            await second.stop();
        }
    });

    const url = 'http://127.0.0.1:' + api.server.address().port + '/blacklist';
    const request = async (method, query) => {
        const response = await fetch(url + (query ? '?' + new URLSearchParams(query) : ''), { method });
        assert.equal(response.status, 200);
        return response.json();
    };

    // the zone side of a deferral: a blacklist response blocks the source address for the domain
    const block = (queue, address, domain) =>
        new Promise((resolve, reject) =>
            SendingZone.prototype.deferDelivery.call(
                { queue: Object.assign(Object.create(queue), { deferDelivery: (delivery, ttl, responseData, callback) => callback(null, true) }) },
                { id: 'message', seq: '001', domain },
                60000,
                { category: 'blacklist', address, response: '554 5.7.1 ' + address + ' is listed' },
                err => (err ? reject(err) : resolve())
            )
        );

    const collection = db.senderDb.collection('deliveries.blacklist');
    const ttlIndex = (await collection.indexes()).find(index => index.name === 'blacklist_expires');
    assert.equal(ttlIndex.expireAfterSeconds, 0);

    await t.test('A blacklist response blocks the address for this instance only', async () => {
        await block(first, '192.0.2.10', 'example.com');
        await block(first, '192.0.2.11', 'example.com');
        await block(second, '192.0.2.10', 'example.org');

        assert.deepEqual(first.blacklist.addresses('example.com').sort(), ['192.0.2.10', '192.0.2.11']);
        assert.deepEqual(first.blacklist.addresses('example.org'), []);
        assert.deepEqual(second.blacklist.addresses('example.com'), []);
        assert.equal(first.blacklist.count(), 2);
    });

    await t.test('A restart keeps the entries', async () => {
        // the write is not awaited by the deferral
        while ((await collection.countDocuments({})) < 3) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        first.stopPeriodicCheck();
        first = new MailQueue(options('first'));
        await invoke(first, 'init');
        assert.deepEqual(first.blacklist.addresses('example.com').sort(), ['192.0.2.10', '192.0.2.11']);
    });

    await t.test('Any instance lists the entries of every instance', async () => {
        const { list } = await request('GET');
        assert.deepEqual(
            list.map(entry => [entry.instanceId, entry.address, entry.domain]).sort(),
            [
                ['first', '192.0.2.10', 'example.com'],
                ['first', '192.0.2.11', 'example.com'],
                ['second', '192.0.2.10', 'example.org']
            ]
        );
        assert.equal(list[0].response, '554 5.7.1 ' + list[0].address + ' is listed');

        assert.deepEqual(
            (await request('GET', { address: '192.0.2.10' })).list.map(entry => entry.instanceId).sort(),
            ['first', 'second']
        );
        assert.deepEqual(
            (await request('GET', { instanceId: 'first', domain: 'EXAMPLE.com' })).list.map(entry => entry.address).sort(),
            ['192.0.2.10', '192.0.2.11']
        );
    });

    await t.test('A deleted entry is lifted on its own instance at the next reload', async () => {
        assert.deepEqual(await request('DELETE', { instanceId: 'first', address: '192.0.2.10', domain: 'example.com' }), { deleted: 1 });

        assert.ok(first.blacklist.has('example.com', '192.0.2.10'));
        await first.blacklist.reload();
        assert.deepEqual(first.blacklist.addresses('example.com'), ['192.0.2.11']);
    });

    await t.test('A delete served by the instance that owns the entry lifts it at once', async () => {
        assert.deepEqual(await request('DELETE', { domain: 'example.org' }), { deleted: 1 });
        assert.equal(second.blacklist.has('example.org', '192.0.2.10'), false);
    });

    await t.test('A delete without a filter clears the blacklist', async () => {
        await block(second, '192.0.2.12', 'example.net');
        while ((await collection.countDocuments({})) < 2) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.deepEqual(await request('DELETE'), { deleted: 2 });
        assert.deepEqual((await request('GET')).list, []);
        assert.equal(second.blacklist.count(), 0);
    });

    await t.test('An expired entry is no longer used or listed', async () => {
        second.blacklist.add({ address: '192.0.2.13', domain: 'example.com' }, 1);
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(second.blacklist.has('example.com', '192.0.2.13'), false);
        assert.deepEqual(second.blacklist.addresses('example.com'), []);
        assert.deepEqual((await request('GET')).list, []);
    });
});
