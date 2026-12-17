'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const config = require('@zone-eu/wild-config');

const db = require('../lib/db');
const MailQueue = require('../lib/mail-queue');

const hasTestServices = process.env.APPCONF_dbs_mongo && process.env.APPCONF_dbs_redis;

test('A zone this instance does not deliver hands its deferred deliveries back', { skip: !hasTestServices, timeout: 20000 }, async t => {
    const databaseName = 'zone_mta_test_' + randomUUID().replace(/-/g, '');
    Object.assign(config.dbs, { sender: databaseName, gridfs: false, users: false });
    await promisify(db.connect)();

    const queue = new MailQueue({ collection: 'deliveries', gfs: config.queue.gfs, instanceId: 'intake', maxQueueTime: 60000 });
    await promisify(queue.init).call(queue);
    t.after(async () => {
        queue.stopPeriodicCheck();
        try {
            await db.mongoclient.db(databaseName).dropDatabase();
        } finally {
            db.redis.disconnect();
            await queue.stop();
        }
    });

    const deliveries = queue.mongodb.collection('deliveries');
    await deliveries.insertMany([
        { id: 'a', seq: '001', sendingZone: 'bulk', assigned: 'intake', locked: false },
        { id: 'b', seq: '001', sendingZone: 'bulk', assigned: 'intake', locked: true },
        { id: 'c', seq: '001', sendingZone: 'bulk', assigned: 'other', locked: false },
        { id: 'd', seq: '001', sendingZone: 'default', assigned: 'intake', locked: false }
    ]);

    assert.equal(await queue.releaseZoneAssignments(['Bulk']), 1);
    const assigned = Object.fromEntries((await deliveries.find({}).toArray()).map(row => [row.id, row.assigned]));
    // only the unlocked row of this instance in that zone
    assert.deepEqual(assigned, { a: 'no', b: 'intake', c: 'other', d: 'intake' });
});
