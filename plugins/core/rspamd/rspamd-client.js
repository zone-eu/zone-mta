'use strict';

// Sends a message to Rspamd /checkv3: a multipart request with the envelope as JSON metadata and
// the message as its own part, so an SMTPUTF8 envelope is not bound by what HTTP header values allow.

const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');
const { PassThrough } = require('stream');
const { request, Agent } = require('undici');
const packageData = require('../../../package.json');

const MAX_REPLY_SIZE = 32 * 1024 * 1024;

const zstdAvailable = typeof zlib.createZstdCompress === 'function' && typeof zlib.zstdDecompress === 'function';
const zstdDecompress = zstdAvailable ? promisify(zlib.zstdDecompress) : null;

const DEFAULT_CONNECTION = {};
const agents = new WeakMap();

const userAgentHeader = userAgent => `${userAgent || 'zone-mta'}/${packageData.version}`;

function scanError(message, code) {
    let err = new Error(message);
    err.code = code;
    return err;
}

// latest TLS session per server, to resume instead of a full handshake
const sessions = new Map();

// undici times TCP and TLS together; this times them apart
function connector(timeouts, connection) {
    return (opts, callback) => {
        let timer;
        let finished = false;
        let finish = (err, socket) => {
            if (finished) {
                return;
            }
            finished = true;
            clearTimeout(timer);
            if (err) {
                // nothing of the request was written yet
                err.connectFailed = true;
            }
            callback(err, socket);
        };

        let host = (opts.hostname || '').replace(/^\[|\]$/g, '');
        let https = opts.protocol === 'https:';
        let port = Number(opts.port) || (https ? 443 : 80);
        let socket = connection.socket
            ? net.connect({ path: connection.socket })
            : net.connect({ host, port, localAddress: opts.localAddress, autoSelectFamily: true });
        socket.setNoDelay(true);
        if (connection.tcpKeepAlive !== false) {
            socket.setKeepAlive(true, 60 * 1000);
        }
        socket.once('error', finish);
        timer = setTimeout(() => {
            socket.destroy();
            finish(scanError(`Rspamd connection timed out after ${timeouts.connect}ms`, 'ETIMEDOUT'));
        }, timeouts.connect);

        socket.once('connect', () => {
            clearTimeout(timer);
            if (!https) {
                socket.removeListener('error', finish);
                return finish(null, socket);
            }

            let servername = opts.servername || (net.isIP(host) ? undefined : host);
            let sessionKey = (connection.socket || host) + ':' + port + ':' + (servername || '');
            let tlsSocket = tls.connect({
                socket,
                servername,
                session: sessions.get(sessionKey),
                rejectUnauthorized: connection.verifyCertificate !== false,
                ALPNProtocols: ['http/1.1']
            });
            tlsSocket.on('session', session => sessions.set(sessionKey, session));
            tlsSocket.once('error', err => {
                sessions.delete(sessionKey);
                finish(err);
            });
            timer = setTimeout(() => {
                sessions.delete(sessionKey);
                tlsSocket.destroy();
                finish(scanError(`Rspamd TLS handshake timed out after ${timeouts.ssl}ms`, 'ETIMEDOUT'));
            }, timeouts.ssl);
            tlsSocket.once('secureConnect', () => {
                socket.removeListener('error', finish);
                tlsSocket.removeAllListeners('error');
                finish(null, tlsSocket);
            });
        });
    };
}

function getAgent(timeouts, connection) {
    connection = connection || DEFAULT_CONNECTION;
    if (!agents.has(connection)) {
        agents.set(connection, new Map());
    }
    let byTimeouts = agents.get(connection);
    let key = timeouts.connect + ':' + timeouts.ssl;
    if (!byTimeouts.has(key)) {
        byTimeouts.set(key, new Agent({ connect: connector(timeouts, connection) }));
    }
    return byTimeouts.get(key);
}

/**
 * Starts a scan. The message is written with write(chunk, callback) and end(); `result` settles
 * with the parsed reply or the reason there is none.
 *
 * Timeouts, in ms: `connect` and `ssl` per connection; `write` is how long Rspamd may leave a
 * written chunk unread, so a slow client does not count; `read` is how long Rspamd may stay
 * silent once the message is sent, before the reply and between its chunks; `total` bounds the
 * whole request.
 *
 * @param {Object} options
 * @param {String} options.url
 * @param {Object} options.metadata /checkv3 metadata
 * @param {Object} options.timeouts {connect, ssl, write, read, total}
 * @param {Boolean} [options.zstd] the message part is a zstd frame, and the reply may be one
 * @param {Boolean} [options.compress] compress what is written; without it a zstd caller writes a frame
 * @param {Number} [options.zstdLevel] compression level for `compress`, 3 by default
 * @param {String} [options.userAgent] sent as User-Agent with /<ZoneMTA version> appended, 'zone-mta' by default
 * @param {Number} [options.size] length of what will be written, sent as Content-Length
 * @param {Object} [options.connection] {socket, tcpKeepAlive, verifyCertificate}, the same object for
 *   every scan that shares its connections; socket is a Unix socket used in place of the url's host and port
 */
function scan(options) {
    let timeouts = options.timeouts;
    let boundary = 'zone-mta-' + crypto.randomBytes(16).toString('hex');
    let head = Buffer.from(
        `--${boundary}\r\n` +
            'Content-Disposition: form-data; name="metadata"\r\n' +
            'Content-Type: application/json\r\n\r\n' +
            JSON.stringify(options.metadata) +
            `\r\n--${boundary}\r\n` +
            'Content-Disposition: form-data; name="message"\r\n' +
            'Content-Type: message/rfc822\r\n' +
            (options.zstd ? 'Content-Encoding: zstd\r\n' : '') +
            '\r\n'
    );
    let tail = Buffer.from(`\r\n--${boundary}--\r\n`);

    let headers = {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        accept: 'application/json',
        'accept-encoding': options.zstd ? 'zstd' : 'identity',
        'user-agent': userAgentHeader(options.userAgent)
    };
    if (options.metadata.queue_id) {
        // also in the metadata; repeated here so proxies and balancers in front of Rspamd can log it
        headers['queue-id'] = options.metadata.queue_id;
    }
    if (typeof options.size === 'number' && !options.compress) {
        headers['content-length'] = String(head.length + options.size + tail.length);
    }

    let controller = new AbortController();
    let fail = (message, code) => controller.abort(scanError(message, code));
    let settled = false;
    let parked = null;
    let bodyEnded = false;

    let totalTimer = setTimeout(() => fail(`Rspamd did not answer within ${timeouts.total}ms`, 'ETIMEDOUT'), timeouts.total);
    let stallTimer = null;
    let stall = (ms, message) => {
        clearTimeout(stallTimer);
        stallTimer = ms ? setTimeout(() => fail(message, 'ETIMEDOUT'), ms) : null;
    };
    let waitRead = () => stall(timeouts.read, `Rspamd sent nothing for ${timeouts.read}ms`);

    let body = new PassThrough();
    body.write(head);

    let input = options.compress
        ? zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: options.zstdLevel || 3 } })
        : new PassThrough();
    input.on('data', chunk => {
        if (!body.write(chunk)) {
            input.pause();
            stall(timeouts.write, `Rspamd did not read the message for ${timeouts.write}ms`);
            body.once('drain', () => {
                stall(0);
                input.resume();
            });
        }
    });
    input.once('end', () => body.end(tail));
    input.once('error', err => controller.abort(err));

    body.once('end', () => {
        bodyEnded = true;
        waitRead();
    });

    let unpark = () => {
        if (parked) {
            let callback = parked;
            parked = null;
            input.removeListener('drain', unpark);
            return callback();
        }
    };

    let result = (async () => {
        try {
            let res = await request(options.url, {
                method: 'POST',
                headers,
                body,
                dispatcher: getAgent(timeouts, options.connection),
                signal: controller.signal,
                // timed here instead, where it is known when the message was sent
                headersTimeout: 0,
                bodyTimeout: 0
            });

            if (!bodyEnded) {
                // a reply to a message it has not seen in full is not a verdict on it
                res.body.destroy();
                throw scanError(`Rspamd answered with ${res.statusCode} before the message was sent`, 'EEARLY');
            }

            if (res.statusCode !== 200) {
                res.body.destroy();
                throw scanError(`Rspamd responded with ${res.statusCode}`, 'ESTATUS');
            }

            let chunks = [];
            let size = 0;
            waitRead();
            for await (let chunk of res.body) {
                waitRead();
                size += chunk.length;
                if (size > MAX_REPLY_SIZE) {
                    res.body.destroy();
                    throw scanError(`Rspamd reply is larger than ${MAX_REPLY_SIZE} bytes`, 'EREPLY');
                }
                chunks.push(chunk);
            }
            let reply = Buffer.concat(chunks, size);
            if (/zstd/i.test(res.headers['content-encoding'] || '') && zstdDecompress) {
                try {
                    reply = await zstdDecompress(reply);
                } catch (err) {
                    throw scanError('Failed decompressing the Rspamd reply: ' + err.message, 'EREPLY');
                }
            }

            let parsed;
            try {
                parsed = JSON.parse(reply.toString('utf-8'));
            } catch (err) {
                throw scanError('Failed parsing the Rspamd reply: ' + err.message, 'EREPLY');
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw scanError('Rspamd reply is not a JSON object', 'EREPLY');
            }
            return parsed;
        } catch (err) {
            if (controller.signal.aborted && controller.signal.reason instanceof Error) {
                throw controller.signal.reason;
            }
            throw err;
        } finally {
            settled = true;
            clearTimeout(totalTimer);
            stall(0);
            unpark();
            input.destroy();
            body.destroy();
        }
    })();

    return {
        result,

        // calls back once more can be written; at once when the scan is already over
        write(chunk, callback) {
            if (settled || input.destroyed) {
                return callback();
            }
            if (input.write(chunk)) {
                return callback();
            }
            parked = callback;
            input.once('drain', unpark);
        },

        end() {
            if (!settled && !input.destroyed) {
                input.end();
            }
        },

        abort(reason) {
            if (!settled) {
                controller.abort(reason || scanError('Scan cancelled', 'ECANCELLED'));
            }
        }
    };
}

// resolves when Rspamd answers its /ping with pong
async function ping(url, timeouts, timeout, connection, userAgent) {
    let res = await request(url, {
        method: 'GET',
        headers: { 'user-agent': userAgentHeader(userAgent) },
        dispatcher: getAgent(timeouts, connection),
        signal: AbortSignal.timeout(timeout)
    });
    let text = await res.body.text();
    if (res.statusCode !== 200 || !/pong/i.test(text)) {
        throw scanError(`Rspamd /ping answered ${res.statusCode}`, 'ESTATUS');
    }
}

module.exports = { scan, ping, zstdAvailable };
