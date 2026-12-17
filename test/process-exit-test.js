'use strict';

const test = require('node:test');
const assert = require('node:assert');
const dgram = require('dgram');
const zlib = require('zlib');
const path = require('path');
const { spawn } = require('child_process');
const { exitTimeouts } = require('../lib/process-exit');

const root = path.join(__dirname, '..');

test('exitAfterFlush runs the exit flushes together, then sends GELF before exiting', async () => {
    const server = dgram.createSocket('udp4');
    await new Promise(resolve => server.bind(0, '127.0.0.1', resolve));
    const messages = [];
    server.on('message', msg => messages.push(JSON.parse(zlib.inflateSync(msg).toString()).short_message));

    const script = `
        const log = require('./lib/log-setup')({ log: { gelf: { enabled: true, options: { graylogHostname: '127.0.0.1', graylogPort: ${server.address().port} } } } });
        const { emitGelf } = require('./lib/log-gelf');
        const { onExitFlush, exitAfterFlush } = require('./lib/process-exit');
        log.level = 'silent';
        for (const name of ['first', 'second']) {
            onExitFlush((code, done) => setTimeout(() => {
                emitGelf({ short_message: name + ' flushed ' + code });
                done();
            }, 400));
        }
        emitGelf({ short_message: 'exiting' });
        process.send('exiting');
        exitAfterFlush(3);
    `;
    const child = spawn(process.execPath, ['-e', script], { cwd: root, stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
    const started = await new Promise(resolve => child.once('message', () => resolve(Date.now())));
    const code = await new Promise(resolve => child.once('exit', resolve));
    const elapsed = Date.now() - started;
    await new Promise(resolve => setTimeout(resolve, 200));
    server.close();

    assert.equal(code, 3);
    // the two flushes ran at the same time
    assert.ok(elapsed < 750, `exit took ${elapsed} ms`);
    assert.deepEqual(messages.sort(), ['MTA exiting', 'MTA first flushed 3', 'MTA second flushed 3']);
});

test('exitFlushTimeout is held to a third of shutdownTimeout', () => {
    assert.deepEqual(exitTimeouts({}), { shutdownTimeout: 10000, exitFlushTimeout: 3000, drainTimeout: 7000 });
    assert.deepEqual(exitTimeouts({ shutdownTimeout: 130000, exitFlushTimeout: 10000 }), {
        shutdownTimeout: 130000,
        exitFlushTimeout: 10000,
        drainTimeout: 120000
    });
    assert.deepEqual(exitTimeouts({ shutdownTimeout: 30000, exitFlushTimeout: 20000 }), {
        shutdownTimeout: 30000,
        exitFlushTimeout: 10000,
        drainTimeout: 20000
    });
});
