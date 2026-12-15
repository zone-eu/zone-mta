'use strict';

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const pathlib = require('path');
const { execFileSync } = require('child_process');
const { SMTPServer } = require('smtp-server');

const bounces = require('../lib/bounces');
const plugins = require('../lib/plugins');
const Sender = require('../lib/sender');

function listen(server, host, port) {
    return new Promise(resolve => server.listen(port || 0, host || '127.0.0.1', () => resolve((server.server || server).address().port)));
}

// The tests with two MX hosts need a second loopback address: Linux has all of 127/8, macOS
// only 127.0.0.1 unless an alias is added (sudo ifconfig lo0 alias 127.0.0.2)
let secondLoopback;
function hasSecondLoopback() {
    if (!secondLoopback) {
        secondLoopback = new Promise(resolve => {
            let probe = net.createServer();
            probe.once('error', () => resolve(false));
            probe.listen(0, '127.0.0.2', () => probe.close(() => resolve(true)));
        });
    }
    return secondLoopback;
}

// Two MX hosts of example.com on the same port, the first one preferred
function mxList() {
    return [
        { priority: 10, exchange: 'mx1.example.com', A: ['127.0.0.1'], AAAA: [] },
        { priority: 20, exchange: 'mx2.example.com', A: ['127.0.0.2'], AAAA: [] }
    ];
}

// A Sender without the queue: cache commands go to a local map, the connection is real
function createSender(port, zoneOptions) {
    let sender = Object.create(Sender.prototype);
    sender.logName = 'Sender/test';
    sender.zone = Object.assign({ name: 'test', host: '127.0.0.1', port, ignoreTLS: true }, zoneOptions);
    sender.connectionPool = { has: () => false };
    sender.mtaStsHandler = { enabled: false };
    sender.cache = new Map();
    sender.commands = [];
    sender.sendCommand = (cmd, callback) => {
        sender.commands.push(cmd);
        switch (cmd.cmd) {
            case 'GETCACHE':
                return callback(null, sender.cache.get(cmd.key) || null);
            case 'SETCACHE':
                sender.cache.set(cmd.key, cmd.value);
                break;
            case 'CLEARCACHE':
                sender.cache.delete(cmd.key);
                break;
        }
        callback();
    };
    return sender;
}

let seq = 0;
function connect(sender, mx, domain) {
    let delivery = {
        id: 'test',
        seq: String(++seq).padStart(3, '0'),
        domain: domain || 'example.com',
        mx,
        zoneAddress: { address: '127.0.0.1', name: 'localhost' }
    };
    return new Promise(resolve => {
        let sent = sender.commands.length;
        sender.getConnectionWithCache(delivery, (err, connection) => {
            let host = connection && connection.connected && connection.options.host;
            if (connection) {
                connection.close();
            }
            let updates = sender.commands.slice(sent).filter(cmd => cmd.cmd !== 'GETCACHE');
            resolve({ err, host, updates, set: updates.filter(cmd => cmd.cmd === 'SETCACHE') });
        });
    });
}

let handler;
test.before(() => {
    handler = plugins.handler;
    plugins.handler = { runHooks: (name, args, done) => done() };
});
test.after(() => {
    plugins.handler = handler;
});

const remoteKey = (host, port) => `test:mx:${host}:${port}`;
const pairKey = (host, port) => `test:mx-local:127.0.0.1:${host}:${port}`;

test('Back off an address that accepts TCP and drops the connection', async () => {
    let connections = 0;
    let server = net.createServer(socket => {
        connections++;
        socket.destroy();
    });
    let port = await listen(server);
    let sender = createSender(port);

    try {
        let first = await connect(sender);
        assert.ok(first.err);
        assert.equal(first.err.category, 'network');
        assert.deepEqual(
            first.set.map(cmd => [cmd.key, cmd.ttl]),
            [[remoteKey('127.0.0.1', port), 60 * 1000]]
        );

        let second = await connect(sender);
        assert.equal(second.err.message, first.err.message);
        assert.equal(second.err.category, 'network');
        assert.equal(second.updates.length, 0);
        assert.equal(connections, 1);
    } finally {
        server.close();
    }
});

test('Back off an address that answers the connection with 421', async () => {
    let server = net.createServer(socket => socket.end('421 4.3.2 Service not available, try again later\r\n'));
    let port = await listen(server);
    let sender = createSender(port);

    try {
        let { err, set } = await connect(sender);
        assert.equal(err.responseCode, 421);
        assert.equal(err.category, 'network');
        assert.equal(set.length, 1);
        assert.equal(set[0].key, remoteKey('127.0.0.1', port));
        assert.equal(set[0].ttl, 60 * 1000);
        assert.equal(set[0].value.response, err.response);
    } finally {
        server.close();
    }
});

test('Back off a closed port for longer than a refused session', async () => {
    let second = new SMTPServer({ disabledCommands: ['STARTTLS'], authOptional: true, logger: false });
    let port = await listen(second, '127.0.0.2');
    let sender = createSender(port);

    try {
        let { err, host, set } = await connect(sender, mxList());
        assert.ifError(err);
        assert.equal(host, '127.0.0.2');
        assert.deepEqual(
            set.map(cmd => [cmd.key, cmd.ttl]),
            [[remoteKey('127.0.0.1', port), 2 * 60 * 1000]]
        );
    } finally {
        second.close();
    }
});

test('Do not back off an address that completes the handshake and rejects the login', async () => {
    let server = new SMTPServer({
        disabledCommands: ['STARTTLS'],
        logger: false,
        onAuth: (auth, session, callback) => callback(new Error('Invalid credentials'))
    });
    let port = await listen(server);
    let sender = createSender(port, { auth: { user: 'user', pass: 'pass' } });

    try {
        let { err, set, updates } = await connect(sender);
        assert.equal(err.responseCode, 535);
        assert.equal(set.length, 0);
        assert.deepEqual(updates.map(cmd => cmd.key).sort(), [pairKey('127.0.0.1', port), remoteKey('127.0.0.1', port)].sort());
    } finally {
        server.close();
    }
});

test('Skip a backed off MX and go straight to the next one', async t => {
    if (!(await hasSecondLoopback())) {
        return t.skip('127.0.0.2 is not available');
    }
    let dropped = 0;
    let first = net.createServer(socket => {
        dropped++;
        socket.destroy();
    });
    let port = await listen(first, '127.0.0.1');
    let second = new SMTPServer({ disabledCommands: ['STARTTLS'], authOptional: true, logger: false });
    await listen(second, '127.0.0.2', port);
    let sender = createSender(port);

    try {
        let one = await connect(sender, mxList());
        assert.ifError(one.err);
        assert.equal(one.host, '127.0.0.2');
        assert.deepEqual(
            one.set.map(cmd => cmd.key),
            [remoteKey('127.0.0.1', port)]
        );

        let two = await connect(sender, mxList());
        assert.ifError(two.err);
        assert.equal(two.host, '127.0.0.2');
        assert.equal(dropped, 1, 'The backed off MX is not connected to again');
    } finally {
        first.close();
        second.close();
    }
});

test('Skip a backed off address for another domain whose MX resolves to it', async () => {
    let connections = 0;
    let server = net.createServer(socket => {
        connections++;
        socket.destroy();
    });
    let port = await listen(server);
    let sender = createSender(port);

    try {
        let first = await connect(sender, mxList().slice(0, 1));
        assert.equal(first.err.category, 'network');

        let other = await connect(sender, [{ priority: 10, exchange: 'mx.example.org', A: ['127.0.0.1'], AAAA: [] }], 'example.org');
        assert.equal(other.err.message, first.err.message);
        assert.equal(other.updates.length, 0);
        assert.equal(connections, 1, 'The address is not connected to again for another domain');
    } finally {
        server.close();
    }
});

test('Defer without connecting while every MX is backed off', async t => {
    if (!(await hasSecondLoopback())) {
        return t.skip('127.0.0.2 is not available');
    }
    let connections = 0;
    let drop = socket => {
        connections++;
        socket.destroy();
    };
    let first = net.createServer(drop);
    let port = await listen(first, '127.0.0.1');
    let second = net.createServer(drop);
    await listen(second, '127.0.0.2', port);
    let sender = createSender(port);

    try {
        let one = await connect(sender, mxList());
        assert.equal(one.err.category, 'network');
        assert.equal(connections, 2);
        assert.deepEqual(one.set.map(cmd => cmd.key).sort(), [remoteKey('127.0.0.1', port), remoteKey('127.0.0.2', port)].sort());

        let two = await connect(sender, mxList());
        assert.equal(two.err.category, 'network');
        assert.equal(two.err.temporary, true);
        assert.equal(connections, 2);
    } finally {
        first.close();
        second.close();
    }
});

function greet(reply) {
    let server = net.createServer(socket => {
        server.connections++;
        socket.end(reply + '\r\n');
    });
    server.connections = 0;
    return server;
}

test('Try the next MX when one refuses the session with 5xx', async t => {
    if (!(await hasSecondLoopback())) {
        return t.skip('127.0.0.2 is not available');
    }
    let first = greet('554 5.3.2 mx1.example.com is not accepting mail');
    let port = await listen(first, '127.0.0.1');
    let second = new SMTPServer({ disabledCommands: ['STARTTLS'], authOptional: true, logger: false });
    await listen(second, '127.0.0.2', port);
    let sender = createSender(port);

    try {
        let { err, host, set } = await connect(sender, mxList());
        assert.ifError(err);
        assert.equal(host, '127.0.0.2');
        assert.deepEqual(
            set.map(cmd => cmd.key),
            [remoteKey('127.0.0.1', port)]
        );
    } finally {
        first.close();
        second.close();
    }
});

test('Leave a 5xx refusal from every MX to the bounce rules, also when it comes from the backoff', async t => {
    if (!(await hasSecondLoopback())) {
        return t.skip('127.0.0.2 is not available');
    }
    let first = greet('554 5.3.2 mx1.example.com is not accepting mail');
    let port = await listen(first, '127.0.0.1');
    let second = greet('554 5.3.2 mx2.example.com is not accepting mail');
    await listen(second, '127.0.0.2', port);
    let sender = createSender(port);

    try {
        for (let attempt of [1, 2]) {
            let { err } = await connect(sender, mxList());
            assert.equal(err.responseCode, 554, `attempt ${attempt}`);
            assert.equal(err.category, undefined, `attempt ${attempt}`);
            assert.equal(err.temporary, false, `attempt ${attempt}`);
        }
        assert.equal(first.connections + second.connections, 2);
    } finally {
        first.close();
        second.close();
    }
});

test('Defer when a backed off MX holds a 5xx and the backup cannot be reached', async t => {
    if (!(await hasSecondLoopback())) {
        return t.skip('127.0.0.2 is not available');
    }
    let first = greet('554 5.3.2 mx1.example.com is not accepting mail');
    let port = await listen(first, '127.0.0.1');
    let sender = createSender(port);
    sender.cache.set(remoteKey('127.0.0.1', port), {
        error: 'Session refused',
        response: '554 5.3.2 mx1.example.com is not accepting mail',
        responseCode: 554,
        category: 'network',
        temporary: false
    });

    try {
        // nothing listens on the backup
        let { err } = await connect(sender, mxList());
        assert.equal(first.connections, 0);
        assert.equal(err.responseCode, undefined);
        assert.equal(err.category, 'network');
    } finally {
        first.close();
    }
});

test('Report a refusal about the sending address over a later one, and key it to the address pair', async t => {
    if (!(await hasSecondLoopback())) {
        return t.skip('127.0.0.2 is not available');
    }
    let first = greet('554 5.7.1 Service unavailable; Client host [192.0.2.1] blocked using zen.spamhaus.org');
    let port = await listen(first, '127.0.0.1');
    let second = greet('421 4.3.2 Service not available, try again later');
    await listen(second, '127.0.0.2', port);
    let sender = createSender(port);

    try {
        let { err, set } = await connect(sender, mxList());
        assert.equal(second.connections, 1);
        assert.match(err.response, /spamhaus/);
        assert.equal(err.category, undefined);
        assert.equal(bounces.check(err.response).category, 'blacklist');
        assert.deepEqual(set.map(cmd => cmd.key).sort(), [pairKey('127.0.0.1', port), remoteKey('127.0.0.2', port)].sort());

        let again = await connect(sender, mxList());
        assert.match(again.err.response, /spamhaus/);
        assert.equal(first.connections + second.connections, 2);
    } finally {
        first.close();
        second.close();
    }
});

test('Defer a 4xx refusal about the sending address even when its rule rejects', async () => {
    let server = greet('451 VS1-IP Too many connections from your address');
    let port = await listen(server);
    let sender = createSender(port);

    try {
        let { err, set } = await connect(sender);
        assert.equal(bounces.check(err.response).action, 'reject');
        assert.equal(err.action, 'defer');
        assert.equal(err.category, undefined);
        assert.deepEqual(
            set.map(cmd => cmd.key),
            [pairKey('127.0.0.1', port)]
        );

        let again = await connect(sender);
        assert.equal(again.err.action, 'defer');
        assert.equal(server.connections, 1);
    } finally {
        server.close();
    }
});

function createLoggingSender(entries) {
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
            headers: { getFirst: () => '', getList: () => [] }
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
    const sender = createLoggingSender(entries);
    const delivery = () => createDelivery({ zoneAddress: { address: '198.51.100.7', name: 'mta.example.com' }, connectAttempted: true });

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
    const sender = createLoggingSender(entries);
    const delivery = createDelivery({
        zoneAddressIPv4: { address: '198.51.100.7', name: 'mta.example.com' },
        zoneAddressIPv6: { address: '2001:db8::7', name: 'mta.example.com' }
    });

    await new Promise(resolve => sender.handleResponseError(delivery, false, connectError(true), resolve));

    assert.equal(entries[0].action, 'DEFERRED');
    assert.ok(!entries[0].data.ip);
});

// MX hosts on documentation addresses, each one routed by the sender:connect hook to a local
// server, so failover between MX hosts can be tested without a second loopback address
function routedMxList(count) {
    let list = [];
    for (let i = 1; i <= count; i++) {
        list.push({ priority: i, exchange: `mx${i}.example.com`, A: [`192.0.2.${i}`], AAAA: [] });
    }
    return list;
}

async function routeConnections(t, routes) {
    let ports = new Map();
    let listening = new Map();
    for (let [host, server] of Object.entries(routes)) {
        if (!listening.has(server)) {
            listening.set(server, await listen(server));
            t.after(() => server.close());
        }
        ports.set(host, listening.get(server));
    }
    let runHooks = plugins.handler.runHooks;
    plugins.handler.runHooks = (name, args, done) => {
        if (name !== 'sender:connect') {
            return done();
        }
        let connOpts = args[1];
        let port = ports.get(connOpts.host);
        if (!port) {
            return done(new Error(`No route to ${connOpts.host}`));
        }
        let socket = net.connect(port, '127.0.0.1', () => {
            connOpts.socket = socket;
            done();
        });
        socket.once('error', done);
    };
    t.after(() => {
        plugins.handler.runHooks = runHooks;
    });
}

function connectRouted(sender, mx) {
    let delivery = { id: 'test', seq: String(++seq).padStart(3, '0'), domain: 'example.com', mx, zoneAddress: { address: '127.0.0.1', name: 'localhost' } };
    return new Promise(resolve => {
        sender.getConnectionWithCache(delivery, (err, connection) => {
            let result = { err, delivery, host: connection && connection.connected && connection.options.host, secure: !!(connection && connection.secure) };
            if (connection) {
                connection.close();
            }
            setImmediate(() => resolve(result));
        });
    });
}

// Advertises STARTTLS and answers the handshake with plaintext. After two failed
// handshakes (the reduced ClientHello retry included) it refuses the plaintext retry with 421
function brokenStartTls() {
    let server = net.createServer(socket => {
        server.connections++;
        if (server.tlsFailures >= 2) {
            return socket.end('421 4.3.2 Service not available, try again later\r\n');
        }
        socket.write('220 mx1.example.com ESMTP\r\n');
        socket.on('data', chunk => {
            let line = chunk.toString();
            if (/^EHLO/i.test(line)) {
                socket.write('250-mx1.example.com\r\n250 STARTTLS\r\n');
            } else if (/^STARTTLS/i.test(line)) {
                server.tlsFailures++;
                // plaintext where the TLS handshake is expected
                socket.end('220 Ready to start TLS\r\nnot a TLS record\r\n');
            }
        });
        socket.on('error', () => false);
    });
    server.connections = 0;
    server.tlsFailures = 0;
    return server;
}

test('A STARTTLS failure on one MX does not downgrade the next MX to plaintext', async t => {
    let first = brokenStartTls();
    let second = new SMTPServer({ authOptional: true, logger: false });
    await routeConnections(t, { '192.0.2.1': first, '192.0.2.2': second });
    let sender = createSender(null, { ignoreTLS: false });

    let { err, host, secure } = await connectRouted(sender, routedMxList(2));
    assert.ifError(err);
    assert.equal(first.tlsFailures, 2);
    assert.equal(first.connections, 3);
    assert.equal(host, '192.0.2.2');
    assert.equal(secure, true);
});

test('Try at most 20 MX addresses in one delivery attempt', async t => {
    let server = greet('421 4.3.2 Service not available, try again later');
    await routeConnections(t, Object.fromEntries(routedMxList(30).map(mx => [mx.A[0], server])));
    let sender = createSender(null);

    let { err } = await connectRouted(sender, routedMxList(30));
    assert.equal(server.connections, 20);
    assert.equal(err.responseCode, 421);
    assert.equal(err.temporary, true);
});

test('Defer when every MX refuses the session and one of them only temporarily', async t => {
    let first = greet('421 4.3.2 Service not available, try again later');
    let second = greet('554 5.3.2 mx2.example.com is not accepting mail');
    await routeConnections(t, { '192.0.2.1': first, '192.0.2.2': second });
    let sender = createSender(null);

    let { err } = await connectRouted(sender, routedMxList(2));
    assert.equal(first.connections, 1);
    assert.equal(second.connections, 1);
    assert.equal(err.responseCode, 421);
    assert.equal(err.temporary, true);
    assert.equal(err.category, 'network');
});

test('Reject when every MX refuses the session permanently', async t => {
    let first = greet('554 5.3.2 mx1.example.com is not accepting mail');
    let second = greet('554 5.3.2 mx2.example.com is not accepting mail');
    await routeConnections(t, { '192.0.2.1': first, '192.0.2.2': second });
    let sender = createSender(null);

    let { err } = await connectRouted(sender, routedMxList(2));
    assert.equal(err.responseCode, 554);
    assert.match(err.response, /mx2\.example\.com/);
    assert.equal(err.temporary, false);
});

test('A refusal about the sending address still wins over a temporary one', async t => {
    let first = greet('421 4.3.2 Service not available, try again later');
    let second = greet('554 5.7.1 Service unavailable; Client host [192.0.2.1] blocked using zen.spamhaus.org');
    await routeConnections(t, { '192.0.2.1': first, '192.0.2.2': second });
    let sender = createSender(null);

    let { err } = await connectRouted(sender, routedMxList(2));
    assert.match(err.response, /spamhaus/);
    assert.equal(err.category, undefined);
});

test('Backed off MX addresses do not count toward the 20 tried', async t => {
    let server = greet('421 4.3.2 Service not available, try again later');
    await routeConnections(t, Object.fromEntries(routedMxList(25).map(mx => [mx.A[0], server])));
    let sender = createSender(null);
    for (let i = 1; i <= 5; i++) {
        sender.cache.set(remoteKey(`192.0.2.${i}`, 25), { error: 'Connection refused', category: 'network', temporary: true });
    }

    await connectRouted(sender, routedMxList(25));
    assert.equal(server.connections, 20);
});

test('Look up a backed off MX once across a failover', async t => {
    let server = greet('421 4.3.2 Service not available, try again later');
    await routeConnections(t, { '192.0.2.2': server, '192.0.2.3': server });
    let sender = createSender(null);
    sender.cache.set(remoteKey('192.0.2.1', 25), { error: 'Connection refused', category: 'network', temporary: true });

    let { err } = await connectRouted(sender, routedMxList(3));
    assert.equal(server.connections, 2);
    assert.equal(err.temporary, true);
    let lookups = sender.commands.filter(cmd => cmd.cmd === 'GETCACHE' && cmd.key.endsWith(':192.0.2.1:25'));
    assert.equal(lookups.length, 2, 'One lookup, of the address pair and of the remote address');
});

test('Failed deliveries that never tried to connect log no source address', async () => {
    const entries = [];
    const sender = createLoggingSender(entries);
    // a backed off address, a DNS error or a plugin rejection
    const delivery = createDelivery({ zoneAddress: { address: '198.51.100.7', name: 'mta.example.com' } });

    await new Promise(resolve => sender.handleResponseError(delivery, false, connectError(true), resolve));

    assert.equal(entries[0].action, 'DEFERRED');
    assert.ok(!entries[0].data.ip);
});

test('Only the delivery that connected is marked as having tried, not one served from the failure cache', async t => {
    let server = greet('421 4.3.2 Service not available, try again later');
    await routeConnections(t, { '192.0.2.1': server });
    let sender = createSender(null);

    let first = await connectRouted(sender, routedMxList(1));
    let second = await connectRouted(sender, routedMxList(1));
    assert.equal(server.connections, 1);
    assert.equal(second.err.message, first.err.message);
    assert.equal(first.delivery.connectAttempted, true);
    assert.ok(!second.delivery.connectAttempted);
});

test('A delivery a sender:connect hook rejects is not marked as having tried', async t => {
    await routeConnections(t, {});
    let sender = createSender(null);

    let { err, delivery } = await connectRouted(sender, routedMxList(1));
    assert.match(err.message, /No route/);
    assert.ok(!delivery.connectAttempted);
});

test('MTA-STS is not checked against the relay host of a zone', () => {
    let sender = Object.create(Sender.prototype);
    sender.mtaStsHandler = { enabled: true };

    assert.deepEqual(sender.getMtaStsOptions({ domain: 'gmail.com' }, true), { enabled: false });
    assert.equal(sender.getMtaStsOptions({ domain: 'gmail.com' }, false), sender.mtaStsHandler);
    assert.deepEqual(sender.getMtaStsOptions({ domain: 'gmail.com', skipSTS: true }, false), { enabled: false });
});

test('The empty queue poll interval is read as a whole number of milliseconds', () => {
    const pollInterval = value =>
        execFileSync(process.execPath, ['-e', "process.stdout.write(JSON.stringify(require('./lib/sender').emptyQueuePollInterval))"], {
            cwd: pathlib.join(__dirname, '..'),
            env: { ...process.env, NODE_ENV: 'test', APPCONF_queue_emptyQueuePollInterval: value },
            stdio: ['ignore', 'pipe', 'ignore']
        }).toString();

    // environment values arrive as text
    assert.strictEqual(pollInterval('250'), '250');
    for (const value of ['1s', '-5', '0', '2.5']) {
        assert.strictEqual(pollInterval(value), '1000', `value ${value}`);
    }
});
