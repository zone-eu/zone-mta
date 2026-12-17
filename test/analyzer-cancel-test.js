'use strict';

const test = require('node:test');
const http = require('node:http');
const net = require('node:net');
const PassThrough = require('stream').PassThrough;

const rspamd = require('../plugins/core/rspamd');
const clamav = require('../plugins/core/clamav');

function loadAnalyzer(plugin, config) {
    let analyzer;
    let app = {
        config: Object.assign({ interfaces: ['*'], ignoreOrigins: [] }, config),
        logger: { info: () => false, error: () => false, verbose: () => false },
        remotelog: () => false,
        addAnalyzerHook: hook => {
            analyzer = hook;
        },
        addHook: () => false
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
        loadAnalyzer(rspamd, { url: 'http://127.0.0.1:' + port + '/check' }),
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
