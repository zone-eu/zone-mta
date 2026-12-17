'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const promClient = require('prom-client');
const QueueServer = require('../lib/queue-server');

const gaugeValue = async () => {
    const { values } = await promClient.register.getSingleMetric('zonemta_connection_pool_size').get();
    return values.length ? values[0].value : 0;
};

let req = 0;
const pool = (client, func) => client.onData({ cmd: 'COUNTMETRICS', metric: 'connPoolSizeGauge', func, req: ++req }, () => false);

const setup = t => {
    promClient.register.getSingleMetric('zonemta_connection_pool_size').reset();
    const queueServer = new QueueServer();
    queueServer.queue = { releaseLockOwner: () => false, locks: { releaseLockOwner: () => [] } };
    const connect = id => {
        const client = new EventEmitter();
        client.send = () => false;
        queueServer.server.emit('client', client);
        client.onData({ cmd: 'HELLO', id }, () => false);
        return client;
    };
    t.after(() => promClient.register.getSingleMetric('zonemta_connection_pool_size').reset());
    return connect;
};

test('A closed sender connection releases the connections it still had pooled', async t => {
    const connect = setup(t);
    const client = connect('sender-1');
    pool(client, 'inc');
    pool(client, 'inc');
    pool(client, 'inc');
    pool(client, 'dec');
    assert.equal(await gaugeValue(), 2);

    client.emit('close');
    assert.equal(await gaugeValue(), 0);
});

test('A sender connection that fails releases its pooled connections once', async t => {
    const connect = setup(t);
    const client = connect('sender-1');
    pool(client, 'inc');
    pool(client, 'inc');

    client.emit('error', new Error('connection reset'));
    client.emit('close');
    assert.equal(await gaugeValue(), 0);
});

test('Closing one sender connection leaves the pool of another', async t => {
    const connect = setup(t);
    const first = connect('sender-1');
    const second = connect('sender-2');
    pool(first, 'inc');
    pool(first, 'inc');
    pool(second, 'inc');
    assert.equal(await gaugeValue(), 3);

    first.emit('close');
    assert.equal(await gaugeValue(), 1);
});
