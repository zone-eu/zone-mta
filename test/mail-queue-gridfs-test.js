'use strict';

const test = require('node:test');
const assert = require('node:assert');

// GridFS uploads and deletes are two non-atomic sequences, and an interruption in either used to
// leave chunks that nothing names: files_id is their only link and it is recorded nowhere else.
// A marker document written before each sequence and removed after it is what makes the state
// recoverable, and what lets the collector tell an unfinished upload from a finished one.

const config = require('@zone-eu/wild-config');
config.dbs = config.dbs || {};

const { Writable, PassThrough } = require('stream');
const { ObjectId } = require('mongodb');
const PluginHandler = require('@zone-eu/wild-plugins');

const MailQueue = require('../lib/mail-queue');
const plugins = require('../lib/plugins');
const gridfsPending = require('../lib/gridfs-pending');

const GFS = 'mail';
const MINUTE = 60 * 1000;

// The driver ignores a callback argument, so code that passes one would wait forever.
function noCallback(args) {
    assert.ok(!args.some(arg => typeof arg === 'function'), 'the MongoDB driver takes no callbacks');
}

// Enough of a Mongo collection to drive the paths under test, over plain arrays.
function fakeDb(state) {
    let calls = [];

    let operators = {
        $exists: (value, want) => (value !== undefined) === want,
        $ne: (value, want) => String(value) !== String(want),
        $lte: (value, want) => value <= want,
        $in: (value, want) => want.some(entry => String(entry) === String(value)),
        $nin: (value, want) => !want.some(entry => String(entry) === String(value))
    };

    // the aggregation expressions the marker code sends, with $$NOW as the server clock
    let evaluate = (doc, expr) => {
        if (expr === '$$NOW') {
            return new Date();
        }
        if (typeof expr === 'string' && expr[0] === '$') {
            return doc[expr.slice(1)];
        }
        if (expr && typeof expr === 'object' && '$add' in expr) {
            let [date, ms] = expr.$add.map(arg => evaluate(doc, arg));
            return new Date(date.getTime() + ms);
        }
        if (expr && typeof expr === 'object' && '$lte' in expr) {
            let [a, b] = expr.$lte.map(arg => evaluate(doc, arg));
            return a <= b;
        }
        return expr;
    };

    let applyUpdate = (doc, update) => {
        if (Array.isArray(update)) {
            for (let stage of update) {
                for (let [field, expr] of Object.entries(stage.$set)) {
                    doc[field] = evaluate(doc, expr);
                }
            }
            return;
        }
        Object.assign(doc, update.$set);
        for (let field of Object.keys(update.$unset || {})) {
            delete doc[field];
        }
    };

    let match = (doc, query) => {
        for (let key of Object.keys(query)) {
            let want = query[key];
            if (key === '$expr') {
                if (!evaluate(doc, want)) {
                    return false;
                }
                continue;
            }
            if (want && typeof want === 'object' && !(want instanceof Date) && Object.keys(want).some(op => op in operators)) {
                if (!Object.keys(want).every(op => operators[op](doc[key], want[op]))) {
                    return false;
                }
            } else if (String(doc[key]) !== String(want)) {
                return false;
            }
        }
        return true;
    };

    let collection = name => {
        let key = typeof name === 'string' && name.indexOf(GFS + '.') === 0 ? name.slice(GFS.length + 1) : 'queue';
        state[key] = state[key] || [];
        let rows = () => state[key];

        return {
            updateMany: async () => ({ modifiedCount: 0 }),
            find(query) {
                let found = rows()
                    .filter(doc => match(doc, query))
                    .map(doc => Object.assign({}, doc));
                let i = 0;
                return {
                    hasNext: async () => i < found.length,
                    next: async () => found[i++],
                    toArray: async () => found.slice(i),
                    close: async () => true
                };
            },
            async distinct(field, query) {
                let values = rows()
                    .filter(doc => match(doc, query || {}))
                    .map(doc => doc[field]);
                return values.filter((value, i) => values.findIndex(other => String(other) === String(value)) === i);
            },
            async findOne(query, ...rest) {
                noCallback(rest);
                return rows().find(doc => match(doc, query)) || null;
            },
            async deleteMany(query, ...rest) {
                noCallback(rest);
                calls.push({ op: 'deleteMany', name, query });
                let kept = rows().filter(doc => !match(doc, query));
                let removed = rows().length - kept.length;
                state[key] = kept;
                return { deletedCount: removed };
            },
            async deleteOne(query, ...rest) {
                noCallback(rest);
                calls.push({ op: 'deleteOne', name, query });
                let index = rows().findIndex(doc => match(doc, query));
                if (index >= 0) {
                    rows().splice(index, 1);
                }
                return { deletedCount: index >= 0 ? 1 : 0 };
            },
            async updateOne(query, update, opts, ...rest) {
                noCallback([opts, ...rest]);
                calls.push({ op: 'updateOne', name, query, update });
                let found = rows().find(doc => match(doc, query));
                if (found) {
                    applyUpdate(found, update);
                } else if (opts && opts.upsert) {
                    if (rows().some(doc => String(doc._id) === String(query._id))) {
                        throw Object.assign(new Error('duplicate key'), { code: 11000 });
                    }
                    let doc = { _id: query._id };
                    applyUpdate(doc, update);
                    rows().push(doc);
                }
                return { matchedCount: found ? 1 : 0, upsertedCount: !found && opts && opts.upsert ? 1 : 0 };
            }
        };
    };

    return { db: { collection }, calls };
}

function makeQueue(state, options) {
    let queue = new MailQueue(Object.assign({ gfs: GFS }, options));
    let { db, calls } = fakeDb(state);
    queue.mongodb = db;
    return { queue, calls };
}

// A marker carries the moment it stops being anybody's, so these are deadlines, not birthdays.
let dead = () => new Date(Date.now() - 60 * MINUTE);
let beating = () => new Date(Date.now() + 3 * MINUTE);

test('collector removes the chunks of an upload that never produced a files document', (_t, finishTest) => {
    let state = {
        files: [],
        chunks: [
            { files_id: 'a', n: 0 },
            { files_id: 'a', n: 1 },
            { files_id: 'b', n: 0 }
        ],
        pending: [{ _id: 'a', state: 'writing', expires: dead() }]
    };
    let { queue } = makeQueue(state);

    queue
        .collectPendingGridfs()
        .then(() => {
            assert.deepEqual(state.chunks, [{ files_id: 'b', n: 0 }]);
            assert.equal(state.pending.length, 0);
            finishTest();
        })
        .catch(err => {
            assert.ifError(err);
            finishTest();
        });
});

test('collector removes only the marker of an upload its deliveries own', (_t, finishTest) => {
    // Deleting on sight here would destroy a message that was queued successfully, so the
    // delivery is what says the file belongs to something. The upload is over, so its marker goes.
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: [{ _id: 'a', state: 'writing', expires: dead() }],
        queue: [{ id: '1' }]
    };
    let { queue } = makeQueue(state);

    queue.collectPendingGridfs().then(() => {
        assert.equal(state.files.length, 1);
        assert.equal(state.chunks.length, 1);
        assert.equal(state.queue.length, 1);
        assert.equal(state.pending.length, 0);
        finishTest();
    });
});

test('collector removes a message that was stored but never queued', (_t, finishTest) => {
    // The upload finished, so the chunks are reachable and nothing here looks broken - but no
    // delivery references the file, and the marker outlives the upload precisely so this case is
    // visible. A process that dies between storing and queueing leaves exactly this.
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: [{ _id: 'a', state: 'writing', expires: dead() }],
        queue: []
    };
    let { queue } = makeQueue(state);

    queue.collectPendingGridfs().then(() => {
        assert.equal(state.files.length, 0);
        assert.equal(state.chunks.length, 0);
        assert.equal(state.pending.length, 0);
        finishTest();
    });
});

test('collector leaves a file it cannot name alone', (_t, finishTest) => {
    // A filename the collector cannot map back to a message id is not evidence of anything, and
    // guessing costs a message.
    let state = {
        files: [{ _id: 'a', filename: 'something else' }],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: [{ _id: 'a', state: 'writing', expires: dead() }],
        queue: []
    };
    let { queue } = makeQueue(state);

    queue.collectPendingGridfs().then(() => {
        assert.equal(state.files.length, 1);
        assert.equal(state.chunks.length, 1);
        assert.equal(state.pending.length, 1);
        finishTest();
    });
});

test('collector finishes a delete that stopped partway', (_t, finishTest) => {
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: [{ _id: 'a', state: 'deleting', expires: dead() }]
    };
    let { queue } = makeQueue(state);

    queue.collectPendingGridfs().then(() => {
        assert.equal(state.files.length, 0);
        assert.equal(state.chunks.length, 0);
        assert.equal(state.pending.length, 0);
        finishTest();
    });
});

test('collector finishes a release with the deliveries it left behind', (_t, finishTest) => {
    // A deleting marker is written only once no other delivery is left, so a delivery still
    // queued under it already got its final response and must not be sent again.
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: [{ _id: 'a', state: 'deleting', expires: dead() }],
        queue: [
            { id: '1', seq: '001' },
            { id: '2', seq: '001' }
        ]
    };
    let { queue, calls } = makeQueue(state, { collection: 'deliveries' });

    queue
        .collectPendingGridfs()
        .then(() => {
            assert.deepEqual(
                state.queue.map(row => row.id),
                ['2']
            );
            assert.equal(state.files.length, 0);
            assert.equal(state.chunks.length, 0);
            assert.equal(state.pending.length, 0);
            let order = calls.filter(call => /^delete/.test(call.op)).map(entry => `${entry.op} ${entry.name}`);
            assert.deepEqual(order, ['deleteOne mail.files', 'deleteMany deliveries', 'deleteMany mail.chunks', 'deleteOne mail.pending']);
            finishTest();
        })
        .catch(finishTest);
});

test('collector drops the marker of a delete that all but finished', (_t, finishTest) => {
    let state = {
        files: [],
        chunks: [{ files_id: 'b', n: 0 }],
        pending: [{ _id: 'a', state: 'deleting', expires: dead() }]
    };
    let { queue } = makeQueue(state);

    queue.collectPendingGridfs().then(() => {
        assert.equal(state.pending.length, 0);
        assert.equal(state.chunks.length, 1);
        finishTest();
    });
});

test('collector leaves an upload that is still arriving alone', (_t, finishTest) => {
    let state = {
        files: [],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: [{ _id: 'a', state: 'writing', expires: beating() }]
    };
    let { queue } = makeQueue(state);

    queue.collectPendingGridfs().then(() => {
        assert.equal(state.pending.length, 1);
        assert.equal(state.chunks.length, 1);
        finishTest();
    });
});

// The deadline on a marker is pushed forward by a heartbeat in the very process doing the
// writing, so it cannot outlive it: a child killed, out of memory, or thrown out of its event
// loop takes its timers with it and the marker goes stale with no cleanup path having to run.
//
// The heartbeat runs on an interval, so the interval is what the tests drive: replacing
// setInterval keeps them instant and needs no timer library.
function captureTimers() {
    let handles = [];
    let originals = { setInterval: global.setInterval, clearInterval: global.clearInterval };

    global.setInterval = fn => {
        let handle = { fn, cleared: false, unref: () => handle };
        handles.push(handle);
        return handle;
    };
    global.clearInterval = handle => {
        if (handle) {
            handle.cleared = true;
        }
    };

    return {
        tick: () => handles.filter(handle => !handle.cleared).forEach(handle => handle.fn()),
        restore: () => Object.assign(global, originals)
    };
}

test("a marker is born already carrying the moment it stops being anybody's", (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { db } = fakeDb(state);
    let timers = captureTimers();

    gridfsPending.markPending(db, GFS, 'files-1', 'writing', () => {
        timers.restore();
        let marker = state.pending[0];
        let ahead = marker.expires.getTime() - Date.now();

        assert.equal(marker.state, 'writing');
        assert.ok(ahead > gridfsPending.MARKER_TTL - gridfsPending.HEARTBEAT_INTERVAL);
        assert.ok(ahead <= gridfsPending.MARKER_TTL);
        gridfsPending.stopPending('files-1');
        finishTest();
    });
});

test('each beat moves the deadline, whether or not any bytes were written', (_t, finishTest) => {
    // Which is the point: headers are parsed before the body reaches the upload stream, and the
    // scan and the queue push come after it. None of that writes a chunk, and all of it belongs
    // to an operation that is still alive.
    let state = { files: [], chunks: [], pending: [] };
    let { db } = fakeDb(state);
    let timers = captureTimers();

    gridfsPending.markPending(db, GFS, 'files-1', 'writing', () => {
        let first = state.pending[0].expires.getTime();
        timers.tick();
        timers.restore();

        setImmediate(() => {
            assert.ok(state.pending[0].expires.getTime() >= first);
            gridfsPending.stopPending('files-1');
            finishTest();
        });
    });
});

test('a delayed upload heartbeat cannot stop the heartbeat of a delete that took over', (_t, finishTest) => {
    let state = { pending: [] };
    let { db } = fakeDb(state);
    let timers = captureTimers();
    let collection = db.collection;
    let replies = [];
    let lost = 0;
    db.collection = name => {
        let result = collection(name);
        let updateOne = result.updateOne;
        result.updateOne = (query, update, opts) => {
            if (!opts) {
                // The server's response to an old heartbeat can arrive after this process
                // has stopped it and started a different operation for the same files_id.
                return new Promise(resolve => replies.push(resolve));
            }
            return updateOne(query, update, opts);
        };
        return result;
    };

    gridfsPending.markPending(
        db,
        GFS,
        'a',
        'writing',
        err => {
            assert.ifError(err);
            timers.tick();
            gridfsPending.markPending(db, GFS, 'a', 'deleting', err => {
                assert.ifError(err);
                replies[0]({ matchedCount: 0 });
                setImmediate(() => {
                    assert.equal(lost, 0);
                    timers.tick();
                    assert.equal(replies.length, 2, 'the new delete must still have a heartbeat');
                    gridfsPending.stopPending('a');
                    timers.restore();
                    finishTest();
                });
            });
        },
        () => lost++
    );
});

test('a beat never raises a marker somebody else took away', (_t, finishTest) => {
    // The operation an id belongs to can be ended by a different process than the one beating for
    // it: an SMTP child hands its cleanup to the master over IPC. A beat that could create would
    // bring the marker back there and then beat for it forever.
    let state = { files: [], chunks: [], pending: [] };
    let { db } = fakeDb(state);
    let timers = captureTimers();

    gridfsPending.markPending(db, GFS, 'files-1', 'writing', () => {
        state.pending.length = 0;
        timers.tick();
        timers.tick();
        timers.restore();

        setImmediate(() => {
            assert.equal(state.pending.length, 0);
            gridfsPending.stopPending('files-1');
            finishTest();
        });
    });
});

test('stopping leaves the marker behind to go stale, which is what the collector is for', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { db } = fakeDb(state);
    let timers = captureTimers();

    gridfsPending.markPending(db, GFS, 'files-1', 'writing', () => {
        let frozen = state.pending[0].expires.getTime();
        gridfsPending.stopPending('files-1');
        timers.tick();
        timers.restore();

        setImmediate(() => {
            // Still there, and no longer moving: the chunks it wrote are exactly what the
            // collector is looking for, so taking the marker back would hide them.
            assert.equal(state.pending[0].expires.getTime(), frozen);
            finishTest();
        });
    });
});

test('clearing takes the marker away and the heartbeat with it', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { db } = fakeDb(state);
    let timers = captureTimers();

    gridfsPending.markPending(db, GFS, 'files-1', 'writing', () => {
        gridfsPending.clearPending(db, GFS, 'files-1', () => {
            timers.tick();
            timers.restore();

            setImmediate(() => {
                assert.equal(state.pending.length, 0);
                finishTest();
            });
        });
    });
});

test('delete removes the files document before the chunks', (_t, finishTest) => {
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: []
    };
    let { queue, calls } = makeQueue(state);

    queue.removeGridfsFile('a', err => {
        assert.ifError(err);

        let order = calls.map(entry => `${entry.op} ${entry.name}`);
        // A reader between the two deletes then gets FileNotFound rather than an empty body.
        assert.deepEqual(order, ['updateOne mail.pending', 'deleteOne mail.files', 'deleteMany mail.chunks', 'deleteOne mail.pending']);

        assert.equal(state.files.length, 0);
        assert.equal(state.chunks.length, 0);
        assert.equal(state.pending.length, 0);
        finishTest();
    });
});

test('delete takes over an upload marker instead of colliding with it', (_t, finishTest) => {
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: [{ _id: 'a', state: 'writing', expires: dead() }]
    };
    let { queue } = makeQueue(state);

    queue.removeGridfsFile('a', err => {
        assert.ifError(err);
        assert.equal(state.pending.length, 0);
        finishTest();
    });
});

test('nothing is collected when the GC is disabled', (_t, finishTest) => {
    // disableGC means nothing is removed, interrupted uploads and deletes included
    let state = {
        files: [],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: [{ _id: 'a', state: 'writing', expires: dead() }]
    };
    let { queue } = makeQueue(state, { disableGC: true, collection: 'zone-queue' });

    queue
        .clearGarbage()
        .then(() => {
            assert.equal(state.chunks.length, 1);
            assert.equal(state.pending.length, 1);
            assert.equal(state.pending[0].collecting, undefined);
            finishTest();
        })
        .catch(err => {
            assert.ifError(err);
            finishTest();
        });
});

// A GridFS upload stream stands in for the real one: it carries the id openUploadStream assigns
// in its constructor, and records every chunk that reaches it so the marker can be placed
// against the writes in time.
function fakeUpload(calls, id) {
    let store = new Writable({
        write(chunk, encoding, cb) {
            calls.push({ op: 'write', name: 'upload' });
            cb();
        }
    });
    store.id = id || 'files-1';
    // openMessageUploadStream wraps the files collection the upload writes through.
    store.files = { insertOne: async () => {} };
    store.chunks = { insertOne: async () => {} };
    let destroy = store.destroy.bind(store);
    store.destroy = (...args) => {
        calls.push({ op: 'destroy', name: 'upload' });
        return destroy(...args);
    };
    return store;
}

test('upload marks before the first chunk and hands the upload id back', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { queue, calls } = makeQueue(state);
    queue.gridstore = { openUploadStream: () => fakeUpload(calls) };

    let source = new PassThrough();
    source.end('a message body');

    queue.store('msg-1', source, (err, id, filesId) => {
        assert.ifError(err);
        assert.equal(id, 'msg-1');

        let order = calls.map(entry => `${entry.op} ${entry.name}`);

        // The marker has to exist before anything is written, because a chunk that lands
        // without one is exactly the state nothing can find afterwards.
        assert.equal(order.indexOf('updateOne mail.pending'), 0);
        assert.ok(order.indexOf('write upload') > 0);

        // And it stays: a stored message that never reaches the queue belongs to nobody, and only
        // the caller knows when it does. The upload id comes back so it can say so.
        assert.equal(order.indexOf('deleteOne mail.pending'), -1);
        assert.deepEqual(
            state.pending.map(row => row._id),
            ['files-1']
        );
        assert.equal(filesId, 'files-1');
        finishTest();
    });
});

test('upload fails and releases the handle when the marker cannot be written', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { queue, calls } = makeQueue(state);
    queue.gridstore = { openUploadStream: () => fakeUpload(calls) };
    queue.mongodb.collection = () => ({
        updateOne: async () => {
            throw new Error('mongo down');
        }
    });

    let source = new PassThrough();
    source.end('body');

    queue.store('msg-2', source, err => {
        assert.ok(err);
        assert.equal(err.message, 'mongo down');

        // Nothing may be written without a marker, and the handle nobody will end now is
        // released rather than left open.
        let order = calls.map(entry => `${entry.op} ${entry.name}`);
        assert.equal(order.indexOf('write upload'), -1);
        assert.ok(order.indexOf('destroy upload') >= 0);
        finishTest();
    });
});

test('one failing marker does not cost the rest of the pass', (_t, finishTest) => {
    // A transient Mongo error used to abort the whole loop, and checkGarbage backs off to five
    // minutes after a throw, so everything behind the failure waited with it.
    let state = {
        files: [],
        chunks: [
            { files_id: 'bad', n: 0 },
            { files_id: 'good', n: 0 }
        ],
        pending: [
            { _id: 'bad', state: 'writing', expires: dead() },
            { _id: 'good', state: 'writing', expires: dead() }
        ]
    };
    let { queue } = makeQueue(state);

    let inner = queue.mongodb.collection;
    let chunks = inner('mail.chunks');
    queue.mongodb.collection = name =>
        name !== 'mail.chunks'
            ? inner(name)
            : Object.assign({}, chunks, {
                  deleteMany: query => (String(query.files_id) === 'bad' ? Promise.reject(new Error('mongo timeout')) : chunks.deleteMany(query))
              });

    queue.collectPendingGridfs().then(() => {
        // The failing one keeps its marker, so the next pass tries again rather than losing it.
        assert.deepEqual(
            state.pending.map(row => row._id),
            ['bad']
        );
        assert.deepEqual(
            state.chunks.map(row => row.files_id),
            ['bad']
        );
        finishTest();
    });
});

function failingUpload() {
    let upload = new Writable({
        write(chunk, encoding, cb) {
            cb(new Error('disk full'));
        }
    });
    upload.id = 'files-err';
    upload.files = { insertOne: async () => {} };
    upload.chunks = { insertOne: async () => {} };
    return upload;
}

test('a failed chunk write is taken apart under a deleting marker', (_t, finishTest) => {
    // The client gets a retryable error, and what was written goes with it, not later.
    let state = { files: [], chunks: [{ files_id: 'files-err', n: 0 }], pending: [] };
    let { queue, calls } = makeQueue(state);
    queue.gridstore = { openUploadStream: failingUpload };

    let source = new PassThrough();
    source.end('body');

    queue.store('msg-err', source, err => {
        assert.equal(err.message, 'disk full');
        let markers = calls.filter(entry => entry.name === 'mail.pending').map(entry => entry.update && [].concat(entry.update)[0].$set.state);
        assert.deepEqual(markers, ['writing', 'deleting', undefined]);
        assert.equal(state.chunks.length, 0);
        assert.equal(state.pending.length, 0);
        finishTest();
    });
});

test('a failed chunk write that cannot be taken apart is left to the collector', (_t, finishTest) => {
    let state = { files: [], chunks: [{ files_id: 'files-err', n: 0 }], pending: [] };
    let { queue } = makeQueue(state);
    queue.gridstore = { openUploadStream: failingUpload };
    let collection = queue.mongodb.collection;
    queue.mongodb.collection = name => {
        let result = collection(name);
        if (name === GFS + '.chunks') {
            result.deleteMany = async () => {
                throw new Error('mongo down');
            };
        }
        return result;
    };

    let source = new PassThrough();
    source.end('body');

    queue.store('msg-err', source, err => {
        assert.equal(err.message, 'disk full');
        assert.equal(state.pending.length, 1);
        assert.equal(state.pending[0].state, 'deleting');

        // Nothing is beating for it any more, so the deadline arrives.
        state.pending[0].expires = dead();
        queue.mongodb.collection = collection;
        queue
            .collectPendingGridfs()
            .then(() => {
                assert.equal(state.chunks.length, 0);
                assert.equal(state.pending.length, 0);
                finishTest();
            })
            .catch(finishTest);
    });
});

test('collector skips a marker renewed after the cursor read', (_t, finishTest) => {
    let state = { files: [], chunks: [{ files_id: 'a' }], pending: [{ _id: 'a', state: 'writing', expires: dead() }] };
    let { queue, calls } = makeQueue(state);
    let collection = queue.mongodb.collection;
    queue.mongodb.collection = name => {
        let result = collection(name);
        if (name === GFS + '.pending') {
            let find = result.find;
            result.find = query => {
                let cursor = find(query);
                let next = cursor.next;
                cursor.next = async () => {
                    let marker = await next();
                    state.pending[0].expires = beating();
                    return marker;
                };
                return cursor;
            };
        }
        return result;
    };
    queue
        .collectPendingGridfs()
        .then(() => {
            assert.equal(state.chunks.length, 1);
            assert.equal(state.pending.length, 1);
            assert.equal(calls.filter(call => /^delete/.test(call.op)).length, 0);
            finishTest();
        })
        .catch(finishTest);
});

test('a collection claim fences renewals and marker removal', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { db } = fakeDb(state);
    let timers = captureTimers();
    let lost = 0;
    gridfsPending.markPending(
        db,
        GFS,
        'a',
        'writing',
        () => {
            state.pending[0].collecting = 'collector';
            let expires = state.pending[0].expires;
            timers.tick();
            setImmediate(() => {
                assert.equal(lost, 1);
                gridfsPending.renewPending(db, GFS, 'a', err => {
                    assert.ok(err);
                    gridfsPending.clearPending(db, GFS, 'a', err => {
                        assert.ok(err);
                        assert.equal(state.pending.length, 1);
                        assert.equal(state.pending[0].expires, expires);
                        timers.restore();
                        finishTest();
                    });
                });
            });
        },
        () => lost++
    );
});

for (let operation of ['chunks', 'files']) {
    test('a failed ' + operation + ' delete stops beating and is retried', (_t, finishTest) => {
        let state = { files: [{ _id: 'a', filename: 'message a' }], chunks: [{ files_id: 'a' }], pending: [] };
        let { queue, calls } = makeQueue(state);
        let collection = queue.mongodb.collection;
        let failure = new Error('delete failed');
        queue.mongodb.collection = name => {
            let result = collection(name);
            if (name === GFS + '.' + operation) {
                result[operation === 'chunks' ? 'deleteMany' : 'deleteOne'] = async () => {
                    throw failure;
                };
            }
            return result;
        };
        let timers = captureTimers();
        queue.removeGridfsFile('a', err => {
            assert.equal(err, failure);
            let updates = calls.filter(call => call.op === 'updateOne').length;
            timers.tick();
            timers.restore();
            assert.equal(calls.filter(call => call.op === 'updateOne').length, updates);
            assert.equal(state.pending.length, 1);
            assert.equal(state.pending[0].state, 'deleting');
            state.pending[0].expires = dead();
            queue.mongodb.collection = collection;
            queue
                .collectPendingGridfs()
                .then(() => {
                    assert.equal(state.files.length, 0);
                    assert.equal(state.chunks.length, 0);
                    assert.equal(state.pending.length, 0);
                    finishTest();
                })
                .catch(finishTest);
        });
    });
}

test('an upload claimed before finishing cannot report storage success', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { queue, calls } = makeQueue(state);
    let upload = fakeUpload(calls);
    queue.gridstore = { openUploadStream: () => upload };
    let source = new PassThrough();
    queue.store('lost', source, err => {
        assert.ok(err);
        assert.equal(state.pending[0].collecting, 'collector');
        finishTest();
    });
    setImmediate(() => {
        state.pending[0].collecting = 'collector';
        source.end('body');
    });
});

test('competing collectors only delete once', (_t, finishTest) => {
    let state = { files: [], chunks: [{ files_id: 'a' }], pending: [{ _id: 'a', state: 'writing', expires: dead() }] };
    let { queue, calls } = makeQueue(state);
    Promise.all([queue.collectPendingGridfs(), queue.collectPendingGridfs()])
        .then(() => {
            assert.equal(calls.filter(call => call.op === 'deleteMany').length, 1);
            assert.equal(state.pending.length, 0);
            finishTest();
        })
        .catch(finishTest);
});

test('an upload claimed during scanning cannot enqueue deliveries', (_t, finishTest) => {
    let originalHandler = plugins.handler;
    plugins.handler = { runHooks: (name, args, cb) => cb() };
    let filesId = new ObjectId();
    let state = { files: [], chunks: [], pending: [{ _id: filesId, state: 'writing', expires: beating(), collecting: 'collector' }] };
    let { queue } = makeQueue(state);
    let collection = queue.mongodb.collection;
    let inserted = false;
    queue.mongodb.collection = name => {
        let result = collection(name);
        result.insertMany = () => {
            inserted = true;
        };
        return result;
    };
    queue.push(
        'message',
        { to: ['recipient@example.com'], headers: {} },
        err => {
            plugins.handler = originalHandler;
            assert.ok(err);
            assert.equal(inserted, false);
            finishTest();
        },
        filesId
    );
});

test('push refuses a body older than the intake limit', (_t, finishTest) => {
    // The coarse sweep may already have passed a body this old, so no delivery may point at it.
    let originalHandler = plugins.handler;
    plugins.handler = { runHooks: (name, args, cb) => cb() };
    let filesId = ObjectId.createFromTime(Math.floor((Date.now() - 6 * MINUTE) / 1000));
    let state = { files: [], chunks: [], pending: [{ _id: filesId, state: 'writing', expires: beating() }] };
    let { queue, calls } = makeQueue(state, { maxIntakeTime: 5 * MINUTE });
    let collection = queue.mongodb.collection;
    let inserted = false;
    queue.mongodb.collection = name => {
        let result = collection(name);
        result.insertMany = async () => {
            inserted = true;
        };
        return result;
    };
    queue.push(
        'message',
        { to: ['recipient@example.com'], headers: {} },
        err => {
            plugins.handler = originalHandler;
            assert.equal(err.name, 'IntakeTimeout');
            assert.equal(err.responseCode, 451);
            assert.equal(inserted, false);
            assert.equal(calls.length, 0);
            finishTest();
        },
        filesId
    );
});

test('an upload that outlives the intake limit is aborted and drained', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { queue, calls } = makeQueue(state, { maxIntakeTime: 20 });
    let upload = fakeUpload(calls);
    queue.gridstore = { openUploadStream: () => upload };
    let source = new PassThrough();
    source.write('the client trickles');
    // The intake timer is unref'd, so something has to hold the test open until it fires.
    let timeout = setTimeout(() => finishTest(new Error('store callback never returned')), 1000);
    queue.store('slow', source, err => {
        clearTimeout(timeout);
        assert.equal(err.name, 'IntakeTimeout');
        // Refused means nothing more is written for it: what was written is taken apart under a
        // deleting marker, and no files document is ever created.
        let order = calls.map(entry => `${entry.op} ${entry.name}`);
        let refused = order.lastIndexOf('write upload') + 1;
        assert.deepEqual(order.slice(refused), ['destroy upload', 'updateOne mail.pending', 'deleteMany mail.chunks', 'deleteOne mail.pending']);
        assert.equal(state.pending.length, 0);
        // The rest of the data still has to reach its end for the client to read the answer.
        assert.equal(source.readableFlowing, true);
        finishTest();
    });
});

test('the intake limit is off unless set to a whole number of milliseconds a timer can hold', () => {
    let limit = value => gridfsPending.maxIntakeTime({ maxIntakeTime: value });
    assert.equal(gridfsPending.maxIntakeTime({}), 0);
    assert.equal(gridfsPending.maxIntakeTime(), 0);
    for (let value of [0, false, '0', 'false', '', null]) {
        assert.equal(limit(value), 0, String(value));
    }
    assert.equal(limit(5 * MINUTE), 5 * MINUTE);
    // environment variables arrive as text
    assert.equal(limit('300000'), 5 * MINUTE);
    assert.equal(limit(2 ** 31 - 1), 2 ** 31 - 1);
    // longer than a Node timer can wait, which would fire at once and refuse every message
    for (let value of [2 ** 31, 30 * 24 * 60 * MINUTE, -1, 1.5, 'soon', true, {}]) {
        assert.equal(limit(value), 0, String(value));
    }
});

test('without an intake limit an old body is still queued', (_t, finishTest) => {
    let originalHandler = plugins.handler;
    plugins.handler = { runHooks: (name, args, cb) => cb() };
    let filesId = ObjectId.createFromTime(Math.floor((Date.now() - 60 * MINUTE) / 1000));
    let state = { files: [], chunks: [], pending: [{ _id: filesId, state: 'writing', expires: beating() }] };
    let { queue } = makeQueue(state, { maxIntakeTime: false });
    let collection = queue.mongodb.collection;
    let inserted = false;
    queue.mongodb.collection = name => {
        let result = collection(name);
        result.insertMany = async () => {
            inserted = true;
        };
        return result;
    };
    queue.push(
        'message',
        { to: ['recipient@example.com'], headers: {} },
        err => {
            plugins.handler = originalHandler;
            assert.ifError(err);
            assert.equal(inserted, true);
            finishTest();
        },
        filesId
    );
});

test('without an intake limit an upload sets no timer', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { queue, calls } = makeQueue(state);
    let upload = fakeUpload(calls);
    queue.gridstore = { openUploadStream: () => upload };
    let timeouts = [];
    let setTimeoutOriginal = global.setTimeout;
    global.setTimeout = (fn, delay, ...args) => {
        timeouts.push(delay);
        return setTimeoutOriginal(fn, delay, ...args);
    };
    let source = new PassThrough();
    queue.store('unlimited', source, err => {
        global.setTimeout = setTimeoutOriginal;
        gridfsPending.stopPending(upload.id);
        assert.ifError(err);
        assert.deepEqual(timeouts, []);
        finishTest();
    });
    source.end('body');
});

test('the GC grace outlasts the intake limit', () => {
    assert.equal(gridfsPending.gcGracePeriod({}), 10 * MINUTE);
    assert.equal(gridfsPending.gcGracePeriod({ maxIntakeTime: 20 * MINUTE }), 40 * MINUTE);
});

test('a refused upload deletes a chunk that was still being inserted', (_t, finishTest) => {
    // Written under the writing marker, so it has to be gone with the rest under the deleting one.
    let state = { files: [], chunks: [], pending: [] };
    let { queue, calls } = makeQueue(state);
    let source = new PassThrough();
    let upload = new Writable({
        write(chunk, encoding, cb) {
            upload.chunks.insertOne({ files_id: upload.id, n: 0 }).then(() => cb(), cb);
        }
    });
    upload.id = 'files-1';
    upload.files = { insertOne: async () => {} };
    upload.chunks = {
        insertOne: doc =>
            new Promise(resolve => {
                // The client goes away while this insert is still on its way to Mongo.
                setImmediate(() => {
                    source.emit('error', Object.assign(new Error('gone'), { name: 'ClientDisconnect' }));
                    setImmediate(() => {
                        state.chunks.push(doc);
                        calls.push({ op: 'insertOne', name: 'mail.chunks' });
                        resolve();
                    });
                });
            })
    };
    queue.gridstore = { openUploadStream: () => upload };
    queue.store('gone', source, err => {
        assert.equal(err.name, 'ClientDisconnect');
        let order = calls.map(entry => `${entry.op} ${entry.name}`);
        assert.ok(order.indexOf('insertOne mail.chunks') < order.indexOf('deleteMany mail.chunks'));
        assert.equal(state.chunks.length, 0);
        assert.equal(state.pending.length, 0);
        finishTest();
    });
    source.write('partial body');
});

test('a heartbeat aborts an open upload when collection claims it', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { queue, calls } = makeQueue(state);
    let upload = fakeUpload(calls);
    queue.gridstore = { openUploadStream: () => upload };
    let source = new PassThrough();
    let timers = captureTimers();
    queue.store('lost', source, err => {
        assert.ok(err);
        assert.ok(upload.destroyed);
        timers.restore();
        finishTest();
    });
    setImmediate(() => {
        state.pending[0].collecting = 'collector';
        timers.tick();
    });
});

test('an upload that lost its marker deletes the chunks that landed after the claim', (_t, finishTest) => {
    let state = { files: [], chunks: [], pending: [] };
    let { queue } = makeQueue(state);
    let timers = captureTimers();
    let source = new PassThrough();
    let upload = new Writable({
        write(chunk, encoding, cb) {
            upload.chunks.insertOne({ files_id: upload.id, n: 0 }).then(() => cb(), cb);
        }
    });
    upload.id = 'files-1';
    upload.files = { insertOne: async () => {} };
    upload.chunks = {
        insertOne: doc =>
            new Promise(resolve => {
                // collection claims the marker, and has already removed the chunks, while this
                // insert is still on its way to Mongo
                state.pending[0].collecting = 'collector';
                timers.tick();
                setImmediate(() => {
                    state.chunks.push(doc);
                    resolve();
                });
            })
    };
    queue.gridstore = { openUploadStream: () => upload };
    queue.store('lost', source, err => {
        timers.restore();
        assert.ok(err);
        // once every insert has landed
        setTimeout(() => {
            assert.equal(state.chunks.length, 0);
            // the claimed marker is the collector's to remove
            assert.equal(state.pending.length, 1);
            finishTest();
        }, 20);
    });
    source.write('partial body');
});

test('release marks the body before removing the last delivery', (_t, finishTest) => {
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a' }],
        pending: [],
        queue: [{ id: '1', seq: '001' }]
    };
    let { queue, calls } = makeQueue(state, { collection: 'deliveries' });
    let released;
    queue.locks.release = lock => {
        released = lock;
    };
    queue.releaseDelivery({ id: '1', seq: '001', _lock: 'lock' }, (err, removed) => {
        assert.ifError(err);
        assert.equal(removed, true);
        assert.equal(released, 'lock');
        let order = calls.map(call => call.name);
        assert.ok(order.indexOf('mail.pending') < order.indexOf('deliveries'));
        assert.equal(calls.filter(call => call.op === 'updateOne' && call.name === 'mail.pending').length, 1);
        assert.equal(state.queue.length, 0);
        assert.equal(state.files.length, 0);
        assert.equal(state.chunks.length, 0);
        assert.equal(state.pending.length, 0);
        finishTest();
    });
});

test('a failed release marker still removes the delivery and releases its lock', (_t, finishTest) => {
    // Keeping the delivery would send the message again. The body is left to the coarse sweep.
    let state = { files: [{ _id: 'a', filename: 'message 1' }], chunks: [{ files_id: 'a' }], pending: [], queue: [{ id: '1', seq: '001' }] };
    let { queue } = makeQueue(state);
    let released = false;
    queue.locks.release = () => {
        released = true;
    };
    queue.markPending = (id, markerState, cb) => cb(new Error('marker failed'));
    queue.releaseDelivery({ id: '1', seq: '001' }, (err, removed) => {
        assert.ifError(err);
        assert.equal(removed, false);
        assert.equal(state.queue.length, 0);
        assert.equal(released, true);
        assert.equal(state.files.length, 1);
        assert.equal(state.chunks.length, 1);
        finishTest();
    });
});

for (let failureAt of ['deleteOne', 'findOne']) {
    test('release interrupted at ' + failureAt + ' leaves a collectable marker', (_t, finishTest) => {
        let state = {
            files: [{ _id: 'a', filename: 'message 1' }],
            chunks: [{ files_id: 'a' }],
            pending: [],
            queue: [{ id: '1', seq: '001' }]
        };
        let { queue } = makeQueue(state, { collection: 'deliveries' });
        let collection = queue.mongodb.collection;
        let failure = new Error('release interrupted');
        queue.mongodb.collection = name => {
            let result = collection(name);
            if (name === 'deliveries') {
                let original = result[failureAt];
                result[failureAt] = async (...args) => {
                    let found = await original(...args);
                    if (failureAt === 'findOne' && args[0].seq) {
                        // The read that decides whether this release is the last one.
                        return found;
                    }
                    throw failure;
                };
            }
            return result;
        };
        let timers = captureTimers();
        queue.releaseDelivery({ id: '1', seq: '001' }, err => {
            assert.equal(err, failure);
            assert.equal(state.pending.length, 1);
            assert.equal(state.queue.length, 0);
            state.pending[0].expires = dead();
            timers.tick();
            timers.restore();
            queue.mongodb.collection = collection;
            queue
                .collectPendingGridfs()
                .then(() => {
                    assert.equal(state.files.length, 0);
                    assert.equal(state.chunks.length, 0);
                    assert.equal(state.pending.length, 0);
                    finishTest();
                })
                .catch(finishTest);
        });
    });
}

test('a release that finds another delivery after all clears its delete marker', (_t, finishTest) => {
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a' }],
        pending: [],
        queue: [{ id: '1', seq: '001' }]
    };
    let { queue } = makeQueue(state, { collection: 'deliveries' });
    let collection = queue.mongodb.collection;
    queue.mongodb.collection = name => {
        let result = collection(name);
        if (name === 'deliveries') {
            let findOne = result.findOne;
            result.findOne = async (query, ...rest) => {
                let found = await findOne(query, ...rest);
                if (query.seq) {
                    // the check found no other delivery, then one of the same message is inserted
                    state.queue.push({ id: '1', seq: '002' });
                }
                return found;
            };
        }
        return result;
    };
    let timers = captureTimers();
    queue.releaseDelivery({ id: '1', seq: '001' }, (err, removed) => {
        assert.ifError(err);
        assert.equal(removed, false);
        assert.equal(state.pending.length, 0);
        timers.tick();
        timers.restore();
        // nothing is left for the collector to take the queued delivery and its body with
        queue.mongodb.collection = collection;
        queue
            .collectPendingGridfs()
            .then(() => {
                assert.deepEqual(
                    state.queue.map(row => row.seq),
                    ['002']
                );
                assert.equal(state.files.length, 1);
                assert.equal(state.chunks.length, 1);
                finishTest();
            })
            .catch(finishTest);
    });
});

test('only the last release of a message writes a marker', (_t, finishTest) => {
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a' }],
        pending: [],
        queue: [
            { id: '1', seq: '001' },
            { id: '1', seq: '002' }
        ]
    };
    let { queue, calls } = makeQueue(state, { collection: 'deliveries' });
    let markerWrites = () => calls.filter(call => call.op === 'updateOne' && call.name === 'mail.pending').length;
    queue.releaseDelivery({ id: '1', seq: '001' }, (err, removed) => {
        assert.ifError(err);
        assert.equal(removed, false);
        assert.equal(markerWrites(), 0);
        assert.equal(state.pending.length, 0);
        assert.equal(state.files.length, 1);
        queue.releaseDelivery({ id: '1', seq: '002' }, (err, removed) => {
            assert.ifError(err);
            assert.equal(removed, true);
            assert.equal(markerWrites(), 1);
            assert.equal(state.queue.length, 0);
            assert.equal(state.files.length, 0);
            assert.equal(state.chunks.length, 0);
            assert.equal(state.pending.length, 0);
            finishTest();
        });
    });
});

test('upload cleanup cannot erase a marker taken over by delivery release', (_t, finishTest) => {
    let state = { pending: [{ _id: 'a', state: 'deleting', expires: beating() }] };
    let { queue } = makeQueue(state);
    queue.clearPending('a', err => {
        assert.ok(err);
        assert.equal(state.pending.length, 1);
        assert.equal(state.pending[0].state, 'deleting');
        finishTest();
    });
});

test('a collector claim prevents a new delete from taking over the marker', (_t, finishTest) => {
    let state = { pending: [{ _id: 'a', state: 'writing', expires: beating(), collecting: 'collector' }] };
    let { queue } = makeQueue(state);
    queue.markPending('a', 'deleting', err => {
        assert.equal(err.code, 11000);
        assert.equal(state.pending.length, 1);
        assert.equal(state.pending[0].state, 'writing');
        finishTest();
    });
});

test('source error still returns when deleting the refused chunks fails', (_t, finishTest) => {
    let state = { pending: [] };
    let { queue } = makeQueue(state);
    let upload = fakeUpload([]);
    let collection = queue.mongodb.collection;
    queue.mongodb.collection = name => {
        let result = collection(name);
        if (name === GFS + '.chunks') {
            result.deleteMany = async () => {
                throw new Error('storage failed');
            };
        }
        return result;
    };
    queue.gridstore = { openUploadStream: () => upload };
    let source = new PassThrough();
    let failure = new Error('source failed');
    let timeout = setTimeout(() => finishTest(new Error('store callback never returned')), 1000);
    queue.store('1', source, err => {
        clearTimeout(timeout);
        assert.equal(err, failure);
        assert.equal(state.pending.length, 1);
        assert.equal(state.pending[0].state, 'deleting');
        finishTest();
    });
    setImmediate(() => source.emit('error', failure));
});

test('age based collection keeps uploads within the intake limit and removes older orphans', (_t, finishTest) => {
    let idAt = minutesAgo => ObjectId.createFromTime(Math.floor((Date.now() - minutesAgo * MINUTE) / 1000));
    let active = idAt(4);
    let orphan = idAt(60);
    let state = {
        files: [
            { _id: active, filename: 'message active' },
            { _id: orphan, filename: 'message orphan' }
        ],
        chunks: [
            { _id: idAt(3), files_id: active },
            { _id: idAt(59), files_id: orphan }
        ],
        pending: [{ _id: active, state: 'writing', expires: beating() }],
        queue: []
    };
    let { queue } = makeQueue(state);
    queue
        .clearGarbage()
        .then(() => {
            assert.equal(state.files.length, 1);
            assert.equal(state.chunks.length, 1);
            assert.equal(state.pending.length, 1);
            assert.equal(String(state.files[0]._id), String(active));
            assert.equal(String(state.chunks[0].files_id), String(active));
            finishTest();
        })
        .catch(finishTest);
});

test('queueing removes the upload marker', (_t, finishTest) => {
    let filesId = new ObjectId();
    let state = {
        files: [{ _id: filesId, filename: 'message queued' }],
        chunks: [{ _id: filesId, files_id: filesId }],
        pending: [{ _id: filesId, state: 'writing', expires: beating() }],
        queue: []
    };
    let { queue } = makeQueue(state);
    let originalHandler = plugins.handler;
    plugins.handler = new PluginHandler();
    queue.store = (id, source, cb) => {
        source.once('end', () => cb(null, id, filesId));
        source.resume();
    };
    queue.setMeta = (id, data, cb) => cb();
    queue.push = (id, envelope, cb) => {
        state.queue.push({ id, _id: new ObjectId() });
        cb();
    };
    queue.maildrop.add({ id: 'queued', to: ['recipient@example.com'] }, 'Subject: queued\r\n\r\nbody', err => {
        plugins.handler = originalHandler;
        assert.ifError(err);
        setImmediate(() => {
            assert.equal(state.pending.length, 0);
            assert.equal(state.files.length, 1);
            finishTest();
        });
    });
});

test('age based collection keeps an upload older than the grace while its marker lives', (_t, finishTest) => {
    // Without an intake limit nothing bounds how long an upload takes
    let idAt = minutesAgo => ObjectId.createFromTime(Math.floor((Date.now() - minutesAgo * MINUTE) / 1000));
    let slow = idAt(30);
    let orphan = idAt(60);
    let state = {
        files: [{ _id: orphan, filename: 'message orphan' }],
        chunks: [
            { _id: idAt(29), files_id: slow },
            { _id: idAt(20), files_id: slow },
            { _id: idAt(59), files_id: orphan }
        ],
        pending: [{ _id: slow, state: 'writing', expires: beating() }],
        queue: []
    };
    let { queue } = makeQueue(state);
    queue
        .clearGarbage()
        .then(() => {
            assert.equal(state.files.length, 0);
            assert.deepEqual(
                state.chunks.map(chunk => String(chunk.files_id)),
                [String(slow), String(slow)]
            );
            assert.equal(state.pending.length, 1);
            finishTest();
        })
        .catch(finishTest);
});

test('age based collection keeps a body older than the grace whose deliveries are queued', (_t, finishTest) => {
    // a slow upload got its answer, so its body is much older than its delivery
    let idAt = minutesAgo => ObjectId.createFromTime(Math.floor((Date.now() - minutesAgo * MINUTE) / 1000));
    let queued = idAt(30);
    let orphan = idAt(60);
    let state = {
        files: [
            { _id: queued, filename: 'message queued' },
            { _id: orphan, filename: 'message orphan' }
        ],
        chunks: [
            { _id: idAt(29), files_id: queued },
            { _id: idAt(59), files_id: orphan }
        ],
        pending: [],
        queue: [{ _id: new ObjectId(), id: 'queued', seq: '001' }]
    };
    let { queue } = makeQueue(state);
    queue
        .clearGarbage()
        .then(() => {
            assert.deepEqual(
                state.files.map(file => String(file._id)),
                [String(queued)]
            );
            assert.deepEqual(
                state.chunks.map(chunk => String(chunk.files_id)),
                [String(queued)]
            );
            finishTest();
        })
        .catch(finishTest);
});

test('a held push inserts its deliveries held and marks the upload marker held', (_t, finishTest) => {
    let originalHandler = plugins.handler;
    plugins.handler = { runHooks: (name, args, cb) => cb() };
    let filesId = new ObjectId();
    let state = { files: [], chunks: [], pending: [{ _id: filesId, state: 'writing', expires: beating() }] };
    let { queue } = makeQueue(state);
    let collection = queue.mongodb.collection;
    let documents;
    queue.mongodb.collection = name => {
        let result = collection(name);
        result.insertMany = async docs => {
            documents = docs;
        };
        return result;
    };
    let deferred = new Date(Date.now() + 60 * MINUTE);
    let started = Date.now();
    queue.push(
        'message',
        { to: ['first@example.com'], headers: {} },
        (err, id, holdUntil) => {
            assert.ifError(err);
            assert.ok(holdUntil.getTime() >= started + 5 * MINUTE);
            assert.equal(documents[0].queued, holdUntil);
            assert.equal(state.pending[0].held, true);

            // a router defer past the hold keeps its own time, and release does not touch it
            queue.push(
                'deferred',
                { to: ['second@example.com'], headers: {}, deferDelivery: deferred.getTime() },
                (err, id, holdUntil) => {
                    plugins.handler = originalHandler;
                    assert.ifError(err);
                    assert.ok(holdUntil < deferred);
                    assert.equal(documents[0].queued.getTime(), deferred.getTime());
                    finishTest();
                },
                filesId,
                true
            );
        },
        filesId,
        true
    );
});

test('release frees only the deliveries still held', (_t, finishTest) => {
    let { queue } = makeQueue({});
    let collection = queue.mongodb.collection;
    let updates = [];
    queue.mongodb.collection = name => {
        let result = collection(name);
        result.updateMany = async (query, update) => {
            updates.push({ query, update });
        };
        return result;
    };
    let holdUntil = new Date(Date.now() + 5 * MINUTE);
    queue.releaseMessage('message', holdUntil, err => {
        assert.ifError(err);
        assert.deepEqual(updates[0].query, { id: 'message', queued: holdUntil });
        assert.ok(updates[0].update.$set.queued <= new Date());
        finishTest();
    });
});

test('a failed release is tried once more', (_t, finishTest) => {
    let { queue } = makeQueue({});
    let collection = queue.mongodb.collection;
    let attempts = 0;
    queue.mongodb.collection = name => {
        let result = collection(name);
        result.updateMany = async () => {
            if (++attempts < 3) {
                throw new Error('not primary');
            }
        };
        return result;
    };
    queue.releaseMessage('message', new Date(Date.now() + 5 * MINUTE), err => {
        assert.equal(err && err.message, 'not primary');
        assert.equal(attempts, 2);
        finishTest();
    });
});

test('discard removes the files document, then the deliveries, then the chunks', (_t, finishTest) => {
    let filesId = new ObjectId();
    let state = {
        files: [{ _id: filesId, filename: 'message 1' }],
        chunks: [{ files_id: filesId, n: 0 }],
        pending: [{ _id: filesId, state: 'writing', held: true, expires: beating() }],
        queue: [{ id: '1' }, { id: '2' }]
    };
    let { queue, calls } = makeQueue(state);
    queue.discardMessage('1', filesId, err => {
        assert.ifError(err);
        assert.equal(state.files.length, 0);
        assert.equal(state.chunks.length, 0);
        assert.equal(state.pending.length, 0);
        assert.deepEqual(state.queue, [{ id: '2' }]);
        assert.deepEqual(
            calls.filter(call => call.op !== 'updateOne').map(call => call.op + ' ' + call.name),
            ['deleteOne mail.files', 'deleteMany undefined', 'deleteMany mail.chunks', 'deleteOne mail.pending']
        );
        finishTest();
    });
});

test('collector takes apart a held message with its deliveries', (_t, finishTest) => {
    // A held marker means the client was never told the message is queued: a partial insert, or
    // a receiver that died before the answer. The client sends it again, so this copy goes.
    let state = {
        files: [{ _id: 'a', filename: 'message 1' }],
        chunks: [{ files_id: 'a', n: 0 }],
        pending: [{ _id: 'a', state: 'writing', held: true, expires: dead() }],
        queue: [{ id: '1' }, { id: '1' }]
    };
    let { queue } = makeQueue(state);

    queue.collectPendingGridfs().then(() => {
        assert.equal(state.files.length, 0);
        assert.equal(state.chunks.length, 0);
        assert.equal(state.queue.length, 0);
        assert.equal(state.pending.length, 0);
        finishTest();
    });
});

// A queue whose store and push are stubbed, for the maildrop steps around a held push
function heldQueue(state, filesId, pushResult) {
    let { queue } = makeQueue(state);
    queue.store = (id, source, cb) => {
        source.once('end', () => cb(null, id, filesId));
        source.resume();
    };
    queue.setMeta = (id, data, cb) => cb();
    queue.steps = [];
    queue.push = (id, envelope, cb, pushedFilesId, hold) => {
        queue.steps.push('push' + (hold ? ' held' : ''));
        let holdUntil = new Date(Date.now() + 5 * MINUTE);
        cb(pushResult, id, hold && holdUntil);
    };
    queue.releaseMessage = (id, holdUntil, cb) => {
        queue.steps.push('release ' + id);
        cb();
    };
    queue.discardMessage = (id, discardedFilesId, cb) => {
        queue.steps.push('discard ' + id);
        cb();
    };
    queue.removeMessage = (id, cb) => {
        queue.steps.push('remove ' + id);
        cb();
    };
    return queue;
}

function addHeld(t, queue, id, callback) {
    let originalHandler = plugins.handler;
    plugins.handler = new PluginHandler();
    t.after(() => {
        plugins.handler = originalHandler;
    });
    queue.maildrop.add({ id, to: ['recipient@example.com'] }, 'Subject: held\r\n\r\nbody', callback, { hold: true });
}

test('a held message loses its marker before the answer and is released or discarded after it', (t, finishTest) => {
    let filesId = new ObjectId();
    let state = { files: [], chunks: [], pending: [{ _id: filesId, state: 'writing', expires: beating() }], queue: [] };
    let queue = heldQueue(state, filesId, null);
    addHeld(t, queue, 'answered', (err, response, handle) => {
        assert.ifError(err);
        assert.equal(state.pending.length, 0);
        assert.deepEqual(queue.steps, ['push held']);
        handle.release();
        handle.discard();
        assert.deepEqual(queue.steps, ['push held', 'release answered', 'discard answered']);
        finishTest();
    });
});

test('a held message whose marker cannot be removed is discarded and refused', (t, finishTest) => {
    let filesId = new ObjectId();
    // the collector claimed the marker, so the client must not be told the message is queued
    let state = { files: [], chunks: [], pending: [{ _id: filesId, state: 'writing', collecting: new ObjectId(), expires: beating() }], queue: [] };
    let queue = heldQueue(state, filesId, null);
    addHeld(t, queue, 'unmarked', (err, response, handle) => {
        assert.match(err.message, /lost its pending marker/);
        assert.equal(handle, undefined);
        assert.deepEqual(queue.steps, ['push held', 'discard unmarked']);
        finishTest();
    });
});

test('a failed push discards the deliveries it may have written', (t, finishTest) => {
    let filesId = new ObjectId();
    let state = { files: [], chunks: [], pending: [{ _id: filesId, state: 'writing', expires: beating() }], queue: [] };
    let queue = heldQueue(state, filesId, new Error('E11000 partial insert'));
    addHeld(t, queue, 'partial', err => {
        assert.match(err.message, /partial insert/);
        assert.deepEqual(queue.steps, ['push held', 'discard partial']);
        finishTest();
    });
});
