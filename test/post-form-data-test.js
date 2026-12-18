'use strict';

const test = require('node:test');
const assert = require('node:assert');

const http = require('http');
const { once } = require('events');
const postFormData = require('../lib/post-form-data');

test('Posts multipart form data with an exact Content-Length instead of chunked encoding', async t => {
    const messageContent = Buffer.from('Subject: test\r\n\r\nbody \u00fc');
    let received;
    const server = http.createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) {
            chunks.push(chunk);
        }
        received = { method: request.method, headers: request.headers, body: Buffer.concat(chunks) };
        response.writeHead(201);
        response.end('accepted');
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));

    const result = await postFormData(
        `http://127.0.0.1:${server.address().port}`,
        {
            id: 'delivery.1',
            'headers[subject]': JSON.stringify('Upload test \u00fc'),
            'mail_to_http[real_length]': messageContent.length,
            'mail_to_http[body]': messageContent,
            message: {
                value: messageContent,
                options: {
                    filename: 'delivery.eml',
                    contentType: 'message/rfc822'
                }
            }
        },
        { 'User-Agent': 'ZoneMTA test' }
    );

    assert.equal(result.statusCode, 201);
    assert.equal(result.body.toString(), 'accepted');
    assert.equal(received.method, 'POST');
    assert.equal(received.headers['content-length'], String(received.body.length));
    assert.equal(received.headers['transfer-encoding'], undefined);
    assert.ok(received.headers['content-type'].startsWith('multipart/form-data; boundary='));
    assert.equal(received.headers['user-agent'], 'ZoneMTA test');
    assert.equal(received.headers.authorization, undefined);
    assert.ok(received.body.includes(messageContent));

    const value = received.body.toString();
    assert.ok(value.includes('name="id"'));
    assert.ok(value.includes('delivery.1'));
    assert.ok(value.includes('name="mail_to_http[real_length]"'));
    assert.ok(value.includes('name="mail_to_http[body]"'));
    assert.ok(value.includes('name="message"; filename="delivery.eml"'));
    assert.ok(value.includes('Content-Type: message/rfc822'));
});

test('Posts with Basic Auth from the target URL and preserves explicit authorization', async t => {
    const server = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => response.end(request.headers.authorization));
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));

    const endpoint = `127.0.0.1:${server.address().port}/upload`;
    const url = `http://webhook%40example.test:pass%3Aword@${endpoint}`;
    const values = { id: 'delivery.1' };

    const result = await postFormData(url, values);
    assert.equal(result.body.toString(), 'Basic ' + Buffer.from('webhook@example.test:pass:word').toString('base64'));

    const escaped = await postFormData(url.replace('pass%3Aword', 'pass%3Aword%2540'), values);
    assert.equal(escaped.body.toString(), 'Basic ' + Buffer.from('webhook@example.test:pass:word@').toString('base64'));

    const empty = await postFormData(`http://:@${endpoint}`, values);
    assert.equal(empty.body.toString(), 'Basic Og==');

    const overridden = await postFormData(url, values, { authorization: 'Bearer test-token' });
    assert.equal(overridden.body.toString(), 'Bearer test-token');
});
