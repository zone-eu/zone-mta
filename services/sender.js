'use strict';

// NB! This script is ran as a separate process, so no direct access to the queue, no data
// sharing with other part of the code etc.

const argv = require('minimist')(process.argv.slice(2));
const SendingZone = require('../lib/sending-zone').SendingZone;
const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const bounces = require('../lib/bounces');
const { gelfCode, emitGelf } = require('../lib/log-gelf');
const { drainSenders } = require('../lib/child-shutdown');
const { exitAfterFlush, timeouts } = require('../lib/process-exit');
require('../lib/log-setup')(config);

// initialize plugin system
const plugins = require('../lib/plugins');
plugins.init('sender');

const Sender = require('../lib/sender');
const crypto = require('crypto');

const QueueClient = require('../lib/transport/client');
const queueClient = new QueueClient(config.queueServer);
const RemoteQueue = require('../lib/remote-queue');
const ConnectionPool = require('../lib/connection-pool');

const senders = new Set();

let cmdId = 0;
let responseHandlers = new Map();

let closing = false;
let shuttingDown = false;
let zone;

// Read command line arguments
let currentZone = argv.senderName;
let clientId = argv.senderId || crypto.randomBytes(10).toString('hex');

// Find and setup correct Sending Zone
Object.keys(config.zones || {}).find(zoneName => {
    let zoneData = config.zones[zoneName];
    if (zoneName === currentZone) {
        zone = new SendingZone(zoneName, zoneData, false);
        return true;
    }
    return false;
});

if (!zone) {
    log.error('Sender/' + process.pid, 'Unknown Zone %s', currentZone);
    emitGelf({
        short_message: `${gelfCode('SENDER_UNKNOWN_ZONE')} Unknown sending zone`,
        _logger: 'Sender/' + process.pid,
        _zone: currentZone,
        _pid: process.pid,
        full_message: 'Unknown sending zone',
        _error: 'Unknown sending zone'
    });
    return exitAfterFlush(5);
}

let logName = 'Sender/' + zone.name + '/' + process.pid;

process.on('uncaughtException', err => {
    log.error(logName, 'Uncaught exception, exiting. %s', err && err.stack ? err.stack : err);
    emitGelf({
        short_message: `${gelfCode('UNCAUGHT_EXCEPTION')} Uncaught exception`,
        full_message: err && err.stack ? err.stack : undefined,
        _logger: logName,
        _zone: zone.name,
        _pid: process.pid,
        _error: err && err.message
    });
    // stop taking new deliveries while the exit flush runs, the process state can not be trusted
    closing = true;
    drainSenders(senders, closeSender, () => false); // eslint-disable-line no-use-before-define
    exitAfterFlush(1);
});
log.level = 'logLevel' in zone ? zone.logLevel : config.log.level;
log.info(logName, '[%s] Starting sending for %s', clientId, zone.name);

process.title = config.ident + ': sender/' + currentZone;

// Sender logs queue-command failures itself and then completes its tracked send operation,
// so 'error' is not fatal for the process. Keep EventEmitter's special 'error' event consumed,
// an instance without a listener would throw instead of closing down.
let closeSender = sender => {
    sender.removeAllListeners('error');
    sender.on('error', () => false);
    sender.close();
};

// Closes every sender and exits with `code` once they are done, or after the drain timeout.
// drainTimeout leaves exitFlushTimeout for the exit flush before the master force closes.
let drainAndExit = (code, onDrained) => {
    closing = true;
    setTimeout(() => {
        log.info(logName, 'Drain timeout, exiting with senders still busy');
        exitAfterFlush(code);
    }, timeouts.drainTimeout).unref();
    drainSenders(senders, closeSender, () => {
        if (onDrained) {
            onDrained();
        }
        exitAfterFlush(code);
    });
};

// The master sends { shutdown: true } when the whole server is stopping, see
// lib/child-shutdown.js. Setting `closing` also makes the queue-connection handlers below
// treat the impending socket close as expected instead of logging it as an error.
process.on('message', m => {
    if (!m || !m.shutdown || shuttingDown) {
        return;
    }
    shuttingDown = true;

    if (senders.size) {
        log.info(logName, 'Received shutdown from master, draining %s sender(s)', senders.size);
    }
    drainAndExit(0, () => log.info(logName, 'Graceful shutdown, draining complete, exiting'));
});

let sendCommand = (cmd, callback) => {
    let id = ++cmdId;
    let data = {
        req: id
    };

    if (typeof cmd === 'string') {
        cmd = {
            cmd
        };
    }

    Object.keys(cmd).forEach(key => (data[key] = cmd[key]));
    responseHandlers.set(id, callback);
    queueClient.send(data);
};

const connectionPool = new ConnectionPool(sendCommand);

queueClient.connect(err => {
    if (err) {
        log.error(logName, 'Could not connect to Queue server. %s', err.message);
        emitGelf({
            short_message: `${gelfCode('QUEUE_CONNECT_FAILED')} Could not connect to queue server`,
            full_message: err && err.stack ? err.stack : undefined,
            _logger: logName,
            _zone: zone && zone.name,
            _pid: process.pid,
            _queue_host: config.queueServer && (config.queueServer.host || config.queueServer.hostname),
            _queue_port: config.queueServer && config.queueServer.port,
            _error: err.message
        });
        return exitAfterFlush(1);
    }

    queueClient.on('close', () => {
        if (!closing) {
            log.error(logName, 'Connection to Queue server closed unexpectedly');
            emitGelf({
                short_message: `${gelfCode('QUEUE_CONNECTION_CLOSED')} Queue server connection closed unexpectedly`,
                _logger: logName,
                _zone: zone && zone.name,
                _pid: process.pid,
                full_message: 'Queue server connection closed unexpectedly',
                _error: 'Queue server connection closed unexpectedly'
            });
            return exitAfterFlush(1);
        }

        // Shutting down already. The master only closes the queue server once this process
        // has exited, so it gave up waiting and force closed. Nothing can be reported back to
        // the queue any more, exit instead of lingering on as an orphan.
        log.info(logName, 'Connection to Queue server closed, exiting');
        exitAfterFlush(0);
    });

    queueClient.on('error', err => {
        if (!closing) {
            log.error(logName, 'Connection to Queue server ended with error %s', err.message);
            emitGelf({
                short_message: `${gelfCode('QUEUE_CONNECTION_ERROR')} Queue server connection error`,
                full_message: err && err.stack ? err.stack : undefined,
                _logger: logName,
                _zone: zone && zone.name,
                _pid: process.pid,
                _error: err.message
            });
            return exitAfterFlush(1);
        }
    });

    queueClient.onData = (data, next) => {
        let callback;
        if (responseHandlers.has(data.req)) {
            callback = responseHandlers.get(data.req);
            responseHandlers.delete(data.req);
            setImmediate(() => callback(data.error ? new Error(data.error) : null, !data.error && data.response));
        }
        next();
    };

    // Notify the server about the details of this client
    queueClient.send({
        cmd: 'HELLO',
        zone: zone.name,
        id: clientId
    });

    let queue = new RemoteQueue();
    queue.init(sendCommand, err => {
        if (err) {
            log.error(logName, 'Queue error %s', err.message);
            emitGelf({
                short_message: `${gelfCode('QUEUE_ERROR')} Queue error`,
                full_message: err && err.stack ? err.stack : undefined,
                _logger: logName,
                _zone: zone && zone.name,
                _pid: process.pid,
                _error: err.message
            });
            return exitAfterFlush(1);
        }

        plugins.handler.queue = queue;
        plugins.handler.readiness = (name, ready, reason) => sendCommand({ cmd: 'READY', name, ready, reason }, () => false);

        let zoneCounter = 0;
        let zoneConnections = zone.connections;
        let pluginsLoaded = false;

        let spawnConnections = count => {
            // start sending instances
            for (let i = 0; i < count; i++) {
                // use artificial delay to lower the chance of races
                setTimeout(() => {
                    if (closing) {
                        return;
                    }
                    let sender = new Sender(clientId, ++zoneCounter, zone, sendCommand, queue, connectionPool);
                    senders.add(sender);
                    sender.once('error', err => {
                        if (closing) {
                            return;
                        }
                        // the master respawns a child only when it exits
                        log.error(logName, 'Sender error, exiting once the other senders finish. %s', err.message);
                        emitGelf({
                            short_message: `${gelfCode('SENDER_ERROR')} Sender error, exiting to be respawned`,
                            full_message: err && err.stack ? err.stack : undefined,
                            _logger: logName,
                            _zone: zone && zone.name,
                            _pid: process.pid,
                            _error: err.message
                        });
                        drainAndExit(1);
                    });
                }, Math.random() * 1500);
            }
        };

        // deliveries must not start before the sender hooks are registered
        plugins.load(() => {
            log.verbose(logName, '%s plugins loaded', plugins.handler.loaded.length);
            pluginsLoaded = true;
            zoneConnections = zone.connections;
            spawnConnections(zoneConnections);
        });

        config.on('reload', () => {
            bounces.reloadBounces();

            zone.update(config.zones[zone.name]);

            if (pluginsLoaded && zoneConnections !== zone.connections) {
                if (zoneConnections < zone.connections) {
                    spawnConnections(zone.connections - zoneConnections);
                } else if (zoneConnections > zone.connections) {
                    let i = 0;
                    let deletedSenders = [];
                    senders.forEach(sender => {
                        if (i++ > zone.connections) {
                            deletedSenders.push(sender);
                        }
                    });
                    deletedSenders.forEach(sender => {
                        closeSender(sender);
                        senders.delete(sender);
                    });
                    deletedSenders = false;
                }
                zoneConnections = zone.connections;
            }

            log.info(logName, '[%s] Configuration reloaded', clientId);
        });

        setImmediate(() => {
            process.send({ startup: true });
        });
    });
});
