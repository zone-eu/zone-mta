'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const config = require('@zone-eu/wild-config');
const promClient = require('prom-client');

const db = require('../lib/db');
const MailQueue = require('../lib/mail-queue');
const APIServer = require('../lib/api-server');
const { SendingZone, list: sendingZoneList } = require('../lib/sending-zone');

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
    const collection = db.senderDb.collection('deliveries.blacklist');
    const send = async (method, query, body) =>
        fetch(url + (query ? '?' + new URLSearchParams(query) : ''), {
            method,
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined
        });
    const request = async (method, query) => {
        const response = await send(method, query);
        assert.equal(response.status, 200);
        return response.json();
    };
    const stored = async count => {
        // the write is not awaited by the deferral
        while ((await collection.countDocuments({})) < count) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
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

    const ttlIndex = (await collection.indexes()).find(index => index.name === 'blacklist_expires');
    assert.equal(ttlIndex.expireAfterSeconds, 0);

    await t.test('A blacklist response blocks the address on every instance', async () => {
        await block(first, '192.0.2.10', 'example.com');
        await block(first, '192.0.2.11', 'example.com');
        await block(second, '192.0.2.10', 'example.org');

        // at once on the reporting instance
        assert.deepEqual(first.blacklist.addresses('example.com').sort(), ['192.0.2.10', '192.0.2.11']);
        assert.deepEqual([...first.blacklist.countByAddress()].sort(), [
            ['192.0.2.10', 1],
            ['192.0.2.11', 1]
        ]);

        // on the others from the next reload
        await stored(3);
        await second.blacklist.reload();
        assert.deepEqual(second.blacklist.addresses('example.com').sort(), ['192.0.2.10', '192.0.2.11']);
        assert.deepEqual(second.blacklist.addresses('example.org'), ['192.0.2.10']);

    });

    await t.test('Only an instance that delivers a zone reports the blocked addresses', async () => {
        const reported = async () => {
            await second.queueCounterUpdate();
            const gauge = await promClient.register.getSingleMetric('zonemta_blacklisted').get();
            return gauge.values.map(value => [value.labels.address, value.value]).sort();
        };
        const zones = sendingZoneList();
        try {
            zones.set('blacklisted', { disabledDelivery: true });
            assert.deepEqual(await reported(), []);

            // one series per address, valued by the domains that block it
            zones.set('blacklisted', { disabledDelivery: false });
            assert.deepEqual(await reported(), [
                ['192.0.2.10', 2],
                ['192.0.2.11', 1]
            ]);
        } finally {
            zones.delete('blacklisted');
        }
    });

    await t.test('The same address and domain is stored once, whichever instance reports it', async () => {
        await Promise.all([block(first, '192.0.2.10', 'example.com'), block(second, '192.0.2.10', 'example.com')]);
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(await collection.countDocuments({ address: '192.0.2.10', domain: 'example.com' }), 1);
        assert.ok((await collection.indexes()).find(index => index.name === 'blacklist_address_domain' && index.unique));
    });

    await t.test('A restart keeps the entries', async () => {
        first.stopPeriodicCheck();
        first = new MailQueue(options('first'));
        await invoke(first, 'init');
        assert.deepEqual(first.blacklist.addresses('example.com').sort(), ['192.0.2.10', '192.0.2.11']);
        assert.deepEqual(first.blacklist.addresses('example.org'), ['192.0.2.10']);
    });

    await t.test('A block whose write has not been confirmed survives a reload', async () => {
        let failing = { updateOne: () => Promise.reject(new Error('write failed')), find: (...args) => collection.find(...args) };
        Object.defineProperty(first.blacklist, 'collection', { get: () => failing, configurable: true });
        try {
            first.blacklist.add({ address: '192.0.2.20', domain: 'example.com' }, 60000);
            await new Promise(resolve => setTimeout(resolve, 20));
            await first.blacklist.reload();
            assert.ok(first.blacklist.has('example.com', '192.0.2.20'));
        } finally {
            first.blacklist.entries.delete('example.com:192.0.2.20');
            delete first.blacklist.collection;
        }
    });

    await t.test('Any instance lists every entry', async () => {
        const { list } = await request('GET');
        assert.deepEqual(list.map(entry => [entry.address, entry.domain]).sort(), [
            ['192.0.2.10', 'example.com'],
            ['192.0.2.10', 'example.org'],
            ['192.0.2.11', 'example.com']
        ]);
        assert.equal(list[0].response, '554 5.7.1 ' + list[0].address + ' is listed');
        assert.deepEqual((await request('GET', { domain: 'EXAMPLE.com' })).list.map(entry => entry.address).sort(), ['192.0.2.10', '192.0.2.11']);
    });

    await t.test('A filter that is not text is refused', async () => {
        let response = await send('DELETE', null, { domain: { toString: 'x' } });
        assert.equal(response.status, 400);
        // the query parser turns this into an object
        response = await send('GET', { 'address[$ne]': 'x' });
        assert.equal(response.status, 400);
        assert.equal((await collection.countDocuments({})) >= 3, true);
    });

    await t.test('A delete without a usable filter is refused, all=true clears the list', async () => {
        for (let query of [null, { adress: '192.0.2.10' }, { address: '' }, { address: ' ' }]) {
            assert.equal((await send('DELETE', query)).status, 400, JSON.stringify(query));
        }
        assert.equal(await collection.countDocuments({}), 3);

        assert.deepEqual(await request('DELETE', { address: '192.0.2.10', domain: 'example.com' }), { deleted: 1 });
        // lifted at once on the instance that served the delete, on the others at the next reload
        assert.equal(second.blacklist.has('example.com', '192.0.2.10'), false);
        assert.ok(first.blacklist.has('example.com', '192.0.2.10'));
        await first.blacklist.reload();
        assert.deepEqual(first.blacklist.addresses('example.com'), ['192.0.2.11']);

        assert.deepEqual(await request('DELETE', { all: 'true' }), { deleted: 2 });
        assert.deepEqual((await request('GET')).list, []);
        assert.equal(second.blacklist.countByAddress().size, 0);
    });

    await t.test('An expired entry is no longer used or listed', async () => {
        second.blacklist.add({ address: '192.0.2.13', domain: 'example.com' }, 1);
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(second.blacklist.has('example.com', '192.0.2.13'), false);
        assert.deepEqual(second.blacklist.addresses('example.com'), []);
        assert.deepEqual((await request('GET')).list, []);
    });
});
