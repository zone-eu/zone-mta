'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const httpAuth = require('../plugins/core/http-auth');

function authenticate(url, username, password, options) {
    let hook;
    const app = {
        config: Object.assign({ url }, options),
        addHook(name, handler) {
            hook = handler;
        }
    };
    httpAuth.init(app, () => false);
    return new Promise(resolve => hook({ username, password }, {}, err => resolve(err)));
}

async function startServer(t, status, received) {
    const server = http.createServer((req, res) => {
        received.push(Buffer.from(req.headers.authorization.replace(/^Basic /, ''), 'base64').toString());
        res.statusCode = status;
        res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return server;
}

test('Credentials reach the backend as entered', async t => {
    const received = [];
    const server = await startServer(t, 200, received);
    const url = `http://127.0.0.1:${server.address().port}/auth`;

    assert.equal(await authenticate(url, 'user@example.com', 'p@ss:w%rd'), undefined);
    assert.deepEqual(received, ['user@example.com:p@ss:w%rd']);
});

test('Rejected credentials answer 535', async t => {
    const server = await startServer(t, 401, []);
    const err = await authenticate(`http://127.0.0.1:${server.address().port}/auth`, 'user', 'wrong');

    assert.equal(err.responseCode, 535);
    assert.equal(err.message, 'Authentication failed');
});

test('A throttled or timed out backend gives 454, not 535', async t => {
    for (const status of [408, 425, 429]) {
        const server = await startServer(t, status, []);
        const err = await authenticate(`http://127.0.0.1:${server.address().port}/auth`, 'user', 'secret');
        assert.equal(err.responseCode, 454, `status ${status}`);
        assert.equal(err.message, 'Temporary authentication failure');
    }
});

test('A backend that fails or does not answer gives 454', async t => {
    const server = await startServer(t, 500, []);
    const url = `http://127.0.0.1:${server.address().port}/auth`;

    assert.equal((await authenticate(url, 'user', 'secret')).responseCode, 454);
    await new Promise(resolve => server.close(resolve));

    const err = await authenticate(url, 'user', 'secret');
    assert.equal(err.responseCode, 454);
    assert.equal(err.message, 'Temporary authentication failure');
});

test('A backend that does not answer within timeout gives 454', async t => {
    const server = http.createServer(() => false);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });

    const started = Date.now();
    const err = await authenticate(`http://127.0.0.1:${server.address().port}/auth`, 'user', 'secret', { timeout: 200 });

    assert.equal(err.responseCode, 454);
    assert.ok(Date.now() - started < 5000);
});
