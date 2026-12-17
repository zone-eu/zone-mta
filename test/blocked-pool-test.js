'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Blacklist = require('../lib/blacklist');
const sendingZone = require('../lib/sending-zone');

function blacklistWith(blocks) {
    let blacklist = new Blacklist({ instanceId: 'test', mongodb: null, options: {} });
    let expires = new Date(Date.now() + 3600 * 1000);
    for (let [domain, address] of blocks) {
        blacklist.entries.set(Blacklist.key(domain, address), { domain, address, expires });
    }
    return blacklist;
}

test('Blacklist.blockedDomains lists the domains that block every given address', () => {
    let blacklist = blacklistWith([
        ['all.example', '192.0.2.1'],
        ['all.example', '192.0.2.2'],
        ['some.example', '192.0.2.1'],
        ['other.example', '198.51.100.1']
    ]);
    assert.deepEqual(blacklist.blockedDomains(['192.0.2.1', '192.0.2.2']), ['all.example']);
    assert.deepEqual(blacklist.blockedDomains(['192.0.2.1']).sort(), ['all.example', 'some.example']);
    assert.deepEqual(blacklist.blockedDomains([]), []);
});

test('A zone lists the domains that block every address of its configured pool', () => {
    let blacklist = blacklistWith([
        ['all.example', '192.0.2.1'],
        ['all.example', '192.0.2.2'],
        ['some.example', '192.0.2.1']
    ]);
    let zone = new sendingZone.SendingZone('blocked-zone', { pool: [{ address: '192.0.2.1' }, { address: '192.0.2.2' }] }, false, { blacklist });
    assert.deepEqual(zone.blockedDomains(), ['all.example']);

    // a zone without a configured pool sends from the default address, nothing to compare
    let noPool = new sendingZone.SendingZone('no-pool', {}, false, { blacklist });
    assert.deepEqual(noPool.blockedDomains(), []);
});
