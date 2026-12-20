'use strict';

const test = require('node:test');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const assert = require('node:assert/strict');
const PassThrough = require('stream').PassThrough;
const { Headers } = require('@zone-eu/mailsplit');

const rspamd = require('../plugins/core/rspamd');
const packageData = require('../package.json');
const { applyReply } = require('../plugins/core/rspamd/milter');
const intakeBuffer = require('../plugins/core/rspamd/intake-buffer');
const rspamdClient = require('../plugins/core/rspamd/rspamd-client');
const sendingZone = require('../lib/sending-zone');

const MESSAGE = 'From: sender@example.com\r\nSubject: test\r\n\r\n' + 'Hello world\r\n'.repeat(200);

function loadPlugin(config, context) {
    let hooks = {};
    let analyzer;
    let ready = [];
    let refusals = [];
    let app = {
        config: Object.assign({ interfaces: ['*'] }, config),
        manager: { context: context || 'receiver' },
        logger: { info: () => false, warn: () => false, error: () => false, verbose: () => false },
        remotelog: () => false,
        setReady: (name, state, reason) => ready.push({ name, state, reason }),
        reject: (envelope, description, messageInfo, text) => {
            refusals.push(messageInfo.keys());
            let code;
            text = text.replace(/^(\d{3})\s+/, (str, c) => {
                code = Number(c);
                return '';
            });
            let err = new Error(text);
            err.name = 'SMTPReject';
            err.responseCode = code || 550;
            return err;
        },
        drop: () => {
            let err = new Error('Message queued');
            err.name = 'SMTPResponse';
            err.dropped = true;
            return err;
        },
        addHook: (name, handler) => {
            hooks[name] = handler;
        },
        addAnalyzerHook: handler => {
            analyzer = handler;
        }
    };
    rspamd.init(app, () => false);
    return { hooks, analyzer, ready, refusals };
}

function parseMultipart(req, body) {
    let boundary = /boundary=([^;]+)/.exec(req.headers['content-type'])[1];
    let parts = {};
    let delimiter = Buffer.from('--' + boundary);
    let position = body.indexOf(delimiter);
    while (position >= 0) {
        let start = position + delimiter.length;
        if (body.subarray(start, start + 2).toString() === '--') {
            break;
        }
        let next = body.indexOf(Buffer.concat([Buffer.from('\r\n'), delimiter]), start);
        let part = body.subarray(start + 2, next);
        let split = part.indexOf('\r\n\r\n');
        let head = part.subarray(0, split).toString();
        let name = /name="([^"]+)"/.exec(head)[1];
        parts[name] = { head, data: part.subarray(split + 4) };
        position = next + 2;
    }
    return parts;
}

// a fake Rspamd that answers every scan with `reply` (an object, a status code or a function);
// `listen` is {socketPath} or {tls: {key, cert}}
class RawReply {
    constructor(status, headers, body) {
        Object.assign(this, { status, headers, body });
    }
}

async function startRspamd(t, reply, listen) {
    listen = listen || {};
    let requests = [];
    let pings = 0;
    let pingAgents = [];
    let handler = (req, res) => {
        if (req.url === '/ping') {
            pings++;
            pingAgents.push(req.headers['user-agent']);
            return res.end('pong\r\n');
        }
        let chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            let body = Buffer.concat(chunks);
            let parts = parseMultipart(req, body);
            let message = parts.message.data;
            if (/zstd/i.test(parts.message.head)) {
                message = zlib.zstdDecompressSync(message);
            }
            let request = { headers: req.headers, length: body.length, metadata: JSON.parse(parts.metadata.data), message: message.toString() };
            requests.push(request);

            let answer = typeof reply === 'function' ? reply(request) : reply;
            if (answer === null) {
                return; // never answers
            }
            if (answer instanceof RawReply) {
                res.writeHead(answer.status, answer.headers);
                return res.end(answer.body);
            }
            if (typeof answer === 'number') {
                res.writeHead(answer, { 'Content-Type': 'application/json' });
                return res.end('{"error":"failed"}');
            }
            let json = Buffer.from(JSON.stringify(answer));
            if (/zstd/.test(req.headers['accept-encoding'] || '')) {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'zstd' });
                return res.end(zlib.zstdCompressSync(json));
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(json);
        });
    };
    let server = listen.tls ? https.createServer(listen.tls, handler) : http.createServer(handler);
    await new Promise(resolve => (listen.socketPath ? server.listen(listen.socketPath, resolve) : server.listen(0, '127.0.0.1', resolve)));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    if (listen.socketPath) {
        return {
            url: 'http://rspamd.invalid/checkv3',
            requests,
            server,
            pingAgents,
            get pings() {
                return pings;
            }
        };
    }
    let scheme = listen.tls ? 'https://localhost:' : 'http://127.0.0.1:';
    return {
        url: scheme + server.address().port + '/checkv3',
        requests,
        server,
        pingAgents,
        get pings() {
            return pings;
        }
    };
}

// forwards to `port`, breaking the first `breaks` connections when they open ('accept') or on their
// first data ('data')
async function startProxy(t, port, breakFirst, breaks = 1) {
    let connections = 0;
    let server = net.createServer(client => {
        connections++;
        if (connections <= breaks && breakFirst === 'accept') {
            return client.destroy();
        }
        if (connections <= breaks && breakFirst === 'data') {
            return client.once('data', () => client.resetAndDestroy());
        }
        let upstream = net.connect(port, '127.0.0.1');
        client.pipe(upstream).pipe(client);
        client.on('error', () => upstream.destroy());
        upstream.on('error', () => client.destroy());
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return {
        port: server.address().port,
        get connections() {
            return connections;
        }
    };
}

async function clientScan(fake, extra) {
    let request = rspamdClient.scan(
        Object.assign({ url: fake.url, metadata: {}, timeouts: { connect: 1000, ssl: 1000, write: 1000, read: 1000, total: 5000 } }, extra)
    );
    request.write(Buffer.from(MESSAGE), () => request.end());
    return request.result;
}

function envelope(extra) {
    return Object.assign(
        {
            id: '18d0a7c3f2a000abcd',
            interface: 'feeder',
            from: 'sender@example.com',
            to: ['rcpt@example.net'],
            origin: '192.0.2.1',
            originhost: 'client.example.com',
            transhost: 'helo.example.com',
            user: 'user@example.com'
        },
        extra
    );
}

// runs a message through the analyzer: resolves with what reached destination, or the refusal
function runAnalyzer(analyzer, env, message) {
    return new Promise(resolve => {
        let source = new PassThrough();
        let destination = new PassThrough();
        let chunks = [];
        source.on('error', err => resolve({ err, output: Buffer.concat(chunks).toString() }));
        destination.on('data', chunk => chunks.push(chunk));
        destination.on('end', () => resolve({ output: Buffer.concat(chunks).toString() }));
        analyzer(env, source, destination);
        let data = Buffer.from(message || MESSAGE);
        for (let i = 0; i < data.length; i += 1000) {
            source.write(data.subarray(i, i + 1000));
        }
        source.end();
    });
}

function runQueueHook(hooks, env) {
    let messageInfo = {};
    return new Promise(resolve => hooks['message:queue'](env, messageInfo, err => resolve({ err, messageInfo })));
}

test('core/rspamd sends the envelope as /checkv3 metadata and the message zstd compressed, with Content-Length', async t => {
    let fake = await startRspamd(t, { action: 'no action', score: 1.5, required_score: 15, symbols: {} });
    let { hooks, analyzer } = loadPlugin({
        url: fake.url,
        mtaName: 'mta.example.com',
        settings: { symbols_disabled: ['A'] },
        settingsByUser: { 'user@example.com': { actions: { reject: 20 } } }
    });

    let env = envelope({ to: ['rcpt@example.net', 'üser@exämple.net'], tls: { name: 'TLS_AES_256_GCM_SHA384', version: 'TLSv1.3' } });
    await new Promise(resolve =>
        hooks['smtp:data'](
            env,
            { envelope: { mailFrom: { args: { SMTPUTF8: true, BODY: '8BITMIME' } }, rcptTo: [{ args: false }, { args: { NOTIFY: 'NEVER' } }] } },
            resolve
        )
    );
    let result = await runAnalyzer(analyzer, env);

    assert.equal(result.err, undefined);
    assert.equal(result.output, MESSAGE);
    let request = fake.requests[0];
    assert.equal(request.message, MESSAGE);
    assert.equal(Number(request.headers['content-length']), request.length);
    assert.equal(request.headers.accept, 'application/json');
    assert.equal(request.headers['queue-id'], env.id);
    assert.deepEqual(request.metadata, {
        from: 'sender@example.com',
        rcpt: ['rcpt@example.net', 'üser@exämple.net'],
        queue_id: env.id,
        log_tag: env.id,
        mta: { name: 'mta.example.com' },
        ip: '192.0.2.1',
        helo: 'helo.example.com',
        hostname: 'client.example.com',
        user: 'user@example.com',
        tls: { cipher: 'TLS_AES_256_GCM_SHA384', version: 'TLSv1.3' },
        mail_esmtp_args: { SMTPUTF8: '', BODY: '8BITMIME' },
        rcpt_esmtp_args: [{}, { NOTIFY: 'NEVER' }],
        settings: { symbols_disabled: ['A'], actions: { reject: 20 } }
    });
});

const KEY_FILE = path.join(__dirname, 'fixtures', 'localhost-key.pem');
const CERT_FILE = path.join(__dirname, 'fixtures', 'localhost-cert.pem');
const NO_ACTION = { action: 'no action', score: 0, required_score: 15, symbols: {} };

function startTlsRspamd(t, reply) {
    return startRspamd(t, reply || NO_ACTION, { tls: { key: fs.readFileSync(KEY_FILE), cert: fs.readFileSync(CERT_FILE) } });
}

test('core/rspamd sends userAgent with the ZoneMTA version, zone-mta by default', async t => {
    for (let [userAgent, expected] of [
        [undefined, 'zone-mta'],
        ['relay', 'relay']
    ]) {
        for (let enabled of [true, false]) {
            let fake = await startRspamd(t, NO_ACTION);
            let { analyzer } = loadPlugin({ url: fake.url, userAgent, buffer: { enabled } });
            await runAnalyzer(analyzer, envelope());
            assert.equal(fake.requests[0].headers['user-agent'], expected + '/' + packageData.version);
        }
    }
});

test('core/rspamd sends settings and settingsId only when they are not empty', async t => {
    for (let [extra, expected] of [
        [{ settings: {}, settingsId: '', settingsByUser: { 'other@example.com': { level: 1 } } }, {}],
        [{ settingsId: 'outbound' }, { settings_id: 'outbound' }],
        [
            { settingsId: 'outbound', settings: { level: 1 } },
            { settings_id: 'outbound', settings: { level: 1 } }
        ]
    ]) {
        let fake = await startRspamd(t, NO_ACTION);
        let { analyzer } = loadPlugin(Object.assign({ url: fake.url }, extra));
        await runAnalyzer(analyzer, envelope());
        let { settings_id, settings } = fake.requests[0].metadata;
        assert.deepEqual(JSON.parse(JSON.stringify({ settings_id, settings })), expected);
    }
});

test('core/rspamd connects to a Unix socket in place of the url host', async t => {
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rspamd-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    let socket = path.join(tmp, 'rspamd.sock');
    let fake = await startRspamd(t, NO_ACTION, { socketPath: socket });

    let { analyzer } = loadPlugin({ url: fake.url, socket });
    let result = await runAnalyzer(analyzer, envelope());

    assert.equal(result.err, undefined);
    assert.equal(fake.requests[0].message, MESSAGE);
});

test('core/rspamd pings /ping where scans go, or readiness.url as is', async t => {
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rspamd-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    let socket = path.join(tmp, 'rspamd.sock');
    let viaSocket = await startRspamd(t, NO_ACTION, { socketPath: socket });
    let viaTcp = await startRspamd(t, NO_ACTION);
    let setIntervalOriginal = setInterval;
    let timers = [];
    t.mock.method(global, 'setInterval', (...args) => {
        let timer = setIntervalOriginal(...args);
        timers.push(timer);
        return timer;
    });
    t.after(() => timers.forEach(timer => clearInterval(timer)));
    let waitReady = async ready => {
        for (let i = 0; i < 100 && !ready.some(entry => entry.name === 'rspamd'); i++) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        return ready.find(entry => entry.name === 'rspamd');
    };

    let { ready } = loadPlugin({ url: viaSocket.url, socket, userAgent: 'relay', readiness: { interval: 20 }, buffer: { enabled: false } }, 'main');
    assert.equal((await waitReady(ready)).state, true);
    assert.ok(viaSocket.pings > 0);
    assert.equal(viaSocket.pingAgents[0], 'relay/' + packageData.version);

    ({ ready } = loadPlugin(
        { url: viaSocket.url, socket, readiness: { interval: 20, url: new URL('/ping', viaTcp.url).href }, buffer: { enabled: false } },
        'main'
    ));
    assert.equal((await waitReady(ready)).state, true);
    assert.ok(viaTcp.pings > 0);
});

test('core/rspamd keeps sockets alive, tries both address families and resumes TLS sessions', async t => {
    let fake = await startTlsRspamd(t);
    let resumed = [];
    // every reply closes its connection, so each scan connects anew
    fake.server.on('request', (req, res) => {
        resumed.push(req.socket.isSessionReused());
        res.shouldKeepAlive = false;
    });
    t.mock.method(net, 'connect');
    t.mock.method(net.Socket.prototype, 'setKeepAlive');

    let connection = { verifyCertificate: false };
    for (let i = 0; i < 3; i++) {
        await clientScan(fake, { connection });
    }

    // only the sockets to this server: pings of earlier tests may still be connecting
    let port = Number(new URL(fake.url).port);
    let sockets = () => net.connect.mock.calls.filter(call => call.arguments[0].port === port);
    let keptAlive = () =>
        net.Socket.prototype.setKeepAlive.mock.calls.filter(call => call.arguments[0] === true && sockets().some(socket => socket.result === call.this));

    assert.deepEqual(resumed, [false, true, true]);
    assert.equal(sockets().length, 3);
    assert.ok(sockets().every(call => call.arguments[0].autoSelectFamily === true));
    assert.equal(keptAlive().length, 3);

    await clientScan(fake, { connection: { verifyCertificate: false, tcpKeepAlive: false } });
    assert.equal(sockets().length, 4);
    assert.equal(keptAlive().length, 3);
});

test('core/rspamd verifies the Rspamd certificate unless verifyCertificate is false', async t => {
    let fake = await startTlsRspamd(t);

    let result = await runAnalyzer(loadPlugin({ url: fake.url }).analyzer, envelope());
    assert.equal(result.err.responseCode, 451);

    result = await runAnalyzer(loadPlugin({ url: fake.url, verifyCertificate: false }).analyzer, envelope());
    assert.equal(result.err, undefined);
});

test('core/rspamd sends a buffered scan once more when the connection fails, not when it breaks after', { timeout: 20000 }, async t => {
    // the TLS handshake fails, so nothing was written
    let fake = await startTlsRspamd(t);
    let proxy = await startProxy(t, new URL(fake.url).port, 'accept');
    let config = { url: `https://localhost:${proxy.port}/checkv3`, verifyCertificate: false };
    let result = await runAnalyzer(loadPlugin(config).analyzer, envelope());
    assert.equal(result.err, undefined);
    assert.equal(proxy.connections, 2);
    assert.equal(fake.requests.length, 1);

    // from a temp file, which the first attempt must leave open
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rspamd-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    let large = MESSAGE.repeat(100);
    proxy = await startProxy(t, new URL(fake.url).port, 'accept');
    config = {
        url: `https://localhost:${proxy.port}/checkv3`,
        verifyCertificate: false,
        zstd: { enabled: false },
        buffer: { memory: { messageSize: 1024 }, tmpDir: { path: tmp } }
    };
    result = await runAnalyzer(loadPlugin(config).analyzer, envelope(), large);
    assert.equal(result.err, undefined);
    assert.equal(result.output, large);
    assert.equal(fake.requests[1].message, large);
    assert.deepEqual(intakeBuffer.usage, { memory: 0, tmp: 0 });

    // only once
    proxy = await startProxy(t, new URL(fake.url).port, 'accept', Infinity);
    config = { url: `https://localhost:${proxy.port}/checkv3`, verifyCertificate: false };
    result = await runAnalyzer(loadPlugin(config).analyzer, envelope());
    assert.equal(result.err.responseCode, 451);
    assert.equal(proxy.connections, 2);

    // the request is being written
    fake = await startRspamd(t, NO_ACTION);
    proxy = await startProxy(t, new URL(fake.url).port, 'data');
    result = await runAnalyzer(loadPlugin({ url: `http://127.0.0.1:${proxy.port}/checkv3` }).analyzer, envelope());
    assert.equal(result.err.responseCode, 451);
    assert.equal(proxy.connections, 1);
});

test('core/rspamd compresses with zstd.level, buffered and streamed', async t => {
    let fake = await startRspamd(t, NO_ACTION);
    let message = MESSAGE + Array.from({ length: 4000 }, (_, i) => `line ${i} of a text that repeats with a counter\r\n`).join('');
    let sizes = {};
    for (let enabled of [true, false]) {
        for (let level of [1, 19]) {
            let { analyzer } = loadPlugin({ url: fake.url, zstd: { level }, buffer: { enabled } });
            let result = await runAnalyzer(analyzer, envelope(), message);
            assert.equal(result.output, message);
            sizes[`${enabled}:${level}`] = fake.requests[fake.requests.length - 1].length;
        }
    }
    assert.ok(sizes['true:19'] < sizes['true:1']);
    assert.ok(sizes['false:19'] < sizes['false:1']);
});

test('core/rspamd refuses in the analyzer with the configured response or Rspamd smtp_message', async t => {
    let reply = { action: 'reject', score: 20, symbols: {} };
    let fake = await startRspamd(t, () => reply);
    let { analyzer } = loadPlugin({ url: fake.url });

    let result = await runAnalyzer(analyzer, envelope());
    assert.equal(result.err.responseCode, 554);
    assert.equal(result.err.message, '5.7.1 Spam message rejected');
    assert.equal(result.err.spamResultErr, undefined);
    assert.equal(result.output, '');

    reply = { action: 'reject', score: 20, symbols: {}, messages: { smtp_message: 'Blocked by policy' } };
    result = await runAnalyzer(analyzer, envelope());
    assert.equal(result.err.message, '5.7.1 Blocked by policy');

    reply = { action: 'soft reject', score: 0, symbols: {} };
    result = await runAnalyzer(analyzer, envelope());
    assert.equal(result.err.responseCode, 451);
    assert.equal(result.err.message, '4.7.1 Try again later');
});

test('core/rspamd accepts greylist, quarantine and custom actions, drops discard in message:queue', async t => {
    let reply;
    let fake = await startRspamd(t, () => reply);
    let { hooks, analyzer } = loadPlugin({ url: fake.url });

    for (reply of [
        { action: 'greylist', score: 4, symbols: {} },
        { action: 'quarantine', score: 20, symbols: {} },
        { action: 'custom', score: 12, symbols: {} }
    ]) {
        let result = await runAnalyzer(analyzer, envelope());
        assert.equal(result.err, undefined, reply.action);
        assert.equal(result.output, MESSAGE);
    }

    reply = { action: 'discard', score: 20, symbols: {} };
    let env = envelope({ headers: new Headers(Buffer.from('Subject: test\r\n\r\n')) });
    let result = await runAnalyzer(analyzer, env);
    assert.equal(result.err, undefined);
    let queued = await runQueueHook(hooks, env);
    assert.equal(queued.err.dropped, true);
    assert.equal(queued.messageInfo.spamResult, 'discard');
});

test('core/rspamd logs the envelope and the verdict with a refusal, and the verdict with a queued message', async t => {
    let reply = { action: 'reject', score: 20, symbols: { BAD: { name: 'BAD', score: 20 } } };
    let fake = await startRspamd(t, () => reply);
    let { hooks, analyzer, refusals } = loadPlugin({ url: fake.url });

    let env = envelope({ to: ['a@example.net', 'b@example.net'] });
    await runAnalyzer(analyzer, env);
    assert.deepEqual(refusals.pop(), {
        from: 'sender@example.com',
        to: 'a@example.net,b@example.net',
        spamResult: 'reject',
        spamScore: '20.00',
        spamTests: 'BAD=20'
    });
    assert.deepEqual(env.spam, { default: { action: 'reject', score: 20 }, tests: ['BAD=20'] });

    reply = { action: 'soft reject', score: 0, symbols: {}, passthrough_module: 'force_actions' };
    env = envelope();
    await runAnalyzer(analyzer, env);
    assert.deepEqual(refusals.pop(), {
        from: 'sender@example.com',
        to: 'rcpt@example.net',
        spamResult: 'soft reject',
        spamScore: '0.00',
        spamTests: '',
        spamForced: 'force_actions'
    });
    assert.equal(env.spam.default.forced, 'force_actions');

    reply = { action: 'add header', score: 6.5, symbols: {}, passthrough_module: 'force_actions' };
    env = envelope({ headers: new Headers(Buffer.from('Subject: test\r\n\r\n')) });
    await runAnalyzer(analyzer, env);
    let queued = await runQueueHook(hooks, env);
    assert.deepEqual(queued.messageInfo, { spamResult: 'add header', spamScore: '6.50', spamTests: '', spamForced: 'force_actions' });
    assert.deepEqual(env.spam, { default: { action: 'add header', score: 6.5, forced: 'force_actions' }, tests: [] });
});

test('core/rspamd defers a failed scan, or lets it through unscanned without deferFailedScan', async t => {
    let fake = await startRspamd(t, 500);

    let failing = loadPlugin({ url: fake.url });
    let result = await runAnalyzer(failing.analyzer, envelope());
    assert.equal(result.err.responseCode, 451);
    assert.equal(result.err.message, '4.3.0 Try again later');
    assert.equal(result.err.spamResultErr, 'scan failed');
    assert.deepEqual(failing.refusals, [{ from: 'sender@example.com', to: 'rcpt@example.net', spamResultErr: 'scan failed' }]);

    let noAction = await startRspamd(t, { score: 1, required_score: 15, symbols: {} });
    result = await runAnalyzer(loadPlugin({ url: noAction.url }).analyzer, envelope());
    assert.equal(result.err.responseCode, 451);

    let { hooks, analyzer } = loadPlugin({ url: fake.url, deferFailedScan: false });
    let env = envelope();
    result = await runAnalyzer(analyzer, env);
    assert.equal(result.err, undefined);
    assert.equal(result.output, MESSAGE);
    let queued = await runQueueHook(hooks, env);
    assert.equal(queued.err, undefined);
    assert.equal(env.spam, undefined);
});

test('core/rspamd fails a scan on a reply that is not a JSON object or does not decompress', async t => {
    let json = { 'Content-Type': 'application/json' };
    let zstd = { 'Content-Type': 'application/json', 'Content-Encoding': 'zstd' };
    for (let [reply, code, message] of [
        [new RawReply(200, { 'Content-Type': 'text/html' }, '<html></html>'), 'EREPLY', /^Failed parsing/],
        [new RawReply(200, json, 'null'), 'EREPLY', /not a JSON object/],
        [new RawReply(200, json, '[]'), 'EREPLY', /not a JSON object/],
        [new RawReply(200, zstd, 'not zstd'), 'EREPLY', /^Failed decompressing/],
        [new RawReply(500, zstd, 'not zstd'), 'ESTATUS', /^Rspamd responded with 500$/]
    ]) {
        let fake = await startRspamd(t, reply);
        await assert.rejects(clientScan(fake), err => err.code === code && message.test(err.message));

        let result = await runAnalyzer(loadPlugin({ url: fake.url }).analyzer, envelope());
        assert.equal(result.err.responseCode, 451);
        assert.equal(result.err.message, '4.3.0 Try again later');
    }
});

test('core/rspamd fails a scan on a reply field of the wrong type', async t => {
    for (let fields of [
        { action: '' },
        { action: 5 },
        { score: '1' },
        { subject: 1 },
        { passthrough_module: true },
        { messages: 'text' },
        { messages: { smtp_message: 5 } },
        { symbols: [] },
        { symbols: { A: { name: 'A', score: '1' } } },
        { symbols: { A: { score: 1 } } },
        { 'dkim-signature': ['v=1', 5] },
        { milter: [] },
        { milter: { add_headers: { 'X-A': 5 } } },
        { milter: { add_headers: { 'X-A': { value: 'v', order: '1' } } } },
        { milter: { add_headers: { 'X-A': [{ order: 1 }] } } },
        { milter: { remove_headers: { 'X-A': 1.5 } } },
        { milter: { remove_headers: { 'X-A': ['1'] } } },
        { milter: { change_from: true } },
        { milter: { add_rcpt: 'a@example.com' } },
        { milter: { del_rcpt: [1] } }
    ]) {
        let fake = await startRspamd(t, Object.assign({ action: 'no action', score: 0 }, fields));
        let result = await runAnalyzer(loadPlugin({ url: fake.url }).analyzer, envelope());
        assert.equal(result.err && result.err.responseCode, 451, JSON.stringify(fields));
    }
});

test('core/rspamd fails a scan Rspamd does not answer within timeout.read', async t => {
    let fake = await startRspamd(t, null);
    let { analyzer } = loadPlugin({ url: fake.url, timeout: { read: 200 } });
    let started = Date.now();
    let result = await runAnalyzer(analyzer, envelope());
    assert.equal(result.err.responseCode, 451);
    assert.ok(Date.now() - started < 2000);
});

test('core/rspamd fails a scan Rspamd answers before it has read the message', { timeout: 20000 }, async t => {
    // 413 right after the request head, as for a Content-Length over max_message, or 503 once part of the body
    // is read; Rspamd then stops reading or closes
    let replies = {
        413: 'HTTP/1.1 413 Payload Too Large\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}',
        503: 'HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'
    };
    for (let [status, readFirst, after] of [
        [413, 0, 'pause'],
        [413, 0, 'end'],
        [503, 256 * 1024, 'pause'],
        [503, 256 * 1024, 'end']
    ]) {
        let server = net.createServer(socket => {
            let read = 0;
            let answered = false;
            socket.on('error', () => false);
            socket.on('data', chunk => {
                read += chunk.length;
                if (answered || read < readFirst) {
                    return;
                }
                answered = true;
                socket.write(replies[status]);
                socket[after]();
            });
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        t.after(() => server.close());
        let url = 'http://127.0.0.1:' + server.address().port + '/checkv3';

        // larger than the socket buffers, uncompressed, so the reply arrives while it is still written
        let large = MESSAGE.repeat(4000);
        for (let [buffer, deferFailedScan] of [
            [true, true],
            [false, true],
            [true, false],
            [false, false]
        ]) {
            let { analyzer } = loadPlugin({
                url,
                deferFailedScan,
                zstd: { enabled: false },
                buffer: { enabled: buffer, tmpDir: { enabled: false }, memory: { messageSize: large.length * 2 } },
                timeout: { write: 30000, read: 30000, total: 60000 }
            });
            let started = Date.now();
            let result = await runAnalyzer(analyzer, envelope(), large);
            let label = `${status} after ${readFirst} bytes, ${after}, buffer ${buffer}, deferFailedScan ${deferFailedScan}`;
            if (deferFailedScan) {
                assert.equal(result.err && result.err.responseCode, 451, label);
                assert.equal(result.err.spamResultErr, 'scan failed', label);
            } else {
                // without deferFailedScan the rest of the message is still taken and passed on
                assert.equal(result.err, undefined, label);
                assert.equal(result.output.length, large.length, label);
            }
            assert.ok(Date.now() - started < 5000, label);
        }
    }
});

test('core/rspamd streams the message without the buffer and holds its end until the verdict', async t => {
    let answered = false;
    let fake = await startRspamd(t, () => {
        answered = true;
        return { action: 'no action', score: 0, symbols: {} };
    });
    let { analyzer } = loadPlugin({ url: fake.url, buffer: { enabled: false } });

    let result = await runAnalyzer(analyzer, envelope());
    assert.equal(result.err, undefined);
    assert.equal(answered, true);
    assert.equal(result.output, MESSAGE);
    assert.equal(fake.requests[0].message, MESSAGE);
    assert.equal(fake.requests[0].headers['content-length'], undefined);

    let reject = await startRspamd(t, { action: 'reject', score: 20, symbols: {} });
    ({ analyzer } = loadPlugin({ url: reject.url, buffer: { enabled: false } }));
    result = await runAnalyzer(analyzer, envelope());
    assert.equal(result.err.responseCode, 554);
});

test('core/rspamd keeps a large message in a temp file and refuses with 452 when there is no room', async t => {
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rspamd-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    let fake = await startRspamd(t, { action: 'no action', score: 0, symbols: {} });

    // zstd off, so the sizes are the message sizes
    let large = MESSAGE.repeat(100);
    let { analyzer } = loadPlugin({ url: fake.url, zstd: { enabled: false }, buffer: { memory: { messageSize: 1024 }, tmpDir: { path: tmp } } });
    let result = await runAnalyzer(analyzer, envelope(), large);
    assert.equal(result.err, undefined);
    assert.equal(result.output, large);
    assert.equal(fake.requests[0].message, large);
    // larger than the request buffers before it is sent, so undici cannot measure the body itself
    assert.equal(Number(fake.requests[0].headers['content-length']), fake.requests[0].length);
    // unlinked right after it was opened
    assert.deepEqual(fs.readdirSync(tmp), []);
    assert.deepEqual(intakeBuffer.usage, { memory: 0, tmp: 0 });

    let refusals;
    ({ analyzer, refusals } = loadPlugin({
        url: fake.url,
        zstd: { enabled: false },
        buffer: { memory: { messageSize: 1024, limits: { total: 1024 } }, tmpDir: { enabled: false } }
    }));
    result = await runAnalyzer(analyzer, envelope());
    assert.equal(result.err.responseCode, 452);
    assert.equal(result.err.message, '4.3.1 Insufficient system storage');
    assert.equal(result.err.spamResultErr, 'buffer full');
    assert.equal(refusals[0].spamResultErr, 'buffer full');
    assert.deepEqual(intakeBuffer.usage, { memory: 0, tmp: 0 });

    t.mock.method(intakeBuffer.IntakeBuffer.prototype, '_spill', (chunk, callback) => setImmediate(() => callback(new Error('EIO'))));
    ({ analyzer, refusals } = loadPlugin({ url: fake.url, zstd: { enabled: false }, buffer: { memory: { messageSize: 1024 }, tmpDir: { path: tmp } } }));
    result = await runAnalyzer(analyzer, envelope(), large);
    assert.equal(result.err.responseCode, 451);
    assert.equal(result.err.message, '4.3.0 Try again later');
    assert.equal(result.err.spamResultErr, 'buffer failed');
    assert.equal(refusals[0].spamResultErr, 'buffer failed');
    assert.deepEqual(intakeBuffer.usage, { memory: 0, tmp: 0 });
});

test('core/rspamd frees the buffer when the queue side goes away before the message is through', async t => {
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rspamd-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    let fake = await startRspamd(t, NO_ACTION);
    let { analyzer } = loadPlugin({ url: fake.url, zstd: { enabled: false }, buffer: { memory: { messageSize: 1024 }, tmpDir: { path: tmp } } });

    let source = new PassThrough();
    let destination = new PassThrough({ highWaterMark: 16 });
    destination.once('pipe', () => setImmediate(() => destination.destroy()));
    analyzer(envelope(), source, destination);
    source.end(MESSAGE.repeat(100));

    await new Promise(resolve => destination.once('close', resolve));
    for (let i = 0; i < 100 && intakeBuffer.usage.tmp; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(intakeBuffer.usage, { memory: 0, tmp: 0 });
});

test('core/rspamd closes the temp file of a cancelled scan only once nothing reads it', async t => {
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rspamd-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    // reads nothing, so the upload stalls with the message half sent
    let server = http.createServer(() => false);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });

    let readers = [];
    let createReadStream = intakeBuffer.IntakeBuffer.prototype.createReadStream;
    t.mock.method(intakeBuffer.IntakeBuffer.prototype, 'createReadStream', function () {
        // eslint-disable-next-line no-invalid-this
        let reader = createReadStream.call(this);
        readers.push(reader);
        return reader;
    });
    let closedUnderRead = false;
    let close = fs.close;
    t.mock.method(fs, 'close', (fd, callback) => {
        closedUnderRead = closedUnderRead || readers.some(reader => !reader.closed && !reader.readableEnded);
        return close(fd, callback);
    });

    let { analyzer } = loadPlugin({
        url: `http://127.0.0.1:${server.address().port}/checkv3`,
        zstd: { enabled: false },
        buffer: { memory: { messageSize: 1024 }, tmpDir: { path: tmp } }
    });
    let source = new PassThrough();
    source.on('error', () => false);
    analyzer(envelope(), source, new PassThrough());
    source.end(Buffer.alloc(8 * 1024 * 1024, 'a'));

    while (!readers.length) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    source.emit('error', new Error('client gone'));

    for (let i = 0; i < 100 && intakeBuffer.usage.tmp; i++) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(intakeBuffer.usage, { memory: 0, tmp: 0 });
    assert.equal(closedUnderRead, false);
});

test('core/rspamd keeps a temp file open for its pending write when the buffer is released', async t => {
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rspamd-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    loadPlugin({ buffer: { memory: { messageSize: 10 }, tmpDir: { path: tmp } } });

    let collected = new intakeBuffer.IntakeBuffer();
    await new Promise(resolve => collected.write(Buffer.alloc(100), resolve));
    let fd = collected.fd;
    let written = new Promise(resolve => collected.write(Buffer.alloc(100), resolve));
    collected.release();
    assert.doesNotThrow(() => fs.fstatSync(fd));
    await written;
    assert.deepEqual(intakeBuffer.usage, { memory: 0, tmp: 0 });
});

test('core/rspamd closes a temp file reader only after its pending read returns', async t => {
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rspamd-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    loadPlugin({ buffer: { memory: { messageSize: 10 }, tmpDir: { path: tmp } } });
    let collected = new intakeBuffer.IntakeBuffer();
    await new Promise(resolve => collected.end(Buffer.alloc(100), resolve));
    t.after(() => collected.release());

    let pending = 0;
    let read = fs.read;
    t.mock.method(fs, 'read', (...args) => {
        let callback = args.pop();
        pending++;
        read(...args, (...result) =>
            setTimeout(() => {
                pending--;
                callback(...result);
            }, 50)
        );
    });

    let reader = collected.createReadStream();
    reader.resume();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pending, 1);
    reader.destroy();
    await new Promise(resolve => reader.once('close', resolve));
    assert.equal(pending, 0);
});

test('core/rspamd removes leftover temp files only once unchanged for 1.5 times timeout.total', async t => {
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rspamd-test-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    let touch = (name, age) => {
        let filename = path.join(tmp, name);
        fs.writeFileSync(filename, 'x');
        let time = (Date.now() - age) / 1000;
        fs.utimesSync(filename, time, time);
    };
    touch('zonemta-rspamd-old', 1600);
    touch('zonemta-rspamd-recent', 1400);
    touch('other-old', 1600);

    loadPlugin({ timeout: { total: 1000 }, buffer: { tmpDir: { path: tmp } } }, 'main');

    assert.deepEqual(fs.readdirSync(tmp).sort(), ['other-old', 'zonemta-rspamd-recent']);
});

test('core/rspamd answers 421 at connect when the process has no room for a message', async () => {
    let { hooks } = loadPlugin({ buffer: { memory: { limits: { total: 0 } }, tmpDir: { enabled: false } } });
    let err = await new Promise(resolve => hooks['smtp:connect']({ interface: 'feeder' }, resolve));
    assert.equal(err.responseCode, 421);
    assert.equal(err.message, '4.3.1 Insufficient system storage, try again later');
    assert.equal(err.spamResultErr, 'buffer full');

    ({ hooks } = loadPlugin({}));
    err = await new Promise(resolve => hooks['smtp:connect']({ interface: 'feeder' }, resolve));
    assert.equal(err, undefined);
});

test('core/rspamd applies the milter block as Rspamd does', () => {
    let env = {
        from: 'sender@example.com',
        to: ['a@example.com', 'b@example.com'],
        headers: new Headers(Buffer.from('Received: by mx\r\nX-A: 1\r\nX-A: 2\r\nX-A: 3\r\nX-B: keep\r\nSubject: hello\r\n\r\n'))
    };
    let routed = applyReply(
        env,
        {
            action: 'rewrite subject',
            subject: '[SPAM] hello',
            milter: {
                remove_headers: { 'X-A': -1, 'X-C': 1 },
                add_headers: {
                    'X-Spam': 'Yes',
                    'X-Top': { value: 'top', order: 0 },
                    'X-List': ['one', { value: 'two' }],
                    'X-Sending-Zone': 'bad'
                },
                change_from: 'bounce@example.com',
                add_rcpt: ['c@example.com', 'a@example.com'],
                del_rcpt: ['b@example.com']
            },
            'dkim-signature': 'v=1; a=rsa-sha256; d=example.com;\r\n\tb=abc'
        },
        { routeOnlyHeaders: new Set(['x-sending-zone']) }
    );

    assert.deepEqual(routed, [{ key: 'X-Sending-Zone', value: 'bad' }]);
    assert.equal(env.from, 'bounce@example.com');
    assert.deepEqual(env.to, ['a@example.com', 'c@example.com']);
    assert.deepEqual(
        env.headers.getList().map(line => line.line),
        [
            'X-Top: top',
            'DKIM-Signature: v=1; a=rsa-sha256; d=example.com;\r\n\tb=abc',
            'Received: by mx',
            'X-A: 1',
            'X-A: 2',
            'X-B: keep',
            'Subject: [SPAM] hello',
            'X-Spam: Yes',
            'X-List: one',
            'X-List: two'
        ]
    );
});

test('core/rspamd picks the zone from a route-only header without adding it', async t => {
    let fake = await startRspamd(t, { action: 'no action', score: 0, symbols: {}, milter: { add_headers: { 'X-Sending-Zone': 'bad' } } });
    let { hooks, analyzer } = loadPlugin({ url: fake.url, routeOnlyHeaders: ['X-Sending-Zone'] });

    let findByHeaders = sendingZone.findByHeaders;
    t.after(() => {
        sendingZone.findByHeaders = findByHeaders;
    });
    sendingZone.findByHeaders = headers => (headers.getList().some(line => line.key === 'x-sending-zone' && /bad$/.test(line.line)) ? 'bad' : false);

    let env = envelope({ headers: new Headers(Buffer.from('Subject: test\r\n\r\n')) });
    await runAnalyzer(analyzer, env);
    let queued = await runQueueHook(hooks, env);
    assert.equal(queued.err, undefined);
    assert.equal(env.sendingZone, 'bad');
    assert.equal(env.headers.getFirst('x-sending-zone'), '');
});

test('core/rspamd merges settingsByUser into settings from the parent domain to the login', () => {
    let byUser = {
        com: { level: 'com', list: [1] },
        'example.com': { level: 'domain', nested: { a: 1 } },
        '@sub.example.com': { level: '@domain', nested: { b: 2 } },
        'user@sub.example.com': { level: 'login', list: [2] },
        '@example.com': { level: 'never' },
        user: { level: 'plain login' }
    };
    assert.deepEqual(rspamd.settingsFor({ base: true, nested: { z: 0 } }, byUser, 'User@Sub.Example.com'), {
        base: true,
        level: 'login',
        list: [2],
        nested: { z: 0, a: 1, b: 2 }
    });
    assert.deepEqual(rspamd.settingsFor({}, byUser, 'other@example.com'), { level: 'never', list: [1], nested: { a: 1 } });
    assert.deepEqual(rspamd.settingsFor({}, byUser, 'User'), { level: 'plain login' });
    assert.deepEqual(rspamd.settingsFor({ base: true }, byUser, undefined), { base: true });
});

test('core/rspamd stores the strongest symbols first, within its budget', () => {
    let symbols = {};
    for (let i = 0; i < 20000; i++) {
        symbols['S' + i] = { name: 'SYMBOL_WITH_A_LONG_NAME_' + i, score: i % 2 ? i / 100 : -i / 100 };
    }
    let { verdict, dropped } = rspamd.trimVerdict({ action: 'reject', score: 30, required_score: 15, symbols });
    assert.ok(Buffer.byteLength(JSON.stringify(verdict)) <= rspamd.VERDICT_BUDGET);
    assert.ok(dropped > 0);
    assert.equal(verdict.tests.length + dropped, 20000);
    assert.equal(verdict.tests[0], 'SYMBOL_WITH_A_LONG_NAME_19999=199.99');
});
