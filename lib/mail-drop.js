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

    /**
     * Stores and queues a message
     *
     * With options.hold the deliveries are held until the caller has answered its client, and
     * the callback gets (null, response, handle): handle.release() once the answer is given,
     * handle.discard() instead when the client is gone. A hold that is never released expires.
     */
    add(envelope, source, callback, options) {
        let hold = !!(options && options.hold);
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

        // Discard the rest of the message once the splitter fails (e.g. too many MIME nodes). The listener stays, so a later error does not throw.
        splitter.on('error', err => {
            // tagged here, before the error travels down the stream chain to the store
            markLimitError(err);
            raw.unpipe(splitter);
            raw.resume();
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

                // Once push has run, deliveries may exist, and the message goes with them.
                const discard = done => {
                    if (!filesId) {
                        return handOver(done);
                    }
                    gridfsPending.stopPending(filesId);
                    this.queue.discardMessage(id, filesId, err => {
                        if (err) {
                            log.error('Queue/' + process.pid, 'id=%s %s failed to discard the message. %s', envelope.sessionId, id, err.message);
                        }
                        done();
                    });
                };

                if (err) {
                    if (source.readable) {
                        source.resume(); // let the original stream to end normally before displaying the error message
                    }
                    if (!/Error$/.test(err.name)) {
                        return callback(err);
                    }
                    if (err.responseCode) {
                        // the message was refused (eg. a MIME limit), the store itself is fine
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

                        let held = hold && !!filesId;

                        // push delivery data
                        this.queue.push(
                            id,
                            envelope,
                            (err, pushedId, holdUntil) => {
                                // Deliveries now own the message, so the upload is over. A marker left
                                // by a failed clear expires, and the collector only removes it.
                                if (!err && filesId && !held) {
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
                                    return discard(() => callback(err));
                                }

                                const queued = () => {
                                    log.info('Queue/' + process.pid, 'id=%s %s QUEUED (%s)', envelope.sessionId, id, messageInfo.format());
                                    plugins.handler.remotelog(id, false, 'QUEUED', keys);
                                };

                                if (!held) {
                                    queued();
                                    return setImmediate(() => callback(null, 'Message queued as ' + id));
                                }

                                // While the held marker exists the client has not been answered, and
                                // the collector would take the message apart, so it goes first.
                                this.queue.clearPending(filesId, pendingErr => {
                                    if (pendingErr) {
                                        log.error(
                                            'Queue/' + process.pid,
                                            'id=%s %s NOQUEUE marker "%s" (%s)',
                                            envelope.sessionId,
                                            id,
                                            pendingErr.message,
                                            messageInfo.format()
                                        );
                                        keys.error = pendingErr.message;
                                        plugins.handler.remotelog(id, false, 'NOQUEUE', keys);
                                        return discard(() => callback(pendingErr));
                                    }

                                    let handle = {
                                        release: () => {
                                            queued();
                                            this.queue.releaseMessage(id, holdUntil, err => {
                                                if (err) {
                                                    // the hold expires and the message goes out then
                                                    log.error(
                                                        'Queue/' + process.pid,
                                                        'id=%s %s failed to release, held until %s. %s',
                                                        envelope.sessionId,
                                                        id,
                                                        holdUntil.toISOString(),
                                                        err.message
                                                    );
                                                }
                                            });
                                        },
                                        discard: () => {
                                            log.info(
                                                'Queue/' + process.pid,
                                                'id=%s %s NOQUEUE client gone before the answer (%s)',
                                                envelope.sessionId,
                                                id,
                                                messageInfo.format()
                                            );
                                            keys.error = 'Client gone before the answer';
                                            plugins.handler.remotelog(id, false, 'NOQUEUE', keys);
                                            this.queue.discardMessage(id, filesId, err => {
                                                if (err) {
                                                    // a deleting marker left behind is finished by the collector, otherwise the hold expires
                                                    log.error(
                                                        'Queue/' + process.pid,
                                                        'id=%s %s failed to discard the message. %s',
                                                        envelope.sessionId,
                                                        id,
                                                        err.message
                                                    );
                                                }
                                            });
                                        }
                                    };
                                    return setImmediate(() => callback(null, 'Message queued as ' + id, handle));
                                });
                            },
                            filesId,
                            held
                        );
                    });
                });
            });
        });
    }
}

module.exports = MailDrop;
