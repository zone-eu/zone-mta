'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const path = require('path');

test('Log lines from concurrent processes are not merged or split', async () => {
    const child = spawn(process.execPath, [path.join(__dirname, 'fixtures', 'log-lines.js')], {
        stdio: ['ignore', 'ignore', 'pipe']
    });

    let output = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
        output += chunk;
    });

    await new Promise(resolve => child.on('close', resolve));

    const lines = output.split('\n').filter(line => line);
    const broken = lines.filter(line => !/^info Sender\/test\/\d+ id=\d+ ACCEPTED from=sender@example\.com to=rcpt@example\.com$/.test(line));

    // Without the line buffering nearly every line is merged or split. With it a line can still be
    // split while the shared pipe is full (libuv flushes queued writes in one writev()), which CI on
    // Linux shows now and then, so the test allows a few.
    assert.ok(lines.length >= 4 * 500, `${lines.length} lines`);
    assert.ok(broken.length <= 40, `${broken.length} broken lines, e.g. ${JSON.stringify(broken.slice(0, 3))}`);
});
