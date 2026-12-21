'use strict';

const ObjectId = require('mongodb').ObjectId;

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const sendingZone = require('./sending-zone');
const Server = require('./transport/server');
const MailDrop = require('./mail-drop');
const plugins = require('./plugins');
const readiness = require('./readiness');
const Headers = require('@zone-eu/mailsplit').Headers;

// setup prometheus probes
const promClient = require('prom-client');
const deliveryStatusCounter = new promClient.Counter({
    name: 'zonemta_delivery_status',
    help: 'Delivery status',
    labelNames: ['status', 'zone']
});
const messagePushCounter = new promClient.Counter({
    name: 'zonemta_message_push',
    help: 'Messages pushed to queue',
    labelNames: ['result']
});
const bounceCounter = new promClient.Counter({
    name: 'zonemta_bounce_generation',
    help: 'Bounce generation'
});
const dropCounter = new promClient.Counter({
    name: 'zonemta_message_drop',
    help: 'Messages dropped'
});

const promMetrics = {
    connReuseCounter: new promClient.Counter({
        name: 'zonemta_connection_reuses',
        help: 'Connection reuses'
    }),
    connPoolSizeGauge: new promClient.Gauge({
        name: 'zonemta_connection_pool_size',
        help: 'Connection Pool Size'
    })
};

// A sender process has one queue connection and exits when it closes, so the connections it
// still had pooled are gone and will never report their dec
const releasePooled = client => {
    if (client && client.poolSize > 0) {
        promMetrics.connPoolSizeGauge.dec(client.poolSize);
        log.info('QS', 'Released %s pooled connection(s) of closed client id=%s', client.poolSize, client.id || 'n/a');
        client.poolSize = 0;
    }
};

class QueueServer {
    constructor() {
        this.queue = false;
        this.closing = false;
        this.listening = false;
        this.clients = new WeakMap();
        this.maildrop = new MailDrop();
        this.createServer();
    }

    setQueue(queue) {
        this.queue = this.maildrop.queue = queue;
    }

    createServer() {
        this.server = new Server();
        this.server.on('client', client => {
            client.responseHandlers = new Map();
            client.zone = false;
            client.smtp = false;
            client.id = false;
            // connections this sender process holds in its pool, as reported over COUNTMETRICS
            client.poolSize = 0;

            client.on('close', () => {
                if (client && client.id) {
                    // releases the in-memory locks too
                    this.queue.releaseLockOwner(client.id);
                    readiness.drop(client.id);
                }
                releasePooled(client);
                client = null;
            });

            client.once('error', () => {
                if (client && client.id) {
                    // releases the in-memory locks too
                    this.queue.releaseLockOwner(client.id);
                    readiness.drop(client.id);
                }
                releasePooled(client);
                client = null;
            });

            client.onData = (data, next) => {
                setImmediate(next); // release immediately

                if (!client) {
                    // client already errored or closed
                    return;
                }

                if (data.cmd === 'HELLO') {
                    client.id = data.id;
                    if (data.zone) {
                        client.zone = sendingZone.get(data.zone);
                        if (!client.zone) {
                            client.send({
                                error: 'Selected Sending Zone does not exist'
                            });
                            return client.close();
                        }
                    }

                    // everything OK
                    return;
                }

                if (!data.req) {
                    // ignore
                    return;
                }

                if (!this.queue) {
                    return client.send({
                        req: data.req,
                        error: 'Service not yet started'
                    });
                }

                switch (data.cmd) {
                    case 'GET': {
                        if (!client.zone) {
                            return client.send({
                                req: data.req,
                                error: 'Zone not set'
                            });
                        }
                        let lockOwner = client.id;
                        return this.findNext(client.zone, lockOwner, data, (err, delivery) => {
                            if (!client) {
                                // client already errored or closed, and its locks were released before this one was
                                // taken, so release it as well instead of leaving it to the GC lock timeout
                                if (delivery) {
                                    this.queue.releaseLockOwner(lockOwner);
                                }
                                return;
                            }
                            if (err) {
                                return client.send({
                                    req: data.req,
                                    error: err.message || err
                                });
                            }

                            if (delivery) {
                                delivery.disabledAddresses = []
                                    .concat(client.zone.domainConfig.get(delivery.domain, 'disabledAddresses') || [])
                                    .concat(this.queue.blacklist.addresses(delivery.domain));
                                delivery.dnsOptions = client.zone.domainConfig.get(delivery.domain, 'dnsOptions') || {};
                                delivery.logger = client.zone.domainConfig.get(delivery.domain, 'logger') || false;
                            }

                            client.send({
                                req: data.req,
                                response: delivery
                            });
                        });
                    }

                    case 'RELEASE': {
                        if (!client.zone) {
                            return client.send({
                                req: data.req,
                                error: 'Zone not set'
                            });
                        }
                        let deliveryStatus = 'unknown';
                        if (data && data.status) {
                            deliveryStatus = data.status.delivered ? 'delivered' : 'rejected';
                        }
                        deliveryStatusCounter.inc({
                            status: deliveryStatus,
                            zone: client.zone.name
                        });
                        return this.releaseDelivery(client.zone, client.id, data, (err, response) => {
                            if (!client) {
                                // client already errored or closed
                                return;
                            }
                            if (err) {
                                return client.send({
                                    req: data.req,
                                    error: err.message || err
                                });
                            }
                            plugins.handler.runHooks(
                                'queue:release',
                                [client.zone, data],
                                () =>
                                    client &&
                                    client.send({
                                        req: data.req,
                                        response
                                    })
                            );
                        });
                    }
                    case 'DEFER': {
                        if (!client.zone) {
                            return client.send({
                                req: data.req,
                                error: 'Zone not set'
                            });
                        }
                        deliveryStatusCounter.inc({
                            status: 'deferred',
                            zone: client.zone.name
                        });

                        return this.deferDelivery(client.zone, client.id, data, (err, response) => {
                            if (!client) {
                                // client already errored or closed
                                return;
                            }
                            if (err) {
                                return client.send({
                                    req: data.req,
                                    error: err.message || err
                                });
                            }
                            client.send({
                                req: data.req,
                                response
                            });
                        });
                    }

                    case 'BOUNCE': {
                        const bounce = data;
                        bounce.headers = new Headers(bounce.headers || []);
                        const queueBounce = () =>
                            plugins.handler.runHooks('queue:bounce', [bounce, this.maildrop], err => {
                                if (!err) {
                                    bounceCounter.inc();
                                }
                                return client && client.send(err ? { req: data.req, error: err.message || err } : { req: data.req, response: true });
                            });

                        if (data.marked) {
                            return queueBounce();
                        }
                        // marked before the bounce, so a delivery that failed for good is never delivered again
                        return this.queue.markBounce(data.id, data.seq, { category: data.category, response: data.response }, (err, marked) => {
                            if (err) {
                                return client && client.send({ req: data.req, error: err.message || err });
                            }
                            if (!marked) {
                                return client && client.send({ req: data.req, response: false });
                            }
                            return queueBounce();
                        });
                    }

                    case 'REMOVE':
                        dropCounter.inc();
                        this.queue.removeMessage(data.id, err => {
                            if (!client) {
                                // client already errored or closed
                                return;
                            }
                            if (err) {
                                return client.send({
                                    req: data.req,
                                    error: err.message || err
                                });
                            }
                            client.send({
                                req: data.req,
                                response: true
                            });
                        });
                        break;

                    case 'UNHOLD': {
                        let holdUntil = new Date(data.holdUntil);
                        if (!data.id || isNaN(holdUntil.getTime())) {
                            return client.send({ req: data.req, error: 'Invalid hold' });
                        }
                        this.queue.releaseMessage(data.id, holdUntil, err => {
                            if (!client) {
                                // client already errored or closed
                                return;
                            }
                            client.send(err ? { req: data.req, error: err.message || err } : { req: data.req, response: true });
                        });
                        break;
                    }

                    case 'DISCARD': {
                        // sent by a child as text, a malformed one must not throw here in the master
                        if (!data.id || typeof data.filesId !== 'string' || !/^[0-9a-f]{24}$/i.test(data.filesId)) {
                            return client.send({ req: data.req, error: 'Invalid filesId' });
                        }
                        dropCounter.inc();
                        this.queue.discardMessage(data.id, new ObjectId(data.filesId), err => {
                            if (!client) {
                                // client already errored or closed
                                return;
                            }
                            client.send(err ? { req: data.req, error: err.message || err } : { req: data.req, response: true });
                        });
                        break;
                    }

                    case 'INDEX':
                        this.queue.generateId((err, id) => {
                            if (!client) {
                                // client already errored or closed
                                return;
                            }
                            if (err) {
                                return client.send({
                                    req: data.req,
                                    error: err.message || err
                                });
                            }
                            client.send({
                                req: data.req,
                                response: id
                            });
                        });
                        break;

                    case 'SETMETA':
                        this.queue.setMeta(data.id, data.data, err => {
                            if (!client) {
                                // client already errored or closed
                                return;
                            }
                            if (err) {
                                return client.send({
                                    req: data.req,
                                    error: err.message || err
                                });
                            }
                            client.send({
                                req: data.req,
                                response: true
                            });
                        });
                        break;

                    case 'PUSH': {
                        let filesId = null;
                        if (data.filesId) {
                            // sent by a child as text, a malformed one must not throw here in the master
                            if (typeof data.filesId !== 'string' || !/^[0-9a-f]{24}$/i.test(data.filesId)) {
                                messagePushCounter.inc({ result: 'fail' });
                                return client.send({
                                    req: data.req,
                                    error: 'Invalid filesId'
                                });
                            }
                            filesId = new ObjectId(data.filesId);
                        }
                        this.queue.push(
                            data.id,
                            data.envelope,
                            (err, id, holdUntil) => {
                                messagePushCounter.inc({
                                    result: err ? 'fail' : 'success'
                                });
                                if (!client) {
                                    // client already errored or closed
                                    return;
                                }
                                if (err) {
                                    return client.send({
                                        req: data.req,
                                        error: err.message || err
                                    });
                                }
                                client.send({
                                    req: data.req,
                                    response: holdUntil ? holdUntil.toISOString() : true
                                });
                            },
                            filesId,
                            !!data.hold
                        );
                        break;
                    }

                    case 'SETCACHE':
                        // caches a value to the shared cache
                        if (data.key) {
                            this.queue.cache.set(data.key, data.value, data.ttl);
                        }
                        client.send({
                            req: data.req,
                            response: true
                        });
                        break;

                    case 'GETCACHE':
                        // fetches a value from the shared cache
                        client.send({
                            req: data.req,
                            response: this.queue.cache.get(data.key)
                        });
                        break;

                    case 'CLEARCACHE':
                        // clears a key from shared cache
                        if (data.key) {
                            this.queue.cache.remove(data.key);
                        }
                        client.send({
                            req: data.req,
                            response: true
                        });
                        break;

                    case 'READY':
                        if (client.id && data.name) {
                            readiness.set(client.id, data.name, data.ready, data.reason);
                        }
                        client.send({
                            req: data.req,
                            response: true
                        });
                        break;

                    case 'COUNTMETRICS':
                        if (data.metric && data.func) {
                            try {
                                if (promMetrics.hasOwnProperty(data.metric)) {
                                    promMetrics[data.metric][data.func]();
                                    if (data.metric === 'connPoolSizeGauge') {
                                        client.poolSize = Math.max(0, client.poolSize + (data.func === 'inc' ? 1 : -1));
                                    }
                                } else {
                                    log.verbose('QS', 'Invalid prometheus metric used.');
                                }
                            } catch (E) {
                                // And now ?!
                            }
                        }
                        client.send({
                            req: data.req,
                            response: true
                        });
                        break;
                }
            };
        });
    }

    /**
     * Whether this instance has any use for the queue server: sender processes fetch
     * deliveries through it and the receiver processes of SMTP interfaces store messages
     * through it. An instance with neither, such as one that only serves the HTTP API, does
     * not listen, so it does not take the port from another instance on the same host
     */
    static isNeeded() {
        if (config.queueServer.enabled) {
            return true;
        }
        let smtpInterfaces = config.smtpInterfaces || {};
        return Object.keys(smtpInterfaces).some(key => smtpInterfaces[key] && smtpInterfaces[key].enabled);
    }

    /**
     * Starts listening if this instance needs the queue server
     *
     * @param {Function} callback Run with true once listening, false if not needed
     */
    start(callback) {
        if (!QueueServer.isNeeded()) {
            return setImmediate(() => callback(null, false));
        }
        let returned = false;
        this.server.once('error', err => {
            if (returned) {
                return log.error('QS', err);
            }
            returned = true;
            return callback(err);
        });

        this.server.listen(config.queueServer.port, config.queueServer.host, () => {
            if (returned) {
                return this.server.close();
            }
            returned = true;
            this.listening = true;
            callback(null, true);
        });
    }

    close(callback) {
        this.closing = true;
        if (!this.listening) {
            return setImmediate(() => callback());
        }
        this.server.close(callback);
    }

    // Finds and locks details for next delivery
    findNext(zone, lockOwner, req, callback) {
        zone.getNextDelivery(lockOwner, (err, delivery) => {
            if (err) {
                return callback(err);
            }

            if (!delivery) {
                return callback(null, false);
            }

            this.queue.getMeta(delivery.id, (err, meta) => {
                if (err) {
                    this.queue.locks.release(delivery._lock);
                    return callback(err);
                }

                Object.keys(meta || {}).forEach(key => {
                    if (key !== 'sendingZone') {
                        delivery[key] = meta[key];
                    }
                });

                let data = {};
                Object.keys(delivery).forEach(key => {
                    if (!data.hasOwnProperty(key)) {
                        data[key] = delivery[key];
                    }
                });

                return callback(null, data);
            });
        });
    }

    // Marks a delivery as done (either bounced or accepted)
    // Does not check the validity of instance id since we need this data
    releaseDelivery(zone, lockOwner, req, callback) {
        this.queue.getDelivery(req.id, req.seq, (err, delivery) => {
            if (err) {
                return callback(err);
            }

            if (!delivery) {
                // The row was deleted mid-flight, so nothing below runs to release the lock
                this.queue.locks.release(req._lock);
                return callback(null, false);
            }

            delivery._lock = req._lock;

            zone.releaseDelivery(delivery, err => {
                if (err) {
                    return callback(err);
                }
                return callback(null, delivery.id + '.' + delivery.seq);
            });
        });
    }

    // Marks a delivery as deferred
    // Does not check the validity of instance id since we need this data
    deferDelivery(zone, lockOwner, req, callback) {
        this.queue.getDelivery(req.id, req.seq, (err, delivery) => {
            if (err) {
                return callback(err);
            }

            if (!delivery) {
                // The row was deleted mid-flight, so nothing below runs to release the lock
                this.queue.locks.release(req._lock);
                return callback(null, false);
            }

            delivery._lock = req._lock;
            zone.deferDelivery(delivery, Number(req.ttl), req, err => {
                if (err) {
                    return callback(err);
                }
                return callback(null, delivery.id + '.' + delivery.seq);
            });
        });
    }
}

module.exports = QueueServer;
