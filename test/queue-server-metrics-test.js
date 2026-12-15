'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const promClient = require('prom-client');
const QueueServer = require('../lib/queue-server');

const gauge = new promClient.Gauge({ name: 'queue_server_test_gauge', help: 'test', labelNames: ['pid'] });

const series = async () => (await gauge.get()).values.map(({ labels, value }) => [labels.pid, value]);

let req = 0;
const set = (client, pid, value) => client.onData({ cmd: 'COUNTMETRICS', metric: gauge.name, func: 'set', labels: { pid }, value, req: ++req }, () => false);

const setup = t => {
    gauge.reset();
    const queueServer = new QueueServer();
    queueServer.queue = { locks: { releaseLockOwner: () => [] } };
    t.after(() => gauge.reset());
    return id => {
        const client = new EventEmitter();
        client.send = () => false;
        queueServer.server.emit('client', client);
        client.onData({ cmd: 'HELLO', id }, () => false);
        return client;
    };
};

test('COUNTMETRICS sets a metric it does not own by name', async t => {
    const connect = setup(t);
    set(connect('smtp-1'), '101', 1);
    assert.deepEqual(await series(), [['101', 1]]);
});

test('Gauge series a process set are removed when its connection closes', async t => {
    const connect = setup(t);
    const first = connect('smtp-1');
    const second = connect('smtp-2');
    set(first, '101', 1);
    set(second, '102', 0);

    first.emit('close');
    assert.deepEqual(await series(), [['102', 0]]);

    second.emit('error', new Error('connection reset'));
    second.emit('close');
    assert.deepEqual(await series(), []);
});
