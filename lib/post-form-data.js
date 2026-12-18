'use strict';

const FormData = require('form-data');
const { request } = require('undici');
const { unescape } = require('querystring');
const { URL } = require('url');
const { promisify } = require('util');

module.exports = async (url, values, headers) => {
    const form = new FormData();
    for (const [key, value] of Object.entries(values)) {
        if (value && typeof value === 'object' && Object.hasOwn(value, 'value')) {
            form.append(key, value.value, value.options);
        } else {
            form.append(key, value);
        }
    }

    // Some upload endpoints reject chunked requests, so include the complete multipart length.
    const contentLength = await promisify(form.getLength).call(form);

    const requestHeaders = {
        ...form.getHeaders(),
        ...headers,
        'Content-Length': contentLength
    };

    const target = new URL(url);
    // URL normalizes away an explicitly empty username and password.
    const hasCredentials = target.username || target.password || /^\s*https?:\/\/:@/i.test(String(url));
    if (hasCredentials && !Object.keys(requestHeaders).some(name => name.toLowerCase() === 'authorization')) {
        // request@2.88.2 unescaped credentials again after decoding the URL.
        const username = unescape(decodeURIComponent(target.username));
        const password = unescape(decodeURIComponent(target.password));
        requestHeaders.Authorization = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
    }

    const response = await request(target, {
        method: 'POST',
        headers: requestHeaders,
        body: form
    });
    const body = Buffer.from(await response.body.arrayBuffer());
    return { statusCode: response.statusCode, body };
};
