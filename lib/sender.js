'use strict';

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const net = require('net');
const crypto = require('crypto');
const os = require('os');
const bounces = require('./bounces');
const Headers = require('@zone-eu/mailsplit').Headers;
const SMTPConnection = require('nodemailer/lib/smtp-connection');
const dkimSign = require('./dkim-sign');
const StreamHash = require('./stream-hash');
const EventEmitter = require('events');
const plugins = require('./plugins');
const util = require('util');
const ByteCounter = require('./byte-counter');
const mxConnect = require('mx-connect');
const addressTools = require('./address-tools');
const libmime = require('libmime');
const db = require('./db');
const tlsRetry = require('./tls-retry');
const base32 = require('base32.js');
const { gelfCode, emitGelf } = require('./log-gelf');
const { integerSetting, toIntegerList } = require('./config-values');
const postFormData = require('./post-form-data');
const packageData = require('../package.json');
const { getDeferTimes } = require('./sending-zone');

const getConnectionTlsLogData = connection => {
    let socket = connection?._socket;
    let cipher = typeof socket?.getCipher === 'function' ? socket.getCipher() : false;

    return {
        secure: !!connection?.secure,
        tls: !!connection?.secure,
        tlsVersion: typeof socket?.getProtocol === 'function' ? socket.getProtocol() : false,
        tlsCipher: cipher?.name,
        tlsAuthorized: typeof socket?.authorized === 'boolean' ? socket.authorized : false,
        tlsAuthorizationError: socket?.authorizationError
    };
};
const nodemailerLogger = require('./nodemailer-logger');

// handle DNS resolving
const ipTools = require('./ip-tools');

// wait before retrying a bounce that could not be queued
const BOUNCE_RETRY_TTL = 5 * 60 * 1000;

// How long the sender waits before re-polling the queue after an empty response (ms)
const EMPTY_QUEUE_POLL_INTERVAL = integerSetting('queue.emptyQueuePollInterval', config.queue.emptyQueuePollInterval, 1000);

const POLICY_RESPONSE = 'Failed to establish a TLS connection to the MX server as requested by policy';

// Bounce categories that are about the sending address rather than the receiving server
const SENDER_ADDRESS_CATEGORIES = ['blacklist', 'block', 'rate'];

// mx-connect tries at most 20 addresses per call, but every MX failover calls it again with the
// failed hosts left out, so the limit for one delivery attempt is kept here
const MAX_MX_ADDRESSES = 20;

// How long an address is skipped after nothing answered on it, or after it refused the session
const BACKOFF_CONNECT = 2 * 60 * 1000;
const BACKOFF_SESSION = 60 * 1000;

class Sender extends EventEmitter {
    constructor(clientId, connectionId, zone, sendCommand, queue, connectionPool) {
        super();

        this.clientId = clientId;
        this.connectionId = connectionId;

        this.zone = zone;

        this.queue = queue;

        this.logName = 'Sender/' + this.zone.name + '/' + process.pid + '[' + connectionId + ']';

        this.connectionPool = connectionPool;

        this.sendCommand = (cmd, callback) => {
            if (typeof cmd === 'string') {
                cmd = {
                    cmd
                };
            }
            sendCommand(cmd, (err, data) => callback(err, data));
        };

        this.closing = false;
        this.closed = false;
        this.activeSendOperations = 0;
        this.ref = {}; // object value for WeakMap references
        this.emptyChecks = 0;

        this.mtaStsHandler = {
            enabled: config.mtaSts && config.mtaSts.enabled,
            cache: {
                set: async (domain, policy) => {
                    if (!db.redis) {
                        return;
                    }

                    try {
                        let expires = policy.expires ? new Date(policy.expires) : false;
                        let ttl = expires && expires.toString() !== 'Invalid Date' ? expires.getTime() - Date.now() : 0;
                        if (!ttl || ttl <= 0) {
                            ttl = 60 * 1000;
                        }

                        if (policy.error && policy.error.message) {
                            policy = Object.assign({}, policy, {
                                error: { message: policy.error.message, code: policy.error.code }
                            });
                        }

                        const json = JSON.stringify(policy);

                        log.verbose(this.logName + '/MTA-STS', 'Caching policy domain=%s ttl=%ss policy=%s', domain, Math.round(ttl / 1000), json);
                        await db.redis
                            .multi()
                            .set(`sts:${domain}`, json)
                            .expire(`sts:${domain}`, Math.round(ttl / 1000))
                            .exec();
                    } catch (err) {
                        log.error(this.logName + '/MTA-STS', 'Redis error domain=%s err=%s', domain, err.message);
                        emitGelf({
                            short_message: `${gelfCode('MTA_STS_REDIS_ERROR')} MTA-STS Redis error`,
                            _stack: err && err.stack ? err.stack : undefined,
                            _logger: this.logName + '/MTA-STS',
                            _domain: domain,
                            _failure_msg: err.message
                        });
                    }
                },

                get: async domain => {
                    if (!db.redis) {
                        return { enabled: false, error: { message: 'Redis connection error' } }; // if no redis return that MTA-STS is disabled
                    }
                    try {
                        let json = await db.redis.get(`sts:${domain}`);
                        if (json) {
                            log.verbose(this.logName + '/MTA-STS', 'Loaded policy domain=%s policy=%s', domain, json);

                            const policy = JSON.parse(json);

                            if (policy.error && policy.error.message) {
                                const error = new Error(policy.error.message);
                                for (let key of Object.keys(policy.error)) {
                                    if (key !== 'message') {
                                        error[key] = policy.error[key];
                                    }
                                }
                                policy.error = error;
                            }

                            return policy;
                        }
                    } catch (err) {
                        log.error(this.logName + '/MTA-STS', 'Redis error domain=%s err=%s', domain, err.message);
                        emitGelf({
                            short_message: `${gelfCode('MTA_STS_REDIS_ERROR')} MTA-STS Redis error`,
                            _stack: err && err.stack ? err.stack : undefined,
                            _logger: this.logName + '/MTA-STS',
                            _domain: domain,
                            _failure_msg: err.message
                        });
                        return { enabled: false, error: { message: 'Redis request and connection error' } }; // If redis error return MTA-STS is disabled
                    }
                }
            },
            logger: obj => {
                log.verbose(this.logName + '/MTA-STS', JSON.stringify(obj));
            }
        };

        log.verbose(this.logName, 'Created sender instance for %s', this.zone.name);

        setImmediate(() => this.sendNext());
    }

    close() {
        if (!this.closing) {
            log.info(this.logName, 'Closing sender instance for %s', this.zone && this.zone.name);
            this.closing = true;
        }
        this._checkClosed();
    }

    _checkClosed() {
        if (!this.closing || this.closed || this.activeSendOperations) {
            return;
        }
        this.closed = true;
        this.emit('closed');
    }

    sendNext() {
        if (this.closing) {
            this._checkClosed();
            return;
        }

        this.activeSendOperations++;

        let sendingDone = false;
        let nextStarted = false;
        let responseSent = false;

        let startNext = () => {
            if (this.closing) {
                return this._checkClosed();
            }
            if (nextStarted) {
                return;
            }
            nextStarted = true;
            setImmediate(() => this.sendNext());
        };

        let continueSending = () => {
            if (sendingDone) {
                return;
            }
            sendingDone = true;
            this.activeSendOperations--;
            startNext();
        };

        let handleError = (delivery, connection, err) => {
            if (responseSent) {
                return;
            }
            responseSent = true;
            plugins.handler.runHooks('sender:responseError', [delivery, connection, err], () => {
                this.handleResponseError(delivery, connection, err, continueSending);
            });
        };

        this.sendCommand('GET', (err, delivery) => {
            if (err) {
                log.error(this.logName, 'REQFAIL %s', err.message);
                emitGelf({
                    short_message: `${gelfCode('QUEUE_REQUEST_FAILED')} Failed to fetch delivery from queue`,
                    _stack: err && err.stack ? err.stack : undefined,
                    _logger: this.logName,
                    _zone: this.zone && this.zone.name,
                    _failure_msg: err.message
                });
                return setTimeout(() => continueSending(), 1500).unref();
            }

            if (!delivery || !delivery.id) {
                this.emptyChecks++;
                setTimeout(() => continueSending(), EMPTY_QUEUE_POLL_INTERVAL);
                return;
            }

            if (!delivery.sessionId) {
                delivery.sessionId = base32.encode(crypto.randomBytes(10)).toLowerCase();
            }

            this.emptyChecks = 0;

            delivery.headers = new Headers(delivery.headers);

            delivery.envelope = {
                from: delivery.from,
                to: delivery.recipient
            };

            if (delivery._bounce) {
                // delivery has already failed for good, only its bounce is left
                delivery.status = { delivered: false, response: delivery._bounce.response };
                return this.bounceAndRelease(delivery, { category: delivery._bounce.category }, delivery._bounce.response, continueSending);
            }

            ['preferIPv6', 'ignoreIPv6', 'blockLocalAddresses', 'blockReservedNetworks'].forEach(key => {
                if (key in delivery.dnsOptions) {
                    return;
                }
                if (key in this.zone) {
                    delivery.dnsOptions[key] = this.zone[key];
                } else if (key in config.dns) {
                    delivery.dnsOptions[key] = config.dns[key];
                }
            });

            // prepare local IP address
            if (!delivery.dnsOptions.ignoreIPv6) {
                // prepare both IPv4 and IPv6 addresses as we don't know yet which one will be used
                delivery.zoneAddressIPv4 = this.zone.getAddress(delivery, false, delivery.disabledAddresses);
                delivery.zoneAddressIPv6 = this.zone.getAddress(delivery, true, delivery.disabledAddresses);
            } else {
                delivery.zoneAddress = this.zone.getAddress(delivery, false, delivery.disabledAddresses);
            }

            log.verbose(
                this.logName,
                'id=%s %s.%s FETCHED for delivery (from=%s to=%s)',
                delivery.sessionId,
                delivery.id,
                delivery.seq,
                delivery.from,
                delivery.recipient
            );

            plugins.handler.runHooks('sender:fetch', [delivery], err => {
                if (err) {
                    return handleError(delivery, false, err);
                }

                if (delivery.isSuppressed === true) {
                    return this.releaseDelivery(delivery, (/*err, released*/) => {
                        setTimeout(() => continueSending(), 1500).unref();
                    });
                }

                this.zone.speedometer(this.ref, () => {
                    // check throttling speed
                    let connectTimer = setTimeout(() => {
                        // if we hit the timer then in most cases we are probably behind a firewall and
                        // can't connect, so just move forward and let the pending connection to either
                        // deliver the message or just expire
                        startNext();
                    }, 10 * 1000);
                    connectTimer.unref();

                    let messageStream = new ByteCounter();

                    // Try to connect to the recipient MX
                    this.getConnectionWithCache(delivery, (err, connection) => {
                        clearTimeout(connectTimer);

                        // prepare received header, we need this when sending out the message or when sending a bounce with
                        // message headers contained. we do not modify the stored delivery object, only the current instance in memory
                        let receivedHeader = Buffer.from(
                            this.zone.generateReceivedHeader(delivery, delivery.localHostname || (connection && connection.options.name) || os.hostname())
                        );
                        delivery.headers.addFormatted('Received', receivedHeader, 0);

                        if (err) {
                            return handleError(delivery, connection, err);
                        }

                        // set to true once we have sent a message or something fails
                        let connectionDone = false;

                        if (!connection.http) {
                            log.verbose(
                                this.logName,
                                'id=%s %s.%s [%s] CONNECTED mx=%s[%s]',
                                delivery.sessionId,
                                delivery.id,
                                delivery.seq,
                                connection.id,
                                connection.options.servername,
                                connection.options.host
                            );

                            // clear existing handlers
                            connection.removeAllListeners('error');
                            connection.removeAllListeners('end');

                            connection.once('error', err => {
                                let remoteHost =
                                    (connection && connection.options && (connection.options.servername || connection.options.host)) || delivery.domain;
                                let remotePort =
                                    (connection && connection.options && connection.options.port) ||
                                    (connection && connection._socket && connection._socket.remotePort) ||
                                    delivery.mxPort ||
                                    this.zone.port ||
                                    25;

                                log.error(
                                    this.logName,
                                    'id=%s %s.%s CONNECTION [%s] dst=%s:%s %s',
                                    delivery.sessionId,
                                    delivery.id,
                                    delivery.seq,
                                    connection.id,
                                    remoteHost,
                                    remotePort,
                                    err.message
                                );
                                emitGelf({
                                    short_message: `${gelfCode('SMTP_CONNECTION_ERROR')} SMTP connection error`,
                                    _stack: err && err.stack ? err.stack : undefined,
                                    _logger: this.logName,
                                    _session_id: delivery.sessionId,
                                    _delivery_id: delivery.id,
                                    _delivery_seq: delivery.seq,
                                    _connection_id: connection.id,
                                    _remote_host: remoteHost,
                                    _remote_port: remotePort,
                                    _failure_msg: err.message
                                });

                                connection.close(); // just in case the connection is not closed
                                if (connectionDone) {
                                    return;
                                }
                                connectionDone = true;
                                return handleError(delivery, connection, err);
                            });

                            connection.once('end', () => {
                                log.info(
                                    this.logName,
                                    'id=%s %s.%s SMTPCLOSE [%s] Connection closed response="%s"',
                                    delivery.sessionId,
                                    delivery.id,
                                    delivery.seq,
                                    connection.id,
                                    connection.lastServerResponse || ''
                                );

                                if (connectionDone) {
                                    return;
                                }
                                // connection was closed but we might have a race condition, so wait a bit before declaring connection close as unexpected
                                setTimeout(() => {
                                    if (connectionDone) {
                                        return;
                                    }
                                    connectionDone = true;

                                    // connection reached unexpected close event
                                    let host =
                                        (connection && connection.options && (connection.options.servername || connection.options.host)) || delivery.domain;

                                    let error = new Error(`Connection to ${host} closed unexpectedly`);
                                    error.response = `Network error: ${error.message}`;
                                    error.category = 'network';
                                    error.temporary = true;

                                    return handleError(delivery, connection, error);
                                }, 1000).unref();
                            });
                        }

                        plugins.handler.runHooks('sender:headers', [delivery, connection], err => {
                            if (err) {
                                connectionDone = true;
                                connection.close();
                                return handleError(delivery, connection, err);
                            }

                            if (config.dkim.enabled) {
                                // to to sign the message, this would prepend a DKIM-Signature header to the message
                                this.signMessage(delivery);
                            }

                            let messageHeaders = delivery.headers.build();
                            let messageSize = receivedHeader.length + messageHeaders.length + delivery.bodySize; // required for SIZE argument
                            let messageFetch = null;
                            let messageHash = new StreamHash({
                                algo: 'md5'
                            });

                            let onFetchError = err => {
                                if (messageStream) {
                                    log.error(
                                        this.logName,
                                        'id=%s %s.%s FETCHFAIL [%s] error=%s',
                                        delivery.sessionId,
                                        delivery.id,
                                        delivery.seq,
                                        connection.id,
                                        err.message
                                    );
                                    emitGelf({
                                        short_message: `${gelfCode('QUEUE_FETCH_FAILED')} Failed to fetch message body`,
                                        _stack: err && err.stack ? err.stack : undefined,
                                        _logger: this.logName,
                                        _session_id: delivery.sessionId,
                                        _delivery_id: delivery.id,
                                        _delivery_seq: delivery.seq,
                                        _connection_id: connection.id,
                                        _failure_msg: err.message
                                    });
                                    messageStream.emit('error', err);
                                } else {
                                    log.error(
                                        this.logName,
                                        'id=%s %s.%s UNEXPECTED fetchfail [%s] error=%s',
                                        delivery.sessionId,
                                        delivery.id,
                                        delivery.seq,
                                        connection.id,
                                        err.message
                                    );
                                    emitGelf({
                                        short_message: `${gelfCode('QUEUE_FETCH_UNEXPECTED')} Unexpected message fetch failure`,
                                        _stack: err && err.stack ? err.stack : undefined,
                                        _logger: this.logName,
                                        _session_id: delivery.sessionId,
                                        _delivery_id: delivery.id,
                                        _delivery_seq: delivery.seq,
                                        _connection_id: connection.id,
                                        _failure_msg: err.message
                                    });
                                }
                            };

                            // open the body only once it is streamed, so an attempt that ends before DATA reads no chunks
                            let fetchMessage = () => {
                                if (messageFetch || !messageStream) {
                                    return;
                                }
                                messageFetch = this.queue.retrieve(delivery.id);
                                messageFetch.pipe(messageHash).pipe(messageStream);
                                messageFetch.once('error', onFetchError);
                            };

                            messageStream.write(messageHeaders);
                            messageStream.once('resume', fetchMessage);
                            messageHash.once('hash', data => {
                                delivery.sentBodyHash = data.hash;
                                delivery.sentBodySize = data.bytes;
                                delivery.md5Match = delivery.sourceMd5 ? delivery.sourceMd5 === data.hash : true;
                            });

                            log.verbose(
                                this.logName,
                                'id=%s %s.%s SENDING [%s] (from=%s to=%s size=%s)',
                                delivery.sessionId,
                                delivery.id,
                                delivery.seq,
                                connection.id,
                                delivery.envelope.from,
                                delivery.envelope.to,
                                messageSize
                            );

                            let send = next => {
                                // Do the actual delivery
                                if (!connection.http) {
                                    // normal SMTP delivery
                                    connection.send(
                                        {
                                            from: delivery.envelope.from,
                                            to: [].concat(delivery.envelope.to || []) //,
                                            //size: messageSize
                                        },
                                        messageStream,
                                        next
                                    );
                                } else {
                                    // no bounces for HTTP uploads
                                    delivery.skipBounce = true;
                                    fetchMessage();

                                    let chunk;
                                    let chunks = [];
                                    let chunklen = false;
                                    let returned = false;
                                    messageStream.on('readable', () => {
                                        while ((chunk = messageStream.read()) !== null) {
                                            chunks.push(chunk);
                                            chunklen += chunk.length;
                                        }
                                    });

                                    messageStream.once('error', err => {
                                        if (returned) {
                                            return;
                                        }
                                        returned = true;
                                        next(err);
                                    });

                                    messageStream.once('end', () => {
                                        if (returned) {
                                            return;
                                        }
                                        returned = true;

                                        let messageContent = Buffer.concat(chunks, chunklen);

                                        let subject = delivery.headers.getFirst('subject');
                                        try {
                                            subject = libmime.decodeWords(subject);
                                        } catch (E) {
                                            // ignore
                                        }
                                        subject = subject.replace(/[\x00-\x1F]+/g, '_').trim(); //eslint-disable-line no-control-regex

                                        let headerValues = {
                                            from: addressTools.parseAddressList(delivery.headers, 'from', true).map(addressNameDecoder).shift() || false,
                                            to: addressTools.parseAddressList(delivery.headers, 'to', true).map(addressNameDecoder),
                                            cc: addressTools.parseAddressList(delivery.headers, 'cc', true).map(addressNameDecoder),
                                            bcc: addressTools.parseAddressList(delivery.headers, 'bcc', true).map(addressNameDecoder),
                                            reply_to:
                                                addressTools.parseAddressList(delivery.headers, 'reply-to', true).map(addressNameDecoder).shift() || false,
                                            sender: addressTools.parseAddressList(delivery.headers, 'sender', true).map(addressNameDecoder).shift() || false,

                                            in_reply_to: delivery.headers.getFirst('In-Reply-To'),
                                            references: delivery.headers.getFirst('References'),
                                            date: delivery.headers.getFirst('Date'),
                                            message_id: delivery.headers.getFirst('Message-ID'),
                                            subject
                                        };

                                        // HTTP delivery
                                        let formData = {
                                            id: delivery.id + '.' + delivery.seq,
                                            from: delivery.from,
                                            to: delivery.recipient
                                        };

                                        Object.keys(headerValues).forEach(key => {
                                            if (
                                                !headerValues[key] ||
                                                ((typeof headerValues[key] === 'string' || Array.isArray(headerValues[key])) && !headerValues[key].length)
                                            ) {
                                                return false;
                                            }
                                            formData['headers[' + key + ']'] = JSON.stringify(headerValues[key]);
                                        });

                                        formData['mail_to_http[from]'] = delivery.from;
                                        formData['mail_to_http[rcpt]'] = delivery.recipient;
                                        formData['mail_to_http[real_length]'] = messageContent.length;
                                        formData['mail_to_http[body]'] =
                                            messageContent.length <= 500 * 1024 ? messageContent : messageContent.slice(0, 500 * 1024);

                                        formData.message = {
                                            value: messageContent,
                                            options: {
                                                filename: delivery.id + '.eml',
                                                contentType: 'message/rfc822'
                                            }
                                        };

                                        postFormData(connection.targetUrl, formData, {
                                            'User-Agent': `${config.uploads.userAgent}/${packageData.version}`
                                        })
                                            .then(({ statusCode, body }) => {
                                                if (statusCode > 299 || statusCode < 200) {
                                                    let err = new Error(statusCode + ' Upload failed. Received ' + (body ? body.length : 0) + ' B response');

                                                    err.protocol = 'http';
                                                    err.httpUrl = connection.targetUrl;
                                                    err.httpResponse = statusCode;
                                                    err.responseCode = statusCode || 550;
                                                    return next(err);
                                                }

                                                next(null, {
                                                    accepted: [].concat(delivery.envelope.to || []),
                                                    rejected: [],
                                                    protocol: 'http',
                                                    httpUrl: connection.targetUrl,
                                                    httpResponse: statusCode,
                                                    response:
                                                        'Message uploaded. Received ' +
                                                        (body ? body.length : 0) +
                                                        ' B response with status code ' +
                                                        statusCode +
                                                        '.'
                                                });
                                            })
                                            .catch(err => {
                                                err.protocol = 'http';
                                                err.httpUrl = connection.targetUrl;
                                                err.httpResponse = '-';
                                                err.responseCode = 550;
                                                next(err);
                                            });
                                    });
                                }
                            };

                            // Do the actual delivery
                            send((err, info) => {
                                if (messageFetch && messageFetch.readable) {
                                    // the rest of the body is not going to be sent, so stop reading it from the database
                                    messageFetch.abort().catch(err => {
                                        log.verbose(
                                            this.logName,
                                            'id=%s %s.%s UNCLOSED [%s] Failed to abort message fetch error=%s',
                                            delivery.sessionId,
                                            delivery.id,
                                            delivery.seq,
                                            connection.id,
                                            err.message
                                        );
                                    });
                                    log.verbose(
                                        this.logName,
                                        'id=%s %s.%s UNCLOSED [%s] Message fetch aborted',
                                        delivery.sessionId,
                                        delivery.id,
                                        delivery.seq,
                                        connection.id
                                    );
                                }

                                if (!err && info && connectionDone) {
                                    // message seems to be sent but connection is already ended

                                    log.error(
                                        this.logName,
                                        'id=%s %s.%s UNEXPECTED [%s] message delivery: %s',
                                        delivery.sessionId,
                                        delivery.id,
                                        delivery.seq,
                                        connection.id,
                                        JSON.stringify(info)
                                    );
                                    emitGelf({
                                        short_message: `${gelfCode('DELIVERY_UNEXPECTED_STATE')} Delivery completed after connection ended`,
                                        _logger: this.logName,
                                        _session_id: delivery.sessionId,
                                        _delivery_id: delivery.id,
                                        _delivery_seq: delivery.seq,
                                        _connection_id: connection.id,
                                        _info: JSON.stringify(info)
                                    });
                                }

                                // LMTP mode has errors in response
                                if (delivery.useLMTP && !err && info && info.rejected && info.rejected.length) {
                                    err = new Error(info.response);
                                }

                                // ignore any future events regarding this connection
                                connectionDone = true;

                                // count the reusage
                                connection.usageCount = (Number(connection.usageCount || 0) || 0) + 1;

                                let connCacheConfig = this.zone.connectionCache || { ttl: 5, reuseCount: 100 };
                                let connCacheTTL = connCacheConfig.ttl || 5;
                                let connCacheMaxReuse = connCacheConfig.reuseCount || 100;

                                if (!err && delivery.connectionKey && connection.usageCount < connCacheMaxReuse) {
                                    // keep connection alive max 5 seconds or new delivery is found
                                    this.connectionPool.add(delivery.connectionKey, connection, connCacheTTL);
                                } else {
                                    // Connection reused to many times. Kill it.
                                    this.connectionPool.killConnection(err, connection);
                                }

                                let messageStats = messageStream.stats();

                                if (err) {
                                    messageStream = null;
                                    messageFetch = null;
                                    err.messageStats = messageStats;
                                    return handleError(delivery, connection, err);
                                }

                                let envelopeFrom = (delivery.envelope && delivery.envelope.from) || delivery.from;
                                let envelopeRecipient = (delivery.envelope && delivery.envelope.to) || delivery.recipient;

                                log.info(
                                    this.logName,
                                    'id=%s %s.%s ACCEPTED from=%s to=%s src=%s mx=%s message-id=%s (%s)',
                                    delivery.sessionId,
                                    delivery.id,
                                    delivery.seq,
                                    (delivery.from || '') + (delivery.from !== envelopeFrom ? '[' + envelopeFrom + ']' : '') || '<>',
                                    envelopeRecipient || '',
                                    delivery.localAddress || (connection && connection.options.localAddress) || '',
                                    (connection && connection.options.servername + '[' + connection.options.host + ']') || delivery.domain || '',
                                    delivery.headers.getFirst('Message-ID'),
                                    bounces.formatSMTPResponse(info.response)
                                );

                                plugins.handler.remotelog(delivery.id, delivery.seq, 'ACCEPTED', {
                                    zone: this.zone.name,
                                    from: delivery.from,
                                    returnPath: (delivery.envelope && delivery.envelope.from) || delivery.from,
                                    to: (delivery.envelope && delivery.envelope.to) || delivery.recipient,
                                    mx: connection.options.servername || delivery.domain,
                                    port: connection.options.port,
                                    host: connection.options.host,
                                    ip: connection.options.localAddress,
                                    response: bounces.formatSMTPResponse(info.response).substr(0, 312),
                                    size: messageStats.size,
                                    timer: messageStats.time,
                                    start: messageStats.start,
                                    messageId: delivery.messageId || delivery.id,

                                    ...getConnectionTlsLogData(connection),

                                    protocol: info.protocol || (!delivery.useLMTP ? 'smtp' : 'lmtp'),
                                    httpUrl: info.httpUrl,
                                    httpResponse: info.httpResponse
                                });

                                delivery.status = {
                                    delivered: true,
                                    ip: connection.options.localAddress,
                                    mx: connection.options.servername || delivery.domain,
                                    response: bounces.formatSMTPResponse(info.response)
                                };

                                this.releaseDelivery(delivery, (err, released) => {
                                    if (err) {
                                        log.error(
                                            this.logName,
                                            'id=%s %s.%s Can not get message acknowledged. %s',
                                            delivery.sessionId,
                                            delivery.id,
                                            delivery.seq,
                                            err.message
                                        );
                                        emitGelf({
                                            short_message: `${gelfCode('DELIVERY_ACK_FAILED')} Failed to acknowledge delivered message`,
                                            full_message: err && err.stack ? err.stack : undefined,
                                            _logger: this.logName,
                                            _session_id: delivery.sessionId,
                                            _delivery_id: delivery.id,
                                            _delivery_seq: delivery.seq,
                                            _error: err.message
                                        });

                                        this.closing = true;
                                        this.emit('error', err);
                                        return continueSending();
                                    }

                                    if (!released) {
                                        log.info(
                                            this.logName,
                                            'id=%s %s.%s NOTFOUND Failed to release delivery',
                                            delivery.sessionId,
                                            delivery.id,
                                            delivery.seq
                                        );
                                    }

                                    plugins.handler.runHooks('sender:delivered', [delivery, info], err => {
                                        if (err) {
                                            log.error(
                                                this.logName,
                                                'id=%s %s.%s Failed to process sender:delivered hook. %s',
                                                delivery.sessionId,
                                                delivery.id,
                                                delivery.seq,
                                                err.message
                                            );
                                            emitGelf({
                                                short_message: `${gelfCode('SENDER_DELIVERED_HOOK_FAILED')} sender:delivered hook failed`,
                                                _stack: err && err.stack ? err.stack : undefined,
                                                _logger: this.logName,
                                                _session_id: delivery.sessionId,
                                                _delivery_id: delivery.id,
                                                _delivery_seq: delivery.seq,
                                                _failure_msg: err.message
                                            });
                                        }

                                        return setImmediate(() => continueSending());
                                    });
                                });
                            });
                        });
                    });
                });
            });
        });
    }

    handleResponseError(delivery, connection, err, callback) {
        let bounce;

        // Normalize once so the guard below classifies the same string bounces.check() does.
        // formatSMTPResponse strips a leading CRLF/space ahead of the code, so testing the raw
        // response would miss a code the classifier still sees and defer a hard 5xx forever.
        let smtpResponse = bounces.formatSMTPResponse(err.response || err.message);

        if (err.protocol === 'http') {
            // mail2http failures
            bounce = {
                action: err.httpResponse >= 400 && err.httpResponse < 500 ? 'reject' : 'defer',
                category: 'http',
                message: err.response || err.message,
                code: err.httpResponse,
                status: false
            };
        } else if (['dns', 'network', 'policy'].includes(err.category)) {
            // preset categories from mx-connect etc. _onError() depends on this list: it leaves
            // permanent connect failures uncategorized so they reach bounces.check() below
            bounce = {
                action: err.temporary || err.action === 'defer' ? 'defer' : 'reject',
                category: err.category,
                message: err.response || err.message,
                status: false
            };
        } else if (!err.responseCode && !/^\d{3}\b/.test(smtpResponse)) {
            // timeouts, node network errors etc.
            bounce = {
                action: 'defer',
                category: 'network',
                message: err.response || err.message,
                status: false
            };
        } else {
            bounce = bounces.check(err.response || err.message, err.category);
        }

        bounce.action = err.action || bounce.action;

        let deferredCount = (delivery._deferred && delivery._deferred.count) || 0;
        let smtpLog = (connection && connection.logtrail) || err.logtrail;

        let envelopeFrom = (delivery.envelope && delivery.envelope.from) || delivery.from;
        let envelopeRecipient = (delivery.envelope && delivery.envelope.to) || delivery.recipient;

        bounce.action = this.blacklistAction(bounce, envelopeFrom);

        // a plugin may have set a retry schedule for this delivery, an unusable one is ignored
        const deferTimes = toIntegerList(delivery.deferTimes, false) || this.zone.deferTimes || getDeferTimes();

        if (bounce.action !== 'reject' && deferredCount < deferTimes.length) {
            const ttl = deferTimes[deferredCount];
            log.info(
                this.logName,
                'id=%s %s.%s DEFERRED[%s] from=%s to=%s src=%s mx=%s message-id=%s (%s)',
                delivery.sessionId,
                delivery.id,
                delivery.seq,
                bounce.category,
                (delivery.from || '') + (delivery.from !== envelopeFrom ? '[' + envelopeFrom + ']' : '') || '<>',
                envelopeRecipient || '',
                this.getSourceAddress(delivery, connection) || '',
                (connection && connection.options.servername + '[' + connection.options.host + ']') || delivery.domain || '',
                delivery.headers.getFirst('Message-ID'),
                smtpResponse
            );

            plugins.handler.remotelog(delivery.id, delivery.seq, 'DEFERRED', {
                category: bounce.category,
                defcount: deferredCount + 1,
                nextattempt: Date.now() + ttl,
                zone: this.zone.name,
                from: delivery.from,
                returnPath: (delivery.envelope && delivery.envelope.from) || delivery.from,
                to: (delivery.envelope && delivery.envelope.to) || delivery.recipient,
                mx: (connection && connection.options.servername) || delivery.domain,
                port: this.getRemotePort(delivery, connection),
                host: connection && connection.options.host,
                ip: this.getSourceAddress(delivery, connection),
                response: smtpResponse.substr(0, 312),
                size: err.messageStats && err.messageStats.size,
                timer: err.messageStats && err.messageStats.time,
                start: err.messageStats && err.messageStats.start,
                messageId: delivery.messageId || delivery.id,

                ...getConnectionTlsLogData(connection),

                protocol: err.protocol || (!delivery.useLMTP ? 'smtp' : 'lmtp'),
                httpUrl: err.httpUrl,
                httpResponse: err.httpResponse
            });

            return this.deferDelivery(delivery, ttl, smtpLog, smtpResponse, bounce, (err, deferred) => {
                if (err) {
                    log.error(this.logName, 'id=%s %s.%s %s', delivery.sessionId, delivery.id, delivery.seq, err.message);
                    emitGelf({
                        short_message: `${gelfCode('DELIVERY_DEFER_FAILED')} Failed to defer delivery`,
                        full_message: err && err.stack ? err.stack : undefined,
                        _logger: this.logName,
                        _session_id: delivery.sessionId,
                        _delivery_id: delivery.id,
                        _delivery_seq: delivery.seq,
                        _error: err.message
                    });

                    this.closing = true;
                    this.emit('error', err);
                    return callback();
                }
                if (!deferred) {
                    log.info(this.logName, 'id=%s %s.%s NOTFOUND Failed to defer delivery', delivery.sessionId, delivery.id, delivery.seq);
                }
                return callback();
            });
        } else {
            log.info(
                this.logName,
                'id=%s %s.%s REJECTED[%s] from=%s to=%s src=%s mx=%s message-id=%s (%s)',
                delivery.sessionId,
                delivery.id,
                delivery.seq,
                bounce.category,
                (delivery.from || '') + (delivery.from !== envelopeFrom ? '[' + envelopeFrom + ']' : '') || '<>',
                envelopeRecipient,
                this.getSourceAddress(delivery, connection) || '',
                (connection && connection.options.servername + '[' + connection.options.host + ']') || delivery.domain || '',
                delivery.headers.getFirst('Message-ID'),
                smtpResponse
            );

            plugins.handler.remotelog(delivery.id, delivery.seq, 'REJECTED', {
                category: bounce.category,
                zone: this.zone.name,
                from: delivery.from,
                returnPath: (delivery.envelope && delivery.envelope.from) || delivery.from,
                to: (delivery.envelope && delivery.envelope.to) || delivery.recipient,
                mx: (connection && connection.options.servername) || delivery.domain,
                port: this.getRemotePort(delivery, connection),
                host: connection && connection.options.host,
                ip: this.getSourceAddress(delivery, connection),
                response: smtpResponse.substr(0, 312),
                size: err.messageStats && err.messageStats.size,
                timer: err.messageStats && err.messageStats.time,
                start: err.messageStats && err.messageStats.start,
                messageId: delivery.messageId || delivery.id,

                ...getConnectionTlsLogData(connection),

                protocol: err.protocol || (!delivery.useLMTP ? 'smtp' : 'lmtp'),
                httpUrl: err.httpUrl,
                httpResponse: err.httpResponse
            });

            delivery.status = {
                delivered: false,
                mx: (connection && connection.options.servername) || delivery.domain,
                response: smtpResponse
            };

            // Queueing the bounce can take a while, so it does not block fetching the
            // next delivery. It is still counted as an active operation, a graceful
            // shutdown waits until the bounce has been queued before exiting.
            this.activeSendOperations++;
            setImmediate(() =>
                this.bounceAndRelease(delivery, bounce, smtpResponse, () => {
                    this.activeSendOperations--;
                    this._checkClosed();
                })
            );
            return callback();
        }
    }

    // A failed delivery leaves the queue only once its bounce is queued
    bounceAndRelease(delivery, bounce, smtpResponse, callback) {
        let fail = (err, code, message) => {
            log.error(this.logName, 'id=%s %s.%s %s', delivery.sessionId, delivery.id, delivery.seq, err.message);
            emitGelf({
                short_message: `${gelfCode(code)} ${message}`,
                full_message: err && err.stack ? err.stack : undefined,
                _logger: this.logName,
                _session_id: delivery.sessionId,
                _delivery_id: delivery.id,
                _delivery_seq: delivery.seq,
                _error: err.message
            });
            this.closing = true;
            this.emit('error', err);
            return callback();
        };

        let release = () =>
            this.releaseDelivery(delivery, (err, released) => {
                if (err) {
                    return fail(err, 'DELIVERY_RELEASE_FAILED', 'Failed to release delivery');
                }
                if (!released) {
                    log.info(this.logName, 'id=%s %s.%s NOTFOUND Failed to release delivery', delivery.sessionId, delivery.id, delivery.seq);
                }
                return callback();
            });

        if (delivery._bounce && delivery._bounce.dsn) {
            // the DSN was queued on an earlier try and only a later queue:bounce hook failed, so
            // running the hooks again would send another DSN
            log.info(this.logName, 'id=%s %s.%s DSN already queued as %s, releasing', delivery.sessionId, delivery.id, delivery.seq, delivery._bounce.dsn);
            return release();
        }

        this.sendBounceMessage(delivery, bounce, smtpResponse, (err, queued) => {
            if (err && bounces.bounceRetryExpired(delivery._bounce, config.queue.bounceRetryTime)) {
                bounces.logBounceDropped(this.logName, delivery, delivery._bounce, err);
                return release();
            }

            if (err) {
                // the delivery keeps its _bounce marker, its next pickup retries only the bounce
                return this.deferDelivery(delivery, BOUNCE_RETRY_TTL, false, smtpResponse, bounce, err => {
                    if (err) {
                        return fail(err, 'DELIVERY_DEFER_FAILED', 'Failed to defer delivery');
                    }
                    return callback();
                });
            }

            if (queued === false) {
                log.info(this.logName, 'id=%s %s.%s NOTFOUND Failed to bounce delivery', delivery.sessionId, delivery.id, delivery.seq);
                return callback();
            }

            release();
        });
    }

    // zoneAddress is set only when IPv6 is ignored, so it is the only address a connection could use. It is
    // only the source of a failure this delivery tried to connect for, not of a cached failure, a DNS error
    // or a plugin rejection
    getSourceAddress(delivery, connection) {
        let address = delivery.localAddress || (connection && connection.options.localAddress);
        if (address || !delivery.connectAttempted) {
            return address;
        }
        return delivery.zoneAddress && delivery.zoneAddress.address;
    }

    // a connection that could not be opened has no port of its own, it was tried on the delivery or zone port
    getRemotePort(delivery, connection) {
        if (connection) {
            return connection.options.port;
        }
        if (!delivery.http) {
            return delivery.mxPort || this.zone.port || 25;
        }
    }

    // A blacklist response follows its rule (defer), it is about the sending address and not the
    // message. Only a bounce message that hits one is given up at once.
    blacklistAction(bounce, envelopeFrom) {
        if (bounce.category === 'blacklist' && !envelopeFrom) {
            return 'reject';
        }
        return bounce.action;
    }

    // The MTA-STS handler for a connection, none when the route does not lead to the recipient
    // domain's own MX hosts
    getMtaStsOptions(delivery, relayHost) {
        return delivery.skipSTS || relayHost ? { enabled: false } : this.mtaStsHandler;
    }

    getConnectionWithCache(delivery, callback) {
        if (delivery.http) {
            if (!delivery.targetUrl) {
                let err = new Error('No target URL defined for HTTP message');
                err.responseCode = 550;
                return callback(err);
            }

            return callback(null, {
                id: crypto.randomBytes(8).toString('base64').replace(/\W/g, ''),
                http: true,
                targetUrl: delivery.targetUrl,
                options: {
                    address: delivery.zoneAddress && delivery.zoneAddress.address,
                    name: delivery.zoneAddress && delivery.zoneAddress.name
                }
            });
        }

        this.getConnection(delivery, callback);
    }

    getConnection(delivery, done) {
        let callbackReturned = false;

        let callback = (...args) => {
            if (callbackReturned) {
                return;
            }
            callbackReturned = true;

            if (args[0] && typeof args[0] === 'object') {
                return done(...args);
            }

            plugins.handler.runHooks('sender:connection', [delivery, args[1]], () => done(...args));
        };

        let mxLastError = false;
        // the last failure of any kind, reported instead of the error that stops at MAX_MX_ADDRESSES
        let lastFailure = false;
        let triedAddresses = new Set();
        let ignoreMXHosts = [];
        let sessionErrors = [];
        // the local address asked for per remote address, so the backoff key does not depend on what the socket got
        let localAddresses = new Map();
        let reducedClientHelloHosts = new Set();
        // MX addresses where STARTTLS failed, so the retry goes in plaintext. Kept per address: one
        // MX failing STARTTLS must not downgrade a backup MX that supports it
        let plaintextHosts = new Set();

        let tryConnect = () => {
            delivery.mxPort = delivery.mxPort || this.zone.port || 25;

            let logtrail = [];
            let logger = (level, meta, ...args) => {
                logtrail.push({
                    time: Date.now(),
                    level,
                    tnx: meta.tnx,
                    message: util.format(...args)
                });
                if (delivery.logger) {
                    util.format(...args)
                        .split('\n')
                        .forEach(line => {
                            log.info(
                                'Sender/' + this.zone.name + '/' + process.pid,
                                'id=%s %s.%s SMTP %s: %s',
                                delivery.sessionId,
                                delivery.id,
                                delivery.seq,
                                level,
                                line
                            );
                        });
                }
            };

            log.info(this.logName, 'id=%s %s.%s CONNECTING domain=%s port=%s', delivery.sessionId, delivery.id, delivery.seq, delivery.domain, delivery.mxPort);
            plugins.handler.runHooks('sender:connecting', [delivery], () => false);

            let startTime = Date.now();

            // create the connection cache key
            let zoneAddress = this.getZoneAddress(delivery);
            delivery.connectionKey = delivery.connectionKey || [zoneAddress.address, this.zone.host || delivery.domain, delivery.mxPort].join(':');

            // check if there is a connection with this key
            if (this.connectionPool.has(delivery.connectionKey)) {
                // get already checked connection
                let conn = this.connectionPool.getConnection(delivery.connectionKey);
                if (conn) {
                    log.info(
                        this.logName,
                        'id=%s %s.%s CONNREUSE [%s] count=%s mx=%s mta=%s',
                        delivery.sessionId,
                        delivery.id,
                        delivery.seq,
                        conn.connection.id,
                        conn.connection.usageCount,
                        conn.connection.options.servername || conn.connection.options.host,
                        zoneAddress.address
                    );
                    return callback(null, conn.connection);
                }
            }

            // Resolve MX hosts for delivery domain and try to get a TCP connection to it
            // The method tries all possible MX hosts in the exchange priority order (max 20 IP addresses per call,
            // MAX_MX_ADDRESSES across the calls of this delivery attempt)
            let mxOptions = {
                target: delivery.domain,
                port: delivery.mxPort,
                dnsOptions: ipTools.getMxConnectDnsOptions(delivery.dnsOptions),
                ignoreMXHosts,
                mxLastError
            };

            let relayHost = false;
            if (delivery.mx) {
                mxOptions.mx = [].concat(delivery.mx);
            } else if (this.zone.host) {
                // MTA-STS applies to the MX hosts of the recipient domain, and this zone connects to
                // its own relay instead, which the domain's policy does not name
                relayHost = true;
                let mx = {
                    priority: 0,
                    exchange: this.zone.host,
                    A: [],
                    AAAA: []
                };
                if (net.isIPv4(this.zone.host)) {
                    mx.A.push(this.zone.host);
                } else if (net.isIPv6(this.zone.host)) {
                    mx.AAAA.push(this.zone.host);
                }
                mxOptions.mx = [mx];
            }

            if (delivery.zoneAddressIPv4) {
                mxOptions.localAddressIPv4 = delivery.zoneAddressIPv4.address;
                mxOptions.localHostnameIPv4 = delivery.zoneAddressIPv4.name;
            }

            if (delivery.zoneAddressIPv6) {
                mxOptions.localAddressIPv6 = delivery.zoneAddressIPv6.address;
                mxOptions.localHostnameIPv6 = delivery.zoneAddressIPv6.name;
            }

            if (delivery.zoneAddress) {
                mxOptions.localAddress = delivery.zoneAddress.address;
                mxOptions.localHostname = delivery.zoneAddress.name;
            }

            mxOptions.connectHook = (opts, connOpts, cb) => {
                localAddresses.set(connOpts.host, opts.localAddress);
                this.getBackoff(opts.localAddress, connOpts.host, connOpts.port, cached => {
                    if (cached) {
                        let err = new Error(cached.error);
                        for (let key of ['response', 'responseCode', 'category', 'temporary', 'code']) {
                            if (cached[key] !== undefined && cached[key] !== null) {
                                err[key] = cached[key];
                            }
                        }
                        err.skip = true;
                        log.info(
                            this.logName,
                            'id=%s %s.%s SKIPMX %s:%s src=%s backed off after an earlier failure. %s',
                            delivery.sessionId,
                            delivery.id,
                            delivery.seq,
                            connOpts.host,
                            connOpts.port,
                            opts.localAddress,
                            err.message
                        );
                        sessionErrors.push({ err, category: err.category, temporary: err.temporary });
                        // a failover calls mx-connect again, which must not look the host up again
                        ignoreMXHosts.push(connOpts.host);
                        return cb(err);
                    }

                    // a skipped address is not counted, it was not tried
                    if (!triedAddresses.has(connOpts.host) && triedAddresses.size >= MAX_MX_ADDRESSES) {
                        // a hook error stops mx-connect without trying the remaining hosts
                        let err = new Error(`Tried ${MAX_MX_ADDRESSES} MX addresses of ${delivery.domain}`);
                        err.mxLimitReached = true;
                        return cb(err);
                    }
                    triedAddresses.add(connOpts.host);
                    plugins.handler.runHooks('sender:connect', [delivery, connOpts], err => {
                        if (!err) {
                            delivery.connectAttempted = true;
                        }
                        cb(err);
                    });
                });
            };

            mxOptions.connectError = (err, opts, connOpts) => {
                lastFailure = err;
                if (err.category === 'network') {
                    this.setBackoff(this.backoffKey(false, connOpts.host, connOpts.port), err, BACKOFF_CONNECT);
                }
                log.error(
                    this.logName,
                    'id=%s %s.%s CONNFAIL domain=%s local=%s[%s] remote=%s:%s error=%s',
                    delivery.sessionId,
                    delivery.id,
                    delivery.seq,
                    opts.domain,
                    connOpts.localHostname,
                    connOpts.localAddress,
                    connOpts.host,
                    connOpts.port,
                    err.message
                );
                emitGelf({
                    short_message: `${gelfCode('MX_CONNECT_ERROR')} MX connection error`,
                    _stack: err && err.stack ? err.stack : undefined,
                    _logger: this.logName,
                    _session_id: delivery.sessionId,
                    _delivery_id: delivery.id,
                    _delivery_seq: delivery.seq,
                    _domain: opts.domain,
                    _local_hostname: connOpts.localHostname,
                    _local_address: connOpts.localAddress,
                    _remote_host: connOpts.host,
                    _remote_port: connOpts.port,
                    _failure_msg: err.message
                });
            };

            mxOptions.mtaSts = this.getMtaStsOptions(delivery, relayHost);

            mxConnect(mxOptions, (err, mx) => {
                if (err && err.mxLimitReached) {
                    log.info(this.logName, 'id=%s %s.%s %s, giving up for now', delivery.sessionId, delivery.id, delivery.seq, err.message);
                    err = lastFailure || err;
                }

                // mx-connect returns the first error of a call, which can be a skip of an earlier host
                // when a later one failed live
                if (err && err.skip && lastFailure) {
                    err = lastFailure;
                }

                if (err && sessionErrors.length) {
                    err = this.pickSessionError(sessionErrors, err);
                }

                if (err) {
                    // could not connect to MX
                    let remoteHost = delivery.domain;
                    let remotePort = delivery.mxPort || this.zone.port || 25;

                    log.error(
                        this.logName,
                        'id=%s %s.%s ERRCONNECT domain=%s remote=%s:%s error=%s',
                        delivery.sessionId,
                        delivery.id,
                        delivery.seq,
                        delivery.domain,
                        remoteHost || '-',
                        remotePort,
                        err.message
                    );
                    emitGelf({
                        short_message: `${gelfCode('MX_CONNECT_FAILED')} Could not connect to MX`,
                        _stack: err && err.stack ? err.stack : undefined,
                        _logger: this.logName,
                        _session_id: delivery.sessionId,
                        _delivery_id: delivery.id,
                        _delivery_seq: delivery.seq,
                        _domain: delivery.domain,
                        _remote_host: remoteHost,
                        _remote_port: remotePort,
                        _failure_msg: err.message
                    });
                    return callback(err);
                }

                let enforceTLS = (mx.policyMatch && mx.policyMatch.mode === 'enforce') || false;
                let ignoreTLS = !enforceTLS && (!!this.zone.ignoreTLS || plaintextHosts.has(mx.host));

                delivery.localAddress = mx.localAddress;
                delivery.localHostname = mx.localHostname;
                delivery.localPort = mx.localPort;

                log.info(
                    this.logName,
                    'id=%s %s.%s CONNECTED domain=%s mx=%s[%s] src=%s[%s]',
                    delivery.sessionId,
                    delivery.id,
                    delivery.seq,
                    delivery.domain,
                    mx.hostname,
                    mx.host,
                    delivery.localHostname,
                    delivery.localAddress
                );

                delivery.mxHostname = mx.hostname || mx.host;
                let reducedClientHello = reducedClientHelloHosts.has(delivery.mxHostname);

                let options = {
                    servername: mx.hostname,
                    host: mx.host,
                    port: delivery.mxPort,

                    // Use an existing TCP connection instead of creating a new connection
                    connection: mx.socket,

                    localAddress: delivery.localAddress,
                    name: delivery.localHostname,

                    lmtp: !!delivery.useLMTP,

                    ignoreTLS,
                    opportunisticTLS: !enforceTLS,

                    secure: 'mxSecure' in delivery ? !!delivery.mxSecure : !!this.zone.secure,

                    authMethod: this.zone.authMethod,

                    connectionTimeout: 5 * 60 * 1000,
                    greetingTimeout: 2 * 60 * 1000,

                    tls: tlsRetry.getTlsOptions(mx.hostname, enforceTLS, reducedClientHello),

                    transactionLog: true,
                    logger: nodemailerLogger.create(logger),
                    debug: 'debug' in this.zone ? this.zone.debug : config.log.queue
                };

                let connection = new SMTPConnection(options);
                connection.logtrail = logtrail;
                let remoteHost = options.servername || options.host;
                let remotePort = options.port;

                let connId = connection.id;
                let returned = false;

                let _onError = err => {
                    connection.connected = false;
                    err.mxHost = err.mxHost || remoteHost;
                    err.mxPort = err.mxPort || remotePort;
                    if (returned) {
                        return;
                    }
                    returned = true;

                    if (/disconnected\s+before\s+secure\s+TLS\s+connection\s+was\s+established/i.test(err.message) || err.cert) {
                        if (enforceTLS) {
                            // policy violation
                            err.response = `Policy error: ${POLICY_RESPONSE}${err.reason ? `. ${err.reason}` : ''}`;
                            err.category = 'policy';
                            err.temporary = false;
                        } else {
                            // try to reconnect without TLS
                            err.code = 'ETLS';
                        }
                    }

                    err.response = err.response || `Network error: Error connecting to ${mx.host}. ${err.message}`;
                    err.logtrail = logtrail;

                    if (typeof err.temporary !== 'boolean') {
                        // An absent reply code (socket errors, timeouts) must stay deferrable, so test
                        // for >= 500 rather than negating a 4xx test — undefined >= 500 is false.
                        err.temporary = !(err.responseCode >= 500);
                    }

                    if (err.temporary) {
                        // Keep transient failures away from bounces.txt: its 4xx rules answer for a
                        // response to an envelope, where "452 over quota" is a final verdict. At
                        // connect time it is not one, and RFC 5321 wants these retried.
                        err.category = err.category || 'network';
                    }
                    // Permanent failures get no preset category on purpose — that is what routes them
                    // to bounces.txt in handleResponseError() instead of the dns/network/policy branch.
                    // Those rules end in "^5\d\d,reject,other" so an unrecognized 5xx still rejects,
                    // while the specific rules above it apply, including the blacklist ones that
                    // rotate the source IP for a domain.

                    let tlsAttempted = tlsRetry.isTlsAttempted(connection, options.secure);

                    if (tlsRetry.shouldRetryWithReducedClientHello(tlsAttempted, reducedClientHello, err)) {
                        log.info(
                            this.logName,
                            'id=%s %s.%s ERRCONNECT [%s] Failed to connect to %s[%s] using %s, retrying once with a reduced TLS ClientHello. %s',
                            delivery.sessionId,
                            delivery.id,
                            delivery.seq,
                            connId,
                            mx.hostname,
                            mx.host,
                            options.secure ? 'SSL/TLS' : 'STARTTLS',
                            err.message
                        );
                        plugins.handler.runHooks('sender:tlserror', [delivery, options, err], () => false);
                        reducedClientHelloHosts.add(delivery.mxHostname);
                        return tryConnect();
                    }

                    if (tlsRetry.shouldRetryWithoutTls(ignoreTLS, enforceTLS, options.secure, err)) {
                        // STARTTLS failed, try again, this time without encryption
                        log.info(
                            this.logName,
                            'id=%s %s.%s ERRCONNECT [%s] Failed to connect to %s[%s] using STARTTLS, proceeding with plaintext. %s',
                            delivery.sessionId,
                            delivery.id,
                            delivery.seq,
                            connId,
                            mx.hostname,
                            mx.host,
                            err.message
                        );
                        plugins.handler.runHooks('sender:tlserror', [delivery, options, err], () => false);
                        plaintextHosts.add(mx.host);

                        // Retry connecting to destination host. This time TLS would be disabled
                        return tryConnect();
                    }

                    if (err.category !== 'policy') {
                        // no session with this MX, retry to some other MX
                        log.info(
                            this.logName,
                            'id=%s %s.%s ERRCONNECT [%s] No session with %s[%s], trying the next MX. %s',
                            delivery.sessionId,
                            delivery.id,
                            delivery.seq,
                            connId,
                            mx.hostname,
                            mx.host,
                            err.message
                        );
                        // mx-connect rewrites the category of the error it returns once no MX is left
                        sessionErrors.push({ err, category: err.category, temporary: err.temporary });
                        let bounce = err.responseCode && bounces.check(err.response || err.message);
                        let aboutSender = !!bounce && SENDER_ADDRESS_CATEGORIES.includes(bounce.category);
                        this.setBackoff(this.backoffKey(aboutSender && localAddresses.get(mx.host), mx.host, mx.port), err, BACKOFF_SESSION);
                        ignoreMXHosts.push(mx.host);
                        mxLastError = lastFailure = err;
                        return tryConnect();
                    }

                    log.error(
                        this.logName,
                        'id=%s %s.%s ERRCONNECT [%s] Unexpected MX error. dst=%s:%s src=%s error="%s"',
                        delivery.sessionId,
                        delivery.id,
                        delivery.seq,
                        connId,
                        remoteHost,
                        remotePort,
                        delivery.localAddress,
                        err.message
                    );
                    emitGelf({
                        short_message: `${gelfCode('MX_UNEXPECTED_ERROR')} Unexpected MX error`,
                        _stack: err && err.stack ? err.stack : undefined,
                        _logger: this.logName,
                        _session_id: delivery.sessionId,
                        _delivery_id: delivery.id,
                        _delivery_seq: delivery.seq,
                        _connection_id: connId,
                        _local_address: delivery.localAddress,
                        _remote_host: remoteHost,
                        _remote_port: remotePort,
                        _failure_msg: err.message
                    });
                    return callback(err);
                };

                connection.once('error', err => {
                    log.error(
                        this.logName,
                        'id=%s %s.%s SMTPERR [%s] dst=%s:%s src=%s error="%s"',
                        delivery.sessionId,
                        delivery.id,
                        delivery.seq,
                        connId,
                        remoteHost,
                        remotePort,
                        delivery.localAddress,
                        err.message
                    );
                    emitGelf({
                        short_message: `${gelfCode('SMTP_SOCKET_ERROR')} SMTP socket error`,
                        _stack: err && err.stack ? err.stack : undefined,
                        _logger: this.logName,
                        _session_id: delivery.sessionId,
                        _delivery_id: delivery.id,
                        _delivery_seq: delivery.seq,
                        _connection_id: connId,
                        _local_address: delivery.localAddress,
                        _remote_host: remoteHost,
                        _remote_port: remotePort,
                        _failure_msg: err.message
                    });
                    _onError(err);
                });

                connection.once('end', () => {
                    log.info(
                        this.logName,
                        'id=%s %s.%s SMTPCLOSE [%s] Closed prematurely src=%s response="%s" connected=%ss.',
                        delivery.sessionId,
                        delivery.id,
                        delivery.seq,
                        connId,
                        delivery.localAddress,
                        connection.lastServerResponse || '',
                        (Date.now() - startTime) / 1000
                    );
                    connection.connected = false;
                    if (returned) {
                        return;
                    }
                    setTimeout(() => {
                        if (returned) {
                            return;
                        }
                        // still have not returned, this means we have an unexpected connection close
                        let err = new Error('Unexpected socket close');
                        if (tlsRetry.isTlsAttempted(connection)) {
                            err.code = 'ETLS';
                        }
                        _onError(err);
                    }, 1000).unref();
                });

                log.verbose(
                    this.logName,
                    'id=%s %s.%s INITIALIZING [%s] (mx=%s src=%s)',
                    delivery.sessionId,
                    delivery.id,
                    delivery.seq,
                    connId,
                    options.host,
                    delivery.localAddress
                );

                connection.connect(err => {
                    if (err) {
                        // a close before the greeting is reported here, not as an 'error' event
                        return _onError(err);
                    }

                    log.verbose(
                        this.logName,
                        'id=%s %s.%s INITIALIZED [%s] (mx=%s src=%s)',
                        delivery.sessionId,
                        delivery.id,
                        delivery.seq,
                        connId,
                        options.host,
                        delivery.localAddress
                    );

                    if (returned) {
                        return connection.close();
                    }

                    this.clearBackoff(localAddresses.get(mx.host), mx.host, mx.port);

                    if (enforceTLS && !connection.secure) {
                        returned = true;
                        connection.close();
                        let err = new Error('TLS is required');
                        err.response = `Policy error: ${POLICY_RESPONSE}`;
                        err.category = 'policy';
                        return callback(err);
                    }

                    plugins.handler.runHooks('sender:connected', [delivery, connection, options, !!connection.secure], () => false);

                    let auth = next => {
                        let authData = delivery.mxAuth || this.zone.auth;
                        if (authData) {
                            return connection.login(authData, next);
                        }
                        next();
                    };

                    auth(err => {
                        if (returned) {
                            return;
                        }
                        returned = true;
                        if (err) {
                            connection.close();
                            return callback(err, connection);
                        }
                        connection.connected = true;
                        return callback(null, connection);
                    });
                });
            });
        };
        tryConnect();
    }

    // A refusal about the sending address is kept for the pair of local and remote address, anything else for the remote address
    backoffKey(localAddress, host, port) {
        return localAddress ? [this.zone.name, 'mx-local', localAddress, host, port].join(':') : [this.zone.name, 'mx', host, port].join(':');
    }

    getBackoff(localAddress, host, port, callback) {
        let keys = [this.backoffKey(localAddress, host, port), this.backoffKey(false, host, port)];
        let next = () => {
            if (!keys.length) {
                return callback(false);
            }
            this.sendCommand({ cmd: 'GETCACHE', key: keys.shift() }, (err, cached) => {
                if (!err && cached && cached.error) {
                    return callback(cached);
                }
                next();
            });
        };
        next();
    }

    setBackoff(key, err, ttl) {
        this.sendCommand(
            {
                cmd: 'SETCACHE',
                key,
                value: {
                    error: err.message,
                    response: err.response,
                    responseCode: err.responseCode,
                    category: err.category,
                    temporary: err.temporary,
                    code: err.code
                },
                ttl
            },
            () => false
        );
    }

    clearBackoff(localAddress, host, port) {
        for (let key of [this.backoffKey(localAddress, host, port), this.backoffKey(false, host, port)]) {
            this.sendCommand({ cmd: 'CLEARCACHE', key }, () => false);
        }
    }

    /**
     * Picks the error to report once no MX gave a session: the first reply the bounce rules put
     * in a category about the sending address, otherwise a temporary failure if any MX failed
     * temporarily, otherwise the last failure.
     */
    pickSessionError(sessionErrors, lastErr) {
        for (let entry of sessionErrors) {
            entry.err.category = entry.category;
            entry.err.temporary = entry.temporary;
        }

        for (let { err } of sessionErrors) {
            if (!err.responseCode) {
                continue;
            }
            let bounce = bounces.check(err.response || err.message);
            if (SENDER_ADDRESS_CATEGORIES.includes(bounce.category)) {
                if (err.temporary) {
                    // a 4xx at connect time is retried whatever the rule says for an envelope
                    err.action = 'defer';
                }
                // classified by handleResponseError()
                delete err.category;
                return err;
            }
        }

        // lastErr is the last session failure, or a later MX that could not be reached at all
        if (lastErr.temporary || !sessionErrors.some(entry => entry.err === lastErr)) {
            return lastErr;
        }

        // every MX refused the session: one that might accept the message later is a reason to
        // retry, whichever order the MX hosts answered in
        let temporary = sessionErrors.filter(entry => entry.temporary).pop();
        return temporary ? temporary.err : lastErr;
    }

    releaseDelivery(delivery, callback) {
        this.sendCommand(
            {
                cmd: 'RELEASE',
                id: delivery.id,
                domain: delivery.domain,
                to: delivery.recipient,
                seq: delivery.seq,
                status: delivery.status,
                address: delivery.localAddress || (delivery.zoneAddress && delivery.zoneAddress.address),
                _lock: delivery._lock
            },
            (err, updated) => {
                if (err) {
                    return callback(err);
                }
                callback(null, updated);
            }
        );
    }

    // best guess before connecting: zoneAddress is set only when IPv6 is ignored, otherwise mx-connect picks from both.
    // Without an IPv6 pool address the IPv6 entry is the '::' placeholder named after the machine, not an address
    // anything is sent from, so the IPv4 entry is used then
    getZoneAddress(delivery) {
        if (this.zone.preferIPv6 && delivery.zoneAddressIPv6 && delivery.zoneAddressIPv6.address !== '::') {
            return delivery.zoneAddressIPv6;
        }
        return delivery.zoneAddress || delivery.zoneAddressIPv4;
    }

    deferDelivery(delivery, ttl, smtpLog, smtpResponse, bounce, callback) {
        this.sendCommand(
            {
                cmd: 'DEFER',
                id: delivery.id,
                seq: delivery.seq,
                _lock: delivery._lock,
                ttl,
                response: smtpResponse,
                address: delivery.localAddress || (delivery.zoneAddress && delivery.zoneAddress.address),
                name: delivery.localHostname || (this.getZoneAddress(delivery) || {}).name,
                returnPathDomain: delivery.account && delivery.account.returnPathDomain,
                category: bounce.category,
                updates: delivery.updates,
                log: smtpLog
            },
            (err, updated) => {
                if (err) {
                    return callback(err);
                }
                callback(null, updated);
            }
        );
    }

    signMessage(delivery) {
        if (!delivery.dkim) {
            return;
        }
        []
            .concat(delivery.dkim.keys || [])
            .reverse()
            .forEach(key => {
                let dkimHeader;
                dkimHeader = dkimSign.sign(delivery.headers, delivery.dkim.hashAlgo, delivery.dkim.bodyHash, key);
                if (dkimHeader) {
                    delivery.headers.addFormatted('dkim-signature', dkimHeader);
                }
            });
    }

    sendBounceMessage(delivery, bounce, smtpResponse, callback) {
        if (!bounces.canSendBounce(delivery, { logName: this.logName })) {
            return callback();
        }

        this.sendCommand(
            {
                cmd: 'BOUNCE',
                id: delivery.id,
                sessionId: delivery.sessionId,

                zone: this.zone.name,
                interface: delivery.interface,
                from: delivery.from,
                to: delivery.recipient,
                seq: delivery.seq,
                headers: delivery.headers.getList(),

                address: delivery.localAddress || (delivery.zoneAddress && delivery.zoneAddress.address),
                name: delivery.localHostname || (this.getZoneAddress(delivery) || {}).name,
                returnPathDomain: delivery.account && delivery.account.returnPathDomain,
                mxHostname: delivery.mxHostname,

                returnPath: delivery.from,
                category: bounce.category,
                time: Date.now(),
                arrivalDate: delivery.created,
                response: smtpResponse,

                fbl: delivery.fbl,
                marked: !!delivery._bounce
            },
            (err, queued) => {
                if (err) {
                    log.error(this.logName, 'id=%s %s.%s %s', delivery.sessionId, delivery.id, delivery.seq, err.message);
                    emitGelf({
                        short_message: `${gelfCode('BOUNCE_SEND_FAILED')} Failed to enqueue bounce message`,
                        _stack: err && err.stack ? err.stack : undefined,
                        _logger: this.logName,
                        _session_id: delivery.sessionId,
                        _delivery_id: delivery.id,
                        _delivery_seq: delivery.seq,
                        _failure_msg: err.message
                    });
                    return callback(err);
                }
                callback(null, queued);
            }
        );
    }
}

function addressNameDecoder(addr) {
    if (addr.name) {
        try {
            addr.name = libmime.decodeWords(addr.name);
        } catch (E) {
            // ignore
        }
        addr.name = addr.name.replace(/[\x00-\x1F]+/g, '_').trim(); //eslint-disable-line no-control-regex
    }
    if (Array.isArray(addr.group)) {
        addr.group = addr.group.map(addressNameDecoder);
    }
    return addr;
}

// read once when the sender process starts
Sender.emptyQueuePollInterval = EMPTY_QUEUE_POLL_INTERVAL;

module.exports = Sender;
