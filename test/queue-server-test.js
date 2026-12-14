'use strict';

const test = require('node:test');
const assert = require('node:assert');
const config = require('@zone-eu/wild-config');

const QueueServer = require('../lib/queue-server');
const QueueClient = require('../lib/transport/client');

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
