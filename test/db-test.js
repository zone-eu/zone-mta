'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { promisify } = require('node:util');
const config = require('@zone-eu/wild-config');

const db = require('../lib/db');

const hasTestServices = process.env.APPCONF_dbs_mongo;
const getDBConnection = promisify(db.getDBConnection);

test('Context MongoDB options apply only to the processes of that context', { skip: !hasTestServices }, async t => {
    let original = { context: db.context, contextMongoOptions: config.dbs.contextMongoOptions };
    t.after(() => {
        db.context = original.context;
        config.dbs.contextMongoOptions = original.contextMongoOptions;
    });

    config.dbs.contextMongoOptions = { main: { monitorCommands: true }, receiver: { monitorCommands: true }, sender: {} };
    for (let [context, expected] of [
        ['main', true],
        ['receiver', true],
        ['sender', false]
    ]) {
        db.context = context;
        let client = await getDBConnection(config.dbs.mongo);
        try {
            assert.equal(Boolean(client.monitorCommands), expected, context);
        } finally {
            await client.close();
        }
    }
});
