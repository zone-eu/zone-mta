'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Sender = require('../lib/sender');

function defer(delivery, zone) {
    let sender = Object.create(Sender.prototype);
    sender.zone = zone || {};
    let command;
    sender.sendCommand = (cmd, callback) => {
        command = cmd;
        callback(null, true);
    };
    sender.deferDelivery(delivery, 60000, [], '450 try again later', { category: 'other' }, err => assert.ifError(err));
    return command;
}

test('DEFER carries the names the bounce plugin reports', async t => {
    const ipv4 = { address: '192.0.2.1', name: 'mta4.example.com' };
    const ipv6 = { address: '2001:db8::1', name: 'mta6.example.com' };

    await t.test('IPv6 ignored: the zone address', () => {
        assert.equal(defer({ zoneAddress: ipv4 }).name, 'mta4.example.com');
    });

    await t.test('IPv6 enabled, not connected yet: IPv4 unless IPv6 is preferred', () => {
        assert.equal(defer({ zoneAddressIPv4: ipv4, zoneAddressIPv6: ipv6 }).name, 'mta4.example.com');
        assert.equal(defer({ zoneAddressIPv4: ipv4, zoneAddressIPv6: ipv6 }, { preferIPv6: true }).name, 'mta6.example.com');
    });

    await t.test('IPv6 preferred without an IPv6 pool address: IPv4, not the placeholder named after the machine', () => {
        const placeholder = { address: '::', name: 'machine.local' };
        assert.equal(defer({ zoneAddressIPv4: ipv4, zoneAddressIPv6: placeholder }, { preferIPv6: true }).name, 'mta4.example.com');
    });

    await t.test('connected: the name used in EHLO', () => {
        assert.equal(defer({ zoneAddressIPv4: ipv4, zoneAddressIPv6: ipv6, localHostname: 'ehlo.example.com' }).name, 'ehlo.example.com');
    });

    await t.test('return path domain set by a plugin is passed separately', () => {
        let command = defer({ zoneAddress: ipv4, localHostname: 'ehlo.example.com', account: { returnPathDomain: 'bounces.example.com' } });
        assert.equal(command.name, 'ehlo.example.com');
        assert.equal(command.returnPathDomain, 'bounces.example.com');
    });
});

test('A blacklist response is deferred while a clean address is left, a bounce message is given up', () => {
    let sender = Object.create(Sender.prototype);
    assert.equal(sender.blacklistAction({ category: 'blacklist', action: 'defer' }, 'sender@example.com'), 'defer');
    assert.equal(sender.blacklistAction({ category: 'blacklist', action: 'defer' }, ''), 'reject');
    // no address of the zone is clean for the domain on any instance
    assert.equal(sender.blacklistAction({ category: 'blacklist', action: 'defer' }, 'sender@example.com', { noCleanAddress: true }), 'reject');
    assert.equal(sender.blacklistAction({ category: 'network', action: 'defer' }, 'sender@example.com', { noCleanAddress: true }), 'defer');
    // other categories keep their rule
    assert.equal(sender.blacklistAction({ category: 'recipient', action: 'reject' }, 'sender@example.com'), 'reject');
    assert.equal(sender.blacklistAction({ category: 'network', action: 'defer' }, ''), 'defer');
});
