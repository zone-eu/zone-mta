'use strict';

const test = require('node:test');
const assert = require('node:assert');

const EventEmitter = require('events');
const QueueServer = require('../lib/queue-server');
const readiness = require('../lib/readiness');

function fakeClient() {
    let client = new EventEmitter();
    client.sent = [];
    client.send = data => client.sent.push(data);
    return client;
}

function command(client, data) {
    return new Promise(resolve => client.onData(data, resolve));
}

test('Readiness keeps reports of the same name from different processes apart', () => {
    readiness.set('a', 'backend', false, 'down');
    readiness.set('b', 'backend', false, 'down');
    readiness.set('a', 'backend', true);

    assert.deepStrictEqual(readiness.notReady(), [{ name: 'backend', reason: 'down' }]);

    readiness.drop('b');
    assert.deepStrictEqual(readiness.notReady(), []);
});

test('Queue server records READY and forgets it when the process disconnects', async () => {
    let queueServer = new QueueServer();
    queueServer.setQueue({ locks: { releaseLockOwner() {} } });

    let client = fakeClient();
    queueServer.server.emit('client', client);

    await command(client, { cmd: 'HELLO', id: 'child-1' });
    await command(client, { req: 1, cmd: 'READY', name: 'backend', ready: false, reason: 'down' });

    assert.deepStrictEqual(client.sent, [{ req: 1, response: true }]);
    assert.deepStrictEqual(readiness.notReady(), [{ name: 'backend', reason: 'down' }]);

    client.emit('close');
    assert.deepStrictEqual(readiness.notReady(), []);
});
