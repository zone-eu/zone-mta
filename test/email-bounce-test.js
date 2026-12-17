'use strict';

const test = require('node:test');
const assert = require('node:assert');

const emailBounce = require('../plugins/core/email-bounce');

function createHeaders() {
    return {
        getFirst(key) {
            if (key === 'Message-ID') {
                return '<test-message@example.com>';
            }
            return '';
        },
        get(key) {
            if (key === 'Received') {
                return [];
            }
            return [];
        },
        build() {
            return 'Message-ID: <test-message@example.com>\r\n';
        }
    };
}

function createApp() {
    const hooks = new Map();
    return {
        hooks,
        config: {
            zoneConfig: {},
            mailerDaemon: 'Mailer Daemon <mailer-daemon@[HOSTNAME]>',
            sendingZone: 'default'
        },
        addHook(name, handler) {
            hooks.set(name, handler);
        },
        getQueue() {
            return {
                generateId(callback) {
                    callback(null, 'test-bounce-id');
                }
            };
        },
        logger: {
            info() {},
            error() {}
        },
        remotelog() {}
    };
}

test('Email bounce hides original recipients when it matches the failed recipient', (_t, finishTest) => {
    const app = createApp();
    emailBounce.init(app, () => {});

    const queueBounce = app.hooks.get('queue:bounce');

    const bounce = {
        id: 'message-id',
        sessionId: 'session-id',
        zone: 'default',
        from: 'sender@example.com',
        to: [{ address: 'failed@example.com' }],
        seq: '001',
        headers: createHeaders(),
        name: 'mx.example.com',
        arrivalDate: new Date('2026-03-25T10:00:00Z').toISOString(),
        response: '550 5.1.1 No such user'
    };

    const maildrop = {
        add(envelope, stream, callback) {
            const chunks = [];
            stream.on('data', chunk => chunks.push(chunk));
            stream.on('error', callback);
            stream.on('end', () => {
                const message = Buffer.concat(chunks).toString();

                assert.equal(envelope.to, 'sender@example.com');
                assert.ok(/Subject: Delivery Status Notification \(Failure: failed@example\.com\)/.test(message));
                assert.ok(/Final-Recipient: rfc822; failed@example\.com/.test(message));
                assert.ok(/X-Failed-Recipients: failed@example\.com/.test(message));
                assert.ok(!/Original message recipients:\s+failed@example\.com/.test(message));

                callback();
            });
        }
    };

    queueBounce(bounce, maildrop, err => {
        assert.ifError(err);
        finishTest();
    });
});

test('Email bounce includes original recipients when it differs from the failed recipient', (_t, finishTest) => {
    const app = createApp();
    emailBounce.init(app, () => {});

    const queueBounce = app.hooks.get('queue:bounce');

    const bounce = {
        id: 'message-id',
        sessionId: 'session-id',
        zone: 'default',
        from: 'sender@example.com',
        recipient: 'failed@example.com',
        to: [{ address: 'first@example.com' }, { address: 'failed@example.com' }],
        seq: '001',
        headers: createHeaders(),
        name: 'mx.example.com',
        arrivalDate: new Date('2026-03-25T10:00:00Z').toISOString(),
        response: '550 5.1.1 No such user'
    };

    const maildrop = {
        add(envelope, stream, callback) {
            const chunks = [];
            stream.on('data', chunk => chunks.push(chunk));
            stream.on('error', callback);
            stream.on('end', () => {
                const message = Buffer.concat(chunks).toString();

                assert.equal(envelope.to, 'sender@example.com');
                assert.ok(/Subject: Delivery Status Notification \(Failure: failed@example\.com\)/.test(message));
                assert.ok(/Final-Recipient: rfc822; failed@example\.com/.test(message));
                assert.ok(/X-Failed-Recipients: first@example\.com, failed@example\.com/.test(message));
                assert.ok(/Original message recipients:\s+first@example\.com\s+failed@example\.com/.test(message));

                callback();
            });
        }
    };

    queueBounce(bounce, maildrop, err => {
        assert.ifError(err);
        finishTest();
    });
});

function renderBounce(hookName, response) {
    const app = createApp();
    app.config.delayEmail = { enabled: true, after: 1000 };
    emailBounce.init(app, () => {});

    const bounce = {
        id: 'message-id',
        sessionId: 'session-id',
        zone: 'default',
        from: 'sender@example.com',
        to: [{ address: 'failed@example.com' }],
        seq: '001',
        headers: createHeaders(),
        name: 'mx.example.com',
        arrivalDate: new Date('2026-03-25T10:00:00Z').toISOString(),
        response
    };

    return new Promise((resolve, reject) => {
        const maildrop = {
            add(envelope, stream, callback) {
                const chunks = [];
                stream.on('data', chunk => chunks.push(chunk));
                stream.on('error', reject);
                stream.on('end', () => {
                    resolve(Buffer.concat(chunks).toString());
                    callback();
                });
            }
        };

        if (hookName === 'queue:delayed') {
            app.hooks.get(hookName)(bounce, maildrop, { first: 0, prev: 0, last: 2000 }).catch(reject);
        } else {
            app.hooks.get(hookName)(bounce, maildrop, err => err && reject(err));
        }
    });
}

test('Email bounce reports the enhanced status code of the reply when its class matches', async () => {
    const status = async (hookName, response) => (await renderBounce(hookName, response)).match(/^Status: (.*)$/m)[1];

    assert.equal(await status('queue:bounce', '550 5.1.1 No such user'), '5.1.1');
    assert.equal(await status('queue:bounce', '552-5.2.2 Mailbox full'), '5.2.2');
    assert.equal(await status('queue:delayed', '451 4.7.1 Greylisted'), '4.7.1');

    // No enhanced code, or one of the other class, keeps the generic code
    assert.equal(await status('queue:bounce', '550 No such user'), '5.0.0');
    assert.equal(await status('queue:bounce', 'Network error when connecting to MX server'), '5.0.0');
    assert.equal(await status('queue:bounce', '550 4.7.1 Try again'), '5.0.0');
    assert.equal(await status('queue:delayed', '421 Service not available'), '4.0.0');
});
