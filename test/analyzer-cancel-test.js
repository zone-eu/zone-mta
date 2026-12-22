'use strict';

const test = require('node:test');
const http = require('node:http');
const net = require('node:net');
const assert = require('node:assert/strict');
const PassThrough = require('stream').PassThrough;

const rspamd = require('../plugins/core/rspamd');
const clamav = require('../plugins/core/clamav');

function loadAnalyzer(plugin, config, hooks) {
    let analyzer;
    let app = {
        config: Object.assign({ interfaces: ['*'], ignoreOrigins: [] }, config),
        logger: { info: () => false, warn: () => false, error: () => false, verbose: () => false },
        setReady: () => false,
        remotelog: () => false,
        addAnalyzerHook: hook => {
            analyzer = hook;
        },
        addHook: (name, handler) => {
            if (hooks) {
                hooks[name] = handler;
            }
        }
    };
    plugin.init(app, () => false);
    return analyzer;
}

async function startScanner(t, server) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return server.address().port;
}

// Feeds the analyzer until the scanner has data, then fails the source as a refused message does
async function failMidMessage(t, analyzer, opened) {
    let timeout;
    t.after(() => clearTimeout(timeout));
    let deadline = new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('The scanner connection is still open')), 2000);
    });

    let source = new PassThrough();
    // the analyzer chain listens on every source, as runAnalyzerHooks does
    source.on('error', () => false);
    let destination = new PassThrough();
    destination.resume();
    analyzer({ id: 'test', interface: 'feeder', from: 'sender@example.com', to: ['rcpt@example.net'] }, source, destination);
    source.write('Subject: test\r\n\r\n' + 'x'.repeat(64 * 1024) + '\r\n');

    let { closed } = await Promise.race([opened, deadline]);
    let err = new Error('Error: message exceeds fixed maximum message size 1 B');
    err.responseCode = 552;
    source.emit('error', err);
    await Promise.race([closed, deadline]);
}

test('core/rspamd cancels its request when the message fails', async t => {
    let opened;
    let server = http.createServer(req => {
        req.once('data', () => opened({ closed: new Promise(resolve => req.socket.once('close', resolve)) }));
    });
    let port = await startScanner(t, server);

    await failMidMessage(
        t,
        // streamed: a buffered scan opens its request only once the message is in
        loadAnalyzer(rspamd, { url: 'http://127.0.0.1:' + port + '/checkv3', buffer: { enabled: false } }),
        new Promise(resolve => {
            opened = resolve;
        })
    );
});

test('core/clamav closes its clamd connection when the message fails', async t => {
    let opened;
    let server = net.createServer(socket => {
        socket.once('data', () => opened({ closed: new Promise(resolve => socket.once('close', resolve)) }));
    });
    let port = await startScanner(t, server);

    await failMidMessage(
        t,
        loadAnalyzer(clamav, { port, host: '127.0.0.1' }),
        new Promise(resolve => {
            opened = resolve;
        })
    );
});

// Runs a short message through the analyzer, resolves when the analyzer ends its output
function scanMessage(analyzer, envelope) {
    let source = new PassThrough();
    source.on('error', () => false);
    let destination = new PassThrough();
    destination.resume();
    let ended = new Promise(resolve => destination.once('end', resolve));
    analyzer(envelope, source, destination);
    source.end('Subject: test\r\n\r\nHello\r\n');
    return ended;
}

test('core/clamav passes the message on only after clamd has answered', async t => {
    // clamd answers after the client has ended its side
    let server = net.createServer({ allowHalfOpen: true }, socket => {
        let received = Buffer.alloc(0);
        socket.on('data', chunk => {
            received = Buffer.concat([received, chunk]);
            // the zero length chunk that ends INSTREAM
            if (received.length >= 4 && received.subarray(-4).readInt32BE(0) === 0) {
                setTimeout(() => socket.end('stream: Eicar-Test-Signature FOUND\x00'), 300);
            }
        });
    });
    let port = await startScanner(t, server);

    let envelope = { id: 'test', interface: 'feeder' };
    await scanMessage(loadAnalyzer(clamav, { port, host: '127.0.0.1' }), envelope);
    // message:queue runs once the analyzer output has ended, the verdict is there by then
    assert.deepEqual(envelope.virus, { clean: false, response: 'Eicar-Test-Signature' });
});

test('core/clamav accepts a message it could not scan, or answers 451 with deferOnError', async t => {
    // a port nothing listens on
    let probe = net.createServer();
    let port = await startScanner(t, probe);
    await new Promise(resolve => probe.close(resolve));

    for (let deferOnError of [false, true]) {
        let hooks = {};
        let envelope = { id: 'test', interface: 'feeder' };
        await scanMessage(loadAnalyzer(clamav, { port, host: '127.0.0.1', deferOnError }, hooks), envelope);
        assert.ok(envelope.virusScanError);

        let err = await new Promise(resolve => hooks['message:queue'](envelope, {}, resolve));
        if (deferOnError) {
            assert.equal(err.responseCode, 451);
        } else {
            assert.equal(err, undefined);
        }
    }
});
