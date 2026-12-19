'use strict';

const config = require('@zone-eu/wild-config');
const log = require('npmlog');
const sendingZone = require('./sending-zone');
const EventEmitter = require('events');
const SeqIndex = require('@zone-eu/seq-index');
const QueueLocker = require('./queue-locker');
const TtlCache = require('./ttl-cache');
const crypto = require('crypto');
const plugins = require('./plugins');
const Headers = require('@zone-eu/mailsplit').Headers;
const db = require('./db');
const GridFSBucket = require('mongodb').GridFSBucket;
const ObjectId = require('mongodb').ObjectId;
const internalCounters = require('./counters');
const bounces = require('./bounces');
const MailDrop = require('./mail-drop');
const Blacklist = require('./blacklist');
const yaml = require('js-yaml');
const fs = require('fs');
const pathlib = require('path');
const setupIndexes = yaml.load(fs.readFileSync(pathlib.join(__dirname, '..', 'indexes.yaml'), 'utf8'));
const { gelfCode, emitGelf } = require('./log-gelf');
const gridfsPending = require('./gridfs-pending');
const storeGridfs = require('./gridfs-store');
const { chunkSizeBytes } = require('./gridfs');
const { promisify } = require('util');
const { exitAfterFlush } = require('./process-exit');
const { integerSetting, toBoolean } = require('./config-values');

const HEARTBEAT_INTERVAL = 60 * 1000;
// default for queue.reclaimGoneInstancesAfter, an owner whose heartbeat is older than this is gone
const OWNER_TIMEOUT = 5 * 60 * 1000;

// one marker TTL and one GC pass, so a message taken apart by the collector is never released
const RELEASE_HOLD_TIME = 5 * 60 * 1000;

const promClient = require('prom-client');
const queueSizeGauge = new promClient.Gauge({
    name: 'zonemta_queue_size',
    help: 'Current size of the queue',
    labelNames: ['type']
});
const blacklistedGauge = new promClient.Gauge({
    name: 'zonemta_blacklisted',
    help: 'Blacklisted addresses'
});
const pickupDelayGauge = new promClient.Gauge({
    name: 'zonemta_pickup_delay_buckets',
    help: 'Due deliveries that no sender has picked up yet, grouped by how long they have been due, per zone and attempt',
    labelNames: ['zone', 'attempt', 'bucket']
});

// Upper bounds in seconds, null is the catch-all. Labels sort in bucket order
const PICKUP_DELAY_BUCKETS = [
    { label: '00_<1s', maxSec: 1 },
    { label: '01_1-5s', maxSec: 5 },
    { label: '02_5-15s', maxSec: 15 },
    { label: '03_15-30s', maxSec: 30 },
    { label: '04_30-60s', maxSec: 60 },
    { label: '05_1-2m', maxSec: 120 },
    { label: '06_2-5m', maxSec: 300 },
    { label: '07_>5m', maxSec: null }
];

const deferredAgeGauge = new promClient.Gauge({
    name: 'zonemta_deferred_age_buckets',
    help: 'Deliveries waiting for a retry after at least one deferred attempt, grouped by time since the message was accepted, per zone',
    labelNames: ['zone', 'bucket']
});

// Upper bounds in minutes, null is the catch-all. Labels sort in bucket order
const DEFERRED_AGE_BUCKETS = [
    { label: '00_<5m', maxMin: 5 },
    { label: '01_5-15m', maxMin: 15 },
    { label: '02_15-30m', maxMin: 30 },
    { label: '03_30-60m', maxMin: 60 },
    { label: '04_1-2h', maxMin: 120 },
    { label: '05_2-4h', maxMin: 240 },
    { label: '06_4-8h', maxMin: 480 },
    { label: '07_8-24h', maxMin: 1440 },
    { label: '08_24-48h', maxMin: 2880 },
    { label: '09_48-72h', maxMin: 4320 },
    { label: '10_>72h', maxMin: null }
];

/**
 * MailQueue class for generating mail queue instances. These instances handle
 * storing and retrieving emails and delivery data from a MongoDB database
 */
class MailQueue {
    /**
     * Initializes a new MailQueue object
     *
     * @constructor
     * @param {Object} options Instance options
     */
    constructor(options) {
        this.options = options || {};
        this.instanceId = this.options.instanceId || 'default';
        this.emptyZoneCacheTtl = integerSetting('queue.emptyZoneCacheTtl', this.options.emptyZoneCacheTtl, 5 * 1000);
        this.backlogMetricsInterval = integerSetting('queue.backlogMetricsInterval', this.options.backlogMetricsInterval, 60 * 1000, { min: 1000 });
        this.reclaimGoneInstances = toBoolean(this.options.reclaimGoneInstances, false);
        // a held message the collector may still take apart must not be released by the hold expiring
        this.releaseHoldTime = integerSetting('queue.releaseHoldTime', this.options.releaseHoldTime, RELEASE_HOLD_TIME, {
            min: gridfsPending.MARKER_TTL
        });
        // a live instance writes a heartbeat every minute, so a shorter timeout would take it for gone
        this.reclaimGoneInstancesAfter = integerSetting('queue.reclaimGoneInstancesAfter', this.options.reclaimGoneInstancesAfter, OWNER_TIMEOUT, {
            min: 2 * HEARTBEAT_INTERVAL
        });
        this.mongodb = false;
        this.gridstore = false;
        this.closing = false;
        this.garbageTimer = null;
        this.heartbeatTimer = null;
        this.seqIndex = new SeqIndex();
        this.maildrop = new MailDrop(this);

        this.cache = new TtlCache(); // shared cache for workers
        this.locks = new QueueLocker();
        this.lockReleases = new Set();
        this.blacklist = new Blacklist(this);
    }

    /**
     * Stores a stream (eg. an email message) into the backend storage
     *
     * @param {String} id Message ID, generated if omitted
     * @param {Stream} stream Stream data to store
     * @param {Function} callback Returns with (err, id, filesId)
     */
    store(id, stream, callback) {
        if (this.closing) {
            // nothing to do here
            return callback(new Error('Server shutdown in progress'));
        }

        id = id || this.seqIndex.get();
        storeGridfs(this, this.options, id, stream, callback);
    }

    /**
     * Records that an upload or a delete is in flight for a GridFS file
     *
     * @param {ObjectId} filesId Identifier of the GridFS file
     * @param {String} state 'writing' or 'deleting'
     * @param {Function} callback
     * @param {Function} [onLost] Aborts an upload whose marker was claimed or removed
     */
    markPending(filesId, state, callback, onLost) {
        gridfsPending.markPending(this.mongodb, this.options.gfs, filesId, state, callback, onLost);
    }

    /**
     * Removes the marker for a completed upload or delete
     *
     * @param {ObjectId} filesId Identifier of the GridFS file
     * @param {Function} callback
     * @param {String} [state='writing'] Expected marker state
     */
    clearPending(filesId, callback, state = 'writing') {
        gridfsPending.clearPending(this.mongodb, this.options.gfs, filesId, callback, state);
    }

    /**
     * Set metadata for a message
     *
     * @param {String} id The ID of the stored data
     * @param {Object} data Data to store as metadata for the stream
     * @param {Function} callback
     */
    setMeta(id, data, callback) {
        this.mongodb
            .collection(this.options.gfs + '.files')
            .updateOne(
                { filename: 'message ' + id },
                {
                    $set: {
                        'metadata.data': data
                    }
                }
            )
            .then(() => callback(), callback);
    }

    /**
     * Get metadata for a message
     *
     * @param {String} id The ID of the stored data
     * @param {Function} callback Returns the stored metadata as an object
     */
    getMeta(id, callback) {
        this.getMetaAsync(id).then(meta => callback(null, meta), callback);
    }

    async getMetaAsync(id) {
        const item = await this.mongodb.collection(this.options.gfs + '.files').findOne({ filename: 'message ' + id });
        return item ? item.metadata?.data || {} : false;
    }

    /**
     * Creates a read stream from the backend storage
     *
     * @param  {String} id Id of the stored data
     * @return {Stream} Stream
     */
    retrieve(id) {
        return this.gridstore.openDownloadStreamByName('message ' + id);
    }

    /**
     * Pushes deliveries for a message to the queue
     *
     * @param {String} id Message id (retrieved from the store() method)
     * @param {Object} envelope Values to store in the delivery object
     * @param {String} envelope.from The address of the sender
     * @param {Array} envelope.to An array of recipient addresses
     * @param {Array} envelope.sendingZone The identifier of the Sending Zone to use for this message
     * @param {Array} envelope.origin IP address of the sender
     * @param {Mixed} envelope[] Any other value you need to store for the delivery
     * @param {Function} callback Returns with (err, id, holdUntil)
     * @param {ObjectId} [filesId] Upload marker to renew before inserting deliveries
     * @param {Boolean} [hold] Insert the deliveries held until releaseMessage() is called with
     *   holdUntil, or until holdUntil passes. With filesId the marker is marked held
     */
    push(id, envelope, callback, filesId, hold) {
        let ev = new EventEmitter();

        if (this.closing) {
            // nothing to do here
            return callback(new Error('Server shutdown in progress'));
        }

        envelope = envelope || {};

        let recipients = [].concat(envelope.to || []);
        let zone = envelope.sendingZone;

        if (!recipients.length) {
            return setImmediate(() => callback(new Error('Empty recipients list')));
        }

        if (zone && !sendingZone.get(zone)) {
            // no such Zone available, use default
            zone = false;
        }

        let inserted = [];
        let seq = 0;
        let documents = [];
        let holdUntil = hold ? new Date(Date.now() + this.releaseHoldTime) : false;

        // function to insert the batch values
        let recipientsProcessed = () => {
            // Store deliveries.
            //
            // Depending on the amount of recipients this can be a huge batch.
            // We can't do this sequentially but in batch, otherwise we might end up with dirty data
            // where some deliveries are marked already as queued when we need to return an error and
            // fail the entire message
            //
            // Alternative to huge batches would be using some kind of a marker for a message id that needs
            // to be set when we fetch items from the queue for delivery. If we also lock the queue items then
            // it wouldn't make queues too much slower (although it would make everything a lot more complex)
            internalCounters.count('delivery:push');

            let collection = this.mongodb.collection(this.options.collection);
            const insert = () => collection.insertMany(documents, { ordered: false }).then(() => callback(null, id, holdUntil), callback);
            if (filesId) {
                if (gridfsPending.intakeExpired(filesId, this.options)) {
                    // A body older than the limit may already be below the GC watermark.
                    return callback(gridfsPending.intakeTimeout());
                }
                gridfsPending.renewPending(
                    this.mongodb,
                    this.options.gfs,
                    filesId,
                    err => {
                        if (err) {
                            return callback(err);
                        }
                        insert();
                    },
                    hold
                );
            } else {
                insert();
            }
        };

        let pos = 0;
        // split recipient list into separate deliveries. We do not use a loop in case there is a large
        // set of recipients to handle
        let processRecipients = () => {
            if (pos >= recipients.length) {
                return setImmediate(recipientsProcessed);
            }
            let recipient = recipients[pos++];
            let deliveryZone;
            let recipientDomain = recipient.substr(recipient.lastIndexOf('@') + 1).replace(/[[\]]/g, '');
            let senderDomain = (envelope.headers.from || envelope.from || '').split('@').pop();

            deliveryZone = zone;

            // try to route by From domain
            if (!deliveryZone && senderDomain) {
                // if sender domain is not routed, then returns false
                deliveryZone = sendingZone.findBySender(senderDomain);
                if (deliveryZone) {
                    log.verbose('Queue', 'Detected Zone %s for %s:%s by sender %s', deliveryZone, id, recipient, senderDomain);
                }
            }

            // try to route by recipient domain
            if (!deliveryZone && recipientDomain) {
                // if recipient domain is not routed, then returns false
                deliveryZone = sendingZone.findByRecipient(recipientDomain);
                if (deliveryZone) {
                    log.verbose('Queue', 'Detected Zone %s for %s:%s by recipient %s', deliveryZone, id, recipient, recipientDomain);
                }
            }

            // try to route by origin address
            if (!deliveryZone && envelope.origin) {
                deliveryZone = sendingZone.findByOrigin(envelope.origin);
                if (deliveryZone) {
                    log.verbose('Queue', 'Detected Zone %s for %s:%s by origin %s', deliveryZone, id, recipient, envelope.origin);
                }
            }

            // still nothing, use default
            if (!deliveryZone) {
                deliveryZone = this.options.defaultZone || 'default';
            }

            let routing = {
                recipient,
                deliveryZone
            };

            plugins.handler.runHooks('queue:route', [envelope, routing], err => {
                if (err) {
                    return callback(err);
                }
                recipient = routing.recipient;
                deliveryZone = routing.deliveryZone;

                const mxData = routing.mxData || {};

                seq++;
                let date = new Date();
                let deliverySeq = (seq < 0x100 ? '0' : '') + (seq < 0x10 ? '0' : '') + seq.toString(16);
                let delivery = {
                    id,
                    seq: deliverySeq,

                    // Actual delivery data
                    domain: recipientDomain,
                    sendingZone: deliveryZone,

                    // actual recipient address
                    recipient,

                    locked: false,
                    lockTime: 0,
                    assigned: 'no',

                    // earliest time to attempt delivery, defaults to now
                    queued: date,

                    // queued date might change but created should not
                    created: date,

                    // add sessionId
                    sessionId: envelope.sessionId
                };

                if (envelope.deferDelivery && envelope.deferDelivery > Date.now()) {
                    // Setup defer data
                    delivery._deferred = delivery._deferred || {
                        first: Date.now(),
                        count: 0
                    };
                    delivery._deferred.last = Date.now();
                    delivery._deferred.next = envelope.deferDelivery;
                    delivery._deferred.response = 'Deferred by router';

                    delivery.queued = new Date(envelope.deferDelivery);
                }

                if (holdUntil && delivery.queued < holdUntil) {
                    // shift() does not take it before releaseMessage() sets queued back
                    delivery.queued = holdUntil;
                }

                // Outbound relay specified
                ['mx', 'mxPort', 'mxAuth', 'mxSecure'].forEach(key => {
                    if (mxData[key]) {
                        delivery[key] = mxData[key];
                    }
                });

                if (mxData.skipSRS) {
                    delivery.skipSRS = true;
                }

                if (mxData.skipSTS) {
                    delivery.skipSTS = true;
                }

                documents.push(delivery);

                // emit an event about the new element
                ev.emit('queued', {
                    event: 'queued',
                    id: delivery.id + '.' + delivery.seq,
                    time: Date.now(),
                    zone: delivery.sendingZone,
                    messageId: envelope.messageId,
                    from: envelope.from,
                    recipient: delivery.recipient,
                    source: envelope.origin
                });

                inserted.push({
                    zone: delivery.sendingZone,
                    domain: recipientDomain,
                    deferred: !!envelope.deferDelivery
                });

                return setImmediate(processRecipients);
            });
        };

        processRecipients();
        return ev;
    }

    /**
     * Get next delivery for a Zone. If a domain is set then prefers messages to that domain
     *
     * @param {String} zone Identifier of the Sending Zone
     * @param {Object} [options] optional options objects
     * @param {String} [options.domain] If set prefer deliveries to that domain
     * @param {Boolean} [options.toDomainOnly] If true, then does not look for alternative deliveries once there are none left for the selected domain
     * @param {Function} callback Callback to run with the delivery object
     */
    shift(zone, options, callback) {
        if (!callback && typeof options === 'function') {
            callback = options;
            options = false;
        }

        if (this.closing) {
            // nothing to do here
            return callback(null, false);
        }

        zone = zone || this.options.defaultZone || 'default';
        options = options || {};

        if (this.cache.get('empty:' + zone)) {
            return setImmediate(() => callback(null, false));
        }

        let lockOwner = options.lockOwner || false;
        let getDomainConfig = options.getDomainConfig || (() => false);

        let collection = this.mongodb.collection(this.options.collection);
        let query = {
            sendingZone: zone,
            queued: {
                $lte: new Date()
            },
            locked: false,
            assigned: {
                $in: ['no', this.instanceId]
            }
        };
        let skipDomains = this.locks.listSkipDomains(zone) || [];
        // a domain that blocks every address of the zone could only be sent to from a blocked
        // address, so its deliveries wait until a block ends instead of being claimed here
        let zoneEntry = sendingZone.get(zone);
        let blockedDomains = zoneEntry ? zoneEntry.blockedDomains() : [];
        if (skipDomains.length || blockedDomains.length) {
            query.domain = {
                $nin: skipDomains.concat(blockedDomains)
            };
        }

        const findNext = async () => {
            for (;;) {
                let delivery;
                let pollError = null;
                try {
                    delivery = await collection.findOneAndUpdate(
                        query,
                        {
                            $set: {
                                locked: true,
                                lockTime: Date.now(),
                                assigned: this.instanceId
                            }
                        },
                        { returnDocument: 'after' }
                    );
                } catch (err) {
                    pollError = err;
                }

                if (this.options.logQueuePolling) {
                    plugins.handler.remotelog(delivery?.id || null, delivery?.seq || false, 'QUEUE_POLL', {
                        query,
                        match: !!delivery,
                        error: pollError && pollError.message
                    });
                }
                if (pollError) {
                    throw pollError;
                }

                if (!delivery) {
                    if (skipDomains.length) {
                        // The filtered domains may still have queued work. Let senders poll again when a lock is released.
                        if (!this.cache.get('skiplog:' + zone)) {
                            this.cache.set('skiplog:' + zone, true, 10 * 1000);
                            log.info('Queue', 'Zone "%s" is skipping domains at maxConnections: %s', zone, skipDomains.join(', '));
                        }
                    } else {
                        this.cache.set('empty:' + zone, true, this.emptyZoneCacheTtl);
                    }
                    return false;
                }

                let lockKey = 'lock ' + delivery.id + ' ' + delivery.seq;
                let maxConnections = Number(getDomainConfig(delivery.domain, 'maxConnections')) || 5;
                // Allow time to try multiple MX addresses before releasing the lock.
                let lockTtl = 60 * 60 * 1000;
                if (!this.locks.lock(lockKey, zone, delivery.domain, lockOwner, maxConnections, lockTtl)) {
                    continue;
                }

                delivery._lock = lockKey;
                let meta;
                try {
                    meta = await this.getMetaAsync(delivery.id);
                } catch (err) {
                    this.locks.release(lockKey);
                    throw err;
                }

                if (!meta) {
                    // The stored message is gone. Remove its delivery entries and poll again.
                    await collection.deleteMany({ id: delivery.id }).catch(() => false);
                    this.locks.release(lockKey);
                    plugins.handler.remotelog(delivery.id, false, 'DELETED', { reason: 'Not found from GridStore' });
                    continue;
                }

                for (const key of Object.keys(meta)) {
                    if (key !== 'sendingZone') {
                        delivery[key] = meta[key];
                    }
                }

                log.verbose('Queue', '%s.%s SHIFTED (key="%s" zone="%s")', delivery.id, delivery.seq, lockKey, zone);

                let recipient = (delivery.recipient || '').toLowerCase().trim();
                let suppressed = await this.mongodb
                    .collection('suppressionlist')
                    .findOne({ $or: [{ address: recipient }, { domain: delivery.domain.toLowerCase().trim() }] })
                    .catch(() => null);
                if (!suppressed) {
                    return delivery;
                }

                await this.releaseDeliveryAsync(delivery);
                log.info('Queue', '%s.%s DROP[suppressed] Recipient %s was found from suppression list', delivery.id, delivery.seq, delivery.recipient);

                let suppresskey = '';
                let suppressvalue = '';
                if (suppressed.address && recipient === suppressed.address) {
                    suppresskey = 'suppressed address';
                    suppressvalue = suppressed.address;
                } else if (suppressed.domain && delivery.domain === suppressed.domain) {
                    suppresskey = 'suppressed domain';
                    suppressvalue = suppressed.domain;
                }

                plugins.handler.remotelog(delivery.id, delivery.seq, 'DROP', {
                    reason: 'Recipient was found from suppression list',
                    recipient: delivery.recipient,
                    [suppresskey]: suppressvalue
                });
            }
        };

        setImmediate(() => findNext().then(delivery => callback(null, delivery), callback));
    }

    /**
     * Deletes a delivery or message group
     *
     * @param {String} id Queue ID
     * @param {String} [seq] Optional delivery sequence ID
     */
    remove(id, seq, callback) {
        let query = {
            id
        };

        // 'seq ' + id + ' ' + deliverySeq
        if (seq) {
            query.seq = seq;
        }

        // every delete operation gets an unique ID, so if we fail, we can release locked deliveries
        let deleteId = 'delete:' + crypto.randomBytes(10).toString('base64');

        let collection = this.mongodb.collection(this.options.collection);
        let cursor = collection.find(query, {
            projection: {
                _id: true,
                id: true,
                seq: true
            }
        });

        const removeDeliveries = async () => {
            for await (const delivery of cursor) {
                delivery._lock = 'lock ' + delivery.id + ' ' + delivery.seq;
                if (!this.locks.lock(delivery._lock, delivery.zoneName, false, deleteId, 0, 1 * 60 * 1000)) {
                    // can't delete, already locked by someone else
                    log.info('Delete', '%s.%s DELFAIL Delivery entry already locked, skipping', delivery.id, delivery.seq);
                    continue;
                }

                delivery.skipDelayDelete = true;
                try {
                    await this.releaseDeliveryAsync(delivery);
                } catch (err) {
                    log.error('Delete', '%s.%s DELERROR %s', delivery.id, delivery.seq, err.message);
                    emitGelf({
                        short_message: `${gelfCode('QUEUE_DELETE_FAILED')} Failed to delete delivery`,
                        _stack: err && err.stack ? err.stack : undefined,
                        _logger: 'Delete',
                        _delivery_id: delivery.id,
                        _delivery_seq: delivery.seq,
                        _zone: delivery.zoneName,
                        _failure_msg: err.message
                    });
                    continue;
                }

                log.info('Delete', '%s.%s DELSUCCESS Delivery entry deleted', delivery.id, delivery.seq);
                plugins.handler.remotelog(delivery.id, delivery.seq, 'DELETED', {
                    reason: 'Deletion requested from API'
                });
            }
        };

        setImmediate(() => {
            removeDeliveries().then(
                () => callback(),
                err => {
                    this.locks.releaseLockOwner(deleteId);
                    return callback(err);
                }
            );
        });
    }

    /**
     * Update a message entry
     *
     * @param {String} id Queue ID
     * @param {String} [seq] Optional delivery sequence ID
     */
    update(id, seq, update, callback) {
        let query = {
            id
        };

        if (seq) {
            query.seq = seq;
        }

        let collection = this.mongodb.collection(this.options.collection);
        collection.updateMany(query, update, { writeConcern: { w: 1 } }).then(result => callback(null, result.modifiedCount), callback);
    }

    /**
     * Retrieves a delivery by message ID and sequence number
     *
     * @param {String/Number} id Message ID
     * @param {String} seq Sequence number (0-padded hex, at least 3 symbols)
     * @param {Function} callback Returns the delivery object
     */
    getDelivery(id, seq, callback) {
        let collection = this.mongodb.collection(this.options.collection);
        collection.findOne({ id, seq }).then(item => callback(null, item || false), callback);
    }

    /**
     * Marks a delivery that failed for good, so it is only bounced, never delivered again
     *
     * @param {String} id Message id
     * @param {String} seq Delivery sequence
     * @param {Object} marker Bounce category and response
     * @param {Function} callback Run with true if the delivery still exists
     */
    markBounce(id, seq, marker, callback) {
        this.mongodb
            .collection(this.options.collection)
            .updateOne({ id, seq }, { $set: { _bounce: { category: marker.category, response: marker.response, time: Date.now() } } })
            .then(r => callback(null, !!r.matchedCount), callback);
    }

    /**
     * Records that the DSN of a delivery marked for a bounce is queued, so a retry of the bounce
     * does not queue another one
     *
     * @param {String} id Message id
     * @param {String} seq Delivery sequence
     * @param {String} dsnId Queue id of the DSN
     */
    async markBounceQueued(id, seq, dsnId) {
        await this.mongodb.collection(this.options.collection).updateOne({ id, seq, _bounce: { $exists: true } }, { $set: { '_bounce.dsn': dsnId } });
    }

    /**
     * Removes a delivery from the queue. This happens when a message is delivered or it bounces
     *
     * @param {Object} delivery Message object
     * @param {Function} callback Run once the message is removed from the queue
     */
    releaseDelivery(delivery, callback) {
        this.releaseDeliveryAsync(delivery).then(result => callback(null, result), callback);
    }

    /**
     * Bounces a delivery the GC removes for being queued longer than maxQueueTime
     *
     * @param {Object} deliveryEntry Delivery merged with its message metadata
     */
    async bounceExpiredAsync(deliveryEntry) {
        let { category, response, lastResponse, dsn } = deliveryEntry._bounce;

        deliveryEntry.headers = new Headers(deliveryEntry.headers || []);
        deliveryEntry.envelope = {
            from: deliveryEntry.from,
            to: deliveryEntry.recipient
        };
        if (dsn) {
            // the DSN was queued on an earlier try, only a later queue:bounce hook failed
            log.info('GC', '%s.%s DSN already queued as %s', deliveryEntry.id, deliveryEntry.seq, dsn);
        } else if (bounces.canSendBounce(deliveryEntry, { logName: 'GC' })) {
            // the same fields a sender passes with its BOUNCE command
            let bounce = {
                id: deliveryEntry.id,
                sessionId: deliveryEntry.sessionId,
                zone: deliveryEntry.sendingZone,
                interface: deliveryEntry.interface,
                from: deliveryEntry.from,
                to: deliveryEntry.recipient,
                seq: deliveryEntry.seq,
                headers: deliveryEntry.headers,
                returnPath: deliveryEntry.from,
                category,
                time: Date.now(),
                arrivalDate: deliveryEntry.created,
                response,
                lastResponse,
                fbl: deliveryEntry.fbl
            };

            // a bounce that could not be queued keeps the delivery for a later pass
            await new Promise((resolve, reject) => plugins.handler.runHooks('queue:bounce', [bounce, this.maildrop], err => (err ? reject(err) : resolve())));
        }

        log.info('GC', '%s.%s EXPIRED from=%s to=%s', deliveryEntry.id, deliveryEntry.seq, deliveryEntry.from, deliveryEntry.recipient);
        plugins.handler.remotelog(deliveryEntry.id, deliveryEntry.seq, 'DELETED', {
            reason: response,
            recipient: deliveryEntry.recipient
        });
    }

    async releaseDeliveryAsync(delivery) {
        let collection = this.mongodb.collection(this.options.collection);
        let file = null;
        let marked = false;

        // Only the last delivery of a message needs its body marked before it goes, so one read
        // decides, and only then is files_id looked up for the marker. Best effort: a failed mark
        // leaves the body to the coarse sweep, while keeping the delivery would send it again.
        try {
            let other = await collection.findOne({ id: delivery.id, seq: { $ne: delivery.seq } }, { projection: { _id: 1 } });
            if (!other) {
                file = await this.mongodb.collection(this.options.gfs + '.files').findOne({ filename: 'message ' + delivery.id }, { projection: { _id: 1 } });
                if (file) {
                    await promisify(this.markPending).call(this, file._id, 'deleting');
                    marked = true;
                }
            }
        } catch (err) {
            log.info('Queue', 'Failed to mark message %s before releasing its delivery. %s', delivery.id, err.message);
        }

        let entry;
        try {
            try {
                await collection.deleteOne({ id: delivery.id, seq: delivery.seq });
            } finally {
                this.locks.release(delivery._lock);
            }
            entry = await collection.findOne({ id: delivery.id }, { projection: { _id: 1 } });
        } catch (err) {
            if (marked) {
                // The collector finishes the release from the marker.
                gridfsPending.stopPending(file._id);
            }
            throw err;
        }

        if (entry) {
            if (marked) {
                // Another delivery appeared after the check, so the body stays. Left in place the
                // marker would expire and the collector would delete that delivery with the body.
                await new Promise(resolve =>
                    this.clearPending(
                        file._id,
                        err => {
                            if (err) {
                                log.info('Queue', 'Failed to clear the delete marker for message %s. %s', delivery.id, err.message);
                            }
                            resolve();
                        },
                        'deleting'
                    )
                );
            }
            return false;
        }

        log.verbose('Queue', 'Deleting unreferenced message %s', delivery.id);
        log.info(`Sender/${delivery.sendingZone}/${process.pid} All SMTP sessions end id=${delivery.sessionId}`);
        try {
            if (marked) {
                await promisify(this.deleteMarkedFile).call(this, file._id);
            } else {
                await promisify(this.removeMessage).call(this, delivery.id);
            }
            return true;
        } catch (err) {
            log.info('Queue', 'Failed to delete unreferenced message %s. %s', delivery.id, err.message);
            return false;
        }
    }

    /**
     * Method that marks a message as deferred. This message is removed from the active queued
     *
     * @param {Object} delivery Message object
     * @param {Number} ttl TTL in ms. Once this time is over the message is reinserted to queue
     * @param {Object} responseData SMTP response or description
     * @param {Function} callback Run once the message is removed from active queue
     */
    deferDelivery(delivery, ttl, responseData, callback) {
        // add metainfo about postponing the delivery

        const now = Date.now();

        let updates = {
            $set: {
                '_deferred.last': now,
                '_deferred.next': now + ttl,
                queued: new Date(now + ttl),
                locked: false
            },
            $inc: {
                '_deferred.count': 1
            }
        };

        if (!delivery._deferred) {
            updates.$set['_deferred.first'] = now;
        }

        if (responseData.releaseAfter) {
            let instanceAttempts = ((delivery._deferred && delivery._deferred.instanceAttempts) || 0) + 1;
            if (instanceAttempts >= responseData.releaseAfter) {
                // the next attempt goes to whichever instance polls first
                updates.$set.assigned = 'no';
                updates.$set['_deferred.instanceAttempts'] = 0;
                updates.$set['_deferred.releasedFrom'] = { instanceId: this.instanceId, address: responseData.address || false };
            } else {
                updates.$set['_deferred.instanceAttempts'] = instanceAttempts;
            }
        }

        if (responseData.response) {
            updates.$set['_deferred.response'] = responseData.response;
        }

        if (responseData.log) {
            updates.$set['_deferred.log'] = responseData.log;
        }

        if (responseData.updates && typeof responseData.updates === 'object') {
            Object.keys(responseData.updates).forEach(key => {
                if (key.charAt(0) === '$') {
                    if (!['$inc', '$mul'].includes(key)) {
                        return; // not allowed
                    }
                    // $inc etc.
                    updates[key] = Object.assign(updates[key] || {}, responseData.updates[key]);
                    return;
                }
                if (!updates.$set.hasOwnProperty(key)) {
                    updates.$set[key] = responseData.updates[key];
                }
            });
        }

        let collection = this.mongodb.collection(this.options.collection);
        collection.findOneAndUpdate({ id: delivery.id, seq: delivery.seq }, updates, { returnDocument: 'before' }).then(item => {
            // safe to remove the lock
            log.verbose('Queue', '%s.%s UNLOCK (key="%s")', delivery.id, delivery.seq, delivery._lock);
            this.locks.release(delivery._lock);

            if (item && !item._bounce) {
                let firstCheck = item._deferred?.first;
                let prevLastCheck = item._deferred?.last;
                let lastCheck = now;

                if (firstCheck && prevLastCheck) {
                    return this.getMeta(delivery.id, (err, meta) => {
                        if (err) {
                            // ignore
                            log.error('Queue', '%s.%s GET META %s', delivery.id, delivery.seq, err.message);
                            emitGelf({
                                short_message: `${gelfCode('QUEUE_META_FETCH_FAILED')} Failed to fetch delivery metadata`,
                                _stack: err && err.stack ? err.stack : undefined,
                                _logger: 'Queue',
                                _delivery_id: delivery.id,
                                _delivery_seq: delivery.seq,
                                _failure_msg: err.message
                            });
                            return callback(null, true);
                        }

                        let deliveryEntry = Object.assign(item, meta || {});
                        deliveryEntry.headers = new Headers(deliveryEntry.headers);

                        deliveryEntry.envelope = {
                            from: deliveryEntry.from,
                            to: deliveryEntry.recipient
                        };

                        if (!bounces.canSendBounce(deliveryEntry, { logName: 'Queue' })) {
                            return callback(null, true);
                        }

                        return plugins.handler.runHooks(
                            'queue:delayed',
                            [
                                Object.assign({}, deliveryEntry, responseData),
                                this.maildrop,
                                {
                                    first: firstCheck,
                                    prev: prevLastCheck,
                                    last: lastCheck
                                }
                            ],
                            err => {
                                if (err) {
                                    log.error('Queue', '%s.%s queue:delayed %s', deliveryEntry.id, deliveryEntry.seq, err.message);
                                    emitGelf({
                                        short_message: `${gelfCode('QUEUE_DELAYED_HOOK_FAILED')} queue:delayed hook failed`,
                                        _stack: err && err.stack ? err.stack : undefined,
                                        _logger: 'Queue',
                                        _delivery_id: deliveryEntry.id,
                                        _delivery_seq: deliveryEntry.seq,
                                        _failure_msg: err.message
                                    });
                                }

                                return callback(null, true);
                            }
                        );
                    });
                }
            }

            return callback(null, true);
        }, callback);
    }

    /**
     * Retrieves info about currently queued deliveries for a queue ID
     */
    getInfo(id, callback) {
        this.mongodb
            .collection(this.options.collection)
            .find({
                id
            })
            .sort({
                seq: 1
            })
            .toArray()
            .then(async deliveries => {
                if (!deliveries.length) {
                    return false;
                }

                let meta = await this.getMetaAsync(id);
                let curtime = Date.now();
                let messages = deliveries.map(delivery => {
                    let deferred = delivery.queued > curtime;
                    let message = {
                        id,
                        seq: delivery.seq,
                        zone: delivery.sendingZone,
                        recipient: delivery.recipient,
                        status: deferred ? 'DEFERRED' : 'QUEUED',
                        lock: this.locks.locks.get('lock ' + delivery.id + ' ' + delivery.seq)
                    };
                    if (deferred) {
                        message.deferred = delivery._deferred;
                    }
                    return message;
                });

                return { meta, messages };
            })
            .then(info => callback(null, info), callback);
    }

    /**
     * Removes message remains from the db
     */
    removeMessage(id, callback) {
        log.verbose('Queue', '%s REMOVE', id);
        this.mongodb
            .collection(this.options.gfs + '.files')
            .findOne({ filename: 'message ' + id }, { projection: { _id: 1 } })
            .then(entry => {
                if (!entry) {
                    return callback(null, false);
                }
                this.removeGridfsFile(entry._id, callback);
            }, callback);
    }

    /**
     * Makes the deliveries of a held message available to the senders
     *
     * Only the deliveries still held: one a router deferred past the hold keeps its own time.
     *
     * @param {String} id Message id
     * @param {Date} holdUntil The hold push() returned
     * @param {Function} callback
     */
    releaseMessage(id, holdUntil, callback) {
        let collection = this.mongodb.collection(this.options.collection);
        // updateMany is not a retryable write, so a primary change fails it; repeating it
        // touches only the deliveries still held
        let release = () => collection.updateMany({ id, queued: holdUntil }, { $set: { queued: new Date() } });
        release()
            .catch(release)
            .then(() => callback(), callback);
    }

    /**
     * Removes a message whose client was not told it is queued, with its deliveries
     *
     * The files document goes first: from then on shift() drops any delivery of the message, so
     * the deliveries and chunks deleted after it no longer race a sender.
     *
     * @param {String} id Message id
     * @param {ObjectId} filesId Identifier of the GridFS file
     * @param {Function} callback
     */
    discardMessage(id, filesId, callback) {
        log.verbose('Queue', '%s DISCARD', id);
        this.markPending(filesId, 'deleting', err => {
            if (err) {
                return callback(err);
            }
            this.deleteMarkedFile(filesId, callback, id);
        });
    }

    /**
     * Deletes a GridFS file in an order that leaves an interruption recoverable
     *
     * GridFSBucket.delete() removes the files document and then the chunks with no transaction
     * around the pair, so a process that dies in between leaves chunks that only files_id names.
     * The marker records files_id first, so the collector can finish the delete from it.
     *
     * @param {ObjectId} filesId Identifier of the GridFS file
     * @param {Function} callback
     */
    removeGridfsFile(filesId, callback) {
        this.markPending(filesId, 'deleting', err => {
            if (err) {
                return callback(err);
            }
            this.deleteMarkedFile(filesId, callback);
        });
    }

    /**
     * Deletes a GridFS file whose 'deleting' marker is already written
     *
     * The files document goes before the chunks. A reader that opens the body in between then
     * fails with FileNotFound, while a files document without chunks would read as an empty
     * message without an error.
     *
     * @param {ObjectId} filesId Identifier of the GridFS file
     * @param {Function} callback
     * @param {String} [id] Message id whose deliveries go between the files document and the chunks
     */
    deleteMarkedFile(filesId, callback, id) {
        this.mongodb
            .collection(this.options.gfs + '.files')
            .deleteOne({ _id: filesId })
            .then(() => id && this.mongodb.collection(this.options.collection).deleteMany({ id }))
            .then(() => this.mongodb.collection(this.options.gfs + '.chunks').deleteMany({ files_id: filesId }))
            .then(
                () =>
                    this.clearPending(
                        filesId,
                        pendingErr => {
                            if (pendingErr) {
                                // The file is gone; only the marker removal failed. The GC sees a
                                // 'deleting' marker with no files document and drops it.
                                log.info('Queue', 'Failed to clear the delete marker for %s. %s', filesId, pendingErr.message);
                            }
                            callback(null, true);
                        },
                        'deleting'
                    ),
                err => {
                    gridfsPending.stopPending(filesId);
                    callback(err);
                }
            );
    }

    /**
     * Releases the locks of a queue client that disconnected, in memory and on the deliveries
     * it had claimed, so these can be retried at once instead of after the GC lock timeout
     *
     * @param {String} lockOwner Client ID
     * @param {Function} [callback] Run with the number of deliveries unlocked
     */
    releaseLockOwner(lockOwner, callback) {
        callback = callback || (() => false);

        let deliveries = this.locks
            .releaseLockOwner(lockOwner)
            .map(key => key.split(' '))
            .filter(parts => parts.length === 3 && parts[0] === 'lock')
            .map(parts => ({ id: parts[1], seq: parts[2] }));

        if (!deliveries.length) {
            return setImmediate(() => callback(null, 0));
        }

        let release = this.mongodb
            .collection(this.options.collection)
            .updateMany({ $or: deliveries, locked: true, assigned: this.instanceId }, { $set: { locked: false, lockTime: 0 } }, { writeConcern: { w: 1 } })
            .then(
                result => {
                    if (result.modifiedCount) {
                        log.info('Queue', 'Released %s locked deliveries of disconnected client %s', result.modifiedCount, lockOwner);
                    }
                    callback(null, result.modifiedCount);
                },
                err => {
                    log.error('Queue', 'Failed to release locked deliveries of disconnected client %s. %s', lockOwner, err.message);
                    emitGelf({
                        short_message: `${gelfCode('QUEUE_LOCK_RELEASE_FAILED')} Failed to release locked deliveries of disconnected client`,
                        _stack: err && err.stack ? err.stack : undefined,
                        _logger: 'Queue',
                        _lock_owner: lockOwner,
                        _failure_msg: err.message
                    });
                    callback(err);
                }
            )
            .finally(() => this.lockReleases.delete(release));
        this.lockReleases.add(release);
    }

    /**
     * Hands the unlocked deliveries of the given zones that this instance holds back to the shared
     * pool, so another instance can deliver them. For zones this instance does not deliver itself.
     *
     * @param {String[]} zones Zone names
     */
    async releaseZoneAssignments(zones) {
        let names = [...new Set(zones.flatMap(zone => [zone, zone.toLowerCase()]))];
        let result = await this.mongodb
            .collection(this.options.collection)
            .updateMany({ sendingZone: { $in: names }, assigned: this.instanceId, locked: false }, { $set: { assigned: 'no' } });
        return result.modifiedCount;
    }

    /**
     * Bounces and removes the deliveries matching query that were queued longer than maxQueueTime
     */
    async expireDeliveries(query, maxQueueTime) {
        if (!(maxQueueTime > 0)) {
            return;
        }

        // Release messages queued longer than allowed
        let releaseObjectId = ObjectId.createFromTime(Math.round((Date.now() - maxQueueTime) / 1000));
        await this.bounceAndRemove({ ...query, _id: { $lte: releaseObjectId } });
    }

    /**
     * Bounces and removes the deliveries matching query that no process is working on
     */
    async bounceAndRemove(query) {
        let collection = this.mongodb.collection(this.options.collection);
        let cursor = collection.find(
            {
                ...query,
                // skip messages that are currently being processed
                locked: false
            },
            {
                projection: {
                    _id: 1,
                    id: true,
                    seq: true,
                    assigned: true,
                    '_deferred.response': true,
                    _bounce: true
                }
            }
        );

        let delivery;
        while ((delivery = await cursor.next())) {
            try {
                await this.bounceAndRemoveDelivery(collection, delivery);
            } catch (err) {
                log.info('GC', 'Failed to cleaned up %s.%s from queue. %s', delivery.id, delivery.seq, err.message);
            }
        }
        await cursor.close();
    }

    async bounceAndRemoveDelivery(collection, delivery) {
        if (!delivery._bounce && !toBoolean(this.options.bounceExpired, true)) {
            // bounceExpired is off: an expired delivery is removed without a bounce
            return this.removeExpired(delivery);
        }

        let marker = delivery._bounce;
        if (!marker) {
            marker = { category: 'expired', response: 'Message was not delivered within the maximum queue time', time: Date.now() };
            let lastResponse = delivery._deferred && delivery._deferred.response;
            if (lastResponse) {
                marker.response += ', last error: ' + lastResponse;
                // the DSN reports the last reply as its Diagnostic-Code
                marker.lastResponse = lastResponse;
            }
        }

        // every GC runs this pass, so claim the row first: only its owner bounces and removes it
        let entry = await collection.findOneAndUpdate(
            { _id: delivery._id, locked: false },
            {
                $set: {
                    locked: true,
                    lockTime: Date.now(),
                    assigned: this.instanceId,
                    _bounce: marker
                }
            },
            { returnDocument: 'after' }
        );
        if (!entry) {
            return;
        }

        try {
            let meta = await this.getMetaAsync(delivery.id);
            if (meta) {
                await this.bounceExpiredAsync(Object.assign({}, entry, meta));
            }
        } catch (err) {
            if (bounces.bounceRetryExpired(entry._bounce, this.options.bounceRetryTime)) {
                bounces.logBounceDropped('GC', delivery, entry._bounce, err);
                await this.releaseDeliveryAsync(delivery);
                return;
            }
            // the delivery keeps its marker, unlocked, so the GC of any instance retries the bounce
            log.info('GC', '%s.%s Failed to bounce, keeping it for a later pass. %s', delivery.id, delivery.seq, err.message);
            await collection.updateOne(
                { _id: delivery._id, locked: true, assigned: this.instanceId },
                { $set: { locked: false, lockTime: 0, assigned: delivery.assigned || 'no' } }
            );
            return;
        }

        await this.removeExpired(delivery);
    }

    async removeExpired(delivery) {
        let deleted = await this.releaseDeliveryAsync(delivery);
        if (deleted) {
            log.info('GC', 'Cleaned up %s from queue', delivery.id);
        }
    }

    // the time comes from the database, so heartbeats of hosts with different clocks compare
    heartbeat() {
        return this.mongodb
            .collection(this.options.collection + '.instances')
            .updateOne({ _id: this.instanceId }, { $currentDate: { seen: true } }, { upsert: true });
    }

    /**
     * Returns the deliveries of instances that stopped sending heartbeats to the shared queue,
     * if queue.reclaimGoneInstances is set
     */
    async reclaimGoneOwners() {
        if (!this.reclaimGoneInstances) {
            return;
        }
        let collection = this.mongodb.collection(this.options.collection);
        let instances = this.mongodb.collection(this.options.collection + '.instances');
        let timeout = this.reclaimGoneInstancesAfter;

        // compared with the database clock, so a host whose clock is ahead cannot take a live instance for gone
        let silent = { $expr: { $lt: ['$seen', { $subtract: ['$$NOW', timeout] }] } };
        let lockedBefore = { $expr: { $lt: ['$lockTime', { $subtract: [{ $toLong: '$$NOW' }, timeout] }] } };

        let gone = await instances.find({ _id: { $ne: this.instanceId }, ...silent }).toArray();
        for (let owner of gone) {
            // an owner that has just come back keeps the locks it took since
            let r = await collection.updateMany(
                {
                    $or: [
                        { locked: false, assigned: owner._id },
                        { locked: true, assigned: owner._id, ...lockedBefore }
                    ]
                },
                { $set: { assigned: 'no', locked: false, lockTime: 0 } }
            );
            if (r.modifiedCount) {
                log.info('GC', 'Reclaimed %s deliveries of gone instance %s', r.modifiedCount, owner._id);
            }

            // a lock taken shortly before the owner went away is reclaimed by a later pass, which needs the entry
            if (await collection.findOne({ locked: true, assigned: owner._id }, { projection: { _id: 1 } })) {
                continue;
            }
            await instances.deleteOne({ _id: owner._id, ...silent });
        }
    }

    async clearGarbage() {
        let collection = this.mongodb.collection(this.options.collection);
        let r;

        // a failure here must not hold back lock expiry and cleanup below
        try {
            await this.reclaimGoneOwners();
        } catch (err) {
            log.error('GC', 'Failed to reclaim the deliveries of gone instances. %s', err.message);
            emitGelf({
                short_message: `${gelfCode('QUEUE_RECLAIM_FAILED')} Failed to reclaim the deliveries of gone instances`,
                _stack: err && err.stack ? err.stack : undefined,
                _logger: 'GC',
                _failure_msg: err.message
            });
        }

        // Clear message locks
        r = await collection.updateMany(
            {
                locked: true,
                assigned: this.instanceId,
                lockTime: {
                    // keep lockTTL on par with in-memory-locks (+1min)
                    $lte: Date.now() - 61 * 60 * 1000
                }
            },
            {
                $set: {
                    locked: false,
                    lockTime: 0
                }
            },
            {
                writeConcern: { w: 1 }
            }
        );

        if (r && r.modifiedCount) {
            log.verbose('GC', 'Released %s expired locks for queued messages', r.modifiedCount);
        }

        if (this.options.disableGC) {
            // nothing is removed, the markers of interrupted uploads and deletes included
            return;
        }

        // Finish uploads and deletes that were interrupted.
        await this.collectPendingGridfs();

        // a zone with its own maxQueueTime gets its own pass, every other delivery the global one
        let zoneTimes = [];
        for (let [name, zone] of sendingZone.list()) {
            if (typeof zone.maxQueueTime === 'number') {
                // deliveries store the zone name in lowercase, config keys may have capitals
                zoneTimes.push([name.toLowerCase().trim(), zone.maxQueueTime]);
            }
        }
        for (let [name, maxQueueTime] of zoneTimes) {
            await this.expireDeliveries({ sendingZone: name }, maxQueueTime);
        }
        await this.expireDeliveries({ sendingZone: { $nin: zoneTimes.map(([name]) => name) } }, sendingZone.getMaxQueueTime(this.options.maxQueueTime));

        // a failed delivery whose bounce could not be queued for bounceRetryTime gets one more try and
        // is then dropped, in every zone, also where maxQueueTime is 0
        let bounceRetryTime = bounces.getBounceRetryTime(this.options.bounceRetryTime);
        await this.bounceAndRemove({ '_bounce.time': { $lte: Date.now() - bounceRetryTime } });

        // The coarse pass collects by age: everything older than the oldest delivery, less a
        // grace. It catches what a marker could not, such as orphans from before markers existed
        // or a failed best-effort mark.

        // Find the oldest queued message
        let delivery = await collection.findOne(
            {},
            {
                sort: { _id: 1 },
                projection: {
                    _id: 1
                }
            }
        );

        let clearUntil;
        if (delivery) {
            clearUntil = delivery._id.getTimestamp().getTime();
        } else {
            // empty queue, so delete everything
            clearUntil = Date.now();
        }

        clearUntil -= gridfsPending.gcGracePeriod(this.options);

        await this.clearOldGridfs(ObjectId.createFromTime(Math.round(clearUntil / 1000)));
    }

    /**
     * Deletes GridFS files and chunks older than the watermark that nothing uses
     *
     * A slow upload can be older than the watermark, both while it arrives and once its
     * deliveries are queued, as files_id dates from when the upload opened. So a file is kept if
     * it has a marker, which belongs to an operation in flight or to the collector, or if
     * deliveries of its message are still queued.
     *
     * @param {ObjectId} untilObjectId Watermark, nothing newer is touched
     */
    async clearOldGridfs(untilObjectId) {
        let files = this.mongodb.collection(this.options.gfs + '.files');
        let chunks = this.mongodb.collection(this.options.gfs + '.chunks');
        let deliveries = this.mongodb.collection(this.options.collection);

        let keep = await this.mongodb.collection(this.options.gfs + '.pending').distinct('_id');
        let removedFiles = 0;

        let cursor = files.find({ _id: { $lte: untilObjectId, $nin: keep } }, { projection: { _id: 1, filename: 1 } });
        try {
            let batch = [];
            let flush = async () => {
                let ids = batch.map(file => messageId(file.filename)).filter(id => id);
                let queued = new Set(ids.length ? await deliveries.distinct('id', { id: { $in: ids } }) : []);
                let unused = [];
                for (let file of batch) {
                    if (queued.has(messageId(file.filename))) {
                        keep.push(file._id);
                    } else {
                        unused.push(file._id);
                    }
                }
                batch = [];
                if (unused.length) {
                    let r = await files.deleteMany({ _id: { $in: unused } });
                    removedFiles += (r && r.deletedCount) || 0;
                }
            };
            while (await cursor.hasNext()) {
                batch.push(await cursor.next());
                if (batch.length >= 1000) {
                    await flush();
                }
            }
            await flush();
        } finally {
            await cursor.close();
        }

        if (removedFiles) {
            log.info('GC', 'Cleared %s expired files from GridStore', removedFiles);
        }

        // chunks are dated by their own insert, so the early chunks of a slow upload are old too
        let r = await chunks.deleteMany({ _id: { $lte: untilObjectId }, files_id: { $nin: keep } });
        if (r && r.deletedCount) {
            log.info('GC', 'Cleared %s expired chunks from GridStore', r.deletedCount);
        }
    }

    /**
     * Finishes GridFS uploads and deletes that an interrupted process left half done
     *
     * Read expired markers rather than scanning chunks for reachability. Each marker carries
     * the deadline established by its owner, so a collector does not have to derive expiry
     * from local timeout settings or from whether the operation is still writing chunks.
     *
     * A 'deleting' marker is written only by a release that saw no other delivery, or by a
     * delete that has already decided to drop the message, so deliveries still queued under it
     * are leftovers of the interrupted operation and go with the body. So are the deliveries of
     * a held 'writing' marker, whose client was never told the message is queued. A 'writing'
     * marker without 'held' whose body has deliveries was handed over, and only the marker goes.
     *
     * The files document goes before the deliveries: once it is gone, shift drops any delivery
     * of the message it meets instead of sending it, so the deliveries are no longer racing a
     * sender. That also covers deliveries this collector cannot reach any more, because only
     * the files document maps the marker to a message id.
     */
    async collectPendingGridfs() {
        let deliveries = this.mongodb.collection(this.options.collection);
        let files = this.mongodb.collection(this.options.gfs + '.files');
        let chunks = this.mongodb.collection(this.options.gfs + '.chunks');
        let pending = this.mongodb.collection(this.options.gfs + '.pending');

        let cursor = pending.find(gridfsPending.EXPIRED);
        let repaired = 0;

        try {
            while (await cursor.hasNext()) {
                let marker = await cursor.next();

                // Per marker, so one transient Mongo failure costs that marker a pass rather
                // than every marker behind it. A failure here also leaves the marker in place,
                // because its removal is the last step inside the try, so the work is retried
                // rather than forgotten.
                try {
                    // Only one collector may own cleanup, and a renewal after the cursor
                    // read must win before anything is deleted. Keep the original state for
                    // recovery; the claim expires so failed cleanup can be retried.
                    let claim = new ObjectId();
                    let claimed = await pending.updateOne(Object.assign({ _id: marker._id, state: marker.state }, gridfsPending.EXPIRED), [
                        { $set: { collecting: claim, expires: gridfsPending.deadline() } }
                    ]);
                    if (!claimed.matchedCount) {
                        continue;
                    }
                    let file = await files.findOne({ _id: marker._id }, { projection: { _id: 1, filename: 1 } });
                    let id = file && messageId(file.filename);

                    if (file && !id) {
                        // A file this collector cannot name is left alone rather than guessed at.
                        // Nothing names one this way today, so a line here means the convention has drifted.
                        log.info('GC', 'Cannot map %s to a message id, leaving the file alone', file.filename);
                        await pending.updateOne({ _id: marker._id, collecting: claim }, { $unset: { collecting: 1 } });
                        continue;
                    }

                    if (id && marker.state !== 'deleting' && !marker.held && (await deliveries.findOne({ id }, { projection: { _id: 1 } }))) {
                        await pending.deleteOne({ _id: marker._id, collecting: claim });
                        continue;
                    }

                    if (file) {
                        await files.deleteOne({ _id: marker._id });
                    }
                    if (id && (marker.state === 'deleting' || marker.held)) {
                        await deliveries.deleteMany({ id });
                    }
                    // Without a files document the marker alone still names the chunks.
                    await chunks.deleteMany({ files_id: marker._id });
                    repaired++;

                    // Both the body and all its chunks are gone. Remove the claim last so a
                    // failed repair remains discoverable and can be retried on a later pass.
                    await pending.deleteOne({ _id: marker._id, collecting: claim });
                } catch (err) {
                    log.info('GC', 'Failed to finish interrupted GridFS operation %s. %s', marker._id, err.message);
                }
            }
        } finally {
            // A delete failing mid-loop must not leave the cursor open on the server, and a
            // close that fails must not replace the error that got us here.
            try {
                await cursor.close();
            } catch (err) {
                log.info('GC', 'Failed to close the pending cursor. %s', err.message);
            }
        }

        if (repaired) {
            log.info('GC', 'Finished %s interrupted GridFS operation(s)', repaired);
        }
    }

    /**
     * Method that perdiodically checks and removes garbage
     */
    checkGarbage() {
        clearTimeout(this.garbageTimer);
        let startTimer = Date.now();
        this.clearGarbage()
            .then(() => {
                this.garbageTimer = setTimeout(() => this.checkGarbage(), 60 * 1000);
                this.garbageTimer.unref();
            })
            .catch(err => {
                let timeDiff = (Date.now() - startTimer) / 1000;
                log.error('GC', '[%ss] %s', timeDiff, err.message);
                emitGelf({
                    short_message: `${gelfCode('QUEUE_GC_FAILED')} Garbage collection failed`,
                    _stack: err && err.stack ? err.stack : undefined,
                    _logger: 'GC',
                    _duration_s: timeDiff,
                    _failure_msg: err.message
                });
                this.garbageTimer = setTimeout(() => this.checkGarbage(), 5 * 60 * 1000);
                this.garbageTimer.unref();
            });
    }

    async queueCounterUpdate() {
        clearTimeout(this.queueCounterTimer);

        blacklistedGauge.set(this.blacklist.count());

        try {
            let date = new Date();
            let collection = this.mongodb.collection(this.options.collection);
            let queued = await collection.countDocuments({ queued: { $lte: date } });
            let deferred = await collection.countDocuments({ queued: { $gt: date } });
            queueSizeGauge.set({ type: 'queued' }, queued);
            queueSizeGauge.set({ type: 'deferred' }, deferred);
        } catch (err) {
            log.error('Queue', 'Error fetching counters: %s', err.message);
            emitGelf({
                short_message: `${gelfCode('QUEUE_COUNTERS_FAILED')} Failed to fetch queue counters`,
                _stack: err && err.stack ? err.stack : undefined,
                _logger: 'Queue',
                _failure_msg: err.message
            });
        }

        this.queueCounterTimer = setTimeout(() => this.queueCounterUpdate(), 10 * 1000);
        this.queueCounterTimer.unref();
    }

    /**
     * Whether this instance reports the backlog gauges, zonemta_pickup_delay_buckets and
     * zonemta_deferred_age_buckets. With queue.backlogMetrics 'auto' only instances that have
     * queue processing disabled report them: delivery runs elsewhere and these show how far
     * behind it is, with one scan per intake instance instead of one per sender
     */
    backlogMetricsEnabled() {
        let setting = this.options.backlogMetrics;
        if (setting === undefined || setting === null || setting === 'auto') {
            return !config.queueServer.enabled;
        }
        let enabled = toBoolean(setting, null);
        if (enabled === null) {
            log.warn('Config', 'Invalid value %s for queue.backlogMetrics, using "auto"', JSON.stringify(setting));
            return !config.queueServer.enabled;
        }
        return enabled;
    }

    async pickupDelayUpdate() {
        clearTimeout(this.pickupDelayTimer);

        // empty until sendingZone.init() has run
        let zones = Array.from(sendingZone.list().keys());
        if (zones.length) {
            try {
                let now = new Date();
                let branches = PICKUP_DELAY_BUCKETS.filter(b => b.maxSec !== null).map(b => ({
                    case: { $lte: ['$waitSec', b.maxSec] },
                    then: b.label
                }));
                // the $match fits the partial deferred_age index, which holds only the deferred rows
                let rows = await this.mongodb
                    .collection(this.options.collection)
                    .aggregate([
                        { $match: { sendingZone: { $in: zones }, queued: { $lte: now }, locked: false } },
                        {
                            $project: {
                                sendingZone: 1,
                                attempt: { $cond: [{ $gte: [{ $ifNull: ['$_deferred.count', 0] }, 1] }, 'retry', 'first'] },
                                waitSec: { $divide: [{ $subtract: [now, '$queued'] }, 1000] }
                            }
                        },
                        {
                            $group: {
                                _id: {
                                    zone: '$sendingZone',
                                    attempt: '$attempt',
                                    bucket: { $switch: { branches, default: PICKUP_DELAY_BUCKETS[PICKUP_DELAY_BUCKETS.length - 1].label } }
                                },
                                count: { $sum: 1 }
                            }
                        }
                    ])
                    .toArray();

                pickupDelayGauge.reset();
                zones.forEach(zone =>
                    ['first', 'retry'].forEach(attempt => PICKUP_DELAY_BUCKETS.forEach(b => pickupDelayGauge.set({ zone, attempt, bucket: b.label }, 0)))
                );
                rows.forEach(row => pickupDelayGauge.set(row._id, row.count));
            } catch (err) {
                log.error('Queue', 'Error fetching pickup delay buckets: %s', err.message);
                emitGelf({
                    short_message: `${gelfCode('QUEUE_COUNTERS_FAILED')} Failed to fetch pickup delay buckets`,
                    _stack: err && err.stack ? err.stack : undefined,
                    _logger: 'Queue',
                    _failure_msg: err.message
                });
            }
        }

        this.pickupDelayTimer = setTimeout(() => this.pickupDelayUpdate(), this.backlogMetricsInterval);
        this.pickupDelayTimer.unref();
    }

    async deferredAgeUpdate() {
        clearTimeout(this.deferredAgeTimer);

        // empty until sendingZone.init() has run
        let zones = Array.from(sendingZone.list().keys());
        if (zones.length) {
            try {
                let now = new Date();
                let branches = DEFERRED_AGE_BUCKETS.filter(b => b.maxMin !== null).map(b => ({
                    case: { $lte: ['$ageMin', b.maxMin] },
                    then: b.label
                }));
                let rows = await this.mongodb
                    .collection(this.options.collection)
                    .aggregate([
                        { $match: { sendingZone: { $in: zones }, '_deferred.count': { $gte: 1 } } },
                        { $project: { _id: 0, sendingZone: 1, ageMin: { $divide: [{ $subtract: [now, '$created'] }, 60 * 1000] } } },
                        {
                            $group: {
                                _id: {
                                    zone: '$sendingZone',
                                    bucket: { $switch: { branches, default: DEFERRED_AGE_BUCKETS[DEFERRED_AGE_BUCKETS.length - 1].label } }
                                },
                                count: { $sum: 1 }
                            }
                        }
                    ])
                    .toArray();

                deferredAgeGauge.reset();
                zones.forEach(zone => DEFERRED_AGE_BUCKETS.forEach(b => deferredAgeGauge.set({ zone, bucket: b.label }, 0)));
                rows.forEach(row => deferredAgeGauge.set(row._id, row.count));
            } catch (err) {
                log.error('Queue', 'Error fetching deferred age buckets: %s', err.message);
                emitGelf({
                    short_message: `${gelfCode('QUEUE_COUNTERS_FAILED')} Failed to fetch deferred age buckets`,
                    _stack: err && err.stack ? err.stack : undefined,
                    _logger: 'Queue',
                    _failure_msg: err.message
                });
            }
        }

        this.deferredAgeTimer = setTimeout(() => this.deferredAgeUpdate(), this.backlogMetricsInterval);
        this.deferredAgeTimer.unref();
    }

    /**
     * Starts periodic tasks
     */
    startPeriodicCheck() {
        this.stopPeriodicCheck();

        this.garbageTimer = setTimeout(() => this.checkGarbage(), 60 * 1000);
        this.garbageTimer.unref();

        this.queueCounterTimer = setTimeout(() => this.queueCounterUpdate(), 10 * 1000);
        this.queueCounterTimer.unref();

        if (this.backlogMetricsEnabled()) {
            this.pickupDelayTimer = setTimeout(() => this.pickupDelayUpdate(), this.backlogMetricsInterval);
            this.pickupDelayTimer.unref();
            this.deferredAgeTimer = setTimeout(() => this.deferredAgeUpdate(), this.backlogMetricsInterval);
            this.deferredAgeTimer.unref();
        }
        this.blacklist.start();
    }

    /**
     * Stops periodic tasks
     */
    stopPeriodicCheck() {
        clearTimeout(this.garbageTimer);
        clearTimeout(this.queueCounterTimer);
        clearTimeout(this.pickupDelayTimer);
        clearTimeout(this.deferredAgeTimer);
        this.blacklist.stop();
        this.garbageTimer = null;
    }

    listQueued(zone, type, sort, start, maxItems, callback) {
        sort = sort || {
            _id: 1
        };

        start = start || 0;

        let query = {
            sendingZone: zone,
            queued: {
                [type === 'deferred' ? '$gt' : '$lte']: new Date()
            }
        };

        this.mongodb
            .collection(this.options.collection)
            .find(query)
            .project({
                id: 1,
                sendingZone: 1,
                recipient: 1,
                queued: 1,
                created: 1,
                '_deferred.count': 1
            })
            .sort(sort)
            .skip(start)
            .limit(maxItems)
            .toArray()
            .then(entries =>
                entries.map(entry => ({
                    id: entry.id,
                    zone: entry.sendingZone,
                    recipient: entry.recipient,
                    created: entry.created.toISOString(),
                    queued: entry.queued.toISOString(),
                    deferred: entry._deferred?.count || 0
                }))
            )
            .then(entries => callback(null, entries), callback);
    }

    count(zones, type, callback) {
        zones = [].concat(zones || []);

        let result = {
            entries: [],
            rows: 0
        };

        if (!zones || !zones.length) {
            return callback(null, result);
        }

        const collection = this.mongodb.collection(this.options.collection);
        const counts = zones.map(async zone => {
            let count = await collection.countDocuments({
                sendingZone: zone,
                queued: {
                    [type === 'deferred' ? '$gt' : '$lte']: new Date()
                }
            });
            return { key: zone, value: count };
        });

        Promise.all(counts).then(entries => {
            result.entries = entries;
            result.rows = entries.reduce((sum, entry) => sum + entry.value, 0);
            return callback(null, result);
        }, callback);
    }

    /**
     * Stops all timers and closes database
     *
     */
    async stop() {
        this.closing = true;
        this.stopPeriodicCheck();
        clearInterval(this.heartbeatTimer);
        // a client that disconnected during shutdown is still releasing its rows
        await Promise.allSettled(this.lockReleases);
        if (db.mongoclient) {
            await db.mongoclient.close();
        }
    }

    /**
     * Creates the indexes listed in indexes.yaml
     *
     * createIndexes leaves an index that already exists alone, so nothing is dropped or rebuilt
     * here. A changed index gets a new name and the old one is dropped by the operator.
     *
     * @param {Array} indexes Entries of indexes.yaml
     */
    async ensureIndexes(indexes) {
        for (const [position, index] of indexes.entries()) {
            let collectionName = index.collection;
            if (index.key) {
                collectionName = this.options[index.key] + (collectionName ? '.' + collectionName : '');
            }
            let name = index.index.name;

            try {
                await this.mongodb.collection(collectionName).createIndexes([index.index]);
                log.verbose('mongo', 'Ensured index %s %s', position + 1, JSON.stringify(collectionName + '.' + name));
            } catch (err) {
                log.error('mongo', 'Failed creating index %s %s. %s', position + 1, JSON.stringify(collectionName + '.' + name), err.message);
                emitGelf({
                    short_message: `${gelfCode('QUEUE_INDEX_CREATE_FAILED')} Failed to create MongoDB index`,
                    _stack: err && err.stack ? err.stack : undefined,
                    _logger: 'mongo',
                    _index_pos: position + 1,
                    _collection: collectionName,
                    _index_name: name,
                    _failure_msg: err.message
                });
            }
        }
    }

    /**
     * Start periodic tasks (garbage collection and retrieveing deferred elements)
     *
     * @param {Function} callback Run once everything is started
     */
    init(callback) {
        const initialize = async () => {
            this.mongodb = db.senderDb;
            this.gridstore = new GridFSBucket(this.mongodb, {
                bucketName: this.options.gfs,
                chunkSizeBytes: chunkSizeBytes(this.options.gfsChunkSizeBytes)
            });

            await this.ensureIndexes(setupIndexes.indexes);
            log.info('mongo', 'Setup %s indexes', setupIndexes.indexes.length);

            // Release old locks assigned to this instance.
            let result = await this.mongodb.collection(this.options.collection).updateMany(
                { locked: true, assigned: this.instanceId },
                {
                    $set: {
                        locked: false,
                        lockTime: 0
                    }
                },
                { writeConcern: { w: 1 } }
            );
            if (result.modifiedCount) {
                log.verbose('GC', 'Released %s expired locks for queued messages', result.modifiedCount);
            }

            // runs until the Mongo client closes, so a draining instance is not taken for gone
            await this.heartbeat();
            this.heartbeatTimer = setInterval(() => {
                this.heartbeat().catch(err => log.error('Queue', 'Failed to store heartbeat for %s. %s', this.instanceId, err.message));
            }, HEARTBEAT_INTERVAL);
            this.heartbeatTimer.unref();
            try {
                await this.blacklist.reload();
            } catch (err) {
                log.error('Blacklist', 'Failed to load the blacklist. %s', err.message);
            }

            this.startPeriodicCheck();
        };

        db.connect(err => {
            if (err) {
                log.error('Queue', 'Could not initialize database: %s', err.message);
                emitGelf({
                    short_message: `${gelfCode('QUEUE_DB_INIT_FAILED')} Could not initialize queue database`,
                    full_message: err && err.stack ? err.stack : undefined,
                    _logger: 'Queue',
                    _error: err.message
                });
                return exitAfterFlush(1);
            }

            initialize().then(() => setImmediate(() => callback(null, true)), callback);
        });
    }

    generateId(callback) {
        setImmediate(() => callback(null, this.seqIndex.get()));
    }
}

// GridFS names the file `message <id>` and the queue keys on that id, which is the only link
// between the two.
function messageId(filename) {
    return typeof filename === 'string' && filename.indexOf('message ') === 0 ? filename.slice('message '.length) : null;
}

// Expose to the world
module.exports = MailQueue;
