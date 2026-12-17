'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('events');
const Headers = require('@zone-eu/mailsplit').Headers;
const config = require('@zone-eu/wild-config');
const Sender = require('../lib/sender');
const plugins = require('../lib/plugins');

plugins.handler = {
    runHooks(name, args, callback) {
        setImmediate(callback);
    },
    remotelog() {}
};

// replies maps a queue command to the arguments its callback gets, or to a function answering it
function makeSender(replies) {
    let sender = Object.create(Sender.prototype);
    EventEmitter.call(sender);
    Object.assign(sender, {
        closing: false,
        closed: false,
        activeSendOperations: 0,
        zone: { name: 'good' },
        logName: 'Sender/good/test',
        commands: [],
        errors: []
    });
    sender.on('error', err => sender.errors.push(err));
    sender.sendCommand = (command, callback) => {
        let cmd = command.cmd || command;
        sender.commands.push(command);
        let reply = replies[cmd];
        setImmediate(() => (typeof reply === 'function' ? reply(command, callback) : callback(...(reply || [null, true]))));
    };
    return sender;
}

function makeDelivery(extra) {
    return Object.assign(
        {
            id: 'message',
            seq: '001',
            sessionId: 'session',
            from: 'sender@example.com',
            recipient: 'rcpt@example.net',
            domain: 'example.net',
            headers: new Headers([])
        },
        extra
    );
}

// resolves once every send operation of the sender has finished
function settled(sender) {
    return new Promise(resolve => {
        sender.once('closed', resolve);
        sender.close();
    });
}

async function failDelivery(sender, delivery, err) {
    await new Promise(resolve => sender.handleResponseError(delivery, false, err, resolve));
    await settled(sender);
    return sender.commands.map(command => command.cmd);
}

test('A rejected delivery is removed only after its bounce is queued', async () => {
    let sender = makeSender({});
    let commands = await failDelivery(sender, makeDelivery(), { responseCode: 550, response: '550 5.1.1 User unknown' });

    assert.deepEqual(commands, ['BOUNCE', 'RELEASE']);
    assert.equal(sender.commands[0].marked, false);
    assert.match(sender.commands[0].response, /^550 5\.1\.1 User unknown/);
});

test('A delivery that runs out of retries is bounced and removed', async () => {
    let sender = makeSender({});
    let delivery = makeDelivery({ deferTimes: [1000], _deferred: { count: 1 } });
    let commands = await failDelivery(sender, delivery, { responseCode: 451, response: '451 4.7.1 Try again later' });

    assert.deepEqual(commands, ['BOUNCE', 'RELEASE']);
    assert.match(sender.commands[0].response, /^451 4\.7\.1 Try again later/);
});

test('A rejected delivery whose bounce could not be queued is deferred, not removed', async () => {
    let sender = makeSender({ BOUNCE: [new Error('Queue unavailable')] });
    let commands = await failDelivery(sender, makeDelivery(), { responseCode: 550, response: '550 5.1.1 User unknown' });

    assert.deepEqual(commands, ['BOUNCE', 'DEFER']);
    assert.equal(sender.commands[1].ttl, 5 * 60 * 1000);
    assert.deepEqual(sender.errors, []);
});

test('A delivery whose bounce could not be queued within bounceRetryTime is removed without one', async () => {
    const fetchOnce = marker => {
        let fetched = false;
        let sender = makeSender({
            GET: (command, callback) => {
                if (fetched) {
                    return callback(null, false);
                }
                fetched = true;
                callback(null, makeDelivery({ headers: [], _bounce: marker }));
            },
            BOUNCE: [new Error('Queue unavailable')],
            RELEASE: (command, callback) => {
                sender.close();
                callback(null, true);
            },
            DEFER: (command, callback) => {
                sender.close();
                callback(null, true);
            }
        });
        let closed = new Promise(resolve => sender.once('closed', resolve));
        sender.sendNext();
        return closed.then(() => sender.commands.map(command => command.cmd || command));
    };
    const failedAgo = ms => ({ category: 'recipient', response: '550 5.1.1 User unknown', time: Date.now() - ms });

    assert.deepEqual(await fetchOnce(failedAgo(25 * 3600 * 1000)), ['GET', 'BOUNCE', 'RELEASE']);
    assert.deepEqual(await fetchOnce(failedAgo(23 * 3600 * 1000)), ['GET', 'BOUNCE', 'DEFER']);

    let { bounceRetryTime } = config.queue;
    try {
        config.queue.bounceRetryTime = '3600000';
        assert.deepEqual(await fetchOnce(failedAgo(2 * 3600 * 1000)), ['GET', 'BOUNCE', 'RELEASE']);
    } finally {
        config.queue.bounceRetryTime = bounceRetryTime;
    }
});

test('A rejected delivery that is gone from the queue is neither bounced nor removed', async () => {
    let sender = makeSender({ BOUNCE: [null, false] });
    let commands = await failDelivery(sender, makeDelivery(), { responseCode: 550, response: '550 5.1.1 User unknown' });

    assert.deepEqual(commands, ['BOUNCE']);
});

test('A rejected delivery that cannot be bounced is removed', async () => {
    let sender = makeSender({});
    let commands = await failDelivery(sender, makeDelivery({ from: '' }), { responseCode: 550, response: '550 5.1.1 User unknown' });

    assert.deepEqual(commands, ['RELEASE']);
});

test('A fetched delivery with a pending bounce is bounced and removed, not delivered', async () => {
    let fetched = false;
    let sender = makeSender({
        GET: (command, callback) => {
            if (fetched) {
                return callback(null, false);
            }
            fetched = true;
            callback(null, makeDelivery({ headers: [], _bounce: { category: 'recipient', response: '550 5.1.1 User unknown' } }));
        },
        RELEASE: (command, callback) => {
            sender.close();
            callback(null, true);
        }
    });
    let closed = new Promise(resolve => sender.once('closed', resolve));
    sender.sendNext();
    await closed;

    assert.deepEqual(
        sender.commands.map(command => command.cmd || command),
        ['GET', 'BOUNCE', 'RELEASE']
    );
    assert.equal(sender.commands[1].marked, true);
    assert.equal(sender.commands[1].category, 'recipient');
    assert.equal(sender.commands[1].response, '550 5.1.1 User unknown');
});

test('A fetched delivery whose DSN was already queued is removed without running the bounce hooks again', async () => {
    let fetched = false;
    let sender = makeSender({
        GET: (command, callback) => {
            if (fetched) {
                return callback(null, false);
            }
            fetched = true;
            callback(null, makeDelivery({ headers: [], _bounce: { category: 'recipient', response: '550 5.1.1 User unknown', dsn: 'dsn-id' } }));
        },
        RELEASE: (command, callback) => {
            sender.close();
            callback(null, true);
        }
    });
    let closed = new Promise(resolve => sender.once('closed', resolve));
    sender.sendNext();
    await closed;

    assert.deepEqual(
        sender.commands.map(command => command.cmd || command),
        ['GET', 'RELEASE']
    );
});

test('A deferred delivery waits as long as the retry schedule of the delivery, then its zone, then the queue says', async () => {
    const err = { responseCode: 451, response: '451 4.7.1 Try again later' };
    const deferTtl = async (zoneDeferTimes, delivery) => {
        let sender = makeSender({});
        sender.zone.deferTimes = zoneDeferTimes;
        assert.deepEqual(await failDelivery(sender, delivery, err), ['DEFER']);
        return sender.commands[0].ttl;
    };

    assert.equal(await deferTtl(false, makeDelivery()), config.queue.deferTimes[0]);
    assert.equal(await deferTtl([1000], makeDelivery()), 1000);
    assert.equal(await deferTtl([1000], makeDelivery({ deferTimes: [2000] })), 2000);
    // an unusable schedule from a plugin is ignored
    assert.equal(await deferTtl([1000], makeDelivery({ deferTimes: [2000, 'soon'] })), 1000);

    // queue.deferTimes from the environment or the command line is text
    let { deferTimes } = config.queue;
    try {
        config.queue.deferTimes = '3000,4000';
        assert.equal(await deferTtl(false, makeDelivery()), 3000);
        config.queue.deferTimes = 'soon';
        assert.equal(await deferTtl(false, makeDelivery()), deferTimes[0]);
    } finally {
        config.queue.deferTimes = deferTimes;
    }
});

test('A delivery that runs out of its zone retry schedule is bounced and removed', async () => {
    let sender = makeSender({});
    sender.zone.deferTimes = [1000];
    let commands = await failDelivery(sender, makeDelivery({ _deferred: { count: 1 } }), { responseCode: 451, response: '451 4.7.1 Try again later' });

    assert.deepEqual(commands, ['BOUNCE', 'RELEASE']);
});
