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
    const sender = new Sender('sender-test', 1, { name: 'default' }, () => false);
    sender.close();
    sender.deferDelivery = (delivery, ttl, smtpLog, smtpResponse, bounce, callback) => callback(null, true);
    sender.releaseDelivery = (delivery, callback) => callback(null, false);
    return sender;
}

function createDelivery(addresses) {
    return Object.assign(
        {
            id: 'test',
            seq: '001',
            from: 'sender@example.com',
            recipient: 'rcpt@example.net',
            domain: 'example.net',
            headers: { getFirst: () => '' }
        },
        addresses
    );
}

function connectError(temporary) {
    const err = new Error('Network error when connecting to MX server mx.example.net[192.0.2.25] for example.net: Connection refused');
    err.category = 'network';
    err.temporary = temporary;
    return err;
}

test('Failed connections log the zone address when IPv6 is ignored', async () => {
    const entries = [];
    const sender = createSender(entries);
    const delivery = () => createDelivery({ zoneAddress: { address: '198.51.100.7', name: 'mta.example.com' } });

    await new Promise(resolve => sender.handleResponseError(delivery(), false, connectError(true), resolve));
    await new Promise(resolve => sender.handleResponseError(delivery(), false, connectError(false), resolve));

    assert.deepEqual(
        entries.map(entry => [entry.action, entry.data.ip]),
        [
            ['DEFERRED', '198.51.100.7'],
            ['REJECTED', '198.51.100.7']
        ]
    );
});

test('Failed connections log no address when either address family could have been used', async () => {
    const entries = [];
    const sender = createSender(entries);
    const delivery = createDelivery({
        zoneAddressIPv4: { address: '198.51.100.7', name: 'mta.example.com' },
        zoneAddressIPv6: { address: '2001:db8::7', name: 'mta.example.com' }
    });

    await new Promise(resolve => sender.handleResponseError(delivery, false, connectError(true), resolve));

    assert.equal(entries[0].action, 'DEFERRED');
    assert.ok(!entries[0].data.ip);
});
