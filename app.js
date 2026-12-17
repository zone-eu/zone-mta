/* eslint-disable global-require */
'use strict';

/*
 * FIXME: Restify depends on `spdy`, which in turn depends on `http-deceiver`,
 * which uses the legacy C library `http_parser`.
 *
 * Newer versions of Node.js have removed `http_parser` in favor of
 * modern APIs. Unfortunately:
 *   - `http-deceiver` was last updated ~9 years ago,
 *   - `spdy` ~5 years ago,
 *   - Restify itself ~2 years ago.
 *
 * As a result, these outdated libraries haven’t been replaced.
 *
 * Quick fix: polyfill `http_parser`.
 * Possible Long-term fix: fork Restify and remove/replace the outdated deps.
 */
const originalBinding = process.binding;
process.binding = function (name) {
    if (name === 'http_parser') {
        return require('http-parser-js');
    }
    return originalBinding.call(process, name);
};

// Main application file
// Run as 'node app.js' to start
const path = require('path');
process.env.NODE_CONFIG_DIR = path.join(__dirname, '.', 'config');
const config = require('@zone-eu/wild-config');

if (process.env.NODE_CONFIG_ONLY === 'true') {
    console.log(require('util').inspect(config, false, 22));
    return process.exit();
}

const fs = require('fs');
const log = require('npmlog');
require('./lib/log-setup')(config);
const { gelfCode } = require('./lib/log-gelf');
const { exitAfterFlush, timeouts } = require('./lib/process-exit');
log.level = config.log.level;

// do not pass node args to children (--inspect, --max-old-space-size etc.)
process.execArgv = [];

const promClient = require('prom-client');

const SMTPProxy = require('./lib/receiver/smtp-proxy');
const APIServer = require('./lib/api-server');
const QueueServer = require('./lib/queue-server');
const MailQueue = require('./lib/mail-queue');
const sendingZone = require('./lib/sending-zone');
const plugins = require('./lib/plugins');
const readiness = require('./lib/readiness');
const packageData = require('./package.json');

process.title = config.ident + ': master process';

printLogo();

const smtpInterfaces = [];
const apiServer = new APIServer();
const queueServer = new QueueServer();
const queue = new MailQueue(config.queue);

promClient.collectDefaultMetrics({ timeout: 5000 });

config.on('reload', () => {
    queue.cache.flush();
    log.info('APP', 'Configuration reloaded');
});

plugins.init('main');
plugins.handler.readiness = (name, ready, reason) => readiness.set('main', name, ready, reason);
readiness.set('main', 'plugins', false, 'loading');

let startSMTPInterfaces = done => {
    let keys = Object.keys(config.smtpInterfaces || {}).filter(key => config.smtpInterfaces[key].enabled);
    let pos = 0;
    let startNext = () => {
        if (pos >= keys.length) {
            return done();
        }
        let key = keys[pos++];
        let smtpProxy = new SMTPProxy(key, config.smtpInterfaces[key]);
        smtpProxy.start(err => {
            if (err) {
                log.error('SMTP/' + smtpProxy.interface, 'Could not start ' + key + ' MTA server');
                log.loggelf({
                    short_message: `${gelfCode('SMTP_START_FAILED')} Could not start SMTP interface`,
                    full_message: err && err.stack ? err.stack : undefined,
                    _error: err.message,
                    _logger: 'SMTP/' + smtpProxy.interface,
                    _smtp_interface: smtpProxy.interface,
                    _smtp_key: key,
                    _port: config.smtpInterfaces[key] && config.smtpInterfaces[key].port
                });
                log.error('SMTP/' + smtpProxy.interface, err);
                return done(err);
            }
            log.info('SMTP/' + smtpProxy.interface, 'SMTP ' + key + ' MTA server started listening on port %s', config.smtpInterfaces[key].port);
            smtpInterfaces.push(smtpProxy);
            return startNext();
        });
    };
    startNext();
};

// Starts the queueing MTA
startSMTPInterfaces(err => {
    if (err) {
        return exitAfterFlush(1);
    }
    queueServer.start((err, listening) => {
        if (err) {
            log.error('QS', 'Could not start Queue server');
            log.loggelf({
                short_message: `${gelfCode('QUEUE_SERVER_START_FAILED')} Could not start queue server`,
                full_message: err && err.stack ? err.stack : undefined,
                _error: err.message,
                _logger: 'QS',
                _port: config.queueServer && config.queueServer.port,
                _host: config.queueServer && (config.queueServer.host || config.queueServer.hostname)
            });
            log.error('QS', err);
            return exitAfterFlush(2);
        }
        if (listening) {
            log.info('QS', 'Queue server started');
        } else {
            log.info('QS', 'Queue server not started, no SMTP interface or queue processing on this instance needs it');
        }

        // Starts the API HTTP REST server that is used by sending processes to fetch messages from the queue
        apiServer.start(err => {
            if (err) {
                log.error('API', 'Could not start API server');
                log.loggelf({
                    short_message: `${gelfCode('API_START_FAILED')} Could not start API server`,
                    full_message: err && err.stack ? err.stack : undefined,
                    _error: err.message,
                    _logger: 'API',
                    _port: config.api && config.api.port,
                    _host: config.api && (config.api.host || config.api.hostname)
                });
                log.error('API', err);
                return exitAfterFlush(2);
            }
            log.info('API', 'API server started listening on port %s', config.api.port);

            // downgrade user if needed
            if (config.group) {
                try {
                    process.setgid(config.group);
                    log.info('Service', 'Changed group to "%s" (%s)', config.group, process.getgid());
                } catch (E) {
                    log.error('Service', 'Failed to change group to "%s" (%s)', config.group, E.message);
                    log.loggelf({
                        short_message: `${gelfCode('SETGID_FAILED')} Failed to change group`,
                        full_message: E && E.stack ? E.stack : undefined,
                        _error: E.message,
                        _logger: 'Service',
                        _group: config.group
                    });
                    return exitAfterFlush(1);
                }
            }
            if (config.user) {
                try {
                    process.setuid(config.user);
                    log.info('Service', 'Changed user to "%s" (%s)', config.user, process.getuid());
                } catch (E) {
                    log.error('Service', 'Failed to change user to "%s" (%s)', config.user, E.message);
                    log.loggelf({
                        short_message: `${gelfCode('SETUID_FAILED')} Failed to change user`,
                        full_message: E && E.stack ? E.stack : undefined,
                        _error: E.message,
                        _logger: 'Service',
                        _user: config.user
                    });
                    return exitAfterFlush(1);
                }
            }

            queue.init(err => {
                if (err) {
                    log.error('Queue', 'Could not initialize sending queue');
                    log.loggelf({
                        short_message: `${gelfCode('QUEUE_INIT_FAILED')} Could not initialize sending queue`,
                        full_message: err && err.stack ? err.stack : undefined,
                        _error: err.message,
                        _logger: 'Queue'
                    });
                    log.error('Queue', err);
                    return exitAfterFlush(3);
                }
                log.info('Queue', 'Sending queue initialized');

                apiServer.setQueue(queue);
                queueServer.setQueue(queue);

                // spawn SMTP server interfaces
                smtpInterfaces.forEach(smtp => smtp.spawnReceiver());

                // spawn sending zones
                sendingZone.init(queue, () => {
                    plugins.handler.queue = queue;
                    plugins.handler.apiServer = apiServer;
                    plugins.load(() => {
                        readiness.set('main', 'plugins', true);
                        log.verbose('Plugins', 'Plugins loaded');
                        // the master is up: queue, sending zones, SMTP interfaces and its plugins
                        plugins.handler.runHooks('app:ready', [], err => {
                            if (err) {
                                log.error('Plugins', '"app:ready" hook failed. %s', err.message);
                            }
                        });
                    });
                });
            });
        });
    });
});

let forceStop = code => {
    log.info('Process', 'Force closing...');
    queue.stop().catch(() => false);
    setTimeout(() => process.exit(code), 10);
    return;
};

let stop = code => {
    code = code || 0;
    if (queue.closing) {
        return forceStop(code);
    }
    log.info('Process', 'Server closing down...');
    queue.closing = true;

    // plugins get to act before anything closes, eg. to leave a load balancer, for at most exitFlushTimeout
    let hooksDone = false;
    let closeAll = () => {
        if (hooksDone) {
            return;
        }
        hooksDone = true;
        closeServices(code); // eslint-disable-line no-use-before-define
    };
    setTimeout(closeAll, timeouts.exitFlushTimeout).unref();
    if (!plugins.handler || typeof plugins.handler.runHooks !== 'function') {
        return closeAll();
    }
    plugins.handler.runHooks('app:shutdown', [code], err => {
        if (err) {
            log.error('Plugins', '"app:shutdown" hook failed. %s', err.message);
        }
        closeAll();
    });
};

let closeServices = code => {
    // If we were not able to stop other stuff in time, force close. This is the ceiling for the
    // rest of the shutdown, including waiting for the sender and receiver children to drain.
    let forceExitTimer = setTimeout(() => forceStop(code), timeouts.shutdownTimeout);
    forceExitTimer.unref();

    let closed = 0;
    let checkClosed = () => {
        if (++closed === 2 + smtpInterfaces.length) {
            const exit = () => exitAfterFlush(code);
            queue.stop().then(exit, exit);
        }
    };

    // Stop accepting any new connections
    smtpInterfaces.forEach(smtpInterface =>
        smtpInterface.close(() => {
            // wait until all connections to the SMTP server are closed
            log.info(smtpInterface.logName, 'Service closed');
            checkClosed();
        })
    );

    // The close() calls above synchronously stop the master from accepting new SMTP
    // connections. Now notify sender and receiver children over the fork IPC channel so
    // they drain in-flight work before the queue server is torn down.
    sendingZone.closeSenders();
    smtpInterfaces.forEach(smtpInterface => smtpInterface.closeChildren());

    apiServer.close(() => {
        // wait until all connections to the API HTTP are closed
        log.info('API', 'Service closed');
        checkClosed();
    });

    // Server.close() (lib/transport/server.js) does not just stop listening -- it immediately
    // force-closes every currently connected child socket. Closing the queue server (and the
    // Mongo connection behind it via queue.stop()) before a notified child has actually exited
    // would cut off its only channel back to the queue mid-delivery, so it can never report the
    // outcome and hangs forever instead of exiting. Wait for every child to close on its own
    // first; the forceExitTimer below is still the hard ceiling if one never does.
    let closeQueueServer = () => {
        if (sendingZone.countChildren() || smtpInterfaces.some(smtpInterface => smtpInterface.children.size)) {
            return setTimeout(closeQueueServer, 100).unref();
        }
        queueServer.close(() => {
            log.info('QS', 'Service closed');
            checkClosed();
        });
    };
    closeQueueServer();
};

process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());

process.on('uncaughtException', err => {
    log.error('Process', 'Uncaught exception');
    log.loggelf({
        short_message: `${gelfCode('UNCAUGHT_EXCEPTION')} Uncaught exception`,
        full_message: err && err.stack ? err.stack : undefined,
        _error: err.message,
        _logger: 'Process'
    });
    log.error('Process', err);
    stop(4);
});

function printLogo() {
    let logo = fs
        .readFileSync(__dirname + '/logo.txt', 'utf-8')
        .replace(/^\n+|\n+$/g, '')
        .split('\n');

    let columnLength = logo.map(l => l.length).reduce((max, val) => (val > max ? val : max), 0);
    let versionString = ' ' + packageData.name + '@' + packageData.version + ' ';
    let versionPrefix = '-'.repeat(Math.round(columnLength / 2 - versionString.length / 2));
    let versionSuffix = '-'.repeat(columnLength - versionPrefix.length - versionString.length);

    log.info('App', ' ' + '-'.repeat(columnLength));
    log.info('App', '');

    logo.forEach(line => {
        log.info('App', ' ' + line);
    });

    log.info('App', '');

    log.info('App', ' ' + versionPrefix + versionString + versionSuffix);
    log.info('App', '');
}
