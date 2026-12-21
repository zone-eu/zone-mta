'use strict';

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const MessageParser = require('./message-parser');
const PassThrough = require('stream').PassThrough;
const LineEnds = require('./line-ends');
const plugins = require('./plugins');
const mailsplit = require('@zone-eu/mailsplit');
const util = require('util');
const libmime = require('libmime');
const StreamHash = require('./stream-hash');
const { gelfCode, emitGelf } = require('./log-gelf');
const gridfsPending = require('./gridfs-pending');
const { toInteger } = require('./config-values');

let { BodyHashStream } = require('mailauth/lib/dkim/body');

const MAX_HEAD_SIZE = 2 * 1024 * 1024;
const DEFAULT_MAX_CHILD_NODES = 1000;

// A message that breaks a MIME structure limit (too many parts, a header too large) is never going
// to be accepted, so the client gets a permanent rejection with the reason instead of a retry
function markLimitError(err) {
    if (err && err.code === 'EMAXLEN' && !err.responseCode) {
        err.responseCode = 552;
    }
    return err;
}

// Processes a message stream and stores it to queue

class MailDrop {
    constructor(queue) {
        this.queue = queue;
    }

    add(envelope, source, callback) {
        if (!this.queue) {
            return setImmediate(() => callback(new Error('Queue not yet initialized')));
        }

        envelope = envelope || {};

        if (typeof source === 'string') {
            let messageBuf = Buffer.from(source);
            source = new PassThrough();
            source.once('error', err => callback(err));
            source.end(messageBuf);
        } else if (Buffer.isBuffer(source)) {
            let messageBuf = source;
            source = new PassThrough();
            source.once('error', err => callback(err));
            source.end(messageBuf);
        }

        let id = envelope.id;

        let messageInfo = {
            'message-id': '<>',
            from: envelope.from || '<>',
            to: [].concat(envelope.to || []).join(',') || '<>',
            src: envelope.origin,
            format() {
                let values = [];
                Object.keys(this).forEach(key => {
                    if (typeof this[key] === 'function' || typeof this[key] === 'undefined') {
                        return;
                    }
                    values.push(util.format('%s=%s', key, !/^"/.test(this[key]) && /\s/.test(this[key]) ? JSON.stringify(this[key]) : this[key]));
                });
                return values.join(' ');
            },
            keys() {
                let data = {};
                Object.keys(this).forEach(key => {
                    if (typeof this[key] === 'function' || typeof this[key] === 'undefined') {
                        return;
                    }
                    data[key] = this[key];
                });
                return data;
            }
        };

        let message = new MessageParser();
        message.onHeaders = (headers, next) => {
            envelope.headers = headers;

            headers
                .getDecoded('received')
                .reverse()
                .find(header => {
                    let match = (header.value || '').match(/\(Authenticated sender:\s*([^)]+)\)/i);
                    if (match) {
                        messageInfo.auth = match[1];
                        return true;
                    }
                });

            let subject = envelope.headers.getFirst('subject');
            try {
                subject = libmime.decodeWords(subject);
            } catch (E) {
                // ignore
            }
            subject = subject.replace(/[\x00-\x1F]+/g, '_').trim(); //eslint-disable-line no-control-regex
            if (subject.length > 128) {
                subject = subject.substr(0, 128) + '...[+' + (subject.length - 128) + 'B]';
            }
            messageInfo.subject = subject;

            plugins.handler.runHooks('message:headers', [envelope, messageInfo], err => {
                if (envelope.envelopeFromHeader) {
                    messageInfo.from = envelope.from || '<>';
                    messageInfo.to = [].concat(envelope.to || []).join(',') || '<>';
                }

                if (err) {
                    return setImmediate(() => next(err));
                }
                setImmediate(next);
            });
        };

        let raw = new mailsplit.ChunkedPassthrough();
        let splitter = new mailsplit.Splitter({
            ignoreEmbedded: true,
            maxHeadSize: MAX_HEAD_SIZE,
            maxChildNodes: toInteger(config.queue.maxChildNodes, DEFAULT_MAX_CHILD_NODES)
        });

        // Discard the rest of the message once the splitter fails (e.g. too many MIME nodes). The listener stays, so a later error does not throw.
        // Added before the rewrite hooks forward the error, so the store already gets it tagged.
        splitter.on('error', err => {
            markLimitError(err);
            raw.unpipe(splitter);
            raw.resume();
        });

        let streamer = new PassThrough({
            objectMode: true
        });

        envelope.dkim = envelope.dkim || {};
        envelope.dkim.hashAlgo = envelope.dkim.hashAlgo || config.dkim.hashAlgo || 'sha256';
        envelope.dkim.debug = envelope.dkim.hasOwnProperty('debug') ? envelope.dkim.debug : config.dkim.debug;

        let dkimStream = new BodyHashStream('relaxed/relaxed', envelope.dkim.hashAlgo);
        let messageHashStream;
        let streamError;
        dkimStream.once('error', err => {
            if (messageHashStream) {
                messageHashStream.emit('error', err);
            } else {
                // A disconnect can arrive while message:store hooks are still running.
                // Remember it now and avoid opening an upload after those hooks return.
                streamError = err;
            }
        });
        let lineEnds = new LineEnds();
        dkimStream.on('hash', bodyHash => {
            // store relaxed body hash for signing
            envelope.dkim.bodyHash = bodyHash;
            envelope.bodySize = dkimStream.byteLength;
            messageInfo.body = envelope.bodySize || 0;
        });

        plugins.handler.runAnalyzerHooks(envelope, source, raw);
        raw.pipe(splitter);
        plugins.handler.runRewriteHooks(envelope, splitter, streamer);
        plugins.handler.runStreamHooks(envelope, streamer, message);
        message.pipe(lineEnds).pipe(dkimStream);

        raw.once('error', err => {
            splitter.emit('error', err);
        });

        message.once('error', err => {
            dkimStream.emit('error', err);
        });

        plugins.handler.runHooks('message:store', [envelope, dkimStream], err => {
            err = streamError || err;
            if (err) {
                if (dkimStream.readable) {
                    dkimStream.resume(); // let the original stream to end normally before displaying the error message
                }
                return setImmediate(() => callback(err));
            }

            messageHashStream = new StreamHash({
                algo: 'md5'
            });

            dkimStream.pipe(messageHashStream);

            messageHashStream.on('hash', data => {
                envelope.sourceMd5 = data.hash;
                messageInfo.md5 = (data.hash || '?').substr(0, 12);
            });

            // store stream to db
            this.queue.store(id, messageHashStream, (err, storedId, filesId) => {
                // Removing is the master's job from here on, so this process stops beating for a
                // marker it has handed over. Left running, the beat stops only when it next finds
                // the marker gone - and if the master's own clear fails, not even then.
                const handOver = done => {
                    if (filesId) {
                        gridfsPending.stopPending(filesId);
                    }
                    return this.queue.removeMessage(id, done);
                };

                if (err) {
                    if (source.readable) {
                        source.resume(); // let the original stream to end normally before displaying the error message
                    }
                    // a plugin logs its own refusal, the size limit does not
                    if (!/Error$/.test(err.name) && err.code !== 'EMAXSIZE') {
                        return callback(err);
                    }
                    if (err.responseCode) {
                        // the message was refused (eg. a MIME or size limit), the store itself is fine
                        log.info('Queue/' + process.pid, 'id=%s %s NOQUEUE rejected "%s" (%s)', envelope.sessionId, id, err.message, messageInfo.format());
                    } else {
                        log.error('Queue/' + process.pid, 'id=%s %s NOQUEUE store "%s" (%s)', envelope.sessionId, id, err.message, messageInfo.format());
                        emitGelf({
                            short_message: `${gelfCode('QUEUE_STORE_FAILED')} Failed to store queued message`,
                            _stack: err && err.stack ? err.stack : undefined,
                            _logger: 'Queue/' + process.pid,
                            _session_id: envelope.sessionId,
                            _message_id: id,
                            _failure_msg: err.message,
                            _message_info: messageInfo.format()
                        });
                    }
                    let keys = messageInfo.keys();
                    ['interface', 'originhost', 'transhost', 'transtype', 'user'].forEach(key => {
                        if (envelope[key] && !(key in keys)) {
                            keys[key] = envelope[key];
                        }
                    });
                    keys.error = err.message;
                    if (err.responseCode) {
                        // a refusal, not a failure to store
                        keys.responseCode = err.responseCode;
                    }
                    plugins.handler.remotelog(id, false, 'NOQUEUE', keys);
                    return handOver(() => callback(err));
                }

                plugins.handler.runHooks('message:queue', [envelope, messageInfo], err => {
                    if (err) {
                        return setImmediate(() => handOver(() => callback(err)));
                    }

                    let headerFrom = envelope.headers
                        .getDecoded('from')
                        .reverse()
                        .map(entry => entry.value)
                        .join(' ');

                    // convert headers object to a serialized array
                    envelope.headers = envelope.headers ? envelope.headers.getList() : [];

                    // inject message headers to the stored stream
                    this.queue.setMeta(id, envelope, err => {
                        if (err) {
                            log.error('Queue/' + process.pid, 'id=%s %s NOQUEUE meta "%s" (%s)', envelope.sessionId, id, err.message, messageInfo.format());
                            emitGelf({
                                short_message: `${gelfCode('QUEUE_META_FAILED')} Failed to store queue metadata`,
                                _stack: err && err.stack ? err.stack : undefined,
                                _logger: 'Queue/' + process.pid,
                                _session_id: envelope.sessionId,
                                _message_id: id,
                                _failure_msg: err.message,
                                _message_info: messageInfo.format()
                            });
                            let keys = messageInfo.keys();
                            ['interface', 'originhost', 'transhost', 'transtype', 'user'].forEach(key => {
                                if (envelope[key] && !(key in keys)) {
                                    keys[key] = envelope[key];
                                }
                            });
                            keys.headerFrom = headerFrom;
                            keys.error = err.message;
                            plugins.handler.remotelog(id, false, 'NOQUEUE', keys);
                            return handOver(() => callback(err));
                        }

                        // push delivery data
                        this.queue.push(
                            id,
                            envelope,
                            err => {
                                // Deliveries now own the message, so the upload is over. A marker left
                                // by a failed clear expires, and the collector only removes it.
                                if (!err && filesId) {
                                    this.queue.clearPending(filesId, pendingErr => {
                                        if (pendingErr) {
                                            log.info(
                                                'Queue/' + process.pid,
                                                'id=%s %s failed to clear the upload marker. %s',
                                                envelope.sessionId,
                                                id,
                                                pendingErr.message
                                            );
                                        }
                                    });
                                }

                                let keys = messageInfo.keys();
                                ['interface', 'originhost', 'transhost', 'transtype', 'user'].forEach(key => {
                                    if (envelope[key] && !(key in keys)) {
                                        keys[key] = envelope[key];
                                    }
                                });
                                keys.headerFrom = headerFrom;
                                if (err) {
                                    if (err.name === 'IntakeTimeout') {
                                        // A refusal of the client, not a storage failure.
                                        log.info(
                                            'Queue/' + process.pid,
                                            'id=%s %s NOQUEUE push "%s" (%s)',
                                            envelope.sessionId,
                                            id,
                                            err.message,
                                            messageInfo.format()
                                        );
                                    } else {
                                        log.error(
                                            'Queue/' + process.pid,
                                            'id=%s %s NOQUEUE push "%s" (%s)',
                                            envelope.sessionId,
                                            id,
                                            err.message,
                                            messageInfo.format()
                                        );
                                        emitGelf({
                                            short_message: `${gelfCode('QUEUE_PUSH_FAILED')} Failed to push message to queue`,
                                            _stack: err && err.stack ? err.stack : undefined,
                                            _logger: 'Queue/' + process.pid,
                                            _session_id: envelope.sessionId,
                                            _message_id: id,
                                            _failure_msg: err.message,
                                            _message_info: messageInfo.format()
                                        });
                                    }
                                    keys.error = err.message;
                                    plugins.handler.remotelog(id, false, 'NOQUEUE', keys);
                                    return handOver(() => callback(err));
                                }

                                log.info('Queue/' + process.pid, 'id=%s %s QUEUED (%s)', envelope.sessionId, id, messageInfo.format());
                                plugins.handler.remotelog(id, false, 'QUEUED', keys);
                                return setImmediate(() => callback(null, 'Message queued as ' + id));
                            },
                            filesId
                        );
                    });
                });
            });
        });
    }
}

module.exports = MailDrop;
