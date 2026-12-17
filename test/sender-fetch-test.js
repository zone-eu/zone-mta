'use strict';

const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('events');
const { Readable } = require('stream');
const { SMTPServer } = require('smtp-server');
const SMTPConnection = require('nodemailer/lib/smtp-connection');
const Sender = require('../lib/sender');
const plugins = require('../lib/plugins');

const body = Buffer.from('Subject: test\r\n\r\n' + 'x'.repeat(76 * 1000) + '\r\n');

function startServer() {
    let received = [];
    let server = new SMTPServer({
        authOptional: true,
        disabledCommands: ['STARTTLS'],
        logger: false,
        onRcptTo(address, session, callback) {
            if (address.address.startsWith('greylisted@')) {
                let err = new Error('Greylisted, try again later');
                err.responseCode = 450;
                return callback(err);
            }
            callback();
        },
        onData(stream, session, callback) {
            let chunks = [];
            stream.on('data', chunk => chunks.push(chunk));
            stream.on('end', () => {
                received.push(Buffer.concat(chunks));
                callback();
            });
        }
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, received, port: server.server.address().port })));
}

function deliver(port, recipient) {
    let sender = Object.create(Sender.prototype);
    EventEmitter.call(sender);
    sender.closing = false;
    sender.activeSendOperations = 0;
    sender.logName = 'Sender/test';
    sender.zone = {
        name: 'test',
        speedometer: (ref, callback) => callback(),
        getAddress: () => false,
        generateReceivedHeader: () => 'Received: test\r\n'
    };
    sender.connectionPool = {
        add: () => false,
        killConnection: (reason, connection) => connection.close()
    };

    let retrieved = 0;
    sender.queue = {
        retrieve() {
            retrieved++;
            let stream = Readable.from([body]);
            stream.abort = async () => stream.destroy();
            return stream;
        }
    };

    sender.getConnectionWithCache = (delivery, callback) => {
        let connection = new SMTPConnection({ host: '127.0.0.1', port, ignoreTLS: true });
        connection.id = 'test';
        connection.once('error', callback);
        connection.connect(() => callback(null, connection));
    };

    return new Promise(resolve => {
        let served = false;
        sender.sendCommand = (command, callback) => {
            if (command === 'GET') {
                if (served) {
                    sender.closing = true;
                    return callback(null, false);
                }
                served = true;
                return callback(null, {
                    id: 'message',
                    seq: '001',
                    from: 'sender@example.com',
                    recipient,
                    domain: 'example.com',
                    headers: [],
                    dnsOptions: { ignoreIPv6: true },
                    bodySize: body.length
                });
            }
            if (['RELEASE', 'DEFER'].includes(command.cmd)) {
                resolve({ cmd: command.cmd, retrieved });
            }
            return callback(null, true);
        };
        sender.sendNext();
    });
}

test('Sender reads the message body only once DATA starts', async t => {
    let originalHandler = plugins.handler;
    plugins.handler = {
        runHooks: (name, args, callback) => setImmediate(callback),
        remotelog: () => false
    };
    let { server, received, port } = await startServer();
    t.after(() => {
        plugins.handler = originalHandler;
        server.close();
    });

    await t.test('a recipient refused before DATA does not open the body', async () => {
        let result = await deliver(port, 'greylisted@example.com');
        assert.equal(result.cmd, 'DEFER');
        assert.equal(result.retrieved, 0);
        assert.equal(received.length, 0);
    });

    await t.test('an accepted recipient gets the whole body', async () => {
        let result = await deliver(port, 'recipient@example.com');
        assert.equal(result.cmd, 'RELEASE');
        assert.equal(result.retrieved, 1);
        assert.equal(received.length, 1);
        assert.ok(received[0].includes(body.subarray(body.indexOf('\r\n\r\n'))));
    });
});
