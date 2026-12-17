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
        dsnRecords: [],
        getQueue() {
            const app = this;
            return {
                generateId(callback) {
                    callback(null, 'test-bounce-id');
                },
                async markBounceQueued(id, seq, dsnId) {
                    app.dsnRecords.push([id, seq, dsnId]);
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

function renderBounce(hookName, response, extra) {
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
        response,
        ...extra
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

    // RFC 3464 forbids leading zeros in the numeric fields, so a malformed code falls back too
    assert.equal(await status('queue:bounce', '550 5.01.01 invalid'), '5.0.0');
    assert.equal(await status('queue:bounce', '550 5.1.01 invalid'), '5.0.0');
    assert.equal(await status('queue:bounce', '550 5.10.100 valid'), '5.10.100');
    assert.equal(await status('queue:bounce', '550 5.0.0 valid'), '5.0.0');
});

test('Email bounce reports an expired delivery as 5.4.7 with the last reply as its diagnostic code', async () => {
    const response = 'Message was not delivered within the maximum queue time, last error: 451 4.7.1 Try again later';
    let message = await renderBounce('queue:bounce', response, { category: 'expired', lastResponse: '451 4.7.1 Try again later' });
    assert.equal(message.match(/^Status: (.*)$/m)[1], '5.4.7');
    assert.equal(message.match(/^Diagnostic-Code: (.*)$/m)[1], 'smtp; 451 4.7.1 Try again later');

    // never tried, so there is no reply to report
    message = await renderBounce('queue:bounce', 'Message was not delivered within the maximum queue time', { category: 'expired' });
    assert.equal(message.match(/^Status: (.*)$/m)[1], '5.4.7');
    assert.ok(!/^Diagnostic-Code:/m.test(message));
    assert.ok(/^Final-Recipient: rfc822; failed@example\.com$/m.test(message));

    message = await renderBounce('queue:bounce', '550 5.1.1 No such user', { category: 'recipient' });
    assert.equal(message.match(/^Diagnostic-Code: (.*)$/m)[1], 'smtp; 550 5.1.1 No such user');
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

    const zoneConfig = { zone1: { appName: 'App-2' }, zone2: { disabled: true, appName: 'App3' }, zone3: {} };
    assert.equal((await render({ appName: 'App1', zoneConfig }, 'zone1')).fieldName, 'App-2');
    assert.equal((await render({ appName: 'App1', zoneConfig }, 'zone2')).fieldName, 'App1');
    assert.equal((await render({ appName: 'App1', zoneConfig }, 'zone3')).fieldName, 'App1');

    for (let appName of ['App 1', 'App:1', '', 'App.2', 'App@x', 'App(1)', 'App;1']) {
        result = await render({ appName });
        assert.equal(result.fieldName, 'ZoneMTA', appName);
        assert.equal(result.warnings.length, 1, appName);
    }

    result = await render({ appName: 'App1', zoneConfig: { zone1: { appName: 'App 2' } } }, 'zone1');
    assert.equal(result.fieldName, 'App1');
    assert.equal(result.warnings.length, 1);
});

test('Email bounce sends from the return path domain and reports the sending host', (_t, finishTest) => {
    const app = createApp();
    app.config.mailerDaemon = 'Mailer Daemon <mailer-daemon@[HOSTNAME]>';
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
        name: 'mta.example.com',
        returnPathDomain: 'bounces.example.com',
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

                assert.ok(/^From: Mailer Daemon <mailer-daemon@bounces\.example\.com>$/m.test(message));
                assert.ok(/^Reporting-MTA: dns; mta\.example\.com$/m.test(message));

                callback();
            });
        }
    };

    queueBounce(bounce, maildrop, err => {
        assert.ifError(err);
        finishTest();
    });
});

test('Email bounce reports a bounce that could not be queued', (_t, finishTest) => {
    const app = createApp();
    emailBounce.init(app, () => {});

    const bounce = {
        id: 'message-id',
        zone: 'default',
        from: 'sender@example.com',
        to: [{ address: 'failed@example.com' }],
        seq: '001',
        headers: createHeaders(),
        arrivalDate: new Date('2026-03-25T10:00:00Z').toISOString(),
        response: '550 5.1.1 No such user'
    };

    const maildrop = {
        add(envelope, stream, callback) {
            stream.resume();
            callback(new Error('Queue unavailable'));
        }
    };

    app.hooks.get('queue:bounce')(bounce, maildrop, err => {
        assert.equal(err && err.message, 'Queue unavailable');
        finishTest();
    });
});

test('Email bounce records the queued DSN on the delivery before passing on', async () => {
    const app = createApp();
    emailBounce.init(app, () => {});

    const bounce = {
        id: 'message-id',
        zone: 'default',
        from: 'sender@example.com',
        to: [{ address: 'failed@example.com' }],
        seq: '001',
        headers: createHeaders(),
        arrivalDate: new Date('2026-03-25T10:00:00Z').toISOString(),
        response: '550 5.1.1 No such user'
    };
    const maildrop = {
        add(envelope, stream, callback) {
            stream.resume();
            callback();
        }
    };
    const queueBounce = () => new Promise(resolve => app.hooks.get('queue:bounce')(bounce, maildrop, resolve));

    assert.ifError(await queueBounce());
    assert.deepEqual(app.dsnRecords, [['message-id', '001', 'test-bounce-id']]);

    // the DSN is out, a failure to record it must not fail the bounce
    const errors = [];
    app.logger.error = (...args) => errors.push(args);
    app.getQueue = () => ({
        generateId: callback => callback(null, 'second-id'),
        markBounceQueued: async () => {
            throw new Error('MongoDB unavailable');
        }
    });
    assert.ifError(await queueBounce());
    assert.equal(errors.length, 1);
});
