'use strict';

const test = require('node:test');
const assert = require('node:assert');

const config = require('@zone-eu/wild-config');
const APIServer = require('../lib/api-server');
const plugins = require('../lib/plugins');
const readiness = require('../lib/readiness');

function invoke(api, routeName, body) {
    return new Promise((resolve, reject) => {
        let response;
        let req = {
            body,
            connection: {
                remoteAddress: '127.0.0.1'
            },
            header() {
                return false;
            }
        };
        let res = {
            json(statusCode, responseBody) {
                response = { statusCode, body: responseBody };
                resolve(response);
            }
        };
        let handler = api.server.router._registry._routes[routeName].chain._stack[0];

        try {
            handler(req, res, err => {
                if (err) {
                    return reject(err);
                }
                if (!response) {
                    reject(new Error('Route completed without a response'));
                }
            });
        } catch (err) {
            reject(err);
        }
    });
}

test('Send API does not expose internal queue errors', (_t, finishTest) => {
    let originalHandler = plugins.handler;
    let api = new APIServer();
    let failurePoint = 'hook';
    let internalMessage = 'getaddrinfo EAI_AGAIN mongodb.internal';

    api.setQueue({
        seqIndex: {
            get() {
                return 'test-id';
            }
        }
    });

    plugins.handler = {
        runHooks(name, args, callback) {
            setImmediate(() => callback(failurePoint === 'hook' ? new Error(internalMessage) : null));
        }
    };

    api.maildrop.add = (envelope, source, callback) => setImmediate(() => callback(new Error(internalMessage)));

    (async () => {
        try {
            let message = {
                from: 'sender@example.com',
                to: 'recipient@example.com',
                subject: 'Test',
                text: 'Message body'
            };

            for (let routeName of ['postsend', 'postsendraw']) {
                let response = await invoke(api, routeName, message);
                assert.equal(response.statusCode, 500);
                assert.deepEqual(response.body, { error: 'Failed to queue message' });
                assert.ok(!JSON.stringify(response.body).includes(internalMessage));
            }

            failurePoint = 'maildrop';

            for (let routeName of ['postsend', 'postsendraw']) {
                let response = await invoke(api, routeName, message);
                assert.equal(response.statusCode, 500);
                assert.deepEqual(response.body, { error: 'Failed to queue message' });
                assert.ok(!JSON.stringify(response.body).includes(internalMessage));
            }

            api.maildrop.add = (envelope, source, callback) => {
                let err = new Error('Message rejected by policy');
                err.name = 'SMTPResponse';
                setImmediate(() => callback(err));
            };

            for (let routeName of ['postsend', 'postsendraw']) {
                let response = await invoke(api, routeName, message);
                assert.equal(response.statusCode, 200);
                assert.deepEqual(response.body, { message: 'Message rejected by policy' });
            }
        } catch (err) {
            assert.ifError(err);
        } finally {
            plugins.handler = originalHandler;
            finishTest();
        }
    })();
});

test('API auth requires the configured credentials, /metrics stays open', async t => {
    const original = Object.assign({}, config.api);
    Object.assign(config.api, { port: 0, host: '127.0.0.1', basicAuth: true, user: 'admin', pass: 'secret' });

    let api = new APIServer();
    await new Promise((resolve, reject) => api.start(err => (err ? reject(err) : resolve())));
    t.after(() => {
        api.close();
        Object.assign(config.api, original);
    });

    let url = `http://127.0.0.1:${api.server.address().port}`;
    let basic = credentials => ({ Authorization: 'Basic ' + Buffer.from(credentials).toString('base64') });

    assert.strictEqual((await fetch(url + '/zones')).status, 401);
    assert.strictEqual((await fetch(url + '/zones', { headers: basic('admin:wrong') })).status, 401);
    assert.strictEqual((await fetch(url + '/zones', { headers: basic('admin:secret') })).status, 200);
    assert.strictEqual((await fetch(url + '/metrics')).status, 200);
});

test('API auth refuses to start with the example credentials', async t => {
    const original = Object.assign({}, config.api);
    Object.assign(config.api, { port: 0, host: '127.0.0.1', basicAuth: true, user: 'zone', pass: 'test' });
    t.after(() => Object.assign(config.api, original));

    let api = new APIServer();
    let err = await new Promise(resolve => api.start(resolve));
    assert.ok(err instanceof Error);
});

test('Health check answers 200 while the API is up', async () => {
    let api = new APIServer();

    assert.deepStrictEqual(await invoke(api, 'gethealth'), { statusCode: 200, body: { status: 'ok' } });
});

test('Readiness answers 503 until the queue is set and while a component is not ready', async () => {
    let api = new APIServer();

    assert.deepStrictEqual(await invoke(api, 'getready'), { statusCode: 503, body: { status: 'starting' } });

    api.setQueue({});
    assert.deepStrictEqual(await invoke(api, 'getready'), { statusCode: 200, body: { status: 'ok' } });

    readiness.set('main', 'backend', false, 'connection refused');
    assert.deepStrictEqual(await invoke(api, 'getready'), {
        statusCode: 503,
        body: { status: 'not ready', components: [{ name: 'backend', reason: 'connection refused' }] }
    });

    readiness.set('main', 'backend', true);
    assert.deepStrictEqual(await invoke(api, 'getready'), { statusCode: 200, body: { status: 'ok' } });
});
