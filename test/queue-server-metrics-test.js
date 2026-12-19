'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const promClient = require('prom-client');
const QueueServer = require('../lib/queue-server');

const gauge = new promClient.Gauge({ name: 'queue_server_test_gauge', help: 'test', labelNames: ['pid'] });
const counter = new promClient.Counter({ name: 'queue_server_test_counter', help: 'test' });

const values = async metric => (await metric.get()).values.map(({ labels, value }) => [labels.pid, value]);

let req = 0;
const send = (client, data) => client.onData({ cmd: 'COUNTMETRICS', req: ++req, ...data }, () => false);

const connect = t => {
    gauge.reset();
    counter.reset();
    t.after(() => {
        gauge.reset();
        counter.reset();
    });
    const queueServer = new QueueServer();
    queueServer.queue = { releaseLockOwner: () => false, locks: { releaseLockOwner: () => [] } };
    const client = new EventEmitter();
    client.send = () => false;
    queueServer.server.emit('client', client);
    client.onData({ cmd: 'HELLO', id: 'smtp-1' }, () => false);
    return client;
};

test('COUNTMETRICS updates a metric it does not own by name, with labels and a value', async t => {
    const client = connect(t);
    send(client, { metric: gauge.name, func: 'set', labels: { pid: '101' }, value: 3 });
    send(client, { metric: gauge.name, func: 'inc', labels: { pid: '101' } });
    send(client, { metric: counter.name, func: 'inc', value: 2 });
    send(client, { metric: counter.name, func: 'inc' });
    assert.deepEqual(await values(gauge), [['101', 4]]);
    assert.deepEqual(await values(counter), [[undefined, 3]]);
});

test('COUNTMETRICS ignores an unknown metric and a label the metric does not declare', async t => {
    const client = connect(t);
    send(client, { metric: 'queue_server_test_missing', func: 'inc' });
    send(client, { metric: gauge.name, func: 'set', labels: { zone: 'default' }, value: 1 });
    assert.deepEqual(await values(gauge), []);
});
