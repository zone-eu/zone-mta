'use strict';

const test = require('node:test');
const assert = require('node:assert');

const EventEmitter = require('events');
const childProcess = require('child_process');
const QueueServer = require('../lib/queue-server');
const readiness = require('../lib/readiness');
const SMTPProxy = require('../lib/receiver/smtp-proxy');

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
    queueServer.setQueue({ releaseLockOwner() {}, locks: { releaseLockOwner() {} } });

    let client = fakeClient();
    queueServer.server.emit('client', client);

    await command(client, { cmd: 'HELLO', id: 'child-1' });
    await command(client, { req: 1, cmd: 'READY', name: 'backend', ready: false, reason: 'down' });

    assert.deepStrictEqual(client.sent, [{ req: 1, response: true }]);
    assert.deepStrictEqual(readiness.notReady(), [{ name: 'backend', reason: 'down' }]);

    client.emit('close');
    assert.deepStrictEqual(readiness.notReady(), []);
});

test('A receiver is not ready from its spawn until it reports its plugins loaded', () => {
    let originalFork = childProcess.fork;
    let child = new EventEmitter();
    let childId;
    childProcess.fork = (file, args) => {
        childId = args.find(arg => arg.startsWith('--interfaceId=')).split('=')[1];
        return child;
    };

    try {
        let proxy = new SMTPProxy('feeder', { name: 'feeder' });
        proxy.spawnReceiver();
        assert.deepStrictEqual(readiness.notReady(), [{ name: 'plugins', reason: 'loading' }]);

        readiness.set(childId, 'plugins', true);
        assert.deepStrictEqual(readiness.notReady(), []);

        readiness.set(childId, 'plugins', false, 'loading');
        proxy.closing = true;
        child.emit('close', 0);
        assert.deepStrictEqual(readiness.notReady(), []);
    } finally {
        childProcess.fork = originalFork;
    }
});
