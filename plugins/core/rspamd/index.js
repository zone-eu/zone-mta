'use strict';

const os = require('os');
const zlib = require('zlib');
const sendingZone = require('../../../lib/sending-zone');
const { toInteger, toBoolean } = require('../../../lib/config-values');
const { scan, ping, zstdAvailable } = require('./rspamd-client');
const { applyReply } = require('./milter');
const intakeBuffer = require('./intake-buffer');

// The verdict is stored with the message and travels in the queue frame next to its headers
const VERDICT_BUDGET = 512 * 1024;

// as Rspamd's own milter answers (src/libserver/milter_internal.h)
const RESPONSES = {
    reject: { code: 554, status: '5.7.1', message: 'Spam message rejected' },
    tempfail: { code: 451, status: '4.7.1', message: 'Try again later' },
    failedScan: { code: 451, status: '4.3.0', message: 'Try again later' },
    noRoom: { code: 452, status: '4.3.1', message: 'Insufficient system storage' },
    noRoomAtConnect: { code: 421, status: '4.3.1', message: 'Insufficient system storage, try again later' },
    tmpWriteFailed: { code: 451, status: '4.3.0', message: 'Try again later' }
};

const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

const isString = value => typeof value === 'string';
const isNumber = value => typeof value === 'number' && Number.isFinite(value);
const optional = check => value => value === undefined || check(value);
const listOf = check => value => Array.isArray(value) && value.every(check);
const oneOrListOf = check => value => check(value) || listOf(check)(value);
const objectOf = check => value => isPlainObject(value) && Object.values(value).every(check);
const shaped = fields => value => isPlainObject(value) && Object.keys(fields).every(key => fields[key](value[key]));

// every field of the reply that is read, with the type Rspamd sends it in
const REPLY_FIELDS = {
    score: optional(isNumber),
    subject: optional(isString),
    passthrough_module: optional(isString),
    messages: optional(shaped({ smtp_message: optional(isString) })),
    symbols: optional(objectOf(shaped({ name: isString, score: isNumber }))),
    'dkim-signature': optional(oneOrListOf(isString)),
    milter: optional(
        shaped({
            // a plain string in a list is not what Rspamd's milter takes, but its meaning is clear
            add_headers: optional(
                objectOf(oneOrListOf(value => isString(value) || shaped({ value: isString, order: optional(isNumber), index: optional(isNumber) })(value)))
            ),
            remove_headers: optional(objectOf(oneOrListOf(Number.isInteger))),
            change_from: optional(isString),
            add_rcpt: optional(listOf(isString)),
            del_rcpt: optional(listOf(isString))
        })
    )
};

// why the reply cannot be acted on, nothing when it can
function replyError(reply) {
    if (!isString(reply.action) || !reply.action) {
        return 'Rspamd reply has no action';
    }
    let malformed = Object.keys(REPLY_FIELDS).filter(key => !REPLY_FIELDS[key](reply[key]));
    if (malformed.length) {
        return 'Rspamd reply has malformed ' + malformed.join(', ');
    }
    return null;
}

// objects merge, anything else (arrays included) replaces
function mergeSettings(target, source) {
    for (let [key, value] of Object.entries(source)) {
        if (isPlainObject(value) && isPlainObject(target[key])) {
            target[key] = mergeSettings(Object.assign({}, target[key]), value);
        } else {
            target[key] = isPlainObject(value) ? mergeSettings({}, value) : value;
        }
    }
    return target;
}

/**
 * Settings for one login: `settings`, then `domain` keys from the parent domain down (each
 * matches the domain and its subdomains), then `@domain` (that domain only), then the login.
 */
function settingsFor(settings, byUser, user) {
    let result = mergeSettings({}, settings);
    let login = typeof user === 'string' ? user.trim().toLowerCase() : '';
    if (!login) {
        return result;
    }

    let at = login.lastIndexOf('@');
    let domain = at >= 0 ? login.slice(at + 1) : '';
    let keys = [];
    if (domain) {
        let labels = domain.split('.');
        for (let i = labels.length - 1; i >= 0; i--) {
            keys.push(labels.slice(i).join('.'));
        }
        keys.push('@' + domain);
    }
    keys.push(login);

    for (let key of keys) {
        if (isPlainObject(byUser[key])) {
            mergeSettings(result, byUser[key]);
        }
    }
    return result;
}

// `NAME=score`, the strongest first, as many as fit the budget
function trimVerdict(reply) {
    let symbols = isPlainObject(reply.symbols) ? Object.values(reply.symbols) : [];
    let tests = symbols
        .filter(symbol => symbol && typeof symbol.name === 'string')
        .map(symbol => ({ name: symbol.name, score: Number(symbol.score) || 0 }))
        .sort((a, b) => Math.abs(b.score) - Math.abs(a.score));

    let verdict = {
        default: {
            action: typeof reply.action === 'string' ? reply.action : 'unknown',
            score: Number(reply.score) || 0
        },
        tests: []
    };
    // the module that forced the action, set only when the score did not decide it
    if (isString(reply.passthrough_module) && reply.passthrough_module) {
        verdict.default.forced = reply.passthrough_module;
    }

    let size = Buffer.byteLength(JSON.stringify(verdict));
    let dropped = 0;
    for (let test of tests) {
        let entry = test.name + '=' + test.score;
        // the entry, its quotes and a comma
        let entrySize = Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (size + entrySize > VERDICT_BUDGET) {
            dropped = tests.length - verdict.tests.length;
            break;
        }
        verdict.tests.push(entry);
        size += entrySize;
    }

    return { verdict, dropped };
}

// The verdict as messageInfo keys, for the QUEUED, NOQUEUE and DROP log entries. Prefixed, as
// messageInfo is shared and a remotelog entry drops a key it already has, such as action
function verdictInfo(verdict) {
    let info = { spamResult: verdict.default.action, spamScore: verdict.default.score.toFixed(2), spamTests: verdict.tests.join(',') };
    if (verdict.default.forced) {
        info.spamForced = verdict.default.forced;
    }
    return info;
}

// messageInfo for a refusal in the analyzer, where mail-drop has not built its own yet
function refusalInfo(envelope, verdict, spamResultErr) {
    let data = Object.assign(
        {
            from: envelope.from || '<>',
            to: [].concat(envelope.to).join(',')
        },
        verdict ? verdictInfo(verdict) : { spamResultErr }
    );
    return {
        keys: () => Object.assign({}, data),
        format: () =>
            Object.keys(data)
                .map(key => key + '=' + (/\s/.test(data[key]) ? JSON.stringify(data[key]) : data[key]))
                .join(' ')
    };
}

function esmtpArgs(args) {
    if (!isPlainObject(args)) {
        return null;
    }
    let result = {};
    for (let [key, value] of Object.entries(args)) {
        // a keyword without a value is `true` in smtp-server, Rspamd takes strings only
        result[key] = value === true ? '' : String(value);
    }
    return Object.keys(result).length ? result : null;
}

module.exports.title = 'Rspamd Spam Check';
module.exports.init = function (app, done) {
    let config = app.config;
    let timeout = config.timeout || {};
    let readiness = config.readiness || {};
    let context = app.manager && app.manager.context;

    let url = config.url || 'http://localhost:11333/checkv3';
    let connection = {
        socket: config.socket || undefined,
        tcpKeepAlive: toBoolean(config.tcpKeepAlive, true),
        verifyCertificate: toBoolean(config.verifyCertificate, true)
    };
    let interfaces = [].concat(config.interfaces || []);
    let timeouts = {
        connect: toInteger(timeout.connect, 3000),
        ssl: toInteger(timeout.ssl, 3000),
        write: toInteger(timeout.write, 30000),
        read: toInteger(timeout.read, 60000),
        total: toInteger(timeout.total, 100000)
    };
    let deferFailedScan = toBoolean(config.deferFailedScan, true);
    let mtaName = config.mtaName || os.hostname();
    let userAgent = config.userAgent || 'zone-mta';
    let settingsId = typeof config.settingsId === 'string' ? config.settingsId.trim() : '';
    let settings = isPlainObject(config.settings) ? config.settings : {};
    let settingsByUser = {};
    for (let [key, value] of Object.entries(isPlainObject(config.settingsByUser) ? config.settingsByUser : {})) {
        settingsByUser[key.trim().toLowerCase()] = value;
    }
    let routeOnlyHeaders = new Set([].concat(config.routeOnlyHeaders || []).map(name => String(name).toLowerCase().trim()));

    let responses = {};
    for (let key of Object.keys(RESPONSES)) {
        let custom = isPlainObject(config.responses) && isPlainObject(config.responses[key]) ? config.responses[key] : {};
        responses[key] = Object.assign({}, RESPONSES[key], custom);
    }

    let zstdConfig = isPlainObject(config.zstd) ? config.zstd : {};
    let zstd = toBoolean(zstdConfig.enabled, true);
    if (zstd && !zstdAvailable) {
        app.logger.warn('Rspamd', 'zstd is not available in this Node.js version, messages are sent uncompressed');
        zstd = false;
    }
    let zstdLevel = toInteger(zstdConfig.level, 3);

    let buffer = intakeBuffer.configure(config.buffer);

    // per envelope, never stored with the message
    let smtpArgs = new WeakMap();
    let verdicts = new WeakMap();

    let scanned = envelope => interfaces.includes('*') || interfaces.includes(envelope.interface);

    let responseText = (key, message) => {
        let response = responses[key];
        return `${response.code} ${response.status} ${message || response.message}`;
    };

    let metadata = envelope => {
        let data = {
            from: envelope.from || '<>',
            rcpt: [].concat(envelope.to || []),
            queue_id: envelope.id,
            log_tag: envelope.id,
            mta: { name: mtaName }
        };

        if (envelope.origin) {
            data.ip = envelope.origin;
        }
        if (envelope.transhost) {
            data.helo = envelope.transhost;
        }
        // smtp-server stores "[ip]" when the PTR lookup finds no name
        if (envelope.originhost && envelope.originhost.charAt(0) !== '[') {
            data.hostname = envelope.originhost;
        }
        if (envelope.user) {
            data.user = envelope.user;
        }
        if (envelope.tls && envelope.tls.name) {
            data.tls = { cipher: envelope.tls.name, version: envelope.tls.version };
        }

        let args = smtpArgs.get(envelope);
        if (args && args.mail) {
            data.mail_esmtp_args = args.mail;
        }
        if (args && args.rcpt.some(Boolean)) {
            data.rcpt_esmtp_args = args.rcpt.map(entry => entry || {});
        }

        if (settingsId) {
            data.settings_id = settingsId;
        }
        let taskSettings = settingsFor(settings, settingsByUser, envelope.user);
        if (Object.keys(taskSettings).length) {
            data.settings = taskSettings;
        }
        return data;
    };

    // what the reply asks for: nothing (accept), a refusal or a drop
    let decide = reply => {
        let error = replyError(reply);
        if (error) {
            return { failed: error };
        }
        let action = reply.action;
        let smtpMessage = reply.messages ? reply.messages.smtp_message : null;
        if (action === 'discard') {
            return { accept: true, drop: true };
        }
        if (action === 'reject') {
            return { refuse: responseText('reject', smtpMessage), reason: 'reject' };
        }
        if (action === 'soft reject') {
            return { refuse: responseText('tempfail', smtpMessage), reason: 'soft reject' };
        }
        // custom actions included
        return { accept: true };
    };

    let logReply = (envelope, verdict) => {
        let score = verdict.default.score.toFixed(2);
        let tests = verdict.tests.join(', ');
        let forced = verdict.default.forced;
        app.logger.info(
            'Rspamd',
            '%s RESULTS score=%s action="%s"%s [%s]',
            envelope.id,
            score,
            verdict.default.action,
            forced ? ' forced=' + forced : '',
            tests
        );
        let entry = { score, result: verdict.default.action, tests };
        if (forced) {
            entry.forced = forced;
        }
        app.remotelog(envelope.id, false, 'SPAMCHECK', entry);
    };

    // A refusal without a verdict says why, in err.spamResultErr and in its NOQUEUE entry:
    // 'scan failed', 'buffer full' or 'buffer failed'
    let refuseUnscanned = (envelope, spamResultErr, response) => {
        let err = app.reject(envelope, 'spam', refusalInfo(envelope, null, spamResultErr), responseText(response));
        err.spamResultErr = spamResultErr;
        return err;
    };

    let logFailure = (envelope, err) => {
        app.logger.error('Rspamd', '%s SKIPPED "%s" (from=%s to=%s)', envelope.id, err.message, envelope.from, [].concat(envelope.to || []).join(','));
        app.remotelog(envelope.id, false, 'SPAMCHECK', { result: 'failed' });
    };

    /**
     * Reads the reply of a finished scan into a refusal, or into nothing when the message goes on.
     * The verdict is set on the envelope for whatever the outcome; the changes the reply asks for
     * are kept for message:queue.
     */
    let settle = (envelope, err, reply) => {
        let decision = err ? { failed: err.message } : decide(reply);
        if (decision.failed) {
            logFailure(envelope, err || new Error(decision.failed));
            return deferFailedScan ? refuseUnscanned(envelope, 'scan failed', 'failedScan') : null;
        }
        let { verdict, dropped } = trimVerdict(reply);
        logReply(envelope, verdict);
        envelope.spam = verdict;
        verdicts.set(envelope, { reply, verdict, dropped, drop: !!decision.drop });
        if (decision.refuse) {
            return app.reject(envelope, 'spam', refusalInfo(envelope, verdict), decision.refuse);
        }
        return null;
    };

    let refuseOnce = source => {
        let refused = false;
        return err => {
            if (refused) {
                return;
            }
            refused = true;
            source.emit('error', err);
            // the rest of the message has no reader now
            source.resume();
        };
    };

    // A client gone mid-DATA never ends `source`: smtp-server only unpipes it. A normal end of
    // DATA unpipes too, but ends the writable side first.
    let onClientGone = (source, cancel) => {
        let gone = () => {
            if (!source.writableEnded || !source.readableEnded) {
                cancel();
            }
        };
        source.once('unpipe', () => {
            if (!source.writableEnded) {
                cancel();
            }
        });
        source.once('close', gone);
    };

    let bufferedScan = (envelope, source, destination) => {
        let collected = new intakeBuffer.IntakeBuffer();
        let collector = zstd ? zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: zstdLevel } }) : null;
        let refuse = refuseOnce(source);
        let request = null;
        let cancelled = false;

        // The buffer is released only once nothing reads it: a temp file descriptor closed under a
        // pending read can already belong to another file or socket.
        let readers = new Set();
        let releasing = false;
        let read = () => {
            let reader = collected.createReadStream();
            readers.add(reader);
            let idle = () => {
                if (readers.delete(reader) && releasing && !readers.size) {
                    collected.release();
                }
            };
            reader.once('end', idle);
            reader.once('close', idle);
            return reader;
        };
        let release = () => {
            releasing = true;
            if (!readers.size) {
                return collected.release();
            }
            readers.forEach(reader => reader.destroy());
        };

        let cancel = () => {
            if (cancelled) {
                return;
            }
            cancelled = true;
            if (request) {
                request.abort();
            }
            release();
        };
        onClientGone(source, cancel);
        source.once('error', cancel);

        let failed = false;
        collected.on('error', err => {
            if (failed) {
                return;
            }
            failed = true;
            release();
            source.unpipe();
            if (collector) {
                collector.destroy();
            }
            if (!cancelled) {
                refuse(
                    err.responseCode === 451 ? refuseUnscanned(envelope, 'buffer failed', 'tmpWriteFailed') : refuseUnscanned(envelope, 'buffer full', 'noRoom')
                );
            }
        });

        let finish = (err, reply) => {
            if (cancelled) {
                return;
            }
            let refusal = settle(envelope, err, reply);
            if (refusal) {
                release();
                return refuse(refusal);
            }

            let reader = read();
            let output = zstd ? reader.pipe(zlib.createZstdDecompress()) : reader;
            output.once('error', err => {
                release();
                refuse(err);
            });
            output.once('end', release);
            // the queue side failed or went away before the message was through
            destination.once('close', () => {
                output.destroy();
                release();
            });
            output.pipe(destination);
        };

        // a request that failed to connect is sent once more; one that broke after that is not
        let send = retried => {
            // each attempt writes only to its own request
            let attempt = scan({
                url,
                metadata: metadata(envelope),
                timeouts,
                connection,
                userAgent,
                zstd,
                compress: false,
                size: collected.size
            });
            request = attempt;

            let reader = read();
            reader.on('data', chunk => {
                reader.pause();
                attempt.write(chunk, () => reader.resume());
            });
            reader.once('end', () => attempt.end());
            reader.once('error', err => attempt.abort(err));

            attempt.result.then(
                reply => finish(null, reply),
                err => {
                    reader.destroy();
                    if (!retried && err.connectFailed && !cancelled && !collected.released) {
                        app.logger.info('Rspamd', '%s RETRY %s', envelope.id, err.message);
                        return send(true);
                    }
                    finish(err);
                }
            );
        };

        collected.once('finish', () => {
            if (cancelled || collected.released) {
                return;
            }
            send(false);
        });

        if (collector) {
            collector.once('error', err => collected.destroy(err));
            source.pipe(collector).pipe(collected);
        } else {
            source.pipe(collected);
        }
    };

    let streamedScan = (envelope, source, destination) => {
        let refuse = refuseOnce(source);
        let request = scan({ url, metadata: metadata(envelope), timeouts, connection, userAgent, zstd, zstdLevel, compress: zstd });
        let ended = false;
        let finished = false;
        let outcome = null;

        let cancel = () => {
            if (!finished) {
                finished = true;
                request.abort();
            }
        };
        onClientGone(source, cancel);
        // the message failed elsewhere, so no verdict is wanted
        source.once('error', cancel);

        let onData = chunk => {
            let waiting = 2;
            let next = () => {
                if (--waiting === 0) {
                    source.resume();
                }
            };
            source.pause();
            request.write(chunk, next);
            if (destination.write(chunk)) {
                next();
            } else {
                destination.once('drain', next);
            }
        };
        source.on('data', onData);

        // The store waits for the verdict: the end of destination accepts the message. A failed
        // scan that defers is answered at once, the rest of the message is not worth reading.
        let finish = () => {
            if (finished || !outcome || (!ended && !(outcome.err && deferFailedScan))) {
                return;
            }
            finished = true;
            let refusal = settle(envelope, outcome.err, outcome.reply);
            if (refusal) {
                source.removeListener('data', onData);
                return refuse(refusal);
            }
            destination.end();
        };

        request.result.then(
            reply => {
                outcome = { reply };
                finish();
            },
            err => {
                outcome = { err };
                finish();
            }
        );

        source.once('end', () => {
            ended = true;
            request.end();
            finish();
        });
    };

    app.addHook('smtp:connect', (session, next) => {
        if (!buffer.enabled || !scanned({ interface: session.interface }) || intakeBuffer.hasRoom()) {
            return next();
        }
        let response = responses.noRoomAtConnect;
        let err = new Error(`${response.status} ${response.message}`);
        err.responseCode = response.code;
        err.spamResultErr = 'buffer full';
        next(err);
    });

    app.addHook('smtp:data', (envelope, session, next) => {
        let mailFrom = session.envelope && session.envelope.mailFrom;
        let rcptTo = (session.envelope && session.envelope.rcptTo) || [];
        smtpArgs.set(envelope, {
            mail: esmtpArgs(mailFrom && mailFrom.args),
            rcpt: rcptTo.map(rcpt => esmtpArgs(rcpt && rcpt.args))
        });
        next();
    });

    app.addAnalyzerHook((envelope, source, destination) => {
        if (!scanned(envelope)) {
            return source.pipe(destination);
        }
        if (buffer.enabled) {
            return bufferedScan(envelope, source, destination);
        }
        return streamedScan(envelope, source, destination);
    });

    app.addHook('message:queue', (envelope, messageInfo, next) => {
        let result = verdicts.get(envelope);
        if (!result) {
            // not scanned, or let through unscanned by policy
            return next();
        }

        let { verdict, dropped } = result;
        Object.assign(messageInfo, verdictInfo(verdict));

        if (result.drop) {
            return next(app.drop(envelope, 'spam', messageInfo));
        }

        let milter = result.reply.milter || {};
        let added = !!milter.add_headers && Object.keys(milter.add_headers).length > 0;
        let routed = applyReply(envelope, result.reply, { routeOnlyHeaders });

        // a header Rspamd added, or gave for routing only, can pick the zone; added ones come last
        if (added) {
            let lines = envelope.headers
                .getList()
                .concat(routed.map(header => ({ key: header.key.toLowerCase().trim(), line: header.key + ': ' + header.value })));
            let zone = sendingZone.findByHeaders({ getList: () => lines });
            if (zone) {
                envelope.sendingZone = zone;
            }
        }

        if (dropped) {
            app.logger.warn('Rspamd', '%s %s symbols do not fit the %s byte verdict budget, not stored', envelope.id, dropped, VERDICT_BUDGET);
        }
        next();
    });

    if (buffer.enabled) {
        intakeBuffer.onRoomChange(room => app.setReady('rspamd-buffer', room, room ? null : 'no room for a message'));

        if (buffer.tmpDir.enabled) {
            try {
                if (context === 'main' && buffer.tmpDir.autoCleanUp) {
                    let removed = intakeBuffer.cleanUpTmpDir(Math.round(timeouts.total * 1.5));
                    if (removed) {
                        app.logger.info('Rspamd', 'Removed %s leftover intake files from %s', removed, buffer.tmpDir.path);
                    }
                }
                intakeBuffer.checkTmpDir();
            } catch (err) {
                // memory only from here; the process reports itself not ready
                app.logger.error('Rspamd', 'Intake buffer directory %s is not usable, keeping messages in memory only: %s', buffer.tmpDir.path, err.message);
                buffer.tmpDir.enabled = false;
                app.setReady('rspamd-tmpdir', false, err.message);
            }
        }
    }

    if (context === 'main' && deferFailedScan) {
        // a configured url is its own endpoint, never the socket scans go through
        let pingUrl = readiness.url || new URL('/ping', url).href;
        let pingConnection = readiness.url ? Object.assign({}, connection, { socket: undefined }) : connection;
        let interval = toInteger(readiness.interval, 1000);
        let pinging = false;
        let lastReady = null;
        let report = (ready, reason) => {
            if (ready !== lastReady) {
                lastReady = ready;
                app.setReady('rspamd', ready, reason || null);
            }
        };
        let timer = setInterval(() => {
            if (pinging) {
                return;
            }
            pinging = true;
            ping(pingUrl, timeouts, interval, pingConnection, userAgent)
                .then(
                    () => report(true),
                    err => report(false, err.message)
                )
                .finally(() => {
                    pinging = false;
                });
        }, interval);
        timer.unref();
    }

    done();
};

module.exports.trimVerdict = trimVerdict;
module.exports.settingsFor = settingsFor;
module.exports.VERDICT_BUDGET = VERDICT_BUDGET;
