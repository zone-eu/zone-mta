'use strict';

const SMTPServer = require('smtp-server').SMTPServer;
const log = require('npmlog');
const fs = require('fs');
const os = require('os');
const isemail = require('isemail');
const MailDrop = require('./mail-drop');
const plugins = require('./plugins');
const packageData = require('../package.json');
const addressTools = require('./address-tools');
const SizeLimiter = require('./size-limiter');
const RemoteQueue = require('./remote-queue');
const { gelfCode, emitGelf } = require('./log-gelf');
const { exitAfterFlush } = require('./process-exit');
const nodemailerLogger = require('./nodemailer-logger');

// Commands that may be echoed into the rejection log. smtp-server derives meta.command from the
// first token of the raw client input, so any token outside this set is unvalidated client data
// of arbitrary length and must not reach the log.
const LOGGED_SMTP_COMMANDS = new Set([
    'AUTH',
    'BDAT',
    'DATA',
    'EHLO',
    'ETRN',
    'EXPN',
    'HELO',
    'HELP',
    'KILL',
    'LHLO',
    'MAIL',
    'NOOP',
    'QUIT',
    'RCPT',
    'RSET',
    'SHELL',
    'STARTTLS',
    'VRFY',
    'WIZ',
    'XCLIENT',
    'XFORWARD'
]);

const NODEMAILER_LOG_LEVELS = {
    trace: 'silly',
    debug: 'silly',
    info: 'verbose',
    warn: 'warn',
    error: 'error',
    fatal: 'error'
};

// A closing server is a temporary condition: 421 tells the client to try again later
// (RFC 5321 section 3.8), without a code smtp-server would answer a permanent 550
function shutdownError() {
    let err = new Error('Server shutdown in progress');
    err.responseCode = 421;
    return err;
}

class SMTPInterface {
    constructor(smtpInterface, options, sendCommand) {
        this.interface = smtpInterface; // interface identifier
        this.name = options.name || this.interface; // application name
        this.logName = 'SMTP/' + smtpInterface + '/' + process.pid;
        this.options = options || {}; // configuration for this interface

        this.children = new Set();
        this.processes = this.options.processes || 1;
        this.selector = false;

        this.sendCommand = sendCommand;

        this.closing = false;
        this.sendCommand = sendCommand;

        this.maildrop = false;
        this.queue = false;
    }

    _createSMTPLogger() {
        let commands = new Map();

        let quote = value => JSON.stringify(value === undefined || value === null || value === false ? '' : value.toString());

        return nodemailerLogger.create((level, meta, ...args) => {
            meta = meta || {};

            let connectionId = meta.cid;

            if (connectionId !== undefined && connectionId !== null) {
                switch (meta.tnx) {
                    case 'command':
                        if (LOGGED_SMTP_COMMANDS.has(meta.command)) {
                            commands.set(connectionId, meta.command);
                        } else if (commands.get(connectionId) !== 'AUTH') {
                            // meta.command is the uppercased first token of whatever the client sent,
                            // so anything outside the known verbs is raw client input and must never
                            // be logged. An AUTH exchange is kept as the current command instead, as
                            // its continuation lines carry the base64 username and password.
                            commands.set(connectionId, '');
                        }
                        break;

                    case 'send': {
                        let response = (args[1] || '').toString();
                        let statusMatch = response.match(/^([0-9]{3})(?:[ -]|$)/);
                        let statusCode = statusMatch ? Number(statusMatch[1]) : false;

                        if (statusCode >= 400 && statusCode <= 599) {
                            log.info(
                                this.logName,
                                'SMTPRESPONSE id=%s user=%s command=%s response=%s',
                                connectionId,
                                quote(meta.user),
                                quote(commands.get(connectionId)),
                                quote(response)
                            );
                        }

                        if (statusCode !== 334 && statusCode !== 354) {
                            // 334 continues an AUTH exchange and 354 continues DATA, every other
                            // response completes the current command. Clearing it also keeps an idle
                            // timeout or shutdown response from being attributed to an old command.
                            commands.delete(connectionId);
                        }
                        break;
                    }

                    case 'close':
                        commands.delete(connectionId);
                        break;
                }
            }

            if (this.options.logger) {
                log[NODEMAILER_LOG_LEVELS[level] || 'verbose'](this.options.name, ...args);
            }
        });
    }

    setup(callback) {
        // Setup server

        let key;
        let ca;
        let cert;

        let getQueue = done => {
            if (!this.sendCommand) {
                // not available in proxy mode, no queue needed also
                return done();
            }
            // start in worker mode, set up queue handling
            this.queue = new RemoteQueue();
            this.queue.init(this.sendCommand, err => {
                if (err) {
                    log.error(this.logName, 'Queue error %s', err.message);
                    emitGelf({
                        short_message: `${gelfCode('SMTP_QUEUE_INIT_FAILED')} Failed to initialize SMTP queue`,
                        full_message: err && err.stack ? err.stack : undefined,
                        _logger: this.logName,
                        _interface: this.interface,
                        _pid: process.pid,
                        _error: err.message
                    });
                    return exitAfterFlush(1);
                }
                this.maildrop = new MailDrop(this.queue);
                return done();
            });
        };

        /**
         * Fetches file contents by file path or returns the file value if it seems
         * like its already file contents and not file path
         *
         * @param {String/Buffer/false} file Either file contents or a path
         * @param {Function} done Returns the file contents or false
         */
        let getFile = (file, done) => {
            if (!file) {
                return setImmediate(done);
            }
            // if the value seems like file contents, return it as is
            if (Buffer.isBuffer(file) || /\n/.test(file)) {
                return done(null, file);
            }

            // otherwise try to load contents from a file path
            fs.access(file, fs.R_OK, err => {
                if (err) {
                    log.error(this.logName, 'SERVERR error=%s', err.message);
                    emitGelf({
                        short_message: `${gelfCode('SMTP_FILE_ACCESS_FAILED')} Failed to access server file`,
                        full_message: err && err.stack ? err.stack : undefined,
                        _logger: this.logName,
                        _interface: this.interface,
                        _pid: process.pid,
                        _file: file,
                        _error: err.message
                    });
                    return done(err, null);
                }
                //file exists or allowable permission access
                fs.readFile(file, done);
            });
        };

        let getKeyfiles = done => {
            getFile(this.options.key, (err, file) => {
                if (!err && file) {
                    key = file;
                }
                getFile(this.options.cert, (err, file) => {
                    if (!err && file) {
                        cert = file;
                    }

                    let caFiles = [].concat(this.options.ca || []);
                    let caPos = 0;
                    let getCaCerts = () => {
                        if (caPos >= caFiles.length) {
                            return done();
                        }
                        getFile(caFiles[caPos++], (err, file) => {
                            if (!err && file) {
                                if (!ca) {
                                    ca = [];
                                }
                                ca.push(file);
                            }
                            getCaCerts();
                        });
                    };
                    getCaCerts();
                });
            });
        };

        getQueue(() => {
            getKeyfiles(() => {
                let smtpLogger = this._createSMTPLogger();

                let serverConfig = {
                    // Always installed. The handler audits 4xx/5xx responses on its own and only
                    // emits the full transcript when this.options.logger is set.
                    logger: smtpLogger,

                    name: this.options.hostname || os.hostname(),

                    banner: 'Welcome to ' + this.name + (!this.options.disableVersionString ? '! [' + packageData.name + '/' + packageData.version + ']' : ''),

                    size: this.options.maxSize,

                    // No authentication at this point
                    disabledCommands: [].concat(!this.options.authentication ? 'AUTH' : []).concat(!this.options.starttls ? 'STARTTLS' : []),

                    secure: this.options.secure,
                    needsUpgrade: this.options.secure && !this.options.secured,

                    key,
                    ca,
                    cert,

                    // Socket timeout is set to 10 minutes. This is needed to give enough time
                    // for the server to process large recipients lists
                    socketTimeout: this.options.socketTimeout || 10 * 60 * 1000,

                    onMailFrom: (address, session, callback) => {
                        if (this.closing) {
                            return callback(shutdownError());
                        }

                        this.sendCommand('INDEX', (err, envelopeId) => {
                            if (err) {
                                this.closing = true;
                                log.error(this.logName, err.message);
                                exitAfterFlush(2);
                                return;
                            }

                            session.envelopeId = envelopeId;
                            plugins.handler.runHooks('smtp:mail_from', [address, session], err => {
                                if (err) {
                                    return setImmediate(() => callback(err));
                                }
                                setImmediate(callback); // Accept the address
                            });
                        });
                    },

                    onRcptTo: (address, session, callback) => {
                        if (this.closing) {
                            return callback(shutdownError());
                        }

                        if (session.envelope.rcptTo && session.envelope.rcptTo.length >= this.options.maxRecipients) {
                            let err = new Error('Too many recipients');
                            err.responseCode = 452;
                            return setImmediate(() => callback(err));
                        }

                        let validation = isemail.validate(
                            // monkey patch unicode character support by replacing non ascii chars with 'x'
                            // we do not use the built in DNS resolving by isemail, so it should
                            // not break anything but it allows us to use unicode usernames
                            (address.address || '').replace(/[\u0080-\uFFFF]/g, 'x'),
                            {
                                // method returns 0 if the error level is lower than 17
                                // below 17: address is valid for SMTP but has unusual elements
                                errorLevel: 17
                            }
                        );

                        // 66: rfc5322TooLong
                        // 67: rfc5322LocalTooLong
                        if (validation && ![66, 67].includes(validation)) {
                            let err = new Error('The recipient address <' + address.address + '> is not a valid RFC-5321 address.');
                            err.responseCode = 553;
                            return setImmediate(() => callback(err));
                        }

                        plugins.handler.runHooks('smtp:rcpt_to', [address, session], err => {
                            if (err) {
                                return setImmediate(() => callback(err));
                            }
                            setImmediate(callback); // Accept the address
                        });
                    },

                    onAuth: (auth, session, next) => {
                        if (this.closing) {
                            return next(shutdownError());
                        }

                        if (
                            // username is always required
                            !auth.username ||
                            // password is required unless it is XCLIENT
                            (!auth.password && auth.method !== 'XCLIENT') ||
                            auth.username.length > 1024 ||
                            (auth.password && auth.password.length > 1024)
                        ) {
                            log.info(
                                this.logName,
                                'AUTHFAIL id=%s user="%s" srs=%s proto=%s error=%s',
                                session.id,
                                auth.username,
                                (session.clientHostname || session.hostNameAppearsAs) +
                                    ((session.clientHostname || session.hostNameAppearsAs || '').replace(/[[\]]/g, '') !== session.remoteAddress
                                        ? '[' + session.remoteAddress + ']'
                                        : ''),
                                auth.method,
                                'Invalid credentials'
                            );
                            return next(new Error('Invalid username or password'));
                        }

                        plugins.handler.runHooks('smtp:auth', [auth, session], err => {
                            if (err) {
                                log.info(
                                    this.logName,
                                    'AUTHFAIL id=%s user="%s" srs=%s proto=%s error=%s',
                                    session.id,
                                    auth.username,
                                    (session.clientHostname || session.hostNameAppearsAs) +
                                        ((session.clientHostname || session.hostNameAppearsAs || '').replace(/[[\]]/g, '') !== session.remoteAddress
                                            ? '[' + session.remoteAddress + ']'
                                            : ''),
                                    auth.method,
                                    err.message
                                );
                                return setImmediate(() => next(err));
                            }

                            log.info(
                                this.logName,
                                'AUTHSUCCESS id=%s user="%s" src=%s proto=%s',
                                session.id,
                                auth.username,
                                // %s[%s]
                                (session.clientHostname || session.hostNameAppearsAs) +
                                    ((session.clientHostname || session.hostNameAppearsAs || '').replace(/[[\]]/g, '') !== session.remoteAddress
                                        ? '[' + session.remoteAddress + ']'
                                        : ''),
                                auth.method
                            );

                            return next(null, {
                                user: auth.username
                            });
                        });
                    },

                    // Handle message stream
                    onData: (stream, session, callback) => {
                        if (this.closing) {
                            return callback(shutdownError());
                        }

                        this.handleMessage(stream, session, callback);
                    },

                    onConnect: (session, callback) => {
                        session.interface = this.interface;

                        if (this.closing) {
                            return setImmediate(() => callback(shutdownError()));
                        }

                        let hostname = '[' + session.remoteAddress + ']';
                        if (session.clientHostname && session.clientHostname.charAt(0) !== '[') {
                            hostname = session.clientHostname + hostname;
                        }

                        log.info(
                            this.logName,
                            'CONNECTION id=%s src=%s:%s tlsProtocol=%s',
                            session.id,
                            hostname,
                            session.remotePort,
                            session?.tlsOptions?.version || 'No TLS'
                        );

                        plugins.handler.runHooks('smtp:connect', [session], err => {
                            if (err) {
                                return setImmediate(() => callback(err));
                            }
                            setImmediate(callback); // Accept the connection
                        });
                    },

                    onClose: session => {
                        // A connection can be lost while the smtp:data hooks are still running,
                        // before there is a message pipeline to unwind.
                        session.connectionClosed = true;
                    }
                };

                // apply additional config options (if set)
                for (let key of [
                    'hideSize',
                    'authMethods',
                    'authOptional',
                    'disabledCommands',
                    'hideSTARTTLS',
                    'hidePIPELINING',
                    'hide8BITMIME',
                    'hideSMTPUTF8',
                    'allowInsecureAuth',
                    'disableReverseLookup',
                    'sniOptions',
                    'maxClients',
                    'useProxy',
                    'useXClient',
                    'useXForward',
                    'lmtp',
                    'closeTimeout',
                    'secured',
                    'banner',
                    'ciphers',
                    'minVersion',
                    'dhparam',
                    'secureProtocol',
                    'secureOptions'
                ]) {
                    if (this.options[key]) {
                        serverConfig[key] = this.options[key];
                    }
                }

                serverConfig.SNICallback = (servername, cb) => {
                    let data = {};
                    plugins.handler.runHooks('smtp:sni', [servername, data], err => {
                        if (err) {
                            log.error(this.logName, 'Failed to fetch SNI context for servername %s: %s', servername, err.message);
                        }

                        return cb(null, (data.secureContext && data.secureContext.context) || data.secureContext);
                    });
                };

                this.server = new SMTPServer(serverConfig);

                this.server.on('error', err => {
                    log.error(this.logName, 'SERVERR error=%s debug=%s', err.message, JSON.stringify(err));
                    emitGelf({
                        short_message: `${gelfCode('SMTP_SERVER_ERROR')} SMTP server error`,
                        _stack: err && err.stack ? err.stack : undefined,
                        _logger: this.logName,
                        _interface: this.interface,
                        _pid: process.pid,
                        _failure_msg: err.message,
                        _debug: JSON.stringify(err)
                    });
                });

                plugins.handler.runHooks('smtp:init', [this], () => callback());
            });
        });
    }

    close(callback) {
        callback = typeof callback === 'function' ? callback : () => false;
        // stop accepting new connections and new mail transactions on the open ones
        this.closing = true;

        if (!this.server) {
            return setImmediate(callback);
        }

        // Receiver workers do not listen on this SMTPServer's net.Server. The master
        // accepts sockets and passes them over IPC to SMTPServer.connect(), so calling
        // SMTPServer.close() here reports ERR_SERVER_NOT_RUNNING immediately even while
        // its connections Set still contains active SMTP sessions. In that proxy-worker
        // mode, wait for the sessions themselves to finish instead.
        if (!this.server.server || !this.server.server.listening) {
            let checkClosed = () => {
                if (!this.server.connections || !this.server.connections.size) {
                    return callback();
                }
                setTimeout(checkClosed, 100);
            };
            return checkClosed();
        }

        return this.server.close(callback);
    }

    closeConnection(id) {
        for (let connection of this.server.connections) {
            if (connection.id === id) {
                return connection.close();
            }
        }
    }

    // Returns a function that reads the rest of the message so the client gets its answer at the
    // dot, but only up to a limit. Runs once, however many errors ask for it.
    createDrain(stream, sizeLimiter, session) {
        let draining = false;
        return () => {
            if (draining || !stream.readable) {
                return;
            }
            draining = true;

            let drainLimit = this.options.maxSize * (Number(this.options.maxSizeDrainFactor) || 2);
            let received = sizeLimiter.byteSize;
            let countDrained = chunk => {
                received += chunk.length;
                if (received > drainLimit) {
                    stream.removeListener('data', countDrained);
                    log.warn(
                        this.logName,
                        'DRAINLIMIT id=%s user="%s" src=%s received=%s limit=%s',
                        session.id,
                        session.user || '',
                        session.remoteAddress,
                        received,
                        drainLimit
                    );
                    // RFC 5321 section 7.8 (Resistance to Attacks): violation of the advertised SIZE
                    this.closeConnection(session.id);
                }
            };
            stream.unpipe(sizeLimiter);
            stream.on('data', countDrained);
            stream.resume();
        };
    }

    handleMessage(stream, session, callback) {
        let envelope = {
            sessionId: session.id,
            id: session.envelopeId,
            interface: this.interface,
            from: addressTools.normalizeAddress((session.envelope.mailFrom && session.envelope.mailFrom.address) || ''),
            to: session.envelope.rcptTo.map(item => addressTools.normalizeAddress(item.address)),
            origin: session.remoteAddress,
            originhost: session.clientHostname,
            transhost: session.hostNameAppearsAs,
            transtype: session.transmissionType,
            user: session.user,
            time: Date.now()
        };

        if (session.sendingZone) {
            envelope.sendingZone = session.sendingZone;
        }

        if (session.tlsOptions) {
            envelope.tls = session.tlsOptions;
        }

        // An error without a responseCode is an internal failure (storage, a plugin that broke):
        // its text can carry internal details, so the client gets a fixed answer instead.
        let respond = err => {
            if (err && err.name !== 'SMTPResponse' && !err.responseCode) {
                log.error(this.logName, 'id=%s NOQUEUE error=%s', session.id, err.message || err);
                let response = new Error('Failed to queue message, please try again later');
                response.responseCode = 451;
                return callback(response);
            }
            callback(err);
        };

        plugins.handler.runHooks('smtp:data', [envelope, session], err => {
            if (err) {
                stream.destroy();
                return setImmediate(() => respond(err));
            }

            if (session.connectionClosed || stream.destroyed) {
                // The client went away while the hooks above were running. Nothing has been
                // opened yet, so there is nothing to unwind, and piping a dead stream into a new
                // pipeline would suspend it for the life of the process with no way back.
                stream.destroy();
                return;
            }

            let sizeLimiter = new SizeLimiter({
                maxSize: this.options.maxSize
            });

            let drain = this.createDrain(stream, sizeLimiter, session);
            stream.on('error', err => {
                if (err.code === 'ECONNECTION') {
                    // smtp-server destroys the DATA stream this way when the client goes away
                    // mid-message. Named, not just coded: mail-drop treats a name ending in
                    // "Error" as a storage failure, and a client that hung up is routine.
                    err.name = 'ClientDisconnect';
                }
                sizeLimiter.emit('error', err);
            });
            // pipe() unpipes on a destination error and smtp-server drains only a stream that never flowed.
            // The listener stays attached: an error emitted with no listener would crash the process.
            sizeLimiter.on('error', drain);
            stream.pipe(sizeLimiter);

            const answer = (err, message, handle) => {
                if (err) {
                    // an error raised further down the analyzer chain does not reach the size limiter,
                    // and smtp-server answers only once the client has been read to the dot
                    drain();
                    if (err.name === 'SMTPResponse') {
                        if (err.responseCode) {
                            return callback(err);
                        }
                        return callback(null, err.message);
                    }
                    if (err.name === 'ClientDisconnect') {
                        // The connection is already gone, so there is nobody to answer.
                        return;
                    }
                    return respond(err);
                }
                if (!session.canReply()) {
                    // nobody gets the answer, so the client sends the message again. Checked here
                    // rather than through onClose, which runs only after the socket has closed
                    return handle.discard();
                }
                // released only once the answer reached the socket
                return callback(null, message, replyErr => (replyErr ? handle.discard() : handle.release()));
            };

            this.maildrop.add(envelope, sizeLimiter, answer, { hold: true });
        });
    }
}

module.exports = SMTPInterface;
