'use strict';

const test = require('node:test');
const assert = require('node:assert');

const config = require('@zone-eu/wild-config');
const APIServer = require('../lib/api-server');
const plugins = require('../lib/plugins');
const readiness = require('../lib/readiness');
const db = require('../lib/db');
const EventEmitter = require('events');
const fs = require('fs');
const yaml = require('js-yaml');
const packageData = require('../package.json');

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

async function startAPI(t, settings) {
    const original = Object.assign({}, config.api);
    Object.assign(config.api, { port: 0, host: '127.0.0.1' }, settings);
    t.after(() => {
        for (let key of Object.keys(config.api)) {
            delete config.api[key];
        }
        Object.assign(config.api, original);
    });

    let api = new APIServer();
    await new Promise((resolve, reject) => api.start(err => (err ? reject(err) : resolve())));
    t.after(() => api.close());
    return { api, url: `http://127.0.0.1:${api.server.address().port}` };
}

let basic = credentials => ({ Authorization: 'Basic ' + Buffer.from(credentials).toString('base64') });

test('API auth requires its own credentials on every route but the probes, /metrics included', async t => {
    let { url } = await startAPI(t, { basicAuth: { enabled: true, user: 'admin', pass: 'secret' } });

    assert.strictEqual((await fetch(url + '/zones')).status, 401);
    assert.strictEqual((await fetch(url + '/zones', { headers: basic('admin:wrong') })).status, 401);
    assert.strictEqual((await fetch(url + '/zones', { headers: basic('admin:secret') })).status, 200);
    assert.strictEqual((await fetch(url + '/metrics')).status, 401);
    assert.strictEqual((await fetch(url + '/metrics', { headers: basic('admin:secret') })).status, 200);
    assert.strictEqual((await fetch(url + '/health')).status, 200);
    // the /test-auth example credentials do not open the API
    assert.strictEqual((await fetch(url + '/zones', { headers: basic('zone:test') })).status, 401);
});

test('API auth refuses to start without credentials', async t => {
    const original = Object.assign({}, config.api);
    Object.assign(config.api, { port: 0, host: '127.0.0.1', basicAuth: { enabled: true, user: 'admin', pass: '' } });
    t.after(() => Object.assign(config.api, original));

    let api = new APIServer();
    let err = await new Promise(resolve => api.start(resolve));
    assert.ok(err instanceof Error);
});

test('API auth refuses to start with a setting it does not understand', async t => {
    const original = Object.assign({}, config.api);
    t.after(() => Object.assign(config.api, original));

    for (let basicAuth of [true, 'yes', { enabled: 'enable', user: 'admin', pass: 'secret' }]) {
        Object.assign(config.api, { port: 0, host: '127.0.0.1', basicAuth });
        let err = await new Promise(resolve => new APIServer().start(resolve));
        assert.ok(err instanceof Error, JSON.stringify(basicAuth));
    }
});

test('API auth fails closed when the password is emptied at runtime, and accepts numeric credentials', async t => {
    let { url } = await startAPI(t, { basicAuth: { enabled: true, user: 'admin', pass: 12345 } });

    // a numeric password from a config file used to crash the process on the first request
    assert.strictEqual((await fetch(url + '/zones', { headers: basic('admin:12345') })).status, 200);
    assert.strictEqual((await fetch(url + '/zones', { headers: basic('admin:wrong') })).status, 401);

    config.api.basicAuth.pass = '';
    assert.strictEqual((await fetch(url + '/zones', { headers: basic('admin:') })).status, 401);
    assert.strictEqual((await fetch(url + '/zones', { headers: basic(':') })).status, 401);
});

test('An unauthenticated upload is refused before the body is read', async t => {
    // with the check after the body parser an oversized body was answered 413, and a multipart
    // upload was written to the temp folder, before the credentials were looked at
    let { url } = await startAPI(t, { maxBodySize: 1024, basicAuth: { enabled: true, user: 'admin', pass: 'secret' } });

    let response = await fetch(url + '/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'x'.repeat(4096) })
    });
    assert.strictEqual(response.status, 401);
});

test('A route handler that throws answers 500 and the API keeps running', async t => {
    let { api, url } = await startAPI(t, {});
    // eslint-disable-next-line no-unused-vars
    api.server.get('/throws-sync', (req, res, next) => {
        throw new Error('sync failure');
    });
    let sync = await fetch(url + '/throws-sync');
    assert.strictEqual(sync.status, 500);
    assert.deepStrictEqual(await sync.json(), { error: 'Internal server error' });
    assert.strictEqual((await fetch(url + '/health')).status, 200);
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

test('Readiness answers 503 while MongoDB or Redis is unreachable', async t => {
    let api = new APIServer();
    api.setQueue({});
    let originalRedis = db.redis;
    t.after(() => {
        db.redis = originalRedis;
    });

    db.redis = { status: 'reconnecting' };
    assert.deepStrictEqual(await invoke(api, 'getready'), {
        statusCode: 503,
        body: { status: 'not ready', components: [{ name: 'redis', reason: 'reconnecting' }] }
    });
    db.redis = { status: 'ready' };

    let client = new EventEmitter();
    db.trackMongoClient(client);
    client.emit('topologyDescriptionChanged', { newDescription: { hasDataBearingServers: false } });
    assert.deepStrictEqual(await invoke(api, 'getready'), {
        statusCode: 503,
        body: { status: 'not ready', components: [{ name: 'mongodb', reason: 'no reachable server' }] }
    });
    client.emit('topologyDescriptionChanged', { newDescription: { hasDataBearingServers: true } });
    assert.deepStrictEqual(await invoke(api, 'getready'), { statusCode: 200, body: { status: 'ok' } });
});

test('Send API answers an intake refusal with a retryable 503', (_t, finishTest) => {
    let originalHandler = plugins.handler;
    let api = new APIServer();

    api.setQueue({
        seqIndex: {
            get() {
                return 'test-id';
            }
        }
    });

    plugins.handler = {
        runHooks(name, args, callback) {
            setImmediate(() => callback(null));
        }
    };

    api.maildrop.add = (envelope, source, callback) => {
        let err = new Error('Message transfer took too long, try again later');
        err.name = 'IntakeTimeout';
        err.responseCode = 451;
        setImmediate(() => callback(err));
    };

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
                assert.equal(response.statusCode, 503);
                assert.deepEqual(response.body, { error: 'Message transfer took too long, try again later' });
            }
        } catch (err) {
            assert.ifError(err);
        } finally {
            plugins.handler = originalHandler;
            finishTest();
        }
    })();
});

test('The OpenAPI description lists every route the API serves and no other', () => {
    let spec = yaml.load(fs.readFileSync(require.resolve('../openapi.yaml'), 'utf8'));

    let served = new APIServer().server
        .getDebugInfo()
        .routes.map(route => `${route.method} ${route.path.replace(/:(\w+)/g, '{$1}')}`)
        .filter(route => !/ \/(openapi\.|docs)/.test(route))
        .sort();
    let described = Object.entries(spec.paths)
        .flatMap(([path, operations]) => Object.keys(operations).map(method => `${method} ${path}`))
        .sort();
    assert.deepStrictEqual(described, served);

    let refs = JSON.stringify(spec).match(/"\$ref":"[^"]+"/g);
    assert.ok(refs.length);
    for (let ref of refs) {
        let target = ref
            .slice(8, -1)
            .replace(/^#\//, '')
            .split('/')
            .reduce((node, key) => node && node[key], spec);
        assert.ok(target, ref);
    }
});

test('The OpenAPI description and the docs page are served without the API credentials', async t => {
    let { url } = await startAPI(t, { basicAuth: { enabled: true, user: 'admin', pass: 'secret' }, docs: { enabled: true } });

    let spec = await fetch(url + '/openapi.json');
    assert.strictEqual(spec.status, 200);
    assert.match(spec.headers.get('content-type'), /^application\/json/);
    assert.strictEqual((await spec.json()).info.version, packageData.version);

    let specYaml = await fetch(url + '/openapi.yaml');
    assert.strictEqual(specYaml.status, 200);
    assert.match(specYaml.headers.get('content-type'), /^application\/yaml/);
    assert.match(await specYaml.text(), /^openapi: 3\.0\.3/);

    let page = await fetch(url + '/docs');
    assert.strictEqual(page.status, 200);
    assert.match(await page.text(), /<rapi-doc spec-url="\/openapi\.yaml"/);
    let script = await fetch(url + '/docs/rapidoc-min.js');
    assert.strictEqual(script.status, 200);
    assert.match(script.headers.get('content-type'), /^text\/javascript/);
    await script.arrayBuffer();
});

test('The docs page is served only with api.docs.enabled', async t => {
    let { url } = await startAPI(t, {});

    assert.strictEqual((await fetch(url + '/openapi.json')).status, 200);
    assert.strictEqual((await fetch(url + '/docs')).status, 404);
    assert.strictEqual((await fetch(url + '/docs/rapidoc-min.js')).status, 404);
});
