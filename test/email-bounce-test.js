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
            warn() {},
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

test('Email bounce names its delivery-status fields after appName, per zone when set there', async () => {
    const render = (pluginConfig, zone) =>
        new Promise((resolve, reject) => {
            const app = createApp();
            Object.assign(app.config, pluginConfig);
            const warnings = [];
            app.logger.warn = (...args) => warnings.push(args);
            emailBounce.init(app, () => {});

            const bounce = {
                id: 'message-id',
                sessionId: 'session-id',
                zone: zone || 'default',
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
                    stream.on('error', reject);
                    stream.on('end', () => {
                        const message = Buffer.concat(chunks).toString();
                        resolve({ fieldName: (message.match(/^X-(.+)-Queue-ID: message-id$/m) || [])[1], message, warnings });
                        callback();
                    });
                }
            };
            app.hooks.get('queue:bounce')(bounce, maildrop, err => err && reject(err));
        });

    let result = await render({});
    assert.equal(result.fieldName, 'ZoneMTA');

    result = await render({ appName: 'App1' });
    assert.equal(result.fieldName, 'App1');
    assert.match(result.message, /^X-App1-Sender: rfc822; sender@example\.com$/m);
    assert.equal(result.warnings.length, 0);

    const zoneConfig = { zone1: { appName: 'App.2' }, zone2: { disabled: true, appName: 'App3' }, zone3: {} };
    assert.equal((await render({ appName: 'App1', zoneConfig }, 'zone1')).fieldName, 'App.2');
    assert.equal((await render({ appName: 'App1', zoneConfig }, 'zone2')).fieldName, 'App1');
    assert.equal((await render({ appName: 'App1', zoneConfig }, 'zone3')).fieldName, 'App1');

    for (let appName of ['App 1', 'App:1', '']) {
        result = await render({ appName });
        assert.equal(result.fieldName, 'ZoneMTA', appName);
        assert.equal(result.warnings.length, 1, appName);
    }

    result = await render({ appName: 'App1', zoneConfig: { zone1: { appName: 'App 2' } } }, 'zone1');
    assert.equal(result.fieldName, 'App1');
    assert.equal(result.warnings.length, 1);
});
