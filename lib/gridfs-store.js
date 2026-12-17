'use strict';

const gridfsPending = require('./gridfs-pending');
const openMessageUploadStream = require('./gridfs');

// Shared by the local API queue and the SMTP child's remote queue. The upload heartbeat
// continues after finish until the caller queues the message or explicitly releases it.
// options is the queue configuration: gfs names the bucket, maxIntakeTime, if set, bounds the upload.
module.exports = (queue, options, id, source, callback, onSourceError) => {
    let gfs = options.gfs;
    let store = openMessageUploadStream(queue.gridstore, id);

    // Chunk inserts in flight. A refused upload deletes its chunks only after the last one lands,
    // or a chunk written under the 'writing' marker would outlive the delete.
    let inserts = new Set();
    let chunks = store.chunks;
    store.chunks = Object.create(chunks);
    store.chunks.insertOne = (...args) => {
        let insert = chunks.insertOne(...args);
        let settled = () => inserts.delete(insert);
        inserts.add(insert);
        insert.then(settled, settled);
        return insert;
    };
    let returned = false;
    let failure;
    let intakeTimer;
    let marked = false;

    const done = err => {
        if (returned) {
            return;
        }
        returned = true;
        clearTimeout(intakeTimer);
        if (err) {
            source.unpipe(store);
            gridfsPending.stopPending(store.id);
        }
        callback(err, id, store.id);
    };

    // A refused message gets nothing more written for it, and what was written is deleted under a
    // 'deleting' marker without ever getting a files document.
    const discard = err => {
        gridfsPending.markPending(queue.mongodb, gfs, store.id, 'deleting', markErr => {
            if (markErr) {
                // The writing marker, or the collector that claimed it, still covers the chunks.
                return done(err);
            }
            Promise.allSettled(inserts)
                .then(() => queue.mongodb.collection(gfs + '.chunks').deleteMany({ files_id: store.id }))
                .then(
                    () => gridfsPending.clearPending(queue.mongodb, gfs, store.id, () => done(err), 'deleting'),
                    () => done(err)
                );
        });
    };

    // cause is 'source', 'timeout', 'store' (a chunk write failed) or 'lost' (collection claimed the marker).
    const abort = (err, cause) => {
        if (returned || failure) {
            return;
        }
        clearTimeout(intakeTimer);
        failure = err;
        source.unpipe(store);
        // Drops the data already queued in the upload, so no chunk insert starts after this.
        store.destroy();
        // Nothing reads the source once it is unpiped. Drain the rest so the client reaches
        // the end of its data and gets the answer.
        source.resume();
        if (onSourceError && (cause === 'source' || cause === 'timeout')) {
            onSourceError(err);
        }
        if (cause === 'lost') {
            // The collector owns the marker and takes the chunks apart, but a chunk that lands
            // after it did would be named by nothing. Delete what is left once the last insert
            // is in; the file is being collected anyway.
            return Promise.allSettled(inserts)
                .then(() => queue.mongodb.collection(gfs + '.chunks').deleteMany({ files_id: store.id }))
                .then(
                    () => done(err),
                    () => done(err)
                );
        }
        if (marked) {
            discard(err);
        }
        // Otherwise nothing was piped yet, and the pending marker write ends the upload.
    };

    source.once('error', err => abort(err, 'source'));

    let intakeLimit = gridfsPending.maxIntakeTime(options);
    if (intakeLimit) {
        intakeTimer = setTimeout(() => abort(gridfsPending.intakeTimeout(), 'timeout'), intakeLimit);
        intakeTimer.unref();
    }

    store.on('error', err => abort(err, 'store'));
    store.once('finish', () => {
        if (returned || failure) {
            return;
        }
        // The rest of the limit is checked before push.
        clearTimeout(intakeTimer);
        // The files document now exists, but a stored message without a delivery still
        // belongs to nobody. Keep the heartbeat running through scanning and queue insertion.
        // Return files_id so the caller can complete the marker only after that handoff succeeds.
        // Renew here as well: collection may have claimed the marker before the next beat.
        gridfsPending.renewPending(queue.mongodb, gfs, store.id, done);
    });

    // The pipe waits for the marker write, so hold the source until then. Callers normally
    // pass a paused stream, but a source already flowing would otherwise lose data while
    // Mongo acknowledges the marker.
    source.pause();

    // openUploadStream assigns files_id immediately, but GridFS does not insert the files
    // document until finish. Write the marker before piping the first chunk so the collector
    // can distinguish an abandoned upload from a live one throughout that window.
    gridfsPending.markPending(
        queue.mongodb,
        gfs,
        store.id,
        'writing',
        err => {
            if (returned) {
                gridfsPending.stopPending(store.id);
                return;
            }
            if (failure) {
                // Refused before the first chunk, so only the marker is left to remove.
                if (err) {
                    return done(failure);
                }
                return gridfsPending.clearPending(queue.mongodb, gfs, store.id, () => done(failure), 'writing');
            }
            if (err) {
                // Nothing was piped into the upload, and nobody will end the unused handle now.
                store.destroy();
                return done(err);
            }
            marked = true;
            source.pipe(store);
        },
        err => abort(err, 'lost')
    );
};
