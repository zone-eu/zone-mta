'use strict';

const log = require('npmlog');
const { toBoolean, toInteger } = require('./config-values');

// Marker bookkeeping for GridFS operations, shared by both queue implementations.
//
// GridFS keeps one file in two collections and writes or deletes them without a transaction.
// A marker, one per file with _id equal to files_id, records what a half-done operation needs
// to be finished by someone else, and lives only as long as that operation.
//
// GridFS writes chunks as they arrive but inserts the files document only when the upload
// finishes. A 'writing' marker records files_id before the first chunk, so an interrupted
// upload remains discoverable even if it never produces a files document. Its heartbeat
// continues through scanning, metadata updates and queue insertion, which write no chunks,
// and the marker is removed once the deliveries own the body.
//
// A push that holds its deliveries until the client is answered sets 'held' on the 'writing'
// marker and removes the marker before the answer. While a held marker exists the client has not
// been told the message is queued, so the collector takes such a message apart with its
// deliveries. A marker without 'held' comes from a writer that may already have answered, and
// the collector removes only the marker.
//
// A 'deleting' marker is written before the last delivery of a message goes, or before a
// message that is being dropped loses its files document, and removed after the chunks.
//
// Each marker carries an absolute deadline renewed by the process holding the operation.
// A collector in another process needs only that deadline and the clock; it does not need
// to know the writer's configuration. The clock is the MongoDB server's, both when a deadline
// is set and when it is compared, so hosts whose clocks disagree cannot take a live operation
// for an abandoned one. If the writer dies or its event loop stops running,
// its timer cannot renew the marker, so cleanup does not depend on a shutdown handler.

const HEARTBEAT_INTERVAL = 60 * 1000;

// The three-interval lease tolerates two missed beats before collection can claim an
// operation. A successful renewal extends it; an expired lease gives the collector ownership.
const MARKER_TTL = 3 * HEARTBEAT_INTERVAL;

// An intake, from the start of its upload to the answer, can be refused once it takes longer than
// queue.maxIntakeTime. The idle socket timeout resets on every byte, so it cannot bound a client
// that trickles. Off by default; a limit has to fit a Node timer.
const MAX_INTAKE_TIME = 2 ** 31 - 1;

// The coarse GC subtracts this from its watermark, and with an intake limit at least twice the
// limit. Files with a marker or with queued deliveries are kept whatever their age.
const GC_GRACE_PERIOD = 10 * 60 * 1000;

// Heartbeats in flight in this process, by marker id. Module level because the id is unique and
// because both queues, and the API path, hand the same marker between them.
const heartbeats = new Map();

function key(filesId) {
    return String(filesId);
}

// A deadline MARKER_TTL from now by the server clock, for a pipeline update
function deadline() {
    return { $add: ['$$NOW', MARKER_TTL] };
}

// Matches a marker whose deadline has passed by the server clock
const EXPIRED = { $expr: { $lte: ['$expires', '$$NOW'] } };

function writeMarker(mongodb, gfs, filesId, state, callback) {
    // Upserted rather than inserted: a delete of a file whose upload marker was never
    // cleared has to take the marker over instead of colliding with it.
    // An upsert against a claimed marker fails on its unique _id rather than taking
    // cleanup away from the collector.
    mongodb
        .collection(gfs + '.pending')
        .updateOne({ _id: filesId, collecting: { $exists: false } }, [{ $set: { state, expires: deadline() } }], { upsert: true })
        .then(() => callback(), callback);
}

/**
 * Pushes an existing marker's deadline forward, and reports whether there was one
 *
 * Deliberately not an upsert. The operation an id belongs to can be ended by a different process
 * than the one beating for it - a child hands its cleanup to the master over IPC - and a beat
 * that could create would raise the marker from the dead there and then go on beating for it
 * forever. Only extending means the beat has nothing to say once the marker is gone, which is
 * also how it learns to stop.
 */
function beat(mongodb, gfs, filesId, callback, held) {
    let update = { expires: deadline() };
    if (held) {
        update.held = true;
    }
    mongodb
        .collection(gfs + '.pending')
        .updateOne({ _id: filesId, collecting: { $exists: false } }, [{ $set: update }])
        .then(result => callback(null, !!result && result.matchedCount > 0), callback);
}

/**
 * Records that an upload or a delete is in flight, and starts its heartbeat
 *
 * @param {Object} mongodb Database handle
 * @param {String} gfs Bucket name, so the collection is <gfs>.pending
 * @param {ObjectId} filesId Identifier of the GridFS file
 * @param {String} state 'writing' or 'deleting'
 * @param {Function} callback
 * @param {Function} [onLost] Aborts an upload whose marker was claimed or removed
 */
function markPending(mongodb, gfs, filesId, state, callback, onLost) {
    writeMarker(mongodb, gfs, filesId, state, err => {
        if (err) {
            return callback(err);
        }

        stopPending(filesId);

        let timer = setInterval(() => {
            beat(mongodb, gfs, filesId, (err, found) => {
                // Stopping a timer does not cancel a Mongo request already in flight. An old
                // response must not stop a new operation's heartbeat or call its former owner.
                if (heartbeats.get(key(filesId)) !== timer) {
                    return;
                }
                if (err) {
                    // Leave the last deadline in place. Later beats can recover, but if no
                    // renewal succeeds before expiry the collector may claim the operation.
                    return log.info('Queue', 'Failed to refresh the marker for %s. %s', filesId, err.message);
                }
                if (!found) {
                    // The operation was completed elsewhere or claimed for collection.
                    stopPending(filesId);
                    if (onLost) {
                        onLost(new Error('GridFS operation lost its pending marker'));
                    }
                }
            });
        }, HEARTBEAT_INTERVAL);

        // Nothing here is worth holding the process open for.
        timer.unref();
        heartbeats.set(key(filesId), timer);

        callback();
    });
}

/**
 * Stops the heartbeat but leaves the marker, for an operation that failed partway
 *
 * The chunks it wrote are exactly what the collector is looking for, so the marker has to be
 * allowed to go stale rather than be taken back.
 *
 * @param {ObjectId} filesId Identifier of the GridFS file
 */
function stopPending(filesId) {
    let timer = heartbeats.get(key(filesId));
    if (timer) {
        clearInterval(timer);
        heartbeats.delete(key(filesId));
    }
}

/**
 * Removes the marker for a completed upload or delete, and stops its heartbeat
 *
 * @param {Object} mongodb Database handle
 * @param {String} gfs Bucket name, so the collection is <gfs>.pending
 * @param {ObjectId} filesId Identifier of the GridFS file
 * @param {Function} callback
 * @param {String} [state] Expected marker state
 */
function clearPending(mongodb, gfs, filesId, callback, state) {
    stopPending(filesId);
    let query = { _id: filesId, collecting: { $exists: false } };
    if (state) {
        // A delivery may be released before its upload caller clears the writing marker. That
        // caller must not remove the deleting marker now protecting the release.
        query.state = state;
    }
    mongodb
        .collection(gfs + '.pending')
        .deleteOne(query)
        .then(result => callback(!result.deletedCount ? new Error('GridFS operation lost its pending marker') : null), callback);
}

// values already warned about, so a bad setting is reported once and not for every message
const rejectedIntakeTimes = new Set();

/**
 * queue.maxIntakeTime in milliseconds, or 0 when there is no limit
 *
 * Unset, 0 and false turn the limit off. Anything else that is not a whole number of
 * milliseconds a timer can hold turns it off too, with a warning.
 */
function maxIntakeTime(options) {
    let value = options && options.maxIntakeTime;
    if (value === undefined || value === null || value === '' || value === 0 || toBoolean(value, true) === false) {
        return 0;
    }
    let limit = toInteger(value, false, { min: 1, max: MAX_INTAKE_TIME });
    if (limit === false) {
        let key = typeof value + ':' + String(value);
        if (!rejectedIntakeTimes.has(key)) {
            rejectedIntakeTimes.add(key);
            log.warn(
                'Queue',
                'Ignoring queue.maxIntakeTime=%j, expected a whole number of milliseconds up to %s, intake time is not limited',
                value,
                MAX_INTAKE_TIME
            );
        }
        return 0;
    }
    return limit;
}

function gcGracePeriod(options) {
    return Math.max(GC_GRACE_PERIOD, 2 * maxIntakeTime(options));
}

function intakeTimeout() {
    let err = new Error('Message transfer took too long, try again later');
    err.name = 'IntakeTimeout';
    err.responseCode = 451;
    return err;
}

// files_id is created when the upload opens, so its age is the age of the intake.
function intakeExpired(filesId, options) {
    let limit = maxIntakeTime(options);
    return !!limit && Date.now() - filesId.getTimestamp().getTime() > limit;
}

// Renew immediately before reporting storage success or handing the body to the queue.
// A claimed marker is fenced out even if the next interval has not fired yet.
// held marks the deliveries about to be inserted as held until the client is answered.
function renewPending(mongodb, gfs, filesId, callback, held) {
    beat(
        mongodb,
        gfs,
        filesId,
        (err, found) => {
            callback(err || (!found ? new Error('GridFS operation lost its pending marker') : null));
        },
        held
    );
}

module.exports = {
    deadline,
    EXPIRED,
    renewPending,
    markPending,
    clearPending,
    stopPending,
    maxIntakeTime,
    gcGracePeriod,
    intakeTimeout,
    intakeExpired,
    HEARTBEAT_INTERVAL,
    MARKER_TTL
};
