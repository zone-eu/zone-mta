'use strict';

const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const util = require('util');
const PassThrough = require('stream').PassThrough;
const log = require('npmlog');

const SMTPInterface = require('../lib/smtp-interface');
const plugins = require('../lib/plugins');
const captureLogs = require('./fixtures/capture-logs');

function createLogger(loggerEnabled) {
    let smtpInterface = new SMTPInterface('feeder', { name: 'feeder', logger: loggerEnabled }, false);
    return { smtpInterface, logger: smtpInterface._createSMTPLogger() };
}

test('SMTP logger records rejected responses when the transcript is disabled', () => {
    captureLogs(entries => {
        let { smtpInterface, logger } = createLogger(false);

        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'BDAT' }, 'C:', 'BDAT 100');
        logger.debug({ tnx: 'send', cid: 'test-connection', user: 'sender@example.com' }, 'S:', '500 Error: command not recognized');

        assert.deepEqual(entries, [
            {
                level: 'info',
                prefix: smtpInterface.logName,
                message: 'SMTPRESPONSE id=test-connection user="sender@example.com" command="BDAT" response="500 Error: command not recognized"'
            }
        ]);
    });
});

test('SMTP logger ignores successful responses when the transcript is disabled', () => {
    captureLogs(entries => {
        let { logger } = createLogger(false);

        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'NOOP' }, 'C:', 'NOOP');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '250 OK');

        assert.deepEqual(entries, []);
    });
});

test('SMTP logger records temporary failures without attributing a completed command', () => {
    captureLogs(entries => {
        let { logger } = createLogger(false);

        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'NOOP' }, 'C:', 'NOOP');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '250 OK');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '421 Timeout - closing connection');

        assert.equal(entries.length, 1);
        assert.ok(/command=""/.test(entries[0].message));
        assert.ok(/response="421 Timeout - closing connection"/.test(entries[0].message));
    });
});

test('SMTP logger never records AUTH continuation payloads in rejection logs', () => {
    captureLogs(entries => {
        let { logger } = createLogger(false);

        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'AUTH' }, 'C:', 'AUTH LOGIN');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '334 VXNlcm5hbWU6');
        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'DXNLCKBLEGFTCGXLLMNVBQ==' }, 'C:', 'dXNlckBleGFtcGxlLmNvbQ==');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '334 UGFzc3dvcmQ6');
        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'C2VJCMV0' }, 'C:', 'c2VjcmV0');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '535 Error: Authentication credentials invalid');

        assert.equal(entries.length, 1);
        assert.ok(/command="AUTH"/.test(entries[0].message));
        assert.ok(!/DXNLCKBLEGFTCGXLLMNVBQ/.test(entries[0].message));
        assert.ok(!/C2VJCMV0/.test(entries[0].message));
    });
});

// smtp-server only emits a 334 when AUTH is supported. With authentication disabled AUTH is in
// disabledCommands, so a client that pipelines the whole exchange gets a 500 per continuation line
// and the base64 credentials must still stay out of the log
test('SMTP logger never records AUTH payloads pipelined without a challenge', () => {
    captureLogs(entries => {
        let { logger } = createLogger(false);

        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'AUTH' }, 'C:', 'AUTH LOGIN');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '500 Error: command not recognized');
        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'DXNLCKBLEGFTCGXLLMNVBQ==' }, 'C:', 'dXNlckBleGFtcGxlLmNvbQ==');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '500 Error: command not recognized');
        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'C2VJCMV0' }, 'C:', 'c2VjcmV0');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '500 Error: command not recognized');

        assert.equal(entries.length, 3);
        assert.ok(/command="AUTH"/.test(entries[0].message));
        entries.forEach(entry => {
            assert.ok(!/DXNLCKBLEGFTCGXLLMNVBQ/.test(entry.message));
            assert.ok(!/C2VJCMV0/.test(entry.message));
        });
    });
});

// meta.command is the uppercased first token of the raw client input, not a validated verb
test('SMTP logger never echoes unknown client commands', () => {
    captureLogs(entries => {
        let { logger } = createLogger(false);

        let junk = 'A'.repeat(4000);
        logger.debug({ tnx: 'command', cid: 'test-connection', command: junk }, 'C:', junk);
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '500 Error: command not recognized');

        assert.equal(entries.length, 1);
        assert.ok(/command=""/.test(entries[0].message));
        assert.ok(!/AAAA/.test(entries[0].message));
    });
});

// An unknown token must not inherit the attribution of the command that came before it
test('SMTP logger does not attribute an unknown command to the previous one', () => {
    captureLogs(entries => {
        let { logger } = createLogger(false);

        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'EHLO' }, 'C:', 'EHLO client.example.com');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '250 OK');
        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'NOTACOMMAND' }, 'C:', 'NOTACOMMAND');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '500 Error: command not recognized');

        assert.equal(entries.length, 1);
        assert.ok(/command=""/.test(entries[0].message));
    });
});

test('SMTP logger quotes response text that contains quotes', () => {
    captureLogs(entries => {
        let { logger } = createLogger(false);

        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'RCPT' }, 'C:', 'RCPT TO:<user@example.com>');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '550 Unknown "recipient"');

        assert.equal(entries.length, 1);
        assert.ok(/response="550 Unknown \\"recipient\\""/.test(entries[0].message));
    });
});

test('SMTP logger forgets the command state of a closed connection', () => {
    captureLogs(entries => {
        let { logger } = createLogger(false);

        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'MAIL' }, 'C:', 'MAIL FROM:<sender@example.com>');
        logger.info({ tnx: 'close', cid: 'test-connection' }, 'Connection closed to %s', 'client.example.com');

        // reusing the id proves the entry is gone instead of being carried over
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '421 Server shutting down');

        assert.equal(entries.length, 1);
        assert.ok(/command=""/.test(entries[0].message));
    });
});

test('SMTP logger tracks connections independently', () => {
    captureLogs(entries => {
        let { logger } = createLogger(false);

        logger.debug({ tnx: 'command', cid: 'connection-a', command: 'MAIL' }, 'C:', 'MAIL FROM:<sender@example.com>');
        logger.debug({ tnx: 'command', cid: 'connection-b', command: 'RCPT' }, 'C:', 'RCPT TO:<user@example.com>');
        logger.debug({ tnx: 'send', cid: 'connection-b' }, 'S:', '550 No such user');
        logger.debug({ tnx: 'send', cid: 'connection-a' }, 'S:', '451 Try again later');

        assert.equal(entries.length, 2);
        assert.ok(/id=connection-b .* command="RCPT"/.test(entries[0].message));
        assert.ok(/id=connection-a .* command="MAIL"/.test(entries[1].message));
    });
});

test('SMTP logger preserves the optional full transcript', () => {
    captureLogs(entries => {
        let { smtpInterface, logger } = createLogger(true);

        logger.debug({ tnx: 'command', cid: 'test-connection', command: 'BDAT' }, 'C:', 'BDAT 100');
        logger.debug({ tnx: 'send', cid: 'test-connection' }, 'S:', '500 Error: command not recognized');

        assert.equal(entries.length, 3);
        assert.deepEqual(entries[0], { level: 'silly', prefix: smtpInterface.options.name, message: 'C: BDAT 100' });
        assert.equal(entries[1].level, 'info');
        assert.deepEqual(entries[2], {
            level: 'silly',
            prefix: smtpInterface.options.name,
            message: 'S: 500 Error: command not recognized'
        });
    });
});

test('SMTP setup installs the rejection logger when the transcript is disabled', (_t, finishTest) => {
    let originalHandler = plugins.handler;
    let entries = [];

    let restore = () => {
        plugins.handler = originalHandler;
    };

    plugins.handler = {
        runHooks(name, args, callback) {
            setImmediate(callback);
        }
    };

    let smtpInterface = new SMTPInterface(
        'feeder',
        {
            name: 'feeder',
            hostname: 'localhost',
            logger: false,
            authentication: false,
            starttls: false,
            secure: false
        },
        false
    );

    let done = err => {
        restore();
        assert.ifError(err);
        finishTest();
    };

    // setup() reaches its callback asynchronously, so plugins.handler is restored from there
    smtpInterface.setup(err => {
        if (err) {
            return done(err);
        }

        try {
            captureLogs(captured => {
                entries = captured;
                // the logger reaches smtp-server through the constructor, wrapped by nodemailer
                smtpInterface.server.logger.debug({ tnx: 'command', cid: 'setup-connection', command: 'BDAT' }, 'C:', 'BDAT 100');
                smtpInterface.server.logger.debug({ tnx: 'send', cid: 'setup-connection' }, 'S:', '500 Error: command not recognized');
            });

            assert.equal(entries.length, 1);
            assert.equal(entries[0].level, 'info');
            assert.equal(entries[0].prefix, smtpInterface.logName);
            assert.ok(/command="BDAT"/.test(entries[0].message));
        } catch (E) {
            return done(E);
        }

        smtpInterface.close(() => done());
    });
});

// Opens an SMTP session over a real socket and goes as far as EHLO
async function openSession(t, maildrop, maxSize) {
    let originalHandler = plugins.handler;
    plugins.handler = {
        runHooks(name, args, callback) {
            setImmediate(callback);
        }
    };
    t.after(() => {
        plugins.handler = originalHandler;
    });

    let smtpInterface = new SMTPInterface(
        'feeder',
        { name: 'feeder', hostname: 'localhost', logger: false, authentication: false, starttls: false, secure: false, maxSize },
        false
    );
    smtpInterface.maildrop = maildrop;

    await new Promise((resolve, reject) => smtpInterface.setup(err => (err ? reject(err) : resolve())));
    smtpInterface.sendCommand = (command, callback) => setImmediate(() => callback(null, 'envelope-id'));
    await new Promise(resolve => smtpInterface.server.listen(0, '127.0.0.1', resolve));

    let socket = net.connect(smtpInterface.server.server.address().port, '127.0.0.1');
    let timeout;
    t.after(() => {
        clearTimeout(timeout);
        socket.destroy();
        smtpInterface.server.close();
    });

    let received = '';
    let deadline = new Promise((resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('No reply: ' + received.trim().split('\r\n').slice(-3).join(' | '))), 5000);
    });
    let within = promise => Promise.race([promise, deadline]);
    let waitFor = pattern =>
        within(
            new Promise(resolve => {
                let check = () => (pattern.test(received) ? resolve() : socket.once('data', () => setImmediate(check)));
                check();
            })
        );
    let closed = new Promise(resolve => socket.once('close', resolve));
    socket.on('data', chunk => {
        received += chunk;
    });
    // the server may close while the client is still writing
    socket.on('error', () => false);

    await waitFor(/^220 /);
    socket.write('EHLO client.example.com\r\n');
    await waitFor(/\r\n250 /);

    return { smtpInterface, socket, waitFor, within, closed, received: () => received };
}

// Opens an SMTP session over a real socket and goes as far as the 354
async function openDataSession(t, maildrop, maxSize) {
    let session = await openSession(t, maildrop, maxSize);
    session.socket.write('MAIL FROM:<sender@example.com>\r\nRCPT TO:<rcpt@example.net>\r\nDATA\r\n');
    await session.waitFor(/\r\n354 /);
    return session;
}

function messageOfSize(lines) {
    return 'Subject: test\r\n\r\n' + ('x'.repeat(998) + '\r\n').repeat(lines);
}

// Sends a message far larger than the socket buffers, so the server has to keep reading after the analyzer acts
async function sendLargeMessage(t, maildrop) {
    let { socket, waitFor } = await openDataSession(t, maildrop, 100 * 1024 * 1024);
    let message = messageOfSize(8 * 1024);
    socket.write(message + '.\r\n');
    return { message, waitFor };
}

test('A scan that fails mid-DATA under a defer policy answers 4xx once the client reaches the dot', async t => {
    let { waitFor } = await sendLargeMessage(t, {
        add(envelope, source, callback) {
            source.once('error', err => callback(err));
            source.once('data', () => {
                let err = new Error('Server temporarily unavailable, please try again later');
                err.name = 'SMTPResponse';
                err.responseCode = 450;
                source.emit('error', err);
            });
        }
    });
    await waitFor(/\r\n450 /);
});

test('A scan that fails mid-DATA under a pass policy stores the whole message', async t => {
    let stored = [];
    let { message, waitFor } = await sendLargeMessage(t, {
        add(envelope, source, callback) {
            // the scan gives up after the first chunk and the rest goes on to the store unscanned
            source.on('data', chunk => stored.push(chunk));
            source.once('error', err => callback(err));
            source.once('end', () => callback(null, 'Message queued as envelope-id', { release() {}, discard() {} }));
        }
    });
    await waitFor(/\r\n250 Message queued as envelope-id/);
    assert.strictEqual(Buffer.concat(stored).toString(), message);
});

test('An oversized message stops the analyzers at the limit and is answered with 552 at the dot', async t => {
    let failed;
    let failure = new Promise(resolve => {
        failed = resolve;
    });
    let { socket, waitFor, within } = await openDataSession(
        t,
        {
            add(envelope, source, callback) {
                source.resume();
                source.once('error', err => {
                    failed(err);
                    callback(err);
                });
            }
        },
        1024 * 1024
    );

    // past the limit but within the drain limit, and without the dot yet
    socket.write(messageOfSize(1536));
    let err = await within(failure);
    assert.strictEqual(err.responseCode, 552);

    socket.write('.\r\n');
    await waitFor(/\r\n552 /);
});

test('An oversized message past the drain limit closes the connection', async t => {
    let { socket, within, closed, received } = await openDataSession(
        t,
        {
            add(envelope, source, callback) {
                source.resume();
                source.once('error', err => callback(err));
            }
        },
        1024 * 1024
    );

    socket.write(messageOfSize(3 * 1024));
    await within(closed);
    assert.ok(!/\r\n(552|421) /.test(received()));
});

test('A store error that never reaches the size limiter still answers the client at the dot', async t => {
    // eg. a second analyzer in the chain rejects while the first one reads without passing errors back
    let { waitFor } = await sendLargeMessage(t, {
        add(envelope, source, callback) {
            source.once('data', () => {
                source.pause();
                let err = new Error('Message rejected by the second scanner');
                err.name = 'SMTPResponse';
                err.responseCode = 554;
                callback(err);
            });
        }
    });
    await waitFor(/\r\n554 Message rejected by the second scanner/);
});

test('Several errors on an oversized message drain it once', async t => {
    let entries = captureLogs.untilEnd(t);

    let { socket, within, closed } = await openDataSession(
        t,
        {
            add(envelope, source, callback) {
                source.resume();
                source.once('error', err => {
                    // two analyzers reporting the same failure
                    source.emit('error', new Error('Scanner gave up'));
                    callback(err);
                });
            }
        },
        1024 * 1024
    );

    socket.write(messageOfSize(3 * 1024));
    await within(closed);
    assert.strictEqual(entries.filter(entry => entry.message.includes('DRAINLIMIT')).length, 1);
});

function runHandleMessage(hookError, dropError, done) {
    let originalHandler = plugins.handler;
    plugins.handler = {
        runHooks(name, args, callback) {
            setImmediate(() => callback(name === 'smtp:data' ? hookError : null));
        }
    };

    let smtpInterface = new SMTPInterface('feeder', { name: 'feeder', maxSize: 1024 }, false);
    smtpInterface.maildrop = {
        add(envelope, stream, callback) {
            stream.resume();
            setImmediate(() => callback(dropError));
        }
    };

    let stream = new PassThrough();
    let session = {
        id: 'session-id',
        envelopeId: 'envelope-id',
        envelope: { mailFrom: { address: 'sender@example.com' }, rcptTo: [{ address: 'recipient@example.com' }] }
    };

    let entries = [];
    // async, so captureLogs() cannot wrap it
    let originalError = log.error;
    log.error = (...args) => entries.push(util.format(...args.slice(1)));

    smtpInterface.handleMessage(stream, session, err => {
        log.error = originalError;
        plugins.handler = originalHandler;
        done(err, entries);
    });
    stream.end('Subject: test\r\n\r\nbody\r\n');
}

test('SMTP DATA answers a fixed 451 for an internal store error and logs the real one', (_t, finishTest) => {
    runHandleMessage(null, new Error('Connection to 192.0.2.10:27017 interrupted'), (err, entries) => {
        assert.strictEqual(err.responseCode, 451);
        assert.strictEqual(err.message, 'Failed to queue message, please try again later');
        assert.strictEqual(entries.length, 1);
        assert.match(entries[0], /192\.0\.2\.10:27017 interrupted/);
        finishTest();
    });
});

test('SMTP DATA answers a fixed 451 for a store error passed as a string', (_t, finishTest) => {
    runHandleMessage(null, 'connection 7 to 192.0.2.12:27017 closed', (err, entries) => {
        assert.strictEqual(err.responseCode, 451);
        assert.strictEqual(err.message, 'Failed to queue message, please try again later');
        assert.strictEqual(entries.length, 1);
        assert.match(entries[0], /192\.0\.2\.12:27017 closed/);
        finishTest();
    });
});

test('SMTP DATA answers a fixed 451 for an smtp:data hook error without a response code', (_t, finishTest) => {
    runHandleMessage(new Error('Plugin internals: 192.0.2.11'), null, err => {
        assert.strictEqual(err.responseCode, 451);
        assert.doesNotMatch(err.message, /192\.0\.2\.11/);
        finishTest();
    });
});

test('SMTP DATA keeps an error that carries its own response code', (_t, finishTest) => {
    let rejection = new Error('Message too large');
    rejection.responseCode = 552;
    runHandleMessage(null, rejection, (err, entries) => {
        assert.strictEqual(err, rejection);
        assert.strictEqual(entries.length, 0);
        finishTest();
    });
});

test('A closing SMTP interface answers new transactions with a temporary 421', async t => {
    let { smtpInterface, socket, waitFor } = await openSession(t, {}, 1024);
    smtpInterface.closing = true;
    socket.write('MAIL FROM:<sender@example.com>\r\n');
    await waitFor(/\r\n421 Server shutdown in progress/);
});

test('a client that hangs up mid-DATA unwinds the pipeline as a disconnect', (_t, finishTest) => {
    let originalHandler = plugins.handler;
    plugins.handler = { runHooks: (name, args, cb) => cb() };
    let smtpInterface = new SMTPInterface('feeder', { name: 'feeder', logger: false }, false);
    let stream = new PassThrough();
    let session = { envelope: { rcptTo: [] } };
    let source;
    smtpInterface.maildrop = {
        add: (envelope, sizeLimiter) => {
            source = sizeLimiter;
        }
    };
    try {
        smtpInterface.handleMessage(stream, session, () => assert.ok(false, 'closed connections receive no response'));
        let seen = [];
        source.on('error', err => seen.push(err.name));
        // What smtp-server does with the DATA stream when the connection closes mid-message.
        stream.destroy(Object.assign(new Error('Connection closed before the message was received in full'), { code: 'ECONNECTION' }));
        setImmediate(() => {
            // The name, not a code: mail-drop logs a storage failure for anything whose name
            // ends in "Error", and a client that hung up must not look like one.
            assert.deepEqual(seen, ['ClientDisconnect']);
            plugins.handler = originalHandler;
            finishTest();
        });
    } catch (err) {
        plugins.handler = originalHandler;
        throw err;
    }
});

test('a DATA stream destroyed during the hooks never opens a message pipeline', (_t, finishTest) => {
    // smtp-server destroys the stream before onClose runs, so the flag alone can be late.
    let originalHandler = plugins.handler;
    let hooksDone;
    plugins.handler = {
        runHooks: (name, args, cb) => {
            hooksDone = cb;
        }
    };
    let smtpInterface = new SMTPInterface('feeder', { name: 'feeder' }, false);
    let stream = new PassThrough();
    let session = { envelope: { rcptTo: [] } };
    smtpInterface.maildrop = { add: () => assert.ok(false, 'must not store from a disconnected client') };
    try {
        smtpInterface.handleMessage(stream, session, () => assert.ok(false, 'closed connections receive no response'));
        stream.destroy();
        hooksDone();
    } finally {
        plugins.handler = originalHandler;
    }
    finishTest();
});

test('disconnect during DATA hooks never opens a message pipeline', (_t, finishTest) => {
    let originalHandler = plugins.handler;
    let hooksDone;
    plugins.handler = {
        runHooks: (name, args, cb) => {
            hooksDone = cb;
        }
    };
    let smtpInterface = new SMTPInterface('feeder', { name: 'feeder' }, false);
    let stream = new PassThrough();
    let session = { envelope: { rcptTo: [] } };
    smtpInterface.maildrop = { add: () => assert.ok(false, 'must not store from a disconnected client') };
    try {
        smtpInterface.handleMessage(stream, session, () => assert.ok(false, 'closed connections receive no response'));
        session.connectionClosed = true;
        hooksDone();
        assert.equal(stream.destroyed, true);
    } finally {
        plugins.handler = originalHandler;
    }
    finishTest();
});

// Runs one message through handleMessage with a maildrop that queues it, and reports the answer
// and what became of the held deliveries. outcome is 'answered', 'gone' before the answer, or
// 'unwritten' when the answer did not reach the socket
function queueHeld(outcome, callback) {
    let originalHandler = plugins.handler;
    plugins.handler = { runHooks: (name, args, cb) => cb() };
    let smtpInterface = new SMTPInterface('feeder', { name: 'feeder' }, false);
    let stream = new PassThrough();
    let replyable = true;
    let session = { envelope: { rcptTo: [] }, canReply: () => replyable };
    let steps = [];
    smtpInterface.maildrop = {
        add: (envelope, source, done, options) => {
            steps.push('hold ' + !!(options && options.hold));
            source.resume();
            source.once('end', () => {
                if (outcome === 'gone') {
                    replyable = false;
                }
                done(null, 'Message queued as envelope-id', {
                    release: () => steps.push('release'),
                    discard: () => steps.push('discard')
                });
            });
        }
    };
    smtpInterface.handleMessage(stream, session, (err, message, onReply) => {
        steps.push(err ? 'error' : 'answer');
        onReply(outcome === 'unwritten' ? new Error('write EPIPE') : null);
    });
    stream.end('Subject: test\r\n\r\nbody\r\n');
    setTimeout(() => {
        plugins.handler = originalHandler;
        callback(steps);
    }, 50);
}

test('a message is released once its client is answered', (_t, finishTest) => {
    queueHeld('answered', steps => {
        assert.deepEqual(steps, ['hold true', 'answer', 'release']);
        finishTest();
    });
});

test('a message whose client is gone before the answer is discarded', (_t, finishTest) => {
    queueHeld('gone', steps => {
        assert.deepEqual(steps, ['hold true', 'discard']);
        finishTest();
    });
});

test('a message whose answer did not reach the socket is discarded', (_t, finishTest) => {
    queueHeld('unwritten', steps => {
        assert.deepEqual(steps, ['hold true', 'answer', 'discard']);
        finishTest();
    });
});

for (let [how, event, leave] of [
    ['closed the connection', 'close', socket => socket.destroy()],
    ['closed its side', 'end', socket => socket.end()]
]) {
    test(`A message whose client ${how} before onClose ran is discarded`, async t => {
        let steps = [];
        let { smtpInterface, socket, within } = await openDataSession(t, {
            add(envelope, source, callback, options) {
                steps.push('hold ' + !!(options && options.hold));
                source.resume();
                source.once('end', () => {
                    let connection = [...smtpInterface.server.connections][0];
                    // the answer is decided in the same tick the socket event arrives, before
                    // smtp-server reports the close to onClose
                    connection._socket.once(event, () =>
                        callback(null, 'Message queued as envelope-id', {
                            release: () => steps.push('release'),
                            discard: () => steps.push('discard')
                        })
                    );
                    leave(socket);
                });
            }
        });
        socket.write('Subject: test\r\n\r\nbody\r\n.\r\n');
        await within(
            new Promise(resolve => {
                let check = () => (steps.length > 1 ? resolve() : setTimeout(check, 10));
                check();
            })
        );
        assert.deepEqual(steps, ['hold true', 'discard']);
    });
}
