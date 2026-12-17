'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const plugins = require('../lib/plugins');
const Sender = require('../lib/sender');

function createSender(entries) {
    plugins.handler = {
        remotelog(id, seq, action, data) {
            entries.push({ action, data });
        }
    };
    const sender = new Sender('sender-remotelog-test', 1, { name: 'default' }, () => false);
    sender.close();
    sender.deferDelivery = (delivery, ttl, smtpLog, smtpResponse, bounce, callback) => callback(null, true);
    sender.releaseDelivery = (delivery, callback) => callback(null, false);
    return sender;
}

function createDelivery() {
    return {
        id: 'test',
        seq: '001',
        from: 'sender@example.com',
        recipient: 'rcpt@example.net',
        domain: 'example.net',
        headers: { getFirst: () => '', getList: () => [] }
    };
}

function createConnection() {
    return {
        options: {
            servername: 'mx.example.net',
            host: '192.0.2.25',
            port: 587,
            localAddress: '198.51.100.7'
        },
        logtrail: []
    };
}

function rcptError(responseCode) {
    const err = new Error(`${responseCode} Mailbox unavailable`);
    err.response = err.message;
    err.responseCode = responseCode;
    err.command = 'RCPT TO';
    return err;
}

test('DEFERRED and REJECTED entries log the remote port', async () => {
    const entries = [];
    const sender = createSender(entries);

    await new Promise(resolve => sender.handleResponseError(createDelivery(), createConnection(), rcptError(450), resolve));
    await new Promise(resolve => sender.handleResponseError(createDelivery(), createConnection(), rcptError(550), resolve));

    assert.deepEqual(
        entries.map(entry => [entry.action, entry.data.port]),
        [
            ['DEFERRED', 587],
            ['REJECTED', 587]
        ]
    );
});

function connectError() {
    const err = new Error('Network error when connecting to MX server mx.example.net[192.0.2.25] for example.net: Connection refused');
    err.category = 'network';
    err.temporary = true;
    return err;
}

test('Entries of a delivery that could not connect log the port that was tried', async () => {
    const entries = [];
    const sender = createSender(entries);

    await new Promise(resolve => sender.handleResponseError(createDelivery(), false, connectError(), resolve));
    await new Promise(resolve => sender.handleResponseError(Object.assign(createDelivery(), { mxPort: 2525 }), false, connectError(), resolve));
    sender.zone.port = 587;
    await new Promise(resolve => sender.handleResponseError(createDelivery(), false, connectError(), resolve));

    assert.deepEqual(
        entries.map(entry => entry.data.port),
        [25, 2525, 587]
    );
});
